// 확인: 소리 만들기의 흐름(media/index.js → jobs → audiojob → audio → outputs), 설치, GPU 교대.
// 가짜 audiocpp_server(scripts/dev/fake-audio.js 를 node 로 띄움)와 가짜 Hugging Face 로 하므로 진짜 엔진 · 모델 · GPU 를 쓰지 않는다.
//   node scripts/dev/test-media-audio.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const { fakeHF, runner } = require('./media-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-audio-test-' + Date.now());
fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
process.env.SLUAGENT_HF_BASE = 'http://127.0.0.1:9'; // 모델 목록을 열면 앱이 새로 받으려 한다: 밖으로 나가지 않게
for (const k of Object.keys(process.env)) if (/^(SLUAGENT_MEDIA_|FAKE_SD_|FAKE_AUDIO_)/.test(k)) delete process.env[k];
process.env.SLUAGENT_MEDIA_EXE_AUDIO = process.execPath; // "엔진 실행 파일" = node
process.env.SLUAGENT_MEDIA_PREARGS_AUDIO = JSON.stringify([path.join(__dirname, 'fake-audio.js')]);
process.env.SLUAGENT_MEDIA_EXE_SD = process.execPath;
process.env.SLUAGENT_MEDIA_PREARGS_SD = JSON.stringify([path.join(__dirname, 'fake-sd.js')]);
process.env.FAKE_AUDIO_LOG = path.join(tmp, 'fake.log');
process.env.FAKE_AUDIO_MS = '60';
process.env.FAKE_SD_STEP_MS = '20';

const media = require('../../src/main/media');
const paths = require('../../src/main/media/paths');
const store = require('../../src/main/media/store');
const outputs = require('../../src/main/media/outputs');
const audio = require('../../src/main/media/audio');
const sd = require('../../src/main/media/sd');
const audiocatalog = require('../../src/main/media/audiocatalog');
const audiojob = require('../../src/main/media/audiojob');
const { request } = require('../../src/main/media/http');

const T = runner('test-media-audio');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const events = [];
const chat = { busyNow: false, loadedNow: [], unloaded: [], busy: () => chat.busyNow, loaded: async () => chat.loadedNow.map((name) => ({ name })), unload: async (name) => chat.unloaded.push(name) };
const fakeLog = () =>
  fs.existsSync(process.env.FAKE_AUDIO_LOG)
    ? fs
        .readFileSync(process.env.FAKE_AUDIO_LOG, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const lastRun = () => fakeLog().filter((l) => l.event === 'run').slice(-1)[0];
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function finish(timeout = 60000) {
  const t0 = Date.now();
  for (;;) {
    const j = media.job();
    if (j && j.status !== 'running' && !media.busy()) return j;
    if (Date.now() - t0 > timeout) throw new Error('작업이 끝나지 않는다: ' + JSON.stringify(j));
    await sleep(15);
  }
}
// 그렇게 될 때까지 기다린다(PC 가 바쁠 수 있어 넉넉히)
async function until(fn, what, ms = 40000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(20)) if (await fn()) return;
  throw new Error('기다려도 되지 않는다: ' + what);
}
const make = async (payload) => {
  await media.generate(payload);
  return finish();
};

// 화면이 보내는 것과 같은 모양의 소리 입력(PCM16 WAV data URL)
function wavUrl(seconds, rate = 24000, channels = 1) {
  const frames = Math.round(seconds * rate);
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) data.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), (i * channels + c) * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return 'data:audio/wav;base64,' + Buffer.concat([h, data]).toString('base64');
}

// 목록 항목을 "설치된 것"으로 만들어 둔다(파일은 작은 가짜)
async function addModel(itemId, quant = 'Q8_0') {
  const plan = audiocatalog.plan(audiocatalog.item(itemId), quant);
  const { files, ...rest } = plan;
  const recs = [];
  for (const f of files) {
    const abs = store.absOf('audio', f.rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'model:' + f.rel);
    recs.push({ rel: f.rel, size: fs.statSync(abs).size, sha256: '', repo: f.repo, path: f.path, revision: 'r' });
  }
  return store.add({ ...rest, files: recs });
}

(async () => {
  media.init({ userData: path.join(tmp, 'user'), engine: chat, send: (ch, payload) => events.push([ch, payload]) });
  media.applyConfig({ idleMinutes: 5 });
  sd.configure({ pollMs: 20 });
  const KOKORO = 'audio/kokoro/Q8_0';
  const CUSTOM = 'audio/qwen3-tts-custom-0.6b/Q8_0';
  const CLONE = 'audio/qwen3-tts-base-0.6b/Q8_0';
  const DESIGN = 'audio/qwen3-tts-design-1.7b/Q8_0';
  const CHATTER = 'audio/chatterbox/Q8_0';
  const ASR = 'audio/qwen3-asr-0.6b/Q8_0';
  const MUSIC = 'audio/ace-step-turbo/Q8_0';
  const SFX = 'audio/stable-audio-3-small-sfx/Q8_0';
  const SEP = 'audio/htdemucs/Q8_0';

  await T.test('목록: 항목마다 받을 파일 · 하는 일 · 엔진 빌드가 맞는다', async () => {
    const items = audiocatalog.items();
    assert.ok(items.length >= 10);
    assert.ok(audiocatalog.matchesEngine(), '목록을 구운 엔진 빌드가 engines.json 과 다르다 — refresh-audio-catalog.js 를 다시 돌려야 한다');
    const ids = new Set();
    for (const it of items) {
      assert.ok(!ids.has(it.id), it.id);
      ids.add(it.id);
      assert.strictEqual(it.kind, 'audio');
      assert.strictEqual(it.engine, 'audio');
      assert.ok(it.variants.length, it.id);
      for (const v of it.variants) {
        assert.ok(/\.gguf$/.test(v.path) && v.size > 0 && /^[0-9a-f]{64}$/.test(v.sha256), `${it.id} ${v.quant}`);
        assert.ok(v.repo && v.pkg);
      }
      assert.ok(it.audio.modes.length && it.audio.modes.every((m) => m.mode && m.route), it.id);
      assert.deepStrictEqual(it.tasks, it.audio.modes.map((m) => m.mode));
      if (it.audio.voices.length) assert.ok(it.audio.voices.some((v) => v.id === it.audio.defaultVoice), it.id);
    }
    // 이미지 · 영상 목록의 id 와 겹치지 않는다
    const sdIds = new Set(require('../../src/main/media/families.json').map((f) => f.id));
    for (const id of ids) assert.ok(!sdIds.has(id), id);
    const plan = audiocatalog.plan(audiocatalog.item('chatterbox'), 'q8_0');
    assert.strictEqual(plan.id, CHATTER);
    assert.strictEqual(plan.path, 'audio-cpp__audio.cpp-gguf/Chatterbox-GGUF/chatterbox-q8_0.gguf');
    assert.deepStrictEqual(plan.modes.map((m) => m.route), ['clon', 'vc']);
    assert.throws(() => audiocatalog.plan(audiocatalog.item('chatterbox'), 'Q2_K'), /파일이 없습니다/);
    const { data } = await media.getCatalog();
    assert.ok(data.items.some((i) => i.kind === 'audio') && data.items.some((i) => i.kind === 'image'));
  });

  await T.test('설치: 가짜 Hugging Face 에서 받아 기록을 남긴다', async () => {
    const it = audiocatalog.item('kokoro');
    const v = it.variants.find((x) => x.quant === 'Q8_0');
    const bytes = crypto.randomBytes(70000);
    const hf = await fakeHF({ [v.repo]: { files: { [v.path]: bytes } } });
    const off = process.env.SLUAGENT_HF_BASE;
    process.env.SLUAGENT_HF_BASE = hf.base;
    try {
      const st = media.installModel('kokoro', 'Q8_0');
      assert.strictEqual(st.id, KOKORO);
      assert.strictEqual(st.kind, 'audio');
      const t0 = Date.now();
      while (!events.some(([ch, p]) => ch === 'media:pull' && p.id === KOKORO && p.done)) {
        if (Date.now() - t0 > 15000) throw new Error('설치가 끝나지 않는다');
        await sleep(20);
      }
      const done = events.filter(([ch, p]) => ch === 'media:pull' && p.id === KOKORO && p.done).slice(-1)[0][1];
      assert.strictEqual(done.ok, true, done.error);
      const m = await store.get(KOKORO);
      assert.strictEqual(m.engine, 'audio');
      assert.strictEqual(m.audioFamily, 'kokoro_tts');
      assert.strictEqual(m.pkg, 'kokoro_82m_q8_0');
      assert.deepStrictEqual(m.modes, [{ mode: 'tts', route: 'tts' }]);
      assert.strictEqual(m.files.length, 1);
      assert.strictEqual(fs.statSync(store.absOf('audio', m.path)).size, bytes.length);
      assert.strictEqual((await media.models('audio')).length, 1);
      assert.strictEqual((await media.models('image')).length, 0);
    } finally {
      process.env.SLUAGENT_HF_BASE = off;
      await hf.close();
    }
  });

  await T.test('글→음성: 정해진 목소리 · 속도. 설정 파일에는 설치된 모델만, 상대 경로로', async () => {
    const j = await make({ model: KOKORO, mode: 'tts', text: '  Hello there, this is a test.  ', voice: 'bf_emma', speed: 1.25, seed: 7, language: 'xx' });
    assert.strictEqual(j.status, 'done', j.error);
    assert.strictEqual(j.kind, 'audio');
    assert.strictEqual(j.outputs.length, 1);
    const o = j.outputs[0];
    assert.strictEqual(o.kind, 'audio');
    assert.strictEqual(o.ext, 'wav');
    assert.strictEqual(o.mime, 'audio/wav');
    assert.strictEqual(o.task, 'tts');
    assert.strictEqual(o.prompt, 'Hello there, this is a test.');
    assert.strictEqual(o.voice, 'bf_emma');
    assert.ok(/Emma/.test(o.voiceLabel) && /영국 영어/.test(o.voiceLabel), o.voiceLabel);
    assert.strictEqual(o.sampleRate, 24000);
    assert.ok(o.seconds > 0.4 && o.seconds < 6, String(o.seconds));
    assert.strictEqual(o.seed, 7);
    assert.ok(fs.existsSync(outputs.fileOf(o)));
    assert.strictEqual(fs.readFileSync(outputs.fileOf(o)).toString('latin1', 0, 4), 'RIFF');
    const r = lastRun();
    assert.strictEqual(r.task, 'tts');
    assert.strictEqual(r.family, 'kokoro_tts');
    assert.strictEqual(r.text, 'Hello there, this is a test.');
    assert.strictEqual(r.voice_id, 'bf_emma');
    assert.deepStrictEqual(r.options, { speed: 1.25 });
    assert.strictEqual(r.seed, 7);
    assert.ok(!('language' in r) || r.language === undefined, '언어 목록이 없는 모델에 언어를 보냈다');
    // 설정 파일과 실행 인자
    const start = fakeLog().filter((l) => l.event === 'start').slice(-1)[0];
    assert.deepStrictEqual(start.args.slice(-3), ['--config', 'audio-server.json', '--no-ui']);
    const c = start.config;
    assert.strictEqual(c.host, '127.0.0.1');
    assert.strictEqual(c.lazy_load, true);
    assert.strictEqual(c.max_loaded_models, 1);
    assert.strictEqual(c.idle_unload_ms, 300000);
    assert.strictEqual(c.log_request_body, false);
    assert.strictEqual(c.models.length, 1);
    assert.deepStrictEqual(c.models[0], { id: 'audio__kokoro__Q8_0--tts', family: 'kokoro_tts', path: 'models/audio/audio-cpp__audio.cpp-gguf/Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf', task: 'tts', mode: 'offline' });
    assert.ok(fs.existsSync(path.join(paths.root(), 'audio-server.json')));
    // 모르는 목소리는 기본 목소리로, 속도는 범위 안으로
    const j2 = await make({ model: KOKORO, mode: 'tts', text: 'x', voice: 'nobody', speed: 9 });
    assert.strictEqual(j2.outputs[0].voice, 'af_heart');
    assert.deepStrictEqual(lastRun().options, { speed: 2 });
    await assert.rejects(() => media.generate({ model: KOKORO, mode: 'tts', text: '   ' }), /읽을 글/);
  });

  await T.test('모델 목록이 바뀌면 엔진을 다시 띄운다 · 말투 주문 · 언어', async () => {
    const [pid] = media.pids();
    assert.ok(pid && alive(pid));
    await addModel('qwen3-tts-custom-0.6b');
    const j = await make({ model: CUSTOM, mode: 'tts', text: '안녕하세요.', voice: 'sohee', instruct: '밝고 빠르게', language: 'ko', speed: 1.5 });
    assert.strictEqual(j.status, 'done', j.error);
    const [pid2] = media.pids();
    assert.ok(pid2 && pid2 !== pid, '엔진을 다시 띄우지 않았다');
    assert.ok(!alive(pid));
    const start = fakeLog().filter((l) => l.event === 'start').slice(-1)[0];
    assert.strictEqual(start.config.models.length, 2);
    const r = lastRun();
    assert.strictEqual(r.model, 'audio__qwen3-tts-custom-0.6b__Q8_0--tts');
    assert.strictEqual(r.voice_id, 'sohee');
    assert.strictEqual(r.instruct, '밝고 빠르게');
    assert.strictEqual(r.language, 'ko');
    assert.strictEqual(r.options, undefined, '속도를 받지 않는 모델에 속도를 보냈다');
    assert.strictEqual(j.outputs[0].voiceLabel, 'Sohee · 한국어 여성');
    // 같은 목록이면 그대로 쓴다
    await make({ model: KOKORO, mode: 'tts', text: 'again' });
    assert.deepStrictEqual(media.pids(), [pid2]);
  });

  await T.test('목소리 복제: 녹음과 녹음 내용이 있어야 한다', async () => {
    await addModel('qwen3-tts-base-0.6b');
    const ref = wavUrl(3, 24000, 1);
    await assert.rejects(() => media.generate({ model: CLONE, mode: 'clone', text: '읽을 글' }), /목소리 녹음을 넣어/);
    await assert.rejects(() => media.generate({ model: CLONE, mode: 'clone', text: '읽을 글', voiceRef: ref }), /말한 내용을 글로/);
    await assert.rejects(() => media.generate({ model: CLONE, mode: 'clone', text: '읽을 글', voiceRef: 'data:audio/wav;base64,AAAA', refText: 'x' }), /읽지 못했습니다/);
    await assert.rejects(() => media.generate({ model: CLONE, mode: 'clone', text: '읽을 글', voiceRef: wavUrl(120, 24000, 1), refText: 'x' }), /너무 깁니다/);
    const j = await make({ model: CLONE, mode: 'clone', text: '이 목소리로 읽어 주세요.', voiceRef: ref, refName: 'me.wav', refText: '녹음에서 한 말', language: 'ko' });
    assert.strictEqual(j.status, 'done', j.error);
    const r = lastRun();
    assert.strictEqual(r.task, 'tts', 'Qwen3-TTS Base 는 tts 경로로 복제한다');
    assert.strictEqual(r.reference_text, '녹음에서 한 말');
    assert.strictEqual(r.voice_ref.rate, 24000);
    assert.strictEqual(r.voice_ref.channels, 1);
    assert.ok(Math.abs(r.voice_ref.seconds - 3) < 0.01);
    assert.strictEqual(r.voice_id, undefined);
    const o = j.outputs[0];
    assert.strictEqual(o.task, 'clone');
    assert.strictEqual(o.refName, 'me.wav');
    assert.strictEqual(o.refText, '녹음에서 한 말');
    // 큰 입력은 작업 상태와 기록에 싣지 않는다
    assert.ok(!('voiceRef' in j.params) && !('audio' in j.params));
    assert.ok(!JSON.stringify(o).includes(ref.slice(30, 90)));
  });

  await T.test('목소리 설계: 목소리 설명이 있어야 한다', async () => {
    await addModel('qwen3-tts-design-1.7b');
    await assert.rejects(() => media.generate({ model: DESIGN, mode: 'design', text: '읽을 글' }), /목소리인지 글로 설명/);
    const j = await make({ model: DESIGN, mode: 'design', text: '읽을 글', instruct: '차분한 중년 남성 해설자' });
    assert.strictEqual(j.status, 'done', j.error);
    const r = lastRun();
    assert.strictEqual(r.task, 'vdes');
    assert.strictEqual(r.instruct, '차분한 중년 남성 해설자');
    assert.strictEqual(j.outputs[0].instruct, '차분한 중년 남성 해설자');
  });

  await T.test('한 모델이 두 가지 일: 복제(clon)와 목소리 바꾸기(vc)', async () => {
    await addModel('chatterbox');
    const ref = wavUrl(2, 24000, 1);
    const src = wavUrl(4, 24000, 1);
    const a = await make({ model: CHATTER, mode: 'clone', text: 'Clone me.', voiceRef: ref });
    assert.strictEqual(a.status, 'done', a.error);
    let r = lastRun();
    assert.strictEqual(r.model, 'audio__chatterbox__Q8_0--clone');
    assert.strictEqual(r.task, 'clon');
    assert.strictEqual(r.language, 'ko', '언어를 스스로 알아내지 못하는 모델은 첫 언어(한국어)를 보낸다');
    await assert.rejects(() => media.generate({ model: CHATTER, mode: 'vc', voiceRef: ref }), /바꿀 소리를 넣어/);
    await assert.rejects(() => media.generate({ model: CHATTER, mode: 'vc', audio: src }), /닮게 할 목소리/);
    const b = await make({ model: CHATTER, mode: 'vc', audio: src, audioName: 'talk.mp3', voiceRef: ref, refName: 'target.wav', text: '무시될 글' });
    assert.strictEqual(b.status, 'done', b.error);
    r = lastRun();
    assert.strictEqual(r.model, 'audio__chatterbox__Q8_0--vc');
    assert.strictEqual(r.task, 'vc');
    assert.ok(Math.abs(r.audio.seconds - 4) < 0.01);
    assert.ok(Math.abs(r.voice_ref.seconds - 2) < 0.01);
    assert.strictEqual(r.text, undefined);
    assert.strictEqual(r.language, undefined);
    const o = b.outputs[0];
    assert.strictEqual(o.task, 'vc');
    assert.strictEqual(o.audioName, 'talk.mp3');
    assert.ok(Math.abs(o.seconds - 4) < 0.01, String(o.seconds));
    // 설정에는 일마다 항목이 하나씩
    const c = fakeLog().filter((l) => l.event === 'start').slice(-1)[0].config;
    assert.deepStrictEqual(c.models.filter((m) => m.family === 'chatterbox').map((m) => m.task), ['clon', 'vc']);
    // 하는 일을 적지 않으면 첫 번째 일
    const p = audiojob.normalize({ text: 'x', voiceRef: ref }, await store.get(CHATTER));
    assert.strictEqual(p.mode, 'clone');
  });

  await T.test('받아쓰기: 결과는 글', async () => {
    await addModel('qwen3-asr-0.6b');
    await assert.rejects(() => media.generate({ model: ASR, mode: 'asr' }), /받아 적을 소리/);
    const j = await make({ model: ASR, mode: 'asr', audio: wavUrl(2.5, 16000, 1), audioName: 'memo.m4a', seed: 5 });
    assert.strictEqual(j.status, 'done', j.error);
    const o = j.outputs[0];
    assert.strictEqual(o.ext, 'txt');
    assert.strictEqual(o.task, 'asr');
    assert.strictEqual(o.text, '가짜 받아쓰기 2.5초 16000Hz 1ch');
    assert.strictEqual(o.language, 'ko');
    assert.strictEqual(o.audioName, 'memo.m4a');
    assert.strictEqual(fs.readFileSync(outputs.fileOf(o), 'utf8').trim(), o.text);
    const r = lastRun();
    assert.strictEqual(r.task, 'asr');
    assert.strictEqual(r.seed, undefined);
    assert.strictEqual(r.language, undefined, '언어를 고르지 않으면 보내지 않는다(스스로 알아낸다)');
    await make({ model: ASR, mode: 'asr', audio: wavUrl(1, 16000, 1), language: 'en' });
    assert.strictEqual(lastRun().language, 'en');
  });

  await T.test('음악 · 효과음: 길이 · 가사', async () => {
    await addModel('ace-step-turbo');
    await addModel('stable-audio-3-small-sfx');
    await assert.rejects(() => media.generate({ model: MUSIC, mode: 'music', text: '' }), /어떤 소리를 만들지/);
    const j = await make({ model: MUSIC, mode: 'music', text: 'warm lo-fi hip hop', lyrics: '아침 햇살이\n창을 두드려', seconds: 3, seed: 11 });
    assert.strictEqual(j.status, 'done', j.error);
    let r = lastRun();
    assert.strictEqual(r.task, 'gen');
    assert.strictEqual(r.route, 'text2music');
    assert.strictEqual(r.duration_sec, 10, '모델이 받는 가장 짧은 길이로 맞춘다');
    assert.strictEqual(r.lyrics, '아침 햇살이\n창을 두드려');
    assert.strictEqual(r.seed, 11);
    const o = j.outputs[0];
    assert.strictEqual(o.task, 'music');
    assert.strictEqual(o.channels, 2);
    assert.strictEqual(o.sampleRate, 44100);
    assert.ok(Math.abs(o.seconds - 10) < 0.01);
    assert.strictEqual(o.lyrics, '아침 햇살이\n창을 두드려');
    const k = await make({ model: SFX, mode: 'sfx', text: 'footsteps on gravel', seconds: 4, lyrics: '무시' });
    assert.strictEqual(k.status, 'done', k.error);
    r = lastRun();
    assert.strictEqual(r.duration_sec, 4);
    assert.strictEqual(r.lyrics, undefined);
    assert.strictEqual(r.route, undefined);
    assert.strictEqual(k.outputs[0].task, 'sfx');
    assert.ok(Number.isInteger(k.outputs[0].seed), '시드를 적지 않으면 새로 뽑아 기록한다');
  });

  await T.test('소리 나누기: 갈래마다 결과 하나', async () => {
    await addModel('htdemucs');
    const j = await make({ model: SEP, mode: 'sep', audio: wavUrl(1.5, 44100, 2), audioName: 'song.flac' });
    assert.strictEqual(j.status, 'done', j.error);
    assert.strictEqual(j.outputs.length, 4);
    assert.deepStrictEqual(j.outputs.map((o) => o.label), ['드럼', '베이스', '나머지', '보컬']);
    assert.deepStrictEqual(j.outputs.map((o) => o.stem), ['drums', 'bass', 'other', 'vocals']);
    assert.strictEqual(new Set(j.outputs.map((o) => o.id)).size, 4);
    for (const o of j.outputs) {
      assert.strictEqual(o.task, 'sep');
      assert.ok(Math.abs(o.seconds - 1.5) < 0.01);
      assert.ok(fs.existsSync(outputs.fileOf(o)));
    }
    const r = lastRun();
    assert.strictEqual(r.audio.rate, 44100);
    assert.strictEqual(r.audio.channels, 2);
    const list = await media.listOutputs('audio', { limit: 100 });
    assert.ok(list.total >= 12);
    assert.ok(list.items.every((x) => x.kind === 'audio' && x.url.startsWith('sluagent-media://out/audio/')));
    assert.deepStrictEqual(outputs.resolveUrl(j.outputs[0].url).mime, 'audio/wav');
  });

  await T.test('큰 소리(답 하나에 4MB 가 넘는 것)도 만든 그대로 저장한다', async () => {
    const SEC = 20;
    const at = (hz, k) => Math.round(Math.sin((2 * Math.PI * hz * k) / 44100) * 9000); // 가짜 엔진이 만드는 소리의 k 번째 값
    const j = await make({ model: SEP, mode: 'sep', audio: wavUrl(SEC, 44100, 2), audioName: 'long.wav' });
    assert.strictEqual(j.status, 'done', j.error);
    assert.deepStrictEqual(j.outputs.map((o) => [o.stem, o.bytes, Math.round(o.seconds)]), ['drums', 'bass', 'other', 'vocals'].map((s) => [s, 44 + SEC * 44100 * 4, SEC]));
    j.outputs.forEach((o, i) => {
      const wav = fs.readFileSync(outputs.fileOf(o));
      assert.strictEqual(wav.length, o.bytes);
      for (const k of [1000, 441001, SEC * 44100 - 1000]) assert.deepStrictEqual([wav.readInt16LE(44 + k * 4), wav.readInt16LE(46 + k * 4)], [at(110 * (i + 1), k), at(110 * (i + 1), k)], `${o.stem} ${k}`);
    });
  });

  await T.test('오류: 메모리 부족 · 요청 거절 · 엔진이 도중에 끝남', async () => {
    await audio.stop();
    process.env.FAKE_AUDIO_FAIL = 'oom';
    let j = await make({ model: KOKORO, mode: 'tts', text: 'x' });
    assert.strictEqual(j.status, 'error');
    assert.ok(/메모리가 부족/.test(j.error), j.error);
    await audio.stop();
    process.env.FAKE_AUDIO_FAIL = 'bad';
    j = await make({ model: KOKORO, mode: 'tts', text: 'x' });
    assert.strictEqual(j.status, 'error');
    assert.ok(/요청을 받지 않았습니다.*speed must be between/.test(j.error), j.error);
    await audio.stop();
    process.env.FAKE_AUDIO_FAIL = 'exit';
    j = await make({ model: KOKORO, mode: 'tts', text: 'x' });
    assert.strictEqual(j.status, 'error');
    assert.ok(/연결이 끊겼습니다|엔진이 도중에 끝났습니다/.test(j.error), j.error);
    await sleep(100);
    assert.deepStrictEqual(media.pids(), []);
    delete process.env.FAKE_AUDIO_FAIL;
    j = await make({ model: KOKORO, mode: 'tts', text: 'x' });
    assert.strictEqual(j.status, 'done', j.error);
    // 파일이 사라진 모델은 설정에 넣지 않는다
    const m = await store.get(SEP);
    fs.rmSync(store.absOf('audio', m.path));
    const before = fakeLog().filter((l) => l.event === 'start').length;
    j = await make({ model: KOKORO, mode: 'tts', text: 'x' });
    assert.strictEqual(j.status, 'done', j.error);
    const starts = fakeLog().filter((l) => l.event === 'start');
    assert.strictEqual(starts.length, before + 1);
    assert.ok(!starts.slice(-1)[0].config.models.some((x) => x.family === 'htdemucs'));
  });

  await T.test('중지: 엔진 프로세스를 끝낸다(이 엔진에는 중지 요청이 없다) · 다음에는 다시 뜬다', async () => {
    await audio.stop();
    process.env.FAKE_AUDIO_MS = '20000';
    await media.generate({ model: KOKORO, mode: 'tts', text: 'long' });
    await until(() => lastRun() && lastRun().text === 'long', '요청이 엔진에 닿는다');
    const [pid] = media.pids();
    assert.ok(media.busy());
    const st = media.job();
    assert.strictEqual(st.stage, 'working');
    assert.strictEqual(st.text, '읽는 중');
    const t0 = Date.now();
    media.control('stop');
    const j = await finish();
    assert.strictEqual(j.status, 'cancelled');
    assert.ok(Date.now() - t0 < 10000, '중지가 요청이 끝날 때까지 기다렸다');
    await sleep(150);
    assert.ok(!alive(pid), '엔진이 계속 계산하고 있다');
    assert.ok(!media.busy());
    process.env.FAKE_AUDIO_MS = '60';
    const k = await make({ model: KOKORO, mode: 'tts', text: 'after' });
    assert.strictEqual(k.status, 'done', k.error);
  });

  const lastStart = () => fakeLog().filter((l) => l.event === 'start').pop();
  await T.test('대답 없이 연결이 끊긴 엔진은 끄고, 다음 것은 새로 띄운 엔진으로 만든다', async () => {
    process.env.FAKE_AUDIO_FAIL = 'cut';
    await audio.stop();
    let j = await make({ model: KOKORO, mode: 'tts', text: 'x' });
    delete process.env.FAKE_AUDIO_FAIL;
    assert.strictEqual(j.status, 'error');
    assert.match(j.error, /연결이 끊겼습니다/);
    const { pid } = lastStart();
    assert.deepStrictEqual([alive(pid), media.pids()], [false, []], '끊긴 엔진을 그대로 두었다');
    j = await make({ model: KOKORO, mode: 'tts', text: 'x' });
    assert.strictEqual(j.status, 'done', j.error);
  });

  await T.test('쉬면 엔진 프로세스를 끄고(접속 키가 없는 엔진이다), 다시 만들 때 새로 띄운다 · 만드는 동안에는 끄지 않는다', async () => {
    media.applyConfig({ idleMinutes: 0.01 }); // 0.6초
    process.env.FAKE_AUDIO_MS = '1000'; // 그보다 오래 걸린다
    try {
      await audio.stop();
      for (const text of ['long', 'longer']) await media.generate({ model: KOKORO, mode: 'tts', text }); // 앞의 것이 끝나며 재기 시작한 시간이 뒤의 것을 끊으면 안 된다
      let j = await finish();
      assert.deepStrictEqual([j.status, media.queue().troubles], ['done', []], j.error);
      const { pid, config } = lastStart();
      process.env.FAKE_AUDIO_MS = '60';
      await until(() => !alive(pid) && !media.pids().length, '쉬는 엔진이 꺼진다');
      assert.strictEqual((await request({ port: config.port, path: '/health' })).status, 0);
      j = await make({ model: KOKORO, mode: 'tts', text: 'again' });
      assert.strictEqual(j.status, 'done', j.error);
      assert.notStrictEqual(lastStart().pid, pid);
    } finally {
      process.env.FAKE_AUDIO_MS = '60';
      media.applyConfig({ idleMinutes: 5 });
    }
  });

  await T.test('GPU 교대: 대화 · 이미지 엔진과 번갈아 쓴다', async () => {
    // 이미지 엔진이 떠 있으면 소리를 만들기 전에 끈다
    const rel = 'checkpoints/a__b/sd15-Q4_0.gguf';
    fs.mkdirSync(path.dirname(store.absOf('sd', rel)), { recursive: true });
    fs.writeFileSync(store.absOf('sd', rel), 'm');
    await store.add({ id: 'sd/sd15/Q4_0', kind: 'image', engine: 'sd', family: 'sd15', name: 'SD', quant: 'Q4_0', recipe: 'sd1-checkpoint', slots: { model: rel }, files: [{ rel, size: 1, sha256: '', repo: 'a/b', path: rel, revision: 'r' }] });
    let j = await make({ model: 'sd/sd15/Q4_0', prompt: 'x', steps: 2, width: 64, height: 64 });
    assert.strictEqual(j.status, 'done', j.error);
    const sdPid = sd.pids()[0];
    assert.ok(sdPid && alive(sdPid));
    assert.deepStrictEqual(audio.pids(), [], '이미지를 만들기 전에 소리 엔진을 끄지 않았다');
    chat.loadedNow = ['some-model'];
    chat.unloaded.length = 0;
    j = await make({ model: KOKORO, mode: 'tts', text: 'x' });
    assert.strictEqual(j.status, 'done', j.error);
    assert.ok(!alive(sdPid), '소리를 만들기 전에 이미지 엔진을 끄지 않았다');
    assert.deepStrictEqual(chat.unloaded, ['some-model']);
    // 대화가 답하는 중이면 끝나기를 기다렸다가 시작한다
    chat.busyNow = true;
    await media.generate({ model: KOKORO, mode: 'tts', text: 'x' });
    await sleep(100);
    assert.match(media.job().text, /대화 모델의 답이 끝나기를 기다리는 중/);
    chat.busyNow = false;
    assert.strictEqual((await finish()).status, 'done');
    // 시작은 했지만 아직 대화 모델을 내리는 중(엔진이 돌기 전)일 때도 가져가지 못한다
    const unload = chat.unload;
    chat.loadedNow = ['slow-model'];
    chat.unload = async (n) => {
      await sleep(400);
      return unload.call(chat, n);
    };
    await media.generate({ model: KOKORO, mode: 'tts', text: 'x' });
    await sleep(50);
    await assert.rejects(() => media.yieldTo('chat'), (e) => e.code === 'busy' && /소리를 만드는 중/.test(e.message), '대화 모델을 내리는 사이에 대화가 메모리를 가져갔다');
    chat.unload = unload;
    assert.strictEqual((await finish()).status, 'done');
    // 소리를 만드는 중에는 대화가 메모리를 가져가지 못한다
    process.env.FAKE_AUDIO_MS = '700';
    await audio.stop();
    await media.generate({ model: KOKORO, mode: 'tts', text: 'x' });
    await sleep(250);
    await assert.rejects(() => media.yieldTo('chat'), (e) => e.code === 'busy' && /소리를 만드는 중/.test(e.message));
    await finish();
    process.env.FAKE_AUDIO_MS = '60';
    const pid = audio.pids()[0];
    await media.yieldTo('chat');
    assert.ok(!alive(pid), '대화에 메모리를 넘길 때 소리 엔진을 끄지 않았다');
  });

  await T.test('모델 제거: 엔진을 끄고 파일을 지운다 · 종료하면 프로세스가 남지 않는다', async () => {
    await make({ model: KOKORO, mode: 'tts', text: 'x' });
    const [pid] = media.pids();
    const m = await store.get(KOKORO);
    const r = await media.removeModel(KOKORO);
    assert.strictEqual(r.removed, 1);
    assert.ok(!alive(pid), '엔진이 파일을 잡은 채 떠 있다');
    assert.ok(!fs.existsSync(store.absOf('audio', m.path)));
    await assert.rejects(() => media.generate({ model: KOKORO, mode: 'tts', text: 'x' }), /설치된 모델을 찾을 수 없습니다/);
    process.env.FAKE_AUDIO_MS = '3000';
    await media.generate({ model: CUSTOM, mode: 'tts', text: 'x' });
    await sleep(400);
    const [pid2] = media.pids();
    assert.ok(pid2 && alive(pid2));
    await media.shutdown();
    await sleep(300);
    assert.ok(!alive(pid2));
    assert.deepStrictEqual(media.pids(), []);
  });

  const failed = T.done();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

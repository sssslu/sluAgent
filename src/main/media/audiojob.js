// 소리 만들기 작업: 화면에서 온 요청을 모델이 하는 일(mode)에 맞게 다듬고, 엔진에 넘기고, 결과를 저장한다.
//   하는 일: tts 글→음성 · clone 목소리 복제 · design 목소리 설계 · vc 목소리 바꾸기 · asr 받아쓰기 · music 음악 · sfx 효과음 · sep 소리 나누기
//   소리 입력(바꿀 소리 · 목소리 녹음)은 화면이 PCM16 WAV(data:audio/wav;base64,…)로 바꿔서 보낸다.
const audio = require('./audio');
const audiocatalog = require('./audiocatalog');
const outputs = require('./outputs');

const REF_MAX = 5 * 1024 * 1024; // 엔진이 받는 목소리 녹음의 한계(풀었을 때)
const IN_MAX = 256 * 1024 * 1024; // 바꿀 소리 · 받아 적을 소리
const TEXT_MODES = ['tts', 'clone', 'design', 'music', 'sfx'];
const WORK = { tts: '읽는 중', clone: '목소리를 흉내 내 읽는 중', design: '목소리를 만들어 읽는 중', vc: '목소리를 바꾸는 중', asr: '받아 적는 중', music: '음악을 만드는 중', sfx: '효과음을 만드는 중', sep: '소리를 나누는 중' };
const STEM = { vocals: '보컬', vocal: '보컬', drums: '드럼', bass: '베이스', other: '나머지', guitar: '기타', piano: '피아노', instrumental: '반주', accompaniment: '반주', speech: '말소리', music: '음악', noise: '잡음' };

const num = (v, lo, hi, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};
const randomSeed = () => Math.floor(Math.random() * 2147483647);
const str = (v, max) => String(v === undefined || v === null ? '' : v).trim().slice(0, max);
const b64 = (dataUrl) => String(dataUrl || '').replace(/^data:[^,]*,/, '');

// WAV 머리말 읽기 → { channels, rate, bits, seconds } 또는 null
function wavInfo(buf) {
  if (!buf || buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let off = 12;
  let fmt = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ' && off + 24 <= buf.length) {
      fmt = { format: buf.readUInt16LE(off + 8), channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12), byteRate: buf.readUInt32LE(off + 16), bits: buf.readUInt16LE(off + 22) };
    } else if (id === 'data') {
      if (!fmt || !fmt.byteRate) return null;
      // 머리말만 받아 본 경우(앞부분만 풀었을 때)에는 적힌 크기를 믿는다
      return { ...fmt, seconds: size / fmt.byteRate };
    }
    off += 8 + size + (size & 1);
  }
  return null;
}

// 화면에서 온 소리 입력을 확인한다 → data URL 그대로(없으면 '')
function wavInput(v, what, maxBytes) {
  if (!v) return '';
  const head = 'data:audio/wav;base64,';
  if (typeof v !== 'string' || !v.startsWith(head)) throw new Error(`${what}: 소리 파일을 읽지 못했습니다.`);
  const bytes = Math.floor(((v.length - head.length) * 3) / 4);
  if (bytes > maxBytes) throw new Error(`${what}: 소리가 너무 깁니다. 더 짧게 잘라서 넣어 주세요.`);
  const info = wavInfo(Buffer.from(v.slice(head.length, head.length + 1024), 'base64'));
  if (!info || info.format !== 1 || info.bits !== 16) throw new Error(`${what}: 소리 파일을 읽지 못했습니다.`);
  return v;
}

// 화면에서 온 요청 → 엔진에 넘길 값(모델이 받는 것만 남긴다)
function normalize(payload, m) {
  const it = audiocatalog.item(m.family);
  if (!it) throw new Error('이 모델의 정보를 찾을 수 없습니다. 모델을 제거한 뒤 다시 설치해 주세요.');
  const a = it.audio;
  const modes = Array.isArray(m.modes) ? m.modes : [];
  const md = modes.find((x) => x.mode === payload.mode) || modes[0];
  if (!md) throw new Error('이 모델이 하는 일을 알 수 없습니다.');
  const mode = md.mode;
  const p = { kind: 'audio', mode, task: mode, taskRoute: md.taskRoute || '' };
  if (TEXT_MODES.includes(mode)) {
    p.text = str(payload.text, 20000);
    if (!p.text) throw new Error(mode === 'music' || mode === 'sfx' ? '어떤 소리를 만들지 적어 주세요.' : '읽을 글을 적어 주세요.');
  }
  if (a.langs.length && mode !== 'vc' && mode !== 'sep') {
    const l = str(payload.language, 20);
    // 스스로 알아내지 못하는 모델은 언어를 꼭 골라야 한다
    p.language = a.langs.some((x) => x.id === l) ? l : a.langAuto === null ? a.langs[0].id : '';
  }
  if (mode === 'tts') {
    if (a.voices.length) {
      const v = str(payload.voice, 80);
      p.voice = a.voices.some((x) => x.id === v) ? v : a.defaultVoice;
    }
    if (a.speed) p.speed = Math.round(num(payload.speed, 0.5, 2, 1) * 100) / 100;
    if (a.instruct !== 'none') p.instruct = str(payload.instruct, 1000);
  }
  if (mode === 'design') {
    p.instruct = str(payload.instruct, 1000);
    if (!p.instruct) throw new Error('어떤 목소리인지 글로 설명해 주세요.');
  }
  if (mode === 'clone') {
    p.voiceRef = wavInput(payload.voiceRef, '목소리 녹음', REF_MAX);
    if (!p.voiceRef) throw new Error('흉내 낼 목소리 녹음을 넣어 주세요.');
    p.refName = str(payload.refName, 200);
    p.refText = str(payload.refText, 2000);
    if (a.refText === 'required' && !p.refText) throw new Error('목소리 녹음에서 말한 내용을 글로 적어 주세요.');
  }
  if (mode === 'vc') {
    p.audio = wavInput(payload.audio, '바꿀 소리', IN_MAX);
    if (!p.audio) throw new Error('목소리를 바꿀 소리를 넣어 주세요.');
    p.audioName = str(payload.audioName, 200);
    p.voiceRef = wavInput(payload.voiceRef, '닮게 할 목소리', REF_MAX);
    if (!p.voiceRef) throw new Error('닮게 할 목소리 녹음을 넣어 주세요.');
    p.refName = str(payload.refName, 200);
  }
  if (mode === 'asr' || mode === 'sep') {
    p.audio = wavInput(payload.audio, mode === 'asr' ? '받아 적을 소리' : '나눌 소리', IN_MAX);
    if (!p.audio) throw new Error(mode === 'asr' ? '받아 적을 소리를 넣어 주세요.' : '나눌 소리를 넣어 주세요.');
    p.audioName = str(payload.audioName, 200);
  }
  if (mode === 'music' || mode === 'sfx') {
    if (a.lyrics) p.lyrics = str(payload.lyrics, 8000);
    if (a.seconds) p.seconds = Math.round(num(payload.seconds, a.seconds.min, a.seconds.max, a.seconds.def));
  }
  if (a.seed && mode !== 'asr' && mode !== 'sep') p.seed = Number.isInteger(payload.seed) && payload.seed >= 0 ? payload.seed : randomSeed();
  return p;
}

// 다듬은 요청 → /v1/tasks/run 의 request
function buildRequest(p, a) {
  const r = {};
  const options = {};
  if (p.text !== undefined) r.text = p.text;
  if (p.language) r.language = p.language;
  if (p.voice) r.voice_id = p.voice;
  if (p.instruct) r.instruct = p.instruct;
  if (p.speed !== undefined && p.speed !== 1) options.speed = p.speed;
  if (p.voiceRef) r.voice_ref = { type: 'base64', data: b64(p.voiceRef) };
  if (p.refText) r.reference_text = p.refText;
  if (p.audio) r.audio_base64 = b64(p.audio);
  if (p.lyrics) r.lyrics = p.lyrics;
  if (p.seconds !== undefined && a && a.seconds) r[a.seconds.field] = p.seconds;
  if (p.seed !== undefined) r.seed = p.seed;
  if (p.taskRoute) r.route = p.taskRoute;
  if (Object.keys(options).length) r.options = options;
  return r;
}

async function run(job, m, p, { onProgress, signal, place }) {
  const it = audiocatalog.item(m.family);
  const a = it ? it.audio : null;
  const t0 = Date.now();
  // 이 엔진은 진행률을 알려 주지 않는다: 무엇을 하는 중인지만 보여 준다
  const tell = (stage, text) => onProgress && onProgress({ stage, text, step: 0, steps: 0, unit: '', percent: 0 });
  tell('starting', '소리 엔진을 켜는 중');
  await audio.ensure(signal);
  tell('working', WORK[p.mode] || '만드는 중');
  const r = await audio.run(m, p.mode, buildRequest(p, a), { signal });
  const voice = p.voice && a ? (a.voices.find((v) => v.id === p.voice) || {}).label || p.voice : '';
  const meta = {
    ...place,
    model: m.id,
    modelName: m.name,
    quant: m.quant || '',
    task: p.mode,
    prompt: p.text || '',
    voice: p.voice || '',
    voiceLabel: voice,
    language: p.language || r.language || '',
    instruct: p.instruct || '',
    refText: p.refText || '',
    refName: p.refName || '',
    audioName: p.audioName || '',
    lyrics: p.lyrics || '',
    speed: p.speed === undefined ? null : p.speed,
    seed: p.seed === undefined ? null : p.seed,
    elapsedMs: Date.now() - t0,
  };
  const recs = [];
  const saveWav = async (buf, id, extra) => {
    const info = wavInfo(buf) || {};
    recs.push(await outputs.save({ kind: 'audio', ext: 'wav', data: buf, id, meta: { ...meta, ...extra, seconds: info.seconds || 0, sampleRate: info.rate || 0, channels: info.channels || 0 } }));
  };
  if (r.audio) await saveWav(r.audio, job.id, {});
  for (const o of r.named) {
    const n = recs.length;
    await saveWav(o.audio, n ? `${job.id}-${n + 1}` : job.id, { label: STEM[o.id.toLowerCase()] || o.id, stem: o.id });
  }
  if (!recs.length && r.text.trim()) {
    const text = r.text.trim();
    recs.push(await outputs.save({ kind: 'audio', ext: 'txt', data: Buffer.from(text + '\n', 'utf8'), id: job.id, meta: { ...meta, text: text.slice(0, 200000), language: r.language || p.language || '' } }));
  }
  if (!recs.length) throw new Error(p.mode === 'asr' ? '받아 적을 말소리를 찾지 못했습니다.' : '엔진이 결과를 돌려주지 않았습니다.');
  return recs;
}

module.exports = { normalize, run, buildRequest, wavInfo, wavInput, WORK };

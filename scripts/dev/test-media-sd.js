// 확인: 이미지 · 영상 만들기의 흐름(media/index.js → jobs → sd → outputs)과 GPU 교대.
// 가짜 sd-server(scripts/dev/fake-sd.js 를 node 로 띄움)로 하므로 진짜 엔진 · 모델 · GPU 를 쓰지 않는다.
//   node scripts/dev/test-media-sd.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { runner } = require('./media-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-sd-test-' + Date.now());
fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
for (const k of Object.keys(process.env)) if (/^(SLUAGENT_MEDIA_|FAKE_SD_)/.test(k)) delete process.env[k];
process.env.SLUAGENT_MEDIA_EXE_SD = process.execPath; // "엔진 실행 파일" = node
process.env.SLUAGENT_MEDIA_PREARGS_SD = JSON.stringify([path.join(__dirname, 'fake-sd.js')]);
process.env.FAKE_SD_LOG = path.join(tmp, 'fake.log');
process.env.FAKE_SD_STEP_MS = '40';

const media = require('../../src/main/media');
const paths = require('../../src/main/media/paths');
const store = require('../../src/main/media/store');
const outputs = require('../../src/main/media/outputs');
const sd = require('../../src/main/media/sd');
const jobs = require('../../src/main/media/jobs');

const T = runner('test-media-sd');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const events = [];
const chat = { busyNow: false, loadedNow: [], unloaded: [], busy: () => chat.busyNow, loaded: async () => chat.loadedNow.map((name) => ({ name })), unload: async (name) => chat.unloaded.push(name), addProcs: (p) => (chat.procs = p) };
const fakeLog = () =>
  fs.existsSync(process.env.FAKE_SD_LOG)
    ? fs
        .readFileSync(process.env.FAKE_SD_LOG, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// 작업이 끝날 때까지 기다린다 → 마지막 상태
async function finish(timeout = 20000) {
  const t0 = Date.now();
  for (;;) {
    const j = media.job();
    if (j && j.status !== 'running') return j;
    if (Date.now() - t0 > timeout) throw new Error('작업이 끝나지 않는다: ' + JSON.stringify(j));
    await sleep(20);
  }
}

async function addModel(id, kind, recipe, slots) {
  const files = [];
  for (const rel of Object.values(slots)) {
    const abs = store.absOf('sd', rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'model:' + rel);
    files.push({ rel, size: fs.statSync(abs).size, sha256: '', repo: 'x/y', path: rel, revision: 'r' });
  }
  return store.add({ id, kind, engine: 'sd', family: id.split('/')[1], name: 'Test ' + id, quant: 'Q4_0', recipe, slots, files });
}

(async () => {
  media.init({ userData: path.join(tmp, 'user'), engine: chat, send: (ch, payload) => events.push([ch, payload]) });
  media.applyConfig({ idleMinutes: 5 });
  sd.configure({ pollMs: 25 });
  const IMG = 'sd/sd15/Q4_0';
  const VID = 'sd/wan/Q4_0';
  await addModel(IMG, 'image', 'sd1-checkpoint', { model: 'checkpoints/a__b/sd15-Q4_0.gguf' });
  await addModel(VID, 'video', 'wan22-ti2v-5b', { diffusion_model: 'diffusion_models/a__w/wan-Q4_0.gguf', t5xxl: 'text_encoders/a__t/umt5.gguf', vae: 'vae/a__v/wan_vae.safetensors' });

  await T.test('상태: 엔진 둘과 결과 폴더를 알려 준다', async () => {
    const st = await media.status();
    assert.strictEqual(st.engines.sd.state, 'ready');
    assert.ok(['missing', 'ready', 'error'].includes(st.engines.audio.state));
    assert.strictEqual(st.job, null);
    assert.ok(st.outputsDir.endsWith('outputs'));
  });

  await T.test('이미지 만들기: 진행 알림 → 저장, 크기는 모델이 받는 배수로 맞춘다', async () => {
    events.length = 0;
    const first = await media.generate({ model: IMG, prompt: '  빨간 사과  ', negative: 'blurry', width: 500, height: 300, steps: 6, cfg: 6.5, seed: 1234 });
    assert.strictEqual(first.status, 'running');
    assert.deepStrictEqual([first.params.width, first.params.height, first.params.steps, first.params.seed], [512, 320, 6, 1234]);
    assert.strictEqual(first.params.prompt, '빨간 사과');
    const j = await finish();
    assert.strictEqual(j.status, 'done', j.error);
    assert.strictEqual(j.percent, 100);
    assert.strictEqual(j.outputs.length, 1);
    const rec = j.outputs[0];
    assert.deepStrictEqual([rec.kind, rec.ext, rec.seed, rec.width, rec.height, rec.task, rec.model], ['image', 'png', 1234, 512, 320, 't2i', IMG]);
    assert.match(rec.url, /^sluagent-media:\/\/out\/image\/\d{8}-\d{6}-[0-9a-f]{4}\.png$/);
    const file = outputs.resolveUrl(rec.url);
    assert.strictEqual(fs.readFileSync(file.file).subarray(1, 4).toString(), 'PNG');
    assert.strictEqual(file.mime, 'image/png');
    const jobEvents = events.filter(([ch]) => ch === 'media:job').map(([, p]) => p);
    assert.ok(jobEvents.some((p) => p.stage === 'sampling' && p.steps === 6 && p.percent > 10 && p.percent < 95), '그리는 중 알림이 없다');
    assert.ok(jobEvents.some((p) => p.preview && p.preview.startsWith('data:image/png;base64,')), '미리 보기가 없다');
    assert.ok(jobEvents.every((p, i) => i === 0 || p.percent >= jobEvents[i - 1].percent), '진행률이 뒤로 갔다');
    assert.strictEqual(jobEvents[jobEvents.length - 1].preview, null);
    assert.ok(events.some(([ch, p]) => ch === 'media:changed' && p.outputs === 'image'));
    const sub = fakeLog().filter((l) => l.event === 'submit').pop();
    assert.strictEqual(sub.path, '/sdcpp/v1/img_gen');
    assert.deepStrictEqual(sub.body.model, { recipe: 'sd1-checkpoint', models: { model: 'checkpoints/a__b/sd15-Q4_0.gguf' } });
    assert.deepStrictEqual([sub.body.width, sub.body.height, sub.body.seed, sub.body.batch_count, sub.body.sample_params.sample_steps, sub.body.sample_params.guidance.txt_cfg, sub.body.preview], [512, 320, 1234, 1, 6, 6.5, 'proj']);
    assert.strictEqual(sub.body.sample_params.flow_shift, undefined, 'SD 1.x 에 flow_shift 를 보냈다');
    // 서버 인자: 경로는 모두 상대 경로, 키는 파일로
    const start = fakeLog().find((l) => l.event === 'start');
    assert.deepStrictEqual(start.args.slice(0, 2), ['--model-dir', 'models/sd']);
    assert.ok(start.args.includes('--no-media-view') && start.args.includes('--api-key-file'));
    assert.strictEqual(start.args[start.args.indexOf('--weight-residency-ttl') + 1], '300');
    assert.ok(!fs.existsSync(path.join(paths.runDir(), 'sd-key.txt')), '키 파일을 지우지 않았다');
  });

  await T.test('여러 장: 시드를 하나씩 올려 따로 저장한다', async () => {
    await media.generate({ model: IMG, prompt: 'cat', steps: 3, count: 3, seed: 10 });
    const j = await finish();
    assert.strictEqual(j.status, 'done', j.error);
    assert.deepStrictEqual(j.outputs.map((o) => o.seed), [10, 11, 12]);
    assert.strictEqual(new Set(j.outputs.map((o) => o.id)).size, 3);
    const list = await media.listOutputs('image');
    assert.strictEqual(list.total, 4);
    assert.ok(list.items[0].createdAt >= list.items[3].createdAt, '새것부터가 아니다');
  });

  await T.test('시드를 주지 않으면 무작위로 정해 기록한다 · 프롬프트가 비면 거절', async () => {
    const a = await media.generate({ model: IMG, prompt: 'x', steps: 2 });
    assert.ok(Number.isInteger(a.params.seed) && a.params.seed >= 0);
    await finish();
    await assert.rejects(() => media.generate({ model: IMG, prompt: '   ' }), /무엇을 만들지/);
    await assert.rejects(() => media.generate({ model: 'sd/none/Q4', prompt: 'x' }), /설치된 모델을 찾을 수 없습니다/);
  });

  await T.test('만드는 중에는 하나 더 시작하지 못하고, 대화도 기다리라고 알린다', async () => {
    process.env.FAKE_SD_STEP_MS = '60';
    await sd.stop();
    await media.generate({ model: IMG, prompt: 'slow', steps: 10 });
    for (let i = 0; i < 200 && media.job().stage !== 'sampling'; i++) await sleep(20);
    assert.strictEqual(media.job().stage, 'sampling');
    await assert.rejects(() => media.generate({ model: IMG, prompt: 'second' }), /다른 것을 만드는 중/);
    await assert.rejects(() => media.yieldTo('chat'), (e) => e.code === 'busy' && /만드는 중/.test(e.message));
    await assert.rejects(() => media.removeModel(IMG), /만드는 중에는 제거할 수 없습니다/);
    media.cancel();
    const j = await finish();
    assert.strictEqual(j.status, 'cancelled');
    assert.strictEqual(j.error, '');
    assert.deepStrictEqual(j.outputs, []);
    assert.ok(fakeLog().some((l) => l.event === 'cancel'), '엔진에 중지를 알리지 않았다');
    process.env.FAKE_SD_STEP_MS = '40';
  });

  await T.test('대화가 메모리를 쓰려고 하면 이미지 엔진을 끈다', async () => {
    await media.generate({ model: IMG, prompt: 'x', steps: 2 });
    await finish();
    const [pid] = media.pids();
    assert.ok(pid && alive(pid));
    await media.yieldTo('chat');
    await sleep(200);
    assert.deepStrictEqual(media.pids(), []);
    assert.ok(!alive(pid));
  });

  await T.test('만들기 전에 올라가 있던 대화 모델을 내린다 · 대화가 답하는 중이면 시작하지 않는다', async () => {
    chat.loadedNow = ['gemma:4b'];
    chat.unloaded.length = 0;
    await media.generate({ model: IMG, prompt: 'x', steps: 2 });
    assert.strictEqual((await finish()).status, 'done');
    assert.deepStrictEqual(chat.unloaded, ['gemma:4b']);
    chat.busyNow = true;
    await media.generate({ model: IMG, prompt: 'x', steps: 2 });
    const j = await finish();
    assert.strictEqual(j.status, 'error');
    assert.match(j.error, /대화 모델이 답하는 중/);
    chat.busyNow = false;
    chat.loadedNow = [];
  });

  await T.test('실패: 메모리 부족은 알아듣게 알린다', async () => {
    process.env.FAKE_SD_FAIL = 'oom';
    await sd.stop();
    await media.generate({ model: IMG, prompt: 'x', steps: 8 });
    const j = await finish();
    assert.strictEqual(j.status, 'error');
    assert.match(j.error, /메모리가 부족/);
    assert.deepStrictEqual(j.outputs, []);
  });

  await T.test('실패: 엔진이 도중에 끝나도 멈추지 않고 알리며, 다음에는 다시 띄운다', async () => {
    process.env.FAKE_SD_FAIL = 'exit';
    await sd.stop();
    await media.generate({ model: IMG, prompt: 'x', steps: 8 });
    const j = await finish();
    assert.strictEqual(j.status, 'error');
    assert.match(j.error, /만들지 못했습니다|엔진/);
    delete process.env.FAKE_SD_FAIL;
    await media.generate({ model: IMG, prompt: 'again', steps: 2 });
    assert.strictEqual((await finish()).status, 'done');
  });

  await T.test('실패: 제출이 거절되면 까닭을 알린다 · 모델 파일이 없을 때', async () => {
    process.env.FAKE_SD_FAIL = 'reject';
    await sd.stop();
    await media.generate({ model: IMG, prompt: 'x', steps: 2 });
    let j = await finish();
    assert.strictEqual(j.status, 'error');
    assert.match(j.error, /fake: rejected/);
    delete process.env.FAKE_SD_FAIL;
    await sd.stop();
    const abs = store.absOf('sd', 'checkpoints/a__b/sd15-Q4_0.gguf');
    fs.renameSync(abs, abs + '.gone');
    await media.generate({ model: IMG, prompt: 'x', steps: 2 });
    j = await finish();
    assert.match(j.error, /모델 파일을 찾지 못했습니다/);
    fs.renameSync(abs + '.gone', abs);
  });

  await T.test('영상: 프레임 수를 모델 규칙(4n+1)에 맞추고 영상 파일로 저장한다', async () => {
    const png = 'data:image/png;base64,' + Buffer.from('fake').toString('base64');
    const first = await media.generate({ model: VID, prompt: 'a cat walking', frames: 30, fps: 12, steps: 4, format: 'webm', initImage: png, width: 700, height: 400 });
    assert.deepStrictEqual([first.params.frames, first.params.fps, first.params.task, first.params.width, first.params.height], [33, 12, 'i2v', 704, 416]);
    assert.strictEqual(first.params.initImage, undefined, '큰 입력을 상태에 실었다');
    const j = await finish();
    assert.strictEqual(j.status, 'done', j.error);
    const rec = j.outputs[0];
    assert.deepStrictEqual([rec.kind, rec.ext, rec.frames, rec.fps, rec.mime], ['video', 'webm', 33, 12, 'video/webm']);
    assert.ok(Math.abs(rec.seconds - 2.75) < 0.01);
    const sub = fakeLog().filter((l) => l.event === 'submit').pop();
    assert.strictEqual(sub.path, '/sdcpp/v1/vid_gen');
    assert.deepStrictEqual([sub.body.video_frames, sub.body.fps, sub.body.output_format, sub.body.sample_params.flow_shift], [33, 12, 'webm', 5]);
    assert.ok(sub.body.init_image && sub.body.batch_count === undefined);
    assert.deepStrictEqual(Object.keys(sub.body.model.models).sort(), ['diffusion_model', 't5xxl', 'vae']);
    await assert.rejects(() => media.generate({ model: VID, prompt: 'x', initImage: 'data:text/html;base64,AAAA' }), /PNG · JPEG · WebP/);
  });

  await T.test('요청 다듬기: 범위를 벗어난 값은 모델의 기본값 · 한계로', async () => {
    const m = await store.get(IMG);
    const p = jobs.normalizeSd({ prompt: 'x', width: 99999, height: 1, steps: 0, cfg: 'abc', count: 50, sampler: 'bad name!', strength: 9 }, m);
    assert.deepStrictEqual([p.width, p.height, p.steps, p.cfg, p.count, p.sampler, p.strength], [4096, 64, 1, 7.5, 8, 'euler_a', 1]);
    const v = jobs.normalizeSd({ prompt: 'x', frames: 1 }, await store.get(VID));
    assert.deepStrictEqual([v.frames, v.fps, v.format, v.task], [1, 16, 'webm', 't2v']);
    assert.strictEqual(jobs.normalizeSd({ prompt: 'x', frames: 34 }, await store.get(VID)).frames, 37);
  });

  await T.test('결과: 지우기 · 전용 주소는 결과 폴더 밖을 내주지 않는다', async () => {
    const list = await media.listOutputs('image', { limit: 2 });
    assert.strictEqual(list.items.length, 2);
    const victim = list.items[0];
    assert.strictEqual(await media.removeOutput('image', victim.id), true);
    assert.ok(!fs.existsSync(outputs.fileOf(victim)));
    assert.strictEqual(await media.removeOutput('image', victim.id), false);
    assert.strictEqual((await media.listOutputs('image')).total, list.total - 1);
    for (const bad of ['sluagent-media://out/image/..%2F..%2Fsecret.png', 'sluagent-media://out/image/a%5Cb.png', 'sluagent-media://out/other/x.png', 'sluagent-media://else/image/x.png', 'file:///c:/x.png', `sluagent-media://out/image/${victim.id}.json`, 'sluagent-media://out/image/sub/x.png']) {
      assert.strictEqual(outputs.resolveUrl(bad), null, bad);
    }
    await assert.rejects(() => media.outputFile('image', '../x'), /결과를 찾을 수 없습니다/);
  });

  await T.test('앱 설정 · 리소스 표시가 쓰는 것: 엔진 로그 · 폴더 · 다시 설치 · 프로세스', async () => {
    await media.generate({ model: IMG, prompt: 'x', steps: 2 });
    await finish();
    // 리소스 표시: 이름으로 찾고 PID 로 거른다
    assert.deepStrictEqual(chat.procs.names, ['sd-server*', 'audiocpp_server*']);
    assert.ok(media.pids().length === 1 && alive(media.pids()[0]));
    assert.deepStrictEqual(chat.procs.pids(), media.pids());
    // 엔진 로그: 떠 있으면 지금 것, 꺼진 뒤에는 지난 실행의 파일
    const live = await media.engineLog('sd');
    assert.ok(/listening on: http:\/\/127\.0\.0\.1/.test(live), live);
    await sd.stop();
    assert.ok(/listening on: http:\/\/127\.0\.0\.1/.test(await media.engineLog("sd")), '꺼진 뒤에도 지난 로그를 보여 준다');
    assert.strictEqual(await media.engineLog('audio'), '', '쓴 적 없는 엔진은 빈 글');
    await assert.rejects(() => media.engineLog('nope'));
    // 폴더
    assert.strictEqual(media.folderOf('loras'), path.join(tmp, 'home', 'media', 'models', 'sd', 'loras'));
    assert.strictEqual(media.folderOf('models'), path.join(tmp, 'home', 'media', 'models'));
    assert.strictEqual(media.folderOf('logs'), path.join(tmp, 'home', 'media', 'logs'));
    assert.strictEqual(media.folderOf('outputs'), path.join(tmp, 'home', 'outputs'));
    assert.throws(() => media.folderOf('../..'), /알 수 없는 폴더/);
    // 다시 설치: 따로 지정한 실행 파일(시험)에서는 받지 않는다 · 만드는 중에는 거절
    await assert.rejects(() => media.reinstallEngine('sd'), /지정한 실행 파일/);
    await assert.rejects(() => media.reinstallEngine('nope'));
  });

  await T.test('모델 제거: 엔진을 끄고 파일을 지운다 · 종료하면 프로세스가 남지 않는다', async () => {
    await media.generate({ model: IMG, prompt: 'x', steps: 2 });
    await finish();
    const [pid] = media.pids();
    const r = await media.removeModel(IMG);
    assert.strictEqual(r.removed, 1);
    assert.ok(!alive(pid), '엔진이 파일을 잡은 채 떠 있다');
    assert.strictEqual((await media.models('image')).length, 0);
    await media.generate({ model: VID, prompt: 'x', steps: 30 });
    await sleep(200);
    const [pid2] = media.pids();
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

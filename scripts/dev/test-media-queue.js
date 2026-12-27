// 확인: 만들기 대기열(media/queue.js) — 장수 제한 없음 · 차례 · 일시정지와 이어가기 · 건너뛰기 · 빼기 · 잇단 실패 · 껐다 켜기 · 디스크 부족.
// 가짜 sd-server(fake-sd.js)로 하므로 진짜 엔진 · 모델 · GPU 를 쓰지 않는다.
//   node scripts/dev/test-media-queue.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');
const { runner } = require('./media-fakes');

const [, , role, home] = process.argv; // 'crash' | 'quit': 껐다 켜기 시험에서 "먼저 켜진 앱" 노릇을 하는 자식 프로세스
const tmp = role ? path.dirname(home) : path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-queue-test-' + Date.now());
fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
process.env.SLUAGENT_HOME = home || path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
process.env.SLUAGENT_HF_BASE = 'http://127.0.0.1:9'; // 어쩌다 부르더라도 밖으로 나가지 않게
process.env.SLUAGENT_ENGINE_VARIANT = 'cpu'; // 이 PC 의 그래픽카드를 알아보지 않는다
for (const k of Object.keys(process.env)) if (/^(SLUAGENT_MEDIA_|FAKE_SD_)/.test(k)) delete process.env[k];
process.env.SLUAGENT_MEDIA_EXE_SD = process.execPath;
process.env.SLUAGENT_MEDIA_PREARGS_SD = JSON.stringify([path.join(__dirname, 'fake-sd.js')]);
process.env.FAKE_SD_LOG = path.join(tmp, 'fake.log');
process.env.FAKE_SD_STEP_MS = '15';

const media = require('../../src/main/media');
const queue = require('../../src/main/media/queue');
const paths = require('../../src/main/media/paths');
const store = require('../../src/main/media/store');
const sd = require('../../src/main/media/sd');

const T = runner('test-media-queue');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IMG = 'sd/qwen-image-edit-2511/Q4_0'; // 그림을 넣어 고치는 모델(넣은 그림이 껐다 켜도 남는지 본다)
const VID = 'sd/wan/Q4_0';
const PIC = 'data:image/png;base64,' + Buffer.from('picture-one').toString('base64');
const events = [];
const chat = { busyNow: false, busy: () => chat.busyNow, loaded: async () => [], unload: async () => {}, addProcs: () => {} };
const submits = () =>
  fs.existsSync(process.env.FAKE_SD_LOG)
    ? fs.readFileSync(process.env.FAKE_SD_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.event === 'submit')
    : [];
async function until(fn, what, ms = 40000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(5)) if (await fn()) return;
  throw new Error('기다려도 되지 않는다: ' + what + ' · ' + JSON.stringify(media.queue()));
}
const idle = () => until(() => !media.busy(), '대기열이 끝난다');
const make = (prompt, more) => media.generate({ model: IMG, prompt, refImages: [PIC], steps: 2, seed: 100, ...more });
const list = async (q) => (await media.listOutputs('image', { q, sort: 'old', limit: 500 })).items;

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

async function start() {
  media.init({ userData: path.join(tmp, 'user'), engine: chat, send: (ch, payload) => events.push([ch, payload]) });
  sd.configure({ pollMs: 10, lowVram: async () => false });
  await media.status();
}

(async () => {
  if (role) {
    await start();
    await make(role + '-one', { count: 5 });
    await make(role + '-two', { count: 2, seed: 900 });
    await until(async () => (await list(role + '-one')).length === 2, '두 장');
    if (role === 'quit') await media.shutdown(); // 앱을 끈 경우. crash 는 정리할 틈 없이 죽은 경우다
    process.exit(0);
  }

  // ---------- 껐다 켜기: 아직 아무것도 하지 않은 지금 프로세스가 "다시 켠 앱"이 된다 ----------
  await addModel(IMG, 'image', 'qwen-image-edit-2511', { diffusion_model: 'diffusion_models/a__e/qe.gguf', llm: 'text_encoders/a__e/enc.gguf', vae: 'vae/a__e/v.safetensors' });
  await addModel(VID, 'video', 'wan22-ti2v-5b', { diffusion_model: 'diffusion_models/a__w/wan.gguf', t5xxl: 'text_encoders/a__t/umt5.gguf', vae: 'vae/a__v/wan.safetensors' });
  const first = spawnSync(process.execPath, [__filename, 'crash', process.env.SLUAGENT_HOME], { encoding: 'utf8', timeout: 40000 });
  await start();

  await T.test('만들다가 앱이 죽어도 남은 것은 그대로 있고, 다시 켜면 멈춘 채로 기다린다', async () => {
    assert.strictEqual(first.status, 0, first.stderr);
    const q = media.queue();
    assert.deepStrictEqual([q.active, q.paused, q.waiting, q.batches.map((b) => [b.title, b.left])], [false, true, 5, [['crash-one', 3], ['crash-two', 2]]]);
    assert.match(q.reason, /꺼지면서/);
    await sleep(200);
    assert.strictEqual((await list('crash-one')).length, 2, '저절로 시작했다');
  });

  await T.test('이어가면 빠지거나 겹치는 것 없이 끝까지 만들고, 넣었던 그림도 그대로 쓴다', async () => {
    const before = submits().length;
    await media.control('resume');
    await idle();
    assert.deepStrictEqual((await list('crash-one')).map((o) => o.seed), [100, 101, 102, 103, 104]);
    assert.deepStrictEqual((await list('crash-two')).map((o) => o.seed), [900, 901]);
    assert.ok(submits().slice(before).every((s) => s.body.ref_images.length === 1), '그림이 빠졌다');
    assert.deepStrictEqual(fs.readdirSync(paths.queueDir()), ['queue.json'], '끝난 요청의 파일이 남았다');
    assert.deepStrictEqual([media.queue().paused, media.queue().waiting], [false, 0]);
  });

  await T.test('앱을 끄면 만들던 장은 세지 않는다(다음에 그 장부터 다시)', async () => {
    const r = spawnSync(process.execPath, [__filename, 'quit', process.env.SLUAGENT_HOME], { encoding: 'utf8', timeout: 40000 });
    assert.strictEqual(r.status, 0, r.stderr);
    const j = JSON.parse(fs.readFileSync(path.join(paths.queueDir(), 'queue.json'), 'utf8'));
    const made = (await list('quit-one')).length;
    assert.deepStrictEqual([j.batches[0].next, j.batches[0].total, j.batches[1].next], [made, 5, 0]);
    for (const n of fs.readdirSync(paths.queueDir())) fs.rmSync(path.join(paths.queueDir(), n)); // 이 프로세스의 대기열은 비어 있다
  });

  // ---------- 차례 ----------
  await T.test('여덟 장을 넘겨도 된다: 한 장이 끝날 때마다 저장하고, 몇 번째인지 알려 준다', async () => {
    events.length = 0;
    const { job } = await make('스무장', { count: 20, seed: 1 });
    assert.deepStrictEqual([job.status, job.batch.index, job.batch.total], ['running', 0, 20]);
    await until(async () => (await list('스무장')).length === 3, '세 장');
    assert.ok(media.queue().waiting >= 15 && media.job().status === 'running');
    await idle();
    assert.deepStrictEqual((await list('스무장')).map((o) => o.seed), Array.from({ length: 20 }, (_, i) => i + 1));
    const seen = events.filter(([ch]) => ch === 'media:job').map(([, j]) => j);
    assert.deepStrictEqual([...new Set(seen.map((j) => j.batch.index))].slice(0, 20), Array.from({ length: 20 }, (_, i) => i));
    assert.strictEqual(seen.filter((j) => j.status !== 'running').length, 1, '한 장마다 "완료"로 깜박인다');
    const end = media.job();
    assert.deepStrictEqual([end.status, end.batch.done, end.batch.failed, end.outputs.map((o) => o.seed)], ['done', 20, 0, [17, 18, 19, 20]]);
  });

  await T.test('만드는 중에 넣은 것은 넣은 차례대로 만든다 · 종류가 섞여도 된다', async () => {
    const before = submits().length;
    chat.busyNow = true; // 셋을 다 넣기 전에 첫 장이 끝나 버리지 않게(대화가 끝나기를 기다린다)
    try {
      const a = await make('첫째', { count: 2, seed: 10 });
      const b = await media.generate({ model: VID, prompt: '둘째 영상', steps: 2, seed: 20 });
      const c = await make('셋째', { seed: 30 });
      assert.deepStrictEqual([a.ahead, b.ahead, c.ahead], [0, 2, 3]);
      assert.deepStrictEqual(media.queue().batches.map((x) => [x.kind, x.title]), [['image', '첫째'], ['video', '둘째 영상'], ['image', '셋째']]);
    } finally {
      chat.busyNow = false;
    }
    await idle();
    assert.deepStrictEqual(submits().slice(before).map((s) => s.body.seed), [10, 11, 20, 30]);
  });

  await T.test('남은 시간: 만들어 본 설정이면 어림하고, 처음 보는 설정이 섞이면 말하지 않는다', async () => {
    await make('시간', { count: 6 });
    await until(async () => media.queue().etaAt !== null, '어림');
    const left = media.queue().etaAt - Date.now();
    assert.ok(left > 0 && left < 20000, left);
    await make('처음 보는 크기', { width: 512, height: 512 });
    assert.strictEqual(media.queue().etaAt, null);
    await media.control('stop');
    await idle();
  });

  // ---------- 멈추기 ----------
  await T.test('일시정지: 만들던 장은 마치고 멈춘다 · 그동안 그래픽카드를 비우고 대화할 수 있다 · 이어가면 다음 장부터', async () => {
    await make('멈춤', { count: 6, seed: 50 });
    await until(async () => (await list('멈춤')).length === 2, '두 장');
    await assert.rejects(() => media.yieldTo('chat'), /대기열에 \d+개가 더 있습니다/);
    await media.control('pause');
    assert.deepStrictEqual([media.queue().paused, media.queue().active], [true, true]);
    await assert.rejects(() => media.yieldTo('chat'), /이것만 끝나면 멈추니/);
    await idle();
    const made = (await list('멈춤')).length;
    assert.ok(made === 2 || made === 3);
    assert.deepStrictEqual([media.queue().waiting, media.job().status, media.pids()], [6 - made, 'done', []]);
    await media.yieldTo('chat');
    await sleep(150);
    assert.strictEqual((await list('멈춤')).length, made, '멈췄는데 더 만들었다');
    await media.control('resume');
    await idle();
    assert.deepStrictEqual((await list('멈춤')).map((o) => o.seed), [50, 51, 52, 53, 54, 55]);
  });

  await T.test('건너뛰기: 지금 것만 버리고 다음 것으로', async () => {
    process.env.FAKE_SD_STEP_MS = '60';
    await sd.stop();
    await make('건너뜀', { count: 3, seed: 70, steps: 6 });
    await until(() => media.job().stage === 'sampling', '그리는 중');
    await media.control('skip');
    await until(() => media.job().batch.index === 1, '다음 장');
    process.env.FAKE_SD_STEP_MS = '15';
    await idle();
    assert.deepStrictEqual((await list('건너뜀')).map((o) => o.seed), [71, 72]);
    await sd.stop();
  });

  await T.test('빼기 · 대기 취소 · 모두 중지: 이미 만든 것은 남는다', async () => {
    await make('aaa', { count: 4, seed: 1 });
    await make('bbb', { count: 3, seed: 1 });
    await make('ccc', { count: 2, seed: 1 });
    await media.control('drop', media.queue().batches.find((b) => b.title === 'bbb').id);
    assert.deepStrictEqual(media.queue().batches.map((b) => b.title), ['aaa', 'ccc']);
    await media.control('clear'); // 만들고 있던 한 장은 마친다
    assert.strictEqual(media.queue().waiting, 0);
    await idle();
    assert.deepStrictEqual([(await list('aaa')).length, (await list('bbb')).length, (await list('ccc')).length], [1, 0, 0]);
    assert.strictEqual(media.job().status, 'done');
    process.env.FAKE_SD_STEP_MS = '50';
    await sd.stop();
    await make('ddd', { count: 9, seed: 1, steps: 6 });
    await until(() => media.job().batch.index === 1 && media.job().stage === 'sampling', '둘째 장을 그리는 중');
    await media.control('stop');
    await idle();
    process.env.FAKE_SD_STEP_MS = '15';
    await sd.stop();
    const j = media.job();
    assert.deepStrictEqual([j.status, j.error, media.queue().waiting, j.outputs.length], ['cancelled', '', 0, Math.min(4, (await list('ddd')).length)]);
    assert.deepStrictEqual(fs.readdirSync(paths.queueDir()), ['queue.json']);
    await assert.rejects(() => media.control('fly'), /알 수 없는 명령/);
  });

  // ---------- 잘못됐을 때 ----------
  await T.test('세 번 잇달아 실패하면 멈추고 까닭을 알린다 · 고친 뒤 이어가면 남은 것을 만든다', async () => {
    process.env.FAKE_SD_FAIL = 'oom';
    await sd.stop();
    await make('실패', { count: 6, seed: 1, steps: 4 });
    await idle();
    const q = media.queue();
    assert.deepStrictEqual([q.paused, q.waiting, q.batches[0].failed], [true, 6, 0], '실패한 것을 만든 셈 쳤다');
    assert.match(q.reason, /3번 잇달아 실패해 멈췄습니다.*메모리가 부족/);
    assert.deepStrictEqual([media.job().status, /메모리가 부족/.test(media.job().error)], ['error', true]);
    delete process.env.FAKE_SD_FAIL;
    await sd.stop();
    await media.control('resume');
    await idle();
    assert.deepStrictEqual((await list('실패')).map((o) => o.seed), [1, 2, 3, 4, 5, 6], '실패했던 것부터 다시 만들어야 한다');
    assert.deepStrictEqual([media.job().status, media.job().batch.done, media.job().batch.failed], ['done', 6, 0]);
  });

  await T.test('통째로는 메모리에 들어가지 않는 모델도 한 장도 잃지 않고 끝까지 만든다(첫 장만 두 번 한다)', async () => {
    process.env.FAKE_SD_FAIL = 'tight';
    await sd.stop();
    sd.configure({ lowVram: async () => false }); // 앞에서 메모리가 모자랐던 모델이라는 것을 잊게 한다
    try {
      const before = submits().length;
      await make('빠듯', { count: 5, seed: 1, steps: 4 });
      await idle();
      const q = media.queue();
      assert.deepStrictEqual([q.paused, q.waiting, q.troubles, media.job().status, media.job().batch.done], [false, 0, [], 'done', 5], q.reason);
      assert.deepStrictEqual((await list('빠듯')).map((o) => o.seed), [1, 2, 3, 4, 5]);
      assert.deepStrictEqual(submits().slice(before).map((s) => s.body.seed), [1, 1, 2, 3, 4, 5]);
    } finally {
      delete process.env.FAKE_SD_FAIL;
      await media.control('stop');
      await idle();
      await sd.stop();
    }
  });

  await T.test('가운데 것이 실패해도 다음 것은 만들고, 무엇이 왜 안 됐는지 남긴다', async () => {
    const GONE = 'sd/qwen-image-21/Q4_0';
    await addModel(GONE, 'image', 'qwen-image-21', { diffusion_model: 'diffusion_models/a__g/gone.gguf', llm: 'text_encoders/a__e/enc.gguf', vae: 'vae/a__e/v.safetensors' });
    await make('before', { count: 2 });
    await media.generate({ model: GONE, prompt: 'broken one', steps: 2 });
    await make('after');
    fs.rmSync(store.absOf('sd', 'diffusion_models/a__g/gone.gguf'));
    await idle();
    assert.deepStrictEqual([(await list('before')).length, (await list('broken')).length, (await list('after')).length], [2, 0, 1]);
    const [t, ...rest] = media.queue().troubles;
    assert.deepStrictEqual([t.title, t.failed, t.total, rest.length, media.job().status], ['broken one', 1, 1, 0, 'done']);
    assert.match(t.error, /모델 파일을 찾지 못했습니다/);
    // 앱을 다시 켜도 남아 있고(창을 닫고 만들었을 때), 치우거나 새로 시작하면 사라진다
    await queue.init({});
    assert.strictEqual(media.queue().troubles.length, 1);
    await media.control('forget');
    assert.strictEqual(media.queue().troubles.length, 0);
    await media.removeModel(GONE);
  });

  await T.test('적어 둔 요청이 사라졌어도 멈춰 서지 않는다', async () => {
    await make('one', { count: 2 });
    await make('lost', { count: 3 });
    const lost = media.queue().batches[1].id;
    fs.rmSync(path.join(paths.queueDir(), lost + '.json'));
    await idle();
    assert.deepStrictEqual([media.queue().troubles.map((t) => [t.title, t.failed]), media.job().status], [[['lost', 3]], 'done'], '마지막 것이 끝난 모습이 되지 않았다');
    await media.yieldTo('chat');
  });

  await T.test('차례를 적은 파일이 깨져도(전원이 나갔을 때) 남은 요청을 지우지 않고 되살린다', async () => {
    await make('keep-a', { count: 4, seed: 11 });
    await make('keep-b', { count: 2, seed: 21 });
    await until(async () => (await list('keep-a')).length === 1, '한 장');
    await media.control('pause');
    await idle();
    const done = (await list('keep-a')).length;
    fs.writeFileSync(path.join(paths.queueDir(), 'queue.json'), Buffer.alloc(300)); // 0 으로 채워진 파일
    await queue.init({});
    const q = media.queue();
    assert.deepStrictEqual([q.paused, q.batches.map((b) => [b.title, b.left])], [true, [['keep-a', 4 - done], ['keep-b', 2]]]);
    await media.control('resume');
    await idle();
    assert.deepStrictEqual([(await list('keep-a')).map((o) => o.seed), (await list('keep-b')).map((o) => o.seed)], [[11, 12, 13, 14], [21, 22]]);
  });

  await T.test('다음 요청을 읽는 사이에 모두 중지해도 더 만들지 않는다 · 상태가 어긋나지 않는다', async () => {
    const fsp = require('fs/promises');
    const real = fsp.readFile;
    await make('first');
    await make('second', { count: 3, width: 512, height: 512 });
    let reading = false;
    fsp.readFile = async (f, ...a) => {
      if (String(f).includes('queue')) {
        reading = true;
        await sleep(300);
      }
      return real(f, ...a);
    };
    try {
      await until(() => reading, '둘째 요청을 읽는 중');
      const q = await media.control('stop');
      assert.deepStrictEqual([q.waiting, q.batches.length], [0, 0]);
      await idle();
      assert.deepStrictEqual([(await list('second')).length, media.queue().waiting, media.job().status], [0, 0, 'done']);
    } finally {
      fsp.readFile = real;
    }
  });

  await T.test('멈춘 채로 모두 중지한 뒤의 새 요청은 바로 시작한다 · 버린 결과는 끝난 모습에 다시 나오지 않는다', async () => {
    await make('old', { count: 5 });
    await media.control('pause');
    await media.control('stop');
    await make('fresh', { count: 3 });
    assert.strictEqual(media.queue().paused, false);
    await until(async () => (await list('fresh')).length === 1, '한 장');
    const [gone] = await list('fresh');
    await media.markOutputs('image', gone.id, { trashed: true });
    await idle();
    assert.deepStrictEqual([media.job().batch.done, media.job().outputs.length, media.job().outputs.some((o) => o.id === gone.id)], [3, 2, false]);
  });

  await T.test('끄려다 못 끈 앱(업데이트 실패)에서도 이어갈 수 있고, 대화도 막히지 않는다', async () => {
    await make('close', { count: 4, seed: 1, steps: 6 });
    await until(() => media.job().stage === 'sampling', '그리는 중');
    await queue.close();
    const q = media.queue();
    assert.deepStrictEqual([q.active, q.paused, q.waiting, media.job().status], [false, true, 4, 'cancelled']);
    await media.yieldTo('chat');
    await media.control('resume');
    await idle();
    assert.deepStrictEqual((await list('close')).map((o) => o.seed), [1, 2, 3, 4]);
  });

  await T.test('대기열이 쓰는 LoRA 는 지우지 못한다', async () => {
    const dir = media.folderOf('loras');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'style.safetensors'), 'x');
    await make('with lora', { count: 3, loras: [{ file: 'style.safetensors', weight: 1 }] });
    await assert.rejects(() => media.removeLora('style.safetensors'), /대기열에 있는 것이 이 LoRA 를 씁니다/);
    await media.control('stop');
    await idle();
    await media.removeLora('style.safetensors');
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  });

  await T.test('만들 것이 남은 모델은 제거하지 못한다', async () => {
    await make('쓰는 중', { count: 3 });
    await media.control('pause');
    await idle();
    await assert.rejects(() => media.removeModel(IMG), /대기열에 있어서 제거할 수 없습니다/);
    await media.control('clear');
    assert.strictEqual(media.queue().paused, false, '비었으면 멈춤도 풀린다');
  });

  await T.test('디스크: 들어갈 만큼만 예약받고, 만들다가 모자라면 멈춘다', async () => {
    const MiB = 1024 * 1024;
    let free = 1024 * MiB + 1024 * 1024 * 3 * 10 + 5; // 1GB 를 남기고 1024×1024 그림 열 장이 들어갈 자리
    await queue.init({ free: async () => free });
    const big = { width: 1024, height: 1024 };
    await assert.rejects(() => make('많이', { ...big, count: 500 }), /약 10장까지/);
    free = 900 * MiB;
    await assert.rejects(() => make('많이', big), /공간이 부족/);
    free = 2048 * MiB;
    await make('모자람', { count: 4, seed: 1 });
    free = 100 * MiB;
    await idle();
    assert.deepStrictEqual([media.queue().paused, media.queue().waiting, (await list('모자람')).length], [true, 3, 1]);
    assert.match(media.queue().reason, /공간이 부족해 멈췄습니다/);
    free = 2048 * MiB;
    await media.control('stop');
  });

  await media.shutdown();
  const failed = T.done();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

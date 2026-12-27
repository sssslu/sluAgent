// 확인: 미디어 모델 목록(catalog) · 설치(install) · 기록(store).
// 가짜 Hugging Face 서버로 한다 — 실제 모델을 받지 않는다.
//   node scripts/dev/test-media-install.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { fakeHF, listen, runner } = require('./media-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-install-test-' + Date.now());
fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');

const FAMILIES = [
  { id: 'fam-a', kind: 'image', name: 'Fam A', license: 'apache-2.0', recipe: 'z-image-turbo', main: { slot: 'diffusion_model', category: 'diffusion_models', repo: 'own/a-gguf', dir: '', match: '^a-(Q\\d\\w*)\\.gguf$' }, parts: [{ slot: 'llm', label: '글 인코더', category: 'text_encoders', repo: 'enc/shared', path: 'enc-Q4.gguf' }, { slot: 'vae', label: 'VAE', category: 'vae', repo: 'vae/repo', path: 'split/vae/ae.safetensors' }], params: { steps: 8 } },
  { id: 'fam-b', kind: 'image', name: 'Fam B', license: 'apache-2.0', recipe: 'z-image-turbo', main: { slot: 'diffusion_model', category: 'diffusion_models', repo: 'own/b-gguf', dir: 'gguf', match: '^b-(Q\\d\\w*)\\.gguf$' }, parts: [{ slot: 'llm', category: 'text_encoders', repo: 'enc/shared', path: 'enc-Q4.gguf' }, { slot: 'vae', category: 'vae', repo: 'vae/repo', path: 'split/vae/ae.safetensors' }] },
  { id: 'fam-gated', kind: 'image', name: 'Gated', recipe: 'sd1-checkpoint', main: { slot: 'model', category: 'checkpoints', repo: 'own/gated', dir: '', match: '^g-(Q\\w+)\\.gguf$' }, parts: [] },
  { id: 'fam-wan', kind: 'video', name: 'Wan pair', license: 'apache-2.0', recipe: 'wan22-t2v', main: { slot: 'diffusion_model', category: 'diffusion_models', repo: 'own/w-low', dir: '', match: '^low-(Q\\w+)\\.gguf$' }, extra: [{ slot: 'high_noise_diffusion_model', category: 'diffusion_models', repo: 'own/w-high', dir: '', match: '^high-(Q\\w+)\\.gguf$' }], parts: [{ slot: 't5xxl', category: 'text_encoders', repo: 'enc/shared', path: 'umt5.gguf' }, { slot: 'vae', category: 'vae', repo: 'vae/repo', path: 'wan_vae.safetensors' }] },
  { id: 'fam-norecipe', kind: 'image', name: 'No recipe', recipe: 'no-such-recipe', main: { slot: 'model', category: 'checkpoints', repo: 'own/a-gguf', dir: '', match: '^a-(Q\\w+)\\.gguf$' }, parts: [] },
  { id: 'fam-nopart', kind: 'image', name: 'Missing part', recipe: 'z-image-turbo', main: { slot: 'diffusion_model', category: 'diffusion_models', repo: 'own/a-gguf', dir: '', match: '^a-(Q\\w+)\\.gguf$' }, parts: [{ slot: 'llm', category: 'text_encoders', repo: 'enc/shared', path: 'not-there.gguf' }] },
];
const famPath = require.resolve('../../src/main/media/families.json');
require.cache[famPath] = { id: famPath, filename: famPath, loaded: true, exports: FAMILIES };

const paths = require('../../src/main/media/paths');
const catalog = require('../../src/main/media/catalog');
const install = require('../../src/main/media/install');
const store = require('../../src/main/media/store');
const { cancel } = require('../../src/main/abort');
require('../../src/main/request')._test.WAITS.fill(20); // 다시 물어보기 전에 쉬는 시간을 줄인다

const rnd = (n) => crypto.randomBytes(n);
const REPOS = {
  'own/a-gguf': { files: { 'a-Q4_0.gguf': rnd(300000), 'a-Q8_0.gguf': rnd(500000), 'README.md': Buffer.from('x') } },
  'own/b-gguf': { files: { 'gguf/b-Q4_0.gguf': rnd(200000), 'other/b-Q2.gguf': rnd(10) } },
  'own/gated': { gated: true, files: { 'g-Q4_0.gguf': rnd(1000) } },
  'own/w-low': { files: { 'low-Q4_K_M.gguf': rnd(40000), 'low-Q8_0.gguf': rnd(80000) } },
  'own/w-high': { files: { 'high-Q4_K_M.gguf': rnd(41000) } },
  'enc/shared': { files: { 'enc-Q4.gguf': rnd(250000), 'umt5.gguf': rnd(30000) } },
  'vae/repo': { files: { 'split/vae/ae.safetensors': rnd(120000), 'wan_vae.safetensors': rnd(20000) } },
};
const T = runner('test-media-install');
const modelFile = (rel) => path.join(paths.modelsDir('sd'), ...rel.split('/'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 그렇게 될 때까지 기다린다(PC 가 바쁠 수 있어 넉넉히)
async function until(fn, what, ms = 40000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(5)) if (await fn()) return;
  throw new Error('기다려도 되지 않는다: ' + what);
}
// 끝난 모습을 글로: 'ok' · 'cancelled' · 오류 문구
const outcome = (job) => job.then(() => 'ok', (e) => (e.name === 'AbortError' ? 'cancelled' : e.message));
// 설치한 모델과 받던 조각을 모두 치운다
const clear = async () => {
  for (const m of await store.list()) await store.remove(m.id);
  for (const n of fs.readdirSync(paths.downloadsDir())) fs.rmSync(path.join(paths.downloadsDir(), n));
};
// 지금 디스크에 남은 자리가 앱이 늘 남겨 두는 1GB + n 바이트인 것처럼. 받은 만큼 줄어든다
const { statfs } = fs.promises;
function room(n) {
  const size = (f) => {
    try {
      return fs.statSync(f).isFile() && !f.endsWith('.json') ? fs.statSync(f).size : 0;
    } catch {
      return 0; // 그사이 옮겨졌다
    }
  };
  const used = () => ['downloads', 'models'].map((d) => path.join(paths.root(), d)).reduce((sum, d) => sum + fs.readdirSync(d, { recursive: true }).reduce((a, f) => a + size(path.join(d, f)), 0), 0);
  const before = used();
  fs.promises.statfs = async () => ({ bavail: 1024 ** 3 + n - (used() - before), bsize: 1 });
}
// 다른 프로그램(백신 · 백업)이 잡고 있는 것처럼 연다: 닫을 때까지 아무도 이 파일을 열지 못한다(libuv 의 UV_FS_O_EXLOCK — 공유 없이 열기)
const grab = (file) => fs.openSync(file, fs.constants.O_RDWR | 0x10000000);
const hitsOf = (hf, suffix) => [...hf.hits.entries()].filter(([k]) => k.includes('/resolve/') && k.endsWith(suffix)).reduce((n, [, v]) => n + v, 0);

(async () => {
  const hf = await fakeHF(REPOS);
  process.env.SLUAGENT_HF_BASE = hf.base;
  catalog.init(path.join(tmp, 'user'));

  await T.test('목록: 받기 전에는 "아직 확인하지 못했습니다", 받은 뒤에는 양자화 · 크기 · 딸린 파일', async () => {
    const before = catalog.cached();
    assert.strictEqual(before.items.length, FAMILIES.length);
    assert.ok(before.items.every((i) => i.unavailable && !i.variants.length));
    assert.ok(catalog.isStale(before));
    const data = await catalog.refresh();
    const a = data.items.find((i) => i.id === 'fam-a');
    assert.deepStrictEqual(a.variants.map((v) => v.quant), ['Q4_0', 'Q8_0']);
    assert.strictEqual(a.variants[0].size, 300000);
    assert.strictEqual(a.variants[0].sha256.length, 64);
    assert.deepStrictEqual(a.parts.map((p) => [p.slot, p.size]), [['llm', 250000], ['vae', 120000]]);
    assert.strictEqual(a.partsBytes, 370000);
    assert.strictEqual(a.unavailable, '');
    assert.deepStrictEqual(a.tasks, ['t2i', 'i2i']);
    // 레시피의 기본값(1024×1024, cfg 1)에 계열표의 값(steps 8)을 덮는다
    assert.deepStrictEqual([a.defaults.width, a.defaults.height, a.defaults.steps, a.defaults.cfg], [1024, 1024, 8, 1]);
    assert.strictEqual(a.limits.sizeMultiple, 8);
    // 하위 폴더에 있는 파일, 다른 폴더의 것은 보지 않는다
    assert.deepStrictEqual(data.items.find((i) => i.id === 'fam-b').variants.map((v) => v.path), ['gguf/b-Q4_0.gguf']);
    assert.ok(!catalog.isStale(data));
    assert.ok(fs.existsSync(path.join(tmp, 'user', 'media-catalog.json')));
  });

  await T.test('목록: 로그인 필요한 저장소 · 없는 레시피 · 없는 딸린 파일은 까닭과 함께 설치를 막는다', async () => {
    const items = catalog.cached().items;
    assert.match(items.find((i) => i.id === 'fam-gated').unavailable, /로그인/);
    assert.match(items.find((i) => i.id === 'fam-norecipe').unavailable, /레시피/);
    assert.match(items.find((i) => i.id === 'fam-nopart').unavailable, /딸린 파일을 찾지 못했습니다/);
  });

  await T.test('목록: 생성 모델이 둘인 계열은 짝이 있는 양자화만 보여 준다', async () => {
    const w = catalog.item('fam-wan');
    assert.deepStrictEqual(w.variants.map((v) => v.quant), ['Q4_K_M']);
    assert.strictEqual(w.variants[0].bytes, 81000);
    assert.strictEqual(w.variants[0].more[0].slot, 'high_noise_diffusion_model');
    assert.deepStrictEqual(w.tasks, ['t2v']);
    assert.strictEqual(w.limits.frameStep, 4);
    assert.strictEqual(w.defaults.frames, 33);
    const plan = install.sdPlan(w, 'q4_k_m');
    assert.strictEqual(plan.id, 'sd/fam-wan/Q4_K_M');
    assert.deepStrictEqual(Object.keys(plan.slots).sort(), ['diffusion_model', 'high_noise_diffusion_model', 't5xxl', 'vae']);
    assert.strictEqual(plan.slots.high_noise_diffusion_model, 'diffusion_models/own__w-high/high-Q4_K_M.gguf');
  });

  await T.test('목록: 인터넷이 안 되면 예전 목록을 지우지 않는다', async () => {
    process.env.SLUAGENT_HF_BASE = 'http://127.0.0.1:9';
    await assert.rejects(() => catalog.refresh());
    assert.strictEqual(catalog.item('fam-a').variants.length, 2);
    process.env.SLUAGENT_HF_BASE = hf.base;
  });

  let planA;
  await T.test('설치: 파일을 분류 폴더에 놓고 기록을 남긴다', async () => {
    planA = install.sdPlan(catalog.item('fam-a'), 'Q4_0');
    const seen = [];
    const m = await install.run(planA, (p) => seen.push(p));
    assert.strictEqual(m.id, 'sd/fam-a/Q4_0');
    assert.strictEqual(m.recipe, 'z-image-turbo');
    assert.deepStrictEqual(m.slots, { diffusion_model: 'diffusion_models/own__a-gguf/a-Q4_0.gguf', llm: 'text_encoders/enc__shared/enc-Q4.gguf', vae: 'vae/vae__repo/ae.safetensors' });
    for (const f of m.files) {
      assert.ok(fs.readFileSync(modelFile(f.rel)).length === f.size);
      assert.strictEqual(f.revision, 'rev1');
    }
    assert.strictEqual(m.bytes, 670000);
    assert.ok(seen.some((p) => p.phase === 'download' && p.percent > 0 && p.percent < 100));
    assert.strictEqual(seen[seen.length - 1].percent, 100);
    assert.ok(seen.every((p) => p.id === 'sd/fam-a/Q4_0'));
    assert.deepStrictEqual(fs.readdirSync(paths.downloadsDir()), [], '받던 파일이 남았다');
    assert.strictEqual((await store.list('image')).length, 1);
    assert.strictEqual((await store.list('video')).length, 0);
  });

  await T.test('설치: 다른 모델이 받아 둔 글 인코더 · VAE 는 다시 받지 않는다', async () => {
    const m = await install.run(install.sdPlan(catalog.item('fam-b'), 'Q4_0'), null);
    assert.strictEqual(m.slots.llm, 'text_encoders/enc__shared/enc-Q4.gguf');
    assert.strictEqual(hitsOf(hf, '/enc-Q4.gguf'), 1);
    assert.strictEqual(hitsOf(hf, '/ae.safetensors'), 1);
    assert.strictEqual(await store.diskBytes(), 300000 + 200000 + 250000 + 120000);
  });

  await T.test('제거: 다른 모델이 쓰는 파일은 남기고, 마지막 모델을 지우면 다 지운다', async () => {
    const r = await store.remove('sd/fam-a/Q4_0');
    assert.deepStrictEqual([r.removed, r.kept, r.freed], [1, 2, 300000]);
    assert.ok(!fs.existsSync(modelFile('diffusion_models/own__a-gguf/a-Q4_0.gguf')));
    assert.ok(!fs.existsSync(path.dirname(modelFile('diffusion_models/own__a-gguf/a-Q4_0.gguf'))), '빈 폴더가 남았다');
    assert.ok(fs.existsSync(modelFile('text_encoders/enc__shared/enc-Q4.gguf')));
    assert.strictEqual((await store.list())[0].broken, false);
    const r2 = await store.remove('sd/fam-b/Q4_0');
    assert.deepStrictEqual([r2.removed, r2.kept], [3, 0]);
    assert.ok(!fs.existsSync(modelFile('text_encoders/enc__shared/enc-Q4.gguf')));
    assert.deepStrictEqual(await store.list(), []);
    assert.ok(fs.existsSync(paths.modelsDir('sd')), '모델 폴더 뿌리까지 지웠다');
    assert.deepStrictEqual(await store.remove('sd/none/Q4'), { removed: 0, kept: 0, freed: 0 });
  });

  await T.test('제거: 받는 중인 다른 모델이 쓸 파일은 남긴다 · 지우지 못한 파일이 있으면 기록을 남기고 알린다', async () => {
    await install.run(planA, null);
    const enc = 'text_encoders/enc__shared/enc-Q4.gguf';
    // 다른 프로그램이 VAE 를 잡고 있다
    const fsp = fs.promises;
    const realRm = fsp.rm;
    fsp.rm = (f, o) => (String(f).endsWith('ae.safetensors') ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : realRm(f, o));
    try {
      await assert.rejects(() => store.remove('sd/fam-a/Q4_0', [enc]), /지우지 못했습니다: ae\.safetensors/);
    } finally {
      fsp.rm = realRm;
    }
    assert.strictEqual((await store.list()).length, 1, '파일이 남았는데 기록이 사라졌다');
    const r = await store.remove('sd/fam-a/Q4_0', [enc]);
    assert.deepStrictEqual([r.removed, r.kept], [1, 1]);
    assert.ok(fs.existsSync(modelFile(enc)), '받는 중인 모델이 쓸 파일을 지웠다');
    fs.rmSync(modelFile(enc));
    assert.deepStrictEqual(await store.list(), []);
  });

  await T.test('설치: 받다가 중지하면 기록을 남기지 않고, 다시 하면 이어받는다', async () => {
    hf.opts.slowMs = 20;
    hf.ranges.length = 0;
    const ctrl = new AbortController();
    let fired = false;
    await assert.rejects(
      () =>
        install.run(
          planA,
          (p) => {
            if (!fired && p.phase === 'download' && p.completed > 60000) {
              fired = true;
              ctrl.abort();
            }
          },
          ctrl.signal
        ),
      (e) => e.name === 'AbortError'
    );
    assert.deepStrictEqual(await store.list(), []);
    hf.opts.slowMs = 0;
    const m = await install.run(planA, null);
    assert.ok(hf.ranges.some((r) => r !== 'bytes=0-'), '이어받지 않았다');
    assert.strictEqual(m.files.length, 3);
  });

  await T.test('설치: 사용자가 취소하면 받던 조각과 이미 다 받은 딸린 파일까지 지운다 · 다른 모델이 쓰거나 기다리는 파일은 남긴다', async () => {
    const left = () => fs.readdirSync(paths.modelsDir('sd'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
    const stopIn = async (part, wanted) => {
      const ctrl = new AbortController();
      await assert.rejects(() => install.run(planA, (p) => p.phase === 'download' && p.file.includes(part) && cancel(ctrl), ctrl.signal, wanted), (e) => e.name === 'AbortError');
    };
    await store.remove('sd/fam-a/Q4_0');
    hf.opts.slowMs = 10;
    await stopIn('ae.safetensors'); // 앞의 두 파일은 다 받은 뒤
    assert.deepStrictEqual([left(), fs.readdirSync(paths.downloadsDir()), await store.list()], [[], [], []]);
    // 같은 글 인코더를 기다리는 다른 설치가 있다
    const enc = 'text_encoders/enc__shared/enc-Q4.gguf';
    await stopIn('ae.safetensors', () => [enc]);
    assert.deepStrictEqual(left(), ['enc-Q4.gguf']);
    // 이미 설치한 모델이 쓰는 파일
    hf.opts.slowMs = 0;
    await install.run(install.sdPlan(catalog.item('fam-b'), 'Q4_0'), null);
    const before = left();
    hf.opts.slowMs = 10;
    await stopIn('a-Q4_0.gguf');
    hf.opts.slowMs = 0;
    assert.deepStrictEqual(left(), before);
    assert.strictEqual((await store.list())[0].broken, false);
    await store.remove('sd/fam-b/Q4_0');
    await install.run(planA, null);
  });

  await T.test('설치: 받을 곳을 확인하는 중에 취소해도 바로 멈춘다(답이 없는 서버를 30초씩 기다리지 않는다)', async () => {
    await store.remove('sd/fam-a/Q4_0');
    const mute = http.createServer(() => {});
    process.env.SLUAGENT_HF_BASE = `http://127.0.0.1:${await listen(mute)}`;
    const ctrl = new AbortController();
    const job = outcome(install.run(planA, null, ctrl.signal));
    mute.once('request', () => cancel(ctrl));
    const end = await Promise.race([job, sleep(8000).then(() => '8초가 지나도 멈추지 않는다')]);
    process.env.SLUAGENT_HF_BASE = hf.base;
    mute.closeAllConnections();
    mute.close();
    await job;
    assert.strictEqual(end, 'cancelled');
    await install.run(planA, null);
  });

  await T.test('설치: 실패한 설치가 남긴 파일의 크기를 알고 지울 수 있다(다른 설치가 받는 중인 것은 남긴다)', async () => {
    await clear();
    hf.opts.slowMs = 15;
    const quit = new AbortController();
    await outcome(install.run(planA, (p) => p.completed > 100000 && quit.abort(), quit.signal));
    hf.opts.slowMs = 0;
    const left = await install.leftover(planA, []);
    assert.ok(left >= 90000, String(left));
    assert.strictEqual(await install.leftover(planA, planA.files.map((f) => f.rel)), 0);
    await install.dropLeftover(planA, []);
    assert.strictEqual(await install.leftover(planA, []), 0);
    assert.deepStrictEqual(fs.readdirSync(paths.downloadsDir()), []);
    await install.run(planA, null);
  });

  await T.test('설치: 받은 내용이 다르면(체크섬 불일치) 설치하지 않는다', async () => {
    await store.remove('sd/fam-a/Q4_0');
    hf.opts.corrupt = 'a-Q4_0.gguf';
    await assert.rejects(() => install.run(planA, null));
    hf.opts.corrupt = null;
    assert.deepStrictEqual(await store.list(), []);
    assert.ok(!fs.existsSync(modelFile('diffusion_models/own__a-gguf/a-Q4_0.gguf')));
  });

  await T.test('설치: 같은 크기지만 내용이 다른 파일이 놓여 있으면 다시 받는다', async () => {
    const abs = modelFile('diffusion_models/own__a-gguf/a-Q4_0.gguf');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Buffer.alloc(300000, 1));
    await install.run(planA, null);
    assert.ok(fs.readFileSync(abs).equals(REPOS['own/a-gguf'].files['a-Q4_0.gguf']));
  });

  await T.test('설치: 두 모델을 동시에 설치해도 같이 쓰는 파일은 한 번만 받는다', async () => {
    await store.remove('sd/fam-a/Q4_0');
    hf.hits.clear();
    hf.opts.slowMs = 5;
    const [a, b] = await Promise.all([install.run(planA, null), install.run(install.sdPlan(catalog.item('fam-b'), 'Q4_0'), null)]);
    hf.opts.slowMs = 0;
    assert.strictEqual(hitsOf(hf, '/enc-Q4.gguf'), 1);
    assert.strictEqual(hitsOf(hf, '/ae.safetensors'), 1);
    assert.strictEqual(a.files.length + b.files.length, 6);
    assert.strictEqual((await store.list()).length, 2);
  });

  // 같은 글 인코더를 쓰는 작은 모델들: 이름 → [저장소, 파일, 크기]. 글 인코더부터 받는다
  const ENC = { repo: 'enc/shared', path: 'enc-Q4.gguf', rel: 'text_encoders/enc__shared/enc-Q4.gguf' };
  const OWN = { one: ['own/a-gguf', 'a-Q4_0.gguf', 300000], two: ['own/b-gguf', 'gguf/b-Q4_0.gguf', 200000], three: ['own/w-low', 'low-Q4_K_M.gguf', 40000], late: ['own/w-high', 'high-Q4_K_M.gguf', 41000] };
  const planOf = (k, shared = [ENC]) => ({ id: `sd/${k}/Q4_0`, kind: 'image', engine: 'sd', family: k, name: k, quant: 'Q4_0', recipe: 'sd1-checkpoint', slots: {}, files: [...shared, { repo: OWN[k][0], path: OWN[k][1], rel: `checkpoints/${k}.gguf` }] });

  await T.test('설치: 같은 순간에 시작한 셋이 같은 파일부터 받아도 연결은 하나다', async () => {
    await clear();
    hf.hits.clear();
    hf.opts.slowMs = 5;
    const { stat } = fs.promises;
    fs.promises.stat = async (f, ...a) => (String(f).endsWith('enc-Q4.gguf') && (await sleep(100)), stat(f, ...a)); // 느린 디스크: 셋 다 "아직 없다"를 보고 나선다
    try {
      const ends = await Promise.all(['one', 'two', 'three'].map((k) => outcome(install.run(planOf(k), null))));
      assert.deepStrictEqual([hitsOf(hf, '/enc-Q4.gguf'), ends], [1, ['ok', 'ok', 'ok']]);
    } finally {
      fs.promises.stat = stat;
      hf.opts.slowMs = 0;
    }
  });

  await T.test('설치: 여럿이 기다리던 파일은, 받던 쪽을 취소해도 한 곳만 이어서 받는다 · 이어받는 몫의 자리도 센다', async () => {
    await clear();
    const [at, ctrl, jobs] = [{}, {}, {}]; // 설치마다: 마지막 진행 · 멈추는 손잡이 · 끝난 모습
    const start = (k, shared) => {
      ctrl[k] = new AbortController();
      jobs[k] = outcome(install.run(planOf(k, shared), (p) => (at[k] = p), ctrl[k].signal, () => [ENC.rel]));
    };
    const getting = (k) => !!at[k] && !at[k].waiting && at[k].completed > 0;
    hf.hits.clear();
    hf.ranges.length = 0;
    hf.opts.slowMs = 1e6; // 첫 조각만 보내고 멈춰 있는다
    try {
      room(1e6);
      start('one');
      await until(() => getting('one'), '하나가 받는다');
      start('two');
      start('three');
      await until(() => at.two && at.two.waiting && at.three && at.three.waiting, '둘이 기다린다');
      cancel(ctrl.one);
      assert.strictEqual(await jobs.one, 'cancelled');
      await until(() => getting('two') || getting('three'), '남은 쪽이 이어서 받는다');
      const [next, last] = getting('two') ? ['two', 'three'] : ['three', 'two'];
      // 이어받는 글 인코더의 몫을 빼먹고 세면 들어가는 것처럼 보이는 자리에 하나 더
      room(OWN.two[2] + OWN.three[2] + OWN.late[2] + 100000);
      hf.opts.slowMs = 5;
      start('late', []);
      const late = await jobs.late;
      assert.strictEqual(hitsOf(hf, '/enc-Q4.gguf'), 2, '남은 둘이 같은 파일을 저마다 받는다');
      assert.match(late, /디스크 공간이 부족합니다.*받는 중인 것 포함/);
      cancel(ctrl[next]); // 그쪽도 그만두면 마지막 하나가 이어받는다
      assert.strictEqual(await jobs[last], 'ok');
      assert.deepStrictEqual([hitsOf(hf, '/enc-Q4.gguf'), hf.ranges.length, hf.ranges.includes('bytes=0-')], [3, 2, false]);
      assert.deepStrictEqual((await store.list()).map((m) => [m.family, m.broken]), [[last, false]]);
    } finally {
      for (const c of Object.values(ctrl)) cancel(c);
      await Promise.all(Object.values(jobs));
      hf.opts.slowMs = 0;
      fs.promises.statfs = statfs;
      await clear();
    }
  });

  await T.test('디스크: 거의 동시에 시작한 설치를 합쳐서 본다(같이 쓰는 파일은 한 번만) · 취소하거나 실패하면 그 몫은 풀린다', async () => {
    const plans = { a: planA, b: install.sdPlan(catalog.item('fam-b'), 'Q4_0') };
    const need = { a: 670000, b: 570000 }; // 글 인코더 · VAE 37만은 둘이 같이 쓴다: 합치면 87만
    const [ctrl, jobs] = [{}, {}];
    const start = (k) => {
      ctrl[k] = new AbortController();
      return (jobs[k] = outcome(install.run(plans[k], null, ctrl[k].signal)));
    };
    try {
      // 한 바이트가 모자란다: 하나는 받고, 다른 하나는 까닭을 듣는다
      room(869999);
      hf.opts.slowMs = 20;
      const [out, why] = await Promise.race(['a', 'b'].map(async (k) => [k, await start(k)]));
      assert.match(why, /^디스크 공간이 부족합니다\. 필요 \S+\(받는 중인 것 포함\) \+ 여유 1GB, 남은 공간 /);
      const on = out === 'a' ? 'b' : 'a';
      cancel(ctrl[on]);
      assert.strictEqual(await jobs[on], 'cancelled');
      hf.opts.slowMs = 0;
      room(need[out]);
      assert.strictEqual(await start(out), 'ok', '취소한 것의 몫이 풀리지 않았다');
      await clear();
      hf.opts.corrupt = 'a-Q4_0.gguf';
      room(need.a);
      assert.match(await start('a'), /체크섬/);
      hf.opts.corrupt = null;
      room(need.b);
      assert.strictEqual(await start('b'), 'ok', '실패한 것의 몫이 풀리지 않았다');
      await clear();
      room(870000);
      hf.opts.slowMs = 5;
      assert.deepStrictEqual(await Promise.all([start('a'), start('b')]), ['ok', 'ok'], '딱 맞는데 받지 못했다(같이 쓰는 파일을 두 번 셌다)');
      // 다 받은 파일을 백신이 잡고 있어 제자리로 옮기지 못하는 동안: 그것은 이미 디스크에 있다(앞으로 받을 것으로 또 세지 않는다)
      await clear();
      hf.opts.slowMs = 0;
      const rename = fs.promises.rename;
      let letGo;
      const waiting = new Promise((seen) => {
        fs.promises.rename = async (from, to) => {
          if (/downloads/.test(from) && /[\\/]models[\\/].*enc-Q4\.gguf$/.test(to)) await new Promise((r) => ((letGo = r), seen()));
          return rename(from, to);
        };
      });
      try {
        room(870000);
        const first = start('a');
        await waiting;
        const second = start('b');
        await new Promise((r) => setTimeout(r, 300));
        letGo();
        assert.deepStrictEqual(await Promise.all([first, second]), ['ok', 'ok'], '다 받은 것을 또 셌다');
      } finally {
        fs.promises.rename = rename;
      }
    } finally {
      for (const c of Object.values(ctrl)) cancel(c);
      await Promise.all(Object.values(jobs));
      Object.assign(hf.opts, { slowMs: 0, corrupt: null });
      fs.promises.statfs = statfs;
      await clear();
    }
  });

  await T.test('제거: 모델의 기록을 읽지 못하는 동안에는(백신 · 백업이 잡고 있다) 같이 쓰는 파일을 지우지 않는다', async () => {
    await clear();
    const A = await install.run(planA, null);
    const B = await install.run(install.sdPlan(catalog.item('fam-b'), 'Q4_0'), null);
    const enc = 'text_encoders/enc__shared/enc-Q4.gguf';
    const record = path.join(paths.manifestsDir(), store.safeId(B.id) + '.json');
    let fd = grab(record);
    try {
      await assert.rejects(() => store.remove(A.id), /기록을 읽지 못해 지우지 않았습니다/);
      assert.deepStrictEqual([fs.existsSync(modelFile(enc)), !!(await store.get(A.id))], [true, true]);
      // 잠깐이면 놓을 때까지 기다렸다가 한다
      setTimeout(() => (fd = void fs.closeSync(fd)), 250);
      const r = await store.remove(A.id);
      assert.deepStrictEqual([r.removed, r.kept, r.freed], [1, 2, 300000]);
      assert.deepStrictEqual((await store.list()).map((m) => [m.id, m.broken]), [[B.id, false]]);
      fd = grab(record);
      await store.removeUnlisted('sd', [enc]); // 취소한 설치가 받아 둔 것을 치울 때
      assert.ok(fs.existsSync(modelFile(enc)), '설치된 모델이 쓰는 파일을 지웠다');
      // 지우려는 모델의 기록을 읽지 못하면 "지울 것이 없다"고 하지 않는다
      await assert.rejects(() => store.remove(B.id), /기록을 읽지 못해 지우지 않았습니다/);
    } finally {
      if (fd) fs.closeSync(fd);
    }
    assert.strictEqual((await store.remove(B.id)).removed, 3);
  });

  await T.test('제거: 다른 프로그램의 파일과 이어 둔 것은 지워도 자리가 비지 않는다(비운 크기에 넣지 않는다)', async () => {
    await clear();
    const m = await install.run(planA, null);
    const theirs = path.join(tmp, 'ComfyUI-a.gguf');
    fs.linkSync(modelFile(m.slots.diffusion_model), theirs);
    const r = await store.remove(m.id);
    assert.deepStrictEqual([r.removed, r.freed], [3, 370000]);
    assert.ok(fs.readFileSync(theirs).equals(REPOS['own/a-gguf'].files['a-Q4_0.gguf']));
  });

  await T.test('설치: 로그인이 필요한 저장소는 까닭을 알린다 · 없는 양자화', async () => {
    const g = { id: 'sd/x/Q4_0', kind: 'image', engine: 'sd', family: 'x', name: 'x', quant: 'Q4_0', recipe: 'sd1-checkpoint', slots: {}, files: [{ repo: 'own/gated', path: 'g-Q4_0.gguf', rel: 'checkpoints/own__gated/g-Q4_0.gguf' }] };
    await assert.rejects(() => install.run(g, null), /로그인/);
    assert.throws(() => install.sdPlan(catalog.item('fam-a'), 'Q2_K'), /Q2_K 파일이 없습니다/);
  });

  await T.test('기록: 파일이 사라진 모델은 broken 으로 표시한다', async () => {
    await clear();
    await install.run(planA, null);
    await install.run(install.sdPlan(catalog.item('fam-b'), 'Q4_0'), null);
    fs.rmSync(modelFile('vae/vae__repo/ae.safetensors'));
    const list = await store.list();
    assert.ok(list.length === 2 && list.every((m) => m.broken));
    assert.strictEqual(await store.knownFile('sd', 'text_encoders/enc__shared/enc-Q4.gguf', list[0].files.find((f) => f.rel.startsWith('text_encoders')).sha256), true);
    assert.strictEqual(await store.knownFile('sd', 'text_encoders/enc__shared/enc-Q4.gguf', 'ab'), false);
  });

  await hf.close();
  const failed = T.done();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

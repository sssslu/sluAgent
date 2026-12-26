// 확인: 미디어 모델 목록(catalog) · 설치(install) · 기록(store).
// 가짜 Hugging Face 서버로 한다 — 실제 모델을 받지 않는다.
//   node scripts/dev/test-media-install.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const { fakeHF, runner } = require('./media-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-install-test-' + Date.now());
fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');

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
    const { cancel } = require('../../src/main/abort');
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

  await T.test('설치: 로그인이 필요한 저장소는 까닭을 알린다 · 없는 양자화', async () => {
    const g = { id: 'sd/x/Q4_0', kind: 'image', engine: 'sd', family: 'x', name: 'x', quant: 'Q4_0', recipe: 'sd1-checkpoint', slots: {}, files: [{ repo: 'own/gated', path: 'g-Q4_0.gguf', rel: 'checkpoints/own__gated/g-Q4_0.gguf' }] };
    await assert.rejects(() => install.run(g, null), /로그인/);
    assert.throws(() => install.sdPlan(catalog.item('fam-a'), 'Q2_K'), /Q2_K 파일이 없습니다/);
  });

  await T.test('기록: 파일이 사라진 모델은 broken 으로 표시한다', async () => {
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

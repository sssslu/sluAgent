// 확인: 이 PC 에 있는 모델 파일 가져오기(media/adopt.js → install.js), 빠른 미리보기용 LoRA.
// 가짜 Hugging Face 서버와 작은 가짜 파일로 한다.
//   node scripts/dev/test-media-adopt.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const { fakeHF, sha256, runner } = require('./media-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-adopt-test-' + Date.now());
fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
process.env.SLUAGENT_ENGINE_VARIANT = 'cpu'; // 이 PC 의 그래픽카드를 알아보지 않는다
for (const k of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) delete process.env[k];

const rnd = (n) => crypto.randomBytes(n);
// LoRA 모양의 파일
const lora = (() => {
  const json = Buffer.from(JSON.stringify({ 'blocks.0.lora_down.weight': { dtype: 'F16', shape: [4, 4], data_offsets: [0, 32] } }));
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([len, json, rnd(5000)]);
})();
const OLD = rnd(77000); // 저장소가 새로 올리기 전의 파일
const REPOS = {
  'own/edit': { files: { 'edit-Q4_K_M.gguf': rnd(70000), 'edit-Q8_0.gguf': rnd(90000) } },
  'own/chroma': { files: { 'c-Q4_0.gguf': rnd(60000), 'c-Q4_K_S.gguf': rnd(60000) } }, // 크기가 같은 두 양자화
  'enc/shared': { files: { 'split/enc.safetensors': rnd(50000) } },
  'vae/repo': { files: { 'ae.safetensors': rnd(20000) } },
  'fast/lora': { files: { 'Fast-4steps.safetensors': lora } },
};
const parts = [
  { slot: 'llm', label: '글 인코더', category: 'text_encoders', repo: 'enc/shared', path: 'split/enc.safetensors' },
  { slot: 'vae', label: 'VAE', category: 'vae', repo: 'vae/repo', path: 'ae.safetensors' },
];
const FAMILIES = [
  { id: 'edit', kind: 'image', name: 'Edit', recipe: 'qwen-image-edit-2511', main: { slot: 'diffusion_model', category: 'diffusion_models', repo: 'own/edit', dir: '', match: '^edit-(Q\\d\\w*)\\.gguf$' }, parts, visionInside: true, quality: [12, 20, 40], fast: { steps: 4, cfg: 1, repo: 'fast/lora', path: 'Fast-4steps.safetensors', size: lora.length, sha256: sha256(lora) }, olds: [{ quant: 'Q4_K_M', path: 'edit-Q4_K_M.gguf', size: OLD.length, sha256: sha256(OLD) }] },
  { id: 'chroma', kind: 'image', name: 'Chroma', recipe: 'chroma', main: { slot: 'diffusion_model', category: 'diffusion_models', repo: 'own/chroma', dir: '', match: '^c-(Q\\d\\w*)\\.gguf$' }, parts },
];
const famPath = require.resolve('../../src/main/media/families.json');
require.cache[famPath] = { id: famPath, filename: famPath, loaded: true, exports: FAMILIES };

const media = require('../../src/main/media');
const catalog = require('../../src/main/media/catalog');
const store = require('../../src/main/media/store');
const jobs = require('../../src/main/media/jobs');
const adopt = require('../../src/main/media/adopt');
const install = require('../../src/main/media/install');
const { buildBody } = require('../../src/main/media/sd');

const T = runner('test-media-adopt');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const got = (repo, file) => REPOS[repo].files[file];
const put = (rel, data) => {
  const f = path.join(tmp, 'other', ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
  return f;
};
const events = [];
const settled = async () => {
  for (let i = 0; i < 500 && media.installs().length; i++) await sleep(20);
  assert.deepStrictEqual(media.installs(), []);
  await sleep(20);
};
const lastPull = () => events.filter(([ch, p]) => ch === 'media:pull' && p.done).pop()[1];
const downloads = (hf) => [...hf.hits.entries()].filter(([k]) => k.includes('/resolve/')).map(([k]) => k.split('/').pop());
const DIR = path.join(tmp, 'other');

(async () => {
  const hf = await fakeHF(REPOS);
  process.env.SLUAGENT_HF_BASE = hf.base;
  media.init({ userData: path.join(tmp, 'user'), send: (ch, p) => events.push([ch, p]) });
  await media.refreshCatalog();

  // ComfyUI 처럼 생긴 폴더: 예전 판의 고치기 모델, 두 인코더, LoRA, 상관없는 파일들
  const mainFile = put('ComfyUI/models/diffusion_models/edit-Q4_K_M.gguf', OLD);
  put('ComfyUI/models/text_encoders/renamed encoder.safetensors', got('enc/shared', 'split/enc.safetensors')); // 이름이 달라도 크기가 같으면
  put('ComfyUI/models/loras/Fast-4steps.safetensors', lora);
  put('ComfyUI/models/checkpoints/other.safetensors', rnd(12345));
  put('ComfyUI/models/checkpoints/my-finetune.gguf', rnd(60000)); // 크기만 같은 다른 모델
  put('ComfyUI/python/Lib/site-packages/torch/c-Q4_0.gguf', got('own/chroma', 'c-Q4_0.gguf')); // 보지 않는 폴더

  await T.test('찾기: 있는 파일 · 이름이 바뀐 파일 · 예전 판 · LoRA, 없는 것은 받아야 할 양으로', async () => {
    const r = await media.adoptScan(DIR);
    assert.strictEqual(r.files, 5);
    assert.deepStrictEqual(r.items.map((i) => [i.key, i.take, i.download, i.installed, i.copy]), [
      ['model|sd/edit/Q4_K_M', OLD.length + 50000, 20000, false, false],
      ['lora|edit', lora.length, 0, false, false],
    ]);
    assert.deepStrictEqual(r.items[0].parts.map((p) => p.state), ['found', 'found', 'missing']);
    assert.ok(!JSON.stringify(r.items).includes(mainFile.replace(/\\/g, '\\\\')), '파일 경로까지 화면에 줄 까닭이 없다');
    await assert.rejects(() => media.adoptScan(path.join(tmp, 'nope')), /폴더를 찾을 수 없습니다/);
    assert.deepStrictEqual((await media.adoptScan(path.join(tmp, 'user'))).items, []);
  });

  await T.test('가져오기: 있는 것은 받지 않고 이어 쓰고(디스크를 더 쓰지 않는다), 없는 것만 받는다', async () => {
    await media.adoptScan(DIR);
    await media.adoptRun(['model|sd/edit/Q4_K_M', 'lora|edit', 'model|없는 것']);
    await settled();
    assert.strictEqual(lastPull().ok, true, lastPull().error);
    assert.deepStrictEqual(downloads(hf), ['ae.safetensors']);
    const m = await store.get('sd/edit/Q4_K_M');
    assert.deepStrictEqual([m.recipe, m.files.map((f) => f.size)], ['qwen-image-edit-2511', [OLD.length, 50000, 20000]]);
    const own = store.absOf('sd', m.slots.diffusion_model);
    assert.ok(fs.readFileSync(own).equals(OLD));
    assert.strictEqual(fs.statSync(own).nlink, 2, '복사했다');
    assert.strictEqual((await media.models('image'))[0].broken, false);
    assert.deepStrictEqual((await media.listLoras()).map((l) => l.file), ['Fast-4steps.safetensors']);
    assert.ok((await media.adoptScan(DIR)).items.every((i) => i.installed));
  });

  await T.test('이름이 바뀐 미리보기 파일도 앱이 찾는 이름으로 들인다', async () => {
    await media.removeLora('Fast-4steps.safetensors');
    const dir = path.dirname(put('renamed/my lightning.safetensors', lora));
    const r = await media.adoptScan(dir);
    assert.deepStrictEqual(r.items.map((i) => i.key), ['lora|edit']);
    await media.adoptRun(['lora|edit']);
    assert.deepStrictEqual((await media.listLoras()).map((l) => l.file), ['Fast-4steps.safetensors']);
    assert.ok((await media.adoptScan(dir)).items[0].installed);
  });

  await T.test('이 앱에서 제거해도 원래 파일은 그대로다', async () => {
    await media.removeModel('sd/edit/Q4_K_M');
    await media.removeLora('Fast-4steps.safetensors');
    assert.ok(fs.readFileSync(mainFile).equals(OLD));
    assert.strictEqual(fs.statSync(mainFile).nlink, 1);
  });

  await T.test('OneDrive 폴더의 파일은 잇지 않고 복사한다', async () => {
    process.env.OneDrive = path.join(tmp, 'other');
    const r = await media.adoptScan(DIR);
    assert.ok(r.items.every((i) => i.copy));
    await media.adoptRun(r.items.map((i) => i.key));
    await settled();
    const m = await store.get('sd/edit/Q4_K_M');
    assert.strictEqual(fs.statSync(store.absOf('sd', m.slots.diffusion_model)).nlink, 1);
    assert.ok(fs.readFileSync(store.absOf('sd', m.slots.diffusion_model)).equals(OLD));
    assert.deepStrictEqual(fs.readdirSync(path.join(process.env.SLUAGENT_HOME, 'media', 'downloads')), []);
    delete process.env.OneDrive;
  });

  await T.test('크기만 같고 내용이 다른 파일은 들이지 않는다', async () => {
    const f = put('fake/c-Q4_0.gguf', rnd(60000));
    const r = await media.adoptScan(path.dirname(f));
    assert.deepStrictEqual(r.items.map((i) => i.key), ['model|sd/chroma/Q4_0'], '크기가 같은 Q4_K_S 로도 보았다');
    await media.adoptRun(['model|sd/chroma/Q4_0']);
    await settled();
    assert.deepStrictEqual([lastPull().ok, await store.get('sd/chroma/Q4_0')], [false, null]);
    assert.match(lastPull().error, /다릅니다: c-Q4_0\.gguf/);
    assert.ok(!downloads(hf).includes('c-Q4_0.gguf'), '묻지 않고 새로 받았다');
  });

  await T.test('딸린 파일이 이미 설치돼 있으면 인터넷 없이도 가져온다', async () => {
    const f = put('offline/c-Q4_0.gguf', got('own/chroma', 'c-Q4_0.gguf'));
    process.env.SLUAGENT_HF_BASE = 'http://127.0.0.1:9'; // 인터넷이 끊겼다
    try {
      const r = await media.adoptScan(path.dirname(f));
      assert.deepStrictEqual(r.items.map((i) => [i.key, i.download, i.parts.map((p) => p.state)]), [['model|sd/chroma/Q4_0', 0, ['found', 'have', 'have']]]);
      await media.adoptRun(['model|sd/chroma/Q4_0']);
      await settled();
      assert.deepStrictEqual([lastPull().ok, lastPull().error], [true, undefined]);
      const m = (await media.models('image')).find((x) => x.id === 'sd/chroma/Q4_0');
      assert.deepStrictEqual([m.broken, m.files.map((x) => x.size)], [false, [60000, 50000, 20000]]);
    } finally {
      process.env.SLUAGENT_HF_BASE = hf.base;
      await media.removeModel('sd/chroma/Q4_0');
    }
  });

  await T.test('찾은 뒤에 그 파일이 없어졌으면(그사이 지웠다) 그것만 받는다', async () => {
    const f = put('soon-gone/c-Q4_0.gguf', got('own/chroma', 'c-Q4_0.gguf'));
    await media.adoptScan(path.dirname(f));
    fs.rmSync(f);
    hf.hits.clear();
    await media.adoptRun(['model|sd/chroma/Q4_0']);
    await settled();
    assert.deepStrictEqual([lastPull().ok, lastPull().error, downloads(hf)], [true, undefined, ['c-Q4_0.gguf']]);
    await media.removeModel('sd/chroma/Q4_0');
  });

  await T.test('빠른 미리보기: 파일이 있으면 단계 · CFG 를 맞추고 LoRA 를 얹는다, 없으면 알린다', async () => {
    const m = await store.get('sd/edit/Q4_K_M');
    const pic = 'data:image/png;base64,' + Buffer.from('x').toString('base64');
    const ask = { prompt: 'x', refImages: [pic], steps: 30, cfg: 6, fast: true, loras: [{ file: 'Fast-4steps.safetensors', weight: 0.5 }] };
    const p = jobs.normalizeSd(ask, m);
    assert.deepStrictEqual([p.steps, p.cfg, p.fast, p.loras.length], [4, 1, true, 1]);
    const b = buildBody(m, p);
    assert.deepStrictEqual([b.sample_params.sample_steps, b.sample_params.guidance.txt_cfg, b.lora], [4, 1, [{ path: 'Fast-4steps.safetensors', multiplier: 0.5 }, { path: 'Fast-4steps.safetensors', multiplier: 1 }]]);
    assert.strictEqual(jobs.shownOf(p).fastLora, undefined);
    const slow = jobs.normalizeSd({ ...ask, fast: false, loras: [] }, m);
    assert.deepStrictEqual([slow.steps, slow.cfg, slow.fast, buildBody(m, slow).lora], [30, 6, false, undefined]);
    assert.deepStrictEqual(catalog.item('edit').fast, { steps: 4, cfg: 1, file: 'Fast-4steps.safetensors', spec: 'fast/lora/Fast-4steps.safetensors', size: lora.length });
    assert.strictEqual(catalog.item('chroma').fast, null);
    await media.removeLora('Fast-4steps.safetensors');
    assert.throws(() => jobs.normalizeSd(ask, m), /빠른 미리보기에 쓰는 파일이 없습니다/);
    // 목록에서 받아 오면 다시 된다
    const got2 = await media.importLoraHF(catalog.item('edit').fast.spec);
    assert.strictEqual(got2.file, 'Fast-4steps.safetensors');
    assert.strictEqual(jobs.normalizeSd({ ...ask, loras: [] }, m).steps, 4);
  });

  await T.test('진행: 확인하는 중 → (복사하는 중) → 받는 중으로, 뒤로 가지 않는다', async () => {
    for (const copy of [false, true]) {
      if (copy) process.env.OneDrive = DIR;
      await media.removeModel('sd/edit/Q4_K_M');
      await media.adoptScan(DIR);
      const seen = [];
      await install.run(install.sdPlan(catalog.item('edit'), 'Q4_K_M', adopt.get('model|sd/edit/Q4_K_M').local), (p) => seen.push(p));
      delete process.env.OneDrive;
      assert.deepStrictEqual([...new Set(seen.map((p) => p.phase))], ['prepare', 'check', ...(copy ? ['copy'] : []), 'download', 'verify', 'finalize']);
      assert.ok(seen.every((p, i) => !i || p.percent >= seen[i - 1].percent), seen.map((p) => p.phase + ' ' + p.percent.toFixed(1)).join(', '));
    }
  });

  await T.test('받는 도중에 취소하면 들인 것을 치우고, 원래 파일은 그대로 둔다', async () => {
    await media.removeModel('sd/edit/Q4_K_M');
    hf.opts.slowMs = 40;
    await media.adoptScan(DIR);
    await media.adoptRun(['model|sd/edit/Q4_K_M']);
    for (let i = 0; i < 200 && !(media.installs()[0] || {}).completed; i++) await sleep(10);
    await sleep(60);
    media.cancelInstall('sd/edit/Q4_K_M');
    await settled();
    assert.strictEqual(lastPull().cancelled, true);
    const models = path.join(process.env.SLUAGENT_HOME, 'media', 'models', 'sd');
    const left = fs.readdirSync(models, { recursive: true }).filter((n) => /gguf$|enc\.safetensors$/.test(n));
    assert.deepStrictEqual(left, []);
    assert.ok(fs.readFileSync(mainFile).equals(OLD));
  });

  await media.shutdown();
  await hf.close();
  const failed = T.done();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

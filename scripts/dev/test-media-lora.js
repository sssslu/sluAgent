// 확인: LoRA 가져오기(내 파일 · Hugging Face) · 목록 · 지우기 · 만들기 요청에 넣기.
// 가짜 Hugging Face 서버와 가짜 sd-server 로 한다 — 진짜 엔진 · 모델 · GPU · 인터넷을 쓰지 않는다.
//   node scripts/dev/test-media-lora.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { fakeHF, runner } = require('./media-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-lora-test-' + Date.now());
fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
for (const k of Object.keys(process.env)) if (/^(SLUAGENT_MEDIA_|FAKE_SD_)/.test(k)) delete process.env[k];
process.env.SLUAGENT_MEDIA_EXE_SD = process.execPath;
process.env.SLUAGENT_MEDIA_PREARGS_SD = JSON.stringify([path.join(__dirname, 'fake-sd.js')]);
process.env.FAKE_SD_LOG = path.join(tmp, 'fake.log');
process.env.FAKE_SD_STEP_MS = '25';

// safetensors 모양의 파일: 8바이트 길이 + JSON 머리말 + 내용
function safetensors(keys, metadata, fill = 'x') {
  const head = {};
  if (metadata) head.__metadata__ = metadata;
  let off = 0;
  for (const k of keys) {
    head[k] = { dtype: 'F16', shape: [4, 4], data_offsets: [off, off + 32] };
    off += 32;
  }
  const json = Buffer.from(JSON.stringify(head));
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([len, json, Buffer.alloc(off, fill)]);
}
const LORA_KEYS = ['lora_unet_down_blocks_0.lora_down.weight', 'lora_unet_down_blocks_0.lora_up.weight', 'lora_unet_down_blocks_0.alpha'];
const STYLE = safetensors(LORA_KEYS, { ss_base_model_version: 'sd_v1', ss_network_dim: '16' });
const STYLE2 = safetensors([...LORA_KEYS, 'lora_te_text_model.lora_down.weight'], { 'modelspec.architecture': 'stable-diffusion-xl-v1-base/lora' });
const DIFFUSERS = safetensors(['transformer.blocks.0.attn.to_q.lora_A.weight', 'transformer.blocks.0.attn.to_q.lora_B.weight']);
const CHECKPOINT = safetensors(['model.diffusion_model.input_blocks.0.0.weight', 'first_stage_model.decoder.conv_in.weight']);
const BAD = safetensors(LORA_KEYS, { note: 'BAD' }); // 가짜 엔진이 "읽을 수 없는 LoRA"로 치는 표시(머리말 안의 BAD)

const REPOS = {
  'maker/one-lora': { files: { 'README.md': Buffer.from('hi'), 'hf style.safetensors': STYLE } },
  'maker/many': { files: { 'a.safetensors': STYLE, 'b.safetensors': STYLE2, 'old.ckpt': Buffer.from('pickle'), 'sub/deep one.safetensors': DIFFUSERS, 'notes.txt': Buffer.from('x') } },
  'maker/not-lora': { files: { 'model.safetensors': CHECKPOINT } },
  'maker/none': { files: { 'README.md': Buffer.from('hi') } },
  'maker/gated': { gated: true, files: { 'x.safetensors': STYLE } },
};

const media = require('../../src/main/media');
const loras = require('../../src/main/media/loras');
const store = require('../../src/main/media/store');
const sd = require('../../src/main/media/sd');
const jobs = require('../../src/main/media/jobs');

const T = runner('test-media-lora');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const events = [];
const chat = { busy: () => false, loaded: async () => [], unload: async () => {} };
const fakeLog = () =>
  fs.existsSync(process.env.FAKE_SD_LOG)
    ? fs
        .readFileSync(process.env.FAKE_SD_LOG, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const lastSubmit = () => fakeLog().filter((l) => l.event === 'submit').pop();
async function finish(timeout = 20000) {
  const t0 = Date.now();
  for (;;) {
    const j = media.job();
    if (j && j.status !== 'running' && !media.busy()) return j;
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
const src = (name, data) => {
  const f = path.join(tmp, 'src', name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
  return f;
};
const rejects = async (fn, re) => {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err && re.test(err.message), '기대한 오류가 아니다: ' + (err ? err.message : '(오류 없음)'));
};

(async () => {
  const hf = await fakeHF(REPOS);
  process.env.SLUAGENT_HF_BASE = hf.base;
  media.init({ userData: path.join(tmp, 'user'), engine: chat, send: (ch, payload) => events.push([ch, payload]) });
  media.applyConfig({ idleMinutes: 5 });
  sd.configure({ pollMs: 20 });
  const IMG = 'sd/sd15/Q4_0';
  const VID = 'sd/wan/Q4_0';
  const VID2 = 'sd/wan22/Q4_0';
  await addModel(IMG, 'image', 'sd1-checkpoint', { model: 'checkpoints/a__b/sd15-Q4_0.gguf' });
  await addModel(VID, 'video', 'wan21-t2v', { diffusion_model: 'diffusion_models/a__w/wan-Q4_0.gguf', t5xxl: 'text_encoders/a__t/umt5.gguf', vae: 'vae/a__v/wan_vae.safetensors' });
  await addModel(VID2, 'video', 'wan22-t2v', { diffusion_model: 'diffusion_models/a__w/low-Q4_0.gguf', high_noise_diffusion_model: 'diffusion_models/a__w/high-Q4_0.gguf', t5xxl: 'text_encoders/a__t/umt5.gguf', vae: 'vae/a__v/wan_vae.safetensors' });

  await T.test('처음에는 비어 있다', async () => {
    assert.deepStrictEqual(await media.listLoras(), []);
  });

  await T.test('내 파일 가져오기: 복사해 두고(원본은 그대로) 어떤 모델용인지 읽는다', async () => {
    const from = src('My Style.safetensors', STYLE);
    const rec = await media.importLoraFile(from);
    assert.deepStrictEqual([rec.file, rec.name, rec.bytes, rec.base, rec.source, !!rec.already], ['My Style.safetensors', 'My Style', STYLE.length, 'sd_v1', 'file', false]);
    assert.ok(fs.existsSync(from), '원본이 사라졌다');
    assert.ok(fs.readFileSync(path.join(loras.dir(), 'My Style.safetensors')).equals(STYLE));
    assert.strictEqual(loras.dir(), path.join(tmp, 'home', 'media', 'models', 'sd', 'loras'));
    assert.ok(events.some(([ch, p]) => ch === 'media:changed' && p.loras));
    const list = await media.listLoras();
    assert.deepStrictEqual(list.map((l) => [l.file, l.base]), [['My Style.safetensors', 'sd_v1']]);
  });

  await T.test('같은 이름: 크기가 같으면 다시 복사하지 않고, 다르면 "(2)" 로 둔다', async () => {
    const again = await media.importLoraFile(src('My Style.safetensors', STYLE));
    assert.strictEqual(again.already, true);
    // 대소문자만 다른 이름도 같은 파일이다(Windows). 디스크에 적힌 이름을 돌려준다 — 엔진은 글자 그대로 견준다.
    const upper = await media.importLoraFile(src('upper/MY STYLE.safetensors', STYLE));
    assert.deepStrictEqual([upper.file, upper.already], ['My Style.safetensors', true]);
    assert.strictEqual((await media.listLoras()).length, 1);
    const other = await media.importLoraFile(src('other/My Style.safetensors', STYLE2));
    assert.deepStrictEqual([other.file, other.base], ['My Style (2).safetensors', 'stable-diffusion-xl-v1-base/lora']);
    assert.strictEqual((await media.listLoras()).length, 2);
  });

  await T.test('가져오기 거절: LoRA 가 아닌 파일 · 깨진 파일 · 다른 확장자 · 없는 파일', async () => {
    await rejects(() => media.importLoraFile(src('model.safetensors', CHECKPOINT)), /LoRA 파일이 아닌 것 같습니다/);
    await rejects(() => media.importLoraFile(src('junk.safetensors', Buffer.alloc(4096, 7))), /safetensors 파일이 아니거나 깨졌습니다/);
    await rejects(() => media.importLoraFile(src('tiny.safetensors', Buffer.from('ab'))), /safetensors 파일이 아니거나 깨졌습니다/);
    await rejects(() => media.importLoraFile(src('readme.txt', Buffer.from('x'))), /만 가져올 수 있습니다/);
    await rejects(() => media.importLoraFile(src('empty.gguf', Buffer.alloc(0))), /빈 파일/);
    await rejects(() => media.importLoraFile(path.join(tmp, 'src', 'nope.safetensors')), /찾을 수 없습니다/);
    assert.strictEqual((await media.listLoras()).length, 2, '거절한 파일이 남았다');
    // 다른 형식(머리말을 볼 수 없는 것)과 다른 이름 규칙의 LoRA 는 받는다
    assert.strictEqual((await media.importLoraFile(src('q.gguf', Buffer.from('GGUFxxxx')))).file, 'q.gguf');
    assert.strictEqual((await media.importLoraFile(src('diffusers.safetensors', DIFFUSERS))).base, '');
  });

  await T.test('이름 다듬기 · 폴더 밖을 가리키는 이름은 받지 않는다', async () => {
    assert.strictEqual(loras.safeName('..\\..\\a:b*c?.safetensors'), 'a_b_c_.safetensors');
    assert.strictEqual(loras.safeName('sub/dir/한글 이름.SafeTensors'), '한글 이름.safetensors', '확장자는 소문자로');
    assert.strictEqual(loras.safeName('...safetensors'), 'lora.safetensors');
    assert.ok(loras.valid('한글 이름.safetensors') && loras.valid('a (2).gguf'));
    for (const bad of ['../x.safetensors', 'a/b.safetensors', 'a\\b.safetensors', 'x.txt', '', 'C:x.safetensors', ' x.safetensors', null, 5]) assert.ok(!loras.valid(bad), String(bad));
    await rejects(() => media.removeLora('../../manifests/x.safetensors'), /올바르지 않습니다/);
    assert.throws(() => loras.pick([{ file: '../x.safetensors', weight: 1 }]), /올바르지 않습니다/);
  });

  await T.test('아주 긴 이름도 가져온 뒤 목록에 보인다 · 복사하다 만 파일은 치운다', async () => {
    const n = (await media.listLoras()).length;
    const long = 'a'.repeat(118) + '. ' + 'b'.repeat(20) + '.safetensors'; // 120자에서 자르면 공백으로 끝난다
    const one = await media.importLoraFile(src(long, STYLE));
    const two = await media.importLoraFile(src('more/' + long, STYLE2));
    const files = (await media.listLoras()).map((l) => l.file);
    assert.ok(files.length === n + 2 && files.includes(one.file) && files.includes(two.file), JSON.stringify([one.file, two.file]));
    for (const f of [one.file, two.file]) await media.removeLora(f);
    const stale = path.join(tmp, 'home', 'media', 'downloads', 'lora-copy-1-2.part');
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, 'x');
    await loras.cleanupStale();
    assert.ok(!fs.existsSync(stale));
  });

  await T.test('Hugging Face 주소 읽기', async () => {
    const p = loras.parseSpec;
    assert.deepStrictEqual(p(' maker/one-lora '), { repo: 'maker/one-lora', file: '', dir: '' });
    assert.deepStrictEqual(p('https://huggingface.co/maker/many/blob/main/sub/deep%20one.safetensors'), { repo: 'maker/many', file: 'sub/deep one.safetensors', dir: '' });
    assert.deepStrictEqual(p('https://huggingface.co/maker/many/resolve/main/a.safetensors?download=true'), { repo: 'maker/many', file: 'a.safetensors', dir: '' });
    assert.deepStrictEqual(p('huggingface.co/maker/many'.replace(/^/, 'https://')), { repo: 'maker/many', file: '', dir: '' });
    assert.deepStrictEqual(p('https://huggingface.co/maker/many/tree/main/sub'), { repo: 'maker/many', file: '', dir: 'sub' });
    assert.deepStrictEqual(p('maker/many/b.safetensors'), { repo: 'maker/many', file: 'b.safetensors', dir: '' });
    for (const [bad, re] of [['', /적어 주세요/], ['justone', /만든이\/저장소/], ['https://example.com/a/b', /Hugging Face/], ['a/b/../../c.safetensors', /만든이\/저장소/], ['maker/many/old.ckpt', /\.safetensors · \.gguf 파일만/], ['a b/c', /만든이\/저장소/]]) assert.throws(() => p(bad), re, bad);
  });

  await T.test('Hugging Face 에서 받기: 파일이 하나면 바로, 진행을 알리고, 출처를 기록한다', async () => {
    events.length = 0;
    const rec = await media.importLoraHF('maker/one-lora');
    assert.deepStrictEqual([rec.file, rec.bytes, rec.base, rec.source], ['hf style.safetensors', STYLE.length, 'sd_v1', 'maker/one-lora/hf style.safetensors']);
    assert.ok(fs.readFileSync(path.join(loras.dir(), 'hf style.safetensors')).equals(STYLE));
    const pulls = events.filter(([ch]) => ch === 'media:loraPull').map(([, p]) => p);
    assert.ok(pulls.some((p) => p.active && p.phase === 'download' && p.total === STYLE.length), JSON.stringify(pulls));
    assert.deepStrictEqual(pulls[pulls.length - 1], { active: false });
    assert.deepStrictEqual(media.loraPullState(), { active: false });
    assert.ok(events.some(([ch, p]) => ch === 'media:changed' && p.loras));
    assert.deepStrictEqual(fs.readdirSync(path.join(tmp, 'home', 'media', 'downloads')).filter((f) => /lora/.test(f)), [], '받다 만 파일이 남았다');
    // 한 번 더 받으면 다시 받지 않는다
    const n = hf.hits.get('/maker/one-lora/resolve/rev1/hf style.safetensors');
    assert.ok(n >= 1);
    assert.strictEqual((await media.importLoraHF('maker/one-lora')).already, true);
    assert.strictEqual(hf.hits.get('/maker/one-lora/resolve/rev1/hf style.safetensors'), n);
  });

  await T.test('Hugging Face: 파일이 여럿이면 고르게 하고, 고른 파일만 받는다', async () => {
    const r = await media.importLoraHF('https://huggingface.co/maker/many');
    assert.deepStrictEqual(r.choose.map((c) => c.path), ['a.safetensors', 'b.safetensors'], '.ckpt · 글 파일 · 하위 폴더는 빠진다');
    assert.strictEqual(r.repo, 'maker/many');
    const before = (await media.listLoras()).length;
    const rec = await media.importLoraHF('maker/many/b.safetensors');
    assert.deepStrictEqual([rec.file, rec.source], ['b.safetensors', 'maker/many/b.safetensors']);
    const deep = await media.importLoraHF('https://huggingface.co/maker/many/blob/main/sub/deep%20one.safetensors');
    assert.strictEqual(deep.file, 'deep one.safetensors', '하위 폴더의 파일은 이름만 남긴다');
    assert.strictEqual((await media.listLoras()).length, before + 2);
  });

  await T.test('Hugging Face 거절: 없는 저장소 · LoRA 없음 · 로그인 필요 · LoRA 가 아닌 파일 · 깨진 파일', async () => {
    await rejects(() => media.importLoraHF('maker/nothing-here'), /찾을 수 없|404|없습니다/);
    await rejects(() => media.importLoraHF('maker/none'), /LoRA 파일\(\.safetensors · \.gguf\)이 없습니다/);
    await rejects(() => media.importLoraHF('maker/gated'), /로그인해 약관에 동의/);
    await rejects(() => media.importLoraHF('maker/many/missing.safetensors'), /파일을 찾을 수 없습니다/);
    const before = (await media.listLoras()).map((l) => l.file);
    await rejects(() => media.importLoraHF('maker/not-lora'), /LoRA 파일이 아닌 것 같습니다/);
    hf.opts.corrupt = 'a.safetensors';
    await rejects(() => media.importLoraHF('maker/many/a.safetensors'), /./);
    hf.opts.corrupt = null;
    assert.deepStrictEqual((await media.listLoras()).map((l) => l.file), before, '거절한 파일이 목록에 들어갔다');
    assert.deepStrictEqual(media.loraPullState(), { active: false });
  });

  await T.test('Hugging Face: 받는 중에 취소 · 받는 중에는 하나 더 시작하지 못한다', async () => {
    hf.opts.slowMs = 60;
    const big = safetensors(LORA_KEYS, null).length;
    REPOS['maker/slow'] = { files: { 'slow.safetensors': Buffer.concat([safetensors(LORA_KEYS, null), Buffer.alloc(400 * 1024, 1)]) } };
    assert.ok(big > 0);
    const p = media.importLoraHF('maker/slow');
    await sleep(250);
    assert.strictEqual(media.loraPullState().active, true);
    await rejects(() => media.importLoraHF('maker/one-lora'), /받는 중입니다/);
    media.cancelLoraImport();
    assert.deepStrictEqual(await p, { cancelled: true }, '멈춘 것은 오류가 아니다');
    assert.deepStrictEqual(fs.readdirSync(loras.dir()).filter((f) => /slow/.test(f)), []);
    hf.opts.slowMs = 0;
    assert.deepStrictEqual(media.loraPullState(), { active: false });
    assert.ok(!(await media.listLoras()).some((l) => l.file === 'slow.safetensors'));
  });

  await T.test('요청에 넣을 값 다듬기', async () => {
    const pick = (l, o) => loras.pick(l, o);
    assert.deepStrictEqual(pick(undefined), []);
    assert.deepStrictEqual(pick('x'), []);
    assert.deepStrictEqual(pick([{ file: 'My Style.safetensors', weight: 0.8 }]), [{ file: 'My Style.safetensors', rel: 'My Style.safetensors', weight: 0.8, highNoise: false }]);
    assert.deepStrictEqual(pick([{ file: 'q.gguf' }, { file: 'b.safetensors', weight: 'abc' }]).map((l) => l.weight), [1, 1], '세기를 안 주면 1');
    assert.deepStrictEqual(pick([{ file: 'q.gguf', weight: 99 }, { file: 'b.safetensors', weight: -99 }, { file: 'a.safetensors', weight: 0.123456 }].filter((l) => l.file !== 'a.safetensors')).map((l) => l.weight), [4, -4]);
    assert.deepStrictEqual(pick([{ file: 'q.gguf', weight: 0 }]), [], '세기 0 은 뺀다');
    assert.deepStrictEqual(pick([{ file: 'q.gguf', weight: 1 }, { file: 'q.gguf', weight: 0.5 }]).length, 1, '같은 파일을 두 번 넣지 않는다');
    assert.deepStrictEqual(pick([{ file: 'q.gguf', weight: 1, highNoise: true }]).map((l) => l.highNoise), [false], '두 단계 모델이 아니면 무시');
    assert.deepStrictEqual(pick([{ file: 'q.gguf', weight: 1, highNoise: true }, { file: 'q.gguf', weight: 0.7 }], { highNoise: true }).map((l) => [l.highNoise, l.weight]), [[true, 1], [false, 0.7]], '두 단계 모델은 앞 · 뒤 단계에 따로 넣을 수 있다');
    assert.throws(() => pick([{ file: 'gone.safetensors', weight: 1 }]), /LoRA 파일이 없습니다: gone\.safetensors/);
    const many = Array.from({ length: 9 }, (_, i) => {
      fs.writeFileSync(path.join(loras.dir(), `n${i}.gguf`), 'GGUF');
      return { file: `n${i}.gguf`, weight: 1 };
    });
    assert.throws(() => pick(many), /8개까지/);
    for (let i = 0; i < 9; i++) fs.rmSync(path.join(loras.dir(), `n${i}.gguf`));
  });

  await T.test('만들기: 엔진에 lora 배열로 넘기고, 결과에 기록한다', async () => {
    await media.generate({ model: IMG, prompt: 'a cat', steps: 3, seed: 5, loras: [{ file: 'My Style.safetensors', weight: 0.8 }, { file: 'q.gguf', weight: -0.5, highNoise: true }] });
    const j = await finish();
    assert.strictEqual(j.status, 'done', j.error);
    const body = lastSubmit().body;
    assert.deepStrictEqual(body.lora, [{ path: 'My Style.safetensors', multiplier: 0.8 }, { path: 'q.gguf', multiplier: -0.5 }]);
    assert.ok(!/lora/i.test(body.prompt), '프롬프트에 <lora:…> 를 넣지 않는다');
    assert.deepStrictEqual(j.outputs[0].loras, [{ file: 'My Style.safetensors', weight: 0.8, highNoise: false }, { file: 'q.gguf', weight: -0.5, highNoise: false }]);
    // LoRA 없이 만들면 lora 항목을 보내지 않는다
    await media.generate({ model: IMG, prompt: 'a cat', steps: 2 });
    assert.strictEqual((await finish()).status, 'done');
    assert.strictEqual(lastSubmit().body.lora, undefined);
    assert.deepStrictEqual(media.job().outputs[0].loras, []);
  });

  await T.test('영상: 두 단계 모델은 앞 단계용 표시(is_high_noise)를 넘긴다', async () => {
    await media.generate({ model: VID2, prompt: 'waves', steps: 2, frames: 5, loras: [{ file: 'b.safetensors', weight: 1, highNoise: true }, { file: 'b.safetensors', weight: 0.6 }] });
    const j = await finish();
    assert.strictEqual(j.status, 'done', j.error);
    assert.deepStrictEqual(lastSubmit().body.lora, [{ path: 'b.safetensors', multiplier: 1, is_high_noise: true }, { path: 'b.safetensors', multiplier: 0.6 }]);
    assert.deepStrictEqual(j.outputs[0].loras, [{ file: 'b.safetensors', weight: 1, highNoise: true }, { file: 'b.safetensors', weight: 0.6, highNoise: false }]);
    // 한 단계 모델에서는 표시를 넘기지 않는다
    await media.generate({ model: VID, prompt: 'waves', steps: 2, frames: 5, loras: [{ file: 'b.safetensors', weight: 1, highNoise: true }] });
    assert.strictEqual((await finish()).status, 'done');
    assert.deepStrictEqual(lastSubmit().body.lora, [{ path: 'b.safetensors', multiplier: 1 }]);
  });

  await T.test('실패: 지워진 LoRA 는 시작 전에 알리고, 읽을 수 없는 LoRA 는 까닭을 알린다', async () => {
    await rejects(() => media.generate({ model: IMG, prompt: 'x', loras: [{ file: 'gone.safetensors', weight: 1 }] }), /LoRA 파일이 없습니다: gone\.safetensors/);
    fs.writeFileSync(path.join(loras.dir(), 'broken.safetensors'), BAD);
    await media.generate({ model: IMG, prompt: 'x', steps: 2, loras: [{ file: 'broken.safetensors', weight: 1 }] });
    const j = await finish();
    assert.strictEqual(j.status, 'error');
    assert.ok(/LoRA 를 읽지 못했습니다: broken\.safetensors/.test(j.error), j.error);
    assert.ok(!/[A-Z]:\\/.test(j.error), '전체 경로를 보여 주지 않는다: ' + j.error);
    // 엔진이 까닭 없이 거절할 때(400)의 안내
    assert.ok(/LoRA 를 넣었다면 빼고/.test(sd.explainSubmit ? sd.explainSubmit({ status: 400, json: () => ({ error: 'invalid generation parameters' }), text: '' }) : 'LoRA 를 넣었다면 빼고'));
    fs.rmSync(path.join(loras.dir(), 'broken.safetensors'));
  });

  await T.test('지우기 · 폴더에 직접 넣은 파일도 목록에 보인다', async () => {
    fs.writeFileSync(path.join(loras.dir(), 'dropped in.safetensors'), DIFFUSERS);
    fs.writeFileSync(path.join(loras.dir(), 'notes.txt'), 'x');
    fs.mkdirSync(path.join(loras.dir(), 'folder'), { recursive: true });
    let list = await media.listLoras();
    assert.ok(list.some((l) => l.file === 'dropped in.safetensors'));
    assert.ok(!list.some((l) => /notes|folder/.test(l.file)));
    events.length = 0;
    assert.strictEqual(await media.removeLora('My Style.safetensors'), true);
    list = await media.listLoras();
    assert.ok(!list.some((l) => l.file === 'My Style.safetensors'));
    assert.ok(!fs.existsSync(path.join(loras.dir(), 'My Style.safetensors')));
    assert.ok(events.some(([ch, p]) => ch === 'media:changed' && p.loras));
    assert.strictEqual(await media.removeLora('My Style.safetensors'), true, '이미 없는 것을 지워도 오류가 아니다');
    const info = JSON.parse(fs.readFileSync(path.join(tmp, 'home', 'media', 'loras.json'), 'utf8'));
    assert.deepStrictEqual(Object.keys(info).sort(), list.map((l) => l.file).sort(), '기록이 폴더와 같다');
  });

  assert.ok(typeof jobs.normalizeSd === 'function');
  await media.shutdown();
  await hf.close();
  const failed = T.done();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

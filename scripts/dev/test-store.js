// 확인: engine/store.js 의 가져오기(하드링크)·목록·제거, 훑을 때 머리말을 다시 읽지 않는지, 잠긴 기록을 기다리는지.
// 시험용 Ollama 저장소를 임시 폴더에 만들어서 한다. 실제 앱 데이터도, 실제 Ollama 저장소도 보지 않는다.
//   node scripts/dev/test-store.js
//   node scripts/dev/test-store.js <Ollama 모델 폴더>     진짜 모델로도 해 본다(읽기와 하드링크 생성만 한다 — 내용을 바꾸지 않는다)
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { modelGguf } = require('./doc-fakes');

// Ollama 저장소와 같은 드라이브여야 하드링크가 된다
const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'store-test-' + Date.now());
const REAL = process.argv[2] ? path.resolve(process.argv[2]) : '';
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = REAL || path.join(tmp, 'ollama');
const store = require('../../src/main/engine/store');
const paths = require('../../src/main/engine/paths');

const free = () => {
  const s = fs.statfsSync(path.parse(tmp).root);
  return s.bavail * s.bsize;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 다른 프로그램(백신 · 백업)이 잡고 있는 것처럼 연다: 닫을 때까지 아무도 이 파일을 열지 못한다(libuv 의 UV_FS_O_EXLOCK — 공유 없이 열기)
const grab = (file) => fs.openSync(file, fs.constants.O_RDWR | 0x10000000);

// ---------- 시험용 Ollama 저장소 ----------
const blobOf = (sha) => path.join(paths.ollamaModels(), 'blobs', 'sha256-' + sha);
function addBlob(data) {
  const sha = crypto.createHash('sha256').update(data).digest('hex');
  fs.mkdirSync(path.dirname(blobOf(sha)), { recursive: true });
  fs.writeFileSync(blobOf(sha), data);
  return sha;
}
// layers: { model, system, params, projector } → 내용. at: manifests 아래의 자리(호스트/이름공간/모델/태그)
function addOllama(at, layers) {
  const file = path.join(paths.ollamaModels(), 'manifests', ...at.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const list = Object.entries(layers).map(([kind, data]) => ({ mediaType: 'application/vnd.ollama.image.' + kind, digest: 'sha256:' + addBlob(data), size: data.length }));
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 2, layers: list }));
}
function fakeOllama() {
  addOllama('registry.ollama.ai/library/tiny/1b', { model: modelGguf('Tiny One', 5000), system: Buffer.from('짧게 답한다.\n'), params: Buffer.from(JSON.stringify({ temperature: 0.2, stop: ['<x>'] })) });
  addOllama('registry.ollama.ai/someone/small/latest', { model: modelGguf('Small', 6000) });
  addOllama('hf.co/Owner/Repo-GGUF/Q4_K_M', { model: modelGguf('Repo', 7000) });
  // 가져올 수 없는 것들
  addOllama('registry.ollama.ai/library/cloud/latest', { params: Buffer.from('{}') });
  addOllama('registry.ollama.ai/library/sees/latest', { model: modelGguf('Sees', 100), projector: Buffer.from('x') });
  addOllama('registry.ollama.ai/library/broken/latest', { model: Buffer.from('this is not a model file') });
}

// ---------- 가져오기 · 목록 · 제거 ----------
async function importAll() {
  const scan = await store.scanOllama();
  console.log('가져올 수 있는 모델:');
  for (const it of scan) console.log(' ', it.ok ? 'OK ' : 'NO ', it.name.padEnd(52), it.ok ? `${(it.size / 1e9).toFixed(1)}GB ${it.parameterSize} ${it.quantization}${it.defaults ? ' defaults=' + JSON.stringify(it.defaults) : ''}` : it.reason);
  const ok = scan.filter((x) => x.ok);
  assert.ok(ok.length > 0, 'Ollama 모델이 하나도 없습니다');
  if (!REAL) {
    assert.deepStrictEqual(ok.map((x) => x.name), ['hf.co/Owner/Repo-GGUF:Q4_K_M', 'someone/small:latest', 'tiny:1b']);
    assert.deepStrictEqual(ok[2].defaults, { system: '짧게 답한다.', sampling: { temperature: 0.2 } });
    const why = Object.fromEntries(scan.filter((x) => !x.ok).map((x) => [x.name, x.reason]));
    assert.ok(/클라우드/.test(why['cloud:latest']) && /이미지 입력용/.test(why['sees:latest']) && /GGUF 파일이 아닙니다/.test(why['broken:latest']), JSON.stringify(why));
  }

  // 다른 곳(실제 앱 저장소 등)에서 이미 걸어 둔 링크가 있을 수 있으므로 시작할 때의 링크 수를 기준으로 삼는다
  const baseLinks = new Map(ok.map((x) => [x.name, fs.statSync(x.blob).nlink]));
  const before = free();
  const results = await store.importOllama(ok.map((x) => x.name));
  const after = free();
  console.log('가져오기 결과:', results.map((r) => `${r.name}=${r.ok ? r.link : 'ERR ' + r.error}`).join(', '));
  assert.ok(results.every((r) => r.ok), '가져오기 실패가 있습니다');
  // 하드링크면 디스크를 더 쓰지 않는다(다른 프로그램의 쓰기를 감안해 1GB 여유)
  console.log(`디스크 여유 공간 변화: ${((before - after) / 1e6).toFixed(1)}MB`);
  assert.ok(before - after < 1e9, '디스크를 더 썼습니다(복사된 것 같습니다)');

  const list = await store.list();
  assert.strictEqual(list.length, ok.length);
  for (const it of ok) {
    const m = await store.get(it.name);
    const a = fs.statSync(it.blob);
    const b = fs.statSync(m.file);
    if (!REAL) assert.strictEqual(m.link, 'hardlink');
    if (m.link === 'hardlink') {
      assert.strictEqual(String(a.ino), String(b.ino), '같은 파일이 아닙니다');
      assert.strictEqual(b.nlink, baseLinks.get(it.name) + 1, '링크가 하나 늘어야 합니다');
    }
    const s = await store.show(it.name);
    console.log(' ', it.name.padEnd(52), m.link, `nlink=${b.nlink}`, s.parameterSize, s.quantization, `ctx=${s.contextLength}`, s.capabilities.join(','));
  }
  assert.ok(await store.findBySha(ok[0].sha256), 'sha256 으로 찾지 못했습니다');

  // 다시 훑으면 이미 가져온 것으로 표시된다
  assert.ok((await store.scanOllama()).filter((x) => x.ok).every((x) => x.already));

  await lockedManifest(ok.map((x) => x.name));

  // 제거: 우리 쪽 링크만 사라지고 Ollama 쪽 파일은 그대로
  const first = ok[0];
  await store.remove(first.name);
  assert.ok(fs.existsSync(first.blob), 'Ollama 쪽 파일이 사라졌습니다!');
  assert.strictEqual(fs.statSync(first.blob).nlink, baseLinks.get(first.name), '링크 수가 처음으로 돌아와야 합니다');
  assert.strictEqual((await store.list()).length, ok.length - 1);
  assert.ok(!fs.existsSync(store.dirOf(first.name)));

  // 정리: 남은 링크도 지운다(원본은 남는다)
  for (const it of ok.slice(1)) await store.remove(it.name);
  for (const it of ok) assert.ok(fs.existsSync(it.blob));
  return ok.length;
}

// 앱을 켤 때 모델의 기록(manifest.json)을 다른 프로그램이 잠깐 잡고 있으면 놓을 때까지 기다린다.
// 예전에는 읽지 못한 모델을 없는 것으로 쳐서, 멀쩡한 모델이 앱을 다시 켤 때까지 목록에서 사라졌다.
async function lockedManifest(names) {
  const file = path.join(store.dirOf(names[0]), 'manifest.json');
  const fd = grab(file);
  store.invalidate(); // 처음 켠 것처럼
  setTimeout(() => fs.closeSync(fd), 400);
  const seen = (await store.list()).map((m) => m.name);
  assert.deepStrictEqual(seen.sort(), [...names].sort(), '기록이 잠긴 모델이 목록에서 사라졌다');
  // 기록이 없는 폴더(설치하다 만 것)는 기다리지 않고 지나간다
  const half = path.join(paths.storeDir(), 'half-00000000');
  fs.mkdirSync(half);
  store.invalidate();
  assert.strictEqual((await store.list()).length, names.length);
  fs.rmdirSync(half);
  console.log('기록이 잠깐 잠긴 모델도 목록에 남는다');
}

// ---------- 훑을 때 머리말을 다시 읽지 않는다 ----------
// 창을 다시 누를 때마다 훑는데, 모델마다 어휘 수십만 개를 매번 읽느라 앱이 0.5~1초씩 멈칫했다
async function scanAgain() {
  const opened = []; // 연 모델 파일
  const open = fsp.open;
  fsp.open = (file, ...rest) => (opened.push(path.basename(String(file)).slice(7)), open(file, ...rest));
  const scan = async () => {
    opened.length = 0;
    return new Map((await store.scanOllama()).map((x) => [x.name, x]));
  };
  try {
    const make = (title, at) => {
      const data = modelGguf(title, 3000);
      addOllama(at, { model: data });
      return crypto.createHash('sha256').update(data).digest('hex');
    };
    const a = make('Again A', 'registry.ollama.ai/library/again/a');
    const b = make('Again B', 'registry.ollama.ai/library/again/b');
    const first = await scan();
    assert.deepStrictEqual([opened.includes(a), opened.includes(b), first.get('again:a').ok], [true, true, true]);
    const second = await scan();
    assert.deepStrictEqual([opened.includes(a), opened.includes(b)], [false, false], '바뀌지 않은 파일을 다시 읽었다');
    assert.deepStrictEqual(second.get('again:a'), first.get('again:a'), '알려 주는 것은 같아야 한다');
    // 시각이나 크기가 바뀐 파일만 다시 읽는다
    const later = new Date(Date.now() + 60000);
    fs.utimesSync(blobOf(a), later, later);
    await scan();
    assert.deepStrictEqual([opened.includes(a), opened.includes(b)], [true, false], '시각이 바뀐 것만 읽어야 한다');
    fs.utimesSync(blobOf(b), later, later);
    await scan();
    fs.appendFileSync(blobOf(b), 'more');
    fs.utimesSync(blobOf(b), later, later);
    await scan();
    assert.deepStrictEqual([opened.includes(a), opened.includes(b)], [false, true], '크기가 바뀐 것만 읽어야 한다');

    // 읽지 못한 것은 기억하지 않는다: 잡고 있던 프로그램이 놓으면 다음에 훑을 때 나온다
    const c = make('Again C', 'registry.ollama.ai/library/again/c');
    const fd = grab(blobOf(c));
    const locked = (await scan()).get('again:c');
    fs.closeSync(fd);
    assert.deepStrictEqual([locked.ok, /EBUSY/.test(locked.reason)], [false, true], JSON.stringify(locked));
    await sleep(0);
    assert.strictEqual((await scan()).get('again:c').ok, true, '한 번 읽지 못한 모델을 계속 못 읽는 것으로 안다');
  } finally {
    fsp.open = open;
  }
  console.log('바뀌지 않은 파일의 머리말은 다시 읽지 않는다(시각 · 크기가 바뀐 것과 지난번에 읽지 못한 것만 읽는다)');
}

(async () => {
  fs.mkdirSync(tmp, { recursive: true });
  if (!REAL) fakeOllama();
  const count = await importAll();
  if (!REAL) await scanAgain();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`OK: ${count}개 모델 가져오기·목록·제거 확인, Ollama 원본 ${count}개 그대로 (${REAL ? paths.ollamaModels() : '시험용 저장소'})`);
})().catch((e) => {
  console.error('FAIL:', e);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
  process.exit(1);
});

// 확인: engine/runtime.js 의 엔진 업데이트(최신 릴리스 확인 → 받아 두기 → 바꿔 쓰기 → 되돌리기).
// 가짜 릴리스 서버를 띄워서 하므로 아무것도 내려받지 않고 GPU 도 쓰지 않는다.
// "엔진" 파일로는 Windows 의 tar.exe 를 이름만 바꿔 쓴다(--version 에 정상 종료하는 작은 실행 파일이면 된다).
//   node scripts/dev/test-engine-update.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const { listen } = require('./media-fakes');
const { execFileSync } = require('child_process');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'update-test-' + Date.now());
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.SLUAGENT_ENGINE_VARIANT = 'cpu';
delete process.env.SLUAGENT_ENGINE_EXE;

const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// llama-server.exe 하나가 든 zip
function fakeZip(name) {
  const stage = path.join(tmp, 'stage-' + name);
  fs.mkdirSync(stage, { recursive: true });
  fs.copyFileSync(TAR, path.join(stage, 'llama-server.exe'));
  const zip = path.join(tmp, name);
  execFileSync(TAR, ['-a', '-c', '-f', zip, '-C', stage, 'llama-server.exe']);
  return fs.readFileSync(zip);
}

const files = new Map(); // 이름 → Buffer
const dlHits = new Map(); // 이름 → 내려받기 요청 수
let release = null; // 지금 서버가 "최신"이라고 답할 릴리스
const byTag = new Map(); // /tags/<태그> 로 답할 빌드 릴리스
let apiStatus = 200;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/latest') {
    if (apiStatus !== 200) return res.writeHead(apiStatus).end('{}');
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(release));
  }
  const t = /^\/tags\/(.+)$/.exec(url.pathname);
  if (t) {
    const rel = byTag.get(t[1]);
    return res.writeHead(rel ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(rel || {}));
  }
  const m = /^\/dl\/(.+)$/.exec(url.pathname);
  const buf = m && files.get(decodeURIComponent(m[1]));
  if (!buf) return res.writeHead(404).end();
  dlHits.set(decodeURIComponent(m[1]), (dlHits.get(decodeURIComponent(m[1])) || 0) + 1);
  const r = /bytes=(\d+)-/.exec(req.headers.range || '');
  const from = r ? Number(r[1]) : 0;
  if (from >= buf.length) return res.writeHead(416).end();
  res.writeHead(r ? 206 : 200, { 'Content-Length': buf.length - from, ...(r ? { 'Content-Range': `bytes ${from}-${buf.length - 1}/${buf.length}` } : {}) });
  res.end(buf.subarray(from));
});

(async () => {
  fs.mkdirSync(tmp, { recursive: true });
  await listen(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.SLUAGENT_ENGINE_API = base + '/latest';
  const runtime = require('../../src/main/engine/runtime');
  const paths = require('../../src/main/engine/paths');
  const pinned = require('../../src/main/engine/builds.json');
  const asset = (name, buf, extra = {}) => {
    files.set(name, buf);
    return { name, size: buf.length, digest: 'sha256:' + sha(buf), browser_download_url: `${base}/dl/${name}`, ...extra };
  };
  const log = (...a) => console.log(' ·', ...a);

  // 준비: 고정해 둔 빌드가 설치돼 있는 것처럼 만든다
  const pinnedDir = path.join(paths.buildsDir(), `${pinned.tag}-cpu`);
  fs.mkdirSync(pinnedDir, { recursive: true });
  fs.copyFileSync(TAR, path.join(pinnedDir, 'llama-server.exe'));
  fs.writeFileSync(path.join(pinnedDir, '.ok.json'), JSON.stringify({ tag: pinned.tag, variant: 'cpu', version: 'pinned' }));
  let st = await runtime.status();
  assert.ok(st.state === 'ready' && st.build === pinned.tag && st.updated === false && st.pinnedBuild === pinned.tag);

  // 1) 같은 버전·옛 버전 → 새 버전 없음
  release = { tag_name: pinned.tag, assets: [] };
  let u = await runtime.checkUpdate();
  assert.ok(!u.newer && u.current === pinned.tag && u.latest === pinned.tag);
  release = { tag_name: 'b100', assets: [] };
  assert.ok(!(await runtime.checkUpdate()).newer);
  log('새 버전 없음 확인');

  // 2) 새 버전이지만 받을 수 없는 경우: 이 PC 용 파일이 없음, 체크섬이 없음, 엉뚱한 태그
  const zipNew = fakeZip('llama-b99999-bin-win-cpu-x64.zip');
  release = { tag_name: 'b99999', published_at: '2027-01-02T03:04:05Z', assets: [asset('llama-b99999-bin-ubuntu-x64.zip', Buffer.from('x'))] };
  u = await runtime.checkUpdate();
  assert.ok(u.newer && !u.installable && /자동으로 설치할 수 없습니다/.test(u.reason) && !u.spec);
  release = { tag_name: 'b99999', assets: [{ ...asset('llama-b99999-bin-win-cpu-x64.zip', zipNew), digest: null }] };
  assert.ok(!(await runtime.checkUpdate()).installable, '체크섬이 없는 파일은 받지 않는다');
  release = { tag_name: 'v2.0-weird', assets: [] };
  assert.ok(!(await runtime.checkUpdate()).newer);
  log('받을 수 없는 릴리스 3종 확인');

  // 3) CUDA 파일 고르기: 12.4 가 있으면 그것, 없으면 가장 낮은 버전. 런타임 zip 이 없으면 고르지 않는다
  const a = (name) => ({ name, size: 10, digest: 'sha256:' + 'a'.repeat(64), browser_download_url: `${base}/dl/${name}` });
  let spec = runtime.specFromRelease({ tag_name: 'b5', assets: [a('llama-b5-bin-win-cuda-13.5-x64.zip'), a('llama-b5-bin-win-cuda-12.4-x64.zip'), a('cudart-llama-bin-win-cuda-12.4-x64.zip'), a('cudart-llama-bin-win-cuda-13.5-x64.zip'), a('llama-b5-bin-win-cpu-x64.zip')] });
  assert.deepStrictEqual(spec.variants.cuda12.files.map((f) => f.name), ['llama-b5-bin-win-cuda-12.4-x64.zip', 'cudart-llama-bin-win-cuda-12.4-x64.zip']);
  assert.strictEqual(spec.variants.cuda12.files[1].shared, '12.4');
  assert.ok(spec.variants.cpu);
  spec = runtime.specFromRelease({ tag_name: 'b5', assets: [a('llama-b5-bin-win-cuda-13.5-x64.zip'), a('cudart-llama-bin-win-cuda-13.5-x64.zip')] });
  assert.ok(spec.variants.cuda12.label.includes('13.5') && spec.variants.cuda12.files[1].shared === '13.5');
  assert.strictEqual(runtime.specFromRelease({ tag_name: 'b5', assets: [a('llama-b5-bin-win-cuda-13.5-x64.zip')] }), null);
  log('CUDA 파일 고르기 확인');

  // 4) 받아 두기 → 아직은 예전 빌드 → 바꿔 쓰기.
  //    실제 구조대로: 안정 릴리스(v9.9.0)에는 nightly-tag.txt 만 있고, 파일은 그것이 가리키는 빌드 릴리스(b99999)에 있다.
  byTag.set('b99999', { tag_name: 'b99999', name: 'b99999', prerelease: true, published_at: '2027-01-01T00:00:00Z', assets: [asset('llama-b99999-bin-win-cpu-x64.zip', zipNew)] });
  release = { tag_name: 'v9.9.0', name: 'v9.9.0', published_at: '2027-01-02T03:04:05Z', assets: [asset('nightly-tag.txt', Buffer.from('b99999\n'))] };
  u = await runtime.checkUpdate();
  assert.ok(u.newer && u.installable && u.latest === 'b99999' && u.stable === 'v9.9.0' && u.publishedAt.startsWith('2027-01-02') && u.downloadBytes === zipNew.length && u.label === 'CPU 전용', JSON.stringify({ ...u, spec: undefined }));
  // 안정 릴리스가 가리키는 빌드가 없어졌으면(404) 오류로 알린다
  release = { tag_name: 'v9.9.1', assets: [asset('nightly-tag.txt', Buffer.from('b77777'))] };
  await assert.rejects(() => runtime.checkUpdate(), /HTTP 404/);
  release = { tag_name: 'v9.9.0', name: 'v9.9.0', published_at: '2027-01-02T03:04:05Z', assets: [asset('nightly-tag.txt', Buffer.from('b99999\n'))] };
  u = await runtime.checkUpdate();
  const phases = new Set();
  const during = [];
  // 받다가 취소하면 받던 것이 남지 않고, 쓰던 엔진은 그대로다
  const { cancel } = require('../../src/main/abort');
  const user = new AbortController();
  await assert.rejects(runtime.install({ spec: u.spec, signal: user.signal, onProgress: (p) => p.phase === 'download' && cancel(user) }), (e) => e.name === 'AbortError');
  assert.deepStrictEqual(fs.readdirSync(paths.buildsDir()).filter((f) => /99999|^\.(tmp|download)/.test(f)), [], '취소했는데 받던 것이 남았다');
  assert.strictEqual((await runtime.status()).state, 'ready');
  dlHits.clear();
  await runtime.install({
    spec: u.spec,
    onProgress: (p) => {
      phases.add(p.phase);
      if (!during.length) during.push(runtime.status());
    },
  });
  // 받는 동안에도 지금 엔진은 그대로 쓸 수 있어야 한다
  const mid = await during[0];
  assert.ok(mid.state === 'ready' && mid.build === pinned.tag && mid.updating === true, '받는 동안의 상태: ' + JSON.stringify(mid));
  assert.ok(phases.has('download') && phases.has('extract') && phases.has('check'), [...phases].join(','));
  const newDir = path.join(paths.buildsDir(), 'b99999-cpu');
  assert.ok(fs.existsSync(path.join(newDir, 'llama-server.exe')) && JSON.parse(fs.readFileSync(path.join(newDir, '.ok.json'), 'utf8')).tag === 'b99999');
  st = await runtime.status();
  assert.strictEqual(st.build, pinned.tag, '받기만 했을 때는 아직 예전 빌드');
  runtime.useSpec(u.spec);
  st = await runtime.status();
  assert.ok(st.state === 'ready' && st.build === 'b99999' && st.updated === true && st.exe.startsWith(newDir) && runtime.tag === 'b99999');
  assert.ok(!(await runtime.checkUpdate()).newer, '바꾼 뒤에는 최신');
  log(`받아 두기 → 바꿔 쓰기 확인 (단계: ${[...phases].join(' → ')})`);

  // 4-2) 이미 받아서 확인해 둔 빌드는 다시 받지 않는다
  //      (받아 두고도 모델을 쓰는 중이라 바꾸지 못했을 때 "다시 누르면 다시 받지 않습니다"라고 안내한다)
  assert.strictEqual(dlHits.get('llama-b99999-bin-win-cpu-x64.zip'), 1);
  const again = await runtime.install({ spec: u.spec });
  assert.ok(again.build === 'b99999' && dlHits.get('llama-b99999-bin-win-cpu-x64.zip') === 1, '다시 받았다: ' + JSON.stringify([...dlHits]));
  log('받아 둔 빌드를 다시 받지 않는 것 확인');

  // 5) 쓰지 않는 빌드 정리
  const mkBuild = (tag) => {
    const dir = path.join(paths.buildsDir(), `${tag}-cpu`);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(TAR, path.join(dir, 'llama-server.exe'));
    fs.writeFileSync(path.join(dir, '.ok.json'), '{}');
    return dir;
  };
  const stray = mkBuild('b11111'); // 고정해 둔 빌드보다 오래된 것(예전 앱 버전이 쓰던 엔진)
  const between = mkBuild('b50000'); // 고정해 둔 빌드보다 새것(받아 두고 아직 바꾸지 않은 업데이트일 수 있다)
  // 앱을 켤 때: 오래된 것만 지운다
  await runtime.prune({ olderOnly: true });
  assert.ok(!fs.existsSync(stray) && fs.existsSync(between) && fs.existsSync(pinnedDir) && fs.existsSync(newDir));
  // 업데이트를 마친 뒤: 고정 빌드와 지금 빌드만 남긴다
  await runtime.prune();
  assert.ok(!fs.existsSync(between) && fs.existsSync(pinnedDir) && fs.existsSync(newDir));
  log('쓰지 않는 빌드 정리 확인');

  // 6) 되돌리기
  assert.strictEqual(runtime.useSpec(null), false);
  st = await runtime.status();
  assert.ok(st.build === pinned.tag && st.updated === false && st.state === 'ready');
  // 고정해 둔 빌드보다 새것이 아닌 "받아 둔 빌드"는 쓰지 않는다(앱을 새 버전으로 올려 고정 빌드가 더 새것이 된 경우)
  assert.strictEqual(runtime.useSpec({ ...u.spec, tag: 'b100' }), false);
  assert.strictEqual(runtime.useSpec({ ...u.spec, tag: pinned.tag }), false);
  st = await runtime.status();
  assert.ok(runtime.tag === pinned.tag && st.updated === false);
  assert.strictEqual(runtime.useSpec(u.spec), true);
  runtime.useSpec(null);
  log('되돌리기 확인');

  // 7) 받은 파일이 릴리스 정보의 체크섬과 다르면 설치하지 않는다(지금 엔진은 그대로)
  const bad = asset('llama-b99998-bin-win-cpu-x64.zip', zipNew);
  bad.digest = 'sha256:' + 'b'.repeat(64);
  const badSpec = runtime.specFromRelease({ tag_name: 'b99998', assets: [bad] });
  await assert.rejects(() => runtime.install({ spec: badSpec, signal: AbortSignal.timeout(60000) }), (e) => (log('체크섬 불일치: ' + e.message), /체크섬|sha256|손상|다릅니다/i.test(e.message)));
  assert.ok(!fs.existsSync(path.join(paths.buildsDir(), 'b99998-cpu')));
  assert.strictEqual((await runtime.status()).state, 'ready');

  // 8) 서버 오류는 알아볼 수 있는 말로
  apiStatus = 403;
  await assert.rejects(() => runtime.checkUpdate(), /잠시 막았습니다/);
  apiStatus = 500;
  await assert.rejects(() => runtime.checkUpdate(), /HTTP 500/);
  log('오류 안내 확인');

  // 9) "엔진이 그래픽카드를 찾지 못함"으로 적어 둔 기록은 앱을 켤 때마다 한 번 다시 확인한다.
  //    예전에는 그래픽카드 구성이 바뀌어야만 다시 물어서, 드라이버를 고친 뒤에도 계속 CPU 전용으로 알았다.
  process.env.SLUAGENT_ENGINE_VARIANT = 'vulkan';
  const hardware = require('../../src/main/hardware');
  const sig = runtime._test.hwSig(await hardware.detect());
  const vkDir = path.join(paths.buildsDir(), `${pinned.tag}-vulkan`);
  fs.mkdirSync(vkDir, { recursive: true });
  fs.copyFileSync(TAR, path.join(vkDir, 'llama-server.exe'));
  const okFile = path.join(vkDir, '.ok.json');
  fs.writeFileSync(okFile, JSON.stringify({ tag: pinned.tag, variant: 'vulkan', version: 'v', devices: [], hwSig: sig }));
  st = await runtime.status();
  assert.ok(st.state === 'ready' && st.variant === 'vulkan' && st.gpuMissing === true, JSON.stringify(st));
  let probes = 0;
  let answer = null;
  runtime._test.setProbe(async () => (probes++, answer));
  // 엔진이 답하지 않으면 적어 둔 것을 그대로 쓰고, 다음에 또 묻는다
  assert.deepStrictEqual(await runtime.devices(), []);
  assert.deepStrictEqual(await runtime.devices(), []);
  assert.strictEqual(probes, 2);
  // 이제는 찾는다(드라이버를 고쳤다): 기록을 고치고, "찾지 못함" 표시도 사라진다
  answer = [{ id: 'Vulkan0', name: 'Test GPU', totalMiB: 8000, freeMiB: 7000 }];
  assert.deepStrictEqual(await runtime.devices(), answer);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(okFile, 'utf8')).devices, answer);
  assert.strictEqual((await runtime.status()).gpuMissing, false);
  await runtime.devices();
  assert.strictEqual(probes, 3, '찾은 뒤에는 다시 묻지 않는다');
  // 찾았다고 적혀 있으면 앱을 다시 켜도 묻지 않는다
  runtime._test.setProbe(async () => (probes++, []));
  assert.deepStrictEqual(await runtime.devices(), answer);
  assert.strictEqual(probes, 3);
  runtime._test.setProbe(null);
  process.env.SLUAGENT_ENGINE_VARIANT = 'cpu';
  log('그래픽카드를 못 찾았다는 기록을 다시 확인하는 것 확인');

  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('OK: 엔진 업데이트 10가지 확인');
})().catch((e) => {
  console.error('FAIL:', e);
  server.close();
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
  process.exit(1);
});

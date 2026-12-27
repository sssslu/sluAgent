// 확인: engine/runtime.js 의 엔진 업데이트(최신 릴리스 확인 → 받아 두기 → 바꿔 쓰기 → 되돌리기)와 설치가 안 되는 경우들,
// engine/index.js 의 update()(답하는 중이면 끝날 때까지 기다렸다가 바꾸기 · 기다리다 취소 · 기다리는 중에 앱 끄기).
// 가짜 릴리스 서버를 띄워서 하므로 아무것도 내려받지 않고 GPU 도 쓰지 않는다. 그래픽카드도 가짜로 준다(PowerShell 을 띄우지 않는다).
// "엔진" 파일로는 Windows 의 tar.exe 를 이름만 바꿔 쓴다(--version 에 정상 종료하는 작은 실행 파일이면 된다).
// 대화까지 해 보는 곳에서는 node 를 이름만 바꿔 쓰고, 그 node 로 fake-engine.js 를 돌린다.
//   node scripts/dev/test-engine-update.js
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const Module = require('module');
const { listen } = require('./media-fakes');
const cp = require('child_process');
const { execFileSync } = cp;

const NEXT = process.argv[2] === '--next-start'; // 앱을 다음에 켰을 때를 흉내 내는 자식 프로세스(15번)
const tmp = NEXT ? process.argv[3] : path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'update-test-' + Date.now());
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
process.env.SLUAGENT_ENGINE_VARIANT = 'cpu';
process.env.SLUAGENT_FAKE_HW = path.join(tmp, 'hw.json');
for (const k of Object.keys(process.env)) if (/^(FAKE_|SLUAGENT_ENGINE_(EXE|PREARGS|ARGS)$)/.test(k)) delete process.env[k];

// 앱 설정(settings.js)이 찾는 electron: 여기서는 키를 암호화하지 않는다
const load = Module._load;
Module._load = (id, ...rest) => (id === 'electron' ? { safeStorage: { isEncryptionAvailable: () => false } } : load(id, ...rest));
// 방금 푼 엔진을 처음 띄워 보는 일(--version)을 시험이 바꿔 끼울 수 있게 한다
const realExecFile = cp.execFile;
let firstRun = null; // (file, args, opts, cb)
let stolen = ''; // 백신처럼: 압축을 푸는 바로 그때 이 파일을 가져간다(한 번)
cp.execFile = (file, args, opts, cb) => {
  if (stolen && args[0] === '-xf') {
    const done = cb;
    cb = (...r) => {
      const at = path.join(opts.cwd, stolen);
      if (fs.existsSync(at)) {
        fs.rmSync(at);
        stolen = '';
      }
      done(...r);
    };
  }
  return (firstRun && args[0] === '--version' ? firstRun : realExecFile)(file, args, opts, cb);
};

const userDir = path.join(tmp, 'user');
if (NEXT) {
  require('../../src/main/settings').init(userDir);
  require('../../src/main/engine')
    .status()
    .then((s) => console.log(JSON.stringify({ canChat: s.canChat, build: s.engine.build, updated: s.engine.updated })));
  return;
}

const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// llama-server.exe 하나가 든 zip. more: 함께 넣을 파일 이름들
function fakeZip(name, more = []) {
  const stage = path.join(tmp, 'stage-' + name);
  fs.mkdirSync(stage, { recursive: true });
  fs.copyFileSync(TAR, path.join(stage, 'llama-server.exe'));
  for (const n of more) fs.writeFileSync(path.join(stage, n), 'x');
  const zip = path.join(tmp, name);
  execFileSync(TAR, ['-a', '-c', '-f', zip, '-C', stage, 'llama-server.exe', ...more]);
  return fs.readFileSync(zip);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, what, ms = 60000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(20)) if (await cond()) return;
  throw new Error('기다리다 그만둠: ' + what);
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// 다른 프로그램(백신 · 백업)이 잡고 있는 것처럼 연다: 닫을 때까지 아무도 이 파일을 열지 못한다(libuv 의 UV_FS_O_EXLOCK — 공유 없이 열기)
const grab = (file) => fs.openSync(file, fs.constants.O_RDWR | 0x10000000);

const files = new Map(); // 이름 → Buffer
const dlHits = new Map(); // 이름 → 내려받기 요청 수
let release = null; // 지금 서버가 "최신"이라고 답할 릴리스
const byTag = new Map(); // /tags/<태그> 로 답할 빌드 릴리스
let apiStatus = 200;
let engine = null; // 앱의 엔진 창구(engine/index.js). 14번부터 쓴다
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

process.exitCode = 1; // 풀리지 않은 약속이 있으면 node 는 조용히 끝난다: 그것도 실패로 친다
(async () => {
  fs.mkdirSync(tmp, { recursive: true });
  fs.writeFileSync(process.env.SLUAGENT_FAKE_HW, JSON.stringify({ gpus: [{ name: 'Test GPU', vendor: 'amd', vramMB: 8192 }], ramMB: 32768, cpu: { name: 'Test CPU', cores: 8, threads: 16 } }));
  await listen(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.SLUAGENT_ENGINE_API = base + '/latest';
  require('../../src/main/request')._test.WAITS.fill(20); // 다시 물어보기 전에 쉬는 시간을 줄인다
  const runtime = require('../../src/main/engine/runtime');
  const paths = require('../../src/main/engine/paths');
  const pinned = require('../../src/main/engine/builds.json');
  const asset = (name, buf, extra = {}) => {
    files.set(name, buf);
    return { name, size: buf.length, digest: 'sha256:' + sha(buf), browser_download_url: `${base}/dl/${name}`, ...extra };
  };
  const log = (...a) => console.log(' ·', ...a);

  // 엔진이 모르는 모델 구조: 받기 전에는 곧 받을(고정해 둔) 빌드로 답하고, 받은 뒤에는 llama.dll 에서 찾는다
  assert.deepStrictEqual([...(await runtime.unknownArchs(['llama', 'nemochonk']))], ['nemochonk']);

  // 준비: 고정해 둔 빌드가 설치돼 있는 것처럼 만든다
  const pinnedDir = path.join(paths.buildsDir(), `${pinned.tag}-cpu`);
  fs.mkdirSync(pinnedDir, { recursive: true });
  fs.copyFileSync(TAR, path.join(pinnedDir, 'llama-server.exe'));
  fs.writeFileSync(path.join(pinnedDir, '.ok.json'), JSON.stringify({ tag: pinned.tag, variant: 'cpu', version: 'pinned' }));
  let st = await runtime.status();
  assert.ok(st.state === 'ready' && st.build === pinned.tag && st.updated === false && st.pinnedBuild === pinned.tag);
  fs.writeFileSync(path.join(pinnedDir, 'llama.dll'), 'xx\0llama\0qwen4exp\0');
  assert.deepStrictEqual([...(await runtime.unknownArchs(['llama', 'qwen4exp', 'qwen4', 'nemochonk']))], ['qwen4', 'nemochonk']);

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

  // ---------- 설치가 안 되는 경우들 ----------
  apiStatus = 200;
  const zipName = (tag) => `llama-${tag}-bin-win-cpu-x64.zip`;
  const newBuild = (tag, more) => ({ tag_name: tag, name: tag, published_at: '2027-01-01T00:00:00Z', assets: [asset(zipName(tag), fakeZip(zipName(tag), more))] });
  const specOf = (tag, more) => runtime.specFromRelease(newBuild(tag, more));
  const dirOf = (tag) => path.join(paths.buildsDir(), tag + '-cpu');
  const leftovers = () => fs.readdirSync(paths.buildsDir()).filter((n) => n.startsWith('.'));

  // 10) 엔진 폴더에서 꼭 필요한 파일이 사라지면(백신이 지움) 설치되지 않은 것으로 알리고, 다시 설치하면 고쳐진다.
  //     예전에는 실행 파일만 있으면 멀쩡하다고 보아, 다시 설치해도 "이미 있다"고 넘어가서 고칠 길이 없었다.
  const used = specOf('b99990', ['ggml.dll', 'ggml-base.dll', 'llama.dll', 'ggml-cpu-haswell.dll', 'llama-bench.exe']);
  await runtime.install({ spec: used });
  runtime.useSpec(used);
  for (const n of ['ggml-cpu-haswell.dll', 'llama-bench.exe']) fs.rmSync(path.join(dirOf('b99990'), n));
  assert.strictEqual((await runtime.status()).state, 'ready', '없어도 도는 파일이다');
  fs.rmSync(path.join(dirOf('b99990'), 'ggml-base.dll'));
  assert.strictEqual((await runtime.status()).state, 'missing', '엔진의 DLL 이 없는데 멀쩡하다고 한다');
  await runtime.install();
  assert.strictEqual((await runtime.status()).state, 'ready');
  assert.ok(fs.existsSync(path.join(dirOf('b99990'), 'ggml-base.dll')), '없어진 파일이 돌아와야 한다');
  // 앱을 켤 때 치우는 것은 정말로 설치하다 만 폴더뿐이다: 기록을 다른 프로그램이 잠깐 잡고 있는 엔진은 지우지 않는다
  fs.mkdirSync(dirOf('b99989'));
  fs.copyFileSync(TAR, path.join(dirOf('b99989'), 'llama-server.exe'));
  fs.mkdirSync(path.join(paths.buildsDir(), '.tmp-b99989-cpu-1'));
  const fd = grab(path.join(dirOf('b99990'), '.ok.json'));
  await runtime.cleanupStale();
  fs.closeSync(fd);
  assert.strictEqual((await runtime.status()).state, 'ready', '멀쩡한 엔진을 지웠다');
  // 기록이 잠깐 잠겨 있는 동안에도 설치되어 있는 것이다(그때 대화를 보내면 "엔진이 설치되어 있지 않습니다"라고 했다)
  const held = grab(path.join(dirOf('b99990'), '.ok.json'));
  st = await runtime.status();
  fs.closeSync(held);
  assert.deepStrictEqual([st.state, st.build], ['ready', 'b99990'], '잠긴 것을 없는 것으로 보았다');
  assert.deepStrictEqual([fs.existsSync(dirOf('b99989')), leftovers()], [false, []]);
  log('빠진 파일이 있는 엔진을 알아보고 다시 설치로 고치는 것 확인');

  // 10-2) NVIDIA 용: 여러 엔진이 같이 쓰는 CUDA 런타임에서 파일이 없어졌으면 그것도 다시 받는다.
  //       예전에는 기록만 보고 있다고 여겨서, 다시 설치해도 없는 채로 "설치됨"이 되었다
  const rt = 'cudart-llama-bin-win-cuda-12.4-x64.zip';
  const cudaZip = (name, list) => {
    const stage = path.join(tmp, 'stage-' + name);
    fs.mkdirSync(stage);
    for (const x of list) if (x.endsWith('.exe')) fs.copyFileSync(TAR, path.join(stage, x)); else fs.writeFileSync(path.join(stage, x), x);
    execFileSync(TAR, ['-a', '-c', '-f', path.join(tmp, name), '-C', stage, ...list]);
    return asset(name, fs.readFileSync(path.join(tmp, name)));
  };
  const cuda = runtime.specFromRelease({ tag_name: 'b99991', assets: [cudaZip('llama-b99991-bin-win-cuda-12.4-x64.zip', ['llama-server.exe', 'ggml.dll', 'ggml-cuda.dll']), cudaZip(rt, ['cublas64_12.dll', 'cublasLt64_12.dll', 'cudart64_12.dll'])] });
  process.env.SLUAGENT_ENGINE_VARIANT = 'cuda12';
  dlHits.clear();
  runtime.useSpec(cuda);
  await runtime.install();
  const [cudaDir, shared] = [path.join(paths.buildsDir(), 'b99991-cuda12'), path.join(paths.cudartDir(), '12.4')];
  fs.rmSync(path.join(cudaDir, 'cublasLt64_12.dll'));
  assert.strictEqual((await runtime.status()).state, 'missing');
  await runtime.install();
  assert.deepStrictEqual([(await runtime.status()).state, fs.existsSync(path.join(cudaDir, 'cublasLt64_12.dll')), dlHits.get(rt)], ['ready', true, 1], '같이 쓰는 것이 온전하면 거기서 이어 온다');
  for (const d of [cudaDir, shared]) fs.rmSync(path.join(d, 'cublasLt64_12.dll'));
  await runtime.install();
  assert.deepStrictEqual([(await runtime.status()).state, fs.existsSync(path.join(cudaDir, 'cublasLt64_12.dll')), dlHits.get(rt)], ['ready', true, 2], '같이 쓰는 것도 고쳐야 한다');
  // 백신은 대개 푸는 바로 그때 파일을 가져간다. 남은 것만 보고 "다 있다"고 적으면, 다시 설치해도 그 파일을 끝내 받지 않는다
  for (const name of ['cublasLt64_12.dll', 'ggml-cuda.dll']) {
    for (const d of [cudaDir, shared]) fs.rmSync(d, { recursive: true });
    stolen = name;
    await assert.rejects(runtime.install(), new RegExp(`압축을 푼 파일\\(${name}\\)이 사라졌습니다. 백신이`));
    assert.strictEqual((await runtime.status()).state, 'error');
    dlHits.clear();
    await runtime.install();
    assert.deepStrictEqual([(await runtime.status()).state, fs.existsSync(path.join(cudaDir, name)), dlHits.size], ['ready', true, 0], '받아 둔 것으로 다시 풀어야 한다');
  }
  process.env.SLUAGENT_ENGINE_VARIANT = 'cpu';
  runtime.useSpec(used);
  fs.rmSync(cudaDir, { recursive: true });
  log('같이 쓰는 CUDA 런타임이 망가졌으면 다시 받는 것 확인');

  // 11) 첫 실행이 느리거나 잠깐 막히는 PC(백신이 새 파일을 검사한다)는 실패가 아니다.
  //     기다리지 않고 셈만 한다: 첫 실행이 90초 걸리는 셈 치고, 제한 시간이 그보다 짧으면 넘긴 것으로 친다(예전 제한은 30초였다)
  const timedOut = () => Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', code: null });
  firstRun = (file, args, opts, done) => (opts.timeout < 90000 ? done(timedOut(), '', '') : realExecFile(file, args, opts, done));
  await runtime.install({ spec: specOf('b99992') });
  let tries = 0;
  firstRun = (...a) => {
    if (++tries === 1) throw Object.assign(new Error('spawn EBUSY'), { code: 'EBUSY' });
    return realExecFile(...a);
  };
  await runtime.install({ spec: specOf('b99993') });
  firstRun = null;
  assert.deepStrictEqual([tries, fs.existsSync(dirOf('b99992')), fs.existsSync(dirOf('b99993'))], [2, true, true]);
  log('첫 실행이 느리거나 잠깐 막혀도 기다렸다가 설치하는 것 확인');

  // 12) 실행되지 않는 까닭을 알아볼 수 있는 말로 알린다. 지금 엔진은 그대로 쓸 수 있고, 다시 해 볼 때 다시 받지 않는다
  const bad12 = specOf('b99994');
  const whyNot = async (run) => {
    firstRun = run;
    const e = await runtime.install({ spec: bad12 }).then(() => null, (x) => x);
    firstRun = null;
    assert.ok(e, '실행되지 않는 엔진을 설치했다고 한다');
    return e.message;
  };
  // Visual C++ 런타임이 없는 PC: 프로그램이 뜨자마자 0xC0000135 로 끝난다(여기서는 정말로 그 코드로 끝나는 프로그램을 띄운다)
  const exists = fs.existsSync;
  fs.existsSync = (p) => !/[\\/](vcruntime140|msvcp140)[^\\/]*\.dll$/i.test(String(p)) && exists(p);
  let text = await whyNot((file, args, opts, done) => realExecFile(process.execPath, ['-e', 'process.exit(0xC0000135)'], opts, done));
  fs.existsSync = exists;
  assert.match(text, /vcruntime140\.dll.*없습니다\. Microsoft Visual C\+\+ 재배포 가능 패키지\(x64\)를 설치한 뒤.*0xc0000135/);
  st = await runtime.status();
  assert.deepStrictEqual([st.state, st.build, st.updateError], ['ready', 'b99990', text], '지금 엔진은 그대로 쓰고, 까닭은 남는다');
  await until(() => fs.existsSync(path.join(paths.logsDir(), 'install.log')) && /b99994 을 설치하지 못했다\(check\).*Visual C\+\+/.test(fs.readFileSync(path.join(paths.logsDir(), 'install.log'), 'utf8')), '설치 기록');
  fs.existsSync = (p) => /[\\/](vcruntime140|msvcp140)[^\\/]*\.dll$/i.test(String(p)) || exists(p); // 런타임은 있다: 엔진의 DLL 이 없어진 것이다
  assert.match(runtime.exitWhy(0xc0000135), /엔진의 DLL 가운데 없는 것이 있습니다\. 백신이 지웠을 수 있습니다/);
  fs.existsSync = exists;
  assert.match(runtime.exitWhy(0xc0000139), /Visual C\+\+ 런타임이 오래됐을/);
  assert.match(runtime.exitWhy(0xc000001d), /CPU 가 지원하지 않는/);
  assert.match(runtime.exitWhy(1), /종료 코드 1$/);
  // 백신이 끝내 막는다. 1분을 기다리지 않게 띄울 때마다 시계를 1분 넘긴다
  const now = Date.now;
  let skew = 0;
  Date.now = () => now() + skew;
  text = await whyNot(() => {
    skew += 61000;
    throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
  });
  Date.now = now;
  assert.match(text, /엔진을 실행하지 못했습니다 \(EPERM\)\. 백신이 막았을 수 있습니다/);
  assert.match(await whyNot((file, args, opts, done) => done(timedOut(), '', '')), /5분 안에 뜨지 않았습니다\. 백신이/);
  assert.strictEqual(dlHits.get(zipName('b99994')), 1, '받아 둔 것을 두고 다시 받았다');
  await runtime.install({ spec: bad12 }); // 까닭을 없앤 뒤: 받아 둔 것으로 설치된다
  assert.deepStrictEqual([dlHits.get(zipName('b99994')), (await runtime.status()).updateError, leftovers()], [1, undefined, []]);
  log('실행되지 않는 까닭(Visual C++ 런타임 · 백신) 안내 확인');

  // 13) 디스크에 자리가 없으면 받기 전에 알린다. zip 과 푼 파일이 함께 들어갈 자리가 있어야 한다
  const big = specOf('b99995');
  const need = big.variants.cpu.files[0].size * 4 + 200e6; // zip + 푼 것(크기를 몰라 세 배로 어림) + 여유
  const statfs = fsp.statfs;
  fsp.statfs = async () => ({ bavail: need - 1, bsize: 1 });
  await assert.rejects(() => runtime.install({ spec: big }), /디스크 공간이 부족합니다/);
  assert.deepStrictEqual([dlHits.get(zipName('b99995')), fs.existsSync(dirOf('b99995')), leftovers().filter((n) => n.startsWith('.tmp'))], [undefined, false, []], '자리가 없는데 받기 시작했다');
  fsp.statfs = async () => ({ bavail: need, bsize: 1 });
  await runtime.install({ spec: big });
  fsp.statfs = statfs;
  assert.ok(fs.existsSync(dirOf('b99995')));
  log('디스크 공간을 받기 전에 확인하는 것 확인');

  // ---------- 앱이 하는 업데이트(engine/index.js) ----------
  // 지난번에 업데이트한 엔진(b99990)을 쓰는 앱을 켠다. 이 엔진은 node 로 바꿔 놓아 대화가 된다
  fs.copyFileSync(process.execPath, path.join(dirOf('b99990'), 'llama-server.exe'));
  runtime.useSpec(null);
  await runtime.prune({ olderOnly: true });
  for (const t of ['b99992', 'b99993', 'b99994', 'b99995']) fs.rmSync(dirOf(t), { recursive: true });
  const saved = () => (JSON.parse(fs.readFileSync(path.join(userDir, 'settings.json'), 'utf8')).engineBuild || {}).tag;
  fs.mkdirSync(userDir);
  fs.writeFileSync(path.join(userDir, 'settings.json'), JSON.stringify({ engineBuild: used }));
  require('../../src/main/settings').init(userDir);
  engine = require('../../src/main/engine');
  const engines = require('../../src/main/engine/server');
  const { store } = engine;
  const M = 'test/model:1';
  fs.mkdirSync(store.dirOf(M), { recursive: true });
  fs.writeFileSync(path.join(store.dirOf(M), store.MODEL_FILE), 'not a real model');
  fs.writeFileSync(path.join(store.dirOf(M), 'manifest.json'), JSON.stringify({ name: M, size: 1000, link: 'copy', meta: { contextLength: 32768, capabilities: ['completion'] } }));
  await engine.init();
  engines.configure({ idleMs: 0, preArgs: [path.join(__dirname, 'fake-engine.js')] });
  process.env.FAKE_LOAD_MS = '0';
  process.env.FAKE_CHAT_MS = '500'; // 답이 1.5초 넘게 이어진다
  const ANSWER = '그림 0장과 글 2자를 받았습니다.';
  // 답하는 중인 대화. main.js 처럼 한 차례가 끝날 때까지 모델을 붙잡아 둔다
  const talk = async () => {
    const t = { text: '', release: await engine.hold(M) };
    t.answer = engine.chat({ model: M, messages: [{ role: 'user', content: '안녕' }] }, { onChunk: (c) => (t.text += c.content) });
    await Promise.race([until(() => t.text, '답이 나오기 시작함'), t.answer]);
    t.pid = engines.pids()[0];
    return t;
  };
  // [업데이트]를 누른다. waiting: 다 받아 두고 답이 끝나기를 기다리기 시작했다
  const press = () => {
    const u = { phases: [], ctrl: new AbortController() };
    let late;
    const limit = new Promise((ok, no) => (late = setTimeout(() => no(new Error('업데이트가 끝나지 않는다: ' + u.phases.join(' → '))), 90000)));
    u.done = Promise.race([engine.update({ signal: u.ctrl.signal, onProgress: (p) => u.phases.at(-1) === p.phase || u.phases.push(p.phase) }), limit]).finally(() => clearTimeout(late));
    u.waiting = Promise.race([until(() => u.phases.includes('waiting'), '받아 두고 기다림'), u.done.then(() => assert.fail('답하는 중인데 엔진을 바꿨다'))]);
    return u;
  };
  const fresh = newBuild('b100001');
  byTag.set('b100001', fresh);
  release = { tag_name: 'v9.9.9', name: 'v9.9.9', assets: [asset('nightly-tag.txt', Buffer.from('b100001'))] };
  dlHits.clear();
  assert.deepStrictEqual([(await engine.status()).engine.build, (await engine.checkUpdate()).installable], ['b99990', true]);

  // 14) 답하는 중에 누르면: 답은 그대로 이어지고, 그동안 받아 두고 기다린다. 기다리다 취소하면 새것은 지우고 쓰던 엔진을 계속 쓴다.
  //     예전에는 답하는 중이면 받지도 않고 거절했고, 받는 사이에 답을 시작하면 다 받아 놓고 "엔진 설치 실패"로 끝났다
  let t = await talk();
  let u2 = press();
  await u2.waiting;
  assert.deepStrictEqual([u2.phases[0], u2.phases.at(-1), fs.existsSync(dirOf('b100001'))], ['download', 'waiting', true]);
  cancel(u2.ctrl);
  await assert.rejects(u2.done, { name: 'AbortError' });
  st = await engine.status();
  assert.deepStrictEqual([st.canChat, st.engine.build, st.engine.updateError, saved()], [true, 'b99990', undefined, 'b99990'], '취소는 실패가 아니다');
  assert.deepStrictEqual([fs.existsSync(dirOf('b100001')), fs.existsSync(dirOf('b99990')), leftovers()], [false, true, []], '받은 새 엔진만 지운다');
  await t.answer;
  t.release();
  assert.deepStrictEqual([t.text, engines.pids()[0]], [ANSWER, t.pid], '답이 끊겼거나 엔진을 다시 띄웠다');
  log(`답하는 중의 업데이트: 받아 두고 기다리기(${u2.phases.join(' → ')}), 기다리다 취소하기 확인`);

  // 14-2) 다른 모델의 대화가 차례를 기다리고 있어도, 기다린다고 알리고 취소도 바로 듣는다(그 줄에 함께 서서 둘 다 안 되었다)
  const M2 = 'test/other:1';
  fs.cpSync(store.dirOf(M), store.dirOf(M2), { recursive: true });
  fs.writeFileSync(path.join(store.dirOf(M2), 'manifest.json'), JSON.stringify({ name: M2, size: 1000, link: 'copy', meta: { contextLength: 32768, capabilities: ['completion'] } }));
  store.invalidate();
  process.env.FAKE_CHAT_MS = '2500'; // 앞의 답이 7초쯤 이어진다(새로 올리는 엔진부터)
  await engine.unload(M);
  t = await talk();
  let queued = false;
  const second = (async () => {
    const release = await engine.hold(M2);
    try {
      await engine.chat({ model: M2, messages: [{ role: 'user', content: '안녕' }] }, { onStatus: () => (queued = true) });
    } finally {
      release();
    }
  })();
  await until(() => queued, '둘째 대화가 차례를 기다림');
  u2 = press();
  await u2.waiting;
  assert.strictEqual(alive(t.pid), true);
  cancel(u2.ctrl);
  const pressedAt = Date.now();
  await assert.rejects(u2.done, { name: 'AbortError' });
  assert.ok(alive(t.pid) && engines.pids()[0] === t.pid, `앞의 답이 끝나고 다른 모델이 올라온 뒤에야 취소됐다(${Date.now() - pressedAt}ms)`);
  process.env.FAKE_CHAT_MS = '500';
  await t.answer;
  t.release();
  await second;
  await engine.unload(M2);
  log('다른 모델이 차례를 기다리는 동안의 업데이트와 취소 확인');

  // 15) 기다리는 중에 앱을 끄면(취소가 아니다) 받아 둔 새 엔진을 다음에 켤 때부터 쓴다
  t = await talk();
  u2 = press();
  await u2.waiting;
  u2.ctrl.abort();
  await assert.rejects(u2.done, { name: 'AbortError' });
  await Promise.allSettled([t.answer, engine.shutdown()]);
  t.release();
  const next = JSON.parse(execFileSync(process.execPath, [__filename, '--next-start', tmp], { encoding: 'utf8', timeout: 60000 }).trim().split('\n').pop());
  assert.deepStrictEqual(next, { canChat: true, build: 'b100001', updated: true }, '고른 엔진을 잊었다');
  log('기다리는 중에 앱을 꺼도 다음에 새 엔진으로 시작하는 것 확인');

  // 16) 답이 끝나면 저절로 바꾼다. 답 하나가 끝나도 에이전트가 아직 일하는 중이면 더 기다린다. 받아 둔 것을 다시 받지 않는다
  assert.strictEqual(dlHits.get(zipName('b100001')), 3); // 14번에서 두 번 취소하며 지운 것을 15번에서 다시 받았다
  t = await talk();
  u2 = press();
  await u2.waiting;
  await t.answer;
  await sleep(1500);
  assert.deepStrictEqual([t.text, (await runtime.status()).build, engines.pids()[0]], [ANSWER, 'b99990', t.pid], '붙잡고 있는 모델을 내렸다');
  t.release();
  st = await u2.done;
  assert.deepStrictEqual([st.state, st.build, st.updated, saved()], ['ready', 'b100001', true, 'b100001']);
  assert.deepStrictEqual([alive(t.pid), engines.loaded(), dlHits.get(zipName('b100001'))], [false, [], 3]);
  assert.deepStrictEqual([fs.existsSync(dirOf('b99990')), fs.existsSync(pinnedDir)], [false, true], '쓰지 않는 엔진은 지우고, 되돌릴 엔진은 남긴다');
  st = await engine.revert();
  assert.deepStrictEqual([st.build, saved()], [pinned.tag, undefined]);
  log('답이 끝나면 새 엔진으로 바꾸는 것 확인');

  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('OK: 엔진 업데이트 19가지 확인');
  process.exit(0); // 끝난 엔진을 기다리던 타이머(5초)까지 기다리지 않는다
})().catch(async (e) => {
  console.error('FAIL:', e);
  server.close();
  if (engine) await engine.shutdown().catch(() => {});
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
  process.exit(1);
});

// 엔진(llama.cpp 의 llama-server) 파일 설치와 확인.
//   - builds.json 에 고정해 둔 빌드의 zip 을 받아(sha256 확인) 임시 폴더에 풀고, 실행이 되는지 본 뒤 제자리로 옮긴다.
//   - CUDA 런타임(cudart)은 engine\cudart\<버전> 에 한 번만 두고 빌드 폴더에는 하드링크한다.
//     엔진 빌드를 올릴 때 런타임을 다시 받지 않기 위해서다.
//   - 압축은 Windows 에 들어 있는 tar.exe 로 푼다(PATH 의 다른 tar 는 zip 을 못 풀 수 있어 전체 경로로 부른다).
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { execFile } = require('child_process');
const paths = require('./paths');
const pinned = require('./builds.json'); // 앱과 함께 시험한 빌드
const hardware = require('../hardware');
const { fetchFile, sha256File, swapDir, sweep, checkSpace } = require('./fetchfile');
const { abortError, cancelled } = require('../abort');
const { writeFileAtomic, readMark } = require('../atomic');
const { TAR } = require('../sysbin');
const { journal } = require('../journal');
const request = require('../request');

const EXE = 'llama-server.exe';
const OK = '.ok.json';
const RELEASES = 'https://github.com/ggml-org/llama.cpp/releases/download/';

let installing = null; // { promise, progress }
let lastError = '';
let preferred = 'auto'; // 앱 설정에서 고른 엔진 종류('auto' = 이 PC 의 그래픽카드에 맞춰 고름)
// 지금 쓰는 빌드 명세. 보통은 고정해 둔 것이고, 사용자가 "엔진 업데이트"로 받은 새 빌드가 있으면 그것이다.
let builds = pinned;

const validSpec = (s) => !!(s && /^b\d+$/.test(String(s.tag || '')) && s.variants && typeof s.variants === 'object' && Object.keys(s.variants).length);

// 쓸 빌드를 정한다(null 이면 고정해 둔 빌드). engine/index.js 가 설정에서 읽어 넘긴다. → 넘겨받은 빌드를 쓰게 됐으면 true
// 고정해 둔 빌드보다 새것일 때만 쓴다. 앱을 새 버전으로 올리면 고정해 둔 빌드가 더 새것일 수 있는데, 예전에 받아 둔 빌드가
// 계속 이기면 새 앱이 함께 시험한 엔진을 쓰지 못하고, 화면은 그것을 "업데이트한 엔진"이라고 보여 준다.
function useSpec(s) {
  const use = validSpec(s) && tagNum(s.tag) > tagNum(pinned.tag);
  builds = use ? s : pinned;
  lastError = '';
  return use;
}

function run(file, args, { timeout = 60000, signal, cwd } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, signal, cwd, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// 엔진 종류(빌드 묶음의 이름)
//   cuda12  NVIDIA 그래픽카드. 가장 빠르지만 CUDA 런타임까지 약 750MB 를 받는다
//   vulkan  AMD · Intel 그래픽카드(NVIDIA 도 된다). 39MB
//   cpu     그래픽카드를 쓰지 않는다. 25MB
const VARIANT_IDS = ['cuda12', 'vulkan', 'cpu'];

// 앱 설정에서 고른 엔진 종류를 적용한다('auto' 또는 VARIANT_IDS 중 하나)
function setPreferred(v) {
  preferred = VARIANT_IDS.includes(v) ? v : 'auto';
  lastError = '';
  return preferred;
}

// 어떤 빌드를 쓸지: 시험용 환경 변수 → 앱 설정에서 고른 것 → 이 PC 의 그래픽카드에 맞는 것
async function variant() {
  const forced = process.env.SLUAGENT_ENGINE_VARIANT;
  if (forced && builds.variants[forced]) return forced;
  if (preferred !== 'auto') return preferred;
  return (await hardware.detect()).auto;
}

const buildDir = (v, spec = builds) => path.join(paths.buildsDir(), `${spec.tag}-${v}`);
const totalBytes = (v, spec = builds) => spec.variants[v].files.reduce((s, f) => s + f.size, 0);
// 실제로 내려받을 양(이미 있는 공용 런타임은 뺀다)
const pendingBytes = (v, spec = builds) => spec.variants[v].files.filter((f) => !(f.shared && sharedReady(f.shared))).reduce((s, f) => s + f.size, 0);
// 공용 런타임(CUDA)이 온전한가. 백신이 그 가운데 하나를 지웠으면 다시 받아야 한다(예전 기록에는 파일 이름이 없다: 늘 있는 셋을 본다)
const CUDA_DLLS = ['cublas64_12.dll', 'cublasLt64_12.dll', 'cudart64_12.dll'];
function sharedReady(key) {
  const dir = path.join(paths.cudartDir(), key);
  const j = readMark(path.join(dir, OK));
  return !!j && hasAll(dir, j.needs || CUDA_DLLS);
}

// 엔진이 뜨는 데 꼭 필요한 파일들(쓰지 않는 도구와 CPU 종류별 DLL 은 뺀다 — 백신이 그중 하나를 지워도 엔진은 돈다)
const NEEDED = /^(ggml(-base|-cuda|-vulkan)?|llama(-common|-server-impl)?|mtmd|libomp.*|cu.*)\.dll$/i;
const neededIn = (dir) => fs.readdirSync(dir).filter((n) => NEEDED.test(n));
const hasAll = (dir, names) => names.every((n) => fs.existsSync(path.join(dir, n)));
function readOk(dir) {
  const j = readMark(path.join(dir, OK));
  return j && hasAll(dir, [EXE, ...(j.needs || [])]) ? j : null;
}

// { state: 'missing' | 'installing' | 'ready' | 'error', build, variant, label, exe, downloadBytes, percent?, phase?, error?,
//   preferred, auto, variants: [{ id, label, downloadBytes, installed }], gpuMissing?, updating?(새 빌드를 받는 중), updateError? }
async function status() {
  // 시험용: 이미 있는 실행 파일을 그대로 쓴다
  const custom = process.env.SLUAGENT_ENGINE_EXE;
  if (custom && fs.existsSync(custom)) return { state: 'ready', build: 'custom', pinnedBuild: pinned.tag, updated: false, variant: 'custom', label: '지정한 실행 파일', exe: custom, downloadBytes: 0, preferred, auto: 'custom', variants: [] };
  let v = await variant();
  // 받아 둔 새 빌드에 이 PC 용 파일이 없으면 고정해 둔 빌드로 돌아간다
  if (!builds.variants[v]) builds = pinned;
  if (!builds.variants[v]) v = 'cpu';
  const hw = await hardware.detect();
  const base = {
    build: builds.tag,
    pinnedBuild: pinned.tag,
    updated: builds !== pinned,
    variant: v,
    label: builds.variants[v].label,
    downloadBytes: pendingBytes(v),
    preferred,
    auto: builds.variants[hw.auto] ? hw.auto : 'cpu',
    variants: VARIANT_IDS.filter((id) => builds.variants[id]).map((id) => ({ id, label: builds.variants[id].label, downloadBytes: pendingBytes(id), installed: !!readOk(buildDir(id)) })),
  };
  const ok = readOk(buildDir(v));
  // 새 빌드를 받아 두는 중(업데이트)에는 지금 엔진을 계속 쓸 수 있다
  if (installing && (installing.target === builds || !ok)) return { ...base, state: 'installing', ...installing.progress };
  if (ok) {
    // GPU 용 엔진인데 엔진이 그래픽카드를 하나도 찾지 못했다(드라이버가 오래됐거나 맞지 않는 종류) — 모델이 CPU 로만 돈다
    const gpuMissing = v !== 'cpu' && Array.isArray(ok.devices) && ok.devices.length === 0 && ok.hwSig === hwSig(hw);
    // updateError: 엔진 업데이트가 끝나지 않은 까닭(지금 엔진은 그대로 쓸 수 있다)
    return { ...base, state: 'ready', exe: path.join(buildDir(v), EXE), version: ok.version || '', updating: !!installing, updateError: lastError || undefined, gpuMissing };
  }
  return { ...base, state: lastError ? 'error' : 'missing', error: lastError || undefined };
}

// ---------- 엔진이 보는 장치 ----------
// 그래픽카드 구성이 바뀌었는지 알아보는 표시
const hwSig = (hw) => ((hw && hw.gpus) || []).map((g) => `${g.vendor}:${g.name}:${Math.round(g.vramBytes / 1048576)}`).join('|');

// "  CUDA0: NVIDIA GeForce RTX 4080 SUPER (16375 MiB, 15031 MiB free)" → { id, name, totalMiB, freeMiB }
function parseDevices(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_]+\d+):\s*(.+?)\s*\((\d+)\s*MiB,\s*(\d+)\s*MiB free\)\s*$/.exec(line);
    if (m) out.push({ id: m[1], name: m[2], totalMiB: Number(m[3]), freeMiB: Number(m[4]) });
  }
  return out;
}

// 엔진에게 장치 목록을 묻는다(모델은 올리지 않는다). 답을 받지 못하면 null.
async function probeDevices(file, signal) {
  try {
    const r = await run(file, ['--list-devices'], { timeout: 30000, cwd: path.dirname(file), signal });
    const text = r.stdout + r.stderr;
    return /Available devices/i.test(text) ? parseDevices(text) : null;
  } catch {
    return null;
  }
}

let devMemo = null; // { key, list }
let probe = probeDevices; // 시험할 때 바꿔 끼운다(_test.setProbe)

// 지금 엔진이 쓸 수 있는 그래픽카드 목록. 설치할 때 알아 둔 것을 쓰고, 그래픽카드 구성이 바뀌었으면 다시 묻는다.
async function devices() {
  const st = await status();
  if (st.state !== 'ready' || st.variant === 'cpu') return [];
  const sig = hwSig(await hardware.detect());
  const key = st.exe + '|' + sig;
  if (devMemo && devMemo.key === key) return devMemo.list;
  const dir = path.dirname(st.exe);
  const ok = st.variant === 'custom' ? null : readOk(dir);
  const known = ok && Array.isArray(ok.devices) && ok.hwSig === sig ? ok.devices : null;
  // 적어 둔 목록에 그래픽카드가 있으면 그대로 쓴다. "하나도 없음"으로 적혀 있으면 앱을 켤 때마다 한 번은 다시 묻는다.
  // 설치하던 때에 드라이버가 오래됐거나 잠깐 답하지 않아 "없음"으로 적히면, 드라이버를 고친 뒤에도 그 기록을 계속 믿어서
  // 앱이 이 PC 를 CPU 전용으로 알았다(그래픽카드 구성이 바뀌어야만 다시 물었는데, 드라이버를 바꿔도 구성은 그대로다).
  if (known && known.length) {
    devMemo = { key, list: known };
    return known;
  }
  const list = await probe(st.exe);
  if (!list) return known || [];
  devMemo = { key, list };
  // 이 파일이 깨지면 엔진을 설치하지 않은 것으로 보고 폴더를 지운다 — 반쯤 쓰인 파일이 남지 않게 쓴다
  if (ok && ok.tag) await writeFileAtomic(path.join(dir, OK), JSON.stringify({ ...ok, devices: list, hwSig: sig })).catch(() => {});
  return list;
}

async function exe() {
  const st = await status();
  return st.state === 'ready' ? st.exe : null;
}

// 지금 엔진이 모르는 모델 구조들(names 가운데). 수십 GB 를 다 받은 뒤에야 "지원하지 않는 모델 형식"이라고 알게 되지 않게 미리 가려낸다.
// 엔진은 아는 구조의 이름을 llama.dll 에 글자로 갖고 있다: 없으면 확실히 모르는 것이다(있다고 꼭 되는 것은 아니다). 알 수 없으면 빈 집합
let archs = { exe: '', known: new Map() };
async function unknownArchs(names) {
  const file = await exe();
  const none = new Set();
  if (!file) return new Set(names.filter((n) => (builds.lacks || []).includes(n))); // 아직 받지 않았다: 곧 받을 빌드로 답한다(고정해 둔 빌드에만 적혀 있다)
  if (archs.exe !== file) archs = { exe: file, known: new Map() };
  const { known } = archs;
  const ask = [...new Set(names)].filter((n) => n && !known.has(n));
  if (ask.length) {
    const dll = await fsp.readFile(path.join(path.dirname(file), 'llama.dll')).catch(() => null);
    if (!dll) return none;
    for (const n of ask) known.set(n, dll.includes(Buffer.from(n + '\0')));
  }
  return new Set(names.filter((n) => known.get(n) === false));
}

// 설치하다 만 폴더인가: 표시 파일이나 실행 파일이 "없을" 때만 그렇다. 있는데 잠깐 읽지 못한 것(백신 · 백업이 잡고 있음)을 만 것으로 보면
// 멀쩡한 엔진(NVIDIA 용은 1.4GB)을 지운다
const halfDone = (dir, exeName) => !fs.existsSync(path.join(dir, OK)) || !fs.existsSync(path.join(dir, exeName));

// 설치하다 만 폴더를 치운다(앱 시작 때 한 번)
async function cleanupStale() {
  let entries = [];
  try {
    entries = await fsp.readdir(paths.buildsDir(), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === '.download') continue;
    const dir = path.join(paths.buildsDir(), e.name);
    if (e.name.startsWith('.tmp-') || halfDone(dir, EXE)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  // 같이 쓰는 CUDA 런타임을 바꾸다 만 것(swapDir) · 풀다 만 것
  for (const n of await fsp.readdir(paths.cudartDir()).catch(() => [])) if (n.startsWith('.tmp-') || n.endsWith('.tmp')) await fsp.rm(path.join(paths.cudartDir(), n), { recursive: true, force: true }).catch(() => {});
}

const AV_HINT = '백신이 지웠을 수 있습니다. 백신의 차단 · 격리 기록에서 허용한 뒤 다시 시도하세요.';
// tar.exe 는 인자를 Windows 코드 페이지로 받는다: 거기에 없는 글자가 사용자 폴더 이름에 있으면 파일을 못 찾는다.
// 풀 폴더에서 실행하고 상대 경로를 준다(사용자 이름이 인자에 들어가지 않게)
//   list: 든 파일을 세어 돌려줄 것인가(목록을 따로 가진 꾸러미는 세지 않는다 — 수백 MB 를 한 번 더 푸는 셈이다)
async function extract(zip, dir, signal, { list = true } = {}) {
  await fsp.mkdir(dir, { recursive: true });
  try {
    await run(TAR, ['-xf', path.relative(dir, zip)], { timeout: 10 * 60000, signal, cwd: dir });
  } catch (e) {
    if (signal && signal.aborted) throw e;
    if (!fs.existsSync(zip)) throw new Error(`받아서 확인까지 마친 파일(${path.basename(zip)})이 사라졌습니다. ${AV_HINT}`);
    const st = await fsp.statfs(dir).catch(() => null);
    if (st && Number(st.bavail) * Number(st.bsize) < 100e6) throw new Error('압축을 풀다가 디스크 공간이 부족해졌습니다. 공간을 비운 뒤 다시 시도하세요(다시 받지 않습니다).');
    throw new Error('압축을 풀지 못했습니다: ' + String(e.stderr || e.message).trim().slice(0, 300));
  }
  if (!list) return [];
  // → 이 zip 에 든 꼭 필요한 파일들. 푼 폴더가 아니라 zip 에서 읽는다: 백신은 푸는 바로 그때 파일을 가져가므로, 남은 것만 적으면 빠진 줄 모른다
  const { stdout } = await run(TAR, ['-tf', path.relative(dir, zip)], { signal, cwd: dir });
  return stdout.split(/\r?\n/).map((n) => path.posix.basename(n)).filter((n) => NEEDED.test(n));
}
function mustHave(dir, names) {
  const lost = names.find((n) => !fs.existsSync(path.join(dir, n)));
  if (lost) throw new Error(`압축을 푼 파일(${lost})이 사라졌습니다. ${AV_HINT}`);
  return names;
}

// 엔진이 바로 끝난 까닭을 종료 코드로 알려 준다
const VC_DLLS = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'];
const VC = 'Microsoft Visual C++ 재배포 가능 패키지(x64)를 설치한 뒤 다시 시도하세요(aka.ms/vs/17/release/vc_redist.x64.exe)';
function exitWhy(code) {
  const hex = '0x' + (code >>> 0).toString(16);
  if (code === 0xc0000135) {
    const gone = VC_DLLS.filter((n) => !fs.existsSync(path.join(path.dirname(TAR), n)));
    return gone.length ? `이 PC 에 ${gone.join(' · ')} 이 없습니다. ${VC}. (${hex})` : `엔진의 DLL 가운데 없는 것이 있습니다. ${AV_HINT} (${hex})`;
  }
  if (code === 0xc0000139 || code === 0xc0000005) return `이 PC 의 Visual C++ 런타임이 오래됐을 수 있습니다. ${VC}. (${hex})`;
  if (code === 0xc000001d) return `이 PC 의 CPU 가 지원하지 않는 명령을 씁니다. (${hex})`;
  return `종료 코드 ${code > 255 ? hex : code}`;
}

// 방금 푼 엔진을 처음 띄워 본다. 백신이 새 파일을 검사하는 동안에는 실행이 막히거나 오래 걸린다: 풀어 둔 것을 버리지 않고 그 자리에서 기다린다
const FIRST_RUN_MS = 5 * 60000;
async function firstRun(file, args, { cwd, signal, env } = {}) {
  const t0 = Date.now();
  for (;;) {
    const r = await new Promise((resolve) => {
      const done = (err, stdout, stderr) => resolve({ err, out: String(stdout || '') + String(stderr || '') });
      try {
        execFile(file, args, { cwd, env, signal, timeout: FIRST_RUN_MS, windowsHide: true, maxBuffer: 8 << 20 }, done);
      } catch (e) {
        done(e); // EBUSY · EPERM · UNKNOWN 은 콜백이 아니라 그 자리에서 던져진다
      }
    });
    if (signal && signal.aborted) throw abortError();
    if (!r.err) return { code: 0, out: r.out };
    if (typeof r.err.code === 'number') return { code: r.err.code, out: r.out };
    if (r.err.killed) throw new Error('엔진이 5분 안에 뜨지 않았습니다. 백신이 새 파일을 검사하는 중일 수 있습니다. 잠시 뒤에 다시 시도하세요.');
    if (!/^(EBUSY|EPERM|EACCES|UNKNOWN)$/.test(r.err.code) || Date.now() - t0 > 60000) throw new Error(`엔진을 실행하지 못했습니다 (${r.err.code}). ${AV_HINT.replace('지웠을', '막았을')}`);
    await new Promise((res) => setTimeout(res, 1500));
  }
}

// zip 안에 폴더가 한두 겹 있을 수도 있어 실행 파일이 있는 곳을 찾는다
async function findExeDir(dir, exe = EXE, depth = 0) {
  if (fs.existsSync(path.join(dir, exe))) return dir;
  if (depth >= 2) return null;
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const found = await findExeDir(path.join(dir, e.name), exe, depth + 1);
    if (found) return found;
  }
  return null;
}

async function linkOrCopy(src, dest) {
  try {
    await fsp.link(src, dest);
  } catch {
    await fsp.copyFile(src, dest);
  }
}

// 받을 zip 과 푼 파일이 함께 들어갈 자리가 있는가(zip 은 설치가 끝날 때까지 남는다). 업데이트로 받는 빌드는 푼 크기를 몰라 어림한다
const unpackedSize = (f) => f.unpacked || f.size * (f.shared ? 1.5 : f.size > 1e8 ? 2.4 : 3);
async function checkRoom(root, dl, files) {
  const have = (f) => {
    try {
      return fs.statSync(path.join(dl, f.name)).size === f.size;
    } catch {
      return false;
    }
  };
  await checkSpace(root, files.flatMap((f) => [{ dest: path.join(dl, f.name), size: have(f) ? 0 : f.size }, { dest: path.join(root, f.name + '.files'), size: unpackedSize(f) }]), 200e6);
}

//   target: 설치할 빌드 명세(없으면 지금 쓰는 것)
async function doInstall(signal, report, target = builds) {
  const v = await variant();
  const spec = target.variants[v];
  if (!spec) throw new Error('이 빌드에는 이 PC 용 파일이 없습니다.');
  const total = totalBytes(v, target);
  const dl = paths.ensure(path.join(paths.buildsDir(), '.download'));
  const tmp = path.join(paths.buildsDir(), `.tmp-${target.tag}-${v}-${Date.now()}`);
  const final = buildDir(v, target);
  let base = 0; // 앞 파일들까지 끝낸 바이트
  const tell = (phase, file, completed) => report({ phase, file, completed: base + completed, total, percent: total ? ((base + completed) / total) * 100 : 0 });
  // 이미 받아서 실행까지 확인해 둔 빌드면 다시 받지 않는다(받아 두고 바꾸기 전에 앱을 껐을 때, 되돌렸다가 다시 올릴 때)
  const installed = readOk(final);
  if (installed) {
    tell('check', EXE, total);
    return { build: target.tag, variant: v, version: installed.version || '' };
  }
  await checkRoom(paths.buildsDir(), dl, spec.files.filter((f) => !(f.shared && sharedReady(f.shared))));
  const fresh = []; // 이번에 새로 놓은 공용 런타임
  let needs = [];
  try {
    await fsp.mkdir(tmp, { recursive: true });
    for (const f of spec.files) {
      const sharedDir = f.shared ? path.join(paths.cudartDir(), f.shared) : null;
      // 공용 런타임이 이미 있으면 다시 받지 않는다
      if (sharedDir && sharedReady(f.shared)) {
        base += f.size;
        continue;
      }
      const zip = path.join(dl, f.name);
      let have = false;
      try {
        // 지난번에 받아 둔 zip 이 온전하면 그대로 쓴다
        have = (await fsp.stat(zip)).size === f.size && (await sha256File(zip, (n) => tell('verify', f.name, n), signal)) === f.sha256;
      } catch {}
      if (!have) {
        await fetchFile({ url: f.url || target.base + f.name, dest: zip, size: f.size, sha256: f.sha256, signal, onProgress: (p) => tell(p.phase, f.name, p.phase === 'verify' ? f.size : p.completed) });
      }
      tell('extract', f.name, f.size);
      if (sharedDir) {
        const stage = sharedDir + '.tmp';
        await sweep([stage]);
        const got = mustHave(stage, await extract(zip, stage, signal));
        await fsp.writeFile(path.join(stage, OK), JSON.stringify({ version: f.shared, from: f.name, installedAt: Date.now(), needs: got }), 'utf8');
        await swapDir(stage, sharedDir, { signal });
        fresh.push(sharedDir);
      } else {
        needs = needs.concat(await extract(zip, tmp, signal));
      }
      base += f.size;
    }
    const root = await findExeDir(tmp);
    if (!root) throw new Error(`압축을 푼 폴더에 ${EXE} 가 없습니다. ${AV_HINT}`);
    // 공용 런타임 DLL 을 실행 파일 옆에 연결한다
    for (const f of spec.files.filter((x) => x.shared)) {
      const sharedDir = path.join(paths.cudartDir(), f.shared);
      for (const name of await fsp.readdir(sharedDir)) {
        if (name === OK || fs.existsSync(path.join(root, name))) continue;
        await linkOrCopy(path.join(sharedDir, name), path.join(root, name));
      }
    }
    // 실제로 실행되는지 확인
    tell('check', EXE, 0);
    const first = await firstRun(path.join(root, EXE), ['--version'], { cwd: root, signal });
    if (first.code !== 0) throw new Error('엔진이 실행되지 않습니다: ' + (exitWhy(first.code) + ' ' + first.out.trim().slice(0, 200)).trim());
    const version = (first.out.match(/version:\s*(.+)/) || [])[1] || '';
    // GPU 용 엔진이면 그래픽카드를 실제로 찾는지도 알아 둔다(못 찾으면 화면에서 알린다)
    const ok = { tag: target.tag, variant: v, version: version.trim(), installedAt: Date.now() };
    if (v !== 'cpu') {
      const devs = await probeDevices(path.join(root, EXE), signal);
      if (signal && signal.aborted) throw abortError();
      if (devs) Object.assign(ok, { devices: devs, hwSig: hwSig(await hardware.detect()) });
    }
    ok.needs = mustHave(root, [...new Set([...needs, ...neededIn(root)])]);
    await fsp.writeFile(path.join(root, OK), JSON.stringify(ok), 'utf8');
    devMemo = null;
    await swapDir(root, final, { signal });
    if (root !== tmp) await sweep([tmp]);
    await sweep([dl]); // 남으면 수백 MB 의 zip 이 그대로 있게 된다
    return { build: target.tag, variant: v, version: version.trim() };
  } catch (e) {
    const half = spec.files.filter((f) => f.shared).map((f) => path.join(paths.cudartDir(), f.shared) + '.tmp'); // 풀다 만 것
    // 취소했으면 다 받아 둔 zip 과 이번에 놓은 런타임도 지운다
    await sweep([tmp, ...half, ...(cancelled(signal) ? [dl, ...fresh] : [])]);
    throw e;
  }
}

const note = (text) => journal(path.join(paths.logsDir(), 'install.log'), text);

// 설치 시작(이미 진행 중이면 그 작업에 붙는다). onProgress({ phase, file, completed, total, percent })
//   spec: 다른 빌드를 받아 둘 때(엔진 업데이트). 받기만 하고, 쓰기 시작하는 것은 useSpec 이다.
function install({ onProgress, signal, spec } = {}) {
  if (installing) return installing.promise;
  lastError = '';
  const target = validSpec(spec) ? spec : builds;
  const job = { target, progress: { phase: 'download', percent: 0, completed: 0, total: 0 } };
  job.promise = doInstall(
    signal,
    (p) => {
      job.progress = p;
      if (onProgress) onProgress(p);
    },
    target
  )
    .then((r) => {
      note(`${r.build} (${r.variant}) 을 설치했다`);
      return r;
    })
    .catch((e) => {
      if (e.name !== 'AbortError' && !(signal && signal.aborted)) {
        lastError = String(e.message || e);
        note(`${target.tag} 을 설치하지 못했다(${job.progress.phase}): ${lastError}`);
      }
      throw e;
    })
    .finally(() => {
      installing = null;
    });
  installing = job;
  return job.promise;
}

// 엔진이 인식하는 장치 목록(진단용). 모델은 올리지 않는다.
async function listDevices() {
  const file = await exe();
  if (!file) return '';
  const r = await run(file, ['--list-devices'], { timeout: 30000, cwd: path.dirname(file) }).catch((e) => ({ stdout: String(e.stdout || ''), stderr: String(e.stderr || e.message) }));
  return (r.stdout + r.stderr)
    .split(/\r?\n/)
    .filter((l) => /^\s*(CUDA|Vulkan|\w+)\d*:/.test(l) || /Available devices/i.test(l))
    .join('\n')
    .trim();
}

// ---------- 엔진 업데이트 ----------
// llama.cpp 의 최신 릴리스를 확인한다. 받을 파일의 크기와 sha256 은 GitHub 가 릴리스 정보에 함께 주는 값을 쓴다.
// 시험할 때는 SLUAGENT_ENGINE_API 로 가짜 서버 주소를 준다.
const releaseApi = () => process.env.SLUAGENT_ENGINE_API || 'https://api.github.com/repos/ggml-org/llama.cpp/releases/latest';
const tagNum = (t) => parseInt(String(t || '').replace(/^b/, ''), 10) || 0;
const reEsc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 릴리스 정보 → 빌드 명세(builds.json 과 같은 모양). 우리가 아는 파일 이름이 없으면 null.
function specFromRelease(rel) {
  const tag = String((rel && rel.tag_name) || '');
  if (!/^b\d+$/.test(tag)) return null;
  const trusted = (u) => (process.env.SLUAGENT_ENGINE_API ? /^https?:\/\//.test(u) : u.startsWith(RELEASES));
  const assets = ((rel && rel.assets) || [])
    .map((a) => ({ name: String(a.name || ''), size: Number(a.size) || 0, sha256: ((/^sha256:([0-9a-f]{64})$/i.exec(String(a.digest || '')) || [])[1] || '').toLowerCase(), url: String(a.browser_download_url || '') }))
    .filter((a) => a.size > 0 && a.sha256 && trusted(a.url)); // 체크섬이 없는 파일은 받지 않는다
  const variants = {};
  const cpu = assets.find((a) => a.name === `llama-${tag}-bin-win-cpu-x64.zip`);
  if (cpu) variants.cpu = { label: 'CPU 전용', files: [cpu] };
  const vulkan = assets.find((a) => a.name === `llama-${tag}-bin-win-vulkan-x64.zip`);
  if (vulkan) variants.vulkan = { label: 'Vulkan (AMD · Intel · NVIDIA)', files: [vulkan] };
  // CUDA 빌드: 지금 쓰는 12.4 가 있으면 그것(런타임을 다시 받지 않는다), 없으면 가장 낮은 버전
  const re = new RegExp(`^llama-${reEsc(tag)}-bin-win-cuda-(\\d+(?:\\.\\d+)*)-x64\\.zip$`);
  const cudas = assets.map((a) => ({ a, ver: (re.exec(a.name) || [])[1] })).filter((x) => x.ver);
  cudas.sort((x, y) => parseFloat(x.ver) - parseFloat(y.ver));
  const pick = cudas.find((x) => x.ver === '12.4') || cudas[0];
  if (pick) {
    const rt = assets.find((a) => a.name === `cudart-llama-bin-win-cuda-${pick.ver}-x64.zip`);
    if (rt) variants.cuda12 = { label: `NVIDIA (CUDA ${pick.ver})`, files: [pick.a, { ...rt, shared: pick.ver }] };
  }
  if (!Object.keys(variants).length) return null;
  return { tag, about: `llama.cpp ${rel.name || tag} (${String(rel.published_at || '').slice(0, 10)}). 엔진 업데이트로 받은 빌드.`, variants };
}

async function getRelease(url, asText = false) {
  try {
    return asText ? (await request.getText(url, { accept: '*/*' })).slice(0, 200) : await request.getJson(url, { accept: 'application/vnd.github+json' });
  } catch (e) {
    if (e.status === 403 || e.status === 429) throw new Error(`GitHub 가 요청을 잠시 막았습니다(요청이 너무 많음). ${e.wait ? request.span(e.wait) + ' 뒤에' : '나중에'} 다시 확인하세요.`);
    throw new Error('업데이트 정보를 받지 못했습니다: ' + e.message);
  }
}

// llama.cpp 의 릴리스 구조(2026-12-03 확인):
//   - 안정 릴리스는 v1.1.0 같은 태그이고 파일은 nightly-tag.txt 하나뿐이다. 그 안에 빌드 태그(b12774)가 적혀 있다.
//   - 실제 실행 파일은 빌드 태그의 릴리스(시험판으로 표시됨, 하루에도 여러 개)에 있다.
// "최신 안정 릴리스가 가리키는 빌드"만 따라간다 — 매일 나오는 빌드를 쫓지 않는다.
// { current, pinned, latest, stable, publishedAt, newer, installable, downloadBytes, label, reason, spec? }
async function checkUpdate() {
  let rel = await getRelease(releaseApi());
  const stable = String(rel.tag_name || '');
  if (!/^b\d+$/.test(stable)) {
    const note = (rel.assets || []).find((a) => a && a.name === 'nightly-tag.txt');
    const url = note ? String(note.browser_download_url || '') : '';
    const ok = process.env.SLUAGENT_ENGINE_API ? /^https?:\/\//.test(url) : url.startsWith(RELEASES);
    const tag = ok ? (await getRelease(url, true)).trim() : '';
    if (/^b\d+$/.test(tag)) {
      const publishedAt = rel.published_at;
      rel = await getRelease(releaseApi().replace(/\/latest\/?$/, '') + '/tags/' + tag);
      rel.published_at = publishedAt || rel.published_at;
    }
  }
  const latest = String(rel.tag_name || '');
  const out = { current: builds.tag, pinned: pinned.tag, latest, stable: stable !== latest ? stable : '', publishedAt: String(rel.published_at || ''), newer: /^b\d+$/.test(latest) && tagNum(latest) > tagNum(builds.tag), installable: false, downloadBytes: 0, label: '', reason: '' };
  if (!out.newer) return out;
  const v = await variant();
  const cand = specFromRelease(rel);
  if (!cand || !cand.variants[v]) {
    out.reason = '새 버전의 파일 구성이 달라 앱이 자동으로 설치할 수 없습니다.';
    return out;
  }
  out.installable = true;
  out.label = cand.variants[v].label;
  out.downloadBytes = pendingBytes(v, cand); // 이미 있는 공용 런타임은 다시 받지 않는다
  out.spec = cand;
  return out;
}

// 쓰지 않는 빌드 폴더를 지운다(고정해 둔 빌드와 지금 쓰는 빌드는 남긴다 — 되돌릴 수 있게)
//   olderOnly: 고정해 둔 빌드와 지금 쓰는 빌드보다 오래된 것만 지운다(앱을 켤 때 쓴다). 앱을 새 버전으로 올리면 예전 버전이
//   쓰던 엔진 폴더(NVIDIA 용은 수백 MB)가 남는데, 엔진 업데이트를 하기 전에는 지울 길이 없었다.
//   더 새것(받아 두고 아직 바꾸지 못한 업데이트, 되돌리기 전에 쓰던 빌드)은 다시 받지 않도록 남긴다.
async function prune({ olderOnly = false } = {}) {
  const keep = new Set([pinned.tag, builds.tag]);
  const floor = Math.min(tagNum(pinned.tag), tagNum(builds.tag));
  let entries = [];
  try {
    entries = await fsp.readdir(paths.buildsDir(), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const tag = (/^(b\d+)-/.exec(e.name) || [])[1];
    if (!e.isDirectory() || !tag || keep.has(tag)) continue;
    if (olderOnly && tagNum(tag) >= floor) continue;
    await fsp.rm(path.join(paths.buildsDir(), e.name), { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  findExeDir,
  linkOrCopy,
  extract,
  firstRun,
  exitWhy,
  halfDone,
  checkRoom,
  unknownArchs,
  status,
  exe,
  install,
  cleanupStale,
  listDevices,
  devices,
  parseDevices,
  variant,
  setPreferred,
  VARIANT_IDS,
  useSpec,
  checkUpdate,
  specFromRelease,
  prune,
  get tag() {
    return builds.tag;
  },
  // 시험용(scripts/dev/test-engine-update.js)
  _test: {
    hwSig,
    setProbe(fn) {
      probe = fn || probeDevices;
      devMemo = null;
    },
  },
};

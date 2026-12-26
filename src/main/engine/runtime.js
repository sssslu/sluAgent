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
const { fetchFile, sha256File, renameRetry, sweep } = require('./fetchfile');
const { abortError, cancelled } = require('../abort');
const { writeFileAtomic } = require('../atomic');
const { TAR } = require('../sysbin');
const { UA } = require('../useragent');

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
const pendingBytes = (v, spec = builds) => spec.variants[v].files.filter((f) => !(f.shared && fs.existsSync(path.join(paths.cudartDir(), f.shared, OK)))).reduce((s, f) => s + f.size, 0);

function readOk(dir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, OK), 'utf8'));
    return j && fs.existsSync(path.join(dir, EXE)) ? j : null;
  } catch {
    return null;
  }
}

// { state: 'missing' | 'installing' | 'ready' | 'error', build, variant, label, exe, downloadBytes, percent?, phase?, error?,
//   preferred, auto, variants: [{ id, label, downloadBytes, installed }], gpuMissing? }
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
    return { ...base, state: 'ready', exe: path.join(buildDir(v), EXE), version: ok.version || '', updating: !!installing, gpuMissing };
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
  if (ok) await writeFileAtomic(path.join(dir, OK), JSON.stringify({ ...ok, devices: list, hwSig: sig })).catch(() => {});
  return list;
}

async function exe() {
  const st = await status();
  return st.state === 'ready' ? st.exe : null;
}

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
    if (e.name.startsWith('.tmp-') || !readOk(dir)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function extract(zip, dir, signal) {
  await fsp.mkdir(dir, { recursive: true });
  try {
    await run(TAR, ['-xf', zip, '-C', dir], { timeout: 10 * 60000, signal });
  } catch (e) {
    if (signal && signal.aborted) throw e;
    throw new Error('압축을 풀지 못했습니다: ' + String(e.stderr || e.message).trim().slice(0, 300));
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
  // 이미 받아서 실행까지 확인해 둔 빌드면 다시 받지 않는다. 업데이트를 받아 두고도 응답을 만드는 중이라 바꾸지 못했을 때
  // "다시 누르면 다시 받지 않는다"고 안내하는데, 예전에는 받은 zip 을 지운 뒤라 처음부터 다시 받았다. 되돌렸다가 다시 올릴 때도 같다.
  const installed = readOk(final);
  if (installed) {
    tell('check', EXE, total);
    return { build: target.tag, variant: v, version: installed.version || '' };
  }
  const fresh = []; // 이번에 새로 놓은 공용 런타임
  try {
    await fsp.mkdir(tmp, { recursive: true });
    for (const f of spec.files) {
      const sharedDir = f.shared ? path.join(paths.cudartDir(), f.shared) : null;
      // 공용 런타임이 이미 있으면 다시 받지 않는다
      if (sharedDir && fs.existsSync(path.join(sharedDir, OK))) {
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
        await fetchFile({ url: f.url || target.base + f.name, dest: zip, size: f.size, sha256: f.sha256, signal, onProgress: (p) => tell(p.phase, f.name, p.phase === 'download' ? p.completed : f.size) });
      }
      tell('extract', f.name, f.size);
      if (sharedDir) {
        const stage = sharedDir + '.tmp';
        await fsp.rm(stage, { recursive: true, force: true });
        await extract(zip, stage, signal);
        await fsp.writeFile(path.join(stage, OK), JSON.stringify({ version: f.shared, from: f.name, installedAt: Date.now() }), 'utf8');
        await fsp.rm(sharedDir, { recursive: true, force: true });
        await renameRetry(stage, sharedDir);
        fresh.push(sharedDir);
      } else {
        await extract(zip, tmp, signal);
      }
      base += f.size;
    }
    const root = await findExeDir(tmp);
    if (!root) throw new Error('받은 파일에 llama-server.exe 가 없습니다.');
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
    let version = '';
    try {
      const r = await run(path.join(root, EXE), ['--version'], { timeout: 30000, cwd: root, signal });
      version = ((r.stdout + r.stderr).match(/version:\s*(.+)/) || [])[1] || '';
    } catch (e) {
      if (signal && signal.aborted) throw e;
      throw new Error('엔진이 실행되지 않습니다: ' + String(e.stderr || e.message).trim().slice(0, 300));
    }
    // GPU 용 엔진이면 그래픽카드를 실제로 찾는지도 알아 둔다(못 찾으면 화면에서 알린다)
    const ok = { tag: target.tag, variant: v, version: version.trim(), installedAt: Date.now() };
    if (v !== 'cpu') {
      const devs = await probeDevices(path.join(root, EXE), signal);
      if (signal && signal.aborted) throw abortError();
      if (devs) Object.assign(ok, { devices: devs, hwSig: hwSig(await hardware.detect()) });
    }
    await fsp.writeFile(path.join(root, OK), JSON.stringify(ok), 'utf8');
    devMemo = null;
    await fsp.rm(final, { recursive: true, force: true });
    await renameRetry(root, final);
    if (root !== tmp) await fsp.rm(tmp, { recursive: true, force: true });
    await fsp.rm(dl, { recursive: true, force: true }).catch(() => {});
    return { build: target.tag, variant: v, version: version.trim() };
  } catch (e) {
    const half = spec.files.filter((f) => f.shared).map((f) => path.join(paths.cudartDir(), f.shared) + '.tmp'); // 풀다 만 것
    // 취소했으면 다 받아 둔 zip 과 이번에 놓은 런타임도 지운다
    await sweep([tmp, ...half, ...(cancelled(signal) ? [dl, ...fresh] : [])]);
    throw e;
  }
}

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
    .catch((e) => {
      if (e.name !== 'AbortError' && !(signal && signal.aborted)) lastError = String(e.message || e);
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
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA, Accept: asText ? '*/*' : 'application/vnd.github+json' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new Error('업데이트 정보를 받지 못했습니다: ' + ((e.cause && e.cause.code) || e.message));
  }
  if (res.status === 403 || res.status === 429) throw new Error('GitHub 가 요청을 잠시 막았습니다(요청이 너무 많음). 나중에 다시 확인하세요.');
  if (!res.ok) throw new Error(`업데이트 정보를 받지 못했습니다 (HTTP ${res.status})`);
  return asText ? (await res.text()).slice(0, 200) : res.json();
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

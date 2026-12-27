// 미디어 엔진(이미지 · 영상: stable-diffusion.cpp, 소리: audio.cpp) 파일 설치.
// 대화 엔진(engine/runtime.js)과 같은 방식이다: 고정한 빌드의 zip 을 받아 sha256 을 확인하고, 임시 폴더에 풀어
// 실제로 실행되는지 본 뒤에 제자리로 옮긴다. 엔진 종류(NVIDIA · Vulkan · CPU)는 대화 엔진의 선택을 그대로 따른다.
//
// 시험용 환경 변수:
//   SLUAGENT_MEDIA_BASE          내려받는 곳을 바꾼다(<주소>/<엔진 id>/<파일 이름>)
//   SLUAGENT_MEDIA_EXE_<ID>      이 실행 파일을 그 엔진으로 쓴다(설치를 건너뜀). 예: node.exe
//   SLUAGENT_MEDIA_PREARGS_<ID>  실행 파일 바로 뒤에 붙일 인자(JSON 배열). 예: ["…/fake-sd.js"]
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const paths = require('./paths');
const specs = require('./engines.json');
const engineRuntime = require('../engine/runtime');
const { findExeDir, linkOrCopy, extract, firstRun, exitWhy, halfDone, checkRoom } = engineRuntime;
const { fetchFile, sha256File, swapDir, sweep } = require('../engine/fetchfile');
const { abortError, cancelled } = require('../abort');
const { writeFileAtomic, readMark } = require('../atomic');
const { journal } = require('../journal');

const OK = '.ok.json';
const IDS = Object.keys(specs);
const jobs = new Map(); // id -> { promise, progress }
const errors = new Map(); // id -> 마지막 설치 오류

function spec(id) {
  const s = specs[id];
  if (!s) throw new Error('알 수 없는 엔진입니다: ' + id);
  return s;
}

const envOf = (id, what) => process.env[`SLUAGENT_MEDIA_${what}_${String(id).toUpperCase()}`] || '';
const customExe = (id) => envOf(id, 'EXE');
function preArgs(id) {
  try {
    const j = JSON.parse(envOf(id, 'PREARGS') || '[]');
    return Array.isArray(j) ? j.map(String) : [];
  } catch {
    return [];
  }
}
const baseUrl = (id) => (process.env.SLUAGENT_MEDIA_BASE ? process.env.SLUAGENT_MEDIA_BASE.replace(/\/+$/, '') + '/' + id + '/' : spec(id).base);

// 이 PC 에서 쓸 종류. 그 엔진에 그 종류의 파일이 없으면 CPU 용으로 간다
async function variant(id) {
  const v = await engineRuntime.variant();
  return spec(id).variants[v] ? v : 'cpu';
}

const buildDir = (id, v) => path.join(paths.enginesDir(id), `${spec(id).tag}-${v}`);

const readOk = (dir) => readMark(path.join(dir, OK));

const sharedReady = (key) => fs.existsSync(path.join(paths.sharedDir(key), OK));

// 지금 받아야 하는 크기(이미 있는 공용 런타임은 뺀다)
function pendingBytes(id, v) {
  return spec(id).variants[v].files.reduce((n, f) => n + (f.shared && sharedReady(f.shared) ? 0 : f.size), 0);
}

// GPU 용 빌드가 그래픽카드를 찾았는가(장치 목록에 CPU 말고 다른 것이 있는가)
const hasGpu = (devices) => Array.isArray(devices) && devices.some((d) => !/^cpu$/i.test(d.name));

// { id, name, what, state: 'missing' | 'installing' | 'ready' | 'error', build, variant, label, backend, exe, preArgs,
//   downloadBytes, version, gpuMissing, error?, phase?, percent?, completed?, total? }
async function status(id) {
  const s = spec(id);
  const custom = customExe(id);
  if (custom && fs.existsSync(custom)) {
    return { id, name: s.name, what: s.what, state: 'ready', build: 'custom', variant: 'custom', label: '지정한 실행 파일', backend: 'cpu', exe: custom, preArgs: preArgs(id), downloadBytes: 0, version: '', gpuMissing: false };
  }
  const v = await variant(id);
  const vs = s.variants[v];
  const dir = buildDir(id, v);
  const base = { id, name: s.name, what: s.what, build: s.tag, variant: v, label: vs.label, backend: vs.backend || v, exe: null, preArgs: [], downloadBytes: pendingBytes(id, v), version: '', gpuMissing: false };
  const job = jobs.get(id);
  if (job) return { ...base, state: 'installing', ...job.progress };
  const ok = readOk(dir);
  if (ok && fs.existsSync(path.join(dir, s.exe))) {
    return { ...base, state: 'ready', exe: path.join(dir, s.exe), downloadBytes: 0, version: ok.version || '', devices: ok.devices || null, gpuMissing: v !== 'cpu' && Array.isArray(ok.devices) && !hasGpu(ok.devices), updateError: errors.get(id) };
  }
  const err = errors.get(id);
  return err ? { ...base, state: 'error', error: err } : { ...base, state: 'missing' };
}

async function statusAll() {
  const out = {};
  for (const id of IDS) out[id] = await status(id);
  return out;
}

// 실행해 보고 출력과 종료 코드를 돌려준다(실패해도 던지지 않는다)
function runOnce(file, args, { cwd, signal } = {}) {
  return new Promise((resolve) => {
    const done = (err, stdout, stderr) => resolve({ code: !err ? 0 : typeof err.code === 'number' ? err.code : -1, out: String(stdout || '') + String(stderr || '') });
    try {
      execFile(file, args, { cwd, timeout: 30000, signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, done);
    } catch (e) {
      done(e); // EBUSY · EPERM 은 콜백이 아니라 그 자리에서 던져진다
    }
  });
}

// "이름<TAB>설명" 줄들 → [{ name, description }]
function parseDevices(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.split('\t'))
    .filter((p) => p.length >= 2 && p[0].trim() && !/\s/.test(p[0].trim()))
    .map((p) => ({ name: p[0].trim(), description: p.slice(1).join(' ').trim() }));
}

//   force: 이미 설치돼 있어도 처음부터 다시 받는다("다시 설치" — 파일이 깨졌을 때). 쓰던 폴더는 새것이 실행되는 것을 본 뒤에 바꾼다
async function doInstall(id, signal, report, force) {
  const s = spec(id);
  const v = await variant(id);
  const vs = s.variants[v];
  const final = buildDir(id, v);
  const total = vs.files.reduce((n, f) => n + f.size, 0);
  let done = 0; // 앞 파일들까지 끝낸 바이트
  const tell = (phase, file, completed) => report({ id, phase, file, completed: done + completed, total, percent: total ? ((done + completed) / total) * 100 : 0 });
  const have = !force && readOk(final);
  if (have && fs.existsSync(path.join(final, s.exe))) {
    tell('check', s.exe, total);
    return { id, build: s.tag, variant: v, version: have.version || '' };
  }
  const root = paths.ensure(paths.enginesDir(id));
  const dl = paths.ensure(path.join(root, '.download'));
  const tmp = path.join(root, `.tmp-${s.tag}-${v}-${Date.now()}`);
  await checkRoom(root, dl, vs.files.filter((f) => !(f.shared && !force && sharedReady(f.shared))));
  const fresh = []; // 이번에 새로 놓은 공용 런타임
  try {
    await fsp.mkdir(tmp, { recursive: true });
    for (const f of vs.files) {
      const sharedDir = f.shared ? paths.sharedDir(f.shared) : null;
      if (sharedDir && !force && sharedReady(f.shared)) {
        done += f.size; // 공용 런타임이 이미 있다
        continue;
      }
      const zip = path.join(dl, f.name);
      let ready = false;
      try {
        // 지난번에 받아 둔 zip 이 온전하면 그대로 쓴다
        ready = (await fsp.stat(zip)).size === f.size && (await sha256File(zip, (n) => tell('verify', f.name, n), signal)) === f.sha256;
      } catch {}
      if (!ready) await fetchFile({ url: baseUrl(id) + f.name, dest: zip, size: f.size, sha256: f.sha256, signal, onProgress: (p) => tell(p.phase, f.name, p.phase === 'verify' ? f.size : p.completed) });
      tell('extract', f.name, f.size);
      if (sharedDir) {
        const stage = sharedDir + '.tmp';
        await sweep([stage]);
        await fsp.mkdir(path.dirname(sharedDir), { recursive: true });
        await extract(zip, stage, signal);
        await fsp.writeFile(path.join(stage, OK), JSON.stringify({ from: f.name, installedAt: Date.now() }), 'utf8');
        if (!sharedReady(f.shared)) fresh.push(sharedDir);
        await swapDir(stage, sharedDir, { signal });
      } else {
        await extract(zip, tmp, signal);
      }
      done += f.size;
    }
    const exeDir = await findExeDir(tmp, s.exe);
    if (!exeDir) throw new Error(`받은 파일에 ${s.exe} 가 없습니다.`);
    // 공용 런타임의 DLL 을 실행 파일 옆에 연결한다(폴더가 한 겹 있으면 그 안의 것을 쓴다)
    for (const f of vs.files.filter((x) => x.shared)) {
      const sharedDir = paths.sharedDir(f.shared);
      const from = (await findDllDir(sharedDir)) || sharedDir;
      for (const name of await fsp.readdir(from)) {
        if (name === OK || fs.existsSync(path.join(exeDir, name))) continue;
        if ((await fsp.stat(path.join(from, name))).isFile()) await linkOrCopy(path.join(from, name), path.join(exeDir, name));
      }
    }
    // 실제로 실행되는지 확인
    tell('check', s.exe, 0);
    const chk = s.check || { args: ['--version'] };
    const r = await firstRun(path.join(exeDir, s.exe), chk.args, { cwd: exeDir, signal });
    const ran = r.code === 0 || (chk.anyExit && r.code > 0 && r.code < 64 && r.out.trim().length > 0);
    if (!ran) throw new Error('엔진이 실행되지 않습니다: ' + (exitWhy(r.code) + ' ' + r.out.trim().slice(0, 200)).trim());
    const version = chk.match ? (new RegExp(chk.match, 'i').exec(r.out) || [])[1] || '' : '';
    const ok = { tag: s.tag, variant: v, version, installedAt: Date.now() };
    if (v !== 'cpu' && s.listDevices) {
      const d = await runOnce(path.join(exeDir, s.exe), s.listDevices, { cwd: exeDir, signal });
      if (signal && signal.aborted) throw abortError();
      if (d.code === 0) ok.devices = parseDevices(d.out);
    }
    await fsp.writeFile(path.join(exeDir, OK), JSON.stringify(ok), 'utf8');
    await swapDir(exeDir, final, { signal });
    if (exeDir !== tmp) await sweep([tmp]);
    await sweep([dl]);
    return { id, build: s.tag, variant: v, version };
  } catch (e) {
    const alone = jobs.size < 2; // 다른 엔진도 설치하는 중이면 같이 쓰는 런타임은 건드리지 않는다
    const half = alone ? vs.files.filter((f) => f.shared).map((f) => paths.sharedDir(f.shared) + '.tmp') : []; // 풀다 만 것
    // 취소했으면 다 받아 둔 zip 과 이번에 놓은 런타임도 지운다
    await sweep([tmp, ...half, ...(cancelled(signal) ? [dl, ...(alone ? fresh : [])] : [])]);
    throw e;
  }
}

// DLL 이 들어 있는 폴더(공용 런타임 zip 도 폴더가 한 겹 있을 수 있다)
async function findDllDir(dir, depth = 0) {
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  if (entries.some((e) => e.isFile() && /\.dll$/i.test(e.name))) return dir;
  if (depth >= 2) return null;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const found = await findDllDir(path.join(dir, e.name), depth + 1);
    if (found) return found;
  }
  return null;
}

const note = (text) => journal(path.join(paths.logsDir(), 'install.log'), text);

// 설치 시작(이미 진행 중이면 그 작업에 붙는다). onProgress({ id, phase, file, completed, total, percent })
function install(id, { onProgress, signal, force = false } = {}) {
  spec(id);
  const cur = jobs.get(id);
  if (cur) return cur.promise;
  errors.delete(id);
  const job = { progress: { phase: 'download', percent: 0, completed: 0, total: 0 } };
  const report = (p) => {
    job.progress = { phase: p.phase, percent: p.percent, completed: p.completed, total: p.total };
    if (onProgress) onProgress(p);
  };
  job.promise = doInstall(id, signal, report, force)
    .then((r) => {
      note(`${spec(id).name} ${r.build} (${r.variant}) 을 설치했다`);
      return r;
    })
    .catch((e) => {
      if (e.name !== 'AbortError' && !(signal && signal.aborted)) {
        errors.set(id, String(e.message || e));
        note(`${spec(id).name} 을 설치하지 못했다(${job.progress.phase}): ${errors.get(id)}`);
      }
      throw e;
    })
    .finally(() => jobs.delete(id));
  jobs.set(id, job);
  return job.promise;
}

// 설치할 때 그래픽카드를 못 찾은 엔진에게 다시 묻는다(앱을 켤 때 한 번). 드라이버를 고친 뒤에도 그때의 기록을 계속 믿어서
// "그래픽카드를 찾지 못했다"는 안내가 사라지지 않았다. → 이제는 찾았으면 true
async function recheckGpu(id) {
  const st = await status(id);
  const s = spec(id);
  if (st.state !== 'ready' || !st.gpuMissing || !s.listDevices) return false;
  const dir = path.dirname(st.exe);
  const d = await runOnce(st.exe, s.listDevices, { cwd: dir });
  const devices = d.code === 0 ? parseDevices(d.out) : [];
  const ok = readOk(dir);
  if (!hasGpu(devices) || !ok || !ok.tag || jobs.has(id)) return false;
  await writeFileAtomic(path.join(dir, OK), JSON.stringify({ ...ok, devices }));
  return true;
}

// 설치하다 만 폴더와, 앱이 더는 쓰지 않는 옛 빌드를 치운다(앱 시작 때 한 번)
async function cleanupStale() {
  for (const id of IDS) {
    const root = paths.enginesDir(id);
    let entries = [];
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.download') continue;
      const dir = path.join(root, e.name);
      const stale = e.name.startsWith('.tmp-') || halfDone(dir, spec(id).exe) || !e.name.startsWith(spec(id).tag + '-');
      if (stale && !jobs.has(id)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  // 같이 쓰는 런타임을 바꾸다 만 것(swapDir) · 풀다 만 것
  const shared = path.dirname(paths.sharedDir('x'));
  for (const n of await fsp.readdir(shared).catch(() => [])) if (!jobs.size && (n.startsWith('.tmp-') || n.endsWith('.tmp'))) await fsp.rm(path.join(shared, n), { recursive: true, force: true }).catch(() => {});
}

module.exports = { IDS, spec, status, statusAll, install, recheckGpu, cleanupStale, variant, parseDevices, hasGpu };

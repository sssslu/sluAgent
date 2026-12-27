// 리소스 모니터: 이 앱(Electron) + 엔진 프로세스의 CPU/RAM, GPU(VRAM) 사용량.
// GPU 는 NVIDIA 면 nvidia-smi, 그 밖(AMD · Intel)이면 Windows 성능 카운터로 본다.
const { spawn } = require('child_process');
const os = require('os');
const { app } = require('electron');
const engine = require('./engine');
const { POWERSHELL, findExe } = require('./sysbin'); // 프로그램은 전체 경로로 부른다

const INTERVAL = 2000;
const CORES = Math.max(1, os.cpus().length);

let timer = null;
let listeners = new Set();
let psProc = null;
let gpuProc = null;
let accel = undefined; // 모델을 올리는 그래픽카드. undefined = 미확인, null = 없음(CPU 로 실행), { name, vendor, vramMB }

let procSample = { at: 0, procs: new Map() }; // pid -> {name, cpuMs, mem}
const NONE = { cpu: 0, mem: 0, count: 0, procs: [] };
let engineStats = NONE;
let gpuStats = null;
let gpuAgain = null; // 그래픽카드 감시를 다시 띄우기로 한 것(하나만)
const RETRY = 30000; // 감시 프로세스가 저절로 끝났을 때 다시 띄우기까지(막아 둔 PC 에서 2초마다 다시 띄우지 않게)
let psRest = 0; // 이때까지는 다시 띄우지 않는다

function lineReader(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
}

// PowerShell 루프 하나로 엔진 프로세스의 누적 CPU 시간과 메모리를 주기적으로 출력.
// 엔진이 띄운 프로세스만 센다(이름으로 찾은 뒤 엔진이 알려 주는 PID 로 한 번 더 거른다 — 같은 이름의 남의 프로세스를 빼기 위해).
function startProcWatcher() {
  if (psProc || process.platform !== 'win32' || Date.now() < psRest) return;
  const names = (engine.procFilter().names || [])
    .filter((n) => /^[\w.*-]+$/.test(n))
    .map((n) => `'${n}'`)
    .join(',');
  if (!names) return;
  const script =
    "$ErrorActionPreference='SilentlyContinue';" +
    'while($true){' +
    `$p=Get-Process -Name ${names} | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.Id,$_.ProcessName,[int64]$_.TotalProcessorTime.TotalMilliseconds,$_.WorkingSet64 };` +
    "[Console]::Out.WriteLine('@@' + ($p -join ';'));" +
    `Start-Sleep -Milliseconds ${INTERVAL}}`;
  try {
    psProc = spawn(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    psProc = null;
    psRest = Date.now() + RETRY; // 막아 둔 PC 에서는 띄우는 그 자리에서 오류가 난다
    return;
  }
  const mine = psProc;
  lineReader(mine.stdout, (line) => {
    if (!line.startsWith('@@')) return;
    const now = Date.now();
    const next = new Map();
    const pidsFn = engine.procFilter().pids;
    const ownPids = pidsFn ? new Set(pidsFn().map(String)) : null;
    for (const part of line.slice(2).split(';')) {
      const [pid, name, cpuMs, mem] = part.split('|');
      if (!pid || !name) continue;
      if (ownPids && !ownPids.has(pid)) continue;
      next.set(pid, { name, cpuMs: Number(cpuMs) || 0, mem: Number(mem) || 0 });
    }
    const dt = now - procSample.at;
    let cpu = 0;
    let mem = 0;
    const procs = [];
    for (const [pid, p] of next) {
      const prev = procSample.procs.get(pid);
      let pc = 0;
      if (prev && dt > 0 && dt < INTERVAL * 5) pc = Math.max(0, ((p.cpuMs - prev.cpuMs) / dt / CORES) * 100);
      cpu += pc;
      mem += p.mem;
      procs.push({ pid: Number(pid), name: p.name, cpu: pc, mem: p.mem });
    }
    procSample = { at: now, procs: next };
    engineStats = { cpu, mem, count: next.size, procs };
  });
  const gone = () => {
    if (psProc !== mine) return;
    psProc = null;
    engineStats = NONE; // 마지막 값을 계속 내보내지 않는다
    psRest = Date.now() + RETRY;
  };
  mine.on('exit', gone);
  mine.on('error', gone);
}

// 엔진이 떠 있을 때만 PowerShell 을 돌린다(없으면 잴 것이 없는데 100MB 쯤을 차지한다)
function syncProcWatcher() {
  if (engine.procFilter().pids().length) return startProcWatcher();
  const p = psProc;
  psProc = null;
  if (p) {
    try {
      p.kill();
    } catch {}
  }
  engineStats = NONE;
  procSample = { at: 0, procs: new Map() };
}

// 모델을 올리는 그래픽카드(엔진 종류에 따라 정해진다). 없으면 null — CPU 와 RAM 으로 돌린다.
async function getGpuInfo() {
  if (accel !== undefined) return accel;
  try {
    const h = await engine.hw();
    accel = h.accel ? { name: h.accel.name, vendor: h.accel.vendor, vramMB: Math.round(h.accel.vramBytes / 1048576) } : null;
  } catch {
    accel = null;
  }
  return accel;
}

// nvidia-smi 는 카드마다 한 줄씩 낸다. 모델을 올리는 카드들(가장 큰 카드와 그 60% 이상인 카드 — hardware.js 의 accelFor 와 같은 기준)을
// 합쳐서 하나로 보여 준다. 예전에는 줄이 올 때마다 덮어써서, 카드가 두 장이면 마지막 카드의 사용량만 보였다.
function combineNvidia(cards) {
  const all = [...cards.values()];
  const top = Math.max(...all.map((c) => c.memTotalMB));
  const use = all.filter((c) => c.memTotalMB >= top * 0.6);
  const max = (key) => {
    const v = use.map((c) => c[key]).filter((x) => x != null);
    return v.length ? Math.max(...v) : null;
  };
  const sum = (key) => {
    const v = use.map((c) => c[key]).filter((x) => x != null);
    return v.length ? v.reduce((s, x) => s + x, 0) : null;
  };
  return { util: max('util') || 0, memUsedMB: sum('memUsedMB') || 0, memTotalMB: sum('memTotalMB'), temp: max('temp'), powerW: sum('powerW') };
}

// NVIDIA: nvidia-smi 가 사용률·메모리·온도·전력을 준다
function startNvidiaWatcher() {
  const smi = findExe('nvidia-smi.exe');
  if (!smi) return startCounterWatcher(); // nvidia-smi 가 없는 PC: Windows 가 재는 값으로 대신한다
  try {
    gpuProc = spawn(
      smi,
      [
        '--query-gpu=index,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw',
        '--format=csv,noheader,nounits',
        '-l',
        String(Math.round(INTERVAL / 1000)),
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
  } catch {
    gpuProc = null;
    return startCounterWatcher();
  }
  const mine = gpuProc;
  const cards = new Map(); // 카드 번호 → 마지막으로 받은 값
  lineReader(mine.stdout, (line) => {
    const p = line.split(',').map((s) => parseFloat(s));
    if (p.length < 4 || !isFinite(p[0]) || !isFinite(p[3])) return;
    cards.set(p[0], {
      util: isFinite(p[1]) ? p[1] : 0,
      memUsedMB: isFinite(p[2]) ? p[2] : 0,
      memTotalMB: p[3],
      temp: isFinite(p[4]) ? p[4] : null,
      powerW: isFinite(p[5]) ? p[5] : null,
    });
    gpuStats = combineNvidia(cards);
  });
  mine.on('exit', () => gpuGone(mine));
  mine.on('error', () => {
    // nvidia-smi 가 없는 PC(드라이버만 깔린 경우 등): Windows 성능 카운터로 대신한다
    if (gpuProc === mine) {
      gpuProc = null;
      if (timer) startCounterWatcher();
    }
  });
}

// 그래픽카드 감시가 저절로 끝났다: 마지막 값을 계속 내보내지 않고, 30초 뒤에 다시 띄운다
function gpuGone(mine) {
  if (gpuProc !== mine) return;
  gpuProc = null;
  gpuStats = null;
  clearTimeout(gpuAgain);
  gpuAgain = setTimeout(() => timer && startGpuWatcher(), RETRY);
}

// 그 밖의 그래픽카드(AMD · Intel): Windows 가 재는 전용 메모리 사용량만 읽는다.
// 어댑터가 여럿이면 가장 많이 쓰는 쪽을 본다(모델을 올린 카드가 그쪽이다). 사용률·온도·전력은 알 수 없다.
// 먼저 WMI 클래스로 읽는다 — 이름이 Windows 표시 언어와 무관하다. Get-Counter 에 주는 경로는 언어에 따라 달라질 수 있어
// (영어 이름이 통하지 않는 Windows 가 있다) WMI 로 못 읽었을 때만 쓴다.
function startCounterWatcher() {
  if (gpuProc || process.platform !== 'win32' || !accel) return;
  const script =
    "$ErrorActionPreference='SilentlyContinue';" +
    'while($true){' +
    '$m=(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Measure-Object -Property DedicatedUsage -Maximum).Maximum;' +
    "if($null -eq $m){$m=((Get-Counter '\\GPU Adapter Memory(*)\\Dedicated Usage').CounterSamples | Measure-Object -Property CookedValue -Maximum).Maximum};" +
    "if($null -ne $m){[Console]::Out.WriteLine('@@' + [int64]$m)};" +
    `Start-Sleep -Milliseconds ${INTERVAL}}`;
  try {
    gpuProc = spawn(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return void gpuGone(null);
  }
  const mine = gpuProc;
  const total = accel.vramMB;
  lineReader(mine.stdout, (line) => {
    if (!line.startsWith('@@')) return;
    const used = Number(line.slice(2));
    if (!isFinite(used)) return;
    gpuStats = { util: null, memUsedMB: Math.round(used / 1048576), memTotalMB: total, temp: null, powerW: null };
  });
  mine.on('exit', () => gpuGone(mine));
  mine.on('error', () => gpuGone(mine));
}

function startGpuWatcher() {
  if (gpuProc || !accel) return;
  if (accel.vendor === 'nvidia' && !process.env.SLUAGENT_GPU_COUNTERS) startNvidiaWatcher();
  else startCounterWatcher();
}

// 어떤 그래픽카드인지 알아낸 뒤에 감시를 시작한다. 그사이에 창을 닫았으면(stop) 시작하지 않는다
const watchGpu = () => getGpuInfo().then(() => timer && startGpuWatcher());

// 엔진 종류를 바꿨을 때: 모델을 올리는 장치가 달라졌을 수 있다
function refreshHardware() {
  accel = undefined;
  gpuStats = null;
  if (gpuProc) {
    try {
      gpuProc.kill();
    } catch {}
    gpuProc = null;
  }
  if (timer) watchGpu();
}

function appStats() {
  let cpu = 0;
  let memKB = 0;
  let count = 0;
  try {
    for (const m of app.getAppMetrics()) {
      cpu += m.cpu?.percentCPUUsage || 0;
      memKB += m.memory?.workingSetSize || 0;
      count++;
    }
  } catch {}
  // percentCPUUsage는 코어 1개 기준(=100%)이므로 전체 시스템 기준으로 환산
  return { cpu: cpu / CORES, mem: memKB * 1024, count };
}

async function sample() {
  if (!timer) return; // 켜자마자 닫았다: 여기서 감시 프로세스를 띄우면 끌 사람이 없다
  syncProcWatcher();
  let loaded = [];
  try {
    loaded = await engine.loaded();
  } catch {}
  const a = appStats();
  const data = {
    at: Date.now(),
    cores: CORES,
    system: { memTotal: os.totalmem(), memFree: os.freemem() },
    app: a,
    engine: engineStats, // 엔진 프로세스 합계
    total: { cpu: a.cpu + engineStats.cpu, mem: a.mem + engineStats.mem },
    gpu: accel ? gpuStats : null,
    gpuInfo: accel || null,
    loaded,
    modelVram: loaded.reduce((s, m) => s + (m.sizeVram || 0), 0),
  };
  for (const fn of listeners) {
    try {
      fn(data);
    } catch {}
  }
}

function subscribe(fn) {
  listeners.add(fn);
  if (!timer) {
    syncProcWatcher();
    watchGpu();
    try {
      app.getAppMetrics(); // 첫 호출은 0을 반환하므로 미리 한 번
    } catch {}
    timer = setInterval(sample, INTERVAL);
    setTimeout(sample, 300);
  }
  return () => unsubscribe(fn);
}

function unsubscribe(fn) {
  listeners.delete(fn);
  if (!listeners.size) stop();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
  for (const p of [psProc, gpuProc]) {
    if (p) {
      try {
        p.kill();
      } catch {}
    }
  }
  psProc = null;
  gpuProc = null;
  procSample = { at: 0, procs: new Map() };
  engineStats = NONE;
  gpuStats = null;
}

function dispose() {
  listeners.clear();
  stop();
}

module.exports = { subscribe, unsubscribe, dispose, refreshHardware };

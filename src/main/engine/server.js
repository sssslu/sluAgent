// llama-server 프로세스 관리: 올리기, 준비 대기, 바꾸기, 유휴 시 내리기, 종료 정리.
//   - 모델마다 프로세스 하나, 한 번에 한 모델만 올린다. 앱의 직접 자식으로 띄운다.
//   - 127.0.0.1 의 빈 포트에 띄우고, 실행마다 새 난수 키를 환경 변수로 넘긴다(다른 프로그램이 못 쓰게).
//   - 종료는 PID 로만 한다. 이름(llama-server.exe)으로 죽이지 않는다 — Ollama 의 실행기도 같은 이름이다.
const { spawn, execFile, execFileSync } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const paths = require('./paths');
const runtime = require('./runtime');
const store = require('./store');
const hardware = require('../hardware');
const Fit = require('../../shared/fit');
const { writeFileAtomicSync } = require('../atomic');
const { POWERSHELL, TASKKILL } = require('../sysbin');

const POLL_MS = 250;
const LOAD_TIMEOUT_MS = 10 * 60 * 1000;
const LOG_LINES = 600;
const LOG_FILE_MAX = 32 * 1024 * 1024; // 로그 파일은 여기까지만 적는다(모델을 며칠씩 올려 두면 끝없이 커진다)
const PID_KEEP_MS = 30 * 24 * 3600 * 1000; // 확인하지 못한 프로세스 기록을 남겨 두는 기간
const CTX_TIERS = [32768, 16384, 8192];
const KV_BYTES = { f16: 2, q8_0: 34 / 32, q4_0: 18 / 32 };

// 설정(engine/index.js 가 앱 설정에서 채운다)
const cfg = {
  kvType: 'q8_0', // KV 캐시 형식. q8_0 은 f16 의 절반쯤 메모리를 쓴다
  defaultCtx: 0, // 0 = 자동(메모리에 맞춰 고름)
  idleMs: 5 * 60 * 1000, // 이만큼 안 쓰면 내린다. 0 = 내리지 않음
  vramBytes: 0, // 모델을 올릴 그래픽카드의 메모리. 0 = 그래픽카드 없이 CPU 와 RAM 으로 돌린다
  ramBytes: 0, // 이 PC 의 RAM(0 이면 그때 읽는다)
  extraArgs: [],
  preArgs: [], // 시험용: 실행 파일 바로 뒤에 붙일 인자(가짜 엔진 스크립트를 node 로 돌릴 때 — scripts/dev/test-server.js)
};

let cur = null; // 올라가 있거나 올리는 중인 서버
let queue = Promise.resolve(); // 올리기·바꾸기는 한 번에 하나씩
let active = 0; // 차례를 기다리거나 모델을 올리는 중인 요청 수
let idleTimer = null;
const holds = new Map(); // 모델 이름 → 붙잡은 수(에이전트 실행 중)
const waiters = new Set(); // 상태가 바뀌기를 기다리는 쪽

function configure(next) {
  Object.assign(cfg, next || {});
  armIdle();
}

const notify = () => {
  for (const fn of [...waiters]) fn();
};

function waitChange(signal) {
  return new Promise((resolve, reject) => {
    const done = () => {
      waiters.delete(done);
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      waiters.delete(done);
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(done, 1000);
    waiters.add(done);
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function abortError() {
  const e = new Error('중지됨');
  e.name = 'AbortError';
  return e;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// 엔진은 LLAMA_ARG_* 같은 환경 변수를 읽으므로 물려주지 않는다
function cleanEnv(key) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(LLAMA_|HF_TOKEN$|HF_HUB|HUGGINGFACE_)/i.test(k)) env[k] = v;
  env.LLAMA_API_KEY = key;
  return env;
}

function get(port, key, pathname, { timeout = 3000, firstEvent = false } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: pathname, headers: key ? { Authorization: 'Bearer ' + key } : {} }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => {
        text += d;
        // 이벤트 스트림은 첫 이벤트만 읽고 닫는다
        if (firstEvent && text.includes('\n\n')) req.destroy();
      });
      const fin = () => resolve({ status: res.statusCode, text });
      res.on('end', fin);
      res.on('close', fin);
    });
    req.setTimeout(timeout, () => req.destroy());
    req.on('error', () => resolve({ status: 0, text: '' }));
    req.end();
  });
}

// 컨텍스트 길이 정하기: 대화에서 지정한 값 → 설정의 기본값 → 자동(파일 + KV 캐시가 메모리에 들어가는 가장 큰 단계)
//   explicit: 대화에서 직접 고른 값(메모리가 모자라도 멋대로 낮추지 않는다)
//   메모리: 그래픽카드가 있으면 VRAM, 없으면(CPU 로 돌리면) 모델이 쓸 수 있는 RAM
//   fileSize: 모델 파일 크기(그림을 읽는 파일도 올릴 때는 그것까지 더한 값)
//   VRAM 에 다 올라가지 않는 모델(일부는 어차피 CPU 로 간다)은 VRAM + RAM 에 들어가면 16K 로 한다. 예전에는 이런 모델이
//   무조건 가장 짧은 8K 가 됐는데, 큰 모델일수록 대화 몇 번에 다 차 버렸다. KV 캐시가 GPU 자리를 조금 더 차지해
//   약간 느려지지만(32K 는 그 폭이 커서 고르지 않는다) 더 길게 쓰고 싶으면 대화 설정에서 직접 고르면 된다.
const SPILL_CTX = 16384;
function pickCtx(meta, fileSize, numCtx) {
  const max = (meta && meta.contextLength) || 131072;
  if (numCtx > 0) return { ctx: Math.min(numCtx, max), auto: false, explicit: true };
  if (cfg.defaultCtx > 0) return { ctx: Math.min(cfg.defaultCtx, max), auto: false };
  const perToken = ((meta && meta.kvElemsPerToken) || 0) * (KV_BYTES[cfg.kvType] || 2);
  const ram = Fit.usableRam(cfg.ramBytes || os.totalmem());
  const room = cfg.vramBytes > 0 ? cfg.vramBytes * 0.9 : ram;
  const budget = room - fileSize - 700 * 1024 * 1024;
  for (const c of CTX_TIERS) if (c <= max && perToken * c <= budget) return { ctx: c, auto: true };
  if (cfg.vramBytes > 0 && SPILL_CTX <= max && perToken * SPILL_CTX <= budget + ram) return { ctx: SPILL_CTX, auto: true, spill: true };
  return { ctx: Math.min(CTX_TIERS[CTX_TIERS.length - 1], max), auto: true };
}

// GPU 에 남겨 둘 여유(MiB). 엔진 기본값(1024)으로는 RTX 4080 SUPER 16GB(Windows)에서
// VRAM 보다 큰 모델을 올릴 때 "CUDA error: out of memory"로 죽었다. 1280·1536 은 올라가지만 공유 메모리로 넘쳐 느렸고,
// 2048 부터 넘치지 않았다(2026-12-03 측정: glm-heretic 17.3GB, 32K — 1536: 42 tok/s, 2048: 62 tok/s).
// 카드 크기별 값은 shared/fit.js 가 정한다(추천 목록의 "들어가는가" 계산과 같은 값을 쓰도록).
const fitTargetMiB = (vramBytes = cfg.vramBytes) => Fit.fitTargetMiB(vramBytes);

// 그래픽카드가 여러 개일 때 모델을 올릴 것을 고른다.
// 엔진은 기본으로 보이는 장치에 모두 나눠 올리는데, 느린 내장 그래픽이 끼면 전체가 느려진다.
//   list: 엔진이 보는 장치(--list-devices)
//   gpus: Windows 가 알려 준 그래픽카드(hardware.detect().gpus). usable = 전용 메모리가 넉넉한 것(외장 카드)
//   → { ids: null(엔진에 맡김) | ['Vulkan0', …], vramBytes: 고른 장치의 메모리 합(모르면 0) }
// 내장 그래픽은 엔진이 알려 주는 메모리 크기만으로는 가려낼 수 없다. Vulkan 엔진은 내장 그래픽의 메모리를 RAM 에서 나눠 쓰는
// 몫까지 합쳐서 알려 준다(RAM 32GB 인 PC 에서 16GB 넘게 나온다 — 8GB 외장 카드보다 커 보인다). 예전에는 크기만 보고
// "가장 큰 것의 60% 미만은 뺀다"로 골라서, 그런 PC 에서는 거꾸로 외장 카드가 빠지고 내장 그래픽에 모델이 올라갈 수 있었다.
// 그래서 먼저 Windows 가 아는 외장 카드와 이름이 같은 장치만 남긴다(이름으로 못 찾으면 메모리 크기가 거의 같은 것).
// 하나도 못 찾으면(Windows 쪽 정보가 없거나 내장 그래픽뿐인 PC) 엔진이 보는 것을 그대로 쓴다.
const devKey = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/\((r|tm|c)\)/g, '')
    .replace(/[^a-z0-9]/g, '');
function chooseDevices(list, gpus) {
  const all = (list || []).filter((d) => d.totalMiB > 0);
  if (!all.length) return { ids: null, vramBytes: 0 };
  let devs = all;
  const cards = (gpus || []).filter((g) => g && g.usable && g.vramBytes > 0);
  if (cards.length && all.length > 1) {
    const sameName = (d, g) => !!devKey(d.name) && devKey(d.name) === devKey(g.name);
    const sameSize = (d, g) => Math.abs(d.totalMiB - g.vramBytes / 1048576) <= (g.vramBytes / 1048576) * 0.12;
    const byName = all.filter((d) => cards.some((g) => sameName(d, g)));
    const found = byName.length ? byName : all.filter((d) => cards.some((g) => sameSize(d, g)));
    if (found.length) devs = found;
  }
  const max = Math.max(...devs.map((d) => d.totalMiB));
  const keep = devs.filter((d) => d.totalMiB >= max * 0.6);
  return { ids: keep.length < all.length ? keep.map((d) => d.id) : null, vramBytes: keep.reduce((s, d) => s + d.totalMiB, 0) * 1048576 };
}

// 엔진 로그(-lv 4)에서 GPU 에 얼마나 올렸는지 읽는다. 줄이 들어올 때마다 부른다.
//   "load_tensors: offloaded 48/48 layers to GPU"
//   "common_params_fit_impl:   - CUDA0 (…): 48 layers (15 overflowing),  12904 MiB used,   2126 MiB free"
function readPlacement(s, line) {
  let m = /offloaded (\d+)\/(\d+) layers to GPU/.exec(line);
  if (m) {
    s.gpuLayers = { ...(s.gpuLayers || {}), gpu: Number(m[1]), total: Number(m[2]) };
    return;
  }
  m = /common_params_fit_impl:\s+- .*?:\s*(\d+) layers(?: \((\d+) overflowing\))?,\s*(\d+) MiB used/.exec(line);
  if (m) s.gpuLayers = { ...(s.gpuLayers || {}), overflow: Number(m[2] || 0) };
}

// 준비되기 전에 프로세스가 끝났을 때, 로그 끝부분으로 원인을 설명한다
function explainExit(log) {
  const tail = log.slice(-40).join('\n');
  if (/mismatch between text model|wrong mmproj|failed to load multimodal model|failed to load mmproj/i.test(tail) && !/out of memory|failed to allocate|unable to allocate|bad_alloc/i.test(tail)) {
    return { kind: 'vision', message: '그림을 읽는 추가 파일이 이 모델이나 엔진 버전과 맞지 않아 올리지 못했습니다. 그림을 뺀 새 대화는 그대로 쓸 수 있습니다.' };
  }
  const arch = /unknown (?:model )?architecture:?\s*'?([\w.-]+)'?/i.exec(tail);
  if (arch) return { kind: 'arch', message: `이 엔진 버전(${runtime.tag})이 지원하지 않는 모델 형식입니다 (아키텍처: ${arch[1]}). 엔진을 새 버전으로 올려야 합니다.` };
  if (/couldn't bind HTTP server socket/i.test(tail)) return { kind: 'port', message: '엔진이 포트를 열지 못했습니다.' };
  if (/out of memory|failed to allocate|unable to allocate|bad_alloc|not enough memory|insufficient memory/i.test(tail)) {
    return { kind: 'oom', message: '메모리가 부족해 모델을 올리지 못했습니다. 컨텍스트 길이를 줄이거나 GPU 를 쓰는 다른 프로그램을 닫아 보세요.' };
  }
  if (/failed to read key-value pairs|invalid magic|not within the file bounds|corrupted or incomplete|failed to read tensor/i.test(tail)) {
    return { kind: 'corrupt', message: '모델 파일이 손상되었거나 다 받지 못한 파일입니다. 제거한 뒤 다시 설치하세요.' };
  }
  // 엔진이 남긴 가장 구체적인 오류 줄을 그대로 보여 준다
  const detail = (/error loading model:\s*(.+)/i.exec(tail) || [])[1];
  const last = detail || (log.filter((l) => / E |error/i.test(l)).slice(-1)[0] || log.slice(-1)[0] || '').replace(/^[\d.]+\s+\w\s+/, '');
  return { kind: 'other', message: '모델을 올리지 못했습니다: ' + last.slice(0, 300) };
}

// ---------- 남은 프로세스 기록 ----------
const pidFile = () => path.join(paths.engineDir(), 'running.json');

function readPids() {
  try {
    const j = JSON.parse(fs.readFileSync(pidFile(), 'utf8'));
    return Array.isArray(j) ? j : [];
  } catch {
    return [];
  }
}

function writePids(list) {
  try {
    paths.ensure(paths.engineDir());
    writeFileAtomicSync(pidFile(), JSON.stringify(list));
  } catch {}
}

const recordPid = (pid, exe) => writePids([...readPids().filter((p) => p.pid !== pid), { pid, exe, startedAt: Date.now() }]);
const forgetPid = (pid) => writePids(readPids().filter((p) => p.pid !== pid));

const samePath = (a, b) => path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();

// 지난 실행이 비정상 종료해 남은 엔진을 정리한다. PID 와 실행 파일 경로가 모두 맞을 때만 끝낸다.
//   - PowerShell 의 출력은 UTF-8 로 받는다. 기본값(한국어 Windows 는 CP949)으로 받으면 사용자 폴더 이름이 한글일 때
//     경로가 깨져서, 남은 엔진을 "다른 프로그램"으로 보고 그대로 두었다(그 엔진이 VRAM 을 계속 차지한다).
//   - 기록은 확인된 것만 지운다: 이미 끝났거나, 그 번호를 다른 프로그램이 쓰고 있거나, 여기서 끝낸 것.
//     확인하지 못했으면(PowerShell 이 답하지 않음) 남겨 두고 다음 실행 때 다시 본다. 예전에는 무조건 다 지웠다.
async function sweepOrphans() {
  const list = readPids();
  if (!list.length) return [];
  const mine = new Set(pids()); // 이번 실행에서 띄운 것은 건드리지 않는다
  const keyOf = (p) => `${p.pid}:${p.startedAt}`;
  const drop = new Set();
  const ids = new Set();
  for (const p of list) {
    const pid = Number(p.pid);
    if (!Number.isInteger(pid) || pid <= 0 || !p.exe) drop.add(keyOf(p));
    else if (!mine.has(pid)) ids.add(pid);
  }
  const killed = [];
  if (ids.size) {
    const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Process -Id ${[...ids].join(',')} -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}' -f $_.Id, $_.Path }; '@@done'`;
    const stdout = await new Promise((resolve) => execFile(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20000, encoding: 'utf8' }, (err, out) => resolve(String(out || ''))));
    const lines = stdout
      .replace(/\uFEFF/g, '')
      .split(/\r?\n/)
      .map((l) => l.trim());
    // 끝 표시가 없으면 PowerShell 이 끝까지 답하지 못한 것이다(시간 초과 등) — 아무것도 단정하지 않는다
    if (lines.includes('@@done')) {
      const alive = new Map();
      for (const l of lines) {
        const i = l.indexOf('|');
        if (i > 0 && /^\d+$/.test(l.slice(0, i))) alive.set(Number(l.slice(0, i)), l.slice(i + 1));
      }
      for (const p of list) {
        const pid = Number(p.pid);
        if (drop.has(keyOf(p)) || mine.has(pid)) continue;
        const exePath = alive.get(pid);
        if (exePath && samePath(exePath, p.exe)) {
          // 끝내지 못했으면 기록을 남겨 다음에 다시 해 본다
          if (await killTree(pid)) {
            killed.push(pid);
            drop.add(keyOf(p));
          }
        } else {
          drop.add(keyOf(p)); // 이미 끝났거나, 그 번호를 다른 프로그램이 쓰고 있다
        }
      }
    }
  }
  // 그 사이에 새로 띄운 엔진의 기록까지 지우지 않게, 지금 파일에서 확인된 것만 뺀다
  const tooOld = Date.now() - PID_KEEP_MS;
  writePids(readPids().filter((p) => !drop.has(keyOf(p)) && !(p.startedAt < tooOld)));
  return killed;
}

// ---------- 올리기 · 내리기 ----------
// 프로세스와 그 자식들을 끝낸다 → 끝냈으면 true
function killTree(pid, sync = false) {
  const args = ['/PID', String(pid), '/T', '/F'];
  if (sync) {
    try {
      execFileSync(TASKKILL, args, { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      return Promise.resolve(true);
    } catch {
      return Promise.resolve(false);
    }
  }
  return new Promise((resolve) => execFile(TASKKILL, args, { windowsHide: true, timeout: 15000 }, (err) => resolve(!err)));
}

async function stop(s) {
  if (!s || s.state === 'stopped') return;
  s.state = 'stopping';
  s.killed = true; // 일부러 끝낸 것이다(올리다 실패한 것과 구별한다)
  if (s.exited) return;
  await killTree(s.proc.pid);
  await Promise.race([s.exitPromise, new Promise((r) => setTimeout(r, 5000))]);
}

//   run: { exe, gpu(GPU 빌드인가), fitTarget(MiB), devices(쓸 장치 이름들 또는 null) }
async function launch(name, m, ctx, run, opts) {
  const { exe } = run;
  const port = await freePort();
  const key = crypto.randomBytes(24).toString('hex');
  const kv = KV_BYTES[cfg.kvType] ? cfg.kvType : 'f16';
  const args = ['-m', path.basename(m.file), '--host', '127.0.0.1', '--port', String(port), '--no-webui', '-np', '1', '-c', String(ctx), '-ngl', 'auto', '--fit', 'on', '-ctk', kv, '-ctv', kv, '--cache-ram', '2048', '-lv', '4'];
  // GPU 빌드: 여유 메모리를 넉넉히 두고, 파일을 메모리 맵으로 읽지 않는다.
  // 일부가 CPU 로 넘어가는 모델은 -lm none 일 때 훨씬 빨랐고(37 → 62 tok/s), 전부 GPU 에 올라가는 모델은 속도가 같고 더 빨리 올라갔다.
  if (run.gpu) args.push('-fitt', String(run.fitTarget), '-lm', 'none');
  if (run.gpu && run.devices) args.push('--device', run.devices.join(','));
  // 그림을 읽는 파일. 메모리를 1GB 쯤 더 쓰므로 그림이 있는 대화에서만 올린다. 엔진이 이 몫까지 넣어 GPU 에 올릴 양을 정한다
  if (run.visionFile) args.push('--mmproj', path.relative(path.dirname(m.file), run.visionFile) || run.visionFile);
  args.push(...cfg.extraArgs);
  const logFile = path.join(paths.ensure(paths.logsDir()), 'server-last.log');
  let logStream = null;
  try {
    logStream = fs.createWriteStream(logFile, { flags: 'w' });
    logStream.on('error', () => {});
    logStream.write(`# ${new Date().toISOString()} ${name}\n# ${path.basename(exe)} ${args.join(' ')}\n`);
  } catch {}
  // 작업 폴더를 모델 폴더로 두고 파일 이름만 넘긴다(인자에 한글 경로가 들어가지 않게)
  const proc = spawn(exe, [...cfg.preArgs, ...args], { cwd: path.dirname(m.file), env: cleanEnv(key), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  // launchCtx: 엔진에 넘긴 컨텍스트 길이, askedCtx: 요청이 바란 길이(메모리가 모자라 낮춰 올렸으면 launchCtx 보다 크다)
  const s = { name, file: m.file, fileSize: m.size, meta: m.meta || {}, proc, port, key, ctx, launchCtx: ctx, askedCtx: ctx, state: 'loading', exited: false, killed: false, exitCode: null, log: [], leases: 0, startedAt: Date.now(), lastUsed: Date.now(), expiresAt: 0, memGpu: 0, memHost: 0, gpuLayers: null, toolsSupported: null, vision: !!run.visionFile };
  let partial = '';
  let logBytes = 0;
  const onData = (d) => {
    if (logStream && logBytes <= LOG_FILE_MAX) {
      logBytes += d.length;
      logStream.write(d);
      if (logBytes > LOG_FILE_MAX) logStream.write(`\n# 로그가 ${LOG_FILE_MAX >> 20}MB 를 넘어 여기서 그만 적습니다. 끝날 때 마지막 부분을 덧붙입니다.\n`);
    }
    partial += d.toString('utf8');
    const lines = partial.split(/\r?\n/);
    partial = lines.pop();
    for (const l of lines) {
      if (!l) continue;
      s.log.push(l);
      if (s.state === 'loading') readPlacement(s, l);
    }
    if (s.log.length > LOG_LINES) s.log.splice(0, s.log.length - LOG_LINES);
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  s.exitPromise = new Promise((resolve) => {
    const onExit = (code) => {
      if (s.exited) return;
      s.exited = true;
      s.exitCode = code;
      s.state = 'stopped';
      if (proc.pid) forgetPid(proc.pid);
      if (logStream) {
        // 중간부터 적지 않았으면, 원인을 찾을 수 있게 마지막 부분은 남긴다
        if (logBytes > LOG_FILE_MAX) logStream.write(`# 마지막 ${s.log.length}줄:\n${s.log.join('\n')}\n`);
        logStream.end(`# 종료 (코드 ${code})\n`);
      }
      // 이미 다른 서버로 바뀐 뒤에 뒤늦게 끝난 것이면 지금 서버의 유휴 타이머를 건드리지 않는다
      if (cur === s) {
        cur = null;
        clearTimeout(idleTimer);
      }
      notify();
      resolve();
    };
    // 'exit' 는 출력이 다 들어오기 전에 올 수 있다(마지막 오류 줄을 놓쳐 원인을 잘못 설명한 적이 있다).
    // 출력까지 닫힌 뒤('close')에 끝난 것으로 본다. 닫히지 않는 경우를 대비해 잠깐만 기다린다.
    proc.on('close', onExit);
    proc.on('exit', (code) => setTimeout(() => onExit(code), 1500));
    proc.on('error', (e) => {
      s.log.push('spawn error: ' + e.message);
      onExit(-1);
    });
  });
  if (proc.pid) recordPid(proc.pid, exe);
  cur = s;
  notify();

  // 준비될 때까지 /health 를 본다
  const t0 = Date.now();
  let lastTold = 0;
  for (;;) {
    if (opts.signal && opts.signal.aborted) {
      await stop(s);
      throw abortError();
    }
    if (s.exited) {
      // 올리는 중에 사용자가 내렸다(내리기 · 모델 제거). 예전에는 이것도 "모델을 올리지 못했습니다: (로그의 아무 줄)"로 알렸다
      if (s.killed) throw Object.assign(new Error('모델을 올리는 중에 내렸습니다.'), { kind: 'unloaded' });
      const why = explainExit(s.log);
      const e = new Error(why.message);
      e.kind = why.kind;
      throw e;
    }
    if (Date.now() - t0 > LOAD_TIMEOUT_MS) {
      await stop(s);
      throw new Error('모델을 올리는 데 너무 오래 걸려 중단했습니다.');
    }
    const h = await get(port, null, '/health', { timeout: 2000 });
    if (h.status === 200) break;
    const sec = Math.floor((Date.now() - t0) / 1000);
    if (opts.onStatus && sec !== lastTold) {
      lastTold = sec;
      opts.onStatus(sec < 3 ? '모델을 올리는 중…' : `모델을 올리는 중… (${sec}초)`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  s.loadMs = Date.now() - t0;

  // 실제 컨텍스트, 템플릿 기능, 메모리 사용량
  try {
    const props = JSON.parse((await get(port, key, '/props')).text);
    const n = props.default_generation_settings && props.default_generation_settings.n_ctx;
    if (n > 0) s.ctx = n;
    const caps = props.chat_template_caps || {};
    s.toolsSupported = caps.supports_tools === undefined ? null : !!(caps.supports_tools || caps.supports_tool_calls);
    s.sees = props.modalities ? !!props.modalities.vision : s.vision; // 엔진이 그림을 받는다고 하는가
  } catch {}
  try {
    const ev = (await get(port, key, '/models/sse', { timeout: 2500, firstEvent: true })).text;
    const line = ev.split(/\r?\n/).find((l) => l.startsWith('data:'));
    const mem = line && JSON.parse(line.slice(5)).data.memory;
    for (const d of (mem && mem.devices) || []) {
      const bytes = (d.model || 0) + (d.context || 0) + (d.compute || 0);
      if (d.kind === 'host' || d.kind === 'buffer_type' || /^(host|cpu)/i.test(d.name || '')) s.memHost += bytes;
      else s.memGpu += bytes;
    }
  } catch {}
  s.state = 'ready';
  s.lastUsed = Date.now();
  notify();
  return s;
}

// 올리기. 포트 충돌은 다른 포트로. 메모리가 모자라면 GPU 여유를 더 두고 한 번, 그래도 안 되면 컨텍스트를 한 단계씩 낮춰 다시 해 본다
// (대화에서 컨텍스트를 직접 고른 경우는 낮추지 않고 오류로 알린다).
async function start(name, m, pick, opts) {
  const st = await runtime.status();
  if (st.state !== 'ready') throw new Error('엔진이 설치되어 있지 않습니다. 모델 목록 화면에서 엔진을 내려받으세요.');
  if (!fs.existsSync(m.file)) throw new Error('모델 파일을 찾을 수 없습니다. 제거한 뒤 다시 설치하세요: ' + m.file);
  const run = { exe: st.exe, gpu: st.variant !== 'cpu', fitTarget: fitTargetMiB(), devices: null, visionFile: opts.vision ? m.visionFile : null };
  if (run.gpu) {
    // 엔진이 실제로 보는 장치로 고른다(내장 그래픽이 같이 보이면 뺀다)
    const hwNow = await hardware.detect().catch(() => null);
    const pickDev = chooseDevices(await runtime.devices().catch(() => []), hwNow && hwNow.gpus);
    run.devices = pickDev.ids;
    if (pickDev.vramBytes) run.fitTarget = fitTargetMiB(pickDev.vramBytes);
  }
  let ctx = pick.ctx;
  let portTries = 0;
  let widened = false;
  for (;;) {
    try {
      const s = await launch(name, m, ctx, run, opts);
      s.askedCtx = pick.ctx;
      return s;
    } catch (e) {
      if (e.kind === 'port' && ++portTries < 3) continue;
      if (e.kind === 'oom' && !(opts.signal && opts.signal.aborted)) {
        if (run.gpu && !widened) {
          widened = true;
          run.fitTarget += 1024;
          if (opts.onStatus) opts.onStatus('GPU 메모리가 빠듯해 여유를 더 두고 다시 올리는 중…');
          continue;
        }
        const lower = CTX_TIERS.find((c) => c < ctx);
        if (!pick.explicit && lower) {
          ctx = lower;
          if (opts.onStatus) opts.onStatus(`메모리가 모자라 컨텍스트를 ${Math.round(ctx / 1024)}K 로 낮춰 다시 올리는 중…`);
          continue;
        }
      }
      throw e;
    }
  }
}

function armIdle() {
  clearTimeout(idleTimer);
  if (!cur || cur.state !== 'ready') return;
  if (cur.leases > 0 || (holds.get(cur.name) || 0) > 0 || !(cfg.idleMs > 0)) {
    cur.expiresAt = 0;
    return;
  }
  const s = cur;
  s.expiresAt = Date.now() + cfg.idleMs;
  idleTimer = setTimeout(() => {
    if (cur === s && s.leases === 0 && !(holds.get(s.name) > 0)) stop(s);
  }, cfg.idleMs);
}

function leaseOf(s, loadMs) {
  s.leases++;
  clearTimeout(idleTimer);
  s.expiresAt = 0;
  let released = false;
  return {
    name: s.name,
    port: s.port,
    key: s.key,
    ctx: s.ctx,
    loadMs,
    toolsSupported: s.toolsSupported,
    sees: !!s.sees,
    release() {
      if (released) return;
      released = true;
      s.leases--;
      s.lastUsed = Date.now();
      notify();
      armIdle();
    },
  };
}

// 지금 올라가 있는 서버를 이 요청이 그대로 쓸 수 있는가
//   vision: 그림이 든 요청. 그림을 읽는 파일 없이 올린 것이면 다시 올려야 한다(반대로 글만 든 요청은 어느 쪽이든 된다)
function usable(name, pick, vision) {
  if (!cur || cur.state !== 'ready' || cur.exited || cur.name !== name) return false;
  if (vision && !cur.vision) return false;
  if (cur.ctx >= pick.ctx) return true;
  // 엔진이 넘겨준 값보다 짧게 잡았다: 다시 올려도 같다
  if (cur.launchCtx >= pick.ctx) return true;
  // 메모리가 모자라 낮춰서 올린 것(자동으로 고른 컨텍스트): 같은 요청에 다시 올려 봐야 또 낮아진다.
  // 예전에는 여기서 걸러지지 않아 메시지를 보낼 때마다 모델을 내리고 처음부터 다시 올렸다.
  // 대화에서 길이를 직접 골랐을 때는 그 길이로 다시 올려 본다(안 되면 오류로 알린다).
  return !pick.explicit && cur.askedCtx >= pick.ctx;
}

// 앞선 올리기 · 바꾸기가 끝나기를 기다린다. 기다리는 동안 중지하면 바로 그만둔다
// (예전에는 앞의 모델이 다 올라갈 때까지 [중지]가 먹지 않았다).
function waitTurn(turn, signal) {
  if (!signal) return turn;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    turn.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

// 차례 줄에 선다 → { turn(앞사람이 끝나면 풀린다), done(내 차례가 끝났음을 알린다) }.
// 내가 먼저 그만둬도(중지) 뒷사람은 내 앞사람이 끝날 때까지 기다린다.
function enqueue() {
  const turn = queue;
  let done;
  const mine = new Promise((r) => (done = r));
  queue = turn.then(() => mine);
  return { turn, done };
}

// 요청 하나가 쓸 서버를 얻는다. 필요하면 올리거나, 다른 모델을 내리고 바꾼다.
//   opts: { numCtx, vision(그림이 들었는가), onStatus(text), signal }
async function acquire(name, opts = {}) {
  const m = await store.get(name);
  if (opts.vision && !m.visionFile) throw Object.assign(new Error('이 모델이 그림을 보려면 추가 파일이 필요합니다. 입력창 위의 [받기]를 눌러 주세요.'), { code: 'no-vision' });
  const size = m.size + (opts.vision ? ((m.vision && m.vision.size) || 0) * 1.5 : 0);
  let pick = pickCtx(m.meta, size, opts.numCtx);
  if (usable(name, pick, opts.vision)) return leaseOf(cur, 0);

  if (active > 0 && opts.onStatus) opts.onStatus('앞선 요청이 모델을 올리는 중이라 기다립니다…');
  const { turn, done } = enqueue();
  active++;
  try {
    await waitTurn(turn, opts.signal);
    if (opts.signal && opts.signal.aborted) throw abortError();
    pick = pickCtx(m.meta, size, opts.numCtx); // 기다리는 사이에 설정이나 엔진 종류가 바뀌었을 수 있다
    if (usable(name, pick, opts.vision)) return leaseOf(cur, 0);
    // 지금 올라가 있는 것을 쓰는 요청이 끝나기를 기다린다. 다른 모델이면 그 모델을 붙잡은 에이전트 실행도 기다린다.
    while (cur && !cur.exited && (cur.leases > 0 || (cur.name !== name && (holds.get(cur.name) || 0) > 0))) {
      if (opts.onStatus) opts.onStatus(cur.name === name ? (opts.vision && !cur.vision ? '진행 중인 응답이 끝나면 그림을 볼 수 있게 다시 올립니다…' : '진행 중인 응답이 끝나면 더 큰 컨텍스트로 다시 올립니다…') : `다른 대화(${cur.name})가 끝나기를 기다리는 중…`);
      await waitChange(opts.signal);
    }
    const again = !!cur && !cur.exited && cur.name === name && opts.vision && !cur.vision;
    if (cur) await stop(cur);
    if (opts.onStatus) opts.onStatus(again ? '그림을 볼 수 있게 모델을 다시 올리는 중…' : '모델을 올리는 중…');
    const t0 = Date.now();
    const s = await start(name, m, pick, opts);
    return leaseOf(s, Date.now() - t0);
  } finally {
    active--;
    done();
  }
}

// 모델을 쓰는 중인가: 응답을 만드는 중, 올리는 중이거나 차례를 기다리는 중, 에이전트 실행이 붙잡고 있는 중
// (에이전트는 도구를 돌리는 사이사이에 요청이 없는 때가 있다. 그때 엔진을 바꾸면 하던 일이 끊긴다.)
const inUse = () => active > 0 || holds.size > 0 || !!(cur && !cur.exited && cur.leases > 0);

// 엔진 파일을 바꿀 때(업데이트 · 되돌리기 · 종류 바꾸기): 올라가 있는 모델을 내리고, fn 이 끝날 때까지 새로 올리지 않는다.
// 쓰는 중이면 code 'busy' 오류. 예전에는 모델을 내리는 몇 초 사이에 시작한 대화가 옛 엔진을 다시 띄울 수 있었다.
async function exclusive(fn) {
  const { turn, done } = enqueue();
  try {
    await turn;
    if (holds.size > 0 || (cur && !cur.exited && cur.leases > 0)) throw Object.assign(new Error('모델을 쓰는 중입니다.'), { code: 'busy' });
    clearTimeout(idleTimer);
    if (cur) await stop(cur);
    return await fn();
  } finally {
    done();
  }
}

// 에이전트 실행처럼 여러 번 요청하는 동안 모델이 내려가거나 바뀌지 않게 붙잡는다
function hold(name) {
  holds.set(name, (holds.get(name) || 0) + 1);
  if (cur && cur.name === name) clearTimeout(idleTimer);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (holds.get(name) || 1) - 1;
    if (n > 0) holds.set(name, n);
    else holds.delete(name);
    notify();
    armIdle();
  };
}

function loaded() {
  if (!cur || cur.exited) return [];
  const total = cur.memGpu + cur.memHost;
  // 일부가 CPU 로 넘어갔는가: GPU 에 못 올린 층이 있거나, 층의 일부(MoE 전문가 가중치)를 CPU 에 둔 경우.
  // 메모리 비율로는 알 수 없다 — 전부 GPU 에 올라가도 임베딩 표는 RAM 에 남는다(Gemma4 E4B 는 그게 3.6GB 다).
  const g = cur.gpuLayers;
  const cpuLayers = g && g.total ? Math.max(0, g.total - (g.gpu || 0)) + (g.overflow || 0) : 0;
  return [
    {
      name: cur.name,
      state: cur.state === 'ready' ? 'loaded' : 'loading',
      size: total || cur.fileSize,
      sizeVram: cur.memGpu,
      sizeHost: cur.memHost,
      contextLength: cur.ctx,
      expiresAt: cur.expiresAt ? new Date(cur.expiresAt).toISOString() : null,
      gpuLayers: g && g.total ? { gpu: g.gpu || 0, total: g.total, cpu: cpuLayers } : null,
      partial: cpuLayers > 0,
      busy: cur.leases > 0,
    },
  ];
}

async function unload(name) {
  if (!cur || cur.name !== name) return true;
  if (cur.leases > 0) throw new Error('응답을 만드는 중에는 모델을 내릴 수 없습니다. 먼저 생성을 중지하세요.');
  await stop(cur);
  return true;
}

// 앱 종료 때: 바로 끝낸다
async function shutdown() {
  clearTimeout(idleTimer);
  const s = cur;
  if (s && !s.exited) {
    // 끝나기를 기다리는 동안 이 서버를 새 요청에 내주지 않는다
    s.state = 'stopping';
    s.killed = true;
    killTree(s.proc.pid, true);
    await Promise.race([s.exitPromise, new Promise((r) => setTimeout(r, 3000))]);
  }
  // 기다리는 사이에 새로 올라간 서버가 있으면 그 기록은 지우지 않는다(지우면 그 엔진이 관리 밖에서 계속 돈다)
  if (cur === s) cur = null;
}

function pids() {
  return cur && !cur.exited && cur.proc.pid ? [cur.proc.pid] : [];
}
const logTail = (n = 40) => (cur ? cur.log.slice(-n) : []);

module.exports = { configure, acquire, hold, loaded, unload, shutdown, exclusive, inUse, sweepOrphans, pids, logTail, pickCtx, chooseDevices, explainExit, cfg, killTree };

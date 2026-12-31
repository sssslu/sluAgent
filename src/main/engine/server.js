// llama-server 프로세스 관리: 올리기, 준비 대기, 바꾸기, 유휴 시 내리기, 종료 정리.
//   - 모델마다 프로세스 하나, 한 번에 한 모델만 올린다. 앱의 직접 자식으로 띄운다.
//   - 127.0.0.1 의 빈 포트에 띄우고, 실행마다 새 난수 키를 환경 변수로 넘긴다(다른 프로그램이 못 쓰게).
//   - 끝내기와 비정상 종료 뒤의 정리는 ../processes.js.
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const paths = require('./paths');
const runtime = require('./runtime');
const store = require('./store');
const hardware = require('../hardware');
const Fit = require('../../shared/fit');
const { abortError } = require('../abort');
const { freePort, killTree, stillThere, pidLog } = require('../processes');

const POLL_MS = 250;
const LOAD_TIMEOUT_MS = 10 * 60 * 1000;
const LOG_LINES = 600;
const LOG_FILE_MAX = 32 * 1024 * 1024; // 로그 파일은 여기까지만 적는다(모델을 며칠씩 올려 두면 끝없이 커진다)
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
let last = null; // 마지막으로 끝난 서버(로그를 볼 때 쓴다)
let queue = Promise.resolve(); // 올리기·바꾸기는 한 번에 하나씩
let active = 0; // 차례를 기다리거나 모델을 올리는 중인 요청 수
let idleTimer = null;
const holds = new Map(); // 모델 이름 → 붙잡은 수(에이전트 실행 중)
const queued = new Map(); // 모델 이름 → 붙잡은 채 차례를 기다리는 요청 수(지금은 모델을 쓰지 않는다)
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
//   레이어마다 하는 일이 다른 모델(meta.mixed — gguf.js)은 실제로 쌓이는 몫과 엔진이 정말 쓸 수 있는 VRAM 으로 다시 셈해서, 더 길게
//   잡을 수 있으면 그렇게 한다. 0.3GiB 는 남긴다: 계산 버퍼가 모델마다 다르고, 넘치면 레이어가 CPU 로 밀려 답이 느려진다.
const SPILL_CTX = 16384;
function pickMixed(mixed, fileSize, max) {
  const bytes = KV_BYTES[cfg.kvType] || 2;
  const ram = cfg.ramBytes || os.totalmem();
  const point = mixed.state + bytes * mixed.sliding * mixed.window; // 되돌아갈 자리 하나(아래의 checkpoints)
  const room =
    cfg.vramBytes > 0
      ? Fit.usableVram(cfg.vramBytes) - (fileSize - mixed.inRam) - mixed.state - 300 * 1024 * 1024
      : Fit.usableRam(ram) - fileSize - 700 * 1024 * 1024 - mixed.state - point * (checkpoints(ram) || 32);
  return CTX_TIERS.find((c) => c <= max && bytes * (mixed.full * c + mixed.sliding * Math.min(c, mixed.window)) <= room) || 0;
}
// 엔진은 대화를 되돌릴 때 쓰려고 지나온 자리마다 상태를 RAM 에 떠 둔다(기본 32개). 섞어 쓰는 27B 모델은 하나가 150MB 라 긴 대화에서
// 4.7GB 까지 늘어난다: RAM 이 적은 PC 에서는 덜 떠 두게 한다. 8개보다 줄이면 앞을 고쳤을 때 대화를 처음부터 다시 읽는다. 0 = 엔진 기본값
const checkpoints = (ram) => (ram <= 20 * Fit.GiB ? 8 : ram <= 40 * Fit.GiB ? 16 : 0);
function pickCtx(meta, fileSize, numCtx) {
  const max = (meta && meta.contextLength) || 131072;
  if (numCtx > 0) return { ctx: Math.min(numCtx, max), auto: false, explicit: true };
  if (cfg.defaultCtx > 0) return { ctx: Math.min(cfg.defaultCtx, max), auto: false };
  const perToken = ((meta && meta.kvElemsPerToken) || 0) * (KV_BYTES[cfg.kvType] || 2);
  const ram = Fit.usableRam(cfg.ramBytes || os.totalmem());
  const room = cfg.vramBytes > 0 ? cfg.vramBytes * 0.9 : ram;
  const budget = room - fileSize - 700 * 1024 * 1024;
  const plain = CTX_TIERS.find((c) => c <= max && perToken * c <= budget) || 0;
  const mixed = meta && meta.mixed ? pickMixed(meta.mixed, fileSize, max) : 0;
  const spill = !plain && cfg.vramBytes > 0 && SPILL_CTX <= max && perToken * SPILL_CTX <= budget + ram;
  if (Math.max(plain, mixed) >= (spill ? SPILL_CTX : 1)) return { ctx: Math.max(plain, mixed), auto: true };
  if (spill) return { ctx: SPILL_CTX, auto: true, spill: true };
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
// Windows 가 메모리가 바닥나 프로세스를 끝냈거나 띄우지 못했다(로그 한 줄 없이 끝난다): STATUS_NO_MEMORY · INSUFFICIENT_RESOURCES · COMMITMENT_LIMIT
const NO_MEMORY = new Set([0xc0000017, 0xc000009a, 0xc000012d]);
function explainExit(log, code) {
  const tail = log.slice(-40).join('\n');
  if (/mismatch between text model|wrong mmproj|failed to load multimodal model|failed to load mmproj/i.test(tail) && !/out of memory|failed to allocate|unable to allocate|bad_alloc/i.test(tail)) {
    return { kind: 'vision', message: '그림을 읽는 추가 파일이 이 모델이나 엔진 버전과 맞지 않아 올리지 못했습니다. 그림을 뺀 새 대화는 그대로 쓸 수 있습니다.' };
  }
  const arch = /unknown (?:model )?architecture:?\s*'?([\w.-]+)'?/i.exec(tail);
  if (arch) return { kind: 'arch', message: `이 엔진 버전(${runtime.tag})이 지원하지 않는 모델 형식입니다 (아키텍처: ${arch[1]}). 엔진을 새 버전으로 올려야 합니다.` };
  if (/couldn't bind HTTP server socket/i.test(tail)) return { kind: 'port', message: '엔진이 포트를 열지 못했습니다.' };
  if (NO_MEMORY.has(code >>> 0)) return { kind: 'oom', ram: true, message: 'PC의 메모리(RAM)가 바닥나 Windows가 엔진을 끝냈습니다. 다른 프로그램을 닫거나 더 작은 모델을 쓰세요.' };
  if (/out of memory|failed to allocate|unable to allocate|bad_alloc|not enough memory|insufficient memory/i.test(tail)) {
    return { kind: 'oom', message: '메모리가 부족해 모델을 올리지 못했습니다. 컨텍스트 길이를 줄이거나 GPU 를 쓰는 다른 프로그램을 닫아 보세요.' };
  }
  if (/failed to read key-value pairs|invalid magic|not within the file bounds|corrupted or incomplete|failed to read tensor/i.test(tail)) {
    return { kind: 'corrupt', message: '모델 파일이 손상되었거나 다 받지 못한 파일입니다. 제거한 뒤 다시 설치하세요.' };
  }
  // 엔진이 남긴 가장 구체적인 오류 줄을 그대로 보여 준다
  const detail = (/error loading model:\s*(.+)/i.exec(tail) || [])[1];
  const last = detail || (log.filter((l) => / E |error/i.test(l)).slice(-1)[0] || log.slice(-1)[0] || '').replace(/^[\d.]+\s+\w\s+/, '');
  return { kind: 'other', message: '모델을 올리지 못했습니다: ' + (last.slice(0, 300) || `엔진이 까닭을 남기지 않고 끝났습니다 (코드 ${code >>> 0 > 0xffff ? '0x' + (code >>> 0).toString(16) : code}).`) };
}

// 띄운 엔진의 기록(비정상 종료하면 다음 실행 때 정리한다)
const running = pidLog({ file: () => path.join(paths.engineDir(), 'running.json'), pids: () => pids() });

// ---------- 올리기 · 내리기 ----------
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// 엔진이 따로 띄운 프로세스가 정말 사라질(쥐고 있던 메모리를 다 돌려줄) 때까지 기다린다. 버티면 끝낸다.
// 수십 GB 를 쥔 채 남아 있으면 다음 모델이 그만큼 모자란 줄 알고 SSD 에서 읽거나 아예 올라가지 못한다
async function gone(s, until) {
  const kids = s.kids();
  for (let i = 0; Date.now() < until; i++) {
    const left = await stillThere(kids);
    if (!left.length) return;
    if (i % 10 === 0) for (const k of left) await killTree(k.pid);
    await pause(100);
  }
}

// 내리기. 끝나면(메모리까지 돌려주면) 풀린다. 부르는 쪽은 올라가 있는 것이 없어도(s 가 null) 기다려야 한다:
// 엔진의 껍데기(Strata 의 서버)가 본체보다 먼저 끝나면, cur 는 비었는데 메모리는 아직 차 있다
let ending = Promise.resolve();
function stop(s) {
  if (s && s.state !== 'stopped' && !s.ending) {
    const after = () => {
      if (!s.exited) s.ending = null; // 끝내지 못했다: 다음에 내릴 때 다시 해 본다
    };
    ending = s.ending = end(s).then(after, after); // 오류로 끝나도 기다리던 쪽은 풀어 준다
  }
  return (s && s.ending) || ending;
}
// 따로 띄우는 프로세스가 없는 엔진은 바로 끝낸다. taskkill 은 띄우는 데만 0.3초쯤 걸린다(바쁜 PC 에서는 1초 넘게).
// 1초 안에 끝나지 않으면 부르는 쪽이 taskkill 로 다시 한다
async function swift(s) {
  if (!s.single || s.exited || !s.proc.kill()) return;
  await Promise.race([s.exitPromise, pause(1000)]);
}
async function end(s) {
  const ready = s.state === 'ready' && !s.exited && !s.retired;
  s.state = 'stopping';
  s.killed = true; // 일부러 끝낸 것이다(올리다 실패한 것과 구별한다)
  const until = Date.now() + s.stopMs;
  // 다 올라간 서버에 입력을 이어 두었으면(Strata) 그것만 끊는다: 서버가 본체를 끝내고, 본체가 정말 사라진 뒤에 스스로 끝난다.
  // 올리는 중이거나, 멈춘 질문의 그림을 아직 읽고 있으면(그동안은 끝내라는 말도 듣지 않는다) 바로 끝낸다
  if (ready && s.proc.stdin && /"busy":\s*false/.test((await get(s.port, s.key, '/status', { timeout: 1500 })).text)) {
    s.proc.stdin.end();
    await Promise.race([s.exitPromise, pause(s.stopMs * 0.7)]);
  }
  await swift(s);
  // taskkill 을 쓸 수 없으면(막혀 있거나 메모리가 바닥남) 직접 끝낸다. Strata 의 본체는 서버가 끝나면 Windows 가 함께 끝낸다
  if (!s.exited && !(await killTree(s.proc.pid))) s.proc.kill();
  await Promise.race([s.exitPromise, pause(Math.max(1000, until - Date.now()))]);
  await gone(s, until);
}

const unloaded = () => Object.assign(new Error('모델을 올리는 중에 내렸습니다.'), { kind: 'unloaded' });

// 엔진 프로세스를 띄워 지금 서버(cur)로 삼고, 로그와 종료를 맡는다. 준비됐는지는 awaitReady 로 기다린다.
//   { name, m(모델), ctx, exe, args, cwd, env, port, key, vision }
//   shown:   로그 첫머리에 적을 명령(없으면 exe 와 args)
//   onLine(s, line): 올리는 동안 로그가 한 줄 들어올 때마다
//   explain(log, 종료 코드): 스스로 끝났을 때 까닭을 찾는다 → { kind, message }
//   kids():  엔진이 따로 띄운 프로세스들 [{ pid, exe }](엔진 본체가 손자 프로세스일 때). stopMs: 끝내고 나서 사라지기를 기다리는 시간
//   stdin:   'pipe' 면 입력을 이어 둔다(이 앱이 사라지거나 입력을 끊으면 엔진이 알아채고 스스로 끝난다)
//   single:  따로 띄우는 프로세스가 없는 엔진(바로 끝내도 된다)
//   more:    서버 기록에 더할 것(api · tail 등)
function hatch({ name, m, ctx, exe, args, cwd, env, port, key, vision = false, single = false, shown, onLine, explain = explainExit, kids = () => [], stopMs = 5000, stdin = 'ignore', more }) {
  const logFile = path.join(paths.ensure(paths.logsDir()), 'server-last.log');
  let logStream = null;
  try {
    logStream = fs.createWriteStream(logFile, { flags: 'w' });
    logStream.on('error', () => {});
    logStream.write(`# ${new Date().toISOString()} ${name}\n# ${shown || path.basename(exe) + ' ' + args.join(' ')}\n`);
  } catch {}
  const proc = spawn(exe, args, { cwd, env, windowsHide: true, stdio: [stdin, 'pipe', 'pipe'] });
  if (proc.stdin) proc.stdin.on('error', () => {});
  // launchCtx: 엔진에 넘긴 컨텍스트 길이, askedCtx: 요청이 바란 길이(메모리가 모자라 낮춰 올렸으면 launchCtx 보다 크다)
  const s = { name, file: m.file, fileSize: m.size, proc, port, key, ctx, launchCtx: ctx, askedCtx: ctx, state: 'loading', exited: false, killed: false, log: [], leases: 0, expiresAt: 0, memGpu: 0, memHost: 0, gpuLayers: null, toolsSupported: null, vision, single, explain, kids, stopMs, ...more };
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
      if (s.state === 'loading' && onLine) onLine(s, l);
    }
    if (s.log.length > LOG_LINES) s.log.splice(0, s.log.length - LOG_LINES);
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  s.exitPromise = new Promise((resolve) => {
    const onExit = (code) => {
      if (s.exited) return;
      s.exited = true;
      s.code = code;
      last = s;
      s.state = 'stopped';
      if (proc.pid) running.forget(proc.pid);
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
    // 띄우지 못했을 때만 끝난 것이다. 끝내기(kill)를 Windows 가 막아도 이리로 온다: 그때는 아직 돌고 있다
    proc.on('error', (e) => {
      s.log.push('spawn error: ' + e.message);
      if (!proc.pid) onExit(-1);
    });
  });
  if (proc.pid) running.record(proc.pid, exe);
  cur = s;
  notify();
  return s;
}

// 준비될 때까지 /health 를 본다. 스스로 끝났으면 그 까닭(kind)으로, 그만두라고 하면(signal) 끝내고 나서 오류를 낸다
//   limitMs: 이만큼 지나도 준비되지 않으면 그만둔다, say(초): 기다리는 동안 보일 말, ready(s): 준비됐는지 보는 다른 방법
async function awaitReady(s, { signal, onStatus }, { limitMs = LOAD_TIMEOUT_MS, say = (sec) => (sec < 3 ? '모델을 올리는 중…' : `모델을 올리는 중… (${sec}초)`), ready = async () => (await get(s.port, null, '/health', { timeout: 2000 })).status === 200 } = {}) {
  const t0 = Date.now();
  let lastTold = 0;
  for (;;) {
    if (signal && signal.aborted) {
      await stop(s);
      throw abortError();
    }
    if (s.exited) {
      // 올리는 중에 사용자가 내렸다(내리기 · 모델 제거). 예전에는 이것도 "모델을 올리지 못했습니다: (로그의 아무 줄)"로 알렸다
      if (s.killed) throw unloaded();
      const why = s.explain(s.log, s.code);
      const e = new Error(why.message);
      e.kind = why.kind;
      e.ram = !!why.ram;
      throw e;
    }
    if (Date.now() - t0 > limitMs) {
      await stop(s);
      throw new Error('모델을 올리는 데 너무 오래 걸려 중단했습니다.');
    }
    if (await ready(s)) break;
    const sec = Math.floor((Date.now() - t0) / 1000);
    if (onStatus && sec !== lastTold) {
      lastTold = sec;
      onStatus(say(sec));
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  s.loadMs = Date.now() - t0;
}

// 실제 컨텍스트와 템플릿 기능(엔진의 /props)
async function readProps(s) {
  try {
    const props = JSON.parse((await get(s.port, s.key, '/props')).text);
    const n = props.default_generation_settings && props.default_generation_settings.n_ctx;
    if (n > 0) s.ctx = n;
    const caps = props.chat_template_caps || {};
    s.toolsSupported = caps.supports_tools === undefined ? null : !!(caps.supports_tools || caps.supports_tool_calls);
    s.sees = props.modalities ? !!props.modalities.vision : s.vision; // 엔진이 그림을 받는다고 하는가
  } catch {}
}

function markReady(s) {
  // 묻는 사이(길면 몇 초)에 내렸으면 준비된 것으로 치지 않는다
  if (s.killed || s.exited) throw unloaded();
  s.state = 'ready';
  notify();
  return s;
}

// ---------- llama.cpp ----------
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
  const keep = checkpoints(cfg.ramBytes || os.totalmem());
  if (keep) args.push('-ctxcp', String(keep));
  // 그림을 읽는 파일. 메모리를 1GB 쯤 더 쓰므로 그림이 있는 대화에서만 올린다. 엔진이 이 몫까지 넣어 GPU 에 올릴 양을 정한다
  if (run.visionFile) args.push('--mmproj', path.relative(path.dirname(m.file), run.visionFile) || run.visionFile);
  args.push(...cfg.extraArgs);
  // 작업 폴더를 모델 폴더로 두고 파일 이름만 넘긴다(인자에 한글 경로가 들어가지 않게)
  const s = hatch({ name, m, ctx, exe, args: [...cfg.preArgs, ...args], cwd: path.dirname(m.file), env: cleanEnv(key), port, key, vision: !!run.visionFile, single: true, shown: `${path.basename(exe)} ${args.join(' ')}`, onLine: readPlacement });
  await awaitReady(s, opts);
  await readProps(s);
  // 메모리 사용량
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
  return markReady(s);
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
        // 그래픽카드에 여유를 더 두면 그만큼 RAM 으로 간다: RAM 이 바닥난 것이면 바로 컨텍스트를 줄인다
        if (run.gpu && !widened && !e.ram) {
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

// 모델을 올리는 방법은 엔진마다 다르다. 차례 · 붙잡기 · 유휴 · 종료는 여기서 함께 한다(한 번에 한 모델만 올린다).
//   pick(m, opts) → { ctx, explicit }: 이 요청에 필요한 컨텍스트 길이
//   start(name, m, pick, opts) → 준비된 서버(hatch 로 띄우고 markReady 로 끝낸다)
const drivers = {
  llama: { pick: (m, opts) => pickCtx(m.meta, m.size + (opts.vision ? ((m.vision && m.vision.size) || 0) * 1.5 : 0), opts.numCtx), start },
};
let find = (name) => store.get(name); // 이름 → 모델. engine 이 있으면 그 엔진으로 올린다
function use(kind, driver, resolver) {
  drivers[kind] = driver;
  if (resolver) find = resolver;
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
    family: s.family || '', // Strata: 모델 계열(strata/chat.js)
    place: s.place || null,
    eyes: s.eyes || '', // Strata: 그림을 어디에서 읽는가('gpu' | 'cpu')
    api: s.api,
    // 답하던 중에 스스로 끝났으면 그 까닭, 아니면 null
    died: () => Promise.race([s.exitPromise, new Promise((r) => setTimeout(r, 2500))]).then(() => (s.exited && !s.killed ? s.explain(s.log, s.code) : null)),
    // 이 서버를 더 쓰지 않는다: 다음 요청은 새로 올린다(엔진 본체가 멈췄는데 껍데기만 남은 때) → 그렇게 알린 것이 처음인가
    retire: () => !s.retired && (s.retired = true),
    dropped: () => s.killed, // 이 앱이 내린 것인가(사용자가 [내리기]를 누름 등)
    alone: () => s.leases === 1, // 지금 이 서버를 쓰는 요청이 나뿐인가
    release() {
      if (released) return;
      released = true;
      s.leases--;
      notify();
      armIdle();
    },
  };
}

// 지금 올라가 있는 서버를 이 요청이 그대로 쓸 수 있는가
//   vision: 그림이 든 요청. 그림을 읽는 파일 없이 올린 것이면 다시 올려야 한다(반대로 글만 든 요청은 어느 쪽이든 된다)
//   onCpu:  그림을 CPU 로 읽어야 하는 요청(그래픽카드로 읽다가 실패했다 — Strata)
function usable(name, pick, { vision, onCpu }) {
  if (!cur || cur.state !== 'ready' || cur.exited || cur.retired || cur.name !== name) return false;
  if (vision && (!cur.vision || (onCpu && cur.eyes === 'gpu'))) return false;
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

const bump = (map, name, by) => {
  const n = (map.get(name) || 0) + by;
  if (n > 0) map.set(name, n);
  else map.delete(name);
};

// 이 모델을 붙잡고 실제로 쓰고 있는 쪽이 있는가. 붙잡은 채 내 뒤에 줄 서 있는 요청은 세지 않는다 —
// 세면 나는 그 요청이 놓기를, 그 요청은 내 차례가 끝나기를 기다려 둘 다 영영 멈춘다
// (A 가 답하는 동안 B 에게 묻고, 이어서 A 에게 그림을 붙여 물으면 그랬다).
const heldBusy = (name) => (holds.get(name) || 0) > (queued.get(name) || 0);

// 요청 하나가 쓸 서버를 얻는다. 필요하면 올리거나, 다른 모델을 내리고 바꾼다.
//   opts: { numCtx, vision(그림이 들었는가), onCpu(usable), onStatus(text), signal, held(이 요청을 위해 hold 로 붙잡아 두었는가) }
async function acquire(name, opts = {}) {
  const m = await find(name);
  const { pick: pickFor, start: begin } = drivers[m.engine || 'llama'];
  if (opts.vision && !m.visionFile) throw Object.assign(new Error('이 모델이 그림을 보려면 추가 파일이 필요합니다. 입력창 위의 [받기]를 눌러 주세요.'), { code: 'no-vision' });
  let pick = pickFor(m, opts);
  // 그림을 읽는 파일까지 올리면 컨텍스트가 한 단계 짧아질 수 있다. 글만 묻는 요청은 그것도 그대로 쓴다 — 예전에는 그림이 든 대화와 글뿐인
  // 대화를 오갈 때마다 모델을 내리고 다시 올렸다. 자리가 모자라면 그때 제 길이로 다시 올린다(short — engine/index.js).
  // roomy: 넉넉한 자리가 필요한 요청(생각하는 모델 — 자리에 맞춰 생각을 줄이므로, 짧은 것을 쓰면 말없이 덜 생각하고 답한다)
  const ready = () => {
    if (usable(name, pick, opts)) return leaseOf(cur, 0);
    if (opts.vision || opts.roomy || pick.explicit || !m.visionFile || !(cur && cur.vision) || !usable(name, pickFor(m, { ...opts, vision: true }), opts)) return null;
    return { ...leaseOf(cur, 0), short: true };
  };
  const now = ready();
  if (now) return now;

  if (active > 0 && opts.onStatus) opts.onStatus('앞선 요청이 모델을 올리는 중이라 기다립니다…');
  const { turn, done } = enqueue();
  active++;
  try {
    if (opts.held) {
      bump(queued, name, 1);
      notify();
    }
    try {
      await waitTurn(turn, opts.signal);
    } finally {
      if (opts.held) bump(queued, name, -1);
    }
    if (opts.signal && opts.signal.aborted) throw abortError();
    pick = pickFor(m, opts); // 기다리는 사이에 설정이나 엔진 종류가 바뀌었을 수 있다
    const then = ready();
    if (then) return then;
    // 지금 올라가 있는 것을 쓰는 요청이 끝나기를 기다린다. 다른 모델이면 그 모델을 붙잡은 에이전트 실행도 기다린다.
    while (cur && !cur.exited && (cur.leases > 0 || (cur.name !== name && heldBusy(cur.name)))) {
      const change = cur.retired || (opts.onCpu && cur.eyes === 'gpu') ? '모델을 새로 올립니다' : opts.vision && !cur.vision ? '그림을 볼 수 있게 다시 올립니다' : '더 큰 컨텍스트로 다시 올립니다';
      if (opts.onStatus) opts.onStatus(cur.name === name ? `진행 중인 응답이 끝나면 ${change}…` : `다른 대화(${cur.name})가 끝나기를 기다리는 중…`);
      await waitChange(opts.signal);
    }
    const again = !!cur && !cur.exited && cur.name === name && opts.vision && !cur.vision;
    if (cur && opts.onStatus) opts.onStatus('쓰던 모델을 내리는 중…');
    await waitTurn(stop(cur), opts.signal); // 중지하면 바로 그만둔다. 다음 요청은 그래도 다 내려갈 때까지 기다린다
    if (opts.onStatus) opts.onStatus(again ? '그림을 볼 수 있게 모델을 다시 올리는 중…' : '모델을 올리는 중…');
    const t0 = Date.now();
    const s = await begin(name, m, pick, opts);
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
    await stop(cur);
    return await fn();
  } finally {
    done();
  }
}

// 에이전트 실행처럼 여러 번 요청하는 동안 모델이 내려가거나 바뀌지 않게 붙잡는다
function hold(name) {
  bump(holds, name, 1);
  if (cur && cur.name === name) clearTimeout(idleTimer);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    bump(holds, name, -1);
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
      state: { ready: 'loaded', stopping: 'stopping' }[cur.state] || 'loading',
      size: total || cur.fileSize,
      sizeVram: cur.memGpu,
      sizeHost: cur.memHost,
      contextLength: cur.ctx,
      expiresAt: cur.expiresAt ? new Date(cur.expiresAt).toISOString() : null,
      gpuLayers: g && g.total ? { gpu: g.gpu || 0, total: g.total, cpu: cpuLayers } : null,
      partial: cpuLayers > 0,
      place: cur.place || null, // Strata: { gpu, ram, ssd } 바이트
      busy: cur.leases > 0,
    },
  ];
}

const released = () => ending; // 내리는 중이던 것이 메모리를 다 돌려줬다
async function unload(name) {
  if (!cur || cur.name !== name) return released().then(() => true);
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
    await swift(s);
    if (!s.exited) killTree(s.proc.pid, true);
    await Promise.race([s.exitPromise, new Promise((r) => setTimeout(r, 3000))]);
    await gone(s, Date.now() + 5000);
  }
  // 기다리는 사이에 새로 올라간 서버가 있으면 그 기록은 지우지 않는다(지우면 그 엔진이 관리 밖에서 계속 돈다)
  if (cur === s) cur = null;
}

function pids() {
  return cur && !cur.exited && cur.proc.pid ? [cur.proc.pid, ...cur.kids().map((k) => k.pid)] : [];
}
// tail: 엔진 본체가 로그를 따로 적으면(Strata) 그 끝부분도 붙인다
function logTail(n = 40) {
  const s = cur || last;
  return s ? [...s.log, ...(s.tail ? s.tail().split(/\r?\n/) : [])].slice(-n) : [];
}

module.exports = { use, hatch, awaitReady, readProps, markReady, get, configure, acquire, hold, loaded, unload, released, shutdown, exclusive, inUse, sweepOrphans: running.sweep, pids, logTail, pickCtx, chooseDevices, explainExit, cfg };

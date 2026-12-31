// 미디어 엔진 서버 프로세스: 띄우기, 준비 대기, 끝내기, 비정상 종료로 남은 것 정리.
//   - 앱의 직접 자식으로 띄우고, 종료는 PID 로만 한다(이름으로 죽이지 않는다).
//   - 끝내기와 비정상 종료 뒤의 정리는 대화 엔진과 같은 코드(../processes.js)를 쓴다.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const paths = require('./paths');
const { abortError } = require('../abort');
const { freePort, killTree, pidLog } = require('../processes');

const LOG_LINES = 400;
const LOG_FILE_MAX = 16 * 1024 * 1024;
const live = new Set(); // 지금 떠 있는 서버들

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 쉬면 엔진을 끈다: 일이 끝날 때마다 arm(), 시작할 때 off(). 쓰는 중이면 끄지 않고, seconds 가 0 이면(내리지 않음) 두고 본다
//   모델은 엔진이 스스로 내리지만, 프로세스가 떠 있으면 그래픽카드 메모리를 조금 쥐고 있다
function idler({ busy, seconds, stop }) {
  let timer = null;
  const off = () => clearTimeout(timer);
  const arm = () => {
    off();
    if (busy() || !(seconds() > 0)) return;
    timer = setTimeout(() => busy() || stop(), seconds() * 1000);
    timer.unref();
  };
  return { arm, off };
}

// 물려받은 환경에서 엔진 동작을 바꿀 만한 것은 뺀다
function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(SD_|AUDIOCPP_|GGML_|LLAMA_|ELECTRON_RUN_AS_NODE$)/i.test(k)) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

const pids = () => [...live].filter((s) => !s.exited && s.pid).map((s) => s.pid);
// 띄운 엔진의 기록(비정상 종료하면 다음 실행 때 정리한다)
const running = pidLog({ file: () => path.join(paths.root(), 'running.json'), pids });

// ---------- 띄우기 ----------
// opts: { id, exe, preArgs, args, cwd, env, logName, ready(s) → 참이면 준비됨, explain(log) → 오류 문구, signal, timeoutMs }
// → s: { id, pid, proc, log[], exited, exitCode, killed, exitPromise, stop() }
async function start(opts) {
  const { id, exe, preArgs = [], args = [], cwd, env, logName = id, ready, explain, signal, timeoutMs = 60000 } = opts;
  if (signal && signal.aborted) throw abortError();
  let logStream = null;
  let logBytes = 0;
  try {
    logStream = fs.createWriteStream(path.join(paths.ensure(paths.logsDir()), `${logName}-last.log`), { flags: 'w' });
    logStream.on('error', () => {});
    logStream.write(`# ${new Date().toISOString()} ${path.basename(exe)} ${args.join(' ')}\n`);
  } catch {}
  const proc = spawn(exe, [...preArgs, ...args], { cwd: cwd || path.dirname(exe), env: cleanEnv(env), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const s = { id, exe, proc, pid: proc.pid || 0, log: [], exited: false, exitCode: null, killed: false, startedAt: Date.now() };
  let partial = '';
  const onData = (d) => {
    if (logStream && logBytes <= LOG_FILE_MAX) {
      logBytes += d.length;
      logStream.write(d);
    }
    // 진행 막대는 줄을 바꾸지 않고 덮어쓴다(\r, ESC[K) — 마지막 상태만 남긴다
    partial += d.toString('utf8').replace(/\x1b\[K/g, '\n');
    const lines = partial.split(/\r?\n|\r/);
    partial = lines.pop();
    for (const l of lines) if (l.trim()) s.log.push(l);
    if (s.log.length > LOG_LINES) s.log.splice(0, s.log.length - LOG_LINES);
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  s.exitPromise = new Promise((resolve) => {
    const onExit = (code) => {
      if (s.exited) return;
      s.exited = true;
      s.exitCode = code;
      live.delete(s);
      if (s.pid) running.forget(s.pid);
      if (logStream) logStream.end(`\n# 종료 (코드 ${code})\n`);
      if (s.onExit) {
        try {
          s.onExit(s);
        } catch {}
      }
      resolve();
    };
    proc.on('close', onExit);
    proc.on('exit', (code) => setTimeout(() => onExit(code), 1500));
    // 띄우지 못했을 때만 끝난 것이다(끝내기를 Windows 가 막아도 이리로 온다)
    proc.on('error', (e) => {
      s.log.push('spawn error: ' + e.message);
      if (!proc.pid) onExit(-1);
    });
  });
  // 따로 띄우는 프로세스가 없는 엔진들이라 바로 끝낸다. 예전에는 taskkill 에만 기대서, 메모리가 바닥나 그것을 띄우지 못하면 엔진이 그래픽카드
  // 메모리를 쥔 채 남았다(띄우는 데만 0.3초, 바쁜 PC 에서는 몇 초가 걸리기도 한다). 1초 안에 끝나지 않을 때만 taskkill 을 쓴다
  s.stop = async () => {
    s.killed = true;
    if (s.exited) return;
    if (proc.kill()) await Promise.race([s.exitPromise, sleep(1000)]);
    if (!s.exited && s.pid) await killTree(s.pid);
    await Promise.race([s.exitPromise, sleep(5000)]);
  };
  if (s.pid) running.record(s.pid, exe);
  live.add(s);

  const t0 = Date.now();
  for (;;) {
    if (signal && signal.aborted) {
      await s.stop();
      throw abortError();
    }
    if (s.exited) {
      const why = (explain && explain(s.log)) || '엔진이 시작하자마자 끝났습니다: ' + (s.log.filter((l) => /error|fail|\[E\]/i.test(l)).slice(-1)[0] || s.log.slice(-1)[0] || `종료 코드 ${s.exitCode}`).slice(0, 300);
      throw new Error(why);
    }
    if (Date.now() - t0 > timeoutMs) {
      await s.stop();
      throw new Error('엔진이 준비되지 않아 중단했습니다.');
    }
    let ok = false;
    try {
      ok = !ready || (await ready(s));
    } catch {}
    if (ok) return s;
    await sleep(150);
  }
}

async function stopAll() {
  await Promise.all([...live].map((s) => s.stop().catch(() => {})));
}

// 앱이 끝나는 순간(정리할 시간이 없을 때)에 쓴다
function killAllSync() {
  for (const s of live) {
    if (!s.exited && s.pid && !s.proc.kill()) killTree(s.pid, true);
  }
}

module.exports = { idler, start, stopAll, killAllSync, sweepOrphans: running.sweep, pids, freePort, sleep };

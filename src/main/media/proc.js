// 미디어 엔진 서버 프로세스: 띄우기, 준비 대기, 끝내기, 비정상 종료로 남은 것 정리.
//   - 앱의 직접 자식으로 띄우고, 종료는 PID 로만 한다(이름으로 죽이지 않는다).
//   - 띄운 프로세스의 PID 와 실행 파일 경로를 적어 두었다가, 다음 실행 때 둘 다 맞는 것만 정리한다(대화 엔진과 같은 규칙).
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const net = require('net');
const paths = require('./paths');
const { killTree } = require('../engine/server');
const { writeFileAtomicSync } = require('../atomic');
const { POWERSHELL } = require('../sysbin');

const LOG_LINES = 400;
const LOG_FILE_MAX = 16 * 1024 * 1024;
const PID_KEEP_MS = 30 * 24 * 3600 * 1000;
const live = new Set(); // 지금 떠 있는 서버들

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const abortError = () => Object.assign(new Error('중지됨'), { name: 'AbortError' });

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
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

// ---------- 남은 프로세스 기록 ----------
const pidFile = () => path.join(paths.root(), 'running.json');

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
    paths.ensure(paths.root());
    writeFileAtomicSync(pidFile(), JSON.stringify(list));
  } catch {}
}

const recordPid = (pid, exe) => writePids([...readPids().filter((p) => p.pid !== pid), { pid, exe, startedAt: Date.now() }]);
const forgetPid = (pid) => writePids(readPids().filter((p) => p.pid !== pid));
const samePath = (a, b) => path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();
const pids = () => [...live].filter((s) => !s.exited && s.pid).map((s) => s.pid);

// 지난 실행이 남긴 엔진을 정리한다. PID 와 실행 파일 경로가 모두 맞을 때만 끝낸다 → 끝낸 PID 들
async function sweepOrphans() {
  const list = readPids();
  if (!list.length) return [];
  const mine = new Set(pids());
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
      .replace(/^﻿/, '')
      .split(/\r?\n/)
      .map((l) => l.trim());
    // 끝 표시가 없으면 끝까지 답하지 못한 것이다 — 아무것도 단정하지 않는다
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
  const tooOld = Date.now() - PID_KEEP_MS;
  writePids(readPids().filter((p) => !drop.has(keyOf(p)) && !(p.startedAt < tooOld)));
  return killed;
}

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
      if (s.pid) forgetPid(s.pid);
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
    proc.on('error', (e) => {
      s.log.push('spawn error: ' + e.message);
      onExit(-1);
    });
  });
  s.stop = async () => {
    s.killed = true;
    if (s.exited) return;
    if (s.pid) await killTree(s.pid);
    await Promise.race([s.exitPromise, sleep(5000)]);
  };
  if (s.pid) recordPid(s.pid, exe);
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
    if (!s.exited && s.pid) killTree(s.pid, true);
  }
}

module.exports = { start, stopAll, killAllSync, sweepOrphans, pids, freePort, sleep, abortError };

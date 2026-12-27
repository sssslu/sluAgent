// 앱이 띄운 엔진 프로세스 다루기 — 대화 엔진(engine/server.js)과 미디어 엔진(media/proc.js)이 같이 쓴다.
//   - 종료는 PID 로만 한다. 이름(llama-server.exe)으로 죽이지 않는다 — Ollama 의 실행기도 같은 이름이다.
//   - 띄운 프로세스의 PID 와 실행 파일 경로를 적어 두었다가, 다음 실행 때 둘 다 맞는 것만 정리한다.
const { execFile, execFileSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { writeFileAtomicSync } = require('./atomic');
const { POWERSHELL, TASKKILL, TASKLIST } = require('./sysbin');

const PID_KEEP_MS = 30 * 24 * 3600 * 1000; // 확인하지 못한 프로세스 기록을 남겨 두는 기간

// 127.0.0.1 의 빈 포트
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

// 프로그램을 돌려 본다 → cb(오류, 나온 글). 아예 띄우지 못하면(막혀 있거나 메모리가 바닥남) execFile 은 콜백이 아니라 그 자리에서 던진다: 그것도 오류로 알린다
function run(exe, args, opts, cb) {
  try {
    execFile(exe, args, { windowsHide: true, timeout: 15000, ...opts }, cb);
  } catch (e) {
    cb(e, '');
  }
}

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
  return new Promise((resolve) => run(TASKKILL, args, {}, (err) => resolve(!err)));
}

// 이 가운데 아직 사라지지 않은 것. list: [{ pid, exe(실행 파일 이름) }] — 끝난 뒤에는 다른 프로그램이 그 번호를 쓸 수 있어 이름까지 본다.
// process.kill(pid, 0) 으로는 알 수 없다: 끝나기 시작하면 바로 없다고 하는데, 메모리는 그 뒤에 돌려준다
// (3GB 를 쥔 것을 끝내 보니 0.1초 먼저 없다고 했다. 수십 GB 를 고정해 쥔 엔진은 몇 초가 걸린다)
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
function stillThere(list) {
  return new Promise((resolve) => {
    if (!list.length) return resolve([]);
    run(TASKLIST, ['/NH', '/FO', 'CSV'], { maxBuffer: 8 << 20 }, (err, out) => {
      if (err) return resolve(list.filter((p) => alive(p.pid))); // 막혀 있거나 너무 느리다: 덜 정확해도 이것으로 본다
      const now = new Map([...String(out || '').matchAll(/^"([^"]*)","(\d+)"/gm)].map((m) => [Number(m[2]), m[1].toLowerCase()]));
      resolve(list.filter((p) => now.get(p.pid) === String(p.exe).toLowerCase()));
    });
  });
}

const samePath = (a, b) => path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase();

// 띄운 프로세스의 기록(running.json) 하나를 맡는다.
//   file(): 기록 파일의 경로, pids(): 이번 실행에서 띄워 지금 떠 있는 것
function pidLog({ file, pids }) {
  function read() {
    try {
      const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
      return Array.isArray(j) ? j : [];
    } catch {
      return [];
    }
  }

  function write(list) {
    try {
      fs.mkdirSync(path.dirname(file()), { recursive: true });
      writeFileAtomicSync(file(), JSON.stringify(list));
    } catch {}
  }

  // 지난 실행이 비정상 종료해 남은 엔진을 정리한다. PID 와 실행 파일 경로가 모두 맞을 때만 끝낸다 → 끝낸 PID 들
  //   - PowerShell 의 출력은 UTF-8 로 받는다. 기본값(한국어 Windows 는 CP949)으로 받으면 사용자 폴더 이름이 한글일 때
  //     경로가 깨져서, 남은 엔진을 "다른 프로그램"으로 보고 그대로 두었다(그 엔진이 VRAM 을 계속 차지한다).
  //   - 기록은 확인된 것만 지운다: 이미 끝났거나, 그 번호를 다른 프로그램이 쓰고 있거나, 여기서 끝낸 것.
  //     확인하지 못했으면(PowerShell 이 답하지 않음) 남겨 두고 다음 실행 때 다시 본다. 예전에는 무조건 다 지웠다.
  async function sweep() {
    const list = read();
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
    write(read().filter((p) => !drop.has(keyOf(p)) && !(p.startedAt < tooOld)));
    return killed;
  }

  return {
    record: (pid, exe) => write([...read().filter((p) => p.pid !== pid), { pid, exe, startedAt: Date.now() }]),
    forget: (pid) => write(read().filter((p) => p.pid !== pid)),
    sweep,
  };
}

module.exports = { freePort, killTree, stillThere, pidLog };

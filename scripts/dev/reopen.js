// 앱을 닫고 곧바로 다시 켰을 때 정말 다시 뜨는가(창 없이). 닫은 뒤 몇 ms 만에 켰는지를 바꿔 가며 본다.
//   node scripts/dev/reopen.js <새 이름표> [ms …]      예) reopen.js r1 0 100 200 300 400 600 800 1200
//   APP_EXE=<win-unpacked 의 exe> 를 주면 묶은 앱으로 본다
// 두 번째로 켠 것은 먼저 켠 것이 아직 잠금을 쥐고 있으면 그쪽에 알리고 끝난다. 그쪽이 이미 다 끈 뒤라면 아무도 새로 뜨지 않는다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const [tag = 'r1', ...list] = process.argv.slice(2);
const DELAYS = (list.length ? list : ['0', '30', '60', '90', '120', '160', '200', '300', '500']).map(Number);
let PORT = 9400 + Math.floor(Math.random() * 400); // 켤 때마다 바꾼다: 막 끝난 앱의 포트는 곧바로 못 쓰기도 한다
const ROOT = path.join(__dirname, '..', '..');
const DEV = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'ui');
const PROFILE = path.join(DEV, 'profile-reopen-' + tag);
const lock = path.join(PROFILE, 'lockfile');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// launch-ui.sh 를 거치면 켜는 때가 수백 ms 씩 달라져서 여기서 바로 켠다(창 없이 · 소리 없이 · 밖으로 나가지 않게)
const EXE = process.env.APP_EXE || path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const env = { ...process.env, SLUAGENT_HOME: path.join(DEV, 'home-reopen-' + tag), OLLAMA_MODELS: path.join(DEV, 'none'), SLUAGENT_HF_BASE: 'http://127.0.0.1:9', SLUAGENT_NO_RECS: '1', SLUAGENT_UPDATE_DRYRUN: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const launch = () => spawn(EXE, [...(process.env.APP_EXE ? [] : ['.']), `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`, '--hidden', '--disable-gpu', '--mute-audio'], { cwd: ROOT, env, detached: true, stdio: 'ignore' }).unref();

// 화면에 붙는다. ms 안에 뜨지 않으면 null
async function page(ms) {
  for (const t = Date.now(); Date.now() - t < ms; await wait(40)) {
    try {
      const p = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((x) => x.type === 'page' && /index\.html/.test(x.url));
      if (!p) continue;
      const ws = new WebSocket(p.webSocketDebuggerUrl);
      await new Promise((a, b) => ((ws.onopen = a), (ws.onerror = b)));
      return ws;
    } catch {}
  }
  return null;
}
const close = (ws) => (ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: 'window.close()' } })), Date.now());

// 이 프로필로 떠 있는 앱의 번호(없으면 0). 다시 뜬 앱은 디버그 포트를 못 얻기도 해서(옛 앱이 막 놓은 포트) 프로세스로 본다
const pidOf = () => Number(execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*--user-data-dir=${PROFILE}*' -and $_.CommandLine -notlike '*--type=*' -and $_.Name -notlike 'powershell*' } | Select-Object -First 1).ProcessId`], { encoding: 'utf8', windowsHide: true }).trim() || 0);

(async () => {
  let bad = 0;
  for (const ms of DELAYS) {
    let ws = null;
    for (let i = 0; i < 3 && !ws; i++) {
      PORT++;
      launch();
      ws = await page(7000);
    }
    if (!ws) throw new Error('처음부터 뜨지 않는다');
    await wait(1200); // 켠 뒤의 일이 가라앉게
    const t0 = close(ws);
    await wait(ms);
    const held = fs.existsSync(lock);
    launch();
    await wait(2600); // 옛 앱은 벌써 끝났고, 새로 떴으면 떠 있다
    const pid = pidOf();
    if (!pid) bad++;
    console.log(`닫고 ${String(ms).padStart(4)}ms 뒤에 켬(잠금 ${held ? '아직 있음' : '없음'}) → ${pid ? '다시 떴다' : '안 떴다'}`);
    try {
      if (pid) process.kill(pid);
    } catch {}
    for (const t = Date.now(); fs.existsSync(lock) && Date.now() - t < 5000; ) await wait(50);
    await wait(400);
  }
  console.log(bad ? `FAIL: ${bad}번 안 떴다` : 'OK');
  process.exit(bad ? 1 : 0);
})();

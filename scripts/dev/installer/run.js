// 업데이트를 처음부터 끝까지 실제로 돌려 본다: 옛 버전 설치 → 켜기 → 새 버전 확인 · 받기 → 설치 프로그램 → 다시 켜지는지.
// 시험용 이름의 앱(make.js)으로, 보이지 않는 데스크톱(desk.cs)에서 한다. 이 PC 에 깔린 sluAgent 와 화면은 건드리지 않는다.
//   node scripts/dev/installer/make.js 1.0.1 && node scripts/dev/installer/make.js 1.0.2
//   node scripts/dev/installer/run.js <상황> --old 1.0.1 --new 1.0.2 [--at 초] [--secs 초] [--file 앱 폴더 안의 파일] [--cancel] [--shot]
// 상황:
//   normal   평소대로
//   click    설치 프로그램이 뜬 지 --at 초에 사용자가 앱 아이콘을 다시 누른다
//   lock     설치 프로그램이 뜨자마자 앱의 파일 하나(기본 resources\app.asar)를 --secs 초 동안 옮기지 못하게 잡는다(백신 · 백업 · 색인처럼)
//   manual   앱을 켜 둔 채로 사용자가 설치 파일을 직접 연다
//   lost     manual 과 같되, 설치 기록(레지스트리)이 없어진 PC: 새 설치 프로그램이 옛 제거 프로그램을 찾지 못하고 그 자리에 덮어 깐다
//   clean    시험용 앱을 제거하고 시험 폴더를 지운다
//   "앱이 켜져 있습니다"라고 물으면 [확인]을 누른다. 그 밖의 창이 뜨면 거기서 멈추고 알린다 — --cancel 이면 [취소](없으면 [확인])를 누르고 끝까지 간다.
//   --shot 이면 뜬 창을 그림으로 남긴다.
// 마지막 줄에 결과를, 그 위에 시각마다 있었던 일(프로세스 · 창 · 앱의 상태)을 적는다.
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { LAB, NAME, UPDATER_DIR, API_PORT, setupOf } = require('./lab');

const RUN = path.join(LAB, 'run');
const APP = path.join(RUN, 'app');
const EXE = path.join(APP, NAME + '.exe');
const UNINSTALL = path.join(APP, `Uninstall ${NAME}.exe`);
const LOG = path.join(RUN, 'app.log'); // 앱도 여기에 적는다(make.js)

const [scenario = 'normal', ...rest] = process.argv.slice(2);
const flag = (n) => rest.includes('--' + n);
const opt = (n, d) => (flag(n) ? rest[rest.indexOf('--' + n) + 1] : d);
const oldV = opt('old', '1.0.1');
const newV = opt('new', '1.0.2');
const at = Number(opt('at', 5));
const secs = Number(opt('secs', 50));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readLog = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '');
const log = (m) => fs.appendFileSync(LOG, `${new Date().toTimeString().slice(0, 8)} ${m}\n`);

// ---- 보이지 않는 데스크톱 ----
const DESK = path.join(LAB, 'desk.exe');
const CSC = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
let desk = null;
const waiting = []; // 답을 기다리는 부탁들
function openDesk() {
  const src = path.join(__dirname, 'desk.cs');
  if (!fs.existsSync(DESK) || fs.statSync(DESK).mtimeMs < fs.statSync(src).mtimeMs) {
    const r = spawnSync(CSC, ['/nologo', '/r:System.Drawing.dll', '/out:' + DESK, src], { encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error('desk.cs 를 만들지 못했습니다: ' + r.stdout + r.stderr);
  }
  desk = spawn(DESK, ['sluAgentLab'], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  desk.stdout.setEncoding('utf8');
  let buf = '';
  let lines = [];
  desk.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; ) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (l !== '.') lines.push(l);
      else {
        const got = lines;
        lines = [];
        waiting.shift()?.(got);
      }
    }
  });
}
const ask = (...f) =>
  new Promise((resolve) => {
    waiting.push(resolve);
    desk.stdin.write(f.join('\t') + '\n');
  });
const start = async (cwd, cmd) => (await ask('R', cwd, cmd))[0];

const NAMES = [NAME, 'old-uninstaller', 'Un_A', ...[oldV, newV].map((v) => 'sluAgent-Setup-' + v)];
const procs = () => ask('P', NAMES.join(','));
// 시험용 앱과 설치 프로그램을 모두 끝낸다(이름이 진짜와 달라 남의 것을 건드리지 않는다). 새로 뜨는 것까지 2초쯤 지켜본다
async function killLab() {
  for (let calm = 0, i = 0; calm < 4 && i < 60; i++) {
    const list = await procs();
    calm = list.length ? 0 : calm + 1;
    for (const l of list) spawnSync('taskkill', ['/PID', l.split(':')[1], '/T', '/F'], { windowsHide: true });
    await sleep(500);
  }
}
const POWERSHELL = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
function installed() {
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-Command', `(Get-Item -LiteralPath '${EXE}').VersionInfo.ProductVersion`], { encoding: 'utf8', windowsHide: true });
  return r.stdout.trim() || '없음';
}

// 옛 버전을 새로 설치해 둔다. 폴더만 복사해 되돌리면 안 된다: 설치 위치를 적은 기록(레지스트리)이 맞지 않으면
// 새 설치 프로그램이 옛것을 못 찾고 기본 폴더에 따로 깔린다
async function installOld() {
  if (fs.existsSync(UNINSTALL)) await uninstall();
  fs.rmSync(RUN, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  fs.mkdirSync(path.join(RUN, 'home'), { recursive: true });
  await start(LAB, `"${setupOf(oldV)}" /S /D=${APP}`);
  for (let i = 0; i < 600; i++) {
    await sleep(300);
    if (fs.existsSync(UNINSTALL) && !(await procs()).length) return;
  }
  throw new Error('옛 버전이 설치되지 않았습니다.');
}
// 이 시험용 앱의 설치 기록을 지운다(번호로 된 열쇠 둘: 제거 항목과 설치 위치)
function forget() {
  const ps = `Get-ChildItem 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall' | Where-Object { $_.GetValue('DisplayName') -like '${NAME} *' } | ForEach-Object { Remove-Item -LiteralPath "HKCU:\\Software\\$($_.PSChildName)" -Recurse; Remove-Item -LiteralPath $_.PSPath -Recurse; $_.PSChildName }`;
  const r = spawnSync(POWERSHELL, ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  if (!r.stdout.trim()) throw new Error('설치 기록을 찾지 못했습니다: ' + r.stderr);
}
async function uninstall() {
  await start(LAB, `"${UNINSTALL}" /S`);
  for (let i = 0; i < 200 && fs.existsSync(EXE); i++) await sleep(300);
}

const byHand = scenario === 'manual' || scenario === 'lost';
// 가짜 릴리스 서버. 직접 설치할 때는 새 버전이 없다고 답한다(앱이 스스로 올라가지 않게)
function serve() {
  const file = setupOf(newV);
  const data = fs.readFileSync(file);
  const name = path.basename(file);
  const base = `http://127.0.0.1:${API_PORT}`;
  const digest = 'sha256:' + crypto.createHash('sha256').update(data).digest('hex');
  return http
    .createServer((q, r) => {
      if (q.url === '/dl/' + name) return r.writeHead(200, { 'Content-Length': data.length }).end(data);
      if (q.url !== '/latest') return r.writeHead(404).end();
      r.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ tag_name: 'v' + (byHand ? oldV : newV), body: '', assets: [{ name, size: data.length, digest, state: 'uploaded', browser_download_url: `${base}/dl/${name}` }] }));
    })
    .listen(API_PORT, '127.0.0.1');
}

async function watch() {
  const setup = 'sluAgent-Setup-' + newV;
  const until = Date.now() + 5 * 60000;
  const last = {};
  const tell = (what, text) => {
    if (last[what] === text) return;
    last[what] = text;
    log(`${what} ${text || '(없음)'}`);
  };
  let began = 0; // 설치 프로그램이 뜬 때
  let acted = false;
  let boxAt = 0;
  while (Date.now() < until) {
    await sleep(250);
    const count = {};
    for (const l of await procs()) count[l.split(':')[0]] = (count[l.split(':')[0]] || 0) + 1;
    tell('프로세스', Object.entries(count).map(([n, c]) => `${n}×${c}`).join(' · '));
    if (!began && count[setup]) began = Date.now();
    if (began && !acted && scenario === 'lock') {
      const f = path.join(APP, opt('file', 'resources\\app.asar'));
      acted = (await ask('L', f, String(secs * 1000)))[0] === 'locked';
      if (acted) log(`!! ${path.relative(APP, f)} 을 ${secs}초 잡는다`);
    }
    if (began && !acted && scenario === 'click' && Date.now() - began >= at * 1000) {
      acted = true;
      log('!! 사용자가 앱 아이콘을 다시 누른다');
      await start(RUN, `"${EXE}"`);
    }
    const windows = (await ask('W')).filter((x) => x.split(' | ')[1] === '#32770').map((x) => x.replace(/^\d+ \| /, ''));
    if (last['창'] !== windows.join(' ## ') && windows.length && flag('shot')) await ask('S', path.join(RUN, `shot-${Date.now()}.png`));
    tell('창', windows.join(' ## '));
    // 설치 창([자세히 보기]가 있다) 말고 단추가 있는 창이 뜬 채로 있으면 사용자가 답해야 하는 것이다
    const box = windows.find((x) => /Button=/.test(x) && !/자세히 보기|details/i.test(x));
    if (!box) boxAt = 0;
    else if (!boxAt) boxAt = Date.now();
    else if (Date.now() - boxAt > 1500) {
      const asks = /켜져 있습니다/.test(box); // 직접 연 설치 파일이 앱을 닫아도 되는지 묻는다
      if (!asks && !flag('cancel')) return '창에서 멈춤: ' + box;
      const what = asks || !box.includes('Button=취소') ? '확인' : '취소';
      log(`!! 사용자가 [${what}]를 누른다`);
      await ask('C', what);
      boxAt = 0;
      await sleep(1200);
    }
    if (began && !count[setup] && Date.now() - began > 3000) {
      await sleep(6000); // 다시 켜진 앱이 적을 때까지
      const back = readLog().includes(`앱 v${newV} 시작`);
      return `${back ? '성공: 새 버전으로 다시 켜짐' : '새 버전이 켜지지 않음'} · 설치된 버전 ${installed()} · 설치 ${Math.round((Date.now() - began - 6000) / 1000)}초`;
    }
    if (!began && /상태 (manual|error)/.test(readLog())) return '앱에서 멈춤';
  }
  return '시간 초과';
}

(async () => {
  for (const v of scenario === 'clean' ? [] : [oldV, newV]) if (!setupOf(v)) throw new Error(`${v} 이 없습니다. 먼저: node scripts/dev/installer/make.js ${v}`);
  fs.mkdirSync(LAB, { recursive: true });
  openDesk();
  let server = null;
  let result = '';
  try {
    await killLab();
    if (scenario === 'clean') {
      if (fs.existsSync(UNINSTALL)) await uninstall();
      return;
    }
    await installOld();
    log(`== ${oldV} 설치됨`);
    server = serve();
    await start(APP, `"${EXE}"`);
    if (byHand) {
      await sleep(5000);
      if (scenario === 'lost') forget();
      log('!! 사용자가 설치 파일을 직접 연다');
      // 기록이 없으면 늘 까는 기본 폴더로 간다. 진짜 앱은 거기에 깔려 있으므로, 시험용 앱의 폴더를 기본인 셈 친다
      await start(LAB, `"${setupOf(newV)}"${scenario === 'lost' ? ' /D=' + APP : ''}`);
    }
    result = await watch();
  } catch (e) {
    result = '시험 오류: ' + e.stack;
  } finally {
    if (server) server.close().closeAllConnections();
    await killLab();
    desk.stdin.write('Q\n');
    await new Promise((r) => desk.once('exit', r));
    if (scenario === 'clean') for (const d of [LAB, path.join(process.env.LOCALAPPDATA, UPDATER_DIR)]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    else console.log(readLog() + `\n${scenario} (${oldV} → ${newV}): ${result}`);
  }
})().catch((e) => {
  console.error(String(e.message || e));
  process.exit(1);
});

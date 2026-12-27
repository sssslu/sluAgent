// 업데이트의 마지막 단계(설치 프로그램이 앱을 바꾸고 다시 켜기)를 실제로 돌려 볼 시험용 앱을 만든다.
//   node scripts/dev/installer/make.js <버전> [--src <소스 폴더>]      예) 1.0.1 을 만들고, 고친 뒤 1.0.2 를 만든다 → run.js
// 이름 · 앱 번호 · 설치 폴더 · 데이터 폴더가 모두 진짜와 다르다: 이 PC 에 깔린 sluAgent 는 건드리지 않는다.
// 만든 것은 임시 폴더(sluAgent-installer) 아래에 둔다. 다 썼으면 그 폴더를 지운다(run.js clean 이 시험용 앱을 제거한다).
//   --src 로 예전 버전의 소스를 주면(git worktree 등) 예전 버전에서 새 버전으로 올라가는 것을 본다. 새 설치 프로그램은 PC 에 있는
//   "옛" 제거 프로그램을 돌리므로, 설치 스크립트(build/installer.nsh)를 고쳤을 때는 꼭 예전 버전에서도 올려 봐야 한다.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { LAB, NAME, UPDATER_DIR, API_PORT, setupOf } = require('./lab');

const REPO = path.join(__dirname, '..', '..', '..');
const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
  console.log('버전을 주세요: node scripts/dev/installer/make.js 1.0.1');
  process.exit(1);
}
const at = process.argv.indexOf('--src');
const from = at > 0 ? path.resolve(process.argv[at + 1]) : REPO;
const dir = path.join(LAB, 'src-' + version);
const out = path.join(LAB, 'out-' + version);
const run = path.join(LAB, 'run');

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(out, { recursive: true, force: true });
for (const d of ['src', 'assets', 'build']) fs.cpSync(path.join(from, d), path.join(dir, d), { recursive: true });
for (const m of ['dompurify', 'marked', '@types/trusted-types']) fs.cpSync(path.join(REPO, 'node_modules', m), path.join(dir, 'node_modules', m), { recursive: true });

// 소스에서 한 번만 나오는 글을 바꾼다(소스가 달라져 못 찾으면 여기서 멈춘다)
function swap(file, a, b) {
  const p = path.join(dir, file);
  const s = fs.readFileSync(p, 'utf8');
  if (s.split(a).length !== 2) throw new Error(`${file}: 한 번만 나와야 합니다 — ${a}`);
  fs.writeFileSync(p, s.replace(a, () => b));
}
// 창을 만들지 않고, 자기만의 데이터 폴더와 이 PC 안의 가짜 릴리스 서버만 쓴다. 무슨 일이 있었는지 run\app.log 에 적는다
const head = `
{
  const fs0 = require('fs');
  const lab = ${JSON.stringify(run)};
  Object.assign(process.env, { SLUAGENT_HOME: lab + '\\\\home', SLUAGENT_UPDATE_API: 'http://127.0.0.1:${API_PORT}/latest', SLUAGENT_HF_BASE: 'http://127.0.0.1:9', OLLAMA_MODELS: lab + '\\\\none' });
  app.setPath('userData', lab + '\\\\profile');
  app.disableHardwareAcceleration();
  global.labLog = (m) => { try { fs0.appendFileSync(lab + '\\\\app.log', new Date().toTimeString().slice(0, 8) + ' 앱 v' + app.getVersion() + ' ' + m + '\\n'); } catch {} };
  global.labLog('시작 ' + process.argv.slice(1).join(' '));
  app.on('quit', () => global.labLog('끝'));
}`;
swap('src/main/main.js', "const path = require('path');", "const path = require('path');" + head);
swap('src/main/main.js', "const HIDDEN = process.argv.includes('--hidden');", 'const HIDDEN = true;');
swap('src/main/main.js', "app.setAppUserModelId('local.sluagent.app')", "app.setAppUserModelId('local.sluagent.lab')");
swap('src/main/main.js', "notify: (s) => send('update:state', s),", "notify: (s) => { if (s.state !== global.labLast) { global.labLast = s.state; global.labLog('상태 ' + s.state + (s.error ? ' — ' + s.error : '')); } send('update:state', s); },");
{
  const p = path.join(dir, 'build', 'installer.nsh'); // 설치 파일이 자기 사본을 남기는 폴더도 진짜 앱의 것을 건드리지 않게
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/sluagent-updater/g, UPDATER_DIR));
}
swap('src/main/updater.js', "const UNINSTALLER = 'Uninstall sluAgent.exe';", `const UNINSTALLER = 'Uninstall ${NAME}.exe';`);
swap('src/main/updater.js', '(testing(ctx.env) && !ctx.allowTestSpawn)', 'false'); // 시험용 주소로 받은 것도 실행한다(이 시험용 앱에서만)
swap('src/main/updater.js', 'const COUNTDOWN_MS = 15000;', 'const COUNTDOWN_MS = 1500;');
swap('src/main/updater.js', 'const START_DELAY_MS = 4000;', 'const START_DELAY_MS = 1500;');

const p = JSON.parse(fs.readFileSync(path.join(from, 'package.json'), 'utf8'));
Object.assign(p, { name: NAME.toLowerCase(), productName: NAME, version });
delete p.scripts;
delete p.devDependencies;
Object.assign(p.build, {
  appId: 'local.sluagent.lab',
  productName: NAME,
  compression: 'store', // 빨리 만든다
  electronVersion: require(path.join(REPO, 'node_modules', 'electron', 'package.json')).version,
  electronDist: path.join(REPO, 'node_modules', 'electron', 'dist'),
  directories: { output: out },
});
Object.assign(p.build.nsis, { createDesktopShortcut: false, createStartMenuShortcut: false });
delete p.build.portable;
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(p, null, 2));

const t0 = Date.now();
const r = spawnSync(process.execPath, [path.join(REPO, 'node_modules', 'electron-builder', 'cli.js'), '--win', 'nsis', '--projectDir', dir], { cwd: dir, encoding: 'utf8', windowsHide: true, env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' } });
if (r.status !== 0 || !setupOf(version)) {
  console.log((r.stdout + r.stderr).slice(-3000));
  process.exit(1);
}
console.log(`${version}: ${path.basename(setupOf(version))} (${Math.round(fs.statSync(setupOf(version)).size / 1e6)}MB, ${Math.round((Date.now() - t0) / 1000)}초)`);

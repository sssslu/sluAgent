// 앱 자동 업데이트.
// 앱을 켜면 GitHub 릴리스(sssslu/sluAgent)의 최신 버전을 확인하고, 지금보다 새 버전이면 설치 파일을 받아 설치한다.
//
//   확인 → (새 버전) 받기 → 크기 · sha256 확인 → 잠깐 알린 뒤 설치 프로그램을 띄우고 앱을 끝낸다 → 설치 프로그램이 앱을 다시 켠다
//
// 지키는 것:
//   - 설치 파일은 이 저장소의 릴리스 주소(https://github.com/sssslu/sluAgent/releases/download/…)에서만 받는다.
//     릴리스가 알려 준 sha256(digest)과 크기가 맞을 때만 실행한다. digest 가 없으면 자동으로 설치하지 않는다.
//   - 설치 파일로 설치한 앱에서만 한다(옆에 제거 프로그램이 있는 것). 개발 실행 · 풀어 둔 폴더 · 포터블 판에서는
//     새 버전이 있다는 것만 알린다 — 거기서 설치 프로그램을 돌리면 엉뚱한 곳에 설치되고 켜 둔 앱이 꺼진다.
//   - 무언가 하는 중(답하는 중 · 만드는 중 · 받는 중)이면 저절로 끄지 않는다. 단추를 눌렀을 때만 설치한다.
//   - 같은 버전의 설치를 두 번 해도 버전이 그대로면 더 하지 않는다(끝없이 되풀이하지 않게). 그때는 직접 받으라고 알린다.
// 시험용 환경 변수(주소는 이 PC 자신(127.0.0.1)만 받는다):
//   SLUAGENT_UPDATE_API     릴리스 정보를 줄 주소(http://127.0.0.1:<포트>/…)
//   SLUAGENT_UPDATE_FORCE   1 이면 설치한 앱이 아니어도 업데이트 흐름을 탄다
//   SLUAGENT_UPDATE_DRYRUN  1 이면 설치 프로그램을 띄우지 않고 무엇을 띄우려 했는지만 적는다(updates/dryrun.json)
//   시험용 주소를 쓰는 동안에는 DRYRUN 을 주지 않아도 앱이 설치 프로그램을 띄우지 않는다(시험용 주소로 받은 파일은 실행하지 않는다).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { UA } = require('./useragent');
const { spawn } = require('child_process');
const { fetchFile, sha256File, netWhy } = require('./engine/fetchfile');
const paths = require('./engine/paths');

const REPO = 'sssslu/sluAgent';
const API = `https://api.github.com/repos/${REPO}/releases/latest`;
const ASSET_PREFIX = `https://github.com/${REPO}/releases/download/`;
const PAGE = `https://github.com/${REPO}/releases/latest`;
const ASSET_RE = /^sluAgent-Setup-(\d+\.\d+\.\d+)\.exe$/;
const UNINSTALLER = 'Uninstall sluAgent.exe'; // 설치 파일로 설치하면 실행 파일 옆에 생긴다
const MAX_ATTEMPTS = 2;
const COUNTDOWN_MS = 15000;
const START_DELAY_MS = 4000;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+\//;

const dir = () => path.join(paths.home(), 'updates');
const stateFile = () => path.join(dir(), 'state.json');

// '0.7.1' · 'v0.7.1' → [0, 7, 1] (그 밖의 모양은 null — 시험판 꼬리표가 붙은 것은 받지 않는다)
function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
// a 가 b 보다 새 버전인가
function newer(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// 시험용 주소는 이 PC 자신만
const apiUrl = (env = process.env) => (env.SLUAGENT_UPDATE_API && LOOPBACK.test(env.SLUAGENT_UPDATE_API) ? env.SLUAGENT_UPDATE_API : API);
const testing = (env = process.env) => apiUrl(env) !== API;

// 릴리스 정보(GitHub API 의 JSON) → 받을 것. 맞지 않으면 까닭을 적어 던진다.
function pickRelease(json, { test = false } = {}) {
  if (!json || typeof json !== 'object') throw new Error('릴리스 정보를 읽지 못했습니다.');
  if (json.draft || json.prerelease) throw new Error('정식 릴리스가 아닙니다.');
  const version = parseVersion(json.tag_name);
  if (!version) throw new Error('릴리스의 버전을 알 수 없습니다: ' + String(json.tag_name).slice(0, 40));
  const v = version.join('.');
  const asset = (Array.isArray(json.assets) ? json.assets : []).find((a) => {
    const m = a && ASSET_RE.exec(String(a.name || ''));
    return m && m[1] === v && (a.state === undefined || a.state === 'uploaded');
  });
  const page = typeof json.html_url === 'string' && json.html_url.startsWith(`https://github.com/${REPO}/releases/`) ? json.html_url : PAGE;
  const out = { version: v, notes: String(json.body || '').slice(0, 6000), page, asset: null, why: '' };
  if (!asset) {
    out.why = '이 릴리스에는 설치 파일이 없습니다.';
    return out;
  }
  const url = String(asset.browser_download_url || '');
  const okUrl = test ? LOOPBACK.test(url) : url.startsWith(ASSET_PREFIX);
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(String(asset.digest || ''));
  const size = Number(asset.size) || 0;
  if (!okUrl) out.why = '설치 파일의 주소가 이 앱의 릴리스 주소가 아닙니다.';
  else if (!digest) out.why = '릴리스에 설치 파일의 체크섬이 없어 자동으로 설치하지 않습니다.';
  else if (!(size > 0)) out.why = '설치 파일의 크기를 알 수 없습니다.';
  else out.asset = { name: asset.name, url, size, sha256: digest[1].toLowerCase() };
  return out;
}

// 이 실행에서 자동으로 설치할 수 있는가 → { ok, why }
function supportOf({ packaged, exe, platform = process.platform, env = process.env } = {}) {
  if (env.SLUAGENT_UPDATE_FORCE === '1' && testing(env)) return { ok: true, why: '' };
  if (platform !== 'win32') return { ok: false, why: '자동 설치는 Windows 설치판에서만 됩니다.' };
  if (!packaged) return { ok: false, why: '개발 실행에서는 자동으로 설치하지 않습니다.' };
  if (env.PORTABLE_EXECUTABLE_DIR) return { ok: false, why: '포터블 판은 자동으로 설치하지 않습니다. 새 파일을 직접 받아 주세요.' };
  if (!exe || !fs.existsSync(path.join(path.dirname(exe), UNINSTALLER))) return { ok: false, why: '설치 파일로 설치한 앱이 아니어서 자동으로 설치하지 않습니다.' };
  return { ok: true, why: '' };
}

async function readState() {
  try {
    const j = JSON.parse(await fsp.readFile(stateFile(), 'utf8'));
    return j && typeof j === 'object' && parseVersion(j.version) ? { version: String(j.version), attempts: Number(j.attempts) || 0 } : null;
  } catch {
    return null;
  }
}
async function writeState(s) {
  await fsp.mkdir(dir(), { recursive: true });
  await fsp.writeFile(stateFile(), JSON.stringify(s), 'utf8');
}

// 쓸모없어진 설치 파일 · 받다 만 조각을 치운다.
//   only 가 없으면: 지금 버전보다 새롭지 않은 것만 지운다(더 새것은 받아 두었거나 받던 것 — 다음에 이어 쓴다)
//   only 가 있으면: 그 버전의 것만 남긴다(더 새 릴리스가 나와서 예전에 받던 것이 필요 없어졌을 때)
async function sweep(current, only = '') {
  let names = [];
  try {
    names = await fsp.readdir(dir());
  } catch {
    return;
  }
  for (const n of names) {
    const m = /^sluAgent-Setup-(\d+\.\d+\.\d+)\.exe(\.part(\.json)?)?$/.exec(n);
    if (!m) continue;
    if (newer(m[1], current) && (!only || m[1] === only)) continue;
    await fsp.rm(path.join(dir(), n), { force: true }).catch(() => {});
  }
}

// ---- 상태 ----
let ctx = null; // { version, exe, packaged, argv, notify, busy, prepareQuit, quit, getAuto, setAuto, env, countdownMs, allowTestSpawn }
let st = null;
let rel = null; // 받을 릴리스(pickRelease 결과)
let file = ''; // 받아 둔 설치 파일
let timer = null;
let running = null; // 진행 중인 확인 · 받기
let dl = null; // 받기를 멈출 때 쓴다

const fresh = (version) => ({ state: 'idle', current: version, latest: '', percent: 0, completed: 0, total: 0, error: '', notes: '', page: PAGE, auto: true, supported: false, why: '', installAt: 0, updatedFrom: false, checkedAt: 0 });
const status = () => ({ ...st });
function set(patch) {
  Object.assign(st, patch);
  if (ctx && ctx.notify) ctx.notify(status());
  return status();
}

async function init(context) {
  ctx = { env: process.env, argv: [], busy: () => false, prepareQuit: async () => {}, quit: () => {}, getAuto: () => true, setAuto: () => {}, ...context };
  st = fresh(ctx.version);
  rel = null;
  file = '';
  clearTimeout(timer);
  const sup = supportOf({ packaged: ctx.packaged, exe: ctx.exe, env: ctx.env });
  st.supported = sup.ok;
  st.why = sup.why;
  st.auto = ctx.getAuto() !== false;
  const saved = await readState();
  if (saved && !newer(saved.version, ctx.version)) {
    // 지난번에 설치하려던 버전이 지금 버전(또는 그보다 옛것)이다: 업데이트가 됐다
    st.updatedFrom = saved.version === ctx.version && saved.attempts > 0;
    await fsp.rm(stateFile(), { force: true }).catch(() => {});
  }
  if (ctx.argv.includes('--updated')) st.updatedFrom = true;
  await sweep(ctx.version);
  return status();
}

// 앱을 켰을 때: 자동 업데이트가 켜져 있으면 잠깐 뒤에 확인한다(시작을 늦추지 않게)
function start(delay = START_DELAY_MS) {
  if (!ctx || !st.auto) return;
  setTimeout(() => check({ manual: false }).catch(() => {}), delay).unref?.();
}

async function fetchRelease() {
  let res;
  try {
    res = await fetch(apiUrl(ctx.env), { headers: { 'User-Agent': UA, Accept: 'application/vnd.github+json' }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new Error('새 버전을 확인하지 못했습니다: ' + netWhy(e));
  }
  if (res.status === 404) throw new Error('아직 올라온 릴리스가 없습니다.');
  if (res.status === 403 || res.status === 429) throw new Error('GitHub 가 잠시 요청을 받지 않습니다(횟수 제한). 조금 뒤에 다시 확인해 주세요.');
  if (!res.ok) throw new Error(`새 버전을 확인하지 못했습니다(HTTP ${res.status}).`);
  let json;
  try {
    json = await res.json();
  } catch {
    throw new Error('릴리스 정보를 읽지 못했습니다.');
  }
  return pickRelease(json, { test: testing(ctx.env) });
}

// 확인 → 새 버전이면(자동 업데이트가 켜져 있거나 download 를 달라고 했으면) 받기까지.
// manual: 사용자가 [지금 확인]을 눌렀다(오류를 그대로 알린다. 자동 확인의 오류는 조용히 넘긴다)
function check({ manual = false, download = undefined } = {}) {
  if (running) return running;
  if (st.state === 'installing') return Promise.resolve(status());
  running = (async () => {
    clearTimeout(timer);
    set({ state: 'checking', error: '', installAt: 0 });
    try {
      rel = await fetchRelease();
    } catch (e) {
      return set({ state: manual ? 'error' : 'idle', error: manual ? String(e.message || e) : '', checkedAt: Date.now() });
    }
    const base = { latest: rel.version, notes: rel.notes, page: rel.page, checkedAt: Date.now() };
    if (!newer(rel.version, ctx.version)) return set({ ...base, state: 'none' });
    if (!st.supported) return set({ ...base, state: 'available', error: st.why });
    if (!rel.asset) return set({ ...base, state: 'manual', error: rel.why });
    const saved = await readState();
    if (saved && saved.version === rel.version && saved.attempts >= MAX_ATTEMPTS) {
      return set({ ...base, state: 'manual', error: `${rel.version} 을 자동으로 설치하려 했지만 두 번 되지 않았습니다. 릴리스 페이지에서 설치 파일을 직접 받아 설치해 주세요.` });
    }
    const wantDownload = download === undefined ? st.auto : download;
    if (!wantDownload) return set({ ...base, state: 'available', error: '' });
    set({ ...base, state: 'downloading', percent: 0, completed: 0, total: rel.asset.size });
    return fetchInstaller({ auto: !manual });
  })().finally(() => {
    running = null;
  });
  return running;
}

// 설치 파일 받기 → 'ready'. 이미 받아 둔 것이 맞으면 다시 받지 않는다.
async function fetchInstaller({ auto }) {
  const a = rel.asset;
  const dest = path.join(dir(), a.name);
  try {
    await fsp.mkdir(dir(), { recursive: true });
    await sweep(ctx.version, rel.version);
    let have = false;
    try {
      have = (await fsp.stat(dest)).size === a.size && (await sha256File(dest)) === a.sha256;
    } catch {}
    if (!have) {
      await fsp.rm(dest, { force: true });
      dl = new AbortController();
      let last = 0;
      await fetchFile({
        url: a.url,
        dest,
        size: a.size,
        sha256: a.sha256,
        signal: dl.signal,
        onProgress: (p) => {
          const now = Date.now();
          if (p.phase !== 'download' || now - last < 400) return;
          last = now;
          set({ completed: p.completed, total: a.size, percent: a.size ? Math.min(100, (p.completed / a.size) * 100) : 0 });
        },
      });
    }
  } catch (e) {
    dl = null;
    if (e && e.name === 'AbortError') return set({ state: 'available', error: '', percent: 0 });
    return set({ state: 'error', error: '새 버전을 받지 못했습니다: ' + String(e.message || e) });
  }
  dl = null;
  file = dest;
  set({ state: 'ready', percent: 100, completed: a.size, total: a.size, error: '' });
  // 자동 업데이트: 하는 일이 없으면 잠깐 알린 뒤 설치한다. 하는 중이면 단추를 누를 때까지 기다린다.
  if (auto && st.auto && !ctx.busy()) {
    const wait = ctx.countdownMs || COUNTDOWN_MS;
    set({ installAt: Date.now() + wait });
    clearTimeout(timer);
    timer = setTimeout(() => install({ auto: true }).catch(() => {}), wait);
  }
  return status();
}

// [나중에]: 이번에는 저절로 설치하지 않는다(받아 둔 파일은 남겨 두고, 다음에 앱을 켤 때 다시 묻는다)
function later() {
  clearTimeout(timer);
  timer = null;
  if (dl) dl.abort();
  return set({ installAt: 0 });
}

// 받아 둔 설치 파일을 띄우고 앱을 끝낸다. auto: 저절로 하는 설치(그 사이 일을 시작했으면 그만둔다)
async function install({ auto = false } = {}) {
  clearTimeout(timer);
  timer = null;
  if (st.state !== 'ready' || !file || !rel || !rel.asset) throw new Error('설치할 새 버전이 준비되지 않았습니다.');
  if (auto && ctx.busy()) return set({ installAt: 0 });
  set({ state: 'installing', installAt: 0, error: '' }); // 두 번 눌러도 설치 프로그램은 한 번만 띄운다
  // 받은 뒤에 파일이 바뀌지 않았는지 한 번 더 본다
  let ok = false;
  try {
    ok = (await fsp.stat(file)).size === rel.asset.size && (await sha256File(file)) === rel.asset.sha256;
  } catch {}
  if (!ok) {
    await fsp.rm(file, { force: true }).catch(() => {});
    file = '';
    return set({ state: 'error', installAt: 0, error: '받아 둔 설치 파일이 원본과 달라 설치하지 않았습니다. [지금 확인]을 눌러 다시 받아 주세요.' });
  }
  const saved = await readState();
  const attempts = saved && saved.version === rel.version ? saved.attempts + 1 : 1;
  try {
    await writeState({ version: rel.version, attempts });
  } catch (e) {
    return set({ state: 'error', error: '업데이트를 준비하지 못했습니다: ' + String((e && e.message) || e) });
  }
  // --updated: 설치 프로그램이 "업데이트"로 알고 조용히 바꾼다(데이터는 그대로). --force-run: 끝나면 앱을 다시 켠다.
  const args = ['--updated', '--force-run'];
  // 시험용 주소로 받은 파일은 앱에서 절대 실행하지 않는다(환경 변수만으로 아무 파일이나 돌리게 할 수 없게). 오프라인 시험만 allowTestSpawn 을 준다.
  if (ctx.env.SLUAGENT_UPDATE_DRYRUN === '1' || (testing(ctx.env) && !ctx.allowTestSpawn)) {
    await fsp.writeFile(path.join(dir(), 'dryrun.json'), JSON.stringify({ file: path.basename(file), args, version: rel.version, at: Date.now() }), 'utf8');
    return status();
  }
  try {
    // 엔진(올려 둔 모델)을 먼저 내린다 — 설치 프로그램이 앱을 강제로 끝내면 엔진 프로세스가 남을 수 있다
    await ctx.prepareQuit();
    const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false });
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('spawn', resolve);
    });
    child.unref();
  } catch (e) {
    return set({ state: 'error', error: '설치 프로그램을 띄우지 못했습니다: ' + String((e && e.message) || e) });
  }
  ctx.quit();
  return status();
}

// 설정: 자동 업데이트 켜기 · 끄기
function setAuto(on) {
  ctx.setAuto(!!on);
  if (!on) {
    clearTimeout(timer);
    timer = null;
  }
  return set({ auto: !!on, installAt: on ? st.installAt : 0 });
}

// 앱이 끝날 때: 받던 것을 멈춘다(조각은 남아서 다음에 이어받는다)
function dispose() {
  clearTimeout(timer);
  timer = null;
  if (dl) dl.abort();
}

module.exports = { init, start, check, later, install, setAuto, status, dispose, parseVersion, newer, pickRelease, supportOf, apiUrl, API, PAGE, UNINSTALLER };

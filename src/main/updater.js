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
//   - 같은 버전의 설치를 두 번 해도 버전이 그대로면 저절로는 더 하지 않는다(끝없이 되풀이하지 않게). 단추를 누르면 또 해 본다.
//   - 확인이나 받기가 안 되면(인터넷이 늦게 붙음 · 끊김) 조금 뒤에 저절로 다시 한다.
//   - 백신이 방금 받은 파일을 검사하느라 잠깐 잡고 있으면 기다렸다가 다시 한다.
//   - 무슨 일이 있었는지 updates\log.txt 에 적는다. 설치 프로그램이 끝내지 못한 까닭은 updates\installer.ini 에 남는다(build/installer.nsh).
// 시험용 환경 변수(주소는 이 PC 자신(127.0.0.1)만 받는다):
//   SLUAGENT_UPDATE_API     릴리스 정보를 줄 주소(http://127.0.0.1:<포트>/…)
//   SLUAGENT_UPDATE_FORCE   1 이면 설치한 앱이 아니어도 업데이트 흐름을 탄다
//   SLUAGENT_UPDATE_DRYRUN  1 이면 설치 프로그램을 띄우지 않고 무엇을 띄우려 했는지만 적는다(updates/dryrun.json)
//   시험용 주소를 쓰는 동안에는 DRYRUN 을 주지 않아도 앱이 설치 프로그램을 띄우지 않는다(시험용 주소로 받은 파일은 실행하지 않는다).
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const request = require('./request');
const { spawn } = require('child_process');
const { fetchFile, sha256File } = require('./engine/fetchfile');
const paths = require('./engine/paths');
const { journal } = require('./journal');

const REPO = 'sssslu/sluAgent';
const API = `https://api.github.com/repos/${REPO}/releases/latest`;
const ASSET_PREFIX = `https://github.com/${REPO}/releases/download/`;
const PAGE = `https://github.com/${REPO}/releases/latest`;
const ASSET_RE = /^sluAgent-Setup-(\d+\.\d+\.\d+)\.exe$/;
const UNINSTALLER = 'Uninstall sluAgent.exe'; // 설치 파일로 설치하면 실행 파일 옆에 생긴다
const MAX_ATTEMPTS = 2;
const COUNTDOWN_MS = 15000;
const START_DELAY_MS = 4000;
const FIRST_MS = 3 * 60000; // 확인하기 시작한 지 이만큼 지나서야 다 받았으면 저절로 껐다 켜지 않는다(그동안 앱을 쓰고 있었을 것이다)
const RETRY_MS = [60000, 300000, 1800000]; // 자동 확인 · 받기가 안 됐을 때 다시 해 볼 때까지(그 뒤로는 30분마다)
const GRACE_MS = 2000; // 설치 프로그램이 뜨자마자 끝나지 않는지 지켜보는 시간
const ROOM = 800e6; // 설치 프로그램이 임시 폴더에 푸는 양에 조금 더(설치 프로그램도 스스로 645MB 를 본다 — 앱이 먼저 거절해야 한다). 옛 버전을 치운 다음에 풀기 때문에, 그때 자리가 모자라면 앱이 없어진다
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

// 무슨 일이 있었는지 적어 둔다(updates\log.txt)
const note = (text) => journal(path.join(dir(), 'log.txt'), `[${ctx.version}] ${text}`);

// 지난번에 이 버전을 설치하지 못한 까닭(설치 프로그램이 남긴 installer.ini) → { why, at }. 모르면 why 는 ''
//   held: 다른 프로그램이 잡고 있던 파일(앱 폴더 안의 이름), code 3: 임시 폴더에 자리가 모자랐다
async function whyNot(version) {
  const file = path.join(dir(), 'installer.ini');
  const text = await fsp.readFile(file, 'latin1').catch(() => '');
  const value = (key) => ((new RegExp(`^${key}=(.*)$`, 'm').exec(text) || [])[1] || '').trim();
  if (value('version') !== version) return { why: '', at: 0 };
  const at = await fsp.stat(file).then((s) => s.mtimeMs, () => 0);
  if (value('code') === '3') return { why: `${path.parse(os.tmpdir()).root} 드라이브에 자리가 모자랐습니다`, at };
  return { why: value('held') ? `다른 프로그램이 ${value('held')} 파일을 잡고 있었습니다` : '', at };
}

// 방금 받은 파일은 백신이 검사하느라 잠깐 읽기도 실행도 안 될 수 있다. 기다렸다가 다시 해 본다(12초까지)
async function patient(fn, wait = 1500) {
  for (let n = 1; ; n++) {
    try {
      return await fn();
    } catch (e) {
      if (n >= 9 || !/^(EBUSY|EPERM|EACCES|UNKNOWN|ETXTBSY)$/.test((e && e.code) || '')) throw e;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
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
let ctx = null; // { version, exe, packaged, argv, notify, busy, prepareQuit, quit, getAuto, setAuto, env } + 시험용 { countdownMs, retryMs, graceMs, patienceMs, statfs, spawn, allowTestSpawn }
let st = null;
let rel = null; // 받을 릴리스(pickRelease 결과)
let file = ''; // 받아 둔 설치 파일
let timer = null;
let running = null; // 진행 중인 확인 · 받기
let dl = null; // 받기를 멈출 때 쓴다
let next = null; // 다시 해 보기 예약
let misses = 0; // 잇달아 안 된 수
let began = false; // 자동 확인을 시작했는가(start). 아니면 저절로 다시 하지 않는다(개발 실행)
let put = false; // 이번 실행에서 [나중에]를 눌렀는가(저절로 설치하지 않는다)

const fresh = (version) => ({ state: 'idle', current: version, latest: '', percent: 0, completed: 0, total: 0, offline: false, error: '', notes: '', page: PAGE, auto: true, supported: false, why: '', installAt: 0, updatedFrom: false, checkedAt: 0, unfinished: '', held: '', retry: false });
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
  clearTimeout(next);
  misses = 0;
  began = false;
  put = false;
  const sup = supportOf({ packaged: ctx.packaged, exe: ctx.exe, env: ctx.env });
  st.supported = sup.ok;
  st.why = sup.why;
  st.auto = ctx.getAuto() !== false;
  const saved = await readState();
  if (saved && !newer(saved.version, ctx.version)) {
    // 지난번에 설치하려던 버전이 지금 버전(또는 그보다 옛것)이다: 업데이트가 됐다
    st.updatedFrom = saved.version === ctx.version && saved.attempts > 0;
    if (st.updatedFrom) note(`${ctx.version} 으로 업데이트했다`);
    await fsp.rm(stateFile(), { force: true }).catch(() => {});
  } else if (saved && saved.attempts > 0) {
    st.unfinished = saved.version;
    const last = await whyNot(saved.version);
    st.held = last.why;
    // 방금 설치 창에서 [취소]를 눌러 앱이 다시 켜진 것이다: 곧바로 또 설치하려 들지 않는다(단추와 까닭만 보인다)
    if (Date.now() - last.at < 5 * 60000) put = true;
    note(`지난번 ${saved.version} 설치가 끝나지 않았다(${saved.attempts}번째)${st.held ? ' — ' + st.held : ''}`);
    // 자동 업데이트를 꺼 두었으면 켤 때 확인하지 않으므로, 여기서 알리지 않으면 왜 그대로인지 알 길이 없다
    if (!st.auto) Object.assign(st, { state: 'error', latest: saved.version, error: `새 버전 ${saved.version} 설치가 끝나지 않았습니다${st.held ? `(${st.held})` : ''}. 조금 뒤에 다시 해 보세요.` });
  }
  if (ctx.argv.includes('--updated')) st.updatedFrom = true;
  await sweep(ctx.version);
  return status();
}

// 앱을 켰을 때: 자동 업데이트가 켜져 있으면 잠깐 뒤에 확인한다(시작을 늦추지 않게)
function start(delay = START_DELAY_MS) {
  if (!ctx) return;
  began = true;
  if (st.auto) again(delay, true);
}
function again(delay, first = false) {
  clearTimeout(next);
  next = setTimeout(() => {
    if (st.auto && (first || ['idle', 'error'].includes(st.state))) check({ manual: false, restart: first }).catch(() => {});
  }, delay);
  next.unref?.();
}
// 확인이나 받기가 안 됐다: 조금 뒤에 저절로 다시 해 본다 → 그렇게 하기로 했으면 true.
// 예전에는 켤 때 한 번만 해 봐서, 그때 와이파이가 몇 초 늦게 붙거나 받다가 끊기면 다음에 켤 때까지 업데이트되지 않았다
function missed() {
  if (!began || !st.auto) return false;
  const waits = ctx.retryMs || RETRY_MS;
  again(waits[Math.min(misses++, waits.length - 1)]);
  return true;
}

async function fetchRelease() {
  let json;
  try {
    json = await request.getJson(apiUrl(ctx.env), { accept: 'application/vnd.github+json' });
  } catch (e) {
    if (e.status === 404) throw new Error('아직 올라온 릴리스가 없습니다.');
    if (e.status === 403 || e.status === 429) throw new Error(`GitHub 가 잠시 요청을 받지 않습니다(횟수 제한). ${e.wait ? request.span(e.wait) : '조금'} 뒤에 다시 확인해 주세요.`);
    throw new Error('새 버전을 확인하지 못했습니다: ' + e.message);
  }
  return pickRelease(json, { test: testing(ctx.env) });
}

// 확인 → 새 버전이면(자동 업데이트가 켜져 있거나 download 를 달라고 했으면) 받기까지.
// manual: 사용자가 단추를 눌렀다(오류를 그대로 알린다. 자동 확인의 오류는 조용히 넘기고 나중에 다시 해 본다)
// restart: 다 받으면 저절로 앱을 껐다 켜도 되는가. 켜자마자 한 첫 확인만 그렇다 — 나중에 다시 해 보아 받은 것은 한창 쓰는 중일 수 있어,
//          받아 두기만 하고 단추를 누르거나 다음에 켤 때 설치한다
function check({ manual = false, download = undefined, restart = !manual } = {}) {
  if (running) return running;
  if (st.state === 'installing') return Promise.resolve(status());
  const asked = Date.now();
  const have = st.state === 'ready'; // 이미 받아 둔 것이 있다: 확인이 안 되더라도 그것은 설치할 수 있어야 한다
  running = (async () => {
    clearTimeout(timer);
    clearTimeout(next);
    set({ state: 'checking', error: '', installAt: 0, retry: false });
    try {
      rel = await fetchRelease();
    } catch (e) {
      const error = String(e.message || e);
      note('확인하지 못했다: ' + error);
      if (have) return set({ state: 'ready', error: manual ? error : '', checkedAt: Date.now() });
      missed();
      return set({ state: manual ? 'error' : 'idle', error: manual ? error : '', checkedAt: Date.now() });
    }
    const base = { latest: rel.version, notes: rel.notes, page: rel.page, checkedAt: Date.now() };
    if (!newer(rel.version, ctx.version)) return set({ ...base, state: 'none' });
    if (!st.supported) return set({ ...base, state: 'available', error: st.why });
    if (!rel.asset) return set({ ...base, state: 'manual', error: rel.why });
    const saved = await readState();
    // 저절로 되풀이하는 것만 막는다. 단추를 누른 것은 몇 번이든 다시 해 본다(받아 둔 파일도 그대로 있다)
    if (!manual && saved && saved.version === rel.version && saved.attempts >= MAX_ATTEMPTS) {
      return set({ ...base, state: 'manual', retry: true, error: `새 버전 ${rel.version} 을 두 번 설치하려 했지만 끝나지 않았습니다${st.held ? `(${st.held})` : ''}. 조금 뒤에 다시 해 보거나, 릴리스 페이지에서 설치 파일을 직접 받아 설치해 주세요.` });
    }
    const wantDownload = download === undefined ? st.auto : download;
    if (!wantDownload) return set({ ...base, state: 'available', error: '' });
    set({ ...base, state: 'downloading', offline: false, percent: 0, completed: 0, total: rel.asset.size });
    return fetchInstaller({ auto: restart, asked });
  })().finally(() => {
    running = null;
  });
  return running;
}

// 설치 파일 받기 → 'ready'. 이미 받아 둔 것이 맞으면 다시 받지 않는다.
async function fetchInstaller({ auto, asked }) {
  const a = rel.asset;
  const dest = path.join(dir(), a.name);
  try {
    await fsp.mkdir(dir(), { recursive: true });
    await sweep(ctx.version, rel.version);
    // 읽지 못한 것(백신이 잡고 있음)은 "다르다"가 아니다: 멀쩡한 파일을 지우고 처음부터 다시 받지 않게
    const have = await patient(async () => (await fsp.stat(dest)).size === a.size && (await sha256File(dest)) === a.sha256, ctx.patienceMs).catch((e) => {
      if (e.code === 'ENOENT') return false;
      throw e;
    });
    if (!have) {
      await fsp.rm(dest, { force: true });
      note(`${rel.version} 을 받는다(${a.size} 바이트)`);
      dl = new AbortController();
      let last = 0;
      await fetchFile({
        url: a.url,
        dest,
        size: a.size,
        sha256: a.sha256,
        signal: dl.signal,
        onProgress: (p) => {
          if (p.phase === 'offline') return void set({ offline: true });
          const now = Date.now();
          if (p.phase !== 'download' || now - last < 400) return;
          last = now;
          set({ offline: false, completed: p.completed, total: a.size, percent: a.size ? Math.min(100, (p.completed / a.size) * 100) : 0 });
        },
      });
    }
  } catch (e) {
    dl = null;
    if (e && e.name === 'AbortError') return set({ state: 'available', error: '', percent: 0 });
    const why = String((e && e.message) || e);
    note('받지 못했다: ' + why);
    return set({ state: 'error', error: `새 버전 ${rel.version} 을 받지 못했습니다: ${why}${!(e && e.spoiled) && missed() ? ' 조금 뒤에 이어서 받습니다.' : ''}` }); // 다 받았는데 원본과 다르면(중간에서 바뀜) 저절로 또 받지 않는다: 30분마다 122MB 를 끝없이 받게 된다
  }
  dl = null;
  misses = 0;
  file = dest;
  set({ state: 'ready', percent: 100, completed: a.size, total: a.size, error: '' });
  // 자동 업데이트: 하는 일이 없으면 잠깐 알린 뒤 설치한다. 하는 중이면 단추를 누를 때까지 기다린다.
  if (auto && Date.now() - asked < FIRST_MS && st.auto && !put && !ctx.busy()) {
    const wait = ctx.countdownMs || COUNTDOWN_MS;
    set({ installAt: Date.now() + wait });
    clearTimeout(timer);
    timer = setTimeout(() => install({ auto: true }).catch(() => {}), wait);
  }
  return status();
}

// [나중에]: 이번에는 저절로 설치하지 않는다(받아 둔 파일은 남겨 두고, 다음에 앱을 켤 때 다시 묻는다)
function later() {
  put = true; // 받아 둔 파일을 확인하는 중이거나 막 설치를 시작하려던 참이어도 듣는다
  clearTimeout(timer);
  timer = null;
  if (dl) dl.abort();
  return set({ installAt: 0 });
}

// 설치할 자리가 있는가. 앱 폴더에는 옛 버전이 빠진 만큼 자리가 나므로 임시 폴더만 본다. 알 수 없으면 막지 않는다
async function hasRoom() {
  const s = await (ctx.statfs || fsp.statfs)(os.tmpdir()).catch(() => null);
  return !s || Number(s.bavail) * Number(s.bsize) >= ROOM;
}

// 설치 프로그램을 띄운다. 까닭을 남길 폴더를 알려 주고, 앱 폴더를 붙잡지 않게 다른 폴더에서 시작한다
const launch = (args) =>
  new Promise((resolve, reject) => {
    const child = (ctx.spawn || spawn)(file, args, { detached: true, stdio: 'ignore', windowsHide: false, cwd: dir(), env: { ...process.env, SLUAGENT_UPDATE_DIR: dir() } });
    child.once('error', reject);
    child.once('spawn', () => resolve(child));
  });

// 받아 둔 설치 파일을 띄우고 앱을 끝낸다. auto: 저절로 하는 설치(그 사이 일을 시작했거나 [나중에]를 눌렀으면 그만둔다)
async function install({ auto = false } = {}) {
  clearTimeout(timer);
  timer = null;
  if (st.state === 'installing') return status(); // 예약한 설치가 막 시작됐다(같은 때에 [지금 설치]를 눌렀다)
  if (st.state !== 'ready' || !file || !rel || !rel.asset) throw new Error('설치할 새 버전이 준비되지 않았습니다.');
  const giveUp = () => auto && (put || ctx.busy());
  if (giveUp()) return set({ installAt: 0 });
  set({ state: 'installing', installAt: 0, error: '' }); // 두 번 눌러도 설치 프로그램은 한 번만 띄운다
  // 설치하지 못했다: 받아 둔 것은 그대로 있으니 까닭을 보이고 단추를 남긴다
  const back = (error) => {
    if (error) note(error);
    return set({ state: 'ready', installAt: 0, error });
  };
  if (!(await hasRoom())) return back(`디스크 공간이 부족해 새 버전을 설치하지 않았습니다. ${path.parse(os.tmpdir()).root} 드라이브를 1GB 이상 비운 뒤 다시 눌러 주세요.`);
  // 받은 뒤에 파일이 바뀌지 않았는지 한 번 더 본다. 읽지 못한 것(백신이 잡고 있음)과 내용이 다른 것은 다르다
  let ok = false;
  try {
    ok = await patient(async () => (await fsp.stat(file)).size === rel.asset.size && (await sha256File(file)) === rel.asset.sha256, ctx.patienceMs);
  } catch (e) {
    if (e.code !== 'ENOENT') return back(`받아 둔 설치 파일을 읽지 못했습니다(${e.code || e.message}). 백신이 검사하는 중일 수 있으니 조금 뒤에 다시 눌러 주세요.`);
  }
  if (!ok) {
    await fsp.rm(file, { force: true }).catch(() => {});
    file = '';
    const error = '받아 둔 설치 파일이 없어졌거나 원본과 달라 설치하지 않았습니다(백신이 지웠을 수 있습니다). 다시 받아 주세요.';
    note(error);
    return set({ state: 'error', installAt: 0, error });
  }
  if (giveUp()) return back('');
  const saved = await readState();
  const attempts = saved && saved.version === rel.version ? saved.attempts + 1 : 1;
  try {
    await writeState({ version: rel.version, attempts });
    await fsp.rm(path.join(dir(), 'installer.ini'), { force: true });
  } catch (e) {
    return back('업데이트를 준비하지 못했습니다: ' + String((e && e.message) || e));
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
    const child = await patient(() => launch(args), ctx.patienceMs);
    // 뜨자마자 끝났으면(백신이 막음 · 다른 설치 창이 떠 있음) 앱을 끄지 않는다. 예전에는 앱만 꺼지고 아무 말이 없었다
    const grace = ctx.graceMs === undefined ? GRACE_MS : ctx.graceMs; // 0(시험)이면 지켜보지 않는다
    const early = grace && (await Promise.race([new Promise((r) => child.once('exit', (code) => r(String(code)))), new Promise((r) => setTimeout(r, grace))]));
    if (early) throw new Error(`설치 프로그램이 바로 끝났습니다(코드 ${early}). 백신이 막았거나 다른 설치 창이 이미 떠 있을 수 있습니다.`);
    child.unref();
  } catch (e) {
    return back('설치 프로그램을 띄우지 못했습니다: ' + String((e && e.message) || e));
  }
  await note(`${rel.version} 설치 프로그램을 띄웠다(${attempts}번째). 앱을 끝낸다`);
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
  clearTimeout(next);
  clearTimeout(timer);
  timer = null;
  if (dl) dl.abort();
}

module.exports = { init, start, check, later, install, setAuto, status, dispose, parseVersion, newer, pickRelease, supportOf, apiUrl, API, PAGE, UNINSTALLER };

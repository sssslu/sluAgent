// Strata 엔진 꾸러미: 이 PC 에서 되는지 알아보고, 받아서 확인하고, 제자리에 놓는다.
//   받는 것은 둘이다 — Control(전용 파이썬과 API 서버)과, 모델과 그래픽카드에 맞는 엔진.
//   공식 릴리스의 파일만 받고 크기와 sha256 을 catalog.json 에 고정해 둔 것과 견준다(이름이 비슷한 가짜 배포처가 있다).
//   지금은 NVIDIA 그래픽카드만 된다: AMD · Intel 용 꾸러미도 있지만 이 앱에서 써 보지 못했다.
//
// 시험용 환경 변수: SLUAGENT_STRATA_SMI(nvidia-smi 의 답) · SLUAGENT_STRATA_BASE(받는 곳) ·
//   SLUAGENT_STRATA_EXE · SLUAGENT_STRATA_PREARGS(파이썬과 server.py 대신 띄울 것 — 꾸러미를 받지 않는다)
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const paths = require('./paths');
const catalog = require('./catalog');
const { extract, firstRun, exitWhy } = require('../engine/runtime');
const { fetchFile, sha256File, sweep, swapDir, oneAtATime } = require('../engine/fetchfile');
const { cancelled } = require('../abort');
const { writeFileAtomic, readMark } = require('../atomic');
const { journal } = require('../journal');
const { findExe } = require('../sysbin');
const hardware = require('../hardware');

const note = (text) => journal(path.join(paths.ensure(paths.runDir()), 'install.log'), text);

// ---------- 이 PC 에서 되는가 ----------
function smi() {
  if (process.env.SLUAGENT_STRATA_SMI !== undefined) return Promise.resolve(process.env.SLUAGENT_STRATA_SMI);
  const exe = findExe('nvidia-smi.exe');
  if (!exe) return Promise.resolve('');
  return new Promise((resolve) => execFile(exe, ['--query-gpu=index,driver_version,compute_cap,memory.total,memory.used,name', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 20000 }, (err, out) => resolve(err ? '' : String(out))));
}

const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split('.').map(Number));
  return x[0] - y[0] || (x[1] || 0) - (y[1] || 0);
};
// 꾸러미에 이 카드에서 도는 코드가 들었는가. sm_89 는 같은 세대에서 그 번호 이상, compute_120 은 그 번호 이상이면 모두
const covers = (archs, cap) =>
  archs.some((a) => {
    const [kind, v] = a.split('_');
    const n = Number(v);
    return kind === 'compute' ? cap >= n : Math.floor(n / 10) === Math.floor(cap / 10) && cap >= n;
  });

// 카드들 → { ok, card, pack } 또는 { ok: false, tag(순위표에 적을 짧은 말), why }. 되는 카드가 여러 장이면 메모리가 가장 큰 한 장을 쓴다
// from: 엔진은 GTX 10 부터 된다지만, RTX 20 이하에서 그래픽 드라이버가 멈춘다는 보고가 있어 RTX 30(sm_80)부터 내준다
const NO_CARD = { ok: false, tag: 'NVIDIA 필요', why: '이 모델을 돌리는 Strata 엔진은 NVIDIA 그래픽카드(RTX 30 시리즈 이상)에서만 됩니다.' };
const SILENT = { ok: false, tag: '드라이버 확인 필요', why: 'NVIDIA 그래픽 드라이버가 대답하지 않습니다. PC를 다시 켜고, 그래도 안 되면 드라이버를 최신으로 업데이트한 뒤 해 보세요.' };
function choose(engine, cards) {
  if (!cards.length) return NO_CARD;
  const { packs, from, exe } = catalog.engines[engine];
  const fitsOf = (c) => packs.filter((p) => c.cap >= from && covers(p.archs, c.cap));
  const able = cards.filter((c) => fitsOf(c).length);
  const card = (able.length ? able : cards).reduce((a, c) => (c.vramBytes > a.vramBytes ? c : a));
  const fits = fitsOf(card);
  if (!fits.length) return { ok: false, card, tag: 'RTX 30 이상 필요', why: `이 모델을 돌리는 Strata 엔진은 RTX 30 시리즈부터 됩니다(이 PC: ${card.name}).` };
  // 이미 받아 둔 것이 이 드라이버에서도 돌면 그대로 쓴다. 새 드라이버용이 먼저 적혀 있다
  const runs = fits.filter((p) => newer(card.driver, p.driver) >= 0);
  const pack = runs.find((p) => have(p, engineDir(engine, p), exe)) || runs[0];
  if (!pack) return { ok: false, card, tag: '드라이버 업데이트 필요', why: `NVIDIA 그래픽 드라이버가 오래됐습니다(지금 ${card.driver}). ${fits[0].driver} 이상으로 올린 뒤 PC를 다시 켜고 해 보세요.` };
  return { ok: true, card, pack };
}

async function probe(engine) {
  const cards = (await smi())
    .split(/\r?\n/)
    .map((l) => l.split(',').map((s) => s.trim()))
    .filter((c) => c.length >= 6 && Number(c[3]) > 0)
    .map(([index, driver, cap, total, used, ...name]) => ({ index: Number(index), driver, cap: Math.round(Number(cap) * 10), vramBytes: Number(total) * 1048576, usedBytes: (Number(used) || 0) * 1048576, name: name.join(', ') }));
  if (!cards.length && nvidia((await hardware.detect().catch(() => ({}))).gpus)) return SILENT;
  return choose(engine, cards);
}

// 순위표가 미리 적을 판정. nvidia-smi 가 대답하는 데 1초쯤 걸리므로 앱을 켤 때 뒤에서 한 번만 물어 두고(look), 그 전에는 ok 가 null 이다(아직 모름)
let seen = null;
const nvidia = (gpus) => (gpus || []).some((g) => g.usable && g.vendor === 'nvidia');
async function look(engine, gpus) {
  if (!seen && nvidia(gpus)) {
    const p = await probe(engine);
    if (p !== NO_CARD && p !== SILENT) seen = p; // 카드가 있는데 nvidia-smi 가 대답하지 않았다: 모르는 채로 두고 설치할 때 다시 본다
  }
  return seen;
}
function pc(engine, gpus) {
  const p = !nvidia(gpus) ? NO_CARD : seen || { ok: null };
  const { version } = catalog.engines[engine];
  return { ok: p.ok, tag: p.tag || '', why: p.why || '', version, ready: !!p.pack && isReady(engine, p.pack), vramBytes: p.ok ? p.card.vramBytes : 0 };
}

// ---------- 띄울 때의 환경 ----------
// 이 PC 의 환경 변수를 물려주지 않고 새로 만든다. 사용자가 따로 깐 Strata · 파이썬의 설정이 섞이지 않고, Strata 가 쓰는 파일도 우리 폴더에만 생긴다
function env(more = {}) {
  const win = process.env.SystemRoot || 'C:\\Windows';
  const kept = {};
  for (const k of ['SystemRoot', 'windir', 'SystemDrive', 'COMSPEC', 'PATHEXT', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'ProgramData', 'ProgramFiles']) if (process.env[k]) kept[k] = process.env[k];
  const [home, local, tmp, cache, run, e] = [paths.homeDir(), paths.localDir(), tmpDir(), paths.cacheDir(), paths.runDir(), paths.componentsDir()].map(paths.ensure);
  const roaming = paths.ensure(path.join(home, 'AppData', 'Roaming'));
  return {
    ...kept,
    PATH: [path.join(win, 'System32'), win, path.join(win, 'System32', 'Wbem'), path.join(win, 'System32', 'WindowsPowerShell', 'v1.0')].join(';'),
    USERPROFILE: home,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    TEMP: tmp,
    TMP: tmp,
    STRATA_COMPONENTS_DIR: e,
    STRATA_INSTALL_DIR: run,
    STRATA_SETTINGS_FILE: path.join(run, 'settings.json'),
    // 스스로 받거나 새 판을 찾지 않게 한다: 판을 올리는 것은 이 앱이 한다
    STRATA_NO_ACQUIRE: '1',
    STRATA_NO_HANDOVER: '1',
    STRATA_NO_AUTO_UPDATE: '1',
    STRATA_UPDATE_CHECK: '0',
    STRATA_FEED_MODELS: '0',
    PYTHONNOUSERSITE: '1',
    PYTHONUTF8: '1',
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    HF_HOME: path.join(cache, 'hf'),
    CUDA_CACHE_PATH: path.join(cache, 'cuda'),
    STRATA_CACHE_DIR: path.join(cache, 'strata'),
    ...more,
  };
}
// 엔진은 그림 파일의 경로에 한글이 있으면 읽지 못할 수 있다. 사용자 이름이 그런 PC 에서는 이 앱의 임시 폴더로 이어지는 영문 경로를 만들어 준다 —
// 그림은 그대로 사용자 폴더 안에 있어, 이 PC 의 다른 계정이 볼 수 없다
function tmpDir() {
  const real = paths.ensure(paths.tmpDir());
  if (!/[^\x20-\x7e]/.test(real) || !process.env.ProgramData) return real;
  const link = linkOf(real);
  try {
    if (!fs.existsSync(link)) {
      fs.rmSync(link, { force: true }); // 이어 둔 곳이 사라진 옛것
      fs.symlinkSync(real, link, 'junction');
    }
    return path.relative(fs.realpathSync.native(link), fs.realpathSync.native(real)) ? real : link;
  } catch {
    return real;
  }
}
const linkOf = (real) => path.join(process.env.ProgramData || 'C:\\ProgramData', 'sluAgent-' + crypto.createHash('sha256').update(real.toLowerCase()).digest('hex').slice(0, 12));

// ---------- 꾸러미 ----------
const CONTROL = { key: 'control', ...catalog.control };
const engineDir = (engine, pack) => path.join(paths.componentsDir(), ...catalog.engines[engine].dir.split('/'), pack.folder);
const python = () => path.join(paths.controlDir(CONTROL.version), 'python', 'python.exe');
const markOf = (part) => path.join(paths.marksDir(), part.name + '.json');
const custom = () => process.env.SLUAGENT_STRATA_EXE || '';

// 확인까지 끝내고 놓은 꾸러미가 그대로 있는가. 백신은 며칠 뒤에도 DLL 하나를 가져간다: 목록에 적힌 파일이 하나라도 없으면 없는 것으로 보고 새로 받는다
function have(part, dir, exe) {
  const m = readMark(markOf(part));
  if (!m || m.sha256 !== part.sha256 || !fs.existsSync(path.join(dir, exe))) return false;
  if (!part.manifest) return fs.existsSync(path.join(dir, 'serve', 'server.py'));
  const list = readMark(path.join(dir, 'engine-component.json'));
  return !!list && (list.files || []).every((f) => [f.bytes, null].includes(sizeNow(path.join(dir, f.path))));
}
// 파일 크기. 없으면 -1, 있는데 지금 읽을 수 없으면 null
function sizeNow(file) {
  try {
    return fs.statSync(file).size;
  } catch (e) {
    return e.code === 'ENOENT' ? -1 : null;
  }
}
// 서버가 꾸러미가 상했다고 한다(크기는 같은데 내용이 바뀐 것 등): 다음에 올릴 때 새로 받게 표시를 지운다
const forget = (engine, pack) => sweep(partsFor(engine, pack).map((x) => markOf(x.part)));
const partsFor = (engine, pack) => [
  { part: CONTROL, dir: paths.controlDir(CONTROL.version), exe: 'python\\python.exe', check: checkControl },
  { part: pack, dir: engineDir(engine, pack), exe: catalog.engines[engine].exe, check: (dir, signal) => checkEngine(engine, pack, dir, signal) },
];
// 이 엔진을 쓰려면 더 받아야 하는 꾸러미들
const missing = (engine, pack) => (custom() ? [] : partsFor(engine, pack).filter((x) => !have(x.part, x.dir, x.exe)));
const isReady = (engine, pack) => !missing(engine, pack).length;

async function checkControl(dir, signal) {
  if (!fs.existsSync(path.join(dir, 'serve', 'server.py'))) throw new Error('받은 꾸러미에 서버가 없습니다.');
  const r = await firstRun(path.join(dir, 'python', 'python.exe'), ['-c', "import jinja2, yaml, regex, psutil, requests, numpy, PIL; print('ok')"], { cwd: dir, signal, env: env() });
  if (r.code !== 0 || !/ok/.test(r.out)) throw new Error('엔진의 서버가 실행되지 않습니다: ' + (exitWhy(r.code) + ' ' + r.out.trim().slice(-200)).trim());
}

async function checkEngine(engine, pack, dir, signal) {
  // 꾸러미의 목록 파일이 고정해 둔 것이고, 거기 적힌 파일이 다 있는가(백신은 푸는 바로 그때 파일을 가져간다)
  const text = await fsp.readFile(path.join(dir, 'engine-component.json')).catch(() => null);
  if (!text || crypto.createHash('sha256').update(text).digest('hex') !== pack.manifest) throw new Error('받은 엔진 꾸러미의 목록이 맞지 않습니다.');
  for (const f of JSON.parse(text).files) {
    const size = await fsp.stat(path.join(dir, f.path)).then((s) => s.size, () => -1);
    if (size !== f.bytes) throw new Error(`엔진 파일(${path.basename(f.path)})이 ${size < 0 ? '사라졌습니다' : '온전하지 않습니다'}. 백신이 지웠을 수 있습니다. 백신의 차단 · 격리 기록에서 허용한 뒤 다시 시도하세요.`);
  }
  const { exe, id } = catalog.engines[engine];
  const r = await firstRun(path.join(dir, exe), ['--version'], { cwd: dir, signal, env: env() }).catch((e) => {
    if (/\((UNKNOWN|EPERM|EACCES)\)/.test(e.message)) e.message += ' Windows의 "스마트 앱 컨트롤"이 켜진 PC에서는 이 엔진을 쓸 수 없습니다.';
    throw e;
  });
  if (/does not support AVX2/.test(r.out)) throw Object.assign(new Error('이 PC의 CPU는 이 엔진에 필요한 기능(AVX2)이 없습니다.'), { forGood: true }); // 다시 해도 안 된다
  if (r.code !== 0 || !r.out.trim().startsWith(id)) throw new Error('엔진이 실행되지 않습니다: ' + (exitWhy(r.code) + ' ' + r.out.trim().slice(0, 200)).trim());
}

// 꾸러미 하나를 받아 놓는다. tell(phase, 이 꾸러미에서 끝낸 바이트)
async function put({ part, dir, check }, tell, signal, wanted) {
  const zip = path.join(paths.ensure(paths.downloadsDir()), part.name);
  const tmp = path.join(path.dirname(dir), '.tmp-' + path.basename(dir)); // 점으로 시작하는 폴더는 Strata 가 보지 않는다
  try {
    // 지난번에 받아 두고 풀지 못한 것이 있으면 쓴다. 크기만 맞고 내용이 상했을 수 있다(받자마자 PC 가 꺼짐)
    const got = (await fsp.stat(zip).then((s) => s.size, () => 0)) === part.size && (await sha256File(zip, null, signal)) === part.sha256;
    if (!got) await fetchFile({ url: catalog.packUrl(part), dest: zip, size: part.size, sha256: part.sha256, signal, keep: wanted, onProgress: (p) => tell(p.phase, p.phase === 'verify' ? part.size : p.completed) });
    tell('extract', part.size);
    await sweep([tmp]);
    paths.ensure(path.dirname(dir));
    await extract(zip, tmp, signal, { list: false });
    tell('check', part.size);
    await check(tmp, signal);
    await swapDir(tmp, dir, { signal });
    paths.ensure(paths.marksDir());
    await writeFileAtomic(markOf(part), JSON.stringify({ sha256: part.sha256, installedAt: Date.now() }));
    await sweep([zip]);
    note(`${part.name} 을 놓았다`);
  } catch (e) {
    await sweep([tmp, ...(cancelled(signal) && !wanted() ? [zip] : [])]);
    if (e.name !== 'AbortError') note(`${part.name} 을 놓지 못했다: ${String(e.message || e)}`);
    throw e;
  }
}

// 이 엔진에 필요한 꾸러미를 모두 갖춘다. 두 모델을 한꺼번에 설치해도 꾸러미는 한 번만 받는다: 먼저 받던 쪽을 취소하면 기다리던 쪽이 이어받는다.
//   tell(phase, 끝낸 바이트, 꾸러미 이름)
const waiting = new Map(); // 꾸러미 이름 → 기다리는 수
async function ensure(engine, pack, { tell = () => {}, signal } = {}) {
  let done = 0;
  for (const x of missing(engine, pack)) {
    const { name, size } = x.part;
    waiting.set(name, (waiting.get(name) || 0) + 1);
    let inLine = true;
    const leave = () => {
      if (inLine) waiting.set(name, waiting.get(name) - 1);
      inLine = false;
    };
    try {
      await oneAtATime('strata:' + name, signal, async () => {
        leave();
        if (!have(x.part, x.dir, x.exe)) await put(x, (phase, n) => tell(phase, done + n, name), signal, () => waiting.get(name) > 0);
      });
    } finally {
      leave();
    }
    done += size;
  }
}

// 다 지운다(Strata 로 돌리는 모델이 하나도 남지 않았을 때)
async function remove() {
  await sweep([linkOf(paths.tmpDir()), paths.marksDir(), paths.componentsDir(), path.dirname(paths.controlDir('x')), paths.downloadsDir(), paths.homeDir(), paths.cacheDir(), paths.runDir(), paths.tmpDir()]);
}

// 놓다 만 폴더와, 이 앱이 더는 쓰지 않는 옛 판을 치운다(앱을 켤 때 한 번). 옛 판은 새 판을 놓은 뒤에만 지운다.
// 지금 목록에 있는 것은 이 드라이버에 맞지 않아도 둔다: 드라이버를 되돌린 PC 에서 켤 때마다 쓰던 것을 지우고 다시 받게 된다
async function cleanupStale() {
  const clean = async (root, current, ready) => {
    for (const name of await fsp.readdir(root).catch(() => [])) if (!current.includes(name) && (name.startsWith('.tmp-') || (ready && !name.startsWith('.')))) await sweep([path.join(root, name)]);
  };
  await clean(path.dirname(paths.controlDir('x')), [CONTROL.version], have(CONTROL, paths.controlDir(CONTROL.version), 'python\\python.exe'));
  for (const [engine, { packs, dir, exe }] of Object.entries(catalog.engines)) {
    const ready = packs.some((p) => have(p, engineDir(engine, p), exe));
    await clean(path.join(paths.componentsDir(), ...dir.split('/')), packs.map((p) => p.folder), ready);
  }
}

module.exports = { probe, choose, look, pc, env, tmpDir, python, controlDir: () => paths.controlDir(CONTROL.version), missing, isReady, ensure, forget, remove, cleanupStale, custom, note };

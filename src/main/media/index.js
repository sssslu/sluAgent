// 미디어(이미지 · 영상 · 소리) 쪽 창구. main.js 는 이 파일만 부른다.
//   엔진 설치(runtime) · 모델 목록(catalog) · 모델 설치와 기록(install, store) · 가진 파일 가져오기(adopt)
//   만들기(queue → jobs → sd / audio) · 결과(outputs)
// 화면에 알릴 일은 init 에서 받은 send(채널, 내용) 로 보낸다: media:engine, media:pull, media:queue, media:job, media:changed
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const paths = require('./paths');
const runtime = require('./runtime');
const proc = require('./proc');
const gpu = require('./gpu');
const catalog = require('./catalog');
const store = require('./store');
const install = require('./install');
const sd = require('./sd');
const audio = require('./audio');
const audiocatalog = require('./audiocatalog');
const jobs = require('./jobs');
const queue = require('./queue');
const outputs = require('./outputs');
const loras = require('./loras');
const adopt = require('./adopt');
const { writeZip } = require('./zip');
const hardware = require('../hardware');
const { cancel: cancelPull, cancelled: discarded } = require('../abort');
const { sha256File } = require('../engine/fetchfile');
const { again } = require('../again');
const MediaFit = require('../../shared/mediafit');

let send = () => {};
let engine = null; // 대화 엔진(engine/index.js)
let chatting = () => false; // 답하는 중인 대화가 있는가(main.js) — 보낼 준비를 하느라 아직 엔진을 붙잡지 않은 때도 참이다
let ready = null;
const engineJobs = new Map(); // 엔진 id -> AbortController
const pulls = new Map(); // 모델 id -> { plan, state, ctrl }

// 처음 한 번: 지난번에 남은 대기열을 읽고, 지난 실행이 남긴 엔진 프로세스와 설치하다 만 폴더를 치운다
//   onQueue(상태): 대기열이 달라질 때마다(main.js 가 절전 막기 · 뒤에서 만들기에 쓴다)
function init(opts = {}) {
  if (opts.send) send = opts.send;
  if (opts.engine) engine = opts.engine;
  if (opts.chatting) chatting = opts.chatting;
  if (opts.userData) catalog.init(opts.userData);
  if (ready) return ready;
  jobs.setEmitter((ch, payload) => send(ch, payload));
  sd.configure({ lowVram });
  // 작업을 시작한 때부터 쓰는 중으로 친다. 예전에는 엔진이 돌기 시작해야 쓰는 중이어서, 대화 모델을 내리는 몇 초 사이에
  // 대화를 보내면 두 모델이 함께 올라가 메모리가 넘칠 수 있었다.
  gpu.register('sd', { busy: () => sd.busy() || jobs.busyWith('sd'), release: () => sd.stop() });
  gpu.register('audio', { busy: () => audio.busy() || jobs.busyWith('audio'), release: () => audio.stop() });
  if (engine) {
    gpu.register('chat', {
      busy: () => chatting() || engine.busy(),
      release: async () => {
        for (const m of await engine.loaded()) await engine.unload(m.name);
        await engine.released?.(); // 내리는 중이던 것이 그래픽카드 메모리를 다 돌려줄 때까지
      },
    });
    if (engine.addProcs) engine.addProcs({ names: ['sd-server*', 'audiocpp_server*'], pids: () => proc.pids() });
  }
  ready = (async () => {
    const emit = (state) => {
      send('media:queue', state);
      if (opts.onQueue) opts.onQueue(state);
    };
    const rest = async () => {
      await sd.stop();
      await audio.stop();
    };
    await queue.init({ emit, rest }).catch(() => {});
    await proc.sweepOrphans().catch(() => {});
    await runtime.cleanupStale().catch(() => {});
    await loras.cleanupStale().catch(() => {});
    await install.cleanupStale().catch(() => {});
    await fsp.rm(paths.runDir(), { recursive: true, force: true }).catch(() => {});
  })();
  // 오래 걸릴 수 있어 기다리지 않는다
  ready
    .then(async () => {
      for (const id of runtime.IDS) if (await runtime.recheckGpu(id)) send('media:changed', { engines: true });
      await outputs.cleanup();
    })
    .catch(() => {});
  return ready;
}

// 이 모델의 파일을 전부 합친 것이 그래픽카드 메모리에 한꺼번에 들어가지 않는가.
// 그러면 엔진을 "쓸 때만 그래픽카드에 올리는" 방식으로 띄운다(sd.js 의 ensure). 그래픽카드 없이 도는 빌드에서는 뜻이 없다.
async function lowVram(m, p = {}) {
  const st = await runtime.status('sd');
  if (st.variant === 'cpu' || st.variant === 'custom') return false;
  const budget = hardware.budgetFor(await hardware.detect(), st.variant);
  const bytes = (m.files || []).reduce((n, f) => n + (f.size || 0), 0);
  const it = catalog.item(m.family) || { kind: m.kind };
  // 기본 크기보다 크게 부탁했으면 그 크기로 셈한다. 작아도 덜 잡지는 않는다(셈에 없는 영상 길이가 길 수 있다)
  const asked = p.width && p.height ? MediaFit.workBytes({ ...it, defaults: { ...it.defaults, width: p.width, height: p.height } }) : 0;
  return needsOffload({ variant: st.variant, budget, bytes, work: Math.max(MediaFit.workBytes(it), asked) });
}
// bytes: 모델 파일을 전부 합친 크기, work: 만드는 동안 더 쓰는 메모리
function needsOffload({ variant, budget, bytes, work }) {
  if (variant === 'cpu' || variant === 'custom' || !budget || budget.mode !== 'gpu') return false;
  return bytes * 1.05 + work > MediaFit.usableVram(budget.vramBytes);
}

function applyConfig(cfg = {}) {
  // 대화 모델의 "쉬면 내리는 시간"을 같이 쓴다(0 = 내리지 않음)
  const minutes = Number.isFinite(cfg.idleMinutes) ? cfg.idleMinutes : 5;
  sd.configure({ idleSeconds: minutes > 0 ? minutes * 60 : 0 });
  audio.configure({ idleSeconds: minutes > 0 ? minutes * 60 : 0 });
}

// ---------- 엔진 ----------
async function status() {
  await init();
  return { engines: await runtime.statusAll(), job: jobs.state(), queue: queue.state(), outputsDir: paths.outputsRoot() };
}

function installEngine(id, { force = false } = {}) {
  runtime.spec(id);
  if (engineJobs.has(id)) return true;
  const ctrl = new AbortController();
  engineJobs.set(id, ctrl);
  let lastSent = 0;
  runtime
    .install(id, {
      force,
      signal: ctrl.signal,
      onProgress: (p) => {
        const now = Date.now();
        if (now - lastSent > 200 || p.phase !== 'download') {
          lastSent = now;
          send('media:engine', p);
        }
      },
    })
    .then(() => send('media:engine', { id, phase: 'done', percent: 100 }))
    .catch((e) => send('media:engine', { id, phase: 'error', cancelled: ctrl.signal.aborted, kept: ctrl.signal.aborted && !discarded(ctrl.signal), error: String((e && e.message) || e) }))
    .finally(() => {
      engineJobs.delete(id);
      send('media:changed', { engines: true });
    });
  send('media:changed', { engines: true });
  return true;
}

// 엔진을 처음부터 다시 받는다(파일이 깨졌을 때). 떠 있는 엔진은 파일을 잡고 있으므로 먼저 끈다 — 두 엔진이 같은 런타임 파일을 쓰므로 둘 다 끈다.
async function reinstallEngine(id) {
  runtime.spec(id);
  const st = await runtime.status(id);
  if (st.build === 'custom') throw new Error('따로 지정한 실행 파일을 쓰는 중이라 다시 설치할 것이 없습니다.');
  if (queue.active()) throw new Error('만드는 중에는 엔진을 다시 설치할 수 없습니다. 끝나거나 중지한 뒤에 하세요.');
  await sd.stop();
  await audio.stop();
  return installEngine(id, { force: true });
}

// 엔진이 마지막으로 남긴 말(떠 있으면 메모리에서, 아니면 지난 실행의 로그 파일에서)
async function engineLog(id, n = 80) {
  runtime.spec(id);
  const live = id === 'sd' ? sd.logTail(n) : audio.logTail(n);
  if (live.length) return live.join('\n');
  try {
    const text = await fsp.readFile(path.join(paths.logsDir(), `${id}-last.log`), 'utf8');
    return text.split(/\r?\n/).filter(Boolean).slice(-n).join('\n');
  } catch {
    return '';
  }
}

// 화면에서 열 수 있는 폴더
function folderOf(which) {
  if (which === 'loras') return loras.dir();
  if (which === 'models') return path.join(paths.root(), 'models');
  if (which === 'logs') return paths.logsDir();
  if (which === 'outputs') return paths.outputsRoot();
  throw new Error('알 수 없는 폴더: ' + which);
}

function cancelEngine(id) {
  const c = engineJobs.get(id);
  if (c) cancelPull(c);
  return true;
}

// ---------- 모델 목록 ----------
// 이미지 · 영상 목록(Hugging Face 에서 새로 받는다)에 소리 목록(앱에 구워 둔 것)을 붙여서 준다
const withAudio = (data) => ({ ...data, items: [...data.items, ...audiocatalog.items()] });

async function getCatalog() {
  const data = catalog.cached();
  const stale = catalog.isStale(data);
  if (stale) listing.run({ auto: true }).catch(() => {});
  return { data: withAudio(data), stale };
}

const listing = again(
  async ({ auto }) => {
    send('media:catalog', { loading: true, auto });
    try {
      const data = withAudio(await catalog.refresh({ log: (m) => send('media:catalog', { loading: true, auto, message: m }) }));
      send('media:catalog', { loading: false, data });
      return data;
    } catch (e) {
      send('media:catalog', { loading: false, error: String((e && e.message) || e) });
      throw e;
    }
  },
  { partial: catalog.partial, waits: [30, 60, 180] }
);

// ---------- 설치된 모델 ----------
const models = (kind) => store.list(kind);

const pullState = (p) => ({ ...p.state });
// 받는 중인 모델들(except 는 빼고, 취소한 것도 빼고)이 쓸 파일
const wantedRels = (engineId, except) => [...pulls.values()].filter((p) => p !== except && p.plan.engine === engineId && !p.ctrl.signal.aborted).flatMap((p) => p.plan.files.map((f) => f.rel));

// local: 이 PC 에 이미 있는 파일들(adopt.js) — 그것은 받지 않고 가져온다
function installModel(itemId, quant, { local = null } = {}) {
  const it = catalog.item(String(itemId)) || audiocatalog.item(String(itemId));
  if (!it) throw new Error('목록에 없는 모델입니다.');
  if (it.unavailable && !local) throw new Error(it.unavailable);
  const plan = it.engine === 'audio' ? audiocatalog.plan(it, quant) : install.sdPlan(it, quant, local);
  const cur = pulls.get(plan.id);
  if (cur) return pullState(cur);
  const p = { plan, ctrl: new AbortController(), state: { id: plan.id, item: it.id, kind: it.kind, name: it.name, quant: plan.quant, phase: 'prepare', file: '', percent: 0, completed: 0, total: 0, index: 0, count: plan.files.length } };
  pulls.set(plan.id, p);
  let lastSent = 0;
  install
    .run(
      plan,
      (ev) => {
        const moved = ev.phase !== p.state.phase;
        Object.assign(p.state, { phase: ev.phase, file: ev.file, percent: ev.percent, completed: ev.completed, total: ev.total, index: ev.index, count: ev.count, waiting: !!ev.waiting });
        const now = Date.now();
        if (moved || now - lastSent > 200) {
          lastSent = now;
          send('media:pull', pullState(p));
        }
      },
      p.ctrl.signal,
      () => wantedRels(plan.engine, p)
    )
    .then(() => {
      pulls.delete(plan.id);
      send('media:pull', { ...pullState(p), phase: 'done', percent: 100, done: true, ok: true });
    })
    .catch(async (e) => {
      pulls.delete(plan.id);
      const cancelled = p.ctrl.signal.aborted;
      const left = cancelled ? 0 : await install.leftover(plan, wantedRels(plan.engine)).catch(() => 0); // 실패했으면 받던 것이 남는다(이어받는다)
      if (left) failedPlans.set(plan.id, plan);
      send('media:pull', { ...pullState(p), done: true, ok: false, cancelled, kept: cancelled && !discarded(p.ctrl.signal), error: cancelled ? '취소됨' : String((e && e.message) || e), left });
    })
    .finally(() => send('media:changed', { models: true }));
  return pullState(p);
}

// 실패한 설치가 남긴 파일을 지운다
const failedPlans = new Map(); // 모델 id → 그때의 계획
async function dropLeftover(id) {
  const plan = failedPlans.get(id);
  if (!plan || pulls.has(id)) return;
  await install.dropLeftover(plan, wantedRels(plan.engine));
  failedPlans.delete(id);
}

function cancelInstall(id) {
  const p = pulls.get(String(id));
  if (p) cancelPull(p.ctrl);
  return true;
}

const installs = () => [...pulls.values()].map(pullState);
// 무엇이든 받는 중인가(엔진 · 모델 · LoRA)
const downloading = () => pulls.size > 0 || engineJobs.size > 0 || !!loraPull;

async function removeModel(id) {
  if (queue.uses(id)) throw new Error('이 모델로 만드는 중이거나 대기열에 있어서 제거할 수 없습니다. 만들기 화면에서 먼저 중지하세요.');
  if (pulls.has(String(id))) throw new Error('이 모델의 파일을 받는 중입니다. 받기를 취소하거나 끝난 뒤에 제거하세요.');
  const m = await store.get(String(id), { sure: true });
  // 올라가 있을 수 있으니 엔진을 먼저 끈다(파일을 잡고 있으면 지워지지 않는다)
  if (m && m.engine === 'sd' && !sd.busy()) await sd.stop();
  if (m && m.engine === 'audio' && !audio.busy()) await audio.stop();
  // 받는 중인 모델은 아직 기록이 없다. 이미 있다고 센 파일(같이 쓰는 글 인코더 · VAE)을 지우면 다 받고도 "파일 없음"이 된다
  try {
    return await store.remove(String(id), m ? wantedRels(m.engine) : []);
  } finally {
    send('media:changed', { models: true });
  }
}

// ---------- LoRA ----------
let loraPull = null; // { ctrl, state: { spec, phase, file, completed, total, percent } }
const listLoras = () => loras.list();
async function importLoraFile(file) {
  const rec = await loras.importFile(file);
  send('media:changed', { loras: true });
  return rec;
}
async function importLoraHF(spec) {
  if (loraPull) throw new Error('LoRA 를 받는 중입니다. 끝난 뒤에 다시 하세요.');
  const ctrl = new AbortController();
  const state = { spec: String(spec || ''), phase: 'prepare', file: '', completed: 0, total: 0, percent: 0 };
  loraPull = { ctrl, state };
  let last = 0;
  let lastPhase = '';
  try {
    const rec = await loras.importHF(spec, {
      signal: ctrl.signal,
      onProgress: (p) => {
        Object.assign(state, p);
        if (p.phase !== lastPhase || Date.now() - last > 200) {
          last = Date.now();
          lastPhase = p.phase;
          send('media:loraPull', { ...state, active: true });
        }
      },
    });
    if (!rec.choose) send('media:changed', { loras: true });
    return rec;
  } catch (e) {
    if (ctrl.signal.aborted) return { cancelled: true }; // 사용자가 멈춘 것은 오류가 아니다
    throw e;
  } finally {
    loraPull = null;
    send('media:loraPull', { active: false });
  }
}
function cancelLoraImport() {
  if (loraPull) cancelPull(loraPull.ctrl);
  return true;
}
const loraPullState = () => (loraPull ? { ...loraPull.state, active: true } : { active: false });
async function removeLora(file) {
  if (queue.usesLora(String(file))) throw new Error('만들기 대기열에 있는 것이 이 LoRA 를 씁니다. 다 만들거나 대기를 취소한 뒤에 지우세요.');
  await loras.remove(String(file));
  send('media:changed', { loras: true });
  return true;
}

// ---------- 만들기 ----------
async function generate(payload) {
  await init();
  return queue.add(payload || {});
}
const control = (action, id) => queue.control(String(action), id);
const job = () => jobs.state();

// ---------- 결과 ----------
const listOutputs = (kind, want) => outputs.list(String(kind), want || {});
const outputIds = (kind, want) => outputs.ids(String(kind), want || {});
const outputNear = (kind, id, want) => outputs.near(String(kind), String(id), want || {});
const idList = (v) => (Array.isArray(v) ? v : [v]).map(String);

// 즐겨찾기 · 보관 · 휴지통 표시를 바꾼다 → 바꾼 수
async function markOutputs(kind, ids, patch) {
  const list = idList(ids);
  try {
    return await outputs.mark(String(kind), list, patch || {});
  } finally {
    // 하나가 안 되었어도 나머지는 바뀌었다
    if (patch && patch.trashed) queue.forget(kind, (await Promise.all(list.map((id) => outputs.get(String(kind), id)))).filter((r) => r && r.trashedAt).map((r) => r.id));
    send('media:changed', { outputs: kind });
  }
}

// 휴지통에 든 것을 완전히 지운다 → { removed: 지운 수, locked: 다른 프로그램이 쓰고 있어 지우지 못한 수 }
async function purgeOutputs(kind, ids) {
  const r = await outputs.purge(String(kind), idList(ids));
  queue.forget(kind, r.removed);
  if (r.removed.length) send('media:changed', { outputs: kind });
  return { removed: r.removed.length, locked: r.locked };
}

// 고른 결과들의 파일(없어진 것은 뺀다)
async function outputFiles(kind, ids) {
  const names = new Set(await fsp.readdir(paths.outputsDir(String(kind))).catch(() => [])); // 파일마다 있는지 물으면 수천 장에 수십 초가 걸린다
  const out = [];
  for (const id of idList(ids)) {
    const r = await outputs.get(String(kind), id);
    if (r && names.has(r.file)) out.push({ rec: r, file: outputs.fileOf(r) });
  }
  if (!out.length) throw new Error('파일을 찾을 수 없습니다.');
  return out;
}

// 고른 결과들을 ZIP 하나로 묶는다(만든 날마다 폴더 하나) → 묶은 수
async function zipOutputs(kind, ids, dest, signal) {
  const files = await outputFiles(kind, ids);
  await writeZip(dest, files.map(({ rec, file }) => ({ name: `${rec.day}/${rec.file}`, file, time: rec.createdAt })), { signal });
  return files.length;
}

// 만들 때 넣은 그림
async function sourceBytes(kind, file) {
  const hit = outputs.resolveUrl(`${outputs.SCHEME}://src/${kind}/${encodeURIComponent(String(file))}`);
  if (!hit) throw new Error('넣었던 그림을 찾을 수 없습니다.');
  return fsp.readFile(hit.file).catch(() => {
    throw new Error('넣었던 그림이 남아 있지 않습니다.');
  });
}

async function outputFile(kind, id) {
  const r = await outputs.get(String(kind), String(id));
  if (!r) throw new Error('결과를 찾을 수 없습니다.');
  const file = outputs.fileOf(r);
  if (!fs.existsSync(file)) throw new Error('파일이 없습니다.');
  return { rec: r, file };
}

// 다른 쪽(대화)이 메모리를 쓰려고 한다: 미디어 엔진을 비운다. 만드는 중이거나 이어서 만들 것이 있으면 code: 'busy' 오류
async function yieldTo(name) {
  if (queue.working()) throw Object.assign(new Error(queue.busyText()), { code: 'busy' });
  return gpu.claim(name);
}

// ---------- 가진 모델 파일 가져오기 ----------
const adoptPlaces = () => adopt.places();
const adoptScan = (dir) => adopt.scan(String(dir || ''));
// keys: adoptScan 이 돌려준 것 가운데 고른 것들. 모델의 진행은 보통 설치와 같이 media:pull 로 알린다
async function adoptRun(keys) {
  for (const it of idList(keys).map(adopt.get).filter(Boolean)) {
    if (it.kind !== 'lora') {
      installModel(it.item, it.quant, { local: it.local });
      continue;
    }
    if ((await sha256File(it.file)) !== it.sha256) throw new Error('가진 파일이 원본과 다릅니다: ' + path.basename(it.file));
    await loras.importFile(it.file, { link: true, name: it.saveAs }); // 이름이 바뀌어 있던 파일이라도 앱이 찾는 이름으로 둔다
    send('media:changed', { loras: true });
  }
  return true;
}

async function shutdown() {
  listing.stop();
  if (loraPull) loraPull.ctrl.abort();
  for (const c of engineJobs.values()) c.abort();
  for (const p of pulls.values()) p.ctrl.abort();
  const closed = queue.close();
  await proc.stopAll();
  proc.killAllSync();
  await closed;
}

module.exports = {
  needsOffload,
  reinstallEngine,
  engineLog,
  folderOf,
  listLoras,
  importLoraFile,
  importLoraHF,
  cancelLoraImport,
  loraPullState,
  removeLora,
  init,
  applyConfig,
  status,
  installEngine,
  cancelEngine,
  getCatalog,
  refreshCatalog: () => listing.run(),
  models,
  installModel,
  cancelInstall,
  dropLeftover,
  installs,
  downloading,
  removeModel,
  generate,
  control,
  job,
  queue: queue.state,
  listOutputs,
  outputIds,
  outputNear,
  markOutputs,
  purgeOutputs,
  outputFile,
  outputFiles,
  zipOutputs,
  sourceBytes,
  adoptPlaces,
  adoptScan,
  adoptRun,
  yieldTo,
  shutdown,
  pids: () => proc.pids(),
  busy: queue.active,
  outputs,
  paths,
};

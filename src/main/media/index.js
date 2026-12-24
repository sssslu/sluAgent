// 미디어(이미지 · 영상 · 소리) 쪽 창구. main.js 는 이 파일만 부른다.
//   엔진 설치(runtime) · 모델 목록(catalog) · 모델 설치와 기록(install, store) · 만들기(jobs → sd / audio) · 결과(outputs)
// 화면에 알릴 일은 init 에서 받은 send(채널, 내용) 로 보낸다: media:engine, media:pull, media:job, media:changed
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
const outputs = require('./outputs');
const loras = require('./loras');
const hardware = require('../hardware');
const MediaFit = require('../../shared/mediafit');

let send = () => {};
let engine = null; // 대화 엔진(engine/index.js)
let ready = null;
const engineJobs = new Map(); // 엔진 id -> AbortController
const pulls = new Map(); // 모델 id -> { state, ctrl }

// 처음 한 번: 지난 실행이 남긴 엔진 프로세스와 설치하다 만 폴더를 치운다
function init(opts = {}) {
  if (opts.send) send = opts.send;
  if (opts.engine) engine = opts.engine;
  if (opts.userData) catalog.init(opts.userData);
  if (ready) return ready;
  jobs.setEmitter((ch, payload) => send(ch, payload));
  sd.configure({ lowVram });
  // 작업을 시작한 때부터 쓰는 중으로 친다. 예전에는 엔진이 돌기 시작해야 쓰는 중이어서, 대화 모델을 내리는 몇 초 사이에
  // 대화를 보내면 두 모델이 함께 올라가 메모리가 넘칠 수 있었다.
  gpu.register('sd', { busy: () => sd.busy() || jobs.busyWith('sd'), release: () => sd.stop(), busyText: '이미지(영상)를 만드는 중입니다. 끝나거나 중지한 뒤에 다시 하세요.' });
  gpu.register('audio', { busy: () => audio.busy() || jobs.busyWith('audio'), release: () => audio.stop(), busyText: '소리를 만드는 중입니다. 끝나거나 중지한 뒤에 다시 하세요.' });
  if (engine) {
    gpu.register('chat', {
      busy: () => engine.busy(),
      release: async () => {
        for (const m of await engine.loaded()) await engine.unload(m.name);
      },
      busyText: '대화 모델이 답하는 중입니다. 답이 끝난 뒤에 다시 하세요.',
    });
    if (engine.addProcs) engine.addProcs({ names: ['sd-server*', 'audiocpp_server*'], pids: () => proc.pids() });
  }
  ready = (async () => {
    await proc.sweepOrphans().catch(() => {});
    await runtime.cleanupStale().catch(() => {});
    await fsp.rm(paths.runDir(), { recursive: true, force: true }).catch(() => {});
  })();
  return ready;
}

// 이 모델의 파일을 전부 합친 것이 그래픽카드 메모리에 한꺼번에 들어가지 않는가.
// 그러면 엔진을 "쓸 때만 그래픽카드에 올리는" 방식으로 띄운다(sd.js 의 ensure). 그래픽카드 없이 도는 빌드에서는 뜻이 없다.
async function lowVram(m) {
  const st = await runtime.status('sd');
  if (st.variant === 'cpu' || st.variant === 'custom') return false;
  const budget = hardware.budgetFor(await hardware.detect(), st.variant);
  const bytes = (m.files || []).reduce((n, f) => n + (f.size || 0), 0);
  return needsOffload({ variant: st.variant, budget, bytes, work: MediaFit.workBytes(catalog.item(m.family) || { kind: m.kind }) });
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
  return { engines: await runtime.statusAll(), job: jobs.state(), outputsDir: paths.outputsRoot() };
}

function installEngine(id) {
  runtime.spec(id);
  if (engineJobs.has(id)) return true;
  const ctrl = new AbortController();
  engineJobs.set(id, ctrl);
  let lastSent = 0;
  runtime
    .install(id, {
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
    .catch((e) => send('media:engine', { id, phase: 'error', cancelled: ctrl.signal.aborted, error: String((e && e.message) || e) }))
    .finally(() => {
      engineJobs.delete(id);
      send('media:changed', { engines: true });
    });
  send('media:changed', { engines: true });
  return true;
}

// 엔진을 지우고 다시 받는다(파일이 깨졌을 때). 엔진이 떠 있으면 파일이 잠겨 있으므로 먼저 끈다.
async function reinstallEngine(id) {
  runtime.spec(id);
  const st = await runtime.status(id);
  if (st.build === 'custom') throw new Error('따로 지정한 실행 파일을 쓰는 중이라 다시 설치할 것이 없습니다.');
  if (jobs.busy()) throw new Error('만드는 중에는 엔진을 다시 설치할 수 없습니다. 끝나거나 중지한 뒤에 하세요.');
  if (id === 'sd') await sd.stop();
  else if (id === 'audio') await audio.stop();
  return installEngine(id);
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
  if (c) c.abort();
  return true;
}

// ---------- 모델 목록 ----------
// 이미지 · 영상 목록(Hugging Face 에서 새로 받는다)에 소리 목록(앱에 구워 둔 것)을 붙여서 준다
const withAudio = (data) => ({ ...data, items: [...data.items, ...audiocatalog.items()] });

async function getCatalog() {
  const data = catalog.cached();
  const stale = catalog.isStale(data);
  if (stale) refreshCatalog().catch(() => {});
  return { data: withAudio(data), stale };
}

async function refreshCatalog() {
  send('media:catalog', { loading: true });
  try {
    const data = withAudio(await catalog.refresh({ log: (m) => send('media:catalog', { loading: true, message: m }) }));
    send('media:catalog', { loading: false, data });
    return data;
  } catch (e) {
    send('media:catalog', { loading: false, error: String((e && e.message) || e) });
    throw e;
  }
}

// ---------- 설치된 모델 ----------
const models = (kind) => store.list(kind);

const pullState = (p) => ({ ...p.state });

function installModel(itemId, quant) {
  const it = catalog.item(String(itemId)) || audiocatalog.item(String(itemId));
  if (!it) throw new Error('목록에 없는 모델입니다.');
  if (it.unavailable) throw new Error(it.unavailable);
  const plan = it.engine === 'audio' ? audiocatalog.plan(it, quant) : install.sdPlan(it, quant);
  const cur = pulls.get(plan.id);
  if (cur) return pullState(cur);
  const p = { ctrl: new AbortController(), state: { id: plan.id, item: it.id, kind: it.kind, name: it.name, quant: plan.quant, phase: 'prepare', file: '', percent: 0, completed: 0, total: 0, index: 0, count: plan.files.length } };
  pulls.set(plan.id, p);
  let lastSent = 0;
  install
    .run(
      plan,
      (ev) => {
        Object.assign(p.state, { phase: ev.phase, file: ev.file, percent: ev.percent, completed: ev.completed, total: ev.total, index: ev.index, count: ev.count, waiting: !!ev.waiting });
        const now = Date.now();
        if (now - lastSent > 200) {
          lastSent = now;
          send('media:pull', pullState(p));
        }
      },
      p.ctrl.signal
    )
    .then(() => {
      pulls.delete(plan.id);
      send('media:pull', { ...pullState(p), phase: 'done', percent: 100, done: true, ok: true });
    })
    .catch((e) => {
      pulls.delete(plan.id);
      const cancelled = p.ctrl.signal.aborted;
      send('media:pull', { ...pullState(p), done: true, ok: false, cancelled, error: cancelled ? '취소됨' : String((e && e.message) || e) });
    })
    .finally(() => send('media:changed', { models: true }));
  return pullState(p);
}

function cancelInstall(id) {
  const p = pulls.get(String(id));
  if (p) p.ctrl.abort();
  return true;
}

const installs = () => [...pulls.values()].map(pullState);

async function removeModel(id) {
  const j = jobs.state();
  if (j && j.status === 'running' && j.model === id) throw new Error('이 모델로 만드는 중에는 제거할 수 없습니다. 먼저 중지하세요.');
  const m = await store.get(String(id));
  // 올라가 있을 수 있으니 엔진을 먼저 끈다(파일을 잡고 있으면 지워지지 않는다)
  if (m && m.engine === 'sd' && !sd.busy()) await sd.stop();
  if (m && m.engine === 'audio' && !audio.busy()) await audio.stop();
  const r = await store.remove(String(id));
  send('media:changed', { models: true });
  return r;
}

// ---------- 만들기 ----------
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
  if (loraPull) loraPull.ctrl.abort();
  return true;
}
const loraPullState = () => (loraPull ? { ...loraPull.state, active: true } : { active: false });
async function removeLora(file) {
  await loras.remove(String(file));
  send('media:changed', { loras: true });
  return true;
}

const generate = (payload) => jobs.start(payload);
const cancel = () => jobs.cancel();
const job = () => jobs.state();

// ---------- 결과 ----------
const listOutputs = (kind, page) => outputs.list(String(kind), page || {});

async function removeOutput(kind, id) {
  const ok = await outputs.remove(String(kind), String(id));
  if (ok) send('media:changed', { outputs: kind });
  return ok;
}

async function outputFile(kind, id) {
  const r = await outputs.get(String(kind), String(id));
  if (!r) throw new Error('결과를 찾을 수 없습니다.');
  const file = outputs.fileOf(r);
  if (!fs.existsSync(file)) throw new Error('파일이 없습니다.');
  return { rec: r, file };
}

// 다른 쪽(대화)이 메모리를 쓰려고 한다: 미디어 엔진을 비운다. 만드는 중이면 code: 'busy' 오류
const yieldTo = (name) => gpu.claim(name);

async function shutdown() {
  if (loraPull) loraPull.ctrl.abort();
  for (const c of engineJobs.values()) c.abort();
  for (const p of pulls.values()) p.ctrl.abort();
  jobs.cancel();
  await proc.stopAll();
  proc.killAllSync();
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
  refreshCatalog,
  models,
  installModel,
  cancelInstall,
  installs,
  removeModel,
  generate,
  cancel,
  job,
  listOutputs,
  removeOutput,
  outputFile,
  yieldTo,
  shutdown,
  pids: () => proc.pids(),
  busy: () => jobs.busy(),
  logTail: (id, n) => (id === 'sd' ? sd.logTail(n) : id === 'audio' ? audio.logTail(n) : []),
  outputs,
  paths,
};

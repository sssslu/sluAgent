// 만들기 대기열: 요청을 차례로 만든다. 이미지 · 영상 · 소리가 한 줄에 선다(같은 메모리를 쓰므로 한 번에 하나).
//   요청 하나 = 묶음 하나(같은 설정으로 N장). 시드를 1씩 올려 가며 한 장씩 만들고, 한 장이 끝날 때마다 저장한다.
//   media\queue\<묶음 id>.json 에 요청(넣은 그림까지)을, media\queue\queue.json 에 차례와 어디까지 만들었는지를 적어 둔다.
//   앱을 껐다 켜도 남은 것은 그대로 있다. 다만 켜자마자 그래픽카드를 차지하지 않게, 멈춘 채로 기다린다.
const fsp = require('fs/promises');
const path = require('path');
const paths = require('./paths');
const jobs = require('./jobs');
const outputs = require('./outputs');
const { writeFileAtomic } = require('../atomic');

const MAX_COUNT = 9999; // 한 번에 예약할 수 있는 장수
const MAX_FAILS = 3; // 잇달아 이만큼 실패하면 멈춘다
const MiB = 1024 * 1024;
const SPARE = 1024 * MiB; // 예약할 때 남겨 둘 디스크 공간
const LOW = 512 * MiB; // 이만큼도 남지 않으면 만들다가 멈춘다
const SEEDS = 2147483647;
const LISTED = 20; // 화면에 보일 묶음 수
const SHOWN = 4; // 끝난 뒤 크게 보일 결과 수(모두는 갤러리에 있다)
const TROUBLES = 20; // 남겨 둘 실패 알림 수
const CLOSED = '앱이 꺼지면서 멈췄습니다.';

// batches: 남은 묶음들(맨 앞이 지금 것), troubles: 만들지 못한 것이 있는 묶음들(사용자가 볼 때까지 남긴다)
let st = { paused: false, reason: '', batches: [], troubles: [] };
let on = false; // 만드는 중이거나, 저절로 다음 것을 만들 것인가
let now = null; // 지금 만드는 묶음
let ended = Promise.resolve();
let closing = false;
let streak = { all: 0, id: '', mine: 0 }; // 잇달아 실패한 수: 전체에서 · 지금 묶음에서
let made = { id: '', list: [] }; // 지금 묶음에서 만든 것(마지막 몇 개)
let loaded = { id: '', payload: null }; // 지금 묶음의 요청
const times = new Map(); // 같은 설정(sig) -> 걸린 시간들(최근 8개)
let writing = Promise.resolve();
// emit(상태): 화면에 알린다, rest(): 엔진이 올려 둔 모델을 내린다, free(): 남은 디스크(바이트)
let hooks = {
  emit: () => {},
  rest: async () => {},
  free: async () => {
    try {
      const s = await fsp.statfs(paths.ensure(paths.outputsRoot()));
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return Infinity; // 알 수 없으면 막지 않는다
    }
  },
};

const stateFile = () => path.join(paths.queueDir(), 'queue.json');
const requestFile = (id) => path.join(paths.queueDir(), id + '.json');
const leftOf = (b) => b.total - b.next;
const waiting = () => st.batches.reduce((n, b) => n + leftOf(b), 0) - (now ? 1 : 0);
const changed = () => hooks.emit(state());
const unhalt = () => Object.assign(st, { paused: false, reason: '' });
const halt = (reason) => Object.assign(st, { paused: true, reason });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 디스크 ----------
// 부른 차례대로 하나씩
function inTurn(fn) {
  const job = writing.then(fn);
  writing = job.catch(() => {});
  return job;
}
// 적지 못해도 만들기는 계속한다(다음에 켰을 때 이어지지 않을 뿐이다)
function save() {
  const text = JSON.stringify({ version: 1, ...st });
  return inTurn(() => {
    paths.ensure(paths.queueDir());
    return writeFileAtomic(stateFile(), text);
  }).catch(() => {});
}

// 읽기: 백신 등이 잠깐 잡고 있을 수 있어 몇 번 다시 해 본다. 없는 파일이면 바로 null, 끝내 못 읽으면 오류
async function readJson(file) {
  for (let i = 0; ; i++) {
    try {
      return JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      if (i >= 3) throw e;
      await sleep(150);
    }
  }
}

const isBatch = (b) => !!b && typeof b.id === 'string' && typeof b.model === 'string' && typeof b.kind === 'string' && Number.isInteger(b.next) && Number.isInteger(b.total) && !!b.params;

// 앱을 켤 때 한 번: 지난번에 남은 것을 읽는다
async function init(h = {}) {
  hooks = { ...hooks, ...h };
  const names = await fsp.readdir(paths.queueDir()).catch(() => []);
  const ids = names.filter((n) => /^\d{8}-\d{6}-[0-9a-f]{4}\.json$/.test(n)).map((n) => n.slice(0, -5)).sort();
  const j = await readJson(stateFile()).catch(() => null);
  const sound = !!j && j.version === 1 && Array.isArray(j.batches);
  let left = [];
  if (sound) left = j.batches.filter((b) => isBatch(b) && ids.includes(b.id));
  // 차례를 적은 파일이 없거나 깨졌다(전원이 나갔다 등): 요청 파일들로 다시 만든다. 이름 차례가 넣은 차례다
  else for (const id of ids) left.push(((await readJson(requestFile(id)).catch(() => null)) || {}).batch);
  left = left.filter(isBatch);
  // 결과를 저장한 바로 뒤에 앱이 죽었으면 여기에는 아직 적히지 않았다: 이미 만든 장을 또 만들지 않게 맞춘다
  for (const b of sound ? left.slice(0, 1) : left) {
    const have = await outputs.ofBatch(b.kind, b.id);
    b.next = Math.max(b.next, ...have.map((r) => r.nth + 1));
    b.done = Math.max(b.done, have.length);
  }
  left = left.filter((b) => leftOf(b) > 0);
  st = { paused: left.length > 0, reason: !left.length ? '' : sound && j.paused ? String(j.reason || '') : CLOSED, batches: left, troubles: sound && Array.isArray(j.troubles) ? j.troubles : [] };
  // 주인 없는 파일은 치운다. 차례를 제대로 읽지 못했으면 아무것도 지우지 않는다(남은 요청일 수 있다)
  if (sound) for (const n of names) if (n !== 'queue.json' && !left.some((b) => b.id + '.json' === n)) await fsp.rm(path.join(paths.queueDir(), n), { force: true }).catch(() => {});
}

// ---------- 넣기 ----------
// 결과 하나가 차지할 크기의 어림(넉넉하게)
function guessBytes(p) {
  if (p.kind === 'video') return Math.max(5 * MiB, Math.round(p.width * p.height * p.frames * 0.35));
  if (p.kind === 'image') return p.width * p.height * 3; // PNG 는 압축 전 크기를 넘지 않는다
  return 20 * MiB;
}
// 걸리는 시간이 비슷할 것들끼리 같은 값
const signature = (m, p) => JSON.stringify([m.id, p.task, p.width, p.height, p.steps, p.frames, p.fast, (p.loras || []).length, (p.refImages || []).length, p.text ? Math.ceil(p.text.length / 200) : 0, p.seconds]);

// 요청을 대기열에 넣는다(놀고 있으면 바로 시작한다). 잘못된 요청이면 오류 → { job, queue, ahead: 앞에 있던 수 }
async function add(payload) {
  const { m, p } = await jobs.prepare(payload);
  const unit = m.kind === 'image' ? '장' : '개';
  const total = m.kind === 'image' ? Math.min(MAX_COUNT, Math.max(1, Math.round(Number(payload.count)) || 1)) : 1;
  const guess = guessBytes(p);
  const held = st.batches.reduce((n, b) => n + leftOf(b) * (b.guess || 0), 0);
  const can = Math.floor(((await hooks.free()) - SPARE - held) / guess);
  if (total > can) throw new Error(can > 0 ? `남은 디스크 공간으로는 약 ${can.toLocaleString('ko-KR')}${unit}까지 예약할 수 있습니다. 공간을 비우거나 수를 줄여 주세요.` : '디스크에 남은 공간이 부족합니다. 공간을 비운 뒤 다시 하세요.');
  const { count, ...rest } = payload;
  const files = [...(p.loras || []).map((l) => l.file), ...(p.fastLora ? [p.fastLora.rel] : [])];
  const b = { id: outputs.newId(), at: Date.now(), kind: m.kind, engine: m.engine, model: m.id, modelName: m.name, total, next: 0, done: 0, failed: 0, error: '', elapsed: 0, seed: Number.isInteger(p.seed) ? p.seed : null, sig: signature(m, p), guess, loras: files, params: jobs.shownOf(p) };
  const written = inTurn(() => {
    paths.ensure(paths.queueDir());
    return writeFileAtomic(requestFile(b.id), JSON.stringify({ batch: b, payload: rest }));
  });
  if (st.batches.length) {
    // 차례가 오면 파일에서 읽는다: 다 적힌 것을 보고 넣는다
    await written.catch((e) => {
      throw new Error('대기열에 적어 두지 못했습니다: ' + String((e && e.message) || e));
    });
  } else {
    // 바로 시작한다(요청은 기억해 두었으니 적히기를 기다리지 않는다). 지난번 실패 알림은 이미 본 것으로 친다
    written.catch(() => {});
    st.troubles = [];
  }
  const ahead = waiting() + (now ? 1 : 0);
  if (!st.batches.length) loaded = { id: b.id, payload: rest };
  st.batches.push(b);
  save();
  pump();
  changed();
  return { job: jobs.state(), queue: state(), ahead };
}

function remove(b) {
  st.batches = st.batches.filter((x) => x !== b);
  if (loaded.id === b.id) loaded = { id: '', payload: null };
  inTurn(() => fsp.rm(requestFile(b.id), { force: true })).catch(() => {});
}

const titleOf = (b) => String(b.params.prompt || b.params.text || b.params.audioName || '').slice(0, 300);
const trouble = (b, failed, error) => (st.troubles = [...st.troubles, { id: b.id, at: Date.now(), kind: b.kind, modelName: b.modelName, title: titleOf(b), total: b.total, failed, error }].slice(-TROUBLES));

// ---------- 돌리기 ----------
function pump() {
  if (on || closing || st.paused || !st.batches.length) return;
  on = true;
  ended = loop()
    .catch((e) => {
      now = null;
      halt('뜻밖의 문제로 멈췄습니다: ' + String((e && e.message) || e)); // 같은 문제로 끝없이 되풀이하지 않게
    })
    .then(() => {
      on = false;
      if (!st.batches.length) {
        unhalt();
        streak = { all: 0, id: '', mine: 0 };
      }
      changed();
      pump(); // 끝나는 사이에 새로 들어온 것이 있으면
    });
}

async function loop() {
  let last = null; // 마지막으로 끝난 것 { b, r }. 이어서 만들 것이 있는 동안에는 "완료"를 알리지 않는다
  while (!closing && !st.paused && st.batches.length) {
    const b = st.batches[0];
    if (loaded.id !== b.id) {
      const req = await readJson(requestFile(b.id)).catch(() => null);
      if (closing || st.paused || st.batches[0] !== b) continue; // 읽는 사이에 멈췄거나 뺐다
      if (!req || !req.payload) {
        trouble(b, leftOf(b), '적어 둔 요청을 읽지 못했습니다.');
        remove(b);
        continue;
      }
      loaded = { id: b.id, payload: req.payload };
    }
    if (made.id !== b.id) made = { id: b.id, list: [] };
    const seed = b.seed === null ? undefined : (b.seed + b.next) % SEEDS;
    now = b;
    const run = jobs.run({ ...loaded.payload, seed }, { kind: b.kind, engine: b.engine, modelName: b.modelName, params: { ...b.params, seed }, batch: batchOf(b) });
    changed();
    const r = await run;
    now = null;
    last = { b, r };
    if (closing) break; // 끄느라 멈춘 것은 세지 않는다: 다음에 그 장부터 다시 만든다
    b.next++;
    b.elapsed += r.elapsedMs;
    if (r.status === 'done') {
      b.done++;
      streak = { all: 0, id: b.id, mine: 0 };
      made.list = [...made.list, ...r.outputs].slice(-SHOWN);
      times.set(b.sig, [...(times.get(b.sig) || []), r.elapsedMs].slice(-8));
    } else if (r.status === 'error') {
      b.failed++;
      b.error = r.error;
      streak = { all: streak.all + 1, id: b.id, mine: streak.id === b.id ? streak.mine + 1 : 1 };
    }
    if (r.status === 'error' && streak.all >= MAX_FAILS && (st.batches.length > 1 || leftOf(b) > 0)) {
      halt(`${MAX_FAILS}번 잇달아 실패해 멈췄습니다. 까닭: ${b.error}`);
      // 이 묶음에서 잇달아 실패한 것은 만들지 않은 것으로 되돌린다: 고친 뒤 이어가면 그것부터 다시 만든다
      if (!b.dropped) {
        b.next -= streak.mine;
        b.failed -= streak.mine;
      }
      streak = { all: 0, id: '', mine: 0 };
    }
    if (leftOf(b) <= 0) {
      if (b.failed) trouble(b, b.failed, b.error);
      remove(b);
    }
    if (!st.paused && st.batches.length && (await hooks.free()) < LOW) halt('디스크에 남은 공간이 부족해 멈췄습니다. 공간을 비운 뒤 이어가세요.');
    await save();
  }
  if (last) {
    show(last);
    changed();
  }
  // 멈춰 둔 동안에는 그래픽카드를 비워 둔다(게임이나 다른 일을 하려고 멈췄을 때가 많다)
  if (st.paused && !closing) await hooks.rest();
}

const batchOf = (b) => ({ id: b.id, index: b.next, total: b.total, done: b.done, failed: b.failed, error: b.error });

// 더 이어서 만들지 않을 때: 마지막 묶음에서 만든 것들을 끝난 모습으로 보여 준다
function show({ b, r }) {
  const status = r.status === 'cancelled' || closing ? 'cancelled' : b.done ? 'done' : r.status;
  jobs.finish({ status, error: status === 'error' ? r.error : '', outputs: made.id === b.id ? made.list : [], startedAt: Date.now() - b.elapsed, batch: batchOf(b) });
}

// ---------- 조작 ----------
// 아직 시작하지 않은 것을 뺀다. 지금 만드는 묶음은 만들고 있는 한 장까지만 하고 끝낸다
function drop(match) {
  for (const b of st.batches.filter(match)) {
    if (b === now) Object.assign(b, { total: b.next + 1, dropped: true });
    else remove(b);
  }
}

// pause: 지금 것을 마치면 멈춘다 · resume: 이어 간다 · skip: 지금 것만 중지하고 다음으로 · drop: 묶음 하나 빼기
// clear: 기다리는 것 모두 빼기 · stop: 모두 중지 · forget: 실패 알림 치우기
async function control(action, id) {
  if (action === 'pause') {
    if (st.batches.length) halt('');
  } else if (action === 'resume') {
    unhalt();
    streak = { all: 0, id: '', mine: 0 };
  } else if (action === 'skip') jobs.cancel();
  else if (action === 'drop') drop((b) => b.id === id);
  else if (action === 'clear' || action === 'stop') {
    drop(() => true);
    unhalt(); // 남은 것이 없으니 멈춰 있을 까닭도 없다(바로 이어 넣는 새 요청이 멈춘 줄에 서지 않게)
    if (action === 'stop') jobs.cancel();
  } else if (action === 'forget') st.troubles = [];
  else throw new Error('알 수 없는 명령: ' + action);
  if (!st.batches.length) unhalt();
  pump();
  changed();
  await save();
  return state();
}

// ---------- 상태 ----------
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) / 2)];

// 다 끝날 것으로 보이는 때. 아직 만들어 본 적 없는 설정이 섞여 있으면 null
function etaAt() {
  if (!st.batches.length || st.paused || st.batches.some((b) => !times.has(b.sig))) return null;
  let ms = st.batches.reduce((n, b) => n + median(times.get(b.sig)) * leftOf(b), 0);
  const j = now ? jobs.state() : null;
  if (j && times.has(now.sig)) ms -= Math.min(Date.now() - j.startedAt, median(times.get(now.sig)));
  return Date.now() + ms;
}

function state() {
  return {
    active: on, // 만드는 중이거나, 저절로 다음 것을 만든다
    running: !!now,
    paused: st.paused,
    reason: st.reason,
    waiting: waiting(), // 아직 시작하지 않은 수
    batches: st.batches.slice(0, LISTED).map((b) => ({ id: b.id, kind: b.kind, model: b.model, modelName: b.modelName, title: titleOf(b), left: leftOf(b) - (b === now ? 1 : 0), now: b === now, ...batchOf(b) })),
    more: Math.max(0, st.batches.length - LISTED),
    etaAt: etaAt(),
    troubles: st.troubles,
  };
}

// 메모리를 쓰고 있거나 곧 쓰는가. 대화가 끝나기를 기다리는 동안에는 아니다
const working = () => on && !jobs.yielding();
const WHAT = { image: '이미지를', video: '영상을', audio: '소리를' };
function busyText() {
  const what = WHAT[now ? now.kind : (st.batches[0] || {}).kind] || '이미지를';
  if (st.paused) return `지금 ${what} 만드는 중입니다. 이것만 끝나면 멈추니 잠시 뒤에 다시 하세요.`;
  return waiting() > 0 ? `${what} 만드는 중이고 대기열에 ${waiting()}개가 더 있습니다. 만들기 화면에서 [일시정지]를 누르면 지금 것이 끝난 뒤에 대화할 수 있습니다.` : `${what} 만드는 중입니다. 끝나거나 중지한 뒤에 다시 하세요.`;
}
const uses = (model) => st.batches.some((b) => b.model === model);
const usesLora = (file) => st.batches.some((b) => (b.loras || []).includes(file));

// 버리거나 지운 결과를 "방금 만든 것"에서 뺀다
function forget(kind, ids) {
  made.list = made.list.filter((o) => o.kind !== kind || !ids.includes(o.id));
  jobs.forget(kind, ids);
}

// 앱을 끌 때: 지금 만들던 것을 멈춘다. 남은 것은 적어 둔 그대로 있다.
// 앱이 끝내 꺼지지 않을 수도 있다(업데이트 설치 프로그램을 띄우지 못했을 때): 멈춘 채로 두어 [이어가기]로 이어 갈 수 있게 한다
async function close() {
  closing = true;
  jobs.cancel();
  await ended;
  if (st.batches.length && !st.paused) halt(CLOSED);
  closing = false;
  changed();
  await save();
}

module.exports = { init, add, control, state, active: () => on, working, busyText, uses, usesLora, forget, close };

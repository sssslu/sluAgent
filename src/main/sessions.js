// 대화 세션 저장소: userData/sessions/<id>.json
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomic, readSteady } = require('./atomic');

let dir = null;
let index = null; // Map<id, meta> — 다 읽은 뒤에만 채워 넣는다
let loading = null;
const chains = new Map(); // id → 그 대화에 대한 마지막 작업. 읽고-고치고-쓰기를 한 줄로 세운다
const gone = new Set(); // 지운 대화. 지우는 것과 거의 동시에 끝난 저장이 파일을 되살리지 않게 한다

function init(baseDir) {
  dir = path.join(baseDir, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  index = null;
  loading = null;
}

function fileOf(id) {
  if (!/^[a-z0-9-]{8,64}$/i.test(id)) throw new Error('잘못된 세션 ID');
  return path.join(dir, id + '.json');
}

function metaOf(s) {
  const last = [...(s.messages || [])].reverse().find((m) => (m.role === 'user' || m.role === 'assistant') && (m.content || (m.attachments || []).length));
  const lastText = last ? String(last.content || '') || '첨부: ' + last.attachments.map((a) => a.name).join(', ') : '';
  return {
    id: s.id,
    model: s.model,
    title: s.title || '새 대화',
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    messageCount: (s.messages || []).filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content)).length,
    agent: !!(s.agent && s.agent.enabled),
    web: !!(s.agent && s.agent.web),
    preview: last
      ? lastText
          .replace(/```\w*/g, ' ')
          .replace(/[`*#>|]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120)
      : '',
  };
}

// 저장된 대화를 모두 읽어 목록을 만든다. 읽는 도중에 온 요청은 같은 결과를 기다린다
// (예전에는 빈 목록을 먼저 내놓고 채워서, 그 사이에 목록을 받은 화면이 "없는 대화" 로 알고 열린 탭을 지웠다).
let damaged = 0; // 읽지 못한 대화 파일 수
function loadIndex() {
  if (index) return Promise.resolve(index);
  if (!loading) {
    loading = (async () => {
      const map = new Map();
      const names = (await fsp.readdir(dir).catch(() => [])).filter((f) => f.endsWith('.json'));
      // 한 번에 몇 개씩만 읽는다: 한꺼번에 열면 모든 대화의 글이 동시에 메모리에 올라오고, 푸는 동안 앱이 멈춘다
      let i = 0;
      const reader = async () => {
        while (i < names.length) {
          try {
            const s = JSON.parse(await readSteady(path.join(dir, names[i++])));
            if (!s || !s.id) damaged++;
            else if (!gone.has(s.id)) map.set(s.id, metaOf(s));
          } catch (e) {
            if (e.code !== 'ENOENT') damaged++;
          }
        }
      };
      await Promise.all(Array.from({ length: 8 }, reader));
      index = map;
      return map;
    })();
  }
  return loading;
}

async function list(model) {
  const idx = await loadIndex();
  let arr = [...idx.values()];
  if (model) arr = arr.filter((m) => m.model === model);
  arr.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return arr;
}

async function counts() {
  const idx = await loadIndex();
  const out = {};
  for (const m of idx.values()) {
    const c = (out[m.model] = out[m.model] || { count: 0, updatedAt: 0 });
    c.count++;
    if ((m.updatedAt || 0) > c.updatedAt) c.updatedAt = m.updatedAt;
  }
  return out;
}

async function read(id) {
  return JSON.parse(await fsp.readFile(fileOf(id), 'utf8'));
}
// 저장과 겹치지 않게 차례를 기다린다: Windows 에서는 읽는 중인 파일을 바꿔치기할 수 없어, 그 자리에 쓰다가 반쪽을 읽게 된다
const get = (id) => locked(id, () => read(id));

// 같은 대화에 대한 작업을 온 순서대로 하나씩 한다
function locked(id, job) {
  const prev = chains.get(id) || Promise.resolve();
  const next = prev.catch(() => {}).then(job);
  chains.set(id, next);
  const clear = () => {
    if (chains.get(id) === next) chains.delete(id);
  };
  next.then(clear, clear);
  return next;
}

function assertAlive(id) {
  if (!gone.has(id)) return;
  const e = new Error('지운 대화입니다.');
  e.code = 'EGONE';
  throw e;
}

// 파일에 쓴다(잠금 안에서만 부른다)
async function write(s) {
  await loadIndex();
  assertAlive(s.id);
  s.updatedAt = s.updatedAt || Date.now();
  await writeFileAtomic(fileOf(s.id), JSON.stringify(s));
  const meta = metaOf(s);
  index.set(s.id, meta);
  return meta;
}

// 대화 전체를 저장한다 → meta
const save = (s) => locked(s.id, () => write(s));

// 읽고 → 고치고(fn) → 쓴다 → 고친 대화. 같은 대화에 대한 다른 저장과 겹치지 않는다.
// 예전에는 읽기와 쓰기 사이에 다른 저장이 끼어들 수 있었다: 답을 받는 중에 제목을 바꾸면 제목이나 메시지 중 하나가 사라졌고,
// 답을 받는 중에 지운 대화는 뒤늦은 저장이 다시 만들어 냈다.
function edit(id, fn) {
  return locked(id, async () => {
    assertAlive(id);
    const s = await read(id);
    await fn(s);
    await write(s);
    return s;
  });
}

// 도구 설정: { enabled(파일·명령 도구), cwd(작업 폴더), web(웹 검색 도구) }
function cleanAgent(a) {
  if (!a || typeof a !== 'object') return { enabled: false, cwd: '', web: false };
  return { enabled: !!a.enabled, cwd: typeof a.cwd === 'string' ? a.cwd : '', web: !!a.web };
}

async function create(model, init) {
  const now = Date.now();
  const s = {
    id: crypto.randomUUID(),
    model,
    title: '새 대화',
    createdAt: now,
    updatedAt: now,
    system: '',
    numCtx: 0,
    think: null,
    agent: cleanAgent(init && init.agent),
    messages: [],
  };
  await save(s);
  return s;
}

// 대화의 앞부분(메시지 count 개)을 다른 모델의 새 대화로 옮겨 적는다. onCopy(새 대화 id, 메시지들): 붙은 파일을 복사할 때
async function fork(id, model, count, onCopy) {
  const src = await get(id);
  const now = Date.now();
  // 다른 모델의 속도 · 토큰 수는 새 대화의 것이 아니므로 버린다
  const messages = (src.messages || []).slice(0, Math.max(0, count)).map(({ stats, elapsedMs, fileCut, oldMediaCut, ...m }) => m);
  const s = { ...src, id: crypto.randomUUID(), model, createdAt: now, updatedAt: now, agent: cleanAgent(src.agent), messages };
  if (onCopy) await onCopy(s.id, messages);
  await save(s);
  return s;
}

async function update(id, patch) {
  const s = await edit(id, (cur) => {
    if (typeof patch.model === 'string' && patch.model && !cur.messages.length) cur.model = patch.model; // 아직 아무 말도 하지 않은 대화만 모델을 바꿀 수 있다
    for (const k of ['title', 'system', 'numCtx', 'think']) {
      if (patch[k] !== undefined) cur[k] = patch[k];
    }
    if (patch.agent !== undefined) cur.agent = cleanAgent(patch.agent);
    if (patch.title !== undefined) cur.titleLocked = true;
  });
  return metaOf(s);
}

function remove(id) {
  const file = fileOf(id);
  gone.add(id); // 지금부터 이 대화에 대한 저장은 거절된다(줄 서 있던 것 포함)
  return locked(id, async () => {
    await loadIndex();
    index.delete(id);
    try {
      await fsp.unlink(file);
    } catch {}
    return true;
  });
}

const isGone = (id) => gone.has(id);
// 읽지 못해 목록에 넣지 못한 대화 파일 수(정전 등으로 깨진 것). 예전에는 말없이 목록에서 사라졌다
const unreadable = async () => (await loadIndex(), damaged);

module.exports = { init, list, counts, get, save, edit, create, fork, update, remove, isGone, unreadable, metaOf };

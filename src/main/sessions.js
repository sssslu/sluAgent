// 대화 세션 저장소: userData/sessions/<id>.json
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

let dir = null;
let index = null; // Map<id, meta>
const writeQueue = new Map();

function init(baseDir) {
  dir = path.join(baseDir, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
}

function fileOf(id) {
  if (!/^[a-z0-9-]{8,64}$/i.test(id)) throw new Error('잘못된 세션 ID');
  return path.join(dir, id + '.json');
}

function metaOf(s) {
  const last = [...(s.messages || [])].reverse().find((m) => (m.role === 'user' || m.role === 'assistant') && m.content);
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
      ? String(last.content || '')
          .replace(/```\w*/g, ' ')
          .replace(/[`*#>|]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120)
      : '',
  };
}

async function loadIndex() {
  if (index) return index;
  index = new Map();
  let files = [];
  try {
    files = await fsp.readdir(dir);
  } catch {}
  await Promise.all(
    files
      .filter((f) => f.endsWith('.json'))
      .map(async (f) => {
        try {
          const s = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
          if (s && s.id) index.set(s.id, metaOf(s));
        } catch {}
      })
  );
  return index;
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

async function get(id) {
  const s = JSON.parse(await fsp.readFile(fileOf(id), 'utf8'));
  return s;
}

async function save(s) {
  await loadIndex();
  s.updatedAt = s.updatedAt || Date.now();
  index.set(s.id, metaOf(s));
  const file = fileOf(s.id);
  const data = JSON.stringify(s);
  // 같은 세션에 대한 쓰기는 순서대로
  const prev = writeQueue.get(s.id) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const tmp = file + '.tmp';
      await fsp.writeFile(tmp, data, 'utf8');
      await fsp.rename(tmp, file);
    });
  writeQueue.set(s.id, next);
  await next;
  return metaOf(s);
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

async function update(id, patch) {
  const s = await get(id);
  for (const k of ['title', 'system', 'numCtx', 'think']) {
    if (patch[k] !== undefined) s[k] = patch[k];
  }
  if (patch.agent !== undefined) s.agent = cleanAgent(patch.agent);
  if (patch.title !== undefined) s.titleLocked = true;
  await save(s);
  return metaOf(s);
}

async function remove(id) {
  await loadIndex();
  index.delete(id);
  try {
    await fsp.unlink(fileOf(id));
  } catch {}
  return true;
}

module.exports = { init, list, counts, get, save, create, update, remove, metaOf };

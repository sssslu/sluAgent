// 만든 결과 보관: outputs\<종류>\<id>.<확장자> 와, 어떻게 만들었는지 적은 <id>.json.
// 문서 폴더가 아니라 앱의 데이터 폴더에 둔다 — 문서 폴더는 OneDrive 로 올라가는 PC 가 많아서, 만든 것이 모르는 사이 클라우드에 올라가지 않게.
// 화면은 sluagent-media://out/<종류>/<파일> 주소로 본다(main.js 가 이 폴더 안의 파일만 내준다).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const paths = require('./paths');
const { writeFileAtomic } = require('../atomic');

const KINDS = ['image', 'video', 'audio'];
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', webm: 'video/webm', mp4: 'video/mp4', avi: 'video/x-msvideo', wav: 'audio/wav', txt: 'text/plain; charset=utf-8' };
const SCHEME = 'sluagent-media';

const pad = (n, w = 2) => String(n).padStart(w, '0');
// 이름 차례가 곧 만든 차례다(목록은 이름으로 늘어놓는다). 뒷자리는 1초 안에서의 순서다 — 예전에는 난수라서 같은 1초에 만든 것들의 순서가 뒤섞였다
let last = { stamp: '', sub: 0 };
function newId(now = new Date()) {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  let sub = now.getMilliseconds() * 64;
  if (stamp === last.stamp && sub <= last.sub) sub = last.sub + 1;
  last = { stamp, sub };
  return `${stamp}-${pad(sub.toString(16), 4)}`;
}

const validKind = (k) => KINDS.includes(k);
const validId = (id) => /^\d{8}-\d{6}-[0-9a-f]{4}(?:-\d+)?$/.test(String(id));
const urlOf = (kind, file) => `${SCHEME}://out/${kind}/${encodeURIComponent(file)}`;
const withUrl = (r) => ({ ...r, url: urlOf(r.kind, r.file), ...(r.poster ? { posterUrl: urlOf(r.kind, r.poster) } : {}) });

// 결과 하나를 저장한다 → 기록. meta 는 그대로 기록에 들어간다(모델 · 프롬프트 · 설정)
// poster: 영상의 첫 장면(JPEG) — 앱이 바로 재생하지 못하는 형식(AVI)의 목록 그림으로 쓴다
async function save({ kind, ext, data, meta = {}, id, poster }) {
  if (!validKind(kind)) throw new Error('알 수 없는 종류: ' + kind);
  const e = String(ext || '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const dir = paths.ensure(paths.outputsDir(kind));
  const rid = id || newId();
  const file = `${rid}.${e}`;
  await fsp.writeFile(path.join(dir, file), data);
  const rec = { ...meta, id: rid, kind, file, ext: e, mime: MIME[e] || 'application/octet-stream', bytes: data.length, createdAt: Date.now() };
  if (poster && poster.length) {
    rec.poster = `${rid}.poster.jpg`;
    await fsp.writeFile(path.join(dir, rec.poster), poster);
  }
  await writeFileAtomic(path.join(dir, `${rid}.json`), JSON.stringify(rec, null, 1));
  return withUrl(rec);
}

async function readRec(kind, id) {
  try {
    const r = JSON.parse(await fsp.readFile(path.join(paths.outputsDir(kind), `${id}.json`), 'utf8'));
    return r && r.id === id && r.kind === kind && typeof r.file === 'string' ? r : null;
  } catch {
    return null;
  }
}

// 새것부터. → { total, items }
async function list(kind, { offset = 0, limit = 60 } = {}) {
  if (!validKind(kind)) return { total: 0, items: [] };
  let names = [];
  try {
    names = await fsp.readdir(paths.outputsDir(kind));
  } catch {
    return { total: 0, items: [] };
  }
  const ids = names
    .filter((n) => n.endsWith('.json') && validId(n.slice(0, -5)))
    .map((n) => n.slice(0, -5))
    .sort()
    .reverse();
  const items = [];
  for (const id of ids.slice(Math.max(0, offset), Math.max(0, offset) + Math.max(1, Math.min(200, limit)))) {
    const r = await readRec(kind, id);
    if (r && fs.existsSync(path.join(paths.outputsDir(kind), r.file))) items.push(withUrl(r));
  }
  return { total: ids.length, items };
}

async function get(kind, id) {
  if (!validKind(kind) || !validId(id)) return null;
  const r = await readRec(kind, id);
  return r ? withUrl(r) : null;
}

const fileOf = (rec) => path.join(paths.outputsDir(rec.kind), rec.file);

async function remove(kind, id) {
  const r = await get(kind, id);
  if (!r) return false;
  await fsp.rm(fileOf(r), { force: true });
  if (r.poster && /^[\w.-]+\.poster\.jpg$/.test(r.poster)) await fsp.rm(path.join(paths.outputsDir(kind), r.poster), { force: true });
  await fsp.rm(path.join(paths.outputsDir(kind), `${id}.json`), { force: true });
  return true;
}

// sluagent-media://out/<종류>/<파일> → 실제 경로. 결과 폴더 밖을 가리키면 null
function resolveUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== SCHEME + ':' || u.hostname !== 'out') return null;
  const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.length !== 2 || !validKind(parts[0])) return null;
  const file = parts[1];
  if (!/^[\w.-]+$/.test(file) || file.includes('..') || file.endsWith('.json')) return null;
  const dir = path.resolve(paths.outputsDir(parts[0]));
  const abs = path.resolve(dir, file);
  if (path.dirname(abs) !== dir) return null;
  return { file: abs, mime: MIME[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream' };
}

module.exports = { save, list, get, remove, fileOf, resolveUrl, urlOf, newId, KINDS, MIME, SCHEME };

// 만든 결과 보관: outputs\<종류>\<id>.<확장자> 와, 어떻게 만들었는지 적은 <id>.json.
//   outputs\<종류>\sources\<해시>.<확장자>  만들 때 넣은 그림. 원본과 결과를 나란히 보고, 같은 설정으로 다시 만들 수 있게 둔다(같은 그림은 한 번만).
//   media\thumbs\<종류>\<id>.jpg           목록에 보일 작은 그림. 없으면 그때 만든다.
// 즐겨찾기 · 보관 · 휴지통은 기록(json)에 적는 표시일 뿐이고, 파일은 휴지통에서 영구 삭제할 때 지운다.
// 문서 폴더가 아니라 앱의 데이터 폴더에 둔다 — 문서 폴더는 OneDrive 로 올라가는 PC 가 많아서, 만든 것이 모르는 사이 클라우드에 올라가지 않게.
// 화면은 sluagent-media://<out|src|thumb>/<종류>/<파일> 주소로 본다(main.js 가 이 폴더들 안의 파일만 내준다).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const paths = require('./paths');
const { writeFileAtomic } = require('../atomic');

const KINDS = ['image', 'video', 'audio'];
const VIEWS = ['all', 'favorite', 'archived', 'trash'];
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', webm: 'video/webm', mp4: 'video/mp4', avi: 'video/x-msvideo', wav: 'audio/wav', txt: 'text/plain; charset=utf-8' };
const SCHEME = 'sluagent-media';
const THUMB_PX = 560;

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
const urlOf = (kind, file, host = 'out') => `${SCHEME}://${host}/${kind}/${encodeURIComponent(file)}`;
const recFile = (kind, id) => path.join(paths.outputsDir(kind), `${id}.json`);
const fileOf = (rec) => path.join(paths.outputsDir(rec.kind), rec.file);
const exists = (file) => fsp.access(file).then(() => true, () => false);

// 만든 날(그 PC 의 시각으로) — 'YYYY-MM-DD'
function dayOf(r) {
  const d = new Date(r.createdAt || 0);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 화면에 주는 모양: 기록 + 볼 수 있는 주소들
const withUrl = (r) => ({
  ...r,
  url: urlOf(r.kind, r.file),
  day: dayOf(r),
  ...(r.poster ? { posterUrl: urlOf(r.kind, r.poster) } : {}),
  ...(r.kind === 'image' ? { thumbUrl: urlOf(r.kind, r.id + '.jpg', 'thumb') } : {}),
  ...(r.sources ? { sources: r.sources.map((s) => ({ ...s, url: urlOf(r.kind, s.file, 'src') })) } : {}),
});

// ---------- 기록 읽기 ----------
const books = new Map(KINDS.map((k) => [k, new Map()])); // 종류 -> Map(id -> 기록). 한 번 읽은 기록은 다시 읽지 않는다(수천 장이어도 목록이 바로 나오게)

async function readRec(kind, id) {
  try {
    const r = JSON.parse(await fsp.readFile(recFile(kind, id), 'utf8'));
    return r && r.id === id && r.kind === kind && typeof r.file === 'string' ? r : null;
  } catch (e) {
    return e.code ? null : false; // null: 지금 읽지 못했다, false: 내용이 깨져 다시 읽어도 같다
  }
}

// 결과 폴더의 파일 이름들. 아직 없는 폴더면 빈 것, 잠깐 읽지 못했으면 null(다 지워진 것으로 보면 안 된다)
const namesOf = (kind) => fsp.readdir(paths.outputsDir(kind)).then((l) => new Set(l), (e) => (e.code === 'ENOENT' ? new Set() : null));

// 기록 모음(media\index\<종류>.json): 읽은 기록을 한데 모아 둔 것. 앱을 켤 때마다 기록 파일 수천 개를 하나씩 여느라 갤러리가 늦게 나오지 않게.
// 고친 때(mtime)가 그대로인 것만 믿고, 달라진 것은 그 파일을 읽는다. 없어져도 되는 파일이다
const MANY = 200; // 읽을 것이 이만큼은 돼야 쓴다
const shelfFile = (kind) => path.join(paths.root(), 'index', kind + '.json');
const parse = (text) => {
  try {
    return JSON.parse(text) || {};
  } catch {
    return {};
  }
};

// 아직 읽지 않은 기록들을 읽어 b 에 넣는다
async function readInto(b, kind, names, ids) {
  const many = ids.length >= MANY;
  const shelf = many ? parse(await fsp.readFile(shelfFile(kind), 'utf8').catch(() => '')) : {};
  const next = Object.fromEntries(Object.entries(shelf).filter(([id]) => names.has(id + '.json')));
  let opened = 0;
  let i = 0;
  const reader = async () => {
    while (i < ids.length) {
      const id = ids[i++];
      const m = many ? await fsp.stat(recFile(kind, id)).then((s) => s.mtimeMs, () => 0) : 0;
      const kept = Object.hasOwn(shelf, id) && m && shelf[id].m === m ? shelf[id].r : null;
      if (!kept) opened++;
      const r = kept || (await readRec(kind, id));
      if (r === false) lost.get(kind).set(id, '');
      if (!r) continue;
      if (!names.has(r.file)) {
        lost.get(kind).set(id, r.file);
        continue;
      }
      if (m) next[id] = { m, r };
      if (!b.has(id)) b.set(id, r); // 읽는 사이에 표시를 바꿨으면 그쪽이 새것이다
    }
  };
  await Promise.all(Array.from({ length: Math.min(24, ids.length) }, reader));
  if (many && opened >= MANY) {
    paths.ensure(path.dirname(shelfFile(kind)));
    await writeFileAtomic(shelfFile(kind), JSON.stringify(next)).catch(() => {});
  }
}

// 폴더와 맞춘 기록들. 탐색기에서 직접 지우거나 넣은 것도 반영한다
const lost = new Map(KINDS.map((k) => [k, new Map()])); // 그림만 지워진 기록: id -> 파일 이름. 부를 때마다 다시 읽지 않게(앱을 켤 때 cleanup 이 치운다)
const loading = new Map(); // 종류 -> 읽는 중인 일(처음 켤 때 여럿이 한꺼번에 부른다)
function load(kind) {
  if (!loading.has(kind)) loading.set(kind, sync(kind).finally(() => loading.delete(kind)));
  return loading.get(kind);
}
async function sync(kind) {
  const b = books.get(kind);
  const t0 = Date.now();
  const names = await namesOf(kind);
  if (!names) return b;
  // 이름을 읽은 뒤에 막 저장된 것은 거기 없는 것이 당연하다
  for (const [id, r] of b) if ((!names.has(id + '.json') || !names.has(r.file)) && (r.createdAt || 0) < t0) b.delete(id);
  const fresh = [...names].filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).filter((id) => validId(id) && !b.has(id) && !(lost.get(kind).has(id) && !names.has(lost.get(kind).get(id))));
  if (fresh.length) await readInto(b, kind, names, fresh);
  return b;
}

// ---------- 저장 ----------
// 결과 하나를 저장한다 → 기록. meta 는 그대로 기록에 들어간다(모델 · 프롬프트 · 설정)
//   poster: 영상의 첫 장면(JPEG) — 앱이 바로 재생하지 못하는 형식(AVI)의 목록 그림으로 쓴다
//   sources: 만들 때 넣은 그림 [{ role: 'ref'|'init'|'end', ext, data }]
async function save({ kind, ext, data, meta = {}, id, poster, sources = [] }) {
  if (!validKind(kind)) throw new Error('알 수 없는 종류: ' + kind);
  const e = String(ext || '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const dir = paths.ensure(paths.outputsDir(kind));
  const rid = id || newId();
  const file = `${rid}.${e}`;
  const wrote = [file]; // 다 쓰지 못하면 지운다(기록 없는 반쪽 그림이 폴더에 영영 남았다)
  const rec = { ...meta, id: rid, kind, file, ext: e, mime: MIME[e] || 'application/octet-stream', bytes: data.length, createdAt: Date.now() };
  try {
    await fsp.writeFile(path.join(dir, file), data);
    if (poster && poster.length) {
      const pf = `${rid}.poster.jpg`;
      wrote.push(pf);
      if (await fsp.writeFile(path.join(dir, pf), poster).then(() => true, () => false)) rec.poster = pf;
      else await fsp.rm(path.join(dir, pf), { force: true }).catch(() => {});
    }
    if (sources.length) rec.sources = await keepSources(kind, sources).catch(() => []); // 곁다리를 못 남겨도 만든 결과는 남긴다
    await writeFileAtomic(recFile(kind, rid), JSON.stringify(rec, null, 1));
  } catch (err) {
    for (const f of wrote) await fsp.rm(path.join(dir, f), { force: true }).catch(() => {});
    throw err.code === 'ENOSPC' ? new Error('디스크가 가득 차 결과를 저장하지 못했습니다. 공간을 비운 뒤 다시 만드세요.') : err;
  }
  books.get(kind).set(rid, rec);
  return withUrl(rec);
}

async function keepSources(kind, sources) {
  const dir = paths.ensure(paths.sourcesDir(kind));
  const out = [];
  for (const s of sources) {
    const file = crypto.createHash('sha256').update(s.data).digest('hex').slice(0, 32) + '.' + s.ext;
    const abs = path.join(dir, file);
    if (!(await exists(abs))) await writeFileAtomic(abs, s.data); // 이름이 곧 내용이라, 있으면 다 쓰인 것으로 본다: 반쪽이 그 이름으로 남으면 안 된다
    out.push({ file, role: s.role });
  }
  return out;
}

// ---------- 목록 ----------
const inView = {
  all: (r) => !r.trashedAt, // 보관한 것도 함께 보인다
  favorite: (r) => !r.trashedAt && !!r.favorite,
  archived: (r) => !r.trashedAt && !!r.archived,
  trash: (r) => !!r.trashedAt,
};
const stamp = (r) => {
  const d = new Date(r.createdAt || 0);
  return `${dayOf(r)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const haystack = (r) => [r.prompt, r.text, r.modelName, r.seed, stamp(r), r.audioName, r.label, r.voiceLabel].filter((v) => v !== undefined && v !== null).join(' ').toLowerCase();

// 보기 · 검색어 · 날짜에 맞는 기록들. 검색어는 띄어 쓴 낱말이 모두 든 것만
function pick(b, { view = 'all', q = '', day = '', sort = 'new' } = {}) {
  const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const keep = inView[view] || inView.all;
  const hit = [...b.values()].filter((r) => keep(r) && (!day || dayOf(r) === day) && (!words.length || words.every((w) => haystack(r).includes(w))));
  const dir = sort === 'old' ? 1 : -1;
  return hit.sort((x, y) => (x.id < y.id ? -dir : x.id > y.id ? dir : 0));
}

// → { total, items, counts: { all, favorite, archived, trash }, trashBytes, days: { 'YYYY-MM-DD': 수 } }
async function list(kind, { offset = 0, limit = 60, ...want } = {}) {
  if (!validKind(kind)) return { total: 0, items: [], counts: { all: 0, favorite: 0, archived: 0, trash: 0 }, trashBytes: 0, days: {} };
  const b = await load(kind);
  const counts = Object.fromEntries(VIEWS.map((v) => [v, 0]));
  let trashBytes = 0;
  for (const r of b.values()) {
    for (const v of VIEWS) if (inView[v](r)) counts[v]++;
    if (r.trashedAt) trashBytes += r.bytes || 0;
  }
  const hit = pick(b, want);
  const days = {};
  for (const r of hit) days[dayOf(r)] = (days[dayOf(r)] || 0) + 1;
  const from = Math.max(0, offset);
  return { total: hit.length, items: hit.slice(from, from + Math.max(1, limit)).map(withUrl), counts, trashBytes, days };
}

// 보기 · 검색어 · 날짜에 맞는 것 전부의 id(화면에 아직 불러오지 않은 것까지 고를 때)
const ids = async (kind, want) => (validKind(kind) ? pick(await load(kind), want).map((r) => r.id) : []);

// 대기열의 한 묶음에서 만든 것들(queue.js)
//   결과의 id 는 묶음의 id 보다 뒤다(둘 다 newId): 그 뒤의 기록만 읽는다 — 앱을 켤 때 부르므로 수천 장을 다 읽으면 안 된다.
//   만드는 사이에 PC 의 시계가 뒤로 갔으면 놓칠 수 있다(그러면 한 장을 두 번 만들 뿐이다)
async function ofBatch(kind, batch) {
  const b = books.get(kind);
  const names = (await namesOf(kind)) || new Set();
  const late = [...names].filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).filter((id) => id >= batch && validId(id) && !b.has(id));
  if (late.length) await readInto(b, kind, names, late);
  return [...b.values()].filter((r) => r.batch === batch && Number.isInteger(r.nth));
}

// 이 결과의 지금 모습과, 보기 · 차례에서의 자리 · 앞뒤의 것(크게 보기에서 넘길 때).
// 보는 사이에 새것이 쌓이거나 이 결과가 보기에서 빠졌어도(즐겨찾기를 풀었을 때 등) 자리는 이름 차례로 안다 → { item, n, total, prev, next }
async function near(kind, id, want = {}) {
  const item = await get(kind, id);
  if (!validKind(kind)) return { item, n: 0, total: 0, prev: null, next: null };
  const hit = pick(await load(kind), want);
  const before = (r) => (want.sort === 'old' ? r.id < id : r.id > id); // 이 결과보다 앞에 놓이는가
  const n = hit.filter(before).length;
  const here = hit[n] && hit[n].id === id ? 1 : 0;
  const url = (r) => (r ? withUrl(r) : null);
  return { item, n: here ? n + 1 : 0, total: hit.length, prev: url(hit[n - 1]), next: url(hit[n + here]) };
}

async function get(kind, id) {
  if (!validKind(kind) || !validId(id)) return null;
  const r = books.get(kind).get(id) || (await readRec(kind, id));
  return r ? withUrl(r) : null;
}

// ---------- 표시 · 지우기 ----------
// 여럿에 같은 일을: 16개씩 함께 한다(하나씩 차례로 하면 수천 장에 1분이 넘게 걸린다)
async function each(list, fn) {
  const ids = [...new Set(list.map(String))];
  let i = 0;
  let bad = null;
  await Promise.all(Array.from({ length: Math.min(16, ids.length) }, async () => { while (i < ids.length) await fn(ids[i++]).catch((e) => (bad = bad || e)); }));
  if (bad) throw bad; // 하나가 안 되어도 나머지를 마친 뒤에 알린다
}
// patch: { favorite?, archived?, trashed? } (참/거짓) → 바꾼 수
async function mark(kind, list, patch = {}) {
  if (!validKind(kind)) return 0;
  const b = await load(kind);
  let n = 0;
  await each(list, async (id) => {
    const r = b.get(id);
    if (!r) return;
    const next = { ...r };
    for (const k of ['favorite', 'archived']) {
      if (typeof patch[k] !== 'boolean') continue;
      if (patch[k]) next[k] = true;
      else delete next[k];
    }
    if (patch.trashed === true) next.trashedAt = r.trashedAt || Date.now();
    else if (patch.trashed === false) delete next.trashedAt;
    await writeFileAtomic(recFile(kind, r.id), JSON.stringify(next, null, 1));
    b.set(r.id, next);
    n++;
  });
  return n;
}

// 휴지통에 든 것을 완전히 지운다(휴지통에 없는 것은 건드리지 않는다) → { removed: 지운 id 들, locked: 지우지 못한 수 }
async function purge(kind, list) {
  if (!validKind(kind)) return { removed: [], locked: 0 };
  const b = await load(kind);
  const removed = [];
  const pics = new Set();
  let locked = 0;
  await each(list, async (id) => {
    const r = b.get(id);
    if (!r || !r.trashedAt) return;
    try {
      await fsp.rm(fileOf(r), { force: true });
    } catch {
      locked++; // 다른 프로그램이 열어 두었다: 기록을 남겨 다시 지울 수 있게 한다
      return;
    }
    if (r.poster && /^[\w.-]+\.poster\.jpg$/.test(r.poster)) await fsp.rm(path.join(paths.outputsDir(kind), r.poster), { force: true }).catch(() => {});
    await fsp.rm(path.join(paths.thumbsDir(kind), r.id + '.jpg'), { force: true }).catch(() => {});
    await fsp.rm(recFile(kind, r.id), { force: true, maxRetries: 5, retryDelay: 200 }).catch(() => lost.get(kind).set(r.id, r.file)); // 끝내 못 지워도 그림은 없어졌다: 남은 기록은 다음에 켤 때 cleanup 이 치운다
    b.delete(r.id);
    removed.push(r.id);
    for (const s of r.sources || []) pics.add(s.file);
  });
  if (!(await unread(kind))) await dropUnused(kind, [...pics]);
  await unshelve(kind);
  return { removed, locked };
}

// 지운 것의 글이 기록 모음에 남지 않게 뺀다(모음을 통째로 버리면 다음에 켤 때 기록 수천 개를 하나씩 연다)
async function unshelve(kind) {
  const text = await fsp.readFile(shelfFile(kind), 'utf8').catch(() => '');
  const names = text && (await namesOf(kind));
  if (!names) return;
  const all = Object.entries(parse(text));
  const left = all.filter(([id]) => names.has(id + '.json'));
  if (left.length === all.length) return;
  const shelf = Object.fromEntries(left);
  await writeFileAtomic(shelfFile(kind), JSON.stringify(shelf)).catch(() => fsp.rm(shelfFile(kind), { force: true }).catch(() => {}));
}

// 지금 읽지 못하는 기록이 있는가(그 결과가 쓰는 그림을 셀 수 없다)
async function unread(kind) {
  const b = books.get(kind);
  const names = await namesOf(kind);
  return !names || [...names].some((n) => n.endsWith('.json') && validId(n.slice(0, -5)) && !b.has(n.slice(0, -5)) && !lost.get(kind).has(n.slice(0, -5)));
}

// 넣었던 그림 가운데 이제 어느 결과도 쓰지 않는 것을 지운다
async function dropUnused(kind, files) {
  if (!files.length) return;
  const used = new Set([...books.get(kind).values()].flatMap((r) => (r.sources || []).map((s) => s.file)));
  for (const f of files) if (!used.has(f) && /^[\w-]+\.\w+$/.test(f)) await fsp.rm(path.join(paths.sourcesDir(kind), f), { force: true }).catch(() => {});
}

// 탐색기에서 결과 파일을 지워 짝이 없어진 기록 · 작은 그림 · 넣었던 그림을 치운다(앱을 켤 때 한 번).
// 읽지 못한 기록이 하나라도 있으면 넣었던 그림은 그 결과의 것일 수 있으므로 손대지 않는다
async function cleanup() {
  for (const kind of KINDS) {
    const names = await namesOf(kind);
    if (!names) continue;
    const b = await load(kind);
    let missed = false;
    for (const n of names) {
      const id = n.slice(0, -5);
      if (!n.endsWith('.json') || !validId(id) || b.has(id)) continue;
      const r = await readRec(kind, id);
      if (!r) missed = true;
      else if (names.has(r.file)) b.set(id, r); // 모을 때는 못 읽었는데 이제 읽혔다: 이 결과가 쓰는 그림도 세어야 한다
      else for (const f of [n, r.poster]) if (f && /^[\w.-]+$/.test(f)) await fsp.rm(path.join(paths.outputsDir(kind), f), { force: true }).catch(() => {});
    }
    await unshelve(kind);
    if (missed) continue;
    const pics = await fsp.readdir(paths.sourcesDir(kind)).catch(() => []);
    for (const n of pics) if (n.endsWith('.tmp')) await fsp.rm(path.join(paths.sourcesDir(kind), n), { force: true }).catch(() => {}); // 쓰다가 앱이 죽은 것
    await dropUnused(kind, pics);
    for (const n of await fsp.readdir(paths.thumbsDir(kind)).catch(() => [])) {
      if (!b.has(n.replace(/\.jpg$/, ''))) await fsp.rm(path.join(paths.thumbsDir(kind), n), { force: true }).catch(() => {});
    }
  }
}

// ---------- 주소 → 파일 ----------
let shrink = null; // (파일, 긴 변) → JPEG 또는 null. 그림을 줄이는 일은 main.js 가 맡는다(여기서는 electron 을 모른다)
const setShrink = (fn) => (shrink = fn);
let making = Promise.resolve(); // 작은 그림은 한 번에 한 장씩 만든다(처음 여는 큰 갤러리에서 앱이 굳지 않게)

// 목록에 보일 작은 그림. 만들지 못하면 원본을 그대로 보여 준다
async function thumbOf(kind, id) {
  const r = await get(kind, id);
  if (!r) return null;
  const file = path.join(paths.thumbsDir(kind), r.id + '.jpg');
  if (await exists(file)) return file;
  if (!shrink || r.kind !== 'image') return fileOf(r);
  const job = making.then(async () => {
    if (await exists(file)) return file; // 같은 그림을 거의 동시에 두 번 불렀다
    const data = await shrink(fileOf(r), THUMB_PX);
    if (!data || !data.length) return fileOf(r);
    paths.ensure(path.dirname(file));
    await writeFileAtomic(file, data); // 반쪽짜리가 그 이름으로 남으면 계속 그것이 보인다
    return file;
  });
  making = job.catch(() => {});
  return job.catch(() => fileOf(r));
}

const HOSTS = { out: (k) => paths.outputsDir(k), src: (k) => paths.sourcesDir(k), thumb: (k) => paths.thumbsDir(k) };

// sluagent-media://<out|src|thumb>/<종류>/<파일> → { file, mime, … }. 정해진 폴더 밖을 가리키면 null
function resolveUrl(url) {
  let u;
  let parts;
  try {
    u = new URL(url);
    parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
  if (u.protocol !== SCHEME + ':' || !Object.hasOwn(HOSTS, u.hostname) || parts.length !== 2 || !validKind(parts[0])) return null;
  const [kind, file] = parts;
  if (!/^[\w.-]+$/.test(file) || file.includes('..') || file.endsWith('.json')) return null;
  const dir = path.resolve(HOSTS[u.hostname](kind));
  const abs = path.resolve(dir, file);
  if (path.dirname(abs) !== dir) return null;
  return { file: abs, mime: MIME[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream', host: u.hostname, kind, id: file.replace(/\.[^.]*$/, '') };
}

// 주소가 가리키는 실제 파일(작은 그림은 없으면 만든다) → { file, mime } 또는 null
async function open(url) {
  const hit = resolveUrl(url);
  if (!hit || hit.host !== 'thumb') return hit;
  const file = await thumbOf(hit.kind, hit.id);
  return file ? { file, mime: MIME[path.extname(file).slice(1).toLowerCase()] || hit.mime } : null;
}

module.exports = { save, list, ids, ofBatch, near, get, mark, purge, cleanup, fileOf, resolveUrl, open, setShrink, newId, KINDS, SCHEME };

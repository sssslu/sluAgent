// 설치할 수 있는 미디어 모델 목록.
//   이미지 · 영상: families.json(계열표) + 엔진의 레시피(assets/sd-recipes.json) + Hugging Face 의 파일 목록(크기 · sha256)
//   소리: audio.cpp 의 모델 명세를 구워 둔 assets/audio-catalog.json  (audiocatalog.js)
// 이미지 · 영상 모델은 파일이 여러 개(생성 모델 + 글 인코더 + VAE)이고 엔진에 "레시피"를 알려 줘야 해서, 계열표에 적어 둔 것만 설치할 수 있다.
// 목록은 userData\media-catalog.json 에 하루 동안 기억하고, 처음에는 앱에 넣어 둔 assets/media-seed.json 을 보여 준다.
const fs = require('fs');
const path = require('path');
const hf = require('../engine/hf');
const families = require('./families.json');
const arena = require('./arena');
const { writeFileAtomic } = require('../atomic');

const RECIPES = require('../../../assets/sd-recipes.json').recipes;
const SEED_FILE = path.join(__dirname, '..', '..', '..', 'assets', 'media-seed.json');
const VERSION = 4; // 4: 그림 고치기(edit)와 그 판의 점수 · 품질 단계(quality) · 제작자 추천(pick)  2: 항목에 순위 점수(score · scores), 목록에 arena(순위 자료를 받은 때 · 발표 날짜)  3: 소리가 붙는 영상(sound) · 고정 단계(limits.fixedSteps) · 참고 그림(r2v)
const TTL_MS = 24 * 3600 * 1000;
const RETRY_MS = 30 * 60 * 1000; // 일부를 확인하지 못한 목록은 하루를 기다리지 않고 곧 다시 해 본다

let cacheFile = null;
let memo = null; // { version, fetchedAt, items }
let refreshing = null;

function init(userData) {
  cacheFile = path.join(userData, 'media-catalog.json');
  memo = null;
}

const recipeOf = (id) => RECIPES[id] || null;

// 한 폴더의 파일 목록(크기 · sha256). 폴더 하나만 보므로 파일이 아주 많은 저장소에서도 한 번에 끝난다.
async function listDir(repo, revision, dir, signal) {
  const sub = dir ? '/' + dir.split('/').map(encodeURIComponent).join('/') : '';
  const tree = await hf.getJson(`${hf.base()}/api/models/${repo}/tree/${revision}${sub}`, repo, signal);
  return hf.filesIn(tree);
}

// 저장소 하나의 정보를 한 번만 묻는다(같은 저장소를 여러 계열이 같이 쓴다)
function lookup(signal) {
  const repos = new Map();
  const dirs = new Map();
  return {
    async repo(name) {
      if (!repos.has(name)) repos.set(name, hf.getJson(`${hf.base()}/api/models/${name}`, name, signal).then((i) => ({ revision: i.sha || 'main', gated: !!i.gated, downloads: i.downloads || 0, updatedAt: i.lastModified || '' })));
      return repos.get(name);
    },
    async dir(name, dir) {
      const key = name + '|' + (dir || '');
      if (!dirs.has(key)) dirs.set(key, this.repo(name).then((r) => listDir(name, r.revision, dir || '', signal)));
      return dirs.get(key);
    },
  };
}

const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
const quantRank = (q) => {
  const m = /(\d+)/.exec(q || '');
  return m ? Number(m[1]) : 99;
};

// 레시피의 기본값을 화면이 쓰는 이름으로
function defaultsOf(recipe, params = {}) {
  const d = (recipe && recipe.defaults) || {};
  const v = (recipe && recipe.video) || {};
  const out = {
    width: d.width || 1024,
    height: d.height || 1024,
    steps: d.steps || 20,
    cfg: d.cfg_scale === undefined ? 7 : d.cfg_scale,
    sampler: d.sampling_method || '',
    scheduler: d.scheduler || '',
    flowShift: d.flow_shift === undefined ? null : d.flow_shift,
  };
  if (d.video_frames) {
    out.frames = d.video_frames;
    out.fps = v.fixed_fps || d.fps || 16;
  }
  const fixed = fixedStepsOf(recipe);
  return { ...out, ...params, ...(fixed ? { steps: fixed } : {}) };
}

// 레시피가 단계표를 정해 두었으면 그 단계 수(엔진은 요청의 단계 수 대신 이 표를 쓴다 — examples/server/api.md)
function fixedStepsOf(recipe) {
  const s = recipe && recipe.defaults && recipe.defaults.custom_sigmas;
  return Array.isArray(s) && s.length >= 2 ? s.length - 1 : 0;
}

// 그림을 넣어 말로 고칠 수 있는가: 레시피가 참고 그림을 받고, 그림을 읽는 파일(llm_vision)이 따로 필요한 레시피면 그 파일이 딸려 있어야 한다.
// 이 파일이 없으면 엔진은 참고 그림을 제대로 읽지 못한다(엔진 문서: "Vision weights are required").
const visionSlot = (recipe) => ((recipe && recipe.slots) || []).some((s) => s.id === 'llm_vision');
function canEdit(f, recipe) {
  if (!f || f.kind !== 'image' || !((recipe && recipe.features) || []).includes('ref_images')) return false;
  return !visionSlot(recipe) || !!f.visionInside || (f.parts || []).some((p) => p.slot === 'llm_vision');
}
const tasksOf = (f, recipe) => {
  const feats = new Set((recipe && recipe.features) || []);
  if (f.kind === 'video') return [...(f.noText ? [] : ['t2v']), ...(feats.has('init_image') ? ['i2v'] : []), ...(feats.has('ref_images') ? ['r2v'] : [])];
  return [...(f.noText ? [] : ['t2i']), ...(canEdit(f, recipe) ? ['edit'] : []), ...(feats.has('img2img') && !f.noText ? ['i2i'] : [])];
};
// 계열표에만 적혀 있는 것(파일을 확인하지 않아도 안다)
//   fast: 몇 단계 만에 그리게 해 주는 LoRA — { steps, cfg, file: 파일 이름, spec: 받을 곳, size }
const extrasOf = (f) => ({ quality: f.quality || null, english: !!f.english, pick: f.pick || null, fast: f.fast ? { steps: f.fast.steps, cfg: f.fast.cfg, file: baseOf(f.fast.path), spec: f.fast.repo + '/' + f.fast.path, size: f.fast.size } : null });

// 계열 하나 → 목록 항목. 파일을 못 찾으면 unavailable 에 까닭을 적는다(목록에서는 설치 단추를 막는다).
//   old: 지난번 항목, failed: 잠깐의 일로 확인하지 못한 까닭을 모으는 곳
async function buildItem(f, look, old, failed) {
  const recipe = recipeOf(f.recipe);
  const feats = new Set((recipe && recipe.features) || []);
  const item = {
    id: f.id,
    kind: f.kind,
    engine: 'sd',
    name: f.name,
    maker: f.maker || '',
    about: f.about || '',
    license: f.license || '',
    url: f.url || (recipe && recipe.url) || '',
    recipe: f.recipe,
    checked: f.checked || '', // 'run' = 이 엔진으로 실제 돌려 봄, 'docs' = 엔진 문서가 가리키는 파일, 'community' = 문서에 없는 변환본
    arena: f.arena || [],
    prefer: f.prefer || [],
    tasks: tasksOf(f, recipe),
    ...extrasOf(f), // quality: [빠르게, 표준, 높음] 단계 수, english: 영어만 알아듣는 모델, pick: 제작자 추천
    sound: f.kind === 'video' && (f.parts || []).some((p) => p.slot === 'audio_vae'), // 소리까지 함께 만드는 영상 모델
    features: [...feats],
    defaults: defaultsOf(recipe, f.params),
    limits: {
      sizeMultiple: (recipe && recipe.sizeMultiple) || 8,
      frameStep: (recipe && recipe.video && recipe.video.frame_step) || 1,
      frameOffset: (recipe && recipe.video && recipe.video.frame_offset) || 0,
      fixedFps: (recipe && recipe.video && recipe.video.fixed_fps) || 0,
      maxRefs: f.maxRefs || (canEdit(f, recipe) ? 4 : 0), // 한 번에 넣을 수 있는 그림 수(그림 고치기)
      refTag: !!f.refTag, // 글에서 <Picture 1> 처럼 부르는 모델
      fixedSteps: fixedStepsOf(recipe), // 레시피가 단계표(sigmas)를 정해 둔 모델은 단계 수를 바꿀 수 없다
    },
    variants: [],
    parts: [],
    partsBytes: 0,
    downloads: 0,
    updatedAt: '',
    score: null, // 순위에 쓰는 LMArena 점수 { board, rating, rank, votes, name, date } — 없으면 null(평가 없음)
    scores: {},
    unavailable: '',
  };
  if (!recipe) {
    item.unavailable = '이 엔진 버전에 없는 레시피입니다: ' + f.recipe;
    return item;
  }
  try {
    const main = await look.repo(f.main.repo);
    item.downloads = main.downloads;
    item.updatedAt = main.updatedAt;
    const re = new RegExp(f.main.match, 'i');
    const files = await look.dir(f.main.repo, f.main.dir || '');
    const extras = [];
    for (const x of f.extra || []) extras.push({ x, re: new RegExp(x.match, 'i'), files: await look.dir(x.repo, x.dir || '') });
    for (const file of files) {
      const m = re.exec(baseOf(file.path));
      if (!m || !file.size) continue;
      const quant = (m[1] || f.main.quant || 'default').toUpperCase();
      const more = [];
      let whole = true;
      // 생성 모델이 둘인 계열(Wan 2.2 A14B 등): 같은 양자화의 짝이 있어야 한다
      for (const e of extras) {
        const pair = e.files.find((g) => {
          const mm = e.re.exec(baseOf(g.path));
          return mm && (mm[1] || 'default').toUpperCase() === quant && g.size;
        });
        if (!pair) whole = false;
        else more.push({ slot: e.x.slot, category: e.x.category, repo: e.x.repo, path: pair.path, size: pair.size, sha256: pair.sha256 });
      }
      if (!whole) continue;
      item.variants.push({ quant, path: file.path, size: file.size, sha256: file.sha256, more, bytes: file.size + more.reduce((n, g) => n + g.size, 0) });
    }
    item.variants.sort((a, b) => a.bytes - b.bytes || quantRank(a.quant) - quantRank(b.quant));
    for (const p of f.parts || []) {
      const dirFiles = await look.dir(p.repo, dirOf(p.path));
      const hit = dirFiles.find((g) => g.path === p.path);
      if (!hit || !hit.size) throw new Error(`딸린 파일을 찾지 못했습니다: ${p.repo}/${p.path}`);
      const pr = await look.repo(p.repo);
      if (pr.gated) throw new Error(`로그인이 필요한 저장소입니다: ${p.repo}`);
      item.parts.push({ slot: p.slot, label: p.label || p.slot, category: p.category, repo: p.repo, path: p.path, size: hit.size, sha256: hit.sha256 });
    }
    item.partsBytes = item.parts.reduce((n, p) => n + p.size, 0);
    if (main.gated) item.unavailable = 'Hugging Face 에 로그인해 약관에 동의해야 받을 수 있는 모델입니다(아직 지원하지 않습니다).';
    else if (!item.variants.length) item.unavailable = '받을 수 있는 파일을 찾지 못했습니다.';
  } catch (e) {
    item.unavailable = String(e.message || e);
    if (e.transient) {
      failed.push(item.unavailable);
      // 저장소가 없어진 것이 아니라 이번에 못 물어본 것이다: 지난번에 확인한 파일 목록을 그대로 쓴다.
      // 예전에는 저장소 하나가 요청을 한 번 거절하면, 그것을 쓰는 모델들이 다음 날까지 "받을 수 없음"으로 나왔다
      if (old && old.variants.length) for (const k of ['variants', 'parts', 'partsBytes', 'downloads', 'updatedAt', 'unavailable']) item[k] = old[k];
    }
  }
  return item;
}

async function build({ log } = {}) {
  const look = lookup();
  const items = [];
  const failed = [];
  const prev = new Map(cached().items.map((i) => [i.id, i]));
  for (const f of families) {
    if (log) log(`${f.name} 확인 중…`);
    items.push(await buildItem(f, look, prev.get(f.id), failed));
  }
  // failed: 이번에 확인하지 못한 계열이 있다(지난번 것으로 메웠다). all: 하나도 확인하지 못했다(인터넷이 안 됨)
  const asked = families.filter((f) => recipeOf(f.recipe)).length;
  return { version: VERSION, fetchedAt: Date.now(), arena: await attachScores(items, { log }), items, ...(failed.length ? { failed: { count: failed.length, all: failed.length === asked, why: failed[0] } } : {}) };
}

// 순위 점수를 붙인다. 순위 자료를 받지 못했으면 지난번에 붙여 둔 점수를 그대로 쓴다(목록은 그대로 쓸 수 있어야 한다).
async function attachScores(items, { log } = {}) {
  let prev = null;
  try {
    prev = cached();
  } catch {}
  const keep = (error) => {
    const byId = new Map(((prev && prev.items) || []).map((i) => [i.id, i]));
    for (const it of items) {
      const old = byId.get(it.id);
      it.score = (old && old.score) || null;
      it.scores = (old && old.scores) || {};
    }
    return { ...((prev && prev.arena) || { fetchedAt: 0, dates: {} }), ok: false, error };
  };
  if (!arena.enabled()) return keep('');
  try {
    const data = await arena.fetchAll({ log });
    // 여러 판 가운데 일부만 받았으면 못 받은 판은 지난번 점수를 그대로 쓴다(예전에는 그 판의 점수가 조용히 사라져 순위가 뒤바뀌었다)
    const byId = new Map(((prev && prev.items) || []).map((i) => [i.id, i]));
    for (const it of items) Object.assign(it, arena.scoreFor(it, data, (byId.get(it.id) || {}).scores));
    const sum = arena.summary(data);
    return { ...sum, dates: { ...((prev && prev.arena && prev.arena.dates) || {}), ...sum.dates }, ...(data.missing.length ? { missing: data.missing } : {}) };
  } catch (e) {
    return keep(String((e && e.message) || e));
  }
}

function readJson(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && j.version === VERSION && Array.isArray(j.items) ? j : null;
  } catch {
    return null;
  }
}

// 계열표에서 빠진 항목은 버리고, 새로 생긴 계열은 아직 확인 전인 항목으로 넣는다. 계열표에만 적혀 있는 것은 늘 지금 것을 쓴다
function reconcile(data) {
  const byId = new Map(data.items.map((i) => [i.id, i]));
  const known = (f) => byId.has(f.id) && { ...byId.get(f.id), ...extrasOf(f) };
  const items = families.map((f) => known(f) || { id: f.id, kind: f.kind, engine: 'sd', name: f.name, maker: f.maker || '', about: f.about || '', license: f.license || '', url: f.url || '', recipe: f.recipe, tasks: tasksOf(f, recipeOf(f.recipe)), ...extrasOf(f), features: [], defaults: defaultsOf(recipeOf(f.recipe), f.params), limits: { sizeMultiple: 8, maxRefs: 0, refTag: false, frameStep: 1, frameOffset: 0, fixedFps: 0, fixedSteps: 0 }, variants: [], parts: [], partsBytes: 0, sound: false, unavailable: '아직 확인하지 못했습니다. [새로 고침]을 눌러 주세요.' });
  return { ...data, items };
}

function cached() {
  if (memo) return memo;
  const fromCache = cacheFile ? readJson(cacheFile) : null;
  const seed = readJson(SEED_FILE);
  memo = reconcile(fromCache || seed || { version: VERSION, fetchedAt: 0, items: [] });
  // 앱에 넣어 둔 목록은 오래된 것으로 친다(곧 새로 받는다)
  if (!fromCache) memo.fetchedAt = 0;
  return memo;
}

const partial = (data) => !!(data.failed || (data.arena && ((data.arena.ok === false && data.arena.error) || data.arena.missing)));
const isStale = (data) => !data || !data.fetchedAt || Date.now() - data.fetchedAt > (partial(data) ? RETRY_MS : TTL_MS);

// 새로 받는다. 한 계열도 확인하지 못했으면(인터넷이 안 됨) 예전 목록을 그대로 둔다.
function refresh(opts = {}) {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const next = await build(opts);
    if (next.failed && next.failed.all) throw new Error(next.failed.why);
    memo = next;
    if (cacheFile) await writeFileAtomic(cacheFile, JSON.stringify(next)).catch(() => {});
    return next;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

const item = (id) => cached().items.find((i) => i.id === id) || null;
const family = (id) => families.find((f) => f.id === id) || null;

// 고른 양자화로 받아야 할 파일들. 크기 · sha256 은 설치할 때 Hugging Face 에 다시 물어 확정한다(여기 값은 표시용).
//   old: 저장소가 파일을 새로 올리기 전의 생성 모델 파일(이 PC 에 있는 것을 가져올 때)
function plan(it, quant, old) {
  const v = old || it.variants.find((x) => x.quant === String(quant || '').toUpperCase());
  if (!v) throw new Error(`이 모델에 ${quant} 파일이 없습니다.`);
  const f = family(it.id);
  const files = [{ slot: f.main.slot, category: f.main.category, repo: f.main.repo, path: v.path, size: v.size, sha256: v.sha256 }];
  for (const g of v.more || []) files.push({ slot: g.slot, category: g.category, repo: g.repo, path: g.path, size: g.size, sha256: g.sha256 });
  for (const p of it.parts) files.push({ slot: p.slot, category: p.category, repo: p.repo, path: p.path, size: p.size, sha256: p.sha256 });
  return files;
}

module.exports = { init, cached, isStale, partial, refresh, build, item, family, plan, recipeOf, visionSlot, lookup, dirOf, defaultsOf, fixedStepsOf, SEED_FILE, VERSION };

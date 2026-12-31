// 모델 순위 만들기
//  - Hugging Face GGUF: 인기·트렌딩 상위와 잘 알려진 양자화 제공자의 모델. hf.co/<repo>:<quant> 로 바로 설치한다
//  - LMArena 리더보드 데이터셋: 실제 평가 점수(종합/코딩/한국어)
//  - 검열 해제 개조판(abliterated 등)은 본 순위에서 빼고 "미검열" 목록으로 따로 만든다
// 순위는 성능 점수 하나로만 매긴다(LMArena 평가, 없으면 크기와 나온 시기로 낮춰 잡은 추정) — 어느 PC 에서 보든 같은 순위다.
// 인기·최근 갱신은 순위에 들어가지 않는다. 그런 것으로 골라 보는 일은 화면의 필터가 한다(shared/facets.js).
// "이 PC 에서 돌아가는가"와 "어느 양자화 파일을 받을까"는 화면이 그 PC 의 메모리로 따로 계산한다(shared/fit.js).
// 그래서 모델마다 받을 수 있는 양자화 파일을 전부 담아 둔다(variants).
// electron에 의존하지 않으므로 node 스크립트에서도 그대로 쓸 수 있다.
const fsp = require('fs/promises');
const path = require('path');

const request = require('./request');
const templateCaps = require('./engine/caps');
const { writeFileAtomic } = require('./atomic');

const CACHE_VERSION = 10; // 10: 순위 = 성능 점수만(인기·최신 제외), 처음 올라온 날(createdAt)·만든 곳(maker) 추가
const TTL_MS = 6 * 60 * 60 * 1000; // 6시간마다 자동 갱신
const RETRY_MS = 20 * 60 * 1000; // 소스 하나를 못 받은 채로 만든 순위는 이만큼 지나면 다시 받아 본다(main.js 의 타이머)
const MAX_ITEMS = 100; // 찾은 것은 거의 다 싣는다(작은 모델은 점수가 낮아 아래쪽에 있지만, 작은 PC 에서는 그것이 돌릴 수 있는 전부다)
const MAX_UNCENSORED = 25;
const MIN_PARAMS_B = 0.5; // 이보다 작은 모델은 대화용으로 쓰기 어렵다

// ---------- 공통 유틸 ----------
const http = (url, timeout) => request.getJson(url, { timeout, tries: 4, patient: true }); // 뒤에서 하는 일이라 조금 더 기다린다(1 · 3 · 8초, 짧은 요청 제한)

async function pool(items, limit, fn) {
  const out = new Array(items.length).fill(null);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try {
        out[idx] = await fn(items[idx], idx);
      } catch {
        out[idx] = null;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));

// 이름에서 파라미터 크기 토큰을 뽑는다. "Qwen3.8-27B" → 27, "Qwen3.5-35B-A3B" → 35 (A3B는 활성 파라미터라 무시)
function splitNameSize(raw) {
  const base = String(raw || '').replace(/\([^)]*\)/g, ' ');
  let size = 0;
  const stripped = base
    .replace(/(^|[^a-z0-9.])a\d+(?:\.\d+)?b(?![a-z0-9])/gi, '$1 ')
    .replace(/(^|[^a-z0-9.])(\d+(?:\.\d+)?)\s?b(?![a-z0-9])/gi, (m, pre, n) => {
      if (!size) size = parseFloat(n);
      return pre + ' ';
    });
  return { key: norm(stripped), size };
}

const ageDays = (ts) => (ts ? Math.max(0, Date.now() - ts) / 86400000 : 500);
// 오래된 모델일수록 같은 크기라도 약하다고 본다 (2년 지나면 절반 수준)
const ageDecay = (ts) => 0.45 + 0.55 * Math.exp(-ageDays(ts) / 300);
// 모델이 나온 때: GGUF 저장소가 처음 올라온 날. 마지막 수정일은 설명서만 고쳐도 바뀌므로 그 날짜를 모를 때만 쓴다.
const releasedAt = (it) => it.createdAt || it.updatedAt || 0;
// 검열 해제·롤플레이 등 개조판은 "평가받은 원본"이 아니므로 추천에서 제외
const MODDED = /(abliterat|uncensor|heretic|unbound|nsfw|roleplay|erotic|lewd|jailbreak|decensor|obliterat|unfiltered|amoral|horror|thedrummer|(^|[-_.])rp([-_.]|$))/i;
const TRUSTED_QUANTIZERS = new Set(['unsloth', 'bartowski', 'lmstudio-community', 'mradermacher', 'ggml-org', 'second-state']);
// 올린 모델 목록을 따로 훑어볼 제공자(mradermacher 는 양이 너무 많아 트렌딩만 본다)
const QUANTIZER_FEEDS = ['unsloth', 'bartowski', 'lmstudio-community', 'ggml-org'];
// "미검열 모델" 목록에 넣는 것: 거부 응답을 제거한 개조판. 창작·성인물용 파인튜닝은 성격이 달라 넣지 않는다.
const UNCENSORED = /(abliterat|uncensor|heretic|decensor|obliterat|unfiltered|lorablated|amoral)/i;
const CREATIVE = /(nsfw|roleplay|erotic|lewd|horror|(^|[-_.])rp([-_.]|$))/i;
const NOT_CHAT = /(image|flux|sdxl|diffus|video|(^|[-_.\/])(wan|ltx|tts|asr|whisper|embed|rerank|clip|t5)[-_.\d])/i;

// 개조판 이름에서 원본 모델 이름을 추정한다. "Huihui-Qwen3-14B-abliterated-v2" → "Qwen3-14B"
function stripModded(name) {
  return String(name || '')
    .replace(/huihui[-_]?(ai)?[-_.]?/gi, '')
    .replace(/josiefied[-_.]?/gi, '')
    .replace(/[-_.]?(abliterat|uncensor|heretic|decensor|obliterat|unfiltered|lorablated|amoral)[a-z]*/gi, '')
    .replace(/[-_.](v\d+(\.\d+)*|i1|imatrix|gguf|neo|max|ultra|plus|fixed|final)(?=$|[-_.])/gi, '')
    .replace(/[-_.]{2,}/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '');
}

// ---------- LMArena ----------
// 리더보드에는 다른 이름으로 실린 모델: 저장소 이름 → 리더보드 이름(모델 카드의 제목에서 확인한 것)
const ARENA_NAMES = [[/^nemochonk-nano-95b/i, 'Mistral 5 Nano']];
// 원본 모델의 이름과 크기(B) → 리더보드에서 찾을 열쇠(matchArena)
function matchOf(baseName, paramsB) {
  const [, name] = ARENA_NAMES.find(([re]) => re.test(baseName)) || [null, baseName];
  const sp = splitNameSize(name);
  return { k0: sp.key, kFull: norm(name), sizeB: sp.size || Math.round(paramsB) };
}

async function fetchArena(log, prev) {
  const cats = ['overall', 'coding', 'korean'];
  const byName = new Map();
  const missed = [];
  let publishDate = '';
  const entryOf = (name) => {
    let e = byName.get(name);
    if (!e) byName.set(name, (e = { name, ...splitNameSize(name), ratings: {} }));
    return e;
  };
  // 부문별로 동시에 받아온다. datasets-server 가 가끔 느려서 요청마다 몇 번씩 다시 해 본다(request.js).
  await Promise.all(
    cats.map(async (cat) => {
      const got = [];
      let offset = 0;
      try {
      for (let page = 0; page < 6; page++) {
        const where = `"category"='${cat}' AND "license"<>'Proprietary'`;
        const url =
          'https://datasets-server.huggingface.co/filter?dataset=lmarena-ai%2Fleaderboard-dataset&config=text&split=latest' +
          `&where=${encodeURIComponent(where)}&orderby=${encodeURIComponent('"rating" DESC')}&offset=${offset}&length=100`;
        const j = await http(url, 30000);
        const rows = j.rows || [];
        for (const { row } of rows) {
          if (!row || !row.model_name || !isFinite(row.rating)) continue;
          got.push([row.model_name, Math.round(row.rating * 10) / 10]);
          if (row.leaderboard_publish_date > publishDate) publishDate = row.leaderboard_publish_date;
        }
        offset += rows.length;
        if (rows.length < 100 || offset >= (j.num_rows_total || 0)) break;
      }
      } catch (e) {
        const old = ((prev && prev.entries) || []).filter((x) => x.ratings[cat]);
        if (!old.length) throw e;
        missed.push(cat);
        got.splice(0, got.length, ...old.map((x) => [x.name, x.ratings[cat]]));
      }
      for (const [name, v] of got) entryOf(name).ratings[cat] = v;
      log && log(`LMArena ${cat} 점수 수집`);
    })
  );
  const entries = [...byName.values()].filter((e) => e.ratings.overall);
  if (!entries.length) throw new Error('리더보드 응답이 비어 있습니다');
  const top = {};
  for (const cat of cats) top[cat] = Math.max(0, ...entries.map((e) => e.ratings[cat] || 0));
  if (missed.length === cats.length) throw new Error('LMArena 에 연결하지 못했습니다');
  return { entries, top, publishDate: publishDate || (prev && prev.publishDate) || '', missed: missed.length };
}

const NAME_SUFFIX = /^(it|instruct|chat|thinking|preview|exp|latest)*$/;
const ORG_PREFIX = /^(nvidia|google|meta|microsoft|alibaba|qwen|openai|mistralai|mistral|ibm|deepseekai|deepseek|zai|zaiorg|xiaomi|tencent|thinky|moonshotai|moonshot|minimaxai|minimax|stepfun|cohere|unsloth|bartowski|lmstudiocommunity)$/;

// 후보(k0 = 크기를 뺀 이름 키, sizeB = 파라미터 수) ↔ 리더보드 항목 매칭
function matchArena(arena, cand) {
  if (!arena || !cand.k0) return null;
  const sameFamily = (e) =>
    e.key === cand.k0 ||
    (e.key.startsWith(cand.k0) && NAME_SUFFIX.test(e.key.slice(cand.k0.length))) ||
    (e.key.endsWith(cand.k0) && ORG_PREFIX.test(e.key.slice(0, -cand.k0.length))) ||
    (cand.k0.startsWith(e.key) && NAME_SUFFIX.test(cand.k0.slice(e.key.length)));
  let best = null;
  let sibling = null;
  for (const e of arena.entries) {
    if (e.size) {
      if (!cand.sizeB || !sameFamily(e)) continue;
      if (Math.abs(e.size - cand.sizeB) <= 0.26) {
        if (!best || (e.ratings.overall || 0) > (best.ratings.overall || 0)) best = e;
      } else {
        // 같은 계열의 다른 크기: 가장 가까운 크기를 추정 기준으로 삼는다
        const d = Math.abs(Math.log2(e.size / cand.sizeB));
        if (!sibling || d < sibling.d - 0.01 || (Math.abs(d - sibling.d) <= 0.01 && e.ratings.overall < sibling.e.ratings.overall)) sibling = { e, d };
      }
    } else {
      // 리더보드 이름에 크기가 없으면 이름이 똑같을 때만 인정한다
      const ok = e.key === cand.k0 || e.key === cand.kFull || (e.key.endsWith(cand.k0) && ORG_PREFIX.test(e.key.slice(0, -cand.k0.length)));
      if (ok && (!best || (e.ratings.overall || 0) > (best.ratings.overall || 0))) best = e;
    }
  }
  if (best) {
    return {
      name: best.name,
      estimated: false,
      overall: Math.round(best.ratings.overall),
      coding: best.ratings.coding ? Math.round(best.ratings.coding) : null,
      korean: best.ratings.korean ? Math.round(best.ratings.korean) : null,
    };
  }
  if (sibling && sibling.d <= 2.2) {
    // 파라미터가 절반이 될 때마다 약 30점 하락(반대로 커질 때는 보수적으로 +20점, 최대 +30), 불확실성 -15
    const ratio = Math.log2(cand.sizeB / sibling.e.size);
    const delta = (ratio < 0 ? 30 * ratio : Math.min(30, 20 * ratio)) - 15;
    const adj = (v) => (v ? Math.round(v + delta) : null);
    return {
      name: sibling.e.name,
      estimated: true,
      overall: adj(sibling.e.ratings.overall),
      coding: adj(sibling.e.ratings.coding),
      korean: adj(sibling.e.ratings.korean),
    };
  }
  return null;
}

// ---------- Hugging Face ----------
const HF_EXPAND = ['gguf', 'downloads', 'likes', 'lastModified', 'trendingScore', 'tags', 'createdAt', 'pipeline_tag']
  .map((e) => 'expand[]=' + e)
  .join('&');

// 파일 이름 → 양자화 표기. 설치할 때 파일을 고르는 쪽(engine/hf.js)과 같은 규칙을 쓴다.
const hfQuantOf = require('./engine/hf').quantOf;

// uncensored = true 면 검열 해제 개조판만 모은다(이름 검색으로 따로 받아온다).
//   prev: 지난번 목록(Map: 항목 id → 항목). 파일 목록을 못 받은 모델은 여기 적힌 양자화 목록을 쓴다.
//   stat: { reused } — 그렇게 지난번 것을 쓴 모델 수를 여기에 센다.
async function fetchHF(log, { uncensored = false, prev = null, stat = { reused: 0 } } = {}) {
  const q = (params) => `https://huggingface.co/api/models?filter=gguf&${params}&direction=-1&${HF_EXPAND}`;
  const urls = uncensored
    ? [
        q('search=abliterated&sort=trendingScore&limit=50'),
        q('search=abliterated&sort=downloads&limit=50'),
        q('search=uncensored&sort=trendingScore&limit=40'),
        q('search=uncensored&sort=downloads&limit=40'),
        q('search=heretic&sort=trendingScore&limit=40'),
        q('search=heretic&sort=downloads&limit=30'),
      ]
    : [
        q('pipeline_tag=text-generation&sort=trendingScore&limit=100'),
        q('pipeline_tag=text-generation&sort=downloads&limit=100'),
        q('pipeline_tag=image-text-to-text&sort=trendingScore&limit=50'),
        q('pipeline_tag=image-text-to-text&sort=downloads&limit=50'),
        // 잘 알려진 양자화 제공자가 올린 것: 유행이 지났어도 평가 점수가 좋은 모델(전체 상위 목록에는 안 잡힌다)을 찾는다
        ...QUANTIZER_FEEDS.flatMap((a) => [q(`author=${a}&sort=downloads&limit=60`), q(`author=${a}&sort=trendingScore&limit=40`)]),
        q('author=mradermacher&sort=trendingScore&limit=40'),
      ];
  // 목록 하나가 실패해도(일시적인 오류) 나머지로 계속한다
  let lastErr = null;
  const lists = await pool(urls, 4, async (u) => {
    try {
      const j = await http(u, 40000);
      if (!Array.isArray(j)) throw new Error('목록이 아닌 응답');
      return j;
    } catch (e) {
      lastErr = e;
      throw e;
    }
  });
  // 그래도 절반도 못 받았으면 이번 갱신은 실패로 친다. 받은 것만으로 만들면 모델이 한꺼번에 빠진 짧은 순위가
  // "방금 갱신한 순위"로 저장되어 다음 갱신 때까지 그대로 보인다 — 지난번 순위를 그대로 두는 편이 낫다.
  const got = lists.filter(Boolean).length;
  if (stat) stat.missed = urls.length - got;
  if (got * 2 < urls.length) {
    throw new Error((got ? `Hugging Face 목록을 ${urls.length}개 가운데 ${got}개만 받았습니다` : lastErr && lastErr.status === 429 ? 'Hugging Face 목록을 받지 못했습니다' : 'Hugging Face 에 연결하지 못했습니다') + (lastErr ? ': ' + lastErr.message : ''));
  }
  const all = new Map();
  for (const l of lists) for (const m of l || []) if (m && m.id && !all.has(m.id)) all.set(m.id, m);
  if (!all.size) throw new Error('Hugging Face 응답이 비어 있습니다');
  log && log(uncensored ? `Hugging Face 미검열 GGUF ${all.size}개 확인` : `Hugging Face GGUF ${all.size}개 확인`);

  const cands = [];
  for (const m of all.values()) {
    const params = (m.gguf?.total || 0) / 1e9;
    // 크기로는 거르지 않는다(어느 PC 에서 돌아가는지는 화면이 따로 표시한다). 너무 작은 것만 뺀다.
    if (params < MIN_PARAMS_B) continue;
    const tags = m.tags || [];
    const baseTag = tags.find((t) => t.startsWith('base_model:quantized:')) || '';
    const base = baseTag ? baseTag.slice('base_model:quantized:'.length) : '';
    const derived = tags.some((t) => /^base_model:(finetune|merge|adapter):/.test(t));
    if (/(^|[-_.])mtp([-_.]|$)/i.test(m.id)) continue; // 대화용이 아닌 변형(다중 토큰 예측 머리)
    // 대화용이 아닌 것(이미지·영상·음성 생성 모델과 그 텍스트 인코더 등) 제외.
    // 이름 검색이나 제공자별 목록에는 이런 것이 섞여 나온다. 대화 템플릿이 없는 파일은 엔진이 대화 형식을 알 수 없다.
    if (!m.gguf?.chat_template) continue;
    if (NOT_CHAT.test(m.id) || (m.pipeline_tag && !/^(text-generation|image-text-to-text|any-to-any)$/.test(m.pipeline_tag))) continue;
    if (uncensored) {
      if (!UNCENSORED.test(m.id) && !UNCENSORED.test(base)) continue;
      if (CREATIVE.test(m.id) || CREATIVE.test(base)) continue;
    } else {
      if (MODDED.test(m.id) || MODDED.test(base) || tags.some((t) => MODDED.test(t))) continue;
      if (derived) continue; // 파인튜닝·병합 파생판은 원본 평가를 물려받을 수 없으므로 제외
    }
    const owner = m.id.split('/')[0];
    const trusted = TRUSTED_QUANTIZERS.has(owner.toLowerCase()) || (base && base.split('/')[0].toLowerCase() === owner.toLowerCase());
    // 같은 모델인지는 저장소 이름으로 본다(올린 사람과 "-GGUF" 꼬리는 뺀다). 원본 표시가 없는 공식 GGUF 저장소도 같은 것으로 묶인다.
    const modelKey = norm(
      String(base || m.id)
        .split('/')
        .pop()
        .replace(/([-_.]?(gguf|imatrix|i1))+$/i, '')
    );
    cands.push({ m, params, base, trusted, dedupe: modelKey });
  }
  // 같은 원본을 여러 곳에서 양자화한 경우: 잘 알려진 양자화 제공자 우선, 그다음 다운로드 수
  const best = new Map();
  const better = (a, b) => (a.trusted !== b.trusted ? a.trusted : (a.m.downloads || 0) > (b.m.downloads || 0));
  for (const c of cands) {
    const cur = best.get(c.dedupe);
    if (!cur || better(c, cur)) best.set(c.dedupe, c);
  }
  const uniq = [...best.values()];
  const byDl = [...uniq].sort((a, b) => (b.m.downloads || 0) - (a.m.downloads || 0));
  const byTrend = [...uniq].sort((a, b) => (b.m.trendingScore || 0) - (a.m.trendingScore || 0));
  const n = Math.max(1, uniq.length - 1);
  for (const c of uniq) c.pop01 = 1 - (0.5 * byDl.indexOf(c) + 0.5 * byTrend.indexOf(c)) / n;
  uniq.sort((a, b) => b.pop01 - a.pop01);
  let picked;
  if (uncensored) picked = uniq.slice(0, 30);
  else {
    // 인기 순으로만 뽑으면 큰 모델에 밀려 작은 모델이 거의 남지 않는다.
    // 그래픽카드가 없거나 작은 PC 에서도 고를 것이 있도록 작은 모델(9B 이하) 몫을 따로 둔다.
    const main = uniq.slice(0, 70);
    const taken = new Set(main);
    picked = [...main, ...uniq.filter((c) => c.params <= 9 && !taken.has(c)).slice(0, 26)];
  }

  const results = await pool(picked, 5, async (c) => {
    const id = c.m.id;
    let vars;
    let hasProjector;
    let tree;
    const old = prev && prev.get(`hf:${id}`);
    const kept = old && Array.isArray(old.variants) && old.variants.length > 0; // 지난번에 받아 둔 양자화 목록이 있는가
    const reuse = () => {
      vars = old.variants.map((v) => ({ quant: v.quant, sizeBytes: v.sizeBytes }));
      hasProjector = (old.capabilities || []).includes('vision');
    };
    let filesAt = Date.parse(c.m.lastModified || '') || 0;
    if (kept && filesAt && old.filesAt === filesAt) reuse(); // 그 뒤로 저장소가 그대로다: 다시 묻지 않는다(한 번 갱신에 145번 묻던 것이 크게 준다)
    else {
      try {
        tree = await http(`https://huggingface.co/api/models/${id}/tree/main`, 20000);
        if (!Array.isArray(tree)) throw new Error('목록이 아닌 응답');
      } catch (e) {
        // 이 모델의 파일 목록을 이번에 받지 못했다(일시적인 오류나 요청 제한). 받아 둔 것이 있으면 그것을 쓴다 —
        // 갱신할 때마다 연결 상태에 따라 모델이 목록에서 빠졌다 들어왔다 하며 순위 번호가 흔들리지 않게.
        filesAt = 0;
        if (!kept) {
          if (e.transient) stat.missed++; // 이번에는 빠진다: 6시간을 기다리지 않고 곧 다시 받게 한다
          throw e;
        }
        reuse();
        stat.reused++;
      }
    }
    if (!vars) {
      const files = (tree || []).filter((f) => f.type === 'file' && /\.gguf$/i.test(f.path));
      hasProjector = files.some((f) => /mmproj/i.test(f.path));
      // 받을 수 있는 양자화 파일 전부(파일 하나짜리만 — 여러 조각으로 나뉜 것은 이 앱이 설치하지 못한다).
      // 설치할 때는 engine/hf.js 가 양자화 표기로 같은 파일을 다시 찾는다(같은 표기가 여럿이면 이름이 가장 짧은 것).
      const byQuant = new Map();
      for (const f of files) {
        if (/mmproj/i.test(f.path) || /-\d{5}-of-\d{5}/.test(f.path)) continue;
        const quant = hfQuantOf(f.path);
        if (!quant || /^(BF16|F16|F32)$/.test(quant)) continue;
        if (/mtp/i.test(f.path)) continue;
        if (!(f.size > 0)) continue;
        // 모델 본체가 아닌 파일(큰 모델 저장소에 딸린 작은 부속 파일 등)은 뺀다: 가중치당 비트 수가 말이 안 되는 것
        const bpw = (f.size * 8) / (c.params * 1e9);
        if (bpw < 1.5 || bpw > 24) continue;
        const cur = byQuant.get(quant);
        if (!cur || f.path.length < cur.file.length) byQuant.set(quant, { file: f.path, quant, sizeBytes: f.size });
      }
      vars = [...byQuant.values()].sort((a, b) => a.sizeBytes - b.sizeBytes).map((v) => ({ quant: v.quant, sizeBytes: v.sizeBytes }));
    }
    if (!vars.length) return null;
    const repoName = id.split('/')[1].replace(/[-_.]?(gguf|imatrix|i1)\b/gi, '');
    // 개조판은 원본 모델 이름으로 평가 점수를 찾는다
    const baseName = uncensored ? stripModded(c.base ? c.base.split('/')[1] : repoName) : c.base ? c.base.split('/')[1] : repoName;
    const tags = c.m.tags || [];
    const caps = [];
    if (hasProjector || c.m.pipeline_tag === 'image-text-to-text' || tags.includes('vision')) caps.push('vision');
    const tpl = c.m.gguf?.chat_template || '';
    // 템플릿으로 기능 판별(내장 엔진과 같은 규칙)
    const fromTpl = templateCaps.fromTemplate(tpl);
    if (fromTpl.tools) caps.push('tools');
    if (fromTpl.thinking) caps.push('thinking');
    return {
      id: `hf:${id}`,
      source: 'hf',
      name: id.split('/')[1],
      repo: id, // 설치 이름은 hf.co/<repo>:<양자화>
      family: id,
      paramsB: Math.round(c.params * (c.params < 10 ? 100 : 10)) / (c.params < 10 ? 100 : 10),
      variants: vars, // 작은 것부터
      ctx: c.m.gguf?.context_length || 0,
      capabilities: caps,
      description: c.base ? `${c.base} 의 GGUF 양자화 (${id.split('/')[0]})` : `${id.split('/')[0]} 제공 GGUF`,
      downloads: c.m.downloads || 0,
      likes: c.m.likes || 0,
      createdAt: Date.parse(c.m.createdAt || '') || 0, // 이 GGUF 가 처음 올라온 날("출시 ○ 이내" 필터와 나이 계산의 기준)
      updatedAt: Date.parse(c.m.lastModified || c.m.createdAt || '') || 0,
      filesAt, // 이 파일 목록을 읽었을 때의 마지막 수정일(그대로면 다시 묻지 않는다)
      maker: (c.base || id).split('/')[0], // 원본 모델을 만든 곳(원본 표시가 없으면 올린 곳)
      url: `https://huggingface.co/${id}`,
      arch: c.m.gguf?.architecture || '',
      pop01: c.pop01,
      match: matchOf(baseName, c.params),
      baseKey: norm(baseName),
      ...(uncensored ? { uncensored: true, original: baseName } : {}),
    };
  });
  return results.filter(Boolean);
}

// ---------- 합치기 · 점수 ----------
// inherited = true: 개조판 목록. 평가 점수는 원본 모델의 것을 빌려 온 것이므로 추정으로 표시하고 조금 깎는다.
function scoreAll(items, arena, { inherited = false } = {}) {
  const topOverall = arena?.top?.overall || 1500;
  const lo = 1100;
  for (const it of items) {
    it.arena = it.match ? matchArena(arena, it.match) : null;
    if (it.arena && inherited) {
      it.arena.estimated = true;
      it.arena.inherited = true;
    }
    const p = it.paramsB || 1;
    let quality;
    if (it.arena) {
      quality = clamp((it.arena.overall - lo) / (topOverall - lo)) * 100 * (inherited ? 0.93 : it.arena.estimated ? 0.97 : 1);
    } else {
      // 평가 점수가 없으면 크기와 나온 시기로 보수적으로 추정(큰 모델일수록, 새 모델일수록 높게. 그래도 평가받은 모델보다 낮게 잡는다)
      quality = clamp((30 + 16 * Math.log2(Math.max(1, p) / 8)) / 100, 0.05, 0.7) * 100 * ageDecay(releasedAt(it)) * 0.9;
    }
    // 순위는 이 성능 점수 하나로만 매긴다(0~100). 인기·최근 갱신·PC 사양·양자화는 들어가지 않는다.
    it.perf = quality; // 줄 세울 때만 쓰는, 반올림하지 않은 값
    it.score = Math.round(quality * 10) / 10;
    // 점수의 근거: arena(직접 평가받음) / estimated(같은 계열에서 추정) / inherited(원본의 점수를 빌려 옴) / none(평가 없음)
    it.scoreParts = {
      quality: Math.round(quality),
      basis: it.arena ? (it.arena.inherited ? 'inherited' : it.arena.estimated ? 'estimated' : 'arena') : 'none',
    };
    delete it.match;
    delete it.pop01;
  }
  // 평가 점수도 없고 나온 지 1년 반이 넘은 모델은 뺀다
  items = items.filter((it) => it.arena || ageDays(releasedAt(it)) <= 540);
  // 성능 점수가 같으면: LMArena 점수 → 큰 모델 → 많이 받은 모델 → 이름(갱신할 때마다 순서가 흔들리지 않게)
  const overall = (it) => (it.arena && it.arena.overall) || 0;
  items.sort((a, b) => b.perf - a.perf || overall(b) - overall(a) || (b.paramsB || 0) - (a.paramsB || 0) || (b.downloads || 0) - (a.downloads || 0) || String(a.id).localeCompare(String(b.id)));
  for (const it of items) delete it.perf;
  return items;
}

//   prevArena: 리더보드를 못 받았을 때 쓸 지난 점수
//   prev: 지난번 결과({ items, uncensored }). 일부 모델의 파일 목록을 못 받았을 때 그 모델의 양자화 목록을 여기서 가져온다
async function build({ log, prevArena, prev } = {}) {
  const sources = {};
  const byId = (list) => new Map((Array.isArray(list) ? list : []).filter((it) => it && it.id).map((it) => [it.id, it]));
  const stat = { reused: 0 };
  const statU = { reused: 0 };
  // 동시에 받아온다. 리더보드를 못 받으면 지난번에 받아 둔 점수를 그대로 쓴다.
  const [a, h, u] = await Promise.allSettled([
    fetchArena(log, prevArena),
    fetchHF(log, { prev: byId(prev && prev.items), stat }),
    fetchHF(log, { uncensored: true, prev: byId(prev && prev.uncensored), stat: statU }),
  ]);
  let arena = null;
  if (a.status === 'fulfilled') {
    arena = a.value;
    sources.arena = { ok: true, count: arena.entries.length, date: arena.publishDate, missed: arena.missed };
  } else {
    arena = prevArena || null;
    sources.arena = { ok: false, error: String(a.reason?.message || a.reason), usedPrevious: !!arena };
  }
  const hfItems = h.status === 'fulfilled' ? h.value : [];
  // reused: 파일 목록을 이번에 못 받아 지난번 양자화 목록을 그대로 쓴 모델 수, missed: 받지 못한 목록 수(순위가 짧을 수 있다)
  sources.hf = h.status === 'fulfilled' ? { ok: true, count: hfItems.length, reused: stat.reused, missed: stat.missed } : { ok: false, error: String(h.reason?.message || h.reason) };
  if (!hfItems.length) {
    throw new Error(h.status === 'rejected' ? String(h.reason?.message || h.reason) : 'Hugging Face 에서 조건에 맞는 모델을 찾지 못했습니다');
  }
  const items = scoreAll(hfItems, arena).slice(0, MAX_ITEMS);
  items.forEach((it, i) => {
    it.rank = i + 1;
    delete it.baseKey;
  });

  // 미검열(검열 해제 개조판) 목록: 같은 원본에서 나온 개조판은 점수 높은 둘까지만
  let uncensored;
  if (u.status === 'fulfilled') {
    sources.uncensored = { ok: true, count: u.value.length, reused: statU.reused, missed: statU.missed };
    // 한 사람이 올린 비슷한 변형으로 목록이 채워지지 않게 제작자당 셋까지만
    const seenCount = new Map();
    const under = (key, max) => {
      seenCount.set(key, (seenCount.get(key) || 0) + 1);
      return seenCount.get(key) <= max;
    };
    uncensored = scoreAll(u.value, arena, { inherited: true })
      .filter((it) => under('o:' + it.baseKey, 2) && under('w:' + String(it.family).split('/')[0].toLowerCase(), 3))
      .slice(0, MAX_UNCENSORED);
    uncensored.forEach((it, i) => {
      it.rank = i + 1;
      delete it.baseKey;
    });
  } else {
    // 이 목록만 못 받았다: 지난번 목록을 그대로 둔다.
    // (예전에는 빈 목록으로 바꿔 저장해서, 다음 갱신 때까지 미검열 목록이 통째로 비어 보였다)
    uncensored = prev && Array.isArray(prev.uncensored) ? prev.uncensored : [];
    sources.uncensored = { ok: false, error: String(u.reason?.message || u.reason), usedPrevious: uncensored.length > 0, count: uncensored.length };
  }

  return {
    version: CACHE_VERSION,
    updatedAt: Date.now(),
    arenaDate: arena?.publishDate || '',
    sources,
    items,
    uncensored,
    arena,
  };
}

// ---------- 캐시 ----------
let cacheFile = null;
let seedFile = path.join(__dirname, '..', '..', 'assets', 'seed-recs.json');
let memo = null;
let inflight = null;

function init(dir) {
  cacheFile = path.join(dir, 'recommendations.json');
}

async function readJson(file) {
  try {
    const j = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (j && j.version === CACHE_VERSION && Array.isArray(j.items)) return j;
  } catch {}
  return null;
}

async function cached() {
  if (memo) return memo;
  memo = (cacheFile && (await readJson(cacheFile))) || null;
  if (!memo) {
    const seed = await readJson(seedFile);
    if (seed) memo = { ...seed, seed: true };
  }
  return memo;
}

// 받지 못한 소스가 있던 갱신(지난번 점수·목록으로 메운 것)은 6시간을 기다리지 않고 곧 다시 해 본다
const partial = (data) => !!(data && data.sources) && Object.values(data.sources).some((s) => s && (s.ok === false || s.missed > 0));
function isStale(data) {
  if (!data || data.seed) return true;
  return Date.now() - (data.updatedAt || 0) > (partial(data) ? RETRY_MS : TTL_MS);
}

// 리더보드를 못 받았을 때 쓸 지난 점수. 캐시 형식이 바뀐 뒤에도 쓸 수 있게 버전은 따지지 않는다.
async function lastArena() {
  if (memo && memo.arena) return memo.arena;
  for (const file of [cacheFile, seedFile]) {
    if (!file) continue;
    try {
      const j = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (j && j.arena && Array.isArray(j.arena.entries) && j.arena.entries.length) return j.arena;
    } catch {}
  }
  return null;
}

async function refresh({ log } = {}) {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const prev = await cached();
      const data = await build({ log: (m) => inflight && log && log(m), prevArena: await lastArena(), prev });
      memo = data;
      if (cacheFile) {
        try {
          await writeFileAtomic(cacheFile, JSON.stringify(data));
        } catch {}
      }
      return data;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

// 설치한 모델들의 점수(내 모델도 순위표와 같은 잣대로 줄 세운다) → Map(이름 → { score, scoreBasis })
//   순위표에 있는 모델이면 거기의 점수, 없으면(가져온 모델 · 목록에서 빠진 모델) 이름과 크기로 같은 방법으로 매긴다
function scoreOwned(models, data) {
  const out = new Map();
  if (!data) return out;
  const known = new Map();
  for (const it of [...(data.uncensored || []), ...(data.items || [])]) known.set((it.source === 'strata' ? 'strata/' + it.name : 'hf.co/' + it.repo).toLowerCase(), it);
  for (const m of models) {
    const [path, tag = ''] = m.name.split(/:(?=[^:/]*$)/);
    let it = known.get(path.toLowerCase());
    if (!it) {
      const own = path.split('/').pop().replace(/[-_.]?(gguf|imatrix|i1)\b/gi, '') + (/^\d+(\.\d+)?b/i.test(tag) ? '-' + tag : ''); // Ollama 의 qwen3:8b
      const modded = UNCENSORED.test(own) || MODDED.test(own);
      const n = parseFloat(m.parameterSize) || 0;
      const paramsB = /m$/i.test(m.parameterSize || '') ? n / 1000 : n;
      [it] = scoreAll([{ id: m.name, name: own, paramsB, createdAt: Date.parse(m.modifiedAt || '') || Date.now(), match: matchOf(modded ? stripModded(own) : own, paramsB) }], data.arena, { inherited: modded });
    }
    if (it) out.set(m.name, { score: it.score, scoreBasis: it.scoreParts ? it.scoreParts.basis : 'none' });
  }
  return out;
}

module.exports = { scoreOwned, init, cached, isStale, partial, refresh, build, lastArena, RETRY_MS, matchArena, matchOf, splitNameSize, stripModded, scoreAll };

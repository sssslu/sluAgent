// LMArena 공개 순위 자료에서 이미지 · 영상 판의 점수를 읽어 목록 항목에 붙인다.
//   자료: Hugging Face 데이터셋 lmarena-ai/leaderboard-dataset (대화 순위 recommend.js 와 같은 곳)
//   판: text_to_image · text_to_video · image_to_video, 그 가운데 "overall" 부문, 공개 모델(license 가 Proprietary 가 아닌 것)만.
//   (image_edit 판은 쓰지 않는다 — 글로 시켜 고치는 기능의 점수라서, 이 앱의 "이미지 → 이미지"와 같은 것이 아니다)
// 항목과 잇는 방법: 계열표(families.json)의 arena 에 적어 둔 이름과 순위 자료의 model_name 이 같아야 한다(기호 · 대소문자는 가리지 않는다).
//   이름이 비슷한 다른 모델의 점수를 끌어다 쓰지 않는다 — 점수가 없으면 "평가 없음"으로 둔다.
// 소리 모델에는 공통 순위 자료가 없다.
const hf = require('../engine/hf');

const BOARDS = { t2i: 'text_to_image', t2v: 'text_to_video', i2v: 'image_to_video' };
const DEFAULT_BASE = 'https://datasets-server.huggingface.co';

// 시험에서는 SLUAGENT_ARENA_BASE 로 가짜 서버를 가리킨다. 가짜 Hugging Face(SLUAGENT_HF_BASE)만 지정했으면 순위 자료는 건너뛴다(밖으로 나가지 않게).
function base() {
  if (process.env.SLUAGENT_ARENA_BASE !== undefined) return process.env.SLUAGENT_ARENA_BASE;
  return process.env.SLUAGENT_HF_BASE ? '' : DEFAULT_BASE;
}
const enabled = () => !!base();
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9.]+/g, '');

async function fetchBoard(config) {
  const rows = [];
  const where = `"category"='overall' AND "license"<>'Proprietary'`;
  for (let offset = 0; offset < 500; offset += 100) {
    const url = `${base()}/filter?dataset=lmarena-ai%2Fleaderboard-dataset&config=${config}&split=latest&where=${encodeURIComponent(where)}&orderby=${encodeURIComponent('"rating" DESC')}&offset=${offset}&length=100`;
    const j = await hf.getJson(url, 'LMArena 순위 자료');
    const got = (j && j.rows) || [];
    for (const { row } of got) {
      if (!row || !row.model_name || !isFinite(row.rating)) continue;
      rows.push({ name: String(row.model_name), rating: Math.round(Number(row.rating)), rank: Number(row.rank) || 0, votes: Number(row.vote_count) || 0, date: String(row.leaderboard_publish_date || '') });
    }
    if (got.length < 100) break;
  }
  return rows;
}

// → { fetchedAt, boards: { t2i: { date, rows }, … } }. 한 판도 못 받았으면 던진다.
async function fetchAll({ log } = {}) {
  const boards = {};
  let lastError = null;
  await Promise.all(
    Object.entries(BOARDS).map(async ([key, config]) => {
      try {
        const rows = await fetchBoard(config);
        boards[key] = { date: rows.reduce((d, r) => (r.date > d ? r.date : d), ''), rows };
        if (log) log(`LMArena ${config} 점수 ${rows.length}개`);
      } catch (e) {
        lastError = e;
      }
    })
  );
  if (!Object.values(boards).some((b) => b.rows.length)) throw lastError || new Error('순위 자료가 비어 있습니다.');
  return { fetchedAt: Date.now(), boards };
}

// 이 항목이 볼 판: 그 모델이 하는 일의 판만 본다. 앞의 것이 순위에 쓰는 점수다(글 → 영상도 하고 이미지 → 영상도 하면 글 → 영상 점수가 먼저).
function boardsFor(item) {
  const t = item.tasks || [];
  if (item.kind === 'image') return ['t2i'];
  if (item.kind === 'video') return [...(t.includes('t2v') ? ['t2v'] : []), ...(t.includes('i2v') ? ['i2v'] : [])];
  return [];
}

// → { score: { board, rating, rank, votes, name, date } | null, scores: { 판: 같은 모양 } }
function scoreFor(item, data) {
  const names = (item.arena || []).map(norm).filter(Boolean);
  const scores = {};
  if (names.length && data && data.boards) {
    for (const key of boardsFor(item)) {
      const b = data.boards[key];
      if (!b) continue;
      const hit = b.rows.find((r) => names.includes(norm(r.name)));
      if (hit) scores[key] = { board: key, rating: hit.rating, rank: hit.rank, votes: hit.votes, name: hit.name, date: hit.date || b.date };
    }
  }
  const first = boardsFor(item).find((k) => scores[k]);
  return { score: first ? scores[first] : null, scores };
}

// 화면 머리말에 적을 것: 판마다 발표 날짜
const summary = (data, ok = true, error = '') => ({ ok, error, fetchedAt: (data && data.fetchedAt) || 0, dates: Object.fromEntries(Object.entries((data && data.boards) || {}).map(([k, b]) => [k, b.date])) });

module.exports = { BOARDS, enabled, base, norm, fetchAll, fetchBoard, scoreFor, boardsFor, summary };

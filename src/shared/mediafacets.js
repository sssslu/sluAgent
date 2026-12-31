// 이미지 · 영상 · 소리 모델 목록의 줄 세우기와 거르기 규칙.
// 화면(<script>, window.MediaFacets)과 오프라인 시험(require)이 이 파일을 같이 쓴다. 그리기는 renderer/js/media-home.js 가 한다.
//
// 줄 세우기: LMArena 점수가 있는 모델을 점수가 높은 순으로, 점수가 없는 모델은 그 뒤에 원래 순서대로 둔다.
//            (이 PC 의 사양은 순서에 쓰지 않는다 — 표시와 거르기에만 쓴다. 대화 목록과 같은 원칙)
// 거르기: 묶음(group) 안에서는 any(하나라도 맞으면) / one(하나만 고름), 묶음끼리는 전부 맞아야 통과. 이름 검색(sel.q)도 함께 겹친다.
//
// 줄(row) = { it, v, fit, download }
//   it        목록 항목(main/media/catalog.js · audiocatalog.js 가 만든 것)
//   v         고른 양자화 파일
//   fit       그 파일이 이 PC 에서 어떤지(shared/mediafit.js 의 fitOf 결과, 사양을 모르면 null)
//   download  지금 받아야 하는 양(바이트. 이미 있는 딸린 파일은 뺀 값)
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MediaFacets = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const GB = 1e9;
  const Q_MAX = 80;

  // 종류마다 모델이 하는 일
  const TASKS = {
    image: [
      ['t2i', '글 → 이미지'],
      ['edit', '그림 고치기'],
      ['i2i', '이미지 → 이미지'],
    ],
    video: [
      ['t2v', '글 → 영상'],
      ['i2v', '이미지 → 영상'],
      ['r2v', '참고 그림 → 영상'],
    ],
    audio: [
      ['tts', '글 → 음성'],
      ['clone', '목소리 복제'],
      ['design', '목소리 설계'],
      ['vc', '목소리 바꾸기'],
      ['asr', '받아쓰기'],
      ['music', '음악'],
      ['sfx', '효과음'],
      ['sep', '소리 나누기'],
    ],
  };
  const TASK_LABEL = Object.fromEntries([].concat(...Object.values(TASKS)));

  // 순위 자료의 판 이름
  const BOARD_LABEL = { t2i: '글 → 이미지', edit: '그림 고치기', t2v: '글 → 영상', i2v: '이미지 → 영상' };

  // 라이선스를 세 갈래로 묶는다(거르기용. 정확한 조건은 라이선스 글을 봐야 한다)
  const LICENSE_CLASS = {
    'apache-2.0': 'free',
    mit: 'free',
    'openrail++': 'terms',
    'creativeml-openrail-m': 'terms',
    'stabilityai-ai-community': 'terms',
    'ltx-2-community-license-agreement': 'terms',
    'minimax-h3-community-license-agreement': 'terms',
    'minimax-h3-image-community-license-agreement': 'terms',
    'gpl-3.0': 'terms',
    'qwen-research': 'nc',
  };
  const licenseClass = (lic) => LICENSE_CLASS[String(lic || '').toLowerCase()] || 'terms';

  const FAST = ['gpu', 'tight', 'cpu'];
  const SLOW = ['partial', 'cpuslow'];
  const SIZES = [2, 5, 10, 20, 40];

  // options: [값, 화면에 적는 말, 설명]
  function groups(kind, { hasHw = true } = {}) {
    const out = [];
    if (hasHw) {
      out.push({
        key: 'pc',
        label: '내 PC에서',
        kind: 'any',
        tip: '파일 크기로 셈한 어림입니다.',
        options: [
          ['fast', '돌아감', '모델이 그래픽카드 메모리에 들어가거나, 그래픽카드 없이도 기다릴 만한 크기입니다.'],
          ['slow', '느림', '일부가 RAM 에서 돌거나, 그래픽카드 없이 돌리기에는 큰 모델입니다.'],
          ['no', '못 돌림', '이 PC 의 메모리에 들어가지 않을 것으로 보입니다.'],
        ],
      });
    }
    out.push({
      key: 'size',
      label: '받는 양',
      kind: 'one',
      tip: '지금 받아야 하는 파일 크기(이미 받아 둔 딸린 파일은 뺍니다).',
      options: SIZES.map((n) => [String(n), `${n}GB 이하`, '']),
    });
    out.push({
      key: 'lic',
      label: '라이선스',
      kind: 'any',
      tip: '큰 갈래만 나눈 것입니다. 정확한 조건은 모델 페이지의 라이선스 글을 확인하세요.',
      options: [
        ['free', '자유 이용 (Apache · MIT)', '상업적 이용을 포함해 자유롭게 쓸 수 있는 라이선스입니다.'],
        ['terms', '조건 있음', '쓸 수는 있지만 금지된 용도, 사업 규모, 다시 배포할 때의 조건 같은 제한이 붙은 라이선스입니다.'],
        ['nc', '연구 · 비상업', '연구 · 개인 용도로만 쓰는 라이선스입니다.'],
      ],
    });
    if (kind !== 'audio') {
      out.push({
        key: 'basis',
        label: '순위 자료',
        kind: 'any',
        tip: 'LMArena 에 이 모델의 점수가 있는지입니다.',
        options: [
          ['scored', 'LMArena 점수 있음', ''],
          ['none', '평가 없음', '점수가 없어 순위 뒤쪽에 둔 모델입니다.'],
        ],
      });
    }
    return out;
  }

  // ---------- 줄 세우기 ----------
  const ratingOf = (it) => (it && it.score && isFinite(it.score.rating) ? Number(it.score.rating) : null);
  // 이 판에서 받은 점수. 판이 다른 점수끼리는 견줄 수 없다(고치기 1233점이 그리기 1227점보다 나은 것이 아니다)
  const ratingIn = (it, board) => {
    if (!board) return ratingOf(it);
    const s = (it && it.scores && it.scores[board]) || (it && it.score && (it.score.board || board) === board ? it.score : null);
    return s && isFinite(s.rating) ? Number(s.rating) : null;
  };
  // 이미지 목록에서 줄을 세울 판: "그림 고치기"만 볼 때는 고치기 점수, 아니면 그리기 점수
  const boardFor = (kind, task) => (kind === 'image' ? (task === 'edit' ? 'edit' : 't2i') : '');
  // [{ it, rank }] — rank 는 (그 판의) 점수가 있는 모델만 1부터, 없으면 0
  function sortByScore(items, board) {
    const list = (items || []).map((it, i) => ({ it, i, r: ratingIn(it, board) }));
    list.sort((a, b) => (a.r === null ? (b.r === null ? a.i - b.i : 1) : b.r === null ? -1 : b.r - a.r || a.i - b.i));
    let n = 0;
    return list.map((x) => ({ it: x.it, rank: x.r === null ? 0 : ++n }));
  }

  // ---------- 이름 검색 ----------
  // 대화 목록(shared/facets.js)과 같은 규칙: 띄어 쓴 낱말이 모두 들어 있어야 맞고, 대소문자와 낱말 사이 기호(- _ / : 공백)는 가리지 않는다. 점은 지우지 않는다.
  // 찾는 곳: 모델 이름, 만든 곳, 항목 id, 하는 일의 이름("받아쓰기", "음악" 으로도 찾는다).
  const squeeze = (s) => String(s == null ? '' : s).toLowerCase().replace(/[\s\-_/:]+/g, '');
  const queryWords = (q) => String(q == null ? '' : q).split(/\s+/).map(squeeze).filter(Boolean);
  const hayOf = new WeakMap();
  function haystack(it) {
    let s = hayOf.get(it);
    if (s === undefined) {
      s = [it.name, it.maker, it.id, ...(it.tasks || []).map((t) => TASK_LABEL[t])].filter(Boolean).map(squeeze).join('|');
      hayOf.set(it, s);
    }
    return s;
  }
  function matchesName(it, q) {
    const words = queryWords(q);
    if (!words.length) return true;
    if (!it || typeof it !== 'object') return false;
    const s = haystack(it);
    return words.every((w) => s.includes(w));
  }

  // ---------- 고른 조건 ----------
  const empty = () => ({ q: '', task: '', pc: [], size: '', lic: [], basis: [] });
  function shape(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const arr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
    return { q: typeof r.q === 'string' ? r.q.slice(0, Q_MAX) : '', task: typeof r.task === 'string' ? r.task : '', pc: arr(r.pc), size: typeof r.size === 'string' ? r.size : '', lic: arr(r.lic), basis: arr(r.basis) };
  }
  // 지금 목록에 없는 선택지는 버린다(저장해 둔 선택이 다른 종류의 것일 수 있다)
  function clean(sel, kind, groupList) {
    const s = shape(sel);
    if (!(TASKS[kind] || []).some(([id]) => id === s.task)) s.task = '';
    for (const key of ['pc', 'size', 'lic', 'basis']) {
      const g = groupList.find((x) => x.key === key);
      const ok = g ? g.options.map((o) => o[0]) : [];
      if (Array.isArray(s[key])) s[key] = s[key].filter((v) => ok.includes(v));
      else if (!ok.includes(s[key])) s[key] = '';
    }
    return s;
  }
  function toggle(sel, group, value) {
    const next = shape(sel);
    if (group.kind === 'one') next[group.key] = next[group.key] === value ? '' : value;
    else next[group.key] = next[group.key].includes(value) ? next[group.key].filter((v) => v !== value) : [...next[group.key], value];
    return next;
  }
  function matches(row, key, value) {
    const it = row.it;
    if (key === 'pc') return value === 'fast' ? FAST.includes(row.fit) : value === 'slow' ? SLOW.includes(row.fit) : row.fit === 'no';
    if (key === 'size') return row.v ? row.download <= Number(value) * GB : false;
    if (key === 'lic') return licenseClass(it.license) === value;
    if (key === 'basis') return value === 'scored' ? ratingOf(it) !== null : ratingOf(it) === null;
    return true;
  }
  // except: 이 묶음은 빼고 본다(선택지 옆 숫자를 셀 때)
  function passes(row, sel, groupList, except) {
    if (!matchesName(row.it, sel.q)) return false;
    if (sel.task && except !== 'task' && !(row.it.tasks || []).includes(sel.task)) return false;
    for (const g of groupList) {
      if (g.key === except) continue;
      const s = sel[g.key];
      if (g.kind === 'one') {
        if (s && !matches(row, g.key, s)) return false;
      } else if (s && s.length && !s.some((v) => matches(row, g.key, v))) return false;
    }
    return true;
  }
  // 선택지마다 "그것을 골랐을 때 보이는 모델 수": { 묶음: { 값: 수 } }, task 도 같이 센다
  function counts(rows, sel, groupList, kind) {
    const out = { task: {} };
    const forTask = rows.filter((r) => passes(r, sel, groupList, 'task'));
    out.task[''] = forTask.length;
    for (const [id] of TASKS[kind] || []) out.task[id] = forTask.filter((r) => (r.it.tasks || []).includes(id)).length;
    for (const g of groupList) {
      const base = rows.filter((r) => passes(r, sel, groupList, g.key));
      out[g.key] = {};
      for (const o of g.options) out[g.key][o[0]] = base.filter((r) => matches(r, g.key, o[0])).length;
    }
    return out;
  }
  // 고른 조건을 화면 순서대로: [{ group, value, label }] (하는 일은 따로 칩으로 보이므로 넣지 않는다)
  function active(sel, groupList) {
    const out = [];
    for (const g of groupList) {
      const s = g.kind === 'one' ? (sel[g.key] ? [sel[g.key]] : []) : sel[g.key] || [];
      for (const o of g.options) if (s.includes(o[0])) out.push({ group: g, value: o[0], label: o[1] });
    }
    return out;
  }

  const runsOnly = (sel) => sel.pc.length === 2 && sel.pc.includes('fast') && sel.pc.includes('slow'); // facets.js 와 같다

  return { runsOnly, TASKS, TASK_LABEL, BOARD_LABEL, SIZES, Q_MAX, groups, licenseClass, ratingOf, ratingIn, boardFor, sortByScore, queryWords, matchesName, empty, shape, clean, toggle, matches, passes, counts, active };
});

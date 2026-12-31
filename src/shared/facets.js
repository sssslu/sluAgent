// 순위표 필터 규칙: 여러 조건을 겹쳐서 거른다(가격 비교 사이트의 상세 검색처럼).
// 화면(<script>, window.Facets)과 오프라인 시험(require)이 이 파일을 같이 쓴다. 그리기는 renderer/js/home.js 가 한다.
//
// 묶음(group) 안에서 겹치는 방식:
//   any  고른 것 가운데 하나라도 맞으면 통과   (모델 크기: 4B 이하 또는 4~10B)
//   all  고른 것을 모두 갖춰야 통과             (기능: 도구 호출과 이미지 입력 둘 다)
//   one  하나만 고른다                         (출시: 1개월 이내)
// 묶음끼리는 전부 맞아야 통과한다. 이름 검색(sel.q)도 그 위에 함께 겹친다.
//
// 줄(row) = { it, fit, fitMine }
//   it       순위표 항목(main/recommend.js 가 만든 것)
//   fit      표시 기준(고른 VRAM 크기, 없으면 이 PC)에서 고른 양자화 파일의 판정(shared/fit.js 의 fitOf 결과)
//   fitMine  그 파일이 이 PC 에서는 어떤지(이 PC 의 사양을 아직 모르면 null)
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Facets = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const DAY = 86400000;
  // "VRAM ○GB 이하" 에 넣는 그래픽카드 크기
  const VRAM_SIZES = [4, 6, 8, 12, 16, 24, 32, 48];
  const FULL = ['gpu', 'tight']; // 전부 그래픽카드에 올라감
  const FAST = ['gpu', 'tight', 'cpu', 'moe']; // moe: Strata 엔진이 그래픽카드와 RAM 에 나눠 돌림
  const SLOW = ['partial', 'heavy', 'cpuslow', 'ssd'];
  const ETC = '~etc'; // "만든 곳"에서 따로 적지 않은 나머지

  // 만든 곳 이름(Hugging Face 계정 이름 → 흔히 부르는 이름). 없는 것은 계정 이름 그대로 쓴다.
  const MAKER_NAMES = {
    google: 'Google',
    qwen: 'Qwen (Alibaba)',
    alibaba: 'Alibaba',
    'meta-llama': 'Meta',
    microsoft: 'Microsoft',
    mistralai: 'Mistral AI',
    'deepseek-ai': 'DeepSeek',
    openai: 'OpenAI',
    nvidia: 'NVIDIA',
    'ibm-granite': 'IBM',
    liquidai: 'Liquid AI',
    'zai-org': 'Z.ai',
    moonshotai: 'Moonshot AI',
    tencent: 'Tencent',
    baidu: 'Baidu',
    xiaomimimo: 'Xiaomi',
    allenai: 'Allen AI',
    coherelabs: 'Cohere',
    huggingfacetb: 'Hugging Face',
    'lgai-exaone': 'LG AI',
    'naver-hyperclovax': 'NAVER',
    kakaocorp: 'Kakao',
    upstage: 'Upstage',
    krafton: 'KRAFTON',
  };

  // options: [값, 화면에 적는 말, 설명(마우스를 올리면 보임)]
  const GROUPS = [
    {
      key: 'pc',
      label: '내 PC에서',
      kind: 'any',
      options: [
        ['fast', '돌아감', '모델 전체가 그래픽카드에 올라가거나, Strata 엔진이 그래픽카드와 RAM에 나눠 빠르게 돌립니다. 그래픽카드가 없는 PC에서는 CPU만으로도 쓸 만한 크기입니다.'],
        ['slow', '느림', '일부 또는 대부분이 CPU와 RAM(또는 SSD)에서 돌아, 답이 느리게 나옵니다.'],
        ['no', '못 돌림', '가장 작은 쓸 만한 파일도 이 PC의 메모리에 들어가지 않거나, 지금 엔진이 모르는 구조입니다.'],
      ],
    },
    {
      key: 'vram',
      label: 'VRAM',
      kind: 'one',
      tip: '그 크기의 그래픽카드에 전부 올라가는 모델만 봅니다. 양자화 파일도 그 크기에 맞는 것으로 보여 줍니다.',
      options: VRAM_SIZES.map((g) => ['v' + g, `${g}GB 이하`, `VRAM ${g}GB 그래픽카드에 전부 올라가는 모델`]),
    },
    {
      key: 'age',
      label: '출시',
      kind: 'one',
      tip: '이 GGUF 파일이 Hugging Face에 처음 올라온 때를 기준으로 합니다.',
      options: [
        ['7', '1주 이내'],
        ['30', '1개월 이내'],
        ['90', '3개월 이내'],
        ['180', '6개월 이내'],
        ['365', '1년 이내'],
      ],
    },
    {
      key: 'size',
      label: '모델 크기',
      kind: 'any',
      tip: '파라미터 수입니다(B = 10억 개). 클수록 대체로 똑똑하지만 메모리를 더 씁니다.',
      options: [
        ['s', '4B 이하'],
        ['m', '4~10B'],
        ['l', '10~20B'],
        ['xl', '20~40B'],
        ['xxl', '40B 초과'],
      ],
    },
    {
      key: 'caps',
      label: '기능',
      kind: 'all',
      tip: '고른 기능을 모두 갖춘 모델만 봅니다.',
      options: [
        ['tools', '웹 검색 · 에이전트', '웹 검색을 쓸 수 있는 모델입니다. 그래픽카드 메모리가 24GB 이상인 PC 에서는 에이전트로도 씁니다.'],
        ['vision', '사진 보기', '붙인 사진 · 그림을 보고 답합니다. 그림을 그리지는 못합니다.'],
        ['thinking', '추론', '답하기 전에 생각 과정을 거치는 모델입니다.'],
      ],
    },
    {
      key: 'basis',
      label: '점수 근거',
      kind: 'any',
      tip: '성능 점수를 무엇으로 매겼는지입니다.',
      options: [
        ['arena', '사람 평가(LMArena)', '이 모델이 LMArena에서 사람들에게 직접 평가받은 점수입니다.'],
        ['estimated', '추정', '같은 계열(또는 원본) 모델의 LMArena 점수에서 추정한 점수입니다.'],
        ['none', '평가 없음', '평가 기록이 없어 모델 크기와 나온 시기로 낮춰 잡은 점수입니다.'],
      ],
    },
    {
      key: 'pop',
      label: '다운로드',
      kind: 'one',
      tip: 'Hugging Face에서 받아 간 횟수입니다.',
      options: [
        ['10000', '1만 이상'],
        ['100000', '10만 이상'],
        ['1000000', '100만 이상'],
      ],
    },
    { key: 'maker', label: '만든 곳', kind: 'any', tip: '원본 모델을 만든 곳입니다.', options: [] }, // 선택지는 목록에서 만든다(build)
  ];

  const makerKey = (it) => String((it && (it.maker || String(it.family || it.repo || '').split('/')[0])) || '').toLowerCase();
  const makerName = (it) => MAKER_NAMES[makerKey(it)] || it.maker || String(it.family || it.repo || '').split('/')[0] || makerKey(it);
  const sizeBucket = (p) => (!(p > 0) ? '' : p <= 4 ? 's' : p <= 10 ? 'm' : p <= 20 ? 'l' : p <= 40 ? 'xl' : 'xxl');
  const releasedAt = (it) => (it && (it.createdAt || it.updatedAt)) || 0;

  // ---------- 이름 검색 ----------
  // 띄어 쓴 낱말이 모두 들어 있어야 맞는다. 대소문자와 낱말 사이의 기호(- _ / : 공백)는 가리지 않는다:
  //   "qwen 27b" → Qwen3.8-27B      "gemma3" → gemma-3-27b-it      "deepseek r1" → DeepSeek-R1
  // 점은 지우지 않는다 — "3.8" 이 "3-8b"(3 계열의 8B)에 맞지 않게.
  // 찾는 곳: 저장소 이름(올린 곳/모델), 개조판의 원본 이름, 만든 곳(계정 이름과 흔히 부르는 이름).
  const Q_MAX = 80; // 검색어 길이 한도(입력 칸의 maxlength 와 같다)
  const squeeze = (s) => String(s == null ? '' : s).toLowerCase().replace(/[\s\-_/:]+/g, '');
  const queryWords = (q) => String(q == null ? '' : q).split(/\s+/).map(squeeze).filter(Boolean);
  const hayOf = new WeakMap(); // 항목 → 찾을 글(순위를 새로 받으면 항목도 새로 만들어지므로 따로 지울 일이 없다)
  function haystack(it) {
    let s = hayOf.get(it);
    if (s === undefined) {
      s = [it.repo, it.name, it.original, it.maker, MAKER_NAMES[makerKey(it)], it.source === 'strata' && 'strata'].filter(Boolean).map(squeeze).join('|');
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

  const empty = () => ({ q: '', pc: [], vram: '', age: '', size: [], caps: [], basis: [], pop: '', maker: [] });

  // 저장해 둔 값(또는 아무 값)을 선택 모양으로 맞춘다. 값이 실제 선택지에 있는지는 clean 이 본다.
  function shape(raw) {
    const out = empty();
    const r = raw && typeof raw === 'object' ? raw : {};
    out.q = typeof r.q === 'string' ? r.q.slice(0, Q_MAX) : '';
    for (const g of GROUPS) {
      const v = r[g.key];
      if (g.kind === 'one') out[g.key] = typeof v === 'string' ? v : '';
      else out[g.key] = Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string'))] : [];
    }
    return out;
  }

  // 이 목록에 쓸 묶음(만든 곳 선택지를 채운 것)과 판정에 쓸 값들
  function build(items, now) {
    const list = Array.isArray(items) ? items : [];
    const count = new Map();
    const name = new Map();
    for (const it of list) {
      const k = makerKey(it);
      if (!k) continue;
      count.set(k, (count.get(k) || 0) + 1);
      if (!name.has(k)) name.set(k, makerName(it));
    }
    // 모델이 둘 이상인 곳만 따로 적고, 하나뿐인 곳은 "그 밖"으로 묶는다
    const listed = [...count.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const makers = listed.map(([k]) => [k, name.get(k)]);
    if (listed.length < count.size) makers.push([ETC, '그 밖', '모델이 하나뿐인 곳들']);
    const groups = GROUPS.map((g) => (g.key === 'maker' ? { ...g, options: makers } : g)).filter((g) => g.options.length > 0);
    return { groups, ctx: { now: now || Date.now(), makers: new Set(listed.map(([k]) => k)) } };
  }

  // 선택지 하나가 이 줄에 맞는가
  function matches(row, key, value, ctx) {
    const it = row.it || {};
    switch (key) {
      case 'pc':
        if (!row.fitMine) return true; // 이 PC 의 사양을 아직 모른다(앱을 켠 직후): 거르지 않는다
        return value === 'fast' ? FAST.includes(row.fitMine) : value === 'slow' ? SLOW.includes(row.fitMine) : value === 'no' ? row.fitMine === 'no' : false;
      case 'vram':
        return FULL.includes(row.fit); // 줄을 그 크기의 그래픽카드 기준으로 만들어 넘긴다(rowsFor)
      case 'age': {
        const t = releasedAt(it);
        return t > 0 && ((ctx && ctx.now) || Date.now()) - t <= Number(value) * DAY;
      }
      case 'size':
        return sizeBucket(it.paramsB) === value;
      case 'caps':
        return (it.capabilities || []).includes(value);
      case 'basis': {
        const b = (it.scoreParts && it.scoreParts.basis) || 'none';
        return value === 'estimated' ? b === 'estimated' || b === 'inherited' : b === value;
      }
      case 'pop':
        return (it.downloads || 0) >= Number(value);
      case 'maker': {
        const k = makerKey(it);
        return value === ETC ? !(ctx && ctx.makers && ctx.makers.has(k)) : k === value;
      }
      default:
        return true;
    }
  }

  // 고른 조건을 모두 통과하는가. except: 이 묶음은 보지 않는다(선택지 옆 개수를 셀 때 쓴다)
  // 이름 검색은 어느 묶음에도 들지 않으므로 언제나 본다 — 선택지 옆 개수도 검색한 이름 안에서 센다.
  function passes(row, sel, ctx, except) {
    if (sel.q && !matchesName(row.it, sel.q)) return false;
    for (const g of GROUPS) {
      if (g.key === except) continue;
      const s = sel[g.key];
      if (g.kind === 'one') {
        if (s && !matches(row, g.key, s, ctx)) return false;
      } else if (s && s.length) {
        const ok = g.kind === 'all' ? s.every((v) => matches(row, g.key, v, ctx)) : s.some((v) => matches(row, g.key, v, ctx));
        if (!ok) return false;
      }
    }
    return true;
  }

  // 선택지마다 "이것을 고르면(또는 이것으로 바꾸면) 몇 개가 보이는가".
  //   rowsFor(vram 값): 그 크기의 그래픽카드 기준으로 만든 줄 전부('' = 이 PC 기준)
  function counts(sel, groups, ctx, rowsFor) {
    const base = rowsFor(sel.vram || '');
    const out = {};
    for (const g of groups) {
      const c = (out[g.key] = {});
      for (const [value] of g.options) {
        if (g.key === 'vram') c[value] = rowsFor(value).filter((r) => matches(r, 'vram', value, ctx) && passes(r, sel, ctx, 'vram')).length;
        // all: 이미 고른 것에 이것을 더했을 때 / any·one: 이 묶음의 다른 선택은 빼고 이것만 봤을 때
        else if (g.kind === 'all') c[value] = base.filter((r) => passes(r, sel, ctx) && matches(r, g.key, value, ctx)).length;
        else c[value] = base.filter((r) => passes(r, sel, ctx, g.key) && matches(r, g.key, value, ctx)).length;
      }
    }
    return out;
  }

  // 선택지에 없는 값(지금 목록에 없는 "만든 곳" 등)을 뺀다 — 보이지 않는 조건이 목록을 가리지 않게
  function clean(sel, groups) {
    const s = shape(sel);
    const out = empty();
    out.q = s.q;
    for (const g of groups) {
      const ok = new Set(g.options.map((o) => o[0]));
      if (g.kind === 'one') out[g.key] = ok.has(s[g.key]) ? s[g.key] : '';
      else out[g.key] = s[g.key].filter((v) => ok.has(v));
    }
    return out;
  }

  function toggle(sel, group, value) {
    const next = shape(sel);
    if (group.kind === 'one') next[group.key] = next[group.key] === value ? '' : value;
    else next[group.key] = next[group.key].includes(value) ? next[group.key].filter((v) => v !== value) : [...next[group.key], value];
    return next;
  }

  // 고른 조건을 화면 순서대로: [{ group, value, label }]
  function active(sel, groups) {
    const out = [];
    for (const g of groups) {
      const s = g.kind === 'one' ? (sel[g.key] ? [sel[g.key]] : []) : sel[g.key] || [];
      for (const o of g.options) if (s.includes(o[0])) out.push({ group: g, value: o[0], label: o[1] });
    }
    return out;
  }

  // 저장해 둔 화면 설정에서 선택을 읽는다. 0.5.1 까지는 { filters: ['tools', …], vram: 'all' | 'run' | 'full' | 'v8' } 였다.
  // 이름 검색은 저장해 두는 설정이 아니다(앱을 다시 켜면 빈 칸에서 시작한다).
  function fromPrefs(p) {
    const prefs = p && typeof p === 'object' ? p : {};
    if (prefs.facets && typeof prefs.facets === 'object') return { ...shape(prefs.facets), q: '' };
    const sel = empty();
    const old = Array.isArray(prefs.filters) ? prefs.filters : [];
    sel.caps = ['tools', 'vision', 'thinking'].filter((c) => old.includes(c));
    const v = typeof prefs.vram === 'string' ? prefs.vram : old.includes('fit') ? 'full' : 'all';
    if (v === 'run') sel.pc = ['fast', 'slow'];
    else if (v === 'full') sel.pc = ['fast'];
    else if (/^v\d+$/.test(v) && VRAM_SIZES.includes(Number(v.slice(1)))) sel.vram = v;
    return sel;
  }

  // "내 PC에서 돌아가는 것만": 못 돌리는 것을 뺀다
  const runsOnly = (sel) => sel.pc.length === 2 && sel.pc.includes('fast') && sel.pc.includes('slow');

  return { GROUPS, VRAM_SIZES, ETC, Q_MAX, runsOnly, empty, shape, build, matches, passes, counts, clean, toggle, active, fromPrefs, makerKey, makerName, sizeBucket, releasedAt, queryWords, matchesName };
});

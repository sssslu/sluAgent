// 만든 것들의 목록(이미지 · 영상 · 소리 화면이 같이 쓴다):
//   보기(전체 · 즐겨찾기 · 보관함 · 휴지통), 이름 · 시드 · 날짜로 찾기, 차례, 크기, 날짜별 묶음, 여러 개 고르기와 한꺼번에 하는 일.
//   목록을 새로 받아도 이미 있는 칸은 그대로 쓴다 — 한 장 만들어질 때마다 다시 만들면 그림이 깜박이고, 듣던 소리가 끊긴다.
import { api, h, clear, patch, icon, fmtBytes, fmtNum, toast, confirmDialog } from './util.js';

const PAGE = 48;
const MANY = 100; // 이보다 많이 한꺼번에 바꾸면 하는 동안 알린다
const UNDO_MS = 10000; // 휴지통으로 옮긴 것을 바로 되돌릴 수 있는 동안
const VIEWS = [
  ['all', '전체', ''],
  ['favorite', '즐겨찾기', 'star'],
  ['archived', '보관함', 'box'],
  ['trash', '휴지통', 'trash'],
];
const EMPTY = { favorite: '즐겨찾기한 것이 없습니다. 별을 누르면 여기에 모입니다.', archived: '보관한 것이 없습니다. 오래 둘 것을 골라 [보관]을 누르면 여기에 모입니다.', trash: '휴지통이 비어 있습니다.' };
const SIZES = [
  ['s', '작게'],
  ['m', '보통'],
  ['l', '크게'],
];

// 2026-12-26 → "12월 26일 (토) · 오늘"
function dayLabel(day) {
  const d = new Date(day + 'T00:00:00');
  const today = new Date();
  const ago = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - d) / 86400000);
  const date = (d.getFullYear() === today.getFullYear() ? '' : d.getFullYear() + '년 ') + `${d.getMonth() + 1}월 ${d.getDate()}일 (${'일월화수목금토'[d.getDay()]})`;
  return date + (ago === 0 ? ' · 오늘' : ago === 1 ? ' · 어제' : '');
}

// K: kinds.js 의 종류
// cell(o, { check, star, tags }): 한 칸을 만든다. 고르는 칸 · 별 · 꼬리표를 알맞은 자리에 넣어 돌려준다. 누르면 크게 볼 자리에는 class 'gal-open'
// open(o): 크게 보기, onGone(ids): 휴지통으로 가거나 지워져서 더 보여 주지 않을 것들
// sizes: 칸 크기를 고를 수 있는가(그림 · 영상)
export function mountGallery({ K, cell, open, onGone, cls = '', sizes = false }) {
  const kind = K.id;
  const unit = K.unit;
  const count = (n, a, b) => fmtNum(n) + unit + (unit === '장' ? a : b); // 3장을 · 3개를
  const sizeKey = 'gallery:size:' + kind;
  let want = { view: 'all', q: '', sort: 'new' };
  let shown = PAGE; // 불러올 수
  let data = { total: 0, items: [], counts: {}, trashBytes: 0, days: {} };
  let loaded = false;
  let seq = 0;
  let typing = 0;
  const doing = []; // 많은 것을 한꺼번에 바꾸는 일들 [{ text }]
  let working = ''; // 그동안 보일 말
  const picked = new Set(); // 고른 것들의 id(아직 불러오지 않은 것도 들어 있을 수 있다)
  let anchor = ''; // Shift 로 이어 고를 때의 시작점
  let undo = { at: 0, ids: [] }; // 방금 잇달아 휴지통으로 옮긴 것들
  const cells = new Map(); // id -> { el, check, star, tags }
  const heads = new Map(); // 날짜 -> 요소
  let size = 'm';
  try {
    size = localStorage.getItem(sizeKey) || 'm';
  } catch {}

  // ---------- 뼈대 ----------
  const tabs = h('div', { class: 'gal-tabs', role: 'tablist' });
  const search = h('input', {
    class: 'input gal-search',
    type: 'text',
    placeholder: '글 · 모델 · 시드 · 날짜로 찾기',
    'aria-label': '만든 것에서 찾기',
    spellcheck: false,
    onInput: () => {
      clearTimeout(typing);
      typing = setTimeout(() => look({ q: search.value.trim() }), 200);
    },
    onKeydown: (e) => {
      if (e.key !== 'Escape' || !search.value || e.isComposing) return;
      search.value = '';
      look({ q: '' });
    },
  });
  const sort = h('select', { class: 'select gal-sort', 'aria-label': '차례', onChange: () => look({ sort: sort.value }) }, h('option', { value: 'new' }, '새것부터'), h('option', { value: 'old' }, '오래된 것부터'));
  const tools = h('div', { class: 'gal-tools' });
  const bar = h('div', { class: 'gal-bar', hidden: true });
  const box = h('div', { class: 'gallery ' + cls });
  const more = h('div', { class: 'gallery-more' });
  const el = h('div', { class: 'gal' }, h('div', { class: 'gallery-head' }, h('h3', null, '만든 것'), tabs, h('div', { class: 'gal-find' }, search, sort)), tools, bar, box, more);

  function look(next) {
    want = { ...want, ...next };
    shown = PAGE;
    picked.clear();
    anchor = '';
    return load();
  }

  async function load() {
    const my = ++seq; // 늦게 온 예전 답으로 덮어쓰지 않게
    let r;
    try {
      r = await api.media.outputs(kind, { ...want, limit: shown });
    } catch {
      return;
    }
    if (my !== seq) return;
    // 보기에서 빠진 것(즐겨찾기를 푼 것, 다른 데서 버린 것)이 고른 채로 남으면, 보이지 않는 것까지 한꺼번에 버리게 된다
    if (picked.size) {
      const still = new Set(await api.media.outputIds(kind, want).catch(() => [...picked]));
      if (my !== seq) return;
      for (const id of [...picked]) if (!still.has(id)) picked.delete(id);
    }
    data = r;
    loaded = true;
    render();
  }

  // ---------- 그리기 ----------
  function render() {
    renderTop();
    renderBar();
    const need = [];
    let day = '';
    for (const o of data.items) {
      if (o.day !== day) need.push(headOf((day = o.day)));
      need.push(cellOf(o));
    }
    if (!data.items.length && loaded) need.push(h('div', { class: 'empty' }, want.q ? `"${want.q}" 에 맞는 것이 없습니다.` : EMPTY[want.view] || `아직 만든 ${K.label}${kind === 'video' ? '이' : '가'} 없습니다.`));
    // 빠진 것을 먼저 치우고 새것만 끼운다: 남은 칸을 옮기면 재생 중인 소리가 끊긴다
    const keep = new Set(need);
    for (const c of [...box.children]) if (!keep.has(c)) c.remove();
    need.forEach((c, i) => box.children[i] !== c && box.insertBefore(c, box.children[i] || null));
    const have = new Set(data.items.map((o) => o.id));
    for (const id of [...cells.keys()]) if (!have.has(id)) cells.delete(id);
    clear(more);
    const rest = data.total - data.items.length;
    if (rest > 0) more.appendChild(h('button', { class: 'btn', type: 'button', onClick: () => ((shown += PAGE), load()) }, `더 보기 (${fmtNum(rest)}${unit} 남음)`));
  }

  function renderTop() {
    const c = data.counts;
    patch(
      tabs,
      VIEWS.map(([id, label, ic]) => h('button', { class: 'chip toggle' + (want.view === id ? ' on' : ''), type: 'button', role: 'tab', 'aria-selected': want.view === id ? 'true' : 'false', 'data-view': id, onClick: () => look({ view: id }) }, ic ? icon(ic, 12) : null, label, h('span', { class: 'fcount' }, fmtNum(c[id]))))
    );
    const all = data.total > 0 && picked.size >= data.total;
    patch(
      tools,
      h('button', { class: 'btn small ghost', type: 'button', 'data-act': 'pick-all', disabled: !data.total || !!working, onClick: all ? unpick : pickAll }, icon('check', 13), all ? '고르기 풀기' : `모두 고르기 (${fmtNum(data.total)})`),
      want.view === 'trash' && data.total ? h('button', { class: 'btn small ghost danger-text', type: 'button', 'data-act': 'empty-trash', disabled: !!working, onClick: emptyTrash }, icon('trash', 13), working || `휴지통 비우기 (${fmtBytes(data.trashBytes)})`) : null,
      h('span', { class: 'grow' }),
      sizes ? h('div', { class: 'seg gal-size', role: 'group', 'aria-label': '크기' }, SIZES.map(([id, label]) => h('button', { class: 'seg-btn' + (size === id ? ' on' : ''), type: 'button', 'data-size': id, onClick: () => setSize(id) }, label))) : null,
      h('button', { class: 'btn small ghost', type: 'button', title: '결과가 저장된 폴더를 엽니다', onClick: () => api.media.openOutputs(kind).catch((e) => toast(e.message, 'error')) }, icon('folder', 14), '폴더 열기')
    );
    box.dataset.size = size;
  }

  function setSize(id) {
    size = id;
    try {
      localStorage.setItem(sizeKey, id);
    } catch {}
    renderTop();
  }

  function headOf(day) {
    if (!heads.has(day)) heads.set(day, h('div', { class: 'gal-day', 'data-day': day }));
    const n = data.days[day] || 0;
    return patch(heads.get(day), h('span', { class: 'gal-date' }, dayLabel(day)), h('span', { class: 'gal-n' }, fmtNum(n) + unit), h('button', { class: 'link gal-pick', type: 'button', 'data-act': 'pick-day', onClick: () => pickDay(day) }, '이 날짜 고르기'));
  }

  function cellOf(o) {
    let c = cells.get(o.id);
    if (!c) {
      const check = h('button', { class: 'gal-check', type: 'button', role: 'checkbox', title: '고르기 (Shift: 여기까지 한꺼번에)', onClick: (e) => (e.stopPropagation(), toggle(o.id, e.shiftKey)) }, icon('check', 12));
      const star = h('button', { class: 'gal-star', type: 'button', onClick: (e) => (e.stopPropagation(), flag([o.id], { favorite: !find(o.id).favorite })) }, icon('star', 14));
      const tags = h('span', { class: 'gal-tags' });
      c = { check, star, tags, el: cell(o, { check, star, tags }) };
      c.el.dataset.out = o.id;
      // Ctrl · Shift 를 누른 채 누르면 고르기(탐색기처럼). 단추가 아닌 곳을 눌렀을 때만 크게 본다
      c.el.addEventListener('click', (e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey) {
          e.preventDefault();
          e.stopImmediatePropagation();
          toggle(o.id, e.shiftKey);
        } else if (e.target.closest('.gal-open')) open(find(o.id) || o);
      });
      cells.set(o.id, c);
    }
    const on = picked.has(o.id);
    c.el.classList.toggle('picked', on);
    c.el.classList.toggle('fav', !!o.favorite);
    c.check.setAttribute('aria-checked', on ? 'true' : 'false');
    c.star.title = o.favorite ? '즐겨찾기에서 빼기' : '즐겨찾기';
    c.star.setAttribute('aria-pressed', o.favorite ? 'true' : 'false');
    c.star.hidden = !!o.trashedAt;
    patch(c.tags, o.archived && want.view !== 'archived' ? h('span', { class: 'gal-tag' }, '보관됨') : null);
    return c.el;
  }

  // ---------- 고르기 ----------
  function toggle(id, range) {
    const ids = data.items.map((o) => o.id);
    const from = range ? ids.indexOf(anchor) : -1;
    if (from >= 0) {
      const to = ids.indexOf(id);
      for (const x of ids.slice(Math.min(from, to), Math.max(from, to) + 1)) picked.add(x);
    } else if (!picked.delete(id)) picked.add(id);
    anchor = id;
    refreshPicks();
  }
  function unpick() {
    picked.clear();
    refreshPicks();
  }
  // 아직 불러오지 않은 것까지 모두
  async function pickMany(where, off) {
    try {
      const ids = await api.media.outputIds(kind, { ...want, ...where });
      const all = off && ids.every((id) => picked.has(id));
      for (const id of ids) all ? picked.delete(id) : picked.add(id);
      refreshPicks();
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  const pickAll = () => pickMany({}, false);
  const pickDay = (day) => pickMany({ day }, true); // 그 날짜가 이미 다 골라져 있으면 푼다
  function refreshPicks() {
    for (const o of data.items) cellOf(o);
    renderTop();
    renderBar();
  }

  function renderBar() {
    const n = picked.size;
    bar.hidden = !n && !working;
    box.classList.toggle('picking', n > 0);
    if (!n) return void clear(bar).append(...(working ? [h('strong', { class: 'gal-count' }, working)] : []));
    const ids = [...picked];
    const act = (name, label, ic, fn, c = '') => h('button', { class: 'btn small ' + c, type: 'button', 'data-act': name, disabled: !!working, onClick: fn }, icon(ic, 13), label);
    const fav = want.view === 'favorite';
    const arch = want.view === 'archived';
    patch(
      bar,
      h('strong', { class: 'gal-count' }, working || `${fmtNum(n)}${unit} 고름`),
      want.view === 'trash'
        ? [act('restore', '되살리기', 'undo', () => restore(ids)), act('purge', '영구 삭제', 'trash', () => purge(ids), 'danger')]
        : [
            act('fav', fav ? '즐겨찾기에서 빼기' : '즐겨찾기', 'star', () => flag(ids, { favorite: !fav }, true)),
            act('archive', arch ? '보관 풀기' : '보관', 'box', () => flag(ids, { archived: !arch }, true)),
            act('copy-files', '파일 복사', 'copy', () => copyFiles(ids)),
            act('zip', 'ZIP으로 저장', 'download', () => zip(ids)),
            act('trash', '휴지통으로', 'trash', () => trash(ids), 'danger-text'),
          ],
      h('span', { class: 'grow' }),
      act('unpick', '고르기 풀기', 'close', unpick, 'ghost')
    );
  }

  // ---------- 하는 일 ----------
  const tried = async (fn, what) => {
    try {
      return await fn();
    } catch (e) {
      toast(`${what}: ${e.message}`, 'error', 7000);
      return null;
    }
  };
  // 고른 것이 많으면(수백 장이면 몇 초) 하는 동안 단추를 막고 그렇게 적어 둔다: 말없이 있으면 안 눌린 줄 알고 또 누른다
  const many = async (ids, text, fn, what) => {
    if (ids.length < MANY) return tried(fn, what);
    const me = { text: `${fmtNum(ids.length)}${unit} ${text}` };
    doing.push(me); // 하는 사이에 알림의 [되돌리기]로 또 하나가 겹칠 수 있다: 다 끝나야 단추를 풀어 준다
    const show = () => ((working = doing.length ? doing.at(-1).text : ''), renderTop(), renderBar());
    show();
    try {
      return await tried(fn, what);
    } finally {
      doing.splice(doing.indexOf(me), 1);
      show();
    }
  };
  const drop = (ids) => {
    for (const id of ids) picked.delete(id);
  };
  // 표시를 바꾸고 목록을 새로 읽는다. told: 몇 개를 바꿨는지 알린다. trash · restore · purge 는 하지 못했으면 false
  async function flag(ids, change, told = false) {
    const n = await many(ids, '바꾸는 중…', () => api.media.mark(kind, ids, change), '바꾸지 못했습니다');
    if (n === null) return;
    if (told) {
      const what = 'favorite' in change ? (change.favorite ? '즐겨찾기에 넣었습니다' : '즐겨찾기에서 뺐습니다') : change.archived ? '보관했습니다' : '보관을 풀었습니다';
      toast(`${count(n, '을', '를')} ${what}`, 'ok');
      drop(ids);
    }
    await load();
  }
  async function trash(ids) {
    const n = await many(ids, '옮기는 중…', () => api.media.mark(kind, ids, { trashed: true }), '휴지통으로 옮기지 못했습니다');
    if (n === null) return false;
    drop(ids);
    onGone(ids);
    // 잇달아 버리면 알림 하나로 모은다: 되돌리면 모두 돌아온다
    undo = { at: Date.now(), ids: [...new Set([...(Date.now() - undo.at < UNDO_MS ? undo.ids : []), ...ids])] };
    const all = undo.ids;
    const back = () => {
      undo = { at: 0, ids: [] };
      restore(all, true);
    };
    toast(`${count(all.length, '을', '를')} 휴지통으로 옮겼습니다`, 'info', UNDO_MS, { label: '되돌리기', fn: back }, 'trash');
    await load();
  }
  async function restore(ids, quiet = false) {
    const n = await many(ids, '되살리는 중…', () => api.media.mark(kind, ids, { trashed: false }), '되살리지 못했습니다');
    if (n === null) return false;
    drop(ids);
    if (!quiet) toast(`${count(n, '을', '를')} 되살렸습니다`, 'ok');
    await load();
  }
  // → 지웠는가
  async function purge(ids) {
    const ok = await confirmDialog({ title: '영구 삭제', message: `${count(ids.length, '을', '를')} 완전히 지웁니다. 되돌릴 수 없습니다.`, confirmLabel: '영구 삭제', danger: true });
    if (!ok) return false;
    const r = await many(ids, '지우는 중…', () => api.media.purge(kind, ids), '지우지 못했습니다');
    if (!r) return false;
    drop(ids);
    if (r.locked) toast(`${count(r.locked, '은', '는')} 다른 프로그램이 쓰는 중이라 지우지 못했습니다. 닫은 뒤에 다시 지워 주세요.`, 'error', 8000);
    if (r.removed) toast(`${count(r.removed, '을', '를')} 지웠습니다`, 'ok');
    await load();
    return r.removed > 0;
  }
  const emptyTrash = async () => {
    const ids = await tried(() => api.media.outputIds(kind, { view: 'trash' }), '휴지통을 읽지 못했습니다');
    if (ids && ids.length) purge(ids);
  };
  async function copyFiles(ids) {
    const n = await tried(() => api.media.copyFiles(kind, ids), '복사하지 못했습니다');
    if (n) toast(`파일 ${fmtNum(n)}개를 복사했습니다. 원하는 폴더에서 Ctrl+V 로 붙여넣으세요.`, 'ok', 5000);
  }
  async function zip(ids) {
    const r = await tried(() => api.media.zip(kind, ids), 'ZIP 으로 저장하지 못했습니다');
    if (r) toast(`${count(r.count, '을', '를')} 저장했습니다: ${r.path}`, 'ok', 6000);
  }

  const find = (id) => data.items.find((o) => o.id === id) || null;
  // 크게 보기가 쓴다: 지금 보기 · 차례에서의 자리와 앞뒤의 것(아직 불러오지 않은 것까지)
  const near = (id) => api.media.outputNear(kind, id, want);

  render();
  return { el, load, near, flag, trash, restore, purge, dispose: () => clearTimeout(typing) };
}

// 결과 하나를 크게 보는 창(이미지 · 영상 · 소리 화면이 같이 쓴다): 앞뒤로 넘기기(← →), 즐겨찾기 · 보관 · 저장 · 휴지통.
// 무엇을 보여 줄지(그림 · 재생기 · 설정 · 다시 쓰기 단추)는 화면마다 content 로 준다.
import { api, h, add, clear, patch, icon, fmtNum, toast, modal } from './util.js';

const CALM_MS = 500;

// 설정 한 줄(값이 없으면 null)
export const row = (k, v) => (v === undefined || v === null || v === '' ? null : h('div', { class: 'vrow' }, h('span', { class: 'vk' }, k), h('span', { class: 'vv' }, v instanceof Node ? v : String(v))));

// content(o, { close, wide, redraw }) → { media(): 크게 보일 요소, info: [적을 것들], actions: [단추들] }
//   wide(true): 창을 넓힌다(두 그림을 나란히 볼 때), redraw(): 크게 보일 것을 다시 만든다
export function openViewer(first, { gallery, content, width = 1040, cls = '' }) {
  let o = first;
  let place = null; // 목록에서의 자리 { n, total, prev, next }. 목록에 없는 것이면 n 이 0
  let asked = 0;
  let close = () => {};
  let moving = false;
  let left = -1e9; // 마지막으로 버리거나 되살린 때
  const mediaBox = h('div', { class: 'viewer-pic' });
  const navBox = h('div', { class: 'contents' });
  const side = h('div', { class: 'viewer-side' });
  const body = h('div', { class: 'viewer ' + cls }, h('div', { class: 'viewer-media ' + cls }, mediaBox, navBox), side);
  const wide = (on) => body.closest('.modal')?.classList.toggle('wide', !!on);

  // 같은 결과의 표시(즐겨찾기 등)만 바뀐 것이면 크게 보이는 것은 그대로 둔다 — 다시 만들면 재생하던 영상 · 소리가 처음으로 돌아간다
  function show(next) {
    const same = next.id === o.id;
    o = next;
    draw(same);
    locate();
  }
  // 지금 것의 자리와 앞뒤를 새로 알아낸다. 표시도 지금 것으로 맞춘다("방금 만든 것"에서 연 것은 만들 때의 모습을 들고 있다)
  async function locate() {
    const my = ++asked;
    const r = await gallery.near(o.id).catch(() => null);
    if (!r || my !== asked || !body.isConnected) return;
    place = r;
    if (r.item) o = r.item;
    draw(true);
  }
  async function go(dir) {
    if (moving) return;
    moving = true;
    const r = await gallery.near(o.id).catch(() => null); // 보는 사이에 새것이 쌓였을 수 있다
    moving = false;
    const next = r && (dir < 0 ? r.prev : r.next);
    if (next && body.isConnected) show(next);
  }
  // 이 결과를 보기에서 뺀다(버리기 · 되살리기 · 지우기): 다음 것(없으면 앞의 것)을 보여 주고, 남은 것이 없으면 닫는다.
  // 두 번 누르면 두 번째 누름이 다음 것에 떨어지므로, 방금 뺀 뒤 잠깐은 듣지 않는다
  async function leave(fn) {
    if (moving || performance.now() - left < CALM_MS) return;
    moving = true;
    const r = await gallery.near(o.id).catch(() => null);
    const done = (await fn(o.id)) !== false;
    moving = false;
    if (!done || !body.isConnected) return;
    left = performance.now();
    const next = r && (r.next || r.prev);
    if (next) show(next);
    else close();
  }
  async function flag(change) {
    const id = o.id;
    await gallery.flag([id], change);
    if (o.id === id && body.isConnected) show({ ...o, ...change }); // 그사이 다른 것으로 넘겼으면 그대로 둔다
  }
  const tell = (p, done) => p.then((r) => r && done && toast(done(r), 'ok', 5000)).catch((e) => toast(e.message, 'error', 6000));

  function buttons() {
    const btn = (act, label, ic, fn, c = '') => h('button', { class: 'btn ' + c, type: 'button', 'data-act': act, onClick: fn }, icon(ic, 14), label);
    if (o.trashedAt) {
      return [btn('restore', '되살리기', 'undo', () => leave((id) => gallery.restore([id])), 'primary'), btn('purge', '영구 삭제', 'trash', () => leave((id) => gallery.purge([id])), 'ghost danger-text')];
    }
    return [
      btn('archive', o.archived ? '보관 풀기' : '보관', 'box', () => flag({ archived: !o.archived })),
      o.kind === 'image' ? btn('copy-image', '그림 복사', 'copy', () => tell(api.media.copyImage(o.id), () => '그림을 복사했습니다. 붙여넣을 곳에서 Ctrl+V 를 누르세요.')) : null,
      btn('save', '다른 곳에 저장', 'download', () => tell(api.media.exportOutput(o.kind, o.id), (p) => '저장했습니다: ' + p)),
      btn('reveal', '폴더에서 보기', 'folder', () => tell(api.media.revealOutput(o.kind, o.id))),
      btn('trash', '휴지통으로', 'trash', () => leave((id) => gallery.trash([id])), 'ghost danger-text'),
    ];
  }

  function draw(keepMedia = false) {
    const c = content(o, { close: () => close(), wide, redraw: () => draw() });
    const nav = (dir, label, ic) => h('button', { class: 'viewer-nav ' + (dir < 0 ? 'prev' : 'next'), type: 'button', title: `${label} (${dir < 0 ? '←' : '→'})`, 'data-act': dir < 0 ? 'prev' : 'next', onClick: () => go(dir) }, icon(ic, 20));
    if (!keepMedia) add(clear(mediaBox), c.media());
    patch(navBox, place && place.prev ? nav(-1, '앞의 것', 'back') : null, place && place.next ? nav(1, '다음 것', 'next') : null);
    patch(
      side,
      h(
        'div',
        { class: 'viewer-top' },
        place && place.n ? h('span', { class: 'viewer-place' }, `${fmtNum(place.n)} / ${fmtNum(place.total)}`) : null,
        o.archived ? h('span', { class: 'tag' }, '보관됨') : null,
        h('span', { class: 'grow' }),
        o.trashedAt ? null : h('button', { class: 'icon-btn viewer-star' + (o.favorite ? ' on' : ''), type: 'button', title: o.favorite ? '즐겨찾기에서 빼기' : '즐겨찾기', 'aria-pressed': o.favorite ? 'true' : 'false', 'data-act': 'star', onClick: () => flag({ favorite: !o.favorite }) }, icon('star', 18))
      ),
      c.info,
      h('div', { class: 'viewer-actions' }, c.actions, buttons())
    );
  }

  // ← → 로 넘기고 Space 로 재생 · 멈춤. 확인 창이 위에 떠 있거나, 단추 · 재생 막대 · 입력 칸을 쓰는 중이면 그쪽에 맡긴다
  const onKey = (e) => {
    if (e.ctrlKey || e.altKey || e.shiftKey || !document.getElementById('modal-root').lastElementChild?.contains(body)) return;
    const busy = (what) => e.target.closest?.(what);
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !busy('input, select, textarea, video, audio')) {
      e.preventDefault();
      go(e.key === 'ArrowLeft' ? -1 : 1);
    } else if (e.key === ' ' && !busy('button, input, select, textarea, video, audio')) {
      const m = mediaBox.querySelector('video, audio');
      const avi = mediaBox.querySelector('.avi-player');
      if (!m && !avi) return;
      e.preventDefault();
      if (m) m.paused ? m.play().catch(() => {}) : m.pause();
      else avi._avi.state().playing ? avi._avi.pause() : avi._avi.play();
    }
  };
  document.addEventListener('keydown', onKey);
  modal({
    body,
    width,
    cls: 'viewer-modal',
    actions: [{ label: '닫기', value: false }],
    focusSelf: true,
    onOpen: (c) => {
      close = c;
      draw();
      locate();
    },
  }).then(() => document.removeEventListener('keydown', onKey));
}

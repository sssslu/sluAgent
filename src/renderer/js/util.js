import { marked } from '../../../node_modules/marked/lib/marked.esm.js';
import DOMPurify from '../../../node_modules/dompurify/dist/purify.es.mjs';

export const api = window.api;

// 간단한 DOM 생성 헬퍼
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected' || k === 'open') el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

// null/false 를 건너뛰며 자식 추가 (Element.append 는 null 을 "null" 글자로 넣는다)
export function add(el, ...children) {
  append(el, children);
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

// 인라인 SVG 아이콘 (stroke 기반)
const ICONS = {
  back: '<path d="M15 18l-6-6 6-6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 12h10l1-12M9 7V4h6v3"/>',
  download: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  enter: '<path d="M5 12h13M13 6l6 6-6 6"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
  send: '<path d="M5 12l14-7-5 14-3-6-6-1z"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="1.5"/>',
  edit: '<path d="M4 20h4l10-10-4-4L4 16v4zM13 7l4 4"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3.9a7 7 0 0 0-2-1.2L14.2 3h-4l-.4 2.6a7 7 0 0 0-2 1.2l-2.3-.9-2 3.4 2 1.5A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-.9a7 7 0 0 0 2 1.2l.4 2.6h4l.4-2.6a7 7 0 0 0 2-1.2l2.3.9 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z"/>',
  chat: '<path d="M4 5h16v11H9l-5 4V5z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
  external: '<path d="M14 5h5v5M19 5l-8 8M11 6H6v12h12v-5"/>',
  cpu: '<rect x="7" y="7" width="10" height="10" rx="1.5"/><path d="M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4"/>',
  panel: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M15 5v14"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  filter: '<path d="M4 6h16M7 12h10M10 18h4"/>',
  clip: '<path d="M20 11.5l-8.2 8.2a5 5 0 0 1-7.1-7.1l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.6 1.6 0 0 1-2.3-2.3l7.6-7.6"/>',
  swap: '<path d="M4 8h13M13 4l4 4-4 4M20 16H7M11 12l-4 4 4 4"/>',
  up: '<path d="M6 15l6-6 6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  eject: '<path d="M6 14l6-8 6 8H6zM6 18h12"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
  file: '<path d="M7 3h7l5 5v13H7V3zM14 3v5h5"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
  terminal: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10l3 2.5L7 15M13 15h4"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.8 3 2.8 15 0 18M12 3c-2.8 3-2.8 15 0 18"/>',
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 16l-5-5-8 8"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="M16 10l5-3v10l-5-3z"/>',
  wave: '<path d="M4 10v4M8 6v12M12 9v6M16 4v16M20 10v4"/>',
  play: '<path d="M8 5l11 7-11 7V5z"/>',
  wand: '<path d="M5 19L16 8M14 6l4 4M18 3v3M16.5 4.5h3M6 5v2M5 6h2M19 14v2M18 15h2"/>',
  dice: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8.5 8.5v.01M15.5 8.5v.01M12 12v.01M8.5 15.5v.01M15.5 15.5v.01"/>',
  upload: '<path d="M12 16V5M7 9l5-5 5 5M5 20h14"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  bot: '<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 8V4M9.5 13v1.5M14.5 13v1.5M2.5 13v2M21.5 13v2"/><circle cx="12" cy="3.5" r="0.6"/>',
};

export function icon(name, size = 16) {
  const span = document.createElement('span');
  span.className = 'icon';
  span.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
  return span;
}

export function fmtBytes(b, digits = 1) {
  if (!b || b < 0) return '0';
  if (b >= 1e9) return (b / 1e9).toFixed(digits) + 'GB';
  if (b >= 1e6) return Math.round(b / 1e6) + 'MB';
  return Math.round(b / 1e3) + 'KB';
}

// 메모리(RAM/VRAM)는 GiB 기준으로 표시
export function fmtMem(bytes) {
  if (!bytes || bytes < 0) return '0MB';
  const gib = bytes / 1073741824;
  if (gib >= 1) return gib.toFixed(gib >= 10 ? 1 : 2) + 'GB';
  return Math.round(bytes / 1048576) + 'MB';
}

export function fmtCount(n) {
  if (!n) return '0';
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'K';
  return String(n);
}

// 컨텍스트 길이: 32768 → 32K, 131072 → 128K, 128000 → 128K, 1048576 → 1M
// (대개 1024 의 배수다. 예전에는 1000 으로만 나눠 33K · 131K 로 적었는데, 대화 설정의 선택지는 32K · 128K 라 서로 달랐다)
export function fmtCtx(n) {
  if (!n) return '';
  const unit = n % 1024 === 0 && n % 1000 !== 0 ? 1024 : 1000;
  const k = n / unit;
  if (k >= 1000) {
    const m = k / unit;
    return (Math.abs(m - Math.round(m)) < 0.05 ? Math.round(m) : m.toFixed(1)) + 'M';
  }
  return Math.round(k) + 'K';
}

export function timeAgo(ts) {
  if (!ts) return '';
  const t = typeof ts === 'number' ? ts : Date.parse(ts);
  if (!t) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 45) return '방금 전';
  if (s < 3600) return Math.round(s / 60) + '분 전';
  if (s < 86400) return Math.round(s / 3600) + '시간 전';
  if (s < 86400 * 30) return Math.round(s / 86400) + '일 전';
  if (s < 86400 * 365) return Math.round(s / 86400 / 30) + '개월 전';
  return Math.round(s / 86400 / 365) + '년 전';
}

export function fmtDuration(ms) {
  if (!ms) return '';
  if (ms < 1000) return Math.round(ms) + 'ms';
  if (ms < 60000) return (ms / 1000).toFixed(1) + '초';
  return Math.floor(ms / 60000) + '분 ' + Math.round((ms % 60000) / 1000) + '초';
}

// ---------- 마크다운 ----------
marked.setOptions({ gfm: true, breaks: true });

export function renderMarkdown(text) {
  const box = document.createElement('div');
  box.className = 'md';
  let clean;
  try {
    const html = marked.parse(String(text || ''));
    clean = DOMPurify.sanitize(html, {
      FORBID_TAGS: ['style', 'img', 'iframe', 'form', 'input', 'video', 'audio', 'svg', 'math', 'object', 'embed'],
      FORBID_ATTR: ['style', 'class', 'id'],
    });
  } catch {
    // 마크다운으로 바꾸지 못하는 글(인용 표시가 수천 겹 겹친 글 등 — 변환기가 오류를 낸다)은 받은 글자 그대로 보여 준다.
    // 예전에는 이 오류가 밖으로 나가서, 그런 답이 하나라도 있는 대화는 열어도 화면에 아무것도 그려지지 않았다.
    const raw = document.createElement('pre');
    raw.className = 'md-raw';
    raw.textContent = String(text || '');
    box.appendChild(raw);
    return box;
  }
  box.innerHTML = clean;
  for (const a of box.querySelectorAll('a[href]')) {
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noreferrer noopener');
  }
  for (const pre of box.querySelectorAll('pre')) {
    const code = pre.querySelector('code');
    const wrap = document.createElement('div');
    wrap.className = 'codeblock';
    const btn = h('button', { class: 'code-copy', title: '코드 복사', type: 'button' }, icon('copy', 13), '복사');
    btn.addEventListener('click', () => copyText(code ? code.textContent : pre.textContent, btn));
    pre.replaceWith(wrap);
    wrap.append(btn, pre);
  }
  for (const table of box.querySelectorAll('table')) {
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    table.replaceWith(wrap);
    wrap.appendChild(table);
  }
  return box;
}

export async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text || '');
    if (btn) {
      btn.classList.add('copied');
      setTimeout(() => btn.classList.remove('copied'), 1200);
    } else toast('복사했습니다');
  } catch {
    toast('복사하지 못했습니다', 'error');
  }
}

// ---------- 토스트 · 모달 ----------
export function toast(message, kind = 'info', ms = 3200) {
  const root = document.getElementById('toast-root');
  const el = h('div', { class: 'toast ' + kind }, message);
  root.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 250);
  }, ms);
}

export function modal({ title, body, actions = [], width = 440, onOpen = null, cls = '' }) {
  const root = document.getElementById('modal-root');
  return new Promise((resolve) => {
    // 창을 닫으면 초점을 원래 있던 곳(창을 연 버튼, 입력창)에 돌려준다. 돌려주지 않으면 초점이 사라져서,
    // 창을 닫고 바로 치는 글자나 Tab 이 엉뚱한 데로 간다.
    const before = document.activeElement;
    const openedAt = performance.now();
    const close = (v) => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      if (before && before !== document.body && before.isConnected && typeof before.focus === 'function') before.focus();
      resolve(v);
    };
    const focusable = () => [...dialog.querySelectorAll('button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])')].filter((el) => !el.disabled && el.getClientRects().length > 0);
    const onKey = (e) => {
      // 창이 겹쳐 있으면(설정 창 위의 확인 창) 맨 위의 창만 키를 받는다. 예전에는 Esc 한 번에 겹친 창이 모두 닫혔다.
      if (root.lastElementChild !== overlay) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(undefined);
      } else if (e.key === 'Tab') {
        // Tab 은 창 안에서만 돈다(창 뒤의 가려진 버튼으로 넘어가지 않게)
        const list = focusable();
        if (!list.length) return e.preventDefault();
        const first = list[0];
        const last = list[list.length - 1];
        const cur = document.activeElement;
        if (!dialog.contains(cur)) {
          e.preventDefault();
          first.focus();
        } else if (e.shiftKey && cur === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && cur === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    const btns = actions.map((a) =>
      h('button', { class: 'btn ' + (a.kind || ''), type: 'button', onClick: () => close(a.value) }, a.label)
    );
    const dialog = h(
      'div',
      { class: 'modal' + (cls ? ' ' + cls : ''), role: 'dialog', 'aria-modal': 'true', style: { width: width + 'px' } },
      title ? h('h3', null, title) : null,
      h('div', { class: 'modal-body' }, body),
      btns.length ? h('div', { class: 'modal-actions' }, btns) : null
    );
    // 창 밖(어두운 곳)을 누르면 닫는다. 다만 창이 뜬 직후의 누름은 무시한다 — 창을 여는 버튼을 두 번 눌렀을 때
    // 두 번째 누름이 방금 뜬 창의 바깥에 떨어져서, 창이 뜨자마자 닫혔다.
    const overlay = h(
      'div',
      {
        class: 'overlay',
        onMousedown: (e) => {
          if (e.target !== overlay || e.button !== 0 || performance.now() - openedAt < 400) return;
          close(undefined);
        },
      },
      dialog
    );
    root.appendChild(overlay);
    document.addEventListener('keydown', onKey, true);
    if (onOpen) onOpen(close);
    const primary = dialog.querySelector('.btn.primary, .btn.danger') || dialog.querySelector('.btn');
    if (primary) primary.focus();
  });
}

export function confirmDialog({ title, message, confirmLabel = '확인', danger = false }) {
  return modal({
    title,
    body: typeof message === 'string' ? h('p', null, message) : message,
    actions: [
      { label: '취소', value: false },
      { label: confirmLabel, value: true, kind: danger ? 'danger' : 'primary' },
    ],
  }).then((v) => v === true);
}

export function promptDialog({ title, value = '', placeholder = '', confirmLabel = '저장' }) {
  const input = h('input', { class: 'input', type: 'text', value, placeholder, maxlength: 80 });
  const p = modal({
    title,
    body: input,
    actions: [
      { label: '취소', value: false },
      { label: confirmLabel, value: true, kind: 'primary' },
    ],
  }).then((v) => (v === true ? input.value.trim() : null));
  setTimeout(() => {
    input.focus();
    input.select();
  }, 0);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const btn = input.closest('.modal').querySelector('.btn.primary');
      if (btn) btn.click();
    }
  });
  return p;
}

export const normName = (n) => {
  const s = String(n || '').toLowerCase();
  const tail = s.slice(s.lastIndexOf('/') + 1);
  return tail.includes(':') ? s : s + ':latest';
};

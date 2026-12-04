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
  eject: '<path d="M6 14l6-8 6 8H6zM6 18h12"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
  file: '<path d="M7 3h7l5 5v13H7V3zM14 3v5h5"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>',
  terminal: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10l3 2.5L7 15M13 15h4"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.8 3 2.8 15 0 18M12 3c-2.8 3-2.8 15 0 18"/>',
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

export function fmtCtx(n) {
  if (!n) return '';
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0) + 'M';
  return Math.round(n / 1000) + 'K';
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
  const html = marked.parse(String(text || ''));
  const clean = DOMPurify.sanitize(html, {
    FORBID_TAGS: ['style', 'img', 'iframe', 'form', 'input', 'video', 'audio', 'svg', 'math', 'object', 'embed'],
    FORBID_ATTR: ['style', 'class', 'id'],
  });
  const box = document.createElement('div');
  box.className = 'md';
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

export function modal({ title, body, actions = [], width = 440 }) {
  const root = document.getElementById('modal-root');
  return new Promise((resolve) => {
    const close = (v) => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(undefined);
      }
    };
    const btns = actions.map((a) =>
      h('button', { class: 'btn ' + (a.kind || ''), type: 'button', onClick: () => close(a.value) }, a.label)
    );
    const dialog = h(
      'div',
      { class: 'modal', role: 'dialog', 'aria-modal': 'true', style: { width: width + 'px' } },
      title ? h('h3', null, title) : null,
      h('div', { class: 'modal-body' }, body),
      btns.length ? h('div', { class: 'modal-actions' }, btns) : null
    );
    const overlay = h('div', { class: 'overlay', onMousedown: (e) => e.target === overlay && close(undefined) }, dialog);
    root.appendChild(overlay);
    document.addEventListener('keydown', onKey, true);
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

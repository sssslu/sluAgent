// 모델 표: LLM · 이미지 · 영상의 순위표와 소리 모델 목록이 같이 쓴다.
// 한 줄에는 고를 때 보는 것만 둔다 — 순위 · 이름 · 점수 · 내 PC에서 · 크기 · 단추. 나머지는 줄을 누르면 바로 아래에 펼친다.
import { h, icon } from './util.js';

// 내 PC 에서 어떻게 도는가(shared/fit.js · mediafit.js 의 결과) → [표에 적는 말, 색]. 까닭은 마우스를 올리거나 줄을 펼치면 나온다
const PC = {
  gpu: ['잘 돌아감', 'good'],
  tight: ['돌아감', 'ok'],
  cpu: ['돌아감', 'ok'],
  moe: ['돌아감', 'ok'],
  partial: ['느림', 'slow'],
  ssd: ['느림', 'slow'],
  heavy: ['매우 느림', 'slow'],
  cpuslow: ['매우 느림', 'slow'],
  no: ['못 돌림', 'no'],
};
// fit 이 비어 있으면(아직 이 PC 의 사양을 모른다) 빈 칸. text: 정해진 말 대신 적을 것
export function pcCell(fit, tip = '', text = '') {
  const [label, cls] = PC[fit] || ['', ''];
  return h('div', { class: 'rt-pc ' + cls, 'data-fit': fit || '', title: tip || null }, label ? [h('span', { class: 'rt-dot' }), text || label] : null);
}

// 칸 이름 줄. cols: [[적을 말, 설명]] — 마지막 두 칸(단추 · 펼치기)은 비운다
export const tableHead = (cols) =>
  h(
    'div',
    { class: 'rt-head' },
    cols.map(([text, title]) => h('span', { title: title || null }, text)),
    h('span'),
    h('span')
  );

// 표를 나누는 줄: 하는 일 이름과 한 줄 설명
export const tableGroup = (title, about, { name = 'mic', id = '' } = {}) => h('div', { class: 'rt-group', 'data-group': id }, icon(name, 17), h('strong', null, title), about ? h('span', null, about) : null);

// 표의 한 줄
//   rank: 순위(null 이면 그 칸이 없다), name · title: 이름과 그 설명, sub: 이름 아래 흐린 글, cells: 가운데 칸들, action: 단추(받는 중이면 진행 표시)
//   detail(): 펼쳤을 때 보일 것. opened: 펼쳐 둔 줄의 이름표(key) 모음 — 목록을 다시 그려도 펼친 채로 둔다
export function tableRow({ key, cls = '', attrs = {}, rank = null, rankTitle = '', name, title = '', tag = null, sub = [], cells, action, detail, opened }) {
  const pulling = action.classList.contains('pull');
  const more = h('button', { class: 'rt-more', type: 'button', title: '자세히', 'aria-label': `${name} 자세히`, 'aria-expanded': 'false' }, icon('down', 16));
  const line = h(
    'div',
    { class: 'rt-line' },
    rank === null ? null : h('div', { class: 'rec-rank' + (rank ? '' : ' none'), title: rankTitle || null }, rank ? String(rank) : '–'),
    h('div', { class: 'rt-name' }, h('div', { class: 'rt-title' }, h('span', { class: 'rec-name', title }, name), tag), h('div', { class: 'rt-sub' }, sub.filter(Boolean).join(' · '))),
    cells,
    h('div', { class: 'rec-actions' }, action),
    more
  );
  const row = h('div', { class: 'rec ' + cls + (pulling ? ' pulling' : ''), ...attrs }, line);
  const show = (on) => {
    row.querySelector('.rt-detail')?.remove();
    row.classList.toggle('open', on);
    more.setAttribute('aria-expanded', on ? 'true' : 'false');
    if (on) row.appendChild(h('div', { class: 'rt-detail' }, detail()));
  };
  line.addEventListener('click', (e) => {
    if (e.target.closest('button, select, a, input') && !e.target.closest('.rt-more')) return;
    const on = !opened.has(key);
    if (on) opened.add(key);
    else opened.delete(key);
    show(on);
  });
  if (opened.has(key)) show(true);
  return row;
}

// 펼친 자리의 내용. rows: [[이름, 내용]] — 내용이 비면 그 줄은 없다. foot: 맨 아래의 단추들
export const detailView = (about, rows, foot = []) => [
  about ? h('p', { class: 'rt-about' }, about) : null,
  h(
    'dl',
    { class: 'rt-facts' },
    rows.filter(([, v]) => v !== null && v !== undefined && v !== '' && v !== false).map(([k, v]) => [h('dt', null, k), h('dd', null, v)])
  ),
  foot.some(Boolean) ? h('div', { class: 'rt-foot' }, foot) : null,
];

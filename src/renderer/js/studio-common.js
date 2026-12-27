// 만들기 화면(이미지 · 영상 — studio.js)과 소리 화면(studio-audio.js)이 같이 쓰는 조각들.
import { api, h, clear, icon, fmtBytes } from './util.js';
import { store, installMediaEngine } from './app.js';
import { ENGINE_NAME, ENGINE_PHASE } from './kinds.js';

// 엔진의 상태 e 와, 내려받는 중이면 그 진행 p
function stateOf(id) {
  const e = store.media.engines[id] || null;
  return { e, p: store.media.engineProgress[id] || (e && e.state === 'installing' ? e : null), ready: !!e && e.state === 'ready' };
}

// 위쪽의 엔진 상태
export function engineChip(id) {
  const { e, p, ready } = stateOf(id);
  const known = store.media.enginesLoaded;
  const cls = !known || p ? 'idle' : ready ? 'good' : 'bad';
  const text = !known ? '엔진 확인 중…' : p ? `엔진 내려받는 중 ${Math.round(p.percent || 0)}%` : ready ? `엔진 · ${ENGINE_NAME[id]} ${e.version || ''}`.trim() : '엔진 설치 필요';
  return h('div', { class: 'chip status ' + cls }, h('span', { class: 'dot' }), text);
}

// 엔진 파일을 받는 중임을 알리는 줄(p: 진행, cancel: [취소]를 눌렀을 때)
export function engineProgressBanner(p, cancel) {
  const pct = Math.max(0, Math.min(100, p.percent || 0));
  return h(
    'div',
    { class: 'banner info' },
    h(
      'div',
      { class: 'banner-grow' },
      h('div', null, h('strong', null, '엔진을 설치하는 중입니다. '), (ENGINE_PHASE[p.phase] || '준비 중') + (p.phase === 'waiting' ? '' : ` · ${pct.toFixed(0)}%`) + (p.total ? ` · ${fmtBytes(p.completed)} / ${fmtBytes(p.total)}` : '')),
      h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: { width: pct + '%' } }))
    ),
    h('button', { class: 'btn', onClick: () => cancel().catch(() => {}) }, '취소')
  );
}

// 엔진이 없으면 여기서 바로 받을 수 있게(있으면 null). K: kinds.js 의 종류
export function engineBanner(K) {
  const { e, p, ready } = stateOf(K.engine);
  if (!store.media.enginesLoaded || ready) return null;
  if (p) return engineProgressBanner(p, () => api.media.cancelEngine(K.engine));
  const bad = !!e && e.state === 'error';
  return h(
    'div',
    { class: 'banner ' + (bad ? 'bad' : 'warn') },
    h('div', null, h('strong', null, bad ? '엔진 설치에 실패했습니다. ' : `${K.engineWhat}이 아직 없습니다. `), bad ? String(e.error || '') + ' ' : '', `${ENGINE_NAME[K.engine]} 엔진(${(e && e.label) || ''}, 약 ${fmtBytes((e && e.downloadBytes) || 0, 0)})을 한 번 내려받으면 됩니다.`),
    h('button', { class: 'btn primary', 'data-act': 'install-engine', onClick: () => installMediaEngine(K.engine) }, icon('download', 14), '엔진 내려받기')
  );
}

// 모델 고르기 칸을 채운다 → 고른 모델의 id(고른 것이 없어졌으면 맨 앞의 것, 모델이 없으면 '')
export function fillModels(select, list, id) {
  const now = list.some((m) => m.id === id) ? id : list.length ? list[0].id : '';
  clear(select);
  for (const m of list) select.appendChild(h('option', { value: m.id, selected: m.id === now }, `${m.name} · ${m.quant}`));
  select.style.display = list.length ? '' : 'none';
  return now;
}

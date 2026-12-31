// 이미지 · 영상(· 소리) 홈: 엔진 설치 안내, 설치한 모델, 설치할 수 있는 모델 목록.
// 대화 홈(home.js)과 같은 모양을 쓴다 — 위쪽의 종류 전환으로 오간다.
import { api, h, clear, patch, icon, fmtBytes, fmtCount, toast, confirmDialog } from './util.js';
import { store, navigate, refreshMediaStatus, refreshMediaModels, installMediaEngine, installMediaModel, dismissMediaPullError, leftoverNote } from './app.js';
import { openAppSettings } from './appsettings.js';
import { vramGB, ramGB, gpuShort, hwSummary } from './hw.js';
import { kindTabs, kindOf, kindIntro, ENGINE_NAME, AUDIO_TASKS, AUDIO_ABOUT } from './kinds.js';
import { tableHead, tableGroup, tableRow, pcCell, detailView } from './ranktable.js';
import { engineProgressBanner } from './studio-common.js';
import { openAdopt } from './media-adopt.js';

const MediaFit = window.MediaFit; // shared/mediafit.js
const Facets = window.Facets; // LLM 의 이름 찾기
const MF = window.MediaFacets; // shared/mediafacets.js — 줄 세우기 · 이름 검색 · 필터의 규칙
const SEARCH_DELAY = 120;
const KIND_HINT = { any: '여러 개를 고르면 그 가운데 하나라도 맞는 모델을 보여 줍니다.', one: '하나만 고릅니다. 다시 누르면 풀립니다.' };
// 이 PC 에서 어떻게 도는가(파일 크기로 셈한 어림)
const MEDIA_FIT = {
  gpu: '모델 파일이 모두 그래픽카드 메모리에 들어갑니다.',
  tight: '그리는 모델은 그래픽카드에 올라가고, 글을 읽는 모델은 번갈아 올리거나 RAM에서 돕니다. 큰 그림이나 긴 영상은 느려질 수 있습니다.',
  partial: '그래픽카드 메모리보다 커서 일부가 RAM에서 돕니다. 돌아가지만 많이 느립니다.',
  cpu: '그래픽카드 없이 CPU와 RAM으로 돌립니다. 이 정도 크기는 CPU만으로도 기다릴 만합니다.',
  cpuslow: '그래픽카드 없이 돌리기에는 큰 모델입니다. 한 장에 몇 분에서 몇십 분이 걸릴 수 있습니다.',
  no: '이 PC의 메모리에 들어가지 않을 것으로 보입니다.',
};
const TASKS = MF.TASK_LABEL;
// 소리 모델은 파일이 하나라서 설명이 다르다
const AUDIO_FIT_TIP = {
  gpu: '모델 파일이 그래픽카드 메모리에 들어갑니다.',
  tight: '그래픽카드 메모리에 빠듯하게 들어갑니다. 긴 소리는 느려질 수 있습니다.',
  partial: '그래픽카드 메모리보다 커서 일부가 RAM에서 돕니다. 돌아가지만 많이 느립니다.',
  cpu: '그래픽카드 없이 CPU와 RAM으로 돌립니다. 이 정도 크기는 CPU만으로도 기다릴 만합니다.',
  cpuslow: '그래픽카드 없이 돌리기에는 큰 모델입니다. 짧은 소리 하나에도 오래 걸릴 수 있습니다.',
  no: '이 PC의 메모리에 들어가지 않을 것으로 보입니다.',
};
const CHECKED = {
  docs: '엔진 문서가 안내하는 파일이지만, 이 앱에서 실제로 돌려 확인하지는 못했습니다.',
  community: '엔진 문서에 없는 변환 파일입니다. 이 앱에서 실제로 돌려 확인하지 못했습니다.',
};
const LICENSE = {
  'apache-2.0': ['Apache 2.0', '상업적 이용을 포함해 자유롭게 쓸 수 있는 라이선스입니다.'],
  mit: ['MIT', '상업적 이용을 포함해 자유롭게 쓸 수 있는 라이선스입니다.'],
  'openrail++': ['OpenRAIL++', '쓰는 데 제한이 거의 없지만, 금지된 용도 목록이 있는 라이선스입니다.'],
  'creativeml-openrail-m': ['OpenRAIL-M', '쓰는 데 제한이 거의 없지만, 금지된 용도 목록이 있는 라이선스입니다.'],
  'qwen-research': ['연구용 라이선스', 'Qwen Research License — 연구 · 개인 용도로 쓰는 라이선스입니다. 상업적 이용은 따로 허락을 받아야 합니다.'],
  'stabilityai-ai-community': ['Stability 커뮤니티', 'Stability AI Community License — 개인과 작은 규모의 사업은 무료로 쓸 수 있고, 큰 규모의 상업적 이용은 따로 계약해야 합니다.'],
  'ltx-2-community-license-agreement': ['LTX 커뮤니티', 'LTX-2 Community License — 개인과 작은 규모의 사업은 무료로 쓸 수 있고, 큰 규모의 상업적 이용은 따로 계약해야 합니다.'],
  'minimax-h3-community-license-agreement': ['MiniMax H3 라이선스 · 지역 제한', 'MiniMax H3 Community License — 적용 지역에서 한국 · 미국 · EU · 영국을 빼고 있습니다(그 지역에서는 이 라이선스가 쓰는 것을 허락하지 않습니다). 받기 전에 모델 페이지의 라이선스 글을 직접 확인하세요.'],
  'minimax-h3-image-community-license-agreement': ['MiniMax H3 라이선스 · 지역 제한', 'MiniMax H3 Community License — 적용 지역에서 한국 · 미국 · EU · 영국을 빼고 있습니다(그 지역에서는 이 라이선스가 쓰는 것을 허락하지 않습니다). 받기 전에 모델 페이지의 라이선스 글을 직접 확인하세요.'],
  'gpl-3.0': ['GPL 3.0', '자유롭게 쓸 수 있지만, 이 모델을 고쳐서 배포하면 같은 라이선스로 공개해야 합니다.'],
};
const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
// 모델 파일이 놓이는 자리(main 쪽 install.js 의 sdRel 과 같은 규칙)
const relOf = (f) => `${f.category}/${f.repo.replace('/', '__')}/${baseOf(f.path)}`;
export const modelIdOf = (item, quant) => `${item.engine || 'sd'}/${item.id}/${quant}`;

//   list: 목록이 바로 보이게 내려 둔다, q: 다른 종류의 목록에서 찾던 이름을 가져왔다
export function mountMediaHome(root, kind, { list: toList = false, q: carried = '' } = {}) {
  const K = kindOf(kind);
  const engineId = K.engine;
  const M = store.media;
  const choice = new Map(); // 목록 항목 id -> 사용자가 고른 양자화
  const isAudio = kind === 'audio';

  const statusBox = h('div', { class: 'status-chips' });
  const banner = h('div');
  const installedBox = h('div');
  const pickBox = h('div');
  const listHead = h('div');
  const listBox = h('div', { class: 'rec-list' });
  const progressEls = new Map(); // 모델 id -> 진행 표시를 고치는 함수들
  const opened = new Set(); // 펼쳐 둔 줄(항목 id)
  let pullKey = '';
  const settingsBtn = h('button', { class: 'icon-btn', title: '앱 설정', onClick: () => openAppSettings() }, icon('settings', 17));

  const view = h(
    'div',
    { class: 'home media-home' },
    h(
      'header',
      { class: 'topbar' },
      h('div', { class: 'brand' }, h('div', { class: 'logo' }, 'sA'), h('div', null, h('div', { class: 'brand-name' }, 'sluAgent'), h('div', { class: 'brand-sub' }, '로컬 AI 모델 런처'))),
      kindTabs(kind),
      h('div', { class: 'topbar-right' }, statusBox, settingsBtn)
    ),
    h('main', { class: 'home-main' }, banner, h('section', { class: 'sec' }, installedBox), pickBox, h('section', { class: 'sec' }, listHead, listBox))
  );
  root.appendChild(view);

  const engine = () => M.engines[engineId] || null;
  const engineBusy = () => M.engineProgress[engineId] || (engine() && engine().state === 'installing' ? engine() : null);
  // 설치한 모델도 목록과 같은 점수순으로(점수가 없는 것은 뒤에)
  const myModels = () => {
    const at = new Map(MF.sortByScore(items(), MF.boardFor(kind, '')).map(({ it }, i) => [it.id, i]));
    const order = (m) => at.get(m.id.split('/')[1]) ?? 1e9;
    return M.models.filter((m) => m.kind === kind).sort((a, b) => order(a) - order(b));
  };
  const items = () => ((M.catalog && M.catalog.items) || []).filter((i) => i.kind === kind);
  const budget = () => (store.hw ? { ...store.hw.budget, vramBytes: store.hw.accel ? store.hw.accel.one : 0 } : null); // 이 엔진들은 그래픽카드를 한 장만 쓴다
  const hwOne = () => (store.hw && store.hw.accel ? { ...store.hw, accel: { ...store.hw.accel, vramBytes: store.hw.accel.one, count: 1 } } : store.hw);
  const installedById = (id) => M.models.find((m) => m.id === id) || null;

  // ---------- 상단 상태 ----------
  function renderStatus() {
    clear(statusBox);
    const e = engine();
    const p = engineBusy();
    const cls = !M.enginesLoaded || p ? 'idle' : e && e.state === 'ready' ? 'good' : 'bad';
    const text = !M.enginesLoaded
      ? '엔진 확인 중…'
      : p
      ? `엔진 내려받는 중 ${Math.round(p.percent || 0)}%`
      : e && e.state === 'ready'
      ? `엔진 · ${ENGINE_NAME[engineId] || engineId} ${e.version || ''}`.trim()
      : e && e.state === 'error'
      ? '엔진 설치 실패'
      : '엔진 설치 필요';
    statusBox.appendChild(h('div', { class: 'chip status ' + cls, title: e && e.state === 'ready' ? `${e.label || ''} · 빌드 ${e.build || ''}` : '' }, h('span', { class: 'dot' }), text));
    const hw = store.hw;
    if (hw) {
      const t = hw.accel ? `${gpuShort(hw.accel.name)} · ${vramGB(hw.accel.one)}GB` : `CPU로 실행 · RAM ${ramGB(hw.ramBytes)}GB`;
      statusBox.appendChild(h('div', { class: 'chip', title: '모델을 올리는 장치입니다. 앱 설정에서 엔진 종류를 바꿀 수 있습니다.' }, icon('cpu', 14), t));
    }
  }

  // ---------- 엔진 설치 안내 ----------
  function renderBanner() {
    const e = engine() || {};
    const p = engineBusy();
    if (M.enginesLoaded && p) return void patch(banner, engineProgressBanner(p, () => api.media.cancelEngine(engineId)));
    clear(banner);
    if (!M.enginesLoaded) return;
    if (e.state !== 'ready') {
      const bad = e.state === 'error';
      banner.appendChild(
        h(
          'div',
          { class: 'banner ' + (bad ? 'bad' : 'warn') },
          h(
            'div',
            null,
            h('strong', null, bad ? '엔진 설치에 실패했습니다. ' : `${K.engineWhat}이 아직 없습니다. `),
            bad ? String(e.error || '') + ' ' : '',
            `${ENGINE_NAME[engineId] || engineId} 엔진(${e.label || ''}, 약 ${fmtBytes(e.downloadBytes || 0, 0)})을 한 번 내려받으면 됩니다. 받다가 끊겨도 이어서 받습니다. 모델은 엔진보다 먼저 받아 두어도 됩니다.`
          ),
          h('button', { class: 'btn primary', 'data-act': 'install-engine', onClick: () => installMediaEngine(engineId) }, icon('download', 14), bad ? '다시 시도' : '엔진 내려받기')
        )
      );
      return;
    }
    if (e.gpuMissing) {
      banner.appendChild(
        h('div', { class: 'banner warn' }, h('div', null, h('strong', null, '엔진이 그래픽카드를 찾지 못했습니다. '), '그래픽카드 드라이버를 최신으로 올리거나, 앱 설정에서 엔진 종류를 바꿔 보세요. 지금은 CPU로 돌아가 많이 느립니다.'))
      );
    }
  }

  // ---------- 설치 진행 표시 ----------
  function progressNode(id) {
    const bar = h('div', { class: 'bar-fill' });
    const label = h('span', { class: 'pull-text' });
    const node = h(
      'div',
      { class: 'pull' },
      h('div', { class: 'pull-row' }, label, h('button', { class: 'icon-btn', title: '설치 취소', onClick: () => api.media.cancelInstall(id).catch(() => {}) }, icon('close', 14))),
      h('div', { class: 'bar' }, bar)
    );
    const update = (st) => {
      const pct = Math.max(0, Math.min(100, st.percent || 0));
      bar.style.width = pct + '%';
      let text;
      if (st.waiting) text = '같은 파일을 받는 다른 설치를 기다리는 중…';
      else if (st.phase === 'verify') text = '무결성 확인 중…';
      else if (st.phase === 'offline') text = `연결이 끊겨 기다리는 중… ${pct.toFixed(0)}%`;
      else if (st.phase === 'check') text = `가진 파일이 같은 것인지 확인하는 중… ${pct.toFixed(0)}%`;
      else if (st.phase === 'copy') text = `가진 파일을 복사하는 중… ${pct.toFixed(0)}%`;
      else if (st.phase === 'finalize') text = '마무리 중…';
      else if (st.total > 0 && pct < 100) text = `${pct.toFixed(pct < 10 ? 1 : 0)}% · ${fmtBytes(st.completed)} / ${fmtBytes(st.total)}` + (st.count > 1 ? ` · 파일 ${Math.max(1, st.index)}/${st.count}` : '');
      else if (st.total > 0) text = '마무리 중…';
      else text = '준비 중…';
      label.textContent = text;
    };
    update(M.pulls.get(id) || {});
    if (!progressEls.has(id)) progressEls.set(id, new Set());
    progressEls.get(id).add(update);
    return node;
  }

  async function removeModel(m) {
    const ok = await confirmDialog({
      title: '모델 제거',
      message: h(
        'div',
        null,
        h('p', null, h('code', null, `${m.name} · ${m.quant}`), ` (${fmtBytes(m.bytes)}) 을(를) 이 컴퓨터에서 삭제합니다.`),
        h('p', { class: 'muted' }, isAudio ? '만든 결과는 지워지지 않습니다.' : '다른 모델과 같이 쓰는 파일(글 인코더 · VAE)은 그 모델이 남아 있는 동안 지우지 않습니다. 만든 결과는 지워지지 않습니다.')
      ),
      confirmLabel: '제거',
      danger: true,
    });
    if (!ok) return;
    try {
      const r = await api.media.remove(m.id);
      toast(`${m.name} 제거됨` + (r && r.freed ? ` · ${fmtBytes(r.freed)} 비움` : ''), 'ok');
      refreshMediaModels();
    } catch (e) {
      toast('제거 실패: ' + e.message, 'error', 6000);
    }
  }

  // ---------- 내 모델 ----------
  function renderInstalled() {
    clear(installedBox);
    const list = myModels();
    const total = list.reduce((s, m) => s + (m.bytes || 0), 0);
    installedBox.appendChild(h('div', { class: 'sec-head' }, h('h2', null, `내 ${K.badge} 모델`), h('span', { class: 'sec-sub' }, M.modelsLoaded ? `${list.length}개 설치됨${list.length > 1 && !isAudio ? ' · 점수순' : ''}${list.length ? ' · 디스크 ' + fmtBytes(total) : ''}` : ''), isAudio ? null : h('button', { class: 'btn small ghost', style: { marginLeft: 'auto' }, title: 'ChromaMotion · ComfyUI 가 받아 둔 모델 파일을 다시 받지 않고 씁니다', 'data-act': 'adopt', onClick: openAdopt }, icon('folder', 13), '가진 파일 가져오기')));
    const pulling = [...M.pulls.values()].filter((p) => p.kind === kind && !installedById(p.id));
    const failed = [...M.pullErrors.keys()].filter((id) => !installedById(id) && !M.pulls.has(id) && itemOfId(id));
    if (!list.length && !pulling.length && !failed.length) {
      installedBox.appendChild(h('div', { class: 'empty' }, M.modelsLoaded ? `아직 설치된 ${K.badge} 모델이 없습니다. 아래 목록에서 [설치]를 눌러 시작하세요.` : '불러오는 중…'));
      return;
    }
    const grid = h('div', { class: 'model-grid' });
    for (const p of pulling) {
      grid.appendChild(h('div', { class: 'model-card pulling' }, h('div', { class: 'mc-name', title: p.id }, `${p.name} · ${p.quant}`), h('div', { class: 'mc-meta' }, '설치 중'), progressNode(p.id)));
    }
    for (const id of failed) {
      const it = itemOfId(id);
      const quant = id.split('/')[2];
      grid.appendChild(
        h(
          'div',
          { class: 'model-card failed' },
          h('div', { class: 'mc-top' }, h('div', { class: 'mc-name', title: id }, `${it.name} · ${quant}`), h('button', { class: 'icon-btn', title: '이 알림 닫기', onClick: () => dismissMediaPullError(id) }, icon('close', 14))),
          h('div', { class: 'mc-meta bad' }, '설치 실패'),
          h('div', { class: 'mc-error' }, M.pullErrors.get(id)),
          leftoverNote('media', id),
          h('div', { class: 'actions' }, h('button', { class: 'btn', onClick: () => installMediaModel(it.id, quant) }, icon('download', 14), '다시 설치'))
        )
      );
    }
    for (const m of list) {
      grid.appendChild(
        h(
          'div',
          { class: 'model-card', 'data-model': m.id },
          h('div', { class: 'mc-top' }, h('div', { class: 'mc-name', title: m.id }, m.name), m.broken ? h('span', { class: 'tag bad', title: '모델 파일이 있던 자리에 없습니다' }, '파일 없음') : h('span', { class: 'tag' }, m.quant)),
          h('div', { class: 'mc-kind' }, scoreOf(m), h('span', null, fmtBytes(m.bytes)), isAudio ? h('span', null, (m.modes || []).map((x) => AUDIO_TASKS[x.mode]).filter(Boolean).join(' · ')) : null),
          m.broken ? h('div', { class: 'mc-error' }, '모델 파일 일부가 없습니다. 제거한 뒤 다시 설치하세요.') : null,
          h(
            'div',
            { class: 'actions' },
            m.broken ? null : h('button', { class: 'btn primary', 'data-act': 'open', onClick: () => navigate('studio', { kind, model: m.id }) }, K.make, icon('enter', 14)),
            h('button', { class: 'btn ghost danger-text', title: '컴퓨터에서 제거', onClick: () => removeModel(m) }, icon('trash', 14), m.broken ? '제거' : null)
          )
        )
      );
    }
    installedBox.appendChild(grid);
  }

  // 내 모델 카드의 점수
  function scoreOf(m) {
    const it = itemOfId(m.id);
    return it && it.score ? h('span', { class: 'mc-score', title: 'LMArena 에서 사람들이 매긴 점수' }, '사람 평가 ', h('strong', null, String(it.score.rating)), '점') : null;
  }

  const itemOfId = (id) => items().find((i) => i.id === String(id).split('/')[1]) || null;

  // ---------- 모델 목록 ----------
  // 이미 받아 둔 파일(다른 모델과 같이 쓰는 글 인코더 · VAE)
  function haveRels() {
    const set = new Set();
    for (const m of M.models) if (!m.broken) for (const f of m.files || []) set.add(f.rel);
    return set;
  }

  // 한 줄에 보여 줄 것: 어느 양자화를 받을지, 얼마나 받는지, 이 PC 에서 도는지
  function rowOf(it, have) {
    const b = budget();
    const mine = it.variants.find((v) => installedById(modelIdOf(it, v.quant)) || M.pulls.has(modelIdOf(it, v.quant)));
    const picked = it.variants.find((v) => v.quant === choice.get(it.id));
    const v = picked || mine || (b ? MediaFit.pick(it, b) : it.variants[Math.floor(it.variants.length / 2)]) || null;
    if (!v) return { it, v: null };
    const id = modelIdOf(it, v.quant);
    const m = installedById(id);
    const partsNeed = it.parts.filter((p) => !have.has(relOf(p)));
    const download = v.bytes + partsNeed.reduce((n, p) => n + p.size, 0);
    return { it, v, id, download, partsHave: it.parts.length - partsNeed.length, fit: b ? MediaFit.fitOf(it, v, b) : null, installed: !!m && !m.broken, pulling: M.pulls.has(id) };
  }

  async function installRow(row) {
    const { it, v } = row;
    if (row.fit === 'no') {
      const ok = await confirmDialog({
        title: '이 PC에서는 돌리기 어렵습니다',
        message: h(
          'div',
          null,
          h('p', null, h('code', null, `${it.name} · ${v.quant}`), ` (받는 양 ${fmtBytes(row.download)}) 은(는) 이 PC의 메모리에 들어가지 않을 것으로 보입니다.`),
          h('p', { class: 'muted' }, `${hwSummary(hwOne())}. 받아 둘 수는 있지만 만들다가 메모리 부족으로 실패할 가능성이 큽니다. (파일 크기로 셈한 어림입니다)`)
        ),
        confirmLabel: '그래도 받기',
      });
      if (!ok) return;
    }
    installMediaModel(it.id, v.quant);
  }

  function actionsOf(row, { inTable = false, task = '' } = {}) {
    const { it, v, id } = row;
    if (it.unavailable || !v) return h('div', { class: 'actions' }, h('span', { class: 'pull-failed', title: it.unavailable || '' }, '받을 수 없음'));
    if (row.pulling) return progressNode(id);
    if (row.installed) {
      const m = installedById(id);
      return h(
        'div',
        { class: 'actions' },
        h('button', { class: 'btn primary', onClick: () => navigate('studio', { kind, model: id, mode: task }) }, inTable ? '들어가기' : K.make, inTable ? null : icon('enter', 14)),
        inTable ? null : h('button', { class: 'btn ghost danger-text', title: '컴퓨터에서 제거', onClick: () => removeModel(m) }, icon('trash', 14))
      );
    }
    const err = M.pullErrors.get(id);
    return h('div', { class: 'actions' }, err ? h('span', { class: 'pull-failed', title: err }, '설치 실패') : null, h('button', { class: 'btn', 'data-act': 'install', onClick: () => installRow(row) }, inTable ? null : icon('download', 14), '설치'));
  }

  // ---------- 목록: 줄 세우기 · 이름 검색 · 필터 ----------
  // 고른 조건은 종류마다 따로 기억한다(검색어는 기억하지 않는다)
  const prefsKey = 'mediaPrefs:' + kind;
  let open = false;
  let sel = MF.empty();
  try {
    const p = JSON.parse(localStorage.getItem(prefsKey) || 'null');
    if (p && typeof p === 'object') {
      open = !!p.open;
      sel = { ...MF.shape(p.sel), q: '' };
      if (isAudio || !MF.TASKS[kind].some(([id]) => id === sel.task)) sel.task = ''; // 소리는 하는 일별로 묶어 보여 준다
    }
  } catch {}
  if (carried) sel.q = carried;
  const savePrefs = () => {
    try {
      localStorage.setItem(prefsKey, JSON.stringify({ open, sel: { ...sel, q: '' } }));
    } catch {}
  };
  const groupsNow = () => MF.groups(kind, { hasHw: !!budget() });
  const hasQuery = () => MF.queryWords(sel.q).length > 0;

  // 뼈대는 한 번만 만든다(검색 칸에 글자를 치는 동안 칸이 다시 만들어지면 안 된다)
  const headRow = h('div');
  const taskBox = h('div', { class: 'seg task-chips', role: 'group', 'aria-label': '하는 일로 고르기', hidden: isAudio });
  const runsSlot = h('span', { class: 'slot' }); // "돌아가는 것만"
  const toggleSlot = h('span', { class: 'slot' });
  const panel = h('div');
  const notes = h('div');
  let searchTimer = 0;
  const redrawForQuery = () => {
    clearTimeout(searchTimer);
    searchTimer = 0;
    renderControls();
    renderList();
  };
  const setQuery = (q) => {
    sel = { ...sel, q };
    redrawForQuery();
    searchInput.focus();
  };
  const searchInput = h('input', {
    class: 'rec-search-input',
    type: 'text',
    placeholder: '이름으로 찾기',
    'aria-label': '모델 이름으로 찾기',
    maxlength: MF.Q_MAX,
    spellcheck: 'false',
    autocomplete: 'off',
    onInput: () => {
      sel = { ...sel, q: searchInput.value };
      syncSearchBox();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(redrawForQuery, SEARCH_DELAY);
    },
    onKeydown: (e) => {
      if (e.isComposing) return; // 한글을 조합하는 중의 Enter · Esc 는 입력기가 쓴다
      if (e.key === 'Enter') {
        if (searchTimer) redrawForQuery();
      } else if (e.key === 'Escape' && searchInput.value) {
        e.preventDefault();
        setQuery('');
      }
    },
  });
  const searchClear = h('button', { class: 'rec-search-clear', type: 'button', title: '검색어 지우기', 'aria-label': '검색어 지우기', hidden: true, onClick: () => setQuery('') }, icon('close', 12));
  const searchBox = h('label', { class: 'rec-search', title: '모델 이름 · 만든 곳 · 하는 일로 찾습니다. 띄어 쓰면 그 낱말이 모두 들어 있는 모델만 봅니다. (Ctrl+F)' }, icon('search', 14), searchInput, searchClear);
  function syncSearchBox() {
    if (searchInput.value !== sel.q) searchInput.value = sel.q;
    searchClear.hidden = !sel.q;
    searchBox.classList.toggle('on', hasQuery());
  }
  const onFindKey = (e) => {
    if (e.code !== 'KeyF' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || document.querySelector('.overlay')) return;
    e.preventDefault();
    searchInput.focus();
    searchInput.select();
  };
  document.addEventListener('keydown', onFindKey);
  listHead.append(headRow, kindIntro(kind), notes, h('div', { class: 'rec-controls' }, taskBox, searchBox, runsSlot, h('div', { class: 'rec-tools' }, toggleSlot)), panel);

  // 점수순으로 세운 줄 전부(거르기 전). rank 는 점수가 있는 모델만 매긴다.
  function allRows() {
    const have = haveRels();
    return MF.sortByScore(items(), MF.boardFor(kind, sel.task)).map(({ it, rank }) => ({ ...rowOf(it, have), rank }));
  }
  const applySel = (next) => {
    const boardChanged = MF.boardFor(kind, next.task) !== MF.boardFor(kind, sel.task);
    sel = next;
    savePrefs();
    if (boardChanged) renderListHead(); // 줄 세우는 판이 바뀌었다
    renderControls();
    renderList();
  };

  // 순위 자료가 어느 판의 언제 것인지
  function scoreBasis() {
    const a = (M.catalog && M.catalog.arena) || null;
    const boards = kind === 'image' ? [MF.boardFor(kind, sel.task)] : ['t2v', 'i2v'];
    const dates = boards.map((bd) => a && a.dates && a.dates[bd]).filter(Boolean);
    const when = dates.length ? ' · ' + [...new Set(dates)].sort().pop() + ' 발표' : '';
    return { text: '사람 평가 점수가 높은 순', tip: 'LMArena(사람들이 두 결과 가운데 더 나은 쪽을 고르는 공개 평가)의 ' + boards.map((bd) => MF.BOARD_LABEL[bd]).join(' · ') + ' 판 점수' + when + '.\n점수가 없는 모델은 순위를 매기지 않고 뒤에 둡니다. 이 PC 의 사양은 순서에 쓰지 않습니다.' };
  }

  function renderListHead() {
    clear(headRow);
    clear(notes);
    const c = M.catalog;
    const st = M.catalogStatus;
    const n = items().length;
    const basis = isAudio ? null : scoreBasis();
    headRow.appendChild(
      h(
        'div',
        { class: 'sec-head' },
        h('h2', null, isAudio ? '소리 모델' : K.badge + ' 모델 순위'),
        h('span', { class: 'sec-sub', title: basis ? basis.tip : '' }, c ? [basis ? basis.text : '', n + '개'].filter(Boolean).join(' · ') : ''),
        st.loading ? h('span', { class: 'loading-text' }, h('span', { class: 'spinner' }), st.message || '목록을 확인하는 중…') : null,
        h(
          'button',
          {
            class: 'icon-btn',
            style: { marginLeft: 'auto' },
            title: '목록 새로 고침 (Hugging Face 에서 파일 크기와 순위 자료를 다시 확인합니다)',
            disabled: st.loading,
            hidden: isAudio, // 소리 목록은 엔진 버전과 함께 앱에 들어 있다
            onClick: () => api.media.refreshCatalog().catch((e) => toast('목록을 새로 받지 못했습니다: ' + e.message, 'error', 6000)),
          },
          icon('refresh', 16)
        )
      )
    );
    // 소리는 엔진 문서대로 만들었고 실제 엔진으로는 아직 돌려 보지 못했다 — 쓰는 사람이 알 수 있게 적는다
    if (isAudio) notes.appendChild(h('div', { class: 'note info', 'data-note': 'audio-trial', style: { marginBottom: '12px' } }, '시험 단계입니다. 엔진 문서대로 만들었지만 실제 엔진으로는 아직 확인하지 못했습니다. 안 되는 것이 있으면 알려 주세요.'));
    else if (c && c.arena && c.arena.ok === false && c.arena.error) notes.appendChild(h('div', { class: 'note info', style: { marginBottom: '12px' } }, '순위 자료(LMArena)를 새로 받지 못해 지난번 점수로 줄을 세웠습니다. — ' + c.arena.error));
    if (st.error) notes.appendChild(h('div', { class: 'note info', style: { marginBottom: '12px' } }, '목록을 새로 확인하지 못했습니다(인터넷 연결을 확인하세요). 예전에 받아 둔 목록을 보여 줍니다. — ' + st.error));
  }

  // 하는 일 칩 · 필터 단추 · 필터 판 · 고른 조건 요약
  function renderControls() {
    syncSearchBox();
    const groups = groupsNow();
    const rows = allRows();
    const counts = MF.counts(rows, sel, groups, kind);
    const on = MF.active(sel, groups);
    const named = hasQuery();
    const taskChip = (id, label) =>
      h(
        'button',
        {
          class: 'seg-btn' + (sel.task === id ? ' on' : ''),
          type: 'button',
          'aria-pressed': sel.task === id ? 'true' : 'false',
          'data-task': id || 'all',
          'data-n': String(counts.task[id] || 0),
          title: `${counts.task[id] || 0}개`,
          onClick: () => applySel({ ...sel, task: id }),
        },
        label
      );
    const haveTasks = new Set(items().flatMap((i) => i.tasks || []));
    clear(taskBox).append(taskChip('', '전체'), ...MF.TASKS[kind].filter(([id]) => haveTasks.has(id)).map(([id, label]) => taskChip(id, label)));
    const runs = MF.runsOnly(sel);
    clear(runsSlot).append(store.hw ? h('button', { class: 'check-btn' + (runs ? ' on' : ''), type: 'button', role: 'checkbox', 'aria-checked': runs ? 'true' : 'false', 'data-act': 'runs', title: hwSummary(hwOne()) + ' 기준으로 못 돌리는 모델을 뺍니다(파일 크기로 셈한 어림).', onClick: () => applySel({ ...sel, pc: runs ? [] : ['fast', 'slow'] }) }, h('span', { class: 'check-box' }, runs ? icon('check', 12) : null), '내 PC에서 돌아가는 것만') : '');
    const more = on.filter((x) => !(runs && x.group.key === 'pc')); // 위의 단추로 고른 것은 따로 적지 않는다
    clear(toggleSlot).appendChild(
      h(
        'button',
        {
          class: 'btn ghost filter-toggle' + (more.length ? ' on' : ''),
          'aria-expanded': open ? 'true' : 'false',
          'data-act': 'filter-toggle',
          title: open ? '필터 접기' : '필터 펴기',
          onClick: () => {
            open = !open;
            savePrefs();
            renderControls();
          },
        },
        icon('filter', 14),
        '필터',
        more.length ? h('span', { class: 'seg-count' }, String(more.length)) : null,
        icon(open ? 'up' : 'down', 14)
      )
    );
    clear(panel);
    if (open && rows.length) {
      panel.appendChild(
        h(
          'div',
          { class: 'facets' },
          groups.map((g) => {
            const picked = g.kind === 'one' ? (sel[g.key] ? [sel[g.key]] : []) : sel[g.key];
            const tip = [g.key === 'pc' && store.hw ? hwSummary(hwOne()) + ' 기준입니다.' : '', g.tip, KIND_HINT[g.kind]].filter(Boolean).join(' ');
            return h(
              'div',
              { class: 'facet' },
              h('div', { class: 'facet-label', title: tip }, g.label),
              h(
                'div',
                { class: 'facet-opts', role: 'group', 'aria-label': g.label },
                g.options.map(([value, label, optTip]) => {
                  const isOn = picked.includes(value);
                  const n = (counts[g.key] && counts[g.key][value]) || 0;
                  return h('button', { class: 'chip toggle fopt' + (isOn ? ' on' : '') + (!n && !isOn ? ' zero' : ''), type: 'button', 'aria-pressed': isOn ? 'true' : 'false', 'data-facet': g.key + ':' + value, title: optTip || null, onClick: () => applySel(MF.toggle(sel, g, value)) }, label, h('span', { class: 'fcount' }, String(n)));
                })
              )
            );
          })
        )
      );
    }
    if (more.length || named) {
      const shown = rows.filter((r) => MF.passes(r, sel, groups)).length;
      panel.appendChild(
        h(
          'div',
          { class: 'facet-summary' },
          h('span', { class: 'facet-total' }, h('strong', null, shown + '개'), ' / 전체 ' + rows.length + '개'),
          named ? h('button', { class: 'chip toggle on fsel', type: 'button', title: '이름 검색 풀기', 'data-sel': 'q', onClick: () => setQuery('') }, h('span', { class: 'fsel-text' }, '이름 · ' + sel.q.trim()), icon('close', 12)) : null,
          more.map((x) => h('button', { class: 'chip toggle on fsel', type: 'button', title: '이 조건 풀기', 'data-sel': x.group.key + ':' + x.value, onClick: () => applySel(MF.toggle(sel, x.group, x.value)) }, x.group.label + ' · ' + x.label, icon('close', 12))),
          h('button', { class: 'btn ghost small', type: 'button', 'data-act': 'clear-filters', onClick: () => applySel({ ...MF.empty(), task: sel.task }) }, '조건 모두 풀기')
        )
      );
    }
  }

  // 점수 칸: 사람 평가 점수. 영상은 어느 판의 점수인지도 적는다(판이 다르면 견줄 수 없다)
  const scoreShown = (it) => {
    const board = MF.boardFor(kind, sel.task);
    return (board && it.scores && it.scores[board]) || it.score || null;
  };
  function scoreTip(it) {
    const s = scoreShown(it);
    if (!s) return 'LMArena 에 이 모델의 점수가 없습니다. 그래서 순위를 매기지 않고 점수가 있는 모델 뒤에 둡니다. (이름이 비슷한 다른 모델의 점수를 끌어다 쓰지 않습니다)';
    const others = Object.values(it.scores || {}).filter((x) => x.board !== s.board);
    return 'LMArena ' + MF.BOARD_LABEL[s.board] + ' 판 "' + s.name + '" ' + s.rating + '점' + (s.rank ? ' · 비공개 모델까지 합친 전체 ' + s.rank + '위' : '') + (s.votes ? ' · 투표 ' + fmtCount(s.votes) + '번' : '') + (s.date ? ' · ' + s.date + ' 발표' : '') + others.map((x) => ' · ' + MF.BOARD_LABEL[x.board] + ' 판 ' + x.rating + '점').join('');
  }
  function scoreCell(it) {
    const s = scoreShown(it);
    if (!s) return h('div', { class: 'rt-score score-none', title: scoreTip(it) }, '평가 없음');
    const board = MF.boardFor(kind, sel.task);
    return h('div', { class: 'rt-score score-tag', title: scoreTip(it) }, h('span', { class: 'score-num' }, String(s.rating)), kind === 'video' || (board && s.board !== board) ? h('span', { class: 'score-board' }, MF.BOARD_LABEL[s.board]) : null);
  }

  // 줄을 펼쳤을 때
  function detailOf(row, have) {
    const { it, v } = row;
    const fit = row.fit ? (isAudio ? AUDIO_FIT_TIP[row.fit] : MEDIA_FIT[row.fit]) : '';
    const lic = LICENSE[it.license] || (it.license ? [it.license, ''] : null);
    const d = it.defaults || {};
    const langs = isAudio && it.audio && it.audio.langs ? it.audio.langs.map((l) => l.label.replace(/ \(.*\)$/, '')) : [];
    const m = row.installed ? installedById(row.id) : null;
    const pickQuant =
      v && it.variants.length > 1 && !row.pulling
        ? h(
            'select',
            {
              class: 'select quant-select',
              title: '숫자가 클수록 품질이 좋고 큽니다. 이 PC에 맞는 것을 미리 골라 두었습니다.',
              onChange: (e) => {
                choice.set(it.id, e.target.value);
                renderControls();
                renderList();
              },
            },
            it.variants.map((x) => h('option', { value: x.quant, selected: x.quant === v.quant }, x.quant + ' · ' + fmtBytes(x.bytes) + (installedById(modelIdOf(it, x.quant)) ? ' · 설치됨' : '')))
          )
        : v
        ? v.quant + ' · ' + fmtBytes(v.bytes)
        : '';
    const parts = v && it.parts.length ? it.parts.map((p) => p.label + ' ' + fmtBytes(p.size) + (have.has(relOf(p)) ? '(이미 있음)' : '')).join(' · ') : '';
    return detailView(
      [it.unavailable ? h('span', { class: 'bad-text' }, it.unavailable + ' ') : null, it.about || ''],
      [
        ['할 수 있는 것', [...(it.tasks || []).map((x) => TASKS[x]).filter(Boolean), it.sound ? '영상에 소리도 함께' : ''].filter(Boolean).join(' · ')],
        ['언어', langs.length ? langs.slice(0, 12).join(' · ') + (langs.length > 12 ? ` 등 ${langs.length}개` : '') : ''],
        ['내 PC에서', fit && !it.unavailable ? fit + ' (파일 크기로 셈한 어림입니다)' : ''],
        ['점수', isAudio ? '' : scoreTip(it)],
        ['받을 파일', pickQuant],
        ['함께 받는 것', parts],
        ['기본 설정', d.width ? d.width + '×' + d.height + ' · ' + d.steps + '단계' + (d.frames ? ' · ' + d.frames + '프레임' : '') : ''],
        ['라이선스', lic ? [lic[0], lic[1].replace(/^[^—]*— /, '')].filter(Boolean).join(' — ') : ''],
        ['확인', it.checked && it.checked !== 'run' ? CHECKED[it.checked] || '' : ''],
      ],
      [
        it.url ? h('button', { class: 'btn small', type: 'button', onClick: () => api.openExternal(it.url) }, '모델 페이지') : null,
        m ? h('button', { class: 'btn small ghost danger-text', type: 'button', onClick: () => removeModel(m) }, icon('trash', 13), '제거') : null,
      ]
    );
  }

  // 한국어로 쓸 수 있는가(말을 다루는 모델에만 뜻이 있다)
  function koreanCell(it, task) {
    if (!['tts', 'clone', 'design', 'asr'].includes(task)) return h('div', { class: 'rt-ko' }, '');
    const yes = ((it.audio && it.audio.langs) || []).some((l) => l.id === 'ko');
    return h('div', { class: 'rt-ko' + (yes ? ' yes' : '') }, yes ? '됨' : '안 됨');
  }

  // 제작자 추천: 순위와는 따로, 무엇을 하려는지에 따라 하나씩. 순위 자료에 없는 모델(Chroma)도 여기서 알린다
  function renderPicks() {
    clear(pickBox);
    const list = items()
      .filter((i) => i.pick)
      .sort((a, b) => a.pick.order - b.pick.order);
    if (!list.length) return;
    const have = haveRels();
    pickBox.appendChild(
      h(
        'section',
        { class: 'sec picks' },
        h('div', { class: 'sec-head' }, h('h2', null, '제작자 추천'), h('span', { class: 'sec-sub' }, '하려는 일에 맞춰 하나씩 골랐습니다. 순위와는 따로입니다.')),
        h(
          'div',
          { class: 'pick-grid' },
          list.map((it) => {
            const row = rowOf(it, have);
            const fit = row.fit ? MEDIA_FIT[row.fit] : null;
            return h(
              'div',
              { class: 'pick-card' + (row.installed ? ' installed' : ''), 'data-pick': it.id },
              h('div', { class: 'pick-use' }, it.pick.use),
              h('div', { class: 'pick-name' }, it.name),
              h('div', { class: 'pick-why' }, it.pick.why),
              h('div', { class: 'pick-meta' }, fit && !it.unavailable ? pcCell(row.fit, fit + ' (파일 크기로 셈한 어림입니다)') : null, row.v && !row.installed ? h('span', null, fmtBytes(row.download)) : null, MF.licenseClass(it.license) === 'nc' ? h('span', { title: LICENSE[it.license] ? LICENSE[it.license][1] : null }, '연구용 라이선스') : null),
              actionsOf(row)
            );
          })
        )
      )
    );
  }

  // 검색어에 맞는 LLM 의 수
  const llms = () => (hasQuery() ? ((store.recs && store.recs.items) || []).filter((it) => Facets.matchesName(it, sel.q)).length : 0);

  function renderList() {
    clear(listBox);
    for (const set of progressEls.values()) set.clear();
    progressEls.clear();
    renderInstalled();
    if (M.catalog) renderPicks();
    if (!M.catalog) {
      listBox.appendChild(h('div', { class: 'empty' }, h('span', { class: 'spinner' }), ' 목록을 불러오는 중…'));
      return;
    }
    const groups = groupsNow();
    const rows = allRows();
    const list = rows.filter((r) => MF.passes(r, sel, groups));
    if (!rows.length) {
      listBox.appendChild(h('div', { class: 'empty' }, '목록이 비어 있습니다.'));
      return;
    }
    if (!list.length) {
      const filtered = !!sel.task || MF.active(sel, groups).length > 0;
      listBox.appendChild(
        h(
          'div',
          { class: 'empty' },
          hasQuery() ? '"' + sel.q.trim() + '" 에 맞는 ' + K.badge + ' 모델이 없습니다.' + (filtered ? ' (고른 조건 안에서 찾았습니다)' : '') : '조건에 맞는 모델이 없습니다.',
          h('div', { style: { marginTop: '12px' } }, h('button', { class: 'btn', 'data-act': 'clear-all', onClick: () => applySel(MF.empty()) }, '검색 · 조건 모두 풀기'), llms() ? h('button', { class: 'btn', style: { marginLeft: '8px' }, 'data-elsewhere': 'chat', onClick: () => navigate('home', { kind: 'chat', list: true, q: sel.q }) }, `LLM 에서 ${llms()}개 보기`) : null)
        )
      );
      return;
    }
    const have = haveRels();
    const table = h('div', { class: 'rt k-' + kind });
    listBox.appendChild(table);
    table.appendChild(
      tableHead([
        ...(isAudio ? [] : [['순위', '사람 평가 점수로 매깁니다']]),
        ['모델'],
        isAudio ? ['한국어', '한국어로 쓸 수 있는가'] : ['평가 점수', scoreBasis().tip],
        ['내 PC에서', store.hw ? hwSummary(hwOne()) + ' 기준으로, 파일 크기를 보고 셈한 어림입니다' : ''],
        ['크기', '지금 받아야 하는 양(이미 받아 둔 딸린 파일은 뺍니다)'],
      ])
    );
    const add = (row, task = '') => {
      const { it, v } = row;
      const lic = LICENSE[it.license];
      table.appendChild(
        tableRow({
          key: it.id + (task ? ':' + task : ''),
          cls: ['media-rec', row.installed ? 'installed' : '', row.rank && row.rank <= 3 ? 'top' : '', row.fit === 'no' || it.unavailable ? 'unfit' : ''].join(' '),
          attrs: { 'data-item': it.id },
          rank: isAudio ? null : row.rank || 0,
          rankTitle: row.rank ? 'LMArena 점수로 매긴 순위(이 목록 안에서)' : it.score ? '이 모델의 점수는 ' + MF.BOARD_LABEL[it.score.board] + ' 판의 것이라 여기 순위에는 넣지 않았습니다. 위의 [' + MF.BOARD_LABEL[it.score.board] + ']를 누르면 그 판의 순위로 봅니다' : '점수가 없어 순위를 매기지 않았습니다',
          name: it.name,
          title: it.about || '',
          sub: [it.maker, it.sound ? '소리 포함' : '', lic && MF.licenseClass(it.license) === 'nc' ? '연구용 라이선스' : '', lic && /지역 제한/.test(lic[0]) ? '지역 제한 라이선스' : ''],
          cells: [
            isAudio ? koreanCell(it, task) : scoreCell(it),
            it.unavailable ? pcCell('', '') : pcCell(row.fit, row.fit ? (isAudio ? AUDIO_FIT_TIP[row.fit] : MEDIA_FIT[row.fit]) + ' (파일 크기로 셈한 어림입니다)' : ''),
            h('div', { class: 'rt-size media-size', title: row.partsHave ? `딸린 파일 ${row.partsHave}개는 이미 있음` : it.parts.length ? `딸린 파일 ${it.parts.length}개 포함` : null }, v ? fmtBytes(row.download) : ''),
          ],
          action: actionsOf(row, { inTable: true, task }),
          detail: () => detailOf(row, have),
          opened,
        })
      );
    };
    if (isAudio) {
      // 하는 일별로 묶는다. 두 가지 일을 하는 모델은 양쪽에 나온다
      for (const [task] of MF.TASKS.audio) {
        const mine = list.filter((r) => (r.it.tasks || []).includes(task));
        if (!mine.length) continue;
        const [title, about, name] = AUDIO_ABOUT[task];
        table.appendChild(tableGroup(title, about, { name, id: task }));
        for (const r of mine) add(r, task);
      }
      return;
    }
    list.forEach((row, i) => {
      if (!row.rank && (i === 0 || list[i - 1].rank)) table.appendChild(tableGroup('평가 점수가 없는 모델', '순위 없이 적은 것입니다. 나쁘다는 뜻은 아닙니다.', { name: 'info', id: 'none' }));
      add(row);
    });
  }

  const pullsKey = () => [...M.pulls.keys()].sort().join('|') + '#' + [...M.pullErrors.keys()].sort().join('|');
  function onPulls() {
    const key = pullsKey();
    if (key !== pullKey) {
      pullKey = key;
      renderControls();
      renderList();
      return;
    }
    for (const [id, st] of M.pulls) {
      const set = progressEls.get(id);
      if (set) for (const update of set) update(st);
    }
  }

  const unsub = store.subscribe((what) => {
    if (what === 'media:engines') {
      renderStatus();
      renderBanner();
    } else if (what === 'hw') {
      renderStatus();
      renderControls();
      renderList();
    } else if (what === 'media:models') {
      renderControls();
      renderList();
    } else if (what === 'media:pulls') onPulls();
    else if (what === 'media:catalog') {
      renderListHead();
      renderControls();
      renderList();
    } else if (what === 'media:catalogStatus') renderListHead();
  });

  renderStatus();
  renderBanner();
  if (toList) requestAnimationFrame(() => listHead.scrollIntoView({ block: 'start' }));
  renderListHead();
  renderControls();
  pullKey = pullsKey();
  renderList();
  refreshMediaStatus();
  refreshMediaModels();
  const tick = setInterval(renderListHead, 60000);

  return () => {
    unsub();
    clearInterval(tick);
    clearTimeout(searchTimer);
    document.removeEventListener('keydown', onFindKey);
  };
}

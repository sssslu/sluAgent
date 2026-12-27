import { api, h, clear, patch, icon, fmtBytes, fmtCount, fmtCtx, timeAgo, toast, confirmDialog, modal, normName } from './util.js';
import { store, navigate, refreshInstalled, installModel, cancelInstall, installEngine, dismissPullError, leftoverNote } from './app.js';
import { openAppSettings, openImportDialog } from './appsettings.js';
import { vramGB, ramGB, gpuShort, hwSummary } from './hw.js';
import { kindTabs } from './kinds.js';
import { engineProgressBanner } from './studio-common.js';

const Fit = window.Fit; // shared/fit.js — 메인 프로세스와 같은 계산
const Facets = window.Facets; // shared/facets.js — 순위표 필터의 규칙
const GiB = 1024 ** 3;

// 고른 양자화 파일이 메모리에 어떻게 들어가는지(shared/fit.js 의 fitOf 결과)
const FIT = {
  gpu: { label: 'GPU에 전부 올라감', cls: 'good', tip: '모델 전체가 VRAM에 들어가고 긴 컨텍스트를 쓸 여유도 있습니다.' },
  tight: { label: 'GPU에 올라감 · 빠듯', cls: 'warn', tip: 'VRAM에 들어가지만 여유가 적습니다. 긴 컨텍스트나 다른 GPU 작업과 함께 쓰면 일부가 CPU로 넘어갈 수 있습니다.' },
  partial: { label: '일부 CPU 사용 · 느림', cls: 'bad', tip: 'VRAM보다 커서 일부가 CPU/RAM에서 돕니다. 돌아가지만 속도가 크게 떨어집니다.' },
  heavy: { label: '대부분 CPU · 매우 느림', cls: 'bad', tip: 'VRAM보다 훨씬 커서 대부분이 CPU/RAM에서 돕니다. 돌아가기는 하지만 답이 아주 느리게 나옵니다.' },
  cpu: { label: 'CPU로 실행', cls: 'good', tip: '그래픽카드 없이 CPU와 RAM으로 돌립니다. 이 정도 크기는 CPU만으로도 쓸 만한 속도가 나옵니다.' },
  cpuslow: { label: 'CPU로 실행 · 매우 느림', cls: 'bad', tip: '그래픽카드 없이 돌리기에는 큰 모델입니다. 돌아가기는 하지만 답이 아주 느리게 나옵니다.' },
  // Strata 엔진으로 돌리는 큰 모델(shared/fit.js 의 fitStrata 결과)
  moe: { label: '그래픽카드 + RAM', cls: 'good', tip: 'VRAM보다 훨씬 큰 모델을 Strata 엔진이 그래픽카드와 RAM에 나눠 올려 돌립니다. 돌리는 동안 RAM을 많이 쓰므로, 다른 프로그램을 많이 켜 두면 느려집니다.' },
  ssd: { label: 'SSD까지 사용 · 느림', cls: 'bad', tip: 'Strata 엔진이 그래픽카드와 RAM을 채우고도 모자라 일부를 SSD에서 읽습니다. 돌아가지만 답이 느리게 나옵니다.' },
  no: { label: '못 돌림 · 메모리 부족', cls: 'no', tip: '' },
};
// 성능 점수의 근거(recommend.js 의 scoreParts.basis)
const BASIS = {
  arena: 'LMArena 종합 점수를 0~100으로 환산',
  estimated: '같은 계열 모델의 LMArena 점수에서 크기 차이를 반영해 추정',
  inherited: '원본 모델의 LMArena 점수를 빌려 와 조금 깎음',
  none: '평가 기록이 없어 모델 크기와 나온 시기로 낮춰 잡음',
};
const CAPS = { tools: '도구 호출', vision: '이미지', thinking: '추론', audio: '오디오', video: '비디오' };
// 이 PC 의 사양을 아직 모를 때(앱을 켠 직후 1~2초): 크기 제한 없이 고른다
const NO_LIMIT = { mode: 'gpu', vramBytes: 4096 * GiB, ramBytes: 4096 * GiB };
const isStrata = (it) => it.source === 'strata'; // Strata 엔진이 맡는 모델(main/strata)
const pullNameOf = (it, quant) => (isStrata(it) ? `strata/${it.name}:${quant}` : `hf.co/${it.repo}:${quant}`);
// 필터 묶음 이름 옆에 붙는 설명의 끝말(묶음 안에서 겹치는 방식)
const KIND_HINT = { any: '여러 개를 고르면 그 가운데 하나라도 맞는 모델을 봅니다.', all: '여러 개를 고르면 모두 갖춘 모델만 봅니다.', one: '하나만 고릅니다. 다시 누르면 풀립니다.' };

// 순위표 종류: 전체 / 검열 해제 개조판
const LISTS = [
  ['rec', '전체 순위'],
  ['unc', '미검열 모델'],
];

// 이름 검색어. 앱이 켜져 있는 동안만 기억한다 — 모델에 들어갔다 나와도 남아 있고, 앱을 다시 켜면 빈 칸이다.
let lastQuery = '';
const SEARCH_DELAY = 120; // 글자를 치는 동안 목록을 다시 그리기까지 기다리는 시간(ms)

// sel: 고른 필터 조건과 이름 검색어(shared/facets.js 의 모양), open: 필터 판을 펴 두었는가
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem('homePrefs') || '{}') || {};
    return { list: p.list === 'unc' ? 'unc' : 'rec', sel: { ...Facets.fromPrefs(p), q: lastQuery }, open: p.filterOpen !== false };
  } catch {
    return { list: 'rec', sel: { ...Facets.empty(), q: lastQuery }, open: true };
  }
}

export function mountHome(root) {
  const prefs = loadPrefs();
  const savePrefs = () => localStorage.setItem('homePrefs', JSON.stringify({ list: prefs.list, facets: { ...prefs.sel, q: '' }, filterOpen: prefs.open }));

  const statusBox = h('div', { class: 'status-chips' });
  const banner = h('div');
  const installedBox = h('div');
  const recHead = h('div'); // 제목 줄과 갱신 상태(갱신 중에 자주 바뀐다: 한 번 만들어 두고 글자만 바꾼다)
  const recControls = h('div'); // 목록 고르기와 필터
  const recList = h('div', { class: 'rec-list' });
  const progressEls = new Map(); // pull 진행 표시 DOM (이름별 여러 개)
  let pullKey = '';
  let importable = []; // 이 PC 의 Ollama 저장소에 있고 아직 가져오지 않은 모델
  const settingsBtn = h('button', { class: 'icon-btn', title: '앱 설정 (엔진 · 모델 가져오기)', onClick: () => openAppSettings() }, icon('settings', 17));

  const view = h(
    'div',
    { class: 'home' },
    h(
      'header',
      { class: 'topbar' },
      h('div', { class: 'brand' }, h('div', { class: 'logo' }, 'sA'), h('div', null, h('div', { class: 'brand-name' }, 'sluAgent'), h('div', { class: 'brand-sub' }, '로컬 AI 모델 런처'))),
      kindTabs('chat'),
      h('div', { class: 'topbar-right' }, statusBox, settingsBtn)
    ),
    h('main', { class: 'home-main' }, banner, h('section', { class: 'sec' }, installedBox), h('section', { class: 'sec' }, recHead, recControls, recList))
  );
  root.appendChild(view);

  // ---------- 상단 상태 ----------
  const hasStrata = () => store.installed.some((m) => m.name.startsWith('strata/'));
  function renderStatus() {
    clear(statusBox);
    const b = store.backend;
    // 엔진 파일이 있는지가 상태다(모델을 쓸 때만 엔진 프로세스가 뜬다)
    const e = b.engine || {};
    const p = store.engineProgress || (e.state === 'installing' ? e : null);
    const big = hasStrata(); // llama.cpp 가 없어도 쓸 수 있는 모델이 있다
    const cls = !b.checked || p ? 'idle' : b.canChat ? 'good' : big ? 'idle' : 'bad';
    const text = !b.checked ? '엔진 확인 중…' : p ? (p.phase === 'waiting' ? '새 엔진으로 바꾸기를 기다리는 중' : `엔진 내려받는 중 ${Math.round(p.percent || 0)}%`) : b.canChat ? `엔진 · llama.cpp ${e.build || ''}` : e.state === 'error' ? '엔진 설치 실패' : big ? '엔진 · Strata' : '엔진 설치 필요';
    statusBox.appendChild(h('div', { class: 'chip status ' + cls }, h('span', { class: 'dot' }), text));
    // 모델을 올리는 곳: 그래픽카드가 있으면 그것, 없으면 CPU 와 RAM
    const hw = store.hw;
    if (hw) {
      const text = hw.accel ? `${gpuShort(hw.accel.name)} · ${vramGB(hw.accel.vramBytes)}GB` : `CPU로 실행 · RAM ${ramGB(hw.ramBytes)}GB`;
      statusBox.appendChild(h('div', { class: 'chip', title: '모델을 올리는 장치입니다. 앱 설정에서 엔진 종류를 바꿀 수 있습니다.' }, icon('cpu', 14), text));
    }
  }

  // 엔진 파일 설치 안내·진행, 그리고 Ollama 를 쓰던 PC 라면 모델 가져오기 제안
  function renderBanner() {
    const b = store.backend;
    const e = b.engine || {};
    const p = store.engineProgress || (e.state === 'installing' ? e : null);
    if (b.checked && p) return void patch(banner, engineProgressBanner(p, () => api.engine.cancel()));
    clear(banner);
    if (!b.checked) return;
    if (!b.canChat) {
      const other = hasStrata() && e.state !== 'error'; // 이미 쓸 수 있는 모델이 있다
      banner.appendChild(
        h(
          'div',
          { class: 'banner ' + (e.state === 'error' ? 'bad' : other ? 'info' : 'warn') },
          h(
            'div',
            null,
            h('strong', null, e.state === 'error' ? '엔진 설치에 실패했습니다. ' : other ? 'Strata 표시가 없는 모델을 쓰려면 엔진이 하나 더 필요합니다. ' : '모델을 실행할 엔진이 아직 없습니다. '),
            e.state === 'error' ? String(e.error || '') + ' ' : '',
            `llama.cpp 엔진(${e.label || ''}, 약 ${fmtBytes(e.downloadBytes || 0, 0)})을 한 번 내려받으면 됩니다. 받다가 끊겨도 이어서 받습니다.`
          ),
          h('button', { class: 'btn primary', onClick: installEngine }, icon('download', 14), e.state === 'error' ? '다시 시도' : '엔진 내려받기')
        )
      );
      return;
    }
    // GPU 용 엔진을 깔았는데 엔진이 그래픽카드를 찾지 못한 경우(오래된 드라이버 등): 조용히 CPU 로만 돌게 두지 않고 알린다
    if (e.gpuMissing) {
      banner.appendChild(
        h(
          'div',
          { class: 'banner warn' },
          h('div', null, h('strong', null, '엔진이 그래픽카드를 찾지 못했습니다. '), '지금은 CPU로만 돌아가 느립니다. 그래픽 드라이버를 최신 버전으로 올리거나, 앱 설정에서 엔진 종류를 바꿔 보세요.'),
          h('button', { class: 'btn', onClick: () => openAppSettings() }, '앱 설정')
        )
      );
    }
    if (importable.length && localStorage.getItem('importHintDismissed') !== '1') {
      const total = importable.reduce((s, m) => s + (m.size || 0), 0);
      banner.appendChild(
        h(
          'div',
          { class: 'banner info' },
          h('div', null, h('strong', null, `Ollama 에 있는 모델 ${importable.length}개(${fmtBytes(total)})를 가져올 수 있습니다. `), '파일을 복사하지 않고 연결만 하므로 디스크를 더 쓰지 않습니다.'),
          h('button', { class: 'btn primary', onClick: () => openImportDialog() }, '가져오기'),
          h(
            'button',
            {
              class: 'btn ghost',
              onClick: () => {
                localStorage.setItem('importHintDismissed', '1');
                renderBanner();
              },
            },
            '닫기'
          )
        )
      );
    }
  }

  // 달라졌을 때만 다시 그린다(창을 다시 누를 때마다 불리는데, 그때마다 안내 줄의 버튼을 새로 만들면 그 클릭이 먹히지 않는다)
  let importKey = '';
  function refreshImportable() {
    if (localStorage.getItem('importHintDismissed') === '1') return; // 이 목록은 안내 줄에만 쓴다
    api.imports
      .scan()
      .then((list) => {
        const next = list.filter((x) => x.ok && !x.already);
        const key = JSON.stringify(next.map((m) => [m.name, m.size]));
        if (key === importKey) return;
        importKey = key;
        importable = next;
        renderBanner();
      })
      .catch(() => {});
  }

  // 순위표 항목(Hugging Face 의 GGUF 저장소 하나 = 모델 하나, 양자화 파일 여러 개. Strata 로 돌리는 모델도 같은 모양이다)
  function viewItems(list) {
    return (list || []).filter((it) => (it.source === 'hf' || isStrata(it)) && it.repo && Array.isArray(it.variants) && it.variants.length);
  }

  // ---------- 이 PC 에서 돌아가는가 ----------
  const myBudget = () => (store.hw ? store.hw.budget : null);
  // 표시 기준이 되는 메모리: 보통은 이 PC, "VRAM ○GB 이하" 필터('v8' 등)를 고르면 그 크기의 그래픽카드(RAM 은 이 PC 와 같다고 본다)
  function budgetFor(vram) {
    const mine = myBudget();
    const m = /^v(\d+)$/.exec(vram || '');
    if (m) return { mode: 'gpu', vramBytes: Number(m[1]) * GiB, ramBytes: mine ? mine.ramBytes : 16 * GiB, other: Number(m[1]) };
    return mine;
  }
  const viewBudget = () => budgetFor(prefs.sel.vram);

  // 한 줄에 보여 줄 것: 어느 양자화 파일을 받을지와, 그것이 메모리에 어떻게 들어가는지
  function rowOf(it, view = viewBudget()) {
    const big = isStrata(it);
    const mine = big ? Fit.strataBudget(store.hw) : myBudget();
    const other = view && view.other ? view.other : 0; // 다른 크기의 그래픽카드를 기준으로 보는 중이면 그 GB
    if (big && !other) view = mine;
    const fitOf = big ? (v, b) => Fit.fitStrata(v.moe, b) : (v, b) => Fit.fitOf(v.sizeBytes, b);
    const bpwOf = (v) => (it.paramsB > 0 ? Math.round(((v.sizeBytes * 8) / (it.paramsB * 1e9)) * 100) / 100 : 0);
    // 이미 설치했거나 받는 중인 양자화가 있으면 그것을 보여 준다
    const have = it.variants.find((v) => store.isInstalled(pullNameOf(it, v.quant)) || store.pulls.has(pullNameOf(it, v.quant)));
    // VRAM 크기로 거르는 중이면 그 크기에 전부 올라가는 것을 고른다(Strata 는 보통 RAM 까지 쓰는 더 큰 것을 고른다)
    const whole = big && other ? it.variants.filter((x) => Fit.fitStrata(x.moe, view) === 'gpu') : [];
    const v = have ? { ...have, bpw: bpwOf(have), fit: fitOf(have, view || NO_LIMIT) } : (big ? Fit.pickStrata : Fit.pickVariant)(whole.length ? whole : it.variants, it.paramsB, view || NO_LIMIT);
    const pullName = pullNameOf(it, v.quant);
    return {
      it,
      v,
      pullName,
      fit: view ? v.fit : null, // 표시 기준에서의 결과
      fitMine: it.noArch ? 'no' : mine ? fitOf(v, mine) : null, // 이 PC 에서의 결과
      other,
      installed: store.isInstalled(pullName),
    };
  }

  // 이 PC 에서 Strata 를 쓸 수 없는 까닭 { tag, why }. 쓸 수 있거나 아직 모르면 null
  const noStrata = (row) => (isStrata(row.it) && store.hw && store.hw.strata && store.hw.strata.ok === false ? store.hw.strata : null);
  // 이 PC 에서 못 돌릴 모델을 받으려 하면 한 번 묻는다(수십 GB 를 받고 나서야 알게 되지 않게)
  async function installRow(row) {
    if (noStrata(row)) return void toast(noStrata(row).why, 'error', 8000);
    if (row.it.noArch) {
      const ok = await confirmDialog({
        title: '지금 엔진으로는 돌리지 못합니다',
        message: h(
          'div',
          null,
          h('p', null, h('code', null, row.it.name), ' 은(는) 지금 깔린 엔진보다 나중에 나온 구조의 모델입니다. 받아도 올라가지 않습니다.'),
          h('p', { class: 'muted' }, '앱 설정의 "엔진 업데이트"에서 엔진을 새 버전으로 올리면 될 수 있습니다.')
        ),
        confirmLabel: '그래도 받기',
      });
      if (!ok) return;
    } else if (row.fitMine === 'no') {
      const ok = await confirmDialog({
        title: '이 PC에서는 돌리기 어렵습니다',
        message: h(
          'div',
          null,
          h('p', null, h('code', null, `${row.it.name} · ${row.v.quant}`), ` (${fmtBytes(row.v.sizeBytes)}) 은(는) 이 PC의 메모리에 들어가지 않을 것으로 보입니다.`),
          h('p', { class: 'muted' }, `${hwSummary(store.hw)}. 받아 둘 수는 있지만 모델을 올리다가 메모리 부족으로 실패할 가능성이 큽니다.`)
        ),
        confirmLabel: '그래도 받기',
      });
      if (!ok) return;
    }
    installModel(row.pullName);
  }

  // ---------- 설치/제거/입장 버튼 ----------
  async function removeModel(name) {
    const m = store.findInstalled(name);
    const ok = await confirmDialog({
      title: '모델 제거',
      message: h(
        'div',
        null,
        h('p', null, h('code', null, m ? m.name : name), m ? ` (${fmtBytes(m.size)})` : '', ' 을(를) 이 컴퓨터에서 삭제합니다.'),
        h('p', { class: 'muted' }, '대화 기록은 지워지지 않으며, 다시 설치하면 이어서 볼 수 있습니다.')
      ),
      confirmLabel: '제거',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.models.remove(m ? m.name : name);
      toast('제거했습니다', 'ok');
    } catch (e) {
      toast('제거 실패: ' + e.message, 'error', 6000);
    }
    refreshInstalled();
  }

  function progressNode(name) {
    const bar = h('div', { class: 'bar-fill' });
    const label = h('span', { class: 'pull-text' });
    const node = h(
      'div',
      { class: 'pull' },
      h('div', { class: 'pull-row' }, label, h('button', { class: 'icon-btn', title: '설치 취소', onClick: () => cancelInstall(name) }, icon('close', 14))),
      h('div', { class: 'bar' }, bar)
    );
    const update = (st) => {
      const pct = Math.max(0, Math.min(100, st.percent || 0));
      bar.style.width = pct + '%';
      // 단계(phase)는 백엔드가 알려 준다: prepare → download(끊겨서 기다리면 offline) → verify → finalize
      let text;
      if (st.phase === 'verify') text = '무결성 확인 중…';
      else if (st.phase === 'extract') text = 'Strata 엔진 압축 푸는 중…';
      else if (st.phase === 'check') text = 'Strata 엔진 확인 중…';
      else if (st.phase === 'offline') text = `연결이 끊겨 기다리는 중… ${pct.toFixed(0)}%`;
      else if (st.phase === 'finalize') text = '마무리 중…';
      else if (st.total > 0 && pct < 100) text = `${pct.toFixed(pct < 10 ? 1 : 0)}% · ${fmtBytes(st.completed)} / ${fmtBytes(st.total)}`;
      else if (st.total > 0) text = '마무리 중…';
      else text = '준비 중…';
      label.textContent = text;
    };
    update(store.pulls.get(name) || {});
    if (!progressEls.has(name)) progressEls.set(name, new Set());
    progressEls.get(name).add(update);
    return node;
  }

  //   row: 순위표의 줄(이 PC 에서 못 돌리는 모델이면 받기 전에 묻는다)
  function actions(pullName, { compact = false, row = null } = {}) {
    if (store.pulls.has(pullName)) return progressNode(pullName);
    if (store.isInstalled(pullName)) {
      const m = store.findInstalled(pullName);
      return h(
        'div',
        { class: 'actions' },
        h('button', { class: 'btn primary', onClick: () => navigate('workspace', { model: m.name }) }, '들어가기', icon('enter', 14)),
        h('button', { class: 'btn ghost danger-text', title: '컴퓨터에서 제거', onClick: () => removeModel(m.name) }, icon('trash', 14), compact ? null : '제거')
      );
    }
    // 지난 설치가 실패했으면 순위표의 그 줄에도 표시한다(이유는 마우스를 올리면, 그리고 "내 모델"의 알림에 나온다)
    const err = row ? store.pullErrors.get(pullName) : null;
    return h(
      'div',
      { class: 'actions' },
      err ? h('span', { class: 'pull-failed', title: err }, '설치 실패') : null,
      h('button', { class: 'btn', disabled: !store.backend.ready, title: store.backend.ready ? '' : '아직 준비 중입니다', onClick: () => (row ? installRow(row) : installModel(pullName)) }, icon('download', 14), '설치')
    );
  }

  // ---------- 내 모델 ----------
  function renderInstalled() {
    clear(installedBox);
    const list = store.installed;
    const total = list.reduce((s, m) => s + (m.size || 0), 0);
    installedBox.appendChild(
      h(
        'div',
        { class: 'sec-head' },
        h('h2', null, '내 모델'),
        h('span', { class: 'sec-sub' }, store.installedLoaded ? `${list.length}개 설치됨${list.length ? ' · 디스크 ' + fmtBytes(total) : ''}` : '')
      )
    );
    // 설치 중인데 아직 목록에 없는 모델
    const pulling = [...store.pulls.keys()].filter((n) => !store.isInstalled(n));
    // 설치하다 실패한 모델(다시 설치하거나 알림을 닫을 때까지 이유를 보여 준다)
    const failed = [...store.pullErrors.keys()].filter((n) => !store.isInstalled(n) && !store.pulls.has(n));
    if (!list.length && !pulling.length && !failed.length) {
      installedBox.appendChild(
        h(
          'div',
          { class: 'empty' },
          store.installedLoaded
            ? '아직 설치된 모델이 없습니다. 아래 순위표에서 [설치]를 눌러 시작하세요.'
            : '불러오는 중…'
        )
      );
      return;
    }
    // 설치한 파일이 순위표의 어느 모델인지(어느 양자화든 같은 모델이다)
    const rankOf = new Map();
    for (const it of viewItems(store.recs?.items)) for (const v of it.variants) rankOf.set(normName(pullNameOf(it, v.quant)), it.rank);
    const grid = h('div', { class: 'model-grid' });
    for (const name of pulling) {
      grid.appendChild(h('div', { class: 'model-card pulling' }, h('div', { class: 'mc-name', title: name }, name), h('div', { class: 'mc-meta' }, '설치 중'), progressNode(name)));
    }
    for (const name of failed) {
      grid.appendChild(
        h(
          'div',
          { class: 'model-card failed' },
          h('div', { class: 'mc-top' }, h('div', { class: 'mc-name', title: name }, name), h('button', { class: 'icon-btn', title: '이 알림 닫기', onClick: () => dismissPullError(name) }, icon('close', 14))),
          h('div', { class: 'mc-meta bad' }, '설치 실패'),
          h('div', { class: 'mc-error' }, store.pullErrors.get(name)),
          leftoverNote('models', name),
          actions(name)
        )
      );
    }
    for (const m of list) {
      const sc = store.sessionCounts[m.name];
      const rank = rankOf.get(normName(m.name));
      const meta = [m.parameterSize, m.quantization, fmtBytes(m.size)].filter(Boolean).join(' · ');
      grid.appendChild(
        h(
          'div',
          { class: 'model-card' },
          h(
            'div',
            { class: 'mc-top' },
            h('div', { class: 'mc-name', title: m.name }, m.name),
            m.missing ? h('span', { class: 'tag bad', title: '모델 파일이 있던 자리에 없습니다' }, '파일 없음') : rank ? h('span', { class: 'tag accent', title: '지금 순위표에서의 순위' }, `순위 #${rank}`) : null
          ),
          h('div', { class: 'mc-meta' }, meta),
          // 다른 곳의 파일을 가리키기만 하던 모델(다른 드라이브의 Ollama 폴더에서 가져온 것)은 그 파일을 지우면 이렇게 된다
          m.missing ? h('div', { class: 'mc-error' }, '모델 파일을 찾을 수 없습니다. 가져온 원래 파일(Ollama 모델 폴더 등)을 지웠거나 옮긴 경우입니다. 제거한 뒤 다시 설치하세요.') : null,
          h('div', { class: 'mc-sub', 'data-count': sc ? String(sc.count) : null, 'data-at': sc ? String(sc.updatedAt) : null }, sc ? `대화 ${sc.count}개 · 최근 ${timeAgo(sc.updatedAt)}` : '대화 없음'),
          actions(m.name)
        )
      );
    }
    installedBox.appendChild(grid);
  }

  // ---------- 모델 순위 ----------
  // 순서는 언제나 성능 순위 그대로다(메인 프로세스가 매긴 rank). 화면에서는 조건으로 거르기만 한다.
  // 지금 보는 목록과, 그 목록에 쓸 필터 묶음. rowsFor(vram): 그 크기의 그래픽카드 기준으로 만든 줄('' = 이 PC)
  function facetState() {
    const items = viewItems(prefs.list === 'unc' ? store.recs?.uncensored : store.recs?.items);
    const { groups, ctx } = Facets.build(items);
    const made = new Map();
    const rowsFor = (vram) => {
      const key = vram || '';
      if (!made.has(key)) made.set(key, items.map((it) => rowOf(it, budgetFor(key))));
      return made.get(key);
    };
    // 지금 목록에 없는 선택지(다른 목록에서 고른 "만든 곳" 등)는 버린다 — 보이지 않는 조건이 목록을 가리지 않게
    if (items.length) prefs.sel = Facets.clean(prefs.sel, groups);
    return { items, groups, ctx, rowsFor };
  }

  function filteredRows(fs = facetState()) {
    return fs.rowsFor(prefs.sel.vram).filter((r) => Facets.passes(r, prefs.sel, fs.ctx));
  }

  function showScoreInfo() {
    const r = store.recs || {};
    modal({
      title: '순위는 이렇게 정해집니다',
      width: 580,
      body: h(
        'div',
        { class: 'info-body' },
        h('p', null, '두 곳의 공개 데이터를 6시간마다(그리고 새로고침을 누를 때) 다시 받아와 계산합니다. ', h('strong', null, '순위는 PC 사양과 무관합니다'), ' — 어느 PC에서 보든 같은 순위입니다.'),
        h(
          'ul',
          null,
          h('li', null, h('strong', null, 'Hugging Face GGUF'), ' — 인기·트렌딩 상위 모델과 잘 알려진 양자화 제공자의 모델. 파일 하나로 받을 수 있는 것만 싣습니다(파일 하나는 약 50GB까지라, 그보다 큰 모델은 빠집니다)'),
          h('li', null, h('strong', null, 'LMArena 리더보드'), ` — 사람 평가 기반 점수(종합·코딩·한국어)${r.arenaDate ? ', 기준일 ' + r.arenaDate : ''}`)
        ),
        h('p', null, h('strong', null, '순위는 성능 점수 하나로만 매깁니다.'), ' 인기나 최근 갱신 여부, 내 PC에서 돌아가는지는 순위에 들어가지 않습니다. 그래서 위쪽에는 크고 좋은 모델이 오고, 내 PC로 돌릴 수 있는 모델은 한참 아래에 있을 수 있습니다.'),
        h(
          'ul',
          null,
          h('li', null, h('strong', null, 'LMArena 실측'), ' — 그 모델이 직접 평가받은 종합 점수를 0~100으로 환산(1100점 = 0, 공개 모델 1위 = 100)'),
          h('li', null, h('strong', null, '추정'), ' — 같은 계열의 다른 크기 모델이 받은 점수에서 크기 차이를 반영해 추정하고 조금 깎음(≈ 표시)'),
          h('li', null, h('strong', null, '평가 없음'), ' — 모델 크기와 나온 시기로 낮춰 잡음. 클수록, 새것일수록 높지만 평가받은 같은 급 모델보다는 아래에 둡니다(최고 63점)')
        ),
        h('p', null, h('strong', null, '골라 보기'), '는 순위표 위의 이름 검색과 필터로 합니다. 조건을 여러 개 겹쳐 고를 수 있고, 걸러서 보더라도 순위 번호는 전체 순위 그대로입니다.'),
        h('p', null, h('strong', null, '이 PC에서 돌아가는지'), '는 순위와 따로, 파일 크기를 이 PC의 VRAM·RAM과 비교해 표시합니다.'),
        h(
          'ul',
          null,
          h('li', null, '모델마다 양자화 파일이 여러 개 있습니다. 메모리에 들어가는 것 가운데 품질 손실이 가장 적은 파일을 골라 보여 줍니다(양자화 표기에 마우스를 올리면 전부 보입니다)'),
          h('li', null, '가장 작은 쓸 만한 파일도 VRAM과 RAM을 합친 것보다 크면 "못 돌림"으로 표시합니다'),
          h('li', null, h('strong', null, 'Strata'), ' 표시가 있는 모델은 다른 엔진(Strata)으로 돌립니다. 그때그때 일부만 쓰는 큰 모델을 그래픽카드 · RAM · SSD에 나눠 두는 엔진이라, VRAM보다 훨씬 큰 모델도 돌아갑니다. 엔진은 그 모델을 처음 설치할 때 함께 받습니다(NVIDIA 그래픽카드 필요)'),
          h('li', null, '기준은 16GB 그래픽카드 한 대에서 실제로 잰 값을 다른 크기에 맞춰 늘이고 줄인 추정입니다. 경계 근처에서는 실제와 다를 수 있습니다')
        ),
        h('p', null, h('strong', null, '미검열 모델'), ' 탭은 거부 응답을 제거한 개조판(abliterated·uncensored·heretic)만 모읍니다. 개조판은 따로 평가받지 않으므로 원본 모델의 점수를 빌려 와 조금 깎아서 씁니다(≈ 원본 기준). 개조 과정에서 원본보다 품질이 떨어질 수 있습니다.'),
        h('p', { class: 'muted' }, '아주 새로운 구조의 모델은 지금 엔진 버전에서 올라가지 않을 수 있습니다. 그럴 땐 앱 설정에서 엔진 업데이트를 확인해 보세요.')
      ),
      actions: [{ label: '닫기', value: true, kind: 'primary' }],
    });
  }

  // 필터 영역에서 초점을 둘 수 있는 것마다 이름(data-fkey)을 붙여 둔다. 다시 그린 뒤 같은 이름을 찾아 초점을 돌려준다
  // (키보드로 고르는 도중이나, 다른 창에 갔다 와서 목록이 새로 그려질 때 초점이 달아나지 않게).
  const focusedKey = () => {
    const a = document.activeElement;
    return a && recControls.contains(a) ? a.dataset.fkey || '' : '';
  };
  function focusKey(key) {
    if (!key) return false;
    const el = [...recControls.querySelectorAll('[data-fkey]')].find((b) => b.dataset.fkey === key);
    if (el) el.focus();
    return !!el;
  }

  // 고른 조건이 바뀌었을 때: 저장하고 필터와 목록을 다시 그린다. keys: 그린 뒤 초점을 둘 곳(앞에서부터 있는 것)
  function applySel(next, ...keys) {
    clearTimeout(searchTimer);
    searchTimer = 0;
    prefs.sel = next;
    savePrefs();
    renderRecControls();
    renderRecList();
    keys.some(focusKey);
  }

  // 목록 바꾸기(전체 순위 ↔ 미검열 모델). 고른 조건과 검색어는 그대로 둔다.
  function switchList(key) {
    if (prefs.list === key) return;
    prefs.list = key;
    savePrefs();
    renderRecControls();
    renderRecList();
  }

  // ---------- 이름으로 찾기 ----------
  // 입력 칸은 한 번 만들어 그 자리에 둔다. 조건이 바뀔 때마다 필터 영역을 다시 그리는데, 그때 칸까지 새로 만들면
  // 치는 도중에 초점과 한글 조합이 끊긴다.
  let searchTimer = 0;
  const hasQuery = () => Facets.queryWords(prefs.sel.q).length > 0;
  // 검색어를 바꾼다(지우기 단추 · Esc · 요약의 꼬리표)
  const setQuery = (text, ...keys) => applySel({ ...prefs.sel, q: text }, ...keys);
  const redrawForQuery = () => {
    clearTimeout(searchTimer);
    searchTimer = 0;
    renderRecControls();
    renderRecList();
  };
  const nameInput = h('input', {
    class: 'rec-search-input',
    type: 'text',
    placeholder: '이름으로 찾기',
    'aria-label': '모델 이름으로 찾기',
    'data-fkey': 'q',
    maxlength: Facets.Q_MAX,
    spellcheck: 'false',
    autocomplete: 'off',
    value: prefs.sel.q,
    onInput: () => {
      // 검색어는 곧바로 반영하고(그 사이에 다른 일로 화면이 다시 그려져도 친 글자가 지워지지 않게) 그리기만 조금 미룬다
      prefs.sel = { ...prefs.sel, q: nameInput.value };
      syncSearchBox();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(redrawForQuery, SEARCH_DELAY);
    },
    onKeydown: (e) => {
      if (e.isComposing) return; // 한글을 조합하는 중의 Enter·Esc 는 입력기가 쓴다
      if (e.key === 'Enter') {
        if (searchTimer) redrawForQuery();
      } else if (e.key === 'Escape' && nameInput.value) {
        e.preventDefault();
        setQuery('', 'q');
      }
    },
  });
  const nameClear = h('button', { class: 'rec-search-clear', type: 'button', title: '검색어 지우기', 'aria-label': '검색어 지우기', hidden: true, onClick: () => setQuery('', 'q') }, icon('close', 12));
  const nameBox = h(
    'label',
    { class: 'rec-search', title: '모델 이름 · 올린 곳 · 만든 곳으로 찾습니다. 띄어 쓰면 그 낱말이 모두 들어 있는 모델만 봅니다. (Ctrl+F)' },
    icon('search', 14),
    nameInput,
    nameClear
  );
  // 칸의 글자와 지우기 단추를 지금 검색어에 맞춘다(모두 풀기처럼 칸 밖에서 검색어가 바뀌는 경우가 있다)
  function syncSearchBox() {
    lastQuery = prefs.sel.q;
    if (nameInput.value !== prefs.sel.q) nameInput.value = prefs.sel.q;
    nameClear.hidden = !prefs.sel.q;
    nameBox.classList.toggle('on', hasQuery());
  }
  // Ctrl+F: 검색 칸으로 간다(확인 창이 떠 있을 때는 그 창이 키를 받는다)
  const onFindKey = (e) => {
    if (e.code !== 'KeyF' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || document.querySelector('.overlay')) return;
    e.preventDefault();
    nameInput.focus();
    nameInput.select();
  };
  document.addEventListener('keydown', onFindKey);

  // 제목 줄과 갱신 상태. 한 번 만들어 두고 글자만 바꾼다 — 순위를 갱신하는 동안 진행 문구가 자주 바뀌는데,
  // 그때마다 버튼을 새로 만들면 누르는 도중의 클릭이 먹히지 않는다.
  const recSub = h('span', { class: 'sec-sub' });
  const recLoadingText = h('span');
  const recLoading = h('span', { class: 'loading-text', hidden: true }, h('span', { class: 'spinner' }), recLoadingText);
  const recRefreshBtn = h(
    'button',
    { class: 'btn ghost', onClick: () => api.recs.refresh().catch((e) => toast('갱신 실패: ' + e.message, 'error', 6000)) },
    icon('refresh', 14),
    '새로고침'
  );
  const recNote = h('div');
  recHead.append(
    h(
      'div',
      { class: 'sec-head' },
      h('h2', null, '모델 순위'),
      recSub,
      h('button', { class: 'icon-btn', title: '순위 산정 방식', onClick: showScoreInfo }, icon('info', 16)),
      h('div', { class: 'spacer' }),
      recLoading,
      recRefreshBtn
    ),
    recNote
  );
  let recNoteText = null;
  function renderRecHead() {
    const r = store.recs;
    const st = store.recsStatus;
    const sub = ['성능 점수가 높은 순'];
    if (r) sub.push(r.seed ? '기본 목록' : `${timeAgo(r.updatedAt)} 갱신`);
    recSub.textContent = sub.join(' · ');
    recLoading.hidden = !st.loading;
    recLoadingText.textContent = st.message || '갱신 중…';
    recRefreshBtn.disabled = !!st.loading;
    const failed =
      r && r.sources
        ? Object.entries(r.sources)
            .filter(([, v]) => !v.ok)
            .map(([k, v]) => (({ hf: 'Hugging Face', arena: 'LMArena', uncensored: '미검열 목록' })[k] || k) + (v.usedPrevious ? (k === 'arena' ? '(지난번 점수 사용)' : '(지난번 목록 사용)') : ''))
        : [];
    const note = st.error && st.auto && r
      ? ['warn', `순위를 아직 새로 받지 못했습니다(${st.error}). 잠시 뒤 저절로 다시 받습니다 — 지금 보이는 것은 지난번 순위입니다.`]
      : st.error
      ? ['bad', '순위를 갱신하지 못했습니다: ' + st.error + (r ? ' (이전 목록을 표시합니다)' : '')]
      : failed.length
      ? ['warn', '일부 소스를 불러오지 못했습니다: ' + failed.join(', ')]
      : null;
    const text = note ? note.join('|') : '';
    if (text !== recNoteText) {
      recNoteText = text;
      clear(recNote);
      if (note) recNote.appendChild(h('div', { class: 'note ' + note[0] }, note[1]));
    }
  }

  // 목록 고르기(전체 / 미검열) · 이름 검색 · 필터 판. 맨 윗줄의 뼈대는 한 번 만들어 두고 안쪽만 다시 그린다(검색 칸을 그 자리에 두려고).
  const ctlTabs = h('div', { class: 'seg', role: 'tablist' });
  const ctlBasis = h('span', { class: 'rec-basis', hidden: true });
  const ctlToggle = h('span', { class: 'slot' });
  const ctlPanel = h('div'); // 필터 판 · 고른 조건 요약 · 안내 줄
  recControls.append(h('div', { class: 'rec-controls' }, ctlTabs, ctlBasis, h('div', { class: 'rec-tools' }, nameBox, ctlToggle)), ctlPanel);

  // 필터 판은 조건 묶음마다 한 줄이고, 선택지 옆 숫자는 그것을 골랐을 때 보이는 모델 수다(검색한 이름 안에서 센다).
  function renderRecControls() {
    const hadFocus = focusedKey();
    const r = store.recs;
    const hw = store.hw;
    const fs = facetState();
    const view = viewBudget();
    const on = Facets.active(prefs.sel, fs.groups);
    const named = hasQuery();
    syncSearchBox();
    clear(ctlTabs).append(
      ...LISTS.map(([key, label]) =>
        h(
          'button',
          {
            class: 'seg-btn' + (prefs.list === key ? ' on' : ''),
            role: 'tab',
            'aria-selected': prefs.list === key ? 'true' : 'false',
            'data-fkey': 'list:' + key,
            onClick: () => switchList(key),
          },
          label,
          key === 'unc' && r?.uncensored?.length ? h('span', { class: 'seg-count' }, String(r.uncensored.length)) : null
        )
      )
    );
    ctlBasis.hidden = !hw;
    ctlBasis.textContent = !hw ? '' : view && view.other ? `VRAM ${view.other}GB 그래픽카드 기준으로 표시 중` : `${hwSummary(hw)} 기준으로 표시`;
    // 창이 좁아 글자가 줄어들었을 때도 마우스를 올리면 전부 보인다
    ctlBasis.title = `${ctlBasis.textContent} — 모델이 돌아가는지(빠르게 · 느리게 · 못 돌림)를 표시하는 기준입니다. 순위와는 상관없습니다.`;
    clear(ctlToggle).appendChild(
      h(
        'button',
        {
          class: 'btn ghost filter-toggle' + (on.length ? ' on' : ''),
          'aria-expanded': prefs.open ? 'true' : 'false',
          'data-fkey': 'toggle',
          title: prefs.open ? '필터 접기' : '필터 펴기',
          onClick: () => {
            prefs.open = !prefs.open;
            savePrefs();
            renderRecControls();
            focusKey('toggle');
          },
        },
        icon('filter', 14),
        '필터',
        on.length ? h('span', { class: 'seg-count' }, String(on.length)) : null,
        icon(prefs.open ? 'up' : 'down', 14)
      )
    );
    clear(ctlPanel);
    if (prefs.open && fs.items.length) {
      const counts = Facets.counts(prefs.sel, fs.groups, fs.ctx, fs.rowsFor);
      ctlPanel.appendChild(
        h(
          'div',
          { class: 'facets' },
          fs.groups.map((g) => {
            const picked = g.kind === 'one' ? (prefs.sel[g.key] ? [prefs.sel[g.key]] : []) : prefs.sel[g.key];
            const tip = [g.key === 'pc' && hw ? `${hwSummary(hw)} 기준입니다.` : g.tip, KIND_HINT[g.kind]].filter(Boolean).join(' ');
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
                  const key = g.key + ':' + value;
                  return h(
                    'button',
                    {
                      class: 'chip toggle fopt' + (isOn ? ' on' : '') + (!n && !isOn ? ' zero' : ''),
                      'aria-pressed': isOn ? 'true' : 'false',
                      'data-facet': key,
                      'data-fkey': key,
                      title: optTip || null,
                      onClick: () => applySel(Facets.toggle(prefs.sel, g, value), key),
                    },
                    label,
                    h('span', { class: 'fcount' }, String(n))
                  );
                })
              )
            );
          })
        )
      );
    }
    // 고른 조건 요약: 필터 판을 접어 두어도 무엇이 걸려 있는지 보인다. 검색어도 조건 하나로 적는다.
    if (on.length || named) {
      ctlPanel.appendChild(
        h(
          'div',
          { class: 'facet-summary' },
          h('span', { class: 'facet-total' }, h('strong', null, `${filteredRows(fs).length}개`), ` / 전체 ${fs.items.length}개`),
          named
            ? h(
                'button',
                { class: 'chip toggle on fsel', title: '이름 검색 풀기', 'data-fkey': 'sel:q', onClick: () => setQuery('', 'sel:0', 'q') },
                h('span', { class: 'fsel-text' }, `이름 · ${prefs.sel.q.trim()}`),
                icon('close', 12)
              )
            : null,
          // 조건 하나를 풀면 그 자리에 온 다음 조건(없으면 앞의 것, 그것도 없으면 필터 단추)에 초점을 둔다
          on.map((a, i) =>
            h(
              'button',
              {
                class: 'chip toggle on fsel',
                title: '이 조건 풀기',
                'data-fkey': 'sel:' + i,
                onClick: () => applySel(Facets.toggle(prefs.sel, a.group, a.value), 'sel:' + i, 'sel:' + (i - 1), 'sel:q', 'toggle'),
              },
              `${a.group.label} · ${a.label}`,
              icon('close', 12)
            )
          ),
          h('button', { class: 'btn ghost small', 'data-fkey': 'clear', onClick: () => applySel(Facets.empty(), 'toggle') }, '조건 모두 풀기')
        )
      );
    }
    if (view && view.other) {
      ctlPanel.appendChild(
        h('div', { class: 'note info' }, `VRAM ${view.other}GB 그래픽카드에 전부 올라가는 모델만, 그 크기에 맞는 양자화 파일로 보여 줍니다. 이 PC에서 못 돌리는 것은 따로 표시합니다.`)
      );
    }
    if (prefs.list === 'unc') {
      ctlPanel.appendChild(
        h('div', { class: 'note info' }, '거부 응답을 제거한 개조판입니다. 개조판은 따로 평가받지 않아 점수는 원본 모델 기준 추정치이고, 원본보다 품질이 조금 떨어질 수 있습니다.')
      );
    }
    // 초점이 이 영역에 있었으면 같은 자리에 돌려준다(사라진 선택지였다면 필터 단추로)
    if (hadFocus && !focusKey(hadFocus)) focusKey('toggle');
  }

  function arenaNode(it) {
    if (!it.arena) return h('div', { class: 'arena none', title: 'LMArena에 평가 기록이 없어, 모델 크기와 나온 시기로 낮춰 잡은 점수입니다.' }, '평가 없음 · 크기로 추정');
    const a = it.arena;
    const pre = a.estimated ? '≈' : '';
    const extra = [a.coding ? `코딩 ${pre}${a.coding}` : null, a.korean ? `한국어 ${pre}${a.korean}` : null].filter(Boolean).join(' · ');
    return h(
      'div',
      {
        class: 'arena',
        title: a.inherited
          ? `원본 계열 "${a.name}" 의 점수입니다. 이 개조판 자체는 평가받지 않았습니다.`
          : a.estimated
          ? `같은 계열 "${a.name}" 의 점수에서 크기 차이를 반영해 추정한 값입니다.`
          : `LMArena "${a.name}" 평가 점수`,
      },
      h('div', { class: 'arena-main' }, 'LMArena ', h('strong', null, pre + a.overall), a.estimated ? h('span', { class: 'est' }, a.inherited ? '원본 기준' : '추정') : null),
      extra ? h('div', { class: 'arena-sub' }, extra) : null
    );
  }

  // 메모리에 어떻게 들어가는지 알리는 꼬리표들
  function fitTags(row) {
    const out = [];
    const hw = store.hw;
    if (!row.fit) return out; // 아직 이 PC 의 사양을 모른다
    if (row.it.noArch) return [h('span', { class: 'tag no', title: '지금 깔린 엔진보다 나중에 나온 구조라 받아도 올라가지 않습니다. 앱 설정의 "엔진 업데이트"에서 새 버전으로 올리면 될 수 있습니다.' }, '못 돌림 · 엔진이 모르는 구조')];
    const no = !row.other && noStrata(row);
    if (no) return [h('span', { class: 'tag no', title: no.why }, '못 돌림 · ' + no.tag)];
    const smallest = `받을 수 있는 가장 작은 쓸 만한 파일(${row.v.quant}, ${fmtBytes(row.v.sizeBytes)})`;
    if (row.other) {
      const f = FIT[row.fit] || FIT.gpu;
      out.push(h('span', { class: 'tag ' + f.cls, title: `VRAM ${row.other}GB 그래픽카드 기준 — ${f.tip}` }, f.label));
      const why = noStrata(row);
      if (row.fitMine === 'no') out.push(h('span', { class: 'tag no', title: why ? why.why : `이 파일(${row.v.quant}, ${fmtBytes(row.v.sizeBytes)})은 이 PC의 메모리에 들어가지 않습니다 — ${hwSummary(hw)}.` }, '이 PC에서는 못 돌림'));
    } else if (row.fit === 'no') {
      out.push(h('span', { class: 'tag no', title: `${smallest}도 이 PC의 메모리에 들어가지 않습니다 — ${hwSummary(hw)}.` }, FIT.no.label));
    } else {
      const f = FIT[row.fit] || FIT.gpu;
      out.push(h('span', { class: 'tag ' + f.cls, title: f.tip }, f.label));
    }
    if (row.v.keeps && row.v.keeps < 99 && row.fit !== 'no') {
      out.push(h('span', { class: 'tag', title: `메모리에 맞추려고 많이 압축한 파일입니다. 만든 곳에서 잰 성능은 원본의 ${row.v.keeps}%입니다.` }, `원본의 ${Math.round(row.v.keeps)}%`));
    } else if (!row.v.keeps && row.v.bpw > 0 && row.v.bpw < Fit.LOW_BPW && row.fit !== 'no') {
      out.push(h('span', { class: 'tag', title: '메모리에 맞추려고 원본보다 많이 압축한 파일을 골랐습니다. 순위는 원본 모델 기준이므로, 이 파일의 품질은 그보다 눈에 띄게 떨어질 수 있습니다.' }, '낮은 양자화'));
    }
    return out;
  }

  // 목록을 다시 그린다. 조건을 걸어 목록이 짧아지면 화면 전체가 짧아져 스크롤이 위로 튀는데(방금 누른 필터가
  // 눈앞에서 달아난다), 그럴 때는 보던 자리가 유지되도록 목록 아래에 그만큼 빈 자리를 둔다.
  function renderRecList() {
    const scroller = recList.closest('.home-main');
    const top = scroller ? scroller.scrollTop : 0;
    recList.style.minHeight = '';
    drawRecList();
    if (!scroller || top <= 0) return;
    const max = scroller.scrollHeight - scroller.clientHeight;
    if (max < top) recList.style.minHeight = Math.ceil(recList.offsetHeight + top - max) + 'px';
    if (scroller.scrollTop !== top) scroller.scrollTop = top;
  }

  // 보여 줄 모델이 하나도 없을 때의 안내. 이름으로 찾다가 비었으면 왜 없는지와 다음에 할 일을 알려 준다.
  function emptyList(r, fs) {
    if (prefs.list === 'unc' && !(r.uncensored || []).length) return h('div', { class: 'empty' }, '미검열 모델 목록을 아직 받아오지 못했습니다. 위의 새로고침을 눌러 보세요.');
    const filtered = Facets.active(prefs.sel, fs.groups).length > 0;
    if (!hasQuery()) {
      return h(
        'div',
        { class: 'empty' },
        filtered ? '고른 조건을 모두 만족하는 모델이 없습니다. ' : '목록이 비어 있습니다. 위의 새로고침을 눌러 보세요.',
        filtered ? h('button', { class: 'btn small', onClick: () => applySel(Facets.empty()) }, '조건 모두 풀기') : null
      );
    }
    const q = prefs.sel.q.trim();
    const byName = (list) => viewItems(list).filter((it) => Facets.matchesName(it, q)).length;
    const here = fs.items.filter((it) => Facets.matchesName(it, q)).length;
    // 이름은 맞는데 함께 고른 다른 조건에 걸린 경우
    if (here) {
      return h(
        'div',
        { class: 'empty' },
        `검색어 "${q}"에 맞는 모델은 ${here}개 있지만, 함께 고른 조건에는 맞지 않습니다. `,
        h('button', { class: 'btn small', onClick: () => applySel({ ...Facets.empty(), q: prefs.sel.q }, 'q') }, '다른 조건 풀기')
      );
    }
    // 이 목록에는 없다: 다른 목록(전체 순위 ↔ 미검열 모델)에 있으면 그리로 보낸다
    const [otherKey, otherLabel] = LISTS.find(([key]) => key !== prefs.list);
    const there = byName(otherKey === 'unc' ? r.uncensored : r.items);
    return h(
      'div',
      { class: 'empty' },
      h(
        'div',
        { class: 'empty-row' },
        `검색어 "${q}"에 맞는 모델이 이 목록에 없습니다.`,
        there ? h('button', { class: 'btn small primary', onClick: () => switchList(otherKey) }, `${otherLabel}에서 ${there}개 보기`) : null,
        h('button', { class: 'btn small', onClick: () => setQuery('', 'q') }, '검색어 지우기')
      ),
      there ? null : h('div', { class: 'empty-hint' }, '순위표에는 Hugging Face에서 많이 쓰이는 대화 모델(LLM)만 실립니다. 순위에 들지 못한 모델과, 이미지나 영상을 만드는 모델은 여기에 없습니다.')
    );
  }

  function drawRecList() {
    clear(recList);
    for (const set of progressEls.values()) set.clear();
    progressEls.clear();
    // 진행 표시 노드는 내 모델 영역에도 있으므로 그쪽도 다시 그린다
    renderInstalled();
    const r = store.recs;
    if (!r) {
      recList.appendChild(h('div', { class: 'empty' }, h('span', { class: 'spinner' }), ' 순위를 불러오는 중…'));
      return;
    }
    const fs = facetState();
    const rows = filteredRows(fs);
    if (!rows.length) {
      recList.appendChild(emptyList(r, fs));
      return;
    }
    const day = (ts) => new Date(ts).toLocaleDateString('ko-KR');
    rows.forEach((row, i) => {
      const { it, v } = row;
      // 걸러서 보더라도 순위 번호는 전체 순위 그대로 적는다
      const rank = it.rank || i + 1;
      const others = it.variants.map((x) => `${x.quant} ${fmtBytes(x.sizeBytes)}`).join(', ');
      // 나온 때: 이 GGUF 가 처음 올라온 날("출시" 필터와 같은 기준). 그 날짜가 없는 예전 목록에서는 마지막 수정일
      const released = Facets.releasedAt(it);
      const meta = [
        it.paramsB ? h('span', null, `${it.paramsB}B`) : null,
        h('span', { class: 'quant', title: `받을 수 있는 양자화 파일: ${others}` }, v.quant),
        h('span', null, fmtBytes(v.sizeBytes)),
        it.ctx ? h('span', null, `컨텍스트 ${fmtCtx(it.ctx)}`) : null,
        it.downloads ? h('span', { title: 'Hugging Face에서 받아 간 횟수' }, `↓ ${fmtCount(it.downloads)}`) : null,
        it.license ? h('button', { class: 'link', title: `${it.license.name} — 사용 조건 보기`, onClick: () => api.openExternal(it.license.url) }, '라이선스') : null,
        released
          ? h(
              'span',
              { title: it.createdAt ? `Hugging Face에 처음 올라온 날 ${day(it.createdAt)}` + (it.updatedAt ? ` · 마지막 수정 ${day(it.updatedAt)}` : '') : `마지막 수정 ${day(released)}` },
              timeAgo(released) + (it.createdAt ? ' 출시' : ' 수정')
            )
          : null,
      ].filter(Boolean);
      const unfit = row.fit === 'no' || (row.other && row.fitMine === 'no');
      const sp = it.scoreParts || {};
      const partsTip = [`성능 점수 ${it.score.toFixed(1)}점 (100점 만점)`, `근거: ${BASIS[sp.basis] || BASIS.none}`, '순위는 이 점수 하나로만 매깁니다.'].join('\n');
      recList.appendChild(
        h(
          'div',
          { class: 'rec' + (row.installed ? ' installed' : '') + (rank <= 3 ? ' top' : '') + (unfit ? ' unfit' : '') },
          h('div', { class: 'rec-rank' }, String(rank)),
          h(
            'div',
            { class: 'rec-body' },
            h(
              'div',
              { class: 'rec-title' },
              h('button', { class: 'rec-name link', title: row.pullName + ' — 모델 페이지 열기', onClick: () => api.openExternal(it.url) }, it.name),
              it.uncensored ? h('span', { class: 'tag warn', title: it.original ? `원본: ${it.original}` : '검열 해제 개조판' }, '미검열') : null,
              isStrata(it) ? h('span', { class: 'tag', title: '이 모델은 Strata 엔진으로 돌립니다. 이런 모델을 처음 설치할 때 엔진(0.6~0.9GB)을 함께 받습니다.' }, 'Strata') : null,
              fitTags(row),
              row.installed ? h('span', { class: 'tag accent' }, icon('check', 12), '설치됨') : null
            ),
            it.description ? h('div', { class: 'rec-desc' }, it.description) : null,
            h(
              'div',
              { class: 'rec-meta' },
              meta,
              it.capabilities.map((c) => (CAPS[c] ? h('span', { class: 'cap' }, CAPS[c]) : null))
            )
          ),
          h(
            'div',
            { class: 'rec-score', title: partsTip },
            h('div', { class: 'score-num' }, it.score.toFixed(1)),
            h('div', { class: 'score-bar' }, h('div', { class: 'score-fill', style: { width: Math.min(100, it.score) + '%' } })),
            h('div', { class: 'score-parts' }, '성능 점수'),
            arenaNode(it)
          ),
          h('div', { class: 'rec-actions' }, actions(row.pullName, { compact: true, row }))
        )
      );
    });
  }

  // 받는 중인 것과 실패 알림의 구성. 이것이 달라질 때만 목록을 다시 그린다(진행률은 그 자리에서 글자만 바꾼다)
  const pullsKey = () => [...store.pulls.keys()].sort().join('|') + '#' + [...store.pullErrors.keys()].sort().join('|');
  function onPulls() {
    const key = pullsKey();
    if (key !== pullKey) {
      pullKey = key;
      // 받기 시작한 양자화 파일이 그 줄에 표시되므로(돌아가는지 표시가 달라질 수 있다) 필터 옆의 개수도 다시 센다
      renderRecControls();
      renderRecList();
      return;
    }
    for (const [name, st] of store.pulls) {
      const set = progressEls.get(name);
      if (set) for (const update of set) update(st);
    }
  }

  const unsub = store.subscribe((what) => {
    if (what === 'backend') {
      renderStatus();
      renderBanner();
      renderRecList();
    } else if (what === 'engine') {
      renderStatus();
      renderBanner();
    } else if (what === 'hw') {
      renderStatus();
      renderRecControls();
      renderRecList();
    } else if (what === 'installed') {
      renderStatus();
      renderBanner();
      renderRecControls();
      renderRecList();
      refreshImportable();
    }
    else if (what === 'sessions') renderInstalled();
    else if (what === 'pulls') onPulls();
    else if (what === 'recs') {
      renderRecHead();
      renderRecControls();
      renderRecList();
    } else if (what === 'recsStatus') renderRecHead();
  });

  renderStatus();
  renderBanner();
  refreshImportable();
  renderRecHead();
  renderRecControls();
  pullKey = pullsKey();
  renderRecList();
  // "N분 전" 글자는 1분마다 그 자리에서 고친다(버튼을 새로 만들지 않는다)
  const tick = setInterval(() => {
    renderRecHead();
    for (const el of installedBox.querySelectorAll('.mc-sub[data-at]')) el.textContent = `대화 ${el.dataset.count}개 · 최근 ${timeAgo(Number(el.dataset.at))}`;
  }, 60000);
  // 다른 창에 다녀온 사이에 Ollama 쪽 모델이 늘거나 줄었을 수 있다
  window.addEventListener('focus', refreshImportable);

  return () => {
    unsub();
    clearInterval(tick);
    clearTimeout(searchTimer);
    window.removeEventListener('focus', refreshImportable);
    document.removeEventListener('keydown', onFindKey);
  };
}

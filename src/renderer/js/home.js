import { api, h, clear, icon, fmtBytes, fmtCount, fmtCtx, timeAgo, toast, confirmDialog, modal, normName } from './util.js';
import { store, navigate, refreshInstalled, installModel, cancelInstall, installEngine } from './app.js';
import { openAppSettings, openImportDialog } from './appsettings.js';
import { vramGB, ramGB, gpuShort, hwSummary } from './hw.js';

const Fit = window.Fit; // shared/fit.js — 메인 프로세스와 같은 계산
const GiB = 1024 ** 3;
const ENGINE_PHASE = { download: '내려받는 중', verify: '받은 파일 확인 중', extract: '압축 푸는 중', check: '실행 확인 중' };

// 고른 양자화 파일이 메모리에 어떻게 들어가는지(shared/fit.js 의 fitOf 결과)
const FIT = {
  gpu: { label: 'GPU에 전부 올라감', cls: 'good', tip: '모델 전체가 VRAM에 들어가고 긴 컨텍스트를 쓸 여유도 있습니다.' },
  tight: { label: 'GPU 탑재 · 빠듯', cls: 'warn', tip: 'VRAM에 들어가지만 여유가 적습니다. 긴 컨텍스트나 다른 GPU 작업과 함께 쓰면 일부가 CPU로 넘어갈 수 있습니다.' },
  partial: { label: '일부 CPU 사용 · 느림', cls: 'bad', tip: 'VRAM보다 커서 일부가 CPU/RAM에서 돕니다. 돌아가지만 속도가 크게 떨어집니다.' },
  heavy: { label: '대부분 CPU · 매우 느림', cls: 'bad', tip: 'VRAM보다 훨씬 커서 대부분이 CPU/RAM에서 돕니다. 돌아가기는 하지만 답이 아주 느리게 나옵니다.' },
  cpu: { label: 'CPU로 실행', cls: 'good', tip: '그래픽카드 없이 CPU와 RAM으로 돌립니다. 이 정도 크기는 CPU만으로도 쓸 만한 속도가 나옵니다.' },
  cpuslow: { label: 'CPU로 실행 · 매우 느림', cls: 'bad', tip: '그래픽카드 없이 돌리기에는 큰 모델입니다. 돌아가기는 하지만 답이 아주 느리게 나옵니다.' },
  no: { label: '못 돌림 · 메모리 부족', cls: 'no', tip: '' },
};
const BASIS = { arena: 'LMArena 평가 점수', estimated: '같은 계열 모델의 LMArena 점수에서 추정', inherited: '원본 모델의 LMArena 점수를 빌려 옴', none: '평가 기록이 없어 크기와 최신성으로 추정' };
const CAPS = { tools: '도구 호출', vision: '이미지', thinking: '추론', audio: '오디오', video: '비디오' };
// "VRAM ○GB 카드에 올라가는 것" 필터에 넣는 크기
const VRAM_SIZES = [4, 6, 8, 12, 16, 24, 32, 48];
// 이 PC 의 사양을 아직 모를 때(앱을 켠 직후 1~2초): 크기 제한 없이 고른다
const NO_LIMIT = { mode: 'gpu', vramBytes: 4096 * GiB, ramBytes: 4096 * GiB };
const pullNameOf = (it, quant) => `hf.co/${it.repo}:${quant}`;
const SORTS = [
  ['score', '종합 점수'],
  ['arena', 'LMArena 종합'],
  ['coding', 'LMArena 코딩'],
  ['korean', 'LMArena 한국어'],
  ['downloads', '인기(다운로드)'],
  ['updated', '최신 갱신'],
  ['size', '용량 작은 순'],
];
const FILTERS = [
  ['tools', '도구 호출(에이전트)'],
  ['vision', '이미지 입력'],
  ['thinking', '추론'],
];

// 순위표 종류: 전체 / 검열 해제 개조판
const LISTS = [
  ['rec', '전체 순위'],
  ['unc', '미검열 모델'],
];

// vram: 'all'(전부) | 'run'(이 PC 에서 돌아가는 것) | 'full'(이 PC 의 GPU 에 전부 올라가는 것) | 'v8'(VRAM 8GB 카드에 올라가는 것) …
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem('homePrefs') || '{}');
    const filters = new Set(p.filters || []);
    // 예전의 "GPU에 전부 올라가는 것만" 필터는 메모리 필터로 옮겼다
    const vram = typeof p.vram === 'string' ? p.vram : filters.has('fit') ? 'full' : 'all';
    filters.delete('fit');
    return { sort: p.sort || 'score', filters, list: p.list === 'unc' ? 'unc' : 'rec', vram };
  } catch {
    return { sort: 'score', filters: new Set(), list: 'rec', vram: 'all' };
  }
}

export function mountHome(root) {
  const prefs = loadPrefs();
  const savePrefs = () => localStorage.setItem('homePrefs', JSON.stringify({ sort: prefs.sort, filters: [...prefs.filters], list: prefs.list, vram: prefs.vram }));

  const statusBox = h('div', { class: 'status-chips' });
  const banner = h('div');
  const installedBox = h('div');
  const recHead = h('div');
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
      h('div', { class: 'topbar-right' }, statusBox, settingsBtn)
    ),
    h('main', { class: 'home-main' }, banner, h('section', { class: 'sec' }, installedBox), h('section', { class: 'sec' }, recHead, recList))
  );
  root.appendChild(view);

  // ---------- 상단 상태 ----------
  function renderStatus() {
    clear(statusBox);
    const b = store.backend;
    // 엔진 파일이 있는지가 상태다(모델을 쓸 때만 엔진 프로세스가 뜬다)
    const e = b.engine || {};
    const p = store.engineProgress || (e.state === 'installing' ? e : null);
    const cls = !b.checked || p ? 'idle' : b.canChat ? 'good' : 'bad';
    const text = !b.checked ? '엔진 확인 중…' : p ? `엔진 내려받는 중 ${Math.round(p.percent || 0)}%` : b.canChat ? `엔진 · llama.cpp ${e.build || ''}` : e.state === 'error' ? '엔진 설치 실패' : '엔진 설치 필요';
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
    clear(banner);
    const b = store.backend;
    if (!b.checked) return;
    const e = b.engine || {};
    const p = store.engineProgress || (e.state === 'installing' ? e : null);
    if (p) {
      const pct = Math.max(0, Math.min(100, p.percent || 0));
      banner.appendChild(
        h(
          'div',
          { class: 'banner info' },
          h(
            'div',
            { class: 'banner-grow' },
            h('div', null, h('strong', null, '엔진을 설치하는 중입니다. '), `${ENGINE_PHASE[p.phase] || '준비 중'} · ${pct.toFixed(0)}%` + (p.total ? ` · ${fmtBytes(p.completed)} / ${fmtBytes(p.total)}` : '')),
            h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: { width: pct + '%' } }))
          ),
          h('button', { class: 'btn', onClick: () => api.engine.cancel().catch(() => {}) }, '취소')
        )
      );
      return;
    }
    if (!b.canChat) {
      banner.appendChild(
        h(
          'div',
          { class: 'banner ' + (e.state === 'error' ? 'bad' : 'warn') },
          h(
            'div',
            null,
            h('strong', null, e.state === 'error' ? '엔진 설치에 실패했습니다. ' : '모델을 실행할 엔진이 아직 없습니다. '),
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

  function refreshImportable() {
    api.imports
      .scan()
      .then((list) => {
        importable = list.filter((x) => x.ok && !x.already);
        renderBanner();
      })
      .catch(() => {});
  }

  // 순위표 항목(Hugging Face 의 GGUF 저장소 하나 = 모델 하나, 양자화 파일 여러 개)
  function viewItems(list) {
    return (list || []).filter((it) => it.source === 'hf' && it.repo && Array.isArray(it.variants) && it.variants.length);
  }

  // ---------- 이 PC 에서 돌아가는가 ----------
  const myBudget = () => (store.hw ? store.hw.budget : null);
  // 표시 기준이 되는 메모리: 보통은 이 PC, "VRAM ○GB 카드" 필터를 고르면 그 크기의 그래픽카드(RAM 은 이 PC 와 같다고 본다)
  function viewBudget() {
    const mine = myBudget();
    const m = /^v(\d+)$/.exec(prefs.vram);
    if (m) return { mode: 'gpu', vramBytes: Number(m[1]) * GiB, ramBytes: mine ? mine.ramBytes : 16 * GiB, other: Number(m[1]) };
    return mine;
  }

  // 한 줄에 보여 줄 것: 어느 양자화 파일을 받을지와, 그것이 메모리에 어떻게 들어가는지
  function rowOf(it) {
    const mine = myBudget();
    const view = viewBudget();
    const bpwOf = (v) => (it.paramsB > 0 ? Math.round(((v.sizeBytes * 8) / (it.paramsB * 1e9)) * 100) / 100 : 0);
    // 이미 설치했거나 받는 중인 양자화가 있으면 그것을 보여 준다
    const have = it.variants.find((v) => store.isInstalled(pullNameOf(it, v.quant)) || store.pulls.has(pullNameOf(it, v.quant)));
    const v = have ? { ...have, bpw: bpwOf(have), fit: Fit.fitOf(have.sizeBytes, view || NO_LIMIT) } : Fit.pickVariant(it.variants, it.paramsB, view || NO_LIMIT);
    const pullName = pullNameOf(it, v.quant);
    return {
      it,
      v,
      pullName,
      fit: view ? v.fit : null, // 표시 기준에서의 결과
      fitMine: mine ? Fit.fitOf(v.sizeBytes, mine) : null, // 이 PC 에서의 결과
      other: view && view.other ? view.other : 0, // 다른 크기의 그래픽카드를 기준으로 보는 중이면 그 GB
      installed: store.isInstalled(pullName),
    };
  }

  // 이 PC 에서 못 돌릴 모델을 받으려 하면 한 번 묻는다(수십 GB 를 받고 나서야 알게 되지 않게)
  async function installRow(row) {
    if (row.fitMine === 'no') {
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
      // 단계(phase)는 백엔드가 알려 준다: prepare → download → verify → finalize
      let text;
      if (st.phase === 'verify') text = '무결성 확인 중…';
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
    return h(
      'div',
      { class: 'actions' },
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
        h('span', { class: 'sec-sub' }, store.backend.ready ? `${list.length}개 설치됨${list.length ? ' · 디스크 ' + fmtBytes(total) : ''}` : '')
      )
    );
    // 설치 중인데 아직 목록에 없는 모델
    const pulling = [...store.pulls.keys()].filter((n) => !store.isInstalled(n));
    if (!list.length && !pulling.length) {
      installedBox.appendChild(
        h(
          'div',
          { class: 'empty' },
          !store.backend.ready
            ? '불러오는 중…'
            : store.installedLoaded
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
    for (const m of list) {
      const sc = store.sessionCounts[m.name];
      const rank = rankOf.get(normName(m.name));
      const meta = [m.parameterSize, m.quantization, m.remote ? '클라우드' : fmtBytes(m.size)].filter(Boolean).join(' · ');
      grid.appendChild(
        h(
          'div',
          { class: 'model-card' },
          h('div', { class: 'mc-top' }, h('div', { class: 'mc-name', title: m.name }, m.name), rank ? h('span', { class: 'tag accent', title: '지금 순위표에서의 순위' }, `순위 #${rank}`) : null),
          h('div', { class: 'mc-meta' }, meta),
          h('div', { class: 'mc-sub' }, sc ? `대화 ${sc.count}개 · 최근 ${timeAgo(sc.updatedAt)}` : '대화 없음'),
          actions(m.name)
        )
      );
    }
    installedBox.appendChild(grid);
  }

  // ---------- 모델 순위 ----------
  function sortedRows() {
    let rows = viewItems(prefs.list === 'unc' ? store.recs?.uncensored : store.recs?.items).map(rowOf);
    // 메모리 필터
    if (prefs.vram === 'run') rows = rows.filter((r) => r.fitMine !== 'no');
    else if (prefs.vram !== 'all') rows = rows.filter((r) => r.fit === 'gpu' || r.fit === 'tight');
    for (const cap of ['tools', 'vision', 'thinking']) if (prefs.filters.has(cap)) rows = rows.filter((r) => r.it.capabilities.includes(cap));
    const a = (r, k) => (r.it.arena && r.it.arena[k]) || 0;
    const byScore = (x, y) => y.it.score - x.it.score;
    const cmp = {
      score: byScore,
      arena: (x, y) => a(y, 'overall') - a(x, 'overall') || byScore(x, y),
      coding: (x, y) => a(y, 'coding') - a(x, 'coding') || byScore(x, y),
      korean: (x, y) => a(y, 'korean') - a(x, 'korean') || byScore(x, y),
      downloads: (x, y) => (y.it.downloads || 0) - (x.it.downloads || 0),
      updated: (x, y) => (y.it.updatedAt || 0) - (x.it.updatedAt || 0),
      size: (x, y) => x.v.sizeBytes - y.v.sizeBytes,
    }[prefs.sort];
    return rows.sort(cmp || byScore);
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
        h('p', null, h('strong', null, '종합 점수'), ' = 품질 65% + 보조 지표 35%. 줄마다 점수 아래에 내역이 그대로 적혀 있습니다.'),
        h(
          'ul',
          null,
          h('li', null, '품질: LMArena 종합 점수를 0~100으로 환산. 평가가 없으면 같은 계열 점수에서 추정(≈ 표시)하거나 크기·최신성으로 보수적으로 추정'),
          h('li', null, '보조 지표: 모델 크기 50% · 인기(다운로드·트렌딩) 30% · 최근 갱신 20%')
        ),
        h('p', null, h('strong', null, '이 PC에서 돌아가는지'), '는 순위와 따로, 파일 크기를 이 PC의 VRAM·RAM과 비교해 표시합니다.'),
        h(
          'ul',
          null,
          h('li', null, '모델마다 양자화 파일이 여러 개 있습니다. 메모리에 들어가는 것 가운데 품질 손실이 가장 적은 파일을 골라 보여 줍니다(양자화 표기에 마우스를 올리면 전부 보입니다)'),
          h('li', null, '가장 작은 쓸 만한 파일도 VRAM과 RAM을 합친 것보다 크면 "못 돌림"으로 표시합니다'),
          h('li', null, '기준은 16GB 그래픽카드 한 대에서 실제로 잰 값을 다른 크기에 맞춰 늘이고 줄인 추정입니다. 경계 근처에서는 실제와 다를 수 있습니다')
        ),
        h('p', null, h('strong', null, '미검열 모델'), ' 탭은 거부 응답을 제거한 개조판(abliterated·uncensored·heretic)만 모읍니다. 개조판은 따로 평가받지 않으므로 원본 모델의 점수를 빌려 와 조금 깎아서 씁니다(≈ 원본 기준). 개조 과정에서 원본보다 품질이 떨어질 수 있습니다.'),
        h('p', { class: 'muted' }, '아주 새로운 구조의 모델은 지금 엔진 버전에서 올라가지 않을 수 있습니다. 그럴 땐 앱 설정에서 엔진 업데이트를 확인해 보세요.')
      ),
      actions: [{ label: '닫기', value: true, kind: 'primary' }],
    });
  }

  // 메모리 필터의 선택지(이 PC 의 사양에 따라 달라진다)
  function vramOptions() {
    const hw = store.hw;
    const out = [
      ['all', '전체 보기'],
      ['run', '내 PC에서 돌릴 수 있는 것'],
    ];
    if (hw && hw.accel) out.push(['full', `내 그래픽카드(${vramGB(hw.accel.vramBytes)}GB)에 전부 올라가는 것`]);
    for (const g of VRAM_SIZES) out.push(['v' + g, `VRAM ${g}GB 카드에 올라가는 것`]);
    return out;
  }

  function renderRecHead() {
    clear(recHead);
    const r = store.recs;
    const st = store.recsStatus;
    const hw = store.hw;
    // 그래픽카드가 없는 PC 에서는 "내 그래픽카드에…" 선택지가 없다
    if (prefs.vram === 'full' && hw && !hw.accel) prefs.vram = 'run';
    const view = viewBudget();
    const sub = [];
    if (hw) sub.push(view && view.other ? `VRAM ${view.other}GB 그래픽카드 기준으로 표시 중` : hwSummary(hw) + ' 기준');
    if (r) sub.push(r.seed ? '기본 목록' : `${timeAgo(r.updatedAt)} 갱신`);
    const failed =
      r && r.sources
        ? Object.entries(r.sources)
            .filter(([, v]) => !v.ok)
            .map(([k, v]) => (({ hf: 'Hugging Face', arena: 'LMArena', uncensored: '미검열 목록' })[k] || k) + (v.usedPrevious ? '(이전 점수 사용)' : ''))
        : [];

    const select = h(
      'select',
      {
        class: 'select',
        onChange: (e) => {
          prefs.sort = e.target.value;
          savePrefs();
          renderRecList();
        },
      },
      SORTS.map(([v, l]) => h('option', { value: v, selected: prefs.sort === v }, l))
    );
    const vramSelect = h(
      'select',
      {
        class: 'select vram-select' + (prefs.vram !== 'all' ? ' on' : ''),
        title: '메모리 크기로 거르기',
        onChange: (e) => {
          prefs.vram = e.target.value;
          savePrefs();
          renderRecHead();
          renderRecList();
        },
      },
      vramOptions().map(([v, l]) => h('option', { value: v, selected: prefs.vram === v }, l))
    );
    recHead.appendChild(
      h(
        'div',
        { class: 'sec-head' },
        h('h2', null, '모델 순위'),
        h('span', { class: 'sec-sub' }, sub.join(' · ')),
        h('button', { class: 'icon-btn', title: '순위 산정 방식', onClick: showScoreInfo }, icon('info', 16)),
        h('div', { class: 'spacer' }),
        st.loading ? h('span', { class: 'loading-text' }, h('span', { class: 'spinner' }), st.message || '갱신 중…') : null,
        h(
          'button',
          {
            class: 'btn ghost',
            disabled: st.loading,
            onClick: () => api.recs.refresh().catch((e) => toast('갱신 실패: ' + e.message, 'error', 6000)),
          },
          icon('refresh', 14),
          '새로고침'
        )
      )
    );
    recHead.appendChild(
      h(
        'div',
        { class: 'rec-controls' },
        h(
          'div',
          { class: 'seg', role: 'tablist' },
          LISTS.map(([key, label]) =>
            h(
              'button',
              {
                class: 'seg-btn' + (prefs.list === key ? ' on' : ''),
                role: 'tab',
                'aria-selected': prefs.list === key ? 'true' : 'false',
                onClick: () => {
                  if (prefs.list === key) return;
                  prefs.list = key;
                  savePrefs();
                  renderRecHead();
                  renderRecList();
                },
              },
              label,
              key === 'unc' && r?.uncensored?.length ? h('span', { class: 'seg-count' }, String(r.uncensored.length)) : null
            )
          )
        ),
        h('label', { class: 'sort-label' }, '메모리', vramSelect),
        FILTERS.map(([key, label]) =>
          h(
            'button',
            {
              class: 'chip toggle' + (prefs.filters.has(key) ? ' on' : ''),
              onClick: () => {
                prefs.filters.has(key) ? prefs.filters.delete(key) : prefs.filters.add(key);
                savePrefs();
                renderRecHead();
                renderRecList();
              },
            },
            label
          )
        ),
        h('div', { class: 'spacer' }),
        h('label', { class: 'sort-label' }, '정렬', select)
      )
    );
    if (view && view.other) {
      recHead.appendChild(
        h('div', { class: 'note info' }, `VRAM ${view.other}GB 그래픽카드에 전부 올라가는 모델만, 그 크기에 맞는 양자화 파일로 보여 줍니다. 이 PC에서 못 돌리는 것은 따로 표시합니다.`)
      );
    }
    if (prefs.list === 'unc') {
      recHead.appendChild(
        h('div', { class: 'note info' }, '거부 응답을 제거한 개조판입니다. 개조판은 따로 평가받지 않아 점수는 원본 모델 기준 추정치이고, 원본보다 품질이 조금 떨어질 수 있습니다.')
      );
    }
    if (st.error) recHead.appendChild(h('div', { class: 'note bad' }, '순위를 갱신하지 못했습니다: ' + st.error + (r ? ' (이전 목록을 표시합니다)' : '')));
    else if (failed.length) recHead.appendChild(h('div', { class: 'note warn' }, '일부 소스를 불러오지 못했습니다: ' + failed.join(', ')));
  }

  function arenaNode(it) {
    if (!it.arena) return h('div', { class: 'arena none', title: 'LMArena에 평가 기록이 없어 크기·최신성으로 추정했습니다.' }, '평가 없음');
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
    const smallest = `받을 수 있는 가장 작은 쓸 만한 파일(${row.v.quant}, ${fmtBytes(row.v.sizeBytes)})`;
    if (row.other) {
      const f = FIT[row.fit] || FIT.gpu;
      out.push(h('span', { class: 'tag ' + f.cls, title: `VRAM ${row.other}GB 그래픽카드 기준 — ${f.tip}` }, f.label));
      if (row.fitMine === 'no') out.push(h('span', { class: 'tag no', title: `이 파일(${row.v.quant}, ${fmtBytes(row.v.sizeBytes)})은 이 PC의 메모리에 들어가지 않습니다 — ${hwSummary(hw)}.` }, '이 PC에서는 못 돌림'));
    } else if (row.fit === 'no') {
      out.push(h('span', { class: 'tag no', title: `${smallest}도 이 PC의 메모리에 들어가지 않습니다 — ${hwSummary(hw)}.` }, FIT.no.label));
    } else {
      const f = FIT[row.fit] || FIT.gpu;
      out.push(h('span', { class: 'tag ' + f.cls, title: f.tip }, f.label));
    }
    if (row.v.bpw > 0 && row.v.bpw < Fit.LOW_BPW && row.fit !== 'no') {
      out.push(h('span', { class: 'tag', title: '메모리에 맞추려고 원본보다 많이 압축한 파일을 골랐습니다. 순위는 원본 모델 기준이므로, 이 파일의 품질은 그보다 눈에 띄게 떨어질 수 있습니다.' }, '낮은 양자화'));
    }
    return out;
  }

  function renderRecList() {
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
    const rows = sortedRows();
    if (!rows.length) {
      const noData = prefs.list === 'unc' && !(r.uncensored || []).length;
      recList.appendChild(h('div', { class: 'empty' }, noData ? '미검열 모델 목록을 아직 받아오지 못했습니다. 위의 새로고침을 눌러 보세요.' : '조건에 맞는 모델이 없습니다.'));
      return;
    }
    rows.forEach((row, i) => {
      const { it, v } = row;
      // 종합 점수 순일 때는 걸러서 보더라도 원래 순위를 그대로 적는다
      const rank = prefs.sort === 'score' ? it.rank || i + 1 : i + 1;
      const others = it.variants.map((x) => `${x.quant} ${fmtBytes(x.sizeBytes)}`).join(', ');
      const meta = [
        it.paramsB ? h('span', null, `${it.paramsB}B`) : null,
        h('span', { class: 'quant', title: `받을 수 있는 양자화 파일: ${others}` }, v.quant),
        h('span', null, fmtBytes(v.sizeBytes)),
        it.ctx ? h('span', null, `컨텍스트 ${fmtCtx(it.ctx)}`) : null,
        it.downloads ? h('span', null, `↓ ${fmtCount(it.downloads)}`) : null,
        it.updatedAt ? h('span', null, timeAgo(it.updatedAt)) : null,
      ].filter(Boolean);
      const unfit = row.fit === 'no' || (row.other && row.fitMine === 'no');
      const sp = it.scoreParts || {};
      const partsTip = [
        `종합 점수 ${it.score.toFixed(1)} = 품질 ${sp.quality} × 65% + 보조 지표 × 35%`,
        `보조 지표 = 크기 ${sp.size} × 50% + 인기 ${sp.popularity} × 30% + 최신 ${sp.recency} × 20%`,
        `품질 근거: ${BASIS[sp.basis] || BASIS.none}`,
      ].join('\n');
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
            sp.quality != null ? h('div', { class: 'score-parts' }, `품질 ${sp.quality} · 크기 ${sp.size} · 인기 ${sp.popularity} · 최신 ${sp.recency}`) : null,
            arenaNode(it)
          ),
          h('div', { class: 'rec-actions' }, actions(row.pullName, { compact: true, row }))
        )
      );
    });
  }

  function onPulls() {
    const key = [...store.pulls.keys()].sort().join('|');
    if (key !== pullKey) {
      pullKey = key;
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
      renderRecHead();
      renderRecList();
    } else if (what === 'installed') {
      renderRecList();
      refreshImportable();
    }
    else if (what === 'sessions') renderRecList();
    else if (what === 'pulls') onPulls();
    else if (what === 'recs') {
      renderRecHead();
      renderRecList();
    } else if (what === 'recsStatus') renderRecHead();
  });

  renderStatus();
  renderBanner();
  refreshImportable();
  renderRecHead();
  pullKey = [...store.pulls.keys()].sort().join('|');
  renderRecList();
  const tick = setInterval(renderRecHead, 60000);

  return () => {
    unsub();
    clearInterval(tick);
  };
}

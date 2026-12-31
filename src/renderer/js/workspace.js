import { api, h, add, clear, patch, icon, fmtBytes, fmtCtx, timeAgo, fmtDuration, clock, renderMarkdown, liveMarkdown, copyText, toast, confirmDialog, promptDialog, modal } from './util.js';
import { store, navigate } from './app.js';
import { createMonitor } from './monitor.js';
import { prepare, release, docSub } from './attach.js';
import { once } from './studio-queue.js';
import { kindBadge } from './kinds.js';

const CTX_OPTIONS = [
  [0, '자동 (앱 설정의 기본값 · 메모리에 맞춤)'],
  [4096, '4K'],
  [8192, '8K'],
  [16384, '16K'],
  [32768, '32K'],
  [65536, '64K'],
  [131072, '128K'],
];

// 보내지 않고 둔 것. 글은 대화 파일에 함께 둔다(앱을 껐다 켜도 남고, 대화를 지우면 같이 지워진다). 붙인 것은 앱이 켜져 있는 동안만 둔다
const keptFiles = new Map(); // 대화 id → 붙여 둔 것들
const keepText = (id, text) => api.sessions.draft(id, text).catch(() => {});
// 0.11.0 까지는 글을 브라우저 저장소에 두었다. 대화를 지워도 거기에 남았다: 대화 파일로 옮기고 지운다
function moveOldTexts() {
  try {
    const old = JSON.parse(localStorage.getItem('drafts') || '{}') || {};
    localStorage.removeItem('drafts');
    for (const [id, text] of Object.entries(old)) if (typeof text === 'string') keepText(id, text);
  } catch {}
}

// 옆으로 넘치는 줄을 마우스 휠로 넘긴다(스크롤 막대는 숨겨 두었다)
function wheelSideways(el) {
  el.addEventListener(
    'wheel',
    (e) => {
      if (el.scrollWidth <= el.clientWidth || e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    },
    { passive: false }
  );
}

const TOOL_LABEL = {
  list_dir: '폴더 보기',
  read_file: '파일 읽기',
  find_files: '파일 찾기',
  search_text: '내용 검색',
  write_file: '파일 쓰기',
  edit_file: '파일 수정',
  run_command: '명령 실행',
  web_search: '웹 검색',
  web_fetch: '페이지 읽기',
};
const TOOL_ICON = { list_dir: 'folder', read_file: 'file', find_files: 'search', search_text: 'search', write_file: 'edit', edit_file: 'edit', run_command: 'terminal', web_search: 'globe', web_fetch: 'globe' };
const STATUS_TEXT = { pending: '대기', awaiting: '승인 필요', running: '실행 중', done: '완료', error: '실패', denied: '거부됨', stopped: '중단됨' };
const ALWAYS_LABEL = { command: '이 대화에서 명령 계속 허용', write: '이 대화에서 파일 쓰기 계속 허용', web: '이 대화에서 웹 페이지 계속 허용' };

function toolTarget(name, a = {}) {
  if (name === 'run_command') return String(a.command || '');
  if (name === 'web_search') return String(a.query || '');
  if (name === 'web_fetch') return String(a.url || '');
  if (name === 'search_text') return `"${a.query || ''}"` + (a.path ? ` · ${a.path}` : '');
  if (name === 'find_files') return String(a.pattern || '');
  if (name === 'read_file') return String(a.path || '') + (a.start_line ? ` (${a.start_line}줄부터)` : '');
  return String(a.path || '.');
}

function loadAgentDefaults() {
  try {
    const d = JSON.parse(localStorage.getItem('agentDefaults') || '{}');
    return { enabled: !!d.enabled, cwd: typeof d.cwd === 'string' ? d.cwd : '', web: !!d.web };
  } catch {
    return { enabled: false, cwd: '', web: false };
  }
}

// 이 모델을 돌릴 엔진이 아직 없는가. Strata 로 돌리는 모델은 설치할 때 엔진까지 함께 받는다
const noEngine = (name) => store.backend.checked && !store.backend.canChat && !String(name).startsWith('strata/');

// 'hf.co/소유자/Some-Model-GGUF:Q4_K_M' → 'Some-Model · Q4_K_M'
export function shortModel(name) {
  const s = String(name || '');
  const [base, tag] = s.slice(s.lastIndexOf('/') + 1).split(':');
  return base.replace(/[-_.]?gguf$/i, '') + (tag && tag !== 'latest' ? ' · ' + tag : '');
}

// 대화 화면. 여러 모델의 대화를 한 화면에서 탭으로 연다(예전에는 모델마다 화면이 따로라, 모델을 바꾸려면 목록으로 나갔다 들어와야 했다).
//   model: 지금 보고 있는 모델. 위쪽 모델 줄을 누르거나 다른 모델의 탭을 열면 바뀐다
export function mountWorkspace(root, model) {
  let disposed = false;
  let metas = []; // 모든 모델의 세션 목록(최근순)
  const tabs = new Map(); // id -> tab
  let order = []; // 열린 탭 순서
  let activeId = null;
  const tabsKey = 'tabs:all';
  const infos = new Map(); // 모델 이름 -> 기능 · 최대 컨텍스트(models.show 의 결과)
  const infoOf = (name) => infos.get(name) || null;
  const capsOf = (name) => (infoOf(name) && infoOf(name).capabilities) || [];
  const agentOk = () => Fit.agentOk(store.hw); // 이 PC 에서 에이전트를 내주는가
  const canTools = (name = model) => capsOf(name).includes('tools');
  const modelOf = (tab) => tab.session.model;
  const MAX_ATTACH = 10;
  // 이 모델이 그림을 볼 수 있는가: { state: 'unknown' | 'checking' | 'ready' | 'available' | 'pulling' | 'none' | 'error', size, file, repo, percent, why }
  const visions = new Map(); // 모델 이름 -> 위의 상태
  const visionOf = (name) => visions.get(name) || (capsOf(name).includes('vision') ? { state: 'ready' } : { state: 'unknown' });
  let webInfo = { hasKey: false, source: null }; // 웹 검색 키가 있는지(키 값은 화면으로 오지 않는다)

  // ---------- 골격 ----------
  const metaBox = h('div', { class: 'ws-meta' });
  const nameBox = h('div', { class: 'ws-model' });
  const modelStrip = h('div', { class: 'model-strip', role: 'tablist', 'aria-label': '모델 바꾸기' });
  const scopeBox = h('div', { class: 'scope' });
  const sessionList = h('div', { class: 'session-list' });
  let scope = localStorage.getItem('sessionScope') === 'all' ? 'all' : 'model'; // 왼쪽 목록에 보일 대화: 지금 모델의 것 | 전부
  const tabbar = h('div', { class: 'tabbar' });
  const content = h('div', { class: 'ws-content' });
  const landing = h('div', { class: 'landing' });
  content.appendChild(landing);
  const monitor = createMonitor({ model });
  let monitorOpen = localStorage.getItem('monitorOpen') !== '0';

  const monToggle = h(
    'button',
    {
      class: 'btn ghost',
      title: '리소스 사이드바 열기/닫기',
      onClick: () => {
        monitorOpen = !monitorOpen;
        localStorage.setItem('monitorOpen', monitorOpen ? '1' : '0');
        applyMonitor();
      },
    },
    icon('panel', 15),
    '리소스'
  );

  const view = h(
    'div',
    { class: 'workspace' },
    h(
      'header',
      { class: 'topbar' },
      h('button', { class: 'btn ghost', onClick: () => navigate('home') }, icon('back', 15), '모델 목록'),
      h('div', { class: 'ws-title' }, kindBadge('chat'), nameBox, metaBox),
      h('div', { class: 'spacer' }),
      monToggle
    ),
    modelStrip,
    h(
      'div',
      { class: 'ws-body' },
      h(
        'aside',
        { class: 'sessions' },
        h('button', { class: 'btn primary block', onClick: () => newOnce() }, icon('plus', 15), '새 대화'),
        scopeBox,
        sessionList
      ),
      h('div', { class: 'ws-main' }, tabbar, content),
      monitor.el
    )
  );
  root.appendChild(view);

  function applyMonitor() {
    monitor.el.hidden = !monitorOpen;
    monToggle.classList.toggle('on', monitorOpen);
    if (monitorOpen) monitor.start();
    else monitor.stop();
  }

  // ---------- 모델 줄 ----------
  // 설치한 모델을 늘 펼쳐 둔다: 누르면 이 화면에서 바로 그 모델의 대화로 바뀐다
  function renderStrip() {
    const left = modelStrip.scrollLeft;
    clear(modelStrip);
    const names = store.installed.map((m) => m.name);
    if (!names.includes(model)) names.unshift(model);
    const openOf = (n) => order.filter((id) => tabs.get(id) && modelOf(tabs.get(id)) === n && tabs.get(id).session.messages.length).length;
    for (const n of names) {
      const busy = [...tabs.values()].some((t) => t.streaming && modelOf(t) === n);
      const count = openOf(n);
      modelStrip.appendChild(
        h(
          'button',
          { class: 'model-chip' + (n === model ? ' on' : ''), type: 'button', role: 'tab', 'aria-selected': n === model ? 'true' : 'false', title: n + (count ? `\n열린 대화 ${count}개` : '\n누르면 이 모델로 새 대화를 엽니다'), 'data-model': n, onClick: () => switchModel(n) },
          busy ? h('span', { class: 'spinner tiny' }) : icon('chat', 13),
          h('span', { class: 'ellipsis' }, shortModel(n)),
          count ? h('span', { class: 'chip-count' }, String(count)) : null
        )
      );
    }
    modelStrip.appendChild(h('button', { class: 'model-chip add', type: 'button', title: '모델 목록에서 다른 모델 설치하기', onClick: () => navigate('home', { kind: 'chat' }) }, icon('plus', 13), '모델 추가'));
    modelStrip.scrollLeft = left;
  }

  wheelSideways(modelStrip);
  wheelSideways(tabbar);

  function loadInfo(name) {
    if (infos.has(name)) return Promise.resolve(infos.get(name));
    return api.models.show(name).then(
      (info) => {
        infos.set(name, info);
        if (!disposed) {
          if (name === model) renderMeta();
          for (const tab of tabs.values()) if (modelOf(tab) === name) tab.refreshAgent();
          drawStrips();
        }
        return info;
      },
      () => null
    );
  }

  // 지금 보고 있는 모델이 바뀌었다: 위쪽 · 왼쪽 · 리소스 표시를 맞춘다
  function setModel(name) {
    if (name === model) return;
    model = name;
    monitor.setModel(name);
    loadInfo(name);
    renderMeta();
    renderStrip();
    modelStrip.querySelector('.model-chip.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  const isBlank = (tab) => !!tab && !tab.streaming && !tab.session.messages.length;
  const hasDraft = (tab) => !!tab.input.value.trim() || tab.drafts.length > 0;

  // 모델 줄을 눌렀다: 그 모델의 열린 대화가 있으면 그리로, 없으면 새 대화.
  // 아직 보내지 않은 새 대화였다면 적어 둔 글 · 붙인 파일은 그대로 두고 모델만 바꾼다.
  async function switchModel(name) {
    const from = tabs.get(activeId);
    if (name === model && from) return from.input.focus();
    const open = [...order].reverse().find((id) => modelOf(tabs.get(id)) === name && !isBlank(tabs.get(id)));
    if (isBlank(from) && (hasDraft(from) || !open)) {
      try {
        const info = await loadInfo(name);
        const a = from.session.agent || {};
        const patch = { model: name };
        if ((a.enabled || a.web) && !((info && info.capabilities) || []).includes('tools')) patch.agent = { ...a, enabled: false, web: false };
        const meta = await api.sessions.update(from.id, patch);
        if (disposed || tabs.get(from.id) !== from) return;
        from.session.model = name;
        if (patch.agent) from.session.agent = patch.agent;
        metas = metas.map((m) => (m.id === from.id ? { ...m, ...meta } : m));
        setModel(name);
        if (from.drafts.some(isMedia)) checkVision(name);
        renderMessages(from);
        from.refreshAgent();
        drawStrip(from);
        renderTabs();
        renderSessions();
        from.input.focus();
      } catch (e) {
        toast('모델을 바꾸지 못했습니다: ' + e.message, 'error');
      }
      return;
    }
    if (open) {
      if (isBlank(from)) closeTab(from.id);
      return activate(open);
    }
    await newSession(name);
  }

  function renderMeta() {
    nameBox.textContent = shortModel(model);
    nameBox.title = model;
    const modelInfo = infoOf(model);
    clear(metaBox);
    const m = store.findInstalled(model);
    const parts = [];
    if (m) parts.push(...[m.parameterSize, m.quantization, fmtBytes(m.size)].filter(Boolean));
    if (modelInfo?.contextLength) parts.push('최대 컨텍스트 ' + fmtCtx(modelInfo.contextLength));
    metaBox.appendChild(h('span', null, parts.join(' · ')));
    const caps = { tools: agentOk() ? ['에이전트 · 웹 검색', '작업 폴더의 파일을 다루고, 웹을 검색할 수 있습니다.'] : ['웹 검색', '필요할 때 웹을 검색할 수 있습니다.'], vision: ['사진 보기', '붙인 사진 · 그림을 보고 답합니다. 그림을 그리지는 못합니다.'], thinking: ['추론', '답하기 전에 생각 과정을 거칩니다.'] };
    for (const c of modelInfo?.capabilities || []) if (caps[c]) metaBox.appendChild(h('span', { class: 'cap', title: caps[c][1] }, caps[c][0]));
    if (noEngine(model)) {
      metaBox.appendChild(h('button', { class: 'btn small warn', onClick: () => navigate('home') }, '엔진 설치 필요 — 모델 목록에서 내려받기'));
    } else if (store.installedLoaded && !m) {
      metaBox.appendChild(h('span', { class: 'tag bad' }, '이 모델은 현재 설치되어 있지 않습니다'));
    }
  }

  // ---------- 세션 목록 ----------
  let restoring = true; // 지난번 탭을 되살리는 중: 다 되살리기 전에 적으면 아직 못 연 탭이 목록에서 사라진다
  function persistTabs() {
    if (restoring) return;
    try {
      localStorage.setItem(tabsKey, JSON.stringify({ open: order, active: activeId }));
    } catch {}
  }

  function sessionRow(meta, { big = false } = {}) {
    const tab = tabs.get(meta.id);
    const row = h(
      'div',
      {
        class: 'session' + (meta.id === activeId ? ' active' : '') + (tab ? ' open' : '') + (big ? ' big' : ''),
        title: meta.title,
        onClick: () => openSession(meta.id),
      },
      h(
        'div',
        { class: 'session-text' },
        h(
          'div',
          { class: 'session-title' },
          tab?.streaming ? h('span', { class: 'spinner tiny' }) : tab ? h('span', { class: 'open-dot', title: '열려 있음' }) : null,
          h('span', { class: 'ellipsis' }, meta.title || '새 대화'),
          meta.agent && agentOk() ? h('span', { class: 'tag accent mini', title: '에이전트 모드 대화' }, '에이전트') : null,
          meta.web ? h('span', { class: 'tag accent mini', title: '웹 검색을 쓰는 대화' }, '웹') : null
        ),
        big && meta.preview ? h('div', { class: 'session-preview' }, meta.preview) : null,
        h('div', { class: 'session-sub', 'data-at': String(meta.updatedAt || 0), 'data-count': String(meta.messageCount) }, `${timeAgo(meta.updatedAt)} · 메시지 ${meta.messageCount}개`),
        scope === 'all' && !big ? h('div', { class: 'session-model', title: meta.model }, shortModel(meta.model)) : null
      ),
      h(
        'div',
        { class: 'session-actions' },
        h(
          'button',
          {
            class: 'icon-btn',
            title: '이름 바꾸기',
            onClick: (e) => {
              e.stopPropagation();
              renameSession(meta.id);
            },
          },
          icon('edit', 14)
        ),
        h(
          'button',
          {
            class: 'icon-btn danger-text',
            title: '대화 삭제',
            onClick: (e) => {
              e.stopPropagation();
              deleteSession(meta.id);
            },
          },
          icon('trash', 14)
        )
      )
    );
    return row;
  }

  // 왼쪽 목록의 줄은 보이는 것이 달라진 것만 새로 만든다. 답이 끝나거나 다른 탭을 누를 때마다 통째로 갈아 끼우면,
  // 그 순간 누르던 줄이 사라져 클릭이 먹지 않고, 대화가 수백 개면 그때마다 멈칫한다.
  let rows = new Map(); // 대화 id → { key, el }
  function drawRows(list) {
    const next = new Map();
    for (const m of list) {
      const tab = tabs.get(m.id);
      const key = JSON.stringify([m.title, m.model, m.updatedAt, m.messageCount, !!m.agent && agentOk(), !!m.web, m.id === activeId, !!tab, !!tab?.streaming, scope]);
      const had = rows.get(m.id);
      next.set(m.id, had && had.key === key ? had : { key, el: sessionRow(m) });
    }
    // 없어질 줄을 먼저 뺀다: 그래야 그대로인 줄은 제자리에서 움직이지 않는다(뺐다가 다시 넣어도 누르던 클릭이 사라진다)
    const keep = new Set([...next.values()].map((r) => r.el));
    for (const el of [...sessionList.children]) if (!keep.has(el)) el.remove();
    let at = sessionList.firstChild;
    for (const { el } of next.values()) {
      if (el === at) at = at.nextSibling;
      else sessionList.insertBefore(el, at);
    }
    rows = next;
  }

  const mine = () => metas.filter((m) => m.model === model);
  function renderSessions() {
    clear(scopeBox).append(
      ...[
        ['model', '이 모델'],
        ['all', '모든 대화'],
      ].map(([v, t]) =>
        h(
          'button',
          {
            class: 'scope-btn' + (scope === v ? ' on' : ''),
            type: 'button',
            'data-scope': v,
            onClick: () => {
              scope = v;
              localStorage.setItem('sessionScope', v);
              renderSessions();
            },
          },
          t
        )
      )
    );
    const list = scope === 'all' ? metas : mine();
    drawRows(list);
    if (!list.length) sessionList.appendChild(h('div', { class: 'side-empty' }, '아직 대화가 없습니다.'));
    renderLanding();
  }

  function renderLanding() {
    landing.hidden = !!activeId;
    clear(landing); // 가려져 있을 때도 비운다(지운 대화의 글이 화면 뒤에 남지 않게)
    if (activeId) return;
    const list = mine();
    landing.appendChild(
      h(
        'div',
        { class: 'landing-inner' },
        h('div', { class: 'landing-head' }, h('h2', { title: model }, shortModel(model)), h('button', { class: 'btn primary', onClick: () => newOnce() }, icon('plus', 15), '새 대화 시작')),
        h('div', { class: 'side-label' }, list.length ? `최근 대화 ${list.length}개` : '최근 대화'),
        list.length
          ? h('div', { class: 'landing-list' }, list.slice(0, 30).map((m) => sessionRow(m, { big: true })))
          : h('div', { class: 'empty' }, '이 모델과 나눈 대화가 아직 없습니다. [새 대화 시작]을 눌러 보세요.')
      )
    );
  }

  async function loadSessions() {
    try {
      metas = await api.sessions.list();
    } catch {
      metas = [];
    }
    if (disposed) return;
    renderSessions();
  }

  // ---------- 탭 ----------
  function renderTabs() {
    // 다시 그려도 탭 줄을 밀어 둔 자리는 그대로 둔다(예전에는 응답이 시작되고 끝날 때마다 맨 앞으로 돌아갔다)
    const left = tabbar.scrollLeft;
    drawTabs();
    tabbar.scrollLeft = left;
    renderStrip();
  }

  function drawTabs() {
    clear(tabbar);
    // 여러 모델의 대화가 섞여 열려 있을 때만 탭에 모델 이름을 적는다
    const mixed = new Set(order.map((id) => tabs.get(id) && modelOf(tabs.get(id)))).size > 1;
    for (const id of order) {
      const tab = tabs.get(id);
      if (!tab) continue;
      tabbar.appendChild(
        h(
          'div',
          {
            class: 'tab' + (id === activeId ? ' active' : ''),
            title: tab.session.title + '\n' + modelOf(tab),
            onClick: () => activate(id),
            onAuxclick: (e) => {
              if (e.button === 1) closeTab(id);
            },
          },
          tab.attention ? h('span', { class: 'attn', title: '승인이 필요합니다' }, '!') : tab.streaming ? h('span', { class: 'spinner tiny' }) : icon('chat', 13),
          h('span', { class: 'tab-title' }, tab.session.title || '새 대화'),
          mixed ? h('span', { class: 'tab-model' }, shortModel(modelOf(tab)).split(' · ')[0]) : null,
          h(
            'button',
            {
              class: 'tab-close',
              title: '탭 닫기 (Ctrl+W)',
              onClick: (e) => {
                e.stopPropagation();
                closeTab(id);
              },
            },
            icon('close', 12)
          )
        )
      );
    }
    // [+] 는 탭 줄 오른쪽 끝에 붙여 둔다(탭이 많아 옆으로 밀려도 늘 보이게). 감싼 칸이 그 밑으로 지나가는 탭을 가린다
    tabbar.appendChild(h('div', { class: 'tab-new-wrap' }, h('button', { class: 'tab-new', title: '새 대화 (Ctrl+T)', onClick: () => newOnce() }, icon('plus', 14))));
    tabbar.hidden = order.length === 0;
  }

  function activate(id) {
    activeId = id;
    if (tabs.get(id)) setModel(modelOf(tabs.get(id)));
    for (const [tid, tab] of tabs) tab.root.hidden = tid !== id;
    if (tabs.get(id) && !tabs.get(id).drawn) renderMessages(tabs.get(id)); // 처음 볼 때 그린다
    renderTabs();
    // 고른 탭이 탭 줄 밖으로 밀려나 있으면 보이는 곳으로 가져온다
    tabbar.querySelector('.tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    renderSessions();
    persistTabs();
    const tab = tabs.get(id);
    if (tab) {
      monitor.setLastStats(tab.lastStats || null);
      requestAnimationFrame(() => {
        autoGrow(tab.input);
        if (tab.pinned) scrollBottom(tab);
        tab.input.focus();
      });
    }
  }

  async function openSession(id, { focus = true } = {}) {
    if (tabs.has(id)) {
      if (focus) activate(id);
      return;
    }
    let session;
    try {
      session = await api.sessions.get(id);
    } catch {
      toast('대화를 열지 못했습니다', 'error');
      return;
    }
    if (disposed) return;
    if (tabs.has(id)) {
      if (focus) activate(id); // 읽는 사이에 다른 쪽(탭 복원)이 먼저 열었다
      return;
    }
    const tab = createTab(session);
    loadInfo(session.model);
    tabs.set(id, tab);
    order.push(id);
    content.appendChild(tab.root);
    tab.root.hidden = true;
    if (focus) activate(id);
    else renderTabs();
  }

  async function newSession(name = model) {
    try {
      const d = loadAgentDefaults();
      await loadInfo(name);
      const s = await api.sessions.create(name, { agent: { enabled: d.enabled && agentOk() && canTools(name) && !!d.cwd, cwd: d.cwd, web: d.web && canTools(name) } });
      if (disposed) return;
      metas.unshift({ id: s.id, model: name, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt, messageCount: 0, preview: '', agent: !!s.agent?.enabled, web: !!s.agent?.web });
      const tab = createTab(s);
      tabs.set(s.id, tab);
      order.push(s.id);
      content.appendChild(tab.root);
      activate(s.id);
      return tab;
    } catch (e) {
      toast('새 대화를 만들지 못했습니다: ' + e.message, 'error');
      return null;
    }
  }
  const newOnce = once(() => newSession()); // 두 번 누르거나 길게 눌러도 하나만

  // ---------- 다른 모델에게 ----------
  // 답 하나를 두고: 같은 질문을 다른 모델에게 하거나, 이 답을 다른 모델에게 넘긴다(복사해서 붙여넣지 않아도 되게)
  function askOther(tab, m) {
    const others = store.installed.map((x) => x.name).filter((n) => n !== modelOf(tab));
    let close = () => {};
    const at = tab.session.messages.indexOf(m);
    let q = at;
    while (q >= 0 && tab.session.messages[q].role !== 'user') q--;
    const run = (fn) => async () => {
      close();
      try {
        await fn();
      } catch (e) {
        toast('다른 모델에게 넘기지 못했습니다: ' + e.message, 'error', 6000);
      }
    };
    const same = (name) =>
      run(async () => {
        const s = await api.sessions.fork(tab.id, name, q + 1);
        if (disposed) return;
        await openSession(s.id);
        const t = tabs.get(s.id);
        if (t) await regenerate(t);
      });
    const pass = (name) =>
      run(async () => {
        const t = await newSession(name);
        if (!t) return;
        t.input.value = `다음은 다른 AI 모델이 쓴 답입니다.\n"""\n${m.content.trim()}\n"""\n\n`;
        autoGrow(t.input);
        t.input.scrollTop = t.input.scrollHeight;
        t.input.setSelectionRange(t.input.value.length, t.input.value.length);
        t.input.focus();
      });
    const body = others.length
      ? h(
          'div',
          { class: 'other-list' },
          others.map((n) =>
            h(
              'div',
              { class: 'other-row', 'data-model': n },
              h('span', { class: 'ellipsis', title: n }, shortModel(n)),
              q >= 0 ? h('button', { class: 'btn small primary', type: 'button', 'data-act': 'same', title: '이 답의 질문을(붙인 파일까지) 그 모델에게 그대로 물어봅니다', onClick: same(n) }, '같은 질문 하기') : null,
              h('button', { class: 'btn small', type: 'button', 'data-act': 'pass', title: '이 답을 넣은 새 대화를 그 모델로 엽니다. 시킬 말을 이어서 적으면 됩니다', onClick: pass(n) }, '이 답 넘기기')
            )
          )
        )
      : h('p', null, '설치된 다른 모델이 없습니다. 모델 목록에서 하나 더 설치하면 여기에 나옵니다.');
    modal({ title: '다른 모델에게', width: 560, body, actions: [{ label: '닫기', value: false }], onOpen: (c) => (close = c) });
  }

  // 탭을 치운다(닫기 · 대화 삭제). 보고 있던 탭이면 옆의 탭으로 넘어간다
  function dropTab(id) {
    const tab = tabs.get(id);
    if (tab.live?.timer) clearTimeout(tab.live.timer);
    tab.drafts.splice(0).forEach(release); // 아직 읽는 중인 파일도 목록에서 빠져, 다 읽으면 스스로 치워진다
    tab.root.remove();
    tabs.delete(id);
    const idx = order.indexOf(id);
    order = order.filter((x) => x !== id);
    if (activeId === id) {
      activeId = null;
      const next = order[Math.min(idx, order.length - 1)] || null;
      if (next) return activate(next);
      monitor.setLastStats(null);
    }
    renderTabs();
    renderSessions();
    persistTabs();
  }

  function closeTab(id) {
    const tab = tabs.get(id);
    if (!tab) return;
    if (tab.streaming) api.chat.stop(id).catch(() => {});
    keepText(id, tab.input.value);
    // 한 번도 쓰지 않은 빈 대화는 닫을 때 정리
    if (!tab.session.messages.length && !tab.input.value.trim()) {
      api.sessions.remove(id).catch(() => {});
      metas = metas.filter((m) => m.id !== id);
    }
    dropTab(id);
  }

  async function deleteSession(id) {
    const meta = metas.find((m) => m.id === id);
    const ok = await confirmDialog({
      title: '대화 삭제',
      message: `"${meta?.title || '새 대화'}" 대화를 삭제합니다. 붙인 파일과 적어 둔 글까지 이 PC에서 모두 지우며 되돌릴 수 없습니다.${meta?.agent ? ' 에이전트가 작업 폴더에 만든 파일은 그대로 둡니다.' : ''}`,
      confirmLabel: '삭제',
      danger: true,
    });
    if (!ok) return;
    if (tabs.get(id)?.streaming) await api.chat.stop(id).catch(() => {});
    metas = metas.filter((m) => m.id !== id);
    if (tabs.has(id)) dropTab(id);
    else renderSessions();
    (keptFiles.get(id) || []).forEach(release);
    keptFiles.delete(id);
    try {
      const { left } = await api.sessions.remove(id);
      if (left) toast('다른 프로그램(백신 등)이 대화 파일을 잡고 있어 아직 다 지우지 못했습니다. 풀리는 대로 저절로 지웁니다.', '', 7000);
    } catch (e) {
      toast('대화를 지우지 못했습니다: ' + e.message, 'error', 6000);
    }
  }

  async function renameSession(id) {
    const meta = metas.find((m) => m.id === id);
    const title = await promptDialog({ title: '대화 이름 바꾸기', value: meta?.title || '', placeholder: '대화 이름' });
    if (!title) return;
    try {
      await api.sessions.update(id, { title });
    } catch (e) {
      toast('이름을 바꾸지 못했습니다: ' + e.message, 'error');
    }
  }

  // ---------- 채팅 ----------
  function scrollBottom(tab) {
    tab.msgs.scrollTop = tab.msgs.scrollHeight;
  }

  function thinkBlock(text, { open = false, label = '생각 과정' } = {}) {
    const body = h('div', { class: 'think-body' }, text);
    const summary = h('summary', null, label);
    const el = h('details', { class: 'think', open }, summary, body);
    return { el, body, summary };
  }

  function statsLine(m) {
    const parts = [];
    const s = m.stats;
    if (s?.evalTokens) parts.push(`${s.evalTokens} 토큰`);
    if (s?.tokensPerSec) parts.push(`${s.tokensPerSec.toFixed(1)} tok/s`);
    if (m.elapsedMs) parts.push(fmtDuration(m.elapsedMs));
    if (s?.loadMs > 1500) parts.push(`모델 로드 ${fmtDuration(s.loadMs)}`);
    // 모델을 올린 답에만 적는다(그 뒤로는 리소스 칸에 나온다)
    if (s?.ssd && s.loadMs > 0) parts.push(`RAM이 모자라 ${fmtBytes(s.ssd, 0)}는 SSD에서 읽음(다른 프로그램을 닫고 모델을 내렸다 다시 올리면 빨라집니다)`);
    if (m.stopped) parts.push('중단됨');
    if (s?.answerNow) parts.push('생각이 길어 중간에 답으로 넘어감');
    // 생각은 다음 요청에 다시 보내지 않으므로, 생각이 있었던 답은 "계속"으로 이어 쓸 자리가 생긴다
    if (s?.doneReason === 'length') parts.push('길이 제한으로 끊김' + (m.content && m.thinking ? ' · "계속"이라고 보내면 이어서 씁니다' : ''));
    return parts.join(' · ');
  }

  // 답이 비었을 때 보여 줄 말
  function emptyNote(m) {
    if (m.stopped) return '(답을 쓰기 전에 중단됨)';
    if (m.stats?.doneReason === 'length') return '(컨텍스트가 가득 차 답을 쓰지 못했습니다. 대화 설정에서 컨텍스트 길이를 늘리거나, 새 대화에서 다시 물어보세요.)';
    return '(내용 없음)';
  }

  // ---------- 붙인 그림 · 영상 · 파일 ----------
  // 저장된 그림을 화면에 넣는다(보내기 전의 것은 _url 에 미리보기 주소가 있다)
  function storedImage(tab, file, url, props = {}) {
    const img = h('img', { alt: '', draggable: 'false', ...props });
    if (url) img.src = url;
    else
      api.attach
        .bytes(tab.id, file)
        .then((b) => {
          const u = URL.createObjectURL(new Blob([b], { type: file.endsWith('.png') ? 'image/png' : 'image/jpeg' }));
          img.addEventListener('load', () => URL.revokeObjectURL(u), { once: true });
          img.src = u;
        })
        .catch(() => img.replaceWith(h('span', { class: 'att-gone' }, '그림 없음')));
    return img;
  }

  function openAttachment(tab, a) {
    let body;
    if (a.kind === 'image') body = h('div', { class: 'att-view' }, storedImage(tab, a.file, a._url));
    else if (a.kind === 'video') {
      body = h(
        'div',
        null,
        h('p', { class: 'muted' }, '모델에게는 영상 대신 아래 장면들을 보냅니다. 소리는 보내지 않습니다.'),
        h('div', { class: 'att-frames' }, a.frames.map((f, i) => h('figure', null, storedImage(tab, f.file, a._urls?.[i]), h('figcaption', null, a.seconds && a.seconds < 10 ? (f.t || 0).toFixed(1) + '초' : clock(f.t || 0)))))
      );
    } else {
      const pre = h('pre', { class: 'att-text' }, '읽는 중…');
      const show = (t) => (pre.textContent = t.length > 200000 ? t.slice(0, 200000) + '\n… (여기까지만 보여 줍니다)' : t);
      if (a._text) show(a._text);
      else api.attach.bytes(tab.id, a.file).then((b) => show(new TextDecoder().decode(b)), () => show('(저장된 글을 찾지 못했습니다)'));
      body = h('div', null, h('p', { class: 'muted' }, '파일에서 꺼낸 글입니다. 모델은 이 글을 읽습니다. 그림과 서식은 빠져 있습니다.' + (a.note ? ' ' + a.note + '.' : '')), pre);
    }
    modal({ title: a.name, width: a.kind === 'file' ? 760 : 900, body, actions: [{ label: '닫기', value: true, kind: 'primary' }] });
  }

  function attachmentsEl(tab, list) {
    return h(
      'div',
      { class: 'msg-atts' },
      list.map((a) => {
        const open = () => openAttachment(tab, a);
        if (a.kind === 'image') return h('button', { class: 'att-img', type: 'button', title: a.name + ' — 눌러서 크게 보기', onClick: open }, storedImage(tab, a.file, a._url));
        if (a.kind === 'video') {
          return h(
            'button',
            { class: 'att-img video', type: 'button', title: a.name + ' — 눌러서 보낸 장면 보기', onClick: open },
            storedImage(tab, a.frames[0].file, a._urls?.[0]),
            h('span', { class: 'att-badge' }, icon('video', 12), `${clock(a.seconds || 0)} · 장면 ${a.frames.length}장`)
          );
        }
        return h('button', { class: 'att-file', type: 'button', title: '눌러서 모델이 읽는 글 보기', onClick: open }, icon('file', 18), h('span', { class: 'att-name' }, a.name), h('span', { class: 'att-sub' }, docSub(a)));
      })
    );
  }

  const isMedia = (x) => x.kind === 'image' || x.kind === 'video';

  // 그림을 읽는 파일이 있는지 알아본다(그림을 붙였을 때만 — Hugging Face 에 묻는다)
  async function checkVision(name) {
    if (['checking', 'ready', 'pulling'].includes(visionOf(name).state)) return;
    visions.set(name, { state: 'checking' });
    drawStrips();
    try {
      visions.set(name, await api.attach.visionInfo(name));
    } catch (e) {
      visions.set(name, { state: 'error', why: e.message });
    }
    if (!disposed) drawStrips();
  }

  // 그림이 든 대화인데 이 모델에 그림을 읽는 파일이 없다(다른 모델에서 옮겨 왔거나, 모델을 지웠다 다시 설치했다):
  // 새로 붙인 것이 없어도 입력창 위에서 받을 수 있게 한다
  function askVision(tab) {
    if (!tab.session.messages.some((x) => (x.attachments || []).some(isMedia)) || visionOf(modelOf(tab)).state === 'ready') return;
    tab.askedVision = true;
    checkVision(modelOf(tab));
    drawStrip(tab);
  }

  async function pullVision(name) {
    visions.set(name, { ...visionOf(name), state: 'pulling', percent: 0 });
    drawStrips();
    try {
      await api.attach.visionPull(name);
    } catch (e) {
      visions.set(name, { state: 'error', why: e.message });
      drawStrips();
    }
  }

  function drawStrips() {
    for (const t of tabs.values()) drawStrip(t);
  }

  function visionNote(name) {
    const v = visionOf(name);
    const row = (cls, ...kids) => h('div', { class: 'vision-note ' + cls }, kids);
    if (v.state === 'checking') return row('', h('span', { class: 'spinner tiny' }), h('span', null, '이 모델이 그림을 볼 수 있는지 확인하는 중…'));
    if (v.state === 'available') {
      return row(
        'warn',
        h('span', null, `이 모델이 그림을 보려면 추가 파일이 필요합니다(${fmtBytes(v.size)}, 한 번만 받으면 됩니다).`),
        h('button', { class: 'btn small primary', type: 'button', dataset: { act: 'vision-pull' }, title: `${v.repo} 의 ${v.file} (Hugging Face)`, onClick: () => pullVision(name) }, icon('download', 13), '받기')
      );
    }
    if (v.state === 'pulling') {
      return row(
        '',
        h('span', { class: 'spinner tiny' }),
        h('span', null, `${v.phase === 'offline' ? '연결이 끊겨 기다리는' : v.phase === 'verify' ? '그림을 읽는 파일을 확인하는' : '그림을 읽는 파일을 받는'} 중… ${Math.floor(v.percent || 0)}%${v.total ? ` (${fmtBytes(v.completed)} / ${fmtBytes(v.total)})` : ''}`),
        h('button', { class: 'btn small ghost', type: 'button', onClick: () => api.attach.visionCancel(name).catch(() => {}) }, '취소')
      );
    }
    if (v.state === 'none') return row('bad', h('span', null, v.why));
    if (v.state === 'error') return row('bad', h('span', null, '그림을 읽는 파일을 받지 못했습니다: ' + v.why), h('button', { class: 'btn small', type: 'button', onClick: () => checkVision(name) }, '다시 확인'));
    return null;
  }

  // 입력창 위의 첨부 줄
  function drawStrip(tab) {
    // askedVision: 그림이 든 질문을 옮겨 왔는데 이 모델에 그림을 읽는 파일이 없다 — 붙인 것이 없어도 받으라고 알린다
    if (visionOf(modelOf(tab)).state === 'ready') tab.askedVision = false;
    tab.strip.hidden = !tab.drafts.length && !tab.askedVision;
    if (tab.strip.hidden) return void clear(tab.strip);
    patch(
      tab.strip,
      !tab.drafts.length ? null : h(
        'div',
        { class: 'draft-list' },
        tab.drafts.map((d) =>
          h(
            'div',
            { class: 'draft' + (d.busy ? ' busy' : ''), title: d.note ? d.name + '\n' + d.note : d.name },
            d.thumb ? h('img', { src: d.thumb, alt: '' }) : h('span', { class: 'draft-ic' }, d.busy ? h('span', { class: 'spinner tiny' }) : icon('file', 18)),
            h('div', { class: 'draft-text' }, h('div', { class: 'draft-name' }, d.name), h('div', { class: 'draft-sub' }, d.busy ? '읽는 중…' : d.sub)),
            h('button', { class: 'icon-btn', type: 'button', title: '빼기', onClick: () => removeDraft(tab, d) }, icon('close', 12))
          )
        )
      ),
      tab.askedVision || tab.drafts.some(isMedia) ? visionNote(modelOf(tab)) : null
    );
  }

  function removeDraft(tab, d) {
    tab.drafts = tab.drafts.filter((x) => x !== d);
    release(d);
    drawStrip(tab);
    tab.input.focus();
  }

  async function attachFiles(tab, files) {
    const list = [...files];
    const room = MAX_ATTACH - tab.drafts.length;
    if (list.length > room) toast(`한 번에 ${MAX_ATTACH}개까지 붙일 수 있습니다.`, 'error');
    const added = list.slice(0, Math.max(0, room)).map((file) => ({ file, d: { busy: true, name: file.name || '붙여넣은 그림' } }));
    tab.drafts.push(...added.map((x) => x.d));
    drawStrip(tab);
    // 하나씩 차례로(큰 영상 여러 개를 한꺼번에 풀지 않게)
    for (const { file, d } of added) {
      if (!tab.drafts.includes(d)) continue; // 읽기 전에 뺐다
      try {
        const r = await prepare(file);
        if (disposed || !tab.drafts.includes(d)) {
          release(r);
          continue;
        }
        Object.assign(d, r, { busy: false });
        if (isMedia(d)) checkVision(modelOf(tab));
      } catch (e) {
        tab.drafts = tab.drafts.filter((x) => x !== d);
        toast(`${d.name}: ${e.message}`, 'error', 7000);
      }
      drawStrip(tab);
    }
  }

  // 보낸 직후 화면에 그릴 모양(저장된 항목과 같은 필드에 미리보기 주소를 더한 것)
  const shownOf = (d) =>
    d.kind === 'image'
      ? { kind: 'image', name: d.name, _url: d.thumb }
      : d.kind === 'video'
      ? { kind: 'video', name: d.name, seconds: d.payload.seconds, frames: d.payload.frames.map((f) => ({ t: f.t })), _urls: d.thumbs.map((t) => t.url) }
      : { kind: 'file', name: d.name, format: d.payload.format, pages: d.payload.pages, total: d.payload.total, note: d.payload.note, _text: d.payload.text };

  function messageEl(tab, m) {
    if (m.role === 'user') {
      return h('div', { class: 'msg user' }, m.attachments?.length ? attachmentsEl(tab, m.attachments) : null, m.content ? h('div', { class: 'bubble' }, m.content) : null);
    }
    const el = h('div', { class: 'msg assistant' });
    if (m.thinking) el.appendChild(thinkBlock(m.thinking).el);
    el.appendChild(m.content ? renderMarkdown(m.content) : h('div', { class: 'md muted' }, emptyNote(m)));
    const copyBtn = h('button', { class: 'icon-btn', title: '답변 복사' }, icon('copy', 14));
    copyBtn.addEventListener('click', () => copyText(m.content, copyBtn));
    const other = m.content ? h('button', { class: 'icon-btn ask-other', title: '다른 모델에게 — 같은 질문을 하거나 이 답을 넘깁니다', onClick: () => askOther(tab, m) }, icon('swap', 14)) : null;
    const regen = h('button', { class: 'icon-btn regen', title: '다시 생성', onClick: () => regenerate(tab) }, icon('refresh', 14));
    const noSearch = m.noSearch
      ? h('span', { class: 'tag warn mini', title: '웹 검색이 켜져 있지만 모델이 검색 도구를 쓰지 않고 기억으로 답했습니다. 최신 정보나 출처 주소는 틀릴 수 있습니다.' }, '검색 없이 답함')
      : null;
    const cut = m.fileCut
      ? h('span', { class: 'tag warn mini', title: `붙인 파일이 길어 파일마다 앞의 ${m.fileCut.sent.toLocaleString('ko')}자만 보냈습니다(가장 긴 파일은 ${m.fileCut.total.toLocaleString('ko')}자). 대화 설정에서 컨텍스트 길이를 늘리면 더 많이 읽습니다.` }, `파일 앞부분만 읽음(${Math.max(1, Math.round((m.fileCut.sent / m.fileCut.total) * 100))}%)`)
      : null;
    const oldCut = m.oldMediaCut ? h('span', { class: 'tag warn mini', title: '대화가 길어 예전에 붙인 그림은 빼고 가장 최근에 붙인 것만 보냈습니다.' }, '최근 그림만 봄') : null;
    el.appendChild(h('div', { class: 'msg-foot' }, noSearch, cut, oldCut, h('span', { class: 'msg-stats' }, statsLine(m)), copyBtn, other, regen));
    return el;
  }

  // 도구 호출 카드. 결과·승인 요청이 오면 같은 카드가 갱신된다.
  function toolCard(tab, call) {
    const statusEl = h('span', { class: 'tool-status' });
    const argsText = call.name === 'write_file' ? String(call.args?.content ?? '') : call.name === 'edit_file' ? `- ${call.args?.old_text ?? ''}\n+ ${call.args?.new_text ?? ''}` : '';
    const argsEl = argsText ? h('pre', { class: 'tool-pre' }, argsText.length > 4000 ? argsText.slice(0, 4000) + '\n… (이하 생략)' : argsText) : null;
    const approvalBox = h('div', { class: 'approval', hidden: true });
    const resultEl = h('pre', { class: 'tool-pre result', hidden: true });
    const body = h('div', { class: 'tool-body', hidden: true }, approvalBox, argsEl, resultEl);
    const head = h(
      'button',
      { class: 'tool-head', type: 'button', title: '눌러서 자세히 보기', onClick: () => (body.hidden = !body.hidden) },
      icon(TOOL_ICON[call.name] || 'settings', 14),
      h('span', { class: 'tool-label' }, TOOL_LABEL[call.name] || call.name),
      h('span', { class: 'tool-target' }, toolTarget(call.name, call.args)),
      statusEl
    );
    const el = h('div', { class: 'tool-card' }, head, body);
    const card = {
      el,
      status: 'pending',
      setStatus(st) {
        card.status = st;
        el.className = 'tool-card ' + st;
        clear(statusEl);
        if (st === 'running') statusEl.appendChild(h('span', { class: 'spinner tiny' }));
        statusEl.appendChild(document.createTextNode(STATUS_TEXT[st] || st));
      },
      setResult(m) {
        approvalBox.hidden = true;
        clear(approvalBox);
        if (argsEl) argsEl.hidden = false;
        resultEl.hidden = false;
        resultEl.textContent = m.content || '';
        card.setStatus(m.denied ? 'denied' : m.ok ? 'done' : 'error');
        if (card.status !== 'done') body.hidden = card.status === 'denied';
        else if (card.wasAsked) body.hidden = true;
      },
      askApproval(p) {
        card.wasAsked = true;
        card.setStatus('awaiting');
        const pv = p.preview || {};
        const decide = (decision) => {
          for (const b of approvalBox.querySelectorAll('button')) b.disabled = true;
          if (decision === 'always') {
            tab.auto.add(p.kind);
            tab.refreshAgent();
          }
          tab.attention = false;
          renderTabs();
          api.agent.respond(p.callId, decision).catch(() => {});
          approvalBox.hidden = true;
          if (argsEl) argsEl.hidden = false;
          if (decision !== 'deny') card.setStatus('running');
        };
        add(
          clear(approvalBox),
          h('div', { class: 'approval-title' }, pv.title || TOOL_LABEL[p.name] || p.name, pv.note ? h('span', { class: 'muted' }, ' · ' + pv.note) : null),
          pv.error ? h('div', { class: 'note bad' }, pv.error) : null,
          pv.before != null ? h('div', { class: 'diff' }, h('div', { class: 'diff-label' }, '변경 전'), h('pre', { class: 'tool-pre del' }, pv.before), h('div', { class: 'diff-label' }, '변경 후'), h('pre', { class: 'tool-pre add' }, pv.after)) : null,
          pv.detail != null ? h('pre', { class: 'tool-pre' }, pv.detail) : null,
          h(
            'div',
            { class: 'approval-actions' },
            h('button', { class: 'btn primary small', onClick: () => decide('allow') }, '허용'),
            p.noAlways ? null : h('button', { class: 'btn small', title: '이 대화가 끝날 때까지(또는 앱을 끌 때까지) 같은 종류의 작업을 묻지 않습니다', onClick: () => decide('always') }, ALWAYS_LABEL[p.kind] || ALWAYS_LABEL.write),
            h('button', { class: 'btn small ghost danger-text', onClick: () => decide('deny') }, '거부')
          )
        );
        approvalBox.hidden = false;
        if (argsEl) argsEl.hidden = true;
        body.hidden = false;
      },
    };
    card.setStatus('pending');
    tab.cards.set(call.id, card);
    return el;
  }

  // 도구를 호출한 중간 단계 메시지
  function stepEl(tab, m) {
    const el = h('div', { class: 'msg assistant step' });
    if (m.thinking) el.appendChild(thinkBlock(m.thinking).el);
    if (m.content && m.content.trim()) el.appendChild(renderMarkdown(m.content));
    el.appendChild(h('div', { class: 'tool-list' }, (m.toolCalls || []).map((c) => toolCard(tab, c))));
    return el;
  }

  function errorEl(text) {
    return h('div', { class: 'msg error' }, h('strong', null, '오류: '), text);
  }

  function renderMessages(tab) {
    tab.drawn = true;
    clear(tab.msgs);
    const list = tab.session.messages.filter((m) => m.role !== 'system');
    if (!list.length) {
      tab.msgs.appendChild(
        h('div', { class: 'chat-empty' }, h('div', { class: 'chat-empty-title', title: modelOf(tab) }, shortModel(modelOf(tab))), h('div', null, '무엇이든 물어보세요. Enter로 보내고, Shift+Enter로 줄을 바꿉니다.'), h('div', null, '그림 · 영상 · 문서는 끌어다 놓거나 클립 단추로 붙입니다. 캡처한 그림은 Ctrl+V 로 붙여넣으세요.'), h('div', { class: 'chat-empty-note' }, '글로 대화하는 모델(LLM)이라 그림을 그리지는 못합니다. 그림은 ', h('button', { class: 'link', type: 'button', onClick: () => navigate('home', { kind: 'image' }) }, '[이미지 생성]'), ' 에서 그립니다.'))
      );
      return;
    }
    tab.cards.clear();
    for (const m of list) {
      if (m.role === 'tool') {
        tab.cards.get(m.callId)?.setResult(m);
      } else if (m.role === 'assistant' && m.toolCalls?.length) {
        tab.msgs.appendChild(stepEl(tab, m));
      } else {
        tab.msgs.appendChild(messageEl(tab, m));
      }
    }
    if (!tab.streaming) stopOpenCards(tab);
  }

  // 결과 없이 남은 도구 카드(중간에 멈춘 경우)를 '중단됨'으로 표시
  function stopOpenCards(tab) {
    for (const card of tab.cards.values()) {
      if (['pending', 'awaiting', 'running'].includes(card.status)) card.setStatus('stopped');
    }
  }

  function updateComposer(tab) {
    tab.sendBtn.hidden = tab.streaming;
    tab.stopBtn.hidden = !tab.streaming;
    tab.root.classList.toggle('streaming', tab.streaming);
    tab.refreshAgent();
  }

  // ---------- 에이전트 설정(대화별) ----------
  async function saveAgent(tab, next) {
    try {
      await api.sessions.update(tab.id, { agent: next });
      tab.session.agent = next;
      localStorage.setItem('agentDefaults', JSON.stringify(next));
    } catch (e) {
      toast('에이전트 설정을 저장하지 못했습니다: ' + e.message, 'error');
    }
    tab.refreshAgent();
  }

  async function pickFolder(tab) {
    try {
      return await api.agent.pickFolder(tab.session.agent?.cwd || loadAgentDefaults().cwd || '');
    } catch (e) {
      toast('폴더를 선택하지 못했습니다: ' + e.message, 'error');
      return null;
    }
  }

  async function toggleAgent(tab) {
    if (tab.streaming) return;
    const cur = tab.session.agent || { enabled: false, cwd: '' };
    if (cur.enabled) return saveAgent(tab, { enabled: false, cwd: cur.cwd, web: !!cur.web });
    if (!canTools(modelOf(tab))) {
      toast('이 모델은 에이전트로 쓸 수 없습니다. LLM 순위의 [필터]에서 기능을 "웹 검색 · 에이전트"로 고르면 쓸 수 있는 모델이 나옵니다.', 'error', 6000);
      return;
    }
    let cwd = cur.cwd || loadAgentDefaults().cwd;
    if (!cwd) {
      cwd = await pickFolder(tab);
      if (!cwd) return;
    }
    await saveAgent(tab, { enabled: true, cwd, web: !!cur.web });
  }

  async function changeFolder(tab) {
    if (tab.streaming) return;
    const cwd = await pickFolder(tab);
    if (cwd) await saveAgent(tab, { enabled: true, cwd, web: !!tab.session.agent?.web });
  }

  // 웹 검색 범위 설정: 키 없음 = 위키백과만, Ollama API 키 = 웹 전체
  async function openWebSettings() {
    const input = h('input', { class: 'input', type: 'password', placeholder: 'Ollama API 키 붙여넣기', autocomplete: 'off', spellcheck: 'false' });
    const body = h(
      'div',
      null,
      h(
        'div',
        { class: 'info-body' },
        h('p', null, h('strong', null, webInfo.hasKey ? '지금: 웹 전체를 검색합니다' : '지금: 위키백과만 검색합니다'), webInfo.source === 'env' ? ' (환경 변수 OLLAMA_API_KEY 사용 중)' : ''),
        h(
          'ul',
          null,
          h('li', null, h('strong', null, '키 없음'), ' — 위키백과(한국어·영어) 문서만 검색합니다. 뉴스·가격·최신 소식은 찾지 못합니다.'),
          h('li', null, h('strong', null, 'Ollama API 키'), ' — 웹 전체를 검색합니다. 무료 Ollama 계정으로 키를 만들 수 있습니다. 검색어와 일부 페이지 주소가 ollama.com 으로 전송됩니다.')
        ),
        h('p', null, h('button', { class: 'link', type: 'button', onClick: () => api.openExternal('https://ollama.com/settings/keys') }, '키 만드는 페이지 열기 (ollama.com/settings/keys)'))
      ),
      h('div', { class: 'form' }, h('label', null, 'Ollama API 키', input, h('span', { class: 'hint' }, '키는 이 PC에만, Windows 계정으로 암호화해 저장합니다. 저장할 때 검색을 한 번 해 보고 확인합니다.')))
    );
    const actions = [{ label: '취소', value: false }];
    if (webInfo.source === 'app') actions.push({ label: '저장된 키 삭제', value: 'clear' });
    actions.push({ label: '저장', value: 'save', kind: 'primary' });
    setTimeout(() => input.focus(), 0);
    const v = await modal({ title: '웹 검색 설정', width: 540, body, actions });
    try {
      if (v === 'save') {
        const key = input.value.trim();
        if (!key) return;
        toast('키를 확인하는 중…');
        webInfo = await api.web.setKey(key);
        toast('키를 저장했습니다. 이제 웹 전체를 검색합니다.', 'ok');
      } else if (v === 'clear') {
        webInfo = await api.web.clearKey();
        toast('저장된 키를 지웠습니다. 위키백과만 검색합니다.');
      }
    } catch (e) {
      toast('키를 저장하지 못했습니다: ' + e.message, 'error', 7000);
    }
    for (const t of tabs.values()) t.refreshAgent();
  }

  async function toggleWeb(tab) {
    if (tab.streaming) return;
    const cur = tab.session.agent || { enabled: false, cwd: '' };
    if (!cur.web && !canTools(modelOf(tab))) {
      toast('이 모델은 웹 검색을 쓸 수 없습니다. LLM 순위의 [필터]에서 기능을 "웹 검색 · 에이전트"로 고르면 쓸 수 있는 모델이 나옵니다.', 'error', 5000);
      return;
    }
    await saveAgent(tab, { enabled: !!cur.enabled, cwd: cur.cwd || '', web: !cur.web });
  }

  //   follow: 맨 아래로 내려가 새 글을 따라갈지. 위로 올려 읽는 중이면(도구를 쓰는 사이사이) 건드리지 않는다
  function startLive(tab, statusText, { follow = true } = {}) {
    const think = thinkBlock('', { open: true, label: '생각하는 중…' });
    think.el.hidden = true;
    const host = h('div', { class: 'md' });
    const status = h('div', { class: 'live-status' }, h('span', { class: 'spinner tiny' }), h('span', null, statusText || '응답을 기다리는 중… (처음엔 모델을 불러오느라 시간이 걸릴 수 있습니다)'));
    const el = h('div', { class: 'msg assistant live' }, think.el, host, status);
    tab.msgs.querySelector('.chat-empty')?.remove();
    tab.msgs.appendChild(el);
    tab.live = { el, think, md: liveMarkdown(host), status, text: '', thinking: '', timer: null, collapsed: false, startedAt: Date.now() };
    if (!follow) return;
    tab.pinned = true;
    scrollBottom(tab);
  }

  // 받는 중인 답을 다시 그리는 간격. 다시 그릴 끝부분(liveMarkdown)이 길수록 벌린다 — 아주 긴 코드 하나를 쓰는 중이면 그 전체를 매번 다시 그린다
  const liveDelay = (live) => Math.min(400, 70 + Math.floor(live.md.left() / 150));

  function renderLive(tab) {
    const live = tab.live;
    if (!live) return;
    live.timer = null;
    if (live.thinking) {
      live.think.el.hidden = false;
      const box = live.think.body;
      const atEnd = !live.seen || box.scrollHeight - box.scrollTop - box.clientHeight < 8; // 위로 올려 읽는 중이면 그 자리에 둔다(가려져 있던 동안에는 자리를 알 수 없다: 끝으로)
      live.seen = box.clientHeight > 0;
      box.firstChild.appendData(live.thinking.slice(box.firstChild.data.length));
      if (tab.pinned && !live.text && atEnd) box.scrollTop = box.scrollHeight;
    }
    if (live.text) {
      if (!live.collapsed && live.thinking) {
        live.collapsed = true;
        live.think.el.open = false;
        live.think.summary.textContent = `생각 과정 (${fmtDuration(Date.now() - live.startedAt)})`;
      }
      live.md.draw(live.text); // 달라진 곳만 바꾼다: 쓰는 중에도 앞의 코드를 [복사]하거나 글을 고를 수 있게
    }
    // 생각이 나온 뒤에 온 진행 문구("…답을 쓰는 중")는 답이 나올 때까지 둔다
    if (live.text || (live.thinking && !live.stickyStatus)) live.status.hidden = true;
    if (tab.pinned) scrollBottom(tab);
  }

  function endLive(tab) {
    if (tab.live) {
      if (tab.live.timer) clearTimeout(tab.live.timer);
      tab.live.el.remove();
      tab.live = null;
    }
  }

  async function send(tab) {
    const text = tab.input.value.trim();
    const drafts = tab.drafts;
    if ((!text && !drafts.length) || tab.streaming) return;
    if (drafts.some((d) => d.busy)) {
      toast('붙인 파일을 아직 읽는 중입니다. 잠시 뒤에 보내세요.');
      return;
    }
    const vision = visionOf(modelOf(tab));
    if (drafts.some(isMedia) && vision.state !== 'ready') {
      const say = { pulling: '그림을 읽는 파일을 받는 중입니다. 다 받은 뒤에 보내세요.', checking: '이 모델이 그림을 볼 수 있는지 확인하는 중입니다. 잠시 뒤에 보내세요.', available: '이 모델이 그림을 보려면 추가 파일이 필요합니다. 입력창 위의 [받기]를 눌러 주세요.', unknown: '이 모델이 그림을 볼 수 있는지 확인하는 중입니다. 잠시 뒤에 보내세요.', error: '이 모델이 그림을 볼 수 있는지 확인하지 못했습니다. 입력창 위의 [다시 확인]을 눌러 주세요.' };
      toast(say[vision.state] || '이 모델은 그림을 볼 수 없습니다. 그림을 빼고 보내세요.', 'error', 5000);
      return;
    }
    if (noEngine(modelOf(tab))) {
      toast('엔진이 아직 설치되지 않았습니다. 모델 목록 화면에서 엔진을 내려받으세요.', 'error', 5000);
      return;
    }
    if (agentOk() && tab.session.agent?.enabled && !tab.session.agent.cwd) {
      toast('에이전트 모드에는 작업 폴더가 필요합니다. 입력창 위에서 폴더를 선택하세요.', 'error');
      return;
    }
    tab.input.value = '';
    autoGrow(tab.input);
    tab.drafts = [];
    drawStrip(tab);
    tab.startedAt = performance.now();
    tab.streaming = true;
    updateComposer(tab);
    const userMsg = { role: 'user', content: text, ...(drafts.length ? { attachments: drafts.map(shownOf) } : {}), at: Date.now() };
    tab.session.messages.push(userMsg);
    tab.msgs.querySelector('.chat-empty')?.remove();
    const userEl = messageEl(tab, userMsg);
    tab.msgs.appendChild(userEl);
    startLive(tab);
    renderTabs();
    // [보내기] 단추를 눌러 보냈으면 초점이 그 단추에 있다가 단추가 숨으면서 사라진다: 바로 이어서 칠 수 있게 입력창에 둔다
    tab.input.focus();
    try {
      const r = await api.chat.send({ sessionId: tab.id, content: text, attachments: drafts.map((d) => d.payload) });
      // 이제 저장된 것으로 그린다(미리보기 주소는 놓는다)
      if (drafts.length && r.userMessage) {
        userMsg.attachments = r.userMessage.attachments;
        userEl.replaceWith(messageEl(tab, userMsg));
        drafts.forEach(release);
      }
      if (r.title) tab.session.title = r.title;
      renderTabs();
    } catch (e) {
      tab.streaming = false;
      endLive(tab);
      tab.session.messages.pop();
      tab.msgs.lastChild?.remove();
      tab.msgs.appendChild(errorEl(e.message));
      tab.input.value = text;
      tab.drafts = [...drafts, ...tab.drafts];
      drawStrip(tab);
      updateComposer(tab);
      renderTabs();
    }
  }

  // 저장된 대화를 다시 읽어 그대로 그린다. "다시 생성"이 새 답을 내지 못해 메인 프로세스가 이전 답을 되돌려 놓았을 때 쓴다
  // (화면은 이전 답을 이미 걷어 냈으므로, 다시 읽지 않으면 저장된 것과 달리 이전 답이 사라진 것처럼 보인다).
  async function reloadSession(tab) {
    try {
      const fresh = await api.sessions.get(tab.id);
      if (disposed || tabs.get(tab.id) !== tab) return;
      tab.session = fresh;
      renderMessages(tab);
    } catch {}
  }

  async function regenerate(tab) {
    if (tab.streaming) return;
    if (noEngine(modelOf(tab))) {
      toast('엔진이 아직 설치되지 않았습니다. 모델 목록 화면에서 엔진을 내려받으세요.', 'error', 5000);
      return;
    }
    const msgs = tab.session.messages;
    if (!msgs.some((m) => m.role === 'user')) return;
    while (msgs.length && msgs[msgs.length - 1].role !== 'user') msgs.pop();
    renderMessages(tab);
    tab.streaming = true;
    updateComposer(tab);
    startLive(tab);
    renderTabs();
    tab.input.focus();
    try {
      await api.chat.send({ sessionId: tab.id, regenerate: true });
    } catch (e) {
      // 시작도 못 했다(이미 응답 중, 작업 폴더 없음 등): 저장된 대화는 그대로이므로 걷어 낸 이전 답을 다시 보여 준다
      tab.streaming = false;
      endLive(tab);
      await reloadSession(tab);
      tab.msgs.appendChild(errorEl(e.message));
      askVision(tab);
      updateComposer(tab);
      renderTabs();
      if (tab.pinned) scrollBottom(tab);
    }
  }

  function autoGrow(ta) {
    ta.style.height = 'auto';
    ta.style.height = Math.min(220, ta.scrollHeight) + 'px';
  }

  async function openSettings(tab) {
    const s = tab.session;
    const sys = h('textarea', { class: 'input', rows: 5, placeholder: '예: 너는 간결하게 답하는 한국어 코딩 도우미야.' });
    sys.value = s.system || '';
    const ctx = h(
      'select',
      { class: 'select wide' },
      CTX_OPTIONS.map(([v, l]) => h('option', { value: String(v), selected: (s.numCtx || 0) === v }, l))
    );
    // 생각을 내보내더라도 끌 수 없는 모델(항상 생각)에는 선택지를 보이지 않는다
    const modelInfo = infoOf(modelOf(tab));
    const canThink = (modelInfo?.capabilities || []).includes('thinking') && modelInfo?.thinkingToggle !== false;
    const thinkSel = h(
      'select',
      { class: 'select wide' },
      h('option', { value: '', selected: s.think == null }, '모델 기본값'),
      h('option', { value: '1', selected: s.think === true }, '켜기'),
      h('option', { value: '0', selected: s.think === false }, '끄기')
    );
    const ok = await modal({
      title: '대화 설정',
      width: 500,
      body: h(
        'div',
        { class: 'form' },
        h('label', null, '시스템 프롬프트', sys),
        h(
          'label',
          null,
          '컨텍스트 길이',
          ctx,
          h('span', { class: 'hint' }, '길수록 긴 대화·문서를 기억하지만 메모리를 더 씁니다. VRAM이 모자라면 일부가 CPU로 넘어가 느려집니다.')
        ),
        canThink ? h('label', null, '추론(생각) 모드', thinkSel) : null
      ),
      actions: [
        { label: '취소', value: false },
        { label: '저장', value: true, kind: 'primary' },
      ],
    });
    if (ok !== true) return;
    const patch = { system: sys.value, numCtx: Number(ctx.value) || 0, think: thinkSel.value === '' ? null : thinkSel.value === '1' };
    try {
      await api.sessions.update(tab.id, patch);
      Object.assign(s, patch);
      tab.settingsBtn.classList.toggle('on', !!(s.system || s.numCtx || s.think != null));
      toast('설정을 저장했습니다. 다음 메시지부터 적용됩니다.', 'ok');
    } catch (e) {
      toast('저장 실패: ' + e.message, 'error');
    }
  }

  function createTab(session) {
    const msgs = h('div', { class: 'messages' });
    const input = h('textarea', { class: 'composer-input', rows: 1, placeholder: `${shortModel(session.model)} 에게 메시지 보내기` });
    const sendBtn = h('button', { class: 'btn primary send', title: '보내기 (Enter)' }, icon('send', 15));
    const stopBtn = h('button', { class: 'btn danger send', title: '생성 중지', hidden: true }, icon('stop', 15), '중지');
    const settingsBtn = h('button', { class: 'icon-btn settings' + (session.system || session.numCtx || session.think != null ? ' on' : ''), title: '대화 설정 (시스템 프롬프트 · 컨텍스트 길이)' }, icon('settings', 17));
    const attachBtn = h('button', { class: 'icon-btn settings attach', type: 'button', title: '그림 · 영상 · 파일 붙이기 (끌어다 놓기, Ctrl+V 도 됩니다)' }, icon('clip', 17));
    const picker = h('input', { type: 'file', multiple: true, hidden: true });
    const strip = h('div', { class: 'attach-strip', hidden: true });
    const dropHint = h('div', { class: 'drop-hint' }, icon('clip', 26), h('div', null, '여기에 놓으면 대화에 붙입니다'));
    const jump = h('button', { class: 'jump', hidden: true, title: '맨 아래로' }, '↓ 최신 메시지');
    const agentBtn = h('button', { class: 'chip toggle agent-toggle', type: 'button' }, icon('bot', 14), '에이전트');
    const folderText = h('span', { class: 'ellipsis' });
    const folderBtn = h('button', { class: 'chip toggle folder-chip', type: 'button' }, icon('folder', 14), folderText);
    const webBtn = h('button', { class: 'chip toggle web-toggle', type: 'button' }, icon('globe', 14), '웹 검색');
    const webModeBtn = h('button', { class: 'chip toggle web-mode', type: 'button', hidden: true });
    const autoBtn = h('button', { class: 'chip toggle auto-chip', type: 'button', hidden: true, title: '눌러서 자동 승인 해제' });
    const agentHint = h('span', { class: 'agent-hint' });
    const rootEl = h(
      'div',
      { class: 'chat' },
      msgs,
      h('div', { class: 'jump-anchor' }, jump),
      h(
        'div',
        { class: 'composer' },
        h('div', { class: 'composer-box' }, h('div', { class: 'composer-tools' }, agentBtn, folderBtn, webBtn, webModeBtn, autoBtn, agentHint), strip, h('div', { class: 'composer-row' }, settingsBtn, attachBtn, picker, input, sendBtn, stopBtn))
      ),
      dropHint
    );
    const tab = { id: session.id, session, root: rootEl, msgs, input, sendBtn, stopBtn, settingsBtn, streaming: false, live: null, pinned: true, lastStats: null, cards: new Map(), auto: new Set(), pendingCalls: null, attention: false, drafts: keptFiles.get(session.id) || [], strip, startedAt: -1e9 };
    keptFiles.delete(session.id);
    input.value = session.draft || '';
    tab.refreshAgent = () => {
      const a = tab.session.agent || { enabled: false, cwd: '' };
      const name = modelOf(tab);
      const supported = !infoOf(name) || canTools(name);
      const can = agentOk();
      const on = a.enabled && supported && can;
      agentBtn.hidden = !can;
      agentBtn.classList.toggle('on', on);
      agentBtn.disabled = tab.streaming;
      agentBtn.title = !supported
        ? '이 모델은 도구 호출을 지원하지 않습니다'
        : on
        ? '에이전트 모드 켜짐 — 모델이 작업 폴더의 파일을 읽고, 승인을 받아 파일을 쓰거나 명령을 실행합니다'
        : '에이전트 모드 켜기 — 모델이 작업 폴더에서 파일·명령 도구를 쓸 수 있게 합니다. 작고 분명한 수정에 알맞고, 큰 프로젝트를 통째로 맡기기는 어렵습니다';
      agentBtn.classList.toggle('unsupported', !supported);
      folderBtn.hidden = !on;
      folderBtn.disabled = tab.streaming;
      folderBtn.classList.toggle('warn', on && !a.cwd);
      folderText.textContent = a.cwd ? a.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || a.cwd : '작업 폴더 선택';
      folderBtn.title = a.cwd ? `작업 폴더: ${a.cwd}\n눌러서 변경` : '에이전트가 작업할 폴더를 선택하세요';
      const webOn = !!a.web && supported;
      webBtn.classList.toggle('on', webOn);
      webBtn.disabled = tab.streaming;
      webBtn.classList.toggle('unsupported', !supported);
      webBtn.title = !supported
        ? '이 모델은 도구 호출을 지원하지 않습니다'
        : webOn
        ? '웹 검색 켜짐 — 모델이 필요할 때 검색하고 페이지를 읽습니다. 검색어와 여는 주소는 인터넷으로 나갑니다'
        : '웹 검색 켜기 — 모델이 검색하고 웹 페이지를 읽을 수 있게 합니다';
      webModeBtn.hidden = !webOn;
      webModeBtn.disabled = tab.streaming;
      webModeBtn.textContent = webInfo.hasKey ? '웹 전체' : '위키백과만 · 키 설정';
      webModeBtn.classList.toggle('warn', !webInfo.hasKey);
      webModeBtn.title = webInfo.hasKey ? 'Ollama API 키로 웹 전체를 검색합니다. 눌러서 설정 변경' : '키가 없어 위키백과만 검색합니다. 눌러서 Ollama API 키를 넣으면 웹 전체를 검색합니다';
      autoBtn.hidden = !(on || webOn) || tab.auto.size === 0;
      autoBtn.textContent = '자동 승인: ' + [tab.auto.has('write') ? '파일 쓰기' : null, tab.auto.has('command') ? '명령' : null, tab.auto.has('web') ? '웹 페이지' : null].filter(Boolean).join(', ') + ' ✕';
      agentHint.textContent = !supported ? '이 모델은 웹 검색을 쓸 수 없습니다' : a.enabled && store.hw && !can ? `에이전트는 그래픽카드 메모리가 ${Math.round(Fit.AGENT_VRAM / Fit.GiB)}GB 이상인 PC에서만 됩니다` : '';
      input.placeholder = on ? '에이전트에게 작업 시키기 (예: 이 폴더의 README를 요약해줘)' : webOn ? `${shortModel(name)} 에게 메시지 보내기 (필요하면 웹을 검색합니다)` : `${shortModel(name)} 에게 메시지 보내기`;
    };
    agentBtn.addEventListener('click', () => toggleAgent(tab));
    webBtn.addEventListener('click', () => toggleWeb(tab));
    webModeBtn.addEventListener('click', () => openWebSettings());
    folderBtn.addEventListener('click', () => changeFolder(tab));
    autoBtn.addEventListener('click', async () => {
      await api.agent.resetAutoApprove(tab.id).catch(() => {});
      tab.auto.clear();
      tab.refreshAgent();
      toast('자동 승인을 해제했습니다');
    });
    api.agent
      .autoApprove(tab.id)
      .then((kinds) => {
        tab.auto = new Set(kinds);
        tab.refreshAgent();
      })
      .catch(() => {});
    const last = [...session.messages].reverse().find((m) => m.role === 'assistant' && m.stats);
    if (last) tab.lastStats = last.stats;

    attachBtn.addEventListener('click', () => picker.click());
    picker.addEventListener('change', () => {
      attachFiles(tab, picker.files);
      picker.value = ''; // 같은 파일을 다시 고를 수 있게
      input.focus();
    });
    input.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files || [])];
      // Excel · Word 에서 복사하면 글과 그림이 함께 온다: 글이 있으면 글을 붙여넣는다
      if (!files.length || e.clipboardData.getData('text/plain')) return;
      e.preventDefault();
      attachFiles(tab, files);
    });
    let dragDepth = 0;
    const carries = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
    rootEl.addEventListener('dragenter', (e) => {
      if (carries(e) && ++dragDepth === 1) rootEl.classList.add('dropping');
    });
    rootEl.addEventListener('dragleave', (e) => {
      if (carries(e) && --dragDepth <= 0) {
        dragDepth = 0;
        rootEl.classList.remove('dropping');
      }
    });
    rootEl.addEventListener('drop', (e) => {
      if (!carries(e)) return;
      dragDepth = 0;
      rootEl.classList.remove('dropping');
      attachFiles(tab, e.dataTransfer.files);
      input.focus();
    });
    input.addEventListener('input', () => {
      autoGrow(input);
      if (tab.pinned) scrollBottom(tab); // 입력창이 커지며 답의 끝을 가리지 않게
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        send(tab);
      }
    });
    sendBtn.addEventListener('click', () => send(tab));
    stopBtn.addEventListener('click', () => {
      // [보내기]를 두 번 누르면 두 번째 누름이 같은 자리에 나타난 이 단추에 떨어진다
      if (performance.now() - tab.startedAt < 500) return;
      api.chat.stop(tab.id).catch(() => {});
      input.focus(); // 이 단추는 곧 숨는다: 초점을 입력창으로 옮겨 둔다
    });
    settingsBtn.addEventListener('click', () => openSettings(tab));
    msgs.addEventListener('scroll', () => {
      const near = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 60;
      tab.pinned = near;
      jump.hidden = near;
    });
    jump.addEventListener('click', () => {
      tab.pinned = true;
      scrollBottom(tab);
    });
    tab.refreshAgent();
    if (tab.drafts.length) {
      if (tab.drafts.some(isMedia)) checkVision(modelOf(tab));
      drawStrip(tab);
    }
    return tab;
  }

  api.web
    .status()
    .then((st) => {
      webInfo = st;
      for (const t of tabs.values()) t.refreshAgent();
    })
    .catch(() => {});

  // ---------- 이벤트 ----------
  const offs = [
    api.on('chat:chunk', (p) => {
      const tab = tabs.get(p.sessionId);
      if (!tab || !tab.live) return;
      if (p.retract) {
        // 지금까지 본문으로 보여 준 것이 사실은 생각이었다: 지우고 생각 칸을 다시 편다(글은 p.thinking 에 실려 온다)
        const live = tab.live;
        live.text = '';
        live.md.reset();
        live.collapsed = false;
        live.think.el.open = true;
        live.think.summary.textContent = '생각하는 중…';
      }
      tab.live.text += p.content || '';
      tab.live.thinking += p.thinking || '';
      if (!tab.live.timer) tab.live.timer = setTimeout(() => renderLive(tab), liveDelay(tab.live));
    }),
    // 그림을 읽는 파일을 받는 진행 상태
    api.on('vision:progress', (p) => {
      if (!p.done) visions.set(p.name, { ...visionOf(p.name), ...p, state: 'pulling' });
      else if (p.ok) {
        visions.set(p.name, { state: 'ready' });
        toast(`이제 ${shortModel(p.name)} 이(가) 그림을 볼 수 있습니다.`, 'ok');
        infos.delete(p.name);
        loadInfo(p.name);
        // 다른 모델에서 옮겨 온 그림 질문이 이 파일을 기다리고 있었으면 이어서 묻는다
        for (const tab of tabs.values()) {
          const last = tab.session.messages[tab.session.messages.length - 1];
          if (modelOf(tab) === p.name && tab.askedVision && last && last.role === 'user') regenerate(tab);
        }
      } else if (p.cancelled) {
        visions.delete(p.name);
        checkVision(p.name);
      } else visions.set(p.name, { state: 'error', why: p.error });
      drawStrips();
    }),
    // 모델을 올리는 중, 다른 대화를 기다리는 중 같은 진행 상태 문구
    api.on('chat:status', (p) => {
      const tab = tabs.get(p.sessionId);
      if (!tab || !tab.live || !p.text) return;
      tab.live.status.lastChild.textContent = p.text;
      if (!tab.live.text) {
        tab.live.stickyStatus = !!tab.live.thinking;
        tab.live.status.hidden = false;
        if (tab.pinned) scrollBottom(tab);
      }
    }),
    api.on('agent:message', (p) => {
      const tab = tabs.get(p.sessionId);
      if (!tab) return;
      const m = p.message;
      tab.session.messages.push(m);
      if (m.role === 'assistant') {
        endLive(tab);
        tab.msgs.querySelector('.chat-empty')?.remove();
        tab.msgs.appendChild(stepEl(tab, m));
        tab.pendingCalls = new Set((m.toolCalls || []).map((c) => c.id));
      } else if (m.role === 'tool') {
        tab.cards.get(m.callId)?.setResult(m);
        if (tab.pendingCalls) {
          tab.pendingCalls.delete(m.callId);
          // 위로 올려 읽는 중이면 그 자리에 둔다(예전에는 도구를 한 번 쓸 때마다 맨 아래로 끌려 내려갔다)
          if (!tab.pendingCalls.size && tab.streaming && !tab.live) startLive(tab, '결과를 보고 다음 단계를 생각하는 중…', { follow: tab.pinned });
        }
      }
      if (tab.pinned) scrollBottom(tab);
    }),
    api.on('agent:approval', (p) => {
      const tab = tabs.get(p.sessionId);
      if (!tab) return;
      const card = tab.cards.get(p.callId);
      if (!card) {
        api.agent.respond(p.callId, 'deny').catch(() => {});
        return;
      }
      card.askApproval(p);
      tab.attention = true;
      renderTabs();
      card.el.scrollIntoView({ block: 'nearest' });
      if (activeId !== tab.id) toast(`"${tab.session.title}" 대화에서 승인을 기다리고 있습니다`);
    }),
    api.on('agent:tool', (p) => {
      const tab = tabs.get(p.sessionId);
      tab?.cards.get(p.callId)?.setStatus(p.status);
    }),
    api.on('chat:done', (p) => {
      const tab = tabs.get(p.sessionId);
      if (!tab) return;
      endLive(tab);
      tab.attention = false;
      tab.pendingCalls = null;
      stopOpenCards(tab);
      const finish = () => {
        // 대화를 다시 읽는 동안(restored)은 "응답 중"으로 둔다: 그 틈에 Enter 로 보낸 글이 다시 그리기에 지워지지 않게
        tab.streaming = false;
        if (disposed || tabs.get(tab.id) !== tab) return;
        if (p.message) {
          tab.session.messages.push(p.message);
          tab.msgs.appendChild(messageEl(tab, p.message));
        }
        if (p.error) (tab.msgs.appendChild(errorEl(p.error)), askVision(tab));
        // 한 글자도 나오기 전에 멈추면 질문만 남는다: 왜 답이 없는지 알린다("다시 생성"이면 이전 답이 돌아와 있다)
        else if (p.stopped && !p.message && !p.restored) toast('오류가 발생했습니다: 답이 나오기 전에 중지되었습니다.', 'error', 5000);
        if (p.stats) {
          tab.lastStats = p.stats;
          if (activeId === tab.id) monitor.setLastStats(p.stats);
        }
        updateComposer(tab);
        renderTabs();
        renderSessions();
        if (tab.pinned) scrollBottom(tab);
      };
      // restored: "다시 생성"이 새 답을 하나도 내지 못해 이전 답을 되돌려 놓았다 → 저장된 대로 다시 그린 뒤에 오류를 붙인다
      if (p.restored) reloadSession(tab).then(finish);
      else finish();
    }),
    api.on('sessions:changed', (p) => {
      if (p.removed && metas.some((m) => m.id === p.removed)) {
        metas = metas.filter((m) => m.id !== p.removed);
        renderSessions();
      }
      if (p.meta) {
        const i = metas.findIndex((m) => m.id === p.meta.id);
        if (i >= 0) metas.splice(i, 1);
        metas.unshift(p.meta);
        metas.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        const tab = tabs.get(p.meta.id);
        if (tab) tab.session.title = p.meta.title;
        renderTabs();
        renderSessions();
      }
    }),
    store.subscribe((what) => {
      if (what === 'update' && store.update?.state === 'installing') keepTexts(); // 곧 설치 프로그램이 앱을 끝낸다
      if (what === 'backend' || what === 'installed') renderMeta();
      if (what === 'installed') renderStrip();
      if (what === 'hw') {
        // 이 PC 의 사양을 알았다(켠 뒤 1~2초): 에이전트를 내줄지 이제 정해진다
        for (const tab of tabs.values()) tab.refreshAgent();
        renderMeta();
        renderSessions();
      }
    }),
  ];

  const onKey = (e) => {
    if (document.querySelector('.overlay')) return;
    if (e.ctrlKey && !e.shiftKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 't') {
        e.preventDefault();
        if (!e.repeat) newOnce();
      } else if (k === 'w') {
        e.preventDefault();
        if (activeId && !e.repeat) closeTab(activeId);
      } else if (k === 'tab' && order.length > 1) {
        e.preventDefault();
        activate(order[(order.indexOf(activeId) + 1) % order.length]);
      }
    }
  };
  document.addEventListener('keydown', onKey);
  // 대화 밖(목록 · 사이드바)에 놓은 파일을 창이 열어 버리지 않게 한다
  const noOpen = (e) => [...(e.dataTransfer?.types || [])].includes('Files') && e.preventDefault();
  document.addEventListener('dragover', noOpen);
  document.addEventListener('drop', noOpen);

  // 적어 둔 글을 남긴다(이 화면을 나갈 때, 앱을 닫을 때)
  function keepTexts() {
    for (const [id, tab] of tabs) keepText(id, tab.input.value);
  }
  // pagehide 는 늦다: 그때는 창이 이미 없어져 요청이 본체에 닿지 않는다
  const onClosing = () => {
    api.sessions.draftNow([...tabs].map(([id, tab]) => [id, tab.input.value]));
  };
  window.addEventListener('beforeunload', onClosing);

  // ---------- 시작 ----------
  moveOldTexts();
  renderMeta();
  renderTabs();
  applyMonitor();
  loadInfo(model);
  (async () => {
    await loadSessions();
    if (disposed) return;
    // 지난번에 열어 둔 탭 복원
    const wanted = model; // 이 모델로 들어왔다
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(tabsKey) || 'null');
      if (!saved) {
        // 0.8.0 까지는 모델마다 따로 적어 두었다: 한데 모은다
        const old = Object.keys(localStorage).filter((k) => k.startsWith('tabs:'));
        saved = { open: [...new Set(old.flatMap((k) => JSON.parse(localStorage.getItem(k) || '{}').open || []))], active: (JSON.parse(localStorage.getItem('tabs:' + model) || '{}') || {}).active };
      }
    } catch {}
    const ids = (saved?.open || []).filter((id) => metas.some((m) => m.id === id));
    for (const id of ids) await openSession(id, { focus: false });
    if (disposed) return;
    restoring = false;
    persistTabs();
    // 탭을 되살리는 사이에 사용자가 이미 다른 대화를 열었으면 그것을 그대로 둔다(예전에는 지난번 탭으로 도로 넘어갔다)
    if (activeId) return;
    // 들어온 모델의 탭을 연다. 그 모델의 열린 탭이 없으면 그 모델의 첫 화면(최근 대화)을 보여 준다
    const own = ids.filter((id) => tabs.get(id) && modelOf(tabs.get(id)) === wanted);
    const target = own.includes(saved?.active) ? saved.active : own[own.length - 1];
    if (target) activate(target);
    else renderLanding();
  })();

  const tick = setInterval(() => {
    for (const el of root.querySelectorAll('.session-sub[data-at]')) el.textContent = `${timeAgo(Number(el.dataset.at))} · 메시지 ${el.dataset.count}개`;
  }, 60000);

  return () => {
    if ([...tabs.values()].some((t) => t.streaming)) toast('대화 화면을 나와서 쓰던 답을 멈췄습니다. 여기까지 쓴 것은 저장했습니다.', 'info', 6000);
    disposed = true;
    persistTabs();
    keepTexts();
    window.removeEventListener('beforeunload', onClosing);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('dragover', noOpen);
    document.removeEventListener('drop', noOpen);
    for (const off of offs) off();
    for (const tab of tabs.values()) {
      if (tab.streaming) api.chat.stop(tab.id).catch(() => {});
      if (tab.live?.timer) clearTimeout(tab.live.timer);
      const ready = tab.drafts.filter((d) => !d.busy);
      if (ready.length) keptFiles.set(tab.id, ready);
    }
    monitor.dispose();
    clearInterval(tick);
  };
}

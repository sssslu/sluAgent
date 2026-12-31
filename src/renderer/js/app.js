import { api, h, clear, patch, icon, toast, modal, normName, fmtNum, fmtLeft, fmtBytes } from './util.js';
import { mountHome } from './home.js';
import { mountWorkspace } from './workspace.js';
import { mountMediaHome } from './media-home.js';
import { mountStudio } from './studio.js';
import { mountStudioAudio } from './studio-audio.js';
import { KINDS, engineOf } from './kinds.js';

// 앱 전역 상태. 화면(view)들은 store.subscribe 로 변경을 받아 다시 그린다.
export const store = {
  // 엔진 상태. ready = 모델 목록·설치를 쓸 수 있음, canChat = 엔진 파일이 있어 대화 가능, action = 사용자가 해야 할 일
  backend: { label: '엔진', ready: false, canChat: false, version: null, action: null, engine: null, checked: false },
  hw: null, // 이 PC 의 그래픽카드·RAM·CPU 와 모델이 쓸 수 있는 메모리(budget). 알아내는 데 1~2초 걸린다
  installed: [], // 설치된 모델
  installedLoaded: false,
  pulls: new Map(), // name -> 진행 상태
  pullErrors: new Map(), // name -> 마지막 설치가 실패한 이유. 다시 설치하거나 알림을 닫을 때까지 화면에 남긴다
  pullLeft: new Map(), // name -> 실패한 설치가 남긴 바이트(다시 설치하면 이어받는다)
  recs: null,
  recsStatus: { loading: false, message: '', error: null },
  engineProgress: null, // 내장 엔진을 내려받는 중일 때의 진행 상태
  sessionCounts: {},
  update: null, // 앱 업데이트 상태(main 의 updater.js)
  // 이미지 · 영상 · 소리 쪽 상태
  media: {
    engines: {}, // 엔진 id('sd' · 'audio') -> 설치 상태
    enginesLoaded: false,
    engineProgress: {}, // 엔진 id -> 내려받는 중일 때의 진행 상태
    models: [], // 설치된 모델(모든 종류)
    modelsLoaded: false,
    catalog: null, // 설치할 수 있는 모델 목록 { fetchedAt, items }
    catalogStatus: { loading: false, message: '', error: null },
    pulls: new Map(), // 모델 id -> 받는 중인 상태
    pullErrors: new Map(), // 모델 id -> 마지막 설치가 실패한 이유
    pullLeft: new Map(), // 모델 id -> 실패한 설치가 남긴 바이트
    job: null, // 지금(또는 마지막으로) 만든 작업
    queue: { active: false, running: false, paused: false, reason: '', waiting: 0, batches: [], more: 0, etaAt: null, troubles: [] }, // 만들기 대기열(main 의 media/queue.js)
    loras: null, // 가져온 LoRA 파일들(아직 안 읽었으면 null)
  },
  listeners: new Set(),
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  },
  emit(what) {
    for (const fn of [...this.listeners]) {
      try {
        fn(what);
      } catch (e) {
        console.error(e);
      }
    }
  },
  isInstalled(name) {
    const n = normName(name);
    return this.installed.some((m) => normName(m.name) === n);
  },
  findInstalled(name) {
    const n = normName(name);
    return this.installed.find((m) => normName(m.name) === n) || null;
  },
};

// 화면에 영향을 주는 값만 뽑아 비교한다(같으면 다시 그리지 않는다)
const backendKey = (b) => JSON.stringify([b.ready, b.canChat, b.action, b.version, b.engine && b.engine.state, b.engine && b.engine.build, b.engine && b.engine.variant, b.engine && !!b.engine.gpuMissing, b.checked]);

export async function refreshBackend() {
  try {
    const st = await api.backend.status();
    const next = { ...st, checked: true };
    const changed = backendKey(next) !== backendKey(store.backend);
    const becameReady = next.ready && !store.backend.ready;
    store.backend = next;
    if (changed) {
      store.emit('backend');
      if (becameReady || !next.ready) refreshInstalled();
    }
  } catch {}
}

// 설치된 모델 목록을 다시 읽는다. 목록이 실제로 달라졌을 때만 화면에 알린다.
// (창을 다시 누를 때마다 불린다. 그때마다 화면을 다시 그리면, 누르는 도중의 버튼이 새 것으로 바뀌어
//  다른 창에 있다가 앱의 버튼을 바로 누른 첫 클릭이 먹히지 않는다.)
let installedKey = null;
export async function refreshInstalled() {
  let list;
  try {
    list = await api.models.list(); // 엔진 확인을 기다리지 않는다(그래픽카드를 알아내느라 몇 초씩 걸린다)
  } catch {
    return;
  }
  list.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || Date.parse(b.modifiedAt || 0) - Date.parse(a.modifiedAt || 0)); // 순위표와 같은 점수순
  const key = JSON.stringify(list);
  if (store.installedLoaded && key === installedKey) return;
  installedKey = key;
  store.installed = list;
  store.installedLoaded = true;
  store.emit('installed');
}

export async function refreshSessionCounts() {
  try {
    store.sessionCounts = await api.sessions.counts();
    store.emit('sessions');
  } catch {}
}

// ---------- 이미지 · 영상 · 소리 ----------
const mediaKey = { engines: '', models: '' };
export async function refreshMediaStatus() {
  try {
    const st = await api.media.status();
    const key = JSON.stringify(st.engines);
    store.media.job = st.job || store.media.job;
    if (st.queue) store.media.queue = st.queue;
    if (store.media.enginesLoaded && key === mediaKey.engines) return;
    mediaKey.engines = key;
    store.media.engines = st.engines || {};
    store.media.enginesLoaded = true;
    store.emit('media:engines');
  } catch {}
}

export async function refreshMediaModels() {
  try {
    const list = await api.media.models();
    const key = JSON.stringify(list);
    if (store.media.modelsLoaded && key === mediaKey.models) return;
    mediaKey.models = key;
    store.media.models = list;
    store.media.modelsLoaded = true;
    store.emit('media:models');
  } catch {}
}

export async function refreshMediaLoras() {
  try {
    store.media.loras = await api.media.loras();
    store.emit('media:loras');
  } catch {}
}

export async function loadMediaCatalog() {
  try {
    const r = await api.media.catalog();
    store.media.catalog = r.data;
    store.emit('media:catalog');
  } catch {}
}

export async function installMediaEngine(id) {
  try {
    await api.media.installEngine(id);
    store.media.engineProgress[id] = store.media.engineProgress[id] || { id, phase: 'download', percent: 0, completed: 0, total: 0 };
    store.emit('media:engines');
  } catch (e) {
    toast('엔진 설치를 시작하지 못했습니다: ' + e.message, 'error', 6000);
  }
}

export async function installMediaModel(item, quant) {
  try {
    const st = await api.media.install(item, quant);
    store.media.pullErrors.delete(st.id);
    store.media.pulls.set(st.id, st);
    store.emit('media:pulls');
  } catch (e) {
    toast('설치를 시작하지 못했습니다: ' + e.message, 'error', 6000);
  }
}

export function dismissMediaPullError(id) {
  if (store.media.pullErrors.delete(id)) store.emit('media:pulls');
}

// 엔진 파일 내려받기 시작(진행은 engine:progress 이벤트로 온다)
export async function installEngine() {
  try {
    await api.engine.install();
    store.engineProgress = store.engineProgress || { phase: 'download', percent: 0, completed: 0, total: 0 };
    store.emit('engine');
  } catch (e) {
    toast('엔진 설치를 시작하지 못했습니다: ' + e.message, 'error', 6000);
  }
}

export async function installModel(name) {
  if (!store.backend.ready) {
    toast('아직 준비 중입니다. 잠시 뒤 다시 눌러 주세요', 'error');
    return;
  }
  try {
    const st = await api.models.pull(name);
    store.pullErrors.delete(name);
    store.pulls.set(name, st);
    store.emit('pulls');
  } catch (e) {
    toast('설치를 시작하지 못했습니다: ' + e.message, 'error', 5000);
  }
}

// 실패한 설치가 남긴 파일: 얼마나 남았는지와 [지우기]. 없으면 null
//   of: 'models'(대화) 또는 'media'(이미지 · 영상 · 소리), key: 모델 이름 또는 id
export function leftoverNote(of, key) {
  const m = of === 'media' ? store.media : store;
  const bytes = m.pullLeft.get(key);
  if (!bytes) return null;
  const drop = async (e) => {
    e.target.disabled = true;
    try {
      await api[of].dropLeftover(key);
      m.pullLeft.delete(key);
      (of === 'media' ? dismissMediaPullError : dismissPullError)(key);
      toast('받던 파일을 지웠습니다.', 'ok');
    } catch (err) {
      e.target.disabled = false;
      toast('지우지 못했습니다: ' + err.message, 'error', 6000);
    }
  };
  return h('div', { class: 'mc-sub' }, `받던 파일 ${fmtBytes(bytes)}가 남아 있습니다. 다시 설치하면 이어받습니다. `, h('button', { class: 'link', type: 'button', 'data-act': 'drop-left', onClick: drop }, '지우기'));
}

// 설치 실패 알림 닫기
export function dismissPullError(name) {
  if (store.pullErrors.delete(name)) store.emit('pulls');
}

export async function cancelInstall(name) {
  try {
    await api.models.cancelPull(name);
  } catch {}
}

// ---------- 화면 전환 ----------
const root = document.getElementById('app');
let unmount = null;
// 홈에서 보던 종류(대화 · 이미지 · 영상 · 소리)를 기억한다
const savedKind = () => {
  try {
    const k = localStorage.getItem('homeKind');
    return KINDS.some((x) => x.id === k) ? k : 'chat';
  } catch {
    return 'chat';
  }
};

export function navigate(view, params = {}) {
  if (unmount) {
    try {
      unmount();
    } catch (e) {
      console.error(e);
    }
    unmount = null;
  }
  clear(root);
  if (view === 'workspace' && params.model) {
    unmount = mountWorkspace(root, params.model);
  } else if (view === 'studio' && params.kind && engineOf(params.kind)) {
    unmount = params.kind === 'audio' ? mountStudioAudio(root, { model: params.model || null, mode: params.mode || '' }) : mountStudio(root, { kind: params.kind, model: params.model || null });
  } else {
    const kind = params.kind || savedKind();
    try {
      localStorage.setItem('homeKind', kind);
    } catch {}
    unmount = kind !== 'chat' && engineOf(kind) ? mountMediaHome(root, kind, params) : mountHome(root, params);
  }
  if (view === 'studio') return;
  const right = root.querySelector('.topbar-right');
  if (right) right.prepend(queueChip);
  else root.querySelector('.topbar')?.lastElementChild.before(queueChip); // 대화 화면: [리소스] 단추 앞
}

// 만들기 화면 밖에서도 대기열이 도는 것을 알 수 있게, 위쪽 막대에 남은 수를 보인다. 누르면 그 화면으로 간다
const queueChip = h('button', { class: 'chip toggle queue-chip', type: 'button', hidden: true, 'data-act': 'queue-chip', onClick: () => navigate('studio', { kind: (store.media.queue.batches[0] || {}).kind || 'image' }) });
function renderQueueChip() {
  const q = store.media.queue;
  const left = q.waiting + (q.running ? 1 : 0);
  const stopped = q.paused && !q.running;
  queueChip.hidden = !left;
  queueChip.title = (stopped ? '만들기 대기열이 멈춰 있습니다' : '만드는 중입니다' + (q.etaAt ? ` · 남은 시간 ${fmtLeft(q.etaAt - Date.now())}` : '')) + ' · 눌러서 만들기 화면으로';
  patch(queueChip, stopped ? icon('pause', 13) : h('span', { class: 'spinner' }), stopped ? `대기 ${fmtNum(left)}개 멈춤` : `만드는 중 · ${fmtNum(left)}개 남음`);
}

// ---------- 이벤트 연결 ----------
// 받기를 멈췄을 때 알릴 말. [취소]를 누르면 받던 것을 지우고, 앱을 끄느라 멈춘 것은 남겨서 다음에 이어받는다
const stopped = (what, kept) => (kept ? `${what}를 멈췄습니다. 받던 파일은 남아 있어 다음에 이어받습니다.` : `${what}를 취소했습니다. 받던 파일은 지웠습니다.`);
api.on('backend:changed', () => refreshBackend());
// 엔진 종류를 바꾸면 모델을 올리는 장치(그래픽카드 ↔ CPU)가 달라진다
api.on('hw:changed', (hw) => {
  store.hw = hw;
  store.emit('hw');
});
api.on('engine:progress', (p) => {
  if (p.phase === 'done' || p.phase === 'error') {
    store.engineProgress = null;
    if (p.phase === 'done') toast(p.text || '엔진을 설치했습니다', 'ok');
    else if (p.cancelled) toast(stopped('엔진 내려받기'));
    else toast(`${p.what || '엔진 설치'} 실패: ${p.error}`, 'error', 12000);
    refreshBackend();
  } else {
    store.engineProgress = p;
  }
  store.emit('engine');
});
api.on('models:changed', () => refreshInstalled());
api.on('pull:progress', (st) => {
  store.pulls.set(st.name, st);
  store.emit('pulls');
});
api.on('pull:done', (r) => {
  store.pulls.delete(r.name);
  // 실패한 이유는 화면에 남겨 둔다. 큰 모델은 자리를 비운 사이에 받는데, 예전에는 7초짜리 알림만 떴다가 사라져서
  // 돌아와 보면 설치가 왜 없어졌는지 알 수 없었다.
  if (!r.ok && !r.cancelled) store.pullErrors.set(r.name, String(r.error || '알 수 없는 오류'));
  else store.pullErrors.delete(r.name);
  if (r.left > 0) store.pullLeft.set(r.name, r.left);
  else store.pullLeft.delete(r.name);
  store.emit('pulls');
  if (r.ok) {
    toast(`${r.name} 설치 완료`, 'ok');
    refreshInstalled();
  } else if (!r.cancelled) {
    toast(`${r.name} 설치 실패: ${r.error}`, 'error', 7000);
  } else {
    toast(stopped(`${r.name} 설치`, r.kept));
  }
});
api.on('recs:status', (st) => {
  // 저절로 다시 받아 보는 동안에는 알림 줄을 그대로 둔다(사라졌다 다시 나오면 아래의 단추들이 위아래로 움직인다)
  store.recsStatus = { loading: !!st.loading, message: st.message || '', auto: !!st.auto, error: st.error || (st.loading && st.auto ? store.recsStatus.error : null) };
  store.emit('recsStatus');
});
api.on('recs:data', (data) => {
  store.recs = data;
  store.emit('recs');
  refreshInstalled(); // 점수가 바뀌면 내 모델의 차례도 바뀐다
});
api.on('sessions:changed', () => refreshSessionCounts());
// ---------- 이미지 · 영상 · 소리 ----------
api.on('media:engine', (p) => {
  const m = store.media;
  if (p.phase === 'done' || p.phase === 'error') {
    if (p.phase === 'done') toast('엔진을 설치했습니다', 'ok');
    else if (p.cancelled) toast(stopped('엔진 내려받기', p.kept));
    else toast('엔진 설치 실패: ' + p.error, 'error', 12000);
    // 새 상태를 읽은 뒤에 진행 표시를 지운다(먼저 지우면 옛 상태가 잠깐 보여 띠가 깜박인다)
    refreshMediaStatus().finally(() => {
      delete m.engineProgress[p.id];
      store.emit('media:engines');
    });
    return;
  } else {
    m.engineProgress[p.id] = p;
  }
  store.emit('media:engines');
});
api.on('media:pull', (st) => {
  const m = store.media;
  if (st.done) {
    m.pulls.delete(st.id);
    if (!st.ok && !st.cancelled) m.pullErrors.set(st.id, String(st.error || '알 수 없는 오류'));
    else m.pullErrors.delete(st.id);
    if (st.left > 0) m.pullLeft.set(st.id, st.left);
    else m.pullLeft.delete(st.id);
    if (st.ok) toast(`${st.name} 설치 완료`, 'ok');
    else if (st.cancelled) toast(stopped(`${st.name} 설치`, st.kept));
    else toast(`${st.name} 설치 실패: ${st.error}`, 'error', 7000);
    refreshMediaModels();
  } else {
    m.pulls.set(st.id, st);
  }
  store.emit('media:pulls');
});
api.on('media:job', (j) => {
  store.media.job = j;
  store.emit('media:job');
});
api.on('media:queue', (q) => {
  store.media.queue = q;
  store.emit('media:queue');
  renderQueueChip();
});

api.on('media:zipping', (z) => z.count > 20 && toast('ZIP 파일을 만드는 중입니다…'));

// 만드는 중에 창을 닫으려고 한다: 창만 닫고 계속 만들지, 앱을 끌지 물어본다
let closing = false;
api.on('app:closing', async () => {
  api.close('seen');
  if (closing) return;
  closing = true;
  const q = store.media.queue;
  const left = q.waiting + (q.running ? 1 : 0);
  const body = h(
    'div',
    null,
    h('p', null, `${fmtNum(left)}개가 남아 있습니다` + (q.etaAt ? `(${fmtLeft(q.etaAt - Date.now())})` : '') + '.'),
    h('p', { class: 'muted' }, '창만 닫으면 뒤에서 계속 만들고, 다 만들면 앱이 저절로 꺼집니다. 화면 오른쪽 아래의 알림 영역에서 창을 다시 열 수 있습니다.'),
    h('p', { class: 'muted' }, '앱을 끄면 지금 만들던 것은 멈춥니다. 남은 것은 다음에 켰을 때 이어서 만들 수 있습니다.')
  );
  const answer = await modal({ title: '아직 만드는 중입니다', body, width: 480, cls: 'closing-modal', actions: [{ label: '취소', value: '' }, { label: '앱 끄기', value: 'quit' }, { label: '창만 닫고 계속 만들기', value: 'background', kind: 'primary' }] });
  closing = false;
  if (answer) api.close(answer);
});
api.on('media:changed', (c) => {
  if (c && c.engines) refreshMediaStatus();
  if (c && c.models) refreshMediaModels();
  if (c && c.outputs) store.emit('media:outputs');
  if (c && c.loras) refreshMediaLoras();
});
api.on('media:catalog', (st) => {
  const m = store.media;
  // 저절로 다시 해 보는 동안에는 지난번 까닭을 그대로 둔다(안내 줄이 사라졌다 나타나며 목록이 출렁이지 않게)
  m.catalogStatus = { loading: !!st.loading, message: st.message || '', error: st.error || (st.loading && st.auto ? m.catalogStatus.error : null) };
  if (st.data) m.catalog = st.data;
  store.emit(st.data ? 'media:catalog' : 'media:catalogStatus');
});

// ---------- 앱 업데이트 알림(화면 맨 위의 띠) ----------
// 받는 중 · 설치 준비됨 · 받지 못함 · 직접 받아야 함 을 알린다. 확인 중이거나 새 버전이 없을 때는 보이지 않는다.
// (예전에는 받다가 실패하면 띠가 아무 말 없이 사라졌다)
const updBar = h('div', { id: 'update-bar', hidden: true });
document.body.insertBefore(updBar, root);
let updHidden = ''; // [닫기]를 누른 알림(같은 상태 · 버전이면 다시 띄우지 않는다)
let updTick = null;
function renderUpdate() {
  const u = store.update;
  clearTimeout(updTick);
  const key = u ? u.state + ':' + u.latest + (u.state === 'ready' && u.error ? ':!' : '') : ''; // 닫아 둔 뒤에 설치가 안 되면 다시 보인다
  const show = !!u && (['downloading', 'ready', 'installing', 'available', 'manual'].includes(u.state) || (u.state === 'error' && !!u.latest && u.latest !== u.current)) && updHidden !== key;
  updBar.hidden = !show;
  document.body.classList.toggle('has-update', show);
  if (!show) return;
  const btn = (label, fn, cls = '') =>
    h(
      'button',
      {
        class: 'btn small ' + cls,
        type: 'button',
        onClick: async (e) => {
          const el = e.currentTarget;
          el.disabled = true;
          try {
            await fn();
          } catch (err) {
            toast(String(err.message || err), 'error', 7000);
          } finally {
            el.disabled = false; // 띠가 그대로 남는 일(릴리스 페이지 열기)은 다시 누를 수 있게
          }
        },
      },
      label
    );
  const hide = btn('닫기', () => {
    updHidden = key;
    renderUpdate();
  }, 'ghost');
  const page = btn('릴리스 페이지 열기', () => api.update.openPage());
  let text = '';
  let acts = [];
  if (u.state === 'downloading') {
    text = `새 버전 ${u.latest} 받는 중… ${Math.floor(u.percent || 0)}%${u.offline ? ' — 연결이 끊겨 기다리고 있습니다' : ''}`;
    acts = [btn('나중에', () => api.update.later(), 'ghost')];
  } else if (u.state === 'ready') {
    const left = u.installAt ? Math.max(0, Math.ceil((u.installAt - Date.now()) / 1000)) : 0;
    const stuck = u.unfinished === u.latest;
    const again = stuck ? `지난번 설치가 끝나지 않아${u.held ? `(${u.held})` : ''} 다시 합니다 — ` : '';
    text = u.error || (u.installAt ? `${again || `새 버전 ${u.latest} 준비됨 — `}${left}초 뒤에 앱을 껐다가 새 버전${again ? ' ' + u.latest : ''}으로 다시 켭니다` : stuck ? `새 버전 ${u.latest} 설치가 끝나지 않았습니다${u.held ? `(${u.held})` : ''}. 조금 뒤에 다시 설치해 주세요` : `새 버전 ${u.latest} 을 받아 두었습니다. 설치하면 앱이 꺼졌다가 새 버전으로 다시 켜집니다`);
    acts = [btn(u.installAt ? '지금 설치' : '다시 시작해 설치', () => api.update.install(), 'primary'), u.installAt ? btn('나중에', () => api.update.later(), 'ghost') : hide];
    if (u.installAt) updTick = setTimeout(renderUpdate, 500);
  } else if (u.state === 'installing') {
    text = `새 버전 ${u.latest} 설치를 시작합니다. 앱이 꺼졌다가 저절로 다시 켜집니다(보통 1분 안) — 그동안 기다려 주세요…`;
  } else if (u.state === 'available') {
    text = `새 버전 ${u.latest} 이 있습니다` + (u.supported ? '' : u.error ? ' — ' + u.error : '');
    acts = [u.supported ? btn('받아서 설치', () => api.update.download(), 'primary') : page, hide];
  } else if (u.state === 'error') {
    text = u.error;
    acts = [btn('지금 다시 받기', () => api.update.download(), 'primary'), hide];
  } else {
    text = u.error || `새 버전 ${u.latest} 이 있습니다. 릴리스 페이지에서 직접 받아 주세요.`;
    acts = [u.retry ? btn('다시 해 보기', () => api.update.download(), 'primary') : null, page, hide];
  }
  patch(updBar, h('span', { class: 'upd-text', 'data-state': u.state, title: text }, text), u.state === 'downloading' ? h('span', { class: 'upd-meter' }, h('span', { style: { width: Math.floor(u.percent || 0) + '%' } })) : null, h('span', { class: 'upd-acts' }, acts));
}
api.on('update:state', (s) => {
  store.update = s;
  renderUpdate();
  store.emit('update');
});

// 켤 때 한 번 알릴 것: 예전 이름(OllamaCover)으로 쓰던 대화를 가져왔다 · 읽지 못한 대화 파일이 있다
async function showNotices() {
  for (const n of (await api.notices().catch(() => null)) || []) {
    if (n.kind === 'unreadable') toast(`대화 파일 ${n.count}개를 읽지 못해 목록에 보이지 않습니다. 파일은 지우지 않았습니다(${n.dir}).`, 'error', 15000);
    if (n.kind !== 'migrated') continue;
    if (n.sessions) toast(`예전 OllamaCover 의 대화 ${n.sessions}개를 가져왔습니다. 모델을 가져오면 이어서 쓸 수 있습니다.`, 'ok', 9000);
    if (n.failed) toast(`대화 ${n.failed}개는 복사하지 못했습니다. 다음에 앱을 열 때 다시 시도합니다.`, 'error', 9000);
    refreshSessionCounts();
  }
}

function boot() {
  navigate('home');
  api.update
    .state()
    .then((s) => {
      store.update = s;
      renderUpdate();
      store.emit('update');
      if (s && s.updatedFrom) toast(`sluAgent ${s.current} 로 업데이트했습니다.`, 'ok', 7000);
    })
    .catch(() => {});
  // 내 모델이 먼저 뜨게, 대화를 다 훑는 두 가지(대화 수 · 읽지 못한 대화)는 그 뒤에 묻는다
  refreshInstalled().finally(() => {
    refreshSessionCounts();
    showNotices();
  });
  // 엔진 상태를 기다리지 않고 나머지(순위·사양·받는 중인 모델)도 함께 묻는다. 예전에는 엔진 상태가 올 때까지
  // 저장해 둔 순위조차 요청하지 않아서, 앱을 켜면 한동안 "순위를 불러오는 중"만 보였다.
  refreshBackend();
  api.hw
    .get()
    .then((hw) => {
      store.hw = hw;
      store.emit('hw');
    })
    .catch(() => {});
  api.recs
    .get()
    .then((r) => {
      store.recs = r.data;
      store.emit('recs');
    })
    .catch(() => {});
  api.models
    .pulls()
    .then((list) => {
      for (const p of list) store.pulls.set(p.name, p);
      if (list.length) store.emit('pulls');
    })
    .catch(() => {});
  // 지난번에 만들다 만 것이 대기열에 남아 있으면 알린다(저절로 시작하지는 않는다)
  refreshMediaStatus().then(() => {
    const q = store.media.queue;
    renderQueueChip();
    if (q.paused && q.waiting) toast(`지난번에 만들다 만 ${fmtNum(q.waiting)}개가 대기열에 있습니다. 만들기 화면에서 [이어가기]를 누르면 이어서 만듭니다.`, 'info', 9000);
  });
  refreshMediaModels();
  loadMediaCatalog();
  api.media
    .installs()
    .then((list) => {
      for (const p of list) store.media.pulls.set(p.id, p);
      if (list.length) store.emit('media:pulls');
    })
    .catch(() => {});
  setInterval(refreshBackend, 5000);
  window.addEventListener('focus', () => {
    refreshBackend();
    refreshInstalled();
    refreshMediaStatus();
    refreshMediaModels();
  });
}

boot();

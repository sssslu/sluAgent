import { api, h, clear, toast, normName } from './util.js';
import { mountHome } from './home.js';
import { mountWorkspace } from './workspace.js';

// 앱 전역 상태. 화면(view)들은 store.subscribe 로 변경을 받아 다시 그린다.
export const store = {
  // 엔진 상태. ready = 모델 목록·설치를 쓸 수 있음, canChat = 엔진 파일이 있어 대화 가능, action = 사용자가 해야 할 일
  backend: { label: '엔진', ready: false, canChat: false, starting: false, version: null, action: null, engine: null, checked: false },
  hw: null, // 이 PC 의 그래픽카드·RAM·CPU 와 모델이 쓸 수 있는 메모리(budget). 알아내는 데 1~2초 걸린다
  installed: [], // 설치된 모델
  installedLoaded: false,
  pulls: new Map(), // name -> 진행 상태
  recs: null,
  recsStatus: { loading: false, message: '', error: null },
  engineProgress: null, // 내장 엔진을 내려받는 중일 때의 진행 상태
  sessionCounts: {},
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
const backendKey = (b) => JSON.stringify([b.ready, b.canChat, !!b.starting, b.action, b.version, b.engine && b.engine.state, b.engine && b.engine.build, b.engine && b.engine.variant, b.engine && !!b.engine.gpuMissing, b.engine && Math.round(b.engine.percent || 0), b.checked]);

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

export async function refreshInstalled() {
  if (!store.backend.ready) {
    store.installed = [];
    store.installedLoaded = true;
    store.emit('installed');
    return;
  }
  try {
    const list = await api.models.list();
    list.sort((a, b) => Date.parse(b.modifiedAt || 0) - Date.parse(a.modifiedAt || 0));
    store.installed = list;
    store.installedLoaded = true;
    store.emit('installed');
  } catch {}
}

export async function refreshSessionCounts() {
  try {
    store.sessionCounts = await api.sessions.counts();
    store.emit('sessions');
  } catch {}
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
    store.pulls.set(name, st);
    store.emit('pulls');
  } catch (e) {
    toast('설치를 시작하지 못했습니다: ' + e.message, 'error', 5000);
  }
}

export async function cancelInstall(name) {
  try {
    await api.models.cancelPull(name);
  } catch {}
}

// ---------- 화면 전환 ----------
const root = document.getElementById('app');
let unmount = null;
let current = { view: 'home', model: null };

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
  current = { view, ...params };
  try {
    localStorage.setItem('lastView', JSON.stringify(current));
  } catch {}
  if (view === 'workspace' && params.model) {
    unmount = mountWorkspace(root, params.model);
  } else {
    unmount = mountHome(root);
  }
}

// ---------- 이벤트 연결 ----------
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
    else if (p.cancelled) toast('엔진 내려받기를 취소했습니다');
    else toast('엔진 설치 실패: ' + p.error, 'error', 8000);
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
  store.emit('pulls');
  if (r.ok) {
    toast(`${r.name} 설치 완료`, 'ok');
    refreshInstalled();
  } else if (!r.cancelled) {
    toast(`${r.name} 설치 실패: ${r.error}`, 'error', 7000);
  } else {
    toast(`${r.name} 설치를 취소했습니다`);
  }
});
api.on('recs:status', (st) => {
  store.recsStatus = { loading: !!st.loading, message: st.message || '', error: st.error || null };
  store.emit('recsStatus');
});
api.on('recs:data', (data) => {
  store.recs = data;
  store.emit('recs');
});
api.on('sessions:changed', () => refreshSessionCounts());

async function boot() {
  navigate('home');
  await refreshBackend();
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
  refreshSessionCounts();
  // 예전 이름(OllamaCover)으로 쓰던 대화를 가져왔으면 한 번 알린다
  api.notices()
    .then((list) => {
      for (const n of list || []) {
        if (n.kind !== 'migrated') continue;
        if (n.sessions) toast(`예전 OllamaCover 의 대화 ${n.sessions}개를 가져왔습니다. 모델을 가져오면 이어서 쓸 수 있습니다.`, 'ok', 9000);
        if (n.failed) toast(`대화 ${n.failed}개는 복사하지 못했습니다. 다음에 앱을 열 때 다시 시도합니다.`, 'error', 9000);
        refreshSessionCounts();
      }
    })
    .catch(() => {});
  setInterval(refreshBackend, 5000);
  window.addEventListener('focus', () => {
    refreshBackend();
    refreshInstalled();
  });
}

boot();

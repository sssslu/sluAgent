const { app, BrowserWindow, ipcMain, shell, Menu, nativeTheme, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const tools = require('./tools');
const web = require('./web');
const settings = require('./settings');
const engine = require('./engine');
const { buildMessages } = require('./messages');
const sessions = require('./sessions');
const monitor = require('./monitor');
const recommend = require('./recommend');
const migrate = require('./migrate');
const hardware = require('./hardware');

// 그래픽카드·RAM 을 알아내는 데 1~2초 걸린다. 창이 뜨기 전에 시작해 둔다.
hardware.detect().catch(() => {});

const isDev = process.argv.includes('--dev');
let win = null;
let migrated = null; // 이번 실행에서 예전 프로필의 대화를 복사해 왔다면 그 결과(화면에 한 번 알린다)

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  nativeTheme.themeSource = 'dark';
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#0e1014',
    show: false,
    autoHideMenuBar: true,
    title: 'sluAgent',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  // --no-focus: 다른 창의 포커스를 빼앗지 않고 띄운다(자동 시험용)
  win.once('ready-to-show', () => (process.argv.includes('--no-focus') ? win.showInactive() : win.show()));
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) {
      e.preventDefault();
      openExternal(url);
    }
  });
  win.on('closed', () => {
    win = null;
  });
  if (isDev) win.webContents.openDevTools({ mode: 'detach' });
}

function openExternal(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' || u.protocol === 'http:') shell.openExternal(u.href);
  } catch {}
}

// ---------- 모델 내려받기 상태 ----------
const pulls = new Map(); // name -> {name, phase, status, percent, completed, total, error, ctrl}

function pullState(p) {
  return { name: p.name, phase: p.phase, status: p.status, percent: p.percent, completed: p.completed, total: p.total, error: p.error || null, done: !!p.done };
}

function startPull(name) {
  const cur = pulls.get(name);
  if (cur && !cur.done) return pullState(cur);
  const p = { name, phase: 'prepare', status: '준비 중', percent: 0, completed: 0, total: 0, ctrl: new AbortController(), done: false };
  pulls.set(name, p);
  let lastSent = 0;
  engine
    .pull(
      name,
      (ev) => {
        p.phase = ev.phase || p.phase;
        p.status = ev.status;
        p.percent = ev.percent;
        p.completed = ev.completed;
        p.total = ev.total;
        const now = Date.now();
        if (now - lastSent > 200) {
          lastSent = now;
          send('pull:progress', pullState(p));
        }
      },
      p.ctrl.signal
    )
    .then(() => {
      p.done = true;
      p.percent = 100;
      p.status = 'success';
      pulls.delete(name);
      send('pull:done', { name, ok: true });
    })
    .catch((e) => {
      p.done = true;
      const cancelled = p.ctrl.signal.aborted;
      p.error = cancelled ? '취소됨' : String(e.message || e);
      pulls.delete(name);
      send('pull:done', { name, ok: false, cancelled, error: p.error });
    });
  return pullState(p);
}

// ---------- 채팅 · 에이전트 ----------
const chats = new Map(); // sessionId -> AbortController
const approvals = new Map(); // callId -> { sessionId, resolve }
const autoApprove = new Map(); // sessionId -> Set('write' | 'command' | 'web')  (앱을 끄면 초기화)
const MAX_AGENT_STEPS = 30;

function titleFrom(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > 40 ? t.slice(0, 40) + '…' : t || '새 대화';
}

function waitApproval(sessionId, callId, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve('abort');
    const onAbort = () => {
      approvals.delete(callId);
      resolve('abort');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    approvals.set(callId, {
      sessionId,
      resolve: (decision) => {
        signal.removeEventListener('abort', onAbort);
        approvals.delete(callId);
        resolve(decision);
      },
    });
  });
}

async function appendMessage(sessionId, msg) {
  const cur = await sessions.get(sessionId);
  cur.messages.push(msg);
  cur.updatedAt = Date.now();
  const meta = await sessions.save(cur);
  send('sessions:changed', { meta });
}

// 대화에 이미 나온 주소(사용자가 쓴 주소, 검색 결과의 주소)와 웹 도구 사용 여부
function webContext(s) {
  const knownUrls = new Set();
  let webSeen = false;
  for (const m of s.messages) {
    if (m.role === 'tool' && tools.KIND[m.name] === 'web') webSeen = true;
    if (m.role === 'user' || (m.role === 'tool' && m.name === 'web_search')) {
      for (const u of web.urlsIn(m.content)) knownUrls.add(web.normUrl(u));
    }
  }
  return { knownUrls, webSeen };
}

// ctx = { cwd, signal, deniedKeys, allowed(이번에 켜진 도구 이름), knownUrls, webSeen, lastQuery }
async function runTool(sessionId, call, ctx) {
  const { signal, deniedKeys, cwd } = ctx;
  if (signal.aborted) return { ok: false, denied: true, text: '사용자가 중지했습니다.' };
  if (!ctx.allowed.has(call.name)) {
    return { ok: false, text: `지금은 쓸 수 없는 도구입니다: ${call.name}. 쓸 수 있는 도구: ${[...ctx.allowed].join(', ')}` };
  }
  // 모델이 깨진 JSON 으로 인자를 보냈으면 빈 값으로 실행하지 않고 그대로 알려 준다
  if (call.badArgs) {
    return { ok: false, text: `도구 인자가 올바른 JSON 이 아니어서 실행하지 않았습니다. 인자를 JSON 객체로 다시 보내세요. 받은 내용: ${call.badArgs}` };
  }
  const kind = tools.KIND[call.name];
  const args = call.args || {};
  // 쓰기·명령은 승인이 필요하다. 웹 페이지는 대화에 나온 적 없는 주소일 때만 묻는다
  // (모델이 지어낸 주소나, 웹 글에 속아 정보를 실어 보내는 주소를 사용자가 볼 수 있게).
  let ask = kind === 'write' || kind === 'command';
  if (call.name === 'web_fetch') {
    const nu = web.normUrl(args.url);
    ask = !!nu && !ctx.knownUrls.has(nu);
  }
  if (ask) {
    // 방금 거부한 것과 똑같은 요청을 모델이 다시 보내면 묻지 않고 바로 거부
    const key = call.name + ' ' + JSON.stringify(args);
    if (deniedKeys.has(key)) {
      return { ok: false, denied: true, text: '사용자가 이미 거부한 작업입니다. 다시 시도하지 말고 지금까지 알아낸 내용으로 답하거나 사용자에게 어떻게 할지 물어보세요.' };
    }
    const auto = autoApprove.get(sessionId);
    // 웹에서 읽은 내용이 있는 대화에서는 명령 실행을 자동 승인하지 않는다(웹 글이 모델을 속여 명령을 시킬 수 있다).
    const forceAsk = kind === 'command' && ctx.webSeen;
    if (forceAsk || !(auto && auto.has(kind))) {
      const pv = await tools.preview(call.name, args, cwd);
      if (forceAsk) pv.note = '웹에서 읽은 내용이 있는 대화라 매번 확인합니다';
      send('agent:approval', { sessionId, callId: call.id, name: call.name, kind, preview: pv, noAlways: forceAsk });
      const decision = await waitApproval(sessionId, call.id, signal);
      if (decision === 'always' && !forceAsk) {
        if (!autoApprove.has(sessionId)) autoApprove.set(sessionId, new Set());
        autoApprove.get(sessionId).add(kind);
      }
      if (decision === 'abort') return { ok: false, denied: true, text: '사용자가 중지했습니다.' };
      if (decision !== 'allow' && decision !== 'always') {
        deniedKeys.add(key);
        return { ok: false, denied: true, text: '사용자가 이 작업을 거부했습니다. 같은 작업을 다시 시도하지 말고, 이유를 설명하거나 어떻게 할지 사용자에게 물어보세요.' };
      }
    }
  }
  send('agent:tool', { sessionId, callId: call.id, status: 'running' });
  const r = await tools.execute(call.name, args, cwd, signal, { hint: ctx.lastQuery, key: ctx.webKey });
  if (kind === 'web') {
    ctx.webSeen = true;
    if (call.name === 'web_search') {
      ctx.lastQuery = String(args.query || '');
      if (r.ok) for (const u of web.urlsIn(r.text)) ctx.knownUrls.add(web.normUrl(u));
    }
  }
  return r;
}

async function runChat({ sessionId, content, regenerate }) {
  if (chats.has(sessionId)) throw new Error('이미 응답을 생성 중입니다.');
  const s = await sessions.get(sessionId);

  let caps = [];
  try {
    caps = (await engine.show(s.model)).capabilities || [];
  } catch {}
  const wantAgent = !!(s.agent && s.agent.enabled);
  const wantWeb = !!(s.agent && s.agent.web);
  if ((wantAgent || wantWeb) && !caps.includes('tools')) {
    throw new Error(wantAgent ? '이 모델은 도구 호출을 지원하지 않아 에이전트 모드를 쓸 수 없습니다.' : '이 모델은 도구 호출을 지원하지 않아 웹 검색을 쓸 수 없습니다. 입력창 위의 [웹 검색]을 끄세요.');
  }
  if (wantAgent) {
    if (!s.agent.cwd) throw new Error('에이전트 모드에는 작업 폴더가 필요합니다. 입력창 위에서 폴더를 선택하세요.');
    let ok = false;
    try {
      ok = fs.statSync(s.agent.cwd).isDirectory();
    } catch {}
    if (!ok) throw new Error('작업 폴더를 찾을 수 없습니다: ' + s.agent.cwd);
  }

  if (regenerate) {
    while (s.messages.length && s.messages[s.messages.length - 1].role !== 'user') s.messages.pop();
    if (!s.messages.length) throw new Error('다시 생성할 메시지가 없습니다.');
  } else {
    const text = String(content || '').trim();
    if (!text) throw new Error('빈 메시지입니다.');
    s.messages.push({ role: 'user', content: text, at: Date.now() });
    if (!s.titleLocked && s.messages.filter((m) => m.role === 'user').length === 1) s.title = titleFrom(text);
  }
  s.updatedAt = Date.now();
  const meta = await sessions.save(s);
  send('sessions:changed', { meta });

  const ctrl = new AbortController();
  chats.set(sessionId, ctrl);
  const numCtx = s.numCtx > 0 ? s.numCtx : 0;
  let think;
  if (caps.includes('thinking') && typeof s.think === 'boolean') think = s.think;
  const webKey = wantWeb ? settings.webKey() : '';
  const mode = { files: wantAgent, web: wantWeb, webFull: !!webKey }; // webFull = 키가 있어 웹 전체를 검색
  const useTools = wantAgent || wantWeb;
  const toolSchema = useTools ? tools.schema(mode) : undefined;
  const ctx = { cwd: wantAgent ? s.agent.cwd : '', signal: ctrl.signal, deniedKeys: new Set(), allowed: new Set(tools.names(mode)), lastQuery: '', webKey, ...webContext(s) };

  (async () => {
    let finalMsg = null;
    let lastStats = null;
    let error = null;
    let release = () => {};
    try {
      // 여러 단계(도구 호출)를 도는 동안 모델이 내려가거나 바뀌지 않게 붙잡아 둔다
      release = await engine.hold(s.model);
      for (let step = 0; ; step++) {
        const cur = await sessions.get(sessionId);
        let acc = '';
        let thinking = '';
        let result = null;
        const startedAt = Date.now();
        const handlers = {
          onChunk: (c) => {
            // retract: 지금까지 본문으로 보낸 것이 사실은 생각이었다(모델이 본문에서 혼잣말을 하다 </think> 로 닫았다) — engine/think.js
            if (c.retract) acc = '';
            acc += c.content;
            thinking += c.thinking;
            send('chat:chunk', { sessionId, content: c.content, thinking: c.thinking, retract: !!c.retract });
          },
          // 모델을 올리는 중, 다른 대화가 끝나기를 기다리는 중 같은 진행 상태
          onStatus: (text) => send('chat:status', { sessionId, text: String(text || '') }),
        };
        // 컨텍스트가 넘치면(엔진은 조용히 자르지 않고 오류를 낸다) 오래된 도구 결과를 더 줄여 한 번 더 보낸다
        let trim;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            result = await engine.chat({ model: cur.model, messages: buildMessages(cur, mode, trim), tools: toolSchema, think, numCtx }, handlers, ctrl.signal);
            break;
          } catch (e) {
            if (e && e.code === 'context' && attempt === 0 && !ctrl.signal.aborted && cur.messages.some((m) => m.role === 'tool')) {
              trim = { keepRecent: 2, trimTo: 600 };
              handlers.onStatus('대화가 길어 오래된 도구 결과를 줄여서 다시 보내는 중…');
              continue;
            }
            if (!ctrl.signal.aborted) error = String((e && e.message) || e);
            break;
          }
        }
        const stopped = ctrl.signal.aborted;
        const calls =
          !stopped && !error && useTools
            ? (result?.toolCalls || []).map((c) => ({ id: crypto.randomUUID(), name: c.name, args: c.args, ...(c.badArgs ? { badArgs: c.badArgs } : {}) }))
            : [];
        if (result?.stats) lastStats = result.stats;
        let msg = null;
        if (acc || thinking || calls.length) {
          msg = { role: 'assistant', content: acc, at: Date.now(), elapsedMs: Date.now() - startedAt };
          if (thinking) msg.thinking = thinking;
          if (result?.stats) msg.stats = result.stats;
          if (calls.length) msg.toolCalls = calls;
          if (stopped) msg.stopped = true;
          // 웹 검색을 켰는데 한 번도 검색하지 않고 답했다면 표시해 둔다(기억으로 답한 것이라 최신 정보·출처가 틀릴 수 있다)
          if (wantWeb && step === 0 && !calls.length && !stopped && acc) msg.noSearch = true;
          await appendMessage(sessionId, msg);
        }
        if (!calls.length) {
          finalMsg = msg;
          break;
        }
        // 도구를 쓰는 중간 단계: 화면에 먼저 알리고 하나씩 실행
        send('agent:message', { sessionId, message: msg });
        for (const call of calls) {
          const r = await runTool(sessionId, call, ctx);
          const tmsg = { role: 'tool', name: call.name, callId: call.id, content: r.text, ok: !!r.ok, at: Date.now() };
          if (r.denied) tmsg.denied = true;
          await appendMessage(sessionId, tmsg);
          send('agent:message', { sessionId, message: tmsg });
        }
        if (ctrl.signal.aborted) break;
        if (step + 1 >= MAX_AGENT_STEPS) {
          error = `도구 호출이 ${MAX_AGENT_STEPS}단계를 넘어 멈췄습니다. 이어서 하려면 메시지를 보내세요.`;
          break;
        }
      }
    } catch (e) {
      error = String((e && e.message) || e);
    }
    try {
      release();
    } catch {}
    chats.delete(sessionId);
    for (const [callId, a] of approvals) if (a.sessionId === sessionId) approvals.delete(callId);
    send('chat:done', { sessionId, message: finalMsg, stats: lastStats, stopped: ctrl.signal.aborted, error });
  })();
  return { ok: true, userMessage: regenerate ? null : s.messages[s.messages.length - 1], title: s.title, agent: wantAgent, web: wantWeb };
}

// ---------- 모델 순위 ----------
// 순위는 PC 사양과 무관하게 만든다. 이 PC 에서 돌아가는지는 화면이 hw:get 으로 받은 값으로 계산한다.
let recTimer = null;
async function refreshRecs() {
  send('recs:status', { loading: true, message: '순위 갱신 중…' });
  try {
    const data = await recommend.refresh({ log: (m) => send('recs:status', { loading: true, message: m }) });
    send('recs:status', { loading: false });
    send('recs:data', data);
    return data;
  } catch (e) {
    send('recs:status', { loading: false, error: String(e.message || e) });
    throw e;
  }
}

function wrap(fn) {
  return async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };
}

function registerIpc() {
  const h = (ch, fn) => ipcMain.handle(ch, wrap(fn));

  // 엔진 상태(화면의 store.backend). 채널 이름은 예전 그대로 둔다.
  h('backend:status', () => engine.status());
  // 시작할 때 한 번 알릴 것(예전 프로필에서 대화를 가져왔다 등). 읽으면 비운다.
  h('app:notices', () => {
    const out = [];
    if (migrated && (migrated.sessions || migrated.failed)) out.push({ kind: 'migrated', sessions: migrated.sessions, failed: migrated.failed });
    migrated = null;
    return out;
  });

  // 엔진: 설치, 업데이트, 설정, 로그
  let engineCtrl = null;
  // 엔진 파일을 받는 작업(처음 설치·업데이트)을 하나만 돌리고, 진행 상태를 화면에 보낸다
  const runEngineJob = (start, doneText) => {
    if (engineCtrl) return true;
    engineCtrl = new AbortController();
    const ctrl = engineCtrl;
    let lastSent = 0;
    const onProgress = (p) => {
      const now = Date.now();
      if (now - lastSent > 200 || p.phase !== 'download') {
        lastSent = now;
        send('engine:progress', p);
      }
    };
    start({ signal: ctrl.signal, onProgress })
      .then(() => send('engine:progress', { phase: 'done', percent: 100, text: doneText }))
      .catch((e) => send('engine:progress', { phase: 'error', cancelled: ctrl.signal.aborted, error: String((e && e.message) || e) }))
      .finally(() => {
        engineCtrl = null;
        send('backend:changed', {});
      });
    send('backend:changed', {});
    return true;
  };
  h('engine:status', async () => {
    await engine.init();
    return engine.runtime.status();
  });
  h('engine:install', async () => {
    await engine.init();
    return runEngineJob((o) => engine.runtime.install(o), '엔진을 설치했습니다');
  });
  h('engine:cancel', () => {
    if (engineCtrl) engineCtrl.abort();
    return true;
  });
  h('engine:checkUpdate', () => engine.checkUpdate());
  h('engine:update', async () => {
    await engine.init();
    return runEngineJob((o) => engine.update(o), '엔진을 새 버전으로 바꿨습니다');
  });
  h('engine:revert', async () => {
    const st = await engine.revert();
    send('backend:changed', {});
    return st;
  });
  h('engine:config', async () => {
    await engine.init();
    return engine.config();
  });
  h('engine:setConfig', async (next) => {
    await engine.init();
    const n = next || {};
    const clean = {};
    if (['f16', 'q8_0', 'q4_0'].includes(n.kvType)) clean.kvType = n.kvType;
    if (Number.isFinite(n.defaultCtx) && n.defaultCtx >= 0) clean.defaultCtx = Math.round(n.defaultCtx);
    if (Number.isFinite(n.idleMinutes) && n.idleMinutes >= 0) clean.idleMinutes = n.idleMinutes;
    engine.setConfig(clean);
    return engine.config();
  });
  h('engine:devices', async () => {
    await engine.init();
    return engine.runtime.listDevices();
  });
  // 엔진 종류 바꾸기(auto | cuda12 | vulkan | cpu)
  h('engine:setVariant', async (v) => {
    const st = await engine.setVariant(String(v || 'auto'));
    monitor.refreshHardware();
    send('backend:changed', {});
    send('hw:changed', await engine.hw());
    return st;
  });
  h('engine:log', () => engine.logTail(80).join('\n'));

  // Ollama 를 쓰던 PC 에서 옮겨 오기: Ollama 저장소의 모델을 앱 저장소로 가져온다(하드링크)
  h('import:scan', async () => (await engine.store.scanOllama()).map(({ blob, defaults, ...rest }) => rest));
  h('import:run', async (names) => {
    const results = await engine.store.importOllama(Array.isArray(names) ? names.map(String) : []);
    send('models:changed', {});
    return results;
  });

  // 이 PC 의 그래픽카드·RAM·CPU 와, 지금 엔진 종류로 모델이 쓸 수 있는 메모리
  h('hw:get', () => engine.hw());

  h('models:list', () => engine.list());
  h('models:show', (name) => engine.show(name));
  h('models:remove', async (name) => {
    await engine.remove(name);
    return true;
  });
  h('models:unload', (name) => engine.unload(name));
  h('models:pull', (name) => startPull(String(name)));
  h('models:cancelPull', (name) => {
    const p = pulls.get(name);
    if (p) p.ctrl.abort();
    return true;
  });
  h('models:pulls', () => [...pulls.values()].map(pullState));

  h('recs:get', async () => {
    const data = await recommend.cached();
    const stale = recommend.isStale(data);
    if (stale) refreshRecs().catch(() => {});
    return { data, stale };
  });
  h('recs:refresh', () => refreshRecs());

  h('sessions:list', (model) => sessions.list(model));
  h('sessions:counts', () => sessions.counts());
  h('sessions:get', (id) => sessions.get(id));
  h('sessions:create', (model, init) => sessions.create(model, init));
  h('sessions:update', async (id, patch) => {
    const meta = await sessions.update(id, patch || {});
    send('sessions:changed', { meta });
    return meta;
  });
  h('sessions:remove', async (id) => {
    const c = chats.get(id);
    if (c) c.abort();
    await sessions.remove(id);
    autoApprove.delete(id);
    send('sessions:changed', { removed: id });
    return true;
  });

  h('chat:send', (payload) => runChat(payload));
  h('chat:stop', (sessionId) => {
    const c = chats.get(sessionId);
    if (c) c.abort();
    return true;
  });
  h('chat:active', () => [...chats.keys()]);

  // 에이전트: 승인 응답, 자동 승인 상태, 작업 폴더 선택
  h('agent:respond', (callId, decision) => {
    const a = approvals.get(callId);
    if (a) a.resolve(['allow', 'always', 'deny'].includes(decision) ? decision : 'deny');
    return !!a;
  });
  h('agent:autoApprove', (sessionId) => [...(autoApprove.get(sessionId) || [])]);
  h('agent:resetAutoApprove', (sessionId) => {
    autoApprove.delete(sessionId);
    return true;
  });
  h('agent:tools', () => tools.DEFS.map((d) => ({ name: d.name, kind: d.kind })));
  h('agent:pickFolder', async (current) => {
    const r = await dialog.showOpenDialog(win, {
      title: '에이전트 작업 폴더 선택',
      buttonLabel: '이 폴더에서 작업',
      defaultPath: current && fs.existsSync(current) ? current : app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });

  // 웹 검색 설정: 키는 화면으로 돌려보내지 않는다(있는지 여부만)
  h('web:status', () => settings.webStatus());
  h('web:setKey', async (key) => {
    const k = String(key || '').trim();
    if (!k) throw new Error('키를 입력하세요.');
    // 저장하기 전에 실제로 한 번 검색해 본다
    const r = await web.search('Ollama', { key: k });
    if (r.engine !== '웹 전체') throw new Error(String(r.note || '키를 확인하지 못했습니다.').replace(/\s*→.*$/, ''));
    return settings.setWebKey(k);
  });
  h('web:clearKey', () => settings.setWebKey(''));

  let monitorOn = false;
  const onMon = (data) => send('monitor:data', data);
  h('monitor:start', () => {
    if (!monitorOn) {
      monitorOn = true;
      monitor.subscribe(onMon);
    }
    return true;
  });
  h('monitor:stop', () => {
    if (monitorOn) {
      monitorOn = false;
      monitor.unsubscribe(onMon);
    }
    return true;
  });

  h('shell:open', (url) => {
    openExternal(url);
    return true;
  });
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  const userData = app.getPath('userData');
  // 예전 이름(OllamaCover)으로 쓰던 대화·엔진 설정을 처음 한 번 복사해 온다(원본은 그대로 둔다)
  migrated = await migrate.fromOllamaCover(userData, { appData: app.getPath('appData'), customProfile: app.commandLine.hasSwitch('user-data-dir') }).catch(() => null);
  sessions.init(userData);
  settings.init(userData);
  recommend.init(userData);
  registerIpc();
  createWindow();
  // 실행 중에도 주기적으로 추천 목록 갱신
  recTimer = setInterval(() => refreshRecs().catch(() => {}), recommend.TTL_MS);
});

app.on('window-all-closed', () => {
  app.quit();
});

// 종료 정리: 진행 중인 작업을 멈추고, 엔진 프로세스(올린 모델)를 끝낸 뒤에 실제로 끝낸다.
let quitting = false;
app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  if (recTimer) clearInterval(recTimer);
  for (const c of chats.values()) c.abort();
  for (const p of pulls.values()) p.ctrl.abort();
  monitor.dispose();
  const hard = setTimeout(() => app.exit(0), 6000); // 정리가 멈춰도 앱은 끝낸다
  engine
    .shutdown()
    .catch(() => {})
    .finally(() => {
      clearTimeout(hard);
      app.quit();
    });
});

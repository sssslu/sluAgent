const { app, BrowserWindow, ipcMain, shell, Menu, nativeTheme, nativeImage, clipboard, dialog, protocol } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const tools = require('./tools');
const web = require('./web');
const settings = require('./settings');
const engine = require('./engine');
const { buildMessages, shrinkFiles } = require('./messages');
const attachments = require('./attachments');
const docs = require('./docs');
const sessions = require('./sessions');
const monitor = require('./monitor');
const recommend = require('./recommend');
const migrate = require('./migrate');
const hardware = require('./hardware');
const media = require('./media');
const { create: createBackground } = require('./background');
const { copyFiles } = require('./clipfiles');
const updater = require('./updater');
const { cancel } = require('./abort');

const isDev = process.argv.includes('--dev');
const HIDDEN = process.argv.includes('--hidden'); // 창을 아예 띄우지 않고 돈다(자동 시험용 — 화면은 CDP 로 본다)
let win = null;
let lastKeyAt = 0; // 마지막으로 자판을 누른 때(글을 쓰는 중이면 앱 업데이트가 저절로 앱을 끄지 않게)
let engineJob = false; // 대화 엔진 파일을 받는 중인가
let closeTimer = null;
let zipping = null; // ZIP 으로 묶는 중이면 { ctrl, job }
let migrated = null; // 이번 실행에서 예전 프로필의 대화를 복사해 왔다면 그 결과(화면에 한 번 알린다)

// 이미 켜져 있는데 한 번 더 켠 경우: 이쪽은 아무 일도 하지 않고 끝내고, 먼저 켜진 창을 앞으로 가져온다.
// app.quit() 은 그 자리에서 끝나지 않는다. 그 사이에 아래의 준비 코드가 돌면 "지난 실행이 남긴 엔진 정리"가
// 먼저 켜진 쪽의 엔진(올려 둔 모델)을 끝내 버릴 수 있으므로, 준비와 종료 정리는 primary 일 때만 한다.
const primary = app.requestSingleInstanceLock();
if (!primary) {
  app.quit();
} else {
  // 그래픽카드·RAM 을 알아내는 데 1~2초 걸린다. 창이 뜨기 전에 시작해 둔다.
  hardware.detect().catch(() => {});
  app.on('second-instance', () => background.show()); // 창을 닫고 만드는 중이었으면 그 창이 다시 나온다
}
// 알림이 이 앱의 이름으로 뜨게(설치 파일이 만든 바로가기의 이름과 같아야 한다)
if (app.isPackaged) app.setAppUserModelId('local.sluagent.app');

const background = createBackground({ window: () => win, quit: () => app.quit(), pause: () => media.control('pause'), quiet: HIDDEN });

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
      offscreen: HIDDEN,
    },
  });
  // --no-focus: 다른 창의 포커스를 빼앗지 않고 띄운다(자동 시험용)
  win.once('ready-to-show', () => {
    if (!HIDDEN) process.argv.includes('--no-focus') ? win.showInactive() : win.show();
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown') lastKeyAt = Date.now();
  });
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
  // 만드는 중에 창을 닫으면 물어본다(창만 닫고 계속 만들지, 앱을 끌지). 화면이 대답하지 않으면 그냥 끈다
  win.on('close', (e) => {
    if (quitting || !background.working()) return;
    e.preventDefault();
    background.show(); // 작업 표시줄에서 닫으면 창이 최소화되어 있을 수 있다: 묻는 것이 보이게
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => app.quit(), 2500);
    send('app:closing', {});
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

// ---------- 그림을 읽는 추가 파일 받기 ----------
const visionPulls = new Map(); // 모델 이름 -> { name, completed, total, percent, phase, ctrl }
const visionState = (p) => ({ name: p.name, phase: p.phase, completed: p.completed, total: p.total, percent: p.percent });

function startVisionPull(name) {
  if (visionPulls.has(name)) return visionState(visionPulls.get(name));
  const p = { name, phase: 'prepare', completed: 0, total: 0, percent: 0, ctrl: new AbortController() };
  visionPulls.set(name, p);
  let lastSent = 0;
  engine
    .visionPull(
      name,
      (ev) => {
        Object.assign(p, { phase: ev.phase, completed: ev.completed, total: ev.total, percent: ev.percent });
        if (Date.now() - lastSent < 200) return;
        lastSent = Date.now();
        send('vision:progress', visionState(p));
      },
      p.ctrl.signal
    )
    .then(
      () => ({ name, done: true, ok: true }),
      (e) => ({ name, done: true, ok: false, cancelled: p.ctrl.signal.aborted, error: String((e && e.message) || e) })
    )
    .then((r) => {
      visionPulls.delete(name);
      send('vision:progress', r);
    });
  return visionState(p);
}

// ---------- 채팅 · 에이전트 ----------
const chats = new Map(); // sessionId -> AbortController
const turns = new Set(); // 돌고 있는 차례들(답을 저장하거나 이전 답을 되돌려 놓을 때까지)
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
  let cur;
  try {
    cur = await sessions.edit(sessionId, (s) => {
      s.messages.push(msg);
      s.updatedAt = Date.now();
    });
  } catch (e) {
    if (e && e.code === 'EGONE') return; // 그사이 지운 대화: 되살리지 않는다
    throw e;
  }
  send('sessions:changed', { meta: sessions.metaOf(cur) });
}

// 대화에 이미 나온 주소(사용자가 쓴 주소, 검색 결과로 나온 주소)와 웹 도구 사용 여부
function webContext(s) {
  const knownUrls = new Set();
  let webSeen = false;
  for (const m of s.messages) {
    if (m.role === 'tool' && tools.KIND[m.name] === 'web') webSeen = true;
    if (m.role === 'user') for (const u of web.urlsIn(m.content)) knownUrls.add(web.normUrl(u));
    else if (m.role === 'tool' && m.name === 'web_search') for (const u of web.resultUrls(m.content)) knownUrls.add(web.normUrl(u));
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
      // 결과로 나온 주소만 "이미 나온 주소" 로 친다(요약 글 안에 적힌 주소는 치지 않는다 — web.resultUrls)
      if (r.ok) for (const u of web.resultUrls(r.text)) ctx.knownUrls.add(web.normUrl(u));
    }
  }
  return r;
}

// 보낼 준비: 설정을 확인하고, 사용자 메시지를 저장한다("다시 생성" 이면 마지막 질문 뒤의 답을 걷어 낸다).
//   → { s: 저장된 대화, caps, wantAgent, wantWeb, removed: 걷어 낸 이전 답 }
async function prepareChat(sessionId, content, regenerate, attached) {
  let s = await sessions.get(sessionId);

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

  // 그림을 붙였는데 이 모델에 그림을 읽는 파일이 없으면 여기서 알린다(저장하고 나서 실패하면 그 대화는 계속 실패한다)
  const media = (attached || []).some((a) => a && (a.kind === 'image' || a.kind === 'video')) || (regenerate && s.messages.some(attachments.hasMedia));
  if (media && !caps.includes('vision')) throw new Error('이 모델이 그림을 보려면 추가 파일이 필요합니다. 입력창 위의 [받기]를 눌러 받은 뒤 다시 보내세요.');

  let removed = [];
  const saved = regenerate ? [] : await attachments.save(sessionId, attached);
  s = await sessions
    .edit(sessionId, (cur) => {
      if (regenerate) {
        let cut = cur.messages.length;
        while (cut > 0 && cur.messages[cut - 1].role !== 'user') cut--;
        if (!cut) throw new Error('다시 생성할 메시지가 없습니다.');
        removed = cur.messages.splice(cut);
      } else {
        const text = String(content || '').trim();
        if (!text && !saved.length) throw new Error('빈 메시지입니다.');
        cur.messages.push({ role: 'user', content: text, ...(saved.length ? { attachments: saved } : {}), at: Date.now() });
        if (!cur.titleLocked && cur.messages.filter((m) => m.role === 'user').length === 1) cur.title = titleFrom(text || saved.map((a) => a.name).join(', '));
      }
      cur.updatedAt = Date.now();
    })
    .catch(async (e) => {
      await attachments.drop(sessionId, attachments.filesOf(saved));
      throw e;
    });
  return { s, caps, wantAgent, wantWeb, removed };
}

async function runChat({ sessionId, content, regenerate, attachments: attached }) {
  if (chats.has(sessionId)) throw new Error('이미 응답을 생성 중입니다.');
  const ctrl = new AbortController();
  chats.set(sessionId, ctrl); // 준비하는 동안에도 자리를 잡아 둔다(거의 동시에 온 두 번째 요청이 함께 돌지 않게)
  let prep;
  try {
    // 이미지 · 영상 · 소리 엔진이 올려 둔 모델을 비운다(같은 메모리를 쓴다). 만드는 중이면 여기서 알리고 끝난다
    await media.yieldTo('chat');
    prep = await prepareChat(sessionId, content, regenerate, attached);
  } catch (e) {
    chats.delete(sessionId);
    throw e;
  }
  // removed: "다시 생성" 으로 걷어 낸 이전 답. 새 답이 하나도 나오지 않으면 끝에서 되돌려 놓는다
  const { s, caps, wantAgent, wantWeb, removed } = prep;
  send('sessions:changed', { meta: sessions.metaOf(s) });

  const numCtx = s.numCtx > 0 ? s.numCtx : 0;
  let think;
  if (caps.includes('thinking') && typeof s.think === 'boolean') think = s.think;
  const webKey = wantWeb ? settings.webKey() : '';
  const mode = { files: wantAgent, web: wantWeb, webFull: !!webKey }; // webFull = 키가 있어 웹 전체를 검색
  const useTools = wantAgent || wantWeb;
  const toolSchema = useTools ? tools.schema(mode) : undefined;
  const ctx = { cwd: wantAgent ? s.agent.cwd : '', signal: ctrl.signal, deniedKeys: new Set(), allowed: new Set(tools.names(mode)), lastQuery: '', webKey, ...webContext(s) };

  const turn = (async () => {
    let finalMsg = null;
    let lastStats = null;
    let error = null;
    let produced = false; // 이번 차례에 저장한 답이 있는가
    let release = () => {};
    // 컨텍스트가 넘칠 때 도구 결과를 줄이는 단계: 그대로 → 오래된 것을 줄임 → 가장 최근 것 하나만 남기고 그것도 줄임.
    // 마지막 단계가 없으면, 최근 결과 두 개가 컨텍스트보다 큰 대화는 무엇을 보내도 계속 같은 오류로 끝난다.
    const TRIMS = [undefined, { keepRecent: 2, trimTo: 600 }, { keepRecent: 1, trimTo: 600, recentTo: 3000 }];
    // 붙인 파일 · 그림: 한 번 줄였으면 이번 차례가 끝날 때까지 그대로 쓴다(도구를 쓰는 단계마다 다시 넘치지 않게)
    let fileCap = 0;
    let lastMediaOnly = false;
    const images = new Map();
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
        const texts = await attachments.texts(sessionId, cur.messages);
        const mediaTurns = cur.messages.filter(attachments.hasMedia).length;
        let precheck = texts.size > 0;
        let trim = 0;
        // 컨텍스트가 넘치면(엔진은 조용히 자르지 않고 오류를 낸다) 줄여서 다시 보낸다:
        // 붙인 파일을 앞부분만 → 예전에 붙인 그림을 뺌 → 파일을 더 줄임 → 도구 결과를 줄임
        for (let tries = 0; ; tries++) {
          let messages = [];
          try {
            messages = await attachments.fill(sessionId, buildMessages(cur, mode, { ...TRIMS[trim], texts, fileCap, lastMediaOnly }), images);
            result = await engine.chat({ model: cur.model, messages, tools: toolSchema, think, numCtx, precheck }, handlers, ctrl.signal);
            break;
          } catch (e) {
            const over = e && e.code === 'context' && !ctrl.signal.aborted && tries < 10;
            // 파일이 긴 것이 까닭이면 한 번 줄이는 것으로 끝난다. 그래도 넘칠 때만 예전 그림을 뺀다
            if (over && mediaTurns > 1 && !lastMediaOnly && (fileCap || !texts.size)) {
              lastMediaOnly = true;
              handlers.onStatus('대화가 길어 예전에 붙인 그림을 빼고 다시 보내는 중…');
              continue;
            }
            if (over && texts.size) {
              const all = messages.reduce((n, m) => n + String(m.content || '').length, 0);
              const next = shrinkFiles([...texts.values()].map((t) => t.length), fileCap, e.promptTokens, e.ctx, all, engine.imageTokens(messages));
              if (next) {
                fileCap = next;
                handlers.onStatus('붙인 파일이 길어 앞부분만 보내는 중…');
                continue;
              }
            }
            if (over && mediaTurns > 1 && !lastMediaOnly) {
              lastMediaOnly = true;
              continue;
            }
            if (over && trim + 1 < TRIMS.length && cur.messages.some((m) => m.role === 'tool')) {
              handlers.onStatus(trim === 0 ? '대화가 길어 오래된 도구 결과를 줄여서 다시 보내는 중…' : '아직 길어서 최근 도구 결과도 줄여서 다시 보내는 중…');
              trim++;
              continue;
            }
            // 미리 세어 본 것뿐이고 더 줄일 것이 없다: 그대로 보내 본다
            if (over && e.pre) {
              precheck = false;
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
          // 붙인 것을 다 보내지 못했으면 표시해 둔다(모델이 못 본 부분이 있다)
          const longest = Math.max(0, ...[...texts.values()].map((t) => t.length));
          if (fileCap && longest > fileCap) msg.fileCut = { sent: fileCap, total: longest };
          if (lastMediaOnly) msg.oldMediaCut = true;
          // 웹 검색을 켰는데 한 번도 검색하지 않고 답했다면 표시해 둔다(기억으로 답한 것이라 최신 정보·출처가 틀릴 수 있다)
          if (wantWeb && step === 0 && !calls.length && !stopped && acc) msg.noSearch = true;
          await appendMessage(sessionId, msg);
          produced = true;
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
    // "다시 생성" 을 눌렀는데 새 답이 하나도 나오지 않았다(모델을 올리지 못함, 첫 글자 전에 중지 등):
    // 걷어 낸 이전 답을 되돌려 놓는다. 예전에는 이전 답이 그대로 사라졌다.
    let restored = false;
    if (removed.length && !produced && !sessions.isGone(sessionId)) {
      try {
        const back = await sessions.edit(sessionId, (cur) => {
          cur.messages.push(...removed);
        });
        send('sessions:changed', { meta: sessions.metaOf(back) });
        restored = true;
      } catch {}
    }
    if (sessions.isGone(sessionId)) error = null; // 그사이 지운 대화: 알릴 오류가 아니다
    chats.delete(sessionId);
    for (const [callId, a] of approvals) if (a.sessionId === sessionId) approvals.delete(callId);
    send('chat:done', { sessionId, message: finalMsg, stats: lastStats, stopped: ctrl.signal.aborted, error, restored });
  })()
    .catch(() => {})
    .finally(() => turns.delete(turn));
  turns.add(turn);
  return { ok: true, userMessage: regenerate ? null : s.messages[s.messages.length - 1], title: s.title, agent: wantAgent, web: wantWeb };
}

// 하던 일을 모두 멈추고 엔진(올려 둔 모델)을 내린다. 앱을 끝내기 전과 업데이트를 설치하기 전에 부른다.
// 받던 파일은 취소(cancel)가 아니라 그냥 멈춘다: 남겨 두었다가 다음에 이어받는다.
// 답하던 대화가 저장을 마칠 때까지 기다린다 — 예전에는 기다리지 않아서, "다시 생성"을 누르고 답이 나오기 전에 앱을 닫으면
// 걷어 낸 이전 답을 되돌려 놓지 못하고 끝나 그 답이 사라졌다.
async function stopWork() {
  for (const c of chats.values()) c.abort();
  for (const p of [...pulls.values(), ...visionPulls.values()]) p.ctrl.abort();
  if (zipping) zipping.ctrl.abort(); // 반쯤 쓴 파일은 스스로 치운다
  await Promise.allSettled([engine.shutdown(), media.shutdown(), zipping && zipping.job, ...turns]);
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

// 갤러리에 보일 작은 그림
function shrinkImage(file, max) {
  const img = nativeImage.createFromPath(file);
  if (img.isEmpty()) return null;
  const { width, height } = img.getSize();
  const s = Math.min(1, max / Math.max(width, height));
  return (s < 1 ? img.resize({ width: Math.round(width * s), height: Math.round(height * s), quality: 'good' }) : img).toJPEG(82);
}

// 파일 · 폴더를 고르는 창. 창을 띄우지 않는 시험에서는 환경 변수로 준 것을 고른 셈 친다
async function askSave(name, filters) {
  if (HIDDEN) return process.env.SLUAGENT_TEST_SAVE ? path.join(process.env.SLUAGENT_TEST_SAVE, name) : null;
  const r = await dialog.showSaveDialog(win, { title: '다른 이름으로 저장', defaultPath: path.join(app.getPath('downloads'), name), filters });
  return r.canceled || !r.filePath ? null : r.filePath;
}
async function askFolder(options) {
  if (HIDDEN) return process.env.SLUAGENT_TEST_FOLDER || null;
  const r = await dialog.showOpenDialog(win, { ...options, properties: ['openDirectory', ...(options.properties || [])] });
  return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
}

// 만든 결과(이미지 · 영상 · 소리)를 화면이 볼 수 있게 내주는 전용 주소. 결과 폴더 안의 파일만 내준다.
// 영상 · 소리는 중간부터 재생할 수 있게 범위 요청(Range)을 받는다.
protocol.registerSchemesAsPrivileged([{ scheme: media.outputs.SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
function registerMediaProtocol() {
  const { Readable } = require('stream');
  protocol.handle(media.outputs.SCHEME, async (request) => {
    const hit = await media.outputs.open(request.url).catch(() => null);
    if (!hit) return new Response('not found', { status: 404 });
    let st;
    try {
      st = await fs.promises.stat(hit.file);
    } catch {
      return new Response('not found', { status: 404 });
    }
    const headers = { 'Content-Type': hit.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
      let end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (!(start <= end) || start >= st.size) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + st.size } });
      const body = Readable.toWeb(fs.createReadStream(hit.file, { start, end }));
      return new Response(body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': String(end - start + 1) } });
    }
    return new Response(st.size ? Readable.toWeb(fs.createReadStream(hit.file)) : null, { status: 200, headers: { ...headers, 'Content-Length': String(st.size) } });
  });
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

  // 엔진이 달라지면(설치 · 업데이트 · 되돌리기 · 종류 바꾸기) 모델이 쓸 수 있는 메모리도 달라질 수 있다:
  // 다시 계산해서 화면(순위의 "이 PC 에서 돌아가는가", 리소스 표시)에 알린다. 예전에는 종류를 바꿀 때만 알렸다.
  const hwChanged = async (known) => {
    const hw = known || (await engine.refreshHardware().catch(() => null));
    monitor.refreshHardware();
    if (hw) send('hw:changed', hw);
  };
  engine.onHardware((hw) => hwChanged(hw).catch(() => {}));

  // 엔진: 설치, 업데이트, 설정, 로그
  let engineCtrl = null;
  // 엔진 파일을 받는 작업(처음 설치·업데이트)을 하나만 돌리고, 진행 상태를 화면에 보낸다
  const runEngineJob = (start, doneText) => {
    if (engineCtrl) return true;
    engineCtrl = new AbortController();
    engineJob = true;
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
        engineJob = false;
        send('backend:changed', {});
        hwChanged().catch(() => {});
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
    if (engineCtrl) cancel(engineCtrl);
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
    await hwChanged();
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
    media.applyConfig(engine.config()); // 쉬면 내리는 시간은 미디어 엔진도 같이 쓴다
    return engine.config();
  });
  h('engine:devices', async () => {
    await engine.init();
    return engine.runtime.listDevices();
  });
  // 엔진 종류 바꾸기(auto | cuda12 | vulkan | cpu)
  h('engine:setVariant', async (v) => {
    const st = await engine.setVariant(String(v || 'auto'));
    send('backend:changed', {});
    await hwChanged();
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
    const vp = visionPulls.get(name);
    if (vp) cancel(vp.ctrl);
    await engine.remove(name);
    return true;
  });
  h('models:unload', (name) => engine.unload(name));
  h('models:pull', (name) => startPull(String(name)));
  h('models:cancelPull', (name) => {
    const p = pulls.get(name);
    if (p) cancel(p.ctrl);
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
  // 같은 질문을 다른 모델에게: 대화의 앞부분을 그 모델의 새 대화로 옮긴다. 도구를 못 쓰는 모델이면 에이전트 · 웹 검색은 끈다
  h('sessions:fork', async (id, model, count) => {
    const name = String(model);
    const caps = (await engine.show(name)).capabilities || []; // 설치되지 않은 모델이면 여기서 끝난다
    const s = await sessions.fork(String(id), name, Number(count) || 0, (to, messages) => attachments.copyTo(String(id), to, messages));
    if (!caps.includes('tools') && s.agent && (s.agent.enabled || s.agent.web)) {
      s.agent = { ...s.agent, enabled: false, web: false };
      await sessions.update(s.id, { agent: s.agent });
    }
    send('sessions:changed', { meta: sessions.metaOf(s) });
    return s;
  });
  h('sessions:remove', async (id) => {
    const c = chats.get(id);
    if (c) c.abort();
    await sessions.remove(id);
    await attachments.removeAll(id);
    autoApprove.delete(id);
    send('sessions:changed', { removed: id });
    return true;
  });

  // 붙인 파일에서 글을 꺼낸다(보내기 전에 화면이 부른다). 저장은 보낼 때 한다
  h('attach:readFile', (name, bytes) => docs.read(String(name || ''), bytes));
  h('attach:bytes', (sessionId, file) => attachments.read(String(sessionId), String(file)));
  h('vision:info', async (name) => {
    const p = visionPulls.get(String(name));
    if (p) return { state: 'pulling', ...visionState(p) };
    return engine.visionInfo(String(name));
  });
  h('vision:pull', (name) => startVisionPull(String(name)));
  h('vision:cancel', (name) => {
    const p = visionPulls.get(String(name));
    if (p) cancel(p.ctrl);
    return true;
  });

  h('chat:send', (payload) => runChat(payload));
  h('chat:stop', (sessionId) => {
    const c = chats.get(sessionId);
    if (c) c.abort();
    return true;
  });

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
  h('agent:pickFolder', (current) =>
    askFolder({
      title: '에이전트 작업 폴더 선택',
      buttonLabel: '이 폴더에서 작업',
      defaultPath: current && fs.existsSync(current) ? current : app.getPath('documents'),
      properties: ['createDirectory'],
    })
  );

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

  // ---------- 이미지 · 영상 · 소리 ----------
  h('media:status', () => media.status());
  h('media:installEngine', (id) => media.installEngine(String(id)));
  h('media:cancelEngine', (id) => media.cancelEngine(String(id)));
  h('media:reinstallEngine', (id) => media.reinstallEngine(String(id)));
  h('media:engineLog', (id) => media.engineLog(String(id)));
  const openDir = async (dir) => {
    await fs.promises.mkdir(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
    return true;
  };
  h('media:openFolder', (which) => openDir(media.folderOf(String(which))));
  h('media:catalog', () => media.getCatalog());
  h('media:refreshCatalog', () => media.refreshCatalog());
  h('media:models', (kind) => media.models(kind ? String(kind) : undefined));
  h('media:install', (item, quant) => media.installModel(String(item), String(quant || '')));
  h('media:cancelInstall', (id) => media.cancelInstall(String(id)));
  h('media:installs', () => media.installs());
  h('media:remove', (id) => media.removeModel(String(id)));
  h('media:loras', () => media.listLoras());
  h('media:pickLora', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'LoRA 파일 가져오기',
      buttonLabel: '가져오기',
      filters: [{ name: 'LoRA', extensions: ['safetensors', 'gguf', 'ckpt', 'pt'] }],
      properties: ['openFile', 'multiSelections'],
    });
    if (r.canceled || !r.filePaths.length) return { added: [], errors: [] };
    const added = [];
    const errors = [];
    for (const f of r.filePaths.slice(0, 20)) {
      try {
        added.push(await media.importLoraFile(f));
      } catch (e) {
        errors.push(path.basename(f) + ': ' + String((e && e.message) || e));
      }
    }
    return { added, errors };
  });
  h('media:importLoraHF', (spec) => media.importLoraHF(String(spec || '')));
  h('media:cancelLoraImport', () => media.cancelLoraImport());
  h('media:loraPull', () => media.loraPullState());
  h('media:removeLora', (file) => media.removeLora(String(file)));
  h('media:generate', (payload) => media.generate(payload && typeof payload === 'object' ? payload : {}));
  h('media:control', (action, id) => media.control(action, id)); // 대기열: pause · resume · skip · drop · clear · stop
  h('media:state', () => ({ job: media.job(), queue: media.queue() }));
  h('media:outputs', (kind, want) => media.listOutputs(kind, want));
  h('media:outputIds', (kind, want) => media.outputIds(kind, want));
  h('media:outputNear', (kind, id, want) => media.outputNear(kind, id, want));
  h('media:mark', (kind, ids, patch) => media.markOutputs(kind, ids, patch));
  h('media:purge', (kind, ids) => media.purgeOutputs(kind, ids));
  h('media:sourceBytes', (kind, file) => media.sourceBytes(String(kind), file));
  // 그림을 클립보드에(다른 프로그램에 바로 붙여넣는다)
  h('media:copyImage', async (id) => {
    const { file } = await media.outputFile('image', id);
    const img = nativeImage.createFromPath(file);
    if (img.isEmpty()) throw new Error('이 형식은 그림으로 복사하지 못합니다. 파일 복사를 써 보세요.');
    if (!HIDDEN) clipboard.writeImage(img);
    return img.getSize();
  });
  // 파일째 클립보드에(탐색기에서 Ctrl+V)
  h('media:copyFiles', async (kind, ids) => {
    const list = await media.outputFiles(kind, ids);
    await copyFiles(list.map((x) => x.file), { dry: HIDDEN });
    return list.length;
  });
  h('media:zip', async (kind, ids) => {
    if (zipping) throw new Error('다른 ZIP 파일을 만드는 중입니다. 끝난 뒤에 다시 하세요.');
    const now = new Date();
    const name = `sluAgent-${{ image: '이미지', video: '영상', audio: '소리' }[kind] || kind}-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}.zip`;
    const dest = await askSave(name, [{ name: 'ZIP', extensions: ['zip'] }]);
    if (!dest || zipping) return null;
    const ctrl = new AbortController();
    send('media:zipping', { count: ids.length });
    const job = media.zipOutputs(kind, ids, dest, ctrl.signal);
    zipping = { ctrl, job };
    try {
      return { path: dest, count: await job };
    } finally {
      zipping = null;
    }
  });
  // 이 PC 에 있는 모델 파일 가져오기
  h('media:adoptPlaces', () => media.adoptPlaces());
  h('media:adoptPick', () => askFolder({ title: '모델 파일이 있는 폴더 고르기', buttonLabel: '이 폴더에서 찾기' }));
  h('media:adoptScan', (dir) => media.adoptScan(dir));
  h('media:adoptRun', (keys) => media.adoptRun(keys));
  h('media:revealOutput', async (kind, id) => {
    const { file } = await media.outputFile(kind, id);
    shell.showItemInFolder(file);
    return true;
  });
  h('media:openOutputs', (kind) => openDir(media.outputs.KINDS.includes(kind) ? media.paths.outputsDir(kind) : media.paths.outputsRoot()));
  // 결과 파일을 통째로 화면에 건넨다 — 앱이 직접 풀어서 재생하는 형식(AVI)에 쓴다
  h('media:outputBytes', async (kind, id) => {
    const { file } = await media.outputFile(kind, id);
    const st = await fs.promises.stat(file);
    if (st.size > 768 * 1024 * 1024) throw new Error('파일이 너무 커서 앱 안에서 재생하지 못합니다. [폴더에서 보기]로 열어 주세요.');
    return fs.promises.readFile(file);
  });
  h('media:exportOutput', async (kind, id) => {
    const { rec, file } = await media.outputFile(kind, id);
    const dest = await askSave(rec.file, [{ name: rec.ext.toUpperCase(), extensions: [rec.ext] }]);
    if (dest) await fs.promises.copyFile(file, dest);
    return dest;
  });

  // 앱 업데이트(updater.js): 상태는 'update:state' 로도 알린다
  h('update:state', () => updater.status());
  h('update:check', () => updater.check({ manual: true }));
  h('update:download', () => updater.check({ manual: true, download: true }));
  h('update:install', () => updater.install({ auto: false }));
  h('update:later', () => updater.later());
  h('update:setAuto', (on) => updater.setAuto(!!on));
  h('update:openPage', () => {
    openExternal(updater.status().page);
    return true;
  });

  h('shell:open', (url) => {
    openExternal(url);
    return true;
  });

  // 만드는 중에 창을 닫을 때 화면이 하는 대답: seen(물어보는 중) · background(창만 닫고 계속) · quit(앱 끄기)
  h('app:close', (answer) => {
    clearTimeout(closeTimer);
    if (answer === 'background') background.hide();
    else if (answer === 'quit') app.quit();
    return true;
  });
}

app.whenReady().then(async () => {
  if (!primary) return; // 두 번째 실행: 끝나는 중이다
  Menu.setApplicationMenu(null);
  const userData = app.getPath('userData');
  // 예전 이름(OllamaCover)으로 쓰던 대화·엔진 설정을 처음 한 번 복사해 온다(원본은 그대로 둔다)
  migrated = await migrate.fromOllamaCover(userData, { appData: app.getPath('appData'), customProfile: app.commandLine.hasSwitch('user-data-dir') }).catch(() => null);
  sessions.init(userData);
  attachments.init(userData);
  settings.init(userData);
  recommend.init(userData);
  media.outputs.setShrink(shrinkImage);
  media.init({ userData, send, engine, chatting: () => chats.size > 0, onQueue: background.onQueue });
  media.applyConfig(engine.config());
  registerMediaProtocol();
  // 앱 업데이트: 무언가 하는 중(답하는 중 · 받는 중 · 만드는 중)이면 저절로 끄고 설치하지 않는다
  await updater
    .init({
      version: app.getVersion(),
      exe: app.getPath('exe'),
      packaged: app.isPackaged,
      argv: process.argv,
      notify: (s) => send('update:state', s),
      // 하는 중: 답하는 중 · 모델이나 엔진을 받는 중 · 만드는 중 · 방금(2분 안에) 글을 쓰고 있었음
      busy: () => chats.size > 0 || pulls.size > 0 || visionPulls.size > 0 || media.busy() || media.downloading() || !!zipping || engineJob || Date.now() - lastKeyAt < 120000,
      // 설치 프로그램을 띄우기 전에 엔진(올려 둔 모델)을 내린다. 설치 프로그램은 1~2초 안에 앱을 강제로 끝내므로 먼저 해 둔다.
      prepareQuit: async () => {
        await Promise.race([stopWork(), new Promise((r) => setTimeout(r, 6000))]);
      },
      quit: () => app.quit(),
      getAuto: () => settings.get('autoUpdate', true),
      setAuto: (on) => settings.set('autoUpdate', !!on),
    })
    .catch(() => {});
  registerIpc();
  createWindow();
  // 설치한 앱(또는 시험용 주소를 준 실행)에서만 켤 때마다 확인한다 — 개발 실행이 켤 때마다 GitHub 를 부르지 않게
  if (app.isPackaged || process.env.SLUAGENT_UPDATE_API) updater.start();
  // 실행 중에도 주기적으로 추천 목록 갱신
  recTimer = setInterval(() => refreshRecs().catch(() => {}), recommend.TTL_MS);
});

app.on('window-all-closed', () => {
  app.quit();
});

// 종료 정리: 진행 중인 작업을 멈추고, 엔진 프로세스(올린 모델)를 끝낸 뒤에 실제로 끝낸다.
let quitting = false;
app.on('before-quit', (e) => {
  if (!primary || quitting) return; // 두 번째 실행은 정리할 것이 없다(엔진은 먼저 켜진 쪽의 것이다)
  quitting = true;
  e.preventDefault();
  if (recTimer) clearInterval(recTimer);
  monitor.dispose();
  updater.dispose();
  const hard = setTimeout(() => app.exit(0), 6000); // 정리가 멈춰도 앱은 끝낸다
  stopWork().finally(() => {
    clearTimeout(hard);
    app.quit();
  });
});

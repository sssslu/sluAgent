// 시험 틀: 진짜 src/main/main.js 를 창 없이 node 에서 그대로 돌린다. 화면이 하는 일(말 보내기 · 승인 창에 답하기)은 시험이 한다.
//   electron   여기 든 흉내로 갈음한다. 창으로 오는 알림은 app.next(통로) 로 기다린다
//   엔진       fake-engine.js(이름이 strata/ 로 시작하는 모델은 fake-strata.js)를 띄운다. 모델이 할 말은 시험이 정한다:  app.model = (요청) => ({ content, toolCalls: [{ name, args }] })
//   시간       10초가 넘는 타이머는 저절로 울리지 않는다. app.timers 에 두었다가 시험이 ring() 으로 울린다
//              ("승인을 1분 기다리면 …" 을 1분 기다리지 않고, 바쁜 PC 에서도 똑같이 본다)
// 데이터는 모두 시험 폴더(dir) 안에 둔다. 인터넷 · GPU 를 쓰지 않는다. main.js 는 한 프로세스에서 한 번만 돌므로 앱도 하나다.
//   SLUAGENT_TEST_SRC=<폴더>   그 폴더의 src 로 돌린다(고치기 전 판에서는 시험이 실패하는지 볼 때). 시험이 앱의 모듈을 직접 부를 때도 main('engine/server') 처럼 여기 것을 쓴다
// 쓰는 곳: test-chat-turn.js · test-strata-chat.js
const fs = require('fs');
const http = require('http');
const path = require('path');
const Module = require('module');
const { EventEmitter } = require('events');
const { listen } = require('./media-fakes');

const ROOT = path.resolve(process.env.SLUAGENT_TEST_SRC || path.join(__dirname, '..', '..'));
const LIMIT_MS = 90000; // 기다리는 한도(바쁜 PC 에서도 넉넉하게)
const LONG_MS = 10000;

const main = (name) => require(path.join(ROOT, 'src', 'main', name));
const { setTimeout: later, clearTimeout: cancel } = globalThis;

// 긴 타이머는 걸어 두기만 한다
const timers = new Set(); // { ms, ring() }
globalThis.setTimeout = (fn, ms, ...args) => {
  if (!(ms > LONG_MS)) return later(fn, ms, ...args);
  const t = { ms, ring: () => timers.delete(t) && fn(...args), ref: () => t, unref: () => t };
  timers.add(t);
  return t;
};
globalThis.clearTimeout = (t) => timers.delete(t) || cancel(t);

//   dir: 시험 폴더, models: 설치된 셈 칠 모델 이름들, vramMB: 그래픽카드 메모리(에이전트는 24GB 부터 된다)
async function start({ dir, models: names, vramMB = 16384 }) {
  const models = names.filter((n) => !n.startsWith('strata/'));
  const at = (...parts) => path.join(dir, ...parts);
  fs.mkdirSync(at('user'), { recursive: true });
  fs.writeFileSync(at('hw.json'), JSON.stringify({ gpus: [{ name: 'Test GPU', vendor: 'nvidia', vramMB }], ramMB: 32768, cpu: { name: 'Test CPU', cores: 8, threads: 16 } }));

  const app = {
    model: null, // (요청 { tokens, ctx, over, messages, tools }) => 모델이 할 말. 기다렸다 말하게 하려면 Promise
    approve: null, // (승인 창에 뜬 내용) => 'allow' | 'always' | 'deny'. 없거나 null 을 주면 답하지 않는다
    asked: [], // 떴던 승인 창
    requests: [], // 엔진이 받은 대화 요청(보낸 그대로의 messages)
    counted: [], // 엔진에게 토큰을 세어 달라고 한 글의 길이
    timers,
  };
  const heard = new Set();
  const handlers = new Map();
  const running = new Set(); // 답하는 중인 대화

  // ---------- 가짜 엔진이 할 말을 물어 오는 곳 ----------
  const brain = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (d) => parts.push(d));
    req.on('end', async () => {
      const q = JSON.parse(Buffer.concat(parts).toString('utf8'));
      let said = {};
      if (q.counted) app.counted.push(q.counted);
      else {
        app.requests.push(q);
        try {
          if (!q.over) said = await app.model(q);
        } catch (e) {
          said = { error: '시험이 정한 답에서 오류: ' + e.message };
        }
      }
      res.end(JSON.stringify(said));
    });
  });
  const port = await listen(brain);

  for (const k of Object.keys(process.env)) if (/^(SLUAGENT|FAKE|OLLAMA)_/.test(k)) delete process.env[k];
  Object.assign(process.env, {
    SLUAGENT_HOME: at('home'),
    OLLAMA_MODELS: at('none'),
    SLUAGENT_FAKE_HW: at('hw.json'),
    SLUAGENT_HF_BASE: 'http://127.0.0.1:9', // 어쩌다 부르더라도 밖으로 나가지 않게
    SLUAGENT_ENGINE_EXE: process.execPath,
    SLUAGENT_ENGINE_PREARGS: JSON.stringify([path.join(__dirname, 'fake-engine.js')]),
    FAKE_BRAIN: `http://127.0.0.1:${port}/`,
    FAKE_STARTS: at('starts.log'),
    FAKE_LOAD_MS: '0',
    FAKE_CHAT_MS: '0',
    SLUAGENT_STRATA_EXE: process.execPath,
    SLUAGENT_STRATA_SMI: require('./strata-fakes').smi(),
    SLUAGENT_STRATA_PREARGS: JSON.stringify([path.join(__dirname, 'fake-strata.js')]),
    FAKE_ST_LOG: at('strata.log'),
  });
  if (names.length > models.length) {
    // 진짜 목록에서 파일 크기만 10바이트로 바꾼 것
    const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'main', 'strata', 'catalog.json'), 'utf8'), (k, v) => (k === 'size' && typeof v === 'number' ? 10 : v));
    fs.writeFileSync(at('catalog.json'), JSON.stringify(list));
    process.env.SLUAGENT_STRATA_CATALOG = at('catalog.json');
    const { find } = main('strata/catalog');
    const st = main('strata/store');
    for (const name of names.filter((n) => n.startsWith('strata/'))) {
      for (const { rel } of [...st.filesOf(find(name)), st.visionOf(find(name).model)]) {
        fs.mkdirSync(path.dirname(st.absOf(rel)), { recursive: true });
        fs.writeFileSync(st.absOf(rel), '0123456789');
      }
      await st.add(find(name), name);
    }
  }

  // ---------- 화면 노릇 ----------
  const call = async (ch, ...args) => {
    const r = await handlers.get(ch)({}, ...structuredClone(args));
    if (!r.ok) throw new Error(r.error);
    return structuredClone(r.data);
  };
  const send = (ch, payload) => {
    const e = { ch, p: structuredClone(payload) };
    if (ch === 'chat:done') running.delete(e.p.sessionId);
    if (ch === 'agent:approval') {
      app.asked.push(e.p);
      const answer = app.approve && app.approve(e.p);
      if (answer) setImmediate(() => call('agent:respond', e.p.callId, answer));
    }
    for (const fn of [...heard]) fn(e);
  };
  const quiet = (p) => (p.catch(() => {}), p); // 기다리다 만 것이 시험이 끝난 뒤에 오류로 터지지 않게
  // 앞으로 올 알림 하나를 기다린다 → 그 내용. hit: 통로 이름 또는 (알림) => 맞는가
  const next = (hit) =>
    quiet(
      new Promise((resolve, reject) => {
        const on = (e) => {
          if (typeof hit === 'function' ? !hit(e) : e.ch !== hit) return;
          cancel(timer);
          heard.delete(on);
          resolve(e.p);
        };
        const timer = later(() => heard.delete(on) && reject(new Error('기다리던 알림이 오지 않는다: ' + hit)), LIMIT_MS);
        heard.add(on);
      })
    );
  const talk = async (sessionId, content, more) => {
    const done = next((e) => e.ch === 'chat:done' && e.p.sessionId === sessionId);
    running.add(sessionId);
    await call('chat:send', { sessionId, content, ...more }).catch((e) => {
      running.delete(sessionId);
      throw e;
    });
    return done;
  };

  // ---------- electron 흉내 ----------
  // 앱이 켜지고 대화하고 꺼지는 데 쓰는 것만 있다. 나머지를 부르면 그 자리에서 오류가 난다
  let opened;
  let failed;
  const ready = new Promise((resolve, reject) => ([opened, failed] = [resolve, reject]));
  let win;
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      win = this;
    }
    webContents = Object.assign(new EventEmitter(), { send, setWindowOpenHandler() {} });
    isDestroyed = () => false;
    loadFile = () => opened();
  }
  const electron = {
    app: Object.assign(new EventEmitter(), {
      isPackaged: false,
      commandLine: { hasSwitch: () => true }, // 시험용 프로필: 예전 앱의 대화를 찾지 않는다
      requestSingleInstanceLock: () => true,
      whenReady: async () => {},
      getVersion: () => '0.0.1',
      getPath: (name) => at(name === 'userData' ? 'user' : name),
      getAppMetrics: () => [],
      quit() {},
      exit() {},
    }),
    BrowserWindow,
    powerSaveBlocker: { start: () => 1, stop() {} },
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn), on() {} },
    Menu: { setApplicationMenu() {} },
    nativeTheme: {},
    // 줄인 그림은 크기만 적힌 글이 된다
    nativeImage: { createFromDataURL: () => ({ isEmpty: () => false, resize: ({ width, height }) => ({ toJPEG: () => Buffer.from(`${width}x${height}`) }) }) },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    safeStorage: { isEncryptionAvailable: () => false },
    dialog: { showErrorBox: (title, text) => failed(new Error(text)) },
  };
  const load = Module._load;
  Module._load = function (name, ...rest) {
    return name === 'electron' ? electron : load.call(this, name, ...rest);
  };

  main('recommend').refresh = async () => Promise.reject(new Error('시험에서는 순위를 새로 받지 않는다')); // 주소가 박혀 있어 HF_BASE 로는 막지 못한다
  const store = main('engine/store');
  for (const name of models) {
    fs.mkdirSync(store.dirOf(name), { recursive: true });
    fs.writeFileSync(path.join(store.dirOf(name), store.MODEL_FILE), 'not a real model');
    fs.writeFileSync(path.join(store.dirOf(name), 'manifest.json'), JSON.stringify({ name, size: 1000, sha256: '', link: 'copy', source: { kind: 'local' }, addedAt: 1, meta: { contextLength: 131072, kvElemsPerToken: 1000, capabilities: ['completion', 'tools'] } }));
  }
  main('engine/runtime')._test.setProbe(async () => []); // 장치를 물으려고 node 를 한 번 더 띄우지 않게
  main('main');
  await ready;

  return Object.assign(app, {
    call,
    next,
    electron,
    win,
    engine: main('engine'),
    sessions: main('sessions'),
    // 엔진을 띄운 횟수(모델을 몇 번 올렸는가)
    loads: () => (fs.existsSync(at('starts.log')) ? fs.readFileSync(at('starts.log'), 'utf8').trim().split('\n').length : 0),
    // 가짜 Strata 서버가 적은 것: { start, conf, argv, env } · { chat } · { eof }
    strata: () => (fs.existsSync(at('strata.log')) ? fs.readFileSync(at('strata.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    // 한마디 보내고 답이 끝날 때까지 기다린다 → chat:done 의 내용. more: { attachments, regenerate }
    say: (...args) => quiet(talk(...args)),
    // 시험 하나를 마칠 때마다: 답하다 만 대화를 멈추고 적어 둔 것을 비운다
    async reset() {
      for (const id of running) await call('chat:stop', id);
      for (const t0 = Date.now(); running.size && Date.now() - t0 < LIMIT_MS; ) await new Promise((r) => later(r, 10));
      app.model = app.approve = null;
      for (const list of [app.asked, app.requests, app.counted]) list.length = 0;
    },
    // 앱을 끈다(진짜 앱이 끄는 차례 그대로)
    stop: () =>
      new Promise((resolve) => {
        electron.app.quit = electron.app.exit = resolve;
        electron.app.emit('before-quit', { preventDefault() {} });
      }).then(() => (brain.close(), brain.closeAllConnections())),
  });
}

module.exports = { start, main };

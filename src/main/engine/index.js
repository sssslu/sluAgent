// 엔진: 앱이 직접 관리하는 llama.cpp (llama-server). main.js·monitor.js 는 여기만 부른다.
// 설정은 settings.json 의 engine 항목(컨텍스트·KV·유휴 시간), engineBuild 항목(업데이트로 받은 빌드),
// engineVariant 항목(엔진 종류: auto | cuda12 | vulkan | cpu).
//
//   status()  → { ready, canChat, version, action: null | 'install-engine', engine: { state, build, variant, … } }
//   hw()      → 이 PC 의 그래픽카드·RAM·CPU 와, 지금 엔진 종류로 모델이 쓸 수 있는 메모리(budget)
//   list()   show(name)   remove(name)
//   pull(name, onProgress({ phase, status, total, completed, percent }), signal)
//   loaded()  → [{ name, state, size, sizeVram, sizeHost, contextLength, expiresAt, gpuLayers, partial, busy }]
//   unload(name)   hold(model) → release()
//   chat({ model, messages, tools, think, numCtx }, { onChunk, onStatus }, signal) → { stats, toolCalls }
//        messages:  { role: 'system' | 'user', content, media?: [{ text } | { url(data:), w, h }] }
//                   { role: 'assistant', content, toolCalls: [{ id, name, args }] }
//                   { role: 'tool', name, callId, content }
//   shutdown()   procFilter() → { names: [...], pids: () => [...] }
const settings = require('../settings');
const hardware = require('../hardware');
const runtime = require('./runtime');
const store = require('./store');
const server = require('./server');
const chatApi = require('./chat');
const Think = require('./think');
const download = require('./download');
const vision = require('./vision');

const KV_TYPES = ['f16', 'q8_0', 'q4_0'];
let ready = null;

// 설정값. 처음 실행할 때는 Ollama 에 걸어 둔 환경 변수(컨텍스트 길이, KV 캐시 형식)를 기본값으로 가져온다.
function readConfig() {
  let c = settings.get('engine', null);
  if (!c) {
    const envCtx = parseInt(process.env.OLLAMA_CONTEXT_LENGTH, 10);
    const envKv = String(process.env.OLLAMA_KV_CACHE_TYPE || '').toLowerCase();
    c = { kvType: KV_TYPES.includes(envKv) ? envKv : 'q8_0', defaultCtx: envCtx > 0 ? envCtx : 0, idleMinutes: 5 };
    settings.set('engine', c);
  }
  return {
    kvType: KV_TYPES.includes(c.kvType) ? c.kvType : 'q8_0',
    defaultCtx: c.defaultCtx > 0 ? Math.round(c.defaultCtx) : 0,
    idleMinutes: c.idleMinutes >= 0 ? Number(c.idleMinutes) : 5,
  };
}

// 이 PC 의 하드웨어와, 지금 엔진 종류로 모델이 쓸 수 있는 메모리.
//   { cpu, ramBytes, gpus, auto, variant, accel: { name, vendor, vramBytes, count } | null, budget: { mode, vramBytes, ramBytes } }
async function hw() {
  const p = await hardware.detect();
  let v = await runtime.variant();
  // 시험용 실행 파일을 지정했을 때는 이 PC 에 맞는 종류로 본다
  const custom = !!process.env.SLUAGENT_ENGINE_EXE;
  if (custom) v = p.auto;
  let accel = hardware.accelFor(p, v);
  // 설치된 GPU 용 엔진이 실제로 본 것과 맞춘다(Windows 가 알려 준 것과 다를 수 있다)
  if (v !== 'cpu' && !custom) {
    const st = await runtime.status();
    if (st.state === 'ready' && st.gpuMissing) {
      accel = null; // 엔진이 그래픽카드를 찾지 못했다 — 실제로는 CPU 로 돈다
    } else if (st.state === 'ready' && !accel) {
      // Windows 에서는 쓸 만한 그래픽카드를 못 알아봤는데 엔진은 찾았다
      const devs = (await runtime.devices().catch(() => [])).filter((d) => d.totalMiB > 0);
      const max = Math.max(0, ...devs.map((d) => d.totalMiB));
      const keep = devs.filter((d) => d.totalMiB >= max * 0.6);
      const bytes = keep.reduce((s, d) => s + d.totalMiB, 0) * 1048576;
      if (bytes >= hardware.MIN_ACCEL_BYTES) accel = { name: keep[0].name, vendor: 'other', vramBytes: bytes, count: keep.length };
    }
  }
  const budget = { mode: accel ? 'gpu' : 'cpu', vramBytes: accel ? accel.vramBytes : 0, ramBytes: p.ramBytes };
  return { cpu: p.cpu, ramBytes: p.ramBytes, gpus: p.gpus, auto: p.auto, variant: v, accel, budget };
}

// 모델을 올릴 메모리(그래픽카드가 있으면 VRAM, 없으면 RAM)를 엔진 관리자에게 알린다
async function applyHardware() {
  const h = await hw();
  server.configure({ vramBytes: h.budget.mode === 'gpu' ? h.budget.vramBytes : 0, ramBytes: h.budget.ramBytes });
  return h;
}

// 모델이 쓸 수 있는 메모리가 달라졌는지 견줄 때 쓰는 표시
const hwKey = (h) => JSON.stringify([h.variant, h.accel, h.budget]);
let hwListener = null; // main.js 가 건다: 앱을 켠 뒤 뒤늦게 달라진 것을 화면에 알린다

function applyConfig(extra = {}) {
  const c = readConfig();
  // 시험용: SLUAGENT_ENGINE_ARGS="-t 4 --prio -1" 처럼 엔진 인자를 덧붙인다
  const extraArgs = String(process.env.SLUAGENT_ENGINE_ARGS || '').split(/\s+/).filter(Boolean);
  // 시험용: 실행 파일이 node 일 때(SLUAGENT_ENGINE_EXE) 바로 뒤에 붙일 가짜 엔진 스크립트(JSON 배열)
  if (process.env.SLUAGENT_ENGINE_EXE && process.env.SLUAGENT_ENGINE_PREARGS) server.configure({ preArgs: JSON.parse(process.env.SLUAGENT_ENGINE_PREARGS) });
  server.configure({ kvType: c.kvType, defaultCtx: c.defaultCtx, idleMs: c.idleMinutes * 60000, extraArgs, ...extra });
  return c;
}

// 한 번만: 설정 적용, 설치하다 만 엔진 폴더와 지난 실행이 남긴 프로세스 정리
function init() {
  if (!ready) {
    ready = (async () => {
      // 엔진 업데이트로 받아 둔 빌드가 있으면 그것을 쓴다(없으면 앱에 고정해 둔 빌드).
      // 앱이 새 버전이 되어 고정해 둔 빌드가 더 새것이면 받아 둔 것은 쓰지 않으므로 기록도 지운다.
      const stored = settings.get('engineBuild', null);
      if (stored && !runtime.useSpec(stored)) settings.set('engineBuild', null);
      // 앱 설정에서 고른 엔진 종류(없으면 이 PC 의 그래픽카드에 맞춰 고른다)
      runtime.setPreferred(settings.get('engineVariant', 'auto'));
      applyConfig();
      const first = hwKey(await applyHardware());
      // 지난 실행이 남긴 엔진 프로세스를 먼저 끝낸다(그 폴더를 지우려면 실행 중이면 안 된다)
      await server.sweepOrphans().catch(() => {});
      await runtime.cleanupStale().catch(() => {});
      await runtime.prune({ olderOnly: true }).catch(() => {});
      // 엔진이 그래픽카드를 실제로 찾는지 알아 둔다(적어 둔 것이 있으면 그것을 쓴다). 기다리지 않는다.
      // 적어 둔 것과 달라졌으면(드라이버를 고쳐 이제 찾는다 등) 메모리 계산을 다시 하고 화면에 알린다.
      runtime
        .devices()
        .then(async () => {
          const h = await applyHardware();
          if (hwKey(h) !== first && hwListener) hwListener(h);
        })
        .catch(() => {});
    })();
  }
  return ready;
}

async function status() {
  await init();
  const rt = await runtime.status();
  return {
    label: '엔진',
    ready: true, // 모델 목록·내려받기는 엔진 파일 없이도 된다
    canChat: rt.state === 'ready',
    starting: false,
    version: rt.build,
    engine: rt,
    action: rt.state === 'ready' || rt.state === 'installing' ? null : 'install-engine',
  };
}

async function remove(name) {
  await server.unload(name);
  return store.remove(name);
}

//   precheck: 붙인 파일이 있어 길 수 있는 요청. 보내기 전에 세어 보고 답을 쓸 자리가 모자라면 'context' 오류(pre)를 낸다 —
//   부르는 쪽이 파일을 줄여 다시 보낸다. 엔진은 넘쳐야만 오류를 내서, 겨우 들어간 요청은 답이 몇 글자 만에 끊긴다.
async function chat({ model, messages, tools, think, numCtx, precheck }, { onChunk, onStatus } = {}, signal) {
  await init();
  const m = await store.get(model);
  const hasImages = messages.some((x) => (x.media || []).some((p) => p.url));
  const lease = await server.acquire(model, { numCtx, vision: hasImages, onStatus, signal });
  try {
    if (hasImages && !lease.sees) throw new Error('이 모델은 그림을 볼 수 없습니다. 그림을 뺀 새 대화에서 물어보거나 그림을 보는 모델을 쓰세요.');
    // 엔진이 템플릿을 실제로 읽어 본 판정으로 "도구 지원" 기록을 바로잡는다
    if (typeof lease.toolsSupported === 'boolean') await store.setToolsSupport(model, lease.toolsSupported).catch(() => {});
    if (tools && tools.length && lease.toolsSupported === false) {
      // 그대로 보내면 엔진이 도구 목록을 조용히 버리고, 모델은 도구가 있는 줄 모른 채 기억으로 답한다
      const e = new Error('이 모델의 대화 템플릿은 도구 호출을 지원하지 않습니다. 입력창 위의 에이전트 모드와 웹 검색을 끄고 다시 보내세요.');
      e.code = 'no-tools';
      throw e;
    }
    if (precheck) {
      const n = await Think.promptSize((text) => chatApi.countTokens(lease, text), messages, tools);
      if (n > lease.ctx * 0.8) throw chatApi.contextError(n, lease.ctx, true);
    }
    if (onStatus) onStatus(hasImages ? '그림을 읽는 중…' : lease.loadMs ? '응답을 기다리는 중…' : '');
    // Ollama 에서 가져온 모델에 기본 시스템 프롬프트가 있었다면, 대화에 시스템 메시지가 없을 때만 쓴다
    let msgs = messages;
    if (m.defaults && m.defaults.system && !messages.some((x) => x.role === 'system')) msgs = [{ role: 'system', content: m.defaults.system }, ...messages];
    // 생각하는 모델은 생각이 컨텍스트를 다 써 버리지 않게 예산을 주고, 그래도 답이 없으면 한 번 더 보낸다(think.js)
    const toggle = !!(m.meta && m.meta.thinkingToggle);
    const r = await Think.run({
      ctx: lease.ctx,
      messages: msgs,
      tools,
      thinks: !!(m.meta && (m.meta.capabilities || []).includes('thinking')),
      toggle,
      think,
      request: (o, cb, sig) => chatApi.chat(lease, { messages: o.messages, tools, think: o.think, thinkingToggle: toggle, sampling: m.defaults && m.defaults.sampling, reasoningBudget: o.budget, budgetMessage: o.budgetMessage }, cb, sig),
      countTokens: (text) => chatApi.countTokens(lease, text),
      // 시험용: SLUAGENT_THINK_BUDGET=100000 처럼 주면 예산이 없던 때처럼 생각만 하다 끊기는 상황을 만들 수 있다
      budgetOverride: /^\d+$/.test(process.env.SLUAGENT_THINK_BUDGET || '') ? Number(process.env.SLUAGENT_THINK_BUDGET) : undefined,
      onChunk,
      onStatus,
      signal,
    });
    if (r.stats) r.stats.loadMs = lease.loadMs || 0;
    return r;
  } finally {
    lease.release();
  }
}

// ---------- 엔진 업데이트 ----------
let offered = null; // 마지막 확인에서 찾은 새 빌드 명세

async function checkUpdate() {
  await init();
  const { spec, ...info } = await runtime.checkUpdate();
  offered = spec || null;
  return info;
}

// 모델을 쓰는 중인가(응답을 만드는 중 · 올리는 중 · 에이전트가 여러 단계로 일하는 중)
const busy = () => server.inUse();
const extraProcs = []; // 다른 엔진(media)이 알려 준 프로세스: { names, pids() }
const BUSY = '모델을 쓰는 중에는 엔진을 바꿀 수 없습니다. 응답(에이전트 작업)이 끝난 뒤 다시 하세요.';

// 엔진을 바꾼다: 올라가 있던 모델(옛 엔진의 것)을 내리고, change 가 끝날 때까지 새로 올리지 않는다.
async function swap(change, busyMessage = BUSY) {
  try {
    await server.exclusive(async () => {
      await change();
      // 엔진이 달라지면 모델이 쓸 수 있는 메모리도 달라질 수 있다(GPU 용 ↔ CPU 용, 엔진이 그래픽카드를 찾는지)
      await applyHardware();
    });
  } catch (e) {
    if (e && e.code === 'busy') throw new Error(busyMessage);
    throw e;
  }
  return runtime.status();
}

// 확인해 둔 새 빌드를 받아서 쓰기 시작한다. 고정해 둔 빌드는 지우지 않으므로 되돌릴 수 있다.
async function update({ onProgress, signal } = {}) {
  await init();
  if (!offered) throw new Error('먼저 업데이트를 확인하세요.');
  if (busy()) throw new Error(BUSY);
  const target = offered;
  await runtime.install({ onProgress, signal, spec: target });
  return swap(async () => {
    settings.set('engineBuild', target);
    runtime.useSpec(target);
    offered = null;
    await runtime.prune().catch(() => {});
  }, '새 엔진을 받아 두었습니다. 지금 모델을 쓰는 중이라 바꾸지 못했으니, 끝난 뒤 다시 [업데이트]를 누르세요(다시 받지 않습니다).');
}

// 앱에 고정해 둔(함께 시험한) 빌드로 되돌린다
async function revert() {
  await init();
  if (busy()) throw new Error(BUSY);
  return swap(() => {
    settings.set('engineBuild', null);
    runtime.useSpec(null);
  });
}

// 엔진 종류 바꾸기: 'auto'(이 PC 에 맞춤) | 'cuda12' | 'vulkan' | 'cpu'. 그 종류의 파일이 없으면 홈 화면에서 받게 된다.
async function setVariant(v) {
  await init();
  const next = v === 'auto' || runtime.VARIANT_IDS.includes(v) ? v : null;
  if (!next) throw new Error('알 수 없는 엔진 종류입니다: ' + v);
  if (busy()) throw new Error(BUSY);
  return swap(() => {
    settings.set('engineVariant', next);
    runtime.setPreferred(next);
  });
}

module.exports = {
  checkUpdate,
  update,
  revert,
  setVariant,
  hw: async () => {
    await init();
    return hw();
  },
  // 엔진 파일이 달라진 뒤(설치 등): 모델이 쓸 수 있는 메모리를 다시 계산한다 → hw() 와 같은 모양
  refreshHardware: async () => {
    await init();
    return applyHardware();
  },
  onHardware(fn) {
    hwListener = fn;
  },
  status,
  start: () => status(),
  list: () => store.list(),
  show: (name) => store.show(name),
  remove,
  pull: (name, onProgress, signal) => download.pull(name, onProgress, signal),
  // 그림을 읽는 추가 파일: 있는지 알아보기 · 받기(vision.js)
  imageTokens: Think.imageTokens,
  visionInfo: (name) => vision.info(name),
  visionPull: (name, onProgress, signal) => vision.pull(name, onProgress, signal),
  loaded: async () => server.loaded(),
  unload: (name) => server.unload(name),
  hold: async (name) => server.hold(name),
  chat,
  shutdown: () => server.shutdown(),
  // 리소스 표시가 볼 프로세스. 이미지 · 영상 · 소리 엔진은 addProcs 로 자기 것을 더한다
  procFilter: () => ({ names: ['llama-server*', ...extraProcs.flatMap((p) => p.names || [])], pids: () => [...server.pids(), ...extraProcs.flatMap((p) => (p.pids ? p.pids() : []))] }),
  addProcs(p) {
    extraProcs.push(p);
  },
  busy,
  // 내장 엔진 전용(설정 화면, 엔진 설치, 가져오기)
  init,
  runtime,
  store,
  config: readConfig,
  setConfig(next) {
    const cur = readConfig();
    settings.set('engine', { ...cur, ...next });
    return applyConfig();
  },
  logTail: (n) => server.logTail(n),
};

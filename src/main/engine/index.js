// 엔진: 앱이 직접 관리하는 llama.cpp (llama-server)와, 이름이 strata/ 로 시작하는 큰 모델을 맡는 Strata(../strata).
// main.js·monitor.js 는 여기만 부른다. 어느 엔진의 모델인지는 이름으로 가린다.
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
const strata = require('../strata');
const { abortError, cancelled } = require('../abort');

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
//   { cpu, ramBytes, gpus, auto, variant, accel: { name, vendor, vramBytes, one, count } | null, budget: { mode, vramBytes, ramBytes },
//     strata: 큰 모델 엔진을 이 PC 에서 쓸 수 있는가 { ok(아직 모르면 null), tag, why, version, ready } }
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
      if (bytes >= hardware.MIN_ACCEL_BYTES) accel = { name: keep[0].name, vendor: 'other', vramBytes: bytes, one: max * 1048576, count: keep.length };
    }
  }
  const budget = { mode: accel ? 'gpu' : 'cpu', vramBytes: accel ? accel.vramBytes : 0, ramBytes: p.ramBytes };
  return { cpu: p.cpu, ramBytes: p.ramBytes, gpus: p.gpus, auto: p.auto, variant: v, accel, budget, strata: strata.pc(p.gpus) };
}

// 모델을 올릴 메모리(그래픽카드가 있으면 VRAM, 없으면 RAM)를 엔진 관리자에게 알린다
async function applyHardware() {
  const h = await hw();
  server.configure({ vramBytes: h.budget.mode === 'gpu' ? h.budget.vramBytes : 0, ramBytes: h.budget.ramBytes });
  return h;
}

// 모델이 쓸 수 있는 메모리가 달라졌는지 견줄 때 쓰는 표시
const hwKey = (h) => JSON.stringify([h.variant, h.accel, h.budget]);
hardware.onChange(async () => {
  const h = await applyHardware();
  if (hwListener) hwListener(h);
  lookStrata();
});
// 큰 모델 엔진을 쓸 수 없는 PC(드라이버가 오래됐다 등)거나, 화면이 알고 있는 카드(가장 큰 것)와 다른 카드를 쓰게 되면 순위표에 알린다
const lookStrata = async () => {
  const { gpus } = await hardware.detect();
  const r = await strata.look(gpus).catch(() => null);
  const first = gpus.find((g) => g.usable && g.vendor === 'nvidia');
  if (r && hwListener && (!r.ok || !first || Math.abs(r.card.vramBytes - first.vramBytes) > 0.05 * first.vramBytes)) hwListener(await hw());
};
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
      // 지난 실행이 남긴 엔진 프로세스를 먼저 끝낸다(그 폴더를 지우려면 실행 중이면 안 된다). 그래픽카드를 알아내는 것과 함께 한다(둘 다 몇 초 걸린다)
      const swept = server.sweepOrphans().catch(() => {});
      const first = hwKey(await applyHardware());
      await swept;
      await runtime.cleanupStale().catch(() => {});
      await runtime.prune({ olderOnly: true }).catch(() => {});
      strata.cleanup().catch(() => {});
      lookStrata();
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
    version: rt.build,
    engine: rt,
    action: rt.state === 'ready' || rt.state === 'installing' ? null : 'install-engine',
  };
}

const gguf = { get: store.get, show: store.show, remove: store.remove, pull: download.pull, leftover: download.leftover, dropLeftover: download.dropLeftover, visionInfo: vision.info, visionPull: vision.pull };
const home = (name) => (strata.knows(name) ? strata : gguf); // 그 모델을 맡은 쪽
server.use('strata', strata.driver, (name) => home(name).get(name));

async function remove(name) {
  await server.unload(name);
  return home(name).remove(name);
}

// 한 번 묻고 답을 받는다
//   onCpu: 그림을 CPU 로 읽는다(그래픽카드로 읽다가 실패해 다시 묻는다)
//   precheck: 붙인 파일이나 도구 결과가 있어 길 수 있는 요청. 보내기 전에 세어 보고 답을 쓸 자리가 모자라면 'context' 오류(pre)를 낸다 —
//   부르는 쪽이 파일을 줄여 다시 보낸다. 엔진은 넘쳐야만 오류를 내서, 겨우 들어간 요청은 답이 몇 글자 만에 끊긴다.
async function ask({ model, messages, tools, think, numCtx, precheck, onCpu }, { onChunk, onStatus }, signal) {
  await init();
  const big = strata.knows(model);
  if (!big) await store.learnMemory(model);
  const m = await home(model).get(model);
  const toggle = !!(m.meta && m.meta.thinkingToggle);
  if (!toggle) think = undefined; // 끌 수 없는 모델에 끄라는 설정이 남아 있으면 생각 예산도 주지 않게 된다(생각만 하다 끊긴다)
  const hasImages = messages.some((x) => (x.media || []).some((p) => p.url));
  const thinks = !!(m.meta && (m.meta.capabilities || []).includes('thinking'));
  const acquire = () => server.acquire(model, { numCtx, vision: hasImages, roomy: thinks && think !== false, onCpu, onStatus, signal, held: true }); // main.js 가 대화마다 hold 로 붙잡아 둔다
  let lease = await acquire();
  if (big && !lease.loadMs && !(await strata.alive(lease, { signal, onStatus }))) {
    // 엔진 본체가 멈췄거나 앞의 질문을 놓지 않는다: 새로 올린다
    lease.retire();
    lease.release();
    lease = await acquire();
  }
  const api = lease.api || chatApi;
  try {
    if (hasImages && !lease.sees) throw new Error('이 모델은 그림을 볼 수 없습니다. 그림을 뺀 새 대화에서 물어보거나 그림을 보는 모델을 쓰세요.');
    if (big && hasImages) messages = strata.fitPictures(lease, messages);
    // 엔진이 템플릿을 실제로 읽어 본 판정으로 "도구 지원" 기록을 바로잡는다
    if (typeof lease.toolsSupported === 'boolean' && !big) await store.setToolsSupport(model, lease.toolsSupported).catch(() => {});
    if (tools && tools.length && lease.toolsSupported === false) {
      // 그대로 보내면 엔진이 도구 목록을 조용히 버리고, 모델은 도구가 있는 줄 모른 채 기억으로 답한다
      const e = new Error('이 모델의 대화 템플릿은 도구 호출을 지원하지 않습니다. 입력창 위의 에이전트 모드와 웹 검색을 끄고 다시 보내세요.');
      e.code = 'no-tools';
      throw e;
    }
    if (precheck || lease.short) {
      const n = await (big ? strata.promptSize(lease, messages, tools, think) : Think.promptSize((text) => chatApi.countTokens(lease, text), messages, tools));
      // 짧은 것을 빌려 쓰는 중이면(short) 답할 자리가 넉넉할 때만: 겨우 들어가면 제 길이로는 다 썼을 답이 중간에 끊긴다
      if (n > lease.ctx * (lease.short ? 0.25 : 0.8)) throw chatApi.contextError(n, lease.ctx, true);
    }
    if (onStatus) onStatus(hasImages ? (lease.eyes === 'cpu' ? '그림을 읽는 중… 그래픽카드로는 읽을 수 없어 CPU로 읽습니다(한 장에 20초~1분)' : '그림을 읽는 중…') : lease.loadMs ? '응답을 기다리는 중…' : '');
    // Ollama 에서 가져온 모델에 기본 시스템 프롬프트가 있었다면, 대화에 시스템 메시지가 없을 때만 쓴다
    let msgs = messages;
    if (m.defaults && m.defaults.system && !messages.some((x) => x.role === 'system')) msgs = [{ role: 'system', content: m.defaults.system }, ...messages];
    // 생각하는 모델은 생각이 컨텍스트를 다 써 버리지 않게 예산을 주고, 그래도 답이 없으면 한 번 더 보낸다(think.js)
    // (Strata 에서는 생각을 켜고 끄면 처음부터 다시 읽는다: 한 번 더 보낼 때도 그대로 둔다)
    const r = await Think.run({
      ctx: lease.ctx,
      messages: msgs,
      tools,
      thinks,
      toggle: toggle && !big,
      think,
      request: (o, cb, sig) => api.chat(lease, { messages: o.messages, tools, think: o.think, thinkingToggle: toggle, sampling: m.defaults && m.defaults.sampling, reasoningBudget: o.budget, budgetMessage: o.budgetMessage }, cb, sig, onStatus),
      countTokens: (text) => chatApi.countTokens(lease, text),
      // 시험용: SLUAGENT_THINK_BUDGET=100000 처럼 주면 예산이 없던 때처럼 생각만 하다 끊기는 상황을 만들 수 있다
      budgetOverride: /^\d+$/.test(process.env.SLUAGENT_THINK_BUDGET || '') ? Number(process.env.SLUAGENT_THINK_BUDGET) : undefined,
      onChunk,
      onStatus,
      signal,
    });
    if (big) strata.answered();
    // 엔진이 도구 호출에 붙인 id: Strata 는 이것을 돌려받아야 읽어 둔 것을 다시 쓴다(strata/chat.js)
    r.toolCalls = (r.toolCalls || []).map(({ id, ...c }) => (big && id ? { ...c, engineId: id } : c));
    if (r.stats) r.stats.loadMs = lease.loadMs || 0;
    if (lease.short && r.stats && r.stats.doneReason === 'length') lease.retire(); // 그래도 답이 길어 끊겼으면, 이어서 물을 때는 제 길이로 올린다
    if (r.stats && lease.place && lease.place.ssd) r.stats.ssd = lease.place.ssd; // 메모리가 모자라 SSD 에서 읽은 몫(느린 까닭)
    return r;
  } catch (e) {
    // 그림을 볼 수 있게 짧은 컨텍스트로 올라가 있던 것에 글만 물었는데 자리가 모자란다: 제 길이로 다시 올려서 묻는다(줄여 보내기 전에)
    if (e && e.code === 'context' && lease.short && !(signal && signal.aborted)) {
      lease.retire();
      lease.release();
      return await ask({ model, messages, tools, think, numCtx, precheck, onCpu }, { onChunk, onStatus }, signal);
    }
    // 답하던 중에 엔진이 스스로 끝났으면 로그에서 까닭을 찾아 알린다
    const gone = !!e && e.code === 'engine-gone';
    const why = gone ? await lease.died() : null;
    if (e && e.code === 'context') e.mediaTokens = Think.imageTokens(messages); // 줄여 보낸 그림의 몫(main.js 가 파일을 얼마나 줄일지 정한다)
    const first = gone && lease.retire();
    if (big) throw Object.assign(why && why.kind !== 'other' ? new Error('엔진이 답하는 중에 멈췄습니다. ' + why.message) : e, gone && hasImages && !lease.dropped() ? { eyes: lease.eyes, first } : {});
    if (why) throw new Error(why.kind === 'oom' ? `엔진이 답하는 중에 멈췄습니다: ${why.ram ? 'PC의 ' : server.cfg.vramBytes > 0 ? '그래픽카드 ' : ''}메모리가 모자랍니다. 메모리를 쓰는 다른 프로그램(게임 등)을 닫거나 컨텍스트 길이를 줄이고 다시 보내세요.` : '엔진이 답하는 중에 멈췄습니다. 다시 보내면 모델을 새로 올립니다.');
    throw e;
  } finally {
    lease.release();
  }
}

// 그래픽카드로 그림을 읽다가 엔진이 멈췄으면, 답이 나오기 전일 때는 CPU 로 읽게 해서 한 번 더 묻는다
async function chat(request, { onChunk = () => {}, onStatus = () => {} } = {}, signal) {
  let said = false;
  const back = { onStatus, onChunk: (c) => ((said = true), onChunk(c)) };
  try {
    return await ask(request, back, signal);
  } catch (e) {
    if (said || !e || e.eyes !== 'gpu' || (signal && signal.aborted)) throw e;
    if (e.first) strata.missed(); // 같은 엔진에 묻던 대화가 여럿이면 한 번만 센다
    onStatus('그래픽카드로 그림을 읽지 못해 CPU로 다시 읽는 중…');
    return ask({ ...request, onCpu: true }, back, signal);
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
async function swap(change) {
  try {
    await server.exclusive(async () => {
      await change();
      // 엔진이 달라지면 모델이 쓸 수 있는 메모리도 달라질 수 있다(GPU 용 ↔ CPU 용, 엔진이 그래픽카드를 찾는지)
      await applyHardware();
    });
  } catch (e) {
    if (e && e.code === 'busy') throw Object.assign(new Error(BUSY), { code: 'busy' });
    throw e;
  }
  return runtime.status();
}

// 확인해 둔 새 빌드를 받아서 쓰기 시작한다. 고정해 둔 빌드는 지우지 않으므로 되돌릴 수 있다.
async function update({ onProgress, signal } = {}) {
  await init();
  if (!offered) throw new Error('먼저 업데이트를 확인하세요.');
  const target = offered;
  // 받는 동안에는 지금 엔진으로 계속 대화할 수 있다
  await runtime.install({ onProgress, signal, spec: target });
  const before = settings.get('engineBuild', null);
  settings.set('engineBuild', target); // 바꾸기 전에 앱을 꺼도 다음에 켤 때는 새 엔진을 쓴다
  const change = async () => {
    runtime.useSpec(target);
    offered = null;
    await runtime.prune().catch(() => {});
  };
  // 답하는 중이면 끝날 때까지 기다렸다가 바꾼다. 예전에는 다 받아 놓고도 여기서 "엔진 설치 실패"로 끝났다
  for (;;) {
    if (signal && signal.aborted) {
      if (cancelled(signal)) {
        settings.set('engineBuild', before);
        await runtime.prune().catch(() => {}); // 화면은 "받던 파일은 지웠습니다"라고 알린다
      }
      throw abortError();
    }
    // 줄에는 서지 않는다: 다른 모델의 차례까지 기다리는 동안 [취소]도 안 듣고 기다린다는 말도 못 한다
    if (!busy()) {
      try {
        return await swap(change);
      } catch (e) {
        if (e.code !== 'busy') throw e;
      }
    }
    if (onProgress) onProgress({ phase: 'waiting', file: '', completed: 0, total: 0, percent: 100 });
    await new Promise((r) => setTimeout(r, 1000));
  }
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
  list: async () => [...(await store.list()), ...(await strata.list())],
  show: (name) => home(name).show(name),
  // 순위표에 엔진이 아는 것을 덧붙인다: 지금 엔진이 읽지 못하는 구조(noArch), Strata 로 돌리는 모델
  async dressRecs(data) {
    if (!data) return data;
    await init();
    const mark = async (list) => {
      // 구조는 알아도 토크나이저를 모르는 것이 있다: Qwen4 는 Qwen3.8-Flash-Next 와 구조가 같고 토크나이저만 새것이다
      const needs = (it) => [it.arch, /qwen-?4/i.test(it.name) && it.arch === 'qwen4exp' ? 'qwen4' : ''].filter(Boolean);
      const unknown = await runtime.unknownArchs((list || []).flatMap(needs));
      return (list || []).map((it) => (needs(it).some((n) => unknown.has(n)) ? { ...it, noArch: true } : it));
    };
    return strata.withModels({ ...data, items: await mark(data.items), uncensored: await mark(data.uncensored) });
  },
  quickRecs: strata.withModels, // 엔진에게 묻지 않고 바로 할 수 있는 만큼만(앱을 막 켰을 때)
  remove,
  pull: (name, onProgress, signal) => home(name).pull(name, onProgress, signal),
  leftover: (name) => home(name).leftover(name), // 실패한 설치가 남긴 바이트
  dropLeftover: (name) => home(name).dropLeftover(name),
  // 그림을 읽는 추가 파일: 있는지 알아보기 · 받기(vision.js)
  visionInfo: (name) => home(name).visionInfo(name),
  visionPull: (name, onProgress, signal) => home(name).visionPull(name, onProgress, signal),
  loaded: async () => server.loaded(),
  unload: (name) => server.unload(name),
  released: server.released,
  hold: async (name) => server.hold(name),
  chat,
  shutdown: () => server.shutdown(),
  // 리소스 표시가 볼 프로세스. 이미지 · 영상 · 소리 엔진은 addProcs 로 자기 것을 더한다
  procFilter: () => ({ names: ['llama-server*', 'python*', 'strata-*', ...extraProcs.flatMap((p) => p.names || [])], pids: () => [...server.pids(), ...extraProcs.flatMap((p) => (p.pids ? p.pids() : []))] }),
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

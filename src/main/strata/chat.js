// Strata 서버와 주고받기. 모양은 llama-server 와 거의 같아서 보내고 받는 일은 engine/chat.js 가 하고, 여기서는 다른 점만 맡는다.
//   - 생각 예산 0 은 여기서는 "제한 없음"이다(llama-server 는 "생각하지 않음"): 0 을 보내지 않는다.
//   - 서버가 지난 답의 생각을 프롬프트에 도로 넣는다. 화면에 없는 글이 컨텍스트를 채우므로, 끌 수 있는 모델은 끄고
//     아닌 모델은 앱이 직접 보낸다(끝난 답의 생각은 한 글자로 줄여 보낸다 — messages.js. 비워 보내면 서버가 원래 것을 도로 넣는다).
//   - 컨텍스트를 넘으면 오류 글에만 적어 준다. 엔진 본체가 죽어도 서버는 살아서 대답한다(다음 요청 때 본체를 다시 띄운다).
// 서버의 응답 모양은 Strata 0.2.44(엔진 0.1.94)의 소스에서 읽었다. server = { port, key, ctx, family }
const chatApi = require('../engine/chat');
const { imageTokens } = require('../engine/think');

// 모델 계열(/health 의 family)마다 다른 것
//   off:  생각을 끌 수 있다(enable_thinking)      keep: 지난 생각을 빼라고 할 수 있다(preserve_thinking)
//   own:  생각의 길이를 스스로 알맞게 정한다        drop: 받지 않는 샘플링 값
const PENALTIES = ['presence_penalty', 'frequency_penalty', 'repeat_penalty'];
const FAMILIES = {
  '': { off: true, keep: true }, // Qwen3.8-Flash-Next · Coder · Swift · Gyro, Qwen3.6 · Ornith
  qwen4: { off: true, keep: true },
  hy4: { off: true, keep: true },
  'hy4-flash': { off: true, keep: true },
  inkling2: { off: true, own: true },
  // 끄지 못하게 한다: 끄면 서버가 빈 생각 칸을 끼워 넣는데, 모델에게 낯선 모양이라 짧은 질문에도 비슷한 말을 끝없이 되풀이하는 일이 있고(백 번에 한두 번),
  // 그림이 든 대화를 물을 때마다 처음부터 다시 읽는다
  nemochonk: { drop: PENALTIES },
  muse: {},
  deepseek41: { off: true },
};
const familyOf = (server) => FAMILIES[server.family || ''] || FAMILIES[''];

// CPU 로 그림을 읽는 PC(그래픽카드에 자리가 없다)에서는 그림을 줄여 보낸다: 1536 픽셀 한 장에 50초 걸리던 것이 1152 픽셀에서는 20초였다.
// 그래픽카드로 읽으면 그대로 보낸다(작은 글자까지 읽는다)
const CPU_SIDE = 1152;
function fitPictures(server, messages) {
  const { nativeImage } = require('electron');
  if (server.eyes !== 'cpu' || !nativeImage) return messages;
  const smaller = (p) => {
    const by = CPU_SIDE / Math.max(p.w || 0, p.h || 0);
    const img = p.url && by < 1 ? nativeImage.createFromDataURL(p.url) : null;
    if (!img || img.isEmpty()) return p;
    const [width, height] = [p.w, p.h].map((n) => Math.max(1, Math.round(n * by)));
    return { ...p, w: width, h: height, url: 'data:image/jpeg;base64,' + img.resize({ width, height, quality: 'best' }).toJPEG(92).toString('base64') };
  };
  return messages.map((m) => (m.media ? { ...m, media: m.media.map(smaller) } : m));
}

function toMessages(messages, fam) {
  // toOpenAI 가 빼는 빈 답을 먼저 빼 두어 둘의 차례를 맞춘다
  const kept = messages.filter((m) => m.role !== 'assistant' || m.content || (m.toolCalls || []).length);
  const lastUser = kept.findLastIndex((m) => m.role === 'user');
  // 도구 호출에 엔진이 붙였던 id 를 그대로 돌려주면, 서버가 그 호출을 모델이 쓴 글자 그대로 되살려 읽어 둔 것을 다시 쓴다
  const ids = new Map(kept.flatMap((m) => (m.toolCalls || []).filter((c) => c.engineId).map((c) => [c.id, c.engineId])));
  const out = chatApi.toOpenAI(kept);
  kept.forEach((m, i) => {
    if (m.role === 'assistant') {
      if (m.thinking && (i > lastUser || !fam.keep)) out[i].reasoning_content = m.thinking.trim();
      for (const [k, c] of (out[i].tool_calls || []).entries()) c.id = ids.get(m.toolCalls[k].id) || c.id;
    } else if (m.role === 'tool' && ids.has(m.callId)) out[i].tool_call_id = ids.get(m.callId);
  });
  return out;
}

const kwargs = (fam, think) => ({ ...(fam.keep ? { preserve_thinking: false } : {}), ...(typeof think === 'boolean' && fam.off ? { enable_thinking: think } : {}) });

function bodyOf(server, { messages, tools, think, sampling, reasoningBudget }) {
  const fam = familyOf(server);
  // max_tokens: 서버가 남은 자리에 맞춰 줄인다. 답할 자리가 천 토큰도 없으면 몇 글자 쓰다 끊는 대신 얼마나 넘쳤는지 알려 준다
  const body = { messages: toMessages(messages, fam), stream: true, return_progress: true, max_tokens: server.ctx };
  if (tools && tools.length) body.tools = tools;
  const kw = kwargs(fam, think);
  if (Object.keys(kw).length) body.chat_template_kwargs = kw;
  if (Number.isInteger(reasoningBudget) && !(fam.own && reasoningBudget > 0)) body.reasoning_budget_tokens = Math.max(1, reasoningBudget);
  for (const [k, v] of Object.entries(sampling || {})) if (typeof v === 'number' && !(fam.drop || []).includes(k)) body[k] = v;
  return body;
}

// 서버가 돌려준 오류를 사용자가 읽을 말로. code 'engine-gone' 은 엔진 본체가 멈춘 것(모델을 새로 올려야 한다)
function explain(status, body) {
  let err = null;
  try {
    err = JSON.parse(body).error;
  } catch {}
  const msg = String((err && (err.message || err)) || body || '');
  const fail = (text, code) => Object.assign(new Error(text), code ? { code, detail: msg.slice(0, 1000) } : {});
  if (/exceeds the context window/.test(msg)) {
    const n = /prompt \((\d+) tokens\)/.exec(msg);
    const c = /(?:in|exceeds) the context \((\d+)\)|of the (\d+)-token context/.exec(msg);
    return chatApi.contextError(n ? Number(n[1]) : 0, c ? Number(c[1] || c[2]) : 0);
  }
  // 그림을 읽다가 실패했다. 엔진은 살아 있어도 그다음 질문까지 실패한다는 보고가 있어 새로 올린다
  if (/image_failed/.test(msg)) return fail('그림을 읽다가 엔진이 멈췄습니다(메모리가 모자랐을 수 있습니다). 다시 보내면 모델을 새로 올립니다.', 'engine-gone');
  if (/out of memory|not enough (?:GPU|memory|system)|no host memory|bad_alloc/i.test(msg)) return fail('메모리가 모자라 답을 끝내지 못했습니다. 메모리를 쓰는 다른 프로그램(게임 · 브라우저 등)을 닫거나 컨텍스트 길이를 줄이고 다시 보내세요.', 'engine-gone');
  if (/engine (?:stopped|ended|exited|restarted|could not be started|is unavailable|did not|said nothing)|fatal error|ended the engine|stopped \d+ times/i.test(msg)) return fail('엔진이 답하는 중에 멈췄습니다. 다시 보내면 모델을 새로 올립니다.', 'engine-gone');
  if (/without the vision encoder|cannot read images|does not read (?:images|pictures)/.test(msg)) return fail('이 모델은 그림을 볼 수 없습니다. 그림을 뺀 새 대화에서 물어보거나 그림을 보는 모델을 쓰세요.');
  if (/image.*could not be read|image format needs|an image must be/.test(msg)) return fail('엔진이 붙인 그림을 읽지 못했습니다. 다른 형식(JPG · PNG)으로 저장해 다시 붙여 보세요.');
  if (/engine is starting|not running/.test(msg)) return fail('엔진이 아직 모델을 올리는 중입니다. 잠시 뒤 다시 보내세요.');
  if (status === 401) return fail('엔진이 요청을 거부했습니다(인증 오류). 앱을 다시 시작해 보세요.');
  return fail(`엔진 오류 (HTTP ${status}): ${msg.slice(0, 400)}`);
}

// 요청 한 번. onStatus: 긴 글을 읽는 동안 얼마나 읽었는지(큰 모델은 첫 글자가 나올 때까지 오래 조용하다)
function chat(server, opts, onChunk, signal, onStatus = () => {}) {
  return chatApi.send(server, bodyOf(server, opts), onChunk, signal, { why: explain, onRead: (pct) => onStatus(pct < 100 ? `보낸 글을 읽는 중… ${Math.floor(pct)}%` : '응답을 기다리는 중…') });
}

// 보낼 내용의 토큰 수. 서버가 템플릿과 도구 설명까지 넣어 정확히 세어 준다. 그림은 읽혀 보지 않고 어림한다
async function promptSize(server, messages, tools, think) {
  const fam = familyOf(server);
  const plain = messages.map(({ media, ...m }) => ({ ...m, content: [...(media || []).map((p) => p.text), m.content].filter(Boolean).join('\n') }));
  const n = await chatApi.tokenize(server, { messages: toMessages(plain, fam), ...(tools && tools.length ? { tools } : {}), chat_template_kwargs: kwargs(fam, think) });
  return n + imageTokens(messages);
}

module.exports = { chat, promptSize, fitPictures, countTokens: chatApi.countTokens, bodyOf, explain, FAMILIES };

// 생각(추론)이 컨텍스트를 다 써 버려 답이 나오지 않는 일을 막는다.
//
// 엔진은 컨텍스트가 가득 차면 거기서 생성을 끝낸다(finish_reason "length"). 생각하는 모델이 생각만으로 컨텍스트를 채우면
// 답은 한 글자도 나오지 않는다(2026-12-05 사용자 보고: 12GB 카드, 컨텍스트 8K, 4.4 tok/s 로 8129 토큰을 생각에 쓰고 끊김).
//
//  1단계) 요청마다 "생각 예산"을 준다(reasoning_budget_tokens — 엔진 b12774 에서 요청별로 먹히는 것을 확인).
//         예산을 다 쓰면 엔진이 생각을 닫고, 모델은 남겨 둔 자리에 답을 쓴다.
//  2단계) 그래도 답이 없으면 — 생각을 닫자마자 본문에서 <think> 를 다시 여는 모델(DeepSeek R1 8B 에서 확인)이거나,
//         예산이 먹히지 않아 컨텍스트 끝까지 생각만 한 경우 — 지금까지 한 생각의 끝부분을 붙여
//         "다시 생각하지 말고 바로 답하라"고 한 번 더 보낸다(예산 0: R1 도 바로 답을 썼다).
//
// 네트워크와 분리해 두었다: request(요청 한 번) 와 countTokens(토큰 세기) 를 받아서 돈다 → scripts/dev/test-think.js

const ANSWER_SHARE = 0.3; // 남은 자리 중 답에 남겨 둘 몫
const ANSWER_MIN = 768;
const ANSWER_MAX = 4096;
const THINK_MAX = 12288; // 컨텍스트가 커도 생각은 여기까지(느린 PC 에서 몇 시간씩 생각만 하지 않게)
const MARGIN = 32;
const PER_MESSAGE = 8; // 메시지마다 템플릿이 붙이는 토큰(어림)
const NOTES_MAX = 2048; // 2단계에 붙일 생각 끝부분의 최대 길이(토큰)
const BUDGET_MESSAGE = '\n\nI have used up my thinking budget. I will stop thinking here and write the final answer now.\n';
const NOTE_HEAD =
  '[Note from the app, not from the user: you already thought about this request but ran out of room before answering. Do not think again and do not start over. Using your earlier notes below, write the final answer now, in the language the user is using.]';

// 생각에 쓸 수 있는 토큰 수. 남은 자리의 30%(768~4096)는 답을 위해 남긴다.
function budget(ctx, promptTokens) {
  const room = Math.max(0, ctx - promptTokens - MARGIN);
  const answer = Math.min(Math.max(Math.round(room * ANSWER_SHARE), ANSWER_MIN), ANSWER_MAX, Math.floor(room / 2));
  return Math.max(0, Math.min(room - answer, THINK_MAX));
}

// 그림이 차지하는 토큰(어림). 모델마다 다르다: 정해진 수(Gemma 256)이거나 크기에 비례한다(Qwen: 28~32 픽셀 네모마다 하나).
// 모자라게 잡으면 답을 쓸 자리가 없어지므로 넉넉한 쪽으로 센다.
const imageTokens = (messages) => messages.reduce((n, m) => n + (m.media || []).reduce((k, p) => k + (p.image ? Math.min(4096, Math.max(280, Math.ceil(((p.w || 1024) * (p.h || 1024)) / 784))) : 0), 0), 0);

// 보낼 내용을 한 덩어리 글로(토큰을 세기 위해). 템플릿이 붙이는 것은 PER_MESSAGE 로 어림한다.
function promptText(messages, tools) {
  let s = '';
  for (const m of messages) {
    for (const p of m.media || []) if (p.text) s += p.text + '\n';
    s += String(m.content ?? '') + '\n';
    for (const c of m.toolCalls || []) s += c.name + ' ' + JSON.stringify(c.args || {}) + '\n';
  }
  if (tools && tools.length) s += JSON.stringify(tools);
  return s;
}

// 토큰을 세지 못하면 글자 수로 어림한다(한글은 글자당 1토큰 안팎, 영문은 4글자당 1토큰쯤)
const guess = (text) => Math.ceil(String(text || '').length / 2);
async function count(countTokens, text) {
  try {
    const n = await countTokens(text);
    if (Number.isFinite(n) && n >= 0) return n;
  } catch {}
  return guess(text);
}

// 보낼 내용 전체의 토큰 수(어림)
const promptSize = async (countTokens, messages, tools) => (await count(countTokens, promptText(messages, tools))) + PER_MESSAGE * messages.length + 16 + imageTokens(messages);

// 글의 끝 n 글자. 이모지처럼 두 칸을 쓰는 글자의 가운데에서는 자르지 않는다(반쪽만 남으면 깨진 글자가 된다)
function tail(text, n) {
  const s = text.slice(-n);
  const c = s.charCodeAt(0);
  return c >= 0xdc00 && c <= 0xdfff ? s.slice(1) : s;
}

// 글의 끝부분을 maxTokens 안에 들어가게 자른다
async function fitTail(countTokens, text, maxTokens) {
  let t = String(text || '').trim();
  if (maxTokens < 64 || !t) return '';
  for (let i = 0; i < 3; i++) {
    const n = await count(countTokens, t);
    if (n <= maxTokens) return t;
    t = '…' + tail(t, Math.max(1, Math.floor(t.length * (maxTokens / n) * 0.95)));
  }
  return tail(t, maxTokens);
}

// 마지막 메시지(사용자 또는 도구 결과)에 안내와 생각 끝부분을 덧붙인다.
// 따로 메시지를 끼우지 않는 까닭: 역할이 번갈아 나와야 하는 템플릿이 있다.
function withNotes(messages, notes) {
  const text = NOTE_HEAD + (notes ? '\n<notes>\n' + notes + '\n</notes>' : '');
  const out = messages.slice();
  const last = out[out.length - 1];
  if (last && (last.role === 'user' || last.role === 'tool')) out[out.length - 1] = { ...last, content: String(last.content ?? '') + '\n\n' + text };
  else out.push({ role: 'user', content: text });
  return out;
}

// 본문에 섞여 나온 <think> … </think> 를 생각으로 돌린다. 엔진이 생각을 닫은 뒤에도 모델이 본문에서 생각을 다시 여는 일이 있다
// (DeepSeek R1 8B: 본문 첫머리에서도, 답을 쓰던 중간에도 열었다).
// 여는 태그 없이 </think> 만 나오기도 한다: 닫힌 뒤에도 본문에서 혼잣말을 잇다가 스스로 닫고 나서 진짜 답을 쓴다.
// 그때는 그 앞까지 내보낸 본문이 사실은 생각이므로 되돌린다(retract).
// 줄 첫머리의 태그만 태그로 본다 — 글 속에서 `<think>` 를 언급한 것은 건드리지 않는다.
// 코드 울타리(``` 또는 ~~~) 안의 태그도 태그가 아니다: 답에 "<think> 로 시작하는 출력 예시" 같은 코드 블록이 있으면
// 그 안쪽이 통째로 생각으로 빠져서, 답의 코드 블록이 비거나 깨져 보였다.
//   emit({ content, thinking })   emit({ content: '', thinking: 되돌린 글, retract: true }) = 지금까지의 본문을 지우고 생각에 붙여라
//   reopened: 답을 한 글자도 쓰기 전에 생각을 열었는가
function createSplitter(emit) {
  const CLOSE = '</think>';
  const TAG_AT_LINE_START = /(^|\n)[ \t]*<(\/?)think>/g;
  const MAYBE_TAG_AT_END = /(^|\n)[ \t]*(<(\/?(t(h(i(n(k)?)?)?)?)?)?)?$/; // 줄 첫머리에서 태그가 오는 중일 수 있는 끝부분
  const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
  const LINE_CAP = 256; // 울타리 줄은 짧다. 이보다 긴 줄은 울타리가 아닌 것으로 본다
  let inThink = false;
  let buf = '';
  let sent = ''; // 지금까지 내보낸 본문(되돌릴 때 쓴다)
  let lineStart = true; // 지금까지 내보낸 본문이 줄 끝에서 멈췄는가
  let answered = false; // 공백 아닌 본문을 내보냈는가
  let trimNext = false; // 생각을 닫은 직후의 빈 줄은 버린다
  let reopened = false;
  let fence = null; // 내보낸 본문이 코드 울타리 안에서 멈췄으면 { ch, len }
  let curLine = ''; // 내보낸 본문의 마지막 줄(아직 줄바꿈이 오지 않은 부분)
  let curLong = false; // 그 줄이 LINE_CAP 을 넘었는가
  // 한 줄을 지난 뒤의 울타리 상태(CommonMark: 닫는 줄은 같은 글자로 더 짧지 않아야 하고 뒤에 다른 글이 없어야 한다)
  const stepFence = (state, line) => {
    const m = FENCE_LINE.exec(line.replace(/\r$/, ''));
    if (!m) return state;
    const ch = m[1][0];
    if (!state) return ch === '`' && m[2].includes('`') ? null : { ch, len: m[1].length };
    return ch === state.ch && m[1].length >= state.len && !m[2].trim() ? null : state;
  };
  // 내보낸 본문을 따라가며 울타리 상태를 맞춘다
  const follow = (text) => {
    let i = 0;
    for (;;) {
      const nl = text.indexOf('\n', i);
      if (nl < 0) {
        if (!curLong) {
          curLine += text.slice(i);
          if (curLine.length > LINE_CAP) {
            curLong = true;
            curLine = '';
          }
        }
        return;
      }
      if (!curLong) fence = stepFence(fence, curLine + text.slice(i, nl));
      curLine = '';
      curLong = false;
      i = nl + 1;
    }
  };
  // buf 의 from 위치(줄 첫머리)가 코드 울타리 안인가
  const fencedAt = (from) => {
    let state = fence;
    const lines = ((curLong ? 'x' : curLine) + buf.slice(0, from)).split('\n');
    for (let i = 0; i < lines.length - 1; i++) state = stepFence(state, lines[i]);
    return !!state;
  };
  // 생각이 끝난 자리는 새 줄의 첫머리로 본다
  const newLine = () => {
    lineStart = true;
    curLine = '';
    curLong = false;
  };
  const outThinking = (text) => {
    if (text) emit({ content: '', thinking: text });
  };
  const outContent = (text) => {
    if (trimNext) {
      text = text.replace(/^\s+/, '');
      if (!text) return;
      trimNext = false;
    }
    if (!text) return;
    if (/\S/.test(text)) answered = true;
    lineStart = /\n[ \t]*$/.test(text) || (lineStart && /^[ \t]*$/.test(text));
    follow(text);
    sent += text;
    emit({ content: text, thinking: '' });
  };
  const retract = () => {
    const text = sent.trim();
    sent = '';
    answered = false;
    fence = null;
    emit({ content: '', thinking: text ? '\n\n' + text : '', retract: true });
  };
  // 끝에서 tag 의 앞부분과 겹치는 글자 수(태그가 조각 사이에 걸쳐 올 수 있다)
  const overlap = (text, tag) => {
    for (let k = Math.min(tag.length - 1, text.length); k > 0; k--) if (text.endsWith(tag.slice(0, k))) return k;
    return 0;
  };
  function drain() {
    for (;;) {
      if (inThink) {
        const i = buf.indexOf(CLOSE);
        if (i < 0) {
          const keep = overlap(buf, CLOSE);
          outThinking(buf.slice(0, buf.length - keep));
          buf = buf.slice(buf.length - keep);
          return;
        }
        outThinking(buf.slice(0, i));
        buf = buf.slice(i + CLOSE.length);
        inThink = false;
        trimNext = true;
        newLine();
        continue;
      }
      let tag = null;
      TAG_AT_LINE_START.lastIndex = 0;
      for (let m; (m = TAG_AT_LINE_START.exec(buf)); ) {
        if (m[1] !== '\n' && !lineStart) continue;
        const from = m.index + m[1].length;
        if (fencedAt(from)) continue; // 코드 블록 안에 적힌 것: 태그가 아니라 글이다
        tag = { from, to: TAG_AT_LINE_START.lastIndex, close: m[2] === '/' };
        break;
      }
      if (tag) {
        outContent(buf.slice(0, tag.from));
        buf = buf.slice(tag.to);
        if (tag.close) {
          // 여는 태그 없이 닫혔다: 지금까지의 본문은 생각이었다
          retract();
          trimNext = true;
          newLine();
        } else {
          if (!answered) reopened = true;
          inThink = true;
        }
        continue;
      }
      const m = MAYBE_TAG_AT_END.exec(buf);
      const hold = m && (m[1] === '\n' || lineStart) ? buf.length - (m.index + m[1].length) : 0;
      outContent(buf.slice(0, buf.length - hold));
      buf = buf.slice(buf.length - hold);
      return;
    }
  }
  return {
    get reopened() {
      return reopened;
    },
    thinking: outThinking,
    content(text) {
      if (!text) return;
      buf += text;
      drain();
    },
    flush() {
      const rest = buf;
      buf = '';
      if (inThink) outThinking(rest);
      else outContent(rest);
    },
  };
}

// 요청 한 번(필요하면 두 번).
//   ctx          올라가 있는 모델의 컨텍스트 길이
//   thinks       생각을 내보내는 모델인가,  toggle: 생각을 끌 수 있는 모델인가,  think: 사용자가 고른 값(true | false | undefined)
//   request({ messages, think, budget?, budgetMessage? }, onChunk, signal) → { stats, toolCalls }
//   countTokens(text) → 토큰 수
//   budgetOverride  시험용: 1단계의 생각 예산을 직접 정한다(컨텍스트보다 크게 주면 예산이 없던 때처럼 생각만 하다 끊긴다)
// 결과는 request 의 결과와 같은 모양. 2단계를 거쳤으면 stats.answerNow = true.
async function run({ ctx, messages, tools, thinks, toggle, think, request, countTokens, onChunk, onStatus, signal, budgetOverride }) {
  const emitOut = onChunk || (() => {});
  if (!thinks || think === false || !(ctx > 0)) return request({ messages, think }, emitOut, signal);

  const promptTokens = await promptSize(countTokens, messages, tools);
  const room = Math.max(0, ctx - promptTokens - MARGIN);
  let content = '';
  let thinking = '';
  const emit = (c) => {
    if (c.retract) content = ''; // 지금까지의 본문은 생각이었다(c.thinking 에 실려 온다)
    content += c.content;
    thinking += c.thinking;
    emitOut(c);
  };

  // 1단계: 생각 예산을 주고 보낸다. 엔진이 생각을 닫은 뒤 모델이 본문에서 다시 <think> 를 열면 거기서 끊는다.
  const inner = new AbortController();
  const onAbort = () => inner.abort();
  if (signal) {
    if (signal.aborted) inner.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const sp = createSplitter(emit);
  let fromEngine = false; // 엔진이 생각으로 떼어 준 것이 있었는가
  let rethink = false;
  let r1 = null;
  try {
    r1 = await request(
      { messages, think, budget: Number.isInteger(budgetOverride) && budgetOverride >= 0 ? budgetOverride : budget(ctx, promptTokens), budgetMessage: BUDGET_MESSAGE },
      (c) => {
        if (c.thinking) {
          fromEngine = true;
          sp.thinking(c.thinking);
        }
        if (c.content) {
          sp.content(c.content);
          if (sp.reopened && fromEngine && !rethink) {
            rethink = true;
            inner.abort();
          }
        }
      },
      inner.signal
    );
  } catch (e) {
    if (!rethink || (signal && signal.aborted)) throw e;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  sp.flush();

  const cut = !!(r1 && r1.stats && r1.stats.doneReason === 'length');
  const answered = !!content.trim() || !!(r1 && r1.toolCalls && r1.toolCalls.length);
  if (!rethink && !(cut && !answered && thinking.trim())) return r1;

  // 2단계: 지금까지의 생각 끝부분을 붙여, 생각 없이 바로 답하게 한다
  if (onStatus) onStatus('생각이 길어져, 지금까지의 생각을 바탕으로 답을 쓰는 중…');
  const notes = await fitTail(countTokens, thinking, Math.min(NOTES_MAX, Math.floor(room * 0.4)));
  const sp2 = createSplitter(emit);
  const r2 = await request(
    { messages: withNotes(messages, notes), think: toggle ? false : think, budget: 0 },
    (c) => {
      if (c.thinking) sp2.thinking(c.thinking);
      if (c.content) sp2.content(c.content);
    },
    signal
  );
  sp2.flush();
  if (r2 && r2.stats) {
    r2.stats.answerNow = true;
    if (r1 && r1.stats) {
      r2.stats.evalTokens = (r2.stats.evalTokens || 0) + (r1.stats.evalTokens || 0);
      r2.stats.totalMs = (r2.stats.totalMs || 0) + (r1.stats.totalMs || 0);
      r2.stats.tokensPerSec = r1.stats.tokensPerSec || r2.stats.tokensPerSec;
    }
  }
  return r2;
}

module.exports = { run, budget, promptText, promptSize, imageTokens, fitTail, withNotes, createSplitter, BUDGET_MESSAGE, THINK_MAX };

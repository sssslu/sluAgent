// llama-server 의 OpenAI 호환 스트리밍(/v1/chat/completions) → 앱이 쓰는 모양으로 변환.
//   onChunk({ content, thinking })   본문·생각 조각
//   결과 { stats: { doneReason, totalMs, loadMs, promptTokens, evalTokens, tokensPerSec }, toolCalls: [{ id(엔진이 붙인 것), name, args, badArgs? }] }
// 응답 형식은 실제 엔진(b12774)에서 받아 둔 scripts/dev/fixtures/*.sse 를 기준으로 했다.
const http = require('http');
const crypto = require('crypto');
const { abortError } = require('../abort');

// 일부 템플릿은 도구 호출 id 가 짧은 영숫자여야 한다. 대화 파일의 id(UUID)를 한결같이 줄여서 쓴다.
const shortId = (id) => 'c' + crypto.createHash('sha1').update(String(id || '')).digest('hex').slice(0, 8);

// 반쪽짜리 글자(짝이 없는 서로게이트)를 '�' 로 바꾼다. 긴 글을 글자 수로 자르면 이모지 같은 글자의 가운데가 잘릴 수 있는데
// (도구 결과 줄이기, 웹 글 자르기 등), 그런 글이 하나라도 섞인 요청은 엔진이 통째로 거절한다 — 그 대화는 무엇을 보내도 계속 실패했다.
// (b12774 에 직접 보내 확인: HTTP 400 "json.exception.parse_error … surrogate U+D800..U+DBFF must be followed by U+DC00..U+DFFF")
const wellFormed = (v) => (typeof v === 'string' && typeof v.toWellFormed === 'function' ? v.toWellFormed() : v);
const cleanJson = (value) => JSON.stringify(value, (k, v) => wellFormed(v));

// 백엔드 중립 메시지 → OpenAI 형식
function toOpenAI(messages) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'assistant') {
      const calls = m.toolCalls || [];
      if (!m.content && !calls.length) continue;
      const o = { role: 'assistant', content: wellFormed(m.content) || (calls.length ? null : '') };
      if (calls.length) o.tool_calls = calls.map((c) => ({ id: shortId(c.id), type: 'function', function: { name: c.name, arguments: cleanJson(c.args || {}) } }));
      out.push(o);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: shortId(m.callId), content: wellFormed(String(m.content ?? '')) });
    } else if (m.media && m.media.length) {
      // 그림 · 영상 장면이 붙은 질문: 그림(data: 주소)과 글을 차례로 담는다
      const parts = m.media.map((p) => (p.url ? { type: 'image_url', image_url: { url: p.url } } : { type: 'text', text: wellFormed(p.text || '') }));
      if (m.content) parts.push({ type: 'text', text: wellFormed(m.content) });
      out.push({ role: m.role, content: parts });
    } else {
      out.push({ role: m.role, content: wellFormed(m.content) });
    }
  }
  return out;
}

// 컨텍스트를 넘었다는 오류. pre: 보내기 전에 미리 세어 보고 낸 것(그대로 보내면 될 수도 있다)
function contextError(promptTokens, ctx, pre = false) {
  // 아직 넘지 않았어도 답을 쓸 자리가 모자라면 거절하는 엔진이 있다
  const e = new Error(`${promptTokens > 0 && promptTokens < ctx ? '대화가 길어 답을 쓸 자리가 모자랍니다' : '대화가 컨텍스트 길이를 넘었습니다'} (보낼 내용 ${promptTokens} 토큰 / 한계 ${ctx} 토큰). 대화 설정에서 컨텍스트 길이를 늘리거나 새 대화를 시작하세요.`);
  e.code = 'context';
  e.promptTokens = promptTokens;
  e.ctx = ctx;
  e.pre = pre;
  return e;
}

// 엔진이 돌려준 오류를 사용자가 읽을 말로 바꾼다
function explain(status, body) {
  let err = null;
  try {
    err = JSON.parse(body).error;
  } catch {}
  const msg = (err && (err.message || err)) || String(body || '').slice(0, 300);
  if (err && err.type === 'exceed_context_size_error') return contextError(err.n_prompt_tokens, err.n_ctx);
  if (/image input is not supported/i.test(msg)) return new Error('이 모델은 그림을 볼 수 없습니다. 그림을 뺀 새 대화에서 물어보거나 그림을 보는 모델을 쓰세요.');
  if (/failed to load image|failed to decode .*image/i.test(msg)) return new Error('엔진이 붙인 그림을 읽지 못했습니다. 다른 형식(JPG · PNG)으로 저장해 다시 붙여 보세요.');
  if (status === 401) return new Error('엔진이 요청을 거부했습니다(인증 오류). 앱을 다시 시작해 보세요.');
  if (status === 503) return new Error('엔진이 아직 모델을 올리는 중입니다. 잠시 뒤 다시 보내세요.');
  return new Error(`엔진 오류 (HTTP ${status}): ${String(msg).slice(0, 400)}`);
}

// SSE 줄을 받아 누적하는 해석기(네트워크와 분리해 두어 저장해 둔 응답으로 시험할 수 있다)
//   why(status, body): 오류를 읽을 말로 바꾸는 함수, onRead(0~100): 보낸 글을 얼마나 읽었는지(알려 주는 엔진만)
function createParser(onChunk, { why = explain, onRead } = {}) {
  const calls = []; // index 별 { id, name, args(문자열) }
  let buf = '';
  let finish = '';
  let timings = null;
  let usage = null;
  let done = false;
  let error = null;

  function handle(json) {
    if (json.error) {
      error = why(json.error.code || 500, JSON.stringify({ error: json.error }));
      return;
    }
    if (json.timings) timings = json.timings;
    if (json.usage) usage = json.usage;
    const p = json.prompt_progress;
    if (p && onRead && p.total > p.cache) onRead(Math.min(100, Math.max(0, ((p.processed - p.cache) / (p.total - p.cache)) * 100)));
    const choice = (json.choices || [])[0];
    if (!choice) return;
    if (choice.finish_reason) finish = choice.finish_reason;
    const d = choice.delta || {};
    const content = typeof d.content === 'string' ? d.content : '';
    const thinking = typeof d.reasoning_content === 'string' ? d.reasoning_content : '';
    if (content || thinking) onChunk({ content, thinking });
    for (const tc of d.tool_calls || []) {
      const i = Number.isInteger(tc.index) ? tc.index : calls.length ? calls.length - 1 : 0;
      const cur = (calls[i] = calls[i] || { id: '', name: '', args: '' });
      if (tc.id) cur.id = tc.id;
      if (tc.function && tc.function.name) cur.name += tc.function.name;
      if (tc.function && typeof tc.function.arguments === 'string') cur.args += tc.function.arguments;
    }
  }

  return {
    push(text) {
      buf += text;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue; // 빈 줄, ": ping" 주석
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          done = true;
          continue;
        }
        try {
          handle(JSON.parse(data));
        } catch {}
      }
    },
    result() {
      const toolCalls = calls.filter((c) => c && c.name).map((c) => {
        const raw = c.args.trim();
        const call = { id: c.id, name: c.name, args: {} };
        if (!raw) return call;
        try {
          const args = JSON.parse(raw);
          if (args && typeof args === 'object' && !Array.isArray(args)) return { ...call, args };
        } catch {}
        // 깨진 인자는 빈 값으로 실행하지 않고, 호출한 쪽이 모델에게 오류로 돌려주게 한다
        return { ...call, badArgs: raw.slice(0, 300) };
      });
      const t = timings || {};
      const stats = timings || usage
        ? {
            doneReason: finish === 'tool_calls' ? 'stop' : finish || '',
            totalMs: (t.prompt_ms || 0) + (t.predicted_ms || 0),
            loadMs: 0,
            promptTokens: timings ? (t.prompt_n || 0) + (t.cache_n || 0) : usage.prompt_tokens || 0,
            evalTokens: timings ? t.predicted_n || 0 : usage.completion_tokens || 0,
            tokensPerSec: t.predicted_per_second || 0,
          }
        : null;
      return { stats, toolCalls, finish, done, error };
    },
  };
}

// 글의 토큰 수(엔진의 /tokenize). server = { port, key }
const countTokens = (server, text) => tokenize(server, { content: String(text || '') });
function tokenize(server, body) {
  const data = Buffer.from(cleanJson(body));
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: server.port, method: 'POST', path: '/tokenize', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, Authorization: 'Bearer ' + server.key } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try {
            const tokens = JSON.parse(body).tokens;
            if (res.statusCode === 200 && Array.isArray(tokens)) return resolve(tokens.length);
          } catch {}
          reject(new Error('tokenize HTTP ' + res.statusCode));
        });
        res.on('error', reject);
      }
    );
    req.setTimeout(15000, () => req.destroy(new Error('tokenize timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

// 보낼 요청의 몸통
//   reasoningBudget: 생각에 쓸 수 있는 토큰 수(다 쓰면 엔진이 생각을 닫는다. 0 = 생각 없이 바로 답). 없으면 제한 없음
//   budgetMessage:   예산을 다 썼을 때 생각 끝에 엔진이 붙이는 말
function bodyOf({ messages, tools, think, thinkingToggle, sampling, reasoningBudget, budgetMessage }) {
  const body = { messages: toOpenAI(messages), stream: true, cache_prompt: true };
  if (tools && tools.length) body.tools = tools;
  // 생각을 끌 수 있는 템플릿에만 보낸다(항상 생각하는 모델에는 의미가 없다)
  if (typeof think === 'boolean' && thinkingToggle) body.chat_template_kwargs = { enable_thinking: think };
  if (Number.isInteger(reasoningBudget) && reasoningBudget >= 0) {
    body.reasoning_budget_tokens = reasoningBudget;
    if (budgetMessage && reasoningBudget > 0) body.reasoning_budget_message = budgetMessage;
  }
  if (sampling) for (const [k, v] of Object.entries(sampling)) if (typeof v === 'number') body[k] = v;
  return body;
}

// 요청 한 번. server = { port, key }, how: createParser 에 넘길 것
const chat = (server, opts, onChunk, signal) => send(server, bodyOf(opts), onChunk, signal);
function send(server, body, onChunk, signal, how = {}) {
  const why = how.why || explain;
  const data = Buffer.from(JSON.stringify(body));

  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const parser = createParser(onChunk || (() => {}), how);
    let settled = false;
    let started = false; // 답이 오기 시작했는가
    const gone = (text = '엔진과의 연결이 끊겼습니다. 엔진이 중간에 멈췄을 수 있습니다(메모리 부족 등).') => Object.assign(new Error(text), { code: 'engine-gone' });
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(v);
    };
    const req = http.request(
      { host: '127.0.0.1', port: server.port, method: 'POST', path: '/v1/chat/completions', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, Authorization: 'Bearer ' + server.key } },
      (res) => {
        started = true;
        res.setEncoding('utf8');
        // 응답을 받는 도중에 엔진이 죽으면 'end' 가 오지 않는다. 어느 쪽이든 끝은 내야 한다(그대로 두면 화면이 영영 기다린다)
        const cutOff = () => finish(reject, signal && signal.aborted ? abortError() : gone());
        res.on('error', cutOff);
        res.on('close', cutOff);
        if (res.statusCode !== 200) {
          let text = '';
          res.on('data', (d) => (text += d));
          res.on('end', () => finish(reject, why(res.statusCode, text)));
          return;
        }
        res.on('data', (d) => parser.push(d));
        res.on('end', () => {
          const r = parser.result();
          if (r.error) return finish(reject, r.error);
          if (!r.done && !r.finish) return finish(reject, gone());
          finish(resolve, { stats: r.stats, toolCalls: r.toolCalls });
        });
      }
    );
    const onAbort = () => {
      req.destroy(); // 연결을 끊으면 엔진이 생성을 멈춘다
      finish(reject, abortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (e) => finish(reject, signal && signal.aborted ? abortError() : started ? gone() : gone('엔진에 연결하지 못했습니다: ' + e.message)));
    req.end(data);
  });
}

module.exports = { chat, send, countTokens, tokenize, toOpenAI, createParser, explain, contextError, shortId };

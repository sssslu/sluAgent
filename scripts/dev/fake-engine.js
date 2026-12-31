// 가짜 llama-server. 엔진 프로세스 관리(src/main/engine/server.js)를 진짜 엔진 · 모델 · GPU 없이 시험할 때 쓴다.
//   node fake-engine.js -m model.gguf --host 127.0.0.1 --port <포트> -c <컨텍스트> …   (scripts/dev/test-server.js 가 띄운다)
// 동작은 환경 변수로 정한다:
//   FAKE_LOAD_MS     준비될 때까지(/health 가 200 을 줄 때까지) 걸리는 시간. 기본 300
//   FAKE_OOM_ABOVE   이 값보다 큰 컨텍스트로 띄우면 진짜 엔진처럼 "out of memory" 를 찍고 끝난다
//   FAKE_CTX         /props 가 알려 줄 컨텍스트(없으면 받은 값 그대로)
//   FAKE_STARTS      띄울 때마다 한 줄씩 적을 파일(몇 번, 어떤 컨텍스트로 띄웠는지 시험이 본다)
//   FAKE_DIE         이 코드로 말없이 끝난다(Windows 가 메모리가 바닥나 끝낸 것처럼: 0xC000012D)
//   FAKE_MM_BAD      1 이면 --mmproj 를 받았을 때 "맞지 않는 파일" 오류를 찍고 끝난다
//   FAKE_CHAT_LOG    받은 대화 요청을 한 줄씩(JSON) 적을 파일. 그림은 형식과 크기만 적는다
//   FAKE_CHAT_MS     답을 조각마다 늦추는 시간. 기본 20
//   FAKE_BRAIN       모델이 할 말을 시험이 정한다(main-harness.js): 받은 대화 요청을 이 주소(http://127.0.0.1:<포트>/)로 넘기고,
//                    돌아온 { content, thinking, toolCalls: [{ name, args }] } 을 말한다. /tokenize 로 센 글의 길이도 알린다
// 대화 요청(/v1/chat/completions)에는 받은 것(그림 수 · 글 길이)을 그대로 말하는 답을 흘려보낸다.
// 마지막 글이 "따라 해: " 로 시작하면 그 뒤의 글을 조각내어 답하고, "생각해: " 로 시작하면 그것을 생각한 뒤에 짧게 답한다(긴 답 · 서식이 화면에 어떻게 보이는지 볼 때).
// 토큰은 글자 수 / 2 로 센다. 컨텍스트를 넘으면 진짜 엔진처럼 exceed_context_size_error 를 낸다.
// FAKE_BRAIN 이 있으면 도구 목록 · 도구 호출까지 세고, 할 말이 남은 자리보다 길면 진짜 엔진처럼 거기서 끊는다(finish_reason "length").
const fs = require('fs');
const http = require('http');

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : '';
};
const port = Number(arg('--port'));
const ctx = Number(arg('-c'));
const loadMs = Number(process.env.FAKE_LOAD_MS || 300);
const oomAbove = Number(process.env.FAKE_OOM_ABOVE || 0);

const mmproj = arg('--mmproj');
if (process.env.FAKE_STARTS) fs.appendFileSync(process.env.FAKE_STARTS, `${process.pid} ${arg('-m')} ${ctx}${mmproj ? ' ' + mmproj : ''}\n`);
console.error(`fake engine: model ${arg('-m')}, ctx ${ctx}, port ${port}`);

if (process.env.FAKE_DIE) process.exit(Number(process.env.FAKE_DIE));

// 진짜 엔진처럼 상대 경로의 파일이 실제로 있어야 한다
if (mmproj && (process.env.FAKE_MM_BAD === '1' || !fs.existsSync(mmproj))) {
  console.error('mtmd: mismatch between text model (n_embd = 256) and mmproj (n_embd = 1152)\nhint: you may be using wrong mmproj');
  process.exit(1);
}

const tokensOf = (text) => Math.ceil(String(text).length / 2);

// 답을 조각마다 흘려보내고 끝낸다
function stream(res, deltas, finish, timings) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const ev = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
  const next = () => {
    if (res.destroyed) return;
    if (deltas.length) {
      ev({ choices: [{ index: 0, delta: deltas.shift() }] });
      return setTimeout(next, Number(process.env.FAKE_CHAT_MS || 20));
    }
    ev({ choices: [{ index: 0, delta: {}, finish_reason: finish }], timings: { cache_n: 0, prompt_ms: 10, predicted_ms: 60, predicted_per_second: 200, ...timings } });
    res.end('data: [DONE]\n\n');
  };
  next();
}
const tooLong = (tokens) => ({ error: { code: 400, message: 'the request exceeds the available context size', type: 'exceed_context_size_error', n_prompt_tokens: tokens, n_ctx: ctx } });

// ---------- 시험이 정한 답(FAKE_BRAIN) ----------
const brain = process.env.FAKE_BRAIN;
const tell = async (o) => (await fetch(brain, { method: 'POST', body: JSON.stringify(o) })).json();
if (brain) {
  // 시험을 돌리던 프로세스가 죽으면 함께 끝난다(혼자 남지 않게)
  const parent = process.ppid;
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      process.exit(1);
    }
  }, 2000);
}

async function scripted(req, res, json) {
  const textOf = (m) => (Array.isArray(m.content) ? m.content.map((p) => p.text || '').join('') : m.content || '') + (m.tool_calls ? JSON.stringify(m.tool_calls.map((c) => c.function)) : '');
  const tokens = req.messages.reduce((n, m) => n + tokensOf(textOf(m)) + 8, req.tools ? tokensOf(JSON.stringify(req.tools)) : 0);
  const over = tokens >= ctx;
  const r = await tell({ tokens, ctx, over, messages: req.messages, tools: (req.tools || []).map((t) => t.function.name) });
  if (over) return json(res, 400, tooLong(tokens));
  if (r.error) return json(res, 500, { error: { code: 500, message: r.error, type: 'server_error' } });
  let room = (ctx - tokens) * 2; // 더 말할 수 있는 글자 수
  const fit = (text) => {
    const said = text.slice(0, Math.max(0, room));
    room -= text.length;
    return said;
  };
  const calls = r.toolCalls || [];
  const deltas = [];
  if (r.thinking) deltas.push({ reasoning_content: fit(r.thinking) });
  if (r.content) deltas.push({ content: fit(r.content) });
  calls.forEach((c, index) => deltas.push({ tool_calls: [{ index, id: 'call' + index, function: { name: c.name, arguments: fit(typeof c.args === 'string' ? c.args : JSON.stringify(c.args)) } }] })); // args 를 글로 주면 그대로(깨진 JSON)
  stream(res, deltas, room < 0 ? 'length' : calls.length ? 'tool_calls' : 'stop', { prompt_n: tokens, predicted_n: ctx - tokens - Math.max(0, Math.floor(room / 2)) });
}

function chat(body, res, json) {
  const req = JSON.parse(body);
  if (brain) return scripted(req, res, json);
  const log = [];
  let tokens = 0;
  let images = 0;
  let chars = 0;
  for (const m of req.messages) {
    const parts = Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content || '' }];
    log.push({
      role: m.role,
      parts: parts.map((p) => {
        if (p.type === 'text') {
          tokens += tokensOf(p.text);
          if (m.role === 'user') chars += p.text.length;
          return p.text;
        }
        const d = /^data:(image\/\w+);base64,(.+)$/.exec((p.image_url && p.image_url.url) || '');
        images++;
        tokens += 300;
        const b = Buffer.from(d ? d[2] : '', 'base64');
        return { image: d && d[1], bytes: b.length, jpeg: b[0] === 0xff && b[1] === 0xd8 };
      }),
    });
  }
  const over = tokens > ctx;
  if (process.env.FAKE_CHAT_LOG) fs.appendFileSync(process.env.FAKE_CHAT_LOG, JSON.stringify({ tokens, ctx, over, vision: !!mmproj, messages: log }) + '\n');
  if (images && !mmproj) return json(res, 500, { error: { code: 500, message: 'image input is not supported - hint: if this is unexpected, you may need to provide the mmproj', type: 'server_error' } });
  if (over) return json(res, 400, tooLong(tokens));
  const said = /^(따라 해|생각해): ([\s\S]+)/.exec(log.at(-1)?.parts.at(-1) || '');
  const words = said ? said[2].match(/[\s\S]{1,12}/g) : [`그림 ${images}장`, `과 글 ${chars}자를`, ' 받았습니다.'];
  stream(res, said && said[1] === '생각해' ? [...words.map((t) => ({ reasoning_content: t })), { content: '다 생각했습니다.' }] : words.map((content) => ({ content })), 'stop', { prompt_n: tokens, predicted_n: 12 });
}

if (oomAbove && ctx > oomAbove) {
  setTimeout(() => {
    console.error('ggml_backend_cuda_buffer_type_alloc_buffer: allocating 9000.00 MiB on device 0: cudaMalloc failed: out of memory');
    process.exit(1);
  }, 120);
} else {
  const t0 = Date.now();
  const json = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  http
    .createServer((req, res) => {
      const ready = Date.now() - t0 >= loadMs;
      if (req.url === '/health') return json(res, ready ? 200 : 503, { status: ready ? 'ok' : 'loading model' });
      if (req.url === '/props') return json(res, 200, { default_generation_settings: { n_ctx: Number(process.env.FAKE_CTX || ctx) }, chat_template_caps: { supports_tools: true }, modalities: { vision: !!mmproj, video: false, audio: false } });
      if (req.url === '/models/sse') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        return res.end('data: {"data":{"memory":{"devices":[{"name":"CUDA0","kind":"gpu","model":1000,"context":10,"compute":1}]}}}\n\n');
      }
      if (req.method === 'POST' && (req.url === '/tokenize' || req.url === '/v1/chat/completions')) {
        const parts = [];
        req.on('data', (d) => parts.push(d));
        req.on('end', async () => {
          const body = Buffer.concat(parts).toString('utf8');
          if (req.url === '/tokenize') {
            const text = JSON.parse(body).content;
            if (brain) await tell({ counted: text.length });
            return json(res, 200, { tokens: new Array(tokensOf(text)).fill(1) });
          }
          chat(body, res, json);
        });
        return;
      }
      json(res, 404, {});
    })
    .listen(port, '127.0.0.1');
}

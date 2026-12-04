// S0 실험: llama-server(CPU 빌드)를 작은 모델로 띄워 실제 응답을 받아 scripts/dev/fixtures/ 에 저장한다.
// 본 구현(engine/server.js, engine/chat.js)과 가짜 엔진 서버가 이 자료를 기준으로 삼는다.
//   node scripts/dev/spike-llama.js <llama-server.exe> <model.gguf>
// GPU 를 쓰지 않는다(CPU 빌드, 스레드 4개, 낮은 우선순위).
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const [exe, model] = process.argv.slice(2);
if (!exe || !model) {
  console.error('usage: node spike-llama.js <llama-server.exe> <model.gguf>');
  process.exit(2);
}
const OUT = path.join(__dirname, 'fixtures');
fs.mkdirSync(OUT, { recursive: true });
const save = (name, data) => fs.writeFileSync(path.join(OUT, name), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = crypto.randomBytes(16).toString('hex');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function cleanEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(LLAMA_|HF_TOKEN$|HF_HUB|HUGGINGFACE_)/i.test(k)) env[k] = v;
  return { ...env, ...extra };
}

function start(args, { cwd, env }) {
  const proc = spawn(exe, args, { cwd, env: cleanEnv(env), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const st = { proc, log: '', exit: null };
  const on = (d) => (st.log += d.toString('utf8'));
  proc.stdout.on('data', on);
  proc.stderr.on('data', on);
  st.done = new Promise((resolve) => proc.on('exit', (code, signal) => resolve((st.exit = { code, signal }))));
  return st;
}

function req(port, method, pathname, { body, key = KEY, onLine, abortAfter, timeout = 180000 } = {}) {
  return new Promise((resolve) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const headers = {};
    if (data) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': data.length });
    if (key) headers.Authorization = 'Bearer ' + key;
    const t0 = Date.now();
    const r = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, (res) => {
      let text = '';
      let lines = 0;
      res.setEncoding('utf8');
      res.on('data', (d) => {
        text += d;
        if (onLine) onLine(d);
        lines += (d.match(/\n\n/g) || []).length;
        if (abortAfter && lines >= abortAfter) r.destroy();
      });
      const fin = (aborted) => resolve({ status: res.statusCode, type: res.headers['content-type'], text, ms: Date.now() - t0, aborted: !!aborted });
      res.on('end', () => fin(false));
      res.on('close', () => fin(true));
    });
    r.setTimeout(timeout, () => r.destroy(new Error('timeout')));
    r.on('error', (e) => resolve({ status: 0, error: String(e.message || e), ms: Date.now() - t0 }));
    if (data) r.write(data);
    r.end();
  });
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web. Returns a short list of results (title, URL, snippet).',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Search keywords.' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text file from the workspace.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer' } }, required: ['path'] },
    },
  },
];

(async () => {
  const summary = { exe, model: path.basename(model), startedAt: new Date().toISOString() };
  const port = await freePort();
  const cwd = path.dirname(model);
  const args = ['-m', path.basename(model), '--host', '127.0.0.1', '--port', String(port), '--no-webui', '-np', '1', '-c', '4096', '-t', '4', '--prio', '-1', '--cache-ram', '256'];
  summary.args = args;
  const t0 = Date.now();
  const srv = start(args, { cwd, env: { LLAMA_API_KEY: KEY } });

  // 1) /health: 올리는 중 → 준비
  const health = [];
  let ready = false;
  for (let i = 0; i < 600 && !ready && !srv.exit; i++) {
    const h = await req(port, 'GET', '/health', { key: null, timeout: 3000 });
    const last = health[health.length - 1];
    if (!last || last.status !== h.status || last.text !== h.text) health.push({ atMs: Date.now() - t0, status: h.status, text: h.text || h.error });
    ready = h.status === 200;
    if (!ready) await sleep(150);
  }
  summary.loadMs = Date.now() - t0;
  summary.health = health;
  if (!ready) {
    save('server-load-failed.log', srv.log);
    console.log('server did not become ready', srv.exit);
    process.exit(1);
  }

  // 2) 인증: 키 없이 / 틀린 키
  summary.noKey = await req(port, 'GET', '/props', { key: null }).then((r) => ({ status: r.status, text: r.text.slice(0, 300) }));
  summary.badKey = await req(port, 'GET', '/props', { key: 'wrong' }).then((r) => ({ status: r.status, text: r.text.slice(0, 300) }));

  // 3) /props, /slots, /v1/models
  const props = await req(port, 'GET', '/props');
  let pj = {};
  try {
    pj = JSON.parse(props.text);
  } catch {}
  if (pj.chat_template) pj.chat_template = pj.chat_template.slice(0, 400) + '… (' + pj.chat_template.length + ' chars)';
  save('props.json', pj);
  summary.propsKeys = Object.keys(pj);
  save('slots.json', await req(port, 'GET', '/slots').then((r) => ({ status: r.status, body: safeJson(r.text) })));
  save('v1-models.json', await req(port, 'GET', '/v1/models').then((r) => ({ status: r.status, body: safeJson(r.text) })));

  const chat = (name, body, opt) =>
    req(port, 'POST', '/v1/chat/completions', { body: { stream: true, ...body }, ...opt }).then((r) => {
      save(name + '.sse', r.text || '');
      return { status: r.status, type: r.type, ms: r.ms, bytes: (r.text || '').length, aborted: r.aborted, error: r.error };
    });
  const sys = { role: 'system', content: 'You are a helpful assistant. Answer briefly.' };

  // 4) 평범한 대화 (생각 기본값)
  summary.plain = await chat('chat-plain', { messages: [sys, { role: 'user', content: 'What is 17 + 25? Answer with the number.' }], max_tokens: 400 });
  // 5) 생각 끄기
  summary.noThink = await chat('chat-nothink', { messages: [sys, { role: 'user', content: 'Say hello in Korean.' }], max_tokens: 120, chat_template_kwargs: { enable_thinking: false } });
  // 6) 도구 호출
  const ask = { role: 'user', content: 'Use the web_search tool to find the latest stable Python version.' };
  summary.tool = await chat('chat-tool', { messages: [sys, ask], tools: TOOLS, max_tokens: 400, chat_template_kwargs: { enable_thinking: false } });
  // 7) 도구 결과를 돌려준 뒤의 답
  const call = firstToolCall(fs.readFileSync(path.join(OUT, 'chat-tool.sse'), 'utf8'));
  summary.toolCallParsed = call;
  if (call) {
    summary.toolResult = await chat('chat-tool-result', {
      messages: [
        sys,
        ask,
        { role: 'assistant', content: null, tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } }] },
        { role: 'tool', tool_call_id: call.id, content: '1. Python 3.15.2 released 26 October 2026 - https://www.python.org/downloads/' },
      ],
      tools: TOOLS,
      max_tokens: 200,
      chat_template_kwargs: { enable_thinking: false },
    });
  }
  // 8) 사용량 포함 요청
  summary.usage = await chat('chat-usage', { messages: [sys, { role: 'user', content: 'Count from 1 to 5.' }], max_tokens: 60, stream_options: { include_usage: true }, chat_template_kwargs: { enable_thinking: false } });
  // 9) 중간에 끊기 → 서버가 바로 한가해지는지
  summary.abort = await chat('chat-abort', { messages: [sys, { role: 'user', content: 'Write a very long story about a dragon. At least 2000 words.' }], max_tokens: 2000, chat_template_kwargs: { enable_thinking: false } }, { abortAfter: 15 });
  await sleep(600);
  summary.slotsAfterAbort = await req(port, 'GET', '/slots').then((r) => {
    const j = safeJson(r.text);
    return Array.isArray(j) ? j.map((s) => ({ id: s.id, is_processing: s.is_processing })) : j;
  });
  // 10) 컨텍스트 초과 (4096 토큰짜리에 훨씬 긴 입력)
  const long = 'The quick brown fox jumps over the lazy dog. '.repeat(900);
  summary.overflow = await chat('chat-overflow', { messages: [sys, { role: 'user', content: long + '\nSummarize the text above in one sentence.' }], max_tokens: 60 });
  // 11) 길이 제한으로 끝나는 경우
  summary.length = await chat('chat-length', { messages: [sys, { role: 'user', content: 'Write a long essay about the ocean.' }], max_tokens: 12, chat_template_kwargs: { enable_thinking: false } });
  // 12) 잘못된 요청
  summary.badRequest = await req(port, 'POST', '/v1/chat/completions', { body: { messages: 'not-an-array' } }).then((r) => ({ status: r.status, text: r.text.slice(0, 400) }));

  // 13) 종료: 트리 강제 종료
  execFileSync('taskkill', ['/PID', String(srv.proc.pid), '/T', '/F'], { stdio: 'ignore' });
  summary.exitAfterKill = await srv.done;
  save('server.log', srv.log);
  summary.logLines = srv.log.split(/\r?\n/).length;
  summary.memoryLines = srv.log.split(/\r?\n/).filter((l) => /buffer size|MiB|chat format|Chat format|n_ctx|offloaded|device|fit/i.test(l)).slice(0, 60);

  // 14) 손상된 파일 올리기: 앞 1MB 만 있는 GGUF
  const bad = path.join(cwd, 'truncated-test.gguf');
  const fd = fs.openSync(model, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  fs.writeFileSync(bad, buf);
  const port2 = await freePort();
  const srv2 = start(['-m', path.basename(bad), '--host', '127.0.0.1', '--port', String(port2), '--no-webui', '-np', '1', '-c', '2048', '-t', '2'], { cwd, env: { LLAMA_API_KEY: KEY } });
  const healthBad = [];
  for (let i = 0; i < 80 && !srv2.exit; i++) {
    const h = await req(port2, 'GET', '/health', { key: null, timeout: 2000 });
    const last = healthBad[healthBad.length - 1];
    if (!last || last.status !== h.status) healthBad.push({ status: h.status, text: (h.text || h.error || '').slice(0, 200) });
    await sleep(150);
  }
  if (!srv2.exit) execFileSync('taskkill', ['/PID', String(srv2.proc.pid), '/T', '/F'], { stdio: 'ignore' });
  summary.badModel = { exit: await srv2.done, health: healthBad, logTail: srv2.log.split(/\r?\n/).filter(Boolean).slice(-12) };
  save('server-bad-model.log', srv2.log);
  fs.unlinkSync(bad);

  // 15) 포트가 이미 쓰이는 경우
  const blocker = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => blocker.once('listening', r));
  const busy = blocker.address().port;
  const srv3 = start(['-m', path.basename(model), '--host', '127.0.0.1', '--port', String(busy), '--no-webui', '-np', '1', '-c', '2048', '-t', '2'], { cwd, env: { LLAMA_API_KEY: KEY } });
  const r3 = await Promise.race([srv3.done, sleep(25000).then(() => null)]);
  if (!r3) execFileSync('taskkill', ['/PID', String(srv3.proc.pid), '/T', '/F'], { stdio: 'ignore' });
  summary.portBusy = { exit: r3 || 'still running after 25s', logTail: srv3.log.split(/\r?\n/).filter(Boolean).slice(-6) };
  blocker.close();

  save('summary.json', summary);
  console.log(JSON.stringify(summary, null, 1));
})().catch((e) => {
  console.error('spike failed:', e);
  process.exit(1);
});

function safeJson(t) {
  try {
    return JSON.parse(t);
  } catch {
    return String(t).slice(0, 500);
  }
}

// SSE 본문에서 첫 도구 호출을 이어 붙인다
function firstToolCall(sse) {
  let id = '';
  let name = '';
  let args = '';
  for (const line of sse.split(/\r?\n/)) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    let j;
    try {
      j = JSON.parse(line.slice(6));
    } catch {
      continue;
    }
    for (const tc of j.choices?.[0]?.delta?.tool_calls || []) {
      if (tc.index !== 0 && tc.index !== undefined) continue;
      if (tc.id) id = tc.id;
      if (tc.function?.name) name = tc.function.name;
      if (tc.function?.arguments) args += tc.function.arguments;
    }
  }
  return name ? { id, name, arguments: args } : null;
}

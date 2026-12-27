// 가짜 Strata 서버(python serve\server.py 흉내). src/main/strata 를 진짜 엔진 · 모델 · GPU 없이 시험할 때 쓴다.
//   node fake-strata.js serve\server.py --engine strata --config <설정> --port 0 --ready-file <파일> --owner-fd 0 …
// 응답 모양과 문구는 Strata 0.2.44 의 소스에서 옮겼다. 진짜와 같은 점:
//   모델이 다 올라간 뒤에야 포트를 열고 준비 파일을 적는다 · 입력이 끊기면 스스로 끝난다 · 엔진 본체를 따로 띄우고 procs\<PID>.json 을 적는다 ·
//   생각 예산 0 은 "제한 없음"이다 · 컨텍스트를 넘으면 글로만 알려 준다 · 본체가 죽어도 /health 는 200 이다(loaded: false)
// 환경 변수:
//   FAKE_LOAD_MS      올리는 데 걸리는 시간. 기본 300
//   FAKE_ST_LOG       받은 요청과 띄운 때를 한 줄씩(JSON) 적을 파일
//   FAKE_ST_FAIL      올리다가 이 글을 찍고 끝난다(1). "exit:코드" 면 아무것도 찍지 않고 그 코드로 끝난다
//   FAKE_ST_SSD       엔진 로그에 적을 RAM(GiB): 이만큼만 RAM 에 올렸다고 한다
//   FAKE_ST_LINGER    본체가 끝나라는 말을 듣고도 버틴다(직접 끝낼 때까지)
//   FAKE_ST_HOLD_MB   본체가 쥐고 있을 메모리
//   FAKE_ST_BUSY_MS   중지한 질문을 이만큼 더 붙잡고 있는다(그림을 마저 읽는 진짜 엔진처럼). 그동안 다음 질문은 기다린다
//   FAKE_ST_CLOSE_MS  끝내라는 말을 듣고 끝나기까지 걸리는 시간
//   FAKE_BRAIN        fake-engine.js 와 같다: 할 말을 이 주소에 묻는다
// 마지막 글이 "죽어" 이면 본체가 죽은 셈 치고 503 을 준다.
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const log = (o) => process.env.FAKE_ST_LOG && fs.appendFileSync(process.env.FAKE_ST_LOG, JSON.stringify(o) + '\n');
const conf = JSON.parse(fs.readFileSync(arg('--config'), 'utf8'));
const ready = arg('--ready-file');
const model = path.resolve(conf.cwd, conf.args[conf.args.indexOf('--model') + 1]); // 엔진은 cwd 에서 뜬다
const ctx = Number(conf.args[conf.args.indexOf('--ctx') + 1]);
const vision = !!conf.nemochonk_vision;
const key = process.env.STRATA_API_KEY;
log({ start: process.pid, model: path.basename(model), ctx, vision, conf, argv: process.argv.slice(2), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^FAKE_/.test(k))) });
if (fs.existsSync(ready)) {
  console.error('error: --ready-file already exists');
  process.exit(2);
}
if (!fs.existsSync(model)) {
  console.error('EngineDied: open ' + model);
  process.exit(1);
}
console.log('[strata] starting the engine: reading the model\'s weights ...');

// 메모리를 쥐는 본체(손자 프로세스)
const linger = Number(process.env.FAKE_ST_LINGER || 0);
const hold = Number(process.env.FAKE_ST_HOLD_MB || 0);
const engine = spawn(process.execPath, ['-e', `const held = []; for (let i = 0; i < ${hold}; i += 128) held.push(Buffer.alloc(128 << 20, 1)); if (process.send) process.send('up'); process.on('disconnect', () => {}); setTimeout(() => held.length, 600000);`], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: linger > 0 });
let up = false;
engine.once('message', () => (up = true));
engine.on('exit', () => (loaded = false));
const procs = path.join(process.env.LOCALAPPDATA, 'Strata', 'procs');
fs.mkdirSync(procs, { recursive: true });
fs.writeFileSync(path.join(procs, engine.pid + '.json'), JSON.stringify({ schema: 1, pid: engine.pid, role: 'engine', cmd: [process.execPath, '--serve'], parent: { pid: process.pid } }));
// 진짜처럼 본체가 정말 끝난 뒤에 끝난다
const quit = (code) => {
  try {
    fs.rmSync(ready, { force: true });
  } catch {}
  if (linger || engine.exitCode !== null) process.exit(code);
  engine.once('exit', () => process.exit(code));
  engine.kill();
};
// 진짜처럼, 붙잡고 있는 질문이 있으면 끝내라는 말을 듣고도 30초까지 기다린다
const bye = (left) => (busy > 0 && left > 0 ? setTimeout(bye, 100, left - 100) : quit(0));
process.stdin.on('end', () => (log({ eof: true }), setTimeout(bye, Number(process.env.FAKE_ST_CLOSE_MS || 0), 30000)));
process.stdin.on('error', () => quit(0));
process.stdin.resume();

const tokensOf = (text) => Math.ceil(String(text || '').length / 2);
const textOf = (m) => (Array.isArray(m.content) ? m.content.map((p) => p.text || '').join('') : m.content || '') + (m.reasoning_content || '') + (m.tool_calls ? JSON.stringify(m.tool_calls.map((c) => c.function)) : '');
const count = (b) => b.messages.reduce((n, m) => n + tokensOf(textOf(m)) + 8, b.tools ? tokensOf(JSON.stringify(b.tools)) : 0);
const fail = (type, message) => ({ error: { type, message } });
let turn = Promise.resolve(); // 질문은 한 번에 하나씩
let busy = 0;

let loaded = true;
const seesPicture = (b) => b.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));
const onCard = conf.nemochonk_vision_device === 'gpu';

async function chat(b, res, json) {
  log({ chat: b });
  if (loaded === false) return json(res, 503, fail('server_error', 'the engine stopped unexpectedly (exit code 1); the next request restarts it'));
  const tokens = count(b);
  const last = textOf(b.messages.at(-1));
  if (last === '죽어') {
    loaded = false;
    return json(res, 503, fail('server_error', 'the engine stopped unexpectedly (exit code 3221225477); the next request restarts it'));
  }
  if (seesPicture(b) && !vision) return json(res, 400, fail('invalid_request_error', 'this NemoChonk-Nano-95B-A7B engine cannot read images'));
  // 그림을 읽다가 메모리가 모자란 때(본체는 살아 있다). FAKE_ST_EYES=read: 그래픽카드로 읽을 때만, never: 어디로 읽어도
  const blind = fail('invalid_request_error', 'image_failed CUDA: out of memory at cudaMalloc(&act, off)');
  if (seesPicture(b) && process.env.FAKE_ST_EYES === 'never') return json(res, 400, blind);
  if (seesPicture(b) && onCard && process.env.FAKE_ST_EYES === 'read') return res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' }).end(`: keep-alive\n\ndata: ${JSON.stringify(blind)}\n\n`);
  const room = ctx - 8 - tokens;
  const need = Math.min(1024, Math.floor((ctx - 8) / 4));
  const brain = process.env.FAKE_BRAIN && (await (await fetch(process.env.FAKE_BRAIN, { method: 'POST', body: JSON.stringify({ tokens, ctx, over: room < need, messages: b.messages, tools: (b.tools || []).map((t) => t.function.name) }) })).json());
  if (room <= 0) return json(res, 400, fail('invalid_request_error', `request exceeds the context window: prompt (${tokens} tokens) leaves no room to answer in the context (${ctx}); requests are never truncated`));
  if (room < need) return json(res, 400, fail('invalid_request_error', `request exceeds the context window: the prompt (${tokens} tokens) leaves ${Math.max(0, room)} of the ${ctx}-token context, fewer than the ${need} an answer needs; Strata never truncates requests. Shorten the conversation, or send max_tokens ${Math.max(0, room)} or less`));
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  const ev = (delta, more = {}) => res.write('data: ' + JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }], ...more }) + '\n\n');
  const ms = Number(process.env.FAKE_CHAT_MS || 20);
  const wait = () => new Promise((r) => (ms ? setTimeout(r, ms) : setImmediate(r)));
  res.write(': keep-alive\n\n');
  ev({ role: 'assistant', content: '' });
  if (tokens > 2000) for (const part of [0.25, 0.75, 1]) (ev({}, { prompt_progress: { total: tokens, cache: 0, processed: Math.floor(tokens * part), time_ms: 1 } }), await wait());
  if (seesPicture(b) && process.env.FAKE_ST_EYES === 'half') {
    ev({ content: '반쯤 말' });
    return res.end(`data: ${JSON.stringify(blind)}\n\n`);
  }
  const r = brain || { thinking: b.chat_template_kwargs?.enable_thinking === false ? '' : '생각 중입니다.', content: (/^따라 해: ([\s\S]+)/.exec(last) || [, `글 ${last.length}자를 받았습니다.`])[1] };
  let out = 0;
  const say = async (field, text) => {
    for (const t of String(text || '').match(/[\s\S]{1,12}/g) || []) {
      if (res.destroyed) return;
      ev({ [field]: t });
      out += tokensOf(t);
      await wait();
    }
  };
  // 예산 0 은 제한 없음: 컨텍스트가 찰 때까지 생각만 한다
  if (b.reasoning_budget_tokens === 0) await say('reasoning_content', '끝없는 생각 '.repeat(200));
  else await say('reasoning_content', r.thinking);
  await say('content', b.reasoning_budget_tokens === 0 ? '' : r.content);
  for (const [index, c] of (r.toolCalls || []).entries()) {
    ev({ tool_calls: [{ index, id: 'call_' + String(index).padStart(24, 'a'), type: 'function', function: { name: c.name, arguments: '' } }] });
    ev({ tool_calls: [{ index, function: { arguments: JSON.stringify(c.args) } }] });
  }
  res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: b.reasoning_budget_tokens === 0 ? 'length' : r.finish ? r.finish : (r.toolCalls || []).length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: tokens, completion_tokens: out }, timings: { cache_n: 0, prompt_n: tokens, prompt_ms: 10, predicted_n: out, predicted_ms: 60, predicted_per_second: 100 } }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

const open = () => {
  const silent = /^exit:(\d+)$/.exec(process.env.FAKE_ST_FAIL || '');
  if (silent) return quit(Number(silent[1]));
  // 그림을 읽는 파일이 그래픽카드에 올라가지 않는 PC(die: 말없이 죽는다)
  if (onCard && process.env.FAKE_ST_EYES === 'die') return quit(5);
  if (onCard && process.env.FAKE_ST_EYES === 'load') {
    fs.appendFileSync(conf.log, 'vision load: CUDA: out of memory at cudaMalloc(&w, n)\n');
    console.error('serve.server_parts.core.EngineDied: the engine ended while starting');
    return quit(1);
  }
  if (process.env.FAKE_ST_FAIL) {
    fs.appendFileSync(conf.log, '[ncx] CPU experts: 8 threads (avx2), misses of decode steps are computed in place from RAM\n[ncx] pinned RAM tier: 16.00 GiB allocation failed (out of memory); backing off\n' + process.env.FAKE_ST_FAIL + '\n');
    console.error('serve.server_parts.core.EngineDied: the engine ended while starting');
    return quit(1);
  }
  if (hold && !up) return setTimeout(open, 50);
  const ram = Number(process.env.FAKE_ST_SSD || 14);
  if (vision) fs.appendFileSync(conf.log, conf.nemochonk_vision_device === 'gpu' ? '[ncx] vision encoder on GPU: VRAM 1.68 GiB, RAM 0.00 GiB (0.8s)\n' : '[ncx] vision encoder on CPU: VRAM 0.00 GiB, RAM 1.68 GiB (0.8s)\n');
  fs.appendFileSync(conf.log, `[ncx] CPU experts: 8 threads (avx2), misses of decode steps are computed in place from RAM\n[ncx] pinned RAM tier: 16.00 GiB allocation failed (out of memory); backing off\n[ncx] trunk uploaded: 2.18 GiB in 1.2s\n[ncx] experts: POOL 6000 exact-size hot slots + 40 scratch x 1.60 MiB (9.80 GiB VRAM), pinned RAM ${ram.toFixed(2)} GiB, pageable RAM 0.00 GiB, seeded 6000 hot experts in 3.1s\n`);
  const srv = http.createServer((req, res) => {
    const json = (r, status, body) => r.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/health') return json(res, 200, { status: 'ok', max_context: ctx, model: conf.model_name, family: 'nemochonk', images: vision, api_key: true, loaded, service: 'strata' });
    if (req.headers.authorization !== 'Bearer ' + key) return json(res, 401, fail('authentication_error', 'missing or wrong API key'));
    if (req.url === '/status') return json(res, 200, { busy: busy > 0, queued: 0 });
    if (req.url === '/props') return json(res, 200, { default_generation_settings: { n_ctx: ctx }, chat_template_caps: { supports_tools: true, supports_tool_calls: true }, modalities: { vision } });
    const parts = [];
    req.on('data', (d) => parts.push(d));
    req.on('end', async () => {
      const b = parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {};
      if (req.url === '/tokenize') {
        const n = b.messages ? count(b) : tokensOf(b.content);
        return json(res, 200, { count: n, tokens: Array(n).fill(1), max_model_len: ctx });
      }
      if (req.url === '/v1/chat/completions') {
        const before = turn;
        let done;
        turn = new Promise((r) => (done = r));
        await before;
        busy++;
        let cut = false; // 다 받기 전에 저쪽에서 끊었다(중지)
        res.on('close', () => (cut = !res.writableFinished));
        await chat(b, res, json).catch(() => {});
        if (cut) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_ST_BUSY_MS || 0)));
        busy--;
        return done();
      }
      json(res, 404, fail('invalid_request_error', 'not found'));
    });
  });
  srv.listen(0, '127.0.0.1', () => fs.writeFileSync(ready, JSON.stringify({ schema_version: 1, pid: process.pid, api_url: 'http://127.0.0.1:' + srv.address().port, bound_host: '127.0.0.1', bound_port: srv.address().port, model_state: 'ready', api_state: 'ready' })));
};
setTimeout(open, Number(process.env.FAKE_LOAD_MS || 300));

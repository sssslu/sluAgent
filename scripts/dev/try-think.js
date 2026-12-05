// 실험용: 생각 예산·2단계 답하기(src/main/engine/think.js)를 실제 엔진으로 돌려 본다.
// GPU 를 쓰지 않는다(CPU 전용, 낮은 우선순위). 작은 생각하는 모델로 돌린다(deepseek-r1:8b 가 10 tok/s 쯤).
//   node scripts/dev/try-think.js <llama-server.exe> <model.gguf> [컨텍스트=1024]
// 세 가지를 본다:
//   A. 예산을 주면 생각이 예산에서 닫히고 답이 나오는가
//   B. 예산이 먹히지 않아 생각만 하다 컨텍스트가 차면(예산을 컨텍스트보다 크게 줘서 흉내) 2단계로 답이 나오는가
//   C. 생각을 닫자마자 본문에서 <think> 를 다시 여는 모델을 끊고 2단계로 넘어가는가
//      (DeepSeek R1 8B 는 안내 문구 없이 예산 96 으로 닫으면 다시 열었다 — 2026-12-05)
// 끝나면 띄운 프로세스를 PID 로 끝낸다.
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');
const chatApi = require('../../src/main/engine/chat');
const Think = require('../../src/main/engine/think');

const [EXE, MODEL, CTX = '1024'] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const health = (port) =>
  new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/health' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    r.setTimeout(2000, () => r.destroy());
    r.on('error', () => resolve(0));
    r.end();
  });

const HARD = 'How many ways can a 3x8 rectangle be tiled with 2x1 dominoes? Derive the recurrence and compute every step.';
const EASY = 'Three friends split a bill of 97 dollars. Ann pays twice what Bob pays, and Cy pays 7 dollars more than Bob. How much does each pay? Think carefully and check your answer.';

(async () => {
  const port = await freePort();
  const key = 'try-think';
  const args = ['-m', path.basename(MODEL), '--host', '127.0.0.1', '--port', String(port), '--no-webui', '-np', '1', '-c', CTX, '-ctk', 'q8_0', '-ctv', 'q8_0', '--device', 'none', '-ngl', '0', '-t', '6', '--prio', '-1'];
  const env = { LLAMA_API_KEY: key };
  for (const [k, v] of Object.entries(process.env)) if (!/^LLAMA_/i.test(k)) env[k] = v;
  const proc = spawn(EXE, args, { cwd: path.dirname(MODEL), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  const onData = (d) => log.push(...d.toString('utf8').split(/\r?\n/).filter(Boolean));
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  let closed = false;
  const done = new Promise((r) => proc.on('close', () => ((closed = true), r())));
  const kill = () => {
    if (closed) return;
    try {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
  };
  process.on('SIGINT', () => (kill(), process.exit(1)));
  try {
    const t0 = Date.now();
    let ready = false;
    while (!closed && Date.now() - t0 < 300000) {
      if ((await health(port)) === 200) {
        ready = true;
        break;
      }
      await sleep(250);
    }
    if (!ready) {
      console.log('올리지 못함');
      for (const l of log.slice(-8)) console.log('   ' + l.slice(0, 220));
      process.exitCode = 1;
      return;
    }
    console.log(`준비됨 ${((Date.now() - t0) / 1000).toFixed(1)}초 (pid ${proc.pid}, 컨텍스트 ${CTX})`);
    const server = { port, key };
    const ctx = Number(CTX);

    async function scenario(label, question, { budgetOverride, dropMessage } = {}) {
      const requests = [];
      let content = '';
      let thinking = '';
      const status = [];
      const mark = log.length;
      const started = Date.now();
      const r = await Think.run({
        ctx,
        messages: [{ role: 'user', content: question }],
        thinks: true,
        toggle: false,
        think: undefined,
        budgetOverride,
        request: (o, cb, sig) => {
          requests.push({ budget: o.budget, notes: /<notes>/.test(o.messages[o.messages.length - 1].content) });
          return chatApi.chat(server, { messages: o.messages, think: o.think, thinkingToggle: false, reasoningBudget: o.budget, budgetMessage: dropMessage ? '' : o.budgetMessage }, cb, sig);
        },
        countTokens: (text) => chatApi.countTokens(server, text),
        onChunk: (c) => ((content += c.content), (thinking += c.thinking)),
        onStatus: (t) => status.push(t),
      });
      const s = (r && r.stats) || {};
      console.log(`\n[${label}] ${((Date.now() - started) / 1000).toFixed(0)}초 · 요청 ${requests.length}번 ${JSON.stringify(requests)}`);
      console.log(`   끝: ${s.doneReason} · 생성 ${s.evalTokens} 토큰 · 2단계 ${!!s.answerNow} · 진행 문구 ${status.length}개`);
      console.log(`   생각 ${thinking.length}자 … ${JSON.stringify(thinking.slice(-90))}`);
      console.log(`   답 ${content.length}자 (<think> 섞임: ${/<\/?think>/.test(content)}) ${JSON.stringify(content.replace(/\s+/g, ' ').slice(0, 150))}`);
      const tag = content.match(/[\s\S]{0,90}<\/?think>[\s\S]{0,50}/);
      if (tag) console.log('   태그 주변: ' + JSON.stringify(tag[0]));
      for (const l of log.slice(mark).filter((x) => /common_reaso/.test(x))) console.log('   엔진: ' + l.replace(/^[\d.]+\s+\S+\s+/, '').slice(0, 110));
      return { requests, content, thinking, stats: s };
    }

    const only = process.env.TRY_THINK_ONLY || 'ABC';
    const skip = { requests: [], content: '', thinking: '', stats: {} };
    const a = only.includes('A') ? await scenario('A. 예산에서 생각을 닫고 답', HARD) : skip;
    const b = only.includes('B') ? await scenario('B. 생각만 하다 컨텍스트가 참 → 2단계', HARD, { budgetOverride: 1000000 }) : skip;
    const c = only.includes('C') ? await scenario('C. 닫자마자 다시 생각을 엶 → 끊고 2단계', EASY, { budgetOverride: 96, dropMessage: true }) : skip;

    const checks = [
      ['A: 한 번에 답이 나옴', a.requests.length === 1 && a.content.trim().length > 0],
      ['B: 2단계로 답이 나옴', b.requests.length === 2 && b.requests[1].budget === 0 && b.requests[1].notes && b.content.trim().length > 0 && b.stats.answerNow === true],
      ['C: 답이 나오고 본문에 <think> 가 없음', c.content.trim().length > 0 && !/<\/?think>/.test(c.content)],
    ];
    console.log('');
    for (const [name, pass] of checks) {
      console.log((pass ? ' ✓ ' : ' ✗ ') + name);
      if (!pass) process.exitCode = 1;
    }
    console.log(c.requests.length === 2 ? '   (C: 모델이 생각을 다시 열어 2단계로 넘어갔다)' : '   (C: 이번에는 모델이 생각을 다시 열지 않았다 — 2단계 없이 끝남)');
  } finally {
    kill();
    await done;
    console.log('엔진 종료됨');
  }
})();

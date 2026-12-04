// 확인: 설치된 모델을 GPU 에 올려 올리는 시간·속도·VRAM·도구 호출을 잰다.
// GPU 를 쓴다 — 사용자가 GPU 를 쓰고 있지 않은지 먼저 묻고 돌린다. 모델은 하나씩 올리고 잰 뒤 바로 내린다.
//   SLUAGENT_HOME=<시험 폴더> SLUAGENT_ENGINE_EXE=<llama-server.exe> node scripts/dev/bench-gpu.js engine <결과.json> [모델 이름 일부…]
// 시험 폴더가 비어 있으면 이 PC 의 Ollama 저장소에 있는 모델을 하드링크로 가져와서 쓴다(디스크를 더 쓰지 않는다).
// 2026-12-03 에 Ollama 0.40.11 과 같은 조건으로 잰 값은 scripts/dev/fixtures/bench-gpu-*.json 에 있다.
const fs = require('fs');
const { execFileSync } = require('child_process');

const [MODE, OUT, ...FILTER] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MiB = 1048576;
const ENV_CTX = parseInt(process.env.OLLAMA_CONTEXT_LENGTH, 10) || 0;
const ENV_KV = String(process.env.OLLAMA_KV_CACHE_TYPE || 'q8_0').toLowerCase();
const N_PREDICT = 300;

const TOOLS = [
  {
    type: 'function',
    function: { name: 'web_search', description: 'Search the web and return a list of results (title, URL, snippet).', parameters: { type: 'object', properties: { query: { type: 'string', description: 'Search query' } }, required: ['query'] } },
  },
];
const SYS = { role: 'system', content: 'You are a helpful assistant.' };
const Q_SPEED = { role: 'user', content: 'Explain how a hash table works, including collisions. Write about 200 words.' };
const Q_TOOL = { role: 'user', content: 'Use the web_search tool to find the latest stable Python version, then tell me.' };
const TOOL_RESULT = '1. Python 3.15.2 - released 26 October 2026 - https://www.python.org/downloads/\n2. Python (programming language) - Wikipedia - https://en.wikipedia.org/wiki/Python_(programming_language)';

function vramUsed() {
  try {
    return parseInt(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8', windowsHide: true }), 10) || 0;
  } catch {
    return -1;
  }
}

// VRAM 사용량이 더 변하지 않을 때까지 잠깐 기다린 값
async function vramSettled() {
  let last = vramUsed();
  for (let i = 0; i < 8; i++) {
    await sleep(500);
    const now = vramUsed();
    if (Math.abs(now - last) < 30) return now;
    last = now;
  }
  return last;
}

const pick = (names) => (FILTER.length ? names.filter((n) => FILTER.some((f) => n.includes(f))) : names);
const short = (s, n = 90) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

// ---------- 내장 엔진 ----------
async function runEngine() {
  if (!process.env.SLUAGENT_HOME) throw new Error('SLUAGENT_HOME 을 시험 폴더로 지정하세요.');
  const store = require('../../src/main/engine/store');
  const server = require('../../src/main/engine/server');
  const chat = require('../../src/main/engine/chat');
  const vramTotal = parseInt(execFileSync('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8' }), 10) * MiB;
  // 앱이 처음 실행될 때 잡는 값과 같게: Ollama 환경 변수의 컨텍스트·KV 형식
  server.configure({ kvType: ENV_KV, defaultCtx: ENV_CTX, idleMs: 0, vramBytes: vramTotal, extraArgs: [] });

  const scan = (await store.scanOllama()).filter((x) => x.ok);
  const todo = scan.filter((x) => !x.already).map((x) => x.name);
  if (todo.length) {
    const r = await store.importOllama(todo);
    console.log('가져오기:', r.map((x) => `${x.name}=${x.ok ? x.link : 'ERR ' + x.error}`).join(', '));
  }
  const names = pick((await store.list()).map((m) => m.name));
  const rows = [];
  const ask = async (lease, body) => {
    let content = '';
    let thinking = '';
    let first = 0;
    const t0 = Date.now();
    const r = await chat.chat(lease, body, (c) => {
      if (!first) first = Date.now() - t0;
      content += c.content;
      thinking += c.thinking;
    });
    return { content, thinking, firstMs: first, wallMs: Date.now() - t0, ...r };
  };

  for (const name of names) {
    const m = await store.get(name);
    const row = { backend: 'engine', name, fileGB: +(m.size / 1e9).toFixed(2), autoPick: null };
    // "자동"이었다면 고를 컨텍스트(올리지는 않는다)
    const saved = server.cfg.defaultCtx;
    server.cfg.defaultCtx = 0;
    row.autoPick = server.pickCtx(m.meta, m.size, 0).ctx;
    server.cfg.defaultCtx = saved;
    console.log(`\n[내장 엔진] ${name} (${row.fileGB}GB)`);
    try {
      row.vramBefore = await vramSettled();
      const lease = await server.acquire(name, { numCtx: 0 });
      row.loadMs = lease.loadMs;
      row.ctx = lease.ctx;
      row.toolsSupported = lease.toolsSupported;
      row.vramLoaded = await vramSettled();
      const ld = server.loaded()[0];
      row.reportGpuMiB = Math.round(ld.sizeVram / MiB);
      row.reportTotalMiB = Math.round(ld.size / MiB);
      row.gpuLayers = ld.gpuLayers;
      row.partial = ld.partial;
      console.log(` · 올리기 ${(row.loadMs / 1000).toFixed(1)}초, ctx ${row.ctx}, 층 ${ld.gpuLayers ? `${ld.gpuLayers.gpu}/${ld.gpuLayers.total} (CPU 쪽 ${ld.gpuLayers.cpu})` : '?'}, VRAM +${row.vramLoaded - row.vramBefore}MiB (엔진 보고 GPU ${row.reportGpuMiB}MiB / 전체 ${row.reportTotalMiB}MiB)`);

      const sampling = { max_tokens: N_PREDICT, temperature: 0 };
      let r = await ask(lease, { messages: [SYS, Q_SPEED], sampling });
      row.speed = { tokPerSec: +r.stats.tokensPerSec.toFixed(1), evalTokens: r.stats.evalTokens, promptTokens: r.stats.promptTokens, firstMs: r.firstMs, thinkingChars: r.thinking.length, contentChars: r.content.length };
      row.vramAfterChat = await vramSettled();
      console.log(` · 속도 ${row.speed.tokPerSec} tok/s (${row.speed.evalTokens} 토큰, 첫 조각 ${r.firstMs}ms), VRAM ${row.vramAfterChat}MiB · "${short(r.content || r.thinking, 60)}"`);

      // 도구 호출 왕복
      try {
        r = await ask(lease, { messages: [SYS, Q_TOOL], tools: TOOLS, sampling: { max_tokens: 1200, temperature: 0 } });
        const calls = r.toolCalls.map((c, i) => ({ id: 'call-' + i, name: c.name, args: c.args, badArgs: c.badArgs }));
        row.tool = { called: calls.length > 0, calls: calls.map((c) => ({ name: c.name, args: c.args, badArgs: c.badArgs })), textInstead: calls.length ? '' : short(r.content, 160), thinkingChars: r.thinking.length };
        if (calls.length) {
          const r2 = await ask(lease, {
            messages: [SYS, Q_TOOL, { role: 'assistant', content: r.content || '', toolCalls: calls }, ...calls.map((c) => ({ role: 'tool', name: c.name, callId: c.id, content: TOOL_RESULT }))],
            tools: TOOLS,
            sampling: { max_tokens: 1200, temperature: 0 },
          });
          row.tool.answer = short(r2.content, 160);
          row.tool.usedResult = /3\.15\.2/.test(r2.content);
          row.tool.secondCalls = r2.toolCalls.length;
        }
        console.log(` · 도구: ${row.tool.called ? '호출함 ' + JSON.stringify(row.tool.calls[0]) + ' → "' + (row.tool.answer || '') + '"' : '호출 안 함 → "' + row.tool.textInstead + '"'}`);
      } catch (e) {
        row.tool = { error: e.message };
        console.log(' · 도구 요청 오류: ' + e.message);
      }
      lease.release();
      row.logHints = server.logTail(600).filter((l) => /common_params_fit_impl:\s+- |projected to use|cannot meet|offloaded \d+|n_ctx_slot/.test(l)).map((l) => l.replace(/^[\d.:\s]+[A-Z]\s+/, '').slice(0, 220)).slice(0, 12);
      await server.unload(name);
      row.vramUnloaded = await vramSettled();
      console.log(` · 내린 뒤 VRAM ${row.vramUnloaded}MiB (올리기 전 ${row.vramBefore}MiB)`);
    } catch (e) {
      row.error = e.message;
      console.log(' · 오류: ' + e.message);
      row.logTail = server.logTail(30);
      try {
        await server.shutdown();
      } catch {}
    }
    rows.push(row);
    fs.writeFileSync(OUT, JSON.stringify(rows, null, 1));
  }
  await server.shutdown();
  return rows;
}

(async () => {
  if (MODE !== 'engine' || !OUT) {
    console.error('사용법: node scripts/dev/bench-gpu.js engine <결과.json> [모델 이름 일부…]');
    process.exit(2);
  }
  const rows = await runEngine();
  fs.writeFileSync(OUT, JSON.stringify(rows, null, 1));
  console.log('\n끝. 결과: ' + OUT);
})().catch((e) => {
  console.error('FAIL:', e);
  process.exit(1);
});

// 확인: engine/server.js + engine/chat.js 를 실제 엔진(CPU 빌드)과 작은 모델로. GPU 를 쓰지 않는다.
//   준비: SLUAGENT_HOME=<시험 폴더> SLUAGENT_ENGINE_VARIANT=cpu node scripts/dev/install-engine.js
//   실행: SLUAGENT_HOME=<시험 폴더> SLUAGENT_ENGINE_VARIANT=cpu node scripts/dev/test-engine.js <작은 모델.gguf>
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { spawn, execFileSync } = require('child_process');

if (!process.env.SLUAGENT_HOME) {
  console.error('SLUAGENT_HOME 을 시험 폴더로 지정하세요(실제 앱 데이터를 건드리지 않기 위해).');
  process.exit(2);
}
const store = require('../../src/main/engine/store');
const server = require('../../src/main/engine/server');
const chat = require('../../src/main/engine/chat');
const gguf = require('../../src/main/engine/gguf');
const paths = require('../../src/main/engine/paths');

const MODEL = process.argv[2];
const CHILD = process.argv.includes('--child');
const A = 'test/qwen3-a:0.6b';
const B = 'test/qwen3-b:0.6b';
const BROKEN = 'test/broken:1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const TOOLS = [{ type: 'function', function: { name: 'web_search', description: 'Search the web.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } } }];
const sys = { role: 'system', content: 'You are a helpful assistant. Answer briefly.' };

async function setup() {
  server.configure({ kvType: 'q8_0', extraArgs: ['-t', '4', '--prio', '-1'], idleMs: 0, vramBytes: 16 * 1024 ** 3, defaultCtx: 0 });
  for (const name of [A, B]) if (!(await store.has(name))) await store.add({ name, srcPath: MODEL, mode: 'hardlink', source: { kind: 'local' } });
}

async function ask(lease, body, signal) {
  let content = '';
  let thinking = '';
  const r = await chat.chat(lease, body, (c) => ((content += c.content), (thinking += c.thinking)), signal);
  return { content, thinking, ...r };
}

async function child() {
  await setup();
  const lease = await server.acquire(A, { numCtx: 2048 });
  console.log('PID ' + server.pids()[0]);
  lease.release();
  setInterval(() => {}, 1000); // 부모가 죽일 때까지 기다린다
}

async function main() {
  if (!MODEL || !fs.existsSync(MODEL)) throw new Error('작은 GGUF 모델 경로를 인자로 주세요.');
  await setup();
  const log = (...a) => console.log(' ·', ...a);
  const meta = (await store.get(A)).meta;

  // 1) 처음 올리기 + 평범한 대화
  const status = [];
  let lease = await server.acquire(A, { numCtx: 4096, onStatus: (t) => status.push(t) });
  assert.ok(lease.loadMs > 0 && status.some((t) => /올리는 중/.test(t)), '올리는 중 상태');
  const pid1 = server.pids()[0];
  let r = await ask(lease, { messages: [sys, { role: 'user', content: 'What is 17 + 25? Answer with the number.' }], thinkingToggle: meta.thinkingToggle });
  lease.release();
  assert.ok(r.content.includes('42') && r.stats.evalTokens > 0 && r.stats.tokensPerSec > 0, '대화 결과: ' + r.content.slice(0, 80));
  log(`올리기 ${lease.loadMs}ms, 답 "${r.content.trim().slice(0, 30)}", ${r.stats.tokensPerSec.toFixed(0)} tok/s, 도구 지원=${lease.toolsSupported}`);
  const row = server.loaded()[0];
  assert.ok(row && row.name === A && row.state === 'loaded' && row.contextLength === 4096 && row.size > 0);
  log(`메모리 보고: 전체 ${(row.size / 1048576).toFixed(0)}MiB, GPU ${(row.sizeVram / 1048576).toFixed(0)}MiB`);

  // 2) 다시 쓰기(올리는 시간 0), 생각 끄기·켜기
  lease = await server.acquire(A, { numCtx: 4096 });
  assert.strictEqual(lease.loadMs, 0);
  r = await ask(lease, { messages: [sys, { role: 'user', content: 'Say hello in Korean.' }], think: false, thinkingToggle: meta.thinkingToggle });
  assert.ok(!r.thinking && r.content.trim(), '생각 끄기');
  r = await ask(lease, { messages: [sys, { role: 'user', content: 'What is 3 * 7?' }], think: true, thinkingToggle: meta.thinkingToggle });
  assert.ok(r.thinking.length > 0, '생각 켜기');
  lease.release();
  log('생각 끄기/켜기 확인');

  // 3) 도구 호출 → 결과를 돌려준 뒤의 답
  lease = await server.acquire(A, { numCtx: 4096 });
  const q = { role: 'user', content: 'Use the web_search tool to find the latest stable Python version.' };
  r = await ask(lease, { messages: [sys, q], tools: TOOLS, think: false, thinkingToggle: meta.thinkingToggle });
  assert.ok(r.toolCalls.length >= 1 && r.toolCalls[0].name === 'web_search' && typeof r.toolCalls[0].args.query === 'string', '도구 호출: ' + JSON.stringify(r.toolCalls));
  const calls = r.toolCalls.map((c, i) => ({ id: 'call-' + i, name: c.name, args: c.args }));
  r = await ask(lease, {
    messages: [sys, q, { role: 'assistant', content: '', toolCalls: calls }, ...calls.map((c) => ({ role: 'tool', name: c.name, callId: c.id, content: '1. Python 3.15.2 released 26 October 2026 - https://www.python.org/downloads/' }))],
    tools: TOOLS,
    think: false,
    thinkingToggle: meta.thinkingToggle,
  });
  assert.ok(r.content.trim().length > 0, '도구 결과 뒤의 답');
  lease.release();
  log(`도구 호출 → 답 "${r.content.trim().replace(/\s+/g, ' ').slice(0, 60)}"`);

  // 4) 생성 중 중지 → 바로 다음 요청이 된다
  lease = await server.acquire(A, { numCtx: 4096 });
  const ctrl = new AbortController();
  let got = 0;
  const p = chat.chat(lease, { messages: [sys, { role: 'user', content: 'Write a very long story about a dragon, at least 2000 words.' }], think: false, thinkingToggle: true }, () => ++got === 10 && ctrl.abort(), ctrl.signal);
  await assert.rejects(() => p, (e) => e.name === 'AbortError');
  const t0 = Date.now();
  r = await ask(lease, { messages: [sys, { role: 'user', content: 'Say OK.' }], think: false, thinkingToggle: true });
  lease.release();
  assert.ok(r.content.trim() && Date.now() - t0 < 15000, '중지 뒤 다음 요청');
  log(`중지 뒤 다음 요청까지 ${Date.now() - t0}ms`);

  // 5) 컨텍스트 초과는 알아볼 수 있는 오류로
  lease = await server.acquire(A, { numCtx: 4096 });
  await assert.rejects(
    () => ask(lease, { messages: [sys, { role: 'user', content: 'The quick brown fox jumps over the lazy dog. '.repeat(900) }] }),
    (e) => e.code === 'context' && /컨텍스트 길이/.test(e.message)
  );
  lease.release();
  log('컨텍스트 초과 오류 확인');

  // 6) 컨텍스트: 더 작게 요구하면 그대로 쓰고, 더 크게 요구하면 다시 올린다
  lease = await server.acquire(A, { numCtx: 2048 });
  assert.strictEqual(server.pids()[0], pid1, '더 작은 컨텍스트 요구는 다시 올리지 않는다');
  lease.release();
  lease = await server.acquire(A, { numCtx: 8192 });
  const pid2 = server.pids()[0];
  assert.ok(pid2 !== pid1 && !alive(pid1) && server.loaded()[0].contextLength === 8192, '더 큰 컨텍스트는 다시 올린다');
  lease.release();
  log('컨텍스트 정책 확인 (4096 → 2048 유지 → 8192 다시 올림)');

  // 7) 다른 모델로 바꾸기
  lease = await server.acquire(B, { numCtx: 2048 });
  const pid3 = server.pids()[0];
  assert.ok(pid3 !== pid2 && !alive(pid2) && server.loaded()[0].name === B);
  lease.release();
  log('모델 바꾸기 확인 (앞 프로세스 종료)');

  // 8) 붙잡아 둔 모델은 다른 모델이 밀어내지 못한다(에이전트 실행 중)
  const releaseHold = server.hold(B);
  const waits = [];
  let swapped = false;
  const pending = server.acquire(A, { numCtx: 2048, onStatus: (t) => waits.push(t) }).then((l) => ((swapped = true), l));
  await sleep(1800);
  assert.ok(!swapped && server.pids()[0] === pid3 && waits.some((t) => /끝나기를 기다리는 중/.test(t)), '붙잡힌 동안은 바꾸지 않는다');
  // 붙잡은 쪽은 그동안 계속 쓸 수 있다
  const mine = await server.acquire(B, { numCtx: 2048 });
  mine.release();
  releaseHold();
  lease = await pending;
  assert.ok(server.loaded()[0].name === A && !alive(pid3));
  // 요청이 진행 중일 때도 마찬가지
  let swapped2 = false;
  const pending2 = server.acquire(B, { numCtx: 2048 }).then((l) => ((swapped2 = true), l));
  await sleep(1500);
  assert.ok(!swapped2 && server.loaded()[0].name === A, '요청이 끝나기 전에는 바꾸지 않는다');
  lease.release();
  (await pending2).release();
  assert.strictEqual(server.loaded()[0].name, B);
  log('붙잡기·진행 중 요청 보호 확인');

  // 9) 유휴 시 내리기
  server.configure({ idleMs: 1500 });
  lease = await server.acquire(B, { numCtx: 2048 });
  const pid4 = server.pids()[0];
  lease.release();
  assert.ok(server.loaded()[0].expiresAt, '내려갈 시각이 보고된다');
  await sleep(3200);
  assert.ok(!server.loaded().length && !alive(pid4), '유휴 시간 뒤 프로세스가 끝난다');
  server.configure({ idleMs: 0 });
  log('유휴 내리기 확인');

  // 10) 밖에서 프로세스가 죽어도 다음 요청에서 다시 올린다
  lease = await server.acquire(A, { numCtx: 2048 });
  const pid5 = server.pids()[0];
  lease.release();
  execFileSync('taskkill', ['/PID', String(pid5), '/F'], { stdio: 'ignore' });
  await sleep(800);
  assert.ok(!server.loaded().length);
  lease = await server.acquire(A, { numCtx: 2048 });
  r = await ask(lease, { messages: [sys, { role: 'user', content: 'Say OK.' }], think: false, thinkingToggle: true });
  lease.release();
  assert.ok(r.content.trim() && server.pids()[0] !== pid5);
  log('외부 종료 뒤 복구 확인');

  // 11) 손상된 모델 파일(머리말은 멀쩡하고 데이터가 잘림) → 알아볼 수 있는 오류
  const head = (await gguf.readHeader(MODEL)).headerBytes;
  const brokenSrc = path.join(paths.home(), 'broken-test.gguf');
  const fd = fs.openSync(MODEL, 'r');
  const buf = Buffer.alloc(head + 1024 * 1024);
  fs.readSync(fd, buf, 0, buf.length, 0);
  fs.closeSync(fd);
  fs.writeFileSync(brokenSrc, buf);
  await store.add({ name: BROKEN, srcPath: brokenSrc, mode: 'move', source: { kind: 'local' } });
  await assert.rejects(() => server.acquire(BROKEN, { numCtx: 2048 }), (e) => (log('손상 파일 오류: ' + e.message), /손상|올리지 못했습니다/.test(e.message)));
  assert.ok(!server.loaded().length);
  await store.remove(BROKEN);

  // 12) 종료 정리
  lease = await server.acquire(A, { numCtx: 2048 });
  const pid6 = server.pids()[0];
  lease.release();
  await server.shutdown();
  await sleep(300);
  assert.ok(!alive(pid6) && !server.pids().length, '종료 뒤 프로세스 없음');
  log('종료 정리 확인');

  // 13) 앱이 강제로 죽은 경우: 남은 엔진을 다음 실행에서 정리
  const kid = spawn(process.execPath, [__filename, MODEL, '--child'], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
  const orphanPid = await new Promise((resolve, reject) => {
    let out = '';
    kid.stdout.on('data', (d) => {
      out += d;
      const m = /PID (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    kid.on('exit', () => reject(new Error('child exited early: ' + out)));
  });
  execFileSync('taskkill', ['/PID', String(kid.pid), '/F'], { stdio: 'ignore' }); // 자식 트리는 건드리지 않고 "앱"만 죽인다
  await sleep(1500);
  const survived = alive(orphanPid);
  log(`앱이 강제 종료된 뒤 엔진 프로세스: ${survived ? '남아 있음 → 다음 실행의 정리가 필요' : '함께 종료됨'}`);
  const killed = await server.sweepOrphans();
  await sleep(500);
  assert.ok(!alive(orphanPid), '남은 엔진이 정리되어야 한다');
  assert.ok(survived ? killed.includes(orphanPid) : true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(paths.engineDir(), 'running.json'), 'utf8')), []);
  log('남은 프로세스 정리 확인');

  for (const name of [A, B]) await store.remove(name);
  console.log('OK: 엔진 13가지 확인');
}

(CHILD ? child() : main()).catch(async (e) => {
  console.error('FAIL:', e);
  try {
    await server.shutdown();
  } catch {}
  process.exit(1);
});

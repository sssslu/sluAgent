// 실험용: 엔진을 주어진 인자로 직접 띄워 모델이 올라가는지, 메모리를 어떻게 나누는지, 속도가 얼마인지 본다.
// GPU 를 쓴다(사용자에게 먼저 묻고 돌린다). 끝나면 띄운 프로세스를 PID 로 끝낸다.
//   node scripts/dev/try-load.js <llama-server.exe> <model.gguf> [엔진 인자…]
//   예: node scripts/dev/try-load.js %EXE% model.gguf -c 32768 -ngl auto --fit on -ctk q8_0 -ctv q8_0 -lv 4
const { spawn, execFileSync } = require('child_process');
const http = require('http');
const net = require('net');
const path = require('path');

const [EXE, MODEL, ...ARGS] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 로그에서 볼 줄: 맞춤 결과, 올린 레이어 수, 오류
const KEY = /common_params_fit_impl:\s+- |projected to use|cannot meet|successfully fit|offloaded \d+|offloading \d+|\sE\s|tensor overrides|context size (set|reduced)|n_ctx_slot/;
const vram = () => {
  try {
    return parseInt(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8', windowsHide: true }), 10);
  } catch {
    return -1;
  }
};
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const req = (port, method, p, body, timeout = 300000) =>
  new Promise((resolve) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    r.setTimeout(timeout, () => r.destroy());
    r.on('error', () => resolve({ status: 0, text: '' }));
    r.end(data);
  });

(async () => {
  const port = await freePort();
  const before = vram();
  const args = ['-m', path.basename(MODEL), '--host', '127.0.0.1', '--port', String(port), '--no-webui', '-np', '1', ...ARGS];
  console.log('> ' + args.join(' '));
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^LLAMA_/i.test(k)) env[k] = v;
  const proc = spawn(EXE, args, { cwd: path.dirname(MODEL), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  let partial = '';
  const onData = (d) => {
    partial += d.toString('utf8');
    const lines = partial.split(/\r?\n/);
    partial = lines.pop();
    log.push(...lines.filter(Boolean));
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  let closed = false;
  const done = new Promise((r) => proc.on('close', (code) => ((closed = true), r(code))));
  const t0 = Date.now();
  let ready = false;
  while (!closed && Date.now() - t0 < 300000) {
    if ((await req(port, 'GET', '/health', null, 2000)).status === 200) {
      ready = true;
      break;
    }
    await sleep(250);
  }
  const show = (re, n = 60) => {
    const hit = log.filter((l) => re.test(l)).map((l) => l.replace(/^[\d.]+\s+/, '').slice(0, 230));
    for (const l of hit.slice(0, n)) console.log('   ' + l);
  };
  if (!ready) {
    console.log(`결과: 올리지 못함 (종료 코드 ${await done}, ${((Date.now() - t0) / 1000).toFixed(1)}초)`);
    show(KEY, 30);
    console.log('--- 마지막 줄');
    for (const l of log.slice(-6)) console.log('   ' + l.slice(0, 230));
    return;
  }
  await sleep(1500);
  console.log(`결과: 준비됨 ${((Date.now() - t0) / 1000).toFixed(1)}초, VRAM ${before} → ${vram()} MiB, 로그 ${log.length}줄`);
  const linesAtReady = log.length;
  process.on('exit', () => console.log(`   대화 한 번에 늘어난 로그 ${log.length - linesAtReady}줄`));
  show(KEY, 30);
  const ev = await new Promise((resolve) => {
    let text = '';
    const r = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/models/sse' }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (d) => {
        text += d;
        if (text.includes('\n\n')) r.destroy();
      });
      res.on('close', () => resolve(text));
    });
    r.setTimeout(3000, () => r.destroy());
    r.on('error', () => resolve(text));
    r.end();
  });
  try {
    const line = ev.split(/\r?\n/).find((l) => l.startsWith('data:'));
    console.log('   memory: ' + JSON.stringify(JSON.parse(line.slice(5)).data.memory));
  } catch {
    console.log('   memory: (없음)');
  }
  const r = await req(port, 'POST', '/v1/chat/completions', { messages: [{ role: 'user', content: 'Explain how a hash table works, including collisions. Write about 200 words.' }], max_tokens: 200, temperature: 0 });
  try {
    const j = JSON.parse(r.text);
    const t = j.timings || {};
    console.log(`   속도: 생성 ${(t.predicted_per_second || 0).toFixed(1)} tok/s (${t.predicted_n} 토큰), 프롬프트 ${(t.prompt_per_second || 0).toFixed(0)} tok/s, VRAM ${vram()} MiB`);
  } catch {
    console.log('   대화 실패: HTTP ' + r.status + ' ' + r.text.slice(0, 200));
    for (const l of log.slice(-8)) console.log('   ' + l.slice(0, 230));
  }
  if (!closed) {
    try {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
  }
  await done;
  await sleep(1500);
  console.log(`   내린 뒤 VRAM ${vram()} MiB`);
})();

// 확인: 엔진 프로세스 관리(src/main/engine/server.js) — 올리기, 메모리 부족 때 컨텍스트 낮추기, 올리는 중에 내리기,
// 차례 기다리기와 중지, 엔진 바꾸기, 답하는 중에 엔진이 죽었을 때(engine/chat.js · index.js), 지난 실행이 남긴 프로세스 정리.
// 가짜 엔진(scripts/dev/fake-engine.js 를 node 로 띄움)으로 하므로 진짜 엔진 · 모델 · GPU 를 쓰지 않는다.
//   node scripts/dev/test-server.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const Module = require('module');
const { spawn, execFileSync } = require('child_process');

const MODE = ['--no-powershell', '--sweep'].includes(process.argv[2]) ? process.argv[2] : '';
const CHILD = !!MODE;
const tmp = CHILD ? process.argv[3] : path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'server-test-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, MODE === '--sweep' ? 'home3' : CHILD ? 'home2' : 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
process.env.SLUAGENT_ENGINE_EXE = process.execPath; // "엔진 실행 파일" = node. 가짜 엔진 스크립트는 preArgs 로 붙인다
process.env.SLUAGENT_FAKE_HW = path.join(tmp, 'hw.json');
if (!CHILD) fs.writeFileSync(process.env.SLUAGENT_FAKE_HW, JSON.stringify({ gpus: [{ name: 'Test GPU', vendor: 'nvidia', vramMB: 16384 }], ramMB: 32768, cpu: { name: 'Test CPU', cores: 8, threads: 16 } }));
for (const k of Object.keys(process.env)) if (/^(FAKE_|SLUAGENT_ENGINE_(PRE)?ARGS$)/.test(k)) delete process.env[k];
// 앱 설정(settings.js)이 찾는 electron: 여기서는 키를 암호화하지 않는다
const load = Module._load;
Module._load = (id, ...rest) => (id === 'electron' ? { safeStorage: { isEncryptionAvailable: () => false } } : load(id, ...rest));

if (MODE === '--no-powershell') {
  // PowerShell 이 없는(답하지 않는) 것처럼 꾸민다: 기록을 지우면 안 된다
  const real = require('../../src/main/sysbin');
  require.cache[require.resolve('../../src/main/sysbin')].exports = { ...real, POWERSHELL: path.join(tmp, 'no-such-powershell.exe') };
}
if (MODE === '--sweep') {
  // 보통의 한국어 Windows 처럼 PowerShell 이 코드 페이지 949 인 콘솔에서 뜨게 한다.
  // 앱이 띄우는 PowerShell 은 새 콘솔을 받고, 그 코드 페이지는 Windows 의 기본값이다(한국어 Windows 는 949).
  // 시험하는 PC 가 UTF-8 로 맞춰져 있으면(65001) 그 조건이 되지 않으므로, chcp 949 를 거쳐 띄우도록 바꿔 끼운다.
  const cp = require('child_process');
  const realExecFile = cp.execFile;
  const { POWERSHELL } = require('../../src/main/sysbin');
  const cmdExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  cp.execFile = (file, args, opts, cb) => {
    const i = file === POWERSHELL ? args.indexOf('-Command') : -1;
    if (i < 0) return realExecFile(file, args, opts, cb);
    const b64 = Buffer.from(args[i + 1], 'utf16le').toString('base64');
    return realExecFile(cmdExe, ['/d', '/s', '/c', `"chcp 949>nul & "${file}" ${args.slice(0, i).join(' ')} -EncodedCommand ${b64}"`], { ...opts, windowsVerbatimArguments: true }, cb);
  };
}
const paths = require('../../src/main/engine/paths');
const store = require('../../src/main/engine/store');
const runtime = require('../../src/main/engine/runtime');
const server = require('../../src/main/engine/server');

const pidFile = () => path.join(paths.ensure(paths.engineDir()), 'running.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (cond, what, ms = 8000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
    if (await cond()) return;
    await sleep(20);
  }
  throw new Error('기다리다 그만둠: ' + what);
};

if (MODE === '--no-powershell') {
  (async () => {
    fs.writeFileSync(pidFile(), JSON.stringify([{ pid: process.ppid, exe: 'C:\\somewhere\\llama-server.exe', startedAt: Date.now() }, { pid: 4, exe: 'C:\\old\\llama-server.exe', startedAt: Date.now() - 40 * 24 * 3600 * 1000 }]));
    const killed = await server.sweepOrphans();
    console.log(JSON.stringify({ killed, left: JSON.parse(fs.readFileSync(pidFile(), 'utf8')).map((p) => p.pid) }));
  })();
  return;
}

if (MODE === '--sweep') {
  // 사용자 폴더 이름이 한글인 PC: 실행 파일 경로에 한글이 들어간다
  (async () => {
    const korDir = path.join(tmp, '한글 사용자', 'engine');
    fs.mkdirSync(korDir, { recursive: true });
    const korExe = path.join(korDir, 'llama-server.exe');
    fs.copyFileSync(process.execPath, korExe);
    const idle = ['-e', 'setInterval(() => {}, 1000)'];
    const orphan = spawn(korExe, idle, { detached: true, stdio: 'ignore', windowsHide: true });
    const other = spawn(process.execPath, idle, { detached: true, stdio: 'ignore', windowsHide: true });
    orphan.unref();
    other.unref();
    const out = { orphan: orphan.pid, other: other.pid };
    try {
      await until(() => alive(orphan.pid) && alive(other.pid), '시험용 프로세스');
      const now = Date.now();
      fs.writeFileSync(
        pidFile(),
        JSON.stringify([
          { pid: orphan.pid, exe: korExe, startedAt: now }, // 남은 엔진: 끝내야 한다
          { pid: other.pid, exe: korExe, startedAt: now }, // 같은 번호를 다른 프로그램이 쓰는 중: 건드리지 않는다
          { pid: 4194000, exe: korExe, startedAt: now }, // 이미 끝난 것
          { pid: 'x', exe: korExe, startedAt: now }, // 깨진 기록
        ])
      );
      out.killed = await server.sweepOrphans();
      await until(() => !alive(orphan.pid), '남은 엔진이 끝남', 5000).catch(() => {});
      Object.assign(out, { orphanAlive: alive(orphan.pid), otherAlive: alive(other.pid), left: JSON.parse(fs.readFileSync(pidFile(), 'utf8')) });
    } catch (e) {
      out.error = String((e && e.stack) || e);
    }
    for (const pid of [orphan.pid, other.pid]) {
      try {
        process.kill(pid);
      } catch {}
    }
    console.log(JSON.stringify(out));
  })();
  return;
}

let n = 0;
const ok = (what) => console.log(`  ✓ ${what}`) || n++;
const A = 'test/model-a:1';
const B = 'test/model-b:1';
const starts = path.join(tmp, 'starts.txt');
const startsOf = () => (fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').trim().split('\n').filter(Boolean) : []).map((l) => l.split(' ')).map(([pid, , ctx]) => ({ pid: Number(pid), ctx: Number(ctx) }));
const extra = new Set(); // 시험이 따로 띄운 프로세스(끝에 PID 로 정리한다)

// extra: 기록에 더 적을 것. 그림을 읽는 파일의 크기(vision)를 주면 그 파일도 놓는다
function addModel(name, { meta, vision, ...extra } = {}) {
  const dir = store.dirOf(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, store.MODEL_FILE), 'not a real model');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name, size: 1000, sha256: '', link: 'copy', source: { kind: 'local' }, addedAt: Date.now(), meta: { contextLength: 131072, kvElemsPerToken: 1000, capabilities: ['completion'], ...meta }, ...(vision ? { vision: { size: vision, sha256: 'x' } } : {}), ...extra }));
  if (vision) fs.writeFileSync(path.join(dir, 'mmproj.gguf'), 'not a real file');
  store.invalidate();
}

process.exitCode = 1; // 풀리지 않은 약속이 있으면 node 는 조용히 끝난다: 그것도 실패로 친다
(async () => {
  addModel(A);
  addModel(B);
  runtime._test.setProbe(async () => []); // 장치를 물으려고 node 를 한 번 더 띄우지 않게
  process.env.FAKE_STARTS = starts;
  server.configure({ kvType: 'q8_0', defaultCtx: 0, idleMs: 0, vramBytes: 16 * 1024 ** 3, ramBytes: 32 * 1024 ** 3, preArgs: [path.join(__dirname, 'fake-engine.js')] });

  console.log('올리기');
  let lease = await server.acquire(A);
  const pid1 = server.pids()[0];
  assert.ok(lease.ctx === 32768 && lease.loadMs > 0 && lease.toolsSupported === true && alive(pid1), JSON.stringify(lease));
  assert.deepStrictEqual([server.loaded()[0].state, server.loaded()[0].busy, server.inUse()], ['loaded', true, true]);
  lease.release();
  assert.strictEqual(server.inUse(), false);
  lease = await server.acquire(A);
  assert.ok(lease.loadMs === 0 && server.pids()[0] === pid1, '이미 올라가 있으면 그대로 쓴다');
  lease.release();
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(pidFile(), 'utf8')).map((p) => p.pid), [pid1]);
  await server.unload(A);
  await until(() => !alive(pid1), '내린 프로세스가 끝남');
  assert.deepStrictEqual([server.loaded(), JSON.parse(fs.readFileSync(pidFile(), 'utf8'))], [[], []]);
  ok('올리고, 다시 쓰고, 내린다(프로세스와 기록이 함께 사라진다)');

  // 되돌아갈 자리(-ctxcp)는 RAM 에 맞춘다: 섞어 쓰는 27B 모델은 하나가 150MB 라, 엔진 기본값(32개)이면 4.7GB 까지 늘어난다
  const kept = [];
  for (const gb of [16, 32, 64]) {
    server.configure({ ramBytes: gb * 1024 ** 3 });
    (await server.acquire(A)).release();
    kept.push((/-ctxcp (\d+)/.exec(fs.readFileSync(path.join(paths.logsDir(), 'server-last.log'), 'utf8')) || [])[1]);
    await server.unload(A);
  }
  server.configure({ ramBytes: 32 * 1024 ** 3 });
  assert.deepStrictEqual(kept, ['8', '16', undefined]);
  ok('RAM 이 적은 PC 에서는 되돌아갈 자리를 덜 떠 두게 한다');

  // 끝내기: 바로 끝내고, 그것이 안 되면 taskkill 로
  const { ChildProcess } = require('child_process');
  const kill = ChildProcess.prototype.kill;
  (await server.acquire(A)).release();
  const pidK = server.pids()[0];
  ChildProcess.prototype.kill = function (sig) {
    this._handle.kill = () => -4048; // EPERM
    try {
      return kill.call(this, sig);
    } finally {
      delete this._handle.kill;
    }
  };
  await server.unload(A);
  ChildProcess.prototype.kill = kill;
  assert.ok(!alive(pidK));
  ok('엔진을 바로 끝내지 못하면 taskkill 로 끝낸다');

  // 12GB 카드에서 글만이면 16K, 그림을 읽는 파일까지 올리면 8K 로 잡히는 모델(Gemma 3 12B Q4_K_M 의 크기)
  const P = 'test/sees:1';
  addModel(P, { size: 7.3e9, vision: 854e6, meta: { kvElemsPerToken: 170000 } });
  server.configure({ vramBytes: 12 * 1024 ** 3 });
  fs.rmSync(starts, { force: true });
  const got = [];
  for (const vision of [false, true, false, true, false]) {
    const l = await server.acquire(P, { vision });
    got.push([l.ctx, !!l.short]);
    l.release();
  }
  assert.deepStrictEqual(got, [[16384, false], [8192, false], [8192, true], [8192, false], [8192, true]]);
  assert.strictEqual(startsOf().length, 2, '글과 그림을 오갈 때마다 다시 올리지 않는다');
  // 생각하는 모델은 자리에 맞춰 생각을 줄인다: 짧은 것을 빌려주지 않고 제 길이로 올린다
  (await server.acquire(P, { vision: true })).release();
  lease = await server.acquire(P, { roomy: true });
  assert.deepStrictEqual([lease.ctx, !!lease.short], [16384, false]);
  lease.release();
  await server.unload(P);
  server.configure({ vramBytes: 16 * 1024 ** 3 });
  ok('그림이 든 대화와 글뿐인 대화를 오가도 모델을 다시 올리지 않는다');

  console.log('메모리가 모자랄 때');
  process.env.FAKE_OOM_ABOVE = '20000';
  fs.rmSync(starts, { force: true });
  const told = [];
  lease = await server.acquire(A, { onStatus: (t) => told.push(t) });
  assert.strictEqual(lease.ctx, 16384, '낮춰서 올라가야 한다');
  assert.deepStrictEqual(startsOf().map((s) => s.ctx), [32768, 32768, 16384], '32K → 여유를 더 두고 32K → 16K');
  assert.ok(told.some((t) => /16K 로 낮춰/.test(t)), told.join(' | '));
  const pid2 = server.pids()[0];
  lease.release();
  // 같은 요청이 다시 오면 그대로 쓴다. 예전에는 메시지를 보낼 때마다 내리고 32K 부터 다시 올렸다
  for (let i = 0; i < 3; i++) {
    lease = await server.acquire(A);
    assert.ok(lease.loadMs === 0 && lease.ctx === 16384 && server.pids()[0] === pid2, `${i + 1}번째 요청에서 다시 올렸다`);
    lease.release();
  }
  assert.strictEqual(startsOf().length, 3, '엔진을 다시 띄우지 않았어야 한다');
  ok('컨텍스트를 낮춰 올린 모델을 다음 메시지에서 다시 올리지 않는다');

  // 대화에서 길이를 직접 고르면 그 길이로 다시 올려 보고, 안 되면 낮추지 않고 알린다
  await assert.rejects(() => server.acquire(A, { numCtx: 32768 }), /메모리가 부족/);
  assert.deepStrictEqual(server.loaded(), []);
  lease = await server.acquire(A, { numCtx: 8192 });
  assert.strictEqual(lease.ctx, 8192);
  lease.release();
  // 엔진이 넘겨준 것보다 짧게 잡았을 때도 다시 올리지 않는다
  await server.unload(A);
  delete process.env.FAKE_OOM_ABOVE;
  process.env.FAKE_CTX = '12000';
  lease = await server.acquire(A, { numCtx: 16384 });
  const pid3 = server.pids()[0];
  assert.strictEqual(lease.ctx, 12000);
  lease.release();
  lease = await server.acquire(A, { numCtx: 16384 });
  assert.ok(lease.loadMs === 0 && server.pids()[0] === pid3);
  lease.release();
  delete process.env.FAKE_CTX;
  await server.unload(A);
  ok('직접 고른 길이는 낮추지 않고 오류로 알리고, 엔진이 스스로 짧게 잡은 경우도 다시 올리지 않는다');

  // PC 의 메모리가 바닥나면 Windows 가 엔진을 로그 한 줄 없이 끝낸다. 예전에는 "모델을 올리지 못했습니다: " 로 끝나 까닭을 알 수 없었다
  for (const code of [0xc000012d, 0xc0000017 | 0]) assert.deepStrictEqual([server.explainExit([], code).ram, /RAM.*바닥나/.test(server.explainExit([], code).message)], [true, true]);
  assert.match(server.explainExit([], 1).message, /까닭을 남기지 않고 끝났습니다 \(코드 1\)/);
  assert.match(server.explainExit([], 0xc0000005).message, /코드 0xc0000005/);
  assert.match(server.explainExit(['0.1 E something error here'], 1).message, /something error here/);
  // 그래픽카드 탓이 아니므로, 카드에 여유를 더 두고(그만큼 RAM 을 더 쓴다) 다시 올리지 않는다
  process.env.FAKE_DIE = '0xC000012D';
  fs.rmSync(starts, { force: true });
  await assert.rejects(() => server.acquire(A, { numCtx: 16384 }), /RAM.*바닥나/);
  assert.strictEqual(startsOf().length, 1);
  delete process.env.FAKE_DIE;
  ok('로그 없이 끝난 엔진: 메모리가 바닥난 것이면 그렇게, 아니면 코드를 알린다');

  console.log('올리는 중에');
  process.env.FAKE_LOAD_MS = '9000'; // 다 올라가기 전에 끝나는지 본다: 바쁜 PC 에서도 넉넉하게
  let p = server.acquire(A).then(
    (l) => ({ lease: l }),
    (e) => ({ error: e })
  );
  await until(() => server.loaded()[0] && server.loaded()[0].state === 'loading', '올리는 중 상태');
  const pid4 = server.pids()[0];
  assert.strictEqual(server.inUse(), true);
  let t0 = Date.now();
  await server.unload(A);
  let r = await p;
  assert.ok(r.error && r.error.kind === 'unloaded' && r.error.message === '모델을 올리는 중에 내렸습니다.', '오류: ' + (r.error && r.error.message));
  assert.ok(Date.now() - t0 < 7000 && !alive(pid4) && !server.loaded().length && !server.inUse());
  ok('올리는 중에 내리면 "올리는 중에 내렸습니다" 로 끝난다(가짜 실패 안내가 아니라)');
  process.env.FAKE_LOAD_MS = '2500';

  // A 를 올리는 동안 B 요청이 줄을 선다. B 를 중지하면 바로 끝나고, 그 뒤에 선 요청은 A 가 끝난 다음에 차례가 온다
  const order = [];
  const pA = server.acquire(A).then((l) => (order.push('A'), l));
  await until(() => server.loaded()[0] && server.loaded()[0].state === 'loading', '올리는 중 상태');
  process.env.FAKE_LOAD_MS = '300'; // 오래 걸려야 하는 것은 A 뿐이다. 빨리 올라가야, 차례를 어기고 올린 것도 아래에서 바로 드러난다
  const ctrl = new AbortController();
  const waitMsgs = [];
  const pB = server.acquire(B, { signal: ctrl.signal, onStatus: (t) => waitMsgs.push(t) }).then(
    () => order.push('B'),
    (e) => order.push('B:' + e.name)
  );
  const pC = server.acquire(B).then((l) => (order.push('C'), l));
  await sleep(200);
  t0 = Date.now();
  ctrl.abort();
  await pB;
  assert.ok(Date.now() - t0 < 300, `중지가 ${Date.now() - t0}ms 걸렸다`);
  assert.deepStrictEqual(order, ['B:AbortError'], '중지한 요청만 끝나고, 나머지는 아직 기다려야 한다');
  assert.ok(/기다립니다/.test(waitMsgs.join('')), waitMsgs.join(' | '));
  assert.deepStrictEqual([server.loaded()[0].name, server.loaded()[0].state], [A, 'loading']);
  const leaseA = await pA;
  const pidA = server.pids()[0];
  await sleep(300);
  assert.deepStrictEqual(order, ['B:AbortError', 'A'], '앞의 응답이 끝나기 전에는 모델을 바꾸지 않는다');
  leaseA.release();
  const leaseC = await pC;
  assert.deepStrictEqual(order, ['B:AbortError', 'A', 'C']);
  assert.ok(leaseC.name === B && !alive(pidA) && server.pids().length === 1 && alive(server.pids()[0]));
  leaseC.release();
  ok('차례를 기다리는 요청은 중지하면 바로 끝나고, 뒤에 선 요청의 순서는 그대로다');

  // A 가 답하는 동안 B 에게 묻고, 이어서 A 에게 더 긴 컨텍스트로 묻는다. 예전에는 B 는 A 를 붙잡은 것이 풀리기를,
  // A 의 둘째 요청은 B 의 차례가 끝나기를 기다려서 둘 다 영영 멈췄다
  await server.unload(B);
  const hold1 = server.hold(A);
  const first = await server.acquire(A, { numCtx: 8192, held: true });
  const seq = [];
  const chat2 = (async () => {
    const h = server.hold(B);
    const l = await server.acquire(B, { held: true });
    seq.push('B');
    await sleep(200);
    l.release();
    h();
  })();
  await sleep(50);
  const chat3 = (async () => {
    const h = server.hold(A);
    const l = await server.acquire(A, { numCtx: 16384, held: true });
    seq.push('A2:' + l.ctx);
    l.release();
    h();
  })();
  await sleep(300);
  assert.deepStrictEqual(seq, [], '첫 응답이 끝나기 전에는 아무도 모델을 바꾸지 않는다');
  first.release();
  await sleep(300);
  assert.deepStrictEqual(seq, [], '첫 대화가 아직 붙잡고 있으면(도구를 쓰는 중) 기다린다');
  hold1();
  await Promise.race([Promise.all([chat2, chat3]), sleep(20000).then(() => assert.fail('두 대화가 서로를 기다리며 멈췄다'))]);
  assert.deepStrictEqual(seq, ['B', 'A2:16384']);
  assert.strictEqual(server.inUse(), false);
  ok('두 모델의 대화가 서로를 기다리며 멈추지 않는다');

  console.log('엔진 바꾸기');
  process.env.FAKE_LOAD_MS = '300';
  lease = await server.acquire(B);
  await assert.rejects(() => server.exclusive(async () => {}), { code: 'busy' });
  lease.release();
  const release = server.hold(B);
  assert.strictEqual(server.inUse(), true, '에이전트 실행이 붙잡고 있는 동안은 쓰는 중이다');
  await assert.rejects(() => server.exclusive(async () => {}), { code: 'busy' });
  release();
  assert.strictEqual(server.inUse(), false);
  const pidB = server.pids()[0];
  let during = null;
  let late = null;
  await server.exclusive(async () => {
    assert.ok(!alive(pidB) && !server.loaded().length, '바꾸기 전에 올라가 있던 모델을 내린다');
    late = server.acquire(A); // 바꾸는 동안 시작한 대화
    await sleep(600);
    during = server.loaded().length;
  });
  assert.strictEqual(during, 0, '바꾸는 동안에는 새로 올리지 않는다');
  lease = await late;
  assert.ok(lease.name === A && alive(server.pids()[0]));
  lease.release();
  ok('엔진을 바꾸는 동안에는 모델을 새로 올리지 않고, 쓰는 중이면 바꾸지 않는다');

  const pidLast = server.pids()[0];
  await server.shutdown();
  assert.ok(!alive(pidLast) && !server.loaded().length && !server.pids().length);
  lease = await server.acquire(A);
  lease.release();
  await server.shutdown();
  ok('종료 정리 뒤에 프로세스가 남지 않는다');

  console.log('답하는 중에 엔진이 죽으면');
  // 가짜 엔진에 "죽는 방법"을 더한다: 유언(last) 파일이 생기면 그 내용을 로그에 찍고 끝난다('~' 로 시작하면 찍기만 한다)
  const last = path.join(tmp, 'last-words.txt');
  const dying = path.join(tmp, 'dying-engine.js');
  fs.writeFileSync(
    dying,
    `const fs = require('fs');
const t = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(last)})) return;
  clearInterval(t);
  const words = fs.readFileSync(${JSON.stringify(last)}, 'utf8');
  console.error(words);
  if (!words.startsWith('~')) process.exit(1);
}, 20);
require(${JSON.stringify(path.join(__dirname, 'fake-engine.js'))});`
  );
  const leave = (words) => {
    fs.writeFileSync(last + '.tmp', words);
    fs.renameSync(last + '.tmp', last);
  };
  const engine = require('../../src/main/engine');
  await engine.init();
  server.configure({ idleMs: 0, preArgs: [dying] });
  const hears = (re) => engine.logTail(5).some((l) => re.test(l));
  // 물어보고, 답이 나오기 시작하면 end 를 한다 → [오류 글(없으면 ''), 받은 답]
  const talk = async (end) => {
    fs.rmSync(last, { force: true });
    process.env.FAKE_CHAT_MS = end ? '4000' : '10'; // 죽을 때까지 답이 끝나지 않게
    let text = '';
    const chat = engine.chat({ model: A, messages: [{ role: 'user', content: '안녕' }] }, { onChunk: (c) => (text += c.content) }).then(() => '', (e) => e.message);
    if (end) {
      await Promise.race([until(() => text, '답이 나오기 시작함', 60000), chat]);
      await end();
    }
    return [await chat, text];
  };
  const OOM = 'ggml_backend_cuda_buffer_type_alloc_buffer: allocating 512.00 MiB on device 0: cudaMalloc failed: out of memory';
  let [why, text] = await talk(() => leave(OOM));
  assert.strictEqual(text, '그림 0장', '답이 나오던 중이어야 한다');
  assert.match(why, /답하는 중에 멈췄습니다: 그래픽카드 메모리가 모자랍니다/);
  assert.ok(hears(/out of memory/), '끝난 엔진의 로그를 볼 수 없다: ' + engine.logTail(5).join(' | '));
  assert.deepStrictEqual([server.loaded(), server.inUse()], [[], false]);
  ok('로그에서 까닭(메모리)을 찾아 알리고, 끝난 뒤에도 마지막 로그를 볼 수 있다');

  [why] = await talk(() => leave('GGML_ASSERT(n_past >= 0) failed'));
  assert.strictEqual(why, '엔진이 답하는 중에 멈췄습니다. 다시 보내면 모델을 새로 올립니다.');
  assert.deepStrictEqual(await talk(), ['', '그림 0장과 글 2자를 받았습니다.'], '다시 보내면 새로 올려 답한다');
  ok('메모리 때문이 아니면 그렇게 말하지 않고, 다시 보내면 된다');

  // 앱이 스스로 끝낸 엔진(끄는 중 · 업데이트)이면 멈춘 까닭을 지어내지 않는다. 로그에 메모리 이야기가 남아 있어도 그렇다
  await server.unload(A);
  [why] = await talk(async () => {
    leave('~ ' + OOM);
    await until(() => hears(/out of memory/), '로그 한 줄', 60000);
    await engine.shutdown();
  });
  assert.ok(why && !/모자랍니다|다시 보내면/.test(why), why);
  ok('앱이 끝낸 엔진은 죽은 것으로 치지 않는다');

  console.log('지난 실행이 남긴 엔진');
  // 콘솔 코드 페이지가 949 인 조건에서 돌린다(위의 --sweep 준비 참고).
  // 예전에는 PowerShell 이 내놓은 경로를 UTF-8 로 읽어서, 949 로 나온 한글 경로가 깨졌고 남은 엔진을 끝내지 못했다.
  const sweepOut = execFileSync(process.execPath, [__filename, '--sweep', tmp], { encoding: 'utf8', timeout: 90000 });
  const sw = JSON.parse(sweepOut.trim().split('\n').pop());
  assert.ok(!sw.error, sw.error);
  assert.deepStrictEqual(sw.killed, [sw.orphan], '끝낸 것: ' + JSON.stringify(sw));
  assert.ok(!sw.orphanAlive, '남은 엔진이 그대로 있다');
  assert.ok(sw.otherAlive, '다른 프로그램을 끝냈다');
  assert.deepStrictEqual(sw.left, []);
  ok('경로에 한글이 있어도(콘솔 코드 페이지 949) 남은 엔진을 끝내고, 번호만 같은 다른 프로그램은 건드리지 않는다');

  // PowerShell 이 답하지 않으면 아무것도 단정하지 않고 기록을 남긴다(너무 오래된 기록만 버린다)
  const out = execFileSync(process.execPath, [__filename, '--no-powershell', tmp], { encoding: 'utf8', timeout: 60000 });
  const child = JSON.parse(out.trim().split('\n').pop());
  assert.deepStrictEqual(child, { killed: [], left: [process.pid] }, out);
  ok('확인하지 못한 기록은 남겨 두고 다음에 다시 본다');

  console.log(`\n${n}개 통과`);
  process.exitCode = 0;
})()
  .catch((e) => {
    console.error('\n실패:', (e && e.stack) || e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await server.shutdown().catch(() => {});
    for (const pid of extra) {
      try {
        process.kill(pid);
      } catch {}
    }
    await sleep(300);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    process.exit(); // 끝난 엔진을 기다리던 타이머(5초)까지 기다리지 않는다
  });

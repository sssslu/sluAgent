// 확인: 엔진 프로세스 관리(src/main/engine/server.js) — 올리기, 메모리 부족 때 컨텍스트 낮추기, 올리는 중에 내리기,
// 차례 기다리기와 중지, 엔진 바꾸기, 지난 실행이 남긴 프로세스 정리.
// 가짜 엔진(scripts/dev/fake-engine.js 를 node 로 띄움)으로 하므로 진짜 엔진 · 모델 · GPU 를 쓰지 않는다.
//   node scripts/dev/test-server.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn, execFileSync } = require('child_process');

const MODE = ['--no-powershell', '--sweep'].includes(process.argv[2]) ? process.argv[2] : '';
const CHILD = !!MODE;
const tmp = CHILD ? process.argv[3] : path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'server-test-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, MODE === '--sweep' ? 'home3' : CHILD ? 'home2' : 'home');
process.env.SLUAGENT_ENGINE_EXE = process.execPath; // "엔진 실행 파일" = node. 가짜 엔진 스크립트는 preArgs 로 붙인다
process.env.SLUAGENT_FAKE_HW = path.join(tmp, 'hw.json');
if (!CHILD) fs.writeFileSync(process.env.SLUAGENT_FAKE_HW, JSON.stringify({ gpus: [{ name: 'Test GPU', vendor: 'nvidia', vramMB: 16384 }], ramMB: 32768, cpu: { name: 'Test CPU', cores: 8, threads: 16 } }));
for (const k of Object.keys(process.env)) if (/^FAKE_(LOAD_MS|OOM_ABOVE|CTX|STARTS)$/.test(k)) delete process.env[k];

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

function addModel(name) {
  const dir = store.dirOf(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, store.MODEL_FILE), 'not a real model');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name, size: 1000, sha256: '', link: 'copy', source: { kind: 'local' }, addedAt: Date.now(), meta: { contextLength: 131072, kvElemsPerToken: 1000, capabilities: ['completion'] } }));
  store.invalidate();
}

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
  });

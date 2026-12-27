// 확인: 리소스 모니터(src/main/monitor.js) — 엔진이 떠 있을 때만 PowerShell 을 돌리고 없어지면 끝내는지, 잰 값의 계산,
// 감시하던 프로그램이 저절로 끝났을 때, 창을 닫았을 때.
// 아무것도 띄우지 않는다: 프로그램 띄우기(spawn) · 엔진 · Electron 을 가짜로 바꿔 끼우고, 시간도 시험이 직접 넘긴다.
//   node scripts/dev/test-monitor.js
const os = require('os');
const path = require('path');
const assert = require('assert');
const Module = require('module');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

process.env.SLUAGENT_HOME = path.join(os.tmpdir(), 'sluagent-monitor-test'); // 쓰는 것은 없지만, 실제 앱 폴더를 보지 않게
process.env.OLLAMA_MODELS = path.join(process.env.SLUAGENT_HOME, 'none');
delete process.env.SLUAGENT_GPU_COUNTERS;

// ---------- 가짜들 ----------
const started = []; // 지금까지 띄운 프로그램(띄운 셈 친 것)
let refused = -1; // 0 이상이면 띄우는 그 자리에서 거절하고, 몇 번인지 센다(프로그램을 막아 둔 PC)
function spawn(file, args) {
  if (refused >= 0) {
    refused++;
    throw Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
  }
  const p = Object.assign(new EventEmitter(), { exe: path.basename(file), args, stdout: new PassThrough(), up: true });
  p.end = () => {
    if (!p.up) return;
    p.up = false;
    setImmediate(() => p.emit('exit', 1));
  };
  p.kill = p.end;
  started.push(p);
  return p;
}
let pids = []; // 엔진이 띄운 프로세스
let accel = null; // 모델을 올리는 그래픽카드
const engine = { procFilter: () => ({ names: ['llama-server*', 'sd-server', "나쁜'; 이름"], pids: () => pids }), loaded: async () => [], hw: async () => ({ accel }) };
const app = { getAppMetrics: () => [{ cpu: { percentCPUUsage: 0 }, memory: { workingSetSize: 1000 } }] };
const fakes = {
  electron: { app },
  './engine': engine,
  './sysbin': { POWERSHELL: 'C:\\fake\\powershell.exe', findExe: (name) => 'C:\\fake\\' + name },
  child_process: { ...require('child_process'), spawn },
};
const load = Module._load;
Module._load = (id, ...rest) => fakes[id] || load(id, ...rest);

// 시계: 2초마다 재는 것을 기다리지 않게 시험이 시간을 넘긴다
let now = 1e12;
let lastId = 0;
const timers = new Map();
const add = (fn, ms, every) => (timers.set(++lastId, { fn, at: now + ms, every }), lastId);
Date.now = () => now;
global.setTimeout = (fn, ms) => add(fn, ms, 0);
global.setInterval = (fn, ms) => add(fn, ms, ms);
global.clearTimeout = global.clearInterval = (id) => timers.delete(id);
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};
async function pass(sec) {
  const end = now + sec * 1000;
  for (;;) {
    const [id, t] = [...timers].filter((x) => x[1].at <= end).sort((a, b) => a[1].at - b[1].at)[0] || [];
    if (!t) break;
    now = t.at;
    if (t.every) t.at += t.every;
    else timers.delete(id);
    t.fn();
    await settle();
  }
  now = end;
}

const monitor = require('../../src/main/monitor');
const loops = () => started.filter((p) => p.up && p.exe === 'powershell.exe' && /Get-Process/.test(p.args.join(' '))); // 돌고 있는 엔진 감시
const smis = () => started.filter((p) => p.up && p.exe === 'nvidia-smi.exe');
const say = async (p, line) => (p.stdout.write(line + '\r\n'), settle());
let last = null; // 화면이 마지막으로 받은 값
const watch = (d) => (last = d);
const NONE = { cpu: 0, mem: 0, count: 0, procs: [] };
let n = 0;
const ok = async (name, fn) => {
  await fn();
  n++;
  console.log('  ✓ ' + name);
};

process.exitCode = 1; // 풀리지 않은 약속이 있으면 node 는 조용히 끝난다: 그것도 실패로 친다
(async () => {
  console.log('엔진 감시(PowerShell)');
  await ok('엔진이 떠 있지 않으면 PowerShell 을 띄우지 않는다. 앱이 쓰는 양은 그래도 알려 준다', async () => {
    monitor.subscribe(watch);
    await pass(20);
    assert.deepStrictEqual(started.map((p) => p.exe), [], '잴 것이 없는데 띄웠다');
    assert.deepStrictEqual([last.engine, last.app.mem], [NONE, 1000 * 1024]);
  });
  await ok('엔진이 뜨면 하나만 돌리고, 엔진이 없어지면 끝낸다. 다시 뜨면 다시 돌린다', async () => {
    pids = [111];
    await pass(2);
    assert.strictEqual(loops().length, 1);
    const first = loops()[0];
    assert.match(first.args.join(' '), /Get-Process -Name 'llama-server\*','sd-server' \|/, '이상한 이름은 명령에 넣지 않는다');
    await pass(20);
    assert.deepStrictEqual([loops().length, started.length], [1, 1], '여러 개를 띄웠다');
    pids = [];
    await pass(2);
    assert.deepStrictEqual([loops().length, first.up, last.engine], [0, false, NONE]);
    pids = [222];
    await pass(2);
    assert.deepStrictEqual([loops().length, started.length], [1, 2], '앱이 끝낸 것이므로 쉬지 않고 바로 띄운다');
  });
  await ok('엔진이 띄운 프로세스만 센다(이름이 같은 남의 것은 뺀다). CPU 는 두 번 잰 차이로', async () => {
    pids = [222];
    const [p] = loops();
    await say(p, '@@222|llama-server|10000|500;999|llama-server|70000|900');
    await pass(2);
    assert.deepStrictEqual([last.engine.count, last.engine.mem, last.engine.cpu], [1, 500, 0]);
    await say(p, '@@222|llama-server|12000|600;999|llama-server|90000|900'); // 2초 동안 CPU 를 2초 썼다 = 코어 하나
    await pass(2);
    assert.deepStrictEqual([last.engine.mem, last.engine.procs[0].pid], [600, 222]);
    assert.ok(Math.abs(last.engine.cpu - 100 / os.cpus().length) < 0.01, String(last.engine.cpu));
  });
  await ok('PowerShell 이 저절로 끝나면(막아 둔 PC) 옛 값을 계속 보이지 않고, 30초 쉬었다가 다시 띄운다', async () => {
    const before = started.length;
    loops()[0].end();
    await settle();
    await pass(2);
    assert.deepStrictEqual(last.engine, NONE, '끝난 뒤에도 마지막 값을 내보낸다');
    await pass(24);
    assert.strictEqual(started.length, before, '쉬지 않고 다시 띄웠다');
    await pass(6);
    assert.deepStrictEqual([loops().length, started.length], [1, before + 1]);
  });
  await ok('PowerShell 을 아예 띄우지 못하는 PC 에서도 2초마다 다시 해 보지 않는다', async () => {
    refused = 0;
    loops()[0].end();
    await settle();
    await pass(95);
    assert.ok(refused >= 2 && refused <= 4, `95초 동안 ${refused}번 해 보았다`);
    refused = -1;
    await pass(30);
    assert.strictEqual(loops().length, 1, '막은 것이 풀리면 다시 돈다');
  });
  await ok('창을 닫으면 끝낸다. 켜자마자 닫아도 뒤늦게 띄우지 않는다', async () => {
    monitor.unsubscribe(watch);
    assert.deepStrictEqual([loops().length, timers.size], [0, 0]);
    monitor.subscribe(watch);
    monitor.unsubscribe(watch);
    const before = started.length;
    await pass(5);
    assert.deepStrictEqual([loops().length, started.length], [0, before], '끌 사람이 없는 감시가 남는다');
  });

  console.log('그래픽카드 감시(nvidia-smi)');
  await ok('카드가 두 장이면 합쳐서 보이고, 저절로 끝나면 값을 비웠다가 30초 뒤에 다시 띄운다', async () => {
    accel = { name: 'Test GPU', vendor: 'nvidia', vramBytes: 48 * 1024 ** 3 };
    pids = [];
    monitor.refreshHardware();
    monitor.subscribe(watch);
    await settle();
    assert.strictEqual(smis().length, 1);
    await say(smis()[0], '0, 10, 1000, 24576, 50, 100\r\n1, 90, 2000, 24576, 60, 200');
    await pass(2);
    assert.deepStrictEqual(last.gpu, { util: 90, memUsedMB: 3000, memTotalMB: 49152, temp: 60, powerW: 300 });
    smis()[0].end();
    await settle();
    await pass(2);
    assert.deepStrictEqual([last.gpu, smis().length], [null, 0], '끝난 뒤에도 마지막 값을 내보낸다');
    await pass(30);
    assert.strictEqual(smis().length, 1, '다시 띄우지 않는다');
    monitor.dispose();
    await pass(40);
    assert.deepStrictEqual([smis().length, loops().length], [0, 0]);
  });

  await ok('감시가 자꾸 저절로 끝나는 PC 에서 리소스 표시를 여러 번 여닫아도, 다시 띄우기는 30초에 한 번이다', async () => {
    for (const vendor of ['nvidia', 'amd']) {
      accel = { name: 'Test GPU', vendor, vramBytes: 24 * 1024 ** 3 };
      monitor.refreshHardware();
      const dying = () => started.filter((p) => p.up && !/Get-Process/.test(p.args.join(' '))).forEach((p) => p.end());
      const before = started.length;
      for (let i = 0; i < 5; i++) {
        monitor.subscribe(watch);
        await settle();
        dying();
        await pass(3);
        monitor.unsubscribe(watch);
        await pass(1);
      }
      monitor.subscribe(watch);
      const opened = started.length;
      for (let s = 0; s < 300; s += 2) {
        await pass(2);
        dying();
        await settle();
      }
      const again = started.length - opened;
      assert.ok(again >= 8 && again <= 12, `${vendor}: 5분 동안 ${again}번 다시 띄웠다(여닫는 동안 ${opened - before}번)`);
      monitor.unsubscribe(watch);
      await pass(40);
    }
  });

  console.log(`\n${n}개 통과`);
  process.exitCode = 0;
})().catch((e) => {
  console.error('\n실패:', (e && e.stack) || e);
});

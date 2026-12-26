// 확인: 미디어 엔진 설치기(src/main/media/runtime.js)와 프로세스 관리(proc.js).
// 가짜 릴리스 서버와, "엔진 실행 파일" 노릇을 하는 Windows 의 tar.exe 사본으로 한다 — 진짜 엔진을 받지 않는다.
//   node scripts/dev/test-media-runtime.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync, spawn } = require('child_process');
const { fakeRelease, sha256, runner } = require('./media-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-runtime-test-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.SLUAGENT_FAKE_HW = path.join(tmp, 'hw.json');
fs.writeFileSync(process.env.SLUAGENT_FAKE_HW, JSON.stringify({ gpus: [{ name: 'Test GPU', vendor: 'nvidia', vramMB: 16384 }], ramMB: 32768, cpu: { name: 'Test CPU', cores: 8, threads: 16 } }));
for (const k of Object.keys(process.env)) if (/^SLUAGENT_MEDIA_/.test(k)) delete process.env[k];

const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
function zipOf(name, entries) {
  const dir = path.join(tmp, 'zipsrc-' + name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, data] of Object.entries(entries)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    if (typeof data === 'string' && data.startsWith('copy:')) fs.copyFileSync(data.slice(5), path.join(dir, rel));
    else fs.writeFileSync(path.join(dir, rel), data);
  }
  const zip = path.join(tmp, name + '.zip');
  execFileSync(TAR, ['-a', '-cf', zip, '-C', dir, '.']);
  return fs.readFileSync(zip);
}

// 엔진 zip: 폴더가 한 겹 있고 그 안에 실행 파일(tar.exe 사본). 공용 런타임 zip: DLL 하나.
// (압축되지 않는 채움 파일을 넣어 크기를 키운다 — 받다가 중지하는 시험에 시간이 필요하다)
const mainZip = zipOf('main', { 'pkg/fake-engine.exe': 'copy:' + TAR, 'pkg/readme.txt': 'hello', 'pkg/filler.bin': require('crypto').randomBytes(600000) });
const gpuZip = zipOf('gpu', { 'fake-engine.exe': 'copy:' + TAR });
const rtZip = zipOf('rt', { 'bin/fakert64.dll': Buffer.alloc(2048, 7) });
const badZip = zipOf('bad', { 'not-the-engine.txt': 'x' });
const file = (name, buf, extra = {}) => ({ name, size: buf.length, sha256: sha256(buf), ...extra });
const SPEC = {
  one: {
    name: 'fake one',
    what: '시험',
    tag: 't1',
    exe: 'fake-engine.exe',
    base: 'http://127.0.0.1:1/',
    check: { args: ['--version'], match: 'bsdtar\\s+([\\d.]+)' },
    variants: {
      cpu: { label: 'CPU 전용', files: [file('one-cpu.zip', mainZip)] },
      cuda12: { label: 'NVIDIA', backend: 'cuda', files: [file('one-gpu.zip', gpuZip), file('rt.zip', rtZip, { shared: 'rt-1' })] },
    },
  },
  two: {
    name: 'fake two',
    what: '시험',
    tag: 't9',
    exe: 'fake-engine.exe',
    base: 'http://127.0.0.1:1/',
    check: { args: ['--version'] },
    variants: {
      cpu: { label: 'CPU 전용', files: [file('two-cpu.zip', badZip)] },
      cuda12: { label: 'NVIDIA', files: [file('two-gpu.zip', gpuZip), file('rt.zip', rtZip, { shared: 'rt-1' })] },
    },
  },
};
const specPath = require.resolve('../../src/main/media/engines.json');
require.cache[specPath] = { id: specPath, filename: specPath, loaded: true, exports: SPEC };

const paths = require('../../src/main/media/paths');
const runtime = require('../../src/main/media/runtime');
const proc = require('../../src/main/media/proc');
const { request } = require('../../src/main/media/http');

const T = runner('test-media-runtime');
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const rel = await fakeRelease({ 'one/one-cpu.zip': mainZip, 'one/one-gpu.zip': gpuZip, 'one/rt.zip': rtZip, 'two/two-cpu.zip': badZip, 'two/two-gpu.zip': gpuZip, 'two/rt.zip': rtZip });
  process.env.SLUAGENT_MEDIA_BASE = rel.base;

  await T.test('처음에는 "없음"이고 받을 크기를 알려 준다', async () => {
    process.env.SLUAGENT_ENGINE_VARIANT = 'cpu';
    const st = await runtime.status('one');
    assert.strictEqual(st.state, 'missing');
    assert.strictEqual(st.variant, 'cpu');
    assert.strictEqual(st.downloadBytes, mainZip.length);
    assert.strictEqual(st.exe, null);
    await assert.rejects(() => runtime.status('nope'), /알 수 없는 엔진/);
  });

  await T.test('설치: 받기 → 풀기 → 실행 확인, 폴더가 한 겹 있어도 실행 파일을 찾는다', async () => {
    const phases = new Set();
    const r = await runtime.install('one', { onProgress: (p) => phases.add(p.phase) });
    assert.strictEqual(r.variant, 'cpu');
    assert.match(r.version, /^\d+\.\d+/);
    for (const ph of ['download', 'extract', 'check']) assert.ok(phases.has(ph), '단계 누락: ' + ph);
    const st = await runtime.status('one');
    assert.strictEqual(st.state, 'ready');
    assert.ok(fs.existsSync(st.exe));
    assert.strictEqual(path.basename(path.dirname(st.exe)), 't1-cpu');
    assert.strictEqual(st.downloadBytes, 0);
    assert.ok(!fs.existsSync(path.join(paths.enginesDir('one'), '.download')), '받은 zip 을 치우지 않았다');
    // 다시 설치해도 다시 받지 않는다
    const before = rel.hits.get('one/one-cpu.zip');
    await runtime.install('one', {});
    assert.strictEqual(rel.hits.get('one/one-cpu.zip'), before);
  });

  await T.test('받은 파일에 실행 파일이 없으면 오류이고, 반쯤 설치된 폴더를 남기지 않는다', async () => {
    await assert.rejects(() => runtime.install('two', {}), /fake-engine\.exe 가 없습니다/);
    const st = await runtime.status('two');
    assert.strictEqual(st.state, 'error');
    assert.match(st.error, /없습니다/);
    const left = fs.readdirSync(paths.enginesDir('two')).filter((n) => n.startsWith('.tmp-') || n.startsWith('t9-'));
    assert.deepStrictEqual(left, []);
  });

  await T.test('GPU 용: 공용 런타임을 받아 실행 파일 옆에 연결하고, 두 번째 엔진은 다시 받지 않는다', async () => {
    process.env.SLUAGENT_ENGINE_VARIANT = 'cuda12';
    const st0 = await runtime.status('one');
    assert.strictEqual(st0.state, 'missing');
    assert.strictEqual(st0.downloadBytes, gpuZip.length + rtZip.length);
    await runtime.install('one', {});
    const st = await runtime.status('one');
    assert.strictEqual(st.state, 'ready');
    assert.strictEqual(st.backend, 'cuda');
    assert.ok(fs.existsSync(path.join(path.dirname(st.exe), 'fakert64.dll')), 'DLL 이 실행 파일 옆에 없다');
    assert.ok(fs.existsSync(path.join(paths.sharedDir('rt-1'), '.ok.json')));
    const two0 = await runtime.status('two');
    assert.strictEqual(two0.downloadBytes, gpuZip.length, '이미 있는 공용 런타임을 받을 크기에 넣었다');
    await runtime.install('two', {});
    assert.strictEqual(rel.hits.get('two/rt.zip') || 0, 0, '공용 런타임을 다시 받았다');
    assert.ok(fs.existsSync(path.join(path.dirname((await runtime.status('two')).exe), 'fakert64.dll')));
  });

  await T.test('다시 설치: 처음부터 다시 받아 깨진 파일을 바꾼다(공용 런타임도)', async () => {
    const st = await runtime.status('one');
    fs.writeFileSync(st.exe, 'broken');
    fs.writeFileSync(path.join(paths.sharedDir('rt-1'), 'bin', 'fakert64.dll'), 'broken');
    const n = [rel.hits.get('one/one-gpu.zip'), rel.hits.get('one/rt.zip')];
    await runtime.install('one', { force: true });
    assert.deepStrictEqual([rel.hits.get('one/one-gpu.zip'), rel.hits.get('one/rt.zip')], n.map((x) => x + 1));
    assert.ok(fs.readFileSync(st.exe).equals(fs.readFileSync(TAR)));
    assert.strictEqual(fs.statSync(path.join(path.dirname(st.exe), 'fakert64.dll')).size, 2048);
  });

  await T.test('그래픽카드를 못 찾았다는 기록은 다시 물어 바로잡는다', async () => {
    const st = await runtime.status('one');
    const okFile = path.join(path.dirname(st.exe), '.ok.json');
    fs.writeFileSync(okFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(okFile, 'utf8')), devices: [{ name: 'CPU', description: 'x' }] }));
    assert.strictEqual((await runtime.status('one')).gpuMissing, true);
    // 장치 목록을 물으면 "CUDA0<탭>…" 이라고 답하는 엔진(node 로 흉내)
    fs.copyFileSync(process.execPath, st.exe);
    SPEC.one.listDevices = ['-e', "console.log('CPU\\tx')"];
    assert.deepStrictEqual([await runtime.recheckGpu('one'), (await runtime.status('one')).gpuMissing], [false, true]);
    SPEC.one.listDevices = ['-e', "console.log('CPU\\tx\\nCUDA0\\tNVIDIA')"];
    assert.deepStrictEqual([await runtime.recheckGpu('one'), (await runtime.status('one')).gpuMissing], [true, false]);
    assert.strictEqual(await runtime.recheckGpu('one'), false, '찾은 뒤에는 다시 묻지 않는다');
    delete SPEC.one.listDevices;
    await runtime.install('one', { force: true });
  });

  await T.test('받다가 중지하면 오류로 남지 않고, 다시 하면 이어받는다', async () => {
    process.env.SLUAGENT_ENGINE_VARIANT = 'cpu';
    fs.rmSync(paths.enginesDir('one'), { recursive: true, force: true });
    rel.opts.slowMs = 25;
    rel.ranges.length = 0;
    const ctrl = new AbortController();
    let seen = 0;
    const p = runtime.install('one', {
      signal: ctrl.signal,
      onProgress: (ev) => {
        if (ev.phase === 'download' && ev.completed > 40000 && !seen++) ctrl.abort();
      },
    });
    assert.strictEqual((await runtime.status('one')).state, 'installing');
    await assert.rejects(p, (e) => e.name === 'AbortError');
    assert.strictEqual((await runtime.status('one')).state, 'missing', '중지가 오류로 남았다');
    rel.opts.slowMs = 0;
    await runtime.install('one', {});
    assert.ok(rel.ranges.some((r) => /^bytes=\d+-$/.test(r) && r !== 'bytes=0-'), '이어받지 않고 처음부터 받았다');
    assert.strictEqual((await runtime.status('one')).state, 'ready');
  });

  await T.test('사용자가 취소하면 받던 것과 이번에 놓은 공용 런타임까지 지운다(있던 런타임은 남긴다)', async () => {
    const { cancel } = require('../../src/main/abort');
    const stopAt = async (phase, opt = {}) => {
      const ctrl = new AbortController();
      await assert.rejects(runtime.install('one', { ...opt, signal: ctrl.signal, onProgress: (p) => p.phase === phase && cancel(ctrl) }), (e) => e.name === 'AbortError');
    };
    const here = () => (fs.existsSync(paths.enginesDir('one')) ? fs.readdirSync(paths.enginesDir('one')) : []);
    process.env.SLUAGENT_ENGINE_VARIANT = 'cpu';
    fs.rmSync(paths.enginesDir('one'), { recursive: true, force: true });
    rel.opts.slowMs = 5;
    await stopAt('download');
    rel.opts.slowMs = 0;
    assert.deepStrictEqual(here(), [], '받던 조각이 남았다');
    process.env.SLUAGENT_ENGINE_VARIANT = 'cuda12';
    await stopAt('check');
    assert.deepStrictEqual(here(), []);
    assert.ok(fs.existsSync(paths.sharedDir('rt-1')), '다른 엔진이 쓰던 런타임을 지웠다');
    fs.rmSync(paths.sharedDir('rt-1'), { recursive: true, force: true });
    await stopAt('check');
    assert.deepStrictEqual([here(), fs.existsSync(paths.sharedDir('rt-1'))], [[], false]);
    process.env.SLUAGENT_ENGINE_VARIANT = 'cpu';
  });

  await T.test('체크섬이 다르면 설치하지 않는다', async () => {
    fs.rmSync(paths.enginesDir('one'), { recursive: true, force: true });
    const good = SPEC.one.variants.cpu.files[0].sha256;
    SPEC.one.variants.cpu.files[0].sha256 = 'f'.repeat(64);
    try {
      await assert.rejects(() => runtime.install('one', {}));
      assert.strictEqual((await runtime.status('one')).state, 'error');
    } finally {
      SPEC.one.variants.cpu.files[0].sha256 = good;
    }
    await runtime.install('one', {});
    assert.strictEqual((await runtime.status('one')).state, 'ready');
  });

  await T.test('정리: 설치하다 만 폴더와 옛 빌드를 치우고, 지금 빌드는 남긴다', async () => {
    const root = paths.enginesDir('one');
    fs.mkdirSync(path.join(root, '.tmp-t1-cpu-123'), { recursive: true });
    fs.mkdirSync(path.join(root, 't0-cpu'), { recursive: true });
    fs.writeFileSync(path.join(root, 't0-cpu', '.ok.json'), '{}');
    fs.mkdirSync(path.join(root, 't1-vulkan'), { recursive: true }); // 확인 표시가 없는 폴더
    await runtime.cleanupStale();
    assert.deepStrictEqual(fs.readdirSync(root).sort(), ['t1-cpu']);
  });

  await T.test('장치 목록 읽기', async () => {
    const d = runtime.parseDevices('load_backend: loaded CPU backend from C:\\x\\ggml-cpu.dll\nCPU\tAMD Ryzen 7\nCUDA0\tNVIDIA GeForce RTX 4080 SUPER\n');
    assert.deepStrictEqual(d.map((x) => x.name), ['CPU', 'CUDA0']);
    assert.strictEqual(runtime.hasGpu(d), true);
    assert.strictEqual(runtime.hasGpu([{ name: 'CPU', description: 'x' }]), false);
  });

  // ---------- 프로세스 ----------
  const fakeSd = path.join(__dirname, 'fake-sd.js');
  const startFake = async (extraEnv = {}, opts = {}) => {
    const port = await proc.freePort();
    const s = await proc.start({ id: 'sd', exe: process.execPath, preArgs: [fakeSd], args: ['--listen-port', String(port), '--model-dir', path.join(tmp, 'm')], env: extraEnv, logName: 'test', ready: async () => (await request({ port, path: '/sdcpp/v1/capabilities', timeout: 1000 })).status === 200, ...opts });
    return { s, port };
  };

  await T.test('서버 띄우기: 준비될 때까지 기다리고, 끝내면 프로세스가 사라진다', async () => {
    const { s } = await startFake();
    assert.ok(s.pid > 0 && alive(s.pid));
    assert.deepStrictEqual(proc.pids(), [s.pid]);
    assert.ok(s.log.some((l) => /listening on/.test(l)));
    const rec = JSON.parse(fs.readFileSync(path.join(paths.root(), 'running.json'), 'utf8'));
    assert.ok(rec.some((r) => r.pid === s.pid));
    await s.stop();
    assert.ok(!alive(s.pid));
    assert.deepStrictEqual(proc.pids(), []);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(paths.root(), 'running.json'), 'utf8')), []);
  });

  await T.test('준비되기 전에 끝나면 까닭을 알린다', async () => {
    await assert.rejects(() => proc.start({ id: 'x', exe: process.execPath, preArgs: ['-e', 'console.error("[E] boom: cannot start"); process.exit(2)'], args: [], logName: 'test', ready: async () => false }), /boom: cannot start/);
    await assert.rejects(() => proc.start({ id: 'x', exe: process.execPath, preArgs: ['-e', 'process.exit(2)'], args: [], logName: 'test', ready: async () => false, explain: () => '설명된 오류' }), /설명된 오류/);
  });

  await T.test('준비를 기다리는 중에 중지하면 프로세스를 끝낸다', async () => {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 300);
    await assert.rejects(() => proc.start({ id: 'x', exe: process.execPath, preArgs: ['-e', 'setInterval(()=>{},1000)'], args: [], logName: 'test', ready: async () => false, signal: ctrl.signal }), (e) => e.name === 'AbortError');
    assert.deepStrictEqual(proc.pids(), []);
  });

  await T.test('지난 실행이 남긴 엔진만 정리한다(PID 와 실행 파일이 모두 맞을 때)', async () => {
    // 남은 엔진: 기록과 같은 실행 파일로 떠 있는 프로세스
    const orphan = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore', windowsHide: true });
    // 남의 프로세스: 번호는 기록에 있지만 실행 파일이 다르다
    const other = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore', windowsHide: true });
    try {
      await sleep(300);
      fs.writeFileSync(
        path.join(paths.root(), 'running.json'),
        JSON.stringify([
          { pid: orphan.pid, exe: process.execPath, startedAt: Date.now() },
          { pid: other.pid, exe: 'C:\\somewhere\\else\\sd-server.exe', startedAt: Date.now() },
          { pid: 99999999, exe: process.execPath, startedAt: Date.now() },
        ])
      );
      const killed = await proc.sweepOrphans();
      assert.deepStrictEqual(killed, [orphan.pid]);
      await sleep(300);
      assert.ok(!alive(orphan.pid), '남은 엔진이 살아 있다');
      assert.ok(alive(other.pid), '남의 프로세스를 끝냈다');
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(paths.root(), 'running.json'), 'utf8')), []);
    } finally {
      for (const p of [orphan, other]) {
        try {
          process.kill(p.pid);
        } catch {}
      }
    }
  });

  await rel.close();
  await proc.stopAll();
  const failed = T.done();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

// 확인: 앱 자동 업데이트(src/main/updater.js) — 확인 → 받기 → 검증 → 설치 프로그램 띄우기.
//   node scripts/dev/test-updater.js
// 가짜 릴리스 서버(이 PC 의 127.0.0.1)만 쓴다. 진짜 GitHub 를 부르지 않고, 진짜 설치 파일을 돌리지 않는다.
// "설치 프로그램을 띄운다"는 것은 Windows 에 들어 있는 whoami.exe 를 설치 파일인 척 건네서 확인한다(아무것도 바꾸지 않고 곧바로 끝난다).
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const { listen, runner } = require('./media-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'updater-test-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
for (const k of Object.keys(process.env)) if (/^SLUAGENT_UPDATE_/.test(k)) delete process.env[k];

const updater = require('../../src/main/updater');
const T = runner('test-updater');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const updates = () => path.join(process.env.SLUAGENT_HOME, 'updates');

// 설치 파일인 척할 것: 아무 일도 하지 않고 끝나는 Windows 기본 프로그램
const harmless = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
const installer = fs.existsSync(harmless) ? fs.readFileSync(harmless) : crypto.randomBytes(50000);

// ---- 가짜 릴리스 서버 ----
const srv = { release: null, status: 200, hits: { api: 0, asset: 0 }, ranges: [], base: '' };
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/latest') {
    srv.hits.api++;
    if (srv.status !== 200) {
      res.writeHead(srv.status);
      return res.end('{}');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(srv.release));
  }
  const m = /^\/dl\/(.+)$/.exec(p);
  if (m && srv.files[m[1]]) {
    srv.hits.asset++;
    const data = srv.files[m[1]];
    const r = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (r) {
      srv.ranges.push(req.headers.range);
      const start = Number(r[1]);
      res.writeHead(206, { 'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}`, 'Content-Length': data.length - start });
      return res.end(data.subarray(start));
    }
    res.writeHead(200, { 'Content-Length': data.length });
    return res.end(data);
  }
  res.writeHead(404);
  res.end();
});
srv.files = {};

// GitHub 의 /releases/latest 와 같은 모양
function release(version, { data = installer, digest = true, url, name, extra = {} } = {}) {
  const file = name || `sluAgent-Setup-${version}.exe`;
  srv.files[file] = data;
  return {
    tag_name: 'v' + version,
    draft: false,
    prerelease: false,
    html_url: `https://github.com/sssslu/sluAgent/releases/tag/v${version}`,
    published_at: '2026-12-17T00:00:00Z',
    body: '바뀐 것들',
    assets: [{ name: file, state: 'uploaded', size: data.length, digest: digest ? 'sha256:' + sha(data) : null, browser_download_url: url || `${srv.base}/dl/${file}` }],
    ...extra,
  };
}

// 앱 쪽 흉내
function context(over = {}) {
  const log = [];
  const c = {
    version: '0.7.0',
    exe: path.join(tmp, 'app', 'sluAgent.exe'),
    packaged: true,
    argv: [],
    env: { SLUAGENT_UPDATE_API: srv.base + '/latest', SLUAGENT_UPDATE_FORCE: '1', SLUAGENT_UPDATE_DRYRUN: '1' },
    states: [],
    log,
    auto: true,
    isBusy: false,
    countdownMs: 60000,
    notify: (s) => c.states.push(s.state + (s.installAt ? '+timer' : '')),
    busy: () => c.isBusy,
    prepareQuit: async () => log.push('prepareQuit'),
    quit: () => log.push('quit'),
    getAuto: () => c.auto,
    setAuto: (on) => (c.auto = on),
    ...over,
  };
  return c;
}
// 방금 띄웠던 파일은 잠깐 잠겨 있을 수 있다(끝나는 중 · 백신 검사): 지워질 때까지 다시 해 본다
async function clean() {
  for (let i = 0; ; i++) {
    try {
      fs.rmSync(updates(), { recursive: true, force: true });
      return;
    } catch (e) {
      if (i >= 100) throw e;
      await sleep(100);
    }
  }
}
async function settle(ms = 4000) {
  const t0 = Date.now();
  while (['checking', 'downloading'].includes(updater.status().state)) {
    if (Date.now() - t0 > ms) throw new Error('끝나지 않는다: ' + JSON.stringify(updater.status()));
    await sleep(20);
  }
  return updater.status();
}

(async () => {
  await listen(server);
  srv.base = `http://127.0.0.1:${server.address().port}`;

  await T.test('버전 비교: v 를 떼고 숫자로 견준다 · 꼬리표가 붙은 것은 받지 않는다', async () => {
    assert.deepStrictEqual([updater.parseVersion('v0.7.1'), updater.parseVersion('1.10.0'), updater.parseVersion('0.7.1-beta'), updater.parseVersion('latest'), updater.parseVersion('')], [[0, 7, 1], [1, 10, 0], null, null, null]);
    assert.deepStrictEqual([updater.newer('0.7.1', '0.7.0'), updater.newer('0.10.0', '0.9.9'), updater.newer('1.0.0', '0.99.99'), updater.newer('0.7.0', '0.7.0'), updater.newer('0.6.9', '0.7.0'), updater.newer('x', '0.7.0')], [true, true, true, false, false, false]);
  });

  await T.test('릴리스 고르기: 이 앱의 릴리스 주소 · 체크섬 · 이름이 모두 맞아야 받는다', async () => {
    const real = (over) => ({ tag_name: 'v0.7.1', assets: [{ name: 'sluAgent-Setup-0.7.1.exe', state: 'uploaded', size: 100, digest: 'sha256:' + 'a'.repeat(64), browser_download_url: 'https://github.com/sssslu/sluAgent/releases/download/v0.7.1/sluAgent-Setup-0.7.1.exe', ...over }] });
    const ok = updater.pickRelease(real({}));
    assert.deepStrictEqual([ok.version, ok.asset.name, ok.asset.size, ok.asset.sha256, ok.why], ['0.7.1', 'sluAgent-Setup-0.7.1.exe', 100, 'a'.repeat(64), '']);
    assert.strictEqual(ok.page, 'https://github.com/sssslu/sluAgent/releases/latest');
    // 다른 곳의 주소 · 같은 이름을 흉내 낸 주소
    for (const url of ['https://example.com/sluAgent-Setup-0.7.1.exe', 'https://github.com/someone/sluAgent/releases/download/v0.7.1/sluAgent-Setup-0.7.1.exe', 'http://github.com/sssslu/sluAgent/releases/download/v0.7.1/x.exe', 'https://github.com.evil.example/sssslu/sluAgent/releases/download/x.exe', 'http://127.0.0.1:9/dl/x.exe']) {
      const r = updater.pickRelease(real({ browser_download_url: url }));
      assert.ok(r.asset === null && /릴리스 주소가 아닙니다/.test(r.why), url);
    }
    assert.match(updater.pickRelease(real({ digest: null })).why, /체크섬이 없어/);
    assert.match(updater.pickRelease(real({ digest: 'md5:abcd' })).why, /체크섬이 없어/);
    assert.match(updater.pickRelease(real({ size: 0 })).why, /크기를 알 수 없습니다/);
    // 이름의 버전이 릴리스의 버전과 다르면 설치 파일로 치지 않는다
    assert.match(updater.pickRelease(real({ name: 'sluAgent-Setup-0.9.9.exe' })).why, /설치 파일이 없습니다/);
    assert.match(updater.pickRelease(real({ name: 'sluAgent-0.7.1.exe' })).why, /설치 파일이 없습니다/);
    assert.match(updater.pickRelease(real({ state: 'new' })).why, /설치 파일이 없습니다/);
    assert.throws(() => updater.pickRelease({ ...real({}), prerelease: true }), /정식 릴리스가 아닙니다/);
    assert.throws(() => updater.pickRelease({ ...real({}), draft: true }), /정식 릴리스가 아닙니다/);
    assert.throws(() => updater.pickRelease({ tag_name: 'nightly', assets: [] }), /버전을 알 수 없습니다/);
    assert.throws(() => updater.pickRelease(null), /읽지 못했습니다/);
    // 릴리스 페이지 주소도 이 저장소의 것만
    assert.strictEqual(updater.pickRelease({ ...real({}), html_url: 'https://evil.example/x' }).page, updater.PAGE);
    assert.strictEqual(updater.pickRelease({ ...real({}), html_url: 'https://github.com/sssslu/sluAgent/releases/tag/v0.7.1' }).page, 'https://github.com/sssslu/sluAgent/releases/tag/v0.7.1');
  });

  await T.test('자동 설치는 설치 파일로 설치한 앱에서만 · 시험용 주소는 이 PC 자신만', async () => {
    const dirA = path.join(tmp, 'installed');
    const dirB = path.join(tmp, 'unpacked');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(path.join(dirA, updater.UNINSTALLER), '');
    const s = (o) => updater.supportOf({ packaged: true, platform: 'win32', env: {}, ...o });
    assert.deepStrictEqual(s({ exe: path.join(dirA, 'sluAgent.exe') }), { ok: true, why: '' });
    assert.match(s({ exe: path.join(dirB, 'sluAgent.exe') }).why, /설치 파일로 설치한 앱이 아니어서/);
    assert.match(s({ exe: path.join(dirA, 'sluAgent.exe'), packaged: false }).why, /개발 실행/);
    assert.match(s({ exe: path.join(dirA, 'sluAgent.exe'), env: { PORTABLE_EXECUTABLE_DIR: 'x' } }).why, /포터블/);
    assert.match(s({ exe: path.join(dirA, 'sluAgent.exe'), platform: 'linux' }).why, /Windows/);
    // 강제 스위치는 시험용 주소(127.0.0.1)와 함께일 때만 듣는다
    assert.strictEqual(s({ exe: path.join(dirB, 'sluAgent.exe'), env: { SLUAGENT_UPDATE_FORCE: '1' } }).ok, false);
    assert.strictEqual(s({ exe: path.join(dirB, 'sluAgent.exe'), env: { SLUAGENT_UPDATE_FORCE: '1', SLUAGENT_UPDATE_API: 'https://evil.example/latest' } }).ok, false);
    assert.strictEqual(s({ exe: path.join(dirB, 'sluAgent.exe'), env: { SLUAGENT_UPDATE_FORCE: '1', SLUAGENT_UPDATE_API: 'http://127.0.0.1:5/latest' } }).ok, true);
    assert.strictEqual(updater.apiUrl({}), 'https://api.github.com/repos/sssslu/sluAgent/releases/latest');
    for (const bad of ['https://evil.example/latest', 'http://127.0.0.1.evil.example:80/latest', 'http://localhost:80/latest', 'http://127.0.0.1/latest']) assert.strictEqual(updater.apiUrl({ SLUAGENT_UPDATE_API: bad }), updater.API, bad);
    assert.strictEqual(updater.apiUrl({ SLUAGENT_UPDATE_API: 'http://127.0.0.1:5/latest' }), 'http://127.0.0.1:5/latest');
  });

  await T.test('새 버전이 없으면 아무것도 받지 않는다', async () => {
    await clean();
    srv.release = release('0.7.0');
    const c = context();
    await updater.init(c);
    const s = await updater.check({ manual: false });
    assert.deepStrictEqual([s.state, s.latest, s.current, srv.hits.asset], ['none', '0.7.0', '0.7.0', 0]);
    srv.release = release('0.6.5');
    assert.strictEqual((await updater.check({ manual: true })).state, 'none');
    assert.ok(!fs.existsSync(path.join(updates(), 'sluAgent-Setup-0.7.0.exe')));
  });

  await T.test('새 버전: 받아서 검증하고, 하는 일이 없으면 잠깐 뒤 설치를 예약한다 · [나중에]', async () => {
    await clean();
    srv.hits.asset = 0;
    srv.release = release('0.7.1');
    const c = context();
    await updater.init(c);
    const s = await updater.check({ manual: false });
    assert.deepStrictEqual([s.state, s.latest, s.percent, s.supported], ['ready', '0.7.1', 100, true]);
    assert.ok(s.installAt > Date.now() + 50000, '설치 예약이 없다');
    assert.deepStrictEqual(c.states.filter((x, i, a) => x !== a[i - 1]), ['checking', 'downloading', 'ready', 'ready+timer']);
    const file = path.join(updates(), 'sluAgent-Setup-0.7.1.exe');
    assert.strictEqual(sha(fs.readFileSync(file)), sha(installer));
    assert.strictEqual(s.notes, '바뀐 것들');
    // 나중에: 예약을 지우고 파일은 남긴다
    assert.strictEqual(updater.later().installAt, 0);
    assert.ok(fs.existsSync(file));
    // 다시 확인하면 받아 둔 파일을 그대로 쓴다(다시 받지 않는다)
    const n = srv.hits.asset;
    assert.strictEqual((await updater.check({ manual: true })).state, 'ready');
    assert.strictEqual(srv.hits.asset, n);
    assert.strictEqual(updater.status().installAt, 0, '직접 확인했을 때는 저절로 설치하지 않는다');
    updater.dispose();
  });

  await T.test('설치: 엔진을 먼저 내리고 → 설치 프로그램을 --updated --force-run 으로 띄우고 → 앱을 끝낸다', async () => {
    await clean();
    srv.release = release('0.7.1');
    const c = context({ env: { SLUAGENT_UPDATE_API: srv.base + '/latest', SLUAGENT_UPDATE_FORCE: '1' }, allowTestSpawn: true }); // 진짜로 띄운다(whoami.exe)
    await updater.init(c);
    await updater.check({ manual: true });
    assert.strictEqual(updater.status().state, 'ready');
    if (!fs.existsSync(harmless)) return; // Windows 가 아니면 여기까지
    const [s, twice] = await Promise.allSettled([updater.install(), updater.install()]); // 두 번 눌러도 한 번만 띄운다
    assert.deepStrictEqual([s.value.state, twice.status], ['installing', 'rejected']);
    assert.deepStrictEqual(c.log, ['prepareQuit', 'quit']);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(updates(), 'state.json'), 'utf8')).attempts, 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(updates(), 'state.json'), 'utf8')).version, '0.7.1');
    await assert.rejects(() => updater.install(), /준비되지 않았습니다/);
  });

  await T.test('시험용 주소로 받은 파일은 DRYRUN 을 주지 않아도 앱이 실행하지 않는다', async () => {
    await clean();
    srv.release = release('0.7.1');
    const c = context({ env: { SLUAGENT_UPDATE_API: srv.base + '/latest', SLUAGENT_UPDATE_FORCE: '1' } });
    await updater.init(c);
    await updater.check({ manual: true });
    assert.strictEqual((await updater.install()).state, 'installing');
    assert.ok(fs.existsSync(path.join(updates(), 'dryrun.json')));
    assert.deepStrictEqual(c.log, [], '설치 프로그램을 띄우거나 앱을 끝내려 했다');
  });

  await T.test('시험 모드(DRYRUN): 띄우지 않고 무엇을 띄우려 했는지만 적는다 · 앱도 끝내지 않는다', async () => {
    await clean();
    srv.release = release('0.7.1');
    const c = context();
    await updater.init(c);
    await updater.check({ manual: true });
    await updater.install();
    const d = JSON.parse(fs.readFileSync(path.join(updates(), 'dryrun.json'), 'utf8'));
    assert.deepStrictEqual([d.file, d.args, d.version], ['sluAgent-Setup-0.7.1.exe', ['--updated', '--force-run'], '0.7.1']);
    assert.deepStrictEqual(c.log, []);
  });

  await T.test('예약한 설치: 때가 되면 설치하고, 그 사이 일을 시작했으면 그만둔다', async () => {
    await clean();
    srv.release = release('0.7.1');
    let c = context({ countdownMs: 120 });
    await updater.init(c);
    await updater.check({ manual: false });
    assert.ok(updater.status().installAt > 0);
    for (let i = 0; i < 100 && !fs.existsSync(path.join(updates(), 'dryrun.json')); i++) await sleep(50); // 바쁜 PC 에서는 받은 파일을 다시 검증하는 데 더 걸린다
    assert.strictEqual(updater.status().state, 'installing');
    assert.ok(fs.existsSync(path.join(updates(), 'dryrun.json')));
    // 그 사이 일을 시작한 경우
    await clean();
    c = context({ countdownMs: 120 });
    await updater.init(c);
    await updater.check({ manual: false });
    c.isBusy = true;
    await sleep(400);
    assert.deepStrictEqual([updater.status().state, updater.status().installAt, fs.existsSync(path.join(updates(), 'dryrun.json'))], ['ready', 0, false]);
    // 다 받았을 때 이미 하는 중이면 예약하지 않는다
    await clean();
    c = context({ isBusy: true });
    await updater.init(c);
    assert.deepStrictEqual([(await updater.check({ manual: false })).state, updater.status().installAt], ['ready', 0]);
    // 단추를 누르면 하는 중이어도 설치한다
    assert.strictEqual((await updater.install({ auto: false })).state, 'installing');
  });

  await T.test('받은 파일이 다르면 실행하지 않는다(체크섬 · 받은 뒤 바뀐 파일)', async () => {
    await clean();
    // 릴리스가 알려 준 체크섬과 다른 파일이 내려온다
    srv.release = release('0.7.1');
    srv.release.assets[0].digest = 'sha256:' + 'b'.repeat(64);
    let c = context();
    await updater.init(c);
    let s = await updater.check({ manual: false });
    assert.strictEqual(s.state, 'error');
    assert.match(s.error, /체크섬 불일치/);
    assert.ok(!fs.existsSync(path.join(updates(), 'sluAgent-Setup-0.7.1.exe')));
    // 받아 둔 뒤에 파일이 바뀌었다
    await clean();
    srv.release = release('0.7.1');
    c = context();
    await updater.init(c);
    await updater.check({ manual: true });
    const file = path.join(updates(), 'sluAgent-Setup-0.7.1.exe');
    fs.appendFileSync(file, 'x');
    s = await updater.install();
    assert.strictEqual(s.state, 'error');
    assert.match(s.error, /원본과 달라 설치하지 않았습니다/);
    assert.deepStrictEqual([fs.existsSync(file), fs.existsSync(path.join(updates(), 'dryrun.json')), c.log.length], [false, false, 0]);
  });

  await T.test('되풀이 막기: 같은 버전의 설치가 두 번 안 되면 더 하지 않고 직접 받으라고 알린다', async () => {
    await clean();
    srv.release = release('0.7.1');
    for (const n of [1, 2]) {
      const c = context();
      await updater.init(c); // 앱을 다시 켰는데 버전이 그대로다
      assert.strictEqual(updater.status().updatedFrom, false);
      await updater.check({ manual: false });
      updater.later();
      assert.strictEqual((await updater.install()).state, 'installing');
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(updates(), 'state.json'), 'utf8')).attempts, n);
    }
    const c = context();
    await updater.init(c);
    srv.hits.asset = 0;
    const s = await updater.check({ manual: false });
    assert.strictEqual(s.state, 'manual');
    assert.match(s.error, /두 번 되지 않았습니다/);
    assert.strictEqual(s.installAt, 0);
    // 그 다음 버전이 나오면 다시 자동으로 한다
    srv.release = release('0.7.2');
    assert.strictEqual((await updater.check({ manual: false })).state, 'ready');
    updater.dispose();
  });

  await T.test('업데이트한 뒤 처음 켰을 때: 알리고, 쓰고 난 설치 파일을 치운다', async () => {
    await clean();
    fs.mkdirSync(updates(), { recursive: true });
    fs.writeFileSync(path.join(updates(), 'state.json'), JSON.stringify({ version: '0.7.1', attempts: 1, lastAttemptAt: Date.now() }));
    for (const n of ['sluAgent-Setup-0.7.1.exe', 'sluAgent-Setup-0.7.0.exe', 'sluAgent-Setup-0.6.0.exe.part', 'sluAgent-Setup-0.6.0.exe.part.json', 'keep.txt']) fs.writeFileSync(path.join(updates(), n), 'x');
    const s = await updater.init(context({ version: '0.7.1' }));
    assert.strictEqual(s.updatedFrom, true);
    assert.deepStrictEqual(fs.readdirSync(updates()).sort(), ['keep.txt']);
    // 설치 프로그램이 다시 켜 준 경우(--updated)
    await clean();
    assert.strictEqual((await updater.init(context({ version: '0.7.1', argv: ['x.exe', '--updated'] }))).updatedFrom, true);
    assert.strictEqual((await updater.init(context({ version: '0.7.1' }))).updatedFrom, false);
  });

  await T.test('설치한 앱이 아니면 받지 않고 알리기만 한다 · 릴리스에 체크섬이 없을 때', async () => {
    await clean();
    srv.hits.asset = 0;
    srv.release = release('0.7.1');
    let c = context({ env: { SLUAGENT_UPDATE_API: srv.base + '/latest' }, packaged: false });
    await updater.init(c);
    let s = await updater.check({ manual: false });
    assert.deepStrictEqual([s.state, s.latest, s.supported, srv.hits.asset], ['available', '0.7.1', false, 0]);
    assert.match(s.error, /개발 실행/);
    await assert.rejects(() => updater.install(), /준비되지 않았습니다/);
    srv.release = release('0.7.1', { digest: false });
    c = context();
    await updater.init(c);
    s = await updater.check({ manual: false });
    assert.strictEqual(s.state, 'manual');
    assert.match(s.error, /체크섬이 없어/);
    assert.strictEqual(srv.hits.asset, 0);
  });

  await T.test('자동 업데이트를 끄면: 켤 때 확인하지 않고, 직접 확인하면 알리기만 · [받아서 설치]', async () => {
    await clean();
    srv.release = release('0.7.1');
    srv.hits.api = 0;
    srv.hits.asset = 0;
    const c = context({ auto: false });
    await updater.init(c);
    assert.strictEqual(updater.status().auto, false);
    updater.start(10);
    await sleep(150);
    assert.strictEqual(srv.hits.api, 0, '껐는데 확인했다');
    let s = await updater.check({ manual: true });
    assert.deepStrictEqual([s.state, s.latest, srv.hits.asset], ['available', '0.7.1', 0]);
    s = await updater.check({ manual: true, download: true });
    assert.deepStrictEqual([s.state, s.installAt], ['ready', 0]);
    // 켜면 다음부터 확인한다
    assert.strictEqual(updater.setAuto(true).auto, true);
    assert.strictEqual(c.auto, true);
    updater.start(10);
    await sleep(100);
    await settle();
    assert.ok(srv.hits.api >= 3);
    updater.dispose();
  });

  await T.test('확인이 안 될 때: 켤 때의 확인은 조용히 넘기고, 직접 확인하면 까닭을 알린다', async () => {
    await clean();
    srv.release = release('0.7.1');
    const c = context();
    await updater.init(c);
    srv.status = 403;
    let s = await updater.check({ manual: false });
    assert.deepStrictEqual([s.state, s.error], ['idle', '']);
    s = await updater.check({ manual: true });
    assert.strictEqual(s.state, 'error');
    assert.match(s.error, /횟수 제한/);
    srv.status = 404;
    assert.match((await updater.check({ manual: true })).error, /아직 올라온 릴리스가 없습니다/);
    srv.status = 500;
    assert.match((await updater.check({ manual: true })).error, /HTTP 500/);
    srv.status = 200;
    srv.release = 'oops';
    assert.match((await updater.check({ manual: true })).error, /읽지 못했습니다/);
    // 서버에 닿지 않는다
    const c2 = context({ env: { SLUAGENT_UPDATE_API: 'http://127.0.0.1:9/latest', SLUAGENT_UPDATE_FORCE: '1', SLUAGENT_UPDATE_DRYRUN: '1' } });
    await updater.init(c2);
    assert.deepStrictEqual([(await updater.check({ manual: false })).state, updater.status().error], ['idle', '']);
    s = await updater.check({ manual: true });
    assert.strictEqual(s.state, 'error');
    assert.match(s.error, /확인하지 못했습니다/);
    // 확인을 겹쳐 눌러도 한 번만 돈다
    srv.release = release('0.7.1');
    await updater.init(context());
    const n = srv.hits.api;
    await Promise.all([updater.check({ manual: true }), updater.check({ manual: true }), updater.check({ manual: true })]);
    assert.strictEqual(srv.hits.api, n + 1);
  });

  await T.test('받다가 끊긴 조각은 이어받는다', async () => {
    await clean();
    const big = crypto.randomBytes(300000);
    srv.release = release('0.7.3', { data: big });
    fs.mkdirSync(updates(), { recursive: true });
    const dest = path.join(updates(), 'sluAgent-Setup-0.7.3.exe');
    fs.writeFileSync(dest + '.part', big.subarray(0, 100000));
    fs.writeFileSync(dest + '.part.json', JSON.stringify({ url: 'x', size: big.length, sha256: sha(big) }));
    srv.ranges.length = 0;
    const c = context();
    await updater.init(c);
    const s = await updater.check({ manual: true });
    assert.strictEqual(s.state, 'ready');
    assert.deepStrictEqual(srv.ranges, ['bytes=100000-']);
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(big));
  });

  updater.dispose();
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(T.done() ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

// 확인: engine/fetchfile.js 의 이어받기·재시도·체크섬·취소, 보안 인증서, 받을 자리 보기, 잠긴 폴더 옮기기.
// 이 스크립트가 띄우는 로컬 서버만 쓴다(인터넷 접속 없음).
//   node scripts/dev/test-fetchfile.js
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { listen } = require('./media-fakes');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchfile-test-'));
process.env.SLUAGENT_HOME = process.env.OLLAMA_MODELS = path.join(dir, 'home'); // 실제 앱 폴더와 Ollama 저장소를 보지 않게
const { fetchFile } = require('../../src/main/engine/fetchfile');
const { cancel } = require('../../src/main/abort');

const DATA = crypto.randomBytes(6 * 1024 * 1024 + 123);
const SHA = crypto.createHash('sha256').update(DATA).digest('hex');
const log = []; // 서버가 받은 요청 기록
const once = new Set(); // 한 번만 일으킬 고장

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const q = u.searchParams;
  const range = /bytes=(\d+)-/.exec(req.headers.range || '');
  log.push({ path: u.pathname + u.search, range: range ? Number(range[1]) : null });
  const key = u.search;
  const first = !once.has(key);
  once.add(key);
  if (log.length > 1 && log.length <= 1 + Number(q.get('outage'))) {
    res.writeHead(503); // 첫 요청 뒤로 한동안 받지 않는다
    return res.end();
  }
  if (q.get('status') && (q.get('always') || first)) {
    res.writeHead(Number(q.get('status')));
    return res.end('nope');
  }
  let start = range && !q.get('norange') ? Number(range[1]) : 0;
  if (q.get('wrongrange') && range) start = 0; // 206 인데 엉뚱한 위치
  const body = DATA.subarray(start);
  const partial = range && !q.get('norange');
  res.writeHead(partial ? 206 : 200, { 'Content-Length': body.length, ...(partial ? { 'Content-Range': `bytes ${start}-${DATA.length - 1}/${DATA.length}` } : {}) });
  const drop = Number(q.get('drop')) || 0;
  if (drop && (first || q.get('always')) && drop < body.length) {
    res.write(body.subarray(0, drop));
    setTimeout(() => res.destroy(), 30); // 중간에 끊는다
    return;
  }
  if (q.get('slow')) {
    let off = 0;
    const t = setInterval(() => {
      if (res.destroyed) return clearInterval(t);
      res.write(body.subarray(off, off + 65536));
      off += 65536;
      if (off >= body.length) {
        clearInterval(t);
        res.end();
      }
    }, 10);
    return;
  }
  res.end(body);
});

(async () => {
  await listen(server);
  const base = `http://127.0.0.1:${server.address().port}/file`;
  const run = (name, query, extra = {}) => {
    log.length = 0;
    return fetchFile({ url: base + query, dest: path.join(dir, name), size: DATA.length, sha256: SHA, retryDelay: 40, ...extra });
  };
  const same = (name) => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex') === SHA;
  const leftovers = (name) => fs.readdirSync(dir).filter((f) => f.startsWith(name + '.'));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (cond) => {
    for (const t0 = Date.now(); !cond(); await sleep(5)) if (Date.now() - t0 > 20000) throw new Error('기다리던 일이 일어나지 않는다: ' + cond);
  };

  // 1) 평범한 내려받기 + 진행 단계
  const phases = new Set();
  await run('a.bin', '?t=1', { onProgress: (p) => phases.add(p.phase) });
  assert.ok(same('a.bin') && !leftovers('a.bin').length);
  assert.deepStrictEqual([...phases], ['download', 'verify']);

  // 2) 중간에 끊김 → 이어받기
  await run('b.bin', '?drop=1500000');
  assert.ok(same('b.bin'));
  assert.strictEqual(log.length, 2);
  assert.ok(log[1].range > 0 && log[1].range <= 1500000, '두 번째 요청이 Range 로 이어받지 않았습니다: ' + JSON.stringify(log));

  // 2-0) 체크섬은 받으면서 셈한다: 다 받은 파일을 처음부터 다시 읽는 것은, 이번에 다 보지 못한 조각이거나 셈이 다를 때뿐이다
  {
    const real = fs.createReadStream;
    let reads = 0;
    fs.createReadStream = (file, ...rest) => (String(file).endsWith('.part') && reads++, real(file, ...rest));
    const again = async (what, want, run) => {
      reads = 0;
      await run();
      assert.strictEqual(reads, want, what);
    };
    const at = (name) => path.join(dir, name);
    const get = (query, name, sha256 = SHA) => fetchFile({ url: `http://127.0.0.1:${server.address().port}/sum${query}`, dest: at(name), size: DATA.length, sha256, retryDelay: 5 });
    try {
      await again('그냥 받기', 0, () => get('?sum=1', 's1'));
      await again('끊겼다가 이어받기', 0, () => get('?sum=2&drop=2000000', 's2'));
      await again('이어받기를 모르는 서버(처음부터 다시 보낸다)', 0, () => get('?sum=3&drop=2000000&norange=1', 's3'));
      await again('앱을 껐다 켜서 이어받기', 1, async () => {
        fs.writeFileSync(at('s4.part'), DATA.subarray(0, 3000000));
        fs.writeFileSync(at('s4.part.json'), JSON.stringify({ url: 'x', size: DATA.length, sha256: SHA }));
        await get('?sum=4', 's4');
      });
      await again('원본과 다른 파일', 1, () => assert.rejects(() => get('?sum=5', 's5', '0'.repeat(64)), /체크섬 불일치/));
      for (const n of ['s1', 's2', 's3', 's4']) assert.ok(fs.readFileSync(at(n)).equals(DATA), n);
    } finally {
      fs.createReadStream = real;
    }
  }

  // 2-1) 받을 때마다 끊기지만 조금씩 나아간다 → 횟수(6번)를 넘겨도 끝까지 받는다
  await run('b2.bin', '?drop=300000&always=1', { retryDelay: 5 });
  assert.ok(same('b2.bin') && log.length > 6, '요청 ' + log.length + '번');

  // 2-2) 잘 받던 중에 서버가 한동안 답하지 않으면(공유기 재시작 · 절전) 여섯 번을 넘겨도 기다렸다가 이어받는다
  await run('b3.bin', '?drop=2000000&outage=6', { retryDelay: 20 });
  assert.ok(same('b3.bin') && log.length === 8, '요청 ' + log.length + '번');
  assert.ok(log[7].range > 0 && log[7].range <= 2000000, '이어받지 않았습니다: ' + JSON.stringify(log[7]));

  // 2-2-1) 연결이 끊겨 기다리는 동안에는 그렇게 알린다(말없이 멈춰 있으면 고장난 줄 안다). 서버가 바쁘다고 답하는 것은 끊긴 것이 아니다
  const phasesOf = async (name, query, fetchLike) => {
    const seen = [];
    const real = global.fetch;
    if (fetchLike) global.fetch = fetchLike(real);
    try {
      await run(name, query, { retryDelay: 20, onProgress: (p) => seen.at(-1) !== p.phase && seen.push(p.phase) });
    } finally {
      global.fetch = real;
    }
    return seen;
  };
  let cuts = 3;
  const cut = (real) => (...a) => (cuts-- > 0 ? Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) })) : real(...a));
  assert.deepStrictEqual(await phasesOf('b5.bin', '?t=cut', cut), ['offline', 'download', 'verify']);
  assert.deepStrictEqual(await phasesOf('b6.bin', '?drop=2000000&outage=3&t=busy'), ['download', 'verify']);

  // 2-3) 백신이 받던 조각을 잠깐 잡고 있어 쓰지 못하면(읽기 전용으로 만들어 흉내 낸다) 놓을 때까지 다시 해 본다
  const held = path.join(dir, 'b4.bin.part');
  fs.writeFileSync(held, DATA.subarray(0, 1000000));
  fs.writeFileSync(held + '.json', JSON.stringify({ url: base + '?t=held', size: DATA.length, sha256: SHA }));
  fs.chmodSync(held, 0o444);
  const later = run('b4.bin', '?t=held');
  await Promise.race([later, until(() => log.length >= 2)]);
  fs.chmodSync(held, 0o666);
  await later;
  assert.ok(same('b4.bin') && log.every((r) => r.range === 1000000), JSON.stringify(log));

  // 3) 서버가 Range 를 무시하고 처음부터 보내는 경우
  await run('c.bin', '?drop=900000&norange=1');
  assert.ok(same('c.bin'));

  // 4) 206 인데 위치가 틀리면 그 응답은 버리고 다시 시도한다(파일이 깨지지 않아야 한다)
  fs.writeFileSync(path.join(dir, 'd.bin.part'), DATA.subarray(0, 1000));
  fs.writeFileSync(path.join(dir, 'd.bin.part.json'), JSON.stringify({ url: base + '?wrongrange=1&x=1', size: DATA.length, sha256: SHA }));
  await assert.rejects(() => run('d.bin', '?wrongrange=1&x=1'), /다른 위치/);
  fs.rmSync(path.join(dir, 'd.bin.part'), { force: true });

  // 5) 체크섬 불일치 → 조각을 지우고 실패
  await assert.rejects(() => run('e.bin', '?t=5', { sha256: 'f'.repeat(64) }), /체크섬/);
  assert.ok(!fs.existsSync(path.join(dir, 'e.bin')) && !leftovers('e.bin').length);

  // 6) 404 는 다시 시도하지 않는다 / 401 은 권한 안내
  await assert.rejects(() => run('f.bin', '?status=404&always=1'), /찾을 수 없습니다/);
  assert.strictEqual(log.length, 1);
  await assert.rejects(() => run('g.bin', '?status=401&always=1'), /권한/);

  // 7) 429 한 번 뒤 성공
  await run('h.bin', '?status=429');
  assert.ok(same('h.bin') && log.length === 2);

  // 8) 받는 중 취소 → 조각이 남고, 다시 부르면 이어받는다
  const ctrl = new AbortController();
  const p = run('i.bin', '?slow=1', { signal: ctrl.signal, onProgress: (x) => x.phase === 'download' && x.completed > 1200000 && ctrl.abort() });
  await assert.rejects(() => p, (e) => e.name === 'AbortError');
  const partSize = fs.statSync(path.join(dir, 'i.bin.part')).size;
  assert.ok(partSize > 0 && partSize < DATA.length);
  await run('i.bin', '?slow=1');
  assert.ok(same('i.bin'));
  assert.ok(log[0].range > 0, '취소 뒤 이어받지 않았습니다');

  // 8-1) 다시 해 보기 전에 쉬는 동안(길면 30초) 취소해도 바로 멈추고, 받던 것을 지운다
  const stop = new AbortController();
  const paused = assert.rejects(run('i2.bin', '?status=503&always=1', { retryDelay: 20000, signal: stop.signal }), (e) => e.name === 'AbortError');
  await until(() => log.length === 1);
  await sleep(200);
  const t8 = Date.now();
  cancel(stop);
  await paused;
  assert.ok(Date.now() - t8 < 5000, '취소하고도 ' + (Date.now() - t8) + 'ms 를 더 기다렸다');
  assert.deepStrictEqual([log.length, leftovers('i2.bin')], [1, []]);

  // 9) 다른 파일의 조각이 남아 있으면 버리고 새로 받는다
  fs.writeFileSync(path.join(dir, 'j.bin.part'), Buffer.alloc(5000, 7));
  fs.writeFileSync(path.join(dir, 'j.bin.part.json'), JSON.stringify({ url: 'http://other/file', size: 1, sha256: '' }));
  await run('j.bin', '?t=9');
  assert.ok(same('j.bin') && log[0].range === null);

  server.close();

  // 10) 연결하지 못한 까닭을 풀어서 알린다: 인터넷이 끊김 / 응답 없음 / 도중에 끊김 / 백신 · 방화벽 / 보안 인증서 / 그 밖(코드 그대로)
  const { netWhy } = require('../../src/main/engine/fetchfile');
  const fetchFailed = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH']) assert.strictEqual(netWhy(fetchFailed(code)), '인터넷에 연결되어 있지 않습니다', code);
  assert.strictEqual(netWhy(fetchFailed('UND_ERR_CONNECT_TIMEOUT')), '응답이 없습니다(시간 초과)');
  assert.strictEqual(netWhy(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), '응답이 없습니다(시간 초과)');
  for (const code of ['ECONNRESET', 'UND_ERR_SOCKET']) assert.strictEqual(netWhy(fetchFailed(code)), `연결이 도중에 끊겼습니다(${code})`);
  for (const code of ['EACCES', 'EPERM']) assert.strictEqual(netWhy(fetchFailed(code)), `백신이나 방화벽이 연결을 막았습니다(${code})`);
  for (const code of ['SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
    const why = netWhy(fetchFailed(code));
    assert.ok(/^보안 인증서를 확인하지 못했습니다\. .*PC 날짜/.test(why) && why.endsWith(`(${code})`), why);
  }
  assert.strictEqual(netWhy(fetchFailed('ECONNREFUSED')), 'ECONNREFUSED');
  assert.strictEqual(netWhy(new Error('이상한 오류')), '이상한 오류');
  // 서버가 꺼져 있을 때(위에서 닫았다): 여러 번 다시 해 본 뒤 "서버에 연결하지 못했습니다: …" 로 끝난다
  await assert.rejects(
    () => run('k.bin', '?t=10', { retryDelay: 5 }),
    (e) => /^서버에 연결하지 못했습니다: /.test(e.message) && e.retry === true
  );
  // 이름 풀이 실패는 인터넷이 끊긴 것으로 알린다(망에 나가지 않게 fetch 를 잠깐 바꿔 그 오류를 흉내 낸다)
  const realFetch = global.fetch;
  let tries = 0;
  global.fetch = async () => {
    tries++;
    throw fetchFailed('ENOTFOUND');
  };
  try {
    await assert.rejects(
      () => fetchFile({ url: 'http://example.invalid/x.bin', dest: path.join(dir, 'l.bin'), retryDelay: 5 }),
      (e) => e.message === '서버에 연결하지 못했습니다: 인터넷에 연결되어 있지 않습니다'
    );
  } finally {
    global.fetch = realFetch;
  }
  assert.strictEqual(tries, 6, '끊긴 연결은 여러 번 다시 해 본 뒤에 포기한다');

  // 11) 보안 연결을 다시 서명하는 PC(백신의 "HTTPS 검사" · 회사 망): Windows 의 인증서를 한 번 더해 보고, 그 전에 보낸 요청만 다시 해 본다
  //     이 PC 의 인증서는 읽지 않는다(tls 의 두 함수를 바꿔 끼운다)
  const tls = require('tls');
  const realTls = { getCACertificates: tls.getCACertificates, setDefaultCACertificates: tls.setDefaultCACertificates };
  const file = require.resolve('../../src/main/engine/fetchfile');
  const anew = () => (delete require.cache[file], require(file)); // 아직 더해 보지 않은 처음 상태
  const unsafe = fetchFailed('SELF_SIGNED_CERT_IN_CHAIN');
  const added = [];
  tls.getCACertificates = (kind) => [kind];
  tls.setDefaultCACertificates = (list) => added.push(list.join('+'));
  try {
    const { certs } = anew();
    assert.deepStrictEqual([certs.again(fetchFailed('ECONNRESET'), false), certs.again(new Error('x'), true), certs.tried(), added], [true, true, false, []], '다른 오류는 늘 다시 해 본다');
    assert.deepStrictEqual([certs.again(unsafe, false), certs.tried(), added], [true, true, ['default+system']]);
    assert.deepStrictEqual([certs.again(unsafe, false), certs.again(unsafe, true), added.length], [true, false, 1], '더하기 전에 함께 보낸 요청은 다시, 더한 뒤에 보낸 요청은 그만');
    assert.strictEqual(certs.again(fetchFailed('ECONNRESET'), true), true);
    // 내려받기: 처음 걸리면 더하고 다시 받는다. 그래도 안 되면 여섯 번 되풀이하지 않고 까닭을 알린다
    const m = anew();
    tries = 0;
    global.fetch = async () => {
      if (++tries === 1) throw unsafe;
      return new Response(DATA);
    };
    const get = (name) => m.fetchFile({ url: 'https://example.invalid/' + name, dest: path.join(dir, name), size: DATA.length, sha256: SHA, retryDelay: 5 });
    await get('m.bin');
    assert.ok(same('m.bin') && tries === 2, String(tries));
    tries = 0;
    global.fetch = async () => {
      tries++;
      throw unsafe;
    };
    await assert.rejects(() => get('m2.bin'), /서버에 연결하지 못했습니다: 보안 인증서를 확인하지 못했습니다/);
    assert.strictEqual(tries, 1);
    // 인증서를 더할 수 없으면(그 기능이 없는 실행 환경) 다시 해 보지 않는다
    tls.setDefaultCACertificates = undefined;
    const none = anew().certs;
    assert.deepStrictEqual([none.again(unsafe, false), none.tried(), none.again(unsafe, false), none.again(fetchFailed('EPIPE'), false)], [false, true, false, true]);
  } finally {
    Object.assign(tls, realTls);
    global.fetch = realFetch;
  }

  // 12) 받을 자리: 이미 받아 둔 조각과 복사해 온 만큼은 빼고 센다 / 모자라면 얼마가 필요한지(무엇을 합친 것인지) 적는다
  const { checkSpace, renameRetry, swapDir } = require('../../src/main/engine/fetchfile');
  const fsp = fs.promises;
  const realStatfs = fsp.statfs;
  let free = 0;
  fsp.statfs = async () => ({ bavail: free, bsize: 1 });
  try {
    const at = (name, size) => ({ dest: path.join(dir, name), size });
    fs.writeFileSync(path.join(dir, 'p.bin.part'), Buffer.alloc(3000));
    fs.writeFileSync(path.join(dir, 'q.bin.part'), Buffer.alloc(900)); // 받을 것보다 큰 조각은 다른 파일의 몫을 줄여 주지 않는다
    fs.writeFileSync(path.join(dir, 'r.bin.copying'), Buffer.alloc(600)); // 가진 파일을 복사해 오는 중
    const list = [at('p.bin', 5000), at('q.bin', 400), at('r.bin', 1000)]; // 2000 + 0 + 400
    free = 2400 + 1024 ** 3; // 따로 정하지 않으면 1GB 는 남긴다
    await checkSpace(dir, list);
    free--;
    await assert.rejects(() => checkSpace(dir, list), /여유 1GB/);
    free = 2400 + 500;
    await checkSpace(dir, list, 500);
    free--;
    await assert.rejects(() => checkSpace(dir, list, 500), /디스크 공간이 부족합니다/);
    free = 2e9;
    const why = (...a) => checkSpace(dir, [at('s.bin', 3.2e9)], ...a).then(() => '', (e) => e.message);
    assert.strictEqual(await why(), '디스크 공간이 부족합니다. 필요 3.2GB + 여유 1GB, 남은 공간 2.0GB.');
    assert.strictEqual(await why(undefined, '(받는 중인 것 포함)'), '디스크 공간이 부족합니다. 필요 3.2GB(받는 중인 것 포함) + 여유 1GB, 남은 공간 2.0GB.');
    assert.strictEqual(await why(200e6), '디스크 공간이 부족합니다. 필요 3.2GB + 여유 0.2GB, 남은 공간 2.0GB.');
    fsp.statfs = () => Promise.reject(new Error('알 수 없음')); // 남은 자리를 알 수 없으면 막지 않는다
    assert.strictEqual(await why(), '');
  } finally {
    fsp.statfs = realStatfs;
  }

  // 13) 백신이 검사하는 폴더는 이름을 바꿀 수 없다(안의 파일을 열어 두면 진짜로 그렇게 된다): 놓을 때까지 기다리고, 정한 시간이 지나면 까닭을 알린다
  const folder = (name, text) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'a.dll'), text);
    return path.join(dir, name);
  };
  const read = (d) => (fs.existsSync(d) ? fs.readFileSync(path.join(d, 'a.dll'), 'utf8') : '없음');
  const hold = (d) => fs.openSync(path.join(d, 'a.dll'), 'r');
  const realRename = fsp.rename;
  // 막힌 것을 보고 나서 fn 을 부른다(다음에 다시 해 보기 전, 쉬는 동안에)
  const onHeld = (fn) => (fsp.rename = (a, b) => realRename(a, b).catch((e) => (setTimeout(fn, 50), Promise.reject(e))));
  try {
    const eng = folder('eng', 'x');
    const eng2 = path.join(dir, '.tmp-new-eng2-1798296823176'); // swapDir 가 붙이는 이름 그대로(알릴 때는 덧붙인 것을 뺀다)
    let fd = hold(eng);
    onHeld(() => fd && (fs.closeSync(fd), (fd = 0)));
    await renameRetry(eng, eng2);
    assert.deepStrictEqual([read(eng2), fs.existsSync(eng), fd], ['x', false, 0]);
    fsp.rename = realRename;
    fd = hold(eng2);
    let t = Date.now();
    await assert.rejects(
      () => renameRetry(eng2, eng2.replace('new-eng2', 'old-eng2'), { limit: 600 }),
      (e) => /^(EPERM|EBUSY|EACCES)$/.test(e.code) && /^다른 프로그램\(백신 등\)이 파일을 잡고 있어 .* · eng2\)$/.test(e.message)
    );
    assert.ok(Date.now() - t < 8000, Date.now() - t + 'ms 뒤에야 그만두었다');
    const ctrl13 = new AbortController();
    onHeld(() => ((t = Date.now()), ctrl13.abort()));
    await assert.rejects(() => renameRetry(eng2, eng2 + 'b', { limit: 30000, signal: ctrl13.signal }), (e) => e.name === 'AbortError');
    assert.ok(Date.now() - t < 5000, '취소하고도 ' + (Date.now() - t) + 'ms 를 더 기다렸다');
    fsp.rename = realRename;
    fs.closeSync(fd);
    await assert.rejects(() => renameRetry(path.join(dir, 'gone'), eng), (e) => e.code === 'ENOENT'); // 잠긴 것이 아니면 기다리지 않는다

    // 14) 새 폴더로 바꿔 놓기(엔진 설치): 쓰던 것은 새것이 제자리에 놓일 때까지 잃지 않는다. 임시 폴더도 남지 않는다
    const final = path.join(dir, 'engines', 'b2');
    const made = (text) => folder('engines/made', text);
    const now = () => [read(final), fs.readdirSync(path.dirname(final))];
    await swapDir(made('1'), final); // 처음 놓기
    assert.deepStrictEqual(now(), ['1', ['b2']]);
    await swapDir(made('2'), final);
    assert.deepStrictEqual(now(), ['2', ['b2']]);
    // 백신이 새 폴더를 잡고 있는 동안에는 쓰던 것이 제자리에 있다
    fd = hold(made('3'));
    let during = '';
    onHeld(() => fd && ((during = read(final)), fs.closeSync(fd), (fd = 0)));
    await swapDir(path.join(dir, 'engines', 'made'), final);
    assert.deepStrictEqual([during, now()], ['2', ['3', ['b2']]]);
    // 쓰던 것을 치운 뒤에 새것을 놓지 못하면 되돌린다
    fsp.rename = (a, b) => (b === final && a.includes('.tmp-new-') ? Promise.reject(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })) : realRename(a, b));
    await assert.rejects(() => swapDir(made('4'), final), /EIO/);
    assert.deepStrictEqual(now(), ['3', ['b2']]);
    // 쓰던 엔진이 아직 돌고 있어 기다리는 중에 취소했다
    const ctrl14 = new AbortController();
    fd = hold(final);
    onHeld(() => ((t = Date.now()), ctrl14.abort()));
    await assert.rejects(() => swapDir(made('5'), final, { signal: ctrl14.signal }), (e) => e.name === 'AbortError');
    assert.ok(Date.now() - t < 10000, '취소하고도 ' + (Date.now() - t) + 'ms 를 더 기다렸다');
    fs.closeSync(fd);
    assert.deepStrictEqual(now(), ['3', ['b2']]);
  } finally {
    fsp.rename = realRename;
  }

  fs.rmSync(dir, { recursive: true, force: true });

  console.log('OK: 내려받기 19가지 상황 확인 (정상, 끊김 이어받기, Range 무시, 잘못된 위치, 체크섬, 404/401, 429, 취소 후 이어받기, 남의 조각, 연결 실패 안내, 보안 인증서, 받을 자리, 잠긴 폴더, 새 폴더로 바꿔 놓기)');
})().catch((e) => {
  console.error('FAIL:', e);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(1);
});

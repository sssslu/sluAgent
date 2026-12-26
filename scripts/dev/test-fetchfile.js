// 확인: engine/fetchfile.js 의 이어받기·재시도·체크섬·취소. 이 스크립트가 띄우는 로컬 서버만 쓴다(인터넷 접속 없음).
//   node scripts/dev/test-fetchfile.js
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { listen } = require('./media-fakes');
const { fetchFile } = require('../../src/main/engine/fetchfile');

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchfile-test-'));
  const run = (name, query, extra = {}) => {
    log.length = 0;
    return fetchFile({ url: base + query, dest: path.join(dir, name), size: DATA.length, sha256: SHA, retryDelay: 40, ...extra });
  };
  const same = (name) => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, name))).digest('hex') === SHA;
  const leftovers = (name) => fs.readdirSync(dir).filter((f) => f.startsWith(name + '.'));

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

  // 2-1) 받을 때마다 끊기지만 조금씩 나아간다 → 횟수(6번)를 넘겨도 끝까지 받는다
  await run('b2.bin', '?drop=300000&always=1', { retryDelay: 5 });
  assert.ok(same('b2.bin') && log.length > 6, '요청 ' + log.length + '번');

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

  // 9) 다른 파일의 조각이 남아 있으면 버리고 새로 받는다
  fs.writeFileSync(path.join(dir, 'j.bin.part'), Buffer.alloc(5000, 7));
  fs.writeFileSync(path.join(dir, 'j.bin.part.json'), JSON.stringify({ url: 'http://other/file', size: 1, sha256: '' }));
  await run('j.bin', '?t=9');
  assert.ok(same('j.bin') && log[0].range === null);

  server.close();

  // 10) 연결하지 못한 까닭을 풀어서 알린다: 인터넷이 끊김 / 응답 없음 / 그 밖(코드 그대로)
  const { netWhy } = require('../../src/main/engine/fetchfile');
  const fetchFailed = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH']) assert.strictEqual(netWhy(fetchFailed(code)), '인터넷에 연결되어 있지 않습니다', code);
  assert.strictEqual(netWhy(fetchFailed('UND_ERR_CONNECT_TIMEOUT')), '응답이 없습니다(시간 초과)');
  assert.strictEqual(netWhy(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), '응답이 없습니다(시간 초과)');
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

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('OK: 내려받기 10가지 상황 확인 (정상, 끊김 이어받기, Range 무시, 잘못된 위치, 체크섬, 404/401, 429, 취소 후 이어받기, 남의 조각, 연결 실패 안내)');
})().catch((e) => {
  console.error('FAIL:', e);
  process.exit(1);
});

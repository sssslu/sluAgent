// 확인: 웹 도구(src/main/web.js) — 내부 주소 차단, 페이지 받기(압축 · 리다이렉트 · 크기 제한 · 시간 초과 · 중지),
//   검색 서비스에 닿지 않을 때, 이미 나온 주소인지 견주기, HTML → 글.
//   node scripts/dev/test-web.js
// 인터넷 접속 없음: 이 스크립트가 띄우는 로컬 서버만 쓴다(주소 검사는 시험용 옵션으로 끈다).
const dns = require('dns');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const assert = require('assert');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { listen } = require('./media-fakes');
process.env.SLUAGENT_HOME = process.env.OLLAMA_MODELS = path.join(os.tmpdir(), 'sluagent-web-test-home'); // 실제 앱 폴더를 보지 않게(만들지는 않는다)
const web = require('../../src/main/web');
const { get, isPrivateAddress, guardedLookup } = web._test;

let n = 0;
const ok = (what) => console.log(`  ✓ ${what}`) || n++;
const fails = async (p) => {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('오류가 나야 하는데 나지 않았다');
};

const BIG = Buffer.alloc(4 * 1024 * 1024, 0x61);
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const html = '<html><head><title>t</title></head><body><p>안녕하세요 본문</p></body></html>';
  if (u.pathname === '/plain') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  if (u.pathname === '/gzip') return res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' }).end(zlib.gzipSync(html));
  if (u.pathname === '/br') return res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'br' }).end(zlib.brotliCompressSync(html));
  if (u.pathname === '/hop1') return res.writeHead(302, { Location: '/hop2' }).end();
  if (u.pathname === '/hop2') return res.writeHead(301, { Location: 'plain' }).end();
  if (u.pathname === '/loop') return res.writeHead(302, { Location: '/loop' }).end();
  if (u.pathname === '/big') return res.writeHead(200, { 'Content-Type': 'text/plain' }).end(BIG);
  if (u.pathname === '/bomb') return res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' }).end(zlib.gzipSync(Buffer.alloc(40 * 1024 * 1024, 0x62)));
  if (u.pathname === '/cut') {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': 1000 });
    res.write('partial');
    return setTimeout(() => res.destroy(), 100);
  }
  if (u.pathname === '/slow') return; // 답하지 않는다
  res.writeHead(404).end('nope');
});

(async () => {
  console.log('내부 주소');
  const internal = ['127.0.0.1', '127.9.9.9', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:192.168.0.1', '::ffff:c0a8:1', '::ffff:a9fe:a9fe', '::7f00:1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', 'ff02::1', 'not-an-address', ''];
  const open = ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '198.18.0.1', '223.255.255.255', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808'];
  for (const a of internal) assert.strictEqual(isPrivateAddress(a), true, a + ' 는 내부 주소로 봐야 한다');
  for (const a of open) assert.strictEqual(isPrivateAddress(a), false, a + ' 는 공개 주소로 봐야 한다');
  ok(`내부 주소 ${internal.length}가지를 막고 공개 주소 ${open.length}가지는 연다`);

  for (const url of ['http://127.0.0.1/', 'http://localhost:8080/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]:8080/', 'http://[::ffff:7f00:1]/', 'http://[::ffff:192.168.0.1]/', 'http://[::ffff:a9fe:a9fe]/', 'http://2130706433/', 'http://0x7f.1/', 'http://192.168.0.1/admin', 'http://printer.local/', 'ftp://example.com/', 'http://user:pw@8.8.8.8/', 'file:///C:/Windows/win.ini']) {
    const e = await fails(web.assertPublic(url));
    assert(e.blocked, url + ' 는 막혀야 한다');
  }
  assert.strictEqual((await web.assertPublic('http://8.8.8.8/x')).hostname, '8.8.8.8');
  ok('주소 창에 쓰는 여러 표기([::ffff:127.0.0.1], 2130706433, 0x7f.1 …)를 모두 막는다');

  const viaLookup = await new Promise((resolve) => guardedLookup(false)('localhost', { all: true }, (err) => resolve(err)));
  assert(viaLookup && viaLookup.blocked, '접속 직전의 이름 풀이에서도 내부 주소를 막아야 한다');
  const allowed = await new Promise((resolve) => guardedLookup(true)('localhost', { all: true }, (err, list) => resolve(err || list)));
  assert(Array.isArray(allowed) && allowed.length, '시험용 옵션이면 통과');
  ok('접속할 때 푼 주소가 내부 주소면 접속하지 않는다(답을 바꾸는 DNS 대비)');

  console.log('페이지 받기');
  await listen(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const local = { allowLocal: true };

  const blocked = await fails(get(base + '/plain'));
  assert(blocked.blocked, '옵션 없이는 이 PC 의 서버에 접속하지 않아야 한다');
  ok('앱이 쓰는 길로는 이 PC 의 서버를 열 수 없다');

  for (const p of ['/plain', '/gzip', '/br']) {
    const r = await get(base + p, local);
    assert.strictEqual(r.status, 200);
    assert(r.buf.toString('utf8').includes('안녕하세요 본문'), p);
    assert(r.type.startsWith('text/html'));
  }
  ok('그대로 · gzip · brotli 로 온 본문을 읽는다');

  let r = await get(base + '/hop1', local);
  assert(r.status === 200 && r.url === base + '/plain', r.url);
  let e = await fails(get(base + '/loop', local));
  assert(/리다이렉트/.test(e.message), e.message);
  ok('리다이렉트를 따라가고(상대 주소 포함), 끝없이 돌면 그만둔다');

  r = await get(base + '/big', local);
  assert(r.buf.length >= 3 * 1024 * 1024 && r.buf.length < 3.3 * 1024 * 1024, '크기 ' + r.buf.length);
  r = await get(base + '/bomb', local);
  assert(r.buf.length >= 3 * 1024 * 1024 && r.buf.length < 3.3 * 1024 * 1024, '압축을 푼 크기로 세야 한다: ' + r.buf.length);
  ok('본문은 3MB 까지만 읽는다(압축을 푼 크기 기준)');

  r = await get(base + '/cut', local);
  assert.strictEqual(r.buf.toString(), 'partial');
  ok('받다가 끊기면 받은 데까지 쓴다');

  r = await get(base + '/none', local);
  assert.strictEqual(r.status, 404);
  let t = Date.now();
  e = await fails(get(base + '/slow', { ...local, timeout: 600 }));
  assert(e.message === '시간 초과' && Date.now() - t < 3000, e.message);
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 200);
  t = Date.now();
  e = await fails(get(base + '/slow', { ...local, signal: ctrl.signal }));
  assert(e.message === '사용자가 중지함' && Date.now() - t < 3000, e.message);
  e = await fails(get('http://127.0.0.1:9/', { ...local, timeout: 5000 }));
  assert(/연결하지 못했습니다|시간 초과/.test(e.message), e.message);
  ok('시간 초과 · 중지 · 연결 실패를 알기 쉬운 말로 돌려준다');
  await new Promise((res) => server.close(res));

  console.log('검색');
  // 밖으로 나가는 길을 모두 바꿔 끼운다: 검색 서비스(fetch)는 닿지 않고, 위키백과(https)는 정해 둔 답을 준다
  const real = { fetch: global.fetch, lookup: dns.promises.lookup, request: https.request };
  const wiki = JSON.stringify({ query: { search: [{ title: '하나', snippet: '<span>첫</span> 문서' }, { title: '둘', snippet: '' }, { title: '셋', snippet: '' }] } });
  dns.promises.lookup = async () => [{ address: '8.8.8.8', family: 4 }];
  https.request = (u, o, cb) => {
    assert.strictEqual(u.hostname, 'ko.wikipedia.org');
    setImmediate(cb, Object.assign(Readable.from([Buffer.from(wiki)]), { statusCode: 200, headers: {}, complete: true }));
    return Object.assign(new EventEmitter(), { end() {} });
  };
  try {
    for (const [code, why] of [['ECONNRESET', '연결이 도중에 끊겼습니다(ECONNRESET)'], ['ENOTFOUND', '인터넷에 연결되어 있지 않습니다'], ['EACCES', '백신이나 방화벽이 연결을 막았습니다(EACCES)']]) {
      global.fetch = () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code } }));
      const found = await web.search('시험', { key: 'test-key' });
      assert.strictEqual(found.note, `ollama.com 에 연결하지 못했습니다: ${why} → 위키백과만 검색했습니다.`);
      assert.deepStrictEqual([found.engine, found.results.map((x) => x.title)], ['위키백과', ['하나', '둘', '셋']]);
      assert(web.formatSearch(found).includes(`(위키백과)\n※ ${found.note}:`), web.formatSearch(found));
    }
    dns.promises.lookup = () => Promise.reject(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
    e = await fails(web.search('시험', { key: 'test-key' }));
    assert.strictEqual(e.message, '주소를 찾을 수 없습니다: ko.wikipedia.org');
  } finally {
    global.fetch = real.fetch;
    dns.promises.lookup = real.lookup;
    https.request = real.request;
  }
  ok('검색 서비스에 닿지 않으면 까닭을 한국어로 적고("fetch failed" 가 아니라) 위키백과에서 찾는다');

  console.log('이미 나온 주소인지 견주기');
  // 이미 나온 주소는 승인 없이 연다. 뒷부분의 대소문자만 다른 주소를 같은 것으로 치면, 그 차이로 바깥에 정보를 실어 보낼 수 있다
  const seen = web.normUrl('https://example.com/Docs/a?id=aBcD');
  for (const u of ['https://example.com/docs/a?id=aBcD', 'https://example.com/Docs/A?id=aBcD', 'https://example.com/Docs/a?id=abcd', 'https://example.com/Docs/a?ID=aBcD', 'https://example.com/Docs/a', 'https://example.com/Docs/a//?id=aBcD', 'http://example.com/Docs/a?id=aBcD', 'https://example.com:8443/Docs/a?id=aBcD']) assert.notStrictEqual(web.normUrl(u), seen, u);
  for (const u of ['HTTPS://Example.COM/Docs/a?id=aBcD', ' https://example.com:443/Docs/a?id=aBcD#part ', 'https://example.com/Docs/a/?id=aBcD']) assert.strictEqual(web.normUrl(u), seen, u);
  assert.deepStrictEqual([web.normUrl('https://example.com'), web.normUrl('https://example.com/'), web.normUrl('주소가 아님')], ['https://example.com', 'https://example.com', '']);
  ok('서버 이름만 대소문자를 가리지 않는다. 경로와 물음표 뒤는 한 글자만 달라도 다른 주소다');

  console.log('HTML → 글');
  const page =
    '<!doctype html><html><head><title>시험 &amp; 제목</title><style>p{color:red}</style><script>var a = "<p>no</p>";</script></head>' +
    '<body><nav><a href="/">메뉴</a></nav><!-- 주석 <p>숨김</p> -->' +
    '<main><h1 class="x">큰 제목</h1><p>첫 문단 <b>굵게</b> 그리고 <a href="x">링크</a>.</p><ul><li>하나</li><li class="y">둘</li></ul>' +
    '<table><tr><th>이름</th><th>값</th></tr><tr><td>a</td><td>1</td></tr></table><button type="button">누르기</button><p>줄<br/>바꿈 &lt;b&gt;</p></main>' +
    '<footer>바닥글</footer></body></html>';
  let h = web.htmlToText(page);
  assert.strictEqual(h.title, '시험 & 제목');
  for (const want of ['# 큰 제목', '첫 문단 굵게 그리고 링크.', '- 하나', '- 둘', '이름 | 값 |', 'a | 1 |', '줄\n바꿈 <b>']) assert(h.text.includes(want), `"${want}" 가 있어야 한다:\n${h.text}`);
  for (const not of ['메뉴', '숨김', 'var a', '누르기', '바닥글', 'color']) assert(!h.text.includes(not), `"${not}" 는 없어야 한다:\n${h.text}`);
  ok('제목 · 문단 · 목록 · 표 · 줄바꿈을 글로 바꾸고 메뉴 · 스크립트 · 주석 · 버튼은 뺀다');

  const long = '<html><head><title>긴 글</title></head><body><div>옆 광고</div><article><h2>기사</h2>' + '<p>본문 문장입니다.</p>'.repeat(120) + '</article><div>아래 광고</div></body></html>';
  h = web.htmlToText(long);
  assert(h.text.startsWith('# 기사') && !h.text.includes('광고'), h.text.slice(0, 80));
  ok('본문 영역(article · main)이 있으면 그 안만 쓴다');

  h = web.htmlToText('<head><title>닫는 태그 없는 head<body><p>본문은 남아야 한다</p>');
  assert(h.text.includes('본문은 남아야 한다'), h.text);
  h = web.htmlToText('a < b 그리고 <p>문단</p> 끝에 < 하나');
  assert(h.text.includes('문단') && h.text.includes('끝에 < 하나'), h.text);
  ok('닫는 태그가 빠진 HTML 에서도 본문을 잃지 않는다');

  // 예전 정규식이 길이의 제곱으로 느려지던 입력들(80KB 에 2초, 3MB 면 수십 분). 지금은 길이에 비례해야 한다.
  const N = 3 * 1024 * 1024;
  const rep = (unit) => unit.repeat(Math.ceil(N / unit.length)).slice(0, N);
  const cases = { '<': rep('<'), '<!--': rep('<!-- x '), '<button ': rep('<button '), '<title ': rep('<title '), '<article ': rep('<article '), '<h1 ': rep('<h1 '), '<li ': rep('<li x '), '<script>': rep('<script>a'), '</p': rep('</p '), '<br ': rep('<br  ') };
  let worst = 0;
  for (const [name, input] of Object.entries(cases)) {
    const c0 = process.cpuUsage(); // 흐른 시간이 아니라 쓴 시간: 다른 프로그램이 CPU 를 다 쓰고 있어도 같은 값이 나온다
    web.htmlToText(input);
    const ms = Math.round(process.cpuUsage(c0).user / 1000);
    worst = Math.max(worst, ms);
    assert(ms < 4000, `"${name}" 를 3MB 채운 페이지에 ${ms}ms 걸렸다`);
  }
  ok(`닫히지 않은 표시로 가득 찬 3MB 페이지 ${Object.keys(cases).length}가지도 금방 끝난다 (가장 오래 걸린 것 ${worst}ms)`);

  console.log(`\n${n}개 통과`);
})().catch((e) => {
  console.error('\n실패:', e.message);
  try {
    server.close();
  } catch {}
  process.exitCode = 1;
});

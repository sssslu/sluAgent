// 확인: 짧은 답을 받는 요청(src/main/request.js) — 잠깐의 일은 다시 물어보고, 요청 제한은 지키고, 닿지 않는 서버를 오래 붙들지 않는다.
//   node scripts/dev/test-request.js
//   앱과 같은 실행 환경으로(보안 연결을 다루는 부분이 Node 와 다르다):
//     ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe scripts/dev/test-request.js
// 인터넷 접속 없음: 이 스크립트가 띄우는 로컬 서버만 쓴다. 제한이 풀리기를 실제로 1초씩 기다리는 시험이 둘 있다.
const fs = require('fs');
const os = require('os');
const net = require('net');
const dns = require('dns');
const tls = require('tls');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const assert = require('assert');
const { listen } = require('./media-fakes');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sluagent-request-test-'));
process.env.SLUAGENT_HOME = tmp;
process.env.OLLAMA_MODELS = path.join(tmp, 'no-ollama');
const request = require('../../src/main/request');
const { WAITS, blocked, down } = request._test;
WAITS.splice(0, WAITS.length, 10, 20, 30); // 다시 물어보기까지 쉬는 시간을 줄인다

// 주소마다 내줄 답을 차례로 적어 둔다(다 쓰면 마지막 것을 되풀이한다)
//   'cut' 답하지 않고 끊기 · 'half' 본문을 반만 보내고 끊기 · 'mute' 답하지 않기 · [상태, 머리말, 본문, 늦추는 시간(ms)]
const plan = {};
const hits = []; // 서버가 받은 요청 { path, at, headers }
const seen = (p) => hits.filter((h) => h.path === p);
const server = http.createServer((req, res) => {
  const steps = plan[req.url] || [[404]];
  const step = steps[Math.min(seen(req.url).length, steps.length - 1)];
  hits.push({ path: req.url, at: Date.now(), headers: req.headers });
  if (step === 'mute') return;
  if (step === 'cut') return req.socket.destroy();
  if (step === 'half') {
    res.writeHead(200, { 'Content-Length': 100 });
    res.write('{"ok":');
    return setTimeout(() => res.destroy(), 20);
  }
  const [status, headers = {}, body = '{"ok":true}', late = 0] = step;
  setTimeout(() => {
    res.writeHead(status, headers);
    res.end(body);
  }, late);
});

let n = 0;
const ok = async (name, fn) => {
  hits.length = 0;
  blocked.clear();
  down.clear();
  await fn();
  n++;
  console.log('  ✓ ' + name);
};
let asked = 0; // fetch 를 부른 횟수
const realFetch = global.fetch;
global.fetch = (...a) => (asked++, realFetch(...a));

let base = '';
let host = '';
const ask = (p, opts) => ((asked = 0), request.getJson(base + p, opts));
const fails = (job) => job.then(() => assert.fail('오류가 나야 하는데 나지 않았다'), (e) => e);
const until = async (cond) => {
  for (const t0 = Date.now(); !cond(); ) {
    if (Date.now() - t0 > 20000) throw new Error('기다리던 일이 일어나지 않는다: ' + cond);
    await new Promise((r) => setTimeout(r, 5));
  }
};

// 시험용 인증서를 그 자리에서 만든다: ca 를 주면 그것이 서명한 127.0.0.1 서버의 것, 없으면 새 인증 기관의 것
function makeCert(cn, ca) {
  const OID = { name: [85, 4, 3], ecdsaSha256: [42, 134, 72, 206, 61, 4, 3, 2], altNames: [85, 29, 17], authority: [85, 29, 19] };
  const der = (tag, ...parts) => {
    const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
    const n = body.length;
    return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]);
  };
  const seq = (...parts) => der(0x30, ...parts);
  const name = (text) => seq(der(0x31, seq(der(6, OID.name), der(12, text))));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithm = seq(der(6, OID.ecdsaSha256));
  const extension = ca ? seq(der(6, OID.altNames), der(4, seq(der(0x87, [127, 0, 0, 1])))) : seq(der(6, OID.authority), der(4, seq(der(1, [255]))));
  const dates = seq(der(0x17, '200101000000Z'), der(0x17, '491231235959Z'));
  const body = seq(der(0xa0, der(2, [2])), der(2, [ca ? 2 : 1]), algorithm, name(ca ? ca.cn : cn), dates, name(cn), publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, seq(extension)));
  const whole = seq(body, algorithm, der(3, [0], crypto.sign('sha256', body, ca ? ca.privateKey : privateKey)));
  return { cn, privateKey, key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: `-----BEGIN CERTIFICATE-----\n${whole.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n` };
}

(async () => {
  await listen(server);
  host = `127.0.0.1:${server.address().port}`;
  base = 'http://' + host;

  console.log('잠깐의 일');
  await ok('끊긴 연결 · 도중에 끊긴 본문 · 5xx 는 다시 물어 답을 받는다', async () => {
    plan['/cut'] = ['cut', [200]];
    assert.deepStrictEqual([await ask('/cut'), asked], [{ ok: true }, 2]);
    plan['/half'] = ['half', [200]];
    assert.deepStrictEqual([await ask('/half'), asked], [{ ok: true }, 2]);
    plan['/5xx'] = [[502], [500], [200]];
    assert.deepStrictEqual([await ask('/5xx', { accept: 'application/vnd.github+json' }), asked], [{ ok: true }, 3]);
    const h = seen('/5xx')[2].headers;
    assert.ok(/^sluAgent\//.test(h['user-agent']) && h.accept === 'application/vnd.github+json', JSON.stringify(h));
  });
  await ok('답이 없으면 정해 둔 시간에 놓고 다시 묻는다', async () => {
    plan['/mute'] = ['mute', [200]];
    assert.deepStrictEqual([await ask('/mute', { timeout: 1500 }), asked], [{ ok: true }, 2]);
  });
  await ok('세 번까지만 해 보고(더 달라면 더), 까닭을 알기 쉬운 말로 알린다', async () => {
    plan['/cut3'] = ['cut'];
    let e = await fails(ask('/cut3'));
    assert.ok(/^연결이 도중에 끊겼습니다\(/.test(e.message), e.message);
    assert.deepStrictEqual([asked, e.transient, e.status, e.wait], [3, true, 0, 0]);
    down.clear();
    plan['/mute3'] = ['mute'];
    e = await fails(ask('/mute3', { timeout: 200 }));
    assert.deepStrictEqual([asked, e.message, e.transient], [3, '응답이 없습니다(시간 초과)', true]);
    down.clear();
    plan['/bad4'] = [[502]];
    e = await fails(ask('/bad4', { tries: 4 }));
    assert.deepStrictEqual([asked, e.message, e.transient, e.status], [4, 'HTTP 502', true, 502]);
  });
  await ok('404 · 401 · 그냥 403 은 다시 묻지 않는다', async () => {
    for (const status of [404, 401, 403]) {
      plan['/no' + status] = [[status], [200]];
      const e = await fails(ask('/no' + status));
      assert.deepStrictEqual([asked, e.message, e.transient, e.status], [1, 'HTTP ' + status, false, status]);
    }
    assert.deepStrictEqual([blocked.size, down.size], [0, 0]);
  });
  await ok('JSON 으로 읽을 수 없는 답은 잠깐의 일로 친다(공용 와이파이의 로그인 화면 등)', async () => {
    plan['/html'] = [[200, { 'Content-Type': 'text/html' }, '<html>로그인하세요</html>']];
    const e = await fails(ask('/html'));
    assert.deepStrictEqual([e.message, e.transient, e.status], ['서버가 보낸 답을 읽지 못했습니다', true, 0]);
    assert.strictEqual(await request.getText(base + '/html'), '<html>로그인하세요</html>');
  });

  console.log('요청 제한');
  await ok('429 의 Retry-After 만큼 기다렸다가 다시 묻는다', async () => {
    plan['/retry'] = [[429, { 'Retry-After': '1' }], [200]];
    assert.deepStrictEqual(await ask('/retry'), { ok: true });
    const [a, b] = seen('/retry');
    assert.ok(seen('/retry').length === 2 && b.at - a.at >= 900, `${b.at - a.at}ms 만에 다시 물었다`);
  });
  await ok('Hugging Face 의 RateLimit 머리말은 남은 횟수가 0 일 때만 믿는다', async () => {
    plan['/hf0'] = [[429, { RateLimit: '"api";r=0;t=1' }], [200]];
    assert.deepStrictEqual(await ask('/hf0'), { ok: true });
    const [a, b] = seen('/hf0');
    assert.ok(b.at - a.at >= 900, `${b.at - a.at}ms 만에 다시 물었다`);
    // 아직 남아 있으면(r>0) t 는 기다릴 시간이 아니다: 보통 때처럼 조금 쉬었다가 다시 묻고, 막아 두지도 않는다
    blocked.clear();
    plan['/hf9'] = [[429, { RateLimit: 'api;r=9;t=200' }], [200]];
    assert.deepStrictEqual([await ask('/hf9'), asked, blocked.size], [{ ok: true }, 2, 0]);
    plan['/hf9-403'] = [[403, { RateLimit: 'api;r=9;t=200' }]];
    assert.strictEqual((await fails(ask('/hf9-403'))).status, 403);
    // 멀쩡한 답에 붙어 온 것(방금 마지막 한 번을 썼다)은 막을 까닭이 아니다
    plan['/hf-last'] = [[200, { RateLimit: 'api;r=0;t=200' }]];
    assert.deepStrictEqual([await ask('/hf-last'), await ask('/hf-last'), blocked.size], [{ ok: true }, { ok: true }, 0]);
  });
  await ok('GitHub 의 풀리는 시각은 서버의 시계로 잰다(PC 의 시계가 세 시간 틀려도 같다)', async () => {
    for (const hours of [3, -3, 0]) {
      const now = Math.floor(Date.now() / 1000) + hours * 3600;
      const p = '/github' + hours;
      plan[p] = [[403, { Date: new Date(now * 1000).toUTCString(), 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(now + 100) }]];
      blocked.clear();
      const e = await fails(ask(p));
      assert.deepStrictEqual([asked, e.status, e.transient, e.wait, e.message], [1, 429, true, 100000, '요청이 너무 많아 서버가 잠시 막았습니다. 2분 뒤에 다시 해 주세요'], hours + '시간');
      assert.ok(Math.abs(blocked.get(host) - Date.now() - 100000) < 20000);
    }
    // 횟수가 남아 있는데 온 403 은 제한이 아니다(GitHub 는 이 머리말을 늘 붙인다)
    blocked.clear();
    plan['/github57'] = [[403, { 'X-RateLimit-Remaining': '57', 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 100) }]];
    const e = await fails(ask('/github57'));
    assert.deepStrictEqual([e.status, e.transient, blocked.size], [403, false, 0]);
  });
  await ok('5분까지의 제한: 그동안 그 서버에는 묻지 않고 바로 알린다 · 다른 서버에는 묻는다', async () => {
    plan['/limit'] = [[429, { 'Retry-After': '300' }]];
    plan['/fine'] = [[200]];
    const t0 = Date.now();
    let e = await fails(ask('/limit'));
    assert.deepStrictEqual([asked, e.wait], [1, 300000], '길게 막혔으면 붙들고 기다리지 않는다');
    e = await fails(ask('/fine'));
    assert.deepStrictEqual([asked, e.message, e.status, e.transient], [0, '요청이 너무 많아 서버가 잠시 막았습니다. 5분 뒤에 다시 해 주세요', 429, true]);
    assert.ok(e.wait > 250000 && e.wait <= 300000, String(e.wait));
    assert.ok(Date.now() - t0 < 10000, '바로 끝나야 한다');
    assert.deepStrictEqual(await request.getJson(`http://localhost:${server.address().port}/fine`), { ok: true });
    blocked.set(host, Date.now() - 1); // 시간이 지났다
    assert.deepStrictEqual(await ask('/fine'), { ok: true });
  });
  await ok('짧은 제한: 기다렸다가 다시 묻는 요청은 그사이 다른 요청이 걸린 제한 때문에 버려지지 않는다', async () => {
    plan['/early'] = [[429, { 'Retry-After': '1' }], [200]];
    plan['/late'] = [[429, { 'Retry-After': '1' }, '{}', 400], [200]]; // 함께 물었는데 답이 0.4초 늦게 온다: 막아 두는 시간이 그만큼 늘어난다
    assert.deepStrictEqual(await Promise.all([ask('/early'), ask('/late')]), [{ ok: true }, { ok: true }]);
    assert.deepStrictEqual([seen('/early').length, seen('/late').length], [2, 2]);
  });
  await ok('뒤에서 하는 일(patient)은 처음 묻는 것이어도 짧은 제한이 풀리기를 기다린다. 긴 제한이면 바로 알린다', async () => {
    plan['/fine'] = [[200]];
    blocked.set(host, Date.now() + 700);
    const t0 = Date.now();
    assert.strictEqual((await fails(ask('/fine'))).status, 429, '사용자가 기다리는 일은 바로 알린다');
    assert.deepStrictEqual(await ask('/fine', { patient: true }), { ok: true });
    assert.ok(Date.now() - t0 >= 650, `${Date.now() - t0}ms 만에 물었다`);
    blocked.set(host, Date.now() + 240000);
    assert.deepStrictEqual([(await fails(ask('/fine', { patient: true }))).status, asked], [429, 0]);
  });
  await ok('5분보다 긴 제한은 막아 두지 않는다(그사이 다른 인터넷으로 옮겼을 수 있다)', async () => {
    plan['/hour'] = [[429, { 'Retry-After': '2400' }], [200]];
    const e = await fails(ask('/hour'));
    assert.deepStrictEqual([asked, e.wait, e.message, blocked.size], [1, 2400000, '요청이 너무 많아 서버가 잠시 막았습니다. 40분 뒤에 다시 해 주세요', 0]);
    assert.deepStrictEqual([await ask('/hour'), asked], [{ ok: true }, 1]);
  });
  await ok('503 의 Retry-After 도 지키되, 1분을 기다리라면 기다리지 않고 알린다', async () => {
    plan['/busy'] = [[503, { 'Retry-After': '60' }], [200]];
    const e = await fails(ask('/busy'));
    assert.deepStrictEqual([asked, e.message, e.transient, e.wait, blocked.size, down.size], [1, 'HTTP 503', true, 60000, 0, 0]);
    assert.deepStrictEqual(await ask('/busy'), { ok: true });
  });
  await ok('기다릴 시간을 사람 말로 적는다', async () => {
    assert.deepStrictEqual([1, 1000, 1001, 90000, 90001, 3600000].map(request.span), ['1초', '1초', '2초', '90초', '2분', '60분']);
  });

  console.log('닿지 않는 서버 · 취소');
  await ok('방금 닿지 않은 서버에는 1분 동안 한 번씩만 묻는다(목록 81개가 저마다 다시 기다리지 않게) · 답이 오면 풀린다', async () => {
    plan['/gone'] = [[502], [502], [502], [502], [200], [502]];
    plan['/gone2'] = ['cut'];
    await fails(ask('/gone'));
    assert.strictEqual(asked, 3);
    assert.ok(down.get(host) - Date.now() > 40000 && down.get(host) - Date.now() <= 60000);
    await fails(ask('/gone2'));
    assert.strictEqual(asked, 1, '같은 서버의 다른 주소도 한 번만');
    await fails(ask('/gone'));
    assert.strictEqual(asked, 1);
    assert.deepStrictEqual([await ask('/gone'), asked, down.size], [{ ok: true }, 1, 0]);
    await fails(ask('/gone'));
    assert.strictEqual(asked, 3, '답이 온 뒤에는 다시 세 번');
    down.set(host, Date.now() - 1); // 1분이 지났다
    await fails(ask('/gone'));
    assert.strictEqual(asked, 3);
  });
  await ok('취소: 쉬는 중에도, 답을 기다리는 중에도 바로 끝난다', async () => {
    plan['/pause'] = [[429, { 'Retry-After': '30' }]];
    plan['/wait'] = ['mute'];
    for (const [p, ready] of [['/pause', () => blocked.size], ['/wait', () => seen('/wait').length]]) {
      const ctrl = new AbortController();
      const job = fails(ask(p, { signal: ctrl.signal }));
      await until(ready);
      await new Promise((r) => setTimeout(r, 50)); // 쉬기 시작할 틈
      const t0 = Date.now();
      ctrl.abort();
      const e = await job;
      assert.ok(Date.now() - t0 < 5000, p + ': 취소하고도 ' + (Date.now() - t0) + 'ms 를 더 기다렸다');
      assert.deepStrictEqual([e.name, e.message, asked, seen(p).length], ['AbortError', '취소됨', 1, 1], p);
      blocked.clear();
    }
    const e = await fails(ask('/fine', { signal: AbortSignal.abort() })); // 묻기 전에 이미 취소했다
    assert.deepStrictEqual([e.name, seen('/fine').length, down.size], ['AbortError', 0, 0]);
  });

  console.log('이 PC 의 사정');
  await ok('보안 연결을 다시 서명하는 PC(백신의 HTTPS 검사 · 회사 망): Windows 의 인증서를 한 번 더하고, 함께 물어본 것까지 다시 묻는다', async () => {
    const ca = makeCert('Test Antivirus Root');
    const start = async ({ key, cert }) => {
      const s = https.createServer({ key, cert }, (req, res) => res.end('{"ok":true}'));
      await listen(s);
      return { url: `https://127.0.0.1:${s.address().port}/`, close: () => (s.close(), s.closeAllConnections()) };
    };
    const known = await start(makeCert('127.0.0.1', ca));
    const unknown = await start(makeCert('127.0.0.1', makeCert('Unknown Root')));
    // 이 PC 의 인증서는 읽지 않는다: Windows 에는 위의 인증 기관 하나만 등록되어 있다고 하자
    const real = tls.getCACertificates;
    const read = [];
    tls.getCACertificates = (kind) => (read.push(kind), kind === 'system' ? [ca.cert] : real(kind));
    try {
      asked = 0;
      assert.deepStrictEqual(await Promise.all([request.getJson(known.url), request.getJson(known.url)]), [{ ok: true }, { ok: true }]);
      assert.deepStrictEqual([asked, read], [4, ['default', 'system']]);
      asked = 0;
      const e = await fails(request.getJson(unknown.url));
      assert.ok(/^보안 인증서를 확인하지 못했습니다\. .*\([A-Z_]+\)$/.test(e.message), e.message);
      assert.deepStrictEqual([asked, e.transient, read.length], [1, false, 2], '더한 뒤에도 안 되면 되풀이하지 않는다');
    } finally {
      tls.getCACertificates = real;
      known.close();
      unknown.close();
    }
  });
  await ok('목록 갱신을 저절로 다시 해 보기(again.js): 실패하면 1 · 5 · 20분, 일부만이면 정해 둔 만큼. 멈춘 뒤에도 앱이 계속 돌면 되살아난다', async () => {
    const real = [global.setTimeout, global.clearTimeout];
    const planned = new Map();
    let id = 0;
    global.setTimeout = (fn, ms) => (planned.set(++id, { fn, ms }), id);
    global.clearTimeout = (t) => planned.delete(t);
    try {
      let answer = () => Promise.reject(new Error('안 됨'));
      const seenAuto = [];
      const list = require('../../src/main/again').again(async ({ auto }) => (seenAuto.push(auto), answer()), { partial: (x) => x === '일부', waits: [20, 60, 180] });
      const minutes = () => [...planned.values()].map((t) => t.ms / 60000);
      const go = (o) => list.run(o).catch(() => {});
      const waits = [];
      for (let i = 0; i < 4; i++) {
        await go();
        waits.push(...minutes());
      }
      assert.deepStrictEqual(waits, [1, 5, 20, 20]);
      answer = async () => '일부';
      const [t] = planned.values();
      planned.clear();
      await t.fn();
      await new Promise(setImmediate);
      assert.deepStrictEqual([seenAuto.at(-1), minutes(), list.planned()], [true, [20], true], '저절로 한 것도 다음을 정해 둔다');
      answer = async () => '전부';
      await go();
      assert.deepStrictEqual([minutes(), list.planned()], [[], false]);
      list.stop(); // 앱을 끄려다(업데이트 설치) 못 껐다
      answer = () => Promise.reject(new Error('안 됨'));
      await go();
      assert.deepStrictEqual(minutes(), [1], '멈춘 뒤로는 다시 해 보지 않는다');
      list.stop();
      assert.deepStrictEqual([minutes(), list.planned()], [[], false]);
    } finally {
      [global.setTimeout, global.clearTimeout] = real;
    }
  });
  await ok('IPv6 가 통하지 않는 PC: IPv4 주소부터, 주소 하나에 2초까지 기다린다', async () => {
    assert.deepStrictEqual([dns.getDefaultResultOrder(), net.getDefaultAutoSelectFamilyAttemptTimeout()], ['ipv4first', 2000]);
  });

  server.close();
  server.closeAllConnections();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${n}개 통과`);
})().catch((e) => {
  console.error('FAIL:', e);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
});

// 짧은 답을 받는 요청(GitHub · Hugging Face · LMArena 의 API). 큰 파일은 engine/fetchfile.js 가 받는다.
// 잠깐의 일(끊김 · 시간 초과 · 5xx · 429)은 조금 쉬었다가 다시 해 본다. 예전에는 한 번만 물어서, 와이파이가 한 번 튀거나
// 서버가 502 를 한 번 내면 그대로 "실패"가 되었다.
//   getText(url, { accept, timeout, tries, patient, signal }) → 글     getJson(…) → JSON
//   오류: { message: 화면에 보일 까닭, transient: 조금 뒤에는 될 수 있는가, status: HTTP 상태, wait: 기다리라고 한 시간(ms) }
const dns = require('dns');
const net = require('net');
const { UA } = require('./useragent');
const { abortError, sleep } = require('./abort');
const { netWhy, certs } = require('./engine/fetchfile');

// 주소가 여럿인 서버에서 Node 는 주소마다 0.25초만 기다리고 마지막 주소에만 끝까지 기다린다. IPv6 주소가 있지만 IPv6 가 통하지 않는 PC 에서는
// huggingface.co 의 마지막 주소가 IPv6 라서, 연결이 0.25초를 넘기면 쓸 수 있는 IPv4 를 전부 버리고 실패했다.
net.setDefaultAutoSelectFamilyAttemptTimeout(2000);
dns.setDefaultResultOrder('ipv4first');

const WAITS = [1000, 3000, 8000];
const TOTAL_MS = 45000; // 이만큼 지났으면 더 해 보지 않는다
const DOWN_MS = 60000;
const BLOCK_MS = 5 * 60000;
const blocked = new Map(); // 서버 → 이때까지 묻지 않는다(요청 제한에 걸렸다)
const down = new Map(); // 서버 → 이때까지는 한 번씩만 물어본다(방금 여러 번 해도 닿지 않았다 — 목록 81개가 저마다 다시 기다리지 않게)

const fail = (message, more) => Object.assign(new Error(message), { transient: false, status: 0, wait: 0, ...more });
const span = (ms) => (ms > 90000 ? Math.ceil(ms / 60000) + '분' : Math.max(1, Math.ceil(ms / 1000)) + '초');
const limited = (ms) => fail(`요청이 너무 많아 서버가 잠시 막았습니다${ms ? `. ${span(ms)} 뒤에 다시 해 주세요` : ''}`, { status: 429, transient: true, wait: ms });

// 몇 초 뒤에 다시 오라고 했는가: Retry-After(초) · Hugging Face 의 RateLimit("api";r=0;t=212) · GitHub 의 X-RateLimit-Reset(시각)
// (두 서버 모두 이 머리말을 멀쩡한 답에도 늘 붙인다 — 남은 횟수가 0 일 때만 믿는다. 시각은 서버의 시계로 잰다: PC 의 시계는 틀릴 수 있다)
function askedWait(res) {
  if (![403, 429, 503].includes(res.status)) return 0;
  const h = (k) => (res.headers && res.headers.get && res.headers.get(k)) || '';
  const hf = /r=(\d+);\s*t=(\d+)/.exec(h('ratelimit'));
  const sec = Number(h('retry-after')) || (hf && Number(hf[1]) === 0 && Number(hf[2])) || (h('x-ratelimit-remaining') === '0' && Number(h('x-ratelimit-reset')) - (Date.parse(h('date')) || Date.now()) / 1000) || 0;
  return Math.max(0, sec) * 1000;
}

async function getText(url, { accept = 'application/json', timeout = 20000, tries = 3, patient = false, signal } = {}) {
  const host = new URL(url).host;
  const until = Date.now() + TOTAL_MS;
  for (let n = 1; ; n++) {
    let err;
    const left = (blocked.get(host) || 0) - Date.now();
    if (left > 0) {
      // 처음 묻는 것이면 바로 알린다. 이미 기다렸다가 다시 묻는 것이거나 뒤에서 하는 일(patient)이면, 곧 풀릴 때는 더 기다린다
      if ((n === 1 && !patient) || Date.now() + left > until) throw limited(left);
      await sleep(left + 20, signal);
    }
    const before = certs.tried();
    try {
      const limit = AbortSignal.timeout(timeout);
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept }, redirect: 'follow', signal: signal ? AbortSignal.any([limit, signal]) : limit });
      if (res.ok) {
        const text = await res.text();
        down.delete(host);
        return text;
      }
      if (res.body && res.body.cancel) res.body.cancel().catch(() => {}); // 읽지 않을 답: 연결을 놓는다
      const wait = askedWait(res);
      if (res.status === 429 || (res.status === 403 && wait)) {
        // GitHub 는 한 시간까지도 기다리라고 한다: 그것은 여기서 막아 두지 않는다(그사이 다른 인터넷으로 옮겨 다시 눌렀을 수 있다)
        if (wait && wait <= BLOCK_MS) blocked.set(host, Date.now() + wait);
        err = limited(wait);
      } else err = fail(`HTTP ${res.status}`, { status: res.status, transient: res.status >= 500 || res.status === 408, wait });
    } catch (e) {
      if (signal && signal.aborted) throw abortError('취소됨');
      err = fail(netWhy(e), { transient: certs.again(e, before), cause: e });
    }
    const wait = err.wait || WAITS[n - 1] || 8000;
    const stop = n >= tries || Date.now() + wait > until || down.get(host) > Date.now();
    if (err.transient && stop && !err.wait) down.set(host, Date.now() + DOWN_MS);
    if (!err.transient || stop) throw err;
    await sleep(wait, signal);
  }
}

async function getJson(url, opts) {
  const text = await getText(url, opts);
  try {
    return JSON.parse(text);
  } catch {
    throw fail('서버가 보낸 답을 읽지 못했습니다', { transient: true });
  }
}

module.exports = { getText, getJson, span, _test: { blocked, down, WAITS } };

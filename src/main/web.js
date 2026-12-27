// 웹 도구: 검색(공식 API) + 페이지 읽기(HTML → 글자)
// - 내부망·이 PC(localhost) 주소는 열지 않는다.
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

const { UA } = require('./useragent');
const { netWhy } = require('./engine/fetchfile');

const MAX_BODY_BYTES = 3 * 1024 * 1024;
const MAX_PAGE_CHARS = 9000;
const MAX_RESULTS = 6;

// ---------- 공통 ----------
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', hellip: '…', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', bull: '•', times: '×', deg: '°' };

function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return ' ';
      try {
        return String.fromCodePoint(n);
      } catch {
        return ' ';
      }
    }
    const v = NAMED[code.toLowerCase()];
    return v === undefined ? m : v;
  });
}

// ---------- HTML 을 한 번만 훑는 도구들 ----------
// 예전에는 /<[^>]*>/g, /<!--[\s\S]*?-->/g 같은 정규식을 썼다. 닫는 표시가 없는 '<' 나 '<!--' 가 많이 든 페이지에서는
// 여는 표시마다 글 끝까지 다시 훑어서 걸리는 시간이 길이의 제곱으로 늘었다(80KB 에 2초, 3MB 면 수십 분).
// 그동안 창 전체가 멈추고 중지도 듣지 않았다. 아래 함수들은 앞에서 뒤로 한 번만 지나간다.

// 태그를 하나씩 넘겨 주며(fn(태그 이름, 닫는 태그인가) → 그 자리에 넣을 글) 나머지 글을 잇는다.
// '<' 뒤에 '>' 가 없으면 거기서부터는 글자로 둔다.
function replaceTags(s, fn) {
  const out = [];
  let i = 0;
  for (;;) {
    const a = s.indexOf('<', i);
    if (a < 0) break;
    const b = s.indexOf('>', a + 1);
    if (b < 0) break;
    out.push(s.slice(i, a));
    if (fn) {
      const m = /^(\/?)([a-zA-Z][a-zA-Z0-9]*)/.exec(s.slice(a + 1, a + 24));
      if (m) out.push(fn(m[2].toLowerCase(), !!m[1]));
    }
    i = b + 1;
  }
  out.push(s.slice(i));
  return out.join('');
}

// <!-- … --> 를 지운다. 닫히지 않은 주석은 그대로 둔다.
function dropComments(s) {
  const out = [];
  let i = 0;
  for (;;) {
    const a = s.indexOf('<!--', i);
    if (a < 0) break;
    const b = s.indexOf('-->', a + 4);
    if (b < 0) break;
    out.push(s.slice(i, a), ' ');
    i = b + 3;
  }
  out.push(s.slice(i));
  return out.join('');
}

// <이름 …> … </이름> 을 통째로 지운다(여는 태그에서 가장 가까운 닫는 태그까지). 닫는 태그가 없으면 그대로 둔다.
function dropElements(s, names) {
  const open = new RegExp(`<(${names.join('|')})\\b`, 'gi');
  const dead = new Set(); // 이 뒤로는 닫는 태그가 없는 이름(다시 찾지 않는다)
  const out = [];
  let i = 0;
  let m;
  while ((m = open.exec(s))) {
    const name = m[1].toLowerCase();
    if (dead.has(name)) continue;
    const close = new RegExp(`</${name}>`, 'gi');
    close.lastIndex = m.index;
    const c = close.exec(s);
    if (!c) {
      dead.add(name);
      continue;
    }
    out.push(s.slice(i, m.index), ' ');
    i = c.index + c[0].length;
    open.lastIndex = i;
  }
  out.push(s.slice(i));
  return out.join('');
}

// <이름 …> 과 </이름> 사이의 글. first 면 처음 것, 아니면 가장 긴 것.
function innerOf(s, name, first) {
  const open = new RegExp(`<${name}\\b`, 'gi');
  const close = new RegExp(`</${name}>`, 'gi');
  let best = '';
  let m;
  while ((m = open.exec(s))) {
    const gt = s.indexOf('>', m.index);
    if (gt < 0) break;
    close.lastIndex = gt + 1;
    const c = close.exec(s);
    if (!c) break;
    if (first) return s.slice(gt + 1, c.index);
    if (c.index - gt - 1 > best.length) best = s.slice(gt + 1, c.index);
    open.lastIndex = c.index + c[0].length;
  }
  return best;
}

const stripTags = (s) => decodeEntities(replaceTags(String(s), null)).replace(/\s+/g, ' ').trim();

// 이 PC · 내부망 · 특수 용도 주소. IPv4 를 IPv6 안에 적는 표기(::ffff:127.0.0.1, ::ffff:7f00:1)도 같은 표로 걸러진다
// (예전 검사는 점으로 적은 꼴만 알아봐서, 주소 창에 [::ffff:127.0.0.1] 이라고 쓰면 통과했다).
const internalNet = new net.BlockList();
for (const [addr, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 3],
])
  internalNet.addSubnet(addr, bits, 'ipv4');
for (const [addr, bits] of [
  ['::', 96], // ::, ::1, 그리고 IPv4 를 그대로 넣는 옛 표기
  ['fc00::', 7], // 사설
  ['fe80::', 9], // 링크 · 사이트 로컬
  ['ff00::', 8], // 멀티캐스트
])
  internalNet.addSubnet(addr, bits, 'ipv6');

function isPrivateAddress(ip) {
  const family = net.isIP(String(ip));
  if (!family) return true; // 주소가 아닌 것은 믿지 않는다
  try {
    return internalNet.check(String(ip), family === 6 ? 'ipv6' : 'ipv4');
  } catch {
    return true;
  }
}

// http(s) 이고, 공개 인터넷 주소인지 확인
async function assertPublic(urlStr) {
  try {
    return await checkPublic(urlStr);
  } catch (e) {
    e.blocked = true;
    throw e;
  }
}

async function checkPublic(urlStr) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    throw new Error('올바른 주소가 아닙니다: ' + urlStr);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('http/https 주소만 열 수 있습니다.');
  if (u.username || u.password) throw new Error('계정 정보가 들어 있는 주소는 열 수 없습니다.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^localhost$/i.test(host) || /\.(local|localhost|internal|lan|home)$/i.test(host)) throw new Error('이 PC나 내부망 주소는 열 수 없습니다.');
  let addrs;
  if (net.isIP(host)) addrs = [{ address: host }];
  else {
    try {
      addrs = await dns.promises.lookup(host, { all: true });
    } catch {
      throw new Error('주소를 찾을 수 없습니다: ' + host);
    }
  }
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw new Error('이 PC나 내부망 주소는 열 수 없습니다.');
  return u;
}

// 접속할 때 이름을 주소로 푸는 자리. 여기서 나온 주소로 곧바로 접속하므로, 여기서 검사하면 "검사한 주소" 와 "접속한 주소" 가 같다.
// 예전에는 미리 한 번 풀어서 검사하고(checkPublic) 접속할 때 다시 풀었다. 그 사이에 답을 바꾸는 DNS
// (처음에는 공개 주소, 다음에는 127.0.0.1)를 쓰면 공유기 설정 화면이나 이 PC 의 다른 프로그램에 닿을 수 있었다.
function guardedLookup(allowLocal) {
  return (hostname, options, cb) => {
    if (typeof options === 'function') {
      cb = options;
      options = {};
    }
    dns.lookup(hostname, options, (err, address, family) => {
      if (err) return cb(err);
      const list = Array.isArray(address) ? address : [{ address }];
      if (!allowLocal && (!list.length || list.some((a) => isPrivateAddress(a.address)))) {
        const e = new Error('이 PC나 내부망 주소는 열 수 없습니다.');
        e.blocked = true;
        return cb(e);
      }
      cb(null, address, family);
    });
  };
}

function openOnce(u, headers, signal, allowLocal) {
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'GET', headers, agent: false, signal, lookup: guardedLookup(allowLocal) }, resolve);
    req.on('error', reject);
    req.end();
  });
}

// 본문은 정해진 크기까지만 읽는다(압축을 푼 뒤의 크기로 센다)
function readBody(res, limit) {
  return new Promise((resolve, reject) => {
    const enc = String(res.headers['content-encoding'] || '').toLowerCase();
    let stream = res;
    if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
    else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
    else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      res.destroy();
      resolve(Buffer.concat(chunks));
    };
    const fail = (e) => {
      if (done) return;
      if (size) return finish(); // 받다가 끊겼으면 받은 데까지 쓴다
      done = true;
      reject(e);
    };
    stream.on('data', (c) => {
      chunks.push(c);
      size += c.length;
      if (size >= limit) finish();
    });
    stream.on('end', finish);
    stream.on('error', fail);
    if (stream !== res) res.on('error', fail);
    res.on('close', () => {
      if (!res.complete) fail(new Error('연결이 끊겼습니다'));
    });
  });
}

// 시간 제한과 사용자의 중지를 한 신호로 묶는다. 다 쓰면 end() 를 부른다
function deadline(signal, timeout) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('시간 초과')), timeout);
  const onAbort = () => ctrl.abort(new Error('사용자가 중지함'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: ctrl.signal,
    end() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    },
  };
}

// 리다이렉트를 직접 따라가며 매 단계 주소를 검사한다.
// allowLocal 은 시험용이다(이 PC 의 시험 서버로 접속) — 앱에서 부르는 길(fetchPage · search)에서는 줄 수 없다.
async function get(urlStr, { signal, timeout = 20000, accept, allowLocal = false } = {}) {
  const limit = deadline(signal, timeout);
  const headers = {
    'User-Agent': UA,
    Accept: accept || 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
    'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.7',
    'Accept-Encoding': 'gzip, br',
  };
  try {
    let url = urlStr;
    for (let hop = 0; hop < 6; hop++) {
      const u = allowLocal ? new URL(url) : await assertPublic(url);
      if (limit.signal.aborted) throw limit.signal.reason;
      const res = await openOnce(u, headers, limit.signal, allowLocal);
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.destroy();
        url = new URL(res.headers.location, u).href;
        continue;
      }
      const buf = await readBody(res, MAX_BODY_BYTES);
      return { status, url: u.href, type: String(res.headers['content-type'] || '').toLowerCase(), buf };
    }
    throw new Error('리다이렉트가 너무 많습니다.');
  } catch (e) {
    if (limit.signal.aborted && limit.signal.reason instanceof Error) throw limit.signal.reason;
    if (e && !e.blocked && e.code) {
      // 연결 단계의 오류(영문 코드)를 풀어 쓴다
      const why = /^E(NOTFOUND|AI_AGAIN)$/.test(e.code) ? '주소를 찾을 수 없습니다' : /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(e.code) ? '사이트의 보안 인증서를 확인할 수 없습니다' : '사이트에 연결하지 못했습니다';
      throw new Error(`${why} (${e.code})`);
    }
    throw e;
  } finally {
    limit.end();
  }
}

function decodeBody(buf, type) {
  let cs = (/charset=["']?([\w-]+)/i.exec(type) || [])[1];
  if (!cs) {
    const head = buf.subarray(0, 4096).toString('latin1');
    cs = (/<meta[^>]+charset=["']?\s*([\w-]+)/i.exec(head) || [])[1];
  }
  try {
    return new TextDecoder(cs || 'utf-8').decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

// ---------- 검색 ----------
// 검색 사이트 화면을 긁어 오는 방식은 쓰지 않는다(검색 엔진이 자동 접속을 막거나 엉뚱한 결과를 돌려준다).
//  - 키가 있으면: Ollama 웹 검색 API (웹 전체)   https://docs.ollama.com/capabilities/web-search
//  - 키가 없으면: 위키백과 검색 API (백과사전 문서만)
const OLLAMA_API = (process.env.OLLAMA_WEB_API || 'https://ollama.com').replace(/\/+$/, '');

async function postJson(url, body, { key, signal, timeout = 20000 } = {}) {
  const limit = deadline(signal, timeout);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: limit.signal,
      headers: { 'Content-Type': 'application/json', 'User-Agent': UA, ...(key ? { Authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, json };
  } catch (e) {
    if (limit.signal.aborted && limit.signal.reason instanceof Error) throw limit.signal.reason;
    throw new Error('ollama.com 에 연결하지 못했습니다: ' + netWhy(e)); // 예전에는 "fetch failed" 가 그대로 보였다
  } finally {
    limit.end();
  }
}

const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

async function searchOllama(q, key, signal) {
  const r = await postJson(OLLAMA_API + '/api/web_search', { query: q, max_results: MAX_RESULTS }, { key, signal });
  if (r.status === 401 || r.status === 403) throw new Error('Ollama API 키가 거부되었습니다(웹 검색 설정에서 키를 확인하세요)');
  if (r.status !== 200) throw new Error(`Ollama 웹 검색 실패(HTTP ${r.status})`);
  const list = Array.isArray(r.json && r.json.results) ? r.json.results : [];
  return list.filter((x) => x && /^https?:\/\//i.test(String(x.url || ''))).map((x) => ({ title: oneLine(x.title) || String(x.url), url: String(x.url), snippet: oneLine(x.content) }));
}

async function searchWikipedia(q, signal) {
  // 한글이 들어 있으면 한국어판부터, 결과가 적으면 영어판도 본다
  const langs = /[\uac00-\ud7a3]/.test(q) ? ['ko', 'en'] : ['en'];
  const out = [];
  for (const lang of langs) {
    const api = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&format=json&utf8=1&srlimit=${MAX_RESULTS}&srprop=snippet&srsearch=${encodeURIComponent(q)}`;
    const r = await get(api, { signal, timeout: 15000, accept: 'application/json' });
    if (r.status !== 200) throw new Error(`위키백과 검색 실패(HTTP ${r.status})`);
    let j = null;
    try {
      j = JSON.parse(r.buf.toString('utf8'));
    } catch {}
    for (const hit of (j && j.query && j.query.search) || []) {
      out.push({ title: hit.title, url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(hit.title).replace(/ /g, '_'))}`, snippet: stripTags(hit.snippet || '') });
    }
    if (out.length >= 3) break;
  }
  return out;
}

// key = Ollama API 키(없으면 위키백과만 검색)
async function search(query, { signal, key } = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!q) throw new Error('query 가 필요합니다.');
  let results = null;
  let engine = '';
  let note = '';
  if (key) {
    try {
      results = await searchOllama(q, key, signal);
      engine = '웹 전체';
    } catch (e) {
      if (signal && signal.aborted) throw e;
      note = String(e.message || e) + ' → 위키백과만 검색했습니다.';
    }
  }
  if (!results) {
    results = await searchWikipedia(q, signal);
    engine = '위키백과';
  }
  const seen = new Set();
  results = results.filter((x) => x.title && !seen.has(x.url) && seen.add(x.url)).slice(0, MAX_RESULTS);
  if (!results.length) {
    const err = new Error('검색 결과가 없습니다.');
    err.empty = true;
    err.engine = engine;
    throw err;
  }
  return { query: q, engine, results, note };
}

function formatSearch(r) {
  const lines = r.results.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}${x.snippet ? '\n   ' + x.snippet.slice(0, 600) : ''}`);
  return `"${r.query}" 검색 결과 ${r.results.length}건 (${r.engine})${r.note ? '\n※ ' + r.note : ''}:\n\n` + lines.join('\n\n');
}

// ---------- 페이지 읽기 ----------
const BLOCK_END = new Set(['p', 'div', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'ul', 'ol', 'table', 'blockquote', 'pre', 'dd', 'dt', 'figcaption']);

// 남은 태그를 글의 모양(제목 · 목록 · 줄바꿈 · 표 칸)으로 바꾼다
function tagToText(name, closing) {
  if (closing) return name === 'td' || name === 'th' ? ' | ' : BLOCK_END.has(name) ? '\n\n' : '';
  if (name === 'br') return '\n';
  if (name === 'li') return '\n- ';
  return /^h[1-6]$/.test(name) ? '\n\n# ' : '';
}

function htmlToText(html) {
  let s = String(html);
  const title = stripTags(innerOf(s, 'title', true));
  s = dropElements(dropComments(s), ['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'head', 'select', 'button']);
  // 본문 영역이 따로 있으면 그 안만 쓴다
  let best = '';
  for (const tag of ['article', 'main']) {
    const inner = innerOf(s, tag, false);
    if (inner.length > best.length) best = inner;
  }
  if (best.length > 1500) s = best;
  else s = dropElements(s, ['nav', 'header', 'footer', 'aside', 'form']);
  s = replaceTags(s, tagToText);
  s = decodeEntities(s)
    .replace(/[ \t\f\v\u00A0]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .map((l) => (/^[-|•·>#\s]+$/.test(l) ? '' : l)) // 내용 없이 기호만 남은 줄
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text: s };
}

// 긴 글은 앞부분 + 검색어와 관련 있는 문단만 골라 정해진 길이에 맞춘다
function excerpt(text, limit, hint) {
  if (text.length <= limit) return { text, cut: false };
  const terms = [...new Set(String(hint || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2))].slice(0, 12);
  const paras = text.split(/\n{2,}/);
  const headBudget = Math.floor(limit * (terms.length ? 0.3 : 1));
  const keep = new Set();
  let used = 0;
  let i = 0;
  for (; i < paras.length && used + paras[i].length <= headBudget; i++) {
    keep.add(i);
    used += paras[i].length + 2;
  }
  if (!keep.size) return { text: text.slice(0, limit), cut: true };
  if (terms.length) {
    const scored = [];
    for (let j = i; j < paras.length; j++) {
      const low = paras[j].toLowerCase();
      const score = terms.reduce((n, t) => n + (low.includes(t) ? 1 : 0), 0);
      if (score > 0 && paras[j].length > 20) scored.push({ j, score });
    }
    scored.sort((a, b) => b.score - a.score || a.j - b.j);
    for (const { j } of scored) {
      if (used + paras[j].length > limit) continue;
      keep.add(j);
      used += paras[j].length + 2;
    }
    // 관련 문단이 없으면 그냥 앞에서부터 채운다
    for (let j = i; j < paras.length && scored.length === 0 && used + paras[j].length <= limit; j++) {
      keep.add(j);
      used += paras[j].length + 2;
    }
  }
  const out = [];
  let prev = -1;
  for (const j of [...keep].sort((a, b) => a - b)) {
    if (prev >= 0 && j !== prev + 1) out.push('[…]');
    out.push(paras[j]);
    prev = j;
  }
  return { text: out.join('\n\n'), cut: true };
}

// 위키백과 문서는 본문만 주는 공식 API 로 읽는다(메뉴·언어 목록 없이, 정보 상자는 포함)
const WIKI_HOST = /^([a-z-]+)\.(?:m\.)?wikipedia\.org$/i;
const WIKI_TAIL = /^# (각주|주석|참고 문헌|참고 자료|외부 링크|같이 보기|References|Notes|Citations|External links|See also|Further reading)\s*$/m;

async function fetchWikipedia(u, signal) {
  const lang = WIKI_HOST.exec(u.hostname)[1];
  const title = decodeURIComponent(u.pathname.slice('/wiki/'.length));
  const api = `https://${lang}.wikipedia.org/w/api.php?action=parse&format=json&formatversion=2&redirects=1&prop=text&page=${encodeURIComponent(title)}`;
  const r = await get(api, { signal, accept: 'application/json' });
  let j = null;
  try {
    j = JSON.parse(r.buf.toString('utf8'));
  } catch {}
  if (r.status !== 200 || !j || !j.parse || typeof j.parse.text !== 'string') throw new Error('위키백과 문서를 찾지 못했습니다: ' + title);
  // 각주 번호와 [편집] 링크를 지운다
  const html = j.parse.text.replace(/<sup\b[^>]*class="[^"]*reference[^"]*"[\s\S]*?<\/sup>/gi, '').replace(/<span class="mw-editsection"[\s\S]*?<\/span>\s*<\/span>/gi, '');
  let text = htmlToText(html).text.replace(/\[(편집|edit)\]/g, '');
  // 각주·외부 링크 같은 꼬리 부분은 버린다
  const tail = text.search(WIKI_TAIL);
  if (tail > 500) text = text.slice(0, tail).trim();
  return { url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(j.parse.title).replace(/ /g, '_'))}`, title: j.parse.title + ' - 위키백과', text };
}

async function fetchDirect(url, signal) {
  const target = await assertPublic(url);
  if (WIKI_HOST.test(target.hostname) && target.pathname.startsWith('/wiki/') && target.pathname.length > 6) return fetchWikipedia(target, signal);
  const r = await get(url, { signal });
  if (r.status >= 400) throw new Error(`페이지를 열지 못했습니다 (HTTP ${r.status}). 사이트가 자동 접속을 막았을 수 있습니다. 다른 검색 결과를 열어 보세요.`);
  const type = r.type;
  if (type && !/(text\/|json|xml|javascript)/.test(type)) throw new Error(`글자로 읽을 수 없는 형식입니다 (${type.split(';')[0]}).`);
  const raw = decodeBody(r.buf, type);
  const isHtml = /html/.test(type) || /^\s*<(!doctype|html)/i.test(raw);
  const { title, text } = isHtml ? htmlToText(raw) : { title: '', text: raw.trim() };
  if (text.length < 80) throw new Error('읽을 수 있는 본문이 거의 없습니다. 스크립트로만 그려지는 페이지일 수 있습니다. 다른 검색 결과를 열어 보세요.');
  return { url: r.url, title, text };
}

async function fetchViaOllama(url, key, signal) {
  const u = await assertPublic(url);
  const r = await postJson(OLLAMA_API + '/api/web_fetch', { url: u.href }, { key, signal, timeout: 30000 });
  const text = String((r.json && r.json.content) || '').trim();
  if (r.status !== 200 || text.length < 80) throw new Error('Ollama 웹 읽기 실패');
  return { url: u.href, title: oneLine(r.json.title), text };
}

async function fetchPage(url, { signal, hint, key } = {}) {
  const target = String(url || '').trim();
  let page;
  try {
    page = await fetchDirect(target, signal);
  } catch (e) {
    // 주소 자체가 막힌 경우(내부망 등)나 중지한 경우에는 다른 경로로 다시 시도하지 않는다
    if (!key || e.blocked || (signal && signal.aborted)) throw e;
    try {
      page = await fetchViaOllama(target, key, signal);
    } catch {
      throw e;
    }
  }
  const ex = excerpt(page.text, MAX_PAGE_CHARS, hint);
  return { url: page.url, title: page.title, text: ex.text, total: page.text.length, cut: ex.cut };
}

function formatPage(p) {
  return `${p.title ? p.title + '\n' : ''}${p.url}\n${p.cut ? `(전체 ${p.total}자 중 일부만 표시)\n` : ''}\n${p.text}`;
}

// 글 안의 http(s) 주소 (승인 없이 열어도 되는 주소를 모을 때 쓴다)
function urlsIn(text) {
  return (String(text || '').match(/https?:\/\/[^\s<>"'`\]]+/g) || []).map((raw) => {
    let u = raw.replace(/[.,;:!?]+$/, '');
    // 주소 안의 괄호(위키백과 등)는 살리고, 문장을 닫는 괄호만 떼어 낸다
    while (u.endsWith(')') && u.split('(').length < u.split(')').length) u = u.slice(0, -1);
    return u;
  });
}

// 검색 결과 글(formatSearch 가 만든 것)에서 각 결과의 주소만 뽑는다 — 번호가 붙은 제목 줄 바로 아랫줄.
// 요약 글 안에 적힌 주소는 넣지 않는다. 요약은 그 페이지가 정하는 글이라, 거기 적힌 주소까지 "이미 나온 주소" 로 치면
// 페이지가 원하는 주소를 승인 없이 열게 만들 수 있다.
function resultUrls(text) {
  const out = [];
  const re = /^\d+\. [^\n]*\n {3}(https?:\/\/\S+)$/gm;
  let m;
  while ((m = re.exec(String(text || '')))) out.push(m[1]);
  return out;
}

// 이미 나온 주소인지 견줄 때 쓰는 모양. 서버 이름만 대소문자를 가리지 않는다(new URL 이 맞춰 준다). 뒷부분까지 소문자로 견주면
// 이미 나온 주소의 글자를 크게 작게 바꾸는 것만으로, 승인 없이 바깥에 정보를 실어 보낼 수 있다
function normUrl(u) {
  try {
    const x = new URL(String(u).trim());
    x.hash = '';
    return x.origin + x.pathname.replace(/\/$/, '') + x.search;
  } catch {
    return '';
  }
}

// _test: 시험 스크립트(scripts/dev/test-web.js)가 쓰는 안쪽 함수. 앱에서는 쓰지 않는다.
module.exports = { search, formatSearch, fetchPage, formatPage, urlsIn, resultUrls, normUrl, htmlToText, excerpt, assertPublic, _test: { get, isPrivateAddress, guardedLookup } };

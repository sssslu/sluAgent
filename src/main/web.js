// 웹 도구: 검색(공식 API) + 페이지 읽기(HTML → 글자)
// - 내부망·이 PC(localhost) 주소는 열지 않는다.
const dns = require('dns');
const net = require('net');

const UA = 'sluAgent/0.5 (local desktop app; web search for a local LLM)';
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

const stripTags = (s) => decodeEntities(String(s).replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v === '::' || v === '::1') return true;
  if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
  return /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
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

// 리다이렉트를 직접 따라가며 매 단계 주소를 검사한다
async function get(urlStr, { signal, timeout = 20000, accept } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('시간 초과')), timeout);
  const onAbort = () => ctrl.abort(new Error('사용자가 중지함'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    let url = urlStr;
    for (let hop = 0; hop < 6; hop++) {
      const u = await assertPublic(url);
      const res = await fetch(u.href, {
        redirect: 'manual',
        signal: ctrl.signal,
        headers: { 'User-Agent': UA, Accept: accept || 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5', 'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.7' },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        url = new URL(res.headers.get('location'), u).href;
        try {
          await res.body?.cancel();
        } catch {}
        continue;
      }
      // 본문은 정해진 크기까지만 읽는다
      const chunks = [];
      let size = 0;
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          size += value.length;
          if (size >= MAX_BODY_BYTES) {
            try {
              await reader.cancel();
            } catch {}
            break;
          }
        }
      }
      return { status: res.status, url: u.href, type: (res.headers.get('content-type') || '').toLowerCase(), buf: Buffer.concat(chunks) };
    }
    throw new Error('리다이렉트가 너무 많습니다.');
  } catch (e) {
    if (ctrl.signal.aborted && ctrl.signal.reason instanceof Error) throw ctrl.signal.reason;
    throw e;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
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
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('시간 초과')), timeout);
  const onAbort = () => ctrl.abort(new Error('사용자가 중지함'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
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
    if (ctrl.signal.aborted && ctrl.signal.reason instanceof Error) throw ctrl.signal.reason;
    throw e;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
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
function htmlToText(html) {
  let s = String(html);
  const title = stripTags((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(s) || [])[1] || '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg|template|iframe|head|select|button)\b[\s\S]*?<\/\1>/gi, ' ');
  // 본문 영역이 따로 있으면 그 안만 쓴다
  let best = '';
  for (const tag of ['article', 'main']) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
    let m;
    while ((m = re.exec(s))) if (m[1].length > best.length) best = m[1];
  }
  if (best.length > 1500) s = best;
  else s = s.replace(/<(nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ');
  s = s
    .replace(/<h[1-6]\b[^>]*>/gi, '\n\n# ')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|h[1-6]|tr|ul|ol|table|blockquote|pre|dd|dt|figcaption)>/gi, '\n\n')
    .replace(/<[^>]*>/g, '');
  s = decodeEntities(s)
    .replace(/[ \t\f\v ]+/g, ' ')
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

function normUrl(u) {
  try {
    const x = new URL(String(u).trim());
    x.hash = '';
    return (x.origin + x.pathname.replace(/\/+$/, '') + x.search).toLowerCase();
  } catch {
    return '';
  }
}

module.exports = { search, formatSearch, fetchPage, formatPage, urlsIn, normUrl, htmlToText, excerpt, assertPublic };

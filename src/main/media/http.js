// 이 PC 에서 띄운 엔진 서버(127.0.0.1)에 보내는 요청. 큰 응답(이미지 · 영상 · 소리)을 통째로 받아야 해서 http 모듈을 쓴다.
const http = require('http');
const { abortError } = require('../abort');

const MAX_BODY = 2 * 1024 ** 3; // 응답 하나의 한계(영상 한 편). 이보다 크면 뭔가 잘못된 것이다

// 응답 JSON 을 푼다. 큰 base64 값(영상 · 소리)은 글자로 만들지 않고 바로 바이트(Buffer)로 푼다:
// 글 하나의 한계(512MB)를 넘는 결과(10분짜리 노래를 넷으로 나눈 것)도 받고, 메모리도 덜 쓴다
const BIG = 4 << 20;
function parseJson(buf) {
  if (buf.length < BIG) return JSON.parse(buf.toString('utf8'));
  const blobs = [];
  const parts = [];
  let from = 0;
  let i = buf.indexOf(34);
  while (i >= 0) {
    let j = i + 1;
    for (;;) {
      j = buf.indexOf(34, j);
      if (j < 0) return JSON.parse(buf.toString('utf8'));
      let n = 0;
      while (buf[j - 1 - n] === 92) n++;
      if (n % 2 === 0) break;
      j++;
    }
    const esc = j - i > BIG ? buf.indexOf(92, i) : -1; // 풀어 써야 하는 글자(\/ · \n …)가 든 것은 JSON.parse 에 맡긴다
    if (j - i > BIG && (esc < 0 || esc > j)) {
      const start = buf.toString('latin1', i + 1, i + 6) === 'data:' ? buf.indexOf(44, i) + 1 : i + 1; // data:…;base64, 뒤부터
      const out = Buffer.allocUnsafe(Math.ceil((j - i) * 0.75) + 4);
      let o = 0;
      for (let p = start; p < j; p += BIG) o += out.write(buf.toString('latin1', p, Math.min(j, p + BIG)), o, 'base64');
      parts.push(buf.subarray(from, i + 1), Buffer.from('@blob:' + blobs.length));
      blobs.push(out.subarray(0, o));
      from = j;
    }
    i = buf.indexOf(34, j + 1);
  }
  parts.push(buf.subarray(from));
  return JSON.parse(Buffer.concat(parts).toString('utf8'), (k, v) => (typeof v === 'string' && v.startsWith('@blob:') ? blobs[Number(v.slice(6))] || v : v));
}
// base64 글 또는 위에서 이미 푼 바이트 → Buffer
const bytesOf = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(String(v || '').replace(/^data:[^,]*,/, ''), 'base64'));

// → { status, headers, body: Buffer, text, json() }   연결 자체가 안 되면 status 0
function request({ port, method = 'GET', path = '/', headers = {}, body, timeout = 30000, signal }) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    let data = null;
    const h = { ...headers };
    if (Buffer.isBuffer(body)) data = body;
    else if (body !== undefined && body !== null) {
      data = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      if (!h['Content-Type']) h['Content-Type'] = 'application/json';
    }
    if (data) h['Content-Length'] = data.length;
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: h, timeout }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (d) => {
        size += d.length;
        if (size > MAX_BODY) return req.destroy(new Error('응답이 너무 큽니다.'));
        chunks.push(d);
      });
      res.on('end', () => {
        cleanup();
        const buf = Buffer.concat(chunks);
        chunks.length = 0; // 합친 뒤에도 조각을 쥐고 있으면 큰 결과가 메모리에 두 벌 남는다
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: buf,
          get text() {
            return buf.toString('utf8', 0, Math.min(buf.length, 1 << 20)); // 오류 문구를 읽는 데만 쓴다(아주 큰 답은 글자로 만들 수 없다)
          },
          json() {
            try {
              return parseJson(buf);
            } catch {
              return null;
            }
          },
        });
      });
      res.on('error', fail);
    });
    const onAbort = () => req.destroy(abortError());
    const cleanup = () => signal && signal.removeEventListener('abort', onAbort);
    function fail(e) {
      cleanup();
      if (e && e.name === 'AbortError') return reject(e);
      resolve({ status: 0, headers: {}, body: Buffer.alloc(0), text: String((e && e.message) || e), json: () => null, error: e });
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => req.destroy(new Error('응답 시간 초과')));
    req.on('error', fail);
    if (data) req.write(data);
    req.end();
  });
}

module.exports = { request, bytesOf };

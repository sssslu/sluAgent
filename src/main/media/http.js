// 이 PC 에서 띄운 엔진 서버(127.0.0.1)에 보내는 요청. 큰 응답(이미지 · 영상 · 소리)을 통째로 받아야 해서 http 모듈을 쓴다.
const http = require('http');

const MAX_BODY = 2 * 1024 ** 3; // 응답 하나의 한계(영상 한 편). 이보다 크면 뭔가 잘못된 것이다

// → { status, headers, body: Buffer, text, json() }   연결 자체가 안 되면 status 0
function request({ port, method = 'GET', path = '/', headers = {}, body, timeout = 30000, signal }) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(Object.assign(new Error('중지됨'), { name: 'AbortError' }));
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
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: buf,
          get text() {
            return buf.toString('utf8');
          },
          json() {
            try {
              return JSON.parse(buf.toString('utf8'));
            } catch {
              return null;
            }
          },
        });
      });
      res.on('error', fail);
    });
    const onAbort = () => req.destroy(Object.assign(new Error('중지됨'), { name: 'AbortError' }));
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

module.exports = { request };

// 가짜 Ollama 웹 검색 API (시험용). 실제 키 없이 "웹 전체 검색" 경로를 확인할 때 쓴다.
//   node scripts/dev/mock-websearch.js            → 포트 11998
//   앱 실행 시:  OLLAMA_WEB_API=http://127.0.0.1:11998  (키는 test-key 만 통과)
// 응답 형식은 https://docs.ollama.com/capabilities/web-search 를 따른다.
const http = require('http');

const PORT = Number(process.argv[2]) || 11998;
const KEY = 'test-key';

function read(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(d || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

http
  .createServer(async (req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const body = await read(req);
    console.log(req.method, req.url, JSON.stringify(body), req.headers.authorization ? '(auth sent)' : '(no auth)');
    if (req.headers.authorization !== 'Bearer ' + KEY) return send(401, { error: 'unauthorized' });
    if (req.method === 'POST' && req.url === '/api/web_search') {
      const q = String(body.query || '');
      const n = Math.min(10, Math.max(1, Number(body.max_results) || 5));
      const all = [
        { title: `Mock result about ${q}`, url: 'https://example.com/', content: `This is a made-up snippet for "${q}". The mock says the answer is 42 and the release date is 1 January 2030.` },
        { title: 'Example Domain (IANA)', url: 'https://www.iana.org/help/example-domains', content: 'Example domains are reserved for use in documentation.' },
        { title: 'Example.org', url: 'https://example.org/', content: 'Another reserved example domain.' },
      ];
      return send(200, { results: all.slice(0, n) });
    }
    if (req.method === 'POST' && req.url === '/api/web_fetch') {
      return send(200, { title: 'Mock page', content: `Mock page body for ${body.url}. `.repeat(8), links: ['https://example.com/'] });
    }
    send(404, { error: 'not found' });
  })
  .listen(PORT, '127.0.0.1', () => console.log('mock web search API on http://127.0.0.1:' + PORT));

// 가짜 Hugging Face 서버(대화 첨부 시험용): 모델과 그림을 읽는 파일(mmproj)을 작은 가짜 파일로 내준다.
//   node scripts/dev/attach-mock.js [포트=11992] [그림 파일 크기MB=6]
//     mock/sees   모델 + mmproj 두 가지(F16 · Q8_0)     mock/blind  모델만(그림을 못 보는 모델)
//     mock/wrong  mmproj 라는 이름이지만 그림 파일이 아닌 것
//   앱: FAKE_CHAT=1 SLUAGENT_HF_BASE=http://127.0.0.1:11992 bash scripts/dev/launch-ui.sh <포트> fake <이름표>
const http = require('http');
const crypto = require('crypto');
const { modelGguf, visionGguf } = require('./doc-fakes');

function start(port, { visionMB = 6, slowMs = 30 } = {}) {
  const v = visionGguf(visionMB * 1048576);
  const REPOS = {
    'mock/sees': { 'Sees.Q4_K_M.gguf': modelGguf('Sees'), 'Sees.Q8_0.gguf': modelGguf('Sees Q8'), 'mmproj-Sees-Q8_0.gguf': visionGguf(64), 'mmproj-Sees-F16.gguf': v },
    'mock/blind': { 'Blind.Q4_K_M.gguf': modelGguf('Blind') },
    'mock/wrong': { 'Wrong.Q4_K_M.gguf': modelGguf('Wrong'), 'mmproj-F16.gguf': modelGguf('Not Vision') },
  };
  const hits = [];
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (code, o) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
    let m;
    if ((m = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(u.pathname))) return REPOS[m[1]] ? json(200, { id: m[1], sha: 'rev1' }) : json(404, {});
    if ((m = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/rev1$/.exec(u.pathname))) return json(200, Object.entries(REPOS[m[1]] || {}).map(([p, b]) => ({ type: 'file', path: p, size: b.length, lfs: { oid: sha(b), size: b.length } })));
    if ((m = /^\/([^/]+\/[^/]+)\/resolve\/rev1\/(.+)$/.exec(u.pathname))) {
      const data = (REPOS[m[1]] || {})[decodeURIComponent(m[2])];
      if (!data) return json(404, {});
      hits.push(m[1] + '/' + m[2] + (req.headers.range ? ' ' + req.headers.range : ''));
      const r = /bytes=(\d+)-/.exec(req.headers.range || '');
      const from = r ? Number(r[1]) : 0;
      res.writeHead(r ? 206 : 200, { 'Content-Length': data.length - from, ...(r ? { 'Content-Range': `bytes ${from}-${data.length - 1}/${data.length}` } : {}) });
      let off = from;
      const t = setInterval(() => {
        if (res.destroyed) return clearInterval(t);
        res.write(data.subarray(off, off + 131072));
        off += 131072;
        if (off >= data.length) (clearInterval(t), res.end());
      }, slowMs);
      return;
    }
    json(404, {});
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, hits, visionSize: v.length, base: `http://127.0.0.1:${server.address().port}` })));
}

if (require.main === module) {
  start(Number(process.argv[2]) || 11992, { visionMB: Number(process.argv[3]) || 6 }).then((s) => console.log('attach-mock', s.base, 'pid', process.pid));
}

module.exports = { start };

// 미디어 시험에 쓰는 가짜 서버들: Hugging Face(파일 목록 · 내려받기), 엔진 릴리스(zip 내려받기).
const http = require('http');
const crypto = require('crypto');

// 같은 버퍼는 한 번만 셈한다(GB 단위의 진짜 모델 파일을 건넬 때 목록을 볼 때마다 다시 세지 않게)
const shaMemo = new WeakMap();
const sha256 = (buf) => {
  if (!shaMemo.has(buf)) shaMemo.set(buf, crypto.createHash('sha256').update(buf).digest('hex'));
  return shaMemo.get(buf);
};

// 이어받기(Range)를 받는 파일 응답. slowMs 가 있으면 조각마다 쉬면서 보낸다(중지 시험용)
function serveBytes(req, res, data, { slowMs = 0, chunk = 64 * 1024 } = {}) {
  let start = 0;
  const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
  if (m) {
    start = Number(m[1]);
    if (start >= data.length) {
      res.writeHead(416, { 'Content-Range': `bytes */${data.length}` });
      return res.end();
    }
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}`, 'Content-Length': data.length - start, 'Accept-Ranges': 'bytes' });
  } else {
    res.writeHead(200, { 'Content-Length': data.length, 'Accept-Ranges': 'bytes' });
  }
  if (!slowMs) return res.end(data.subarray(start));
  let pos = start;
  const tick = () => {
    if (res.destroyed) return;
    if (pos >= data.length) return res.end();
    res.write(data.subarray(pos, Math.min(data.length, pos + chunk)));
    pos += chunk;
    setTimeout(tick, slowMs);
  };
  tick();
}

// 빈 포트에 연다. fetch 는 몇몇 낮은 포트(6000, 10080 등)로는 접속하지 않으므로("bad port") 그런 것이 걸리면 다시 고른다
async function listen(server, port = 0) {
  for (;;) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    const got = server.address().port;
    if (port || got > 10080) return got;
    await new Promise((r) => server.close(r));
  }
}

// repos: { 'owner/name': { files: { 'dir/file': Buffer }, gated?, missing? } }
// → { base, hits: Map(경로 → 요청 수), ranges: [Range 머리말들], opts: { slowMs }, close() }
async function fakeHF(repos, { port: wantPort = 0 } = {}) {
  const hits = new Map();
  const ranges = [];
  const opts = { slowMs: 0, corrupt: null };
  const json = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    hits.set(p, (hits.get(p) || 0) + 1);
    let m = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(p);
    if (m) {
      const r = repos[m[1]];
      if (!r) return json(res, 404, { error: 'not found' });
      return json(res, 200, { sha: 'rev1', gated: r.gated ? 'auto' : false, downloads: 1234, lastModified: '2026-12-01T00:00:00.000Z' });
    }
    m = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/([^/]+)(?:\/(.*))?$/.exec(p);
    if (m) {
      const r = repos[m[1]];
      if (!r) return json(res, 404, { error: 'not found' });
      const dir = m[3] || '';
      const out = [];
      const dirs = new Set();
      for (const [file, data] of Object.entries(r.files)) {
        const d = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
        if (d === dir) out.push({ type: 'file', path: file, size: data.length, lfs: { oid: sha256(data), size: data.length } });
        else if (d.startsWith(dir ? dir + '/' : '') && d !== dir) dirs.add((dir ? dir + '/' : '') + d.slice(dir ? dir.length + 1 : 0).split('/')[0]);
      }
      for (const d of dirs) out.push({ type: 'directory', path: d });
      return json(res, 200, out);
    }
    m = /^\/([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(p);
    if (m) {
      const r = repos[m[1]];
      const data = r && r.files[m[3]];
      if (!data) return json(res, 404, { error: 'not found' });
      if (r.gated) return json(res, 401, { error: 'gated' });
      if (req.headers.range) ranges.push(req.headers.range);
      const body = opts.corrupt === m[3] ? Buffer.concat([Buffer.from([data[0] ^ 255]), data.subarray(1)]) : data;
      return serveBytes(req, res, body, { slowMs: opts.slowMs, chunk: 8 * 1024 });
    }
    json(res, 404, { error: 'not found' });
  });
  const port = await listen(server, wantPort);
  return { base: `http://127.0.0.1:${port}`, hits, ranges, opts, close: () => new Promise((r) => server.close(r)), server };
}

// files: { '<엔진 id>/<파일 이름>': Buffer }
async function fakeRelease(files, { port: wantPort = 0 } = {}) {
  const hits = new Map();
  const ranges = [];
  const opts = { slowMs: 0 };
  const server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\//, '');
    hits.set(p, (hits.get(p) || 0) + 1);
    const data = files[p];
    if (!data) {
      res.writeHead(404);
      return res.end();
    }
    if (req.headers.range) ranges.push(req.headers.range);
    serveBytes(req, res, data, { slowMs: opts.slowMs, chunk: 16 * 1024 });
  });
  const port = await listen(server, wantPort);
  return { base: `http://127.0.0.1:${port}`, hits, ranges, opts, close: () => new Promise((r) => server.close(r)), server };
}

// 시험 결과 모으기
function runner(name) {
  const results = [];
  let failed = 0;
  return {
    async test(title, fn) {
      try {
        await fn();
        results.push('  ok   ' + title);
      } catch (e) {
        failed++;
        results.push('  FAIL ' + title + '\n       ' + String((e && e.stack) || e).split('\n').slice(0, 14).join('\n       '));
      }
    },
    done() {
      console.log(`${name}: ${results.length - failed}/${results.length}`);
      console.log(results.join('\n'));
      return failed;
    },
  };
}

module.exports = { fakeHF, fakeRelease, listen, sha256, runner };

// 가짜 llama.cpp 릴리스 서버(화면 시험용): "새 안정 버전 v9.9.0 → 빌드 b99999"가 나온 것처럼 답한다.
// 아무것도 내려받지 않는다. "엔진" 파일은 Windows 의 tar.exe 를 이름만 바꾼 것이라 모델은 올릴 수 없다
// (설정 창의 업데이트 확인 → 업데이트 → 되돌리기 화면만 확인한다).
//   node scripts/dev/mock-engine-release.js <시험용 SLUAGENT_HOME> [포트=11996]
//   앱:  SLUAGENT_HOME=<같은 폴더>  SLUAGENT_ENGINE_VARIANT=cpu  SLUAGENT_ENGINE_API=http://127.0.0.1:11996/latest
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const HOME = process.argv[2];
const PORT = Number(process.argv[3]) || 11996;
if (!HOME) {
  console.error('사용법: node scripts/dev/mock-engine-release.js <시험용 SLUAGENT_HOME> [포트]');
  process.exit(2);
}
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
const pinned = require('../../src/main/engine/builds.json');
const base = `http://127.0.0.1:${PORT}`;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// 고정해 둔 빌드가 설치돼 있는 것처럼 만든다
const pinnedDir = path.join(HOME, 'engine', 'builds', `${pinned.tag}-cpu`);
fs.mkdirSync(pinnedDir, { recursive: true });
fs.copyFileSync(TAR, path.join(pinnedDir, 'llama-server.exe'));
fs.writeFileSync(path.join(pinnedDir, '.ok.json'), JSON.stringify({ tag: pinned.tag, variant: 'cpu', version: 'mock' }));

// 새 빌드의 zip (llama-server.exe 하나, 받는 과정이 보이도록 채움 파일을 더한다)
const stage = path.join(HOME, '.mock-stage');
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(stage, { recursive: true });
fs.copyFileSync(TAR, path.join(stage, 'llama-server.exe'));
fs.writeFileSync(path.join(stage, 'padding.bin'), crypto.randomBytes(12 * 1024 * 1024));
const zipPath = path.join(HOME, '.mock-new.zip');
execFileSync(TAR, ['-a', '-c', '-f', zipPath, '-C', stage, 'llama-server.exe', 'padding.bin']);
const zip = fs.readFileSync(zipPath);
fs.rmSync(stage, { recursive: true, force: true });
fs.rmSync(zipPath, { force: true });

const files = new Map([
  ['llama-b99999-bin-win-cpu-x64.zip', zip],
  ['nightly-tag.txt', Buffer.from('b99999\n')],
]);
const asset = (name) => ({ name, size: files.get(name).length, digest: 'sha256:' + sha(files.get(name)), browser_download_url: `${base}/dl/${name}` });
const stable = { tag_name: 'v9.9.0', name: 'v9.9.0', published_at: '2027-01-02T03:04:05Z', assets: [asset('nightly-tag.txt')] };
const build = { tag_name: 'b99999', name: 'b99999', prerelease: true, published_at: '2027-01-01T00:00:00Z', assets: [asset('llama-b99999-bin-win-cpu-x64.zip')] };

http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (code, obj) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
    if (url.pathname === '/latest') return json(200, stable);
    if (url.pathname === '/tags/b99999') return json(200, build);
    const m = /^\/dl\/(.+)$/.exec(url.pathname);
    const buf = m && files.get(decodeURIComponent(m[1]));
    if (!buf) return json(404, {});
    const r = /bytes=(\d+)-/.exec(req.headers.range || '');
    const from = r ? Number(r[1]) : 0;
    if (from >= buf.length) return res.writeHead(416).end();
    const body = buf.subarray(from);
    res.writeHead(r ? 206 : 200, { 'Content-Length': body.length, ...(r ? { 'Content-Range': `bytes ${from}-${buf.length - 1}/${buf.length}` } : {}) });
    if (body.length < 100000) return res.end(body);
    // 천천히 보낸다(진행 표시가 보이도록 3초쯤)
    let off = 0;
    const t = setInterval(() => {
      if (res.destroyed) return clearInterval(t);
      res.write(body.subarray(off, off + 262144));
      off += 262144;
      if (off >= body.length) {
        clearInterval(t);
        res.end();
      }
    }, 60);
  })
  .listen(PORT, '127.0.0.1', () => console.log(`mock release API on ${base}/latest (v9.9.0 → b99999, zip ${(zip.length / 1048576).toFixed(1)}MB), home ${HOME}`));

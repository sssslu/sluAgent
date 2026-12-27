// 화면 확인용 가짜 릴리스 서버(앱 자동 업데이트). GitHub 의 /releases/latest 와 같은 모양으로 답한다.
//   node scripts/dev/update-mock.js [--port 11993] [--version 9.9.9] [--slow <ms>] [--size <바이트>] [--gone <처음 몇 번은 파일이 없다고 답하기>] [--broken <이만큼 알려 준 뒤로는 500 으로 답하기>]
// 앱은 이렇게 띄운다(설치 프로그램을 실제로 띄우지 않는 시험 모드):
//   SLUAGENT_UPDATE_API=http://127.0.0.1:11993/latest SLUAGENT_UPDATE_FORCE=1 SLUAGENT_UPDATE_DRYRUN=1 bash scripts/dev/launch-ui.sh <포트> fake <이름표>
// "설치 파일"은 무작위 바이트다(실행할 수 없다). 끝내려면 이 프로세스를 PID 로 끝낸다.
const http = require('http');
const crypto = require('crypto');

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
};
const port = Number(opt('--port', 11993));
const version = String(opt('--version', '9.9.9'));
const slow = Number(opt('--slow', 0));
let gone = Number(opt('--gone', 0));
let left = Number(opt('--broken', Infinity));
const data = crypto.randomBytes(Number(opt('--size', 600000)));
const name = `sluAgent-Setup-${version}.exe`;
const sha = crypto.createHash('sha256').update(data).digest('hex');

const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/latest' && left-- <= 0) return res.writeHead(500).end();
  if (p === '/latest') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(
      JSON.stringify({
        tag_name: 'v' + version,
        draft: false,
        prerelease: false,
        html_url: `https://github.com/sssslu/sluAgent/releases/tag/v${version}`,
        published_at: new Date().toISOString(),
        body: '시험용 릴리스',
        assets: [{ name, state: 'uploaded', size: data.length, digest: 'sha256:' + sha, browser_download_url: `http://127.0.0.1:${port}/dl/${name}` }],
      })
    );
  }
  if (p === '/dl/' + name && gone-- > 0) {
    res.writeHead(404);
    return res.end();
  }
  if (p === '/dl/' + name) {
    let start = 0;
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (m) {
      start = Number(m[1]);
      res.writeHead(206, { 'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}`, 'Content-Length': data.length - start });
    } else res.writeHead(200, { 'Content-Length': data.length });
    if (!slow) return res.end(data.subarray(start));
    let pos = start;
    const tick = () => {
      if (res.destroyed) return;
      if (pos >= data.length) return res.end();
      res.write(data.subarray(pos, Math.min(data.length, pos + 16384)));
      pos += 16384;
      setTimeout(tick, slow);
    };
    return tick();
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ pid: process.pid, api: `http://127.0.0.1:${port}/latest`, version, bytes: data.length, slow })));

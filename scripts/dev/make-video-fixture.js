// 시험용 작은 영상(VP8 WebM, 약 1초)을 앱의 Chromium 으로 만들어 scripts/dev/fixtures/tiny-vp8.webm 에 저장한다.
// (ffmpeg 없이 만든다. 가짜 sd-server 가 FAKE_SD_VIDEO 로 이 파일을 "만든 영상"으로 내준다.)
//   node scripts/dev/make-video-fixture.js <cdp 포트>      — 시험용으로 띄운 앱이 있어야 한다
const fs = require('fs');
const path = require('path');
const port = process.argv[2];
if (!port) {
  console.error('사용법: node scripts/dev/make-video-fixture.js <cdp 포트>');
  process.exit(2);
}
const JS = `(async () => {
  const c = document.createElement('canvas');
  c.width = 160; c.height = 96;
  const g = c.getContext('2d');
  const stream = c.captureStream(12);
  const rec = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 150000 });
  const parts = [];
  rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
  const done = new Promise((r) => (rec.onstop = r));
  rec.start();
  for (let i = 0; i < 14; i++) {
    g.fillStyle = 'hsl(' + i * 24 + ', 70%, 45%)';
    g.fillRect(0, 0, 160, 96);
    g.fillStyle = '#fff';
    g.fillRect(8 + i * 10, 36, 20, 24);
    await new Promise((r) => setTimeout(r, 84));
  }
  rec.stop();
  await done;
  const buf = new Uint8Array(await new Blob(parts).arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
  return btoa(s);
})()`;
(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && !/devtools/.test(t.url));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  const r = await new Promise((res) => {
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === 1) res(m);
    };
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: JS, awaitPromise: true, returnByValue: true } }));
  });
  ws.close();
  if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  const data = Buffer.from(r.result.result.value, 'base64');
  const out = path.join(__dirname, 'fixtures', 'tiny-vp8.webm');
  fs.writeFileSync(out, data);
  console.log(`저장: ${out} (${data.length}바이트, 머리말 ${data.subarray(0, 4).toString('hex')})`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

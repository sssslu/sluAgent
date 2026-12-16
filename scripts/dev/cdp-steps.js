// 한 연결에서 화면 크기 정하기 → 조작 → 스크린샷을 이어서 한다.  node cdp-steps.js <포트> <그림 폴더> <단계 파일.js>
// 단계 파일: module.exports = async (t) => { await t.size(1344, 860); await t.ev(`…`); await t.shot('이름'); }
//   t.ev(js): 화면에서 실행(안에서 w(ms) · until(fn, ms) · setVal(el, v) 를 쓸 수 있다. return 값이 돌아온다)
const fs = require('fs');
const path = require('path');
const [port, outDir, stepsFile] = process.argv.slice(2);
(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && !/devtools/.test(t.url));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((res) => {
      const i = ++id;
      pending.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  const W = 'const w = (ms) => new Promise((r) => setTimeout(r, ms)); const until = async (fn, ms = 20000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return null; await w(100); } }; const setVal = (el, v) => { el.focus(); el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); };';
  const t = {
    async ev(js) {
      const r = await send('Runtime.evaluate', { expression: `(async () => { ${W} ${js} })()`, awaitPromise: true, returnByValue: true });
      if (r.result.exceptionDetails) console.log('EXC', JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
      return r.result.result && r.result.result.value;
    },
    async shot(name) {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(outDir, name + '.png'), Buffer.from(r.result.data, 'base64'));
      console.log('shot', name);
    },
    size: (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false }),
    log: (...a) => console.log(...a),
  };
  await require(path.resolve(stepsFile))(t);
  await send('Emulation.clearDeviceMetricsOverride');
  ws.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

// 실행 중인 Electron 창에 CDP로 붙어 JS 실행 / 스크린샷 / 콘솔 수집
// 사용: node cdp.js <port> eval "<js>" | shot <out.png> | console <ms>
const fs = require('fs');
const [port, cmd, arg] = process.argv.slice(2);

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && !/devtools/.test(t.url));
  if (!page) throw new Error('page target 없음: ' + JSON.stringify(list.map((t) => t.url)));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    } else if (m.method) events.push(m);
  };
  const send = (method, params = {}) =>
    new Promise((res) => {
      const i = ++id;
      pending.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    });

  if (cmd === 'eval' || cmd === 'evalfile') {
    // evalfile: 파일에 적힌 JS를 실행 (셸 이스케이프를 피하려고). 나머지 인자는 window.__args 로 전달
    const expression = cmd === 'evalfile' ? `window.__args=${JSON.stringify(process.argv.slice(5))};` + fs.readFileSync(arg, 'utf8') : arg;
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) console.log('EXCEPTION:', JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
    else console.log(typeof r.result.result.value === 'string' ? r.result.result.value : JSON.stringify(r.result.result.value, null, 1));
  } else if (cmd === 'shot') {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(arg, Buffer.from(r.result.data, 'base64'));
    console.log('saved', arg);
  } else if (cmd === 'console') {
    await send('Runtime.enable');
    await send('Log.enable');
    await new Promise((r) => setTimeout(r, Number(arg) || 1500));
    for (const e of events) {
      if (e.method === 'Runtime.consoleAPICalled') console.log('[console.' + e.params.type + ']', e.params.args.map((a) => a.value ?? a.description).join(' '));
      else if (e.method === 'Runtime.exceptionThrown') console.log('[exception]', e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text);
      else if (e.method === 'Log.entryAdded') console.log('[log.' + e.params.entry.level + ']', e.params.entry.text, e.params.entry.url || '');
    }
    console.log('(events:', events.length + ')');
  }
  ws.close();
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});

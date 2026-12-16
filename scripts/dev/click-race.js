// 시험: 버튼을 누르는 도중(누름 → 뗌 사이)에 화면이 다시 그려져도 그 클릭이 버튼에 전달되는가.
//   node scripts/dev/click-race.js <port> <CSS 선택자> [누름과 뗌 사이 ms=90]
//
// 버튼을 통째로 새로 만드는 식으로 다시 그리면, 누른 버튼과 뗀 버튼이 서로 다른 것이 되어 click 이 생기지 않는다.
// 0.5.1 까지는 창을 다시 누를 때마다(window focus) 목록을 새로 그려서, 다른 창에 있다가 앱의 버튼을 바로 누른
// 첫 클릭이 먹히지 않았다. 리소스 창의 [내리기] 버튼은 2초마다 새로 만들어졌다(사이 시간을 2600 으로 주면 걸린다).
//
// 세 번 누른다: 그냥 / 누른 직후 창이 활성화된 것처럼(window focus) / 한 번 더.
// 실제 동작(설치·제거 등)이 일어나지 않게, 문서 맨 위에서 click 을 가로채 기록만 하고 멈춘다.
// 결과의 clicks 가 세 번 모두 그 버튼이면 통과다(빈 배열이면 클릭이 사라진 것).
const [port, selector, gapArg] = process.argv.slice(2);
const gap = Number(gapArg) || 90;
if (!port || !selector) {
  console.error('사용: node scripts/dev/click-race.js <port> <CSS 선택자> [사이 ms]');
  process.exit(1);
}

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && !/devtools/.test(t.url));
  if (!page) throw new Error('page target 없음');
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
  const evalJs = async (expression) => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.result.value;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  await evalJs(`(() => {
    window.__clicks = [];
    if (!window.__trap) {
      window.__trap = (e) => {
        const b = e.target.closest ? e.target.closest('button') || e.target : e.target;
        window.__clicks.push((typeof b.className === 'string' ? b.className : b.tagName) + ' | ' + (b.textContent || b.title || '').trim().slice(0, 24));
        e.stopImmediatePropagation();
        e.preventDefault();
      };
      document.addEventListener('click', window.__trap, true);
    }
    return true;
  })()`);
  const rectOf = async () =>
    JSON.parse(
      await evalJs(
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'null'; el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, text: (el.textContent || el.title || '').trim().slice(0, 24) }); })()`
      )
    );
  const press = async (mid) => {
    const r = await rectOf();
    if (!r) return { error: '대상 없음: ' + selector };
    await sleep(150);
    await evalJs('window.__clicks = []; true');
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    if (mid) await evalJs(mid);
    await sleep(gap);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r.x, y: r.y, button: 'left', clickCount: 1 });
    await sleep(120);
    return { target: r.text, clicks: JSON.parse(await evalJs('JSON.stringify(window.__clicks)')) };
  };
  const out = {};
  try {
    // 창이 아직 활성화되지 않았다면 첫 누름에서 진짜 focus 이벤트가 난다(그것도 통과해야 한다)
    out.plain = await press(null);
    out.withWindowFocus = await press(`window.dispatchEvent(new Event('focus')); true`);
    out.again = await press(`window.dispatchEvent(new Event('focus')); true`);
  } finally {
    await evalJs(`(() => { document.removeEventListener('click', window.__trap, true); window.__trap = null; return true; })()`);
  }
  out.pass = ['plain', 'withWindowFocus', 'again'].every((k) => out[k].clicks && out[k].clicks.length === 1);
  console.log(JSON.stringify(out, null, 1));
  ws.close();
  process.exit(out.pass ? 0 : 2);
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});

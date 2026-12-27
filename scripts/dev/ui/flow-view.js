// 화면 확인(대화 보기): 서식, 쓰는 중인 답, 적어 둔 글, 화면을 나갈 때, 보지 않을 때의 감시.
//   node scripts/dev/attach-mock.js
//   FAKE_CHAT=1 FAKE_CHAT_MS=60 SLUAGENT_HF_BASE=http://127.0.0.1:11992 bash scripts/dev/launch-ui.sh <포트> fake <새 이름표>
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-view.js
// 클립보드에는 쓰지 않는다(복사하는 함수를 바꿔 놓고 무엇을 복사하려 했는지만 본다).
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 20000, step = 40) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
      const v = await fn();
      if (v) return v;
      await w(step);
    }
    return null;
  };
  const out = {};
  const ok = (name, v, more) => (out[name] = v ? true : 'NG ' + (more === undefined ? '' : JSON.stringify(more)));
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const btn = (text, root = document) => $$('button', root).find((b) => b.textContent.includes(text));
  const { renderMarkdown } = await import('./js/util.js');
  let copied = null;
  Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (t) => void (copied = t) });

  // ---- 서식 ----
  const md = (text) => renderMarkdown(text);
  const text = (t) => md(t).textContent.trim();
  ok('서식이 아닌 꺾쇠는 글자로 보인다', text('List<String> 과 <package> 와 Map<K, V>') === 'List<String> 과 <package> 와 Map<K, V>', text('List<String> 과 <package> 와 Map<K, V>'));
  const danger = md('앞 <script>window.bad = 1</script> 가운데\n\n<style>body{display:none}</style>\n\n뒤');
  ok('<script> 이야기가 나와도 뒤가 사라지지 않고, 태그로 살아나지도 않는다', danger.textContent.includes('<script>') && danger.textContent.includes('뒤') && !danger.querySelector('script,style') && !window.bad, danger.innerHTML);
  const inline = text('본문에 <script> 를 넣고 if (a<b) 를 씁니다. 꼭 보세요.');
  ok('문장 속에 <script> 가 나와도 그 뒤의 꺾쇠까지 글자로 보인다', inline === '본문에 <script> 를 넣고 if (a<b) 를 씁니다. 꼭 보세요.', inline);
  const inTag = text('<p>여기에 <script> 태그를 넣으세요</p>\n\n다음 문단');
  ok('서식 태그 안의 <script> 이야기도 사라지지 않는다', inTag.includes('<script> 태그를 넣으세요') && inTag.includes('다음 문단'), inTag);
  const loose = text('<p>5 < x &nbsp;그리고 y &gt; 3</p>');
  ok('서식 태그 안의 홀로 선 꺾쇠: 뒤의 글이 그대로 보인다', loose.replace(/\s+/g, ' ') === '5 < x 그리고 y > 3', loose);
  ok('속성 안의 꺾쇠 때문에 글이 사라지지 않는다', text('<a href="https://example.com" title="a < b">링크</a> 뒤') === '링크 뒤', text('<a href="https://example.com" title="a < b">링크</a> 뒤'));
  const page = text('<script>\ndocument.write("<b>x</b>");\n</script>');
  ok('HTML 로 쓴 스크립트는 쓴 그대로 보인다', page.includes('document.write("<b>x</b>");'), page);
  const indented = md('<div align="center">\n\n  <h1>제목</h1>\n  <br>\n\n</div>');
  ok('들여 쓴 HTML 도 서식으로 보인다', !!indented.querySelector('h1') && !indented.textContent.includes('<'), indented.innerHTML);
  ok('할 일 표시가 보인다', /☑ 했다/.test(text('- [x] 했다\n- [ ] 안 했다')) && /☐ 안 했다/.test(text('- [x] 했다\n- [ ] 안 했다')), text('- [x] 했다\n- [ ] 안 했다'));
  ok('서식 태그는 그대로 듣는다', !!md('<b>굵게</b> 와 H<sub>2</sub>O').querySelector('b') && !!md('H<sub>2</sub>O').querySelector('sub'));
  const bad = md('<img src=x onerror="window.bad=1"> <a href="javascript:window.bad=1">누르기</a> <b onclick="window.bad=1">글</b> <iframe src="https://example.com"></iframe>');
  ok('위험한 것은 살아나지 않는다', !bad.querySelector('img,iframe,[onerror],[onclick],a[href^="javascript"]') && !window.bad, bad.innerHTML);

  // ---- 대화 하나 열기 ----
  await until(() => $('.home'));
  const A = 'hf.co/mock/sees:Q4_K_M';
  await window.api.models.pull(A);
  await until(async () => (await window.api.models.list()).length === 1);
  const enter = async () => {
    const card = await until(() => $('.model-card'));
    $('.btn.primary', card).click();
    await until(() => $('.ws-model'));
    await w(300);
  };
  const chat = () => $('.chat:not([hidden])');
  const input = () => $('.composer-input', chat());
  const type = (t) => {
    input().value = t;
    input().dispatchEvent(new Event('input', { bubbles: true }));
  };
  const send = async (t) => {
    type(t);
    $('.send.primary', chat()).click();
    return until(() => chat().classList.contains('streaming'));
  };
  const idle = () => until(() => chat() && !chat().classList.contains('streaming'), 40000);
  await enter();
  btn('새 대화').click();
  await until(chat);

  // ---- 쓰는 중인 답 ----
  const code = 'const a = 1;\nconst b = 2;';
  const long = Array.from({ length: 24 }, (_, i) => `${i + 1}번째 문단입니다. 쓰는 중에도 앞의 글은 그대로여야 합니다.`).join('\n\n');
  await send('따라 해: 첫 문단은 골라 둡니다.\n\n```js\n' + code + '\n```\n\n' + long);
  const live = () => $('.msg.assistant.live .md', chat());
  await until(() => live() && $('.code-copy', live()) && live().textContent.includes('3번째 문단'));
  const first = $('p', live());
  const copy = $('.code-copy', live());
  const seen = live().textContent.length;
  getSelection().selectAllChildren(first);
  copy.click();
  await until(() => copied !== null);
  const marked = copy.classList.contains('copied');
  await until(() => live() && live().textContent.length > seen + 80);
  ok('쓰는 중에도 앞의 글과 단추는 그대로다(골라 둔 글이 풀리지 않는다)', first.isConnected && copy.isConnected && getSelection().toString().includes('골라 둡니다'), [first.isConnected, copy.isConnected, getSelection().toString()]);
  ok('쓰는 중에 누른 [복사]가 듣고, 복사됨 표시가 남는다', copied === code && marked && copy.classList.contains('copied'), [copied, marked, copy.className]);
  getSelection().removeAllRanges();
  await idle();
  const done = $$('.msg.assistant:not(.live) .md', chat()).pop();
  ok('다 쓴 답은 처음부터 끝까지 있다', done && done.textContent.includes('첫 문단') && done.textContent.includes('24번째 문단'), done && done.textContent.slice(-60));

  // ---- 생각 칸 ----
  const mine = $('.tabbar .tab.active');
  await send('생각해: ' + long);
  const box = () => $('.msg.assistant.live .think-body', chat());
  await until(() => box() && box().textContent.includes('8번째 문단'));
  btn('새 대화').click();
  await until(() => $('.chat-empty', chat()));
  await w(900);
  mine.click();
  await until(() => box() && box().textContent.includes('16번째 문단'));
  const gap = box().scrollHeight - box().scrollTop - box().clientHeight;
  ok('다른 탭을 보고 와도 생각 칸은 끝을 따라간다', box().scrollHeight > box().clientHeight && gap < 30, [gap, box().scrollHeight, box().clientHeight]);
  box().scrollTop = 0;
  await w(700);
  ok('위로 올려 읽는 중이면 그 자리에 둔다', box().scrollTop < 5, box().scrollTop);
  await idle();

  // ---- 적어 둔 글 ----
  const reopen = async () => {
    $('.tabbar .tab.active .tab-close').click();
    await until(() => !chat());
    (await until(() => $('.session-list .session'))).click();
    await until(chat);
  };
  type('보내지 않은 글');
  await reopen();
  ok('탭을 닫아도 적어 둔 글이 남는다', (await until(() => input()?.value === '보내지 않은 글')) === true, input()?.value);
  await send('짧게');
  await idle();
  await reopen();
  ok('보낸 글은 되살아나지 않는다', input().value === '', input().value);

  // ---- 보지 않으면 재지 않는다 ----
  let ticks = 0;
  const off = window.api.on('monitor:data', () => ticks++);
  const later = window.setTimeout;
  window.setTimeout = (fn, ms, ...a) => later(fn, ms === 30000 ? 60 : ms, ...a);
  const look = (hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const runs = await until(() => ticks > 0, 15000);
  look(true);
  await w(2500);
  ticks = 0;
  await w(5000);
  const quiet = ticks;
  look(false);
  const again = await until(() => ticks > 0, 15000);
  ok('창을 내려 두면 리소스 표시가 쉬고, 다시 보면 이어진다', runs && quiet === 0 && again, [runs, quiet, again]);
  window.setTimeout = later;
  delete document.hidden;
  off();

  // ---- 답을 쓰는 중에 나가기 ----
  await send('따라 해: ' + long);
  await until(() => live() && live().textContent.includes('2번째 문단'));
  btn('모델 목록').click();
  const told = await until(() => $$('.toast').find((t) => t.textContent.includes('쓰던 답을 멈췄습니다')), 5000);
  ok('답을 쓰는 중에 화면을 나가면 멈췄다고 알린다', !!told, $$('.toast').map((t) => t.textContent));
  await until(() => $('.home'));
  await w(600);
  await enter();
  const kept = await until(() => $$('.msg.assistant:not(.live) .md', chat() || document).find((e) => e.textContent.includes('2번째 문단')), 8000);
  ok('멈춘 데까지는 저장되어 있다', !!kept);

  const ng = Object.entries(out).filter(([, v]) => v !== true);
  return JSON.stringify({ pass: `${Object.keys(out).length - ng.length}/${Object.keys(out).length}`, bad: Object.fromEntries(ng) }, null, 1);
})();

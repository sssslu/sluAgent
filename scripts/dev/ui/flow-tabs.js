// 화면 확인(여러 모델의 대화를 한 화면에서): 모델 줄, 섞인 탭, 다른 모델에게 묻기 · 넘기기, 탭 되살리기.
//   node scripts/dev/attach-mock.js
//   FAKE_CHAT=1 SLUAGENT_HF_BASE=http://127.0.0.1:11992 bash scripts/dev/launch-ui.sh <포트> fake <새 이름표>
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-tabs.js
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 15000, step = 60) => {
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
  const A = 'hf.co/mock/sees:Q4_K_M';
  const B = 'hf.co/mock/blind:Q4_K_M';
  const C = 'hf.co/mock/sees:Q8_0';

  await until(() => $('.home'));
  for (const n of [A, B, C]) await window.api.models.pull(n);
  await until(async () => (await window.api.models.list()).length === 3);
  localStorage.setItem('agentDefaults', '{}');
  const enter = async (name) => {
    if ($('.workspace')) {
      btn('모델 목록').click();
      await until(() => $('.home'));
    }
    const card = await until(() => $$('.model-card').find((c) => $('.mc-name', c)?.title === name || $('.mc-name', c)?.textContent.includes(name)) || null);
    $('.btn.primary', card).click();
    await until(() => $('.ws-model'));
    await w(400);
  };
  const chat = () => $('.chat:not([hidden])');
  const input = () => $('.composer-input', chat());
  const model = () => $('.ws-model').title;
  const chip = (n) => $$('.model-chip').find((c) => c.dataset.model === n);
  const tabs = () => $$('.tabbar .tab').map((t) => t.textContent.trim());
  const idle = () => until(() => chat() && !chat().classList.contains('streaming'), 60000); // 바쁜 PC 에서는 엔진이 뜨는 데만 몇십 초가 걸린다
  const answers = () => $$('.msg.assistant:not(.live) .md', chat()).map((e) => e.textContent.trim());
  const send = async (text) => {
    input().value = text;
    input().dispatchEvent(new Event('input'));
    $('.send.primary', chat()).click();
    await w(150);
    await idle();
    await w(120);
  };
  const file = (name, text) => {
    const d = new DataTransfer();
    d.items.add(new File([text], name));
    const p = $('input[type=file]', chat());
    p.files = d.files;
    p.dispatchEvent(new Event('change'));
    return until(() => $('.draft', chat()) && !$('.draft.busy', chat()));
  };

  // ---- 모델 줄 ----
  await enter(A);
  ok('설치한 모델이 모두 펼쳐져 있다', $$('.model-chip:not(.add)').length === 3 && chip(A).classList.contains('on') && chip(A).textContent.includes('sees · Q4_K_M'), $$('.model-chip').map((c) => c.textContent));
  btn('새 대화').click();
  await until(chat);
  await send('첫째 질문');
  ok('A 와 대화', answers()[0]?.includes('글 5자') && !$('.tab-model'), answers());

  chip(B).click();
  await until(() => model() === B && $('.chat-empty', chat()));
  ok('누르면 나가지 않고 그 모델의 새 대화가 열린다', model() === B && tabs().length === 2 && $('.chat-empty-title', chat()).title === B, [model(), tabs()]);
  ok('여러 모델이 섞이면 탭에 모델 이름을 적는다', $$('.tab-model').map((e) => e.textContent).join() === 'sees,blind', $$('.tab-model').map((e) => e.textContent));

  // ---- 적어 둔 글과 붙인 파일을 들고 모델만 바꾸기 ----
  input().value = '쓰던 글';
  await file('메모.txt', '붙인 내용');
  chip(C).click();
  await until(() => model() === C);
  ok('아직 안 보낸 대화는 글과 파일을 그대로 두고 모델만 바뀐다', input().value === '쓰던 글' && $$('.draft', chat()).length === 1 && tabs().length === 2, [input().value, tabs()]);
  chip(B).click();
  await until(() => model() === B);
  await send('쓰던 글');
  ok('바꾼 모델로 보내진다', /글 \d+자/.test(answers()[0] || ''), answers());
  const list = await window.api.sessions.list();
  ok('저장된 대화의 모델도 맞다', list.length === 2 && list.filter((s) => s.model === B).length === 1 && list.filter((s) => s.model === A).length === 1, list.map((s) => s.model));

  // ---- 오가기 ----
  chip(A).click();
  await until(() => model() === A);
  ok('다시 누르면 하던 대화로 돌아간다(새로 만들지 않는다)', tabs().length === 2 && $('.bubble', chat()).textContent === '첫째 질문', tabs());
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', ctrlKey: true, bubbles: true }));
  await w(150);
  ok('Ctrl+Tab 으로 다른 모델의 대화로 넘어가면 위쪽도 바뀐다', model() === B && chip(B).classList.contains('on'), model());
  $$('.tabbar .tab')[0].click();
  await w(150);
  ok('탭을 눌러도 바뀐다', model() === A);

  // ---- 다른 모델에게 ----
  $('.ask-other', chat()).click();
  await until(() => $('.other-row'));
  ok('다른 모델 고르기: 지금 모델은 빠진다', $$('.other-row').map((r) => r.dataset.model).sort().join() === [B, C].sort().join());
  $('[data-act=same]', $$('.other-row').find((r) => r.dataset.model === B)).click();
  await until(() => model() === B && $('.bubble', chat())?.textContent === '첫째 질문');
  await idle();
  await until(() => answers().length === 1);
  ok('같은 질문을 다른 모델에게: 새 탭에서 바로 답한다', tabs().length === 3 && answers()[0].includes('글 5자'), [tabs(), answers()]);
  $$('.tabbar .tab')[0].click();
  await w(150);
  ok('원래 대화는 그대로다', $$('.bubble', chat()).length === 1 && answers().length === 1);
  const answer = answers()[0];
  $('.ask-other', chat()).click();
  await until(() => $('.other-row'));
  $('[data-act=pass]', $$('.other-row').find((r) => r.dataset.model === C)).click();
  await until(() => model() === C);
  ok('답 넘기기: 그 모델의 새 대화에 답이 적혀 있다', input().value.includes(answer) && input().selectionStart === input().value.length && !$('.overlay'), input().value);
  await send(input().value + '이 답이 맞아?');
  ok('이어서 보낼 수 있다', answers().length === 1 && $('.bubble', chat()).textContent.includes(answer));

  // ---- 붙인 파일이 있는 질문을 옮기기 ----
  $$('.tabbar .tab')[1].click(); // B: 메모.txt 를 붙인 대화
  await until(() => $('.att-file', chat()));
  const said = answers()[0];
  $('.ask-other', chat()).click();
  await until(() => $('.other-row'));
  $('[data-act=same]', $$('.other-row').find((r) => r.dataset.model === A)).click();
  await until(() => model() === A && $('.att-file', chat()));
  await idle();
  await until(() => answers().length === 1);
  ok('붙인 파일까지 옮겨 간다', answers()[0] === said, [said, answers()]);
  const forked = (await window.api.sessions.list(A)).sort((a, b) => b.createdAt - a.createdAt)[0].id;
  const orig = (await window.api.sessions.list(B)).find((s) => s.title === '쓰던 글').id;
  await window.api.sessions.remove(orig);
  const att = (await window.api.sessions.get(forked)).messages[0].attachments[0];
  ok('원래 대화를 지워도 옮긴 대화의 파일은 남는다', (await window.api.attach.bytes(forked, att.file)).length > 0);

  // ---- 왼쪽 목록 ----
  $('[data-scope=all]').click();
  await w(80);
  const all = $$('.session').length;
  ok('모든 대화: 모델 이름과 함께', all === (await window.api.sessions.list()).length && $$('.session-model').length === all, [all]);
  // 답을 받아도 다른 줄은 갈아 끼우지 않는다(그 순간 누르던 클릭이 사라진다). 답을 받은 대화는 맨 위로 온다
  const before = $$('.session');
  const count = () => Number($('.session.active .session-sub').dataset.count);
  const had = count();
  const mine = $('.session.active').title;
  const moved = new Set(); // 목록에서 한 번이라도 빠진 줄
  const watch = new MutationObserver((list) => list.forEach((m) => m.removedNodes.forEach((e) => moved.add(e))));
  watch.observe($('.session-list'), { childList: true });
  await send('목록이 그대로인가');
  await until(() => count() > had);
  watch.disconnect();
  const others = [...moved].filter((e) => e.title !== mine);
  ok('답을 받으면 그 대화의 줄만 새로 그리고 맨 위로 올린다', moved.size && !others.length && $$('.session').filter((e) => before.includes(e)).length === all - 1 && $$('.session').length === all && $$('.session')[0].classList.contains('active'), [moved.size, others.length, all, count(), had]);
  $('[data-scope=model]').click();
  await w(80);
  ok('이 모델: 지금 모델의 것만', $$('.session').length === (await window.api.sessions.list(A)).length && !$('.session-model'));

  // ---- 나갔다 들어오기 ----
  const openBefore = tabs().length;
  await enter(C);
  await until(() => $$('.tabbar .tab').length >= openBefore - 1);
  await w(300);
  ok('나갔다 들어와도 모든 모델의 탭이 그대로 열린다', $$('.tabbar .tab').length >= openBefore - 1 && model() === C, [openBefore, tabs(), model()]);
  // 0.8.0 까지의 저장 모양(모델마다 따로)에서 옮겨 오기
  const idsA = (await window.api.sessions.list(A)).map((s) => s.id);
  const idsC = (await window.api.sessions.list(C)).map((s) => s.id);
  btn('모델 목록').click();
  await until(() => $('.home'));
  localStorage.removeItem('tabs:all');
  localStorage.setItem('tabs:' + A, JSON.stringify({ open: idsA, active: idsA[0] }));
  localStorage.setItem('tabs:' + C, JSON.stringify({ open: idsC, active: idsC[0] }));
  await enter(A);
  await until(() => tabs().length === idsA.length + idsC.length, 5000);
  ok('예전 버전에서 열어 둔 탭도 한데 모인다', tabs().length === idsA.length + idsC.length && model() === A, [tabs(), idsA.length, idsC.length]);
  // 빈 대화는 다른 모델로 옮기면 남지 않는다
  const n = tabs().length;
  btn('새 대화').click();
  await until(() => tabs().length === n + 1);
  chip(C).click();
  await until(() => model() === C);
  await w(200);
  ok('안 쓴 빈 대화는 남지 않는다', tabs().length === n && !(await window.api.sessions.list()).some((s) => !s.messageCount), tabs());

  const bad = Object.entries(out).filter(([, v]) => v !== true);
  return JSON.stringify({ pass: `${Object.keys(out).length - bad.length}/${Object.keys(out).length}`, bad: Object.fromEntries(bad) }, null, 1);
})();

// 화면 확인(누르기 · 쓰기가 끊기지 않는가): 다시 그려도 단추와 입력 칸이 그대로인지, 두 번 누르기, 보내지 않은 글, 보이지 않는 재생기.
//   대화:  node scripts/dev/attach-mock.js,  FAKE_CHAT=1 SLUAGENT_HF_BASE=http://127.0.0.1:11992 bash scripts/dev/launch-ui.sh <포트> fake <새 이름표>
//          node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-press.js chat      이어서 화면을 새로 고친 뒤(location.reload()) … chat-after
//   만들기: node scripts/dev/media-mock.js --slow 10,  bash scripts/dev/launch-ui.sh <포트> fake <새 이름표>
//          node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-press.js media
// element.click() 은 누름과 뗌이 한순간이라 "누르는 사이에 단추가 바뀌어 클릭이 사라지는" 결함을 숨긴다. 그래서 다시 그린 뒤에도 같은 요소인지를 본다.
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 20000, step = 50) => {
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
  const load = (name) => import(new URL('js/' + name, location.href).href);
  const toasts = () => $$('#toast-root .toast').map((t) => t.textContent);
  const done = () => {
    const bad = Object.entries(out).filter(([, v]) => v !== true);
    return JSON.stringify({ pass: `${Object.keys(out).length - bad.length}/${Object.keys(out).length}`, bad: Object.fromEntries(bad) }, null, 1);
  };
  const [part] = window.__args;
  await until(() => $('.home') || $('.workspace') || $('.studio'));

  // ==================== 대화 ====================
  if (part === 'chat' || part === 'chat-after') {
    const A = 'hf.co/mock/sees:Q4_K_M';
    const enter = async () => {
      const card = await until(() => $$('.model-card').find((c) => $('.btn.primary', c)));
      $('.btn.primary', card).click();
      await until(() => $('.ws-model'));
    };
    const home = async () => {
      btn('모델 목록').click();
      await until(() => $('.home'));
    };
    const chat = () => $('.chat:not([hidden])');
    const input = () => $('.composer-input', chat());
    const type = (text) => {
      input().value = text;
      input().dispatchEvent(new Event('input'));
    };
    const savedTabs = () => JSON.parse(localStorage.getItem('tabs:all') || '{}').open || [];

    if (part === 'chat-after') {
      await enter();
      await until(() => chat() && input().value);
      ok('앱을 다시 켜도 적어 둔 글이 남아 있다', input().value === '아직 안 보낸 글', chat() && input().value);
      return done();
    }

    await window.api.models.pull(A);
    await until(async () => (await window.api.models.list()).length === 1);
    localStorage.setItem('agentDefaults', '{}');
    await enter();
    btn('새 대화').click();
    await until(chat);

    // 두 번 누르기: 두 번째 누름은 같은 자리에 나타난 [중지]에 떨어진다
    type('첫째 질문');
    $('.send.primary', chat()).click();
    await until(() => !$('.send.danger', chat()).hidden);
    await w(120);
    $('.send.danger', chat()).click();
    await until(() => !chat().classList.contains('streaming'));
    await w(150);
    ok('[보내기]를 두 번 눌러도 답이 나온다', $('.msg.assistant .md', chat())?.textContent.includes('글') && !/중단됨/.test(chat().textContent), chat().textContent.slice(-120));

    // 두 번째 질문은 답이 나오는 중에 멈춘다(중지는 여전히 된다)
    type('둘째 질문 ' + '길게 '.repeat(200));
    $('.send.primary', chat()).click();
    await w(700);
    const mid = chat().classList.contains('streaming');
    $('.send.danger', chat()).click();
    await until(() => !chat().classList.contains('streaming'));
    ok('잠시 뒤의 [중지]는 듣는다', !mid || /중단됨|둘째 질문/.test(chat().textContent));

    // 답이 한 글자도 나오기 전에 멈추기(모델을 올리는 중): 알림 하나만 뜬다
    for (const m of await window.api.models.list()) await window.api.models.unload(m.name);
    $$('#toast-root .toast').forEach((t) => t.remove());
    const before = $$('.msg', chat()).length;
    type('셋째 질문');
    $('.send.primary', chat()).click();
    await w(700);
    $('.send.danger', chat()).click();
    await until(() => !chat().classList.contains('streaming'));
    await w(150);
    ok('답이 나오기 전에 멈추면 오류 알림이 하나 뜬다', toasts().length === 1 && /오류가 발생했습니다: 답이 나오기 전에 중지/.test(toasts()[0]) && $$('.msg', chat()).length === before + 1 && !$('.msg.error', chat()), [toasts(), $$('.msg', chat()).length - before]);

    // 보내지 않은 글과 붙인 파일
    type('아직 안 보낸 글');
    const d = new DataTransfer();
    d.items.add(new File(['메모'], '메모.txt'));
    const p = $('input[type=file]', chat());
    p.files = d.files;
    p.dispatchEvent(new Event('change'));
    await until(() => $('.draft', chat()) && !$('.draft.busy', chat()));
    const x = $('.draft .icon-btn', chat());
    await home();
    await enter();
    await until(() => chat() && input().value);
    ok('모델 목록에 다녀와도 적어 둔 글이 남아 있다', chat() && input().value === '아직 안 보낸 글', chat() && input().value);
    ok('붙여 둔 파일도 남아 있다', $$('.draft-name', chat()).map((e) => e.textContent).join() === '메모.txt', $$('.draft-name').length);
    ok('치운 화면의 단추는 정리됐다', !x.isConnected);

    // 탭을 되살리는 사이에 나가기
    for (let i = 0; i < 3; i++) {
      const had = savedTabs().length;
      btn('새 대화').click();
      await until(() => savedTabs().length > had && $('.chat-empty', chat()));
      type('질문 ' + i);
      $('.send.primary', chat()).click();
      await w(100);
      await until(() => !chat().classList.contains('streaming'));
      await w(650); // [새 대화]를 0.6초 안에 또 누른 것은 두 번 눌린 것으로 보고 듣지 않는다
    }
    const n = savedTabs().length;
    await home();
    const card = await until(() => $$('.model-card').find((c) => $('.btn.primary', c)));
    $('.btn.primary', card).click();
    btn('모델 목록').click(); // 탭을 하나도 되살리기 전에 나간다
    await until(() => $('.home'));
    await w(300);
    ok('탭을 되살리는 사이에 나가도 열어 둔 탭 목록이 그대로다', n >= 4 && savedTabs().length === n, [n, savedTabs().length]);

    // 상자 다시 그리기
    const { patch, h } = await load('util.js');
    const box = document.createElement('div');
    const hits = [];
    const draw = (pct, label = '취소') => patch(box, h('div', { class: 'row', style: { width: pct + '%' } }, `${pct}%`), h('button', { title: 't', disabled: pct > 90, onClick: () => hits.push(label + pct) }, label));
    draw(1);
    const [row, b1] = box.children;
    draw(2);
    b1.click();
    ok('다시 그려도 같은 단추이고, 처리기는 새것이다', box.children[0] === row && box.children[1] === b1 && row.textContent === '2%' && row.style.width === '2%' && hits.join() === '취소2', [hits, box.innerHTML]);
    draw(95);
    draw(3);
    ok('속성도 맞춘다(막았다 풀기)', !b1.disabled && box.children[1] === b1);
    draw(4, '설치');
    b1.click();
    ok('하는 일이 바뀌면 다른 단추다(누르던 [취소]가 [설치]가 되지 않는다)', box.children[1] !== b1 && !hits.includes('설치4'), hits);
    patch(box);
    ok('빈 내용으로 비운다', box.childNodes.length === 0);
    const { fmtDuration } = await load('util.js');
    ok('시간 적기: 60초로 올림되지 않는다', [59940, 59960, 119700, 125000].map(fmtDuration).join() === '59.9초,1분 0초,2분 0초,2분 5초', [59940, 59960, 119700, 125000].map(fmtDuration));

    // 다음 시험(chat-after)이 볼 상태로: 적어 둔 글이 있는 대화를 맨 위 탭으로
    await enter();
    await until(chat);
    const tab = await until(() => $$('.tabbar .tab').find((t) => /첫째 질문/.test(t.textContent)));
    tab.click();
    await w(200);
    return done();
  }

  // ==================== 만들기 ====================
  const { store } = await load('app.js');
  const { aviPlayer } = await load('aviplayer.js');
  const f = (k) => $(`.studio-form [data-f="${k}"]`);
  const go = () => $('[data-act=go]');
  const setVal = (el, v) => {
    el.focus();
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const job = async () => (await window.api.media.state()).job;
  const install = async (item, quant) => {
    await window.api.media.install(item, quant);
    await until(async () => (await window.api.media.models()).some((m) => m.family === item) && !(await window.api.media.installs()).length, 60000);
  };
  const cat = (await window.api.media.catalog()).data.items;
  const smallest = (id) => cat.find((i) => i.id === id).variants[0].quant;
  await install('sd15', smallest('sd15'));
  await install('z-image-turbo', smallest('z-image-turbo'));
  await install('hyperflow-h3-flash', smallest('hyperflow-h3-flash'));
  const idOf = async (family) => (await window.api.media.models()).find((m) => m.family === family).id;
  const open = async (kind, family) => {
    if ($('.studio')) {
      $('[data-act=back]').click();
      await until(() => $('.kind-tabs'));
    }
    $(`.kind-tabs [data-kind=${kind}]`).click();
    const id = await idOf(family);
    const card = await until(() => $(`.model-card[data-model="${id}"]`));
    $('.btn.primary', card).click();
    await until(() => $('.studio') && f('prompt'));
    await w(300);
  };

  await open('image', 'sd15');
  setVal(f('prompt'), '쓰던 글');
  const ta = f('prompt');
  ta.setSelectionRange(2, 2);
  store.emit('media:catalog');
  store.emit('media:models');
  await w(50);
  ok('목록이 새로 와도 쓰던 칸이 그대로다(커서도)', ta.isConnected && document.activeElement === ta && ta.selectionStart === 2, [ta.isConnected, document.activeElement && document.activeElement.className]);

  // 붙여넣기: 글과 그림이 함께 오면(Excel · Word) 글로 둔다
  const png = async () => {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    c.getContext('2d').fillRect(0, 0, 32, 64);
    return new File([await new Promise((r) => c.toBlob(r, 'image/png'))], 'a.png', { type: 'image/png' });
  };
  const paste = async (withText) => {
    const dt = new DataTransfer();
    dt.items.add(await png());
    if (withText) dt.setData('text/plain', '표에서 복사한 글');
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await w(250);
    return $$('.studio-form img').length;
  };
  const [n1, n2] = [await paste(true), await paste(false)];
  ok('글과 함께 온 그림은 넣지 않고, 그림만 온 것은 넣는다', n1 === 0 && n2 === 1, [n1, n2]);

  // 만들기 단추를 두 번 누르기 · 진행률이 바뀌는 동안의 [중지]
  go().click();
  await w(200);
  go().click();
  const stop = await until(() => $('.now-run [data-act=stop]'));
  const p0 = (await job()).percent;
  await until(async () => (await job()).percent > p0 + 15, 20000);
  ok('진행률이 바뀌어도 [중지]는 같은 단추다', !!stop && stop.isConnected, stop && stop.outerHTML);
  await until(async () => (await job()).status !== 'running', 40000);
  ok('[이미지 만들기]를 두 번 눌러도 한 장만, 끝까지 만든다', (await job()).status === 'done' && !(await window.api.media.state()).queue.waiting, await job());
  await until(() => $('.stage-now .compare img') && $$('.gallery .thumb').length === 1);

  // 결과를 만든 모델을 지운 뒤의 "이 설정으로 다시"
  await window.api.media.remove(await idOf('sd15'));
  await until(() => /Z-Image/i.test($('.model-select').selectedOptions[0]?.textContent || ''));
  setVal(f('prompt'), '다른 모델에 쓰던 글');
  $('.gallery .thumb').click();
  (await until(() => btn('이 설정으로 다시'))).click();
  await w(200);
  ok('지운 모델의 설정을 다른 모델에 채우지 않는다', f('prompt').value === '다른 모델에 쓰던 글' && toasts().some((t) => /설치되어 있지 않습니다/.test(t)), [f('prompt').value, toasts()]);
  btn('닫기', $('#modal-root')).click();

  // 보이지 않는 재생기
  await open('video', 'hyperflow-h3-flash');
  setVal(f('prompt'), '소리가 든 영상');
  go().click();
  await until(async () => (await job()).status === 'done' && (await job()).kind === 'video', 60000);
  const player = await until(() => $('.now-done .avi-player'));
  await until(() => player._avi.state().loaded);
  store.emit('media:engines');
  store.emit('media:job');
  await w(100);
  ok('알림이 와도 재생하던 영상을 다시 만들지 않는다', player.isConnected && player._avi.state().playing);
  const o = (await job()).outputs[0];
  const ghost = aviPlayer(o, { muted: true });
  document.body.appendChild(ghost);
  ghost.remove(); // 파일을 읽는 사이에 화면에서 빠졌다
  await w(1200);
  ok('읽는 사이에 화면에서 빠진 재생기는 돌지 않는다', ghost._avi.state().dead && !ghost._avi.state().playing, ghost._avi.state());
  return done();
})();

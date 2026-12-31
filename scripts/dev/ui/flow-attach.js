// 화면 확인(대화에 붙이기). 두 부분으로 나뉘어 있어 앱을 둘 띄워 동시에 돌릴 수 있다.
//   node scripts/dev/attach-mock.js
//   FAKE_CHAT=1 SLUAGENT_HF_BASE=http://127.0.0.1:11992 bash scripts/dev/launch-ui.sh <포트> fake <이름표>
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-attach.js media <webm base64> <mp4 base64>
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-attach.js files <docx base64>
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 20000, step = 60) => {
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
  const bytesOf = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const toasts = () => $$('.toast').map((t) => t.textContent).join(' | ');
  const [part, a1, a2] = window.__args;
  const MODEL = part === 'media' ? 'hf.co/mock/sees:Q4_K_M' : 'hf.co/mock/blind:Q4_K_M';

  // 모델 설치(가짜 6KB) 하고 대화 화면으로
  await until(() => $('.topbar') || $('.model-card') || $('.home'));
  if (!(await window.api.models.list()).some((m) => m.name === MODEL)) {
    await window.api.models.pull(MODEL);
    await until(async () => (await window.api.models.list()).some((m) => m.name === MODEL));
  }
  const short = MODEL.split('/').slice(1).join('/').split(':')[0];
  const card = await until(() => $$('.model-card').find((c) => $('.mc-name', c)?.title.includes(short) && $('.btn.primary', c)));
  if (!card) return JSON.stringify({ error: '모델 카드 없음', cards: $$('.model-card').map((c) => c.textContent.slice(0, 80)) });
  $('.btn.primary', card).click();
  await until(() => $('.ws-model'));
  localStorage.setItem('agentDefaults', '{}');
  await w(300);
  btn('새 대화').click();
  const chatOf = () => $('.chat:not([hidden])');
  await until(chatOf);
  const input = () => $('.composer-input', chatOf());
  const drafts = () => $$('.draft', chatOf());
  const ready = (n) => until(() => drafts().length === n && !$('.draft.busy', chatOf()));
  const dt = (...files) => {
    const d = new DataTransfer();
    for (const f of files) d.items.add(f);
    return d;
  };
  const drop = (...files) => {
    const d = dt(...files);
    for (const type of ['dragenter', 'dragover', 'drop']) $('.messages', chatOf()).dispatchEvent(new DragEvent(type, { dataTransfer: d, bubbles: true, cancelable: true }));
  };
  const paste = (d) => input().dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
  const pick = (...files) => {
    const p = $('input[type=file]', chatOf());
    p.files = dt(...files).files;
    p.dispatchEvent(new Event('change'));
  };
  const send = async (text) => {
    input().value = text;
    $('.send.primary', chatOf()).click();
    await w(150);
    await until(() => !chatOf().classList.contains('streaming'));
    await w(100);
  };
  const lastAnswer = () => $$('.msg.assistant:not(.live) .md', chatOf()).pop()?.textContent.trim() || '';
  const errors = () => $$('.msg.error', chatOf()).map((e) => e.textContent);
  const picture = (cw, ch, type = 'image/png') =>
    new Promise((r) => {
      const c = document.createElement('canvas');
      c.width = cw;
      c.height = ch;
      const g = c.getContext('2d');
      g.fillStyle = '#c33';
      g.fillRect(0, 0, cw / 2, ch);
      c.toBlob(r, type, 0.9);
    });
  const closeModal = async () => {
    btn('닫기', $('.overlay'))?.click();
    await until(() => !$('.overlay'));
  };

  ok('빈 대화에 붙이는 법 안내', /끌어다 놓거나/.test($('.chat-empty', chatOf())?.textContent || ''));

  if (part === 'media') {
    // ---- 그림을 읽는 파일이 없는 모델: 묻고 받는다 ----
    ok('처음에는 그림 표시가 없다', !$$('.ws-meta .cap').some((c) => c.textContent === '사진 보기'));
    paste(dt(new File([await picture(2000, 1000)], '캡처.png', { type: 'image/png' })));
    await ready(1);
    ok('붙여넣은 그림', drafts()[0]?.textContent.includes('2000×1000') && $('img', drafts()[0]).naturalWidth === 1536, drafts().map((d) => d.textContent));
    const pull = await until(() => $('[data-act=vision-pull]'));
    ok('추가 파일이 필요하다고 알린다(크기까지)', !!pull && /6MB/.test($('.vision-note').textContent), $('.vision-note')?.textContent);
    await send('먼저 보내기');
    ok('받기 전에는 보내지지 않는다', !$('.msg.user', chatOf()) && /\[받기\]/.test(toasts()) && input().value === '먼저 보내기', toasts());
    pull.click();
    const mid = await until(() => /받는 중… [1-9]\d?%/.test($('.vision-note')?.textContent || '') && $('.vision-note').textContent, 8000, 20);
    ok('받는 진행률', !!mid, mid);
    btn('취소', $('.vision-note'))?.click();
    ok('취소하면 다시 받을 수 있다', !!(await until(() => $('[data-act=vision-pull]'), 5000)), $('.vision-note')?.textContent);
    $('[data-act=vision-pull]')?.click();
    ok('다 받으면 안내가 사라진다', !!(await until(() => !$('.vision-note'), 15000)), $('.vision-note')?.textContent);
    ok('모델 정보에 이미지 표시', !!(await until(() => $$('.ws-meta .cap').some((c) => c.textContent === '사진 보기'))));

    // ---- 영상: WebM · MP4 · AVI ----
    drop(new File([bytesOf(a1)], '짧은.webm', { type: 'video/webm' }));
    await ready(2);
    pick(new File([bytesOf(a2)], '소리든.mp4', { type: 'video/mp4' }));
    await ready(3);
    const jpg = new Uint8Array(await (await picture(320, 180, 'image/jpeg')).arrayBuffer());
    drop(new File([window.Avi.build({ width: 320, height: 180, fps: 10, frames: Array(50).fill(jpg) })], '앱에서만든.avi'));
    await ready(4);
    const subs = drafts().map((d) => $('.draft-sub', d).textContent);
    ok('영상 세 형식에서 장면을 뽑는다', subs.length === 4 && subs.slice(1).every((s) => /장면 \d장/.test(s)) && /5\.0초 · 장면 5장/.test(subs[3]), subs.concat(toasts()));
    const scenes = subs.slice(1).reduce((n, s) => n + Number(/장면 (\d)장/.exec(s)?.[1] || 0), 0);

    await send('이게 뭐야?');
    ok('그림과 장면이 모두 간다', lastAnswer().startsWith(`그림 ${1 + scenes}장`), [lastAnswer(), errors()]);
    ok('보낸 뒤 첨부 줄이 비고 메시지에 붙는다', !drafts().length && $$('.msg.user .att-img', chatOf()).length === 4);
    const shown = await until(() => $$('.msg.user .att-img img', chatOf()).every((i) => i.naturalWidth > 0));
    ok('저장된 그림이 보인다', !!shown);
    $('.att-img', chatOf()).click();
    ok('눌러서 크게 보기', !!(await until(() => $('.att-view img')?.naturalWidth === 1536)));
    await closeModal();
    $$('.att-img.video', chatOf())[2].click();
    ok('영상은 보낸 장면을 보여 준다', !!(await until(() => $$('.att-frames img').length === 5 && $$('.att-frames img').every((i) => i.naturalWidth === 320))) && $('.att-frames figcaption').textContent === '0.5초');
    await closeModal();

    // ---- 다시 생성 · 다시 열기 · 이어서 묻기 ----
    $$('.regen', chatOf()).pop().click();
    await w(200);
    await until(() => !chatOf().classList.contains('streaming'));
    ok('다시 생성해도 그림이 간다', lastAnswer().startsWith(`그림 ${1 + scenes}장`), lastAnswer());
    $('.tab.active .tab-close').click();
    await until(() => !chatOf());
    $('.session').click();
    await until(chatOf);
    ok('닫았다 열어도 그림이 보인다', !!(await until(() => $$('.msg.user .att-img img', chatOf()).length === 4 && $$('.msg.user .att-img img', chatOf()).every((i) => i.naturalWidth > 0))));
    await send('글로만 이어서');
    ok('이어서 물으면 앞의 그림도 함께 본다', lastAnswer().startsWith(`그림 ${1 + scenes}장`), [lastAnswer(), errors()]);
    pick(new File(['x'], '노래.mp3', { type: 'audio/mpeg' }));
    ok('소리 파일은 못 붙인다고 알린다', !!(await until(() => /소리 파일은 아직/.test(toasts()))) && !drafts().length);
    pick(new File(['깨진 영상'], '깨짐.mp4', { type: 'video/mp4' }));
    ok('열지 못하는 영상도 알린다', !!(await until(() => /영상을 열지 못했습니다/.test(toasts()))) && !drafts().length, toasts());
    pick(new File([await picture(300, 200)], '글없이.png'));
    await ready(1);
    await send('');
    ok('글 없이 그림만 보내기', lastAnswer().startsWith(`그림 ${2 + scenes}장`) && !$('.bubble', $$('.msg.user', chatOf()).pop()), [lastAnswer(), errors()]);
    // 그림이 오간 대화에 긴 파일: 파일을 줄이고, 예전 그림은 빼지 않는다
    pick(new File(['0123456789'.repeat(20000)], '긴글.txt'));
    await ready(1);
    await send('같이 봐 줘');
    const tags = $$('.msg.assistant', chatOf()).pop().querySelector('.msg-foot').textContent;
    ok('긴 파일을 붙여도 예전 그림을 빼지 않는다', lastAnswer().startsWith(`그림 ${2 + scenes}장`) && /파일 앞부분만 읽음/.test(tags) && !/최근 그림만/.test(tags), [lastAnswer(), tags, errors()]);
    // 컨텍스트가 아주 짧으면 예전 그림을 뺀다(가짜 엔진은 그림 하나를 300토큰으로 센다)
    const msid = (await window.api.sessions.list(MODEL))[0].id;
    await window.api.sessions.update(msid, { numCtx: 4096 });
    await window.api.models.unload(MODEL);
    await send('짧은 컨텍스트로');
    const tags2 = $$('.msg.assistant', chatOf()).pop().querySelector('.msg-foot').textContent;
    ok('그래도 모자라면 가장 최근 그림만 보내고 표시한다', lastAnswer().startsWith('그림 1장') && /최근 그림만 봄/.test(tags2), [lastAnswer(), tags2, errors()]);
  } else {
    // ---- 문서 ----
    pick(new File(['첫 줄\n둘째 줄'], '메모.txt'), new File([bytesOf(a1)], '보고서.docx'), new File([Uint8Array.of(0xc7, 0xd1, 0xb1, 0xdb)], '옛날.csv'), new File(['export const a = 1;'], 'code.ts', { type: 'video/mp2t' }));
    await ready(4);
    const subs = drafts().map((d) => $('.draft-sub', d).textContent);
    ok('글 · Word · CP949 · TypeScript', JSON.stringify(subs) === JSON.stringify(['TXT · 8자', 'Word · 6자', 'CSV · 2자', 'TS · 19자']), subs.concat(toasts()));
    ok('문서만 붙이면 그림 안내가 없다', !$('.vision-note'));
    await send('');
    ok('글 없이 문서만 보내기', /^그림 0장과 글 \d+자/.test(lastAnswer()), [lastAnswer(), errors()]);
    ok('대화 이름은 파일 이름으로', !!(await until(() => $('.tab.active .tab-title').textContent.startsWith('메모.txt, 보고서'))), $('.tab.active .tab-title').textContent);
    $$('.att-file', chatOf())[1].click();
    ok('모델이 읽는 글 보기', !!(await until(() => $('.att-text')?.textContent === '보고서 본문')), $('.att-text')?.textContent);
    await closeModal();
    pick(new File([Uint8Array.of(77, 90, 0, 0, 3)], '프로그램.exe'));
    ok('글이 아닌 파일은 알린다', !!(await until(() => /글이 아닌 파일/.test(toasts()))) && !drafts().length, toasts());

    // ---- 긴 파일: 컨텍스트에 맞춰 앞부분만 ----
    pick(new File(['0123456789'.repeat(20000)], '긴글.txt'));
    await ready(1);
    await send('요약해 줘');
    const tag = $$('.msg-foot .tag', chatOf()).map((t) => t.textContent).pop() || '';
    const n = Number(/글 (\d+)자/.exec(lastAnswer())?.[1]);
    ok('긴 파일은 앞부분만 보내고 표시한다', /파일 앞부분만 읽음\(\d+%\)/.test(tag) && n > 20000 && n < 60000, [tag, lastAnswer(), errors()]);
    btn('새 대화').click();
    await until(() => $('.chat-empty', chatOf()));

    // ---- 그림을 못 보는 모델 ----
    pick(new File([await picture(50, 50)], 'a.png'));
    await ready(1);
    ok('그림을 못 보는 모델이라고 알린다', !!(await until(() => /그림을 볼 수 없습니다/.test($('.vision-note.bad')?.textContent || ''))), $('.vision-note')?.textContent);
    await send('그래도');
    ok('그림을 붙인 채로는 보내지지 않는다', !$('.msg.user', chatOf()));
    $('.icon-btn', drafts()[0]).click();
    ok('빼면 안내도 사라진다', $('.attach-strip', chatOf()).hidden && !$('.vision-note'));

    // ---- 보내기에 실패하면 붙인 것이 돌아온다 ----
    const sid = (await window.api.sessions.list(MODEL))[0].id;
    // 없는 작업 폴더의 에이전트로 보내기를 실패하게 한다(에이전트는 24GB 부터라, SLUAGENT_FAKE_HW 로 큰 그래픽카드인 척하고 띄워야 한다)
    await window.api.sessions.update(sid, { agent: { enabled: true, cwd: 'C:\\no-such-folder', web: false } });
    pick(new File(['다시'], '다시.txt'));
    await ready(1);
    await send('실패할 것');
    ok('보내지 못하면 글과 첨부가 입력창으로 돌아온다', drafts().length === 1 && input().value === '실패할 것' && /작업 폴더를 찾을 수 없습니다/.test(errors().join('')), [drafts().length, errors()]);
    await window.api.sessions.update(sid, { agent: { enabled: false, cwd: '', web: false } });
    await send('이제 됨');
    ok('고친 뒤 다시 보내진다', /글 \d+자/.test(lastAnswer()) && !drafts().length, [lastAnswer(), errors()]);

    // Excel 처럼 글과 그림이 함께 복사된 것은 글로 붙여넣는다(가로채지 않는다)
    const both = dt(new File([await picture(10, 10)], 'image.png', { type: 'image/png' }));
    both.setData('text/plain', '가\t나');
    const ev = new ClipboardEvent('paste', { clipboardData: both, bubbles: true, cancelable: true });
    input().dispatchEvent(ev);
    ok('글이 함께 든 복사는 글로', !ev.defaultPrevented && !drafts().length);
    // 여러 개: 10개까지
    pick(...Array.from({ length: 12 }, (_, i) => new File(['x' + i], `f${i}.txt`)));
    await ready(10);
    ok('한 번에 10개까지', drafts().length === 10 && /10개까지/.test(toasts()));
    ok('첨부 줄이 입력창을 밀어내지 않는다', input().getBoundingClientRect().bottom <= innerHeight && $('.composer-box', chatOf()).getBoundingClientRect().height < 330, $('.composer-box', chatOf()).getBoundingClientRect().height);
    const kept = (await window.api.sessions.get(sid)).messages.find((m) => m.attachments).attachments[0].file;
    const had = (await window.api.attach.bytes(sid, kept)).length;
    await window.api.sessions.remove(sid);
    const gone = await window.api.attach.bytes(sid, kept).then(() => false, () => true);
    ok('대화를 지우면 붙인 파일도 지운다', had > 0 && gone, [had, gone]);
  }
  const bad = Object.entries(out).filter(([, v]) => v !== true);
  return JSON.stringify({ pass: `${Object.keys(out).length - bad.length}/${Object.keys(out).length}`, bad: Object.fromEntries(bad) }, null, 1);
})();

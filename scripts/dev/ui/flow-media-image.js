// 화면 확인(이미지): 종류 전환 → 모델 설치(진행 · 취소 · 같이 쓰는 파일) → 만들기(진행 · 미리 보기 · 중지 · 여러 장) → 결과 보기 · 다시 쓰기 · 휴지통. (대기열 · 갤러리는 flow-media-queue.js)
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-media-image.js
// 준비: node scripts/dev/media-mock.js --slow 40  (가짜 Hugging Face),
//       앱은 SLUAGENT_HF_BASE=http://127.0.0.1:11995, SLUAGENT_MEDIA_EXE_SD=<node.exe>, SLUAGENT_MEDIA_PREARGS_SD='["…/scripts/dev/fake-sd.js"]', FAKE_SD_STEP_MS=250 로 띄운다.
// 진짜 엔진 · 모델 · GPU 를 쓰지 않는다. 새 시험 프로필에서 돌린다(설치된 미디어 모델이 없어야 한다).
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = {};
  const fails = [];
  const check = (name, ok, detail) => {
    out[name] = ok ? true : { fail: detail === undefined ? true : detail };
    if (!ok) fails.push(name);
  };
  const until = async (fn, ms = 15000, step = 100) => {
    const t0 = Date.now();
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() - t0 > ms) return null;
      await w(step);
    }
  };
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const text = (el) => (el ? el.innerText.replace(/\s*\n+\s*/g, ' | ') : '');
  const row = (id) => {
    const r = $(`.media-rec[data-item="${id}"]`);
    if (r && !$('.rt-detail', r)) $('.rt-more', r).click(); // 받을 파일 · 라이선스는 줄을 펼쳐야 나온다
    return r;
  };
  const card = (id) => $(`.model-card[data-model="${id}"]`);
  const setVal = (el, v) => {
    el.focus();
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const toasts = () => $$('#toast-root .toast').map((t) => t.textContent);
  const modalBtn = (label) => $$('#modal-root .modal .btn').find((b) => b.textContent.includes(label));

  // ---------- 종류 전환 ----------
  if ($('.studio')) {
    $('[data-act=back]').click();
    await w(300);
  }
  $('.kind-tabs [data-kind=chat]').click();
  await w(300);
  check('대화 홈에 종류 전환이 있다', $$('.kind-tabs .seg-btn').map((b) => b.textContent).join(',') === 'LLM · 대화,이미지 생성,영상 생성,소리' && !!$('.rec-search-input'));
  $('.kind-tabs [data-kind=image]').click();
  await until(() => $$('.media-rec').length >= 8);
  check('이미지 홈: 목록 13개', $$('.media-rec').length === 13, $$('.media-rec').length);
  check('이미지 홈: 고른 종류가 표시된다', $('.kind-tabs .seg-btn.on').dataset.kind === 'image');
  check('이미지 홈: 엔진 상태', /엔진 · stable-diffusion\.cpp/.test(text($('.status-chips'))), text($('.status-chips')));
  check('처음에는 설치된 모델이 없다', /아직 설치된 이미지 생성 모델이 없습니다/.test(text($('.sec .empty'))), text($('.sec .empty')));
  check('영상 모델은 이미지 목록에 없다', !row('wan22-ti2v-5b') && !!row('z-image-turbo'));
  check('돌려 보지 못한 모델은 표시한다', /실제로 돌려 확인하지는 못했습니다/.test(text(row('z-image-turbo'))) && !/돌려 확인하지/.test(text(row('sd15'))));

  // ---------- 양자화 고르기 ----------
  const sel = $('.quant-select', row('sd15'));
  check('양자화 고르기가 있다', !!sel && sel.options.length === 3, sel && sel.options.length);
  const before = text($('.media-size', row('sd15')));
  setVal(sel, 'Q4_0');
  await w(200);
  check('양자화를 바꾸면 받는 양이 바뀐다', text($('.media-size', row('sd15'))) !== before && $('.quant-select', row('sd15')).value === 'Q4_0', [before, text($('.media-size', row('sd15')))]);

  // ---------- 설치 ----------
  $('[data-act=install]', row('sd15')).click();
  const seen = await until(() => $('.pull', row('sd15')) && $('.model-card.pulling .pull'), 5000);
  check('설치: 목록과 내 모델에 진행 표시', !!seen);
  const pct = await until(() => (/(\d+(\.\d+)?)%/.exec(text($('.pull', row('sd15')))) || [])[1], 8000);
  check('설치: 진행률이 보인다', pct !== null, text($('.pull', row('sd15'))));
  await until(() => card('sd/sd15/Q4_0'), 30000);
  check('설치 완료: 내 모델에 나온다', !!card('sd/sd15/Q4_0') && /이미지 만들기/.test(text(card('sd/sd15/Q4_0'))), text($('.model-grid')));
  check('설치 완료: 목록에서 [들어가기]로 바뀐다', /들어가기/.test(text($('.rec-actions', row('sd15')))) && !$('[data-act=install]', row('sd15')));
  check('설치 완료 알림', toasts().some((t) => /Stable Diffusion 1\.5 설치 완료/.test(t)), toasts());

  // 같이 쓰는 파일: Qwen Image 2.1 을 받으면 2.1 Turbo 는 생성 모델만 받으면 된다
  const turboBefore = text($('.media-size', row('qwen-image-21-turbo')));
  $('[data-act=install]', row('qwen-image-21')).click();
  await until(() => $$('.model-card[data-model^="sd/qwen-image-21/"]').length, 40000);
  await w(300);
  const turboAfter = text($('.media-size', row('qwen-image-21-turbo')));
  check('같이 쓰는 파일은 받는 양에서 뺀다', /이미 있음/.test(text($('.rt-detail', row('qwen-image-21-turbo')))) && turboAfter !== turboBefore, [turboBefore, turboAfter]);

  // 취소
  $('[data-act=install]', row('ernie-image-turbo')).click();
  await until(() => $('.pull', row('ernie-image-turbo')), 5000);
  await w(400);
  $('.pull .icon-btn', row('ernie-image-turbo')).click();
  await until(() => $('[data-act=install]', row('ernie-image-turbo')), 8000);
  check('설치 취소: 실패로 남지 않는다', !!$('[data-act=install]', row('ernie-image-turbo')) && !$('.model-card.failed') && !/설치 실패/.test(text(row('ernie-image-turbo'))), text(row('ernie-image-turbo')));

  // ---------- 만들기 화면 ----------
  $('[data-act=open]', card('sd/sd15/Q4_0')).click();
  await until(() => $('.studio'));
  check('만들기 화면이 열린다', !!$('.studio') && /이미지 만들기/.test(text($('.studio-title'))));
  check('모델 고르기에 설치한 모델들이 있다', $$('.model-select option').length === 2 && $('.model-select').value === 'sd/sd15/Q4_0', $$('.model-select option').map((o) => o.textContent));
  const f = (k) => $(`.studio-form [data-f="${k}"]`);
  check('모델의 기본값이 채워져 있다', f('width').value === '512' && f('height').value === '512' && f('steps').value === '20' && f('cfg').value === '7.5', [f('width').value, f('height').value, f('steps').value, f('cfg').value]);
  const go = () => $('[data-act=go]');
  check('글이 비어 있으면 만들기 단추가 꺼져 있다', go().disabled === true);
  setVal(f('prompt'), '빨간 사과 한 개, 나무 탁자 위');
  check('글을 적으면 켜진다', go().disabled === false);
  check('시작 그림 칸이 있다(이미지 → 이미지)', !!$('[data-act=pick-init]'));
  check('입력 칸에 엉뚱한 글자(null · undefined)가 없다', !/\bnull\b|undefined/.test(text($('.studio-form'))), text($('.studio-form')).slice(0, 300));
  check('만들기 단추는 입력 칸 아래에 늘 보인다', go().getBoundingClientRect().height >= 40 && go().getBoundingClientRect().bottom <= window.innerHeight, JSON.stringify(go().getBoundingClientRect()));
  // 크기 고르기
  $$('.studio-form .chips .chip').find((c) => c.textContent === '3:4').click();
  await w(100);
  check('비율 단추가 크기를 바꾼다(64의 배수)', Number(f('width').value) % 64 === 0 && Number(f('height').value) > Number(f('width').value), [f('width').value, f('height').value]);
  setVal(f('width'), '500');
  await w(100);
  check('손으로 넣은 크기는 배수로 맞춘다', f('width').value === '512', f('width').value);
  $$('.studio-form .chips .chip').find((c) => c.textContent === '1:1').click();
  setVal(f('steps'), '6');
  setVal(f('seed'), '777');

  // ---------- 만들기 ----------
  go().click();
  const run = await until(() => $('.now-run'), 5000);
  check('만들기: 진행 표시가 나온다', !!run);
  check('만드는 중에는 [중지]가 나오고, 만들기 단추는 "대기열에 넣기"가 된다', !!$('.now-run [data-act=stop]') && /대기열에 넣기/.test(go().textContent) && go().disabled === false, go().textContent);
  const sampling = await until(() => /그리는 중 \d+\/6/.test(text($('.now-stage'))) && text($('.now-stage')), 15000);
  check('만들기: 단계가 올라간다', !!sampling, text($('.now-stage')));
  const prev = await until(() => $('.now-pic img') && $('.now-pic img').naturalWidth > 0, 10000);
  check('만들기: 미리 보기 그림이 보인다', !!prev);
  await until(() => $('.now-done'), 30000);
  check('완료: 방금 만든 그림을 크게 보여 준다', $$('.now-done .now-out img').length === 1);
  await until(() => $$('.gallery .thumb').length === 1 && $('.gallery .thumb img').naturalWidth > 0, 8000);
  const img = $('.gallery .thumb img');
  check('완료: 만든 것 목록에 나오고 그림이 실제로 열린다', !!img && img.naturalWidth === 512 && /^sluagent-media:\/\/thumb\/image\//.test(img.src), img && [img.src, img.naturalWidth]);
  check('완료: 시드를 알려 준다', /시드 777/.test(text($('.now-cap'))), text($('.now-cap')));
  check('완료 뒤 단추가 다시 "만들기"', /이미지 만들기/.test(go().textContent) && !go().disabled);

  // 여러 장
  setVal(f('count'), '2');
  setVal(f('seed'), '');
  go().click();
  await until(() => $('.now-run'), 5000);
  await until(() => $$('.now-done .now-out').length === 2, 40000);
  await until(() => $$('.gallery .thumb').length === 3, 8000);
  check('여러 장: 두 장을 만들고 목록이 3개가 된다', $$('.now-done .now-out').length === 2 && $$('.gallery .thumb').length === 3, [$$('.now-done .now-out').length, $$('.gallery .thumb').length]);
  setVal(f('count'), '1');

  // 중지
  setVal(f('steps'), '40');
  go().click();
  await until(() => /그리는 중/.test(text($('.now-stage'))), 15000);
  $('[data-act=stop]').click();
  await until(() => /중지했습니다/.test(text($('.stage-now'))), 15000);
  check('중지: 알리고, 결과는 늘지 않는다', /중지했습니다/.test(text($('.stage-now'))) && $$('.gallery .thumb').length === 3, text($('.stage-now')));
  setVal(f('steps'), '6');

  // ---------- 결과 보기 ----------
  $$('.gallery .thumb')[2].click(); // 가장 오래된 것 = 시드 777
  await until(() => $('#modal-root .viewer'), 3000);
  const vt = text($('#modal-root .viewer-side'));
  check('결과 보기: 글 · 모델 · 크기 · 시드가 적혀 있다', /빨간 사과/.test(vt) && /Stable Diffusion 1\.5 · Q4_0/.test(vt) && /512×512/.test(vt) && /777/.test(vt), vt);
  modalBtn('이 설정으로 다시').click();
  await w(300);
  check('이 설정으로 다시: 창이 닫히고 시드가 채워진다', !$('#modal-root .viewer') && f('seed').value === '777' && f('prompt').value.includes('빨간 사과'), [f('seed').value]);
  $$('.gallery .thumb')[0].click();
  await until(() => $('#modal-root .viewer'), 3000);
  modalBtn('휴지통으로').click();
  await until(() => $$('.gallery .thumb').length === 2, 5000);
  if (modalBtn('닫기')) modalBtn('닫기').click(); // 다음 것을 보여 주고 있다
  await until(() => !$('#modal-root .viewer'), 3000);
  check('휴지통으로: 목록에서 사라진다', $$('.gallery .thumb').length === 2 && /전체.*2.*휴지통.*1/.test(text($('.gal-tabs'))), text($('.gal-tabs')));

  // ---------- 시작 그림(이미지 → 이미지) ----------
  {
    const c = document.createElement('canvas');
    c.width = 800;
    c.height = 400;
    const g = c.getContext('2d');
    g.fillStyle = '#c33';
    g.fillRect(0, 0, 800, 400);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'start.png', { type: 'image/png' }));
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await until(() => $('.init-have img'), 5000);
    check('붙여 넣은 그림이 시작 그림이 된다', !!$('.init-have img') && !!f('strength'));
    check('시작 그림의 비율(2:1)에 맞춰 크기를 고친다', f('width').value === '704' && f('height').value === '384', [f('width').value, f('height').value]);
    setVal(f('seed'), '');
    go().click();
    await until(() => $('.now-run'), 5000);
    await until(() => $('.stage-now .compare') && $$('.gallery .thumb').length === 3, 40000);
    const last = (await window.api.media.outputs('image', { limit: 1 })).items[0];
    check('시작 그림으로 만든 결과가 기록된다(이미지 → 이미지, 704×384)', last && last.task === 'i2i' && last.width === 704 && last.height === 384, last && [last.task, last.width, last.height]);
    $$('.init-side .btn').find((b) => b.textContent.includes('그림 빼기')).click();
    await w(200);
    check('그림 빼기', !$('.init-have') && !!$('[data-act=pick-init]'));
    $$('.studio-form .chips .chip').find((c2) => c2.textContent === '1:1').click();
  }

  // ---------- 나갔다 들어오기 ----------
  $('[data-act=back]').click();
  await until(() => $('.media-home'));
  check('뒤로: 이미지 홈으로 돌아온다', !!$('.media-home') && $('.kind-tabs .seg-btn.on').dataset.kind === 'image');
  $('[data-act=open]', card('sd/sd15/Q4_0')).click();
  await until(() => $('.studio'));
  await until(() => $$('.gallery .thumb').length === 3, 5000);
  check('다시 들어오면 적어 둔 글과 결과가 그대로다', f('prompt').value.includes('빨간 사과') && $$('.gallery .thumb').length === 3, [f('prompt').value, $$('.gallery .thumb').length]);
  $('[data-act=back]').click();
  await until(() => $('.media-home'));
  $('.kind-tabs [data-kind=chat]').click();
  await until(() => $('.rec-search-input'));
  check('대화 홈으로 돌아가도 그대로다', !!$('.rec-search-input') && !$('.media-home'));
  $('.kind-tabs [data-kind=image]').click();
  await until(() => $('.media-home'));

  out.fails = fails;
  out.summary = `${Object.keys(out).length - 2 - fails.length + 1}/${Object.keys(out).length - 1} 통과`;
  return JSON.stringify(out, null, 1);
})();

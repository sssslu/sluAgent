// 화면 확인(영상): 영상 홈 → 설치(생성 모델이 둘인 계열 포함) → 만들기(프레임 규칙 · 길이 · 형식 · 진행 · 재생) → 시작 그림이 필요한 모델 → 결과 보기.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-media-video.js
// 준비: node scripts/dev/media-mock.js --slow 30
//       앱은 SLUAGENT_HF_BASE=http://127.0.0.1:11995, SLUAGENT_MEDIA_EXE_SD=<node.exe>, SLUAGENT_MEDIA_PREARGS_SD='["…/scripts/dev/fake-sd.js"]',
//       FAKE_SD_STEP_MS=250, FAKE_SD_VIDEO=<…/scripts/dev/fixtures/tiny-vp8.webm> 로 띄운다(가짜 엔진이 이 파일을 "만든 영상"으로 내준다).
// 진짜 엔진 · 모델 · GPU 를 쓰지 않는다. 영상 모델이 설치되지 않은 시험 프로필에서 돌린다.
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
  const f = (k) => $(`.studio-form [data-f="${k}"]`);
  const go = () => $('[data-act=go]');
  const modalBtn = (label) => $$('#modal-root .modal .btn').find((b) => b.textContent.includes(label));

  // ---------- 영상 홈 ----------
  if ($('.studio')) {
    $('[data-act=back]').click();
    await w(300);
  }
  $('.kind-tabs [data-kind=video]').click();
  await until(() => $$('.media-rec').length >= 5);
  check('영상 홈: 목록 9개, 이미지 모델은 없다', $$('.media-rec').length === 9 && !row('sd15') && !!row('wan21-t2v-1.3b'), $$('.media-rec').length);
  check('영상 홈: 제목과 고른 종류', /내 영상 생성 모델/.test(text($('.sec-head'))) && $('.kind-tabs .seg-btn.on').dataset.kind === 'video');
  check('모델이 하는 일을 적는다(글 → 영상 / 이미지 → 영상)', /글 → 영상/.test(text(row('wan21-t2v-1.3b'))) && !/이미지 → 영상/.test(text(row('wan21-t2v-1.3b'))) && /이미지 → 영상/.test(text(row('wan22-i2v-a14b'))) && !/글 → 영상/.test(text(row('wan22-i2v-a14b'))));
  check('기본 길이를 적는다', /33프레임/.test(text(row('wan21-t2v-1.3b'))) && /121프레임/.test(text(row('ltx23-distilled'))), text(row('ltx23-distilled')));

  // ---------- 설치 ----------
  $('[data-act=install]', row('wan21-t2v-1.3b')).click();
  await until(() => card('sd/wan21-t2v-1.3b/FP16'), 40000);
  check('설치: 양자화가 하나뿐인 모델(FP16)', !!card('sd/wan21-t2v-1.3b/FP16') && /영상 만들기/.test(text(card('sd/wan21-t2v-1.3b/FP16'))), text($('.model-grid')));
  const sel = $('.quant-select', row('wan22-i2v-a14b'));
  setVal(sel, 'Q4_0');
  await w(200);
  $('[data-act=install]', row('wan22-i2v-a14b')).click();
  await until(() => card('sd/wan22-i2v-a14b/Q4_0'), 60000);
  const c2 = text(card('sd/wan22-i2v-a14b/Q4_0'));
  check('설치: 생성 모델 파일이 둘인 계열(앞 단계 · 뒤 단계)', !!card('sd/wan22-i2v-a14b/Q4_0') && /Wan 2\.2 I2V A14B/.test(c2), c2);
  const m2 = (await window.api.media.models('video')).find((m) => m.id === 'sd/wan22-i2v-a14b/Q4_0');
  check('설치 기록: 슬롯 4개(앞 · 뒤 생성 모델, 글 인코더, VAE)', m2 && Object.keys(m2.slots || {}).sort().join(',') === 'diffusion_model,high_noise_diffusion_model,t5xxl,vae', m2 && Object.keys(m2.slots || {}));
  // 같은 글 인코더 · VAE 를 쓰는 다른 Wan 모델은 받는 양이 줄어든다
  check('같이 쓰는 파일(글 인코더)은 다시 받지 않는다', /이미 있음/.test(text($('.rt-detail', row('wan22-t2v-a14b')))), text($('.media-size', row('wan22-t2v-a14b'))));

  // ---------- 만들기 화면(글 → 영상) ----------
  $('[data-act=open]', card('sd/wan21-t2v-1.3b/FP16')).click();
  await until(() => $('.studio'));
  check('만들기 화면: 제목이 "영상 만들기"', /영상 만들기/.test(text($('.studio-title'))) && /영상 만들기/.test(go().textContent));
  check('모델의 기본값(832×480 · 20단계 · 33프레임 · 16장/초)', f('width').value === '832' && f('height').value === '480' && f('steps').value === '20' && f('frames').value === '33' && f('fps').value === '16', [f('width').value, f('height').value, f('steps').value, f('frames').value, f('fps').value]);
  check('글로만 만드는 모델에는 시작 그림 칸이 없다', !$('[data-act=pick-init]') && !$('.init-have'));
  check('영상에는 장수 칸이 없고 형식 고르기가 있다', !f('count') && !!f('format') && f('format').value === 'auto');
  const hint = () => text($$('.studio-form .fld').find((e) => /길이/.test(e.textContent)));
  check('길이 안내: 33프레임 = 약 2.1초, 4의 배수 + 1', /33프레임 = 약 2\.1초/.test(hint()) && /4의 배수 \+ 1/.test(hint()), hint());
  setVal(f('frames'), '30');
  await w(150);
  check('프레임 수를 고치면 안내가 규칙에 맞춘 값을 알려 준다(30 → 33)', /33프레임/.test(hint()), hint());
  setVal(f('frames'), '50');
  setVal(f('fps'), '10');
  await w(150);
  check('50프레임 · 10장/초 → 53프레임 = 약 5.3초', /53프레임 = 약 5\.3초/.test(hint()), hint());
  setVal(f('frames'), '17');
  setVal(f('fps'), '16');
  setVal(f('steps'), '5');
  setVal(f('seed'), '11');
  check('글이 비어 있으면 만들 수 없다', go().disabled === true);
  setVal(f('prompt'), '노을 지는 바닷가를 걷는 강아지');
  check('입력 칸에 엉뚱한 글자가 없다', !/\bnull\b|undefined|NaN/.test(text($('.studio-form'))), text($('.studio-form')).slice(0, 400));

  // ---------- 만들기 ----------
  go().click();
  await until(() => $('.now-run'), 5000);
  const stage = await until(() => /그리는 중 \d+\/5/.test(text($('.now-stage'))) && text($('.now-stage')), 15000);
  check('만들기: 단계가 올라간다', !!stage, text($('.now-stage')));
  await until(() => $('.now-done video'), 40000);
  const v = $('.now-done video');
  await until(() => v && v.readyState >= 2 && v.videoWidth > 0, 8000);
  check('완료: 방금 만든 영상이 재생된다', !!v && v.videoWidth === 160 && v.videoHeight === 96 && v.controls === true, v && [v.readyState, v.videoWidth, v.error && v.error.message]);
  await until(() => $$('.gallery .thumb').length === 1, 8000);
  check('완료: 만든 것 목록에 길이와 함께 나온다', $$('.gallery .thumb').length === 1 && /1\.1초/.test(text($('.gallery .thumb .thumb-badge'))) && /전체.*1/.test(text($('.gal-tabs'))), [text($('.gallery .thumb')), text($('.gal-tabs'))]);
  const rec = (await window.api.media.outputs('video', { limit: 1 })).items[0];
  check('기록: 영상 · webm · 17프레임 · 16장/초 · 글 → 영상', rec && rec.kind === 'video' && rec.ext === 'webm' && rec.frames === 17 && rec.fps === 16 && rec.task === 't2v' && rec.seed === 11, rec && [rec.kind, rec.ext, rec.frames, rec.fps, rec.task, rec.seed]);
  check('이미지 결과와 섞이지 않는다', (await window.api.media.outputs('image', { limit: 1 })).items.every((o) => o.kind === 'image'));

  // 결과 보기
  $('.gallery .thumb').click();
  await until(() => $('#modal-root .viewer'), 3000);
  const vt = text($('#modal-root .viewer-side'));
  check('결과 보기: 길이 · 크기 · 모델이 적혀 있다', /17프레임 · 16장\/초 · 1\.1초/.test(vt) && /832×480/.test(vt) && /Wan 2\.1 T2V 1\.3B/.test(vt), vt);
  const vv = $('#modal-root .viewer-media video');
  await until(() => vv && vv.readyState >= 2, 5000);
  check('결과 보기: 영상이 재생된다', !!vv && vv.videoWidth === 160);
  const was = vv.paused;
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  await w(200);
  check('결과 보기: Space 는 재생 · 멈춤이다(단추를 누르지 않는다)', vv.isConnected && vv.paused === !was && !!$('#modal-root .viewer'), [was, vv.paused]);
  $('[data-act=star]', $('#modal-root')).click();
  await until(() => $('#modal-root .viewer-star.on'), 3000);
  check('즐겨찾기를 눌러도 영상이 처음으로 돌아가지 않는다', $('#modal-root .viewer-media video') === vv);
  modalBtn('이 설정으로 다시').click();
  await w(300);
  check('이 설정으로 다시: 프레임 · 시드가 채워진다', f('frames').value === '17' && f('seed').value === '11');

  // 중지
  setVal(f('steps'), '40');
  go().click();
  await until(() => /그리는 중/.test(text($('.now-stage'))), 15000);
  $('[data-act=stop]').click();
  await until(() => /중지했습니다/.test(text($('.stage-now'))), 15000);
  check('중지: 결과가 늘지 않는다', /중지했습니다/.test(text($('.stage-now'))) && $$('.gallery .thumb').length === 1);
  setVal(f('steps'), '5');

  // ---------- 시작 그림이 필요한 모델(이미지 → 영상) ----------
  setVal($('.model-select'), 'sd/wan22-i2v-a14b/Q4_0');
  await until(() => $('[data-act=pick-init]'), 3000);
  check('모델을 바꾸면 그 모델의 기본값으로 바뀐다(1280×720)', f('width').value === '1280' && f('height').value === '720', [f('width').value, f('height').value]);
  check('시작 그림이 필요하다고 알린다', /필요/.test(text($('[data-act=pick-init]'))));
  setVal(f('prompt'), '천천히 고개를 돌린다');
  check('시작 그림이 없으면 만들 수 없다', go().disabled === true && /시작 그림/.test(go().title), go().title);
  {
    const c = document.createElement('canvas');
    c.width = 640;
    c.height = 640;
    const g = c.getContext('2d');
    g.fillStyle = '#2a6';
    g.fillRect(0, 0, 640, 640);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'start.png', { type: 'image/png' }));
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }
  await until(() => $('.init-have img'), 5000);
  check('시작 그림을 넣으면 만들 수 있다', go().disabled === false && !f('strength'));
  check('정사각형 그림에 맞춰 크기를 고친다(16의 배수)', f('width').value === f('height').value && Number(f('width').value) % 16 === 0, [f('width').value, f('height').value]);
  setVal(f('frames'), '9');
  setVal(f('steps'), '4');
  go().click();
  await until(() => $('.now-run'), 5000);
  await until(() => $('.now-done video') && $$('.gallery .thumb').length === 2, 40000);
  const rec2 = (await window.api.media.outputs('video', { limit: 1 })).items[0];
  check('이미지 → 영상으로 기록된다(9프레임)', rec2 && rec2.task === 'i2v' && rec2.frames === 9 && /Wan 2\.2 I2V/.test(rec2.modelName), rec2 && [rec2.task, rec2.frames, rec2.modelName]);

  // 지우기
  $$('.gallery .thumb')[0].click();
  await until(() => $('#modal-root .viewer'), 3000);
  modalBtn('휴지통으로').click();
  await until(() => $$('.gallery .thumb').length === 1, 5000);
  if (modalBtn('닫기')) modalBtn('닫기').click(); // 다음 것을 보여 주고 있다
  await until(() => !$('#modal-root .viewer'), 3000);
  check('휴지통으로: 목록에서 사라진다', $$('.gallery .thumb').length === 1);

  $('[data-act=back]').click();
  await until(() => $('.media-home'));
  check('뒤로: 영상 홈으로 돌아온다', $('.kind-tabs .seg-btn.on').dataset.kind === 'video' && $$('.model-card').length === 2);

  out.fails = fails;
  out.summary = `${Object.keys(out).length - 1 - fails.length}/${Object.keys(out).length - 1} 통과`;
  return JSON.stringify(out, null, 1);
})();

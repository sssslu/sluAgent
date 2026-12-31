// 화면 확인(MiniMax H3 계열): 목록에 모두 보이는지 → 설치 → 소리가 든 영상 만들기(AVI) → 앱 안에서 재생 → 형식 고르기(MP4) → 참고 그림(Ref2VA) → 고정 단계(이미지).
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-media-h3.js
// 준비: node scripts/dev/media-mock.js --slow 30,  bash scripts/dev/launch-ui.sh <port> fake <이름표>
// 진짜 엔진 · 모델 · GPU 를 쓰지 않는다(가짜 엔진이 그림 + 소리가 든 작은 AVI 를 만들어 준다). H3 모델이 설치되지 않은 시험 프로필에서 돌린다.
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
  const pastePng = async (color) => {
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 200;
    const g = c.getContext('2d');
    g.fillStyle = color;
    g.fillRect(0, 0, 320, 200);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'ref.png', { type: 'image/png' }));
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  };
  const closeModal = async () => {
    const x = $('#modal-root .modal [data-act=close], #modal-root .modal .modal-close');
    if (x) x.click();
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await until(() => !$('#modal-root .viewer'), 3000);
  };

  // ---------- 목록 ----------
  if ($('.studio')) {
    $('[data-act=back]').click();
    await w(300);
  }
  $('.kind-tabs [data-kind=video]').click();
  await until(() => row('hyperflow-h3-flash'));
  const H3V = ['minimax-h3', 'minimax-h3-pruned', 'hyperflow-h3-flash', 'minimax-h3-ref2va-pruned'];
  check('영상 목록에 H3 계열 4개가 모두 있다', H3V.every((id) => !!row(id)), H3V.filter((id) => !row(id)));
  check('소리를 함께 만든다고 적는다', H3V.every((id) => /소리 포함/.test(text(row(id)))) && !/소리 포함/.test(text(row('wan21-t2v-1.3b'))), text(row('hyperflow-h3-flash')));
  check('참고 그림 → 영상은 Ref2VA 에만', /참고 그림 → 영상/.test(text(row('minimax-h3-ref2va-pruned'))) && !/참고 그림 → 영상/.test(text(row('hyperflow-h3-flash'))));
  check('라이선스에 지역 제한을 적는다', H3V.every((id) => /지역 제한/.test(text(row(id)))), text(row('minimax-h3')));
  const licEl = $$('*', row('minimax-h3')).find((e) => /한국/.test(e.getAttribute('title') || ''));
  check('라이선스 설명에 빠지는 지역(한국 · 미국 · EU · 영국)을 적는다', !!licEl && /미국/.test(licEl.title) && /EU/.test(licEl.title) && /영국/.test(licEl.title), licEl && licEl.title);
  check('기본 길이 56프레임 · 24장/초', /56프레임/.test(text(row('hyperflow-h3-flash'))), text(row('hyperflow-h3-flash')));
  check('목록에 엉뚱한 글자가 없다', H3V.every((id) => !/\bnull\b|undefined|NaN/.test(text(row(id)))));
  $('.kind-tabs [data-kind=image]').click();
  await until(() => row('minimax-h3-image'));
  check('이미지 목록에 H3 Image · P-H3 Image 가 있다', !!row('minimax-h3-image') && !!row('p-h3-image') && !/소리 포함/.test(text(row('minimax-h3-image'))));

  // ---------- 설치(영상) ----------
  $('.kind-tabs [data-kind=video]').click();
  await until(() => row('hyperflow-h3-flash'));
  setVal($('.quant-select', row('hyperflow-h3-flash')), 'Q4_0');
  await w(200);
  $('[data-act=install]', row('hyperflow-h3-flash')).click();
  await until(() => card('sd/hyperflow-h3-flash/Q4_0'), 60000);
  const m1 = (await window.api.media.models('video')).find((m) => m.id === 'sd/hyperflow-h3-flash/Q4_0');
  check('설치: 슬롯 4개(생성 모델 · 글 인코더 · 영상 VAE · 소리 VAE)', m1 && Object.keys(m1.slots || {}).sort().join(',') === 'audio_vae,diffusion_model,llm,vae', m1 && Object.keys(m1.slots || {}));
  check('같이 쓰는 파일(글 인코더 · VAE)은 다시 받지 않는다', /이미 있음/.test(text($('.rt-detail', row('minimax-h3-pruned')))), text($('.media-size', row('minimax-h3-pruned'))));

  // ---------- 만들기: 소리가 든 영상 ----------
  $('[data-act=open]', card('sd/hyperflow-h3-flash/Q4_0')).click();
  await until(() => $('.studio'));
  check('기본값: 864×480 · 56프레임 · 형식 자동', f('width').value === '864' && f('height').value === '480' && f('frames').value === '56' && f('format').value === 'auto', [f('width').value, f('height').value, f('frames').value, f('format').value]);
  check('단계 수는 6으로 정해져 있다(고칠 수 없다)', f('steps').value === '6' && f('steps').disabled === true && /6단계로 정해져/.test($('.more').textContent), [f('steps').value, f('steps').disabled]);
  check('초당 장수는 24로 고정', !f('fps') && /초당 24장 고정/.test(text($('.studio-form'))));
  const fmtText = text($$('.studio-form .fld').find((e) => /파일 형식/.test(e.textContent)));
  check('형식 안내: 소리는 AVI 와 MP4 에만', /자동 \(AVI · 소리 포함\)/.test(f('format').options[0].textContent) && /소리는 AVI 와 MP4 에만/.test(fmtText), fmtText);
  check('시작 그림 칸이 있고 참고 그림 칸은 없다', !!$('[data-act=pick-init]') && !$('[data-act=pick-ref]'));
  const hint = () => text($$('.studio-form .fld').find((e) => /길이/.test(e.textContent)));
  setVal(f('frames'), '20');
  await w(150);
  check('길이 안내: 17의 배수 + 5 (20 → 22프레임)', /22프레임 = 약 0\.9초/.test(hint()) && /17의 배수 \+ 5/.test(hint()), hint());
  setVal(f('seed'), '7');
  setVal(f('prompt'), '강아지가 짖는다. 멍멍 소리');
  go().click();
  await until(() => $('.now-run'), 5000);
  const stage = await until(() => /그리는 중 \d+\/6/.test(text($('.now-stage'))) && text($('.now-stage')), 20000);
  check('만들기: 6단계로 진행한다', !!stage, text($('.now-stage')));
  const p1 = await until(() => $('.now-done .avi-player'), 40000);
  const st1 = await until(() => p1 && p1._avi && p1._avi.state().loaded && p1._avi.state().drawn >= 0 && p1._avi.state(), 10000);
  check('완료: AVI 를 앱이 직접 풀어 보여 준다(96×54 · 22장 · 24장/초)', !!st1 && st1.frames === 22 && st1.fps === 24 && st1.width === 96 && !st1.failed, st1 || (p1 && p1._avi.state()));
  check('방금 만든 것은 소리를 끈 채 돌려 본다(막대 없음)', !!st1 && st1.hasAudio === true && st1.muted === true && st1.playing === true && !$('.now-done .avi-bar'), st1);
  const cv = $('.now-done .avi-canvas');
  const px = cv && cv.getContext('2d').getImageData(10, 10, 1, 1).data;
  check('그림이 실제로 그려졌다', !!px && px[3] === 255 && px[0] + px[1] + px[2] > 0 && cv.hidden === false, px && [...px]);
  await until(() => $$('.gallery .thumb').length === 1, 8000);
  const th = $('.gallery .thumb');
  await until(() => $('img', th) && $('img', th).naturalWidth > 0, 5000);
  check('목록: 첫 장면 그림과 "소리" 표시 · 길이', !!$('img', th) && $('img', th).naturalWidth === 96 && /소리/.test(text($('.thumb-badge.left', th))) && /0\.9초/.test(text(th)), text(th));
  const rec = (await window.api.media.outputs('video', { limit: 1 })).items[0];
  check('기록: avi · 22프레임 · 24장/초 · 소리 있음 · 6단계', rec && rec.ext === 'avi' && rec.frames === 22 && rec.fps === 24 && rec.sound === true && rec.steps === 6 && rec.seed === 7 && /\.poster\.jpg$/.test(rec.posterUrl || ''), rec && [rec.ext, rec.frames, rec.fps, rec.sound, rec.steps, rec.posterUrl]);

  // ---------- 결과 보기: 재생 막대 · 소리 ----------
  th.click();
  await until(() => $('#modal-root .viewer .avi-player'), 3000);
  const p2 = $('#modal-root .viewer .avi-player');
  const st2 = await until(() => p2._avi.state().loaded && p2._avi.state().drawn >= 0 && p2._avi.state(), 10000);
  check('결과 보기: 재생 막대가 있고 소리를 켠 채 재생한다', !!st2 && st2.playing === true && st2.muted === false && st2.hasAudio === true && !!$('.avi-bar', p2), st2);
  check('소리 길이가 영상 길이와 같다(약 0.9초)', !!st2 && Math.abs(st2.audioSeconds - 22 / 24) < 0.02, st2 && st2.audioSeconds);
  await until(() => p2._avi.state().sounding, 3000);
  check('소리를 실제로 내보내고 있다', p2._avi.state().sounding === true, p2._avi.state());
  const a = p2._avi.state().pos;
  await w(400);
  const moved = p2._avi.state();
  check('재생 위치가 움직인다', moved.pos !== a && moved.drawn >= 0, [a, moved.pos]);
  check('막대: 시간 · 소리 단추', /^0\.\d \/ 0\.9초$/.test(text($('.avi-time', p2))) && /소리 켜짐/.test(text($('[data-act=avi-sound]', p2))), [text($('.avi-time', p2)), text($('[data-act=avi-sound]', p2))]);
  $('[data-act=avi-sound]', p2).click();
  await w(150);
  check('소리 끄기', p2._avi.state().muted === true && p2._avi.state().sounding === false && /소리 꺼짐/.test(text($('[data-act=avi-sound]', p2))));
  $('[data-act=avi-play]', p2).click();
  await w(150);
  const paused = p2._avi.state().pos;
  await w(300);
  check('멈춤: 위치가 그대로다', p2._avi.state().playing === false && p2._avi.state().pos === paused);
  const seek = $('.avi-seek', p2);
  seek.value = '15';
  seek.dispatchEvent(new Event('input', { bubbles: true }));
  await until(() => p2._avi.state().drawn === 15, 3000);
  check('위치 옮기기: 15번째 장면을 그린다', p2._avi.state().drawn === 15, p2._avi.state().drawn);
  const vt = text($('#modal-root .viewer-side'));
  check('결과 보기: 소리 있음 · 길이 · 단계가 적혀 있다', /소리 \| 있음/.test(vt) && /22프레임 · 24장\/초 · 0\.9초/.test(vt) && /6 · 1/.test(vt) && /\.avi/.test(vt), vt);
  await closeModal();
  await w(300);
  check('창을 닫으면 재생기를 정리한다', p2._avi.state().dead === true && p2._avi.state().sounding === false, p2._avi.state());

  // ---------- 형식 고르기: MP4(소리 포함) ----------
  setVal(f('format'), 'mp4');
  go().click();
  await until(() => $('.now-run'), 5000);
  const mv = await until(() => $('.now-done video'), 40000);
  await until(() => mv && mv.readyState >= 2 && mv.videoWidth > 0, 8000);
  check('MP4: 앱 안에서 바로 재생된다(조각난 MP4 · H.264 + AAC)', !!mv && mv.videoWidth === 96 && mv.videoHeight === 54 && !mv.error, mv && [mv.readyState, mv.videoWidth, mv.error && mv.error.message]);
  await until(() => $$('.gallery .thumb').length === 2, 8000);
  const rec2 = (await window.api.media.outputs('video', { limit: 1 })).items[0];
  check('MP4 기록: 소리 있음', rec2 && rec2.ext === 'mp4' && rec2.sound === true && !rec2.posterUrl, rec2 && [rec2.ext, rec2.sound]);
  $$('.gallery .thumb')[0].click();
  await until(() => $('#modal-root .viewer video'), 3000);
  const vv = $('#modal-root .viewer video');
  await until(() => vv.readyState >= 2, 5000);
  check('MP4 결과 보기: 소리를 켠 채 연다', vv.muted === false && vv.controls === true, [vv.muted, vv.controls]);
  await closeModal();
  setVal(f('format'), 'auto');

  // ---------- 참고 그림(Ref2VA) ----------
  $('[data-act=back]').click();
  await until(() => $('.media-home') && row('minimax-h3-ref2va-pruned'));
  setVal($('.quant-select', row('minimax-h3-ref2va-pruned')), 'Q4_0');
  await w(200);
  $('[data-act=install]', row('minimax-h3-ref2va-pruned')).click();
  await until(() => card('sd/minimax-h3-ref2va-pruned/Q4_0'), 60000);
  $('[data-act=open]', card('sd/minimax-h3-ref2va-pruned/Q4_0')).click();
  await until(() => $('.studio') && $('[data-act=pick-ref]'), 5000);
  check('Ref2VA: 참고 그림 칸이 있고 시작 그림 칸은 없다', !!$('[data-act=pick-ref]') && !$('[data-act=pick-init]'));
  check('Ref2VA: 단계 수를 고칠 수 있다(기본 20)', f('steps').value === '20' && f('steps').disabled === false, [f('steps').value, f('steps').disabled]);
  await pastePng('#c33');
  await until(() => $$('.ref-item').length === 1, 5000);
  await pastePng('#36c');
  await until(() => $$('.ref-item').length === 2, 5000);
  check('붙여 넣은 그림이 참고 그림으로 들어간다(2장)', $$('.ref-item').length === 2 && /<Picture 2>/.test(text($$('.ref-item')[1])) && /2\/9/.test(text($('[data-act=pick-ref]'))), text($('[data-box=refs]')));
  setVal(f('prompt'), '카페에서 ');
  f('prompt').setSelectionRange(5, 5);
  $('.ref-tag', $$('.ref-item')[0]).click();
  await w(100);
  check('이름표를 누르면 글에 <Picture 1> 이 들어간다', f('prompt').value === '카페에서 <Picture 1>', f('prompt').value);
  $('.ref-del', $$('.ref-item')[1]).click();
  await w(100);
  check('참고 그림 빼기', $$('.ref-item').length === 1);
  await pastePng('#3c6');
  await until(() => $$('.ref-item').length === 2, 5000);
  setVal(f('frames'), '5');
  setVal(f('steps'), '4');
  go().click();
  await until(() => $('.now-run'), 5000);
  await until(() => $('.now-done .avi-player'), 40000);
  const rec3 = (await window.api.media.outputs('video', { limit: 1 })).items[0];
  check('기록: 참고 그림 → 영상 · 2장 · 소리 있음', rec3 && rec3.task === 'r2v' && rec3.refs === 2 && rec3.sound === true && rec3.ext === 'avi' && rec3.frames === 5, rec3 && [rec3.task, rec3.refs, rec3.sound, rec3.ext, rec3.frames]);
  await until(() => $$('.gallery .thumb').length === 3, 8000);
  $$('.gallery .thumb')[0].click();
  await until(() => $('#modal-root .viewer'), 3000);
  check('결과 보기: 넣었던 참고 그림이 보인다', $$('#modal-root .src-list img').length === 2 && (await until(() => $('#modal-root .src-list img').naturalWidth > 0, 3000)), text($('#modal-root .viewer-side')));
  modalBtn('휴지통으로').click();
  await until(() => $$('.gallery .thumb').length === 2, 5000);
  if (modalBtn('닫기')) modalBtn('닫기').click(); // 다음 것을 보여 주고 있다
  await until(() => !$('#modal-root .viewer'), 3000);
  check('휴지통으로: 목록에서 사라진다', $$('.gallery .thumb').length === 2);

  // ---------- 이미지: 고정 단계 ----------
  $('[data-act=back]').click();
  await until(() => $('.media-home'));
  $('.kind-tabs [data-kind=image]').click();
  await until(() => row('minimax-h3-image'));
  setVal($('.quant-select', row('minimax-h3-image')), 'Q4_0');
  await w(200);
  $('[data-act=install]', row('minimax-h3-image')).click();
  await until(() => card('sd/minimax-h3-image/Q4_0'), 60000);
  $('[data-act=open]', card('sd/minimax-h3-image/Q4_0')).click();
  await until(() => $('.studio') && f('steps'));
  check('H3 Image: 1024×1024 · 6단계 고정 · 그림을 넣어 고칠 수 있다', f('width').value === '1024' && f('steps').value === '6' && f('steps').disabled === true && !!$('[data-act=pick-ref]') && $('[data-mode=edit]').classList.contains('on'), [f('width').value, f('steps').value, f('steps').disabled]);
  setVal(f('prompt'), '빨간 사과');
  setVal(f('seed'), '3');
  go().click();
  await until(() => $('.now-run'), 5000);
  await until(() => $('.now-done img'), 40000);
  const rec4 = (await window.api.media.outputs('image', { limit: 1 })).items[0];
  check('H3 Image 기록: 6단계', rec4 && rec4.steps === 6 && /MiniMax H3 Image/.test(rec4.modelName), rec4 && [rec4.steps, rec4.modelName]);
  $('[data-act=back]').click();
  await until(() => $('.media-home'));

  out.fails = fails;
  out.summary = `${Object.keys(out).length - 1 - fails.length}/${Object.keys(out).length - 1} 통과`;
  return JSON.stringify(out, null, 1);
})();

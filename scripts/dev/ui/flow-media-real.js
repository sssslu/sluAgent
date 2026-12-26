// 화면 확인(진짜 엔진, CPU 전용): 설치해 둔 SD 1.5 로 그림 한 장 → 그 그림을 시작 그림으로 다시 그리기.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-media-real.js
// 준비: node scripts/dev/media-mock.js --rel-slow 4 --sd-zip <sd CPU zip> --sd15 <SD 1.5 Q4_0 gguf>
//       앱은 SLUAGENT_ENGINE_VARIANT=cpu, SLUAGENT_MEDIA_BASE=http://127.0.0.1:11994, SLUAGENT_HF_BASE=http://127.0.0.1:11995 로 띄우고
//       화면에서 엔진과 "Stable Diffusion 1.5 · Q4_0" 을 설치해 둔다. GPU 를 쓰지 않는다. 256×256 8단계라 한 장에 10~20초.
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 20000) => {
    const t0 = Date.now();
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() - t0 > ms) return null;
      await w(150);
    }
  };
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const text = (el) => (el ? el.innerText.replace(/\s*\n+\s*/g, ' | ') : '');
  const setVal = (el, v) => {
    el.focus();
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const f = (k) => $(`.studio-form [data-f="${k}"]`);
  const out = {};
  if (!$('.studio')) {
    if (!$('.media-home')) $('.kind-tabs [data-kind=image]').click();
    await until(() => $('.model-card[data-model="sd/sd15/Q4_0"] [data-act=open]'));
    $('.model-card[data-model="sd/sd15/Q4_0"] [data-act=open]').click();
    await until(() => $('.studio'));
  }
  const before = (await window.api.media.outputs('image', { limit: 1 })).total;
  setVal(f('prompt'), 'a photo of a red apple on a wooden table, studio lighting');
  setVal(f('negative'), 'blurry, low quality');
  setVal(f('width'), '256');
  setVal(f('height'), '256');
  setVal(f('steps'), '8');
  setVal(f('seed'), '42');
  $('[data-act=go]').click();
  await until(() => $('.now-run'), 8000); // 앞서 만든 결과가 떠 있을 수 있으니, 새 작업이 시작된 것을 먼저 본다
  const stages = [];
  const t0 = Date.now();
  let sawPreview = false;
  while (Date.now() - t0 < 240000) {
    const s = text($('.now-stage')).replace(/\d+\/\d+/, 'n/N');
    if (s && stages[stages.length - 1] !== s) stages.push(s);
    if ($('.now-pic img') && $('.now-pic img').naturalWidth > 0) sawPreview = true;
    if ($('.now-done') || $('.stage-now .banner.bad')) break;
    await w(150);
  }
  out.t2i = { stages, sawPreview, sec: Math.round((Date.now() - t0) / 1000), cap: text($('.now-cap')), err: text($('.stage-now .banner.bad')) };
  await until(() => $('.gallery .thumb img') && $('.gallery .thumb img').naturalWidth > 0, 8000);
  out.thumb = $('.gallery .thumb img') ? [$('.gallery .thumb img').naturalWidth, $('.gallery .thumb img').naturalHeight] : null;

  // 이미지 → 이미지: 파란 바탕에 노란 동그라미를 시작 그림으로 넣고 조금만 바꾼다.
  // (시작 그림이 실제로 쓰이면 결과도 파란 바탕이어야 한다. 글만 보고 그리면 나무 탁자 위 사과가 나온다.)
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#1d4ed8';
  g.fillRect(0, 0, 256, 256);
  g.fillStyle = '#facc15';
  g.beginPath();
  g.arc(128, 128, 70, 0, Math.PI * 2);
  g.fill();
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  out.canvasOk = !!blob;
  if (blob) {
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'start.png', { type: 'image/png' }));
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await until(() => $('.init-have img'), 5000);
    const sl = f('strength');
    sl.value = '35';
    sl.dispatchEvent(new Event('input', { bubbles: true }));
    setVal(f('prompt'), 'a photo of a green apple on a wooden table');
    setVal(f('seed'), '7');
    $('[data-act=go]').click();
    await until(() => $('.now-run'), 5000);
    const t1 = Date.now();
    await until(() => ($('.stage-now .compare') && $$('.gallery .thumb').length >= 2) || $('.stage-now .banner.bad'), 240000);
    const last = (await window.api.media.outputs('image', { limit: 1 })).items[0];
    out.i2i = { sec: Math.round((Date.now() - t1) / 1000), task: last.task, size: [last.width, last.height], file: last.file, err: text($('.stage-now .banner.bad')) };
  }
  out.total = [before, (await window.api.media.outputs('image', { limit: 1 })).total];
  out.outputsDir = (await window.api.media.status()).outputsDir;
  return JSON.stringify(out, null, 1);
})();

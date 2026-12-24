// 화면 확인(이미지: 제작자 추천 · 말로 고치기 · 품질 · 영어 모델 안내). 가짜 서버(media-mock.js)와 가짜 엔진으로 띄운 앱에서 돌린다.
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-media-edit.js            1부
//   (앱을 닫고) node scripts/dev/drop-vision.js <시험 데이터 폴더> 로 Qwen Image 2.1 을 0.8.0 때의 설치처럼 만든 뒤 다시 띄워서
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-media-edit.js old        2부
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 20000, step = 80) => {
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
  const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
  const done = () => {
    const bad = Object.entries(out).filter(([, v]) => v !== true);
    return JSON.stringify({ pass: `${Object.keys(out).length - bad.length}/${Object.keys(out).length}`, bad: Object.fromEntries(bad) }, null, 1);
  };
  const EDIT = 'qwen-image-edit-2511';
  const F = (k) => $(`.studio-form [data-f=${k}]`);
  const type = (k, v) => {
    F(k).value = v;
    F(k).dispatchEvent(new Event('input', { bubbles: true }));
  };
  const picture = async (cw, ch) => {
    const c = document.createElement('canvas');
    c.width = cw;
    c.height = ch;
    c.getContext('2d').fillRect(0, 0, cw / 2, ch);
    const b = await new Promise((r) => c.toBlob(r, 'image/png'));
    const d = new DataTransfer();
    d.items.add(new File([b], 'photo.png', { type: 'image/png' }));
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
  };
  const make = async () => {
    const before = (await window.api.media.outputs('image', {})).total;
    $('[data-act=go]').click();
    await until(async () => (await window.api.media.outputs('image', {})).total > before);
    await until(() => !/중지/.test(text($('[data-act=go]'))));
    return (await window.api.media.outputs('image', { limit: 1 })).items[0];
  };
  const openModel = async (family) => {
    const m = await until(async () => (await window.api.media.models('image')).find((x) => x.family === family));
    if ($('.studio')) {
      const sel = $('.model-select');
      if ($$('option', sel).some((o) => o.value === m.id)) {
        sel.value = m.id;
        sel.dispatchEvent(new Event('change'));
        await w(150);
        return m;
      }
    }
    return m;
  };

  await until(() => $('.home'));
  ($$('.topbar button').find((b) => text(b).startsWith('이미지')) || { click() {} }).click();
  await until(() => $('.media-home .rec'));

  if (window.__args[0] === 'old') {
    // ---- 0.8.0 까지 설치한 Qwen Image 2.1: 고치기에 쓰는 파일이 없다 ----
    $$('.model-card').find((c) => /Qwen Image 2\.1/.test(text(c)) && $('[data-act=open]', c)).querySelector('[data-act=open]').click();
    await until(() => $('.vision-missing'));
    ok('빠진 파일을 알린다(그것만 받는다고)', /파일 하나\(\d+KB\)가 더 필요/.test(text($('.vision-missing'))), text($('.vision-missing')));
    type('prompt', '산');
    ok('새로 그리기는 그대로 된다', !$('[data-act=go]').disabled);
    $('[data-act=get-vision]').click();
    ok('받고 나면 바로 고칠 그림을 넣을 수 있다', !!(await until(() => !$('.vision-missing') && $('[data-act=pick-ref]'))), text($('.studio-form')));
    await picture(400, 400);
    await until(() => $('.ref-item'));
    const o = await make();
    ok('고치기로 만든다', o.task === 'edit' && o.refs === 1, o);
    return done();
  }

  // ---- 제작자 추천 ----
  await until(() => $('.pick-card .tag')); // 그래픽카드를 알아내기 전(켠 직후 1~2초)에는 돌아가는지 표시가 없다
  const picks = $$('.pick-card').map((c) => c.dataset.pick);
  ok('제작자 추천 세 가지: 그리기는 Qwen, 사진은 Chroma, 고치기는 Qwen Edit', picks.join() === 'qwen-image-21,chroma1-hd,qwen-image-edit-2511', picks);
  ok('추천마다 쓰임새와 까닭, 돌아가는지', $$('.pick-card').every((c) => text($('.pick-use', c)) && text($('.pick-why', c)).length > 20 && $('.tag', c) && $('[data-act=install]', c)));
  ok('목록에 [그림 고치기]', !!$('[data-task=edit]') && $$('.media-rec').length === 13, $$('.media-rec').length);
  $('[data-task=edit]').click();
  await w(100);
  const edits = $$('.media-rec').map((r) => r.dataset.item);
  ok('고치는 모델만 보인다', edits.includes(EDIT) && edits.includes('flux2-klein-4b') && !edits.includes('chroma1-hd') && !edits.includes('sdxl'), edits);
  $('[data-task=all]').click();
  for (const id of picks) $(`[data-pick="${id}"] [data-act=install]`).click();
  await until(async () => (await window.api.media.models('image')).length === 3, 60000);
  ok('추천에서 바로 설치하고 들어간다', !!(await until(() => $$('.pick-card.installed').length === 3)), $$('.pick-card').map(text));

  // ---- 고치기만 하는 모델 ----
  $(`[data-pick="${EDIT}"] .btn.primary`).click();
  await until(() => $('.studio-form [data-f=prompt]'));
  type('prompt', '옷만 검은색으로');
  ok('고칠 그림이 없으면 시작하지 못한다', $('[data-act=go]').disabled && /고칠 그림을 먼저/.test($('[data-act=go]').title) && /필요/.test(text($('[data-act=pick-ref]'))) && !$('[data-act=pick-init]'), $('[data-act=go]').title);
  await picture(600, 300);
  await until(() => $('.ref-item'));
  ok('그림을 붙여 넣으면 비율에 맞춰 크기를 잡는다', Number(F('width').value) / Number(F('height').value) > 1.9 && !$('[data-act=go]').disabled && /그림 고치기/.test(text($('[data-act=go]'))), [F('width').value, F('height').value, text($('[data-act=go]'))]);
  let o = await make();
  ok('고치기로 만든다', o.task === 'edit' && o.refs === 1 && o.steps === 20 && o.cfg === 4, o);

  // ---- 둘 다 하는 모델 ----
  await openModel('qwen-image-21');
  ok('새로 그리기 · 말로 고치기 · 밑그림을 고른다', $$('.edit-mode .chip').length === 2 && $('[data-mode=edit]').classList.contains('on') && !!$('.ref-item'), text($('.edit-mode')));
  o = await make();
  ok('넣어 둔 그림은 모델을 바꿔도 남고, 고치기로 간다', o.task === 'edit' && o.model.includes('qwen-image-21'), o);
  $('[data-mode=init]').click();
  await until(() => $('[data-act=pick-init]'));
  await picture(300, 300);
  await until(() => F('strength'));
  o = await make();
  ok('밑그림 방식은 예전처럼', o.task === 'i2i' && !o.refs, o);
  $('[data-mode=edit]').click();
  await w(100);
  $('.ref-del').click();
  await w(100);
  o = await make();
  ok('그림을 빼면 새로 그린다', o.task === 't2i', o);
  const q = $$('[data-quality]').map((b) => b.dataset.quality).join();
  $('[data-quality="40"]').click();
  ok('품질을 고르면 단계 수가 바뀐다', q === '20,30,40' && Number(F('steps').value) === 40 && $('[data-quality="40"]').classList.contains('on'), [q, F('steps').value]);

  // ---- Chroma: ChromaMotion 과 같은 설정 ----
  await openModel('chroma1-hd');
  ($$('.init-have .btn').find((b) => /그림 빼기/.test(text(b))) || { click() {} }).click(); // 앞에서 넣은 밑그림은 모델을 바꿔도 남아 있다
  ok('빼고 싶은 것이 미리 적혀 있다', /low quality/.test(F('negative').value), F('negative').value);
  ok('28단계 · CFG 3.5', Number(F('steps').value) === 28 && Number(F('cfg').value) === 3.5, [F('steps').value, F('cfg').value]);
  type('prompt', '눈 덮인 산장');
  ok('한글을 모르는 모델에 한글로 적으면 알린다', !$('.lang-note').hidden);
  type('prompt', 'a snowy cabin, photograph');
  ok('영어로 적으면 사라진다', $('.lang-note').hidden);
  o = await make();
  ok('Chroma 로 만든다', o.task === 't2i' && o.steps === 28 && o.cfg === 3.5 && o.scheduler === 'beta' && /low quality/.test(o.negative), o);

  // ---- 갤러리에서 바로 고치기 ----
  $('.thumb').click();
  await until(() => $('[data-act=edit-this]'));
  $('[data-act=edit-this]').click();
  await until(() => !$('.overlay') && $('.ref-item'));
  const now = $('.model-select').value;
  ok('[이 그림 고치기]: 고칠 수 있는 모델로 바꾸고 그림을 넣는다', /qwen-image/.test(now) && F('prompt').value === '' && document.activeElement === F('prompt'), [now, F('prompt').value]);
  type('prompt', 'make it night');
  o = await make();
  ok('이어서 고쳐진다', o.task === 'edit' && o.refs === 1, o);
  return done();
})();

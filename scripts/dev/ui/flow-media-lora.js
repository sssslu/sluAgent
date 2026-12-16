// 화면 확인(LoRA): 만들기 화면의 LoRA 칸 → Hugging Face 에서 가져오기(하나 · 여럿 · 거절) → 넣기 · 세기 → 만들기 → 결과에 기록 · 다시 쓰기
//   → 파일 지우기 · 없는 파일 · 읽을 수 없는 LoRA → 두 단계 영상 모델의 "앞 단계에" 표시.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-media-lora.js
// 준비: node scripts/dev/media-mock.js --slow 30 (가짜 LoRA 저장소 test/lora-style · test/lora-pack · test/lora-bad · test/not-lora),
//       앱은 scripts/dev/launch-ui.sh <포트> fake <이름표> 로 띄운다. 진짜 엔진 · 모델 · GPU · 인터넷을 쓰지 않는다.
// "내 파일에서 가져오기"는 운영체제의 파일 창을 쓰므로 여기서는 못 누른다 — 규칙은 test-media-lora.js 가 본다.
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
  const row = (id) => $(`.media-rec[data-item="${id}"]`);
  const cardOf = (fam) => $(`.model-card[data-model^="sd/${fam}/"]`);
  const setVal = (el, v) => {
    el.focus();
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const f = (k) => $(`.studio-form [data-f="${k}"]`);
  const go = () => $('[data-act=go]');
  const toasts = () => $$('#toast-root .toast').map((t) => t.textContent);
  const modalBtn = (label) => $$('#modal-root .modal .btn').filter((b) => b.textContent.includes(label)).pop();
  const fld = () => $('.studio-form [data-in=lora]');
  const rows = () => $$('.lora-row', fld()).map((r) => r.dataset.lora);
  const item = (file) => $(`.lora-picker .lora-item[data-lora="${file}"]`);
  const items = () => $$('.lora-picker .lora-item').map((r) => r.dataset.lora);
  const openPicker = async () => {
    $('[data-act=lora-add]', fld()).click();
    return until(() => $('.lora-picker'), 3000);
  };
  const closePicker = async () => {
    modalBtn('닫기').click();
    await until(() => !$('.lora-picker'), 3000);
  };
  const fromHF = async (spec) => {
    setVal($('[data-f=lora-hf]'), spec);
    $('[data-act=lora-hf-go]').click();
    await w(150);
    await until(() => !$('[data-act=lora-hf-go]').disabled, 30000);
    await w(150);
  };
  const waitJob = async (ms = 60000) => {
    await until(() => window.api && go() && /중지/.test(go().textContent), 5000);
    await until(() => go() && !/중지/.test(go().textContent), ms);
    await w(400);
    return window.api.media.job();
  };
  const install = async (fam, kind) => {
    $(`.kind-tabs [data-kind=${kind}]`).click();
    await until(() => row(fam));
    if (!cardOf(fam)) {
      $('[data-act=install]', row(fam)).click();
      await until(() => cardOf(fam), 90000);
    }
    return cardOf(fam);
  };

  if ($('.studio')) {
    $('[data-act=back]').click();
    await w(300);
  }
  for (const l of await window.api.media.loras()) await window.api.media.removeLora(l.file);

  // ---------- 이미지 만들기 화면의 LoRA 칸 ----------
  const card = await install('sd15', 'image');
  check('준비: 이미지 모델 설치', !!card);
  const IMG = card.dataset.model;
  localStorage.removeItem('studio:form:' + IMG);
  $('[data-act=open]', card).click();
  await until(() => $('.studio') && fld());
  check('LoRA 칸이 있고 비어 있다', !!fld() && rows().length === 0 && /LoRA 넣기/.test(text($('[data-act=lora-add]'))) && /이 모델용으로 만든 것만/.test(text(fld())), text(fld()));
  await openPicker();
  await until(() => /가져온 LoRA 가 없습니다/.test(text($('.lora-list'))), 3000);
  check('고르기 창: 처음에는 비어 있고 가져오는 길 둘(내 파일 · Hugging Face)', /가져온 LoRA 가 없습니다/.test(text($('.lora-list'))) && !!$('[data-act=lora-file]') && !!$('[data-f=lora-hf]'), text($('.lora-picker')));

  // ---------- Hugging Face 에서 가져오기 ----------
  await fromHF('test/lora-style');
  await until(() => item('watercolor style.safetensors'), 5000);
  const sub = text(item('watercolor style.safetensors'));
  check('저장소에 LoRA 가 하나면 바로 받는다', items().join(',') === 'watercolor style.safetensors' && $('[data-f=lora-hf]').value === '', items());
  check('받은 LoRA: 크기 · 학습 기준 · 출처를 적는다', /watercolor style/.test(sub) && /KB/.test(sub) && /학습 기준 · sd_v1/.test(sub) && /test\/lora-style/.test(sub), sub);
  check('받았다고 알린다', toasts().some((t) => /LoRA 를 가져왔습니다: watercolor style/.test(t)), toasts());
  await fromHF('https://huggingface.co/test/lora-pack');
  const choices = () => $$('[data-act=lora-hf-pick]').map((b) => b.dataset.path);
  check('저장소에 LoRA 가 여럿이면 고르게 한다(.ckpt 는 빼고)', choices().join(',') === 'ink.safetensors,neon.safetensors' && /LoRA 파일이 2개/.test(text($('.lora-pull'))) && items().length === 1, [choices(), text($('.lora-pull'))]);
  $('[data-act=lora-hf-pick][data-path="neon.safetensors"]').click();
  await until(() => item('neon.safetensors'), 20000);
  await w(300);
  check('고른 파일만 받고, 고르기 목록은 사라진다', items().length === 2 && !!item('neon.safetensors') && !item('ink.safetensors') && choices().length === 0, [items(), choices()]);
  await fromHF('test/lora-style');
  check('이미 가져온 것은 다시 받지 않는다', items().length === 2 && toasts().some((t) => /이미 가져온 LoRA/.test(t)), toasts());
  await fromHF('test/not-lora');
  check('거절: LoRA 가 아닌 파일', items().length === 2 && toasts().some((t) => /LoRA 파일이 아닌 것 같습니다/.test(t)), toasts());
  await fromHF('https://example.com/a/b.safetensors');
  check('거절: Hugging Face 가 아닌 주소', toasts().some((t) => /Hugging Face\(huggingface\.co\) 주소만/.test(t)), toasts());
  await fromHF('test/nothing-here');
  check('거절: 없는 저장소 — 입력한 주소는 그대로 남는다', items().length === 2 && $('[data-f=lora-hf]').value === 'test/nothing-here', toasts());

  // ---------- 넣기 · 세기 ----------
  $('[data-act=lora-use]', item('watercolor style.safetensors')).click();
  await w(200);
  const useBtn = $('[data-act=lora-use]', item('watercolor style.safetensors'));
  check('넣기: 폼에 들어가고 단추가 "넣음"으로 바뀐다', rows().join(',') === 'watercolor style.safetensors' && useBtn.disabled && /넣음/.test(useBtn.textContent), [rows(), useBtn.textContent]);
  $('[data-act=lora-use]', item('neon.safetensors')).click();
  await w(200);
  await closePicker();
  check('고른 LoRA 둘이 이름 · 세기(기본 1)와 함께 보인다', rows().join(',') === 'watercolor style.safetensors,neon.safetensors' && $$('[data-f=lora-weight]').every((i) => i.value === '1') && /LoRA \| ?2|LoRA 2/.test(text($('.fld-label', fld())).replace(/\s+/g, ' ')), text(fld()));
  check('한 단계로 그리는 모델에는 "앞 단계에" 표시가 없다', $$('[data-f=lora-hn]').length === 0);
  const drawn = (b) => !!b.querySelector('svg') && b.querySelector('svg').innerHTML.trim().length > 0 && b.getBoundingClientRect().width > 10;
  check('줄마다 빼기 단추가 보인다(아이콘이 그려진다)', $$('.lora-row [data-act=lora-drop]').length === 2 && $$('.lora-row [data-act=lora-drop]').every(drawn), $$('.lora-row [data-act=lora-drop]').map((b) => b.innerHTML.slice(0, 80)));
  setVal($$('[data-f=lora-weight]')[0], '0.8');
  await w(150);
  setVal($$('[data-f=lora-weight]')[1], '9');
  await w(150);
  const saved = () => JSON.parse(localStorage.getItem('studio:form:' + IMG) || '{}').loras || [];
  check('세기를 바꾸면 기억하고, 범위(−4 ~ 4)를 넘으면 맞춘다', saved().map((l) => l.weight).join(',') === '0.8,4' && $$('[data-f=lora-weight]')[1].value === '4', saved());
  setVal($$('[data-f=lora-weight]')[1], '1');
  await w(150);

  // ---------- 만들기 ----------
  setVal(f('prompt') || $('.studio-form textarea'), 'a lighthouse, watercolor');
  $('.studio-form details.more').open = true;
  await w(100);
  setVal(f('steps') || $$('.more-grid input')[0], '3');
  await w(100);
  go().click();
  let j = await waitJob();
  check('LoRA 를 넣고 만들기: 끝난다', j && j.status === 'done' && j.outputs.length === 1, j && (j.error || j.status));
  check('결과에 넣은 LoRA 가 기록된다', j && JSON.stringify(j.outputs[0].loras) === JSON.stringify([{ file: 'watercolor style.safetensors', weight: 0.8, highNoise: false }, { file: 'neon.safetensors', weight: 1, highNoise: false }]), j && j.outputs[0].loras);
  // 결과 보기 · 다시 쓰기
  $$('.lora-row [data-act=lora-drop]')[1].click();
  await w(200);
  check('빼기: 폼에서 빠진다', rows().join(',') === 'watercolor style.safetensors' && saved().length === 1, rows());
  await until(() => $(`.gallery [data-out="${j.outputs[0].id}"]`), 8000);
  $(`.gallery [data-out="${j.outputs[0].id}"]`).click();
  await until(() => $('.viewer'), 3000);
  const vrow = $$('.viewer .vrow').find((r) => /LoRA/.test(text(r)));
  check('결과 창: 넣은 LoRA 와 세기를 적는다', !!vrow && /watercolor style × 0\.8, neon × 1/.test(text(vrow)), text($('.viewer .vrows')));
  $$('.viewer .btn').find((b) => /이 설정으로 다시/.test(b.textContent)).click();
  await until(() => !$('.viewer'), 3000);
  await w(200);
  check('"이 설정으로 다시": LoRA 도 그대로 채운다', rows().join(',') === 'watercolor style.safetensors,neon.safetensors' && $$('[data-f=lora-weight]').map((i) => i.value).join(',') === '0.8,1', [rows(), $$('[data-f=lora-weight]').map((i) => i.value)]);

  // ---------- 지우기 · 없는 파일 ----------
  await openPicker();
  await until(() => item('neon.safetensors'), 3000);
  $('[data-act=lora-remove]', item('neon.safetensors')).click();
  await until(() => modalBtn('지우기'), 3000);
  check('지우기 전에 묻는다', /"neon" 파일을 지웁니다/.test(text($$('#modal-root .modal').pop())), text($$('#modal-root .modal').pop()));
  modalBtn('지우기').click();
  await until(() => !item('neon.safetensors'), 5000);
  await w(300);
  check('파일을 지우면 목록과 폼에서 빠진다', items().join(',') === 'watercolor style.safetensors' && rows().join(',') === 'watercolor style.safetensors', [items(), rows()]);
  await closePicker();
  // 다른 데서 파일이 사라진 경우
  await window.api.media.removeLora('watercolor style.safetensors');
  await until(() => $('.lora-row.gone'), 5000);
  check('고른 LoRA 의 파일이 없어지면 "파일 없음"으로 알린다', !!$('.lora-row.gone') && /파일 없음/.test(text($('.lora-row.gone'))), text(fld()));
  go().click();
  await until(() => toasts().some((t) => /LoRA 파일이 없습니다: watercolor style\.safetensors/.test(t)), 5000);
  check('없는 LoRA 로는 시작하지 않고 까닭을 알린다', toasts().some((t) => /LoRA 파일이 없습니다: watercolor style\.safetensors/.test(t)) && !/중지/.test(go().textContent), toasts());
  $('.lora-row [data-act=lora-drop]').click();
  await w(200);

  // ---------- 읽을 수 없는 LoRA ----------
  await openPicker();
  await fromHF('test/lora-bad');
  await until(() => item('broken.safetensors'), 5000);
  $('[data-act=lora-use]', item('broken.safetensors')).click();
  await w(200);
  await closePicker();
  go().click();
  j = await waitJob();
  check('엔진이 LoRA 를 읽지 못하면 어느 파일인지 알린다', j && j.status === 'error' && /LoRA 를 읽지 못했습니다: broken\.safetensors/.test(j.error) && /LoRA 를 읽지 못했습니다/.test(text($('.stage-now'))), j && (j.error || j.status));
  $('.lora-row [data-act=lora-drop]').click();
  await w(200);
  go().click();
  j = await waitJob();
  check('LoRA 를 빼면 다시 만들어진다', j && j.status === 'done' && j.outputs[0].loras.length === 0, j && (j.error || j.status));
  await window.api.media.removeLora('broken.safetensors');

  // ---------- 두 단계 영상 모델 ----------
  $('[data-act=back]').click();
  await w(300);
  const vcard = await install('wan22-t2v-a14b', 'video');
  check('준비: 두 단계 영상 모델 설치', !!vcard);
  const VID = vcard.dataset.model;
  localStorage.removeItem('studio:form:' + VID);
  $('[data-act=open]', vcard).click();
  await until(() => $('.studio') && fld());
  check('영상 만들기 화면에도 LoRA 칸이 있다(모델마다 따로 기억 — 비어 있다)', !!fld() && rows().length === 0);
  await openPicker();
  await fromHF('test/lora-pack/ink.safetensors');
  await until(() => item('ink.safetensors'), 5000);
  check('파일 주소로 바로 받는다 · 학습 기준', /학습 기준 · stable-diffusion-xl-v1-base\/lora/.test(text(item('ink.safetensors'))), text(item('ink.safetensors')));
  $('[data-act=lora-use]', item('ink.safetensors')).click();
  await w(200);
  const again = $('[data-act=lora-use]', item('ink.safetensors'));
  check('두 단계 모델: 같은 LoRA 를 한 번 더 넣을 수 있다(앞 · 뒤 단계에 따로)', !again.disabled && /넣기/.test(again.textContent));
  again.click();
  await w(200);
  await closePicker();
  check('두 단계 모델: 줄마다 "앞 단계에" 표시가 있다', rows().length === 2 && $$('[data-f=lora-hn]').length === 2 && /앞 단계에/.test(text(fld())), text(fld()));
  $$('[data-f=lora-hn]')[0].click();
  await w(150);
  setVal($$('[data-f=lora-weight]')[1], '0.6');
  await w(150);
  setVal(f('prompt') || $('.studio-form textarea'), 'waves');
  $('.studio-form details.more').open = true;
  await w(100);
  setVal(f('steps') || $$('.more-grid input')[0], '2');
  setVal(f('frames'), '5');
  await w(150);
  go().click();
  j = await waitJob(90000);
  check('영상: 앞 단계 표시가 결과에 기록된다', j && j.status === 'done' && JSON.stringify(j.outputs[0].loras) === JSON.stringify([{ file: 'ink.safetensors', weight: 1, highNoise: true }, { file: 'ink.safetensors', weight: 0.6, highNoise: false }]), j && (j.error || j.outputs[0].loras));
  await until(() => $(`.gallery [data-out="${j.outputs[0].id}"]`), 8000);
  $(`.gallery [data-out="${j.outputs[0].id}"]`).click();
  await until(() => $('.viewer'), 3000);
  check('영상 결과 창: "(앞 단계)"를 적는다', /ink × 1 \(앞 단계\), ink × 0\.6/.test(text($('.viewer .vrows'))), text($('.viewer .vrows')));
  modalBtn('닫기').click();
  await w(300);
  // 화면 폭이 좁아도 넘치지 않는다
  const over = $$('.studio-form .lora-row').filter((r) => r.scrollWidth > r.clientWidth + 1).length;
  check('LoRA 줄이 폼 밖으로 넘치지 않는다', over === 0 && fld().scrollWidth <= fld().clientWidth + 1, [over, fld().scrollWidth, fld().clientWidth]);

  // 정리
  await window.api.media.removeLora('ink.safetensors');
  await until(() => $$('.lora-row.gone').length === 2, 5000);
  for (const b of $$('.lora-row [data-act=lora-drop]').reverse()) b.click();
  await w(200);
  check('정리: LoRA 가 남지 않았다', (await window.api.media.loras()).length === 0 && rows().length === 0);

  out.fails = fails;
  out.summary = `${Object.keys(out).length - 1 - fails.length}/${Object.keys(out).length - 1} 통과`;
  return JSON.stringify(out, null, 1);
})();

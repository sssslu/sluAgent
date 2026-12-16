// 화면 확인(앱 설정의 이미지 · 영상 · 소리 엔진 구역): 엔진 둘의 상태 · 로그 보기 · 폴더 단추.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-media-settings.js
// 준비: 앱은 scripts/dev/launch-ui.sh <포트> fake <이름표> 로 띄운다(엔진이 "지정한 실행 파일"로 잡힌다).
// 폴더 단추는 탐색기 창을 여므로 누르지 않는다(있는지만 본다). 다시 설치도 진짜 내려받기가 되므로 누르지 않는다 — 규칙은 test-media-sd.js 가 본다.
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = {};
  const fails = [];
  const check = (name, ok, detail) => {
    out[name] = ok ? true : { fail: detail === undefined ? true : detail };
    if (!ok) fails.push(name);
  };
  const until = async (fn, ms = 10000, step = 100) => {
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

  if ($('.studio')) {
    $('[data-act=back]').click();
    await w(300);
  }
  $('.kind-tabs [data-kind=image]').click();
  await until(() => $('.media-home'));
  $$('.icon-btn').find((b) => /앱 설정/.test(b.title)).click();
  const dlg = await until(() => $$('#modal-root .modal').find((m) => /앱 설정/.test(text(m))));
  check('앱 설정 창이 열린다(이미지 화면에서도)', !!dlg);
  const seps = $$('.form-sep', dlg).map((e) => e.textContent);
  check('구역: 앱 업데이트 → 엔진 → 이미지 · 영상 · 소리 엔진 → Ollama 에서 옮겨 오기', seps.join('|') === '앱 업데이트|엔진|이미지 · 영상 · 소리 엔진|Ollama 에서 옮겨 오기', seps);
  const sd = $('[data-media-engine=sd]', dlg);
  const au = $('[data-media-engine=audio]', dlg);
  check('엔진 둘의 이름과 상태를 적는다', /이미지 · 영상 — stable-diffusion\.cpp/.test(text(sd)) && /소리 — audio\.cpp/.test(text(au)) && /설치됨/.test(text(sd)) && /설치됨/.test(text(au)), [text(sd), text(au)]);
  check('따로 지정한 실행 파일일 때는 설치 · 다시 설치 단추를 보이지 않는다', $$('[data-act=media-engine-install]', dlg).length === 2 && $$('[data-act=media-engine-install]', dlg).every((b) => b.hidden) && /지정한 실행 파일/.test(text(sd)), text(sd));
  const log = $('[data-media-log]', dlg);
  check('로그 칸은 처음에 접혀 있다', log.hidden);
  // 이미지 엔진을 한 번 써서 로그가 생기게 한다
  const m = (await window.api.media.models('image'))[0];
  if (m) {
    await window.api.media.generate({ model: m.id, prompt: 'settings log', steps: 2 });
    await until(() => window.api.media.job().then((j) => j && j.status !== 'running').catch(() => false) && false, 100);
    for (let i = 0; i < 200; i++) {
      const j = await window.api.media.job();
      if (j && j.status !== 'running') break;
      await w(150);
    }
  }
  $('[data-act=media-engine-log][data-engine=sd]', dlg).click();
  await until(() => !log.hidden, 3000);
  check('엔진 로그 보기: 이미지 엔진이 남긴 말을 보여 준다', !log.hidden && (m ? /listening on/.test(log.textContent) : log.textContent.length > 0), log.textContent.slice(0, 200));
  $('[data-act=media-engine-log][data-engine=audio]', dlg).click();
  await w(500);
  check('엔진 로그 보기: 쓴 적 없으면 그렇게 적는다(또는 지난 로그)', log.textContent.length > 0, log.textContent.slice(0, 120));
  const folders = $$('[data-act=media-folder]', dlg).map((b) => b.dataset.folder + ':' + b.textContent.trim());
  check('폴더 단추 넷(만든 결과 · 모델 파일 · LoRA · 로그)', folders.join(',') === 'outputs:만든 결과,models:모델 파일,loras:LoRA,logs:로그', folders);
  check('메모리를 한 번에 하나만 쓴다는 것과 소리 엔진이 이 PC 안에서만 열린다는 것을 적는다', /한 번에 하나만/.test(text(dlg)) && /127\.0\.0\.1/.test(text(dlg)));
  const body = $('.modal-body', dlg) || dlg;
  check('창이 옆으로 넘치지 않는다', dlg.scrollWidth <= dlg.clientWidth + 1 && body.scrollWidth <= body.clientWidth + 1, [dlg.scrollWidth, dlg.clientWidth]);
  $$('.btn', dlg)
    .find((b) => b.textContent.trim() === '닫기')
    .click();
  await until(() => !$$('#modal-root .modal').length, 3000);
  check('닫힌다', !$$('#modal-root .modal').length);

  out.fails = fails;
  out.summary = `${Object.keys(out).length - 1 - fails.length}/${Object.keys(out).length - 1} 통과`;
  return JSON.stringify(out, null, 1);
})();

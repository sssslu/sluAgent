// 화면 확인(이미지: 대기열 · 갤러리 · 크게 보기 · 원본과 비교 · 빠른 미리보기 · 창 닫고 계속 만들기).
//   준비: node scripts/dev/media-mock.js --slow 5   ·   node scripts/dev/seed-gallery.js <시험 데이터 폴더> 120
//         SLUAGENT_TEST_SAVE=<ZIP 을 둘 폴더> FAKE_SD_STEP_MS=30 bash scripts/dev/launch-ui.sh <포트> fake <새 이름표>
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-media-queue.js queue | gallery | edit     차례대로(앱 하나에서)
//   창 닫기: leave → X → stay → X → quit(앱이 꺼진다) → 다시 띄워서 after → X → hide(다 만들면 앱이 저절로 꺼진다)
//     X = node scripts/dev/press-x.js <포트>   (창의 X 단추를 누른 것과 같은 신호). leave 는 FAKE_SD_STEP_MS=100 으로 띄운다(묻는 사이에 다 만들지 않게)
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
  const done = () => {
    const bad = Object.entries(out).filter(([, v]) => v !== true);
    return JSON.stringify({ pass: `${Object.keys(out).length - bad.length}/${Object.keys(out).length}`, bad: Object.fromEntries(bad) }, null, 1);
  };
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const text = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '');
  const F = (k) => $(`.studio-form [data-f=${k}]`);
  const set = (k, v) => {
    F(k).value = v;
    F(k).dispatchEvent(new Event('input', { bubbles: true }));
    F(k).dispatchEvent(new Event('change', { bubbles: true }));
  };
  const act = (name, r = document) => $(`[data-act=${name}]`, r);
  // 대기열 단추 누르기: 두 번 누르기를 막느라 0.5초 안의 다음 누름을 듣지 않으므로 그만큼 쉬고 누른다
  const tap = async (el) => {
    await w(520);
    (typeof el === 'function' ? el() : el).click();
  };
  const thumbs = () => $$('.gallery .thumb');
  const toasts = () => $$('#toast-root .toast').map(text);
  const M = window.api.media;
  const queue = async () => (await M.state()).queue;
  const total = async (want) => (await M.outputs('image', want || {})).total;
  const press = (key, more) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more }));
  const dialogBtn = (label) => $$('#modal-root .modal .btn').find((b) => text(b) === label);
  const idle = () => until(async () => !(await queue()).active, 60000);
  const open = async (name) => {
    if ($('.studio')) act('back').click();
    await until(() => $('.kind-tabs'));
    $('.kind-tabs [data-kind=image]').click();
    const card = await until(() => $$('.model-card').find((c) => text($('.mc-name', c)) === name && act('open', c)));
    act('open', card).click();
    await until(() => F('prompt') && $('.gal-tabs'));
    await w(250);
  };
  const part = window.__args[0];
  const SD = 'Stable Diffusion 1.5';
  const EDIT = 'Qwen Image Edit 2511';

  await until(() => $('.kind-tabs, .studio'));

  if (!(await M.models('image')).length) {
    await until(async () => (await M.catalog()).data.items.some((i) => i.id === 'sd15' && i.variants.length));
    await M.install('sd15', 'Q4_0');
    await M.install('qwen-image-edit-2511', 'Q4_0');
    await until(async () => (await M.models('image')).length === 2, 40000);
  }

  if (part === 'queue') {
    await open(SD);
    const had = await total();
    set('prompt', 'a red apple');
    set('steps', '3');
    set('seed', '100');
    set('count', '12');
    act('go').click();
    act('go').click(); // 두 번 누르기
    await until(() => $('.now-run'));
    ok('두 번 눌러도 한 번만 넣는다', (await queue()).waiting <= 11 && (await queue()).batches.length === 1, await queue());
    await until(() => /[2-9]\/12장째/.test(text($('.now-batch'))) && /남은 시간/.test(text($('.now-batch'))));
    ok('여덟 장을 넘겨도 되고, 몇 번째인지 · 남은 시간을 알려 준다', /\d+\/12장째/.test(text($('.now-batch'))) && /남은 시간/.test(text($('.now-batch'))), text($('.now-batch')));
    ok('만드는 중에도 단추는 살아 있고, 누르면 대기열에 들어간다', text(act('go')) === '대기열에 넣기' && !act('go').disabled, text(act('go')));
    ok('한 장이 끝날 때마다 목록에 나온다', (await until(() => /a red apple/.test($('.gallery .thumb-open')?.title))) && $$('.now-run').length === 1);
    set('prompt', 'a blue boat');
    set('count', '3');
    await w(650);
    act('go').click();
    await until(() => $$('.queue-row').length === 2);
    ok('기다리는 것에 두 묶음이 보인다', /3장.*a blue boat/.test(text($$('.queue-row')[1])) && toasts().some((t) => /3장을 대기열에 넣었습니다. 앞에 \d+개/.test(t)), [text($('.queue')), toasts()]);

    act('pause').click();
    await until(() => act('resume'), 3000);
    if (act('resume')) act('resume').click(); // 두 번 누르기
    ok('일시정지: 지금 것을 마친 뒤 멈춘다고 알린다', !!(await until(() => /지금 것을 마치면 멈춥니다|멈춰 두었습니다/.test(text($('.queue-head'))))));
    await until(() => act('resume') && !$('.now-run'));
    const n1 = await total();
    ok('멈추면 [이어가기]가 나오고, 방금 만든 것을 보여 준다', /멈춰 두었습니다/.test(text($('.queue-head'))) && $$('.now-out').length > 0, text($('.stage-now')).slice(0, 200));
    ok('두 번 눌러도 [일시정지]가 [이어가기]로 되돌아가지 않는다', (await queue()).paused);
    await tap(() => act('drop', $$('.queue-row')[1]));
    await until(() => $$('.queue-row').length === 1);
    ok('묶음 하나를 뺄 수 있다', (await queue()).batches.length === 1);
    await w(500);
    ok('멈춘 동안에는 만들지 않는다', (await total()) === n1);
    await tap(() => act('resume'));
    await idle();
    await until(() => $('.now-done'));
    ok('이어가면 빠짐없이 다 만든다', (await total()) === had + 12 && /12장을 만들었습니다/.test(text($('.now-cap'))), [await total(), had, text($('.now-cap'))]);
    ok('다 만들면 단추가 원래대로', text(act('go')) === '이미지 만들기' && !$('.queue'), text(act('go')));
    const seeds = (await M.outputs('image', { q: 'apple', sort: 'old', limit: 50 })).items.map((o) => o.seed);
    ok('시드가 하나씩 올라간다', seeds.join() === Array.from({ length: 12 }, (_, i) => 100 + i).join(), seeds);

    // 건너뛰기 · 모두 중지
    set('count', '30');
    set('steps', '10');
    await w(650);
    act('go').click();
    await until(() => act('skip'));
    act('skip').click();
    ok('이것만 건너뛰기: 다음 것으로 넘어간다', !!(await until(() => /2\/30장째/.test(text($('.now-batch'))))), text($('.now-batch')));
    act('back').click();
    const chip = await until(() => $('.queue-chip:not([hidden])'));
    ok('다른 화면에서도 만드는 중임을 알려 준다', /만드는 중 · \d+개 남음/.test(text(chip)), text(chip));
    chip.click();
    ok('누르면 만들기 화면으로 돌아온다', !!(await until(() => $('.now-run') && $('.queue'))));
    await tap(() => act('stop'));
    await until(() => dialogBtn('모두 중지'));
    ok('모두 중지는 한 번 묻는다', /기다리는 \d+개도 취소/.test(text($('#modal-root .modal'))), text($('#modal-root .modal')));
    dialogBtn('모두 중지').click();
    ok('중지했다고 알리고 대기열이 비워진다', !!(await until(() => /만들기를 중지했습니다/.test(text($('.stage-now'))))) && !$('.queue'), text($('.stage-now')).slice(0, 200));

    // 가운데 것이 실패해도 다음 것으로 넘어가고, 무엇이 왜 안 됐는지 남는다
    await idle();
    await M.importLoraHF('test/lora-bad'); // 엔진이 읽지 못하는 LoRA
    const model = 'sd/sd15/Q4_0';
    await M.generate({ model, prompt: 'fine one', steps: 2 });
    await M.generate({ model, prompt: 'with a bad lora', steps: 2, loras: [{ file: 'broken.safetensors', weight: 1 }] });
    await M.generate({ model, prompt: 'fine two', steps: 2 });
    await idle();
    await until(() => $('[data-box=troubles]'));
    ok('가운데 것이 실패하면 까닭을 남긴다', /만들지 못한 것이 있습니다.*1장 · with a bad lora — .*LoRA/.test(text($('[data-box=troubles]'))) && (await total({ q: 'fine' })) === 2, text($('.stage-now')).slice(0, 300));
    await tap(() => act('forget'));
    ok('닫으면 사라진다', !!(await until(() => !$('[data-box=troubles]'))));
    return done();
  }

  if (part === 'gallery') {
    await open(SD);
    act('pick-all') && (await until(() => thumbs().length >= 48));
    const all = await total();
    ok('작은 그림으로 보여 준다(원본이 아니라)', await until(() => $('.gallery img')?.naturalWidth > 0) && $$('.gallery img').every((i) => /^sluagent-media:\/\/thumb\//.test(i.src)) && Math.max(...$$('.gallery img').filter((i) => i.naturalWidth).map((i) => i.naturalWidth)) <= 560, $('.gallery img')?.naturalWidth);
    ok('날짜별로 묶는다', $$('.gal-day').length >= 2 && /오늘/.test(text($('.gal-day'))), $$('.gal-day').map(text));
    const more = $$('.gallery-more .btn')[0];
    const before = thumbs().length;
    more.click();
    await until(() => thumbs().length > before);
    ok('더 보기', thumbs().length === before + 48, [before, thumbs().length]);

    // 찾기 · 차례
    const find = async (q) => {
      $('.gal-search').value = q;
      $('.gal-search').dispatchEvent(new Event('input', { bubbles: true }));
      await w(500);
    };
    await find('5007');
    ok('시드로 찾기', thumbs().length === 1 && /예전 그림 7$/.test($('.thumb-open').title), thumbs().length);
    await find('예전 119');
    ok('낱말로 찾기', thumbs().length === 1);
    await find('없는 말');
    ok('없으면 없다고', /맞는 것이 없습니다/.test(text($('.gallery'))));
    await find('');
    $('.gal-sort').value = 'old';
    $('.gal-sort').dispatchEvent(new Event('change', { bubbles: true }));
    await w(300);
    ok('오래된 것부터', /예전 그림 0$/.test($('.thumb-open').title), $('.thumb-open').title);

    // 즐겨찾기 · 고르기 · 보관
    $('.gal-star', thumbs()[1]).click();
    await until(() => thumbs()[1].classList.contains('fav'));
    $('[data-view=favorite]').click();
    await until(() => thumbs().length === 1);
    ok('즐겨찾기에 모인다', /예전 그림 1$/.test($('.thumb-open').title) && /즐겨찾기1/.test(text($('.gal-tabs'))), text($('.gal-tabs')));
    // 고른 것이 보기에서 빠지면 고르기에서도 빠진다(보이지 않는 것까지 한꺼번에 버리지 않게)
    $('.gal-check', thumbs()[0]).click();
    await until(() => !$('.gal-bar').hidden);
    $('.gal-star', thumbs()[0]).click();
    ok('즐겨찾기를 풀면 고르기에서도 빠진다', !!(await until(() => $('.gal-bar').hidden && !thumbs().length)), text($('.gal-bar')));
    $('[data-view=all]').click();
    await until(() => thumbs().length >= 48);
    const kept = thumbs()[5];
    $('.gal-check', thumbs()[2]).click();
    $('.gal-check', thumbs()[6]).dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    ok('Shift 로 이어 고르기', $$('.thumb.picked').length === 5 && /5장 고름/.test(text($('.gal-bar'))), text($('.gal-bar')));
    ok('고르는 동안 칸을 새로 만들지 않는다', kept.isConnected);
    act('archive', $('.gal-bar')).click();
    await until(() => $('.gal-bar').hidden);
    ok('보관하면 꼬리표가 붙고 보관함에 모인다', $$('.gal-tag').length === 5 && /보관함5/.test(text($('.gal-tabs'))), text($('.gal-tabs')));

    // 이 날짜 고르기: 아직 불러오지 않은 것까지
    const day = $('.gal-day');
    const n = Number(text($('.gal-n', day)).replace(/\D/g, ''));
    act('pick-day', day).click();
    await until(() => !$('.gal-bar').hidden);
    ok('이 날짜 고르기', new RegExp(`^${n}장 고름`).test(text($('.gal-bar'))), [n, text($('.gal-bar'))]);
    act('copy-files', $('.gal-bar')).click();
    ok('파일 복사', !!(await until(() => toasts().some((t) => t.includes(`파일 ${n}개를 복사했습니다`)), 15000)), toasts());
    act('zip', $('.gal-bar')).click();
    ok('ZIP으로 저장', !!(await until(() => toasts().some((t) => t.includes(`${n}장을 저장했습니다`) && /\.zip/.test(t)), 15000)), toasts());

    // 휴지통 · 되돌리기 · 영구 삭제
    act('trash', $('.gal-bar')).click();
    await until(() => $('.toast-act'));
    ok('휴지통으로: 묻지 않고 옮기고, 되돌릴 수 있다고 알린다', (await total()) === all - n && /되돌리기/.test(text($('.toast-act'))), [await total(), all, n]);
    $('.toast-act').click();
    await until(async () => (await total()) === all);
    ok('되돌리기', (await total()) === all);
    $('.gal-check', thumbs()[0]).click();
    $('.gal-check', thumbs()[1]).click();
    act('trash', $('.gal-bar')).click();
    await until(async () => (await total({ view: 'trash' })) === 2);
    $('[data-view=trash]').click();
    await until(() => thumbs().length === 2);
    $('.gal-check', thumbs()[0]).click();
    act('restore', $('.gal-bar')).click();
    await until(() => thumbs().length === 1);
    ok('되살리기', (await total()) === all - 1);
    act('empty-trash').click();
    await until(() => dialogBtn('영구 삭제'));
    dialogBtn('영구 삭제').click();
    await until(() => /휴지통이 비어 있습니다/.test(text($('.gallery'))));
    ok('휴지통 비우기는 묻고 지운다', (await total({ view: 'trash' })) === 0 && (await total()) === all - 1);

    // 크게 보기
    $('[data-view=all]').click();
    await until(() => thumbs().length >= 48);
    $('[data-size=l]').click();
    ok('크기 바꾸기', $('.gallery').dataset.size === 'l');
    thumbs()[0].click();
    await until(() => $('.viewer img'));
    const place = () => text($('.viewer-place'));
    await until(place);
    ok('크게 보기: 몇 번째인지, 원본 그림', /^1 \/ /.test(place()) && /^sluagent-media:\/\/out\//.test($('.viewer-pic img').src), place());
    press('ArrowRight');
    await until(() => /^2 \//.test(place()));
    press('ArrowRight');
    await until(() => /^3 \//.test(place()));
    press('ArrowLeft');
    ok('← → 로 넘긴다', !!(await until(() => /^2 \//.test(place()))), place());
    ok('창을 열면 초점은 창에 있다(Space · Enter 가 단추를 누르지 않게)', document.activeElement === $('.viewer-modal'), document.activeElement.className);
    act('star', $('.viewer')).click();
    ok('여기서도 즐겨찾기', !!(await until(() => $('.viewer-star.on'))) && $('.viewer img').isConnected);
    const second = text($('.viewer-prompt'));
    act('trash', $('.viewer')).click();
    await until(() => text($('.viewer-prompt')) !== second);
    await until(() => /^2 \//.test(place()));
    ok('휴지통으로 보내면 다음 것이 나온다', /^2 \//.test(place()) && (await total()) === all - 2, place());
    const third = text($('.viewer-prompt'));
    act('trash', $('.viewer')).click(); // 두 번 누른 것의 두 번째
    await w(300);
    ok('두 번 눌러도 보지 않은 다음 것까지 버리지 않는다', text($('.viewer-prompt')) === third && (await total()) === all - 2);
    act('copy-image', $('.viewer')).click();
    ok('그림 복사', !!(await until(() => toasts().some((t) => /그림을 복사했습니다/.test(t)))), toasts());
    press('Escape');
    await w(150);
    ok('Esc 로 닫는다', !$('.viewer'));
    return done();
  }

  if (part === 'edit') {
    await open(EDIT);
    const paste = async (label, color) => {
      const c = document.createElement('canvas');
      c.width = 640;
      c.height = 480;
      const g = c.getContext('2d');
      g.fillStyle = color;
      g.fillRect(0, 0, 640, 480);
      g.fillStyle = '#fff';
      g.font = '90px sans-serif';
      g.fillText(label, 60, 260);
      const d = new DataTransfer();
      d.items.add(new File([await new Promise((r) => c.toBlob(r, 'image/png'))], label + '.png', { type: 'image/png' }));
      document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
    };
    await paste('photo', '#274');
    await until(() => $('.ref-item'));
    ok('넣은 그림을 보관한다고 알린다', /결과와 함께 이 PC에 보관합니다/.test(text($('.studio-form'))));
    set('prompt', '옷만 검은 재킷으로');
    set('steps', '3');
    act('go').click();
    await until(() => $('.stage-now .compare img')?.naturalWidth > 0, 30000);
    const figs = $$('.stage-now .compare figure').map(text);
    ok('고치면 원본과 나란히 보여 준다', figs.join() === '원본,결과' && $('.stage-now .compare img').naturalWidth === 640, figs);
    await until(() => /옷만 검은/.test($('.thumb-open')?.title));
    thumbs()[0].click();
    await until(() => $('.viewer .compare'));
    ok('크게 보기도 나란히(창이 넓어진다)', !!$('.modal.wide') && $$('.viewer .compare img').length === 2);
    act('only', $('.viewer')).click();
    await until(() => !$('.viewer .compare'));
    ok('결과만 볼 수도 있다', !$('.modal.wide') && $$('.viewer-pic img').length === 1);
    act('compare', $('.viewer')).click();
    await until(() => $('.viewer .compare'));
    // 이 설정으로 다시: 넣었던 그림까지 돌아온다
    press('Escape');
    await until(() => !$('.viewer'));
    $('.ref-del').click();
    set('prompt', '다른 글');
    thumbs()[0].click();
    await until(() => act('reuse'));
    act('reuse').click();
    await until(() => !$('.viewer') && $('.ref-item img'));
    ok('이 설정으로 다시: 글 · 시드 · 넣었던 그림이 돌아온다', F('prompt').value === '옷만 검은 재킷으로' && F('seed').value !== '' && $$('.ref-item').length === 1 && toasts().some((t) => /같은 결과가 나옵니다/.test(t)), [F('prompt').value, F('seed').value, toasts()]);

    // 빠른 미리보기
    $('[data-quality=fast]').click();
    await until(() => dialogBtn('받기'));
    ok('미리보기: 처음에는 파일을 받을지 묻는다', /4단계 만에 대강의 결과/.test(text($('#modal-root .modal'))) && /850MB/.test(text($('#modal-root .modal'))), text($('#modal-root .modal')));
    dialogBtn('받기').click();
    await until(() => $('[data-quality=fast]').classList.contains('on'), 15000);
    ok('받고 나면 켜지고, 단계와 CFG 가 정해진다', F('steps').value === '4' && F('steps').disabled && F('cfg').value === '1' && F('cfg').disabled, [F('steps').value, F('cfg').value]);
    act('go').click();
    await until(async () => (await M.outputs('image', { limit: 1 })).items[0].fast, 30000);
    const o = (await M.outputs('image', { limit: 1 })).items[0];
    ok('4단계 · CFG 1 로 만든다', o.steps === 4 && o.cfg === 1 && o.loras.length === 0, [o.steps, o.cfg, o.loras]);
    $('[data-quality="40"]').click();
    ok('다른 품질을 고르면 풀린다', F('steps').value === '40' && !F('steps').disabled && F('cfg').value === '4' && !$('[data-quality=fast]').classList.contains('on'), [F('steps').value, F('cfg').value]);
    await idle();
    await until(() => thumbs()[0].dataset.out === o.id);
    thumbs()[0].click();
    await until(() => $('.viewer'));
    ok('결과에 미리보기였다고 적혀 있다', /4 · 1 \(빠른 미리보기\)/.test(text($('.vrows'))), text($('.vrows')));
    act('reuse').click();
    await until(() => !$('.viewer'));
    ok('다시 쓰면 미리보기까지 켜진다', $('[data-quality=fast]').classList.contains('on') && F('steps').value === '4');
    return done();
  }

  // ---------- 창 닫기 ----------
  if (part === 'leave') {
    await open(SD);
    set('prompt', 'left over');
    set('steps', '12');
    set('count', '24');
    act('go').click();
    ok('만들기 시작', !!(await until(() => /2\/24장째/.test(text($('.now-batch'))))));
    return done();
  }
  const asked = async () => !!(await until(() => $('.closing-modal') && dialogBtn('앱 끄기') && dialogBtn('창만 닫고 계속 만들기'), 5000));
  if (part === 'stay') {
    ok('만드는 중에 창을 닫으면 묻는다', (await asked()) && /\d+개가 남아 있습니다/.test(text($('.closing-modal'))), text($('.closing-modal')));
    dialogBtn('취소').click();
    await w(300);
    ok('취소하면 그대로 이어서 만든다', !$('.closing-modal') && !!$('.now-run'));
    return done();
  }
  if (part === 'quit' || part === 'hide') {
    ok('다시 닫으면 또 묻는다', await asked());
    const b = dialogBtn(part === 'quit' ? '앱 끄기' : '창만 닫고 계속 만들기');
    setTimeout(() => b.click(), 150);
    return done();
  }
  if (part === 'after') {
    ok('다시 켜면 남은 것이 있다고 알리고, 저절로 시작하지 않는다', !!(await until(() => toasts().some((t) => /만들다 만 \d+개가 대기열에 있습니다/.test(t)))) && !(await queue()).active, toasts());
    await open(SD);
    ok('까닭과 [이어가기]가 보인다', /꺼지면서 멈췄습니다/.test(text($('.queue-why'))) && !!act('resume'), text($('.queue')));
    await tap(() => act('resume'));
    await idle();
    const made = (await M.outputs('image', { q: 'left over', limit: 50 })).items.map((o) => o.seed);
    ok('이어가면 빠지거나 겹치는 것 없이 스물네 장이 된다', made.length === 24 && new Set(made).size === 24, made);
    set('prompt', 'in the background');
    set('count', '14');
    await w(650);
    act('go').click();
    ok('또 만들기 시작', !!(await until(() => $('.now-run'))));
    return done();
  }
  return '모르는 부분: ' + part;
})();

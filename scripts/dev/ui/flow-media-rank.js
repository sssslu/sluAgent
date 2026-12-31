// 화면 확인(이미지 · 영상 · 소리 목록의 순위 · 이름 검색 · 필터).
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-media-rank.js
// 준비: node scripts/dev/media-mock.js --slow 30, 앱은 scripts/dev/launch-ui.sh <포트> fake <이름표> 로 띄운다.
// 앱에 넣어 둔 목록(assets/media-seed.json)의 점수로 본다. 모델 · 엔진을 쓰지 않는다. 규칙 자체는 test-media-catalog.js 가 본다.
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
  const rowIds = () => $$('.media-rec').map((r) => r.dataset.item);
  const rank = (id) => text($(`.media-rec[data-item="${id}"] .rec-rank`));
  const row = (id) => {
    const r = $(`.media-rec[data-item="${id}"]`);
    if (r && !$('.rt-detail', r)) $('.rt-more', r).click(); // 받을 파일 · 라이선스는 줄을 펼쳐야 나온다
    return r;
  };
  const facet = (key) => $(`[data-facet="${key}"]`);
  const fcount = (el) => Number(text($('.fcount', el)));
  const search = () => $('.rec-search-input');
  const type = async (v) => {
    const el = search();
    el.focus();
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await w(260);
  };
  const goKind = async (kind, n) => {
    $(`.kind-tabs [data-kind=${kind}]`).click();
    await until(() => $('.kind-tabs .seg-btn.on').dataset.kind === kind && $$('.media-rec').length >= n);
    await w(300);
  };
  const openFilters = async () => {
    if (!$('.facets')) $('[data-act=filter-toggle]').click();
    await until(() => $('.facets'), 2000);
  };
  const clearAll = async () => {
    if ($('[data-act=clear-filters]')) $('[data-act=clear-filters]').click();
    if ($('.task-chips [data-task=all]')) $('.task-chips [data-task=all]').click();
    if (search().value) await type('');
    await w(150);
  };

  if ($('.studio')) {
    $('[data-act=back]').click();
    await w(300);
  }
  for (const k of ['image', 'video', 'audio']) localStorage.removeItem('mediaPrefs:' + k);

  // ---------- 이미지: 점수순 ----------
  await goKind('image', 8);
  const cat = (await window.api.media.catalog()).data;
  const images = cat.items.filter((i) => i.kind === 'image');
  const N = images.length;
  const scored = images.filter((i) => i.score && i.score.board === 't2i').sort((a, b) => b.score.rating - a.score.rating);
  const editOnly = images.filter((i) => i.score && i.score.board !== 't2i'); // 고치기만 하는 모델: 점수의 판이 달라 그리기 순위에 넣지 않는다
  const unscored = images.filter((i) => !i.score);
  const rated = [...scored, ...editOnly];
  check('이미지: 제목이 "이미지 생성 모델 순위"이고 무엇으로 줄을 세웠는지 적는다', /이미지 생성 모델 순위/.test(text($('.home-main > .sec:last-child .sec-head'))) && /사람 평가 점수가 높은 순/.test(text($('.home-main > .sec:last-child .sec-sub'))), text($('.home-main > .sec:last-child .sec-head')));
  check('이미지: 점수가 있는 모델이 점수가 높은 순으로 위에, 없는 모델은 그 뒤에 원래 순서로', scored.length >= 3 && rowIds().join(',') === [...scored, ...images.filter((i) => !scored.includes(i))].map((i) => i.id).join(','), rowIds());
  check('순위 번호는 점수가 있는 모델에만(없으면 –)', scored.every((i, n) => rank(i.id) === String(n + 1)) && unscored.every((i) => rank(i.id) === '–'), rowIds().map((id) => rank(id)));
  check('점수 꼬리표: 몇 점인지, 없으면 "평가 없음"', scored.every((i) => $('.score-tag', row(i.id)).textContent.includes(String(i.score.rating))) && unscored.every((i) => /평가 없음/.test(text($('.score-none', row(i.id))))), text(row(scored[0].id)));
  check('고치기만 하는 모델: 점수를 보여 주되 그리기 순위에는 넣지 않고 까닭을 적는다', editOnly.length >= 1 && editOnly.every((i) => rank(i.id) === '–' && /그림 고치기/.test(text($('.score-tag', row(i.id)))) && /판의 것이라/.test($('.rec-rank', row(i.id)).title)), editOnly.map((i) => text(row(i.id)).slice(0, 80)));
  $('.task-chips [data-task=edit]').click();
  await w(200);
  const byEdit = images.filter((i) => i.scores && i.scores.edit).sort((a, b) => b.scores.edit.rating - a.scores.edit.rating);
  check('[그림 고치기]만 볼 때는 고치기 점수로 줄을 세운다', byEdit.length >= 3 && rowIds().slice(0, byEdit.length).join(',') === byEdit.map((i) => i.id).join(',') && byEdit.every((i, n) => rank(i.id) === String(n + 1) && text($('.score-tag', row(i.id))).includes(String(i.scores.edit.rating))) && /그림 고치기 판/.test($('.home-main > .sec:last-child .sec-sub').title), rowIds());
  $('.task-chips [data-task=all]').click();
  await w(200);
  const tip = $('.score-tag', row(scored[0].id)).title;
  check('점수 설명: 어느 판 · 어떤 이름 · 전체 몇 위 · 발표 날짜', /글 → 이미지 판/.test(tip) && tip.includes(scored[0].score.name) && /전체 \d+위/.test(tip) && /\d{4}-\d{2}-\d{2} 발표/.test(tip), tip);
  check('점수 없는 모델의 설명: 다른 모델의 점수를 끌어다 쓰지 않는다고 적는다', /끌어다 쓰지 않습니다/.test($('.score-none', row(unscored[0].id)).title));

  // ---------- 이름 검색 ----------
  await type('qwen');
  check('이름 검색: 치는 대로 걸러진다', rowIds().length === 4 && rowIds().every((id) => /qwen/.test(id)), rowIds());
  check('검색해도 순위 번호는 그대로다', rank('qwen-image-21') === '1' && rank('qwen-image-21-turbo') === '–');
  check('검색 칸: 지우기 단추와 강조, 요약 줄에 검색어', !$('.rec-search-clear').hidden && $('.rec-search').classList.contains('on') && /4개 \/ 전체 13개/.test(text($('.facet-summary'))) && /이름 · qwen/.test(text($('.facet-summary'))), text($('.facet-summary')));
  check('검색 칸의 초점과 글자가 그대로다', document.activeElement === search() && search().value === 'qwen');
  await type('QWEN image 2.1 turbo');
  check('낱말을 띄어 쓰면 모두 들어 있는 모델만', rowIds().join(',') === 'qwen-image-21-turbo', rowIds());
  await type('alibaba');
  check('만든 곳으로도 찾는다', rowIds().length >= 3 && rowIds().includes('z-image-turbo'), rowIds());
  await type('zzzz-없는-이름');
  check('맞는 것이 없으면 알려 주고 풀 수 있다', $$('.media-rec').length === 0 && /에 맞는 이미지 생성 모델이 없습니다/.test(text($('.rec-list'))) && !!$('[data-act=clear-all]'), text($('.rec-list')));
  $('[data-act=clear-all]').click();
  await w(200);
  check('모두 풀기: 전부 다시 보이고 검색 칸이 빈다', rowIds().length === N && search().value === '' && $('.rec-search-clear').hidden && !$('.facet-summary'));
  await type('flux');
  search().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await w(200);
  check('Esc 로 검색어를 지운다', search().value === '' && rowIds().length === N);
  document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
  check('Ctrl+F 로 검색 칸에 간다', document.activeElement === search());

  // ---------- 필터 ----------
  check('필터 판은 접혀 있다가 단추로 편다', !$('.facets') && $('[data-act=filter-toggle]').getAttribute('aria-expanded') === 'false');
  await openFilters();
  check('필터 묶음 넷(내 PC에서 · 받는 양 · 라이선스 · 순위 자료)', $$('.facets .facet-label').map((e) => e.textContent).join(',') === '내 PC에서,받는 양,라이선스,순위 자료', $$('.facets .facet-label').map((e) => e.textContent));
  check('선택지 옆 숫자: 점수 있음 ' + scored.length + ' · 평가 없음 ' + unscored.length, fcount(facet('basis:scored')) === rated.length && fcount(facet('basis:none')) === unscored.length, [fcount(facet('basis:scored')), fcount(facet('basis:none'))]);
  const nFree = cat.items.filter((i) => i.kind === 'image' && ['apache-2.0', 'mit'].includes(i.license)).length;
  check('라이선스 숫자가 목록과 맞는다', fcount(facet('lic:free')) === nFree && fcount(facet('lic:free')) + fcount(facet('lic:terms')) + fcount(facet('lic:nc')) === N, [fcount(facet('lic:free')), fcount(facet('lic:terms')), fcount(facet('lic:nc'))]);
  facet('basis:scored').click();
  await w(200);
  check('조건 하나: 점수 있는 모델만', rowIds().join(',') === rated.map((i) => i.id).join(',') && facet('basis:scored').getAttribute('aria-pressed') === 'true', rowIds());
  check('필터 단추에 고른 수, 요약 줄에 조건', /1/.test(text($('[data-act=filter-toggle] .seg-count'))) && /순위 자료 · LMArena 점수 있음/.test(text($('.facet-summary'))) && new RegExp(rated.length + '개 / 전체 ' + N + '개').test(text($('.facet-summary'))), text($('.facet-summary')));
  const freeInScored = rated.filter((i) => ['apache-2.0', 'mit'].includes(i.license)).length;
  check('다른 묶음의 숫자는 고른 조건 안에서 센다', fcount(facet('lic:free')) === freeInScored && fcount(facet('basis:none')) === unscored.length, [fcount(facet('lic:free')), freeInScored]);
  facet('lic:free').click();
  await w(200);
  check('조건을 겹친다: 점수 있음 + 자유 이용', rowIds().length === freeInScored && rowIds().every((id) => ['apache-2.0', 'mit'].includes(cat.items.find((i) => i.id === id).license)), rowIds());
  facet('lic:nc').click();
  await w(200);
  // 점수 있는 것 가운데 '조건부 이용'(예: MiniMax H3 Image)은 빠진다
  const freeOrNc = rated.filter((i) => window.MediaFacets.licenseClass(i.license) !== 'terms').length;
  check('같은 묶음에서 둘을 고르면 하나라도 맞는 것', rowIds().length === freeOrNc && freeOrNc < rated.length, rowIds());
  await type('z-image');
  check('검색어도 조건 위에 겹친다', rowIds().join(',') === 'z-image-turbo' && /이름 · z-image/.test(text($('.facet-summary'))), rowIds());
  $('[data-sel="q"]').click();
  await w(200);
  check('요약 줄에서 검색어만 푼다', search().value === '' && rowIds().length === freeOrNc);
  $('[data-sel="lic:nc"]').click();
  await w(200);
  check('요약 줄에서 조건 하나만 푼다', rowIds().length === freeInScored && facet('lic:nc').getAttribute('aria-pressed') === 'false');
  facet('size:2').click();
  await w(150);
  facet('size:5').click();
  await w(200);
  check('"받는 양"은 하나만 고른다', facet('size:5').getAttribute('aria-pressed') === 'true' && facet('size:2').getAttribute('aria-pressed') === 'false');
  facet('size:5').click();
  await w(150);
  check('다시 누르면 풀린다', facet('size:5').getAttribute('aria-pressed') === 'false');
  $('.task-chips [data-task=i2i]').click();
  await w(200);
  check('하는 일 칩도 함께 겹친다', $('.task-chips [data-task=i2i]').classList.contains('on') && rowIds().every((id) => cat.items.find((i) => i.id === id).tasks.includes('i2i')), rowIds());
  // 종류를 바꿨다 와도 남는다(검색어는 빼고)
  await type('klein');
  await goKind('video', 5);
  check('영상에는 이미지의 조건이 따라오지 않는다', rowIds().length === 9 && !$('.facet-summary') && search().value === '' && !$('.facets'), [rowIds().length, text($('.facet-summary'))]);
  await goKind('image', 1);
  check('이미지로 돌아오면 고른 조건과 펼친 판은 남고 검색어는 비어 있다', !!$('.facets') && facet('basis:scored').getAttribute('aria-pressed') === 'true' && facet('lic:free').getAttribute('aria-pressed') === 'true' && $('.task-chips [data-task=i2i]').classList.contains('on') && search().value === '', text($('.facet-summary')));
  $('[data-act=clear-filters]').click();
  await w(200);
  check('조건 모두 풀기: 하는 일 칩은 그대로 두고 필터만 푼다', !$('.facet-summary') && $('.task-chips [data-task=i2i]').classList.contains('on') && $$('.facets .fopt.on').length === 0);
  await clearAll();
  check('전체로 돌아온다', rowIds().length === N);

  // ---------- 영상 ----------
  await goKind('video', 5);
  const vs = cat.items.filter((i) => i.kind === 'video' && i.score).sort((a, b) => b.score.rating - a.score.rating);
  const vu = cat.items.filter((i) => i.kind === 'video' && !i.score);
  check('영상: 점수순, 점수 없는 모델은 뒤', vs.length >= 2 && rowIds().join(',') === [...vs, ...vu].map((i) => i.id).join(','), rowIds());
  check('영상: 점수 옆에 어느 판인지 적는다', vs.every((i) => $('.score-tag', row(i.id)).textContent.includes(i.score.board === 't2v' ? '글 → 영상' : '이미지 → 영상')), vs.map((i) => text($('.score-tag', row(i.id)))));
  $('.task-chips [data-task=i2v]').click();
  await w(200);
  check('영상: 하는 일로 거르기(이미지 → 영상)', rowIds().length === cat.items.filter((i) => i.kind === 'video' && i.tasks.includes('i2v')).length && Number($('.task-chips [data-task=i2v]').dataset.n) === rowIds().length, rowIds());
  await clearAll();

  // ---------- 소리 ----------
  await goKind('audio', 14);
  check('소리: 순위 번호 · 점수 꼬리표가 없고, 순위가 아니라고 적는다', $$('.rec-rank').length === 0 && $$('.score-tag, .score-none').length === 0 && /순위는 없습니다/.test(text($('.media-home'))) && /소리 모델/.test(text($('.home-main > .sec:last-child .sec-head'))));
  await openFilters();
  check('소리: 필터에 "순위 자료" 묶음이 없다', $$('.facets .facet-label').map((e) => e.textContent).join(',') === '내 PC에서,받는 양,라이선스', $$('.facets .facet-label').map((e) => e.textContent));
  await type('받아쓰기');
  check('소리: 하는 일의 이름으로도 찾는다', rowIds().join(',') === 'qwen3-asr-0.6b,qwen3-asr-1.7b', rowIds());
  await type('qwen 1.7');
  check('소리: 이름 검색', rowIds().length === 4 && rowIds().every((id) => /qwen3.*1\.7b/.test(id)), rowIds());
  check('소리: 맞는 모델이 있는 묶음만 보인다', $$('.rt-group').map((g) => g.dataset.group).join() === 'tts,clone,design,asr', $$('.rt-group').map((g) => g.dataset.group));
  facet('size:2').click();
  await w(200);
  check('소리: 받는 양 2GB 이하 + 검색 → 없음', $$('.media-rec').length === 0 && /고른 조건 안에서 찾았습니다/.test(text($('.rec-list'))), text($('.rec-list')));
  $('[data-act=clear-all]').click();
  await w(200);
  facet('lic:terms').click();
  await w(200);
  check('소리: 라이선스 "조건 있음" 은 Seed-VC 와 Stable Audio 둘', rowIds().join(',') === 'seed-vc,stable-audio-3-medium,stable-audio-3-small-sfx', rowIds());
  await clearAll();
  $('[data-act=filter-toggle]').click();
  await w(150);
  check('필터 판을 접을 수 있다', !$('.facets') && new Set(rowIds()).size === 14);
  for (const k of ['image', 'video', 'audio']) localStorage.removeItem('mediaPrefs:' + k);

  out.fails = fails;
  out.summary = `${Object.keys(out).length - 1 - fails.length}/${Object.keys(out).length - 1} 통과`;
  return JSON.stringify(out, null, 1);
})();

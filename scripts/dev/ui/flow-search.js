// 화면 확인(순위표 이름 검색): 치는 대로 걸러지는지, 다른 조건과 겹치는지, 입력 칸과 초점이 그대로인지, 비었을 때의 안내.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-search.js
// 지금 떠 있는 순위 목록(기본 목록이든 받아 온 목록이든)으로 본다. 모델도 엔진도 쓰지 않는다.
// 맞는 규칙 자체(낱말·기호·점)는 test-rank.js 가 본다.
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = {};
  const fails = [];
  const check = (name, ok, detail) => {
    out[name] = ok ? true : { fail: detail === undefined ? true : detail };
    if (!ok) fails.push(name);
  };
  let input = document.querySelector('.rec-search-input');
  const rows = () => [...document.querySelectorAll('.rec-list .rec')];
  const rankByName = () => Object.fromEntries(rows().map((r) => [r.querySelector('.rec-name').textContent, Number(r.querySelector('.rec-rank').textContent)]));
  const opts = (group) => [...document.querySelectorAll('.fopt')].filter((b) => b.dataset.facet.startsWith(group + ':'));
  const count = (b) => Number(b.querySelector('.fcount').textContent);
  const summary = () => (document.querySelector('.facet-summary') ? document.querySelector('.facet-summary').innerText.replace(/\s*\n+\s*/g, ' | ') : '');
  const chips = () => [...document.querySelectorAll('.facet-summary .fsel')];
  const emptyText = () => (document.querySelector('.rec-list .empty') ? document.querySelector('.rec-list .empty').innerText.replace(/\s*\n+\s*/g, ' | ') : '');
  const btn = (scope, text) => [...document.querySelectorAll(scope + ' .btn')].find((b) => b.textContent.includes(text));
  const tab = (text) => [...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes(text));
  const where = () => (document.activeElement ? document.activeElement.dataset.fkey || document.activeElement.tagName : null);
  const squeeze = (s) => String(s).toLowerCase().replace(/[\s\-_/:]+/g, '');
  // 칸에 글자를 넣는다(사람이 친 것처럼 input 이벤트를 낸다). wait = 0 이면 다시 그리기를 기다리지 않는다
  const type = async (text, wait = 300) => {
    input.focus();
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    if (wait) await w(wait);
  };
  const key = (k, o = {}) => input.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o }));
  const clearAll = async () => {
    const b = btn('.facet-summary', '모두 풀기');
    if (b) {
      b.click();
      await w(250);
    }
  };

  // ---------- 준비 ----------
  if (!document.querySelector('.facets')) {
    document.querySelector('.filter-toggle').click();
    await w(200);
  }
  if (!tab('전체').classList.contains('on')) {
    tab('전체').click();
    await w(250);
  }
  await type('', 250);
  await clearAll();
  document.querySelector('.home-main').scrollTop = 0;
  const total = rows().length;
  const allRanks = rankByName();
  out.total = total;
  // 찾을 낱말: 1위 모델 이름의 첫 낱말(글자 셋 이상)
  const word = (rows()[0].querySelector('.rec-name').textContent.match(/[A-Za-z]{3,}/) || ['gguf'])[0].toLowerCase();
  out.word = word;

  // ---------- 치는 대로 걸러진다 ----------
  await type(word, 0);
  check('redrawIsDelayedWhileTyping', rows().length === total, rows().length);
  await w(300);
  const found = rows();
  out.found = found.length;
  check('filtered', found.length >= 1 && found.length <= total, found.length);
  // 보이는 줄은 모두 그 낱말을 품고 있다(이름 · 저장소 · 원본을 만든 곳은 줄의 이름·설명에 적혀 있다)
  check(
    'everyRowMatches',
    found.every((r) => squeeze(r.querySelector('.rec-name').title + ' ' + (r.querySelector('.rec-desc') ? r.querySelector('.rec-desc').textContent : '')).includes(word))
  );
  // 순서와 순위 번호는 전체 순위 그대로
  const nowRanks = rankByName();
  check('ranksKept', Object.entries(nowRanks).every(([n, r]) => allRanks[n] === r));
  check('orderKept', Object.values(nowRanks).every((r, i, a) => i === 0 || r > a[i - 1]));
  check('summary', summary().includes(`${found.length}개 / 전체 ${total}개`) && summary().includes('이름 · ' + word), summary());
  // 선택지 옆 개수도 검색한 이름 안에서 센다(모델 크기는 나눠 담는 묶음이라 합이 줄 수와 같다)
  const sizeSum = opts('size').reduce((s, b) => s + count(b), 0);
  check('countsFollowQuery', sizeSum === found.length, sizeSum);
  check('sameInputStillFocused', document.querySelector('.rec-search-input') === input && where() === 'q', where());
  check('clearButtonShown', !document.querySelector('.rec-search-clear').hidden && document.querySelector('.rec-search').classList.contains('on'));
  // 검색어는 필터 단추의 개수(필터 판에서 고른 조건 수)에는 들지 않는다
  check('toggleBadgeUnaffected', !document.querySelector('.filter-toggle .seg-count'));
  // 저장해 두지 않는다
  check('notStored', JSON.parse(localStorage.getItem('homePrefs') || '{}').facets?.q === '' || !JSON.parse(localStorage.getItem('homePrefs') || '{}').facets);
  // Enter: 기다리지 않고 바로 그린다
  await type(word.slice(0, 2), 0);
  key('Enter');
  check('enterRedrawsAtOnce', rows().length >= found.length && summary().includes('이름 · ' + word.slice(0, 2)), summary());
  await type(word);

  // ---------- 다른 조건과 겹친다 ----------
  const sized = opts('size').find((b) => count(b) > 0);
  const sizedN = count(sized);
  const sizedKey = sized.dataset.facet;
  sized.click();
  await w(250);
  check('combined', rows().length === sizedN && chips().length === 2, [rows().length, sizedN, chips().length]);
  // 조건 꼬리표를 풀면(남은 조건이 없으니) 검색어 꼬리표에 초점이 간다
  chips()[1].focus();
  chips()[1].click();
  await w(250);
  check('removeFacetChip', rows().length === found.length && where() === 'sel:q', [rows().length, where()]);
  // 검색어 꼬리표를 풀면 칸도 비고, 남은 조건만 걸린다
  [...document.querySelectorAll('.fopt')].find((b) => b.dataset.facet === sizedKey).click();
  await w(250);
  chips()[0].focus();
  chips()[0].click();
  await w(250);
  check('removeNameChip', input.value === '' && chips().length === 1 && where() === 'sel:0' && document.querySelector('.rec-search-clear').hidden, [input.value, chips().length, where()]);
  // 모두 풀기: 검색어까지 지운다
  await type(word);
  btn('.facet-summary', '모두 풀기').click();
  await w(250);
  check('clearAll', input.value === '' && rows().length === total && !summary() && where() === 'toggle', [input.value, rows().length, where()]);

  // ---------- 비었을 때의 안내 ----------
  // 1) 어디에도 없는 이름
  await type('zzqqxx');
  check('emptyNowhere', rows().length === 0 && emptyText().includes('이 목록에 없습니다') && emptyText().includes('대화 모델(LLM)만') && !btn('.rec-list', '개 보기'), emptyText());
  btn('.rec-list', '검색어 지우기').click();
  await w(250);
  check('emptyClearButton', input.value === '' && rows().length === total && where() === 'q', [input.value, rows().length, where()]);
  // 2) 이 목록에는 없고 다른 목록(미검열 모델)에는 있는 이름
  let cross = null;
  for (const cand of ['abliterated', 'heretic', 'uncensored', 'huihui']) {
    await type(cand);
    const b = btn('.rec-list', '개 보기');
    if (rows().length === 0 && b) {
      cross = { cand, label: b.textContent };
      b.click();
      await w(300);
      cross.rows = rows().length;
      cross.tab = tab('미검열').classList.contains('on');
      cross.value = input.value;
      break;
    }
  }
  out.cross = cross;
  check('emptyElsewhere', !!cross && cross.tab && cross.value === cross.cand && cross.rows > 0 && cross.label.includes(`${cross.rows}개 보기`), cross);
  tab('전체').click();
  await w(250);
  // 3) 이름은 맞는데 함께 고른 조건에 걸린 경우
  await type(word);
  const zero = [...document.querySelectorAll('.fopt.zero')].find((b) => /^(size|basis|maker):/.test(b.dataset.facet));
  if (zero) {
    zero.click();
    await w(250);
    const text = emptyText();
    const b = btn('.rec-list', '다른 조건 풀기');
    if (b) b.click();
    await w(250);
    check('emptyByOtherConditions', text.includes(`${found.length}개 있지만`) && !!b && rows().length === found.length && input.value === word && where() === 'q', [text, rows().length, where()]);
  } else out.emptyByOtherConditions = 'skip (0개짜리 선택지 없음)';
  await type('');

  // ---------- 키 ----------
  await type(word);
  const escDuringIme = key('Escape', { isComposing: true });
  check('escIgnoredWhileComposing', input.value === word && escDuringIme);
  const escHandled = !key('Escape');
  await w(250);
  check('escClears', escHandled && input.value === '' && rows().length === total && where() === 'q', [escHandled, input.value, where()]);
  check('escOnEmptyPassesThrough', key('Escape') === true);
  // Ctrl+F: 다른 곳에 있다가 검색 칸으로. 글자가 있으면 전부 고른다
  await type(word);
  opts('size')[0].focus();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }));
  check('ctrlF', where() === 'q' && input.selectionStart === 0 && input.selectionEnd === word.length, [where(), input.selectionStart, input.selectionEnd]);
  // 확인 창이 떠 있을 때는 그 창 뒤의 칸으로 가지 않는다
  document.querySelector('.sec-head .icon-btn').click();
  await w(200);
  const modalOpen = !!document.querySelector('.overlay');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }));
  const stayed = where() !== 'q';
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await w(250);
  check('ctrlFIgnoredBehindDialog', modalOpen && stayed && !document.querySelector('.overlay'), [modalOpen, stayed]);

  // ---------- 화면을 나갔다 와도 검색어가 남는다(앱이 켜져 있는 동안) ----------
  await type(word);
  const app = await import('./js/app.js');
  app.navigate('home');
  await w(400);
  const again = document.querySelector('.rec-search-input');
  check('keptAcrossRemount', again !== input && again.value === word && rows().length === found.length && summary().includes('이름 · ' + word), [again.value, rows().length]);
  input = again;

  // ---------- 윗줄이 한 줄에 놓이는가 ----------
  const box = (sel) => document.querySelector(sel).getBoundingClientRect();
  const line = ['.rec-controls .seg', '.rec-basis', '.rec-search', '.filter-toggle'].map(box);
  const mid = line.map((r) => Math.round(r.top + r.height / 2));
  check('oneLine', Math.max(...mid) - Math.min(...mid) <= 2 && line.every((r, i) => i === 0 || r.left >= line[i - 1].right - 1), { mid, lefts: line.map((r) => Math.round(r.left)), rights: line.map((r) => Math.round(r.right)), width: innerWidth });

  await type('');
  await clearAll();
  out.fails = fails;
  out.pass = fails.length === 0;
  return JSON.stringify(out, null, 1);
})();

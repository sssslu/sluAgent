// 화면 확인(모델 순위): 성능순 순위 번호, "못 돌림" 표시, 여러 조건을 겹쳐 거는 필터, 못 돌리는 모델을 받으려 할 때 묻는 창.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-rank.js [필터 선택지…]     (예: vram:v8 age:30 caps:tools)
// 선택지는 "묶음:값"(shared/facets.js) — 적은 순서대로 하나씩 눌러 가며 겹친다. 끝나면 모두 푼다.
// 다른 사양인 척하려면 앱을 SLUAGENT_FAKE_HW=<json> 로 띄운다. 모델도 엔진도 쓰지 않는다.
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 15000, step = 150) => {
    for (let t = 0; t < ms; t += step) {
      const v = fn();
      if (v) return v;
      await w(step);
    }
    return null;
  };
  const out = {};
  const txt = (el) => (el ? el.innerText.replace(/\s*\n+\s*/g, ' | ').trim() : null);
  const rows = () => [...document.querySelectorAll('.rec-list .rec')];
  const opt = (key) => [...document.querySelectorAll('.fopt')].find((b) => b.dataset.facet === key);
  const snap = (max = 6) => {
    const list = rows();
    const tagCount = {};
    for (const r of list) for (const t of r.querySelectorAll('.rec-title .tag')) tagCount[t.textContent.trim()] = (tagCount[t.textContent.trim()] || 0) + 1;
    const ranks = list.map((r) => Number(r.querySelector('.rec-rank').textContent));
    const scores = list.map((r) => Number(r.querySelector('.score-num').textContent));
    return {
      basis: txt(document.querySelector('.rec-basis')),
      summary: txt(document.querySelector('.facet-summary')),
      note: [...document.querySelectorAll('.sec:last-child .note')].map(txt),
      count: list.length,
      unfit: list.filter((r) => r.classList.contains('unfit')).length,
      tags: tagCount,
      ranks: ranks.slice(0, 14).join(','),
      // 걸러도 순위 번호는 전체 순위 그대로이고(늘어나기만 한다), 점수는 내려가기만 한다
      ranksAscending: ranks.every((x, i) => i === 0 || x > ranks[i - 1]),
      scoresDescending: scores.every((x, i) => i === 0 || x <= scores[i - 1]),
      first: list.slice(0, max).map((r) =>
        [
          '#' + r.querySelector('.rec-rank').textContent,
          r.querySelector('.rec-name').textContent,
          '[' + [...r.querySelectorAll('.rec-title .tag')].map((t) => t.textContent.trim()).join('/') + ']',
          [...r.querySelectorAll('.rec-meta > span:not(.cap)')].map((s) => s.textContent).join(' '),
          r.querySelector('.score-num').textContent,
          txt(r.querySelector('.arena')),
        ].join('  ')
      ),
    };
  };

  await until(() => rows().length > 0 && document.querySelectorAll('.status-chips .chip').length >= 2);
  await w(400);
  out.chips = [...document.querySelectorAll('.status-chips .chip')].map((c) => c.innerText.trim());
  out.head = txt(document.querySelector('.sec:last-child .sec-head .sec-sub'));
  // 필터 판이 접혀 있으면 편다
  if (!document.querySelector('.facets')) {
    document.querySelector('.filter-toggle').click();
    await w(250);
  }
  // 걸려 있던 조건을 모두 풀고 시작한다
  const clearAll = async () => {
    const b = [...document.querySelectorAll('.facet-summary .btn')].find((x) => x.textContent.includes('모두 풀기'));
    if (b) {
      b.click();
      await w(250);
    }
  };
  await clearAll();
  out.facets = [...document.querySelectorAll('.facet')].map(
    (f) =>
      f.querySelector('.facet-label').textContent +
      ': ' +
      [...f.querySelectorAll('.fopt')].map((b) => b.childNodes[0].textContent + '(' + b.querySelector('.fcount').textContent + ')' + (b.classList.contains('zero') ? '×' : '')).join(' ')
  );
  out.all = snap(8);
  // 점수 설명과 양자화 목록(마우스를 올리면 보이는 글)
  const r0 = rows()[0];
  const relSpan = [...r0.querySelectorAll('.rec-meta > span')].find((s) => /(출시|수정)$/.test(s.textContent.trim()));
  out.tooltips = { score: r0.querySelector('.rec-score').title, quant: r0.querySelector('.quant').title.slice(0, 200), fitTag: r0.querySelector('.rec-title .tag')?.title, released: relSpan ? relSpan.textContent.trim() + ' ← ' + relSpan.title : null };

  // 조건을 하나씩 겹친다. 누르기 전에 선택지 옆에 적힌 개수가 누른 뒤의 줄 수와 맞는지도 본다.
  const steps = [];
  for (const key of window.__args || []) {
    const b = opt(key);
    if (!b) {
      steps.push({ key, error: '선택지 없음' });
      continue;
    }
    const promised = Number(b.querySelector('.fcount').textContent);
    const wasOn = b.classList.contains('on');
    // 하나라도 맞으면 통과하는 묶음(any)에서 이미 다른 것을 골라 두었다면, 옆의 개수만큼 "늘어난다"
    const adds = ['pc', 'size', 'basis', 'maker'].includes(key.split(':')[0]) && [...b.parentElement.querySelectorAll('.fopt.on')].length > 0;
    const expected = adds ? rows().length + promised : promised;
    b.focus();
    b.click();
    await w(300);
    const now = opt(key);
    const s = snap(4);
    steps.push({ key, promised, expected, got: s.count, countMatches: wasOn || expected === s.count, on: now.classList.contains('on'), pressed: now.getAttribute('aria-pressed'), focusKept: document.activeElement === now, ...s });
  }
  out.steps = steps;
  // 필터 판을 접어도 고른 조건이 보인다
  if (steps.length) {
    document.querySelector('.filter-toggle').click();
    await w(250);
    out.collapsed = { panel: !!document.querySelector('.facets'), toggle: txt(document.querySelector('.filter-toggle')), summary: txt(document.querySelector('.facet-summary')), count: rows().length };
    // 요약의 조건 하나를 눌러 푼다
    const chip = document.querySelector('.facet-summary .fsel');
    if (chip) {
      const label = chip.textContent;
      chip.click();
      await w(250);
      out.removedOne = { label, summary: txt(document.querySelector('.facet-summary')), count: rows().length };
    }
    document.querySelector('.filter-toggle').click();
    await w(250);
  }
  await clearAll();
  out.afterClear = { count: rows().length, summary: txt(document.querySelector('.facet-summary')), saved: localStorage.getItem('homePrefs') };

  // 못 돌리는 모델의 [설치]: 받기 전에 묻는다 → 취소
  const unfit = rows().find((r) => r.classList.contains('unfit') && [...r.querySelectorAll('.rec-actions button')].some((b) => b.textContent.includes('설치')));
  if (unfit) {
    [...unfit.querySelectorAll('.rec-actions button')].find((b) => b.textContent.includes('설치')).click();
    const dlg = await until(() => document.querySelector('.modal'), 3000);
    out.unfitInstall = dlg ? { asked: true, text: txt(dlg).slice(0, 260) } : { asked: false };
    if (dlg) {
      [...dlg.querySelectorAll('.modal-actions .btn')].find((b) => !b.classList.contains('primary') && !b.classList.contains('danger'))?.click();
      await w(300);
    }
    out.unfitInstall.pullsAfterCancel = [...document.querySelectorAll('.pull')].length;
  } else out.unfitInstall = '못 돌리는 모델이 없음';

  // 순위 산정 방식 창
  document.querySelector('.sec:last-child .sec-head .icon-btn').click();
  const info = await until(() => document.querySelector('.modal'), 3000);
  out.info = info ? txt(info).slice(0, 420) : null;
  info?.querySelector('.modal-actions .btn')?.click();
  await w(200);
  return JSON.stringify(out, null, 1);
})();

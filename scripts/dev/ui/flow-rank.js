// 화면 확인(모델 순위): 사양 표시, 순위 번호, "못 돌림" 표시, 메모리 필터, 못 돌리는 모델을 받으려 할 때 묻는 창.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-rank.js [필터 값…]     (예: run v8 v24)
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
  const snap = (max = 8) => {
    const list = rows();
    const tagCount = {};
    for (const r of list) for (const t of r.querySelectorAll('.rec-title .tag')) tagCount[t.textContent.trim()] = (tagCount[t.textContent.trim()] || 0) + 1;
    return {
      head: txt(document.querySelector('.sec:last-child .sec-head .sec-sub')),
      note: [...document.querySelectorAll('.sec:last-child .note')].map(txt),
      count: list.length,
      unfit: list.filter((r) => r.classList.contains('unfit')).length,
      tags: tagCount,
      ranks: list.slice(0, 14).map((r) => r.querySelector('.rec-rank').textContent).join(','),
      first: list.slice(0, max).map((r) =>
        [
          '#' + r.querySelector('.rec-rank').textContent,
          r.querySelector('.rec-name').textContent,
          '[' + [...r.querySelectorAll('.rec-title .tag')].map((t) => t.textContent.trim()).join('/') + ']',
          [...r.querySelectorAll('.rec-meta > span:not(.cap)')].slice(0, 3).map((s) => s.textContent).join(' '),
          r.querySelector('.score-num').textContent,
          r.querySelector('.score-parts')?.textContent,
        ].join('  ')
      ),
    };
  };

  await until(() => rows().length > 0 && document.querySelectorAll('.status-chips .chip').length >= 2);
  await w(400);
  out.chips = [...document.querySelectorAll('.status-chips .chip')].map((c) => c.innerText.trim());
  out.banner = [...document.querySelectorAll('.banner')].map((b) => txt(b).slice(0, 170));
  const sel = document.querySelector('.vram-select');
  out.options = [...sel.options].map((o) => o.value + '=' + o.textContent);
  const setFilter = async (v) => {
    const s = document.querySelector('.vram-select');
    s.value = v;
    s.dispatchEvent(new Event('change'));
    await w(250);
  };
  await setFilter('all');
  out.all = snap();
  // 점수 내역과 양자화 목록(마우스를 올리면 보이는 글)
  const r0 = rows()[0];
  out.tooltips = { score: r0.querySelector('.rec-score').title, quant: r0.querySelector('.quant').title.slice(0, 200), fitTag: r0.querySelector('.rec-title .tag')?.title };

  for (const v of window.__args || []) {
    await setFilter(v);
    out['filter:' + v] = document.querySelector('.vram-select').value === v ? snap(6) : '선택지 없음';
  }
  await setFilter('all');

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
  out.info = info ? txt(info).slice(0, 220) : null;
  info?.querySelector('.modal-actions .btn')?.click();
  await w(200);
  return JSON.stringify(out, null, 1);
})();

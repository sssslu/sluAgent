// 화면 확인(순위표 필터의 쓰임새): 다시 그려져도 키보드 초점이 그 자리에 남는지, 목록이 짧아져도 화면이 튀지 않는지.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-filter-ux.js
// 조건이 겹쳐 걸러지는지(개수·순위 번호)는 flow-rank.js 가 본다. 모델도 엔진도 쓰지 않는다.
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = {};
  const opt = (key) => [...document.querySelectorAll('.fopt')].find((b) => b.dataset.facet === key);
  const chips = () => [...document.querySelectorAll('.facet-summary .fsel')];
  const rows = () => document.querySelectorAll('.rec-list .rec').length;
  const where = () => {
    const a = document.activeElement;
    return a ? a.dataset.fkey || a.tagName : null;
  };
  const clearAll = async () => {
    const b = [...document.querySelectorAll('.facet-summary .btn')].find((x) => x.textContent.includes('모두 풀기'));
    if (b) {
      b.click();
      await w(250);
    }
  };
  if (!document.querySelector('.facets')) {
    document.querySelector('.filter-toggle').click();
    await w(200);
  }
  await clearAll();
  const scroller = document.querySelector('.home-main');
  scroller.scrollTop = 0;

  // ---------- 초점 ----------
  // 1) 선택지에 초점을 둔 채 창이 다시 활성화돼도(설치 목록을 새로 읽는다) 초점이 남는다
  opt('size:m').focus();
  window.dispatchEvent(new Event('focus'));
  await w(900);
  out.afterWindowFocus = where();
  // 2) 조건 세 개를 걸고, 요약에서 가운데 → 마지막 → 하나 남은 것을 차례로 푼다
  for (const k of ['size:m', 'caps:tools', 'pop:10000']) {
    opt(k).focus();
    opt(k).click();
    await w(200);
  }
  out.afterPick = where();
  chips()[1].focus();
  chips()[1].click();
  await w(250);
  out.afterRemoveMiddle = where(); // 그 자리에 온 다음 조건
  chips()[chips().length - 1].focus();
  chips()[chips().length - 1].click();
  await w(250);
  out.afterRemoveLast = where(); // 앞의 조건
  chips()[0].focus();
  chips()[0].click();
  await w(250);
  out.afterRemoveOnly = where(); // 필터 단추
  // 3) 모두 풀기 → 필터 단추
  opt('age:30').click();
  await w(200);
  const clr = [...document.querySelectorAll('.facet-summary .btn')].find((x) => x.textContent.includes('모두 풀기'));
  clr.focus();
  clr.click();
  await w(250);
  out.afterClearAll = where();
  // 4) 목록 탭
  const tab = (text) => [...document.querySelectorAll('.seg-btn')].find((b) => b.textContent.includes(text));
  tab('미검열').focus();
  tab('미검열').click();
  await w(300);
  out.afterTab = { where: where(), rows: rows() };
  tab('전체').focus();
  tab('전체').click();
  await w(300);
  out.backTab = { where: where(), rows: rows() };
  out.focusOk =
    out.afterWindowFocus === 'size:m' && out.afterPick === 'pop:10000' && out.afterRemoveMiddle === 'sel:1' && out.afterRemoveLast === 'sel:0' && out.afterRemoveOnly === 'toggle' && out.afterClearAll === 'toggle' && out.afterTab.where === 'list:unc' && out.backTab.where === 'list:rec';

  // ---------- 화면이 튀지 않는가 ----------
  // 필터 판을 화면 맨 위에 두고, 목록이 거의(또는 전부) 비는 조건을 건다. 누른 선택지의 화면 위치가 그대로여야 한다.
  const shifts = [];
  const tryKeys = async (keys) => {
    await clearAll();
    const panel = document.querySelector('.rec-controls');
    scroller.scrollTop += panel.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8;
    await w(150);
    for (const key of keys) {
      const b = opt(key);
      const y0 = Math.round(b.getBoundingClientRect().top);
      b.click();
      await w(300);
      shifts.push({ key, rows: rows(), moved: Math.round(opt(key).getBoundingClientRect().top) - y0 });
    }
  };
  await tryKeys(['basis:arena', 'age:7']);
  await tryKeys(['pop:1000000', 'size:xxl']);
  await clearAll();
  scroller.scrollTop = 0;
  await w(150);
  out.shifts = shifts;
  out.shiftOk = shifts.every((s) => Math.abs(s.moved) <= 1);
  // 조건을 풀어 목록이 다시 길어지면 채워 둔 빈 자리는 없어야 한다
  out.fillerAfterClear = document.querySelector('.rec-list').style.minHeight || '';
  out.pass = out.focusOk && out.shiftOk && !out.fillerAfterClear;
  return JSON.stringify(out, null, 1);
})();

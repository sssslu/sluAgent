// 화면 확인(내장 엔진): 엔진 상태 → "Ollama 모델 가져오기" 안내 → 창에서 가져오기
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-import.js
// 하드링크만 만들므로 디스크를 더 쓰지 않는다. 가져온 것을 되돌리려면 앱에서 제거하거나 store.remove 를 쓴다(Ollama 쪽 원본은 남는다).
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 30000, step = 200) => {
    for (let t = 0; t < ms; t += step) {
      const v = fn();
      if (v) return v;
      await w(step);
    }
    return null;
  };
  const out = {};
  const chip = () => document.querySelector('.status-chips .chip.status')?.innerText.trim();
  const btn = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.includes(text));
  const cards = () => [...document.querySelectorAll('.model-card .mc-name')].map((e) => e.textContent);

  await until(() => chip() && !/확인 중/.test(chip()));
  out.chip = chip();
  out.banners = [...document.querySelectorAll('.banner')].map((b) => b.innerText.replace(/\n+/g, ' | ').slice(0, 160));
  out.cardsBefore = cards();
  const hint = await until(() => [...document.querySelectorAll('.banner')].find((b) => /가져올 수 있습니다/.test(b.innerText)), 8000);
  if (!hint) return JSON.stringify({ ...out, note: '가져오기 안내가 없습니다' }, null, 1);
  btn(hint, '가져오기').click();
  const dlg = await until(() => document.querySelector('.modal'));
  out.importRows = [...dlg.querySelectorAll('.import-row')].map((r) => r.innerText.replace(/\n+/g, ' · '));
  btn(dlg.querySelector('.modal-actions'), '가져오기').click();
  await until(() => cards().length >= out.cardsBefore.length + out.importRows.length, 30000);
  await w(800);
  out.cardsAfter = cards();
  out.hintGone = ![...document.querySelectorAll('.banner')].some((b) => /가져올 수 있습니다/.test(b.innerText));
  out.toasts = [...document.querySelectorAll('.toast')].map((t) => t.innerText);
  return JSON.stringify(out, null, 1);
})();

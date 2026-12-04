// 화면 확인: 앱 설정 창 → 엔진 정보 → 업데이트 확인 → (인자가 update 면) 업데이트 → 되돌리기
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-settings.js [check|update]
// update 는 가짜 릴리스 서버(SLUAGENT_ENGINE_API, test-engine-update.js --serve)에 붙은 앱에서만 돌린다.
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 20000, step = 100) => {
    for (let t = 0; t < ms; t += step) {
      const v = fn();
      if (v) return v;
      await w(step);
    }
    return null;
  };
  const mode = window.__args[0] || 'check';
  const out = {};
  const btn = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.includes(text));
  const chip = () => document.querySelector('.status-chips .chip.status')?.innerText.trim();
  const openSettings = async () => {
    document.querySelector('.topbar-right .icon-btn').click();
    return until(() => document.querySelector('.modal'));
  };
  const closeModal = async () => {
    btn(document.querySelector('.modal-actions'), '닫기')?.click();
    await until(() => !document.querySelector('.modal'), 3000);
  };

  if (document.querySelector('.ws-model')) {
    btn(document, '모델 목록')?.click();
    await w(700);
  }
  out.chipBefore = chip();
  let dlg = await openSettings();
  out.dialog = {
    title: dlg.querySelector('.modal-title, h2, h3')?.textContent,
    sections: [...dlg.querySelectorAll('.form-sep')].map((e) => e.textContent),
    engineRow: dlg.querySelector('.form-row span')?.textContent,
    labels: [...dlg.querySelectorAll('.form > label')].map((l) => l.childNodes[0].textContent.trim()),
    buttons: [...dlg.querySelectorAll('.form button')].map((b) => b.textContent.trim()),
    radios: dlg.querySelectorAll('input[type=radio]').length,
  };
  btn(dlg, '업데이트 확인').click();
  const note = await until(() => {
    const t = dlg.querySelector('.upd-note')?.textContent;
    return t && !/확인하는 중/.test(t) ? t : null;
  }, 30000);
  out.updateNote = note;
  out.updateButtons = [...dlg.querySelectorAll('.form button')].filter((b) => !b.hidden).map((b) => b.textContent.trim()).filter((t) => /업데이트|되돌리기/.test(t));
  if (mode !== 'update') {
    await closeModal();
    return JSON.stringify(out, null, 1);
  }

  // 업데이트 → 진행 → 끝
  const go = [...dlg.querySelectorAll('.form button')].find((b) => /으로 업데이트/.test(b.textContent));
  if (!go) return JSON.stringify({ ...out, error: '업데이트 버튼이 없습니다' }, null, 1);
  go.click();
  const seen = new Set();
  await until(() => {
    const b = document.querySelector('.banner')?.innerText;
    if (b && /엔진을 설치하는 중/.test(b)) seen.add(b.replace(/\n+/g, ' ').replace(/\d+(\.\d+)?/g, 'N').slice(0, 60));
    return /b99999/.test(chip() || '');
  }, 60000, 50);
  out.afterUpdate = { chip: chip(), bannerSeen: [...seen].slice(0, 4), toasts: [...document.querySelectorAll('.toast')].map((t) => t.innerText) };

  // 설정 창에 되돌리기 버튼이 생겼는지 → 되돌리기
  await w(500);
  dlg = await openSettings();
  out.afterUpdate.engineRow = dlg.querySelector('.form-row span')?.textContent;
  out.afterUpdate.hint = dlg.querySelector('.upd-note')?.textContent || null;
  const rv = [...dlg.querySelectorAll('.form button')].find((b) => /되돌리기/.test(b.textContent) && !b.hidden);
  out.afterUpdate.revertButton = rv ? rv.textContent : null;
  rv?.click();
  await until(() => !document.querySelector('.modal') && /b12774/.test(chip() || ''), 15000);
  out.afterRevert = { chip: chip(), toasts: [...document.querySelectorAll('.toast')].map((t) => t.innerText) };
  return JSON.stringify(out, null, 1);
})();

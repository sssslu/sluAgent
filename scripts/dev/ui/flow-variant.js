// 화면 확인(엔진 종류 바꾸기): 앱 설정의 "엔진 종류" 선택지와 안내, 바꾼 뒤 사양 표시·엔진 안내·순위표가 따라 바뀌는지.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-variant.js <바꿀 종류: cpu | vulkan | cuda12> [auto]
// 엔진을 실제로 내려받지는 않는다(안내만 본다). 마지막 인자가 auto 면 다시 자동으로 돌려놓는다.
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
  const txt = (el) => (el ? el.innerText.replace(/\s*\n+\s*/g, ' | ').trim() : null);
  const [target, back] = window.__args;
  const out = {};
  const state = () => ({
    chips: [...document.querySelectorAll('.status-chips .chip')].map((c) => c.innerText.trim()),
    banner: [...document.querySelectorAll('.banner')].map((b) => txt(b).slice(0, 150)),
    head: txt(document.querySelector('.sec:last-child .sec-head .sec-sub')),
    tags: (() => {
      const c = {};
      for (const t of document.querySelectorAll('.rec-list .rec-title .tag')) c[t.textContent.trim()] = (c[t.textContent.trim()] || 0) + 1;
      return c;
    })(),
    filterOptions: [...document.querySelector('.vram-select').options].slice(0, 3).map((o) => o.textContent),
  });
  const change = async (value) => {
    document.querySelector('.topbar .icon-btn').click();
    const dlg = await until(() => document.querySelector('.modal'));
    const label = [...dlg.querySelectorAll('label')].find((l) => l.textContent.startsWith('엔진 종류'));
    const info = { engineRow: txt(dlg.querySelector('.form-row')), options: label ? [...label.querySelector('select').options].map((o) => o.value + '=' + o.textContent) : null, hint: label ? label.querySelector('.hint').textContent : null };
    if (label) {
      const sel = label.querySelector('select');
      sel.value = value;
      sel.dispatchEvent(new Event('change'));
    }
    [...dlg.querySelectorAll('.modal-actions .btn')].find((b) => b.textContent.includes('저장')).click();
    await until(() => !document.querySelector('.modal'), 5000);
    await w(1500);
    info.toast = [...document.querySelectorAll('#toast-root > *')].map((t) => t.textContent).slice(-1)[0] || null;
    return info;
  };

  await until(() => document.querySelectorAll('.rec-list .rec').length > 0 && document.querySelectorAll('.status-chips .chip').length >= 2);
  out.before = state();
  out.dialog = await change(target);
  out.after = state();
  if (back === 'auto') {
    const d = await change('auto');
    out.backToast = d.toast;
    out.restored = state().chips;
  }
  return JSON.stringify(out, null, 1);
})();

// 화면 확인(가짜 Hugging Face 서버용): 추천 목록 → 설치 → 취소(받던 파일을 지운다) → 다시 설치 → 들어가기 → 대화 오류 안내 → 제거
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-install.js
// 실제 모델을 받지 않도록 mock-hf.js 에 붙은 앱(SLUAGENT_HF_BASE, 시험용 SLUAGENT_HOME)에서만 돌린다.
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
  const out = {};
  const btn = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.includes(text));
  const cards = () => [...document.querySelectorAll('.model-card .mc-name')].map((e) => e.title);
  const toasts = () => [...document.querySelectorAll('.toast')].map((t) => t.innerText);

  await until(() => document.querySelector('.status-chips .chip.status') && !/확인 중/.test(document.querySelector('.status-chips .chip.status').innerText));
  out.status = [...document.querySelectorAll('.status-chips .chip')].map((c) => c.innerText.trim());
  out.brand = document.querySelector('.brand-name')?.textContent;
  out.title = document.title;
  // PC 사양을 알기 전에는 가장 큰 양자화를 보여 준다: 알 때까지 기다려야 고른 줄의 이름이 바뀌지 않는다
  await until(() => document.querySelectorAll('.rec').length > 0 && document.querySelector('.rt-pc')?.textContent);
  const recs = [...document.querySelectorAll('.rec')];
  out.recCount = recs.length;
  out.recTags = [...new Set(recs.flatMap((r) => [...r.querySelectorAll('.rt-pc')].map((t) => t.textContent)))];
  out.installedBefore = cards();

  // 아직 설치하지 않은 첫 추천 항목
  const rec = recs.find((r) => btn(r, '설치'));
  const name = rec.querySelector('.rec-name').title.split(' — ')[0];
  out.target = name;
  btn(rec, '설치').click();
  // 진행률이 보이면 취소
  const prog = await until(() => {
    const t = [...document.querySelectorAll('.pull-text')].map((e) => e.textContent).find((x) => /\d+%/.test(x));
    return t || null;
  }, 15000, 50);
  out.progressText = prog;
  const cancel = await until(() => [...document.querySelectorAll('.pull button, .pull .icon-btn')].find((b) => /취소/.test(b.title + b.textContent)), 3000, 50);
  cancel?.click();
  await until(() => toasts().some((t) => /취소했습니다/.test(t)), 8000);
  out.afterCancel = { pullGone: !document.querySelector('.pull'), toasts: toasts().filter((t) => /취소/.test(t)) };

  // 다시 설치: 처음부터 끝까지
  await w(600);
  const rec2 = [...document.querySelectorAll('.rec')].find((r) => r.querySelector('.rec-name').title.startsWith(name));
  btn(rec2, '설치').click();
  const seen = new Set();
  await until(() => {
    for (const e of document.querySelectorAll('.pull-text')) seen.add(e.textContent.replace(/\d+(\.\d+)?/g, 'N'));
    return cards().includes(name) && !document.querySelector('.pull');
  }, 60000, 50);
  out.install = { done: cards().includes(name), phasesSeen: [...seen].slice(0, 8), toasts: toasts().filter((t) => /설치/.test(t)) };

  // 들어가기 → 가짜 파일이라 올리지 못한다는 안내가 나와야 한다
  const card = await until(() => [...document.querySelectorAll('.model-card')].find((c) => c.querySelector('.mc-name').title === name && c.querySelector('.btn.primary')), 10000);
  out.cardMeta = card?.querySelector('.mc-meta')?.textContent;
  card.querySelector('.btn.primary').click();
  await until(() => document.querySelector('.ws-model'));
  await w(800);
  out.workspace = { model: document.querySelector('.ws-model')?.textContent, meta: document.querySelector('.ws-meta')?.innerText.replace(/\n/g, ' | ') };
  btn(document, '새 대화').click();
  await w(800);
  const chat = document.querySelector('.chat:not([hidden])');
  const ta = chat.querySelector('.composer-input');
  ta.value = '안녕';
  ta.dispatchEvent(new Event('input'));
  chat.querySelector('.send').click();
  await w(300);
  await until(() => !chat.classList.contains('streaming'), 60000, 150);
  out.chatErrors = [...chat.querySelectorAll('.msg.error')].map((e) => e.innerText.slice(0, 160));

  // 홈으로 → 제거
  btn(document, '모델 목록').click();
  await until(() => document.querySelector('.model-card'));
  const card2 = [...document.querySelectorAll('.model-card')].find((c) => c.querySelector('.mc-name').title === name);
  [...card2.querySelectorAll('button')].find((b) => /제거/.test(b.title + b.textContent)).click();
  const dlg = await until(() => document.querySelector('.modal'));
  out.removeDialog = dlg.innerText.replace(/\n+/g, ' | ').slice(0, 200);
  btn(dlg.querySelector('.modal-actions'), '제거').click();
  await until(() => !cards().includes(name), 8000);
  out.afterRemove = { gone: !cards().includes(name), installed: cards() };
  return JSON.stringify(out, null, 1);
})();

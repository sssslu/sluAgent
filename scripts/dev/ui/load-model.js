// 화면을 거치지 않고 대화 한 번을 보내 모델을 올린다(종료·강제 종료 시험의 준비 단계).
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/load-model.js <모델 이름>
(async () => {
  const [model] = window.__args;
  const s = await window.api.sessions.create(model, {});
  const done = new Promise((resolve) => {
    const off = window.api.on('chat:done', (p) => {
      if (p.sessionId !== s.id) return;
      off();
      resolve(p);
    });
  });
  await window.api.chat.send({ sessionId: s.id, content: 'Say OK.' });
  const r = await done;
  await window.api.sessions.remove(s.id);
  return JSON.stringify({ answer: (r.message && r.message.content || '').trim().slice(0, 40), error: r.error || null, loadMs: r.stats && r.stats.loadMs });
})();

// 화면 확인(생각 예산): 생각하는 모델에 질문 → 진행 문구·생각·답·아래 줄 표시
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-think.js <모델 이름 일부> <질문>
// 짧은 컨텍스트로 빨리 보려면 새 프로필 + OLLAMA_CONTEXT_LENGTH=1024 로 앱을 띄운다(처음 한 번 엔진 기본값으로 들어간다).
// 2단계(바로 답하게 다시 보내기)를 보려면 SLUAGENT_THINK_BUDGET=100000(생각만 하다 끊김) 또는 96(DeepSeek R1 이 생각을 다시 연다).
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
  const [match, question] = window.__args;
  const btn = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.includes(text));
  if (document.querySelector('.ws-model')) {
    btn(document, '모델 목록')?.click();
    await w(700);
  }
  const card = await until(() => [...document.querySelectorAll('.model-card')].find((c) => c.querySelector('.mc-name').textContent.includes(match) && c.querySelector('.btn.primary')), 20000);
  if (!card) return JSON.stringify({ error: '모델 카드를 찾지 못했습니다: ' + match });
  card.querySelector('.btn.primary').click();
  await until(() => document.querySelector('.ws-model'));
  await w(900);
  localStorage.setItem('agentDefaults', JSON.stringify({ enabled: false, cwd: '', web: false }));
  btn(document, '새 대화').click();
  await w(900);
  const chat = document.querySelector('.chat:not([hidden])');
  const ta = chat.querySelector('.composer-input');
  ta.value = question;
  ta.dispatchEvent(new Event('input'));
  const t0 = Date.now();
  chat.querySelector('.send').click();
  await w(300);
  // 진행 문구가 언제 보였는지(생각이 이미 나온 뒤에도 보이는지)
  const seen = [];
  // 본문으로 보이던 글이 생각 칸으로 되돌아갔는가(본문 길이가 0 으로 돌아가고 생각 칸이 다시 펴짐)
  let maxLiveText = 0;
  let retract = null;
  await until(() => {
    const st = chat.querySelector('.live-status:not([hidden])');
    const s = st?.innerText.trim().replace(/\(\d+초\)/, '(N초)');
    const live = chat.querySelector('.msg.assistant.live');
    const key = s ? s + (live?.querySelector('details:not([hidden])') ? ' [생각 아래]' : '') : '';
    if (key && !seen.includes(key)) seen.push(key);
    if (live) {
      const len = (live.querySelector('.md')?.innerText || '').length;
      if (len === 0 && maxLiveText > 0 && !retract) retract = { bodyCharsBefore: maxLiveText, thinkOpen: !!live.querySelector('details')?.open, summary: live.querySelector('details summary')?.textContent };
      if (len > maxLiveText) maxLiveText = len;
      if (len === 0 && retract) maxLiveText = 0;
    }
    return !chat.classList.contains('streaming');
  }, 420000, 120);
  const last = [...chat.querySelectorAll('.msg.assistant:not(.step):not(.live)')].pop();
  const think = last?.querySelector('details .think-body')?.textContent || '';
  const answer = last?.querySelector('.md')?.innerText || '';
  return JSON.stringify(
    {
      wallSec: Math.round((Date.now() - t0) / 1000),
      statuses: seen,
      retractSeen: retract,
      thinkChars: think.length,
      thinkTail: think.slice(-160),
      answerChars: answer.length,
      answerHead: answer.replace(/\s+/g, ' ').slice(0, 260),
      answerHasThinkTag: /<\/?think>/.test(answer),
      foot: last?.querySelector('.msg-foot')?.innerText.replace(/\n/g, ' ') || null,
      errors: [...chat.querySelectorAll('.msg.error')].map((e) => e.innerText),
    },
    null,
    1
  );
})();

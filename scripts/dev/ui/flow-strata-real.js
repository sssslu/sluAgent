// 화면 확인: 진짜 Strata 엔진과 모델로 앱을 끝까지 써 본다(그래픽카드와 RAM 을 거의 다 쓴다 — 사용자에게 먼저 묻는다).
// 이어 묻기 → 그림(색 · 글자) → 이어 묻기 → 중지 → 에이전트 → 리소스 표시.
//   node scripts/dev/try-strata.js pull      먼저 받아 둔 것을 쓴다
//   UI_HOME="$LOCALAPPDATA/sluAgent-dev/strata/home" bash scripts/dev/launch-ui.sh <포트> fake strata-real
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-strata-real.js <파일이 든 작업 폴더>
//     작업 폴더의 memo.txt 에 "비밀 숫자는 4821" 이라고 적어 둔다
(async () => {
  const [cwd] = window.__args || [];
  const NAME = 'NemoChonk-Nano-95B-A7B';
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 20000, step = 50) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
      const v = await fn();
      if (v) return v;
      await w(step);
    }
    return null;
  };
  const ok = {};
  const out = {};
  const btn = (root, text) => root && [...root.querySelectorAll('button')].find((b) => b.textContent.includes(text));
  const plain = (e) => (e ? e.innerText.replace(/\s+/g, ' ').trim() : '');
  const chat = () => document.querySelector('.chat:not([hidden])');
  const card = await until(() => [...document.querySelectorAll('.model-card')].find((c) => c.querySelector('.mc-name').textContent.includes(NAME) && btn(c, '들어가기')));
  if (!card) return JSON.stringify({ error: '모델 카드가 없다', cards: [...document.querySelectorAll('.model-card')].map(plain) });
  btn(card, '들어가기').click();
  await until(() => document.querySelector('.ws-model'));
  btn(document, '새 대화').click();
  await until(chat);
  await w(300);

  const type = (text) => {
    const input = chat().querySelector('.composer-input');
    input.value = text;
    input.dispatchEvent(new Event('input'));
    chat().querySelector('.send.primary').click();
  };
  const busy = () => chat().classList.contains('streaming');
  // 묻고 답이 끝날 때까지 → { text: 답(오류가 났거나 시간 안에 못 끝냈으면 ''), s: 걸린 초, foot: 답 아래에 적힌 것 }
  const answers = () => [...chat().querySelectorAll('.msg.assistant:not(.live)')];
  const ask = async (text, ms = 90000) => {
    const [t0, seen, had] = [Date.now(), new Set(), answers().length];
    type(text);
    await w(100);
    await until(() => {
      const live = chat().querySelector('.msg.assistant.live');
      if (live) seen.add(plain(live).replace(/\d+/g, 'N').slice(0, 70));
      return !busy();
    }, ms);
    const last = !busy() && answers().length > had ? answers().at(-1) : null;
    const error = [...chat().querySelectorAll('.msg.error')].map(plain).join(' | ');
    const text2 = plain(last?.querySelector('.md'));
    const r = { q: text, text: text2.slice(0, 160), s: Math.round((Date.now() - t0) / 100) / 10, foot: plain(last).replace(text2, '').slice(-110), ...(error ? { error } : {}) };
    (out.turns = out.turns || []).push(r);
    out.said = [...new Set([...(out.said || []), ...[...seen].filter((t) => /중…|올리/.test(t))])].slice(0, 12);
    return r;
  };

  ok['첫 질문에 답한다'] = /서울/.test((await ask('한국의 수도는 어디야? 도시 이름만 답해.')).text);
  ok['이어서 묻는 말을 알아듣는다'] = /산/.test((await ask('그 도시에서 유명한 산 하나만 말해 줘.')).text);
  const third = await ask('그 산의 높이는 대략 몇 미터야? 짧게.');
  ok['세 번째도 답한다'] = /\d{3}/.test(third.text);
  const recall = await ask('내가 이 대화에서 맨 처음에 물어본 게 뭐였지? 한 문장으로.');
  ok['앞에서 한 말을 기억한다(지난 생각은 줄여 보낸다)'] = /수도/.test(recall.text);
  ok['이어 묻는 답은 빨리 시작한다'] = recall.s < 25;

  // 그림: 왼쪽 빨강 · 오른쪽 파랑, 가운데 아래에 글자. 앱이 보내는 가장 큰 크기로 줄어든다
  const canvas = Object.assign(document.createElement('canvas'), { width: 2400, height: 1800 });
  const g = canvas.getContext('2d');
  g.fillStyle = '#dc1e1e';
  g.fillRect(0, 0, 1200, 1800);
  g.fillStyle = '#1e3cdc';
  g.fillRect(1200, 0, 1200, 1800);
  g.fillStyle = '#fff';
  g.fillRect(700, 1300, 1000, 260);
  g.fillStyle = '#000';
  g.font = '110px sans-serif';
  g.fillText('사과 37개 주문', 790, 1465);
  const png = await new Promise((r) => canvas.toBlob(r, 'image/png'));
  const d = new DataTransfer();
  d.items.add(new File([png], 'order.png'));
  const picker = chat().querySelector('input[type=file]');
  picker.files = d.files;
  picker.dispatchEvent(new Event('change'));
  await until(() => chat().querySelector('.draft') && !chat().querySelector('.draft.busy'), 10000);
  const eyes = await ask('이 그림의 왼쪽과 오른쪽 바탕은 각각 무슨 색이야? 짧게.', 240000);
  ok['그림의 색을 맞힌다'] = /빨|붉|적색/.test(eyes.text) && /파|푸|청색/.test(eyes.text);
  const read = await ask('그림 안에 적힌 글자를 그대로 옮겨 적어 줘.', 240000);
  ok['그림 속 글자를 읽는다'] = /37/.test(read.text) && /사과/.test(read.text);
  out.picture = { first: eyes.s, again: read.s };
  ok['글만 물었던 앞의 말도 기억한다'] = /서울/.test((await ask('아까 말한 수도 이름만 다시 말해 줘.', 240000)).text);

  // 중지
  type('아주 긴 옛날이야기를 들려줘. 스무 문단으로.');
  await until(() => plain(chat().querySelector('.msg.assistant.live')).length > 200, 60000);
  const t0 = Date.now();
  btn(chat(), '중지').click();
  await until(() => !busy(), 10000);
  out.stopMs = Date.now() - t0;
  ok['바로 멈춘다'] = out.stopMs < 1500;
  ok['멈춘 뒤에도 답한다'] = /네/.test((await ask('됐어. "네"라고만 답해.', 240000)).text);

  out.loaded = await until(() => /Strata/.test(plain(document.querySelector('.mon-loaded'))) && plain(document.querySelector('.mon-loaded')), 8000);
  out.monitor = plain(document.querySelector('.monitor'))?.slice(0, 400);
  ok['리소스 표시에 나온다'] = !!out.loaded;

  // 에이전트: 도구로 파일을 찾아 읽는다(읽기만 하므로 허락을 묻지 않는다)
  if (cwd) {
    const full = (await window.api.models.list()).find((m) => m.name.includes(NAME)).name;
    const s = await window.api.sessions.create(full, { agent: { enabled: true, cwd } });
    btn(document, '모델 목록').click();
    const again = await until(() => [...document.querySelectorAll('.model-card')].find((c) => c.querySelector('.mc-name').textContent.includes(NAME) && btn(c, '들어가기')));
    btn(again, '들어가기').click();
    await until(chat);
    [...document.querySelectorAll('.session')][0]?.click();
    await w(500);
    out.agentSession = [s.id, plain(chat()).slice(0, 60)];
    const a = await ask('작업 폴더에 있는 메모 파일을 찾아 읽고, 비밀 숫자가 뭔지 알려 줘.', 120000);
    ok['에이전트가 파일을 찾아 읽는다'] = /4821/.test(a.text);
    out.tools = [...chat().querySelectorAll('.tool-head')].map((e) => plain(e).slice(0, 80));
  }
  return JSON.stringify({ pass: `${Object.values(ok).filter(Boolean).length}/${Object.keys(ok).length}`, ok, out }, null, 1);
})();

// 화면 확인(내장 엔진): 엔진 설치 → Ollama 모델 가져오기 → 작은 모델 설치 → 대화 → 웹 검색 도구 → 리소스 표시
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-builtin.js <설치할 hf 이름> <대화할 모델 이름 일부>
// 시험용 데이터 폴더(SLUAGENT_HOME)와 CPU 빌드(SLUAGENT_ENGINE_VARIANT=cpu)로 띄운 앱에서 돌린다. 큰 모델과는 대화하지 않는다.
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
  const [pullName, chatMatch] = window.__args;
  const out = {};
  const chip = () => document.querySelector('.status-chips .chip.status')?.innerText.trim();
  const btn = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.includes(text));
  const cards = () => [...document.querySelectorAll('.model-card .mc-name')].map((e) => e.textContent);

  // 1) 엔진 설치
  await until(() => chip() && !/확인 중/.test(chip()));
  out.engineBefore = chip();
  if (/설치 필요|실패/.test(chip())) {
    btn(document.querySelector('.banner'), '엔진 내려받기').click();
    const seen = new Set();
    await until(() => {
      const t = document.querySelector('.banner')?.innerText || '';
      const m = /(내려받는 중|받은 파일 확인 중|압축 푸는 중|실행 확인 중)/.exec(t);
      if (m) seen.add(m[1]);
      return /엔진 · llama\.cpp/.test(chip() || '');
    }, 180000, 100);
    out.enginePhasesSeen = [...seen];
  }
  out.engineAfter = chip();

  // 2) Ollama 모델 가져오기(제안 배너 → 창 → 가져오기)
  const hint = await until(() => [...document.querySelectorAll('.banner')].find((b) => /가져올 수 있습니다/.test(b.innerText)), 8000);
  out.importHint = hint ? hint.innerText.replace(/\n+/g, ' | ').slice(0, 160) : null;
  if (hint) {
    btn(hint, '가져오기').click();
    const dlg = await until(() => document.querySelector('.modal'));
    out.importRows = [...dlg.querySelectorAll('.import-row')].map((r) => r.innerText.replace(/\n+/g, ' · '));
    btn(dlg.querySelector('.modal-actions'), '가져오기').click();
    await until(() => cards().length >= 1 + out.importRows.length, 20000);
    out.afterImport = { cards: cards(), hintGone: ![...document.querySelectorAll('.banner')].some((b) => /가져올 수 있습니다/.test(b.innerText)) };
  }

  // 3) Hugging Face 이름으로 설치(같은 파일이 이미 있어 바로 연결된다)
  if (pullName && !cards().includes(pullName)) {
    const t0 = Date.now();
    await window.api.models.pull(pullName);
    await until(() => cards().includes(pullName), 60000);
    out.install = { name: pullName, installed: cards().includes(pullName), ms: Date.now() - t0 };
  }

  // 4) 들어가기 → 대화
  // 설치 진행 표시가 [들어가기] 버튼으로 바뀔 때까지 기다린다
  const card = await until(() => [...document.querySelectorAll('.model-card')].find((c) => c.querySelector('.mc-name').textContent.includes(chatMatch) && c.querySelector('.btn.primary')), 20000);
  out.cardMeta = card?.querySelector('.mc-meta')?.textContent || card?.innerText.split('\n')[1];
  card.querySelector('.btn.primary').click();
  await until(() => document.querySelector('.ws-model'));
  await w(900);
  out.workspace = { model: document.querySelector('.ws-model')?.textContent, meta: document.querySelector('.ws-meta')?.innerText.replace(/\n/g, ' | ') };
  localStorage.setItem('agentDefaults', JSON.stringify({ enabled: false, cwd: '', web: false }));
  btn(document, '새 대화').click();
  await w(900);
  const chat = document.querySelector('.chat:not([hidden])');
  const send = async (text, ms = 120000) => {
    const ta = chat.querySelector('.composer-input');
    ta.value = text;
    ta.dispatchEvent(new Event('input'));
    chat.querySelector('.send').click();
    await w(300);
    const statuses = new Set();
    await until(() => {
      const s = chat.querySelector('.live-status:not([hidden])')?.innerText.trim();
      if (s) statuses.add(s.replace(/\(\d+초\)/, '(N초)'));
      const aw = chat.querySelector('.tool-card.awaiting');
      if (aw) btn(aw, '허용')?.click();
      return !chat.classList.contains('streaming');
    }, ms, 150);
    const last = [...chat.querySelectorAll('.msg.assistant:not(.step):not(.live)')].pop();
    return {
      statuses: [...statuses],
      thinking: !!last?.querySelector('details'),
      answer: last ? (last.querySelector('.md')?.innerText || '').replace(/\s+/g, ' ').slice(0, 220) : null,
      foot: last ? last.querySelector('.msg-foot')?.innerText.replace(/\n/g, ' ') : null,
      cards: [...chat.querySelectorAll('.tool-card')].map((c) => c.querySelector('.tool-head').innerText.replace(/\n/g, ' | ').slice(0, 120)),
      errors: [...chat.querySelectorAll('.msg.error')].map((e) => e.innerText),
    };
  };
  out.chat1 = await send('17 + 25 는 얼마야? 숫자만 답해.');

  // 5) 웹 검색 도구(위키백과)
  chat.querySelector('.web-toggle').click();
  await w(600);
  out.webOn = chat.querySelector('.web-toggle').classList.contains('on');
  out.chat2 = await send('Use the web_search tool to look up "Python (programming language)" and tell me its latest stable release.', 180000);

  // 6) 리소스 사이드바의 로드된 모델
  const mon = await new Promise((resolve) => {
    const off = window.api.on('monitor:data', (d) => {
      off();
      resolve(d);
    });
    window.api.monitor.start();
    setTimeout(() => resolve(null), 6000);
  });
  out.monitor = mon ? { engine: { count: mon.engine.count, memMB: Math.round(mon.engine.mem / 1048576) }, loaded: mon.loaded.map((m) => ({ name: m.name, state: m.state, sizeMB: Math.round(m.size / 1048576), vramMB: Math.round(m.sizeVram / 1048576), ctx: m.contextLength, expiresAt: !!m.expiresAt, busy: m.busy })) } : null;
  out.loadedRowText = document.querySelector('.loaded .loaded-sub')?.innerText || null;
  return JSON.stringify(out, null, 1);
})();

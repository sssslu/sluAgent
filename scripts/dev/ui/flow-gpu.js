// 화면 확인(내장 엔진, 실제 모델을 GPU 에): 모델 들어가기 → 웹 검색을 켜고 질문 → 도구 카드·답·리소스 표시
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-gpu.js <모델 이름 일부> <질문> [web|plain]
// GPU 를 쓴다 — 사용자에게 먼저 묻고 돌린다. 모델은 이미 가져와 둔 것을 쓴다.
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
  const [match, question, mode = 'web'] = window.__args;
  const out = {};
  const chip = () => document.querySelector('.status-chips .chip.status')?.innerText.trim();
  const btn = (root, text) => [...root.querySelectorAll('button')].find((b) => b.textContent.includes(text));

  // 홈으로(이미 작업 화면이면 나간다)
  if (document.querySelector('.ws-model')) {
    btn(document, '모델 목록')?.click();
    await w(700);
  }
  await until(() => chip() && !/확인 중/.test(chip()));
  out.chip = chip();
  const card = await until(() => [...document.querySelectorAll('.model-card')].find((c) => c.querySelector('.mc-name').textContent.includes(match) && c.querySelector('.btn.primary')), 20000);
  if (!card) return JSON.stringify({ ...out, error: '모델 카드를 찾지 못했습니다: ' + match, cards: [...document.querySelectorAll('.model-card .mc-name')].map((e) => e.textContent) });
  card.querySelector('.btn.primary').click();
  await until(() => document.querySelector('.ws-model'));
  await w(900);
  out.workspace = { model: document.querySelector('.ws-model')?.textContent, meta: document.querySelector('.ws-meta')?.innerText.replace(/\n/g, ' | ') };
  localStorage.setItem('agentDefaults', JSON.stringify({ enabled: false, cwd: '', web: false }));
  btn(document, '새 대화').click();
  await w(900);
  const chat = document.querySelector('.chat:not([hidden])');
  const toggle = chat.querySelector('.web-toggle');
  out.webToggle = { disabled: !!toggle?.disabled || toggle?.classList.contains('unsupported'), title: toggle?.title || '' };
  if (mode === 'web' && toggle && !out.webToggle.disabled) {
    toggle.click();
    await w(600);
    out.webOn = toggle.classList.contains('on');
  }

  const ta = chat.querySelector('.composer-input');
  ta.value = question;
  ta.dispatchEvent(new Event('input'));
  const t0 = Date.now();
  chat.querySelector('.send').click();
  await w(300);
  const statuses = new Set();
  await until(() => {
    const s = chat.querySelector('.live-status:not([hidden])')?.innerText.trim();
    if (s) statuses.add(s.replace(/\(\d+초\)/, '(N초)'));
    const aw = chat.querySelector('.tool-card.awaiting');
    if (aw) btn(aw, '허용')?.click();
    return !chat.classList.contains('streaming');
  }, 300000, 150);
  const last = [...chat.querySelectorAll('.msg.assistant:not(.step):not(.live)')].pop();
  out.chat = {
    wallMs: Date.now() - t0,
    statuses: [...statuses],
    thinking: !!last?.querySelector('details'),
    answer: last ? (last.querySelector('.md')?.innerText || '').replace(/\s+/g, ' ').slice(0, 400) : null,
    foot: last ? last.querySelector('.msg-foot')?.innerText.replace(/\n/g, ' ') : null,
    cards: [...chat.querySelectorAll('.tool-card')].map((c) => c.querySelector('.tool-head').innerText.replace(/\n/g, ' | ').slice(0, 140)),
    errors: [...chat.querySelectorAll('.msg.error')].map((e) => e.innerText),
  };

  const mon = await new Promise((resolve) => {
    const off = window.api.on('monitor:data', (d) => {
      off();
      resolve(d);
    });
    window.api.monitor.start();
    setTimeout(() => resolve(null), 6000);
  });
  out.monitor = mon
    ? {
        engine: { count: mon.engine.count, memMB: Math.round(mon.engine.mem / 1048576) },
        gpuUsedMB: mon.gpu && mon.gpu.memUsedMB,
        loaded: mon.loaded.map((m) => ({ name: m.name, state: m.state, vramMB: Math.round(m.sizeVram / 1048576), hostMB: Math.round((m.sizeHost || 0) / 1048576), ctx: m.contextLength, layers: m.gpuLayers, partial: m.partial, expiresAt: !!m.expiresAt })),
      }
    : null;
  await w(1200);
  out.loadedRowText = document.querySelector('.loaded .loaded-sub')?.innerText || null;
  out.vramRows = [...document.querySelectorAll('.mon-row, .mon-rows > *')].map((e) => e.innerText.replace(/\n/g, ' ')).filter((t) => /CPU\/RAM|GPU 전체/.test(t));
  return JSON.stringify(out, null, 1);
})();

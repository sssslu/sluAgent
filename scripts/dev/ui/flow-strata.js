// 화면 확인: Strata 로 돌리는 큰 모델 — 순위표의 표시 → 설치 → 대화 → 리소스 표시 → 제거 → 다시 설치한 뒤의 옛 그림 대화.
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-strata.js nvidia | amd
// strata-mock.js 와 가짜 서버(fake-strata.js), SLUAGENT_FAKE_HW(16GB NVIDIA 또는 AMD)로 띄운 앱에서만 돌린다.
(async () => {
  const [mode = 'nvidia'] = window.__args || [];
  const NAME = 'NemoChonk-Nano-95B-A7B';
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 20000, step = 50) => {
    for (let t = 0; t < ms; t += step) {
      const v = fn();
      if (v) return v;
      await w(step);
    }
    return null;
  };
  const ok = {};
  const out = {};
  const btn = (root, text) => root && [...root.querySelectorAll('button')].find((b) => b.textContent.includes(text));
  const row = (name = NAME) => [...document.querySelectorAll('.rec')].find((r) => r.querySelector('.rec-name').textContent === name);
  const tags = (r) => [...r.querySelectorAll('.rt-pc')].map((t) => t.textContent).filter(Boolean);
  const open = (r) => (r.querySelector('.rt-detail') || r.querySelector('.rt-more').click(), r.querySelector('.rt-detail'));
  const toasts = () => [...document.querySelectorAll('.toast')].map((t) => t.innerText).join(' | ');
  const card = () => [...document.querySelectorAll('.model-card')].find((c) => c.querySelector('.mc-name').textContent.includes(NAME));

  await until(() => row() && tags(row()).length);
  const r = row();
  out.tags = tags(r);
  out.sub = r.querySelector('.rt-sub').textContent;
  out.meta = open(r).innerText.replace(/\s+/g, ' ');
  ok['순위표에 한 번만 실린다'] = document.querySelectorAll('.rec').length > 5 && [...document.querySelectorAll('.rec-name')].filter((e) => /nemochonk-nano-95b/i.test(e.textContent)).length === 1;
  if (mode === 'amd') {
    ok['NVIDIA 가 없는 PC: 못 돌린다고 적는다'] = out.tags.join() === '못 돌림' && /Strata/.test(out.sub) && /NVIDIA 필요/.test(out.meta);
    btn(r, '설치').click();
    await until(() => /NVIDIA/.test(toasts()), 3000);
    ok['설치를 눌러도 받지 않고 알려 준다'] = /Strata 엔진은 NVIDIA 그래픽카드/.test(toasts()) && !document.querySelector('.pull');
    return JSON.stringify({ pass: `${Object.values(ok).filter(Boolean).length}/${Object.keys(ok).length}`, ok, out }, null, 1);
  }
  ok['돌아간다는 표시와 압축 정도'] = out.tags.join() === '돌아감' && /Strata/.test(out.sub) && /많이 압축됨/.test(out.sub) && /원본의 96%/.test(out.meta) && /RAM/.test(out.meta);
  ok['16GB + 32GB 에는 가장 작은 파일'] = /IQ2_XXS/.test(out.meta) && /95\.2B/.test(out.meta);
  ok['사용 조건을 볼 수 있다'] = !!btn(r, '라이선스');
  // 필터: "돌아감"에는 남고, "VRAM 16GB 이하"(전부 올라가는 것)에는 빠진다
  const chip = (text) => [...document.querySelectorAll('[data-fkey]')].find((b) => b.textContent.trim().startsWith(text));
  if (!document.querySelector('.facets')) document.querySelector('.filter-toggle').click();
  await until(() => chip('돌아감'), 3000);
  chip('돌아감').click();
  await w(100);
  ok['필터: 돌아감'] = !!row();
  chip('돌아감').click();
  await w(100);
  chip('16GB 이하').click();
  await w(100);
  ok['필터: VRAM 에 전부 올라가는 것은 아니다'] = !row();
  chip('16GB 이하').click();
  await w(100);
  chip('32GB 이하').click();
  await w(100);
  ok['필터: 32GB 카드에는 전부 올라가는 파일이 있다'] = !!row() && tags(row())[0] === '잘 돌아감' && /IQ2_XXS/.test(row().innerText);
  chip('32GB 이하').click();
  await w(100);
  const find = document.querySelector('.rec-search input');
  find.value = 'strata';
  find.dispatchEvent(new Event('input', { bubbles: true }));
  await until(() => document.querySelectorAll('.rec').length === 1, 3000);
  ok['이름 찾기에 strata 라고 쳐도 나온다'] = document.querySelectorAll('.rec').length === 1 && !!row();
  find.value = '';
  find.dispatchEvent(new Event('input', { bubbles: true }));
  await until(() => document.querySelectorAll('.rec').length > 5, 3000);

  // 실패한 설치가 남긴 파일: 얼마나 남았는지 알리고 지울 수 있다(화면 쪽만 본다 — 디스크를 채울 수는 없다)
  const { store } = await import(new URL('js/app.js', location.href).href);
  const FULL = 'strata/' + NAME + ':IQ2_XXS';
  store.pullErrors.set(FULL, '디스크 공간이 부족합니다.');
  store.pullLeft.set(FULL, 28e9);
  store.emit('pulls');
  const failed = document.querySelector('.model-card.failed');
  out.failed = failed?.innerText.replace(/\s+/g, ' ');
  ok['설치가 실패하면 남은 파일의 크기를 알린다'] = /28\.0GB가 남아 있습니다/.test(out.failed || '');
  failed?.querySelector('[data-act=drop-left]')?.click();
  ok['지우기를 누르면 지우고 알림도 닫는다'] = !!(await until(() => !document.querySelector('.model-card.failed') && /받던 파일을 지웠습니다/.test(toasts()), 5000));

  btn(row(), '설치').click();
  const pct = await until(() => [...document.querySelectorAll('.pull-text')].map((e) => e.textContent).find((t) => /%/.test(t)), 10000, 30);
  ok['진행률이 보인다'] = !!pct;
  const seen = new Set();
  await until(() => {
    for (const e of document.querySelectorAll('.pull-text')) seen.add(e.textContent.replace(/[\d.]+/g, 'N'));
    return (card() && btn(card(), '들어가기')) || document.querySelector('.pull-failed');
  }, 40000);
  if (!card() || !btn(card(), '들어가기')) return JSON.stringify({ pass: '설치 실패', toasts: toasts(), ok, out }, null, 1);
  out.phases = [...seen];
  out.toasts = toasts();
  out.card = card() && card().innerText.replace(/\s+/g, ' ');
  ok['내 모델에 들어온다'] = /NemoChonk-Nano-95B-A7B · IQ2_XXS/.test(out.card || '') && /점/.test(out.card || '');
  ok['순위표의 그 줄이 [들어가기]로 바뀐다'] = !!btn(row().querySelector('.rec-actions'), '들어가기');
  out.top = [document.querySelector('.chip.status').innerText.trim(), document.querySelector('.banner')?.className, document.querySelector('.banner strong')?.innerText.trim()];
  ok['엔진이 없다고 겁주지 않는다(이 모델은 이미 쓸 수 있다)'] = out.top[0] === '엔진 · Strata' && /info/.test(out.top[1]) && /하나 더/.test(out.top[2]);
  btn(card(), '들어가기').click();
  await until(() => document.querySelector('.ws-model'));
  out.head = document.querySelector('.ws-title').innerText.replace(/\s+/g, ' ');
  ok['엔진 설치 필요라고 하지 않는다'] = !/엔진 설치 필요/.test(out.head); // 대화 엔진(llama.cpp)이 없어도 이 모델은 쓸 수 있다
  const chat = () => document.querySelector('.chat:not([hidden])');
  if (!chat()) btn(document, '새 대화').click();
  await until(chat);
  const said = new Set();
  const send = async (text) => {
    const input = chat().querySelector('.composer-input');
    input.value = text;
    input.dispatchEvent(new Event('input'));
    chat().querySelector('.send.primary').click();
    await w(100);
    await until(() => {
      const live = chat().querySelector('.msg.assistant.live');
      if (live) said.add(live.innerText.replace(/[\d.]+/g, 'N').replace(/\s+/g, ' ').slice(0, 90));
      return !chat().classList.contains('streaming');
    }, 20000);
    return [...chat().querySelectorAll('.msg.assistant:not(.live)')].map((m) => m.innerText).at(-1) || chat().querySelector('.msg.error')?.innerText || '';
  };
  const answer = await send('따라 해: 큰 모델입니다');
  out.said = [...said].slice(0, 6);
  out.answer = answer.replace(/\s+/g, ' ').slice(0, 200);
  ok['대화가 된다'] = answer.includes('큰 모델입니다');
  ok['올리는 동안 무엇을 하는지 보인다'] = [...said].some((t) => /큰 모델|올리|읽는 중/.test(t));
  const loaded = await until(() => /Strata/.test(document.querySelector('.mon-loaded')?.innerText || '') && document.querySelector('.mon-loaded').innerText.replace(/\s+/g, ' '), 8000);
  out.loaded = loaded;
  ok['리소스 표시에 CPU 로 돌린다고 하지 않는다'] = !!loaded && !/CPU로 실행/.test(loaded);

  // 그림을 붙인다: 처음에는 그림을 읽는 파일을 받아야 한다
  const canvas = Object.assign(document.createElement('canvas'), { width: 300, height: 200 });
  canvas.getContext('2d').fillRect(0, 0, 100, 100);
  const png = await new Promise((r) => canvas.toBlob(r, 'image/png'));
  const picker = chat().querySelector('input[type=file]');
  const d = new DataTransfer();
  d.items.add(new File([png], 'a.png'));
  picker.files = d.files;
  picker.dispatchEvent(new Event('change'));
  const strip = () => chat().querySelector('.composer')?.parentElement.innerText || '';
  const get = () => btn(chat(), '받기');
  await until(get, 8000);
  ok['그림을 붙이면 추가 파일을 받으라고 한다'] = !!get();
  get()?.click();
  await until(() => !get() && !/중…/.test(strip()), 20000); // 받는 중 · 확인하는 중 · 기다리는 중
  const withPicture = await send('이게 뭐야?');
  out.withPicture = [withPicture.replace(/\s+/g, ' ').slice(0, 120), strip().replace(/\s+/g, ' ').slice(0, 160), toasts()];
  ok['그림을 읽는 파일과 함께 답한다'] = /글 \d+자를 받았습니다/.test(withPicture);

  const remove = async () => {
    btn(document, '모델 목록').click();
    await until(() => card(), 10000);
    btn(card(), '제거').click();
    (await until(() => [...document.querySelectorAll('.modal button')].find((b) => b.textContent === '제거'), 5000)).click();
    return until(() => !card() && row() && !tags(row()).includes('설치됨'), 15000);
  };
  ok['제거하면 목록에서 사라진다'] = !!(await remove());

  // 다시 설치하고 옛 대화를 연다: 그림이 든 대화라 그 파일이 또 필요하다. 글만 보내도 받을 단추가 있어야 한다
  btn(row(), '설치').click();
  await until(() => card() && btn(card(), '들어가기'), 40000);
  btn(card(), '들어가기').click();
  await until(() => document.querySelector('.ws-model'));
  const olds = await window.api.sessions.list(FULL);
  out.reopened = [olds.map((s) => s.messageCount), chat()?.innerText.replace(/\s+/g, ' ').slice(0, 80), (await window.api.attach.visionInfo(FULL)).state];
  if (!chat() || !/이게 뭐야/.test(chat().innerText)) [...document.querySelectorAll('.session')].find((e) => /메시지 [4-9]/.test(e.innerText))?.click();
  await until(() => chat() && /이게 뭐야/.test(chat().innerText), 5000);
  out.old = (await send('이어서 말해 줘')).replace(/\s+/g, ' ').slice(0, 120);
  ok['옛 그림 대화에서 글만 보내도, 파일을 받을 단추가 나온다'] = !!(await until(get, 5000));
  const answers = () => chat().querySelectorAll('.msg.assistant:not(.live)').length;
  const had = answers();
  get()?.click();
  ok['받고 나면 이어서 답한다'] = !!(await until(() => answers() > had && !chat().classList.contains('streaming'), 20000));
  await remove();
  return JSON.stringify({ pass: `${Object.values(ok).filter(Boolean).length}/${Object.keys(ok).length}`, ok, out }, null, 1);
})();

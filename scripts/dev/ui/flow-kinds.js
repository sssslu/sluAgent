// 화면 확인(모델 표): 네 종류의 탭, 한 줄에 무엇이 보이는지, 펼치기, "내 PC에서 돌아가는 것만", 다른 종류의 이름 찾기, 내 모델의 점수순.
//   node scripts/dev/attach-mock.js
//   FAKE_CHAT=1 SLUAGENT_HF_BASE=http://127.0.0.1:11992 bash scripts/dev/launch-ui.sh <포트> fake <새 이름표>
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-kinds.js
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 15000, step = 60) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; ) {
      const v = await fn();
      if (v) return v;
      await w(step);
    }
    return null;
  };
  const out = {};
  const ok = (name, v, more) => (out[name] = v ? true : 'NG ' + (more === undefined ? '' : JSON.stringify(more)));
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const tab = async (id) => {
    $(`.kind-tabs [data-kind=${id}]`).click();
    await until(() => $(`.kind-tabs [data-kind=${id}]`)?.classList.contains('on') && $$('.rec').length > 3);
  };
  const type = async (text) => {
    const i = $('.rec-search-input');
    i.value = text;
    i.dispatchEvent(new Event('input', { bubbles: true }));
    await w(300);
  };
  const heads = () => $$('.rt-head span').map((e) => e.textContent).filter(Boolean).join();

  await until(() => $$('.rec').length > 5 && $('.rt-pc')?.textContent);
  ok('위쪽 탭', $$('.kind-tabs button').map((b) => b.textContent).join() === 'LLM · 대화,이미지 생성,영상 생성,소리', $$('.kind-tabs button').map((b) => b.textContent));
  ok('LLM: 칸은 다섯', heads() === '순위,모델,점수,내 PC에서,크기', heads());
  ok('줄마다 되풀이하는 꼬리표가 없다', !$('.rt .kind-badge') && $$('.rt .tag').every((t) => t.textContent === '미검열') && !$('.rt-detail'));
  ok('내 PC에서: 정해진 말만', $$('.rt-pc').every((e) => ['잘 돌아감', '돌아감', '느림', '매우 느림', '못 돌림'].includes(e.textContent) && e.title), [...new Set($$('.rt-pc').map((e) => e.textContent))]);
  ok('추정한 점수는 흐리게', $$('.rt-score.est').length > 0 && $$('.rt-score:not(.est)').length > 0);
  ok('그림을 그리지 못한다고 알리고 갈 곳을 보인다', /그림을 그리지는 못합니다/.test($('.kind-intro').textContent) && !!$('.kind-intro [data-go=image]'));

  // 펼치기: 줄 어디를 눌러도 되고, 다시 누르면 접힌다. 목록을 다시 그려도 펼친 채로 있다
  const first = () => $$('.rec')[0];
  $('.rt-name', first()).click();
  ok('줄을 누르면 설명이 펼쳐진다', /할 수 있는 것/.test($('.rt-detail', first())?.textContent || '') && /받을 파일/.test($('.rt-detail', first()).textContent) && $('.rt-more', first()).getAttribute('aria-expanded') === 'true');
  $('.filter-toggle').click();
  await w(100);
  ok('필터는 접혀 있다가 단추로 편다', !!$('.facets'));
  $('.filter-toggle').click();
  await type('a');
  await type('');
  ok('목록을 다시 그려도 펼친 채로 있다', !!$('.rt-detail', first()));
  $('.rt-more', first()).click();
  ok('다시 누르면 접힌다', !$('.rt-detail'));

  // 내 PC에서 돌아가는 것만
  const all = $$('.rec').length;
  const no = $$('.rt-pc.no').length;
  const ranks = () => $$('.rec-rank').map((e) => Number(e.textContent));
  $('.check-btn').click();
  await w(200);
  ok('"돌아가는 것만": 못 돌리는 것이 빠지고 순위 번호는 그대로', no > 0 && $$('.rec').length === all - no && !$('.rt-pc.no') && ranks().every((n, i, a) => !i || n > a[i - 1]) && ranks().at(-1) > $$('.rec').length, [all, no, $$('.rec').length]);
  ok('켜진 것이 보인다', $('.check-btn').getAttribute('aria-checked') === 'true' && !$('.facet-summary'));
  $('.check-btn').click();
  await w(200);
  ok('끄면 모두 돌아온다', $$('.rec').length === all);

  // 이미지 생성 모델을 LLM 순위에서 찾는다
  await type('qwen image');
  const go = $('[data-elsewhere=image]');
  ok('다른 종류에 있는 이름을 알려 준다', !!go && !$$('.rec').length, $('.rec-list').textContent.slice(0, 80));
  go?.click();
  await until(() => $('.media-home') && $$('.rec').length);
  ok('검색어를 가지고 넘어간다', $('.rec-search-input').value === 'qwen image' && $$('.rec').every((r) => /qwen image/i.test($('.rec-name', r).textContent)), $$('.rec-name').map((e) => e.textContent));
  await type('');
  ok('이미지: 칸은 다섯, 점수 없는 모델은 따로 묶는다', heads() === '순위,모델,평가 점수,내 PC에서,크기' && $$('.rt-group').length === 1 && $$('.rec-rank.none').length > 0, heads());
  await tab('video');
  ok('영상: 같은 표', heads() === '순위,모델,평가 점수,내 PC에서,크기', heads());
  await tab('audio');
  ok('소리: 하는 일별 묶음과 한국어 칸', heads() === '모델,한국어,내 PC에서,크기' && $$('.rt-group').length === 8, [heads(), $$('.rt-group').length]);
  await type('gemma');
  $('[data-elsewhere=chat]')?.click();
  await until(() => !$('.media-home') && $$('.rec').length);
  ok('반대로 LLM 도 찾아 준다', $('.rec-search-input').value === 'gemma' && $$('.rec').every((r) => /gemma/i.test($('.rec-name', r).title)), $('.rec-search-input').value);
  await type('');

  // 내 모델: 점수순
  const names = ['hf.co/mock/blind:Q4_K_M', 'hf.co/mock/sees:Q4_K_M'];
  for (const n of names) await window.api.models.pull(n);
  await until(() => $$('.model-card .btn.primary').length === 2);
  const list = await window.api.models.list();
  const score = (n) => list.find((m) => m.name === n)?.score;
  const shown = $$('.model-card .mc-name').map((e) => e.title);
  ok('내 모델에 점수가 있다', list.every((m) => m.score > 0) && $$('.mc-score').length === 2, list.map((m) => [m.name, m.score]));
  ok('내 모델은 점수순', shown.every((n, i) => !i || score(shown[i - 1]) >= score(n)), shown.map((n) => [n, score(n)]));

  $('.model-card .btn.primary').click();
  await until(() => $('.ws-model'));
  if (!$('.chat:not([hidden])')) $$('button').find((b) => b.textContent.includes('새 대화')).click();
  await until(() => $('.chat-empty'));
  ok('대화 화면에 LLM 이라고 적고, 그림은 어디서 그리는지 알린다', $('.ws-title .kind-badge').textContent === 'LLM' && /그림을 그리지는 못합니다/.test($('.chat-empty').textContent) && !!$('.chat-empty-note .link'));
  // 에이전트는 그래픽카드 메모리가 24GB 이상인 PC 에서만 보인다(다른 사양인 척하려면 SLUAGENT_FAKE_HW)
  const { store } = await import(new URL('js/app.js', location.href).href);
  const big = !!store.hw.accel && store.hw.accel.vramBytes >= 23 * 1024 ** 3;
  const seen = (s) => !!$(s) && !$(s).hidden;
  const caps = $$('.ws-title .cap').map((c) => c.textContent);
  ok(big ? '큰 PC: 에이전트 단추가 있다' : '작은 PC: 에이전트 단추가 없고 웹 검색만 있다', seen('.chat .agent-toggle') === big && seen('.chat .web-toggle') && $('.agent-hint').textContent === '' && caps.includes(big ? '에이전트 · 웹 검색' : '웹 검색'), [big, seen('.chat .agent-toggle'), caps]);
  $('.chat-empty-note .link').click();
  ok('누르면 이미지 생성으로 간다', !!(await until(() => $('.media-home'), 4000)));
  const bad = Object.entries(out).filter(([, v]) => v !== true);
  return JSON.stringify({ pass: `${Object.keys(out).length - bad.length}/${Object.keys(out).length}`, bad: Object.fromEntries(bad) }, null, 1);
})();

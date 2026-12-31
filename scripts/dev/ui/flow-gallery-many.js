// 화면 확인(갤러리에서 많은 것을 한꺼번에): 하는 동안 단추가 막히고 그렇게 적힌다 · 끝나면 풀린다.
//   node scripts/dev/media-mock.js --slow 10
//   node scripts/dev/seed-gallery.js <폴더> 400
//   UI_HOME=<폴더> bash scripts/dev/launch-ui.sh <포트> fake <새 이름표>
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-gallery-many.js
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms = 20000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await w(5)) {
      const v = await fn();
      if (v) return v;
    }
    return null;
  };
  const out = {};
  const ok = (name, v, more) => (out[name] = v ? true : 'NG ' + (more === undefined ? '' : JSON.stringify(more)));
  const $ = (s) => document.querySelector(s);
  const act = (n) => $(`[data-act="${n}"]`);
  const chip = (v) => $(`.gal-tabs [data-view=${v}]`);
  const ids = (view) => window.api.media.outputIds('image', { view });

  await until(() => $('.home'));
  $('.kind-tabs [data-kind=image]').click();
  const M = window.api.media;
  await until(async () => (await M.catalog()).data.items.some((i) => i.id === 'sd15' && i.variants.length));
  await M.install('sd15', 'Q4_0');
  (await until(() => act('open'), 60000)).click();
  await until(() => $('.gal') && act('pick-all') && !act('pick-all').disabled);
  const all = (await ids('all')).length;
  ok('백 장이 넘는다', all >= 100, all);

  // back: 고르지 않고 알림의 [되돌리기]로 한다
  const run = async (name, said, back) => {
    if (back) (await until(() => $('.toast-act'))).click();
    else {
      act('pick-all').click();
      await until(() => act(name));
      act(name).click();
    }
    const busy = await until(() => $('.gal-count') && $('.gal-count').textContent === `${all}장 ${said}…` && (back || act(name).disabled) && act('pick-all').disabled, 3000);
    const done = await until(() => $('.gal-bar').hidden && act('pick-all') && !$('.gal').textContent.includes(said), 60000);
    ok(`${name}${back ? '(되돌리기)' : ''}: 하는 동안 막고 "${said}"`, busy && done, [!!busy, !!done]);
  };
  await run('trash', '옮기는 중');
  ok('모두 휴지통으로 갔다', (await ids('trash')).length === all);
  await run('undo', '되살리는 중', true);
  ok('되돌리기로 다 돌아왔다', (await ids('all')).length === all);
  await until(() => !act('pick-all').disabled);
  await run('trash', '옮기는 중');
  chip('trash').click();
  await until(() => chip('trash').classList.contains('on') && act('empty-trash') && !act('pick-all').disabled);
  await run('restore', '되살리는 중');
  ok('다 되살아났다', (await ids('all')).length === all);

  const bad = Object.entries(out).filter(([, v]) => v !== true);
  return JSON.stringify({ pass: `${Object.keys(out).length - bad.length}/${Object.keys(out).length}`, bad: Object.fromEntries(bad) }, null, 1);
})();

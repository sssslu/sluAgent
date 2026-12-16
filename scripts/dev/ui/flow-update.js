// 화면 확인(앱 자동 업데이트): 켜면 저절로 확인 → 받는 중 알림 → 준비됨(설치 예약) → [나중에] → 앱 설정의 업데이트 항목 → [다시 시작해 설치].
//   node scripts/dev/cdp.js <port> evalfile scripts/dev/ui/flow-update.js
// 준비: node scripts/dev/update-mock.js --slow 400  (새 버전 9.9.9 를 알려 주는 가짜 릴리스 서버)
//       SLUAGENT_UPDATE_API=http://127.0.0.1:11993/latest SLUAGENT_UPDATE_FORCE=1 SLUAGENT_UPDATE_DRYRUN=1 bash scripts/dev/launch-ui.sh <port> fake <새 이름표>
// 앱을 켠 직후에 돌린다(받는 중인 모습을 보려면). 설치 프로그램은 실제로 띄우지 않는다(DRYRUN) — 앱도 꺼지지 않는다.
(async () => {
  const w = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = {};
  const fails = [];
  const check = (name, ok, detail) => {
    out[name] = ok ? true : { fail: detail === undefined ? true : detail };
    if (!ok) fails.push(name);
  };
  const until = async (fn, ms = 15000, step = 50) => {
    const t0 = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() - t0 > ms) return null;
      await w(step);
    }
  };
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const text = (el) => (el ? el.innerText.replace(/\s*\n+\s*/g, ' | ') : '');
  const bar = () => $('#update-bar');
  const barBtn = (label) => $$('#update-bar .btn').find((b) => b.textContent.includes(label));
  const state = () => window.api.update.state();

  // ---------- 켜면 저절로 확인하고 받는다 ----------
  const first = await state();
  check('지금 버전을 알고, 자동 업데이트가 켜져 있다', /^\d+\.\d+\.\d+$/.test(first.current) && first.auto === true && first.supported === true, first);
  const seenDl = await until(() => bar() && !bar().hidden && /받는 중… \d+%/.test(text(bar())) && text(bar()), 20000);
  check('받는 중: 맨 위 알림에 버전과 진행률이 나온다', !!seenDl && /새 버전 9\.9\.9 받는 중/.test(seenDl), seenDl || text(bar()));
  if (seenDl) {
    check('받는 중: 진행 막대가 있고, 화면이 알림만큼 아래로 내려간다', !!$('.upd-meter span') && document.body.classList.contains('has-update') && Math.round($('#app').getBoundingClientRect().top) === 38, $('#app').getBoundingClientRect().top);
    const view = $('.home') || $('.studio') || $('.workspace');
    check('화면이 창 밖으로 밀려나지 않는다', !!view && Math.round(view.getBoundingClientRect().bottom) === window.innerHeight, view && [view.getBoundingClientRect().bottom, window.innerHeight]);
  }
  // ---------- 다 받으면: 잠깐 뒤 설치를 예약한다 ----------
  const ready = await until(async () => (await state()).state === 'ready' && (await state()), 60000);
  check('다 받으면 준비됨 · 설치가 예약된다', !!ready && ready.installAt > Date.now() && ready.latest === '9.9.9' && ready.percent === 100, ready);
  await until(() => /초 뒤에 앱을 껐다가/.test(text(bar())), 3000);
  const t1 = text($('.upd-text'));
  check('알림: 몇 초 뒤 다시 켠다고 알리고 [지금 설치] · [나중에] 가 있다', /새 버전 9\.9\.9 준비됨 — \d+초 뒤에 앱을 껐다가 새 버전으로 다시 켭니다/.test(t1) && !!barBtn('지금 설치') && !!barBtn('나중에'), text(bar()));
  const n1 = Number((/(\d+)초 뒤/.exec(t1) || [])[1]);
  await w(2300);
  const n2 = Number((/(\d+)초 뒤/.exec(text($('.upd-text'))) || [])[1]);
  check('남은 시간이 줄어든다', n1 > 0 && n2 > 0 && n2 < n1, [n1, n2]);
  // ---------- 나중에 ----------
  barBtn('나중에').click();
  await until(() => /받아 두었습니다/.test(text(bar())), 3000);
  const later = await state();
  check('[나중에]: 예약을 지우고 [다시 시작해 설치] 로 바뀐다', later.state === 'ready' && later.installAt === 0 && !!barBtn('다시 시작해 설치') && !!barBtn('닫기'), [later.state, later.installAt, text(bar())]);
  await w(1200);
  check('예약이 지워진 뒤에는 저절로 설치하지 않는다', (await state()).state === 'ready');
  barBtn('닫기').click();
  await w(200);
  check('[닫기]: 알림을 접고 화면이 제자리로 온다', bar().hidden === true && !document.body.classList.contains('has-update') && Math.round($('#app').getBoundingClientRect().top) === 0);

  // ---------- 앱 설정 ----------
  if ($('.studio')) {
    $('[data-act=back]').click();
    await w(300);
  }
  const gear = $$('button').find((b) => /앱 설정/.test(b.title || b.getAttribute('aria-label') || b.textContent));
  check('앱 설정 단추가 있다', !!gear);
  gear.click();
  const sec = await until(() => $('#modal-root [data-sec=app-update]'), 8000);
  const modalText = () => text($('#modal-root .modal'));
  check('앱 설정: 지금 버전 · 자동 업데이트(켜짐) · 받아 둔 새 버전을 알린다', !!sec && new RegExp('sluAgent ' + first.current.replace(/\./g, '\\.')).test(text(sec)) && $('#modal-root [data-f=autoUpdate]').checked === true && /새 버전 9\.9\.9 을 받아 두었습니다/.test(text($('#modal-root [data-upd-note]'))), modalText().slice(0, 300));
  check('앱 설정: 어디서 받는지 · 언제 저절로 끄지 않는지 적혀 있다', /GitHub 릴리스에서 받습니다/.test(modalText()) && /저절로 끄지 않고/.test(modalText()));
  const goBtn = $('#modal-root [data-act=update-go]');
  check('앱 설정: [다시 시작해 설치] 단추', !!goBtn && goBtn.hidden === false && /다시 시작해 설치/.test(goBtn.textContent), goBtn && goBtn.textContent);
  // 자동 업데이트 끄기 · 켜기
  const box = $('#modal-root [data-f=autoUpdate]');
  box.click();
  await until(async () => (await state()).auto === false, 3000);
  check('자동 업데이트 끄기가 바로 저장된다', (await state()).auto === false);
  box.click();
  await until(async () => (await state()).auto === true, 3000);
  check('다시 켜기', (await state()).auto === true);
  // 지금 확인: 받아 둔 파일을 그대로 쓴다
  $('#modal-root [data-act=update-check]').click();
  await until(async () => (await state()).state !== 'checking' && (await state()).checkedAt > later.checkedAt, 8000);
  const again = await state();
  check('[지금 확인]: 다시 받지 않고 준비됨 그대로, 저절로 설치하지 않는다', again.state === 'ready' && again.installAt === 0, [again.state, again.installAt]);
  await until(() => !bar().hidden || true, 500);
  // 설치(시험 모드: 설치 프로그램을 띄우지 않고 앱도 끄지 않는다)
  goBtn.click();
  await until(async () => (await state()).state === 'installing', 8000);
  const inst = await state();
  check('[다시 시작해 설치]: 설치를 시작한다', inst.state === 'installing', inst.state);
  await until(() => /설치를 시작합니다/.test(text($('#modal-root [data-upd-note]'))), 3000);
  check('설정 창과 맨 위 알림이 함께 바뀐다', /설치를 시작합니다/.test(text($('#modal-root [data-upd-note]'))) && !bar().hidden && /설치를 시작합니다\. 앱이 곧 꺼졌다가 다시 켜집니다/.test(text(bar())) && $$('#update-bar .btn').length === 0, [text($('#modal-root [data-upd-note]')), text(bar())]);
  check('설치 중에는 [지금 확인] 을 누를 수 없다', $('#modal-root [data-act=update-check]').disabled === true);
  $$('#modal-root .modal-actions .btn').find((b) => /닫기/.test(b.textContent)).click();
  await w(300);
  check('엉뚱한 글자가 없다', !/\bnull\b|undefined|NaN/.test(text(bar())), text(bar()));

  out.fails = fails;
  out.summary = `${Object.keys(out).length - 1 - fails.length}/${Object.keys(out).length - 1} 통과`;
  return JSON.stringify(out, null, 1);
})();

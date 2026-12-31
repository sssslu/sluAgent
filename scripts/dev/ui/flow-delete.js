// 화면 확인(대화 지우기): 쓰레기통을 누르면 그 대화가 화면에서 사라진다. 디스크에 남은 것은 끝난 뒤 leftovers.js 로 찾는다.
//   node scripts/dev/attach-mock.js
//   FAKE_CHAT=1 SLUAGENT_HF_BASE=http://127.0.0.1:11992 bash scripts/dev/launch-ui.sh <포트> fake <새 이름표>
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-delete.js
//   (창을 닫고) node scripts/dev/leftovers.js <프로필 폴더> <데이터 폴더>
// 지울 대화에 적는 글에는 모두 ZAP 이, 남길 대화에는 KEEP 이 들어 있다.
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
  const btn = (text, root = document) => $$('button', root).find((b) => b.textContent.includes(text));
  const A = 'hf.co/mock/blind:Q4_K_M';

  await until(() => $('.home'));
  await window.api.models.pull(A);
  await until(async () => (await window.api.models.list()).length === 1);
  localStorage.setItem('agentDefaults', '{}');
  const enter = async () => {
    const card = await until(() => $$('.model-card').find((c) => $('.btn.primary', c)));
    $('.btn.primary', card).click();
    await until(() => $('.ws-model'));
    await w(400);
  };
  await enter();
  const chat = () => $('.chat:not([hidden])');
  const input = () => $('.composer-input', chat());
  const type = (text) => {
    input().value = text;
    input().dispatchEvent(new Event('input'));
  };
  const send = async (text) => {
    type(text);
    $('.send.primary', chat()).click();
    await w(150);
    await until(() => chat() && !chat().classList.contains('streaming'));
    await w(120);
  };
  const attach = (name, text) => {
    const d = new DataTransfer();
    d.items.add(new File([text], name));
    const p = $('input[type=file]', chat());
    p.files = d.files;
    p.dispatchEvent(new Event('change'));
    return until(() => $('.draft', chat()) && !$('.draft.busy', chat()));
  };
  const fresh = async () => {
    const before = chat();
    btn('새 대화').click();
    await until(() => chat() && chat() !== before);
    await w(200);
  };
  const row = (text) => $$('.session').find((r) => r.textContent.includes(text));
  // 쓰레기통 → 확인
  const trash = async (text) => {
    $('.icon-btn.danger-text', row(text)).click();
    (await until(() => $$('.overlay button').find((b) => b.textContent === '삭제'))).click();
    await until(() => !$('.overlay') && !row(text));
    await w(400);
  };

  if (!chat()) await fresh();
  // 남길 대화
  await attach('KEEP-file.txt', 'KEEP attached text');
  await send('KEEP this talk');

  // 1. 보통 대화: 붙인 파일, 여러 번 주고받기, 보내지 않고 적어 둔 글
  await fresh();
  await attach('ZAP-secret.txt', 'ZAP attached text');
  await send('ZAP first question');
  await send('ZAP second question');
  type('ZAP not sent yet');
  btn('모델 목록').click(); // 나갔다 들어오면 적어 둔 글이 남는다
  await until(() => $('.home'));
  await enter();
  await until(() => row('ZAP first'));
  row('ZAP first').click();
  await until(() => chat() && input().value === 'ZAP not sent yet', 4000);
  ok('적어 둔 글이 남아 있다(지우기 전)', input()?.value === 'ZAP not sent yet', input()?.value);
  await trash('ZAP first');
  ok('목록과 탭에서 사라진다', !document.body.textContent.includes('ZAP') && !$$('.composer-input').some((e) => /ZAP/.test(e.value)), document.body.textContent.match(/.{20}ZAP.{20}/)?.[0]);

  // 2. 답하는 중에 지우기: 뒤늦은 저장이 되살리지 않는다
  await fresh();
  type('ZAP while answering ' + 'long '.repeat(400));
  $('.send.primary', chat()).click();
  await until(() => row('ZAP while') && chat().classList.contains('streaming'), 5000, 20);
  await trash('ZAP while');
  await w(1500);
  ok('답하는 중에 지워도 되살아나지 않는다', !row('ZAP while') && !(await window.api.sessions.list()).some((s) => /ZAP/.test(s.title)));

  const left = await window.api.sessions.list();
  ok('다른 대화는 그대로다', left.length >= 1 && !!row('KEEP this') && left.some((s) => /KEEP/.test(s.title)), left.map((s) => s.title));
  ok('화면 저장소에도 없다', !JSON.stringify({ ...localStorage }).includes('ZAP'), Object.keys(localStorage).filter((k) => localStorage[k].includes('ZAP')));
  const bad = Object.entries(out).filter(([, v]) => v !== true);
  return JSON.stringify({ pass: `${Object.keys(out).length - bad.length}/${Object.keys(out).length}`, bad: Object.fromEntries(bad) }, null, 1);
})();

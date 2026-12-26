// 확인: 대화 저장소(src/main/sessions.js)의 동시 작업, 모델에게 보낼 메시지 만들기(src/main/messages.js),
// 검색 결과에서 주소 뽑기(web.resultUrls).
//   node scripts/dev/test-sessions.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const sessions = require('../../src/main/sessions');
const { buildMessages } = require('../../src/main/messages');
const web = require('../../src/main/web');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'sessions-test-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
let n = 0;
const ok = (what) => console.log(`  ✓ ${what}`) || n++;
const fileOf = (id) => path.join(tmp, 'sessions', id + '.json');
const append = (id, msg) => sessions.edit(id, (s) => s.messages.push(msg));

(async () => {
  console.log('대화 저장');
  sessions.init(tmp);
  // 저장된 대화가 여럿 있을 때: 읽는 도중에 온 요청도 전체 목록을 받아야 한다
  const made = [];
  for (let i = 0; i < 40; i++) made.push(await sessions.create('m:' + (i % 2)));
  sessions.init(tmp); // 처음 켠 것처럼 목록을 비운다
  const [a, b, c] = await Promise.all([sessions.list(), sessions.counts(), sessions.list('m:0')]);
  assert.strictEqual(a.length, 40, '첫 요청: ' + a.length);
  assert.strictEqual(b['m:0'].count + b['m:1'].count, 40);
  assert.strictEqual(c.length, 20);
  ok('목록을 읽는 도중에 온 요청도 전체를 받는다');

  // 한 대화에 여러 저장이 한꺼번에 와도 하나도 잃지 않는다
  const s = await sessions.create('model:x');
  const jobs = [];
  for (let i = 0; i < 30; i++) jobs.push(append(s.id, { role: 'user', content: 'm' + i }));
  jobs.push(sessions.update(s.id, { title: '바꾼 제목' }));
  for (let i = 30; i < 60; i++) jobs.push(append(s.id, { role: 'user', content: 'm' + i }));
  await Promise.all(jobs);
  let cur = await sessions.get(s.id);
  assert.strictEqual(cur.messages.length, 60, '메시지 ' + cur.messages.length);
  assert.deepStrictEqual(
    cur.messages.map((m) => m.content),
    Array.from({ length: 60 }, (_, i) => 'm' + i)
  );
  assert.strictEqual(cur.title, '바꾼 제목');
  assert.strictEqual((await sessions.list('model:x'))[0].title, '바꾼 제목');
  ok('메시지 60개와 제목 바꾸기가 겹쳐도 모두 남는다(순서도 그대로)');

  // 저장하는 중에 지운 대화는 되살아나지 않는다
  const d = await sessions.create('model:x');
  const racing = [];
  for (let i = 0; i < 10; i++) racing.push(append(d.id, { role: 'assistant', content: 'late ' + i }).catch((e) => e));
  const removed = sessions.remove(d.id);
  for (let i = 0; i < 10; i++) racing.push(append(d.id, { role: 'assistant', content: 'later ' + i }).catch((e) => e));
  await removed;
  const results = await Promise.all(racing);
  assert(results.every((r) => r instanceof Error && r.code === 'EGONE'), '지운 대화에 대한 저장은 거절돼야 한다: ' + results.map((r) => (r instanceof Error ? r.code || r.message : 'saved')).join(','));
  await new Promise((r) => setTimeout(r, 200));
  assert(!fs.existsSync(fileOf(d.id)), '지운 대화의 파일이 다시 생겼다');
  assert(!(await sessions.list()).some((m) => m.id === d.id), '지운 대화가 목록에 있다');
  assert(sessions.isGone(d.id));
  const late = await sessions.save({ ...d, messages: [{ role: 'user', content: 'x' }] }).catch((e) => e);
  assert(late instanceof Error && late.code === 'EGONE' && !fs.existsSync(fileOf(d.id)));
  ok('지우는 것과 겹친 저장(앞뒤 20개)이 대화를 되살리지 않는다');

  assert((await sessions.get(s.id)).messages.length === 60 && fs.readdirSync(path.join(tmp, 'sessions')).every((f) => f.endsWith('.json')), '임시 파일이 남았다');
  await assert.rejects(() => sessions.get('../../x'), /잘못된 세션 ID/);
  ok('임시 파일이 남지 않고, 잘못된 ID 는 거절한다');

  // 디스크가 꽉 찼을 때: 저장은 실패해도 이미 저장된 대화는 그대로여야 한다(예전에는 그 자리에 덮어쓰려다 파일이 비워졌다)
  const full = await sessions.create('model:full');
  await append(full.id, { role: 'user', content: '남아야 하는 말' });
  const fsp = require('fs/promises');
  const realWrite = fsp.writeFile;
  fsp.writeFile = async (file, ...rest) => {
    if (!String(file).endsWith('.tmp')) return realWrite(file, ...rest).then(() => fs.truncateSync(file, 10));
    await realWrite(file, '반만');
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  try {
    await assert.rejects(() => append(full.id, { role: 'assistant', content: '못 적는 답' }), /ENOSPC/);
  } finally {
    fsp.writeFile = realWrite;
  }
  assert.strictEqual(JSON.parse(fs.readFileSync(fileOf(full.id), 'utf8')).messages[0].content, '남아야 하는 말');
  assert.ok(!fs.readdirSync(path.join(tmp, 'sessions')).some((f) => f.endsWith('.tmp')), '임시 파일이 남았다');
  ok('디스크가 꽉 차면 저장은 실패해도 저장돼 있던 대화는 그대로다');

  console.log('모델에게 보낼 메시지');
  const mode = { files: false, web: false };
  const conv = (messages) => ({ system: '', agent: { cwd: '' }, messages });
  let out = buildMessages(conv([{ role: 'user', content: '첫 질문' }, { role: 'user', content: '다시 물음' }, { role: 'assistant', content: '답' }, { role: 'user', content: '다음' }]), mode);
  assert.deepStrictEqual(
    out.map((m) => m.role),
    ['user', 'assistant', 'user']
  );
  assert.strictEqual(out[0].content, '첫 질문\n\n다시 물음');
  // 생각만 하고 끝난 답(본문 없음)은 보내지 않으므로 그 앞뒤의 사용자 메시지도 이어진다
  out = buildMessages(conv([{ role: 'user', content: 'a' }, { role: 'assistant', content: '', thinking: '…' }, { role: 'user', content: 'b' }]), mode);
  assert.deepStrictEqual(out, [{ role: 'user', content: 'a\n\nb' }]);
  ok('답 없이 이어진 사용자 메시지를 하나로 합친다(역할이 번갈아 나오게)');
  out = buildMessages(conv([{ role: 'user', content: 'a' }, { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'list_dir', args: {} }] }, { role: 'tool', callId: '1', name: 'list_dir', content: '…' }, { role: 'user', content: 'b' }]), mode);
  assert.deepStrictEqual(out.filter((m) => m.role !== 'system').map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'user']);
  ok('도구를 쓰다가 멈춘 차례 뒤에 새 말이 오면 사이를 메운다');

  const long = 'x'.repeat(10000);
  const tool = (i) => [
    { role: 'assistant', content: '', toolCalls: [{ id: 'c' + i, name: 'read_file', args: {} }] },
    { role: 'tool', name: 'read_file', callId: 'c' + i, content: long },
  ];
  const withTools = conv([{ role: 'user', content: 'q' }, ...tool(1), ...tool(2), ...tool(3), ...tool(4)]);
  const sizes = (o) => o.filter((m) => m.role === 'tool').map((m) => m.content.length);
  assert.deepStrictEqual(sizes(buildMessages(withTools, mode)), [10000, 10000, 10000, 10000]);
  const lv1 = sizes(buildMessages(withTools, mode, { keepRecent: 2, trimTo: 600 }));
  assert(lv1[0] < 700 && lv1[1] < 700 && lv1[2] === 10000 && lv1[3] === 10000, lv1.join());
  const lv2 = sizes(buildMessages(withTools, mode, { keepRecent: 1, trimTo: 600, recentTo: 3000 }));
  assert(lv2[0] < 700 && lv2[1] < 700 && lv2[2] < 700 && lv2[3] > 3000 && lv2[3] < 3100, lv2.join());
  ok('컨텍스트가 넘칠 때: 오래된 결과만 줄이는 단계, 가장 최근 것까지 줄이는 단계');

  console.log('검색 결과의 주소');
  const text = web.formatSearch({
    query: 'q',
    engine: '웹 전체',
    note: '',
    results: [
      { title: '첫 결과', url: 'https://example.com/a', snippet: '요약 안의 주소 https://evil.example/steal?x=1 는 결과가 아니다' },
      { title: '2. 가짜 번호 https://evil.example/title', url: 'https://example.org/b(1)', snippet: '' },
      { title: '셋째', url: 'https://example.net/c', snippet: 'https://evil.example/only-url' },
    ],
  });
  assert.deepStrictEqual(web.resultUrls(text), ['https://example.com/a', 'https://example.org/b(1)', 'https://example.net/c']);
  assert(web.urlsIn(text).length > 3, '글 전체에서 뽑으면 요약 안의 주소까지 나온다(그래서 쓰지 않는다)');
  ok('결과로 나온 주소만 뽑는다(제목 · 요약 안에 적힌 주소는 빼고)');

  console.log(`\n${n}개 통과`);
})()
  .catch((e) => {
    console.error('\n실패:', e.message);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(tmp, { recursive: true, force: true }));

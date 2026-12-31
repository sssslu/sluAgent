// 확인: 대화 저장소(src/main/sessions.js)의 동시 작업, 모델에게 보낼 메시지 만들기(src/main/messages.js),
// 검색 결과에서 주소 뽑기(web.resultUrls).
//   node scripts/dev/test-sessions.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'sessions-test-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
const sessions = require('../../src/main/sessions');
const { buildMessages } = require('../../src/main/messages');
const web = require('../../src/main/web');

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

  // 저장하는 중에 읽으면 저장이 끝난 것을 받는다(Windows 에서는 읽는 중인 파일을 바꿔치기하지 못해 저장이 어긋나기도 했다)
  const slow = await sessions.create('model:slow');
  fsp.writeFile = async (...args) => {
    await new Promise((r) => setTimeout(r, 300));
    return realWrite(...args);
  };
  try {
    const saving = append(slow.id, { role: 'user', content: '방금 한 말' });
    assert.deepStrictEqual((await sessions.get(slow.id)).messages.map((m) => m.content), ['방금 한 말']);
    await saving;
  } finally {
    fsp.writeFile = realWrite;
  }
  ok('저장하는 중에 읽으면 저장이 끝나기를 기다린다');

  // 같은 파일에 거의 동시에 여러 번 쓰기(모델 기록에 두 가지를 함께 적을 때 등): 섞이지 않고, 마지막에 부른 것이 남는다
  const { writeFileAtomic } = require('../../src/main/atomic');
  const shared = path.join(tmp, 'shared.json');
  for (let n = 0; n < 40; n++) {
    const texts = [0, 1, 2, 3].map((k) => JSON.stringify({ n, k, pad: 'x'.repeat(5000 * (4 - k)) }));
    await Promise.all(texts.map((t) => writeFileAtomic(shared, t)));
    assert.strictEqual(fs.readFileSync(shared, 'utf8').slice(0, 20), texts[3].slice(0, 20), `${n}번째: 먼저 부른 것이 나중에 남았다`);
    assert.strictEqual(fs.readFileSync(shared, 'utf8').length, texts[3].length, `${n}번째: 내용이 섞였다`);
  }
  assert.ok(!fs.readdirSync(tmp).some((f) => f.endsWith('.tmp')));
  ok('같은 파일에 겹쳐 써도 섞이지 않고 마지막 것이 남는다');

  // 읽지 못하는 대화 파일(전원이 나가 0 으로 채워짐, 반쯤 쓰임): 목록에서 말없이 빠지지 않게 수를 센다
  const hurt = path.join(tmp, 'hurt');
  sessions.init(hurt);
  const fine = await sessions.create('model:x');
  const broken = { 'aaaaaaaa-0000-4000-8000-000000000001.json': Buffer.alloc(200), 'aaaaaaaa-0000-4000-8000-000000000002.json': '{"id":"aaaaaaaa-0000-4000-8000-000000000002","messages":[{"role":"us' };
  for (const [name, data] of Object.entries(broken)) fs.writeFileSync(path.join(hurt, 'sessions', name), data);
  sessions.init(hurt);
  assert.deepStrictEqual([(await sessions.list()).map((m) => m.id), await sessions.unreadable()], [[fine.id], 2]);
  for (const [name, data] of Object.entries(broken)) assert(fs.readFileSync(path.join(hurt, 'sessions', name)).equals(Buffer.from(data)), '읽지 못한 파일을 건드렸다');
  ok('읽지 못하는 대화 파일은 세어 두고, 지우지 않는다');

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

  // 줄이는 자리는 keepRecent 개마다 한 번씩만 옮긴다. 하나씩 옮기면 보낼 글의 앞부분이 매번 달라져 엔진이 처음부터 다시 읽는다
  const kept = (count, keepRecent) => sizes(buildMessages(conv([{ role: 'user', content: 'q' }, ...Array.from({ length: count }, (_, i) => tool(i)).flat()]), mode, { keepRecent })).filter((n) => n === 10000).length;
  assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 7].map((count) => kept(count, 2)), [1, 2, 3, 2, 3, 2, 3]);
  assert.deepStrictEqual([5, 6, 11, 12, 17, 18].map((count) => kept(count, 6)), [5, 6, 11, 6, 11, 6]);
  assert.deepStrictEqual([kept(5, 1), kept(5, 0)], [1, 0]);
  ok('줄이는 자리는 정해 둔 개수마다 한 번씩만 옮긴다');

  // 예전에 쓴 파일의 내용처럼 호출에 든 긴 글도 결과와 함께 줄인다. 짧은 것과 글이 아닌 것은 그대로 둔다
  const past = [
    { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'edit_file', args: { path: 'a.js', old_text: long, new_text: 'y', replace_all: true } }] },
    { role: 'tool', name: 'edit_file', callId: '1', content: '수정함' },
  ];
  const sent = (o) => buildMessages(conv(past), mode, o)[0].toolCalls[0].args;
  assert.deepStrictEqual([sent({ keepRecent: 0 }), sent({})], [{ path: 'a.js', old_text: '[omitted from the history: 10000 characters]', new_text: 'y', replace_all: true }, past[0].toolCalls[0].args]);
  ok('오래된 호출에 든 긴 글은 줄여 보내고, 최근 것은 그대로 보낸다');

  console.log('남김없이 지우기');
  {
    const home = path.join(tmp, 'wipe');
    const old = path.join(tmp, 'old');
    const parts = (id) => [path.join(home, 'attachments', id), path.join(old, 'sessions', id + '.json')];
    const names = () => fs.readdirSync(path.join(home, 'sessions'));
    sessions.init(home, { parts });
    const a = await sessions.create('m', {});
    const b = await sessions.create('m', {});
    await sessions.setDraft(a.id, '적어 둔 글');
    assert.deepStrictEqual([(await sessions.get(a.id)).draft, (await sessions.get(a.id)).updatedAt], ['적어 둔 글', a.updatedAt]);
    assert.strictEqual((await sessions.fork(a.id, 'n', 0)).draft, undefined);
    await sessions.setDraft(a.id, '');
    assert.ok(!('draft' in (await sessions.get(a.id))));
    sessions.setDraftNow(a.id, '창이 닫힐 때'); // 기다리지 않아도 이미 쓰여 있다
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, 'sessions', a.id + '.json'), 'utf8')).draft, '창이 닫힐 때');
    const saving = sessions.edit(a.id, (s) => void s.messages.push({ role: 'user', content: '저장 중' }));
    sessions.setDraftNow(a.id, '저장과 겹침');
    await saving;
    await sessions.settled();
    assert.deepStrictEqual([(await sessions.get(a.id)).draft, (await sessions.get(a.id)).messages.length], ['저장과 겹침', 1]);
    ok('적어 둔 글은 대화 파일에 함께 있고, 목록의 차례를 바꾸지 않는다');

    for (const p of parts(a.id)) fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.mkdirSync(parts(a.id)[0]);
    fs.writeFileSync(path.join(parts(a.id)[0], 'x.txt'), '붙인 글');
    fs.writeFileSync(parts(a.id)[1], '{}');
    fs.writeFileSync(path.join(home, 'sessions', a.id + '.json.999.tmp'), '쓰다 만 글');
    assert.deepStrictEqual(await sessions.remove(a.id), { left: false });
    assert.deepStrictEqual([names().filter((n) => n.startsWith(a.id)), parts(a.id).filter((p) => fs.existsSync(p))], [[], []]);
    assert.ok(names().includes(b.id + '.json'));
    ok('붙인 파일 · 쓰다 만 조각 · 예전 프로필의 원본까지 지우고, 다른 대화는 그대로 둔다');

    if (process.platform === 'win32') {
      const file = path.join(home, 'sessions', b.id + '.json');
      const ps = require('child_process').spawn('powershell', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${file}','Open','Read','Read');'held';[Console]::In.ReadLine();$f.Close()`]);
      await new Promise((r) => ps.stdout.once('data', r));
      assert.deepStrictEqual(await sessions.remove(b.id), { left: true });
      const again = () => {
        delete require.cache[require.resolve('../../src/main/sessions')];
        const s = require('../../src/main/sessions');
        s.init(home, { parts });
        return s;
      };
      assert.ok(!(await again().list()).some((x) => x.id === b.id)); // 앱을 다시 켰다. 아직 잡혀 있어도 되살아나지 않는다
      ps.stdin.end('\n');
      await new Promise((r) => ps.once('exit', r));
      await again().list();
      for (const t0 = Date.now(); names().some((n) => n.startsWith(b.id)) && Date.now() - t0 < 5000; ) await new Promise((r) => setTimeout(r, 50));
      assert.deepStrictEqual(names().filter((n) => n.startsWith(b.id)), []);
      ok('다른 프로그램이 잡고 있어 못 지운 대화도 다시 켰을 때 되살아나지 않고, 풀리면 마저 지운다');
    }
  }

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

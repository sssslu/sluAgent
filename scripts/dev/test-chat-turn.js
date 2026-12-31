// 확인: 대화 한 차례를 처음부터 끝까지(src/main/main.js) — 컨텍스트에 맞춰 줄이기, 승인 묻기와 기다리기, 끊긴 도구 호출,
// 저장하지 못한 답, 빈 답과 다시 생성, 붙인 문서 재기.
// 진짜 main.js 를 창 없이 돌리고 모델이 할 말은 시험이 정한다(main-harness.js). 엔진은 가짜고 인터넷 · GPU 를 쓰지 않는다.
//   node scripts/dev/test-chat-turn.js [이름에 든 글자]
//   SLUAGENT_TEST_SRC=<다른 판의 폴더> 를 주면 그 판으로 돌린다(0.10.0 에서는 거의 다 실패해야 한다)
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { start, main } = require('./main-harness');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'chat-turn-test-' + process.pid);
const A = 'test/model-a:1';
const B = 'test/model-b:1';
const tests = [];
const ok = (name, fn) => tests.push([name, fn]);
let app;
const damaged = path.join(tmp, 'user', 'sessions', 'dddddddd-0000-4000-8000-000000000001.json'); // 켜기 전에 넣어 두는 깨진 대화 파일

// 새 대화. 모델이 다른 길이로 올라가 있으면 내린다(더 길게 올라가 있으면 그것을 그대로 쓰기 때문에)
let made = 0;
async function open({ model = A, ctx = 16384, agent = false } = {}) {
  const [up] = await app.engine.loaded();
  if (up && (up.name !== model || up.contextLength !== ctx)) await app.call('models:unload', up.name);
  const work = path.join(tmp, 'work' + ++made);
  fs.mkdirSync(work);
  const { id } = await app.call('sessions:create', model, { agent: { enabled: agent, cwd: work } });
  await app.call('sessions:update', id, { numCtx: ctx });
  return {
    id,
    put: (name, text) => fs.writeFileSync(path.join(work, name), text),
    get: (name) => (fs.existsSync(path.join(work, name)) ? fs.readFileSync(path.join(work, name), 'utf8') : null),
    mkdir: (name) => fs.mkdirSync(path.join(work, name)),
    messages: async () => (await app.call('sessions:get', id)).messages,
  };
}

// ---------- 모델이 할 말 ----------
// 가짜 엔진은 글자 둘을 토큰 하나로 센다. 도구 목록과 안내만 2400 토큰쯤이다
const use = (name, args) => ({ toolCalls: [{ name, args }] });
const write = (file, content) => use('write_file', { path: file, content });
const read = (file) => use('read_file', { path: file });
const lines = (count, width) => Array(count).fill('가나다라마'.repeat(width / 5)).join('\n');
// 차례로 할 말을 정해 둔다
const play = (...steps) => {
  app.model = () => {
    if (!steps.length) throw new Error('할 말을 다 했는데 또 물었다');
    return steps.shift();
  };
};
// 엔진이 받은 요청에 든 도구 결과들, 도구 호출의 인자들
const results = (req) => req.messages.filter((m) => m.role === 'tool').map((m) => m.content);
const argsOf = (req) => req.messages.flatMap((m) => m.tool_calls || []).map((c) => JSON.parse(c.function.arguments));
const shortened = (req) => results(req).filter((t) => t.endsWith('… (이전 결과 일부 생략)')).length;

// ---------- 컨텍스트에 맞춰 줄이기 ----------
ok('파일 열 개를 쓴 대화도 16K 에서 계속 된다: 예전에 쓴 내용은 줄여 보내고, 넘치는 요청은 보내지 않는다', async () => {
  const c = await open({ agent: true });
  const text = (n) => `// ${n}번째 모듈\n`.padEnd(5000, 'const value = compute(1, 2);\n'); // 2700 토큰쯤. 열 개면 컨텍스트를 훌쩍 넘는다
  const left = () => [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].find((n) => !c.get(`part${n}.js`));
  app.approve = () => 'always';
  app.model = () => (left() ? write(`part${left()}.js`, text(left())) : { content: '다 나눴습니다.' });
  const d = await app.say(c.id, '모듈 열 개로 나눠 줘');
  assert.deepStrictEqual([d.error, d.message && d.message.content], [null, '다 나눴습니다.']);
  for (let n = 1; n <= 10; n++) assert.strictEqual(c.get(`part${n}.js`), text(n));
  assert.ok(!app.requests.some((r) => r.over), '엔진이 거절한 요청: ' + app.requests.filter((r) => r.over).map((r) => r.tokens));
  const sent = argsOf(app.requests.at(-1)).map((a) => a.content);
  assert.deepStrictEqual([sent.length, sent[0], sent[9]], [10, '[omitted from the history: 5000 characters]', text(10)], '예전 것은 줄이고 방금 쓴 것은 그대로');
  assert.ok((await c.messages()).filter((m) => m.toolCalls).every((m, i) => m.toolCalls[0].args.content === text(i + 1)), '저장된 대화는 줄이지 않는다');

  play({ content: '안녕하세요.' });
  const hi = await app.say(c.id, 'hi');
  assert.deepStrictEqual([hi.error, hi.message && hi.message.content], [null, '안녕하세요.']);
});
ok('도구를 이백 번 쓴 대화도 이어서 할 수 있다: 줄여도 넘치면 오래된 호출을 통째로 뺀다', async () => {
  const c = await open({ agent: true });
  await app.sessions.edit(c.id, (s) => {
    s.messages.push({ role: 'user', content: '모두 살펴봐 줘' });
    for (let n = 0; n < 200; n++) s.messages.push({ role: 'assistant', content: n + '번째 폴더를 봅니다.', toolCalls: [{ id: 'c' + n, name: 'list_dir', args: { path: 'src/' + n } }] }, { role: 'tool', name: 'list_dir', callId: 'c' + n, content: '[file] a.js  (1.0KB)\n'.repeat(5), ok: true });
    s.messages.push({ role: 'assistant', content: '다 보았습니다.' });
  });
  play({ content: '네.' });
  const d = await app.say(c.id, '고마워');
  assert.deepStrictEqual([d.error, app.requests.length, app.requests[0].over], [null, 1, false]);
  const sent = app.requests[0].messages.slice(1);
  const pairs = Array(8).fill(['assistant', 'tool']).flat();
  assert.deepStrictEqual(sent.map((m) => m.role), ['user', ...pairs, 'assistant', 'user']); // 뺀 호출에 곁들인 말이 남으면 답이 잇달아 나온다(순서를 보는 템플릿이 거절한다)
  assert.deepStrictEqual(argsOf(app.requests[0])[0], { path: 'src/192' });
});
ok('자리가 빠듯하면 보내기 전에 예전 결과를 줄인다: 도구 호출이 중간에 잘리지 않는다', async () => {
  const c = await open({ agent: true });
  c.put('in.txt', lines(100, 55)); // 한 번 읽으면 3000 토큰쯤. 네 번 읽으면 2000 토큰밖에 남지 않는다
  const report = lines(100, 100); // 5000 토큰
  app.approve = () => 'allow';
  play(read('in.txt'), read('in.txt'), read('in.txt'), read('in.txt'), write('report.md', report), { content: '다 썼습니다.' });
  const d = await app.say(c.id, '읽고 보고서를 써 줘');
  assert.deepStrictEqual((await c.messages()).filter((m) => m.role === 'tool' && !m.ok).map((m) => m.content), []);
  assert.ok(d.error === null && c.get('report.md') === report);
  assert.deepStrictEqual(app.requests.slice(0, 5).map(shortened), [0, 0, 0, 0, 2]);
  assert.ok(!app.requests.some((r) => r.over), '엔진이 거절하기 전에 줄여야 한다');
});
ok('사용자의 글이 길어 도구 결과를 줄여도 소용없으면, 줄이지 않고 다 보낸다', async () => {
  const c = await open({ agent: true });
  c.put('in.txt', lines(20, 50)); // 500 토큰
  play(read('in.txt'), read('in.txt'), read('in.txt'), { content: '끝' });
  const d = await app.say(c.id, lines(200, 110) + '\n이 글을 보고 파일도 읽어 줘'); // 11000 토큰
  assert.strictEqual(d.error, null);
  const last = app.requests.at(-1);
  assert.ok(last.tokens > last.ctx * 0.8 && results(last).length === 3, String(last.tokens));
  assert.strictEqual(shortened(last), 0);
});
ok('너무 길어 잘린 도구 호출: 다음 단계는 한 단계 더 줄여 보내고, 모델에게는 길어서 잘렸다고 알린다', async () => {
  const c = await open({ agent: true, ctx: 8192 });
  c.put('in.txt', lines(25, 50)); // 700 토큰. 네 번 읽어도 줄이지 않고 보낼 만하다
  const long = write('big.txt', 'x'.repeat(12000)); // 6000 토큰: 남은 자리보다 길다
  app.approve = () => 'allow';
  play(read('in.txt'), read('in.txt'), read('in.txt'), read('in.txt'), long, long, write('big.txt', '짧게'), { content: '끝' });
  const d = await app.say(c.id, '큰 파일을 써 줘');
  const told = (await c.messages()).filter((m) => m.role === 'tool').slice(4);
  for (const m of told.slice(0, 2)) assert.ok(!m.ok && /너무 길어 중간에 잘려/.test(m.content) && !/JSON/.test(m.content), m.content);
  assert.deepStrictEqual([d.error, told[2].ok, c.get('big.txt')], [null, true, '짧게']);
  assert.deepStrictEqual(app.requests.map(shortened), [0, 0, 0, 0, 0, 2, 4, 4]);
  // 잘린 것이 아니라 정말로 깨진 JSON 이면 그렇게 알린다
  play(use('write_file', '{"path": "a.txt", "content": '), { content: '끝' });
  await app.say(c.id, '한 번 더');
  assert.match(results(app.requests.at(-1)).at(-1), /올바른 JSON 이 아니어서/);
});
ok('방금 읽은 것은 다 들어가면 자르지 않는다: 오래된 것부터 줄이고, 그래도 넘칠 때만 넘친 만큼 자른다', async () => {
  for (const [ctx, sizes, whole] of [[16384, [8000, 8000, 8000], 2], [32768, [20000, 20000, 20000], 2], [16384, [12000, 12000], 1], [8192, [5000, 5000], 1]]) {
    const c = await open({ agent: true, ctx });
    sizes.forEach((n, i) => c.put(`f${i}.txt`, lines(n / 100, 95)));
    play(...sizes.map((_, i) => read(`f${i}.txt`)), { content: '끝' });
    app.requests.length = 0;
    const d = await app.say(c.id, '읽고 견줘 줘');
    const last = app.requests.at(-1);
    const kept = results(last).filter((t) => !/생략\)$|보냄\)$/.test(t)).length;
    assert.deepStrictEqual([d.error, kept, results(last).at(-1).length > sizes.at(-1) * 0.95], [null, whole, true], JSON.stringify([ctx, sizes, results(last).map((t) => t.length)]));
    assert.ok(last.tokens > ctx * 0.5 && last.tokens < ctx * 0.8, `${last.tokens} / ${ctx}`);
  }
  // 하나만으로도 넘치면 들어갈 만큼은 보낸다(앞부분 3000자만 보내지 않는다)
  const c = await open({ agent: true, ctx: 8192 });
  c.put('big.txt', lines(140, 95));
  play(read('big.txt'), { content: '끝' });
  app.requests.length = 0;
  assert.strictEqual((await app.say(c.id, '읽어 줘')).error, null);
  const got = results(app.requests.at(-1))[0].length;
  assert.ok(got > 5000 && got < 14000, String(got));
});
ok('한 번에 긴 파일을 쓰고 긴 결과도 받았으면: 호출에 든 글까지 셈해서 줄인다(그 대화가 막히지 않는다)', async () => {
  const c = await open({ agent: true });
  c.put('data.csv', lines(240, 95));
  app.approve = () => 'allow';
  const both = { toolCalls: [{ name: 'write_file', args: { path: 'page.html', content: 'w'.repeat(23000) } }, { name: 'read_file', args: { path: 'data.csv' } }] };
  play(both, { content: '다 됐습니다.' });
  assert.strictEqual((await app.say(c.id, '이 자료로 페이지를 만들어 줘')).error, null);
  play({ content: '네.' });
  assert.strictEqual((await app.say(c.id, '계속')).error, null);
});
ok('짧은 호출이 아주 많은 대화: 답할 자리가 남으면 오래된 호출을 빼지 않는다', async () => {
  const c = await open({ agent: true, ctx: 32768 });
  await app.sessions.edit(c.id, (s) => {
    s.messages.push({ role: 'user', content: '모든 파일에서 이름을 바꿔 줘' });
    for (let i = 0; i < 285; i++) s.messages.push({ role: 'assistant', content: '', toolCalls: [{ id: 'c' + i, name: 'edit_file', args: { path: `src/part${i}/index.js`, old_text: 'function oldName(', new_text: 'function newName(' } }] }, { role: 'tool', name: 'edit_file', callId: 'c' + i, content: `src/part${i}/index.js 수정함 (1군데)`, ok: true });
    s.messages.push({ role: 'assistant', content: '다 바꿨습니다.' });
  });
  play({ content: '네.' });
  app.requests.length = 0;
  const d = await app.say(c.id, '어떤 파일들을 바꿨어?');
  const last = app.requests.at(-1);
  assert.ok(last.tokens > last.ctx * 0.8 && last.tokens < last.ctx - 1024, '시험이 보려던 길이가 아니다: ' + last.tokens);
  assert.deepStrictEqual([d.error, argsOf(last).length], [null, 285]);
});
ok('자리가 넉넉하면 오래된 결과도 줄이지 않는다: 앞부분이 그대로라 엔진이 다시 읽지 않는다', async () => {
  const c = await open({ agent: true, ctx: 131072 });
  c.put('in.txt', lines(60, 40));
  app.approve = () => 'always';
  let n = 0; // 읽기(결과가 길다)와 쓰기(호출에 든 글이 길다)를 번갈아 스무 번
  app.model = () => (n === 20 ? { content: '끝' } : n++ % 2 ? write(`out${n}.txt`, 'y'.repeat(2000)) : read('in.txt'));
  const d = await app.say(c.id, '읽고 쓰기를 되풀이해 줘');
  assert.ok(d.error === null && app.requests.length === 21, d.error);
  const same = (r, before) => JSON.stringify(r.messages.slice(0, before.messages.length)) === JSON.stringify(before.messages);
  const moved = app.requests.flatMap((r, i) => (i && !same(r, app.requests[i - 1]) ? [i] : [])); // 앞부분이 달라진 요청(그때까지의 도구 결과 수)
  assert.deepStrictEqual(moved, []);
});

// 이미 읽은 글인데 앞부분이 달라져 엔진이 다시 읽어야 하는 토큰 수(요청마다 앞의 요청과 견준다)
const tokensOf = (m) => Math.ceil(((m.content || '') + (m.tool_calls ? JSON.stringify(m.tool_calls.map((c) => c.function)) : '')).length / 2) + 8;
function reread(list) {
  let again = 0;
  let needed = 0;
  let worst = 0;
  list.forEach((r, i) => {
    const before = i ? list[i - 1].messages : [];
    let p = 0;
    while (p < before.length && p < r.messages.length && JSON.stringify(before[p]) === JSON.stringify(r.messages[p])) p++;
    const read = r.messages.slice(p).reduce((n, m) => n + tokensOf(m), 0);
    const fresh = r.messages.slice(before.length).reduce((n, m) => n + tokensOf(m), 0);
    needed += fresh;
    again += read - fresh;
    worst = Math.max(worst, read - fresh);
  });
  return { again, needed, worst };
}
// 웹에서 찾아 읽고 답하기를 여러 번: 검색 결과와 페이지의 길이(글자)
async function webChat(ctx, search, page, questions, answer = 300) {
  const c = await open({ ctx });
  await app.call('sessions:update', c.id, { agent: { enabled: false, cwd: '', web: true } });
  app.approve = () => 'always'; // 페이지를 여는 것은 허락을 묻는다
  const tools = main('tools');
  const real = tools.execute;
  tools.execute = async (name) => ({ ok: true, text: '가'.repeat(name === 'web_search' ? search : page) });
  try {
    for (let q = 0; q < questions; q++) {
      play(use('web_search', { query: '질문 ' + q }), use('web_fetch', { url: 'https://example.com/' + q }), { content: '답 '.repeat(answer / 2) });
      const d = await app.say(c.id, `${q}번째로 궁금한 것`);
      assert.strictEqual(d.error, null);
    }
  } finally {
    tools.execute = real;
  }
  return app.requests.filter((r) => !r.over);
}
ok('웹에서 여러 번 찾아 읽는 대화: 이미 읽은 것을 거듭 다시 읽지 않는다', async () => {
  // SHOW='[[24576,3000,9000]]' 처럼 주면 그 경우만 재서 보여 준다(다른 판과 견줄 때: SLUAGENT_TEST_SRC)
  const show = process.env.SHOW && JSON.parse(process.env.SHOW);
  for (const [ctx, search, page] of show || [[32768, 3000, 9000], [32768, 2000, 6000]]) {
    app.requests.length = 0;
    const r = reread(await webChat(ctx, search, page, 10));
    if (show) console.log('     ', ctx, search, page, JSON.stringify(r));
    else assert.ok(r.again < r.needed * 0.95, JSON.stringify([ctx, search, page, r])); // 0.12.0 에서는 1.4 ~ 1.6 배
  }
});

// 도구를 쓴 지난 대화를 만들어 넣는다. sizes: 결과마다 글자 수
const past = (c, sizes) =>
  app.sessions.edit(c.id, (s) => {
    s.messages.push({ role: 'user', content: '찾아봐 줘' });
    sizes.forEach((n, i) => s.messages.push({ role: 'assistant', content: '', toolCalls: [{ id: 'p' + i, name: 'web_search', args: { query: 'q' + i } }] }, { role: 'tool', name: 'web_search', callId: 'p' + i, content: '가'.repeat(n), ok: true }));
    s.messages.push({ role: 'assistant', content: '찾았습니다.' });
  });
const sentTo = (r) => r.messages.filter((m) => m.role === 'tool').map((m) => m.content.length);
ok('반까지 줄일 수 없거나 파일을 붙인 대화는, 최근 여섯 개를 그대로 두고 앞의 것만 줄인다', async () => {
  const web = { agent: { enabled: false, cwd: '', web: true } };
  const short = await open({ ctx: 16384 });
  await app.call('sessions:update', short.id, web);
  await past(short, Array(8).fill(3000));
  play({ content: '네.' });
  assert.strictEqual((await app.say(short.id, '그래서?')).error, null);
  assert.deepStrictEqual(sentTo(app.requests.at(-1)).map((n) => n >= 3000), [false, false, true, true, true, true, true, true]);
  const file = await open({ ctx: 32768 });
  await app.call('sessions:update', file.id, web);
  await past(file, Array(11).fill(5000));
  play({ content: '네.' });
  const text = '문서의 한 줄입니다.\n'.repeat(330);
  assert.strictEqual((await app.say(file.id, '그래서?', { attachments: [{ kind: 'file', name: '문서.txt', format: 'TXT', text, total: text.length }] })).error, null);
  assert.deepStrictEqual(sentTo(app.requests.at(-1)).map((n) => n >= 5000), Array.from({ length: 11 }, (_, i) => i >= 5));
});
ok('메모리가 모자라 짧게 올라갔을 때 줄인 결과는, 제 길이로 다시 올라가면 도로 다 보낸다', async () => {
  await app.call('models:unload', A);
  process.env.FAKE_OOM_ABOVE = '20000';
  const c = await open({ ctx: 0 });
  await app.call('sessions:update', c.id, { agent: { enabled: false, cwd: '', web: true } });
  await past(c, [9000, 9000, 2000, 2000, 2000]);
  play({ content: '네.' }, { content: '네.' });
  assert.strictEqual((await app.say(c.id, '하나')).error, null);
  assert.deepStrictEqual(sentTo(app.requests.at(-1)).map((n) => n >= 9000), [false, false, false, false, false]);
  delete process.env.FAKE_OOM_ABOVE;
  await app.call('models:unload', A);
  assert.strictEqual((await app.say(c.id, '둘')).error, null);
  assert.deepStrictEqual(sentTo(app.requests.at(-1)), [9000, 9000, 2000, 2000, 2000]);
});
ok('컨텍스트 길이를 늘리면 바로 다음 말부터, 줄여 보내던 결과를 도로 다 보낸다', async () => {
  const c = await open({ ctx: 16384 });
  await app.call('sessions:update', c.id, { agent: { enabled: false, cwd: '', web: true } });
  await past(c, [9000, 9000, 9000, 2000, 2000]);
  play({ content: '네.' }, { content: '네.' });
  assert.strictEqual((await app.say(c.id, '하나')).error, null);
  assert.ok(sentTo(app.requests.at(-1))[0] < 9000);
  await app.call('sessions:update', c.id, { numCtx: 32768 });
  assert.strictEqual((await app.say(c.id, '둘')).error, null);
  assert.deepStrictEqual(sentTo(app.requests.at(-1)), [9000, 9000, 9000, 2000, 2000]);
});

// ---------- 승인 ----------
const waits = (c) => (e) => e.ch === 'chat:status' && e.p.sessionId === c.id && /끝나기를 기다리는 중/.test(e.p.text); // 다른 모델의 대화가 놓기를 기다린다
ok('아무도 답하지 않는 승인은 모델을 놓아주고, 늦게 답해도 하던 일을 이어서 한다', async () => {
  const b = await open({ model: B });
  const a = await open({ agent: true });
  const loads = app.loads();
  const before = new Set(app.timers);
  const steps = [write('note.txt', '메모'), { content: 'A 의 답' }];
  app.model = (req) => (req.tools.length ? steps.shift() : { content: 'B 의 답' });
  const doneA = app.say(a.id, '메모해 줘');
  const q = await app.next('agent:approval');
  const [limit] = [...app.timers].filter((t) => !before.has(t));
  assert.ok(limit, '승인을 오래 기다리면 모델을 놓아주기로 한 타이머가 없다');
  const doneB = app.say(b.id, '안녕');
  await app.next(waits(b));
  limit.ring();
  assert.strictEqual((await doneB).message.content, 'B 의 답'); // A 의 승인 창은 아직 떠 있다
  const using = app.next('agent:tool');
  await app.call('agent:respond', q.callId, 'allow');
  await using;
  assert.ok(app.engine.busy(), '이어서 하는 동안에는 다시 붙잡고 있어야 한다');
  const d = await doneA;
  assert.deepStrictEqual([d.error, d.message.content, a.get('note.txt')], [null, 'A 의 답', '메모']);
  assert.deepStrictEqual((await a.messages()).map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.deepStrictEqual([app.loads() - loads, app.engine.busy()], [3, false], 'A · B · A 순서로 올리고, 붙잡은 것은 남지 않는다');
});
ok('승인에 바로 답하면 기다리던 다른 모델보다 먼저 이어서 하고, 모델을 다시 올리지 않는다', async () => {
  const b = await open({ model: B });
  const a = await open({ agent: true });
  const loads = app.loads();
  const before = new Set(app.timers);
  let doneB;
  const steps = [
    async () => {
      doneB = app.say(b.id, '안녕');
      await app.next(waits(b)); // B 가 줄을 선 다음에 승인을 묻는다
      return write('note.txt', '메모');
    },
    () => ({ content: 'A 의 답' }),
  ];
  app.model = (req) => (req.tools.length ? steps.shift()() : { content: 'B 의 답' });
  app.approve = () => 'allow';
  const d = await app.say(a.id, '메모해 줘');
  const left = [...app.timers].filter((t) => !before.has(t));
  assert.deepStrictEqual([d.error, d.message.content, app.loads() - loads], [null, 'A 의 답', 1]);
  assert.strictEqual((await doneB).message.content, 'B 의 답');
  assert.deepStrictEqual([app.loads() - loads, app.engine.busy()], [2, false]);
  assert.deepStrictEqual(left.filter((t) => app.timers.has(t)), [], '놓아주기로 한 타이머가 남아 있다');
});
ok('승인을 기다리다 [중지]해도 모델을 붙잡은 채로 남지 않는다', async () => {
  const c = await open({ agent: true });
  for (const late of [false, true]) {
    play(write('note.txt', '메모'));
    const before = new Set(app.timers);
    const done = app.say(c.id, '메모해 줘');
    await app.next('agent:approval');
    const [limit] = [...app.timers].filter((t) => !before.has(t));
    assert.ok(limit, '승인을 오래 기다리면 모델을 놓아주기로 한 타이머가 없다');
    if (late) limit.ring(); // 이미 놓아준 뒤에
    await app.call('chat:stop', c.id);
    const d = await done;
    assert.deepStrictEqual([d.stopped, d.error, app.engine.busy(), app.timers.has(limit), c.get('note.txt')], [true, null, false, false, null]);
  }
});
ok('해 봐야 안 되는 쓰기는 사용자에게 묻지 않고 모델에게 까닭을 알린다', async () => {
  const c = await open({ agent: true });
  c.put('a.js', 'const x = 1;\n');
  c.mkdir('src');
  app.approve = () => 'allow';
  const bad = [
    [use('edit_file', { path: 'a.js', old_text: 'const  x = 1;', new_text: 'const x = 2;' }), /찾지 못했습니다/], // 빈칸이 하나 더 있다
    [write('../b.js', 'x'), /작업 폴더 밖/],
    [write('src', 'x'), /폴더입니다/],
    [use('write_file', { path: 'c.js' }), /content 는 문자열/],
  ];
  play(...bad.map(([step]) => step), use('edit_file', { path: 'a.js', old_text: 'x = 1', new_text: 'x = 2' }), { content: '고쳤습니다.' });
  const d = await app.say(c.id, 'x 를 2 로 바꿔 줘');
  assert.deepStrictEqual(app.asked.map((q) => q.preview.title), ['파일 수정: a.js']);
  const told = (await c.messages()).filter((m) => m.role === 'tool');
  bad.forEach(([, why], i) => assert.ok(!told[i].ok && why.test(told[i].content), told[i].content));
  assert.ok(d.error === null && told[4].ok && c.get('a.js') === 'const x = 2;\n');
});
ok('git · 편집기가 저절로 실행하는 파일을 쓰는 것은 [항상 허용] 뒤에도 매번 묻는다', async () => {
  const c = await open({ agent: true });
  const files = ['notes.txt', '.git/hooks/pre-commit', '.husky/pre-commit', '.vscode/tasks.json', '.idea/run.xml', 'notes2.txt'];
  app.approve = () => 'always';
  play(...files.map((f) => write(f, 'x')), { content: '끝' });
  const d = await app.say(c.id, '써 줘');
  assert.deepStrictEqual(app.asked.map((q) => [q.preview.title.split(': ')[1], q.noAlways]), files.slice(0, 5).map((f, i) => [f, i > 0]));
  assert.ok(app.asked.slice(1).every((q) => /매번 확인합니다/.test(q.preview.note)));
  assert.deepStrictEqual([d.error, files.every((f) => c.get(f) === 'x'), await app.call('agent:autoApprove', c.id)], [null, true, ['write']]);
});

// ---------- 끊긴 일 · 저장 ----------
ok('도구를 쓰다 앱이 꺼진 대화: 결과가 없는 호출에 빈 결과를 제자리에 붙여 보낸다', async () => {
  const c = await open({ agent: true });
  const calls = ['a', 'b', 'c'].map((id) => ({ id, name: 'read_file', args: { path: id + '.txt' } }));
  await app.sessions.edit(c.id, (s) => s.messages.push({ role: 'user', content: '셋을 읽어 줘' }, { role: 'assistant', content: '', toolCalls: calls }, { role: 'tool', name: 'read_file', callId: 'a', content: 'A 의 내용', ok: true }));
  play({ content: '네.' });
  assert.strictEqual((await app.say(c.id, '아직 있어?')).error, null);
  const sent = app.requests[0].messages.slice(1);
  assert.deepStrictEqual(sent.map((m) => m.role), ['user', 'assistant', 'tool', 'tool', 'tool', 'assistant', 'user']);
  assert.deepStrictEqual(sent.slice(2, 5).map((m) => m.tool_call_id), sent[1].tool_calls.map((t) => t.id));
  assert.ok(sent[2].content === 'A 의 내용' && sent.slice(3, 5).every((m) => /no result/.test(m.content)));
});
ok('답을 저장하지 못해도 화면에는 남기고, 까닭을 알린다', async () => {
  const c = await open();
  const fsp = require('fs/promises');
  const real = fsp.writeFile;
  let full = false;
  fsp.writeFile = async (file, ...rest) => {
    if (full && String(file).includes(c.id)) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' });
    return real(file, ...rest);
  };
  try {
    app.model = () => ((full = true), { content: '긴 답입니다. '.repeat(50) }); // 답을 쓰는 사이에 디스크가 꽉 찼다
    const d = await app.say(c.id, '길게 답해 줘');
    assert.ok(d.message && d.message.content === '긴 답입니다. '.repeat(50), '답이 사라졌다: ' + d.error);
    assert.match(d.error, /^답을 저장하지 못했습니다\(디스크가 가득 찼습니다\).*복사해 두세요/);
  } finally {
    fsp.writeFile = real;
  }
  assert.deepStrictEqual((await c.messages()).map((m) => m.role), ['user']);
});
ok('모델이 아무 말도 없이 끝내면 그렇게 알리고, [다시 생성]이었으면 이전 답을 되돌려 놓는다', async () => {
  const c = await open({ agent: true });
  play({ content: '이전 답' }, { content: '' });
  await app.say(c.id, '안녕');
  const d = await app.say(c.id, '', { regenerate: true });
  assert.match(String(d.error), /아무 답도 쓰지 않고 끝냈습니다/);
  assert.deepStrictEqual([d.message, d.restored, (await c.messages()).map((m) => m.content)], [null, true, ['안녕', '이전 답']]);
  // 도구를 쓴 다음에 입을 닫은 경우
  play(use('list_dir', { path: '.' }), { content: '' });
  assert.match(String((await app.say(c.id, '무엇이 있어?')).error), /아무 답도 쓰지 않고 끝냈습니다/);
});

// ---------- 붙인 문서 ----------
ok('긴 문서를 붙인 대화: 모델이 그대로 있으면 문서를 다시 재지 않고, 컨텍스트가 달라지면 다시 잰다', async () => {
  const text = '긴 문서의 한 줄입니다.\n'.repeat(8000); // 52000 토큰: 32K 에도 다 들어가지 않는다
  const c = await open();
  app.model = () => ({ content: '네.' });
  const ask = async (what, more) => {
    app.counted.length = app.requests.length = 0;
    const d = await app.say(c.id, what, more);
    assert.ok(d.error === null && !app.requests.some((r) => r.over), d.error);
    return { sent: d.message.fileCut.sent, whole: app.counted.filter((n) => n > text.length).length, first: app.requests[0].messages[0].content };
  };
  const one = await ask('요약해 줘', { attachments: [{ kind: 'file', name: '문서.txt', format: 'TXT', text, total: text.length }] });
  const two = await ask('더 짧게');
  assert.deepStrictEqual([one.whole, two.whole], [1, 0], '문서 전체의 토큰을 센 횟수');
  assert.ok(two.sent === one.sent && two.first === one.first, '보내는 글의 앞부분이 그대로여야 한다');
  const fits = (r, times) => assert.ok(r.whole === 1 && Math.abs(r.sent / one.sent - times) < 0.1 * times, JSON.stringify([one.sent, r.whole, r.sent]));
  // 같은 모델을 다른 대화가 더 긴 컨텍스트로 다시 올렸다: 문서를 더 보낼 수 있다
  const other = await app.call('sessions:create', A, {});
  await app.call('sessions:update', other.id, { numCtx: 32768 });
  await app.say(other.id, '안녕');
  fits(await ask('다시'), 2.1);
  assert.strictEqual((await ask('또')).whole, 0);
  // 내려갔다가 원래 길이로 올라왔다(쉬어서 내림 등)
  await app.call('models:unload', A);
  fits(await ask('16K 로'), 1);
  // 이 대화의 컨텍스트 길이를 늘렸다
  await app.call('sessions:update', c.id, { numCtx: 32768 });
  fits(await ask('32K 로'), 2.1);
});

ok('붙인 문서 뒤에 긴 글을 붙여넣어도 막히지 않는다: 7할까지 못 줄여도 답할 자리만 남으면 보낸다', async () => {
  const text = '문서의 한 줄입니다.\n'.repeat(3500);
  const c = await open({ ctx: 8192 });
  app.model = () => ({ content: '네.' });
  assert.strictEqual((await app.say(c.id, '요약해 줘', { attachments: [{ kind: 'file', name: '보고서.txt', format: 'TXT', text, total: text.length }] })).error, null);
  for (const say of ['가'.repeat(11000), '계속', '더']) {
    const d = await app.say(c.id, say);
    assert.deepStrictEqual([d.error, d.message.content], [null, '네.'], say.slice(0, 5));
  }
});
ok('긴 도구 결과 때문에 많이 줄였던 문서는, 자리가 다시 나면 도로 늘려 보낸다', async () => {
  const text = '긴 문서의 한 줄입니다.\n'.repeat(8000);
  const c = await open({ agent: true });
  c.put('big.txt', lines(330, 50)); // 9000 토큰
  c.put('small.txt', '짧은 글');
  const ask = async (steps, more) => (play(...steps, { content: '네.' }), (await app.say(c.id, '이어서', more)).message.fileCut.sent);
  const first = await ask([], { attachments: [{ kind: 'file', name: '문서.txt', format: 'TXT', text, total: text.length }] });
  assert.ok((await ask([read('big.txt')])) < first / 4, '긴 결과가 들어오면 문서를 줄인다');
  await ask(Array(12).fill(read('small.txt'))); // 긴 결과는 이제 오래된 것이라 줄여 보낸다
  const now = await ask([]);
  assert.ok(now > first * 0.8, `자리가 났는데도 문서를 ${first}자에서 ${now}자로 줄인 채 보낸다`);
});

// ---------- 켤 때 ----------
ok('읽지 못하는 대화 파일이 있으면 켤 때 알린다(지우지 않는다)', async () => {
  assert.deepStrictEqual(await app.call('app:notices'), [{ kind: 'unreadable', count: 1, dir: path.join(tmp, 'user', 'sessions') }]);
  assert.ok(fs.existsSync(damaged));
});

(async () => {
  let bad = 0;
  fs.mkdirSync(path.dirname(damaged), { recursive: true });
  fs.writeFileSync(damaged, Buffer.alloc(300)); // 저장하는 순간 전원이 나가면 크기만 맞고 속은 0 인 파일이 남기도 한다
  try {
    app = await start({ dir: tmp, models: [A, B], vramMB: 24576 });
    for (const [name, fn] of tests.filter(([n]) => n.includes(process.argv[2] || ''))) {
      try {
        await fn();
        console.log('  ok  ' + name);
      } catch (e) {
        bad++;
        console.log('  NG  ' + name + '\n' + String(e.stack || e).split('\n').slice(0, 14).join('\n'));
      }
      await app.reset();
    }
    await app.stop();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
  console.log(`${bad ? 'FAIL' : 'OK'}: ${tests.length - bad}/${tests.length}`);
  process.exit(bad ? 1 : 0);
})();

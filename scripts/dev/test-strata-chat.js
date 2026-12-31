// 확인: Strata 로 돌리는 모델과의 대화(src/main/strata/{server,chat}.js · engine/{index,server}.js).
// 진짜 main.js 를 창 없이 돌리고(main-harness.js) 서버는 가짜다(fake-strata.js). 인터넷 · GPU 를 쓰지 않는다.
//   node scripts/dev/test-strata-chat.js [이름에 든 글자]   글자를 주면 그 시험만 돌린다
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { start, main } = require('./main-harness');
const { smi } = require('./strata-fakes');
// 프로세스를 끝내고 지켜보는 일을 시험이 끼어들 수 있게 감싼다(앱을 부르기 전에)
const processes = main('processes');
const { stillThere, killTree } = processes;
let late = 0; // 이만큼은 이미 사라졌어도 아직 있다고 답한다
let missed = 0; // 이만큼은 끝내라는 명령(taskkill)이 먹지 않는다
let broken = 0; // 이만큼은 끝내는 일이 오류로 끝난다
processes.stillThere = async (list) => (list.length && late > 0 ? (late--, list) : stillThere(list));
processes.killTree = async (pid, sync) => {
  if (broken > 0) throw (broken--, new Error('spawn UNKNOWN'));
  return missed > 0 ? (missed--, false) : killTree(pid, sync);
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.resolve(process.env.SLUAGENT_TEST_SRC || path.join(__dirname, '..', '..')); // main-harness 와 같다

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'strata-chat-test-' + process.pid);
const S = 'strata/NemoChonk-Nano-95B-A7B:IQ2_XXS';
const S2 = 'strata/NemoChonk-Nano-95B-A7B-CHiPS-Abliterated:Compact';
const L = 'test/model-a:1';
const run = (...p) => path.join(tmp, 'home', 'st', 'run', ...p);
const tests = [];
const ok = (name, fn) => tests.push([name, fn]);
let app;

let made = 0;
async function open(model = S, { agent = false, ctx = 0 } = {}) {
  const work = path.join(tmp, 'work' + ++made);
  fs.mkdirSync(work, { recursive: true });
  const { id } = await app.call('sessions:create', model, { agent: { enabled: agent, cwd: work } });
  if (ctx) await app.call('sessions:update', id, { numCtx: ctx });
  return { id, work, messages: async () => (await app.call('sessions:get', id)).messages };
}
const starts = () => app.strata().filter((x) => x.start);
const chats = () => app.strata().filter((x) => x.chat).map((x) => x.chat);
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
// 가짜 서버가 적어 둔 본체(손자 프로세스)의 PID 들
const bodies = () => {
  const dir = path.join(tmp, 'home', 'st', 'home', 'AppData', 'Local', 'Strata', 'procs');
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => parseInt(n, 10)) : [];
};
const unload = async () => {
  for (const m of await app.engine.loaded()) await app.call('models:unload', m.name);
};

ok('첫 대화: 서버를 띄워 답을 받고, 다음 말은 그대로 이어서 보낸다', async () => {
  const c = await open();
  const said = [];
  const heard = app.next((e) => (e.ch === 'chat:status' && said.push(e.p.text), e.ch === 'chat:done'));
  app.model = () => ({ thinking: '음', content: '안녕하세요!' });
  const r = await app.say(c.id, '안녕');
  await heard;
  assert.deepStrictEqual([r.error, r.message.content, r.message.thinking], [null, '안녕하세요!', '음']);
  assert.ok(r.stats.tokensPerSec > 0 && r.stats.promptTokens > 0 && r.stats.loadMs > 0);
  const [s] = starts();
  // 설정: 엔진은 모델 폴더에서 파일 이름만으로 띄우고, 메모리 값은 서버가 버리지 않는 곳(user_args · env)에 적는다. 쓸 카드를 늘 적는다
  assert.deepStrictEqual([s.conf.exe, s.conf.args.slice(0, 4), s.conf.parallel, s.conf.mtp], ['component:strata-nemochonk', ['--model', 'NemoChonk-Nano-95B-A7B-Preview-GSQ-RCO-IQ2_XXS.gguf', '--ctx', '32768'], 1, false]);
  assert.ok(s.conf.cwd.endsWith(path.join('models', 'nemochonk')) && !s.conf.nemochonk_vision && !s.conf.engine_silence_s);
  assert.deepStrictEqual([s.conf.user_args[0], s.conf.user_args.length, s.conf.gpu, s.conf.gpus_asked], ['--ram-gib', 2, 0, true]);
  // 그래픽카드에 비워 두는 것: 2GiB + 대화가 길어지며 자라는 컨텍스트(32K 에 0.31GiB)
  assert.deepStrictEqual([s.conf.env.NCX_RESERVE_GIB, s.conf.env.NCX_RAM_KEEP_GIB, s.env.STRATA_START_RETRIES], ['2.31', '4', '1']);
  // 주소는 이 PC 안, 키는 인자가 아니라 환경으로, 앱이 사라지면 알아채게 입력을 잇는다
  assert.ok(s.argv.join(' ').includes('--host 127.0.0.1 --port 0') && s.argv.includes('--offline') && s.argv.join(' ').includes('--owner-fd 0'));
  assert.ok(/^[0-9a-f]{48}$/.test(s.env.STRATA_API_KEY) && !s.argv.join(' ').includes(s.env.STRATA_API_KEY) && /^[0-9a-f]{64}$/.test(s.env.STRATA_OWNER_ATTEST_KEY));
  const [m] = await app.engine.loaded();
  assert.deepStrictEqual([m.name, m.state, m.contextLength, m.place.ssd], [S, 'loaded', 32768, 0]);
  assert.ok(m.sizeVram > 11 * 1024 ** 3 && m.sizeHost > 15 * 1024 ** 3);
  await app.say(c.id, '또 안녕');
  assert.strictEqual(starts().length, 1);
  // 끝난 답의 생각은 한 글자로 줄여 보낸다. 빼거나 비워 보내면 이 계열은 서버가 원래 것을 도로 넣는다
  assert.deepStrictEqual(chats().at(-1).messages.map((x) => x.reasoning_content), [undefined, '…', undefined]);
});

ok('길게 생각하는 답이 여러 번이어도, 화면에 안 보이는 생각으로 컨텍스트가 차지 않는다', async () => {
  await unload(); // 더 길게 올라가 있으면 그것을 그대로 쓴다
  const c = await open(S, { ctx: 8192 });
  app.model = () => ({ thinking: '생각'.repeat(1500), content: '답' });
  for (let i = 0; i < 7; i++) assert.strictEqual((await app.say(c.id, '질문 ' + i)).error, null, i + '번째');
  await unload();
});

ok('생각 예산으로 0 을 보내지 않는다(여기서 0 은 "제한 없음"이다) · 생각만 하다 끊기면 한 번 더 보내 답을 받는다', async () => {
  const c = await open();
  let n = 0;
  app.model = () => (n++ ? { content: '답' } : { thinking: '생각만 '.repeat(40), finish: 'length' });
  const before = chats().length;
  const r = await app.say(c.id, '어려운 질문');
  assert.strictEqual(r.message.content, '답');
  const sent = chats().slice(before);
  assert.strictEqual(sent.length, 2);
  assert.ok(sent[0].reasoning_budget_tokens > 1000 && sent[1].reasoning_budget_tokens === 1);
  assert.ok(chats().every((b) => b.reasoning_budget_tokens !== 0) && sent.every((b) => b.max_tokens === 32768));
  // 이 모델은 생각을 끌 수 없다: 끄라는 설정이 남아 있어도 켠 채로, 예산을 주어 보낸다(안 주면 생각만 하다 끊긴다)
  await app.call('sessions:update', c.id, { think: false });
  app.model = () => ({ content: '바로 답' });
  await app.say(c.id, '쉬운 질문');
  assert.strictEqual(chats().at(-1).chat_template_kwargs, undefined);
  assert.ok(chats().at(-1).reasoning_budget_tokens > 1000);
  assert.strictEqual((await app.call('models:show', S)).thinkingToggle, false); // 대화 설정에 끄는 칸이 나오지 않는다
});

ok('도구를 쓰는 대화: 엔진이 붙인 호출 id 를 그대로 돌려준다', async () => {
  const c = await open(S, { agent: true });
  fs.writeFileSync(path.join(c.work, 'a.txt'), '파일 내용');
  const steps = [{ thinking: '읽어 보자', toolCalls: [{ name: 'read_file', args: { path: 'a.txt' } }] }, { content: '읽었습니다' }];
  app.model = () => steps.shift();
  const r = await app.say(c.id, 'a.txt 읽어 줘');
  assert.deepStrictEqual([r.error, r.message.content], [null, '읽었습니다']);
  const [, call, tool] = chats().at(-1).messages.slice(-3);
  assert.strictEqual(call.tool_calls[0].id, 'call_' + '0'.padStart(24, 'a'));
  assert.strictEqual(tool.tool_call_id, call.tool_calls[0].id);
  assert.ok(tool.content.includes('파일 내용') && call.reasoning_content === '읽어 보자'); // 지금 쓰는 도구의 생각은 그대로
});

ok('컨텍스트를 넘으면(글로만 알려 준다) 오래된 도구 결과를 줄여서 계속한다', async () => {
  await unload(); // 더 길게 올라가 있으면 그것을 그대로 쓴다
  const c = await open(S, { agent: true, ctx: 16384 });
  for (let i = 0; i < 9; i++) fs.writeFileSync(path.join(c.work, i + '.txt'), ('가나다라마'.repeat(16) + '\n').repeat(60));
  let i = 0;
  app.model = () => (i < 9 ? { toolCalls: [{ name: 'read_file', args: { path: i++ + '.txt' } }] } : { content: '다 읽었습니다' });
  const r = await app.say(c.id, '모두 읽어 줘');
  assert.deepStrictEqual([r.error, r.message && r.message.content], [null, '다 읽었습니다']);
  assert.ok(chats().at(-1).messages.some((m) => m.role === 'tool' && /생략/.test(m.content)));
});

ok('두 엔진은 번갈아 쓴다: 앞의 것을 내리고, 메모리를 쥔 본체까지 사라진 뒤에 다음 것을 올린다', async () => {
  const a = await open(S);
  const b = await open(L);
  app.model = () => ({ content: 'ㅇ' });
  await app.say(a.id, '하나');
  const body = bodies().find(alive);
  assert.ok(body);
  await app.say(b.id, '둘');
  assert.ok(!alive(body));
  assert.strictEqual((await app.engine.loaded())[0].name, L);
  await app.say(a.id, '셋');
  assert.strictEqual((await app.engine.loaded())[0].name, S);
  // llama.cpp 의 답에는 Strata 만 쓰는 것이 섞이지 않는다
  assert.ok((await b.messages()).every((m) => !(m.toolCalls || []).some((t) => 'engineId' in t || 'id' in t === false)));
});

ok('본체가 끝나라는 말을 듣고 버텨도, 이 앱이 띄운 것만 골라 끝낸다', async () => {
  await unload();
  process.env.FAKE_ST_LINGER = '1';
  const c = await open();
  app.model = () => ({ content: 'ㅇ' });
  await app.say(c.id, '하나');
  delete process.env.FAKE_ST_LINGER;
  const body = bodies().find(alive);
  // 다른 프로그램의 번호가 적힌 기록: 끝난 엔진의 번호를 그 프로그램이 다시 쓰고 있는 셈이다. 건드리면 안 된다
  const other = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const rec = path.join(tmp, 'home', 'st', 'home', 'AppData', 'Local', 'Strata', 'procs', other.pid + '.json');
  fs.writeFileSync(rec, JSON.stringify({ pid: other.pid, cmd: ['C:\\x\\strata-nemochonk.exe'], parent: { pid: starts().at(-1).start } }));
  await unload();
  const left = [alive(body), alive(other.pid)];
  other.kill();
  fs.rmSync(rec);
  assert.deepStrictEqual(left, [false, true]);
});

ok('내린 것은 메모리를 다 돌려준 뒤에 끝난 것으로 친다 · 내리는 중에 보낸 다음 말은 그때까지 기다렸다가 올린다', async () => {
  const mem = (pid) => stillThere([{ pid, exe: path.basename(process.execPath) }]);
  process.env.FAKE_ST_HOLD_MB = '1024';
  const c = await open();
  app.model = () => ({ content: 'ㅇ' });
  await app.say(c.id, '하나');
  const body = bodies().find(alive);
  const eofs = () => app.strata().filter((x) => x.eof).length;
  const n = eofs();
  late = 2;
  await unload();
  assert.deepStrictEqual([await mem(body), eofs() - n, late], [[], 1, 0]); // 스스로 끝나게 하고, 목록에서 사라질 때까지 되묻는다
  // 껍데기(서버)가 먼저 끝나고 본체가 버티는 사이에 다른 모델에게 말한다
  process.env.FAKE_ST_LINGER = '1';
  await app.say(c.id, '둘');
  delete process.env.FAKE_ST_LINGER;
  delete process.env.FAKE_ST_HOLD_MB;
  const held = bodies().find(alive);
  const other = await open(L);
  let was = null;
  app.next((e) => e.ch === 'chat:status' && e.p.text === '모델을 올리는 중…' && ((was = alive(held)), true));
  const off = app.call('models:unload', S);
  const r = await app.say(other.id, '셋');
  await off;
  assert.deepStrictEqual([r.error, was, await mem(held)], [null, false, []]);
});

ok('그림을 읽느라 말을 듣지 않는 엔진은 바로 끝내고 다른 모델로 넘어간다 · 내리는 동안에도 [중지]가 바로 먹는다', async () => {
  process.env.FAKE_ST_BUSY_MS = '60000';
  const c = await open();
  const other = await open(L);
  app.model = () => new Promise((r) => setTimeout(() => r({ content: '긴 답 '.repeat(40) }), 200));
  const done = app.say(c.id, '멈출 질문');
  while (!chats().length || chats().at(-1).messages.at(-1).content !== '멈출 질문') await pause(20);
  await app.call('chat:stop', c.id);
  await done;
  delete process.env.FAKE_ST_BUSY_MS;
  let t0 = Date.now();
  assert.strictEqual((await app.say(other.id, '하나')).error, null);
  assert.ok(Date.now() - t0 < 10000, `${Date.now() - t0}ms`); // 서버가 스스로 끝나기를 기다리면 30초
  process.env.FAKE_ST_CLOSE_MS = '6000';
  await app.say(c.id, '다시');
  delete process.env.FAKE_ST_CLOSE_MS;
  const leaving = app.next((e) => e.ch === 'chat:status' && /쓰던 모델을 내리는 중/.test(e.p.text));
  const next = app.say(other.id, '둘');
  await leaving;
  t0 = Date.now();
  await app.call('chat:stop', other.id);
  assert.ok((await next).stopped && Date.now() - t0 < 2000, `${Date.now() - t0}ms`);
  assert.strictEqual((await app.say(other.id, '셋')).error, null); // 다음 말은 그래도 다 내려간 뒤에 올린다
});

ok('taskkill 이 먹지 않아도 엔진은 끝낸다 · 내리다가 오류가 나도 다음 말이 영영 기다리지 않고, 다시 내리면 다시 끝낸다', async () => {
  const c = await open(L);
  app.model = () => ({ content: 'ㅇ' });
  const pid = () => app.engine.procFilter().pids()[0];
  await app.say(c.id, '하나');
  let was = pid();
  missed = 1;
  await app.call('models:unload', L);
  assert.ok(!alive(was));
  await app.say(c.id, '둘');
  was = pid();
  broken = 1;
  // 엔진은 먼저 바로 끝내 본다(engine/server.js 의 swift): 그것도 taskkill 도 안 되는 때를 만든다
  const { ChildProcess } = require('child_process');
  const kill = ChildProcess.prototype.kill;
  ChildProcess.prototype.kill = () => false;
  await app.call('models:unload', L);
  ChildProcess.prototype.kill = kill;
  assert.ok(alive(was));
  await app.call('models:unload', L);
  assert.ok(!alive(was));
  assert.strictEqual((await app.say(c.id, '셋')).error, null);
});

ok('프로그램을 아예 띄우지 못하는 PC(막혀 있거나 메모리가 바닥남)에서도 끝내기와 지켜보기가 오류로 터지지 않는다', async () => {
  const sys = main('sysbin');
  const { execFile } = require('child_process');
  const fresh = (exe) => {
    // 실행 파일이 아닌 것을 띄우면 execFile 은 그 자리에서 던진다
    const file = require.resolve(path.join(ROOT, 'src', 'main', 'processes'));
    const kept = require.cache[file];
    const { TASKKILL, TASKLIST } = sys;
    Object.assign(sys, { TASKKILL: exe, TASKLIST: exe });
    delete require.cache[file];
    const p = require(file);
    Object.assign(sys, { TASKKILL, TASKLIST });
    require.cache[file] = kept;
    return p;
  };
  const bad = path.join(tmp, 'bad.exe');
  fs.writeFileSync(bad, 'not a program');
  assert.throws(() => execFile(bad, [], () => {}));
  const p = fresh(bad);
  assert.strictEqual(await p.killTree(1), false);
  assert.deepStrictEqual(await p.stillThere([{ pid: process.pid, exe: 'x' }, { pid: 999999, exe: 'x' }]), [{ pid: process.pid, exe: 'x' }]);
});

ok('방금 내린 모델의 몫이 nvidia-smi 에 잠깐 남아 보여도, 모자란다고 하지 않고 줄기를 기다린다', async () => {
  await unload();
  process.env.SLUAGENT_STRATA_SMI = smi({ used: 14000 });
  setTimeout(() => (process.env.SLUAGENT_STRATA_SMI = smi({ used: 9000 })), 700);
  const c = await open();
  app.model = () => ({ content: 'ㅇ' });
  assert.strictEqual((await app.say(c.id, '하나')).error, null);
  process.env.SLUAGENT_STRATA_SMI = smi();
});

ok('nvidia-smi 가 대답하지 않으면, 카드가 없다고 하지 않고 드라이버를 보라고 한다', async () => {
  await unload();
  process.env.SLUAGENT_STRATA_SMI = '';
  const c = await open();
  const r = await app.say(c.id, '하나');
  process.env.SLUAGENT_STRATA_SMI = smi();
  assert.match(r.error, /그래픽 드라이버가 대답하지 않습니다/);
});

ok('그림이 든 질문을 중지하면 엔진은 남은 그림을 마저 읽는다: 무엇을 기다리는지 알리고, 오래 걸리면 새로 올린다', async () => {
  await unload();
  const c = await open();
  app.model = () => new Promise((r) => setTimeout(() => r({ content: '긴 답 '.repeat(40) }), 200));
  await app.say(c.id, '하나');
  const stopNow = async () => {
    const done = app.say(c.id, '멈출 질문');
    await app.next((e) => e.ch === 'chat:status');
    while (chats().at(-1).messages.at(-1).content !== '멈출 질문') await new Promise((r) => setTimeout(r, 20));
    await app.call('chat:stop', c.id);
    await done;
  };
  process.env.FAKE_ST_BUSY_MS = '1200';
  await unload();
  await app.say(c.id, '다시');
  await stopNow();
  const n = starts().length;
  const told = app.next((e) => e.ch === 'chat:status' && /앞에서 멈춘 질문/.test(e.p.text));
  assert.strictEqual((await app.say(c.id, '둘')).error, null);
  await told;
  assert.strictEqual(starts().length, n); // 금방 놓으면 그대로 쓴다
  process.env.FAKE_ST_BUSY_MS = '60000';
  await unload();
  await app.say(c.id, '다시');
  await stopNow();
  delete process.env.FAKE_ST_BUSY_MS;
  process.env.SLUAGENT_STRATA_STUCK_MS = '800';
  const m = starts().length;
  const r = await app.say(c.id, '셋');
  delete process.env.SLUAGENT_STRATA_STUCK_MS;
  assert.deepStrictEqual([r.error, starts().length], [null, m + 1]);
});

ok('엔진 본체가 멈추면 알리고, 다음 말은 새로 올려서 답한다', async () => {
  const c = await open();
  app.model = () => ({ content: '살아 있습니다' });
  await app.say(c.id, '하나');
  const n = starts().length;
  const r = await app.say(c.id, '죽어');
  assert.match(r.error, /엔진이 답하는 중에 멈췄습니다\. 다시 보내면/);
  const again = await app.say(c.id, '일어나');
  assert.deepStrictEqual([again.error, again.message.content, starts().length], [null, '살아 있습니다', n + 1]);
});

ok('쉬는 사이에 본체가 멈췄으면(서버는 살아 있다) 말없이 기다리지 않고 새로 올린다', async () => {
  const c = await open();
  app.model = () => ({ content: 'ㅇ' });
  await app.say(c.id, '하나');
  const lease = await main('engine/server').acquire(S);
  lease.release();
  await fetch(`http://127.0.0.1:${lease.port}/v1/chat/completions`, { method: 'POST', headers: { Authorization: 'Bearer ' + lease.key }, body: JSON.stringify({ messages: [{ role: 'user', content: '죽어' }] }) });
  const n = starts().length;
  const r = await app.say(c.id, '둘');
  assert.deepStrictEqual([r.error, r.message.content, starts().length], [null, 'ㅇ', n + 1]);
});

ok('올리는 중에 중지하면 바로 그만두고 아무것도 남기지 않는다', async () => {
  await unload();
  process.env.FAKE_LOAD_MS = '60000';
  const c = await open();
  const n = starts().length;
  const done = app.say(c.id, '하나');
  await app.next((e) => e.ch === 'chat:status' && /읽는 중/.test(e.p.text));
  while (starts().length === n) await new Promise((r) => setTimeout(r, 20));
  await app.call('chat:stop', c.id);
  const r = await done;
  process.env.FAKE_LOAD_MS = '0';
  assert.ok(r.stopped && !r.message);
  assert.deepStrictEqual([await app.engine.loaded(), alive(starts().at(-1).start), bodies().filter(alive)], [[], false, []]);
});

ok('올리지 못하면 까닭을 우리말로 알린다', async () => {
  const c = await open();
  const cases = [
    ['[ncx] VRAM budget too small for the expert pool (3 slots; minimum 64)', /그래픽카드 메모리가 모자라/],
    ['std::bad_alloc', /RAM이 모자라/],
    ['Windows could promise only 3 GiB more memory; the page file', /페이징 파일/],
    ['gguf expert read failed', /모델 파일이 온전하지 않습니다/],
    ['this CPU does not support AVX2 with FMA and F16C', /CPU는 이 엔진에 필요한 기능\(AVX2\)/],
    ['CUDA error cudaStreamSynchronize(st) at ncx_main.cu:1: unspecified launch failure', /그래픽 드라이버가 엔진의 요청을 처리하지 못했습니다/],
    ['strata-nemochonk failed its integrity check', /다시 보내면 엔진만 새로 받습니다/],
    ['no idea what happened', /모델을 올리지 못했습니다: .*engine ended while starting/],
  ];
  for (const [text, want] of cases) {
    process.env.FAKE_ST_FAIL = text;
    const r = await app.say(c.id, '하나');
    assert.match(r.error, want);
  }
  // 가상 메모리가 모자라면 파이썬이 DLL 을 못 읽는다: 엔진이 상한 것이 아니다
  process.env.FAKE_ST_FAIL = 'ImportError: DLL load failed while importing _regex: 이 작업을 완료하기 위한 페이징 파일이 너무 작습니다.';
  assert.match((await app.say(c.id, '하나')).error, /가상 메모리가 모자랍니다/);
  // 상한 것은 다음에 엔진만 새로 받게 한다. 아무 말 없이 끝나도 종료 코드로 안다(전용 파이썬의 DLL 이 없다)
  const { control, engines } = JSON.parse(fs.readFileSync(process.env.SLUAGENT_STRATA_CATALOG, 'utf8'));
  const marks = [control, engines.nemochonk.packs[0]].map((p) => path.join(tmp, 'home', 'st', 'marks', p.name + '.json'));
  fs.mkdirSync(path.dirname(marks[0]), { recursive: true });
  for (const [text, want] of [['strata-nemochonk failed its integrity check', /엔진만 새로 받습니다/], ['exit:3221225781', /엔진만 새로 받습니다/], ['exit:7', /모델을 올리지 못했습니다: 종료 코드 7/]]) {
    for (const f of marks) fs.writeFileSync(f, '{}');
    process.env.FAKE_ST_FAIL = text;
    assert.match((await app.say(c.id, '하나')).error, want);
    assert.deepStrictEqual([text, marks.map((f) => fs.existsSync(f))], [text, text === 'exit:7' ? [true, true] : [false, false]]);
  }
  delete process.env.FAKE_ST_FAIL;
});

ok('컨텍스트가 그래픽카드에 비해 너무 길거나 카드를 다른 프로그램이 쓰고 있으면, 읽기 전에 알린다', async () => {
  await unload();
  const n = starts().length;
  const long = await open(S, { ctx: 1048576 });
  assert.match((await app.say(long.id, '하나')).error, /컨텍스트 1024K 는 이 그래픽카드에 너무 깁니다/);
  process.env.SLUAGENT_STRATA_SMI = smi({ used: 13000 }); // 게임이 13GB 를 쓰는 중: 짧은 컨텍스트로도 안 되니 컨텍스트 탓을 하지 않는다
  for (const ctx of [0, 65536]) assert.match((await app.say((await open(S, { ctx })).id, '하나')).error, /그래픽카드 메모리가 모자라 모델을 올릴 수 없습니다/);
  process.env.SLUAGENT_STRATA_SMI = smi();
  assert.strictEqual(starts().length, n);
});

ok('RAM 이 모자라 일부를 SSD 에서 읽으면 답에 적어 둔다', async () => {
  await unload();
  process.env.FAKE_ST_SSD = '5';
  const c = await open();
  app.model = () => ({ content: 'ㅇ' });
  const r = await app.say(c.id, '하나');
  delete process.env.FAKE_ST_SSD;
  assert.strictEqual(Math.round(r.stats.ssd / 1024 ** 3), 8); // 22.54 − 9.8 − 5
  await unload();
});

ok('모델을 올리다가 PC 가 꺼졌으면: 한 번 알리고, 그다음에는 그래픽카드를 더 비워 두고 올린다', async () => {
  const c = await open();
  app.model = () => ({ content: 'ㅇ' });
  await app.say(c.id, '하나');
  assert.ok(!fs.existsSync(run('starting.json'))); // 답을 받았으면 표시를 지운다
  const keep = () => Number(starts().at(-1).conf.env.NCX_RESERVE_GIB);
  const before = keep();
  await unload();
  fs.writeFileSync(run('starting.json'), '{}'); // 표시가 남아 있다: 앱도 Windows 도 지울 틈 없이 꺼졌다
  const n = starts().length;
  const r = await app.say(c.id, '둘');
  assert.match(r.error, /PC가 꺼졌습니다/);
  assert.strictEqual(starts().length, n);
  const again = await app.say(c.id, '셋');
  assert.strictEqual(again.error, null);
  assert.strictEqual(Math.round((keep() - before) * 10), 10);
  // 세 번 무사히 올렸으면 원래대로 돌아간다
  for (const text of ['넷', '다섯', '여섯']) {
    await unload();
    assert.strictEqual((await app.say(c.id, text)).error, null);
  }
  assert.strictEqual(keep(), before);
  // 앱만 갑자기 사라진 것(작업 관리자로 끝냄 등)은 이것이 아니다: Windows 가 표시를 지운다
  const code = `require(${JSON.stringify(path.join(ROOT, 'src', 'main', 'strata', 'server'))}).begin('x'); console.log('ok'); setInterval(() => {}, 1000);`;
  const kid = require('child_process').spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => kid.stdout.once('data', r));
  const during = fs.existsSync(run('starting.json'));
  kid.kill();
  await new Promise((r) => kid.once('exit', r));
  assert.deepStrictEqual([during, fs.existsSync(run('starting.json'))], [true, false]);
});

// 앱이 보내는 크기의 사진 한 장(내용은 한 점짜리)
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const photo = () => {
  const bytes = () => new Uint8Array(Buffer.from(PNG, 'base64'));
  return { attachments: [{ kind: 'image', name: 'a.png', mime: 'image/png', w: 1536, h: 1152, data: bytes(), bytes: bytes() }] };
};
const sentPictures = () => chats().at(-1).messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === 'image_url').map((p) => p.image_url.url);

ok('그림을 붙이면 그림을 읽는 파일과 함께 다시 올린다', async () => {
  await unload();
  const c = await open();
  app.model = () => ({ content: '보입니다' });
  await app.say(c.id, '하나');
  const r = await app.say(c.id, '이게 뭐야?', photo());
  assert.deepStrictEqual([r.error, r.message && r.message.content], [null, '보입니다']);
  const s = starts().at(-1).conf;
  // 16GB 카드에는 자리가 된다: 그래픽카드로 읽고, 읽는 데 드는 만큼 더 비워 둔다. 그림은 줄이지 않는다
  assert.deepStrictEqual([s.nemochonk_vision, s.nemochonk_vision_device, s.env.NCX_RAM_KEEP_GIB, s.env.NCX_RESERVE_GIB], ['NemoChonk-Nano-95B-A7B-Vision.strata', 'gpu', '4', '4.71']);
  assert.ok(!('nemochonk_vision_ram_gib' in s) && !('engine_silence_s' in s)); // 오래 조용하면 멈춘 것이다
  const [on] = await app.engine.loaded();
  assert.strictEqual(((on.sizeVram / 1024 ** 3).toFixed(2)), (2.18 + 9.8 + 1.68).toFixed(2)); // 리소스 표시에 그림을 읽는 파일의 몫도 넣는다
  assert.deepStrictEqual(sentPictures(), ['data:image/png;base64,' + PNG]);
  // 그림 한 장(1536x1152)은 이 모델에서 2352 토큰이다
  const lease = await main('engine/server').acquire(S);
  const { promptSize } = main('strata');
  const media = [{ image: true, w: 1536, h: 1152, url: 'data:,' }];
  const n = (await promptSize(lease, [{ role: 'user', content: '뭐야', media }], [])) - (await promptSize(lease, [{ role: 'user', content: '뭐야' }], []));
  lease.release();
  assert.ok(n > 2100 && n < 2500, String(n));
});

ok('그래픽카드에 그림을 읽을 자리가 없으면 CPU 로 읽고, 그림은 줄여 보낸다', async () => {
  await unload();
  const card = process.env.SLUAGENT_STRATA_SMI;
  app.model = () => ({ content: '보입니다' });
  const said = [];
  const heard = app.next((e) => (e.ch === 'chat:status' && said.push(e.p.text), e.ch === 'chat:done'));
  try {
    process.env.SLUAGENT_STRATA_SMI = smi({ total: 10240, used: 900 }); // 10GB 카드: 비어 있어도 모자란다
    const c = await open();
    const r = await app.say(c.id, '이게 뭐야?', photo());
    await heard;
    assert.strictEqual(r.error, null);
    const s = starts().at(-1).conf;
    // 그림을 여러 장 읽는 동안에는 몇 분씩 조용하다: 서버가 죽은 줄 알고 끊지 않게 하고, RAM 도 더 비워 둔다
    assert.deepStrictEqual([s.nemochonk_vision_device, s.engine_silence_s, s.env.NCX_RAM_KEEP_GIB, s.nemochonk_vision_ram_gib > 1], ['cpu', 1800, '6', true]);
    assert.deepStrictEqual(sentPictures(), ['data:image/jpeg;base64,' + Buffer.from('1152x864').toString('base64')]);
    assert.ok(said.some((t) => /CPU로 읽습니다/.test(t)), said.join(' / '));
    // 저장해 둔 그림은 그대로다
    assert.deepStrictEqual([(await c.messages())[0].attachments[0].w, (await c.messages())[0].attachments[0].h], [1536, 1152]);
    await unload();
    // 16GB 카드를 게임이 쓰고 있다: 비워지기를 잠깐 기다려 보고 CPU 로 읽는다
    process.env.SLUAGENT_STRATA_SMI = smi({ used: 5500 });
    assert.strictEqual((await app.say(c.id, '다시', {})).error, null);
    assert.strictEqual(starts().at(-1).conf.nemochonk_vision_device, 'cpu');
    await unload();
    // 앞 모델을 막 내려서 메모리가 비는 중이다: 다 비워지면 그래픽카드로 읽는다
    process.env.SLUAGENT_STRATA_SMI = smi({ used: 9000 });
    setTimeout(() => (process.env.SLUAGENT_STRATA_SMI = smi({ used: 6000 })), 700);
    setTimeout(() => (process.env.SLUAGENT_STRATA_SMI = smi({ used: 1000 })), 1700);
    assert.strictEqual((await app.say(c.id, '또', {})).error, null);
    assert.strictEqual(starts().at(-1).conf.nemochonk_vision_device, 'gpu');
    await unload();
    // 12GB 카드: 올라가기는 해도 엔진이 컨텍스트를 4비트로 줄이는 자리다
    process.env.SLUAGENT_STRATA_SMI = smi({ total: 12288, used: 300 });
    assert.strictEqual((await app.say(c.id, '더', {})).error, null);
    assert.strictEqual(starts().at(-1).conf.nemochonk_vision_device, 'cpu');
    await unload();
    // 지난번에 올리다가 PC 가 꺼졌다: 겨우 그래픽카드로 읽느니, 더 비워 두고 CPU 로 읽는다
    process.env.SLUAGENT_STRATA_SMI = smi({ used: 2560 });
    assert.strictEqual((await app.say(c.id, '하나 더', {})).error, null);
    assert.strictEqual(starts().at(-1).conf.nemochonk_vision_device, 'gpu');
    await unload();
    fs.writeFileSync(run('careful.json'), JSON.stringify({ at: Date.now() }));
    assert.strictEqual((await app.say(c.id, '끝', {})).error, null);
    assert.strictEqual(starts().at(-1).conf.nemochonk_vision_device, 'cpu');
  } finally {
    process.env.SLUAGENT_STRATA_SMI = card;
    fs.rmSync(run('careful.json'), { force: true });
    await unload();
  }
});

const forgive = () => main('strata/server')._test?.forgive(); // 그림을 읽다가 실패한 횟수를 잊는다(앱이 뜬 뒤에 불러야 한다: 가짜 목록을 읽는다)
const where = () => starts().map((x) => x.conf.nemochonk_vision_device);

ok('그래픽카드로 그림을 읽다가 실패하면 CPU 로 바꿔 저절로 한 번 더 읽는다', async () => {
  await unload();
  forgive();
  let n = starts().length;
  app.model = () => ({ content: '보입니다' });
  try {
    // 올릴 때부터 안 되는 카드
    process.env.FAKE_ST_EYES = 'load';
    const c = await open();
    const r = await app.say(c.id, '이게 뭐야?', photo());
    assert.deepStrictEqual([r.error, r.message.content, where().slice(n)], [null, '보입니다', ['gpu', 'cpu']]);
    await unload();
    // 한 번 실패한 것은 그때뿐일 수 있다(다른 프로그램이 메모리를 썼다): 다음에 올릴 때는 다시 그래픽카드로. 이번에는 읽다가 실패한다
    process.env.FAKE_ST_EYES = 'read';
    n = starts().length;
    const said = [];
    const heard = app.next((e) => (e.ch === 'chat:status' && said.push(e.p.text), e.ch === 'chat:done'));
    const r2 = await app.say(c.id, '다시 봐 줘');
    await heard;
    assert.deepStrictEqual([r2.error, r2.message.content, where().slice(n)], [null, '보입니다', ['gpu', 'cpu']]);
    assert.ok(said.some((t) => /CPU로 다시 읽는 중/.test(t)), said.join(' / '));
    assert.strictEqual((await c.messages()).filter((m) => m.role === 'user').length, 2); // 질문이 겹쳐 저장되지 않는다
    // 두 번 실패한 카드: 이제 바로 CPU 로 읽는다
    await unload();
    n = starts().length;
    assert.strictEqual((await app.say(c.id, '또 봐 줘')).error, null);
    assert.deepStrictEqual(where().slice(n), ['cpu']);
    // CPU 로 읽다가도 실패하면 되풀이하지 않고 알린다
    await unload();
    process.env.FAKE_ST_EYES = 'never';
    n = starts().length;
    assert.match((await app.say(c.id, '한 번 더')).error, /그림을 읽다가 엔진이 멈췄습니다/);
    assert.deepStrictEqual(where().slice(n), ['cpu']);
  } finally {
    delete process.env.FAKE_ST_EYES;
    await unload();
    forgive();
  }
});

ok('여러 대화가 함께 그림을 묻다가 실패해도 저마다 CPU 로 다시 읽고, 한 번의 일은 한 번으로 센다', async () => {
  await unload();
  forgive();
  let n = starts().length;
  app.model = async (q) => {
    if (/길게/.test(JSON.stringify(q.messages.at(-1).content))) await pause(1500);
    return { content: '보입니다' };
  };
  try {
    process.env.FAKE_ST_EYES = 'read';
    const [a, b, c] = [await open(), await open(), await open()];
    const said = [];
    const heard = app.next((e) => (e.ch === 'chat:status' && e.p.sessionId === a.id && said.push(e.p.text), e.ch === 'chat:done' && e.p.sessionId === a.id));
    const all = await Promise.all([app.say(a.id, '이게 뭐야?', photo()), app.say(b.id, '이건 뭐야?', photo()), app.say(c.id, '길게 말해 줘')]);
    await heard;
    assert.deepStrictEqual(all.map((r) => [r.error, r.message.content]), Array(3).fill([null, '보입니다']));
    assert.ok(!said.some((t) => /컨텍스트/.test(t)), said.join(' / ')); // 기다리는 까닭을 틀리게 말하지 않는다
    delete process.env.FAKE_ST_EYES;
    await unload();
    n = starts().length;
    assert.strictEqual((await app.say(a.id, '다시')).error, null);
    assert.deepStrictEqual(where().slice(n), ['gpu']);
    // 다시 묻는 사이에 다른 모델이 먼저 그림을 읽어도, 다시 묻는 것은 CPU 로 읽는다
    await unload();
    forgive();
    process.env.FAKE_ST_EYES = 'read';
    const d = await open(S2);
    const two = await Promise.all([app.say(a.id, '또 다시'), pause(300).then(() => app.say(d.id, '저건 뭐야?', photo()))]);
    assert.deepStrictEqual(two.map((r) => r.error), [null, null]);
    // 같은 모델이 (더 긴 컨텍스트로) 그래픽카드로 읽게 다시 올라와 있어도 그렇다
    await unload();
    forgive();
    const e = await open(S, { ctx: 65536 });
    const same = await Promise.all([app.say(a.id, '한 번 더'), pause(300).then(() => app.say(e.id, '그건 뭐야?', photo()))]);
    assert.deepStrictEqual(same.map((r) => r.error), [null, null]);
    // 답이 나오기 시작한 뒤에 멈춘 것은 다시 묻지 않는다(두 답이 이어 붙는다)
    await unload();
    forgive();
    process.env.FAKE_ST_EYES = 'half';
    n = starts().length;
    const before = chats().length;
    const half = await app.say(a.id, '반만');
    assert.match(half.error, /그림을 읽다가 엔진이 멈췄습니다/);
    assert.deepStrictEqual([starts().length - n, chats().length - before], [1, 1]);
  } finally {
    delete process.env.FAKE_ST_EYES;
    await unload();
    forgive();
  }
});

ok('RAM 이 모자라 올리지 못한 것은 그림 탓이 아니다: CPU 로 바꿔 또 올려 보지 않고 바로 알린다', async () => {
  await unload();
  forgive();
  const n = starts().length;
  app.model = () => ({ content: '보입니다' });
  const c = await open();
  process.env.FAKE_ST_FAIL = 'std::bad_alloc';
  const r = await app.say(c.id, '이게 뭐야?', photo()).finally(() => delete process.env.FAKE_ST_FAIL);
  assert.match(r.error, /RAM이 모자라/);
  assert.strictEqual((await app.say(c.id, '다시')).error, null);
  assert.deepStrictEqual(where().slice(n), ['gpu', 'gpu']);
  // 그래픽카드가 모자란 것이면 CPU 로 읽게 해서 자리를 낸다. 그래도 모자라면 그렇게 알린다
  await unload();
  process.env.FAKE_ST_FAIL = 'VRAM budget too small';
  const r2 = await app.say(c.id, '또').finally(() => delete process.env.FAKE_ST_FAIL);
  assert.match(r2.error, /그래픽카드 메모리가 모자라/);
  assert.deepStrictEqual(where().slice(n + 2), ['gpu', 'cpu']);
  forgive();
  // 까닭을 남기지 않고 죽어도 CPU 로는 해 본다
  process.env.FAKE_ST_EYES = 'die';
  const r3 = await app.say(c.id, '그래도').finally(() => delete process.env.FAKE_ST_EYES);
  assert.strictEqual(r3.error, null);
  assert.deepStrictEqual(where().slice(n + 4), ['gpu', 'cpu']);
  forgive();
});

ok('순위표: 다른 모델과 같은 방법으로 점수를 매겨 끼우고, 지금 엔진이 못 읽는 같은 모델의 GGUF 는 뺀다', async () => {
  const { withModels } = main('strata');
  const it = (name, score, more) => ({ id: name, source: 'hf', name, score, rank: 0, arch: 'x', ...more });
  const data = { arena: { entries: [], top: { overall: 1500 } }, items: [it('A', 90), it('NemoChonk-Nano-95B-A7B-Preview-GGUF', 60, { noArch: true }), it('B', 5)], uncensored: [it('C', 80)] };
  const out = withModels(data);
  assert.deepStrictEqual(out.items.map((x) => [x.rank, x.name]), [[1, 'A'], [2, 'NemoChonk-Nano-95B-A7B'], [3, 'B']]);
  assert.strictEqual(out.items[1].scoreParts.basis, 'none');
  assert.deepStrictEqual(out.uncensored.map((x) => x.name), ['C', 'NemoChonk-Nano-95B-A7B-CHiPS-Abliterated']);
  data.items[1].noArch = false; // 엔진을 새 판으로 올린 PC 에서는 둘 다 보인다
  assert.strictEqual(withModels(data).items.length, 4);
  assert.strictEqual(data.items.length, 3); // 받은 것을 고치지 않는다
  assert.strictEqual((await app.call('recs:get')).data.items.filter((x) => x.source === 'strata').length, 1);
  // 리더보드에 다른 이름(Mistral 5 Nano)으로 실린 점수를 찾는다
  const ratings = { overall: 1358, coding: 1428 };
  const [m] = withModels({ arena: { entries: [{ name: 'Mistral 5 Nano (max)', key: 'mistral5nano', size: 0, ratings }], top: { overall: 1500 } }, items: [], uncensored: [] }).items;
  assert.deepStrictEqual([m.arena.overall, m.scoreParts.basis], [1358, 'arena']);
});

ok('그래픽카드를 알아내느라 엔진이 늦어도 순위는 바로 보여 주고, 다 된 것은 뒤에 보낸다', async () => {
  const { dressRecs } = app.engine;
  let go;
  app.engine.dressRecs = async (data) => (await new Promise((r) => (go = go || r)), dressRecs(data));
  const t0 = Date.now();
  const { data } = await Promise.race([app.call('recs:get'), new Promise((_, no) => setTimeout(() => no(new Error('엔진을 기다리느라 순위가 오지 않는다')), 4000))]);
  assert.ok(data.items.length > 20 && data.items.some((x) => x.source === 'strata') && Date.now() - t0 < 4000);
  const later = app.next('recs:data');
  app.engine.dressRecs = dressRecs;
  go();
  assert.ok((await later).items.length > 20);
});

(async () => {
  app = await start({ dir: tmp, models: [L, S, S2], vramMB: 24576 });
  let failed = 0;
  if (process.argv[2]) tests.splice(0, tests.length, ...tests.filter(([name]) => name.includes(process.argv[2])));
  for (const [name, fn] of tests) {
    const t0 = Date.now();
    try {
      await fn();
      console.log(`  ok   ${name} (${((Date.now() - t0) / 1000).toFixed(1)}초)`);
    } catch (e) {
      failed++;
      console.log('  FAIL ' + name + '\n       ' + String((e && e.stack) || e).split('\n').slice(0, 16).join('\n       '));
    }
    await app.reset();
  }
  const left = [...starts().map((s) => s.start), ...bodies().filter((p) => p !== process.pid)];
  await app.stop();
  // 이름까지 본다: 바쁜 PC 에서는 끝난 프로세스의 번호를 그새 다른 프로그램이 쓴다
  const alone = (await stillThere(left.map((pid) => ({ pid, exe: path.basename(process.execPath) })))).map((p) => p.pid);
  console.log(alone.length ? `  FAIL 앱을 끈 뒤에 남은 프로세스: ${alone}` : '  ok   앱을 끄면 엔진과 본체가 모두 끝난다');
  if (alone.length) failed++;
  console.log(`${failed ? '실패' : 'OK'}: ${tests.length + 1 - failed}/${tests.length + 1}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

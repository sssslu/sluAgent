// 생각 예산·2단계 답하기(src/main/engine/think.js) 시험. 엔진 없이 돈다.
//   node scripts/dev/test-think.js
const assert = require('assert');
const Think = require('../../src/main/engine/think');

let passed = 0;
const tests = [];
const ok = (name, fn) => tests.push([name, fn]);

// ---------- 예산 ----------
ok('예산: 답에 쓸 자리를 남긴다', () => {
  // 8K: 남은 자리 8100 → 답 30%(2430) → 생각 5670
  assert.strictEqual(Think.budget(8192, 60), 5670);
  // 32K: 답 자리는 4096 까지만, 생각은 12288 까지만
  assert.strictEqual(Think.budget(32768, 60), Think.THINK_MAX);
  assert.strictEqual(Think.budget(16384, 60), 16384 - 60 - 32 - 4096);
  // 아주 짧은 컨텍스트: 답 자리는 최소 768, 그래도 남은 자리의 절반을 넘지 않는다
  assert.strictEqual(Think.budget(2048, 60), 2048 - 60 - 32 - 768);
  assert.strictEqual(Think.budget(1024, 424), 284); // 남은 자리 568 → 답 284, 생각 284
  assert.strictEqual(Think.budget(4096, 5000), 0); // 이미 넘쳤으면 0
});

// ---------- 본문에 섞인 <think> ----------
const split = (chunks) => {
  let content = '';
  let thinking = '';
  const sp = Think.createSplitter((c) => {
    if (c.retract) content = '';
    content += c.content;
    thinking += c.thinking;
  });
  for (const c of chunks) sp.content(c);
  sp.flush();
  return { content, thinking, reopened: sp.reopened };
};
ok('나누기: 보통 본문은 그대로', () => {
  assert.deepStrictEqual(split(['안녕', '하세요 <think> 는 태그입니다']), { content: '안녕하세요 <think> 는 태그입니다', thinking: '', reopened: false });
  assert.deepStrictEqual(split(['\n\n', '답: 42']), { content: '\n\n답: 42', thinking: '', reopened: false });
  assert.deepStrictEqual(split(['<', 'b>굵게</b>']), { content: '<b>굵게</b>', thinking: '', reopened: false });
  assert.deepStrictEqual(split(['<thi']), { content: '<thi', thinking: '', reopened: false });
});
ok('나누기: <think> 로 시작하면 닫는 태그까지 생각으로', () => {
  assert.deepStrictEqual(split(['<think>\n다시 생각', '해 보자</think>\n\n답: 42']), { content: '답: 42', thinking: '\n다시 생각해 보자', reopened: true });
  // 태그가 조각 사이에 걸쳐 와도
  assert.deepStrictEqual(split(['\n<th', 'ink>가나', '다</thi', 'nk>', '\n', '끝']), { content: '\n끝', thinking: '가나다', reopened: true });
  // 닫지 않고 끝나면 전부 생각
  assert.deepStrictEqual(split(['<think>', '끝없이 </ 생각']), { content: '', thinking: '끝없이 </ 생각', reopened: true });
});

ok('나누기: 답을 쓰다가 줄 첫머리에서 다시 연 생각도 생각으로(DeepSeek R1 이 2단계에서 그랬다)', () => {
  assert.deepStrictEqual(split(['답의 앞부분\n', '<think>\n다시</think>\n', '뒷부분']), { content: '답의 앞부분\n뒷부분', thinking: '\n다시', reopened: false });
  assert.deepStrictEqual(split(['앞\n\n<thi', 'nk>가</think>나\n<think>다</think>라']), { content: '앞\n\n나\n라', thinking: '가다', reopened: false });
  // 글 속에서 태그를 언급한 것은 건드리지 않는다
  const quoted = '모델은 `<think>` 태그 안에\n생각을 씁니다. 닫는 태그는 </think> 입니다.';
  assert.deepStrictEqual(split([quoted]), { content: quoted, thinking: '', reopened: false });
});

ok('나누기: 여는 태그 없이 </think> 로 닫으면 그 앞의 본문은 생각으로 되돌린다', () => {
  // DeepSeek R1 8B 가 실제로 낸 모양: 혼잣말, 줄을 바꿔 </think>, 빈 줄, 진짜 답
  assert.deepStrictEqual(split(['Alright, let me think.\n\nYes, that adds up', ' correctly.\n</thi', 'nk>\n\nLet us break it down.']), {
    content: 'Let us break it down.',
    thinking: '\n\nAlright, let me think.\n\nYes, that adds up correctly.',
    reopened: false,
  });
  // 글 속(줄 중간)의 </think> 는 그대로 — 위의 "글 속에서 태그를 언급" 시험과 같은 규칙
  assert.strictEqual(split(['닫는 태그는 </think> 입니다.']).content, '닫는 태그는 </think> 입니다.');
});

ok('나누기: 코드 블록 안에 적힌 <think> 는 태그가 아니다(출력 예시를 보여 주는 답)', () => {
  const same = (text, chunks) => assert.deepStrictEqual(split(chunks || [text]), { content: text, thinking: '', reopened: false }, JSON.stringify(text));
  const fenced = '출력 예시:\n```\n<think>\n먼저 생각을 씁니다\n</think>\n그다음 답\n```\n끝';
  same(fenced);
  same(fenced, [...fenced]); // 한 글자씩 와도
  same(fenced, ['출력 예시:\n`', '``\n<thi', 'nk>\n먼저 생각을 씁니다\n</th', 'ink>\n그다음 답\n``', '`\n끝']); // 울타리와 태그가 조각에 걸쳐 와도
  same('~~~xml\n<think>\n~~~\n');
  same('  ```text\n  <think>\n  </think>\n  ```\n들여 쓴 블록');
  same('설명\n```\n</think>\n```\n'); // 여는 태그 없는 </think> 도 블록 안이면 되돌리지 않는다
  // 블록이 닫힌 뒤에 줄 첫머리에서 연 것은 진짜 생각이다
  assert.deepStrictEqual(split(['```\n<think>\n```\n<think>진짜</think>\n답']), { content: '```\n<think>\n```\n답', thinking: '진짜', reopened: false });
  // 네 개짜리 울타리 안의 세 개짜리 줄은 울타리를 닫지 못한다
  assert.deepStrictEqual(split(['````md\n```\n<think>\n```\n````\n<think>x</think>y']), { content: '````md\n```\n<think>\n```\n````\ny', thinking: 'x', reopened: false });
  // 한 줄 안에서 열고 닫은 ``` 는 울타리가 아니다
  assert.deepStrictEqual(split(['```a``` 는 글 속 코드\n<think>생각</think>\n답']), { content: '```a``` 는 글 속 코드\n답', thinking: '생각', reopened: false });
  // 아주 긴 한 줄(울타리 아님) 다음의 태그
  const long = 'x'.repeat(5000);
  assert.deepStrictEqual(split([long, '\n<think>가</think>나']), { content: long + '\n나', thinking: '가', reopened: false });
});

// ---------- 안내 붙이기 ----------
ok('안내: 마지막 사용자·도구 메시지에 덧붙인다', () => {
  const a = Think.withNotes([{ role: 'system', content: 's' }, { role: 'user', content: '질문' }], '생각 끝');
  assert.strictEqual(a.length, 2);
  assert.ok(a[1].content.startsWith('질문\n\n[Note from the app') && a[1].content.includes('<notes>\n생각 끝\n</notes>'));
  const b = Think.withNotes([{ role: 'user', content: 'q' }, { role: 'assistant', content: '', toolCalls: [{ id: '1', name: 'read_file', args: {} }] }, { role: 'tool', name: 'read_file', callId: '1', content: '파일 내용' }], '');
  assert.ok(b[2].role === 'tool' && b[2].content.startsWith('파일 내용\n\n[Note') && !b[2].content.includes('<notes>'));
  const c = Think.withNotes([{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }], 'n');
  assert.deepStrictEqual([c.length, c[2].role], [3, 'user']);
});
ok('생각 끝부분 자르기', async () => {
  const count = async (t) => t.length; // 글자 하나 = 토큰 하나
  assert.strictEqual(await Think.fitTail(count, '짧은 생각', 100), '짧은 생각');
  const long = 'x'.repeat(5000) + '결론은 42';
  const t = await Think.fitTail(count, long, 200);
  assert.ok(t.length <= 200 && t.endsWith('결론은 42') && t.startsWith('…'));
  assert.strictEqual(await Think.fitTail(count, long, 10), ''); // 자리가 거의 없으면 붙이지 않는다
  // 이모지 가운데에서 자르지 않는다(반쪽 글자가 섞인 요청은 엔진이 거절한다)
  for (const max of [201, 202, 203]) {
    const e = await Think.fitTail(count, 'x'.repeat(300) + '😀'.repeat(200), max);
    assert.ok(e.isWellFormed() && e.length <= max && e.endsWith('😀'), `max ${max}: ${e.length}`);
  }
});

// ---------- 요청 흐름 ----------
// 가짜 엔진: 요청마다 scripts[i](opts, emit, signal) 를 돌린다
function fake(scripts) {
  const calls = [];
  const request = async (o, onChunk, signal) => {
    const i = calls.length;
    calls.push(o);
    return scripts[i](o, onChunk, signal);
  };
  return { calls, request };
}
const collect = () => {
  const got = { content: '', thinking: '', status: [] };
  return { got, onChunk: (c) => ((got.content = (c.retract ? '' : got.content) + c.content), (got.thinking += c.thinking)), onStatus: (t) => got.status.push(t) };
};
const stats = (doneReason, evalTokens) => ({ doneReason, evalTokens, totalMs: 1000, promptTokens: 50, tokensPerSec: 4.4, loadMs: 0 });
const base = { ctx: 8192, messages: [{ role: 'user', content: '질문' }], thinks: true, toggle: false, think: undefined, countTokens: async (t) => t.length };

ok('생각하지 않는 모델·생각을 끈 대화: 그대로 한 번', async () => {
  for (const over of [{ thinks: false }, { think: false, toggle: true }]) {
    const f = fake([async (o, emit) => (emit({ content: '답', thinking: '' }), { stats: stats('stop', 1), toolCalls: [] })]);
    const c = collect();
    const r = await Think.run({ ...base, ...over, request: f.request, ...c });
    assert.strictEqual(f.calls.length, 1);
    assert.strictEqual(f.calls[0].budget, undefined);
    assert.deepStrictEqual([c.got.content, r.stats.doneReason, r.stats.answerNow], ['답', 'stop', undefined]);
  }
});
ok('예산 안에서 답까지 나오면 한 번으로 끝', async () => {
  const f = fake([
    async (o, emit) => {
      emit({ content: '', thinking: '생각…' });
      emit({ content: '답: 42', thinking: '' });
      return { stats: stats('stop', 900), toolCalls: [] };
    },
  ]);
  const c = collect();
  const r = await Think.run({ ...base, request: f.request, ...c });
  assert.strictEqual(f.calls.length, 1);
  assert.ok(f.calls[0].budget > 5000 && f.calls[0].budget < 5700 && f.calls[0].budgetMessage);
  assert.deepStrictEqual([c.got.thinking, c.got.content, r.stats.answerNow, c.got.status.length], ['생각…', '답: 42', undefined, 0]);
});
ok('사용자가 겪은 일: 생각만 하다 컨텍스트가 차면, 생각 끝부분을 붙여 바로 답하게 다시 보낸다', async () => {
  const f = fake([
    async (o, emit) => {
      emit({ content: '', thinking: '아주 긴 생각 … 결론은 42' });
      return { stats: stats('length', 8129), toolCalls: [] };
    },
    async (o, emit) => {
      emit({ content: '답은 42입니다.', thinking: '' });
      return { stats: stats('stop', 20), toolCalls: [] };
    },
  ]);
  const c = collect();
  const r = await Think.run({ ...base, toggle: true, think: true, request: f.request, ...c });
  assert.strictEqual(f.calls.length, 2);
  assert.deepStrictEqual([f.calls[1].budget, f.calls[1].think], [0, false]); // 생각 없이
  assert.ok(f.calls[1].messages[0].content.includes('<notes>\n아주 긴 생각 … 결론은 42\n</notes>'));
  assert.strictEqual(base.messages[0].content, '질문'); // 원래 메시지는 건드리지 않는다
  assert.deepStrictEqual([c.got.thinking, c.got.content], ['아주 긴 생각 … 결론은 42', '답은 42입니다.']);
  assert.deepStrictEqual([r.stats.doneReason, r.stats.answerNow, r.stats.evalTokens, c.got.status.length], ['stop', true, 8149, 1]);
});
ok('생각을 닫자마자 본문에서 <think> 를 다시 여는 모델(DeepSeek R1): 끊고 바로 답하게 다시 보낸다', async () => {
  let aborted = false;
  const f = fake([
    (o, emit, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => ((aborted = true), reject(Object.assign(new Error('중지됨'), { name: 'AbortError' }))));
        emit({ content: '', thinking: '첫 생각' });
        emit({ content: '<think>\n다시', thinking: '' });
        emit({ content: ' 생각', thinking: '' }); // 끊긴 뒤라 오지 않아야 하지만 와도 본문이 되면 안 된다
      }),
    async (o, emit) => (emit({ content: '답', thinking: '' }), { stats: stats('stop', 5), toolCalls: [] }),
  ]);
  const c = collect();
  const r = await Think.run({ ...base, request: f.request, ...c });
  assert.ok(aborted);
  assert.strictEqual(f.calls.length, 2);
  assert.deepStrictEqual([f.calls[1].budget, f.calls[1].think], [0, undefined]); // 끌 수 없는 모델은 예산 0 만
  assert.ok(f.calls[1].messages[0].content.includes('첫 생각'));
  assert.deepStrictEqual([c.got.content, r.stats.answerNow], ['답', true]);
  assert.ok(c.got.thinking.startsWith('첫 생각') && !c.got.content.includes('think'));
});
ok('엔진이 생각을 떼어 주지 못한 모델: 본문의 <think> 는 생각으로 돌리고 끊지 않는다', async () => {
  const f = fake([
    async (o, emit) => {
      emit({ content: '<think>생각</think>', thinking: '' });
      emit({ content: '답', thinking: '' });
      return { stats: stats('stop', 5), toolCalls: [] };
    },
  ]);
  const c = collect();
  await Think.run({ ...base, request: f.request, ...c });
  assert.strictEqual(f.calls.length, 1);
  assert.deepStrictEqual([c.got.thinking, c.got.content], ['생각', '답']);
});
ok('본문에서 혼잣말을 하다 </think> 로 닫고 답한 경우: 혼잣말은 생각으로, 다시 보내지 않는다', async () => {
  const f = fake([
    async (o, emit) => {
      emit({ content: '', thinking: '첫 생각' });
      emit({ content: '음, 다시 따져 보면…\n', thinking: '' });
      emit({ content: '</think>\n\n답: 42', thinking: '' });
      return { stats: stats('stop', 30), toolCalls: [] };
    },
  ]);
  const c = collect();
  const r = await Think.run({ ...base, request: f.request, ...c });
  assert.strictEqual(f.calls.length, 1);
  assert.deepStrictEqual([c.got.content, c.got.thinking, r.stats.answerNow], ['답: 42', '첫 생각\n\n음, 다시 따져 보면…', undefined]);
});
ok('답이 조금이라도 나왔거나 도구를 불렀으면 다시 보내지 않는다', async () => {
  for (const first of [
    async (o, emit) => (emit({ content: '', thinking: '생각' }), emit({ content: '답의 앞부분', thinking: '' }), { stats: stats('length', 9), toolCalls: [] }),
    async (o, emit) => (emit({ content: '', thinking: '생각' }), { stats: stats('length', 9), toolCalls: [{ name: 'read_file', args: {} }] }),
  ]) {
    const f = fake([first]);
    const r = await Think.run({ ...base, request: f.request, ...collect() });
    assert.deepStrictEqual([f.calls.length, r.stats.doneReason, r.stats.answerNow], [1, 'length', undefined]);
  }
});
ok('사용자가 중지하면 다시 보내지 않고 중지로 끝난다', async () => {
  const ctrl = new AbortController();
  const f = fake([
    (o, emit, signal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('중지됨'), { name: 'AbortError' })));
        emit({ content: '', thinking: '생각' });
        setTimeout(() => ctrl.abort(), 10);
      }),
  ]);
  await assert.rejects(Think.run({ ...base, request: f.request, signal: ctrl.signal, ...collect() }), { name: 'AbortError' });
  assert.strictEqual(f.calls.length, 1);
});
ok('토큰을 세지 못해도 글자 수로 어림해 계속한다', async () => {
  const f = fake([async (o, emit) => (emit({ content: '답', thinking: '' }), { stats: stats('stop', 1), toolCalls: [] })]);
  await Think.run({
    ...base,
    countTokens: async () => {
      throw new Error('엔진이 대답하지 않음');
    },
    request: f.request,
    ...collect(),
  });
  assert.ok(f.calls[0].budget > 5000);
});

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
    } catch (e) {
      console.error('실패: ' + name + '\n   ' + ((e && e.stack) || e));
      process.exitCode = 1;
    }
  }
  console.log(process.exitCode ? `${passed}/${tests.length} 통과` : `OK: 생각 예산 ${tests.length}가지 확인 (예산 계산, 본문의 <think> 나누기와 코드 블록, 안내 붙이기, 다시 보내는 조건 7가지, 중지, 토큰 세기 실패)`);
})();

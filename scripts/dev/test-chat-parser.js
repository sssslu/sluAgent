// 확인: engine/chat.js 의 스트림 해석기가 실제 엔진에서 받아 둔 응답(scripts/dev/fixtures)을 제대로 읽는가. 엔진을 띄우지 않는다.
//   node scripts/dev/test-chat-parser.js
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { createParser, toOpenAI, explain, shortId } = require('../../src/main/engine/chat');

const FX = path.join(__dirname, 'fixtures');
function parse(name, chunkSize = 0) {
  const text = fs.readFileSync(path.join(FX, name), 'utf8');
  let content = '';
  let thinking = '';
  const p = createParser((c) => {
    content += c.content;
    thinking += c.thinking;
  });
  // 조각이 아무 데서나 잘려 와도 같아야 한다
  if (chunkSize) for (let i = 0; i < text.length; i += chunkSize) p.push(text.slice(i, i + chunkSize));
  else p.push(text);
  return { content, thinking, ...p.result() };
}

const plain = parse('chat-plain.sse');
assert.ok(plain.thinking.length > 20 && plain.content.includes('42'), '생각/본문 분리');
assert.strictEqual(plain.stats.evalTokens, 244);
assert.strictEqual(plain.stats.promptTokens, 37);
assert.ok(plain.stats.tokensPerSec > 50 && plain.done && plain.finish === 'stop' && plain.toolCalls.length === 0);
assert.deepStrictEqual(parse('chat-plain.sse', 7), plain, '7바이트씩 잘라 넣어도 같은 결과');

const noThink = parse('chat-nothink.sse');
assert.ok(!noThink.thinking && /안녕/.test(noThink.content));
assert.strictEqual(noThink.stats.promptTokens, 31, '캐시된 토큰도 합쳐야 한다(17 + 14)');

const tool = parse('chat-tool.sse', 13);
const calls = (r) => r.toolCalls.map(({ id, ...c }) => c); // 엔진이 붙인 id 를 뺀 나머지
assert.deepStrictEqual(calls(tool), [{ name: 'web_search', args: { query: 'latest stable Python version' } }]);
assert.match(tool.toolCalls[0].id, /^\w{8,}$/); // 엔진이 붙인 id 도 돌려준다
assert.strictEqual(tool.stats.doneReason, 'stop');

const usage = parse('chat-usage.sse');
assert.strictEqual(usage.stats.evalTokens, 15);

assert.strictEqual(parse('chat-length.sse').stats.doneReason, 'length');

const aborted = parse('chat-abort.sse');
assert.ok(!aborted.done && !aborted.finish, '중간에 끊긴 응답은 끝난 것으로 보지 않는다');

// 깨진 도구 인자
const bad = createParser(() => {});
bad.push('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"x","type":"function","function":{"name":"read_file","arguments":"{\\"path\\": "}}]}}]}\n\n');
bad.push('data: {"choices":[{"finish_reason":"tool_calls","index":0,"delta":{}}]}\n\ndata: [DONE]\n\n');
assert.deepStrictEqual(calls(bad.result()), [{ name: 'read_file', args: {}, badArgs: '{"path":' }]);

// 두 개를 한꺼번에 부르는 경우
const two = createParser(() => {});
two.push('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"list_dir","arguments":"{}"}},{"index":1,"id":"b","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}}]}}]}\n\n');
assert.deepStrictEqual(calls(two.result()), [{ name: 'list_dir', args: {} }, { name: 'read_file', args: { path: 'a.txt' } }]);

// 스트림 도중 오류
const midErr = createParser(() => {});
midErr.push('data: {"error":{"code":500,"message":"boom","type":"server_error"}}\n\n');
assert.ok(/boom/.test(midErr.result().error.message));

// 컨텍스트 초과(스트림 시작 전에 400 으로 온다)
const over = explain(400, fs.readFileSync(path.join(FX, 'chat-overflow.sse'), 'utf8'));
assert.strictEqual(over.code, 'context');
assert.ok(over.message.includes('9033') && over.message.includes('4096'));

// 메시지 변환
const msgs = toOpenAI([
  { role: 'system', content: 's' },
  { role: 'user', content: 'u' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'aaaa-1', name: 'web_search', args: { query: 'q' } }] },
  { role: 'tool', name: 'web_search', callId: 'aaaa-1', content: 'r' },
  { role: 'assistant', content: '', toolCalls: [] },
  { role: 'assistant', content: '답', toolCalls: [] },
]);
assert.strictEqual(msgs.length, 5, '내용도 호출도 없는 메시지는 뺀다');
assert.deepStrictEqual(msgs[2], { role: 'assistant', content: null, tool_calls: [{ id: shortId('aaaa-1'), type: 'function', function: { name: 'web_search', arguments: '{"query":"q"}' } }] });
assert.deepStrictEqual(msgs[3], { role: 'tool', tool_call_id: shortId('aaaa-1'), content: 'r' });
assert.ok(/^c[0-9a-f]{8}$/.test(shortId('anything')));

// 반쪽짜리 글자(긴 글을 글자 수로 자르다 이모지 가운데가 잘린 것)는 보내기 전에 바꾼다 — 그대로 보내면 엔진이 요청을 거절한다
const half = '잘린 글 😀'.slice(0, -1);
assert.ok(!half.isWellFormed());
const fixed = toOpenAI([
  { role: 'system', content: half },
  { role: 'user', content: half },
  { role: 'assistant', content: half, toolCalls: [{ id: 'x', name: 'write_file', args: { path: 'a.txt', content: half, list: [half] } }] },
  { role: 'tool', name: 'write_file', callId: 'x', content: half },
]);
const sent = JSON.stringify(fixed);
assert.ok(!/\\ud83d/i.test(sent) && sent.isWellFormed(), sent);
assert.ok(fixed.every((m) => m.content === '잘린 글 �'));
assert.deepStrictEqual(JSON.parse(fixed[2].tool_calls[0].function.arguments), { path: 'a.txt', content: '잘린 글 �', list: ['잘린 글 �'] });
assert.strictEqual(toOpenAI([{ role: 'user', content: '멀쩡한 글 😀' }])[0].content, '멀쩡한 글 😀');
console.log('OK: 스트림 해석 11가지 확인 (생각·본문, 잘린 조각, 캐시 토큰, 도구 호출, 사용량, 길이 제한, 끊김, 깨진 인자, 다중 호출, 도중 오류, 컨텍스트 초과) + 메시지 변환(반쪽 글자 포함)');

// 확인: 에이전트는 그래픽카드 메모리가 24GB 이상인 PC 에서만(shared/fit.js 의 agentOk).
// 작은 PC 에서는 예전에 에이전트를 켜 둔 대화도 파일 도구 없이 보통 대화로 이어지고, 웹 검색은 그대로 된다.
//   node scripts/dev/test-agent-gate.js        진짜 main.js 를 창 없이 돌린다(엔진은 가짜, 인터넷 · GPU 를 쓰지 않는다)
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { start } = require('./main-harness');
const Fit = require('../../src/shared/fit');

const GiB = 1024 ** 3;
const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'agent-gate-test-' + process.pid);
const M = 'test/model-a:1';
const ok = (name) => console.log('  ✓ ' + name);

(async () => {
  let bad = 1;
  let app = null;
  try {
    const pc = (gb) => ({ accel: gb ? { vramBytes: gb * GiB } : null });
    assert.deepStrictEqual([0, 8, 12, 16, 20, 23.99, 24, 32, 48].map((gb) => Fit.agentOk(pc(gb))), [false, false, false, false, false, true, true, true, true]);
    assert.strictEqual(Fit.agentOk(null), false);
    ok('24GB 부터(23.99GiB 로 잡히는 카드 포함), 그래픽카드가 없거나 아직 모르면 아니다');

    app = await start({ dir: tmp, models: [M], vramMB: 16384 });
    const work = path.join(tmp, 'work');
    fs.mkdirSync(work);
    const toolsOf = (req) => (req.tools || []).map((t) => (t.function ? t.function.name : t));
    app.model = () => ({ content: '보통 답' });

    // 예전 버전에서(또는 큰 PC 에서) 에이전트를 켜 둔 대화
    const a = await app.call('sessions:create', M, { agent: { enabled: true, cwd: work } });
    await app.say(a.id, '이 폴더를 정리해 줘');
    const plain = app.requests.at(-1);
    assert.deepStrictEqual(toolsOf(plain), []);
    assert.ok(!JSON.stringify(plain.messages).includes(work), '작업 폴더를 모델에게 알리지 않는다');
    assert.strictEqual((await app.call('sessions:get', a.id)).messages.at(-1).content, '보통 답');
    ok('16GB: 에이전트를 켜 둔 대화도 파일 도구 없이 답한다');

    fs.rmdirSync(work);
    await app.say(a.id, '계속');
    assert.strictEqual((await app.call('sessions:get', a.id)).messages.at(-1).content, '보통 답');
    ok('16GB: 작업 폴더가 없어졌어도 대화는 막히지 않는다');

    const w = await app.call('sessions:create', M, { agent: { enabled: true, cwd: work, web: true } });
    await app.say(w.id, '찾아 줘');
    assert.deepStrictEqual(toolsOf(app.requests.at(-1)).sort(), ['web_fetch', 'web_search']);
    ok('16GB: 웹 검색은 그대로 된다(파일 · 명령 도구는 없다)');

    assert.strictEqual((await app.call('sessions:get', w.id)).agent.enabled, true);
    ok('켜 두었다는 기록은 지우지 않는다(그래픽카드를 바꾸면 다시 된다)');
    bad = 0;
  } catch (e) {
    console.log('  NG  ' + String(e.stack || e).split('\n').slice(0, 14).join('\n'));
  } finally {
    if (app) await app.stop().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
  console.log(bad ? 'FAIL' : 'OK');
  process.exit(bad);
})();

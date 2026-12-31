// 확인: 앱을 닫자마자 다시 켜면 다시 뜬다. 정리하는 중에 켰든, 정리가 끝나고 프로세스가 사라지기 직전에 켰든 꼭 한 번.
//   node scripts/dev/test-quit.js        진짜 main.js 를 창 없이 돌린다(엔진은 가짜). 경우마다 따로 띄운다
// 진짜 앱으로 보려면 scripts/dev/reopen.js (드물게만 걸리는 틈이라 여러 번 돌려야 보인다)
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFile } = require('child_process');

// 경우 → [언제 다시 켰는가, 다시 띄우는 횟수]. close: 창이 닫히는 사이, work: 정리하는 중, after: 정리가 끝난 뒤(app.quit 을 부른 다음)
const CASES = {
  none: ['다시 켜지 않으면 띄우지 않는다', [], 0],
  close: ['창이 닫히는 사이(정리를 시작하기 전)에 다시 켜도 띄운다', ['close'], 1],
  busy: ['만드는 중이라 닫지 않고 물어보는 창은, 다시 켜면 그 창이 앞으로 나온다', ['close'], 0],
  work: ['정리하는 중에 다시 켜면 다 끝난 뒤 한 번 띄운다', ['work'], 1],
  after: ['정리가 끝난 직후(프로세스가 사라지기 전)에 다시 켜도 띄운다', ['after'], 1],
  many: ['여러 번 눌러도 한 번만 띄운다', ['work', 'work', 'after', 'after'], 1],
};

async function one(name) {
  const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', `quit-test-${name}-${process.pid}`);
  const { start, main } = require('./main-harness');
  const media = main('media');
  const init = media.init;
  let onQueue;
  media.init = (o) => ((onQueue = o.onQueue), init(o));
  const app = await start({ dir: tmp, models: ['t/a:1'] });
  app.model = () => ({ content: '답' });
  const { id } = await app.call('sessions:create', 't/a:1', { agent: { enabled: false, cwd: '' } });
  await app.say(id, '하나'); // 모델이 올라가 있어야 정리할 것이 있다
  const e = app.electron.app;
  const launched = [];
  e.relaunch = (o) => launched.push(o.args);
  const again = (when) => CASES[name][1].filter((x) => x === when).forEach(() => e.emit('second-instance'));
  // 창 닫기: 만드는 중이 아니면 막지 않는다(그러면 창이 없어지고 끄기가 시작된다)
  const shown = [];
  Object.assign(app.win, { isMinimized: () => false, show: () => shown.push('show'), focus() {} });
  if (name === 'busy') onQueue({ active: true, waiting: 3, troubles: [], reason: '' });
  let kept = false;
  app.win.emit('close', { preventDefault: () => (kept = true) });
  assert.strictEqual(kept, name === 'busy');
  shown.length = 0;
  again('close');
  assert.deepStrictEqual(shown, name === 'busy' ? ['show'] : []);
  const stopping = app.stop();
  again('work');
  const early = launched.length;
  await stopping;
  again('after');
  assert.strictEqual(early, 0, '정리가 끝나기 전에는 띄우지 않는다(엔진이 아직 살아 있다)');
  assert.strictEqual(launched.length, CASES[name][2]);
  assert.ok(launched.every((a) => Array.isArray(a) && !a.includes('--updated')));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

const only = process.argv[2];
if (only) {
  one(only).then(
    () => process.exit(0),
    (e) => (console.error(String(e.stack || e).split('\n').slice(0, 8).join('\n')), process.exit(1))
  );
} else {
  // 셋씩 함께 돌린다
  const list = Object.entries(CASES);
  let bad = 0;
  const lane = async () => {
    for (let c; (c = list.shift()); ) {
      const [name, [title]] = c;
      const [e, , err] = await new Promise((r) => execFile(process.execPath, [__filename, name], { encoding: 'utf8', timeout: 60000 }, (...a) => r(a)));
      if (e) bad++;
      console.log((e ? '  NG  ' : '  ✓ ') + title + (e ? '\n' + (err || e.message) : ''));
    }
  };
  Promise.all([lane(), lane(), lane()]).then(() => {
    console.log(bad ? `FAIL: ${bad}` : 'OK');
    process.exit(bad ? 1 : 0);
  });
}

// 시험: 앱 설정 파일(settings.json) 읽고 쓰기 — 읽지 못하는 파일을 만났을 때 원래 내용을 잃지 않는지.
// (웹 검색 키 암호화는 Electron 안에서만 되므로 여기서는 보지 않는다.)
//   node scripts/dev/test-settings.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'settings-test-' + Date.now());
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
const settings = require('../../src/main/settings');

// 다른 프로그램(백신 · 백업)이 잡고 있는 것처럼 연다: 닫을 때까지 아무도 이 파일을 열지 못한다(libuv 의 UV_FS_O_EXLOCK — 공유 없이 열기)
const grab = (file) => fs.openSync(file, fs.constants.O_RDWR | 0x10000000);
let n = 0;
const ok = (name, fn) => {
  const dir = path.join(tmp, String(++n));
  fs.mkdirSync(dir, { recursive: true });
  fn(dir, path.join(dir, 'settings.json'));
  console.log('  ✓ ' + name);
};

try {
  ok('처음 실행: 파일이 없으면 기본값, 저장하면 생긴다', (dir, file) => {
    settings.init(dir);
    assert.strictEqual(settings.get('engine', 'none'), 'none');
    settings.set('engine', { kvType: 'q8_0' });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { engine: { kvType: 'q8_0' } });
    assert.deepStrictEqual(fs.readdirSync(dir), ['settings.json']); // 임시 파일이 남지 않는다
  });
  ok('저장해 둔 값을 다시 읽는다(메모장이 붙인 BOM 이 있어도)', (dir, file) => {
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ engineVariant: 'vulkan', engine: { idleMinutes: 0 } }), 'utf8');
    settings.init(dir);
    assert.strictEqual(settings.get('engineVariant'), 'vulkan');
    assert.strictEqual(settings.get('engine').idleMinutes, 0);
    assert.ok(!fs.existsSync(file + '.bad'));
  });
  ok('읽지 못하는 파일: 기본값으로 시작하고, 원래 내용은 옆에 남겨 둔다', (dir, file) => {
    const broken = '{ "engineVariant": "vulkan", "webSearch": { "keyEnc": "QUJD" ';
    fs.writeFileSync(file, broken, 'utf8');
    settings.init(dir);
    assert.strictEqual(settings.get('engineVariant', 'auto'), 'auto');
    assert.strictEqual(fs.readFileSync(file + '.bad', 'utf8'), broken);
    // 그 뒤에 설정을 저장해도(파일을 덮어써도) 남겨 둔 것은 그대로다
    settings.set('engine', { kvType: 'f16' });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { engine: { kvType: 'f16' } });
    assert.strictEqual(fs.readFileSync(file + '.bad', 'utf8'), broken);
  });
  ok('설정이 아닌 내용(배열, null)도 읽지 못하는 파일로 다룬다', (dir, file) => {
    for (const text of ['[1,2]', 'null', '']) {
      fs.writeFileSync(file, text, 'utf8');
      settings.init(dir);
      assert.strictEqual(settings.get('engine', 'none'), 'none');
      assert.strictEqual(fs.readFileSync(file + '.bad', 'utf8'), text);
      settings.set('x', 1); // 배열에 값을 붙이다가 저장이 조용히 사라지는 일이 없어야 한다
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { x: 1 });
    }
  });
  ok('다른 프로그램이 잠깐 잡고 있어 읽지 못한 파일: 기본값으로 덮어쓰지 않고, 다음에 켜면 그대로 읽는다', (dir, file) => {
    const kept = JSON.stringify({ engineVariant: 'vulkan', webSearch: { keyEnc: 'QUJD' } });
    fs.writeFileSync(file, kept, 'utf8');
    const fd = grab(file);
    settings.init(dir);
    fs.closeSync(fd);
    assert.strictEqual(settings.get('engineVariant', 'auto'), 'auto'); // 이번에는 모르므로 기본값으로 돈다
    settings.set('engine', { kvType: 'q8_0' }); // 엔진 설정이 없으면 앱이 켜자마자 기본값을 적는다
    assert.deepStrictEqual(settings.get('engine'), { kvType: 'q8_0' });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), kept, '읽지 못한 설정을 기본값으로 덮어썼다');
    assert.deepStrictEqual(fs.readdirSync(dir), ['settings.json']);
    settings.init(dir);
    assert.strictEqual(settings.get('engineVariant'), 'vulkan');
    settings.set('engine', { kvType: 'f16' }); // 읽은 뒤에는 저장도 된다
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...JSON.parse(kept), engine: { kvType: 'f16' } });
  });
  console.log(`\nOK: 설정 파일 ${n}가지 확인`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 확인: 받다 만 파일 치우기(src/main/stale.js) — 한 달 넘게 손대지 않은 조각만 지우고, 설치된 모델과 요즘 받던 것은 그대로 둔다.
//   node scripts/dev/test-stale.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'stale-test-' + process.pid);
process.env.SLUAGENT_HOME = tmp;
const { clean } = require('../../src/main/stale');

const DAY = 24 * 3600 * 1000;
const at = (rel) => path.join(tmp, ...rel.split('/'));
const put = (rel, days, size = 100) => {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), Buffer.alloc(size));
  const t = new Date(Date.now() - days * DAY);
  fs.utimesSync(at(rel), t, t);
};
const left = () =>
  fs
    .readdirSync(tmp, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(tmp, path.join(e.parentPath || e.path, e.name)).split(path.sep).join('/'))
    .sort();

(async () => {
  try {
    assert.strictEqual(await clean(), 0, '폴더가 아예 없는 PC');

    const gone = ['models/downloads/a.gguf.part', 'models/downloads/a.gguf.part.json', 'models/downloads/whole.gguf', 'media/downloads/b.safetensors.part', 'st/models/nemochonk/big.gguf.part', 'st/models/nemochonk/big.gguf.part.json', 'st/dl/pack.tar.gz.part', 'engine/builds/.download/cuda.zip', 'media/engines/sd/.download/sd.zip.part'];
    for (const f of gone) put(f, 40);
    put('models/downloads/lost.gguf.part.json', 40); // 조각은 없고 메모만 남았다
    // 요즘 받던 것: 메모는 받기 시작할 때만 적으므로 오래됐어도, 조각이 자라고 있으면 그대로 둔다
    put('models/downloads/now.gguf.part', 2);
    put('models/downloads/now.gguf.part.json', 41);
    put('st/models/nemochonk/now.gguf.part', 29);
    // 설치된 것: 아무리 오래됐어도 건드리지 않는다
    put('st/models/nemochonk/model.gguf', 400);
    put('models/store/x/model.gguf', 400);
    put('media/models/sd/y.safetensors', 400);
    put('engine/builds/b1/llama-server.exe', 400);

    const freed = await clean();
    assert.deepStrictEqual(left(), ['engine/builds/b1/llama-server.exe', 'media/models/sd/y.safetensors', 'models/downloads/now.gguf.part', 'models/downloads/now.gguf.part.json', 'models/store/x/model.gguf', 'st/models/nemochonk/model.gguf', 'st/models/nemochonk/now.gguf.part']);
    assert.ok(freed >= 700 && freed <= 1000, String(freed));
    assert.strictEqual(await clean(), 0, '두 번째에는 할 일이 없다');

    // 다른 프로그램이 잡고 있어 못 지우는 것은 기다리지 않는다(창이 뜨기 전에 하는 일이다). 다음에 켤 때 지운다
    const fsp = require('fs/promises');
    const rm = fsp.rm;
    let tries = 0;
    put('st/dl/held.zip.part', 40);
    put('st/dl/held.zip.part.json', 40);
    fsp.rm = async () => {
      tries++;
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    };
    assert.deepStrictEqual([await clean(), tries], [0, 1]);
    fsp.rm = rm;
    assert.deepStrictEqual([await clean(), left().some((f) => /held/.test(f))], [100, false]);
    console.log('OK: 한 달 넘은 조각만 지운다(큰 모델 · 엔진 꾸러미 포함), 요즘 받던 것과 설치된 것은 그대로');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => {
  console.log('FAIL: ' + (e.stack || e));
  process.exit(1);
});

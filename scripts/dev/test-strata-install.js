// 확인: Strata 모델 설치 · 취소 · 이어받기 · 제거와 엔진 꾸러미(src/main/strata/{runtime,install,store}.js).
// 가짜 서버 · 작은 가짜 꾸러미로 한다. 인터넷 · GPU 를 쓰지 않는다.
//   node scripts/dev/test-strata-install.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { runner } = require('./media-fakes');
const { make, smi } = require('./strata-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'strata-install-test-' + process.pid);
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
// Windows 가 아는 그래픽카드(nvidia-smi 의 답과는 따로다)
process.env.SLUAGENT_FAKE_HW = path.join(tmp, 'hw.json');
const seenByWindows = (gpus) => (fs.mkdirSync(tmp, { recursive: true }), fs.writeFileSync(process.env.SLUAGENT_FAKE_HW, JSON.stringify({ gpus, ramMB: 32768, cpu: { name: 'Test', cores: 8, threads: 16 } })));
seenByWindows([{ name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia', vramMB: 16376 }]);
const S = 'strata/NemoChonk-Nano-95B-A7B:IQ2_XXS';
const B = 'strata/NemoChonk-Nano-95B-A7B:IQ3_S';
const F = 'strata/NemoChonk-Nano-95B-A7B-Free:Compact';
const at = (...p) => path.join(process.env.SLUAGENT_HOME, 'st', ...p);
const tree = (dir = at()) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(at(), path.join(e.parentPath, e.name)).split(path.sep).join('/')).sort() : []);
const models = () => tree(at('models')).map((f) => f.slice('models/nemochonk/'.length));
const T = runner('test-strata-install');

(async () => {
  const f = await make(path.join(tmp, 'fakes'));
  const { cancel } = require('../../src/main/abort');
  const runtime = require('../../src/main/strata/runtime');
  const strata = require('../../src/main/strata');
  const card = (driver, cap, gib = 16) => ({ index: 0, driver, cap, vramBytes: gib * 1024 ** 3, name: 'GPU' });
  const packs = () => ['control-1.zip', 'engine-new.tar.gz', 'engine-old.tar.gz'].map((n) => f.rel.hits.get(n) || 0);
  const clear = async () => {
    for (const m of await strata.list()) await strata.remove(m.name);
    f.rel.hits.clear();
    f.hf.hits.clear();
    f.rel.ranges.length = f.hf.ranges.length = 0;
    Object.assign(f.hf.opts, { slowMs: 0, corrupt: null });
    f.rel.opts.slowMs = 0;
  };

  await T.test('이 PC 에서 되는가: 드라이버와 카드에 맞는 꾸러미를 고르고, 안 되면 까닭을 말한다', async () => {
    const pick = (...cards) => runtime.choose('nemochonk', cards);
    assert.strictEqual(pick(card('591.86', 89)).pack.key, 'cuda13');
    assert.strictEqual(pick(card('576.10', 89)).pack.key, 'cuda12');
    assert.strictEqual(pick(card('591.86', 121)).pack.key, 'cuda13');
    assert.match(pick(card('560.94', 89)).why, /드라이버가 오래됐습니다\(지금 560\.94\)\. 580\.65 이상/);
    assert.match(pick(card('591.86', 75)).why, /RTX 30 시리즈부터 됩니다\(이 PC: GPU\)/); // 꾸러미에는 들어 있어도 내주지 않는다
    assert.match(pick().why, /NVIDIA 그래픽카드\(RTX 30 시리즈 이상\)에서만/);
    const two = (a, b) => pick(card('591.86', ...a), { ...card('591.86', ...b), index: 1 }).card.index;
    assert.strictEqual(two([89, 8], [89, 24]), 1); // 메모리가 큰 쪽
    assert.strictEqual(two([75, 24], [89, 16]), 1); // 더 크더라도 옛 카드(TITAN RTX)는 되는 카드(4080)를 가리지 않는다
  });

  await T.test('안 되는 PC 에서는 아무것도 받지 않고 알려 준다', async () => {
    process.env.SLUAGENT_STRATA_SMI = ''; // 카드는 있는데 드라이버가 대답하지 않는다
    await assert.rejects(() => strata.pull(S), /그래픽 드라이버가 대답하지 않습니다/);
    process.env.SLUAGENT_STRATA_SMI = smi({ driver: '551.1' });
    await assert.rejects(() => strata.pull(S), /드라이버/);
    process.env.SLUAGENT_STRATA_SMI = smi();
    assert.deepStrictEqual([packs(), [...f.hf.hits.keys()]], [[0, 0, 0], []]);
  });

  await T.test('순위표에 미리 적을 판정: NVIDIA 가 없으면 바로, 있으면 물어본 뒤에 안다', async () => {
    const gpus = [{ vendor: 'nvidia', usable: true, vramBytes: 16 * 1024 ** 3 }];
    assert.deepStrictEqual([strata.pc([]).ok, strata.pc([]).tag, strata.pc(gpus).ok], [false, 'NVIDIA 필요', null]);
    process.env.SLUAGENT_STRATA_SMI = ''; // nvidia-smi 가 대답하지 않는다: 모르는 채로 둔다(설치할 때 다시 본다)
    assert.strictEqual((await strata.look(gpus), strata.pc(gpus).ok), null);
    process.env.SLUAGENT_STRATA_SMI = smi({ driver: '551.1' });
    await strata.look(gpus);
    assert.deepStrictEqual([strata.pc(gpus).ok, strata.pc(gpus).tag, strata.pc(gpus).ready], [false, '드라이버 업데이트 필요', false]);
    process.env.SLUAGENT_STRATA_SMI = smi();
  });

  await T.test('설치: 엔진 꾸러미 → 모델 파일 차례로 받고, 진행률은 뒤로 가지 않으며, 끝나면 받던 것이 남지 않는다', async () => {
    const seen = [];
    assert.strictEqual(await strata.pull(S, (p) => seen.push(p)), true);
    assert.deepStrictEqual(packs(), [1, 1, 0]);
    const total = seen.at(-1).total;
    assert.strictEqual(total, f.catalog.control.size + f.catalog.engines.nemochonk.packs[0].size + 400000 + 3100);
    const moving = seen.filter((p) => p.phase === 'download').map((p) => p.completed);
    assert.deepStrictEqual(moving, [...moving].sort((a, b) => a - b));
    for (const phase of ['prepare', 'download', 'extract', 'check', 'finalize']) assert.ok(seen.some((p) => p.phase === phase), phase);
    assert.deepStrictEqual(models(), ['small.gguf', 'tokenizer/chat_template.jinja', 'tokenizer/tokenizer.json']);
    assert.ok(tree().includes('e/shapes/nemochonk/engine/1-cuda13/engine-component.json') && tree().includes('ctl/1/python/python.exe'));
    assert.ok(!tree().some((x) => /\.part|\.tmp-|^dl\//.test(x)), tree().join('\n'));
    const [m] = await strata.list();
    assert.deepStrictEqual([m.name, m.size, m.quantization, m.format, m.missing], [S, 403100, 'IQ2_XXS', 'strata', false]);
    assert.deepStrictEqual((await strata.show(S)).capabilities, ['completion', 'tools', 'thinking']);
    assert.strictEqual(await strata.pull(S), true); // 이미 있으면 받지 않는다
    assert.deepStrictEqual(packs(), [1, 1, 0]);
  });

  await T.test('다른 양자화를 더 받을 때는 엔진과 토크나이저를 다시 받지 않는다 · 하나를 지워도 같이 쓰는 파일은 남는다', async () => {
    f.hf.hits.clear();
    await strata.pull(B);
    assert.deepStrictEqual([packs(), [...f.hf.hits.keys()]], [[1, 1, 0], ['/org/model/resolve/rev1/big.gguf']]);
    fs.mkdirSync(at('models/nemochonk/tokenizer-serve'));
    fs.writeFileSync(at('models/nemochonk/tokenizer-serve/tokenizer.json'), 'x'); // 서버가 처음 켤 때 만드는 것
    await strata.remove(S);
    assert.deepStrictEqual(models(), ['big.gguf', 'tokenizer-serve/tokenizer.json', 'tokenizer/chat_template.jinja', 'tokenizer/tokenizer.json']);
    assert.ok(tree().includes('ctl/1/python/python.exe'));
  });

  await T.test('그림을 읽는 파일은 처음 쓸 때 받고, 같은 계열의 모델이 함께 쓴다', async () => {
    assert.deepStrictEqual(await strata.visionInfo(B), { state: 'available', file: 'eyes.strata', size: 200000, repo: 'org/kit' });
    await strata.visionPull(B);
    assert.strictEqual((await strata.visionInfo(B)).state, 'ready');
    assert.ok((await strata.show(B)).capabilities.includes('vision'));
    await strata.pull(F);
    assert.strictEqual((await strata.visionInfo(F)).state, 'ready');
    assert.ok(models().includes('renamed.strata'));
    await strata.remove(B);
    assert.ok(models().includes('eyes.strata') && !models().includes('big.gguf'));
  });

  await T.test('백신이 엔진의 DLL 을 가져가면 그 꾸러미만 다시 받는다(모델은 그대로)', async () => {
    const [pack] = f.catalog.engines.nemochonk.packs;
    f.rel.hits.clear();
    f.hf.hits.clear();
    fs.rmSync(at('e/shapes/nemochonk/engine/1-cuda13/cudart.dll'));
    assert.deepStrictEqual(runtime.missing('nemochonk', pack).map((x) => x.part.name), [pack.name]);
    await runtime.ensure('nemochonk', pack);
    assert.deepStrictEqual([packs(), f.hf.hits.size, runtime.isReady('nemochonk', pack)], [[0, 1, 0], 0, true]);
    // 크기는 같은데 내용이 상한 것은 서버가 알려 준다(server.js): 둘 다 새로 받는다
    await runtime.forget('nemochonk', pack);
    assert.strictEqual(runtime.missing('nemochonk', pack).length, 2);
    await runtime.ensure('nemochonk', pack);
    assert.strictEqual(runtime.isReady('nemochonk', pack), true);
  });

  await T.test('이미 받아 둔 꾸러미가 새 드라이버에서도 돌면 다시 받지 않는다 · 드라이버를 되돌려도 켤 때마다 지우고 받지 않는다', async () => {
    const [cuda13, cuda12] = f.catalog.engines.nemochonk.packs;
    const pick = (driver) => runtime.choose('nemochonk', [card(driver, 89)]).pack.key;
    assert.deepStrictEqual([pick('591.86'), pick('576.88')], ['cuda13', 'cuda12']);
    await runtime.ensure('nemochonk', cuda12); // 드라이버를 되돌렸다
    await strata.cleanup();
    assert.deepStrictEqual([cuda13, cuda12].map((p) => runtime.isReady('nemochonk', p)), [true, true]);
    fs.rmSync(at('marks', cuda13.name + '.json')); // cuda12 만 있는 PC 에서 드라이버를 올렸다
    assert.strictEqual(pick('591.86'), 'cuda12');
    await runtime.ensure('nemochonk', cuda13);
  });

  await T.test('마지막 모델을 지우면 엔진까지 모두 지운다', async () => {
    await strata.remove(F);
    assert.deepStrictEqual([await strata.list(), tree().filter((x) => !x.startsWith('list/'))], [[], []]);
  });

  await T.test('받다가 취소하면 받던 것을 모두 지운다(엔진 꾸러미도)', async () => {
    await clear();
    f.hf.opts.slowMs = 20;
    const ctrl = new AbortController();
    await assert.rejects(() => strata.pull(S, (p) => p.completed > f.catalog.control.size + f.catalog.engines.nemochonk.packs[0].size + 50000 && !ctrl.signal.aborted && cancel(ctrl), ctrl.signal), { name: 'AbortError' });
    assert.deepStrictEqual(tree(), []);
    // 다른 모델이 있으면 엔진은 남는다
    f.hf.opts.slowMs = 0;
    await strata.pull(F);
    f.hf.opts.slowMs = 20;
    const again = new AbortController();
    await assert.rejects(() => strata.pull(S, (p) => p.completed > 50000 && !again.signal.aborted && cancel(again), again.signal), { name: 'AbortError' });
    assert.deepStrictEqual(models(), ['renamed.strata', 'tokenizer/chat_template.jinja', 'tokenizer/tokenizer.json']);
    assert.ok(tree().includes('ctl/1/python/python.exe'));
  });

  await T.test('실패한 설치가 남긴 파일: 얼마나 남았는지 알고, 지울 수 있다. 다시 설치하다 곧바로 취소해도 남기지 않는다', async () => {
    await clear();
    const part = async () => {
      f.hf.opts.slowMs = 20;
      const quit = new AbortController();
      await assert.rejects(() => strata.pull(S, (p) => p.completed > f.catalog.control.size + f.catalog.engines.nemochonk.packs[0].size + 100000 && quit.abort(), quit.signal), { name: 'AbortError' });
      f.hf.opts.slowMs = 0;
      return strata.leftover(S);
    };
    assert.ok((await part()) >= 90000);
    // 디스크가 모자라 이어받지도 못하는 PC
    const { statfs } = fs.promises;
    fs.promises.statfs = async () => ({ bavail: 0, bsize: 1 });
    await assert.rejects(() => strata.pull(S), /디스크 공간이 부족/);
    fs.promises.statfs = statfs;
    assert.ok((await strata.leftover(S)) >= 90000);
    await strata.dropLeftover(S);
    assert.deepStrictEqual([await strata.leftover(S), tree()], [0, []]);
    await part();
    const ctrl = new AbortController();
    cancel(ctrl);
    await assert.rejects(() => strata.pull(S, () => {}, ctrl.signal), { name: 'AbortError' });
    assert.deepStrictEqual(models(), []);
  });

  await T.test('앱을 끄느라 멈춘 것은 남겨 두고 이어받는다', async () => {
    await clear();
    f.hf.opts.slowMs = 20;
    const ctrl = new AbortController();
    const packBytes = f.catalog.control.size + f.catalog.engines.nemochonk.packs[0].size;
    await assert.rejects(() => strata.pull(S, (p) => p.completed > packBytes + 100000 && ctrl.abort(), ctrl.signal), { name: 'AbortError' });
    assert.ok(models().includes('small.gguf.part'));
    f.hf.opts.slowMs = 0;
    f.rel.hits.clear();
    await strata.cleanup(); // 앱을 다시 켰다
    const seen = [];
    await strata.pull(S, (p) => seen.push(p));
    assert.deepStrictEqual(packs(), [0, 0, 0]); // 놓아 둔 엔진을 다시 받지 않는다
    assert.ok(f.hf.ranges.some((r) => /^bytes=[1-9]/.test(r)), String(f.hf.ranges));
    assert.strictEqual((await strata.list()).length, 1);
  });

  await T.test('두 모델을 한꺼번에 설치해도 엔진은 한 번만 받는다 · 먼저 시작한 쪽을 취소해도 다른 쪽은 끝까지 받는다', async () => {
    await clear();
    f.rel.opts.slowMs = 15;
    const ctrl = new AbortController();
    const a = strata.pull(S, (p) => p.completed > 60000 && !ctrl.signal.aborted && cancel(ctrl), ctrl.signal).then(() => 'ok', (e) => e.name);
    const b = strata.pull(B, () => {}).then(() => 'ok', (e) => e.message);
    assert.deepStrictEqual(await Promise.all([a, b]), ['AbortError', 'ok']);
    assert.deepStrictEqual(models(), ['big.gguf', 'tokenizer/chat_template.jinja', 'tokenizer/tokenizer.json']);
    await clear();
    f.rel.opts.slowMs = 5;
    assert.deepStrictEqual(await Promise.all([strata.pull(S), strata.pull(B)]), [true, true]);
    assert.deepStrictEqual(packs(), [1, 1, 0]);
  });

  await T.test('하나를 지우는 사이에 다른 하나를 설치해도, 같이 쓰는 파일이 사라지지 않는다', async () => {
    for (const gap of [0, 1, 2, 3, 5, 8, 13, 21]) {
      await clear();
      await strata.pull(S);
      const off = strata.remove(S);
      await new Promise((r) => setTimeout(r, gap));
      await Promise.all([off, strata.pull(B)]);
      assert.deepStrictEqual([gap, models()], [gap, ['big.gguf', 'tokenizer/chat_template.jinja', 'tokenizer/tokenizer.json']]);
    }
    // 그림을 읽는 파일도 남는다
    await strata.visionPull(B);
    f.hf.opts.slowMs = 10;
    const next = strata.pull(S);
    await new Promise((r) => setTimeout(r, 60));
    await strata.remove(B);
    await next;
    assert.strictEqual((await strata.visionInfo(S)).state, 'ready');
  });

  await T.test('그림을 읽는 파일을 두 대화가 함께 기다릴 때, 기다리기만 하던 쪽을 취소해도 받던 쪽은 끝까지 받는다', async () => {
    await clear();
    await strata.pull(S);
    await strata.pull(F);
    f.hf.opts.slowMs = 20;
    const ctrl = new AbortController();
    const a = strata.visionPull(S);
    await new Promise((r) => setTimeout(r, 40));
    const b = strata.visionPull(F, () => {}, ctrl.signal).then(() => 'ok', (e) => e.name);
    setTimeout(() => cancel(ctrl), 60);
    assert.deepStrictEqual([await a, await b], [true, 'AbortError']);
    assert.strictEqual((await strata.visionInfo(F)).state, 'ready');
  });

  await T.test('다른 프로그램이 모델 파일을 잡고 있으면, 지웠다고 하지 않고 기록을 남겨 다시 지울 수 있게 한다', async () => {
    await clear();
    await strata.pull(S);
    const { rm } = fs.promises;
    fs.promises.rm = async (p, ...rest) => (String(p).endsWith('small.gguf') ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : rm(p, ...rest));
    await assert.rejects(() => strata.remove(S), /파일을 지우지 못했습니다: small\.gguf/);
    fs.promises.rm = rm;
    assert.deepStrictEqual([(await strata.list()).length, models().length], [1, 3]);
  });

  await T.test('앱을 업데이트해 목록에서 빠진 모델의 파일은 지우지 않는다(엔진도)', async () => {
    fs.writeFileSync(at('models/nemochonk/old.gguf'), 'x');
    fs.writeFileSync(at('list/old.json'), JSON.stringify({ name: 'strata/Old:Q', files: [{ rel: 'nemochonk/old.gguf', size: 1 }] }));
    await strata.remove(S);
    assert.deepStrictEqual([models(), tree().includes('ctl/1/python/python.exe')], [['old.gguf'], true]);
    for (const p of ['models/nemochonk/old.gguf', 'list/old.json']) fs.rmSync(at(p));
  });

  await T.test('받아 두고 풀지 못한 꾸러미의 내용이 상했으면 다시 받는다', async () => {
    await runtime.remove();
    fs.mkdirSync(at('dl'), { recursive: true });
    fs.writeFileSync(at('dl/control-1.zip'), Buffer.alloc(f.catalog.control.size));
    assert.strictEqual(await strata.pull(S), true);
  });

  await T.test('받은 모델 파일이 원본과 다르면 설치하지 않는다 · 디스크가 모자라면 받기 전에 알린다', async () => {
    await clear();
    f.hf.opts.corrupt = 'small.gguf';
    await assert.rejects(() => strata.pull(S), /체크섬/);
    assert.deepStrictEqual(await strata.list(), []);
    f.hf.opts.corrupt = null;
    const { statfs } = fs.promises;
    fs.promises.statfs = async () => ({ bavail: 1024 ** 3 + 300000, bsize: 1 });
    f.hf.hits.clear();
    await assert.rejects(() => strata.pull(B), /디스크 공간이 부족/);
    fs.promises.statfs = statfs;
    assert.strictEqual(f.hf.hits.size, 0);
  });

  await T.test('앱을 켤 때 놓다 만 폴더를 치운다. 옛 판은 새 판이 있을 때만 지운다', async () => {
    await clear();
    await strata.pull(S);
    for (const d of ['e/shapes/nemochonk/engine/.tmp-x', 'e/shapes/nemochonk/engine/0-cuda13', 'ctl/0']) fs.mkdirSync(at(d), { recursive: true });
    await strata.cleanup();
    assert.deepStrictEqual([fs.readdirSync(at('e/shapes/nemochonk/engine')), fs.readdirSync(at('ctl'))], [['1-cuda13'], ['1']]);
    for (const n of fs.readdirSync(at('marks'))) fs.rmSync(at('marks', n)); // 새 판을 아직 받지 않은 셈
    for (const d of ['e/shapes/nemochonk/engine/0-cuda13', 'ctl/0']) fs.mkdirSync(at(d), { recursive: true });
    await strata.cleanup();
    assert.ok(fs.existsSync(at('ctl/0')) && fs.existsSync(at('e/shapes/nemochonk/engine/0-cuda13')));
  });

  await T.test('엔진에 넘기는 환경: 사용자의 Strata · 파이썬 설정을 물려주지 않고, 쓰는 폴더는 모두 앱 폴더 안이다', async () => {
    Object.assign(process.env, { STRATA_HOME: 'C:\\other', PYTHONPATH: 'C:\\other', HF_TOKEN: 'secret' });
    const env = runtime.env({ STRATA_API_KEY: 'k' });
    for (const k of ['STRATA_HOME', 'PYTHONPATH', 'HF_TOKEN']) assert.ok(!(k in env), k);
    const outside = Object.entries(env).filter(([k, v]) => /^[A-Z]:\\/i.test(v) && !v.startsWith(at()) && !/^(SystemRoot|windir|COMSPEC|PATH|ProgramData|ProgramFiles)$/i.test(k));
    assert.deepStrictEqual(outside, []);
    assert.ok(env.PATH.split(';').every((p) => p.startsWith(process.env.SystemRoot)));
    for (const k of ['STRATA_HOME', 'PYTHONPATH', 'HF_TOKEN']) delete process.env[k];
  });

  await T.test('사용자 이름이 한글인 PC: 엔진에는 영문 경로를 주고, 그림은 사용자 폴더 안에 둔다. 지울 때는 이어 둔 것만 지운다', async () => {
    // 연결 폴더(junction)는 앱 컨테이너 안에서는 %LOCALAPPDATA% 를 가리키지 못한다: 임시 폴더에서 본다
    const at = path.join(os.tmpdir(), 'sluAgent-strata-' + process.pid);
    const env = { ...process.env, SLUAGENT_HOME: path.join(at, '홍 길동'), ProgramData: path.join(at, 'pd') };
    fs.mkdirSync(env.ProgramData, { recursive: true });
    const code = `(async () => {
      const fs = require('fs'), path = require('path');
      const rt = require(${JSON.stringify(path.join(__dirname, '..', '..', 'src', 'main', 'strata', 'runtime'))});
      const dir = rt.env().TEMP;
      fs.writeFileSync(path.join(dir, 'a.png'), 'x');
      const real = path.join(process.env.SLUAGENT_HOME, 'st', 'tmp', 'a.png');
      const seen = [/^[\\x20-\\x7e]+$/.test(dir), fs.existsSync(real), rt.tmpDir() === dir];
      await rt.remove();
      console.log(JSON.stringify([...seen, fs.readdirSync(process.env.ProgramData), fs.existsSync(path.dirname(real)), fs.existsSync(process.env.SLUAGENT_HOME)]));
    })()`;
    const { stdout } = await require('util').promisify(require('child_process').execFile)(process.execPath, ['-e', code], { env });
    fs.rmSync(at, { recursive: true, force: true });
    assert.deepStrictEqual(JSON.parse(stdout), [true, true, true, [], false, true]);
  });

  await f.close();
  // 실행되지 않는 엔진(AVX2 가 없는 CPU)은 모델을 받기 전에 알려 준다. 목록은 처음 한 번만 읽으므로 새 프로세스에서 본다
  await T.test('이 PC 의 CPU 에서 돌지 않는 엔진이면 모델을 받기 전에 까닭을 알린다', async () => {
    const g = await make(path.join(tmp, 'fakes2'), { broken: true });
    const code = `const s = require(${JSON.stringify(path.join(__dirname, '..', '..', 'src', 'main', 'strata'))}); s.pull(${JSON.stringify(S)}).then(() => console.log('ok'), (e) => console.log(e.message))`;
    const run = require('util').promisify(require('child_process').execFile);
    const { stdout } = await run(process.execPath, ['-e', code], { env: { ...process.env, SLUAGENT_HOME: path.join(tmp, 'home2') } });
    assert.match(stdout, /AVX2/);
    assert.strictEqual(g.hf.hits.size, 0);
    const left = fs.readdirSync(path.join(tmp, 'home2'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
    assert.deepStrictEqual(left, []); // 이 PC 에서는 영영 안 되는 것이니 받은 엔진도 남기지 않는다
    await g.close();
  });
  const failed = T.done();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

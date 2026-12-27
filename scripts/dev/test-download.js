// 확인: engine/hf.js + engine/download.js. 가짜 Hugging Face 서버(이 스크립트가 띄움)와 임시 저장소만 쓴다.
//   node scripts/dev/test-download.js
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { listen } = require('./media-fakes');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sluagent-dl-test-'));
process.env.SLUAGENT_HOME = tmp;
process.env.OLLAMA_MODELS = path.join(tmp, 'no-ollama'); // 실제 Ollama 저장소를 보지 않게

// 아주 작은 GGUF 를 만든다(머리말만 유효하고 뒤는 채움 데이터)
function makeGguf(title, padBytes) {
  const str = (s) => {
    const b = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(b.length));
    return Buffer.concat([len, b]);
  };
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const u64 = (n) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
  };
  const kvStr = (k, v) => Buffer.concat([str(k), u32(8), str(v)]);
  const kvU32 = (k, v) => Buffer.concat([str(k), u32(4), u32(v)]);
  const kvs = [
    kvStr('general.architecture', 'llama'),
    kvStr('general.name', title),
    kvU32('general.file_type', 15),
    kvU32('llama.context_length', 8192),
    kvU32('llama.block_count', 4),
    kvU32('llama.embedding_length', 256),
    kvU32('llama.attention.head_count', 4),
    kvStr('tokenizer.chat_template', '{% if tools %}<tool_call>{% endif %}{{ messages }}'),
  ];
  return Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(kvs.length), ...kvs, crypto.randomBytes(padBytes)]);
}

const FILES = {
  'good/repo': { 'Model.Q4_K_M.gguf': makeGguf('Good Model', 3 * 1024 * 1024), 'Model.Q8_0.gguf': makeGguf('Good Model Q8', 1024), 'mmproj-Model.Q4_K_M.gguf': Buffer.from('x') },
  'split/repo': { 'Big.Q4_K_M-00001-of-00002.gguf': Buffer.from('a'), 'Big.Q4_K_M-00002-of-00002.gguf': Buffer.from('b') },
  'notgguf/repo': { 'Fake.Q4_K_M.gguf': Buffer.from('this is not a model file at all, just text '.repeat(200)) },
  'badsha/repo': { 'Model.Q4_K_M.gguf': makeGguf('Bad Sha', 4096) },
  'flaky/repo': { 'Model.Q4_K_M.gguf': makeGguf('Flaky', 4096) },
};
// 저장소 정보를 물었을 때의 다른 답들. flaky/repo 는 한 번만 이렇게 답하고 그다음부터는 멀쩡하다
const ANSWERS = { 'gated/repo': [401], 'closed/repo': [403], 'busy/repo': [429, { 'Retry-After': '150' }], 'down/repo': [500], 'flaky/repo': [502] };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hits = [];
let slow = false;
let rev = 'rev123'; // 저장소의 지금 커밋(받는 도중에 저장소가 바뀌는 상황을 만들 때 바꾼다)

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  hits.push(req.method + ' ' + u.pathname + (req.headers.range ? ' [' + req.headers.range + ']' : ''));
  const json = (code, obj, headers) => {
    res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(obj));
  };
  let m;
  if ((m = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(u.pathname))) {
    const other = ANSWERS[m[1]];
    if (m[1] === 'flaky/repo') delete ANSWERS[m[1]];
    if (other) return json(other[0], { error: 'no' }, other[1]);
    if (!FILES[m[1]]) return json(404, { error: 'not found' });
    return json(200, { id: m[1], sha: rev });
  }
  if ((m = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/rev\d+$/.exec(u.pathname))) {
    const files = FILES[m[1]];
    return json(200, Object.entries(files).map(([p, b]) => ({ type: 'file', path: p, size: b.length, lfs: { oid: m[1] === 'badsha/repo' ? 'f'.repeat(64) : sha(b), size: b.length } })));
  }
  if ((m = /^\/([^/]+\/[^/]+)\/resolve\/rev\d+\/(.+)$/.exec(u.pathname))) {
    const data = FILES[m[1]] && FILES[m[1]][decodeURIComponent(m[2])];
    if (!data) return json(404, {});
    const r = /bytes=(\d+)-/.exec(req.headers.range || '');
    const start = r ? Number(r[1]) : 0;
    const body = data.subarray(start);
    res.writeHead(r ? 206 : 200, { 'Content-Length': body.length, ...(r ? { 'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}` } : {}) });
    if (!slow) return res.end(body);
    let off = 0;
    const t = setInterval(() => {
      if (res.destroyed) return clearInterval(t);
      res.write(body.subarray(off, off + 65536));
      off += 65536;
      if (off >= body.length) (clearInterval(t), res.end());
    }, 15);
    return;
  }
  json(404, {});
});

(async () => {
  await listen(server);
  process.env.SLUAGENT_HF_BASE = `http://127.0.0.1:${server.address().port}`;
  const store = require('../../src/main/engine/store');
  const download = require('../../src/main/engine/download');
  const hf = require('../../src/main/engine/hf');
  const paths = require('../../src/main/engine/paths');
  const request = require('../../src/main/request')._test;
  request.WAITS.fill(20); // 다시 물어보기까지 쉬는 시간을 줄인다
  const parts = () => (fs.existsSync(paths.downloadsDir()) ? fs.readdirSync(paths.downloadsDir()) : []);

  // 이름 해석
  assert.deepStrictEqual(hf.parseName('hf.co/Owner/Repo-GGUF:q4_k_m'), { repo: 'Owner/Repo-GGUF', quant: 'Q4_K_M' });
  assert.strictEqual(hf.parseName('gemma4:12b'), null);
  assert.strictEqual(hf.quantOf('Gemma4-Biomedical-E4B.Q8_0.gguf'), 'Q8_0');
  assert.strictEqual(hf.quantOf('model-IQ3_XXS.gguf'), 'IQ3_XXS');

  // 1) 정상 설치: 단계가 순서대로 오고, 목록에 뜬다. mmproj 파일은 고르지 않는다.
  const phases = [];
  await download.pull('hf.co/good/repo:Q4_K_M', (p) => phases[phases.length - 1] !== p.phase && phases.push(p.phase));
  assert.deepStrictEqual(phases, ['prepare', 'download', 'verify', 'finalize']);
  let list = await store.list();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].name, 'hf.co/good/repo:Q4_K_M');
  assert.strictEqual(list[0].quantization, 'Q4_K_M');
  const m = await store.get('hf.co/good/repo:Q4_K_M');
  assert.deepStrictEqual(m.source, { kind: 'hf', repo: 'good/repo', file: 'Model.Q4_K_M.gguf', revision: 'rev123' });
  assert.strictEqual(sha(fs.readFileSync(m.file)), m.sha256);
  assert.deepStrictEqual((await store.show(m.name)).capabilities, ['completion', 'tools']);
  assert.strictEqual(parts().length, 0, '받는 폴더가 비어야 한다');

  // 2) 이미 설치한 이름은 다시 받지 않는다
  hits.length = 0;
  await download.pull('hf.co/good/repo:Q4_K_M', () => {});
  assert.strictEqual(hits.length, 0);

  // 3) 받는 중에 사용자가 취소 → 받던 조각을 바로 지운다. 앱을 끄느라 멈춘 것 → 조각이 남고, 다시 하면 이어받는다.
  const { cancel } = require('../../src/main/abort');
  slow = true;
  await store.remove('hf.co/good/repo:Q4_K_M');
  const user = new AbortController();
  await assert.rejects(
    () => download.pull('hf.co/good/repo:Q4_K_M', (p) => p.phase === 'download' && p.completed > 700000 && cancel(user), user.signal),
    (e) => e.name === 'AbortError'
  );
  assert.deepStrictEqual([parts(), (await store.list()).length], [[], 0], '취소했는데 받던 파일이 남았다');
  const ctrl = new AbortController();
  await assert.rejects(
    () => download.pull('hf.co/good/repo:Q4_K_M', (p) => p.phase === 'download' && p.completed > 700000 && ctrl.abort(), ctrl.signal),
    (e) => e.name === 'AbortError'
  );
  assert.strictEqual((await store.list()).length, 0);
  assert.ok(parts().some((f) => f.endsWith('.part')), '조각이 남아 있어야 한다');
  // 실패해서 남은 것은 크기를 알려 주고 지울 수 있다(디스크가 모자라 이어받지도 못할 때). 앱을 켠 뒤로 받은 적이 없는 이름이면 아무것도 하지 않는다
  assert.ok((await download.leftover('hf.co/good/repo:Q4_K_M')) > 0);
  await download.dropLeftover('hf.co/other/repo:Q4_K_M');
  assert.deepStrictEqual([await download.leftover('hf.co/other/repo:Q4_K_M'), parts().length > 0], [0, true]);
  hits.length = 0;
  await download.pull('hf.co/good/repo:Q4_K_M', () => {});
  slow = false;
  assert.ok(hits.some((h) => /resolve.*\[bytes=\d+-\]/.test(h) && !/bytes=0-/.test(h)), '이어받지 않았습니다: ' + hits.join(' | '));
  assert.strictEqual((await store.list()).length, 1);

  // 4) 오류들: 없는 저장소, 접근 제한, 없는 양자화, 나뉜 파일, 공식 라이브러리 이름
  await assert.rejects(() => download.pull('hf.co/nope/repo:Q4_K_M'), /찾을 수 없습니다/);
  await assert.rejects(() => download.pull('hf.co/gated/repo:Q4_K_M'), /찾을 수 없습니다/);
  await assert.rejects(() => download.pull('hf.co/good/repo:Q5_K_M'), /Q5_K_M 파일이 없습니다.*Q4_K_M/);
  await assert.rejects(() => download.pull('hf.co/split/repo:Q4_K_M'), /나뉜 모델/);
  await assert.rejects(() => download.pull('gemma4:12b'), /Hugging Face 모델/);

  // 4-1) Hugging Face 의 답마다 알맞은 안내: 없는 저장소(없는 것을 물으면 404 가 아니라 401 이 온다) / 접근 제한 / 요청 제한(얼마 뒤에) / 서버 오류
  const why = (name) => download.pull(`hf.co/${name}:Q4_K_M`).then(() => assert.fail('오류가 나야 한다'), (e) => [e.message, !!e.transient]);
  for (const name of ['nope/repo', 'gated/repo']) assert.deepStrictEqual(await why(name), [`저장소를 찾을 수 없습니다 (${name}). 지워졌거나 이름이 바뀌었거나 비공개로 바뀌었습니다.`, false]);
  assert.deepStrictEqual(await why('closed/repo'), ['접근이 제한된 저장소입니다 (closed/repo). Hugging Face 에 로그인해 약관에 동의해야 받을 수 있는 모델은 아직 지원하지 않습니다.', false]);
  assert.deepStrictEqual(await why('down/repo'), ['Hugging Face 응답 오류 (HTTP 500)', true]);
  const limited = 'Hugging Face 가 요청을 잠시 막았습니다(요청이 너무 많음). 3분 뒤에 다시 시도하세요.';
  assert.deepStrictEqual(await why('busy/repo'), [limited, true]);
  hits.length = 0;
  assert.deepStrictEqual([await why('good/repo2'), hits.length], [[limited, true], 0], '막힌 동안에는 다른 저장소도 묻지 않고 바로 알린다');
  request.blocked.clear();
  request.down.clear(); // 방금 여러 번 안 된 서버에는 1분 동안 한 번씩만 묻는다(위의 down/repo)
  // 한 번 삐끗한 것(502)은 다시 물어 답을 받는다
  assert.strictEqual((await hf.resolve('hf.co/flaky/repo:Q4_K_M')).file, 'Model.Q4_K_M.gguf');

  // 5) 체크섬이 다르면 설치하지 않는다 / 모델이 아닌 파일도 설치하지 않는다
  await assert.rejects(() => download.pull('hf.co/badsha/repo:Q4_K_M'), /체크섬/);
  await assert.rejects(() => download.pull('hf.co/notgguf/repo:Q4_K_M'), /모델로 읽지 못했습니다/);
  assert.strictEqual((await store.list()).length, 1);
  assert.strictEqual(parts().length, 0, '실패한 뒤 찌꺼기가 없어야 한다: ' + parts().join(','));

  // 6) 같은 내용의 파일이 Ollama 저장소에 있으면 받지 않고 연결한다
  const q8 = FILES['good/repo']['Model.Q8_0.gguf'];
  const blobs = path.join(process.env.OLLAMA_MODELS, 'blobs');
  fs.mkdirSync(blobs, { recursive: true });
  fs.writeFileSync(path.join(blobs, 'sha256-' + sha(q8)), q8);
  hits.length = 0;
  await download.pull('hf.co/good/repo:Q8_0', () => {});
  assert.ok(!hits.some((h) => /resolve/.test(h)), '파일을 다시 받았습니다');
  const linked = await store.get('hf.co/good/repo:Q8_0');
  assert.strictEqual(fs.statSync(linked.file).nlink, 2);

  // 7) 앱을 켠 직후처럼 목록을 아직 읽지 않았을 때 여러 요청이 한꺼번에 와도 모두 온전한 목록을 본다
  //    (예전에는 읽는 도중에 온 요청이 덜 채워진 목록을 받아, 있는 모델을 없다고 했다)
  store.invalidate();
  const [l7, has7, get7] = await Promise.all([store.list(), store.has('hf.co/good/repo:Q4_K_M'), store.get('hf.co/good/repo:Q8_0').catch((e) => e)]);
  assert.strictEqual(l7.length, 2);
  assert.strictEqual(has7, true, '읽는 도중에 물으면 없다고 했다');
  assert.ok(!(get7 instanceof Error), String(get7 && get7.message));

  // 8) 받는 도중에 저장소에 새 커밋이 생겨 주소가 달라져도(파일은 그대로) 처음부터 받지 않고 이어받는다
  await store.remove('hf.co/good/repo:Q4_K_M');
  slow = true;
  const ctrl8 = new AbortController();
  await assert.rejects(
    () => download.pull('hf.co/good/repo:Q4_K_M', (p) => p.phase === 'download' && p.completed > 700000 && ctrl8.abort(), ctrl8.signal),
    (e) => e.name === 'AbortError'
  );
  rev = 'rev456';
  hits.length = 0;
  await download.pull('hf.co/good/repo:Q4_K_M', () => {});
  slow = false;
  assert.ok(hits.some((h) => /resolve\/rev456\/.*\[bytes=\d+-\]/.test(h) && !/bytes=0-/.test(h)), '이어받지 않았습니다: ' + hits.join(' | '));
  assert.ok(!hits.some((h) => /resolve\/rev456\//.test(h) && !/\[bytes=/.test(h)), '처음부터 다시 받았습니다: ' + hits.join(' | '));
  assert.strictEqual((await store.get('hf.co/good/repo:Q4_K_M')).source.revision, 'rev456');
  rev = 'rev123';

  // 9) 다 받은 파일을 저장소로 옮기지 못하면(다른 프로그램이 잡고 있는 등) 받은 파일을 지우지 않고, 다시 누르면 받지 않고 이어서 한다
  await store.remove('hf.co/good/repo:Q4_K_M');
  const realAdd = store.add;
  store.add = async () => {
    throw Object.assign(new Error("EPERM: operation not permitted, rename 'a' -> 'b'"), { code: 'EPERM' });
  };
  await assert.rejects(() => download.pull('hf.co/good/repo:Q4_K_M'), /옮기지 못했습니다.*남겨 두었으니/);
  assert.strictEqual(await download.leftover('hf.co/good/repo:Q4_K_M'), fs.statSync(path.join(paths.downloadsDir(), parts()[0])).size);
  await download.dropLeftover('hf.co/good/repo:Q4_K_M');
  assert.deepStrictEqual([parts(), await download.leftover('hf.co/good/repo:Q4_K_M')], [[], 0]);
  await assert.rejects(() => download.pull('hf.co/good/repo:Q4_K_M'), /옮기지 못했습니다.*남겨 두었으니/);
  store.add = realAdd;
  assert.deepStrictEqual(
    parts().map((f) => path.extname(f)),
    ['.gguf'],
    '받은 파일이 남아 있어야 한다: ' + parts().join(',')
  );
  hits.length = 0;
  await download.pull('hf.co/good/repo:Q4_K_M', () => {});
  assert.ok(!hits.some((h) => /resolve/.test(h)), '파일을 다시 받았습니다: ' + hits.join(' | '));
  assert.strictEqual((await store.list()).length, 2);
  assert.strictEqual(parts().length, 0);
  // 옮긴 뒤 기록을 쓰다 실패해도 파일은 제자리로 돌아간다(폴더와 함께 지워지지 않는다)
  const spare = path.join(tmp, 'spare.gguf');
  fs.writeFileSync(spare, makeGguf('Spare', 2048));
  await assert.rejects(() => store.add({ name: 'test/spare:1', srcPath: spare, mode: 'move', defaults: { broken: 1n } }), /BigInt/);
  assert.ok(fs.existsSync(spare) && !fs.existsSync(store.dirOf('test/spare:1')) && !(await store.has('test/spare:1')));

  // 10) 제거하면 폴더가 사라진다
  await store.remove('hf.co/good/repo:Q8_0');
  await store.remove('hf.co/good/repo:Q4_K_M');
  assert.strictEqual((await store.list()).length, 0);
  assert.strictEqual(fs.readdirSync(paths.storeDir()).length, 0);

  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('OK: 모델 설치 11가지 확인 (정상, 재설치 생략, 취소 후 이어받기, 오류 5종, Hugging Face 의 답마다 다른 안내, 체크섬·형식 검사, 같은 파일 연결, 동시에 온 요청, 저장소가 바뀐 뒤 이어받기, 옮기기 실패 때 파일 보존, 제거)');
})().catch((e) => {
  console.error('FAIL:', e);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
  process.exit(1);
});

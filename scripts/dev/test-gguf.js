// 확인: engine/gguf.js 가 모델 파일의 머리말을 제대로 읽는가 — 값, 긴 어휘를 건너뛰는 일, 손상된 파일.
// 시험용 파일을 임시 폴더에 만들어서 한다. 모델을 올리지 않는다.
//   node scripts/dev/test-gguf.js
//   node scripts/dev/test-gguf.js <Ollama 모델 폴더>     진짜 모델 파일도 읽어서, Ollama 가 따로 저장해 둔
//                                                        메타데이터(metadata/*.json)와 값을 비교한다(읽기만 한다)
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { promiseHooks } = require('v8');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'gguf-test-' + Date.now());
const REAL = process.argv[2] ? path.resolve(process.argv[2]) : '';
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = REAL || path.join(tmp, 'none');
const gguf = require('../../src/main/engine/gguf');
const caps = require('../../src/main/engine/caps');

// ---------- 시험용 파일 ----------
const num = (size, put) => (v) => {
  const b = Buffer.alloc(size);
  b[put](v);
  return b;
};
const u32 = num(4, 'writeUInt32LE');
const u64 = (n) => num(8, 'writeBigUInt64LE')(BigInt(n));
const str = (s) => {
  const b = Buffer.isBuffer(s) ? s : Buffer.from(s);
  return Buffer.concat([u64(b.length), b]);
};
// 값의 형식 번호와 쓰는 법
const TYPE = { u32: [4, u32], i32: [5, num(4, 'writeInt32LE')], f32: [6, num(4, 'writeFloatLE')], bool: [7, (v) => Buffer.from([v ? 1 : 0])], str: [8, str], u64: [10, u64], f64: [12, num(8, 'writeDoubleLE')] };
const kv = (key, type, v) => Buffer.concat([str(key), u32(TYPE[type][0]), TYPE[type][1](v)]);
const arr = (key, type, list) => Buffer.concat([str(key), u32(9), u32(TYPE[type][0]), u64(list.length), ...list.map(TYPE[type][1])]);
const tensor = (name, dims, offset = 0) => Buffer.concat([str(name), u32(dims.length), ...dims.map(u64), u32(0), u64(offset)]);
const file = (kvs, tensors = []) => Buffer.concat([Buffer.from('GGUF'), u32(3), u64(tensors.length), u64(kvs.length), ...kvs, ...tensors]);

const TEMPLATE = '{% if tools %}<tool_call>{% endif %}{{ messages }}<think>';
// 어휘 7만 개: 길이가 제각각이고(빈 것 · 한글 포함), 한 번에 읽는 크기(1MB)보다 긴 것도 하나 끼어 있다
const VOCAB = Array.from({ length: 70000 }, (_, i) => '토큰▁x'.repeat(i % 7) + i.toString(36).repeat(i % 3));
VOCAB[41234] = Buffer.alloc(1536 * 1024, 'long');
const HEAD = file(
  [
    kv('general.architecture', 'str', 'llama'),
    kv('general.name', 'str', '시험 모델'),
    arr('general.tags', 'str', ['글', '', 'chat']), // 짧은 배열은 값을 그대로 둔다
    arr('llama.attention.head_count_kv', 'i32', [4, 4, 0, 8]), // 레이어마다 다른 모델
    arr('tokenizer.ggml.tokens', 'str', VOCAB),
    arr('tokenizer.ggml.scores', 'f32', VOCAB.map((_, i) => -i)),
    arr('tokenizer.ggml.token_type', 'i32', VOCAB.map(() => 1)),
    arr('tokenizer.ggml.merges', 'str', VOCAB.slice(0, 30000)),
    // 건너뛴 배열 뒤의 값: 한 글자라도 잘못 건너뛰면 여기서 어긋난다
    kv('tokenizer.chat_template', 'str', TEMPLATE),
    kv('general.file_type', 'u32', 15),
    kv('llama.context_length', 'u64', 40960),
    kv('llama.block_count', 'u32', 4),
    kv('llama.embedding_length', 'u32', 512),
    kv('llama.attention.head_count', 'u32', 8),
    kv('llama.rope.freq_base', 'f64', 1000000.5),
    kv('tokenizer.ggml.add_bos_token', 'bool', true),
  ],
  [tensor('token_embd.weight', [512, 70000]), tensor('blk.0.attn_q.weight', [512, 512]), tensor('output_norm.weight', [512])]
);
const PARAMS = 512 * 70000 + 512 * 512 + 512;

async function readsRight() {
  const f = path.join(tmp, 'model.gguf');
  fs.writeFileSync(f, Buffer.concat([HEAD, Buffer.alloc(3 << 20)])); // 뒤는 텐서 데이터
  const h = await gguf.readHeader(f);
  assert.deepStrictEqual(h.kv, {
    'general.architecture': 'llama',
    'general.name': '시험 모델',
    'general.tags': ['글', '', 'chat'],
    'llama.attention.head_count_kv': [4, 4, 0, 8],
    'tokenizer.ggml.tokens': { arrayLength: 70000 },
    'tokenizer.ggml.scores': { arrayLength: 70000 },
    'tokenizer.ggml.token_type': { arrayLength: 70000 },
    'tokenizer.ggml.merges': { arrayLength: 30000 },
    'tokenizer.chat_template': TEMPLATE,
    'general.file_type': 15,
    'llama.context_length': 40960,
    'llama.block_count': 4,
    'llama.embedding_length': 512,
    'llama.attention.head_count': 8,
    'llama.rope.freq_base': 1000000.5,
    'tokenizer.ggml.add_bos_token': true,
  });
  assert.deepStrictEqual([h.version, h.tensorCount, h.paramCount, h.headerBytes], [3, 3, PARAMS, HEAD.length]);
  const d = await gguf.describe(f);
  assert.deepStrictEqual(d, {
    arch: 'llama',
    title: '시험 모델',
    sizeLabel: '',
    paramCount: PARAMS,
    parameterSize: '36M',
    quantization: 'Q4_K_M',
    contextLength: 40960,
    blockCount: 4,
    kvElemsPerToken: 16 * (64 + 64), // 레이어마다의 KV 헤드 수를 더한 값 × (K 64 + V 64)
    mixed: null, // 레이어가 모두 같은 일을 하는 모델
    chatTemplate: TEMPLATE,
    headerBytes: HEAD.length,
    version: 3,
  });
  console.log(`  ✓ 값을 그대로 읽는다(어휘 ${VOCAB.length}개, 머리말 ${(HEAD.length / 1048576).toFixed(1)}MB)`);
}

// 레이어마다 하는 일이 다른 모델: 레이어 수로 셈하면 KV 캐시가 실제의 4~10배가 된다. 값은 진짜 모델의 머리말에서 옮긴 것이다
async function mixedModels() {
  const f = path.join(tmp, 'mixed.gguf');
  const put = (kvs, tensors) => fs.writeFileSync(f, Buffer.concat([file(kvs, tensors), Buffer.alloc(64)]));
  const MiB = 1048576;
  const at32k = (elems) => (elems * 32768 * (34 / 32)) / MiB; // q8_0
  // Qwen3.8 27B(섞어 쓰는 모델): 64 레이어 가운데 네 번째마다 하나만 KV 를 쌓는다. 65번째는 미리 짐작하는 레이어라 쓰지 않는다
  const qwen = (extra = []) => [kv('general.architecture', 'str', 'qwen35'), kv('qwen35.block_count', 'u32', 65), kv('qwen35.embedding_length', 'u32', 5120), kv('qwen35.attention.head_count', 'u32', 24), kv('qwen35.attention.head_count_kv', 'u32', 4), kv('qwen35.attention.key_length', 'u32', 256), kv('qwen35.attention.value_length', 'u32', 256), kv('qwen35.nextn_predict_layers', 'u32', 1), kv('qwen35.ssm.conv_kernel', 'u32', 4), kv('qwen35.ssm.state_size', 'u32', 128), kv('qwen35.ssm.inner_size', 'u32', 6144), ...extra];
  const blocks = Array.from({ length: 65 }, (_, i) => tensor(`blk.${i}.${i % 4 === 3 || i === 64 ? 'attn_k' : 'ssm_in'}.weight`, [8, 8], 1000 * MiB + i * 64));
  put(qwen([kv('qwen35.full_attention_interval', 'u32', 4)]), [tensor('token_embd.weight', [8, 8], 0), tensor('output.weight', [8, 8], 500 * MiB), ...blocks]);
  const q = (await gguf.describe(f)).mixed;
  assert.deepStrictEqual([q.full, q.sliding, at32k(q.full), Math.round(q.state / MiB), q.inRam], [16 * 4 * 512, 0, 1088, 151, 500 * MiB]);
  // 얼마나 섞였는지 적혀 있지 않으면 모르는 모양이다: 예전처럼 셈한다
  put(qwen(), blocks);
  assert.strictEqual((await gguf.describe(f)).mixed, null);

  // Gemma 4 E4B(창을 두는 모델): 42 레이어, 여섯에 하나만 전부 기억하고, 뒤의 18개는 앞의 것을 같이 쓴다. 엔진 로그의 값은 272 + 21MiB 였다
  const swa = Array.from({ length: 42 }, (_, i) => i % 6 !== 5);
  put(
    [kv('general.architecture', 'str', 'gemma4'), kv('gemma4.block_count', 'u32', 42), kv('gemma4.embedding_length', 'u32', 2560), kv('gemma4.attention.head_count', 'u32', 8), kv('gemma4.attention.head_count_kv', 'u32', 2), kv('gemma4.attention.key_length', 'u32', 512), kv('gemma4.attention.value_length', 'u32', 512), kv('gemma4.attention.key_length_swa', 'u32', 256), kv('gemma4.attention.value_length_swa', 'u32', 256), kv('gemma4.attention.sliding_window', 'u32', 512), kv('gemma4.attention.shared_kv_layers', 'u32', 18), arr('gemma4.attention.sliding_window_pattern', 'bool', swa)],
    [tensor('per_layer_token_embd.weight', [8, 8], 0), tensor('token_embd.weight', [8, 8], 2856 * MiB), ...Array.from({ length: 42 }, (_, i) => tensor(`blk.${i}.attn_k.weight`, [8, 8], 3600 * MiB + i * 64))]
  );
  const g = (await gguf.describe(f)).mixed;
  assert.deepStrictEqual([at32k(g.full), Math.round((g.sliding * g.window * (34 / 32)) / MiB), g.window, g.state, g.inRam], [272, 21, 1024, 0, 2856 * MiB]);
  console.log('  ✓ 레이어마다 하는 일이 다른 모델: 실제로 쌓이는 만큼만 센다(진짜 엔진 로그의 값과 같다)');
}

// 어휘 하나마다 약속(await)을 기다리면, 모델을 훑는 동안 앱이 0.5~1초씩 멈칫한다. 시간은 PC 마다 다르므로 횟수를 센다
async function skipsVocab() {
  const f = path.join(tmp, 'model.gguf');
  let reads = 0;
  let waits = 0;
  const open = fsp.open;
  fsp.open = async (...a) => {
    const fh = await open(...a);
    const read = fh.read;
    fh.read = (...b) => (reads++, read.apply(fh, b));
    return fh;
  };
  const stop = promiseHooks.onInit(() => waits++);
  try {
    await gguf.describe(f);
  } finally {
    stop();
    fsp.open = open;
  }
  const strings = VOCAB.length + 30000;
  assert.ok(waits < strings / 20, `글자 ${strings}개를 건너뛰는 데 약속을 ${waits}개 만들었다`);
  assert.ok(reads <= Math.ceil(HEAD.length / (1 << 20)) + 4, `파일을 ${reads}번 읽었다`);
  console.log(`  ✓ 어휘를 하나씩 기다리지 않고 건너뛴다(글자 ${strings}개에 약속 ${waits}개, 파일 읽기 ${reads}번)`);
}

// 손상된 파일은 분명한 오류를 내야 한다
async function refusesBroken() {
  const f = path.join(tmp, 'broken.gguf');
  // 끊긴 자리: 첫머리, 어휘 가운데(글자 사이 · 1MB 보다 긴 글자 안), 텐서 정보
  const vocabAt = HEAD.indexOf('tokenizer.ggml.tokens');
  const longAt = HEAD.indexOf('longlonglonglong');
  for (const at of [10, 4096, vocabAt + 40, vocabAt + 200001, longAt + 1100000, HEAD.length - 60]) {
    fs.writeFileSync(f, HEAD.subarray(0, at));
    await assert.rejects(() => gguf.describe(f), /끊겼습니다/, '끊긴 자리 ' + at);
  }
  fs.writeFileSync(f, 'not a gguf file at all');
  await assert.rejects(() => gguf.describe(f), /GGUF 파일이 아닙니다/);
  // 글자의 길이가 엉터리: 파일보다 긴 것, 셀 수 없이 큰 것
  const lying = (len) => file([Buffer.concat([str('tokenizer.ggml.tokens'), u32(9), u32(8), u64(1000), ...Array(500).fill(str('ab')), u64(len), Buffer.alloc(4000)])]);
  fs.writeFileSync(f, lying(5000000));
  await assert.rejects(() => gguf.describe(f), /끊겼습니다/);
  fs.writeFileSync(f, lying(2n ** 63n));
  await assert.rejects(() => gguf.describe(f), /너무 큽니다/);
  console.log('  ✓ 손상된 파일은 알아볼 수 있는 오류로 거절한다');
}

// ---------- 진짜 모델 파일 ----------
async function compareWithOllama(root) {
  const blobs = path.join(root, 'blobs');
  const metaDir = path.join(root, 'metadata');
  const files = fs.existsSync(metaDir) ? fs.readdirSync(metaDir).filter((f) => f.endsWith('.json')) : [];
  if (!files.length) {
    console.log('비교할 Ollama 메타데이터가 없습니다:', metaDir);
    return;
  }
  let checked = 0;
  for (const f of files) {
    const blob = path.join(blobs, f.replace(/\.json$/, ''));
    if (!fs.existsSync(blob)) continue;
    const ref = JSON.parse(fs.readFileSync(path.join(metaDir, f), 'utf8')).kv || {};
    const t0 = process.hrtime.bigint();
    const d = await gguf.describe(blob);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const arch = ref['general.architecture'];
    assert.strictEqual(d.arch, arch, 'architecture');
    assert.strictEqual(d.contextLength, ref[`${arch}.context_length`], 'context_length');
    assert.strictEqual(d.blockCount, ref[`${arch}.block_count`], 'block_count');
    assert.strictEqual(d.chatTemplate, ref['tokenizer.chat_template'], 'chat_template');
    assert.strictEqual(d.title, ref['general.name'], 'name');
    assert.strictEqual(d.quantization, gguf.FTYPE[ref['general.file_type']], 'file_type');
    const c = caps.fromTemplate(d.chatTemplate);
    const kvMiBPer32k = (bytesPerElem) => Math.round((d.kvElemsPerToken * bytesPerElem * 32768) / 1048576);
    console.log(
      [
        d.title.padEnd(30),
        d.arch.padEnd(10),
        d.parameterSize.padStart(6),
        d.quantization.padEnd(7),
        `ctx ${d.contextLength}`.padEnd(11),
        `layers ${d.blockCount}`.padEnd(10),
        `KV@32K f16 ${kvMiBPer32k(2)}MiB / q8_0 ${kvMiBPer32k(34 / 32)}MiB`.padEnd(38),
        `caps ${c.capabilities.join(',')}${c.thinking ? (c.thinkingToggle ? ' (끌 수 있음)' : ' (항상 생각)') : ''}`.padEnd(42),
        `${(d.headerBytes / 1048576).toFixed(1)}MB header, ${ms.toFixed(0)}ms`,
      ].join(' | ')
    );
    checked++;
  }
  console.log(`  ✓ ${checked}개 파일이 Ollama 메타데이터와 일치`);
}

(async () => {
  fs.mkdirSync(tmp, { recursive: true });
  await readsRight();
  await mixedModels();
  await skipsVocab();
  await refusesBroken();
  if (REAL) await compareWithOllama(REAL);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('OK: 모델 파일 머리말 읽기 확인');
})().catch((e) => {
  console.error('FAIL:', e);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
});

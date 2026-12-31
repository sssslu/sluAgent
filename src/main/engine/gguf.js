// GGUF 파일 머리말 읽기. 모델을 올리지 않고도 이름·크기·양자화·최대 컨텍스트·대화 템플릿을 알아낸다.
// 형식: "GGUF" u32(version) u64(tensor 수) u64(KV 수) → KV 들 → 텐서 정보들 → (정렬) → 텐서 데이터
// 토크나이저 어휘 같은 큰 배열은 읽지 않고 건너뛴다.
const fsp = require('fs/promises');

const CHUNK = 1 << 20;
const T = { U8: 0, I8: 1, U16: 2, I16: 3, U32: 4, I32: 5, F32: 6, BOOL: 7, STR: 8, ARR: 9, U64: 10, I64: 11, F64: 12 };
const SIZE = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
const KEEP_ARRAY = 256; // 이보다 긴 배열은 값 대신 길이만 남긴다
const MAX_STRING = 8 << 20;

// general.file_type → 양자화 이름 (llama.cpp 의 llama_ftype)
const FTYPE = {
  0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 7: 'Q8_0', 8: 'Q5_0', 9: 'Q5_1', 10: 'Q2_K', 11: 'Q3_K_S', 12: 'Q3_K_M', 13: 'Q3_K_L',
  14: 'Q4_K_S', 15: 'Q4_K_M', 16: 'Q5_K_S', 17: 'Q5_K_M', 18: 'Q6_K', 19: 'IQ2_XXS', 20: 'IQ2_XS', 21: 'Q2_K_S', 22: 'IQ3_XS',
  23: 'IQ3_XXS', 24: 'IQ1_S', 25: 'IQ4_NL', 26: 'IQ3_S', 27: 'IQ3_M', 28: 'IQ2_S', 29: 'IQ2_M', 30: 'IQ4_XS', 31: 'IQ1_M', 32: 'BF16',
  36: 'TQ1_0', 37: 'TQ2_0',
};

// 파일을 앞에서부터 순서대로 읽는 작은 버퍼 리더
class Reader {
  constructor(fh) {
    this.fh = fh;
    this.buf = Buffer.alloc(0);
    this.off = 0; // buf 안의 위치
    this.pos = 0; // buf[0] 의 파일 위치
  }
  async need(n) {
    const have = this.buf.length - this.off;
    if (have >= n) return;
    const want = Math.max(CHUNK, n - have);
    const next = Buffer.alloc(have + want);
    this.buf.copy(next, 0, this.off);
    const { bytesRead } = await this.fh.read(next, have, want, this.pos + this.buf.length);
    this.pos += this.off;
    this.buf = next.subarray(0, have + bytesRead);
    this.off = 0;
    if (this.buf.length < n) throw new Error('GGUF 파일이 중간에 끊겼습니다(손상되었거나 다 받지 못한 파일).');
  }
  async skip(n) {
    const have = this.buf.length - this.off;
    if (n <= have) {
      this.off += n;
      return;
    }
    // 버퍼를 넘어가면 파일 위치만 옮긴다
    this.pos = this.pos + this.buf.length + (n - have);
    this.buf = Buffer.alloc(0);
    this.off = 0;
  }
  async u32() {
    await this.need(4);
    const v = this.buf.readUInt32LE(this.off);
    this.off += 4;
    return v;
  }
  async u64() {
    await this.need(8);
    const v = this.buf.readBigUInt64LE(this.off);
    this.off += 8;
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('GGUF 값이 너무 큽니다(손상된 파일).');
    return Number(v);
  }
  async str(keep = true) {
    const len = await this.u64();
    if (!keep || len > MAX_STRING) {
      await this.skip(len);
      return keep ? '' : undefined;
    }
    await this.need(len);
    const s = this.buf.toString('utf8', this.off, this.off + len);
    this.off += len;
    return s;
  }
  async scalar(type) {
    const n = SIZE[type];
    await this.need(n);
    const b = this.buf;
    const o = this.off;
    this.off += n;
    switch (type) {
      case T.U8:
        return b.readUInt8(o);
      case T.I8:
        return b.readInt8(o);
      case T.U16:
        return b.readUInt16LE(o);
      case T.I16:
        return b.readInt16LE(o);
      case T.U32:
        return b.readUInt32LE(o);
      case T.I32:
        return b.readInt32LE(o);
      case T.F32:
        return b.readFloatLE(o);
      case T.BOOL:
        return b.readUInt8(o) !== 0;
      case T.U64:
        return Number(b.readBigUInt64LE(o));
      case T.I64:
        return Number(b.readBigInt64LE(o));
      case T.F64:
        return b.readDoubleLE(o);
      default:
        throw new Error('알 수 없는 GGUF 값 형식 ' + type);
    }
  }
  async value(type) {
    if (type === T.STR) return this.str();
    if (type !== T.ARR) return this.scalar(type);
    const et = await this.u32();
    const count = await this.u64();
    const keep = count <= KEEP_ARRAY && et !== T.ARR;
    if (et === T.STR) {
      const out = [];
      for (let i = 0; i < count; i++) {
        // 버리는 글자(어휘 수십만 개)는 버퍼 안에 있는 동안 기다리지 않고 건너뛴다
        if (!keep && this.buf.length - this.off >= 8) {
          const end = this.off + 8 + Number(this.buf.readBigUInt64LE(this.off));
          if (end <= this.buf.length) {
            this.off = end;
            continue;
          }
        }
        const s = await this.str(keep);
        if (keep) out.push(s);
      }
      return keep ? out : { arrayLength: count };
    }
    if (et === T.ARR) throw new Error('중첩 배열이 든 GGUF 는 지원하지 않습니다.');
    if (!(et in SIZE)) throw new Error('알 수 없는 GGUF 배열 형식 ' + et);
    if (!keep) {
      await this.skip(count * SIZE[et]);
      return { arrayLength: count };
    }
    const out = [];
    for (let i = 0; i < count; i++) out.push(await this.scalar(et));
    return out;
  }
}

function paramLabel(n) {
  if (!(n > 0)) return '';
  if (n >= 1e9) {
    const b = n / 1e9;
    return (b >= 10 ? b.toFixed(1) : b.toFixed(2)).replace(/\.?0+$/, '') + 'B';
  }
  return Math.round(n / 1e6) + 'M';
}

const sum = (v) => (Array.isArray(v) ? v.reduce((a, b) => a + (Number(b) || 0), 0) : 0);

// 머리말을 읽어 { kv, tensorCount, paramCount, headerBytes, keepers, sizeOf } 를 돌려준다
//   keepers: 토큰마다 KV 캐시를 쌓는 레이어의 번호들(attn_k 가 있는 레이어), sizeOf(이름): 그 텐서의 바이트 수(없으면 0)
async function readHeader(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const r = new Reader(fh);
    await r.need(4);
    if (r.buf.toString('latin1', 0, 4) !== 'GGUF') throw new Error('GGUF 파일이 아닙니다.');
    r.off = 4;
    const version = await r.u32();
    if (version < 2 || version > 3) throw new Error(`지원하지 않는 GGUF 버전입니다 (v${version}).`);
    const tensorCount = await r.u64();
    const kvCount = await r.u64();
    if (kvCount > 100000 || tensorCount > 1000000) throw new Error('GGUF 머리말이 이상합니다(손상된 파일).');
    const kv = {};
    for (let i = 0; i < kvCount; i++) {
      const key = await r.str();
      const type = await r.u32();
      kv[key] = await r.value(type);
    }
    // 텐서 정보: 이름, 차원 수, 차원들, 형식, 위치 → 원소 수를 더해 파라미터 수를 구한다
    let paramCount = 0;
    const keepers = new Set();
    const at = new Map(); // 크기를 물을 텐서 → 자리
    const offsets = [];
    for (let i = 0; i < tensorCount; i++) {
      const name = await r.str();
      const block = /^blk\.(\d+)\.attn_k\.weight$/.exec(name);
      if (block) keepers.add(Number(block[1]));
      const nd = await r.u32();
      if (nd > 8) throw new Error('GGUF 텐서 정보가 이상합니다(손상된 파일).');
      let n = 1;
      for (let d = 0; d < nd; d++) n *= await r.u64();
      await r.skip(4);
      const offset = await r.u64();
      offsets.push(offset);
      if (!block && !name.startsWith('blk.')) at.set(name, offset);
      paramCount += n;
    }
    // 크기는 다음 텐서의 자리로 안다(형식마다 셈하지 않아도 되게)
    offsets.sort((a, b) => a - b);
    const sizeOf = (name) => {
      const from = at.get(name);
      const next = from === undefined ? undefined : offsets.find((o) => o > from);
      return next === undefined ? 0 : next - from;
    };
    return { version, kv, tensorCount, paramCount, headerBytes: r.pos + r.off, keepers, sizeOf };
  } finally {
    await fh.close();
  }
}

// 레이어마다 하는 일이 다른 모델이 쓰는 메모리. 레이어 수로 셈하면 실제의 4~10배가 되어, 넉넉히 들어갈 컨텍스트를 짧게 잡았다.
//   섞어 쓰는 모델(Qwen3.5 · 3.8): 네 레이어에 하나만 KV 를 쌓고, 나머지는 길이와 상관없는 상태 하나를 든다
//   창을 두는 모델(Gemma 4 · Muse-Glimmer): 대부분의 레이어가 최근 것만 기억하고, 뒤쪽 레이어는 앞의 것을 같이 쓰기도 한다
// → { full: 길이만큼 쌓이는 원소 수(토큰 하나), sliding: 창 안에서만 쌓이는 원소 수(칸 하나), window: 창의 칸 수,
//     state: 상태의 바이트 수, inRam: 그래픽카드에 올리지 않는 바이트 수 }. 이런 모델이 아니거나 모르는 모양이면 null
const UBATCH = 512; // 엔진이 한 번에 읽는 양: 창에 이만큼을 더 잡는다
function mixedMemory(h, a, { layers, heads, elems }) {
  const spare = Number(a('nextn_predict_layers')) || 0; // 맨 끝의 미리 짐작하는 레이어는 쓰지 않는다
  const n = layers - spare;
  const inRam = h.sizeOf('per_layer_token_embd.weight') + (h.sizeOf('output.weight') ? h.sizeOf('token_embd.weight') : 0);
  const own = [...h.keepers].filter((i) => i < n);
  const inner = Number(a('ssm.inner_size')) || 0;
  if (Number(a('full_attention_interval')) > 1 && inner > 0 && own.length > 0 && own.length < n) {
    const conv = Math.max(0, (Number(a('ssm.conv_kernel')) || 0) - 1);
    const each = inner * (Number(a('ssm.state_size')) || 0) + 2 * conv * inner;
    return { full: own.reduce((s, i) => s + heads(i) * elems, 0), sliding: 0, window: 0, state: (n - own.length) * each * 4, inRam };
  }
  const window = Number(a('attention.sliding_window')) || 0;
  const pattern = a('attention.sliding_window_pattern');
  if (window > 0 && Array.isArray(pattern) && pattern.length >= n) {
    const key = Number(a('attention.key_length_swa')) || 0;
    const value = Number(a('attention.value_length_swa')) || key;
    let full = 0;
    let sliding = 0;
    for (let i = 0; i < n - (Number(a('attention.shared_kv_layers')) || 0); i++) {
      if (pattern[i]) sliding += heads(i) * (key + value || elems);
      else full += heads(i) * elems;
    }
    return full > 0 ? { full, sliding, window: window + UBATCH, state: 0, inRam } : null;
  }
  return null;
}

// 화면과 엔진 관리에 필요한 값만 추린다
async function describe(file) {
  const h = await readHeader(file);
  const kv = h.kv;
  const arch = String(kv['general.architecture'] || '');
  const a = (k) => kv[`${arch}.${k}`];
  const layers = Number(a('block_count')) || 0;
  const embd = Number(a('embedding_length')) || 0;
  const heads = a('attention.head_count');
  const headsKv = a('attention.head_count_kv') ?? heads;
  const headN = Array.isArray(heads) ? heads[0] : Number(heads) || 0;
  const keyLen = Number(a('attention.key_length')) || (headN ? Math.floor(embd / headN) : 0);
  const valLen = Number(a('attention.value_length')) || keyLen;
  // 레이어마다 KV 헤드 수가 다른 모델은 배열로 들어 있다
  const kvHeadsTotal = Array.isArray(headsKv) ? sum(headsKv) : (Number(headsKv) || 0) * layers;
  // 토큰 하나가 KV 캐시에서 차지하는 원소 수(K + V). 바이트 수는 KV 형식에 따라 곱한다(f16 = 2, q8_0 ≈ 1.0625)
  const kvElemsPerToken = kvHeadsTotal * (keyLen + valLen);
  const mixed = mixedMemory(h, a, { layers, heads: (i) => (Array.isArray(headsKv) ? Number(headsKv[i]) || 0 : Number(headsKv) || 0), elems: keyLen + valLen });
  const ftype = kv['general.file_type'];
  return {
    arch,
    title: String(kv['general.name'] || kv['general.basename'] || ''),
    sizeLabel: String(kv['general.size_label'] || ''),
    paramCount: h.paramCount,
    parameterSize: paramLabel(h.paramCount),
    quantization: FTYPE[ftype] || (ftype === undefined ? '' : 'type' + ftype),
    contextLength: Number(a('context_length')) || 0,
    blockCount: layers,
    kvElemsPerToken,
    mixed,
    chatTemplate: typeof kv['tokenizer.chat_template'] === 'string' ? kv['tokenizer.chat_template'] : '',
    headerBytes: h.headerBytes,
    version: h.version,
  };
}

module.exports = { readHeader, describe, paramLabel, FTYPE };

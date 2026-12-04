// 가짜 Hugging Face 서버(화면 시험용): 어떤 저장소·양자화를 달라고 해도 작은 가짜 GGUF 를 천천히 내려 준다.
// 실제 모델을 받지 않고 설치 진행률·취소·이어받기·완료 화면을 확인할 때 쓴다.
//   node scripts/dev/mock-hf.js [포트=11997] [크기MB=24]
//   앱:  SLUAGENT_HF_BASE=http://127.0.0.1:11997  (그리고 시험용 SLUAGENT_HOME, --user-data-dir)
// 받은 파일은 머리말만 진짜 형식이라 목록·정보 표시는 되지만 엔진에 올리면 "손상된 파일" 오류가 난다(그 안내도 확인할 수 있다).
const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.argv[2]) || 11997;
const SIZE = (Number(process.argv[3]) || 24) * 1024 * 1024;
const QUANTS = ['IQ2', 'IQ2_M', 'Q2_K', 'Q2_K_M', 'PQ2_0', 'IQ3_XXS', 'IQ3_S', 'IQ3_M', 'Q3_K_S', 'Q3_K_M', 'Q3_K_L', 'Q3_K_XL', 'IQ4_XS', 'IQ4_NL', 'Q4_0', 'Q4_1', 'Q4_K_S', 'Q4_K_M', 'Q4_K_XL', 'Q5_0', 'Q5_K_S', 'Q5_K_M', 'Q6_K', 'Q8_0', 'Q8_K_XL'];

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

const data = makeGguf('Mock Model', SIZE);
const sha = crypto.createHash('sha256').update(data).digest('hex');

http
  .createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    let m;
    if ((m = /^\/api\/models\/([^/]+\/[^/]+)$/.exec(u.pathname))) return json(200, { id: m[1], sha: 'rev1' });
    if ((m = /^\/api\/models\/([^/]+\/[^/]+)\/tree\/rev1$/.exec(u.pathname))) {
      return json(200, QUANTS.map((q) => ({ type: 'file', path: `model.${q}.gguf`, size: data.length, lfs: { oid: sha, size: data.length } })));
    }
    if ((m = /^\/([^/]+\/[^/]+)\/resolve\/rev1\/(.+)$/.exec(u.pathname))) {
      const r = /bytes=(\d+)-/.exec(req.headers.range || '');
      const start = r ? Number(r[1]) : 0;
      if (start >= data.length) return res.writeHead(416).end();
      const body = data.subarray(start);
      console.log(`${req.method} ${u.pathname}${r ? ' [' + req.headers.range + ']' : ''}`);
      res.writeHead(r ? 206 : 200, { 'Content-Length': body.length, ...(r ? { 'Content-Range': `bytes ${start}-${data.length - 1}/${data.length}` } : {}) });
      // 천천히: 256KB 를 40ms 마다(24MB 면 4초쯤)
      let off = 0;
      const t = setInterval(() => {
        if (res.destroyed) return clearInterval(t);
        res.write(body.subarray(off, off + 262144));
        off += 262144;
        if (off >= body.length) {
          clearInterval(t);
          res.end();
        }
      }, 40);
      return;
    }
    json(404, {});
  })
  .listen(PORT, '127.0.0.1', () => console.log(`mock HF on http://127.0.0.1:${PORT} (${(data.length / 1048576).toFixed(0)}MB, sha256 ${sha.slice(0, 12)}…)`));

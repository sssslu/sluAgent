// 시험용 문서 만들기(ZIP · docx · xlsx · pptx · hwpx · PDF · GGUF). test-docs.js, test-attach.js, attach-mock.js 가 쓴다.
const zlib = require('zlib');
const crypto = require('crypto');

const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

// files: { 경로: 글 | Buffer }. stored: 압축하지 않을 경로들
function zip(files, { stored = [], flags = 0 } = {}) {
  const parts = [];
  const dir = [];
  let at = 0;
  for (const [name, v] of Object.entries(files)) {
    const raw = Buffer.from(v);
    const store = stored.includes(name);
    const data = store ? raw : zlib.deflateRawSync(raw);
    const n = Buffer.from(name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(flags, 6);
    h.writeUInt16LE(store ? 0 : 8, 8);
    h.writeUInt32LE(crc32(raw), 14);
    h.writeUInt32LE(data.length, 18);
    h.writeUInt32LE(raw.length, 22);
    h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    h.copy(c, 6, 4, 30);
    c.writeUInt32LE(at, 42);
    parts.push(h, n, data);
    dir.push(c, n);
    at += 30 + n.length + data.length;
  }
  const d = Buffer.concat(dir);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(dir.length / 2, 8);
  e.writeUInt16LE(dir.length / 2, 10);
  e.writeUInt32LE(d.length, 12);
  e.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, d, e]);
}

const docx = (body) => zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>` });

// objs: [번호, 본문(글 또는 { dict, data })]. 압축은 부르는 쪽이 정한다
function pdf(objs, trailer = '/Root 1 0 R') {
  const out = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  for (const [n, v] of objs) {
    out.push(Buffer.from(`${n} 0 obj\n`));
    if (typeof v === 'string') out.push(Buffer.from(v, 'latin1'));
    else out.push(Buffer.from(`<< ${v.dict || ''} /Length ${v.data.length} >>\nstream\n`, 'latin1'), Buffer.from(v.data, 'latin1'), Buffer.from('\nendstream'));
    out.push(Buffer.from('\nendobj\n'));
  }
  out.push(Buffer.from(`trailer\n<< ${trailer} >>\nstartxref\n0\n%%EOF\n`, 'latin1'));
  return Buffer.concat(out);
}
const flate = (s, dict = '') => ({ dict: `/Filter /FlateDecode ${dict}`, data: zlib.deflateSync(Buffer.from(s, 'latin1')) });

// 한 쪽짜리 PDF: 본문 명령과 글꼴 사전
const onePage = (content, font, extra = [], trailer) =>
  pdf([[1, '<< /Type /Catalog /Pages 2 0 R >>'], [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /Font << /F1 5 0 R >> >> >>'], [3, '<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>'], [4, typeof content === 'string' ? flate(content) : content], [5, font], ...extra], trailer);

// 머리말만 진짜인 GGUF. kv: { 이름: 글 | 수 | 참거짓 }
function gguf(kv, pad = 4096) {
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
  const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  const items = Object.entries(kv).map(([k, v]) => Buffer.concat([str(k), ...(typeof v === 'string' ? [u32(8), str(v)] : typeof v === 'boolean' ? [u32(7), Buffer.from([v ? 1 : 0])] : [u32(4), u32(v)])]));
  return Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(items.length), ...items, crypto.randomBytes(pad)]);
}
const modelGguf = (title, pad) =>
  gguf({ 'general.architecture': 'llama', 'general.name': title, 'general.file_type': 15, 'llama.context_length': 32768, 'llama.block_count': 4, 'llama.embedding_length': 256, 'llama.attention.head_count': 4, 'tokenizer.chat_template': '{% if tools %}<tool_call>{% endif %}{{ messages }}' }, pad);
const visionGguf = (pad) => gguf({ 'general.architecture': 'clip', 'clip.has_vision_encoder': true }, pad);

module.exports = { zip, docx, pdf, flate, onePage, gguf, modelGguf, visionGguf };

// ZIP 읽기(필요한 만큼만). docx · xlsx · pptx · hwpx 는 모두 XML 을 담은 ZIP 이다.
// 풀었을 때의 크기를 막아 둔다: 몇 KB 짜리 파일이 수 GB 로 풀리게 만들 수 있다.
const zlib = require('zlib');

const MAX_ENTRY = 128 * 1024 * 1024;
const MAX_TOTAL = 384 * 1024 * 1024;

class Zip {
  constructor(buf) {
    this.buf = buf;
    this.entries = new Map();
    this.used = 0;
    const end = findEnd(buf);
    if (end < 0) throw new Error('파일이 손상되었거나 다 받지 못한 파일입니다.');
    const count = buf.readUInt16LE(end + 10);
    let p = buf.readUInt32LE(end + 16);
    for (let i = 0; i < count && p + 46 <= buf.length; i++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) break;
      const nameLen = buf.readUInt16LE(p + 28);
      const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
      this.entries.set(name, {
        flags: buf.readUInt16LE(p + 8),
        method: buf.readUInt16LE(p + 10),
        size: buf.readUInt32LE(p + 20),
        full: buf.readUInt32LE(p + 24),
        at: buf.readUInt32LE(p + 42),
      });
      p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    }
  }

  has(name) {
    return this.entries.has(name);
  }

  names() {
    return [...this.entries.keys()];
  }

  // 파일 하나를 푼다. 없으면 null
  read(name) {
    const e = this.entries.get(name);
    if (!e) return null;
    if (e.flags & 1) throw new Error('암호가 걸린 파일은 읽지 못합니다.');
    if (e.at + 30 > this.buf.length || this.buf.readUInt32LE(e.at) !== 0x04034b50) throw new Error('파일이 손상되었습니다.');
    const from = e.at + 30 + this.buf.readUInt16LE(e.at + 26) + this.buf.readUInt16LE(e.at + 28);
    const raw = this.buf.subarray(from, from + e.size);
    let out;
    if (e.method === 0) out = raw;
    else if (e.method === 8) {
      try {
        out = zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY });
      } catch (err) {
        throw new Error(err && err.code === 'ERR_BUFFER_TOO_LARGE' ? '풀었을 때 너무 큰 파일입니다.' : '파일이 손상되었습니다.');
      }
    } else throw new Error('지원하지 않는 압축 방식입니다.');
    this.used += out.length;
    if (this.used > MAX_TOTAL) throw new Error('풀었을 때 너무 큰 파일입니다.');
    return out;
  }

  text(name) {
    const b = this.read(name);
    return b ? b.toString('utf8').replace(/^\uFEFF/, '') : null;
  }
}

// 끝 표시(End of central directory)는 파일 끝에서 64KB 안에 있다
function findEnd(buf) {
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65535; i--) if (buf.readUInt32LE(i) === 0x06054b50) return i;
  return -1;
}

module.exports = { Zip };

// 파일들을 ZIP 하나로 묶는다. 압축은 하지 않는다 — 그림 · 영상은 이미 압축되어 있어 더 줄지 않고 시간만 걸린다.
// 4GB 를 넘거나 65,535개를 넘으면 ZIP64 로 적는다(Windows 탐색기가 읽는다).
const fsp = require('fs/promises');
const { crc32 } = require('zlib');
const { renameRetry } = require('../engine/fetchfile');
const { abortError } = require('../abort');

const U16 = 0xffff;
const U32 = 0xffffffff;
const UTF8 = 0x0800; // 이름이 UTF-8 임을 알리는 표시
const CHUNK = 1 << 20;

// 시각 → DOS 의 날짜 · 시각(2초 단위)
function dosTime(ms) {
  const d = new Date(ms || Date.now());
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

// 숫자들을 차례로 적은 버퍼. parts: [바이트 수, 값] …
function pack(...parts) {
  const b = Buffer.alloc(parts.reduce((n, [w]) => n + w, 0));
  let o = 0;
  for (const [w, v] of parts) {
    if (w === 8) b.writeBigUInt64LE(BigInt(v), o);
    else b.writeUIntLE(v, o, w);
    o += w;
  }
  return b;
}

// entries: [{ name: 'ZIP 안에서의 이름', file: 실제 파일, time: 시각(ms) }]. 다 쓴 뒤에야 dest 가 생긴다(도중에 실패하면 남기지 않는다)
//   limit: 이 크기부터 ZIP64 로 적는다(시험에서 줄여 본다)
async function writeZip(dest, entries, { limit = U32, signal } = {}) {
  const wide = (v) => v >= limit; // 4바이트에 들어가지 않는 값
  const short = (v) => (wide(v) ? U32 : v);
  const tmp = `${dest}.${process.pid}-${Date.now().toString(36)}.part`;
  const out = await fsp.open(tmp, 'w');
  try {
    let pos = 0;
    const put = async (buf) => {
      await out.write(buf, 0, buf.length, pos);
      pos += buf.length;
    };
    const index = [];
    const chunk = Buffer.allocUnsafe(CHUNK);
    for (const e of entries) {
      const name = Buffer.from(e.name, 'utf8');
      const { time, date } = dosTime(e.time);
      const src = await fsp.open(e.file, 'r');
      try {
        const big = wide((await src.stat()).size);
        const at = pos;
        const head = (crc, size) => Buffer.concat([pack([4, 0x04034b50], [2, big ? 45 : 20], [2, UTF8], [2, 0], [2, time], [2, date], [4, crc], [4, big ? U32 : size], [4, big ? U32 : size], [2, name.length], [2, big ? 20 : 0]), name, big ? pack([2, 1], [2, 16], [8, size], [8, size]) : Buffer.alloc(0)]);
        await put(head(0, 0)); // 자리만 잡아 두고, 다 읽은 뒤에 크기와 체크섬을 적는다
        let crc = 0;
        let size = 0;
        for (;;) {
          if (signal && signal.aborted) throw abortError();
          const { bytesRead } = await src.read(chunk, 0, CHUNK, size);
          if (!bytesRead) break;
          const part = chunk.subarray(0, bytesRead);
          crc = crc32(part, crc);
          size += bytesRead;
          await put(part);
        }
        const done = head(crc, size);
        await out.write(done, 0, done.length, at);
        index.push({ name, time, date, crc, size, at });
      } finally {
        await src.close();
      }
    }
    const start = pos;
    for (const f of index) {
      const long = [f.size, f.size, f.at].filter(wide);
      const extra = long.length ? pack([2, 1], [2, long.length * 8], ...long.map((v) => [8, v])) : Buffer.alloc(0);
      await put(Buffer.concat([pack([4, 0x02014b50], [2, 45], [2, long.length ? 45 : 20], [2, UTF8], [2, 0], [2, f.time], [2, f.date], [4, f.crc], [4, short(f.size)], [4, short(f.size)], [2, f.name.length], [2, extra.length], [2, 0], [2, 0], [2, 0], [4, 0], [4, short(f.at)]), f.name, extra]));
    }
    const size = pos - start;
    const n = index.length;
    if (n >= U16 || wide(size) || wide(start)) {
      const at = pos;
      await put(pack([4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, n], [8, n], [8, size], [8, start]));
      await put(pack([4, 0x07064b50], [4, 0], [8, at], [4, 1]));
    }
    await put(pack([4, 0x06054b50], [2, 0], [2, 0], [2, Math.min(n, U16)], [2, Math.min(n, U16)], [4, short(size)], [4, short(start)], [2, 0]));
    await out.close();
    await renameRetry(tmp, dest);
  } catch (e) {
    await out.close().catch(() => {});
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

module.exports = { writeZip };

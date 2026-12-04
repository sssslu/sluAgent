// 앱 아이콘(assets/icon.png, 256x256)을 외부 도구 없이 생성한다.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const S = 256;
const px = Buffer.alloc(S * S * 4);
const lerp = (a, b, t) => a + (b - a) * t;
const c1 = [124, 156, 255];
const c2 = [167, 139, 250];
const dark = [14, 16, 26];

function coverage(fn, x, y) {
  // 4x4 슈퍼샘플링으로 가장자리 부드럽게
  let n = 0;
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if (fn(x + (i + 0.5) / 4, y + (j + 0.5) / 4)) n++;
  return n / 16;
}
const R = 56;
const inRound = (x, y) => {
  const dx = Math.max(R - x, 0, x - (S - R));
  const dy = Math.max(R - y, 0, y - (S - R));
  return dx * dx + dy * dy <= R * R;
};
const cx = S / 2;
const cy = S / 2;
const ring = (x, y) => {
  const d = Math.hypot(x - cx, y - cy);
  return d <= 78 && d >= 52;
};
const dot = (x, y) => Math.hypot(x - cx, y - cy) <= 24;
// 링의 오른쪽 위를 살짝 잘라 "덮개"처럼 보이게
const notch = (x, y) => x - cx > 18 && cy - y > 18 && Math.abs(x - cx - (cy - y)) < 16;

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const a = coverage(inRound, x, y);
    const t = (x + y) / (2 * S);
    let r = lerp(c1[0], c2[0], t);
    let g = lerp(c1[1], c2[1], t);
    let b = lerp(c1[2], c2[2], t);
    const m = Math.max(coverage((u, v) => ring(u, v) && !notch(u, v), x, y), coverage(dot, x, y));
    r = lerp(r, dark[0], m);
    g = lerp(g, dark[1], m);
    b = lerp(b, dark[2], m);
    const o = (y * S + x) * 4;
    px[o] = Math.round(r);
    px[o + 1] = Math.round(g);
    px[o + 2] = Math.round(b);
    px[o + 3] = Math.round(a * 255);
  }
}

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const raw = Buffer.alloc((S * 4 + 1) * S);
for (let y = 0; y < S; y++) {
  raw[y * (S * 4 + 1)] = 0;
  px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0);
ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8;
ihdr[9] = 6;
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
const out = path.join(__dirname, '..', 'assets', 'icon.png');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, png);
console.log('아이콘 생성:', out, png.length, 'bytes');

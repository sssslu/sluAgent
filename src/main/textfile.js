// 텍스트 파일을 원래 인코딩 그대로 읽고 쓴다.
//   UTF-8(BOM 있음 · 없음) · UTF-16 LE/BE(BOM 있음) · CP949(한국어 Windows 의 ANSI — 오래된 .bat .ini .csv .txt)
// 예전에는 무엇이든 UTF-8 로 읽어서 UTF-8 로 다시 썼다. 그래서 CP949 파일은 한 군데만 고쳐도 한글이 전부 깨진 채로
// 저장됐고, BOM 이 있던 파일은 BOM 이 사라졌다(BOM 없는 .ps1 · .csv 는 Windows PowerShell · Excel 이 한글을 잘못 읽는다).

const NAMES = { utf8: 'UTF-8', utf16le: 'UTF-16 LE', utf16be: 'UTF-16 BE', cp949: 'CP949(ANSI)' };

// 틀린 바이트가 하나라도 있으면 null (대충 읽어서 깨진 글자를 만들지 않는다)
function strict(label, buf) {
  try {
    return new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
}

// CP949 로 쓰기: Node 에는 쓰는 쪽 표가 없다. 읽는 쪽(TextDecoder)으로 두 바이트 글자를 모두 풀어 거꾸로 된 표를 한 번 만든다.
let table = null;
function cp949Table() {
  if (table) return table;
  table = new Map();
  let dec;
  try {
    dec = new TextDecoder('euc-kr', { fatal: true });
  } catch {
    return table; // 이 실행 환경에는 한국어 인코딩이 없다 → CP949 파일은 '알 수 없음' 으로 다룬다
  }
  const pair = Buffer.alloc(2);
  for (let hi = 0x81; hi <= 0xfe; hi++) {
    for (let lo = 0x41; lo <= 0xfe; lo++) {
      pair[0] = hi;
      pair[1] = lo;
      let ch;
      try {
        ch = dec.decode(pair);
      } catch {
        continue;
      }
      if (ch.length !== 1) continue;
      const code = ch.charCodeAt(0);
      if (code >= 0x80 && code !== 0xfffd && !table.has(code)) table.set(code, (hi << 8) | lo);
    }
  }
  return table;
}

function toCp949(text) {
  const map = cp949Table();
  const out = Buffer.allocUnsafe(text.length * 2);
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) {
      out[n++] = c;
      continue;
    }
    const v = map.get(c);
    if (v === undefined) {
      const ch = String.fromCodePoint(text.codePointAt(i));
      const e = new Error('CP949 로 쓸 수 없는 글자: ' + ch);
      e.code = 'EENCODE';
      e.char = ch;
      throw e;
    }
    out[n++] = v >> 8;
    out[n++] = v & 0xff;
  }
  return Buffer.from(out.subarray(0, n));
}

// 파일 내용 → { text, enc, bom }
//   enc: 'utf8' | 'utf16le' | 'utf16be' | 'cp949' | 'binary' | 'unknown'
//   'unknown' 은 어느 것으로도 정확히 읽히지 않는 파일이다. text 는 보여 주기용이고(깨진 글자가 섞일 수 있다) 고쳐 쓰면 안 된다.
function decode(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const body = buf.subarray(3);
    const t = strict('utf-8', body);
    return t === null ? { text: body.toString('utf8'), enc: 'unknown', bom: true } : { text: t, enc: 'utf8', bom: true };
  }
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    const le = buf[0] === 0xff;
    const t = buf.length % 2 === 0 ? strict(le ? 'utf-16le' : 'utf-16be', buf.subarray(2)) : null;
    if (t !== null) return { text: t, enc: le ? 'utf16le' : 'utf16be', bom: true };
    // BOM 처럼 시작하지만 UTF-16 이 아니다 → 아래에서 걸러진다
  }
  if (buf.subarray(0, 4096).includes(0)) return { text: '', enc: 'binary', bom: false };
  const u = strict('utf-8', buf);
  if (u !== null) return { text: u, enc: 'utf8', bom: false };
  const k = strict('euc-kr', buf);
  if (k !== null) {
    // 되써서 똑같은 바이트가 나올 때만 CP949 로 본다. 이 조건이 맞으면 고치지 않은 글자는 바이트까지 그대로 남는다
    // (다른 ANSI 인코딩이 우연히 CP949 로 풀린 파일이어도 마찬가지다).
    try {
      if (toCp949(k).equals(buf)) return { text: k, enc: 'cp949', bom: false };
    } catch {}
  }
  return { text: buf.toString('utf8'), enc: 'unknown', bom: false };
}

// 글 → 파일 내용. CP949 에 없는 글자가 있으면 code 'EENCODE' 오류(char 에 그 글자).
function encode(text, { enc = 'utf8', bom = false } = {}) {
  if (enc === 'utf8') {
    const body = Buffer.from(text, 'utf8');
    return bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
  }
  if (enc === 'utf16le') return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  if (enc === 'utf16be') return Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
  if (enc === 'cp949') return toCp949(text);
  throw new Error('이 인코딩으로는 쓸 수 없습니다: ' + enc);
}

const label = (d) => (d.enc === 'utf8' ? (d.bom ? 'UTF-8(BOM)' : 'UTF-8') : NAMES[d.enc] || '알 수 없는 인코딩');
// 다시 쓸 수 있는 인코딩인가
const writable = (d) => !!NAMES[d.enc];
// 보통의 UTF-8(BOM 없음)인가 — 따로 알릴 것이 없다
const plain = (d) => d.enc === 'utf8' && !d.bom;

// 큰 파일을 조금씩 읽을 때: 앞부분만 보고 디코더를 고른다. 텍스트가 아니면 null.
function streamDecoder(head) {
  let name = 'utf-8';
  if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) name = 'utf-16le';
  else if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) name = 'utf-16be';
  else if (head.includes(0)) return null;
  else {
    try {
      // stream: true — 조각 끝에서 글자가 잘린 것은 오류로 치지 않는다
      new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
    } catch {
      name = 'euc-kr';
    }
  }
  try {
    return new TextDecoder(name);
  } catch {
    return new TextDecoder('utf-8');
  }
}

module.exports = { decode, encode, label, writable, plain, streamDecoder };

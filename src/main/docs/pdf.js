// PDF 에서 글만 꺼낸다. 그림 · 서식 · 배치는 버리고, 글자의 위치로 줄바꿈과 띄어쓰기만 되살린다.
//   extract(buf) → { text, pages, unread: 글자를 알아내지 못한 비율(0~1) }
// 하지 않는 것: 암호가 걸린 PDF, 스캔한(그림뿐인) PDF, 글자표(ToUnicode)가 빠진 한글 글꼴 — 꺼내지 못했다고 알린다.
// 객체는 상호참조표를 믿지 않고 파일을 훑어 찾는다: 표가 깨진 파일도 읽히고, 같은 번호가 여럿이면 뒤에 나온 것(나중에 고친 것)이 이긴다.
const zlib = require('zlib');

const MAX_STREAM = 128 * 1024 * 1024;
const MAX_PAGES = 3000;

const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([...'()<>[]{}/%'].map((c) => c.charCodeAt(0)));

class Ref {
  constructor(num) {
    this.num = num;
  }
}
class Name {
  constructor(v) {
    this.v = v;
  }
}
class Op {
  constructor(v) {
    this.v = v;
  }
}
class Str {
  constructor(v) {
    this.v = v; // 바이트를 그대로 담은 글(한 글자 = 한 바이트)
  }
}
const EOF = new Op('');
const nameOf = (v) => (v instanceof Name ? v.v : '');

// 값 읽기. s 는 바이트를 한 글자씩 담은 글(latin1)
class Lexer {
  constructor(s, pos = 0, end = s.length) {
    this.s = s;
    this.p = pos;
    this.end = end;
  }
  skip() {
    for (;;) {
      while (this.p < this.end && WS.has(this.s.charCodeAt(this.p))) this.p++;
      if (this.p < this.end && this.s[this.p] === '%') {
        while (this.p < this.end && this.s[this.p] !== '\n' && this.s[this.p] !== '\r') this.p++;
      } else return;
    }
  }
  word() {
    const from = this.p;
    while (this.p < this.end) {
      const c = this.s.charCodeAt(this.p);
      if (WS.has(c) || DELIM.has(c)) break;
      this.p++;
    }
    return this.s.slice(from, this.p);
  }
  // refs: "12 0 R" 을 참조로 묶을지(본문 명령에는 참조가 없다)
  value(refs = true, depth = 0) {
    this.skip();
    if (this.p >= this.end || depth > 200) return EOF;
    const c = this.s[this.p];
    if (c === '/') {
      this.p++;
      return new Name(this.word().replace(/#([0-9a-f]{2})/gi, (m, x) => String.fromCharCode(parseInt(x, 16))));
    }
    if (c === '(') return this.literal();
    if (c === '<') {
      if (this.s[this.p + 1] === '<') {
        this.p += 2;
        const d = Object.create(null);
        for (;;) {
          const k = this.value(refs, depth + 1);
          if (k === EOF || (k instanceof Op && k.v === '>>')) return d;
          if (!(k instanceof Name)) continue;
          const v = this.value(refs, depth + 1);
          if (v === EOF || (v instanceof Op && v.v === '>>')) return d;
          d[k.v] = v;
        }
      }
      const stop = this.s.indexOf('>', this.p);
      const to = stop < 0 ? this.end : stop;
      let hex = this.s.slice(this.p + 1, to).replace(/[^0-9a-f]/gi, '');
      if (hex.length % 2) hex += '0';
      this.p = Math.min(this.end, to + 1);
      return new Str(Buffer.from(hex, 'hex').toString('latin1'));
    }
    if (c === '>') {
      this.p += this.s[this.p + 1] === '>' ? 2 : 1;
      return new Op('>>');
    }
    if (c === '[') {
      this.p++;
      const a = [];
      for (;;) {
        const v = this.value(refs, depth + 1);
        if (v === EOF || (v instanceof Op && v.v === ']')) return a;
        a.push(v);
      }
    }
    if (c === ']' || c === '{' || c === '}' || c === ')') {
      this.p++;
      return new Op(c);
    }
    const w = this.word();
    if (/^[+-]?(\d+\.?\d*|\.\d+)/.test(w)) {
      const n = parseFloat(w);
      if (refs && /^\d+$/.test(w)) {
        const m = /^[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+R(?![\w.])/.exec(this.s.slice(this.p, this.p + 24));
        if (m) {
          this.p += m[0].length;
          return new Ref(n);
        }
      }
      return n;
    }
    if (w === 'true') return true;
    if (w === 'false') return false;
    if (w === 'null') return null;
    if (!w) this.p++;
    return new Op(w || c);
  }
  literal() {
    let out = '';
    let depth = 1;
    this.p++;
    while (this.p < this.end) {
      const c = this.s[this.p++];
      if (c === '\\') {
        const e = this.s[this.p++];
        if (e === undefined) break;
        if (e >= '0' && e <= '7') {
          let o = e;
          while (o.length < 3 && this.s[this.p] >= '0' && this.s[this.p] <= '7') o += this.s[this.p++];
          out += String.fromCharCode(parseInt(o, 8) & 255);
        } else if (e === '\r') {
          if (this.s[this.p] === '\n') this.p++;
        } else if (e !== '\n') out += { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[e] ?? e;
      } else if (c === '(') {
        depth++;
        out += c;
      } else if (c === ')') {
        if (--depth === 0) break;
        out += c;
      } else out += c;
    }
    return new Str(out);
  }
}

// ---------- 압축 풀기 ----------
function inflate(b) {
  const opt = { maxOutputLength: MAX_STREAM, finishFlush: zlib.constants.Z_SYNC_FLUSH }; // 끝이 잘린 것도 읽히는 데까지
  try {
    return zlib.inflateSync(b, opt);
  } catch {
    return zlib.inflateRawSync(b.subarray(2), opt);
  }
}

function lzw(b, early) {
  const out = [];
  let table = [];
  const reset = () => {
    table = [];
    for (let i = 0; i < 256; i++) table.push([i]);
    table.push(null, null);
  };
  reset();
  let bits = 9;
  let acc = 0;
  let have = 0;
  let prev = null;
  for (const byte of b) {
    acc = (acc << 8) | byte;
    have += 8;
    if (have < bits) continue;
    const code = (acc >> (have - bits)) & ((1 << bits) - 1);
    have -= bits;
    acc &= (1 << have) - 1;
    if (code === 256) {
      reset();
      bits = 9;
      prev = null;
      continue;
    }
    if (code === 257) break;
    let cur = table[code];
    if (!cur) {
      if (!prev) break;
      cur = [...prev, prev[0]];
    }
    for (const x of cur) out.push(x);
    if (out.length > MAX_STREAM) break;
    if (prev) table.push([...prev, cur[0]]);
    prev = cur;
    const n = table.length + early;
    bits = n >= 2048 ? 12 : n >= 1024 ? 11 : n >= 512 ? 10 : 9;
  }
  return Buffer.from(out);
}

function ascii85(s) {
  const out = [];
  let group = [];
  const flush = (n) => {
    let v = 0;
    for (let i = 0; i < 5; i++) v = v * 85 + (group[i] ?? 84);
    for (let i = 0; i < n; i++) out.push(Math.floor(v / 256 ** (3 - i)) & 255);
    group = [];
  };
  for (const c of s.replace(/^\s*<~/, '')) {
    if (c === '~') break;
    if (c === 'z' && !group.length) out.push(0, 0, 0, 0);
    else if (c >= '!' && c <= 'u') {
      group.push(c.charCodeAt(0) - 33);
      if (group.length === 5) flush(4);
    }
  }
  if (group.length > 1) flush(group.length - 1);
  return Buffer.from(out);
}

function unpredict(b, parms) {
  const pred = parms.Predictor || 1;
  if (pred < 2) return b;
  const colors = parms.Colors || 1;
  const bpc = parms.BitsPerComponent || 8;
  const bpp = Math.max(1, (colors * bpc) >> 3);
  const row = Math.ceil(((parms.Columns || 1) * colors * bpc) / 8);
  if (pred === 2) {
    if (bpc !== 8) return b;
    const out = Buffer.from(b);
    for (let r = 0; r + row <= out.length; r += row) for (let i = bpp; i < row; i++) out[r + i] = (out[r + i] + out[r + i - bpp]) & 255;
    return out;
  }
  const rows = Math.ceil(b.length / (row + 1));
  const out = Buffer.alloc(rows * row);
  for (let r = 0; r < rows; r++) {
    const type = b[r * (row + 1)];
    for (let i = 0; i < row; i++) {
      const x = b[r * (row + 1) + 1 + i] || 0;
      const o = r * row + i;
      const left = i >= bpp ? out[o - bpp] : 0;
      const up = r ? out[o - row] : 0;
      const ul = r && i >= bpp ? out[o - row - bpp] : 0;
      let add = 0;
      if (type === 1) add = left;
      else if (type === 2) add = up;
      else if (type === 3) add = (left + up) >> 1;
      else if (type === 4) {
        const p = left + up - ul;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - ul);
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : ul;
      }
      out[o] = (x + add) & 255;
    }
  }
  return out;
}

// ---------- 글자 이름 → 유니코드(글꼴이 Differences 로 적는 이름) ----------
const GLYPH = {};
{
  const put = (names, chars) => names.split(' ').forEach((n, i) => (GLYPH[n] = [...chars][i]));
  put('space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash', ' !"#$%&\'()*+,-./');
  put('zero one two three four five six seven eight nine colon semicolon less equal greater question at', '0123456789:;<=>?@');
  put('bracketleft backslash bracketright asciicircum underscore grave braceleft bar braceright asciitilde', '[\\]^_`{|}~');
  put('quoteleft quoteright quotedblleft quotedblright quotesinglbase quotedblbase guillemotleft guillemotright guilsinglleft guilsinglright', '‘’“”‚„«»‹›');
  put('endash emdash bullet ellipsis dagger daggerdbl perthousand trademark copyright registered degree plusminus multiply divide minus', '–—•…†‡‰™©®°±×÷−');
  put('section paragraph periodcentered cent sterling yen Euro currency florin exclamdown questiondown ordfeminine ordmasculine', '§¶·¢£¥€¤ƒ¡¿ªº');
  put('onehalf onequarter threequarters onesuperior twosuperior threesuperior mu logicalnot brokenbar nbspace sfthyphen fraction', '½¼¾¹²³µ¬¦ -⁄');
  put('AE ae OE oe Oslash oslash germandbls Eth eth Thorn thorn dotlessi Lslash lslash Scaron scaron Zcaron zcaron Ydieresis Ccedilla ccedilla Aring aring', 'ÆæŒœØøßÐðÞþıŁłŠšŽžŸÇçÅå');
  Object.assign(GLYPH, { fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl' });
  for (let i = 65; i < 91; i++) for (const c of [String.fromCharCode(i), String.fromCharCode(i + 32)]) {
    GLYPH[c] = c;
    for (const [n, mark] of [['grave', '\u0300'], ['acute', '\u0301'], ['circumflex', '\u0302'], ['tilde', '\u0303'], ['dieresis', '\u0308'], ['caron', '\u030c']]) {
      const u = (c + mark).normalize('NFC');
      if (u.length === 1) GLYPH[c + n] ??= u;
    }
  }
}
function glyphChar(name) {
  if (GLYPH[name] !== undefined) return GLYPH[name];
  const base = name.split('.')[0];
  if (GLYPH[base] !== undefined) return GLYPH[base];
  let m = /^uni((?:[0-9A-F]{4})+)$/.exec(base);
  if (m) return m[1].match(/.{4}/g).map((x) => String.fromCharCode(parseInt(x, 16))).join('');
  m = /^u([0-9A-F]{4,6})$/.exec(base);
  if (m && parseInt(m[1], 16) <= 0x10ffff) return String.fromCodePoint(parseInt(m[1], 16));
  return '';
}

const decoderOf = (label) => {
  try {
    return new TextDecoder(label);
  } catch {
    return null;
  }
};
const WIN = decoderOf('windows-1252');
const MAC = decoderOf('macintosh');
// 미리 정해진 글자표 이름 → 그 글자표가 쓰는 인코딩
const CJK = [
  [/^Uni\w+-(UCS2|UTF16)-[HV]$/, 'utf-16be'],
  [/^KSC(ms|pc)?-?(UHC|EUC)/, 'euc-kr'],
  [/^90(ms|msp|pv)-RKSJ/, 'shift_jis'],
  [/^EUC-[HV]$/, 'euc-jp'],
  [/^GB[Kk]?(p|2K)?-?EUC|^GBK/, 'gbk'],
  [/^(ETen-B5|B5pc|HKscs-B5|ETenms-B5)/, 'big5'],
];

const beNum = (s) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) n = n * 256 + s.charCodeAt(i);
  return n;
};
const utf16 = (s) => {
  let out = '';
  for (let i = 0; i + 1 < s.length; i += 2) out += String.fromCharCode((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1));
  return out;
};

// 글자표(CMap) 읽기 → { spaces: [{ len, lo, hi }], map: Map(코드 길이:코드 → 글자) , cid: Map }
function parseCMap(s) {
  const spaces = [];
  const map = new Map();
  const lex = new Lexer(s);
  let args = [];
  const bump = (u, n) => (u ? u.slice(0, -1) + String.fromCharCode((u.charCodeAt(u.length - 1) + n) & 0xffff) : '');
  for (;;) {
    const v = lex.value(false);
    if (v === EOF) break;
    if (!(v instanceof Op)) {
      args.push(v);
      continue;
    }
    if (v.v === 'endcodespacerange') {
      for (let i = 0; i + 1 < args.length; i += 2) if (args[i] instanceof Str) spaces.push({ len: args[i].v.length, lo: beNum(args[i].v), hi: beNum(args[i + 1].v) });
    } else if (v.v === 'endbfchar') {
      for (let i = 0; i + 1 < args.length; i += 2) {
        const dst = args[i + 1];
        if (args[i] instanceof Str) map.set(args[i].v.length + ':' + beNum(args[i].v), dst instanceof Str ? utf16(dst.v) : glyphChar(nameOf(dst)));
      }
    } else if (v.v === 'endbfrange') {
      for (let i = 0; i + 2 < args.length; i += 3) {
        if (!(args[i] instanceof Str) || !(args[i + 1] instanceof Str)) continue;
        const len = args[i].v.length;
        const lo = beNum(args[i].v);
        const hi = Math.min(beNum(args[i + 1].v), lo + 65535);
        for (let c = lo; c <= hi; c++) {
          const dst = args[i + 2];
          const u = Array.isArray(dst) ? dst[c - lo] instanceof Str && utf16(dst[c - lo].v) : dst instanceof Str && bump(utf16(dst.v), c - lo);
          if (u) map.set(len + ':' + c, u);
        }
      }
    }
    args = [];
  }
  return { spaces, map };
}

class Doc {
  constructor(buf) {
    this.buf = buf;
    this.s = buf.toString('latin1');
    this.where = new Map(); // 번호 → { at } | { value }
    this.cache = new Map();
    this.fonts = new Map();
    this.index();
  }

  index() {
    const re = /(?:^|[^\d])(\d{1,9})[\0\t\n\f\r ]+(\d{1,5})[\0\t\n\f\r ]+obj(?![a-z])/g;
    const packs = [];
    this.trailers = [];
    for (let m; (m = re.exec(this.s)); ) {
      const num = Number(m[1]);
      const at = m.index + m[0].length;
      const head = this.s.slice(at, at + 400);
      this.where.set(num, { at });
      this.cache.delete(num);
      if (/\/Type\s*\/ObjStm\b/.test(head)) {
        packs.push(num);
        this.unpack(at);
      } else if (/\/Type\s*\/XRef\b/.test(head)) this.trailers.push(new Lexer(this.s, at).value());
    }
    for (const m of this.s.matchAll(/\btrailer\b/g)) {
      const v = new Lexer(this.s, m.index + 7).value();
      if (v && typeof v === 'object') this.trailers.push(v);
    }
  }

  // 객체 묶음(ObjStm) 안의 객체들
  unpack(at) {
    try {
      const st = this.streamAt(at);
      const n = this.get(st.dict.N);
      const first = this.get(st.dict.First);
      const s = this.data(st).toString('latin1');
      const head = new Lexer(s, 0, first);
      for (let i = 0; i < n; i++) {
        const num = head.value(false);
        const off = head.value(false);
        if (typeof num !== 'number' || typeof off !== 'number') break;
        this.where.set(num, { s, at: first + off });
        this.cache.delete(num);
      }
    } catch {}
  }

  streamAt(at) {
    const lex = new Lexer(this.s, at);
    const dict = lex.value();
    if (!dict || typeof dict !== 'object' || Array.isArray(dict) || Object.getPrototypeOf(dict) !== null) return { value: dict };
    lex.skip();
    if (this.s.startsWith('stream', lex.p)) {
      let from = lex.p + 6;
      if (this.s[from] === '\r') from++;
      if (this.s[from] === '\n') from++;
      return { dict, from };
    }
    return { value: dict };
  }

  get(v) {
    for (let i = 0; v instanceof Ref && i < 20; i++) v = this.load(v.num);
    return v instanceof Ref ? null : v;
  }

  load(num) {
    if (this.cache.has(num)) return this.cache.get(num);
    const w = this.where.get(num);
    let v = null;
    if (w) {
      this.cache.set(num, null); // 자기를 가리키는 참조에서 돌지 않게
      if (w.s) v = new Lexer(w.s, w.at).value();
      else {
        const st = this.streamAt(w.at);
        v = st.dict ? Object.assign(Object.create(null), st.dict, { __stream: st }) : st.value;
      }
    }
    this.cache.set(num, v);
    return v;
  }

  // 압축을 푼 내용
  data(st) {
    let len = this.get(st.dict.Length);
    const okEnd = (n) => /^[\0\t\n\f\r ]*endstream/.test(this.s.slice(st.from + n, st.from + n + 20));
    if (!(typeof len === 'number' && len >= 0 && okEnd(len))) {
      const e = this.s.indexOf('endstream', st.from);
      len = (e < 0 ? this.s.length : e) - st.from;
    }
    let b = this.buf.subarray(st.from, st.from + len);
    const list = (v) => {
      const x = this.get(v);
      return Array.isArray(x) ? x.map((y) => this.get(y)) : x == null ? [] : [x];
    };
    const filters = list(st.dict.Filter ?? st.dict.F);
    const parms = list(st.dict.DecodeParms ?? st.dict.DP);
    filters.forEach((f, i) => {
      const p = {};
      for (const [k, v] of Object.entries(parms[i] || {})) p[k] = this.get(v);
      const n = nameOf(f);
      if (n === 'FlateDecode' || n === 'Fl') b = unpredict(inflate(b), p);
      else if (n === 'LZWDecode' || n === 'LZW') b = unpredict(lzw(b, p.EarlyChange === 0 ? 0 : 1), p);
      else if (n === 'ASCII85Decode' || n === 'A85') b = ascii85(b.toString('latin1'));
      else if (n === 'ASCIIHexDecode' || n === 'AHx') b = Buffer.from(b.toString('latin1').split('>')[0].replace(/[^0-9a-f]/gi, ''), 'hex');
      else throw new Error('지원하지 않는 압축: ' + n);
    });
    return b;
  }

  streamText(v) {
    const o = this.get(v);
    if (!o || !o.__stream) return '';
    try {
      return this.data(o.__stream).toString('latin1');
    } catch {
      return '';
    }
  }

  pages() {
    const root = this.trailers.map((t) => this.get(t.Root)).filter((r) => r && r.Pages).pop() || [...this.where.keys()].map((n) => this.load(n)).find((o) => o && nameOf(o.Type) === 'Catalog');
    const out = [];
    const seen = new Set();
    const visit = (v, res) => {
      const o = this.get(v);
      if (!o || typeof o !== 'object' || seen.has(o) || out.length >= MAX_PAGES) return;
      seen.add(o);
      const r = o.Resources !== undefined ? this.get(o.Resources) : res;
      const kids = this.get(o.Kids);
      if (Array.isArray(kids)) kids.forEach((k) => visit(k, r));
      else if (nameOf(o.Type) === 'Page' || o.Contents !== undefined) out.push({ page: o, res: r });
    };
    if (root) visit(root.Pages, null);
    if (!out.length) for (const n of [...this.where.keys()].sort((a, b) => a - b)) if (nameOf((this.load(n) || {}).Type) === 'Page') visit(new Ref(n), null);
    return out;
  }

  // 글꼴 → { split(글) → [{ text, width(1000 분의 1), space(한 바이트 공백인가) }] }
  font(ref) {
    const o = this.get(ref);
    if (!o || typeof o !== 'object') return PLAIN;
    if (this.fonts.has(o)) return this.fonts.get(o);
    let f = PLAIN;
    try {
      f = this.makeFont(o);
    } catch {}
    this.fonts.set(o, f);
    return f;
  }

  makeFont(o) {
    const uni = o.ToUnicode ? parseCMap(this.streamText(o.ToUnicode)) : null;
    if (nameOf(this.get(o.Subtype)) === 'Type0') {
      const d = this.get((this.get(o.DescendantFonts) || [])[0]) || {};
      const enc = this.get(o.Encoding);
      const encName = nameOf(enc);
      const hit = CJK.find(([re]) => re.test(encName));
      const dec = hit ? decoderOf(hit[1]) : null;
      const own = enc && enc.__stream ? parseCMap(this.streamText(o.Encoding)) : null;
      const widths = new Map();
      const w = this.get(d.W) || [];
      for (let i = 0; i < w.length; ) {
        const a = this.get(w[i]);
        const b = this.get(w[i + 1]);
        if (Array.isArray(b)) {
          b.forEach((x, k) => widths.set(a + k, this.get(x)));
          i += 2;
        } else {
          const x = this.get(w[i + 2]);
          for (let c = a; c <= b && c - a < 65536; c++) widths.set(c, x);
          i += 3;
        }
      }
      const dw = this.get(d.DW) ?? 1000;
      const spaces = own && own.spaces.length ? own.spaces : null;
      // 한 바이트 · 두 바이트가 섞이는 인코딩(euc-kr 등)인가
      const mixed = dec && hit[1] !== 'utf-16be';
      return {
        split(s) {
          const out = [];
          for (let i = 0; i < s.length; ) {
            let n = 2;
            if (mixed) n = s.charCodeAt(i) >= 0x81 && i + 1 < s.length ? 2 : 1;
            else if (spaces) n = (spaces.find((r) => i + r.len <= s.length && beNum(s.slice(i, i + r.len)) >= r.lo && beNum(s.slice(i, i + r.len)) <= r.hi) || { len: 2 }).len;
            const raw = s.slice(i, i + n);
            i += n;
            const code = beNum(raw);
            const text = (uni && uni.map.get(raw.length + ':' + code)) ?? (dec ? dec.decode(Buffer.from(raw, 'latin1')) : undefined);
            out.push({ text, width: dec ? (n === 1 ? 500 : 1000) : widths.get(code) ?? dw, space: n === 1 && code === 32 });
          }
          return out;
        },
      };
    }
    // 한 바이트 글꼴
    const enc = this.get(o.Encoding);
    const baseName = nameOf(enc) || nameOf(enc && this.get(enc.BaseEncoding));
    const dec = baseName === 'MacRomanEncoding' ? MAC : WIN;
    const table = Array.from({ length: 256 }, (_, i) => (i < 32 ? undefined : dec ? dec.decode(Uint8Array.of(i)) : String.fromCharCode(i)));
    let at = 0;
    for (const x of (enc && this.get(enc.Differences)) || []) {
      const v = this.get(x);
      if (typeof v === 'number') at = v;
      else if (v instanceof Name) table[at++ & 255] = glyphChar(v.v) || undefined;
    }
    const widths = this.get(o.Widths) || [];
    const first = this.get(o.FirstChar) || 0;
    // Type3 글꼴의 너비는 글꼴이 정한 단위로 적혀 있다
    const fm = this.get(o.FontMatrix);
    const unit = nameOf(this.get(o.Subtype)) === 'Type3' && Array.isArray(fm) ? (Math.abs(this.get(fm[0])) || 0.001) * 1000 : 1;
    return {
      split: (s) =>
        [...s].map((c) => {
          const code = c.charCodeAt(0);
          return { text: (uni && uni.map.get('1:' + code)) ?? table[code], width: (this.get(widths[code - first]) ?? 500 / unit) * unit, space: code === 32 };
        }),
    };
  }
}

const PLAIN = { split: (s) => [...s].map((c) => ({ text: WIN ? WIN.decode(Uint8Array.of(c.charCodeAt(0))) : c, width: 500, space: c === ' ' })) };
const mul = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];

// 한 쪽의 글을 모은다. 앞 글자가 끝난 자리와 다음 글자가 시작한 자리를 견주어 띄어쓰기와 줄바꿈을 넣는다
class Out {
  constructor() {
    this.text = '';
    this.last = null; // { x, y, size, dir }
    this.total = 0;
    this.lost = 0;
  }
  glyph(g, m, size) {
    const visible = g.text === undefined || /\S/.test(g.text);
    if (visible) this.total++;
    if (g.text === undefined || g.text === '\ufffd') {
      this.lost++;
      return;
    }
    const x = m[4];
    const y = m[5];
    const L = this.last;
    if (L && this.text && !this.text.endsWith('\n')) {
      // 글이 나아가는 방향(가로쓰기면 오른쪽)과 그에 직각인 방향으로 얼마나 떨어졌는가
      const len = Math.hypot(m[0], m[1]) || 1;
      const ux = m[0] / len;
      const uy = m[1] / len;
      const along = (x - L.x) * ux + (y - L.y) * uy;
      const across = Math.abs(-(x - L.x) * uy + (y - L.y) * ux);
      const h = Math.max(size, L.size, 0.01);
      if (across > h * 0.6 || along < -h * 3) this.text += '\n';
      else if (along > h * 0.2 && !/\s$/.test(this.text) && !/^\s/.test(g.text)) this.text += along > h * 2.5 ? '\t' : ' ';
    }
    if (g.text === ' ' && /[\s]$/.test(this.text)) return;
    this.text += g.text;
  }
  end(m, size) {
    this.last = { x: m[4], y: m[5], size };
  }
}

function run(doc, code, res, base, out, depth) {
  const lex = new Lexer(code);
  const dictOf = (kind, name) => {
    const d = res && doc.get(res[kind]);
    return d ? d[name] : undefined;
  };
  let ctm = base;
  const stack = [];
  let g = { font: PLAIN, size: 1, tc: 0, tw: 0, tz: 1, tl: 0, rise: 0 };
  let tm = [1, 0, 0, 1, 0, 0];
  let tlm = tm;
  let args = [];
  const num = (i) => (typeof args[i] === 'number' ? args[i] : 0);
  const move = (x, y) => {
    tlm = mul([1, 0, 0, 1, x, y], tlm);
    tm = tlm;
  };
  const show = (v) => {
    if (!(v instanceof Str)) return;
    for (const c of g.font.split(v.v)) {
      const m = mul([g.size * g.tz, 0, 0, g.size, 0, g.rise], mul(tm, ctm));
      const size = Math.hypot(m[2], m[3]);
      out.glyph(c, m, size);
      tm = mul([1, 0, 0, 1, ((c.width / 1000) * g.size + g.tc + (c.space ? g.tw : 0)) * g.tz, 0], tm);
      out.end(mul(tm, ctm), size);
    }
  };
  for (;;) {
    const v = lex.value(false);
    if (v === EOF) return;
    if (!(v instanceof Op)) {
      if (args.length < 64) args.push(v);
      continue;
    }
    switch (v.v) {
      case 'q':
        if (stack.length < 500) stack.push([ctm, g]);
        g = { ...g };
        break;
      case 'Q':
        if (stack.length) [ctm, g] = stack.pop();
        break;
      case 'cm':
        ctm = mul([num(0), num(1), num(2), num(3), num(4), num(5)], ctm);
        break;
      case 'BT':
        tm = tlm = [1, 0, 0, 1, 0, 0];
        break;
      case 'Tf':
        g = { ...g, font: doc.font(dictOf('Font', nameOf(args[0]))), size: num(1) };
        break;
      case 'Tc':
        g = { ...g, tc: num(0) };
        break;
      case 'Tw':
        g = { ...g, tw: num(0) };
        break;
      case 'Tz':
        g = { ...g, tz: num(0) / 100 || 1 };
        break;
      case 'TL':
        g = { ...g, tl: num(0) };
        break;
      case 'Ts':
        g = { ...g, rise: num(0) };
        break;
      case 'Td':
        move(num(0), num(1));
        break;
      case 'TD':
        g = { ...g, tl: -num(1) };
        move(num(0), num(1));
        break;
      case 'Tm':
        tm = tlm = [num(0), num(1), num(2), num(3), num(4), num(5)];
        break;
      case 'T*':
        move(0, -g.tl);
        break;
      case 'Tj':
        show(args[0]);
        break;
      case "'":
        move(0, -g.tl);
        show(args[0]);
        break;
      case '"':
        g = { ...g, tw: num(0), tc: num(1) };
        move(0, -g.tl);
        show(args[2]);
        break;
      case 'TJ':
        for (const x of Array.isArray(args[0]) ? args[0] : []) {
          if (typeof x === 'number') tm = mul([1, 0, 0, 1, (-x / 1000) * g.size * g.tz, 0], tm);
          else show(x);
        }
        break;
      case 'Do': {
        const o = doc.get(dictOf('XObject', nameOf(args[0])));
        if (o && o.__stream && nameOf(doc.get(o.Subtype)) === 'Form' && depth < 8) {
          const fm = doc.get(o.Matrix);
          run(doc, doc.streamText(o), doc.get(o.Resources) || res, Array.isArray(fm) ? mul(fm.map((x) => doc.get(x) || 0), ctm) : ctm, out, depth + 1);
        }
        break;
      }
      case 'ID': {
        // 본문에 끼워 넣은 그림: 끝 표시(EI)까지 건너뛴다
        const re = /[\0\t\n\f\r ]EI(?=[\0\t\n\f\r ]|$)/g;
        re.lastIndex = lex.p;
        const m = re.exec(code);
        lex.p = m ? m.index + 3 : code.length;
        break;
      }
      default:
    }
    args = [];
  }
}

function extract(buf) {
  const doc = new Doc(buf);
  if (doc.trailers.some((t) => t && t.Encrypt && doc.get(t.Encrypt))) throw new Error('암호(보호)가 걸린 PDF 라 글을 꺼내지 못합니다. 보호를 풀어 저장한 뒤 다시 붙이세요.');
  const pages = doc.pages();
  if (!pages.length) throw new Error('PDF 를 읽지 못했습니다(손상되었거나 다 받지 못한 파일).');
  let total = 0;
  let lost = 0;
  const texts = pages.map(({ page, res }) => {
    const out = new Out();
    const c = doc.get(page.Contents);
    const code = Array.isArray(c) ? c.map((x) => doc.streamText(x)).join('\n') : doc.streamText(page.Contents);
    try {
      run(doc, code, res, [1, 0, 0, 1, 0, 0], out, 0);
    } catch {} // 한 쪽이 깨졌어도 나머지는 읽는다
    total += out.total;
    lost += out.lost;
    return out.text
      .replace(/\0/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  });
  return { texts, pages: pages.length, unread: total ? lost / total : 0, glyphs: total };
}

module.exports = { extract };

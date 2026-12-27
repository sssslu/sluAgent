// docx · xlsx · pptx · hwpx 에서 글만 꺼낸다(서식 · 그림은 버린다). 표는 탭으로 나눈 줄로 적는다.
const { Zip } = require('./zip');

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, k) => {
    if (k[0] === '#') {
      const n = /^#x/i.test(k) ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    }
    return ENTITY[k] ?? all;
  });

const attrOf = (attrs, name) => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? unescape(m[1] ?? m[2]) : '';
};

// 태그와 글을 차례로 부른다. on.open(이름, 속성, 스스로 닫는가)  on.close(이름)  on.text(글)
function walk(xml, on) {
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w:.-]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|([^<]+)/g;
  for (let m; (m = re.exec(xml)); ) {
    if (m[6] !== undefined) on.text && on.text(unescape(m[6]));
    else if (m[1] !== undefined) on.text && on.text(m[1]);
    else if (m[3]) {
      if (m[2]) on.close && on.close(m[3]);
      else {
        on.open && on.open(m[3], m[4], !!m[5]);
        if (m[5] && on.close) on.close(m[3]);
      }
    }
  }
}

// 태그 이름의 앞말(x:row → row)을 떼고 부른다. 엑셀 파일은 만든 프로그램에 따라 앞말이 붙기도 한다
const walkLocal = (xml, on) => {
  const local = (n) => n.slice(n.indexOf(':') + 1);
  walk(xml, { ...on, open: on.open && ((n, a, self) => on.open(local(n), a, self)), close: on.close && ((n) => on.close(local(n))) });
};

// 문단으로 된 글(docx · pptx · hwpx). names: { p: 문단, t: 글자, tr · tc: 표의 줄과 칸, tab, br: [...], skip: [...], as: { 태그로 적는 글자 } }
function paragraphs(xml, names) {
  let out = '';
  let textDepth = 0;
  let skip = 0;
  const cells = []; // 열려 있는 칸마다 그 안의 글
  const put = (s) => {
    if (cells.length) cells[cells.length - 1] += s;
    else out += s;
  };
  walk(xml, {
    open(n) {
      if (names.skip.includes(n)) skip++;
      if (skip) return;
      if (n === names.t) textDepth++;
      else if (n === names.tc) cells.push('');
      else if (n === names.tab) put('\t');
      else if (names.br.includes(n)) put('\n');
      else if (names.as && names.as[n]) put(names.as[n]);
    },
    close(n) {
      if (names.skip.includes(n)) {
        skip = Math.max(0, skip - 1);
        return;
      }
      if (skip) return;
      if (n === names.t) textDepth = Math.max(0, textDepth - 1);
      else if (n === names.p) put('\n');
      else if (n === names.tc && cells.length) {
        // 칸 안의 줄바꿈은 빗금으로: 표의 한 줄이 글의 한 줄로 남게 한다
        const text = cells.pop().trim().replace(/\s*\n\s*/g, ' / ').replace(/\t/g, ' ');
        put(text + '\t');
      } else if (n === names.tr) put('\n');
    },
    text(s) {
      if (!skip && textDepth > 0) put(s);
    },
  });
  return out;
}

const tidy = (s) =>
  s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

// 관계 파일(_rels) → { rId: 대상 경로 }
function rels(zip, part) {
  const i = part.lastIndexOf('/');
  const dir = part.slice(0, i + 1);
  const xml = zip.text(`${dir}_rels/${part.slice(i + 1)}.rels`) || '';
  const map = {};
  walkLocal(xml, {
    open(n, a) {
      if (n !== 'Relationship') return;
      const target = attrOf(a, 'Target');
      const segs = (target.startsWith('/') ? target.slice(1) : dir + target).split('/');
      const path = [];
      for (const s of segs) if (s === '..') path.pop();
        else if (s && s !== '.') path.push(s);
      map[attrOf(a, 'Id')] = path.join('/');
    },
  });
  return map;
}

const DOCX = { p: 'w:p', t: 'w:t', tr: 'w:tr', tc: 'w:tc', tab: 'w:tab', br: ['w:br', 'w:cr'], skip: ['mc:Fallback', 'w:tabs'], as: { 'w:noBreakHyphen': '-' } };
const PPTX = { p: 'a:p', t: 'a:t', tr: 'a:tr', tc: 'a:tc', tab: 'a:tab', br: ['a:br'], skip: ['mc:Fallback'] };
const HWPX = { p: 'hp:p', t: 'hp:t', tr: 'hp:tr', tc: 'hp:tc', tab: 'hp:tab', br: ['hp:lineBreak'], skip: ['hp:ctrl', 'hp:secPr'], as: { 'hp:nbSpace': ' ', 'hp:fwSpace': ' ' } };

const docx = (zip, part) => tidy(paragraphs(zip.text(part), DOCX));

function pptx(zip) {
  const order = [];
  const map = rels(zip, 'ppt/presentation.xml');
  walk(zip.text('ppt/presentation.xml'), { open: (n, a) => n === 'p:sldId' && order.push(map[attrOf(a, 'r:id')]) });
  const slides = order.filter((p) => p && zip.has(p));
  return slides.map((p, i) => `[슬라이드 ${i + 1}]\n${tidy(paragraphs(zip.text(p), PPTX))}`).join('\n\n');
}

function hwpx(zip) {
  const parts = zip
    .names()
    .filter((n) => /^Contents\/section\d+\.xml$/i.test(n))
    .sort((a, b) => parseInt(a.replace(/\D/g, ''), 10) - parseInt(b.replace(/\D/g, ''), 10));
  return tidy(parts.map((p) => paragraphs(zip.text(p), HWPX)).join('\n'));
}

// ---------- xlsx ----------
const colOf = (ref) => {
  let n = 0;
  for (const c of String(ref).replace(/[^A-Z]/gi, '').toUpperCase()) n = n * 26 + c.charCodeAt(0) - 64;
  return n - 1;
};

function sharedStrings(zip) {
  const xml = zip.text('xl/sharedStrings.xml');
  const out = [];
  if (!xml) return out;
  let cur = '';
  let inT = false;
  let phonetic = 0; // 발음 표기(rPh)는 셀 내용이 아니다
  walkLocal(xml, {
    open(n) {
      if (n === 'si') cur = '';
      else if (n === 'rPh') phonetic++;
      else if (n === 't') inT = true;
    },
    close(n) {
      if (n === 'si') out.push(cur);
      else if (n === 'rPh') phonetic--;
      else if (n === 't') inT = false;
    },
    text: (s) => inT && !phonetic && (cur += s),
  });
  return out;
}

// 셀 서식 번호 → 'date' | 'time' | 'datetime' | 'elapsed'(걸린 시간 [h]:mm) | ''. 날짜는 숫자로 저장돼 있어서(45000 = 2023-03-15) 서식을 봐야 날짜인 줄 안다
function dateStyles(zip) {
  const xml = zip.text('xl/styles.xml');
  const out = [];
  if (!xml) return out;
  const custom = {};
  let inXfs = false;
  const kind = (id) => {
    if (id >= 14 && id <= 17) return 'date';
    if (id === 46) return 'elapsed';
    if ((id >= 18 && id <= 21) || (id >= 45 && id <= 47)) return 'time';
    if (id === 22) return 'datetime';
    if (/\[(h+|m+|s+)\]/i.test(custom[id] || '')) return 'elapsed';
    const code = String(custom[id] || '').replace(/"[^"]*"|\\.|\[(?!h|m|s)[^\]]*\]/gi, '');
    const d = /[yd]/i.test(code);
    const t = /[hs]/i.test(code);
    return d && t ? 'datetime' : d ? 'date' : t ? 'time' : '';
  };
  walkLocal(xml, {
    open(n, a) {
      if (n === 'numFmt') custom[Number(attrOf(a, 'numFmtId'))] = attrOf(a, 'formatCode');
      else if (n === 'cellXfs') inXfs = true;
      else if (n === 'xf' && inXfs) out.push(Number(attrOf(a, 'numFmtId')));
    },
    close: (n) => n === 'cellXfs' && (inXfs = false),
  });
  return out.map(kind);
}

function serialDate(v, kind, base1904) {
  if (kind === 'elapsed') {
    // 하루를 넘는 시간의 합계: 시계의 시각으로 바꾸면 40시간 30분이 16:30 이 된다
    const sec = Math.round(Math.abs(v) * 86400);
    const two = (n) => String(n).padStart(2, '0');
    return `${v < 0 ? '-' : ''}${Math.floor(sec / 3600)}:${two(Math.floor(sec / 60) % 60)}${sec % 60 ? ':' + two(sec % 60) : ''}`;
  }
  const ms = Math.round((v + (base1904 ? 1462 : 0) - 25569) * 86400000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(v);
  const iso = d.toISOString();
  const time = iso.slice(11, 19).replace(/:00$/, '');
  return kind === 'date' ? iso.slice(0, 10) : kind === 'time' ? time : `${iso.slice(0, 10)} ${time}`;
}

function xlsx(zip) {
  const strings = sharedStrings(zip);
  const styles = dateStyles(zip);
  const map = rels(zip, 'xl/workbook.xml');
  const sheets = [];
  let base1904 = false;
  walkLocal(zip.text('xl/workbook.xml'), {
    open(n, a) {
      if (n === 'sheet') sheets.push({ name: attrOf(a, 'name'), path: map[attrOf(a, 'r:id')] });
      else if (n === 'workbookPr') base1904 = /^(1|true)$/.test(attrOf(a, 'date1904'));
    },
  });
  const out = [];
  for (const s of sheets) {
    const xml = s.path && zip.text(s.path);
    if (!xml) continue;
    const lines = [];
    let row = [];
    let cell = null;
    let grab = false;
    walkLocal(xml, {
      open(n, a) {
        if (n === 'row') row = [];
        else if (n === 'c') cell = { col: colOf(attrOf(a, 'r')), type: attrOf(a, 't'), style: Number(attrOf(a, 's')) || 0, text: '' };
        else if (n === 'v' || n === 't') grab = true;
      },
      close(n) {
        if (n === 'v' || n === 't') grab = false;
        else if (n === 'c' && cell) {
          let v = cell.text;
          if (cell.type === 's') v = strings[Number(v)] ?? '';
          else if (cell.type === 'b') v = v === '1' ? 'TRUE' : 'FALSE';
          else if (!cell.type || cell.type === 'n') {
            const kind = styles[cell.style];
            if (kind && v !== '' && Number.isFinite(Number(v))) v = serialDate(Number(v), kind, base1904);
          }
          const col = cell.col >= 0 && cell.col < 16384 ? cell.col : row.length;
          row[col] = v.replace(/\s*\n\s*/g, ' / ').replace(/\t/g, ' ');
          cell = null;
        } else if (n === 'row') {
          const line = Array.from(row, (v) => v ?? '').join('\t').replace(/\t+$/, ''); // 서식만 있는 빈 칸은 글이 아니다
          if (line.trim()) lines.push(line);
        }
      },
      text: (t) => grab && cell && (cell.text += t),
    });
    out.push(`[시트: ${s.name}]\n${lines.join('\n')}`);
  }
  return out.join('\n\n');
}

// → { format, text }
function extract(buf) {
  const zip = new Zip(buf);
  const word = zip.has('word/document.xml') ? 'word/document.xml' : zip.names().find((n) => /^word\/document\d+\.xml$/i.test(n)); // Microsoft 365 는 document2.xml 로 저장하기도 한다
  if (word) return { format: 'Word', text: docx(zip, word) };
  if (zip.has('xl/workbook.xml')) return { format: 'Excel', text: xlsx(zip) };
  if (zip.has('ppt/presentation.xml')) return { format: 'PowerPoint', text: pptx(zip) };
  if (zip.names().some((n) => /^Contents\/section\d+\.xml$/i.test(n))) return { format: '한글(hwpx)', text: hwpx(zip) };
  throw new Error('압축 파일은 붙일 수 없습니다. 풀어서 안의 파일을 붙이세요.');
}

module.exports = { extract };

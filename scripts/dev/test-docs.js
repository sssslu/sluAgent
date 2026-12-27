// 확인: 붙인 파일에서 글 꺼내기(src/main/docs/*). 시험 문서는 그 자리에서 만든다(doc-fakes.js).
//   node scripts/dev/test-docs.js
const assert = require('assert');
const zlib = require('zlib');
const { zip, docx, pdf, flate, onePage } = require('./doc-fakes');
const docs = require('../../src/main/docs');

const read = (name, b) => docs.extractSync(name, Buffer.isBuffer(b) ? b : Buffer.from(b));
const textOf = (name, b) => read(name, b).text;
const tests = [];
const ok = (name, fn) => tests.push([name, fn]);

// ---------- 글 파일 ----------
ok('UTF-8 · BOM · CP949 · UTF-16 글 파일', () => {
  assert.deepStrictEqual(read('a.txt', '안녕\r\n하세요'), { format: 'TXT', text: '안녕\n하세요', total: 6 });
  assert.strictEqual(textOf('a.csv', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('이름,값')])), '이름,값');
  assert.strictEqual(textOf('a.txt', Buffer.from([0xc7, 0xd1, 0xb1, 0xdb])), '한글'); // CP949
  assert.strictEqual(textOf('a.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('유니', 'utf16le')])), '유니');
  assert.strictEqual(read('Makefile', 'all:').format, '텍스트');
});
ok('읽을 수 없는 것은 까닭을 알린다', () => {
  assert.throws(() => read('a.exe', Buffer.from([77, 90, 0, 0, 1, 2])), /글이 아닌 파일/);
  assert.throws(() => read('a.txt', '  \n '), /안에 글이 없는/);
  assert.throws(() => read('a.hwp', Buffer.from('d0cf11e0a1b11ae1', 'hex')), /hwpx/);
  assert.throws(() => read('a.zip', zip({ 'x.txt': 'x' })), /압축 파일/);
  assert.throws(() => read('a.docx', docx('<w:p/>').subarray(0, 60)), /손상/);
  assert.throws(() => read('a.docx', zip({ 'word/document.xml': '<w:document/>' }, { flags: 1 })), /암호/);
});
ok('아주 긴 글은 저장 한도까지만 읽고 원래 길이를 알린다', () => {
  const r = read('big.txt', 'a'.repeat(docs.MAX_CHARS + 5));
  assert.ok(r.text.length === docs.MAX_CHARS && r.total === docs.MAX_CHARS + 5 && /앞의/.test(r.note));
});

// ---------- Word · Excel · PowerPoint · 한글 ----------
ok('docx: 문단 · 탭 · 줄바꿈 · 표 · 특수 문자', () => {
  const p = (t) => `<w:p><w:pPr><w:tabs><w:tab w:val="left"/></w:tabs></w:pPr><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
  const cell = (t) => `<w:tc><w:tcPr/>${t.map(p).join('')}</w:tc>`;
  const body = p('제목 &amp; &lt;부제&gt; &#44032;') + `<w:p><w:r><w:t>앞</w:t><w:tab/><w:t>뒤</w:t><w:br/><w:t>다음 줄</w:t><w:delText>지운 글</w:delText></w:r></w:p>` + `<w:tbl><w:tr>${cell(['이름'])}${cell(['비고', '둘째'])}</w:tr><w:tr>${cell(['사과'])}${cell([''])}</w:tr></w:tbl>` + '<mc:AlternateContent><mc:Choice><w:p><w:r><w:t>상자</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>상자</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>';
  const r = read('a.docx', docx(body));
  assert.strictEqual(r.format, 'Word');
  assert.strictEqual(r.text, '제목 & <부제> 가\n앞\t뒤\n다음 줄\n이름\t비고 / 둘째\n사과\n상자');
});
ok('docx: 본문이 document2.xml 인 파일(Microsoft 365)도 읽고, 둘 다 있으면 document.xml 이 본문이다', () => {
  const part = (t) => `<w:document><w:body><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:body></w:document>`;
  assert.deepStrictEqual(read('a.docx', zip({ 'word/document2.xml': part('본문') })), { format: 'Word', text: '본문', total: 2 });
  assert.strictEqual(textOf('a.docx', zip({ 'word/document2.xml': part('남은 것'), 'word/document.xml': part('본문') })), '본문');
  assert.throws(() => read('a.zip', zip({ 'word/documents.xml': part('x') })), /압축 파일/);
});
ok('xlsx: 시트 순서 · 공유 문자열 · 빈 칸 · 날짜 · 참거짓 · 수식 값', () => {
  const b = zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="둘째" sheetId="2" r:id="rId2"/><sheet name="매출 &amp; 비용" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>품목</t></si><si><r><t>굵은</t></r><r><t> 글</t></r><rPh><t>발음</t></rPh></si></sst>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;년&quot; m&quot;월&quot;"/><numFmt numFmtId="165" formatCode="[Red]#,##0&quot;days&quot;"/></numFmts><cellStyleXfs><xf numFmtId="14"/></cellStyleXfs><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="22"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"/><row r="3"><c r="A3" s="1"><v>45000</v></c><c r="B3" s="2"><v>45000</v></c><c r="C3" s="3"><v>1200</v></c><c r="D3" s="4"><v>45000.5</v></c><c r="E3" t="b"><v>1</v></c><c r="F3"><f>A1*2</f><v>7.5</v></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row><c r="B1" t="inlineStr"><is><t>직접</t></is></c></row></sheetData></worksheet>',
  });
  assert.strictEqual(textOf('a.xlsx', b), '[시트: 둘째]\n\t직접\n\n[시트: 매출 & 비용]\n품목\t\t굵은 글\n2023-03-15\t2023-03-15\t1200\t2023-03-15 12:00\tTRUE\t7.5');
});
ok('xlsx: 걸린 시간의 합계 · 앞말이 붙은 태그 · 서식만 있는 빈 칸', () => {
  const sheet = (x, styles, rows) =>
    zip({
      'xl/workbook.xml': `<${x}workbook><${x}sheets><${x}sheet name="A" sheetId="1" r:id="rId1"/></${x}sheets></${x}workbook>`,
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml': `<${x}sst><${x}si><${x}t>근무</${x}t></${x}si></${x}sst>`,
      'xl/styles.xml': `<${x}styleSheet>${styles}</${x}styleSheet>`,
      'xl/worksheets/sheet1.xml': `<${x}worksheet><${x}sheetData>${rows}</${x}sheetData></${x}worksheet>`,
    });
  const styles = (x) => `<${x}numFmts><${x}numFmt numFmtId="170" formatCode="[h]:mm"/></${x}numFmts><${x}cellXfs><${x}xf numFmtId="0"/><${x}xf numFmtId="46"/><${x}xf numFmtId="170"/><${x}xf numFmtId="20"/></${x}cellXfs>`;
  // 40.5시간 = 1.6875일. 시계의 시각으로 읽으면 16:30 이 된다
  const row = (x) => `<${x}row><${x}c r="A1" t="s"><${x}v>0</${x}v></${x}c><${x}c r="B1" s="2"><${x}v>1.6875</${x}v></${x}c><${x}c r="C1" s="1"><${x}v>1.6875115740740741</${x}v></${x}c><${x}c r="D1" s="3"><${x}v>0.6875</${x}v></${x}c><${x}c r="XFD1" s="1"/></${x}row>`;
  for (const x of ['', 'x:']) assert.strictEqual(textOf('a.xlsx', sheet(x, styles(x), row(x))), '[시트: A]\n근무\t40:30\t40:30:01\t16:30', x || '앞말 없음');
});
ok('docx · hwpx: 줄바꿈 없는 하이픈과 묶음 빈칸이 사라지지 않는다', () => {
  assert.strictEqual(textOf('a.docx', docx('<w:p><w:r><w:t>010</w:t><w:noBreakHyphen/><w:t>1234</w:t></w:r></w:p>')), '010-1234');
  assert.strictEqual(textOf('a.hwpx', zip({ 'Contents/section0.xml': '<hs:sec><hp:p><hp:run><hp:t>제1조<hp:nbSpace/>목적<hp:fwSpace/>끝</hp:t></hp:run></hp:p></hs:sec>' })), '제1조 목적 끝');
});
ok('글 속에 PDF 표시가 적힌 메모는 글로 읽는다', () => {
  assert.strictEqual(textOf('note.md', '# 형식\nPDF 는 %PDF-1.7 로 시작한다'), '# 형식\nPDF 는 %PDF-1.7 로 시작한다');
  assert.throws(() => read('noext', '%PDF-1.4 garbage'), /손상/);
});
ok('pptx: 슬라이드는 파일 번호가 아니라 발표 순서로', () => {
  const slide = (t) => `<p:sld><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:sld>`;
  const b = zip({
    'ppt/presentation.xml': '<p:presentation><p:sldIdLst><p:sldId id="1" r:id="rId9"/><p:sldId id="2" r:id="rId3"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="rId3" Target="slides/slide1.xml"/><Relationship Id="rId9" Target="slides/slide2.xml"/></Relationships>',
    'ppt/slides/slide1.xml': slide('나중'),
    'ppt/slides/slide2.xml': slide('먼저'),
  });
  assert.strictEqual(textOf('a.pptx', b), '[슬라이드 1]\n먼저\n\n[슬라이드 2]\n나중');
});
ok('hwpx: 문단과 표, 구역은 번호 순서로', () => {
  const p = (t) => `<hp:p><hp:run><hp:t>${t}</hp:t></hp:run></hp:p>`;
  const files = { mimetype: 'application/hwp+zip', 'Contents/section10.xml': p('끝'), 'Contents/section0.xml': p('첫<hp:lineBreak/>줄') + `<hp:p><hp:run><hp:tbl><hp:tr><hp:tc><hp:subList>${p('가')}</hp:subList></hp:tc><hp:tc><hp:subList>${p('나')}</hp:subList></hp:tc></hp:tr></hp:tbl></hp:run></hp:p>`, 'Contents/section2.xml': p('둘') };
  const r = read('a.hwpx', zip(files, { stored: ['mimetype'] }));
  assert.strictEqual(r.format, '한글(hwpx)');
  assert.strictEqual(r.text.replace(/\n+/g, '\n'), '첫\n줄\n가\t나\n둘\n끝');
});
ok('풀면 아주 커지는 압축은 막는다', () => {
  assert.throws(() => read('bomb.docx', zip({ 'word/document.xml': Buffer.alloc(140 * 1024 * 1024) })), /너무 큰/);
});

// ---------- PDF ----------
const HELV = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 126 /Widths [' + '500 '.repeat(95) + '] >>';
ok('PDF: 줄바꿈 · 띄어쓰기를 글자 자리로 되살린다', () => {
  const c = 'BT /F1 12 Tf 72 700 Td (Hello) Tj ( World) Tj 0 -14 Td [(Sp) -20 (lit) -400 (word)] TJ T* 14 TL (it\\(e\\)m \\101\\n) \' ET BT /F1 12 Tf 1 0 0 1 300 658 Tm (far) Tj ET';
  assert.strictEqual(textOf('a.pdf', onePage(c, HELV)).replace(/\n+/g, '\n'), 'Hello World\nSplit word\nit(e)m A\nfar');
});
ok('PDF: 한글(두 바이트 글꼴 + 글자표), 이름으로 적은 글자, 미리 정해진 한국어 인코딩', () => {
  const cmap = flate('1 begincodespacerange <0000> <ffff> endcodespacerange 2 beginbfchar <0001> <D55C> <0002> <AE00> endbfchar 2 beginbfrange <0010> <0012> <AC00> <0020> <0021> [<0041> <D83DDE00>] endbfrange');
  const f = '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /ToUnicode 6 0 R /DescendantFonts [<< /Subtype /CIDFontType2 /DW 1000 /W [1 [900 900] 16 18 1000] >>] >>';
  assert.strictEqual(textOf('a.pdf', onePage('BT /F1 10 Tf 0 0 Td <000100020010001200200021> Tj ET', f, [[6, cmap]])), '한글가갂A😀');
  const named = '<< /Type /Font /Subtype /TrueType /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [65 /eacute /uni00E7 /f_x 97 /fi] >> >>';
  assert.strictEqual(textOf('a.pdf', onePage('BT /F1 10 Tf (AB xyz a pqrs) Tj ET', named)), 'éç xyz fi pqrs');
  const ksc = '<< /Type /Font /Subtype /Type0 /Encoding /KSCms-UHC-H /DescendantFonts [<< /Subtype /CIDFontType0 >>] >>';
  assert.strictEqual(textOf('a.pdf', onePage('BT /F1 10 Tf <c7d1b1db20414220c5d7bdbac6ae> Tj ET', ksc)), '한글 AB 테스트');
});
ok('PDF: 객체 묶음(ObjStm) · 예측 부호 · 나중에 고친 객체 · 끼워 넣은 양식과 그림', () => {
  const inner = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 9 0 R] /Count 2 >>', '<< /Type /Page /Parent 2 0 R /Contents [4 0 R 8 0 R] /Resources << /Font << /F1 5 0 R >> /XObject << /X 7 0 R >> >> >>', '<< /Type /Page /Parent 2 0 R /Contents 10 0 R /Resources << /Font << /F1 5 0 R >> >> >>'];
  const nums = [1, 2, 3, 9];
  let off = 0;
  const head = inner.map((s, i) => { const h = `${nums[i]} ${off}`; off += s.length + 1; return h; }).join(' ') + ' ';
  const raw = Buffer.from(head + inner.join(' '));
  // PNG 예측(위 줄과의 차)으로 바꿔 담는다
  const W = 16;
  const rows = [];
  for (let r = 0; r * W < raw.length; r++) {
    const row = Buffer.alloc(W + 1);
    row[0] = 2;
    for (let i = 0; i < W; i++) row[i + 1] = ((raw[r * W + i] || 32) - (r ? raw[(r - 1) * W + i] || 32 : 0)) & 255;
    rows.push(row);
  }
  const packed = { dict: `/Type /ObjStm /N 4 /First ${head.length} /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${W} >>`, data: zlib.deflateSync(Buffer.concat(rows)) };
  const b = pdf([[4, flate('BT /F1 10 Tf 0 100 Td (OLD) Tj ET')], [5, HELV], [6, packed], [7, flate('BT /F1 10 Tf 0 0 Td (in form) Tj ET', '/Type /XObject /Subtype /Form /Matrix [1 0 0 1 0 50]')], [8, flate('q /X Do Q BI /W 2 /H 2 ID \x00(junk) Tj\x01 EI BT /F1 10 Tf 0 10 Td (after) Tj ET')], [10, flate('BT /F1 10 Tf (second) Tj ET')], [4, flate('BT /F1 10 Tf 0 100 Td (NEW) Tj ET')]], '/Size 11');
  const r = read('a.pdf', b);
  assert.deepStrictEqual([r.pages, r.text], [2, '[1쪽]\nNEW\nin form\nafter\n\n[2쪽]\nsecond']);
});
ok('PDF: LZW · ASCII85 · 길이가 틀리게 적힌 내용', () => {
  // LZW: 256(처음) 'A' 'B' 258(AB) 257(끝) — 9비트씩
  const codes = [...'BT /F1 9 Tf (LZW ok) Tj ET'].map((c) => c.charCodeAt(0));
  const bits = [256, ...codes, 257].map((c) => c.toString(2).padStart(9, '0')).join('');
  const lz = Buffer.from(bits.match(/.{1,8}/g).map((x) => parseInt(x.padEnd(8, '0'), 2)));
  assert.strictEqual(textOf('a.pdf', onePage({ dict: '/Filter /LZWDecode', data: lz }, HELV)), 'LZW ok');
  const src = Buffer.from('BT /F1 9 Tf (A85 text okay) Tj ET');
  let a85 = '';
  for (let i = 0; i < src.length; i += 4) {
    const g = src.subarray(i, i + 4);
    let v = Buffer.concat([g, Buffer.alloc(4 - g.length)]).readUInt32BE(0);
    let s = '';
    for (let k = 0; k < 5; k++) { s = String.fromCharCode(33 + (v % 85)) + s; v = Math.floor(v / 85); }
    a85 += s.slice(0, g.length + 1);
  }
  assert.strictEqual(textOf('a.pdf', onePage({ dict: '/Filter [/ASCII85Decode]', data: a85 + '~>' }, HELV)), 'A85 text okay');
  const wrong = Buffer.from(onePage('BT /F1 9 Tf (length is wrong) Tj ET', HELV).toString('latin1').replace(/\/Length \d+/, '/Length 3'), 'latin1');
  assert.strictEqual(textOf('a.pdf', wrong), 'length is wrong');
});
ok('PDF: 암호 · 스캔 · 글자표가 없는 것 · 깨진 파일은 까닭을 알린다', () => {
  assert.throws(() => read('a.pdf', onePage('BT (x) Tj ET', HELV, [[6, '<< /Filter /Standard >>']], '/Root 1 0 R /Encrypt 6 0 R')), /암호/);
  assert.throws(() => read('a.pdf', onePage('q 100 0 0 100 0 0 cm /Im Do Q', HELV)), /스캔/);
  const noMap = '<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /DescendantFonts [<< /Subtype /CIDFontType2 >>] >>';
  assert.throws(() => read('a.pdf', onePage(`BT /F1 10 Tf <${'0101'.repeat(40)}> Tj ET`, noMap)), /글자 정보가 빠져/);
  assert.throws(() => read('a.pdf', '%PDF-1.4 garbage'), /손상/);
  // 서로를 가리키는 쪽 목록에서 돌지 않는다
  assert.throws(() => read('a.pdf', pdf([[1, '<< /Type /Catalog /Pages 2 0 R >>'], [2, '<< /Type /Pages /Kids [2 0 R] >>']])), /손상/);
});

// ---------- 따로 떼어 돌리기 ----------
ok('worker: 결과와 오류가 그대로 온다', async () => {
  const r = await docs.read('메모.txt', new Uint8Array(Buffer.from('안녕')));
  assert.deepStrictEqual([r.text, r.total], ['안녕', 2]);
  await assert.rejects(() => docs.read('a.bin', new Uint8Array([0, 1, 2])), /글이 아닌 파일/);
  await assert.rejects(() => docs.read('a.txt', new Uint8Array(0)), /빈 파일/);
});

(async () => {
  let bad = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('  ok  ' + name);
    } catch (e) {
      bad++;
      console.log('  NG  ' + name + '\n' + String(e.stack || e).split('\n').slice(0, 14).join('\n'));
    }
  }
  console.log(`${bad ? 'FAIL' : 'OK'}: ${tests.length - bad}/${tests.length}`);
  process.exit(bad ? 1 : 0);
})();

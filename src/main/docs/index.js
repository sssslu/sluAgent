// 붙인 파일에서 모델에게 줄 글을 꺼낸다.
//   read(name, bytes) → { format, text, total(원래 글자 수), pages?, note? }
// 큰 PDF 를 푸는 동안 앱이 멈추지 않게 따로 떼어(worker) 돌리고, 너무 오래 걸리면 그만둔다.
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const textfile = require('../textfile');

const MAX_BYTES = 64 * 1024 * 1024;
const MAX_CHARS = 2000000; // 저장해 두는 글의 한도. 모델에게 보낼 때는 컨텍스트에 맞춰 더 줄인다
const TIMEOUT_MS = 60000;

function extractSync(name, buf) {
  const head = buf.subarray(0, 1024).toString('latin1');
  const ext = path.extname(String(name || '')).toLowerCase();
  let r;
  // PDF 는 이 표시로 시작한다(앞에 딴 바이트가 조금 붙은 파일도 있다). 확장자가 다른 파일은 맨 앞에 있을 때만 —
  // 글 속에 이 표시를 적어 둔 메모나 코드까지 "손상된 PDF"라고 했다
  if (ext === '.pdf' ? head.includes('%PDF-') : /^(\xef\xbb\xbf)?\s*%PDF-/.test(head)) {
    const p = require('./pdf').extract(buf);
    const chars = p.texts.join('').replace(/\s/g, '').length;
    if (p.unread > 0.3 && p.glyphs > 20) throw new Error('이 PDF 는 글자 정보가 빠져 있어 글을 꺼내지 못했습니다. 쪽을 캡처해 그림으로 붙이면 그림을 보는 모델이 읽을 수 있습니다.');
    if (chars < p.pages * 3) throw new Error('글자가 없는 PDF 입니다(스캔한 문서로 보입니다). 쪽을 캡처해 그림으로 붙이면 그림을 보는 모델이 읽을 수 있습니다.');
    r = { format: 'PDF', pages: p.pages, text: p.texts.map((t, i) => (p.pages > 1 ? `[${i + 1}쪽]\n${t}` : t)).join('\n\n') };
    if (p.unread > 0.02) r.note = `글자의 ${Math.round(p.unread * 100)}%는 알아내지 못했습니다`;
  } else if (head.startsWith('PK\x03\x04')) {
    r = require('./office').extract(buf);
  } else if (head.startsWith('\xd0\xcf\x11\xe0')) {
    throw new Error('옛 형식(.doc · .xls · .ppt · .hwp)이거나 암호가 걸린 문서라 읽지 못합니다. docx · xlsx · pptx · hwpx 나 PDF 로 저장해 다시 붙이세요.');
  } else {
    const d = textfile.decode(buf);
    if (d.enc === 'binary') throw new Error('글이 아닌 파일이라 읽지 못합니다. 텍스트 · 코드 · PDF · Word · Excel · PowerPoint · 한글(hwpx) 파일을 붙일 수 있습니다.');
    r = { format: ext ? ext.slice(1).toUpperCase() : '텍스트', text: d.text.replace(/\r\n?/g, '\n') };
    if (d.enc === 'unknown') r.note = '글자 인코딩을 정확히 알 수 없어 일부가 깨져 보일 수 있습니다';
  }
  if (!r.text.trim()) throw new Error('안에 글이 없는 파일입니다.');
  r.total = r.text.length;
  if (r.total > MAX_CHARS) {
    r.text = r.text.slice(0, MAX_CHARS);
    r.note = [r.note, `파일이 아주 커서 앞의 ${MAX_CHARS.toLocaleString('ko')}자만 읽었습니다`].filter(Boolean).join(' · ');
  }
  return r;
}

function read(name, bytes) {
  const buf = Buffer.from(bytes.buffer || bytes, bytes.byteOffset || 0, bytes.byteLength);
  if (!buf.length) return Promise.reject(new Error('빈 파일입니다.'));
  if (buf.length > MAX_BYTES) return Promise.reject(new Error(`파일이 너무 큽니다(${Math.round(buf.length / 1048576)}MB). ${MAX_BYTES >> 20}MB 까지 붙일 수 있습니다.`));
  return new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { name: String(name || ''), bytes: new Uint8Array(buf) } });
    const timer = setTimeout(() => {
      reject(new Error('파일을 읽는 데 너무 오래 걸려 그만두었습니다.'));
      w.terminate();
    }, TIMEOUT_MS);
    w.once('message', (m) => {
      clearTimeout(timer);
      if (m.ok) resolve(m.data);
      else reject(new Error(m.error));
    });
    w.once('error', (e) => {
      clearTimeout(timer);
      reject(new Error('파일을 읽지 못했습니다: ' + ((e && e.message) || e)));
    });
    w.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('파일을 읽지 못했습니다.')); // 이미 답이 왔으면 아무 일도 하지 않는다
    });
  });
}

if (!isMainThread && parentPort && workerData && workerData.bytes) {
  let out;
  try {
    out = { ok: true, data: extractSync(workerData.name, Buffer.from(workerData.bytes)) };
  } catch (e) {
    out = { ok: false, error: String((e && e.message) || e) };
  }
  parentPort.postMessage(out);
}

module.exports = { read, extractSync, MAX_CHARS };

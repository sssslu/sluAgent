// 대화에 붙인 그림 · 영상 장면 · 파일의 글을 저장하고 꺼낸다. Electron 에 의존하지 않는다.
//   userData\attachments\<대화 id>\<난수>.jpg|png|txt     대화 파일(sessions\<id>.json)에는 파일 이름과 설명만 적는다
// 메시지의 attachments 항목:
//   { kind: 'image', name, file, w, h }
//   { kind: 'video', name, seconds, frames: [{ file, t(초), w, h }] }      영상은 화면이 뽑은 장면들로 보낸다(엔진의 영상 입력은 FFmpeg 가 있어야 한다)
//   { kind: 'file',  name, format, file, chars(저장한 글자 수), total(원래 글자 수), pages?, note? }
// 그림은 화면(canvas)이 크기를 줄여 JPEG/PNG 로 바꿔 보낸다. 여기서는 받은 것이 그 모양이 맞는지만 본다.
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const MAX_ITEMS = 10;
const MAX_FRAMES = 16;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_TEXT = 2000000;

let root = null;

function init(baseDir) {
  root = path.join(baseDir, 'attachments');
}

function dirOf(sessionId) {
  if (!/^[a-z0-9-]{8,64}$/i.test(String(sessionId))) throw new Error('잘못된 세션 ID');
  return path.join(root, sessionId);
}

function fileOf(sessionId, file) {
  if (!/^[a-f0-9]{24}\.(jpg|png|txt)$/.test(String(file))) throw new Error('잘못된 첨부 파일 이름');
  return path.join(dirOf(sessionId), file);
}

const bytesOf = (v) => (v && v.byteLength ? Buffer.from(v.buffer || v, v.byteOffset || 0, v.byteLength) : null);
const clean = (s, n = 200) =>
  String(s || '')
    .replace(/[\u0000-\u001f\u007f<>"]/g, ' ')
    .trim()
    .slice(0, n) || '이름 없음';
const dim = (n) => (Number.isFinite(n) && n > 0 ? Math.round(Math.min(n, 20000)) : 0);

function imageExt(b) {
  if (b && b.length > 8 && b[0] === 0xff && b[1] === 0xd8) return 'jpg';
  if (b && b.length > 8 && b.readUInt32BE(0) === 0x89504e47) return 'png';
  throw new Error('그림을 읽지 못했습니다.');
}

// 화면이 보낸 첨부를 저장한다 → 메시지에 적을 항목들. 하나라도 잘못되면 아무것도 남기지 않는다
async function save(sessionId, list) {
  const items = Array.isArray(list) ? list : [];
  if (!items.length) return [];
  if (items.length > MAX_ITEMS) throw new Error(`한 번에 ${MAX_ITEMS}개까지 붙일 수 있습니다.`);
  const dir = dirOf(sessionId);
  await fsp.mkdir(dir, { recursive: true });
  const written = [];
  const put = async (data, ext) => {
    const file = crypto.randomBytes(12).toString('hex') + '.' + ext;
    written.push(file);
    await fsp.writeFile(path.join(dir, file), data);
    return file;
  };
  const image = async (x) => {
    const b = bytesOf(x && x.data);
    const ext = imageExt(b);
    if (b.length > MAX_IMAGE_BYTES) throw new Error('그림이 너무 큽니다.');
    return { file: await put(b, ext), w: dim(x.w), h: dim(x.h) };
  };
  try {
    const out = [];
    for (const it of items) {
      const name = clean(it && it.name);
      if (it.kind === 'image') out.push({ kind: 'image', name, ...(await image(it)) });
      else if (it.kind === 'video') {
        const frames = [];
        for (const f of (it.frames || []).slice(0, MAX_FRAMES)) frames.push({ ...(await image(f)), t: Number.isFinite(f.t) && f.t > 0 ? Math.round(f.t * 10) / 10 : 0 });
        if (!frames.length) throw new Error('영상에서 장면을 뽑지 못했습니다: ' + name);
        out.push({ kind: 'video', name, seconds: Number.isFinite(it.seconds) && it.seconds > 0 ? Math.round(it.seconds * 10) / 10 : 0, frames });
      } else if (it.kind === 'file') {
        const text = String(it.text || '').slice(0, MAX_TEXT);
        if (!text.trim()) throw new Error('안에 글이 없는 파일입니다: ' + name);
        const rec = { kind: 'file', name, format: clean(it.format, 40), file: await put(text, 'txt'), chars: text.length, total: Math.max(text.length, dim2(it.total)) };
        if (it.pages > 0) rec.pages = Math.round(it.pages);
        if (it.note) rec.note = clean(it.note);
        out.push(rec);
      } else throw new Error('알 수 없는 첨부입니다.');
    }
    return out;
  } catch (e) {
    await drop(sessionId, written);
    throw e;
  }
}
const dim2 = (n) => (Number.isFinite(n) && n > 0 ? Math.round(n) : 0);

async function drop(sessionId, files) {
  for (const f of files) await fsp.rm(fileOf(sessionId, f), { force: true }).catch(() => {});
}

const filesOf = (atts) => (atts || []).flatMap((a) => (a.kind === 'video' ? (a.frames || []).map((f) => f.file) : [a.file])).filter(Boolean);
const hasMedia = (m) => !!(m && (m.attachments || []).some((a) => a.kind === 'image' || a.kind === 'video'));
const hasFiles = (m) => !!(m && (m.attachments || []).some((a) => a.kind === 'file'));

const read = (sessionId, file) => fsp.readFile(fileOf(sessionId, file));

// 대화에 붙은 파일들의 글 → Map(파일 이름 → 글). 지워져 없으면 빈 글
async function texts(sessionId, messages) {
  const out = new Map();
  for (const m of messages) for (const a of m.attachments || []) if (a.kind === 'file' && !out.has(a.file)) out.set(a.file, await read(sessionId, a.file).then((b) => b.toString('utf8'), () => ''));
  return out;
}

// 보낼 메시지(messages.js 가 만든 것)의 그림 자리에 실제 그림(data: 주소)을 채운다. cache: 여러 단계를 도는 동안 다시 읽지 않게
async function fill(sessionId, messages, cache = new Map()) {
  const out = [];
  for (const m of messages) {
    if (!m.media) {
      out.push(m);
      continue;
    }
    const media = [];
    for (const p of m.media) {
      if (!p.image) {
        media.push(p);
        continue;
      }
      if (!cache.has(p.image)) cache.set(p.image, await read(sessionId, p.image).then((b) => `data:image/${p.image.endsWith('.png') ? 'png' : 'jpeg'};base64,${b.toString('base64')}`, () => null));
      const url = cache.get(p.image);
      media.push(url ? { ...p, url } : { text: '[this image is no longer available]' });
    }
    out.push({ ...m, media });
  }
  return out;
}

// 다른 대화로 옮겨 갈 메시지들에 붙은 파일을 그 대화 폴더로 복사한다(원래 대화를 지워도 남게)
async function copyTo(fromId, toId, messages) {
  const files = messages.flatMap((m) => filesOf(m.attachments));
  if (!files.length) return;
  await fsp.mkdir(dirOf(toId), { recursive: true });
  for (const f of files) await fsp.copyFile(fileOf(fromId, f), fileOf(toId, f)).catch(() => {});
}

async function removeAll(sessionId) {
  await fsp.rm(dirOf(sessionId), { recursive: true, force: true }).catch(() => {});
}

module.exports = { init, save, drop, read, texts, fill, copyTo, removeAll, filesOf, hasMedia, hasFiles, MAX_ITEMS };

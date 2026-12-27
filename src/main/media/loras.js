// LoRA 파일(모델에 덧붙이는 작은 가중치) 관리: 가져오기(내 파일 · Hugging Face) · 목록 · 지우기 · 요청에 넣을 값 다듬기.
//   파일은 media\models\sd\loras\ 바로 아래에 둔다. 엔진(sd-server)은 이 폴더를 요청 때마다 다시 읽고,
//   요청의 lora[].path 는 이 폴더 기준 상대 경로다(실제 엔진으로 확인 — docs/media-plan.md 3.1).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const hf = require('../engine/hf');
const { fetchFile, copyFile, canLink, renameRetry, checkSpace } = require('../engine/fetchfile');
const { abortError } = require('../abort');
const { writeFileAtomic } = require('../atomic');
const paths = require('./paths');
const catalog = require('./catalog');

const EXT = ['.safetensors', '.gguf', '.ckpt', '.pt']; // 엔진이 LoRA 로 보는 확장자
const HF_EXT = ['.safetensors', '.gguf']; // 인터넷에서는 이 둘만 받는다(.ckpt · .pt 는 파이썬 pickle 형식이다)
const MAX = 8; // 한 번에 넣을 수 있는 수
const MAX_STEM = 120; // 이름(확장자를 뺀 부분)의 길이
const MAX_HEADER = 32 * 1024 * 1024;
const MAX_BYTES = 8 * 1024 ** 3;

const dir = () => path.join(paths.modelsDir('sd'), 'loras');
const infoFile = () => path.join(paths.root(), 'loras.json');
const extOf = (name) => path.extname(String(name)).toLowerCase();

// 파일 이름으로 쓸 수 있게: 폴더 구분 · Windows 가 못 쓰는 글자를 뺀다
function safeName(name) {
  const base = String(name || '').replace(/^.*[\\/]/, '');
  const ext = extOf(base);
  const stem = base
    .slice(0, base.length - ext.length)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[ .]+/, '');
  return (cut(stem, MAX_STEM) || 'lora') + ext;
}
// 자른 자리에 공백이나 점이 남으면 안 된다(그런 이름은 valid 가 거절해, 가져온 LoRA 가 목록에 나오지 않았다)
const cut = (stem, n) => stem.slice(0, n).replace(/[ .]+$/, '');
const valid = (file) => typeof file === 'string' && file.length > 0 && file.length <= 140 && file === safeName(file) && EXT.includes(extOf(file));

// safetensors 머리말: 8바이트(길이) + JSON. LoRA 가 맞는지, 어떤 모델용인지(적혀 있으면) 본다.
async function inspect(file) {
  if (extOf(file) !== '.safetensors') return { base: '' };
  const fh = await fsp.open(file, 'r');
  try {
    const head = Buffer.alloc(8);
    const { bytesRead } = await fh.read(head, 0, 8, 0);
    const size = (await fh.stat()).size;
    const n = bytesRead === 8 ? Number(head.readBigUInt64LE(0)) : 0;
    if (!n || n > size - 8 || n > MAX_HEADER) throw new Error('safetensors 파일이 아니거나 깨졌습니다.');
    const buf = Buffer.alloc(n);
    await fh.read(buf, 0, n, 8);
    let j;
    try {
      j = JSON.parse(buf.toString('utf8'));
    } catch {
      throw new Error('safetensors 파일이 아니거나 깨졌습니다.');
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('safetensors 파일이 아니거나 깨졌습니다.');
    const keys = Object.keys(j).filter((k) => k !== '__metadata__');
    if (!keys.some((k) => /lora|hada_|lokr_|dora_|\.alpha$|\.diff(_b)?$/i.test(k))) throw new Error('LoRA 파일이 아닌 것 같습니다(안에 LoRA 가중치가 보이지 않습니다). 모델 파일은 모델 목록에서 설치하세요.');
    const md = j.__metadata__ && typeof j.__metadata__ === 'object' ? j.__metadata__ : {};
    const base = [md['modelspec.architecture'], md.ss_base_model_version, md.ss_sd_model_name].find((v) => typeof v === 'string' && v.trim());
    return { base: base ? base.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) : '' };
  } finally {
    await fh.close();
  }
}

async function readInfo() {
  try {
    const j = JSON.parse(await fsp.readFile(infoFile(), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}
async function writeInfo(info) {
  paths.ensure(paths.root());
  await writeFileAtomic(infoFile(), JSON.stringify(info, null, 1));
}

// → [{ file, name, bytes, addedAt, base, source }] 최근에 가져온 것부터. 폴더에 직접 넣은 파일도 보인다.
async function list() {
  let names = [];
  try {
    names = (await fsp.readdir(dir(), { withFileTypes: true })).filter((e) => e.isFile() && valid(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
  const info = await readInfo();
  let dirty = false;
  const out = [];
  for (const file of names) {
    let st;
    try {
      st = await fsp.stat(path.join(dir(), file));
    } catch {
      continue;
    }
    let rec = info[file];
    if (!rec || rec.bytes !== st.size) {
      let base = '';
      try {
        base = (await inspect(path.join(dir(), file))).base;
      } catch {}
      rec = info[file] = { bytes: st.size, addedAt: Math.round(st.mtimeMs), base, source: (rec && rec.source) || '' };
      dirty = true;
    }
    out.push({ file, name: file.slice(0, file.length - extOf(file).length), bytes: st.size, addedAt: rec.addedAt || 0, base: rec.base || '', source: rec.source || '' });
  }
  for (const k of Object.keys(info)) {
    if (!names.includes(k)) {
      delete info[k];
      dirty = true;
    }
  }
  if (dirty) await writeInfo(info).catch(() => {});
  return out.sort((a, b) => b.addedAt - a.addedAt || a.file.localeCompare(b.file));
}

// 같은 이름이 있으면: 크기까지 같으면 같은 파일로 보고, 다르면 "이름 (2)" 로 둔다.
// Windows 는 대소문자를 가리지 않으므로 이름은 소문자로 견주고, 이미 있는 파일은 디스크에 적힌 이름 그대로 돌려준다
// (엔진은 요청의 path 를 자기가 읽은 이름과 글자 그대로 견준다).
async function placeFor(name, bytes) {
  const ext = extOf(name);
  const stem = name.slice(0, name.length - ext.length);
  let have = [];
  try {
    have = await fsp.readdir(dir());
  } catch {}
  const byLower = new Map(have.map((f) => [f.toLowerCase(), f]));
  for (let i = 1; i < 100; i++) {
    const tail = ` (${i})`;
    const file = i === 1 ? name : cut(stem, MAX_STEM - tail.length) + tail + ext;
    const actual = byLower.get(file.toLowerCase());
    if (!actual) return { file, exists: false };
    let st = null;
    try {
      st = await fsp.stat(path.join(dir(), actual));
    } catch {}
    if (st && st.isFile() && st.size === bytes) return { file: actual, exists: true };
  }
  throw new Error('같은 이름의 LoRA 가 너무 많습니다.');
}

async function remember(file, bytes, base, source) {
  const info = await readInfo();
  info[file] = { bytes, addedAt: Date.now(), base, source };
  await writeInfo(info).catch(() => {});
  return { file, name: file.slice(0, file.length - extOf(file).length), bytes, addedAt: info[file].addedAt, base, source };
}

// 복사하다가 앱이 꺼지면 남는 파일을 치운다(앱 시작 때 한 번). 이름이 그때그때 달라 아무도 다시 쓰지 않는다
async function cleanupStale() {
  for (const n of await fsp.readdir(paths.downloadsDir()).catch(() => [])) {
    if (/^lora-copy-\d+-\d+\.part$/.test(n)) await fsp.rm(path.join(paths.downloadsDir(), n), { force: true }).catch(() => {});
  }
}

// 내 PC 의 파일을 복사해 온다(원래 파일은 그대로 둔다). link: 같은 드라이브면 복사하지 않고 하드링크로 잇는다, name: 이 이름으로 둔다
async function importFile(src, { link = false, name = path.basename(String(src || '')) } = {}) {
  const from = path.resolve(String(src || ''));
  const ext = extOf(from);
  if (!EXT.includes(ext)) throw new Error('LoRA 파일(.safetensors · .gguf · .ckpt · .pt)만 가져올 수 있습니다.');
  let st;
  try {
    st = await fsp.stat(from);
  } catch {
    throw new Error('파일을 찾을 수 없습니다: ' + path.basename(from));
  }
  if (!st.isFile() || !st.size) throw new Error('빈 파일이거나 파일이 아닙니다.');
  if (st.size > MAX_BYTES) throw new Error('LoRA 로 보기에는 너무 큰 파일입니다(8GB 초과). 모델 파일은 모델 목록에서 설치하세요.');
  const { base } = await inspect(from);
  paths.ensure(dir());
  if (path.dirname(from).toLowerCase() === dir().toLowerCase()) return { ...(await remember(path.basename(from), st.size, base, 'file')), already: true };
  const { file, exists } = await placeFor(safeName(name), st.size);
  if (exists) return { ...(await remember(file, st.size, base, 'file')), already: true };
  const dest = path.join(dir(), file);
  const tmp = path.join(paths.ensure(paths.downloadsDir()), 'lora-copy-' + process.pid + '-' + Date.now() + '.part');
  try {
    const linked = link && canLink(from, dir()) && (await fsp.link(from, tmp).then(() => true, () => false));
    if (!linked) await copyFile(from, tmp);
    await renameRetry(tmp, dest);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
  return remember(file, st.size, base, 'file');
}

// "만든이/저장소", "만든이/저장소/폴더/파일.safetensors", huggingface.co 주소(blob · resolve · tree 포함) → { repo, file, dir }
function parseSpec(spec) {
  let s = String(spec || '').trim();
  if (!s) throw new Error('Hugging Face 저장소 주소를 적어 주세요.');
  const m = /^https?:\/\/([^/]+)\/(.*)$/i.exec(s);
  if (m) {
    if (!/^(www\.)?(huggingface\.co|hf\.co)$/i.test(m[1])) throw new Error('Hugging Face(huggingface.co) 주소만 받을 수 있습니다.');
    s = m[2];
  }
  s = s.split(/[?#]/)[0];
  let parts;
  try {
    parts = s.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    throw new Error('주소를 읽을 수 없습니다.');
  }
  if (parts.length < 2 || parts.some((p) => p === '.' || p === '..' || /[\\\u0000-\u001f]/.test(p))) throw new Error('주소는 "만든이/저장소" 꼴이어야 합니다.');
  const repo = parts[0] + '/' + parts[1];
  if (!/^[\w.-]{1,96}\/[\w.-]{1,96}$/.test(repo)) throw new Error('주소는 "만든이/저장소" 꼴이어야 합니다.');
  let rest = parts.slice(2);
  if (['blob', 'resolve', 'tree'].includes(rest[0])) rest = rest.slice(2); // 가지(브랜치) 이름은 버린다 — 지금 판을 받는다
  const tail = rest.join('/');
  const isFile = EXT.includes(extOf(tail));
  if (isFile && !HF_EXT.includes(extOf(tail))) throw new Error('인터넷에서는 .safetensors · .gguf 파일만 받습니다.');
  return { repo, file: isFile ? tail : '', dir: isFile ? '' : tail };
}

// Hugging Face 에서 받아 온다. 저장소에 LoRA 파일이 여럿이면 받지 않고 { choose: [{ path, size }] } 를 돌려준다.
// onProgress({ phase: 'prepare'|'download'|'offline'|'verify'|'finalize', file, completed, total, percent })
async function importHF(spec, { onProgress, signal } = {}) {
  const want = parseSpec(spec);
  const tell = (p) => onProgress && onProgress(p);
  tell({ phase: 'prepare', file: '', completed: 0, total: 0, percent: 0 });
  const look = catalog.lookup(signal);
  const r = await look.repo(want.repo);
  if (r.gated) throw new Error(`Hugging Face 에 로그인해 약관에 동의해야 받을 수 있는 저장소입니다: ${want.repo}`);
  let hit;
  if (want.file) {
    hit = (await look.dir(want.repo, catalog.dirOf(want.file))).find((f) => f.path === want.file);
    if (!hit || !hit.size) throw new Error(`파일을 찾을 수 없습니다: ${want.repo}/${want.file}`);
  } else {
    const found = (await look.dir(want.repo, want.dir)).filter((f) => f.size && HF_EXT.includes(extOf(f.path)));
    if (!found.length) throw new Error(`이 저장소${want.dir ? '의 ' + want.dir + ' 폴더' : ' 맨 위'}에 LoRA 파일(.safetensors · .gguf)이 없습니다. 파일의 주소를 적어 주세요.`);
    if (found.length > 1) return { choose: found.slice(0, 200).map((f) => ({ path: f.path, size: f.size })), repo: want.repo };
    hit = found[0];
  }
  if (hit.size > MAX_BYTES) throw new Error('LoRA 로 보기에는 너무 큰 파일입니다(8GB 초과).');
  if (signal && signal.aborted) throw abortError();
  paths.ensure(dir());
  const source = `${want.repo}/${hit.path}`;
  const { file, exists } = await placeFor(safeName(hit.path), hit.size);
  if (exists) {
    let base = '';
    try {
      base = (await inspect(path.join(dir(), file))).base;
    } catch {}
    return { ...(await remember(file, hit.size, base, source)), already: true };
  }
  const url = hf.fileUrl(want.repo, r.revision, hit.path);
  const tmp = path.join(paths.ensure(paths.downloadsDir()), 'lora-' + want.repo.replace('/', '__') + '-' + safeName(hit.path));
  await checkSpace(dir(), [{ dest: tmp, size: hit.size }]);
  await fetchFile({ url, dest: tmp, size: hit.size, sha256: hit.sha256, signal, onProgress: (p) => tell({ phase: p.phase, file: hit.path, completed: p.phase === 'verify' ? hit.size : p.completed, total: hit.size, percent: p.phase === 'verify' ? 100 : (p.completed / hit.size) * 100 }) });
  let base = '';
  try {
    base = (await inspect(tmp)).base;
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  tell({ phase: 'finalize', file: hit.path, completed: hit.size, total: hit.size, percent: 100 });
  await renameRetry(tmp, path.join(dir(), file));
  return remember(file, hit.size, base, source);
}

async function remove(file) {
  if (!valid(file)) throw new Error('LoRA 파일 이름이 올바르지 않습니다.');
  await fsp.rm(path.join(dir(), file), { force: true });
  const info = await readInfo();
  if (info[file]) {
    delete info[file];
    await writeInfo(info).catch(() => {});
  }
  return true;
}

// 빠른 미리보기에 쓰는 LoRA(families.json 의 fast)가 있는가 → 디스크에 적힌 이름 그대로 또는 ''(엔진은 이름을 글자 그대로 견준다)
function fastFile(fast) {
  const want = safeName(fast.path).toLowerCase();
  try {
    return fs.readdirSync(dir()).find((f) => f.toLowerCase() === want) || '';
  } catch {
    return '';
  }
}

// 화면에서 온 [{ file, weight, highNoise }] → 요청에 넣을 값. 없는 파일은 엔진이 까닭 없이 거절하므로 여기서 알려 준다.
function pick(list, { highNoise = false } = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const l of list.slice(0, 64)) {
    if (!l || typeof l !== 'object') continue;
    if (!valid(l.file)) throw new Error('LoRA 파일 이름이 올바르지 않습니다.');
    const w = Number(l.weight);
    const weight = Number.isFinite(w) ? Math.round(Math.min(4, Math.max(-4, w)) * 100) / 100 : 1;
    if (!weight) continue; // 세기 0 = 안 넣은 것과 같다
    const hn = highNoise && !!l.highNoise;
    if (out.some((o) => o.file === l.file && o.highNoise === hn)) continue;
    if (!fs.existsSync(path.join(dir(), l.file))) throw new Error(`LoRA 파일이 없습니다: ${l.file}. 목록에서 빼거나 다시 가져오세요.`);
    out.push({ file: l.file, rel: l.file, weight, highNoise: hn });
  }
  if (out.length > MAX) throw new Error(`LoRA 는 한 번에 ${MAX}개까지 넣을 수 있습니다.`);
  return out;
}

module.exports = { dir, list, importFile, importHF, remove, pick, fastFile, cleanupStale, parseSpec, safeName, valid };

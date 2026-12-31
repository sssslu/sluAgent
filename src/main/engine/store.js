// 내장 엔진의 모델 저장소.
//   models\store\<id>\model.gguf      모델 파일(하드링크·복사본·직접 받은 파일)
//   models\store\<id>\manifest.json   이름, 출처, 크기, GGUF 에서 읽은 정보
// 모델마다 폴더를 따로 두므로 제거는 폴더 삭제 한 번이고, 하드링크의 실제 삭제는 OS 가 알아서 한다.
// 모델 파일은 절대 쓰기용으로 열지 않는다(하드링크로 Ollama 저장소와 같은 파일일 수 있다).
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const paths = require('./paths');
const gguf = require('./gguf');
const caps = require('./caps');
const { writeFileAtomic, readSteady } = require('../atomic');
const { renameRetry, copyFile } = require('./fetchfile');

const MODEL_FILE = 'model.gguf';
const VISION_FILE = 'mmproj.gguf'; // 그림을 읽는 추가 파일(vision.js 가 받아 넣는다). 없으면 글만 주고받는다
let cache = null; // Map<name, manifest> — 다 읽은 뒤에만 채워 넣는다
let loading = null; // 읽는 중인 약속(읽는 도중에 온 요청은 같은 결과를 기다린다)

function idOf(name) {
  const slug = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 60);
  return `${slug || 'model'}-${crypto.createHash('sha1').update(String(name)).digest('hex').slice(0, 8)}`;
}

const dirOf = (name) => path.join(paths.storeDir(), idOf(name));

// 모델 파일의 실제 위치(참조로 가져온 모델은 원래 위치)
function fileOf(m) {
  return m.link === 'reference' ? m.path : path.join(dirOf(m.name), MODEL_FILE);
}

async function readAll() {
  const map = new Map();
  let dirs = [];
  try {
    dirs = await fsp.readdir(paths.storeDir(), { withFileTypes: true });
  } catch {}
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    try {
      const m = JSON.parse(await readSteady(path.join(paths.storeDir(), d.name, 'manifest.json')));
      if (m && m.name && idOf(m.name) === d.name) map.set(m.name, m);
    } catch {}
  }
  return map;
}

// 설치된 모델 목록. 예전에는 빈 목록을 먼저 넣어 두고 읽으면서 채웠기 때문에, 읽는 도중에 온 요청이 덜 채워진 목록을 받았다
// (앱을 켠 직후: 목록에 모델이 덜 보이거나, 있는 모델을 "설치되지 않은 모델"이라고 하거나, 이미 있는 모델을 다시 받으려 했다).
function load() {
  if (cache) return Promise.resolve(cache);
  if (loading) return loading;
  const p = readAll().then((map) => {
    // 읽는 사이에 목록이 바뀌었으면(invalidate) 이 결과는 넣어 두지 않는다
    if (loading === p) {
      cache = map;
      loading = null;
    }
    return map;
  });
  loading = p;
  return p;
}

function invalidate() {
  cache = null;
  loading = null;
}

// 화면이 쓰는 목록 모양(Ollama 의 /api/tags 와 같은 필드)
async function list() {
  const out = [];
  for (const m of (await load()).values()) {
    const missing = !fs.existsSync(fileOf(m));
    out.push({
      name: m.name,
      size: m.size,
      digest: m.sha256 || '',
      modifiedAt: new Date(m.addedAt || 0).toISOString(),
      family: m.meta?.arch || '',
      parameterSize: m.meta?.parameterSize || '',
      quantization: m.meta?.quantization || '',
      format: 'gguf',
      missing,
    });
  }
  return out;
}

async function get(name) {
  const m = (await load()).get(name);
  if (!m) throw new Error('설치되지 않은 모델입니다: ' + name);
  const vf = path.join(dirOf(m.name), VISION_FILE);
  return { ...m, file: fileOf(m), dir: dirOf(m.name), visionFile: m.vision && fs.existsSync(vf) ? vf : null };
}

async function has(name) {
  return (await load()).has(name);
}

async function show(name) {
  const m = await get(name);
  return {
    capabilities: [...(m.meta?.capabilities || ['completion']), ...(m.visionFile ? ['vision'] : [])],
    thinkingToggle: !!m.meta?.thinkingToggle,
    contextLength: m.meta?.contextLength || 0,
    family: m.meta?.arch || '',
    parameterSize: m.meta?.parameterSize || '',
    quantization: m.meta?.quantization || '',
  };
}

// 예전 버전으로 설치한 모델에는 섞어 쓰는 모델의 메모리(gguf.js 의 mixedMemory)가 적혀 있지 않다: 머리말에서 한 번 읽어 적어 둔다(0.02초쯤)
async function learnMemory(name) {
  const m = (await load()).get(name);
  if (!m || !m.meta || 'mixed' in m.meta) return;
  try {
    m.meta.mixed = (await gguf.describe(fileOf(m))).mixed;
    await writeFileAtomic(path.join(dirOf(name), 'manifest.json'), JSON.stringify(m, null, 2));
  } catch {} // 읽지 못하면 예전처럼 셈한다
}

// 엔진이 모델을 올린 뒤 알려 준 도구 지원 여부로 기록을 바로잡는다.
// (가져올 때는 템플릿 글자만 보고 판별하므로 틀릴 수 있다. 엔진의 판정이 실제 동작이다.)
async function setToolsSupport(name, supported) {
  const m = (await load()).get(name);
  if (!m || !m.meta) return false;
  const now = m.meta.capabilities || ['completion'];
  if (now.includes('tools') === !!supported && m.meta.toolsVerified) return false;
  const changed = now.includes('tools') !== !!supported;
  m.meta.capabilities = supported ? [...new Set([...now, 'tools'])] : now.filter((c) => c !== 'tools');
  m.meta.toolsVerified = true;
  // 이 기록이 깨지면 모델이 목록에서 사라진다(파일은 남는데 앱이 알아보지 못한다): 반쯤 쓰인 파일이 남지 않게 쓴다
  await writeFileAtomic(path.join(dirOf(name), 'manifest.json'), JSON.stringify(m, null, 2));
  return changed;
}

// 그림을 읽는 파일을 모델에 붙인다. 이미 다른 모델에 붙은 같은 파일이면 srcPath 를 하드링크로 잇는다(link: true)
async function setVision(name, { srcPath, link = false, size, sha256 = '', source = {} }) {
  const m = (await load()).get(name);
  if (!m) throw new Error('설치되지 않은 모델입니다: ' + name);
  const dest = path.join(dirOf(name), VISION_FILE);
  if (link) {
    await fsp.rm(dest, { force: true });
    await fsp.link(srcPath, dest).catch(() => fsp.copyFile(srcPath, dest));
  } else await renameRetry(srcPath, dest);
  m.vision = { size, sha256, source, addedAt: Date.now() };
  await writeFileAtomic(path.join(dirOf(name), 'manifest.json'), JSON.stringify(m, null, 2));
}

// 같은 내용의 그림 파일이 붙은 다른 모델(같은 모델의 다른 양자화를 함께 쓸 때)
async function findVision(sha256) {
  if (!sha256) return null;
  for (const m of (await load()).values()) {
    const file = path.join(dirOf(m.name), VISION_FILE);
    if (m.vision && m.vision.sha256 === sha256 && fs.existsSync(file)) return file;
  }
  return null;
}

async function describeFile(file) {
  const d = await gguf.describe(file);
  const c = caps.fromTemplate(d.chatTemplate);
  return {
    arch: d.arch,
    title: d.title,
    paramCount: d.paramCount,
    parameterSize: d.parameterSize,
    quantization: d.quantization,
    contextLength: d.contextLength,
    blockCount: d.blockCount,
    kvElemsPerToken: d.kvElemsPerToken,
    mixed: d.mixed,
    capabilities: c.capabilities,
    thinkingToggle: c.thinkingToggle,
    hasTemplate: !!d.chatTemplate,
  };
}

// 파일 하나를 저장소에 넣는다.
//   mode: 'hardlink' (같은 드라이브, 복사 없음) | 'copy' | 'move' (받아 둔 파일을 옮김) | 'reference' (원래 위치를 가리키기만)
//   fallback: 하드링크가 안 될 때 쓸 방식 ('reference' | 'copy')
async function add({ name, srcPath, mode = 'hardlink', fallback = 'reference', source = {}, sha256 = '', defaults = null, onProgress }) {
  if (!name) throw new Error('모델 이름이 없습니다.');
  let meta;
  try {
    meta = await describeFile(srcPath); // GGUF 가 아니거나 손상됐으면 여기서 멈춘다
  } catch (e) {
    // 파일을 열지 못한 것(잠김 · 권한 · 사라짐)과 모델 파일이 아닌 것을 구별한다: 앞의 것은 파일 내용에는 잘못이 없다
    if (!/^E(PERM|BUSY|ACCES|NOENT|MFILE|NFILE|IO|AGAIN)$/.test(String(e.code || ''))) e.code = 'EBADMODEL';
    throw e;
  }
  const st = await fsp.stat(srcPath);
  const dir = dirOf(name);
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  const dest = path.join(dir, MODEL_FILE);
  const copy = () => copyFile(srcPath, dest, { onProgress: (completed) => onProgress && onProgress({ completed, total: st.size }) });
  let link = mode;
  let moved = false;
  try {
    if (mode === 'hardlink') {
      try {
        await fsp.link(srcPath, dest);
      } catch (e) {
        // 다른 드라이브(EXDEV), 권한(EPERM), 지원 안 함 → 정해 둔 다른 방식으로
        if (fallback === 'copy') {
          await copy();
          link = 'copy';
        } else {
          link = 'reference';
        }
      }
    } else if (mode === 'copy') {
      await copy();
    } else if (mode === 'move') {
      // 방금 다 받은 큰 파일은 백신이 잠깐 잡고 있을 수 있다: 몇 번 다시 해 본다
      await renameRetry(srcPath, dest);
      moved = true;
    }
    const manifest = { name, size: st.size, sha256, link, source, addedAt: Date.now(), meta };
    if (link === 'reference') manifest.path = srcPath;
    if (defaults) manifest.defaults = defaults;
    await writeFileAtomic(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    invalidate();
    return manifest;
  } catch (e) {
    // 옮겨 온 파일은 제자리로 돌려놓는다. 다 받아 확인까지 끝낸 파일이라, 폴더와 함께 지우면 수십 GB 를 다시 받아야 한다
    if (moved) await fsp.rename(dest, srcPath).catch(() => {});
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

async function remove(name) {
  const m = (await load()).get(name);
  if (!m) throw new Error('설치되지 않은 모델입니다: ' + name);
  // 우리 폴더만 지운다. 하드링크면 Ollama 쪽 파일은 그대로 남고, 참조면 원본은 건드리지 않는다.
  await fsp.rm(dirOf(name), { recursive: true, force: true });
  invalidate();
  return true;
}

// ---------- Ollama 모델 가져오기 ----------
const MEDIA = {
  model: 'application/vnd.ollama.image.model',
  system: 'application/vnd.ollama.image.system',
  params: 'application/vnd.ollama.image.params',
  projector: 'application/vnd.ollama.image.projector',
  adapter: 'application/vnd.ollama.image.adapter',
};
const SAMPLING_KEYS = ['temperature', 'top_p', 'top_k', 'min_p', 'repeat_penalty', 'presence_penalty', 'frequency_penalty'];

// manifests\<host>\<namespace>\<model>\<tag> → 화면에 쓰는 이름 (Ollama 가 보여 주던 이름과 같게)
function ollamaName(parts) {
  const [host, ns, model, tag] = parts;
  if (host === 'registry.ollama.ai') return ns === 'library' ? `${model}:${tag}` : `${ns}/${model}:${tag}`;
  return `${host}/${ns}/${model}:${tag}`;
}

async function walkFiles(dir, depth = 0) {
  if (depth > 6) return [];
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walkFiles(full, depth + 1)));
    else if (e.isFile()) out.push(full);
  }
  return out;
}

// 바뀌지 않은 파일의 머리말은 다시 읽지 않는다(창을 다시 누를 때마다 훑는데, 어휘 수십만 개를 매번 읽느라 앱이 0.5~1초씩 멈칫했다)
const described = new Map(); // blob 경로 → { size, mtimeMs, meta }
function describeBlob(file, st) {
  const k = described.get(file);
  if (k && k.size === st.size && k.mtimeMs === st.mtimeMs) return k.meta;
  const meta = describeFile(file);
  const mine = { size: st.size, mtimeMs: st.mtimeMs, meta };
  described.set(file, mine);
  meta.catch(() => described.get(file) === mine && described.delete(file)); // 읽지 못한 것은 다음에 다시 읽는다
  return meta;
}

// Ollama 저장소에서 가져올 수 있는 모델을 찾는다. 아무것도 바꾸지 않는다.
async function scanOllama() {
  const root = paths.ollamaModels();
  const manifestsDir = path.join(root, 'manifests');
  const blobOf = (digest) => path.join(root, 'blobs', String(digest).replace(':', '-'));
  const known = await load();
  const out = [];
  for (const file of await walkFiles(manifestsDir)) {
    const parts = path.relative(manifestsDir, file).split(path.sep);
    if (parts.length !== 4) continue;
    const item = { name: ollamaName(parts), size: 0, ok: false, reason: '', already: false };
    try {
      const man = JSON.parse(await fsp.readFile(file, 'utf8'));
      const layers = man.layers || [];
      const model = layers.filter((l) => l.mediaType === MEDIA.model);
      if (model.length !== 1) throw new Error(model.length ? '모델 파일이 여러 개로 나뉘어 있습니다' : '모델 파일이 없습니다(클라우드 모델일 수 있습니다)');
      if (layers.some((l) => l.mediaType === MEDIA.projector)) throw new Error('이미지 입력용 추가 파일이 있는 모델은 아직 지원하지 않습니다');
      if (layers.some((l) => l.mediaType === MEDIA.adapter)) throw new Error('어댑터(LoRA)가 붙은 모델은 지원하지 않습니다');
      const blob = blobOf(model[0].digest);
      const st = await fsp.stat(blob).catch(() => null);
      if (!st) throw new Error('모델 파일을 찾을 수 없습니다');
      item.size = st.size;
      item.blob = blob;
      item.sha256 = String(model[0].digest).replace(/^sha256:/, '');
      const meta = await describeBlob(blob, st); // GGUF 인지, 읽을 수 있는지
      item.parameterSize = meta.parameterSize;
      item.quantization = meta.quantization;
      // Modelfile 로 넣어 둔 시스템 프롬프트와 샘플링 값은 가져간다(템플릿과 stop 은 GGUF 것을 쓰므로 버린다)
      const defaults = {};
      const sysLayer = layers.find((l) => l.mediaType === MEDIA.system);
      if (sysLayer) defaults.system = (await fsp.readFile(blobOf(sysLayer.digest), 'utf8')).trim();
      const paramLayer = layers.find((l) => l.mediaType === MEDIA.params);
      if (paramLayer) {
        const p = JSON.parse(await fsp.readFile(blobOf(paramLayer.digest), 'utf8'));
        const sampling = {};
        for (const k of SAMPLING_KEYS) if (typeof p[k] === 'number') sampling[k] = p[k];
        if (Object.keys(sampling).length) defaults.sampling = sampling;
      }
      if (Object.keys(defaults).length) item.defaults = defaults;
      item.ok = true;
    } catch (e) {
      item.reason = String(e.message || e);
    }
    item.already = known.has(item.name);
    out.push(item);
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

// 고른 모델을 하드링크로 가져온다. 결과: [{ name, ok, link, error }]
async function importOllama(names, { fallback = 'reference', onProgress } = {}) {
  const want = new Set(names || []);
  const found = (await scanOllama()).filter((x) => want.has(x.name));
  const results = [];
  for (const it of found) {
    if (!it.ok) {
      results.push({ name: it.name, ok: false, error: it.reason });
      continue;
    }
    try {
      const m = await add({
        name: it.name,
        srcPath: it.blob,
        mode: 'hardlink',
        fallback,
        sha256: it.sha256,
        source: { kind: 'ollama' },
        defaults: it.defaults || null,
        onProgress: onProgress ? (p) => onProgress({ name: it.name, ...p }) : undefined,
      });
      results.push({ name: it.name, ok: true, link: m.link });
    } catch (e) {
      results.push({ name: it.name, ok: false, error: String(e.message || e) });
    }
  }
  return results;
}

// 같은 내용의 파일이 이미 저장소에 있는지(내려받기 전에 확인)
async function findBySha(sha256) {
  if (!sha256) return null;
  for (const m of (await load()).values()) if (m.sha256 === sha256 && fs.existsSync(fileOf(m))) return { ...m, file: fileOf(m) };
  return null;
}

module.exports = { list, get, has, show, add, remove, scanOllama, importOllama, findBySha, describeFile, learnMemory, setToolsSupport, setVision, findVision, idOf, dirOf, invalidate, MODEL_FILE };

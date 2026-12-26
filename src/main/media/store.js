// 설치된 미디어 모델(이미지 · 영상 · 소리)의 기록. 모델 하나 = manifests\<id>.json 하나.
//   { id, kind: 'image'|'video'|'audio', engine: 'sd'|'audio', family, name, quant, license, bytes, installedAt,
//     files: [{ rel, size, sha256, repo, path, revision }],      rel = 모델 폴더(models\<engine>) 기준 경로('/' 로 적는다)
//     sd:    recipe, slots: { 슬롯: rel }
//     audio: audioFamily, pkg, modes[], path(rel — GGUF 파일) }
// 파일은 여러 모델이 같이 쓸 수 있다(같은 글 인코더 · VAE). 제거할 때는 다른 모델이 안 쓰는 파일만 지운다.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const paths = require('./paths');
const { writeFileAtomic } = require('../atomic');

const safeId = (id) => String(id).replace(/[^\w.-]+/g, '__');
const manifestFile = (id) => path.join(paths.manifestsDir(), safeId(id) + '.json');
const absOf = (engine, rel) => path.join(paths.modelsDir(engine), ...String(rel).split('/'));

function valid(m) {
  return m && typeof m === 'object' && typeof m.id === 'string' && ['sd', 'audio'].includes(m.engine) && ['image', 'video', 'audio'].includes(m.kind) && Array.isArray(m.files);
}

async function readAll() {
  let names = [];
  try {
    names = await fsp.readdir(paths.manifestsDir());
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    try {
      const m = JSON.parse(await fsp.readFile(path.join(paths.manifestsDir(), n), 'utf8'));
      if (valid(m)) out.push(m);
    } catch {}
  }
  return out;
}

// 화면에 주는 목록. 파일이 사라진 모델은 broken 으로 표시한다(사용자가 폴더에서 직접 지운 경우)
async function list(kind) {
  const all = await readAll();
  const out = [];
  for (const m of all) {
    if (kind && m.kind !== kind) continue;
    let broken = false;
    for (const f of m.files) {
      try {
        if ((await fsp.stat(absOf(m.engine, f.rel))).size !== f.size) broken = true;
      } catch {
        broken = true;
      }
    }
    out.push({ ...m, broken });
  }
  return out.sort((a, b) => (b.installedAt || 0) - (a.installedAt || 0));
}

async function get(id) {
  try {
    const m = JSON.parse(await fsp.readFile(manifestFile(id), 'utf8'));
    return valid(m) && m.id === id ? m : null;
  } catch {
    return null;
  }
}

async function add(manifest) {
  if (!valid(manifest)) throw new Error('모델 기록이 올바르지 않습니다.');
  paths.ensure(paths.manifestsDir());
  const m = { ...manifest, bytes: manifest.files.reduce((n, f) => n + (f.size || 0), 0), installedAt: manifest.installedAt || Date.now() };
  await writeFileAtomic(manifestFile(m.id), JSON.stringify(m, null, 1));
  return m;
}

// 이미 받아 둔 파일인가: 같은 경로를 같은 sha256 으로 적어 둔 모델이 있으면 다시 확인하지 않아도 된다
async function knownFile(engine, rel, sha256) {
  if (!sha256) return false;
  for (const m of await readAll()) {
    if (m.engine === engine && m.files.some((f) => f.rel === rel && f.sha256 === sha256)) return true;
  }
  return false;
}

// 빈 폴더가 되면 위로 올라가며 지운다(모델 폴더 뿌리는 남긴다)
async function pruneEmpty(dir, stopAt) {
  let d = dir;
  while (d.length > stopAt.length && d.startsWith(stopAt)) {
    try {
      await fsp.rmdir(d);
    } catch {
      return;
    }
    d = path.dirname(d);
  }
}

// keep: 지우면 안 되는 파일(rel) — 아직 기록이 없는, 받는 중인 모델의 것
// → { removed: 지운 파일 수, kept: 다른 모델이 써서 남긴 파일 수, freed: 비운 바이트 }
async function remove(id, keep = []) {
  const m = await get(id);
  if (!m) return { removed: 0, kept: 0, freed: 0 };
  const others = (await readAll()).filter((o) => o.id !== id && o.engine === m.engine);
  const used = new Set([...keep, ...others.flatMap((o) => o.files.map((f) => f.rel))]);
  let removed = 0;
  let kept = 0;
  let freed = 0;
  const root = paths.modelsDir(m.engine);
  for (const f of m.files) {
    if (used.has(f.rel)) {
      kept++;
      continue;
    }
    const abs = absOf(m.engine, f.rel);
    try {
      const st = await fsp.stat(abs);
      await fsp.rm(abs, { force: true });
      removed++;
      freed += st.size;
      await pruneEmpty(path.dirname(abs), root);
    } catch (e) {
      if (e.code === 'ENOENT') continue; // 이미 없는 파일
      // 기록까지 지우면 몇 GB 가 남아도 앱에서 지울 길이 없어진다 — 기록을 남겨 두고 알린다
      throw new Error(`파일을 지우지 못했습니다: ${path.basename(abs)}. 다른 프로그램이 쓰는 중일 수 있습니다. 닫은 뒤에 다시 제거하세요. (${e.code || e.message})`);
    }
  }
  await fsp.rm(manifestFile(id), { force: true });
  return { removed, kept, freed };
}

// 어느 모델의 기록에도 없는 파일을 지운다(취소한 설치가 이미 받아 둔 것). keep: 그래도 남길 것
async function removeUnlisted(engine, rels, keep = []) {
  const used = new Set([...keep, ...(await readAll()).filter((m) => m.engine === engine).flatMap((m) => m.files.map((f) => f.rel))]);
  for (const rel of rels) {
    if (used.has(rel)) continue;
    const abs = absOf(engine, rel);
    await fsp.rm(abs, { force: true }).catch(() => {});
    await pruneEmpty(path.dirname(abs), paths.modelsDir(engine));
  }
}

// 모델들이 실제로 차지하는 크기(같이 쓰는 파일은 한 번만 센다)
async function diskBytes() {
  const seen = new Map();
  for (const m of await readAll()) for (const f of m.files) seen.set(m.engine + ':' + f.rel, f.size || 0);
  return [...seen.values()].reduce((a, b) => a + b, 0);
}

module.exports = { list, get, add, remove, removeUnlisted, knownFile, absOf, diskBytes, safeId };

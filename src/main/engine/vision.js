// 그림을 읽는 추가 파일(mmproj). 모델 파일에는 글을 다루는 부분만 들어 있고, 그림을 읽는 부분은 같은 저장소에 따로 올라와 있다.
// 1GB 안팎이라 모델을 설치할 때 함께 받지 않고, 처음 그림을 붙일 때 물어보고 받는다.
//   info(name) → { state: 'ready' | 'available' | 'none', file, size, repo, why? }
//   pull(name, onProgress({ phase, completed, total, percent }), signal)
const fsp = require('fs/promises');
const path = require('path');
const paths = require('./paths');
const store = require('./store');
const hf = require('./hf');
const gguf = require('./gguf');
const { fetchFile } = require('./fetchfile');

const SPARE_BYTES = 1024 ** 3;
const KEEP_MS = 10 * 60 * 1000;
const seen = new Map(); // 모델 이름 → { at, found }

// 모델을 받은 저장소(직접 받은 것, 또는 이름에 저장소가 들어 있는 것)
function repoOf(m) {
  const p = hf.parseName(m.name);
  return (m.source && m.source.repo) || (p && p.repo) || '';
}

async function lookup(m) {
  const repo = repoOf(m);
  if (!repo) return null;
  const old = seen.get(m.name);
  if (old && Date.now() - old.at < KEEP_MS) return old.found;
  const found = await hf.resolveVision(repo, (m.source && m.source.file) || '');
  seen.set(m.name, { at: Date.now(), found });
  return found;
}

async function info(name) {
  const m = await store.get(name);
  if (m.visionFile) return { state: 'ready', file: (m.vision.source && m.vision.source.file) || '', size: m.vision.size, repo: (m.vision.source && m.vision.source.repo) || '' };
  if (!repoOf(m)) return { state: 'none', why: '이 모델을 어디서 받았는지 알 수 없어 그림을 읽는 파일을 찾지 못합니다. 모델 순위에서 "이미지" 표시가 있는 모델을 설치해 쓰세요.' };
  const f = await lookup(m);
  if (!f || !f.size) return { state: 'none', why: '이 모델은 그림을 볼 수 없습니다(저장소에 그림을 읽는 파일이 없습니다). 모델 순위에서 "이미지" 표시가 있는 모델을 쓰세요.' };
  return { state: 'available', file: f.file, size: f.size, repo: f.repo };
}

async function pull(name, onProgress = () => {}, signal) {
  const m = await store.get(name);
  if (m.visionFile) return true;
  const f = await lookup(m);
  if (!f) throw new Error('이 모델의 저장소에 그림을 읽는 파일이 없습니다.');
  const source = { repo: f.repo, file: f.file, revision: f.revision };
  const tell = (phase, completed, total) => onProgress({ phase, completed, total, percent: total ? (completed / total) * 100 : 0 });
  const same = await store.findVision(f.sha256);
  if (same) {
    await store.setVision(name, { srcPath: same, link: true, size: f.size, sha256: f.sha256, source });
    return true;
  }
  const dir = paths.ensure(paths.downloadsDir());
  try {
    const st = await fsp.statfs(dir);
    const free = Number(st.bavail) * Number(st.bsize);
    if (free < f.size + SPARE_BYTES) throw Object.assign(new Error(`디스크 공간이 부족합니다. 필요 ${(f.size / 1e9).toFixed(1)}GB + 여유 1GB, 남은 공간 ${(free / 1e9).toFixed(1)}GB.`), { full: true });
  } catch (e) {
    if (e.full) throw e;
  }
  const dest = path.join(dir, (f.sha256 || path.basename(f.file)).replace(/[^\w.-]/g, '_') + '.mmproj.gguf');
  tell('download', 0, f.size);
  await fetchFile({ url: f.url, dest, size: f.size, sha256: f.sha256, signal, onProgress: (p) => tell(p.phase, p.completed, f.size) });
  // 그림을 읽는 파일이 맞는가
  let kv = null;
  try {
    kv = (await gguf.readHeader(dest)).kv;
  } catch {}
  if (!kv || kv['general.architecture'] !== 'clip' || kv['clip.has_vision_encoder'] === false) {
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw new Error('받은 파일이 그림을 읽는 파일이 아닙니다.');
  }
  await store.setVision(name, { srcPath: dest, size: f.size, sha256: f.sha256, source });
  return true;
}

module.exports = { info, pull };

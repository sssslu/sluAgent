// 모델 설치(내장 엔진): Hugging Face 에서 GGUF 파일을 받아 저장소에 넣는다.
//   진행 알림: { phase: 'prepare' | 'download' | 'verify' | 'finalize', status, total, completed, percent }
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const paths = require('./paths');
const store = require('./store');
const hf = require('./hf');
const { fetchFile } = require('./fetchfile');

const SPARE_BYTES = 1024 ** 3; // 받고 나서도 이만큼은 남아야 한다

const gb = (n) => (n / 1e9).toFixed(1) + 'GB';

async function pull(name, onProgress = () => {}, signal) {
  if (await store.has(name)) return true;
  if (!hf.parseName(name)) {
    throw new Error('Hugging Face 모델(hf.co/소유자/저장소:양자화)만 설치할 수 있습니다: ' + name);
  }
  const tell = (phase, completed, total) => onProgress({ phase, status: phase, total, completed, percent: total ? (completed / total) * 100 : 0 });
  tell('prepare', 0, 0);
  const f = await hf.resolve(name);
  if (signal && signal.aborted) throw Object.assign(new Error('취소됨'), { name: 'AbortError' });
  const source = { kind: 'hf', repo: f.repo, file: f.file, revision: f.revision };

  // 같은 내용의 파일이 이미 있으면 받지 않고 연결만 한다(다른 이름으로 설치했거나, Ollama 저장소에 있는 경우)
  if (f.sha256) {
    const same = await store.findBySha(f.sha256);
    const blob = path.join(paths.ollamaModels(), 'blobs', 'sha256-' + f.sha256);
    const src = same ? same.file : fs.existsSync(blob) && fs.statSync(blob).size === f.size ? blob : null;
    if (src) {
      tell('finalize', f.size, f.size);
      await store.add({ name, srcPath: src, mode: 'hardlink', fallback: 'copy', sha256: f.sha256, source, onProgress: (p) => tell('download', p.completed, p.total) });
      return true;
    }
  }

  const dir = paths.ensure(paths.downloadsDir());
  const dest = path.join(dir, (f.sha256 || path.basename(f.file)).replace(/[^\w.-]/g, '_') + '.gguf');
  let have = 0;
  try {
    have = (await fsp.stat(dest + '.part')).size;
  } catch {}
  try {
    const st = await fsp.statfs(dir);
    const free = Number(st.bavail) * Number(st.bsize);
    if (free < f.size - have + SPARE_BYTES) throw new Error(`디스크 공간이 부족합니다. 필요 ${gb(f.size - have)} + 여유 1GB, 남은 공간 ${gb(free)}.`);
  } catch (e) {
    if (/디스크 공간/.test(e.message)) throw e;
  }

  await fetchFile({ url: f.url, dest, size: f.size, sha256: f.sha256, signal, onProgress: (p) => tell(p.phase, p.completed, f.size) });
  tell('finalize', f.size, f.size);
  try {
    // 저장소에 넣으면서 GGUF 머리말을 읽어 본다(모델 파일이 맞는지)
    await store.add({ name, srcPath: dest, mode: 'move', sha256: f.sha256, source });
  } catch (e) {
    await fsp.rm(dest, { force: true }).catch(() => {});
    throw new Error('받은 파일을 모델로 읽지 못했습니다: ' + e.message);
  }
  return true;
}

module.exports = { pull };

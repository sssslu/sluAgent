// 미디어 모델 설치: 필요한 파일들을 Hugging Face 에서 받아(이어받기 · sha256 확인) 모델 폴더에 놓고 기록을 남긴다.
//   plan: { id, kind, engine, family, name, quant, license, files: [{ repo, path, rel, slot? }], …기록에 그대로 넣을 것(recipe, slots, pkg 등) }
// 이미 있는 파일(다른 모델이 받아 둔 글 인코더 · VAE)은 다시 받지 않는다.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const hf = require('../engine/hf');
const { fetchFile, sha256File, renameRetry } = require('../engine/fetchfile');
const paths = require('./paths');
const store = require('./store');
const catalog = require('./catalog');

const SPARE_BYTES = 1024 ** 3;
const gb = (n) => (n / 1024 ** 3).toFixed(1) + 'GB';
const dirOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const fileLocks = new Map(); // 받는 중인 파일(엔진:rel) -> Promise. 두 설치가 같은 파일을 동시에 받지 않게 한다

const abortError = () => Object.assign(new Error('중지됨'), { name: 'AbortError' });

// 이미지 · 영상 모델 파일이 놓일 곳: <분류>/<소유자>__<저장소>/<파일 이름>
const sdRel = (category, repo, file) => `${category}/${repo.replace('/', '__')}/${file.slice(file.lastIndexOf('/') + 1)}`;

// 목록 항목 + 양자화 → 설치 계획(이미지 · 영상)
function sdPlan(item, quant) {
  const q = String(quant || '').toUpperCase();
  const files = catalog.plan(item, q).map((f) => ({ ...f, rel: sdRel(f.category, f.repo, f.path) }));
  const slots = {};
  for (const f of files) slots[f.slot] = f.rel;
  return { id: `sd/${item.id}/${q}`, kind: item.kind, engine: 'sd', family: item.id, name: item.name, quant: q, license: item.license || '', recipe: item.recipe, slots, files };
}

async function resolveFile(look, f) {
  const r = await look.repo(f.repo);
  if (r.gated) throw new Error(`Hugging Face 에 로그인해 약관에 동의해야 받을 수 있는 저장소입니다: ${f.repo}`);
  const hit = (await look.dir(f.repo, dirOf(f.path))).find((g) => g.path === f.path);
  if (!hit || !hit.size) throw new Error(`파일을 찾을 수 없습니다: ${f.repo}/${f.path}`);
  const url = `${hf.base()}/${f.repo}/resolve/${r.revision}/${f.path.split('/').map(encodeURIComponent).join('/')}`;
  return { ...f, size: hit.size, sha256: hit.sha256, revision: r.revision, url };
}

// 그 자리에 온전한 파일이 이미 있는가
async function present(engine, f, signal) {
  const abs = store.absOf(engine, f.rel);
  let st;
  try {
    st = await fsp.stat(abs);
  } catch {
    return false;
  }
  if (st.size !== f.size) return false;
  if (!f.sha256 || (await store.knownFile(engine, f.rel, f.sha256))) return true;
  return (await sha256File(abs, null, signal)) === f.sha256;
}

// onProgress({ id, phase: 'prepare'|'download'|'verify'|'finalize', file, index, count, completed, total, percent })
async function run(plan, onProgress, signal) {
  const tell = (p) => onProgress && onProgress({ id: plan.id, ...p });
  tell({ phase: 'prepare', file: '', index: 0, count: plan.files.length, completed: 0, total: 0, percent: 0 });
  const look = catalog.lookup();
  const files = [];
  for (const f of plan.files) {
    if (signal && signal.aborted) throw abortError();
    files.push(await resolveFile(look, f));
  }
  const total = files.reduce((n, f) => n + f.size, 0);
  const root = paths.ensure(paths.modelsDir(plan.engine));
  const dl = paths.ensure(paths.downloadsDir());

  // 무엇을 받아야 하는지 먼저 가려서 디스크 공간을 본다
  const missing = [];
  for (const f of files) {
    if (signal && signal.aborted) throw abortError();
    if (!(await present(plan.engine, f, signal))) missing.push(f);
  }
  const need = missing.reduce((n, f) => n + f.size, 0);
  if (need) {
    try {
      const st = await fsp.statfs(root);
      const free = Number(st.bavail) * Number(st.bsize);
      let have = 0; // 이어받을 수 있는 만큼은 이미 디스크에 있다
      for (const f of missing) {
        try {
          have += (await fsp.stat(tmpOf(dl, plan.engine, f) + '.part')).size;
        } catch {}
      }
      if (free < need - have + SPARE_BYTES) throw new Error(`디스크 공간이 부족합니다. 필요 ${gb(need - have)} + 여유 1GB, 남은 공간 ${gb(free)}.`);
    } catch (e) {
      if (/디스크 공간/.test(e.message)) throw e;
    }
  }

  let done = total - need; // 이미 있는 파일은 끝난 것으로 센다
  let index = 0;
  for (const f of missing) {
    index++;
    const key = plan.engine + ':' + f.rel;
    // 다른 설치가 같은 파일을 받는 중이면 끝나기를 기다렸다가 다시 본다
    while (fileLocks.has(key)) {
      tell({ phase: 'download', file: f.path, index, count: missing.length, completed: done, total, percent: total ? (done / total) * 100 : 0, waiting: true });
      await Promise.race([fileLocks.get(key).catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
      if (signal && signal.aborted) throw abortError();
    }
    if (await present(plan.engine, f, signal)) {
      done += f.size;
      continue;
    }
    const job = (async () => {
      const tmp = tmpOf(dl, plan.engine, f);
      await fetchFile({
        url: f.url,
        dest: tmp,
        size: f.size,
        sha256: f.sha256,
        signal,
        onProgress: (p) => tell({ phase: p.phase, file: f.path, index, count: missing.length, completed: done + (p.phase === 'download' ? p.completed : f.size), total, percent: total ? ((done + (p.phase === 'download' ? p.completed : f.size)) / total) * 100 : 0 }),
      });
      const abs = store.absOf(plan.engine, f.rel);
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.rm(abs, { force: true });
      await renameRetry(tmp, abs);
    })();
    fileLocks.set(key, job);
    try {
      await job;
    } finally {
      fileLocks.delete(key);
    }
    done += f.size;
  }
  tell({ phase: 'finalize', file: '', index: missing.length, count: missing.length, completed: total, total, percent: 100 });
  const { files: _drop, ...rest } = plan;
  return store.add({ ...rest, files: files.map((f) => ({ rel: f.rel, size: f.size, sha256: f.sha256, repo: f.repo, path: f.path, revision: f.revision })) });
}

// 받는 중인 파일의 임시 이름(같은 파일은 어느 모델을 설치하든 같은 이름이어야 이어받는다)
function tmpOf(dl, engine, f) {
  return path.join(dl, `${engine}-${f.rel.replace(/[^\w.-]+/g, '_')}`.slice(0, 180));
}

module.exports = { run, sdPlan, sdRel };

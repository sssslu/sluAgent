// 미디어 모델 설치: 필요한 파일들을 Hugging Face 에서 받아(이어받기 · sha256 확인) 모델 폴더에 놓고 기록을 남긴다.
//   plan: { id, kind, engine, family, name, quant, license, files: [{ repo, path, rel, slot? }], …기록에 그대로 넣을 것(recipe, slots, pkg 등) }
// 이미 있는 파일(다른 모델이 받아 둔 글 인코더 · VAE)은 다시 받지 않는다.
// 받다가 취소하면 받던 조각과, 이 모델만 쓰려고 이미 다 받아 둔 파일까지 지운다.
// 다른 프로그램의 폴더에서 찾아 둔 파일(adopt.js — files[].src)은 받지 않고, 같은 파일인지 확인해서 가져온다.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const hf = require('../engine/hf');
const { abortError, cancelled } = require('../abort');
const { fetchFile, dropPartial, sha256File, copyFile, canLink, renameRetry, checkSpace } = require('../engine/fetchfile');
const paths = require('./paths');
const store = require('./store');
const catalog = require('./catalog');

const claims = new Set(); // 도는 설치마다 아직 받지 않은 파일들 [[엔진:rel, { dest, size }]]. 여러 설치가 함께 돌 때 디스크를 모두 합쳐서 본다(같이 쓰는 파일은 한 번만 센다)
const placing = new Set(); // 다 받아서 제자리로 옮기는 중인 파일(엔진:rel). 이미 디스크에 있으니 받을 것으로 세지 않는다(백신이 잡고 있으면 옮기는 데 몇 초씩 걸린다)
let checking = Promise.resolve();
const fileLocks = new Map(); // 받는 중인 파일(엔진:rel) -> Promise. 두 설치가 같은 파일을 동시에 받지 않게 한다

// 이미지 · 영상 모델 파일이 놓일 곳: <분류>/<소유자>__<저장소>/<파일 이름>
const sdRel = (category, repo, file) => `${category}/${repo.replace('/', '__')}/${file.slice(file.lastIndexOf('/') + 1)}`;

// 목록 항목 + 양자화 → 설치 계획(이미지 · 영상)
//   local: { files: Map(rel → 이 PC 에 있는 파일), old: 저장소가 바뀌기 전의 생성 모델 파일 }
function sdPlan(item, quant, local) {
  const q = String(quant || '').toUpperCase();
  const files = catalog.plan(item, q, local && local.old).map((f) => ({ ...f, rel: sdRel(f.category, f.repo, f.path) }));
  if (local) for (const f of files) if (local.files.has(f.rel)) f.src = local.files.get(f.rel);
  const slots = {};
  for (const f of files) slots[f.slot] = f.rel;
  return { id: `sd/${item.id}/${q}`, kind: item.kind, engine: 'sd', family: item.id, name: item.name, quant: q, license: item.license || '', recipe: item.recipe, slots, files };
}

async function resolveFile(look, f) {
  const r = await look.repo(f.repo);
  if (r.gated) throw new Error(`Hugging Face 에 로그인해 약관에 동의해야 받을 수 있는 저장소입니다: ${f.repo}`);
  const hit = (await look.dir(f.repo, catalog.dirOf(f.path))).find((g) => g.path === f.path);
  if (!hit || !hit.size) throw new Error(`파일을 찾을 수 없습니다: ${f.repo}/${f.path}`);
  return { ...f, size: hit.size, sha256: hit.sha256, revision: r.revision, url: hf.fileUrl(f.repo, r.revision, f.path) };
}

// 이 PC 에 있는 파일(f.src)을 가져온다: 같은 파일인지 확인한 뒤 하드링크로 잇거나 복사한다. tell(단계, 0~1)
async function bring(f, dest, tell, signal) {
  const link = canLink(f.src, path.dirname(dest));
  const got = await sha256File(f.src, (n) => tell('check', (n / f.size) * (link ? 1 : 0.5)), signal);
  if (got !== f.sha256) throw new Error(`가진 파일이 이 모델의 것과 다릅니다: ${path.basename(f.src)}. 목록에서 [설치]를 눌러 새로 받으세요.`);
  await fsp.rm(dest, { force: true });
  if (link && (await fsp.link(f.src, dest).then(() => true, () => false))) return;
  const half = dest + COPYING;
  try {
    await copyFile(f.src, half, { signal, onProgress: (n) => tell('copy', 0.5 + (n / f.size) * 0.5) });
    await renameRetry(half, dest);
  } catch (e) {
    await fsp.rm(half, { force: true }).catch(() => {});
    throw e;
  }
}
const COPYING = '.copying';

// 복사하다가 앱이 꺼지면 남는 파일을 치운다(앱 시작 때 한 번). 복사는 이어서 하지 않고 처음부터 다시 한다
async function cleanupStale() {
  for (const n of await fsp.readdir(paths.downloadsDir()).catch(() => [])) if (n.endsWith(COPYING)) await fsp.rm(path.join(paths.downloadsDir(), n), { force: true }).catch(() => {});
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

// onProgress({ id, phase: 'prepare'|'download'|'offline'|'verify'|'check'|'copy'|'finalize', file, index, count, completed, total, percent })
// wanted(): 지금 받는 중인 다른 모델들이 쓸 파일(rel) — 취소해도 남긴다
async function run(plan, onProgress, signal, wanted = () => []) {
  try {
    return await install(plan, onProgress, signal, wanted);
  } catch (e) {
    if (cancelled(signal)) await dropLeftover(plan, wanted());
    throw e;
  }
}

// 이 모델을 받다 만 것을 지운다. keep: 지금 받는 중인 다른 모델들이 쓸 파일
async function dropLeftover(plan, keep) {
  for (const f of plan.files) if (!keep.includes(f.rel)) await dropPartial(tmpOf(paths.downloadsDir(), plan.engine, f));
  await store.removeUnlisted(plan.engine, plan.files.map((f) => f.rel), keep);
}
// 그 크기(실패한 설치가 남긴 것)
async function leftover(plan, keep) {
  const parts = plan.files.filter((f) => !keep.includes(f.rel)).map((f) => tmpOf(paths.downloadsDir(), plan.engine, f) + '.part');
  return (await Promise.all(parts.map((f) => fsp.stat(f).then((s) => s.size, () => 0)))).reduce((a, b) => a + b, 0);
}

async function install(plan, onProgress, signal, wanted) {
  const tell = (p) => onProgress && onProgress({ id: plan.id, ...p });
  tell({ phase: 'prepare', file: '', index: 0, count: plan.files.length, completed: 0, total: 0, percent: 0 });
  const look = catalog.lookup(signal);
  const files = [];
  for (const f of plan.files) {
    if (signal && signal.aborted) throw abortError();
    files.push(f.src && fs.existsSync(f.src) ? f : await resolveFile(look, { ...f, src: undefined })); // 가져오려던 파일이 그사이 없어졌으면 받는다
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
  const mine = missing.filter((f) => (!f.src || !canLink(f.src, root)) && !placing.has(plan.engine + ':' + f.rel)).map((f) => [plan.engine + ':' + f.rel, { dest: tmpOf(dl, plan.engine, f), size: f.size }]);
  if (mine.length) {
    // 재고 적어 두는 것까지를 한 설치씩 한다: 거의 동시에 시작한 둘이 같은 빈자리를 보고 둘 다 시작하지 않게
    const turn = checking.then(async () => {
      await checkSpace(root, [...new Map([...claims, mine].flat()).values()], undefined, claims.size ? '(받는 중인 것 포함)' : '');
      claims.add(mine);
    });
    checking = turn.catch(() => {});
    await turn;
  }

  let done = total - need; // 이미 있는 파일은 끝난 것으로 센다
  let index = 0;
  try {
    for (const f of missing) {
      index++;
      const key = plan.engine + ':' + f.rel;
      // 다른 설치가 같은 파일을 받는 중이면 끝나기를 기다렸다가 다시 본다
      while (fileLocks.has(key)) {
        tell({ phase: 'download', file: f.path, index, count: missing.length, completed: done, total, percent: total ? (done / total) * 100 : 0, waiting: true });
        await Promise.race([fileLocks.get(key).catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
        if (signal && signal.aborted) throw abortError();
      }
      // got: 이 파일 가운데 끝난 바이트
      const at = (phase, got) => tell({ phase, file: f.path, index, count: missing.length, completed: done + got, total, percent: total ? ((done + got) / total) * 100 : 0 });
      // 이제 디스크에 있다: 어느 설치의 몫에서도 뺀다
      const landed = () => {
        placing.add(key);
        for (const c of claims) c.splice(0, c.length, ...c.filter(([k]) => k !== key));
      };
      const job = (async () => {
        if (await present(plan.engine, f, signal)) return landed();
        const tmp = tmpOf(dl, plan.engine, f);
        if (f.src) await bring(f, tmp, (phase, part) => at(phase, Math.round(f.size * part)), signal);
        else await fetchFile({ url: f.url, dest: tmp, size: f.size, sha256: f.sha256, signal, keep: () => wanted().includes(f.rel), onProgress: (p) => at(p.phase, p.phase === 'verify' ? f.size : p.completed) });
        landed();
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
        placing.delete(key);
      }
      done += f.size;
    }
  } finally {
    claims.delete(mine);
  }
  tell({ phase: 'finalize', file: '', index: missing.length, count: missing.length, completed: total, total, percent: 100 });
  const { files: _drop, ...rest } = plan;
  return store.add({ ...rest, files: files.map((f) => ({ rel: f.rel, size: f.size, sha256: f.sha256, repo: f.repo, path: f.path, revision: f.revision || '' })) });
}

// 받는 중인 파일의 임시 이름(같은 파일은 어느 모델을 설치하든 같은 이름이어야 이어받는다)
function tmpOf(dl, engine, f) {
  return path.join(dl, `${engine}-${f.rel.replace(/[^\w.-]+/g, '_')}`.slice(0, 180));
}

module.exports = { run, leftover, dropLeftover, sdPlan, cleanupStale };

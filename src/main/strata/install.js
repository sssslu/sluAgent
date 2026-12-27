// Strata 모델 설치: 이 PC 에서 되는지 보고 → 엔진 꾸러미(처음 한 번) → 모델 파일들 → 기록.
// 되지 않는 PC 는 수십 GB 를 받기 전에 알려 주고, 엔진이 실제로 뜨는 것을 본 뒤에 모델을 받는다.
//   진행 알림: { phase: 'prepare' | 'download' | 'offline' | 'verify' | 'extract' | 'check' | 'finalize', total, completed, percent }
const fsp = require('fs/promises');
const path = require('path');
const paths = require('./paths');
const catalog = require('./catalog');
const runtime = require('./runtime');
const store = require('./store');
const { fetchFile, checkSpace, dropPartial, oneAtATime } = require('../engine/fetchfile');
const { cancelled } = require('../abort');

const running = new Map(); // 받는 중인 것 → { rels: 필요한 파일들, also: 있으면 남겨 둘 파일들, left: 더 받을 바이트 }
const wantedBy = (me) => new Set([...running.values()].filter((r) => r !== me).flatMap((r) => r.rels));
const inUse = () => [...running.values()].flatMap((r) => [...r.rels, ...(r.also || [])]); // 치울 때 건드리면 안 되는 파일들
// 지우는 일과, 무엇을 더 받아야 하는지 세는 일은 한 번에 하나만. 세는 사이에 지우면 다 받았는데 토크나이저가 없는 모델이 된다
const alone = (fn, signal) => oneAtATime('strata:files', signal, fn);

// 파일들을 차례로 받는다. 여럿이 같이 쓰는 파일은 한 곳만 받고, 받던 쪽을 취소하면 기다리던 쪽이 이어받는다
async function fetchAll(files, me, tell, signal) {
  let done = 0;
  for (const { rel, size, f } of files) {
    const dest = store.absOf(rel);
    await oneAtATime('strata:' + rel, signal, async () => {
      if ((await store.sizeOf(rel)) === size) return; // 다 받아 확인한 파일만 이 이름을 갖는다
      paths.ensure(path.dirname(dest));
      await fetchFile({ url: catalog.urlOf(f), dest, size, sha256: f.sha256, signal, keep: () => wantedBy(me).has(rel), onProgress: (p) => tell(p.phase, done + p.completed) });
    });
    done += size;
    tell('download', done);
  }
}

//   packs: 더 받을 꾸러미들, files: 더 받을 파일들. 다른 Strata 설치가 앞으로 받을 몫까지 합쳐서 디스크를 본다
async function room(packs, files) {
  const others = [...running.values()].reduce((n, r) => n + r.left, 0);
  await checkSpace(
    paths.ensure(paths.root()),
    [
      ...packs.flatMap(({ part, dir }) => [
        { dest: path.join(paths.downloadsDir(), part.name), size: part.size },
        { dest: dir + '.files', size: part.unpacked },
      ]),
      ...files.map(({ rel, size }) => ({ dest: store.absOf(rel), size })),
      { dest: path.join(paths.root(), '.others'), size: others },
    ],
    undefined,
    others ? '(받는 중인 것 포함)' : ''
  );
}

async function pull(name, onProgress = () => {}, signal) {
  const spec = catalog.find(name);
  if (!spec) throw new Error('목록에 없는 모델입니다: ' + name);
  if (await store.has(name)) return true;
  onProgress({ phase: 'prepare', status: 'prepare', total: 0, completed: 0, percent: 0 });
  const { engine } = spec.model;
  const pc = await runtime.probe(engine);
  if (!pc.ok) throw new Error(pc.why);
  const all = store.filesOf(spec);
  const eyes = store.visionOf(spec.model);
  const me = { rels: all.map((x) => x.rel), also: eyes ? [eyes.rel] : [], left: 0 };
  let files;
  let packBytes = 0;
  let total = 0;
  const tell = (phase, completed) => {
    me.left = Math.min(me.left, total - completed); // 다 받아 확인하는 동안에는 처음부터 다시 센다: 다시 받을 것으로 세지 않는다
    onProgress({ phase, status: phase, total, completed, percent: total ? (completed / total) * 100 : 100 });
  };
  try {
    await alone(async () => {
      const packs = runtime.missing(engine, pc.pack);
      const sizes = await Promise.all(all.map((x) => store.sizeOf(x.rel)));
      files = all.filter((x, i) => sizes[i] !== x.size);
      await room(packs, files);
      packBytes = packs.reduce((n, x) => n + x.part.size, 0);
      total = me.left = packBytes + files.reduce((n, x) => n + x.size, 0);
      running.set(name, me);
    }, signal);
    await runtime.ensure(engine, pc.pack, { tell, signal });
    await fetchAll(files, me, (phase, n) => tell(phase, packBytes + n), signal);
    tell('finalize', total);
    await store.add(spec, name);
    return true;
  } catch (e) {
    // 취소했거나 이 PC 에서는 영영 안 되는 것이면 이번에 받은 것을 지운다(다른 모델이나 다른 설치가 쓰는 것은 남긴다)
    if (cancelled(signal) || e.forGood) {
      running.delete(name);
      await dropLeft(spec);
    }
    throw e;
  } finally {
    running.delete(name);
  }
}

// 이 모델을 받다 만 조각들(지금 받는 중인 다른 설치가 쓰는 것은 뺀다) → [{ dest, size }]
async function partials(spec) {
  const busy = inUse();
  const list = store.filesOf(spec).filter((x) => !busy.includes(x.rel)).map((x) => store.absOf(x.rel));
  const sizes = await Promise.all(list.map((dest) => fsp.stat(dest + '.part').then((s) => s.size, () => 0)));
  return list.map((dest, i) => ({ dest, size: sizes[i] })).filter((x) => x.size > 0);
}
const leftover = async (name) => (await partials(catalog.find(name))).reduce((n, x) => n + x.size, 0);
async function dropLeft(spec) {
  for (const { dest } of await partials(spec)) await dropPartial(dest);
  await alone(tidy);
}

// 아무 모델도 쓰지 않는 파일을 치우고, 모델이 하나도 남지 않았으면 엔진까지 지운다
async function tidy() {
  const busy = inUse(); // 기록보다 먼저 본다: 그 사이에 설치가 끝난 모델도 둘 중 하나에는 들어 있다
  const left = await store.readAll({ sure: true }).catch(() => null);
  if (!left) return; // 기록을 읽지 못했다: 다음에 치운다
  await store.tidy(left, busy);
  if (!left.length && !busy.length) await runtime.remove();
}

const remove = (name) =>
  alone(async () => {
    await store.remove(name, inUse());
    await tidy();
    return true;
  });

// ---------- 그림을 읽는 파일 ----------
async function visionInfo(name) {
  const m = await store.get(name);
  const v = store.visionOf(m.model);
  if (!v) return { state: 'none', why: '이 모델은 그림을 볼 수 없습니다.' };
  return { state: m.visionFile ? 'ready' : 'available', file: v.f.path, size: v.size, repo: v.f.repo };
}

async function visionPull(name, onProgress = () => {}, signal) {
  const m = await store.get(name);
  const v = store.visionOf(m.model);
  if (!v) throw new Error('이 모델은 그림을 볼 수 없습니다.');
  if (m.visionFile) return true;
  await room([], [v]);
  const me = { rels: [v.rel], left: v.size };
  const key = name + ' vision';
  running.set(key, me);
  try {
    await fetchAll([v], me, (phase, completed) => onProgress({ phase, completed, total: v.size, percent: (completed / v.size) * 100 }), signal);
    return true; // 취소하면 받던 조각은 fetchFile 이 지운다(다른 대화가 같은 파일을 기다리고 있으면 남긴다)
  } finally {
    running.delete(key);
  }
}

module.exports = { pull, remove, leftover, dropLeftover: (name) => dropLeft(catalog.find(name)), visionInfo, visionPull };

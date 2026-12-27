// 이 PC 에 이미 있는 모델 파일 가져오기: 다른 프로그램(ChromaMotion · ComfyUI 등)의 폴더에서, 이 앱의 목록에 있는 것과 똑같은 파일을 찾는다.
//   크기와 이름이 같으면 그 파일로 보고, 이름이 다르면 내용(sha256)까지 견준다. 가져올 때(install.js) 모두 한 번 더 확인한다.
//   같은 드라이브면 하드링크로 이어 디스크를 더 쓰지 않는다. 원래 폴더의 파일은 읽기만 하고, 어느 쪽에서 지워도 다른 쪽은 그대로다.
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const paths = require('./paths');
const store = require('./store');
const catalog = require('./catalog');
const loras = require('./loras');
const install = require('./install');
const { canLink, sha256File } = require('../engine/fetchfile');

const EXT = /\.(gguf|safetensors|sft)$/i;
const SKIP = new Set(['site-packages', 'node_modules', '__pycache__', '.git', '.venv', 'venv', '$recycle.bin', 'system volume information', 'windows']); // 모델이 들어 있을 리 없고 파일만 많은 폴더
const MAX_DEPTH = 10;
const MAX_FOLDERS = 20000;
const baseOf = (p) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1).toLowerCase();

let found = new Map(); // 마지막으로 찾은 것들: key -> 항목

// 있을 만한 곳(있는 것만)
async function places() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const list = [
    { name: 'ChromaMotion', dir: path.join(local, 'Programs', 'ChromaMotion') },
    { name: 'ComfyUI', dir: path.join(os.homedir(), 'Documents', 'ComfyUI') },
  ];
  const out = [];
  for (const p of list) if ((await fsp.stat(p.dir).catch(() => null))?.isDirectory()) out.push(p);
  return out;
}

// 폴더 안의 모델 파일들 → [{ file, name, size }]. 바로가기 · 연결된 폴더는 따라가지 않고, 이 앱의 폴더는 뺀다
async function walk(root) {
  const own = path.resolve(paths.root()).toLowerCase();
  const out = [];
  const todo = [[root, 0]];
  for (let n = 0; todo.length && n < MAX_FOLDERS; n++) {
    const [dir, depth] = todo.pop();
    if (dir.toLowerCase() === own) continue;
    for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIP.has(e.name.toLowerCase())) todo.push([abs, depth + 1]);
      } else if (e.isFile() && EXT.test(e.name)) {
        const st = await fsp.stat(abs).catch(() => null);
        if (st && st.size) out.push({ file: abs, name: e.name.toLowerCase(), size: st.size });
      }
    }
  }
  return out;
}

// 폴더에서 가져올 수 있는 것을 찾는다 → { dir, files: 모델 파일 수, items: [항목] }
//   항목: { key, kind: 'image'|'video'|'lora', name, quant, installed, take: 가져올 바이트, download: 그래도 받아야 할 바이트, copy: 복사해야 하는가, parts: [{ name, size, state: 'found'|'have'|'missing' }] }
async function scan(dir) {
  const root = path.resolve(dir);
  if (!(await fsp.stat(root).catch(() => null))?.isDirectory()) throw new Error('폴더를 찾을 수 없습니다.');
  const files = await walk(root);
  const bySize = new Map();
  for (const f of files) bySize.set(f.size, [...(bySize.get(f.size) || []), f]);
  // want: { size, path, sha256 } → 같은 파일 또는 null. 크기가 같은 다른 모델(양자화만 다른 것 · 고쳐 만든 것)과 헷갈리지 않게, 이름이 다르면 내용을 견준다
  const find = async (want) => {
    const hits = bySize.get(want.size) || [];
    const named = hits.find((f) => f.name === baseOf(want.path));
    if (named) return named;
    for (const f of hits) {
      f.sha256 = f.sha256 || (await sha256File(f.file).catch(() => 'x'));
      if (f.sha256 === want.sha256) return f;
    }
    return null;
  };
  const mine = await store.list();
  const haveRel = new Set(mine.filter((m) => m.engine === 'sd' && !m.broken).flatMap((m) => m.files.map((f) => f.rel + '|' + f.size)));
  found = new Map();
  for (const it of catalog.cached().items) {
    const fam = catalog.family(it.id);
    // 저장소가 파일을 새로 올리기 전의 것도 같은 모델이다(olds)
    const list = [...it.variants.map((v) => ({ v })), ...((fam && fam.olds) || []).map((v) => ({ v, old: v }))];
    for (const { v, old } of list) {
      const id = `sd/${it.id}/${v.quant}`;
      const key = 'model|' + id;
      if (found.has(key) || !(await find(v))) continue;
      const plan = install.sdPlan(it, v.quant, { old, files: new Map() });
      const parts = [];
      const local = new Map();
      for (const f of plan.files) {
        const hit = await find(f);
        const state = haveRel.has(f.rel + '|' + f.size) ? 'have' : hit ? 'found' : 'missing';
        if (state === 'found') local.set(f.rel, hit.file);
        else if (state === 'have') local.set(f.rel, store.absOf('sd', f.rel)); // 이미 있는 것도 인터넷에 묻지 않는다
        parts.push({ name: baseOf(f.path), size: f.size, state });
      }
      const sum = (s) => parts.filter((p) => p.state === s).reduce((n, p) => n + p.size, 0);
      const m = mine.find((x) => x.id === id);
      found.set(key, { key, kind: it.kind, item: it.id, name: it.name, quant: v.quant, installed: !!m && !m.broken, take: sum('found'), download: sum('missing'), copy: [...local.values()].some((f) => !canLink(f, paths.root())), parts, local: { old, files: local } });
    }
    const fast = fam && fam.fast;
    const hit = fast && (await find(fast));
    if (hit) found.set('lora|' + it.id, { key: 'lora|' + it.id, kind: 'lora', name: `${it.name} 빠른 미리보기 파일`, quant: `${fast.steps}단계`, installed: !!loras.fastFile(fast), take: fast.size, download: 0, copy: !canLink(hit.file, paths.root()), parts: [], file: hit.file, sha256: fast.sha256, saveAs: fast.path });
  }
  return { dir: root, files: files.length, items: [...found.values()].map(({ local, file, sha256, saveAs, item, ...shown }) => shown) };
}

const get = (key) => found.get(String(key)) || null;

module.exports = { places, scan, get };

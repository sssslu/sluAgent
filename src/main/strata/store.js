// 설치한 Strata 모델의 기록. 모델 하나 = list\<이름>.json 하나: { name, model, quant, files: [{ rel, size }], addedAt }
// 토크나이저와 그림을 읽는 파일은 같은 계열의 모델(다른 양자화 · 개조판)이 함께 쓴다. 지울 때는 남은 모델이 쓰지 않는 것만 지운다.
// 돌려주는 모양은 engine/store.js 와 같다(부르는 쪽이 두 엔진을 가리지 않는다).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const paths = require('./paths');
const catalog = require('./catalog');
const { idOf } = require('../engine/store');
const { writeFileAtomic, readSteady } = require('../atomic');
const { sweep } = require('../engine/fetchfile');

const relOf = (model, f) => `${model.family}/${f.save || f.path}`;
const absOf = (rel) => path.join(paths.modelsDir(), ...rel.split('/'));
const recordOf = (name) => path.join(paths.listDir(), idOf(name) + '.json');
const sizeOf = (rel) => fsp.stat(absOf(rel)).then((s) => s.size, () => -1);
// 그 모델에 필요한 파일들: { rel, size, f }
const filesOf = ({ model, build }) => [...model.kit, build.file].map((f) => ({ rel: relOf(model, f), size: f.size, f }));
const visionOf = (model) => (model.vision ? { rel: relOf(model, model.vision), size: model.vision.size, f: model.vision } : null);

//   sure: 하나라도 읽지 못하면 오류를 낸다(파일을 지울지 정할 때 — 읽지 못한 기록을 없는 것으로 치면 그 모델이 쓰는 파일까지 지운다)
async function readAll({ sure = false } = {}) {
  const out = [];
  let names = [];
  try {
    names = await fsp.readdir(paths.listDir());
  } catch (e) {
    if (sure && e.code !== 'ENOENT') throw e;
  }
  for (const n of names.filter((n) => n.endsWith('.json'))) {
    try {
      const m = JSON.parse(await readSteady(path.join(paths.listDir(), n)));
      const spec = m && catalog.find(m.name);
      if (spec && Array.isArray(m.files)) out.push({ ...m, ...spec });
      // 목록에서 빠진 모델(앱을 업데이트한 뒤): 보여 주지는 못해도, 그 파일을 쓰지 않는 것으로 보고 지우면 안 된다
      else if (sure && m && Array.isArray(m.files) && m.files.length) out.push({ ...m, model: { family: m.files[0].rel.split('/')[0] }, build: null });
    } catch (e) {
      if (sure && e.code && e.code !== 'ENOENT') throw new Error(`모델의 기록을 읽지 못해 지우지 않았습니다. 잠시 뒤에 다시 해 주세요. (${e.code})`);
    }
  }
  return out;
}

const mainRel = (m) => relOf(m.model, m.build.file);

async function list() {
  return Promise.all(
    (await readAll()).map(async (m) => ({
      name: m.name,
      size: m.files.reduce((n, f) => n + f.size, 0),
      digest: m.build.file.sha256,
      modifiedAt: new Date(m.addedAt || 0).toISOString(),
      family: m.model.engine,
      parameterSize: m.model.paramsB + 'B',
      quantization: m.build.quant,
      format: 'strata',
      missing: (await sizeOf(mainRel(m))) !== m.build.file.size,
    }))
  );
}

const has = async (name) => fs.existsSync(recordOf(name)) && (await readAll()).some((m) => m.name === name);

async function get(name) {
  const m = (await readAll()).find((x) => x.name === name);
  if (!m) throw new Error('설치되지 않은 모델입니다: ' + name);
  const v = visionOf(m.model);
  const seen = !!v && (await sizeOf(v.rel)) === v.size;
  return {
    name,
    engine: 'strata',
    model: m.model,
    build: m.build,
    file: absOf(mainRel(m)),
    size: m.build.file.size,
    visionFile: seen ? absOf(v.rel) : null,
    meta: { arch: m.model.engine, contextLength: m.model.ctx, capabilities: m.model.capabilities, thinkingToggle: m.model.thinkingToggle },
  };
}

async function show(name) {
  const m = await get(name);
  return {
    capabilities: [...m.model.capabilities, ...(m.visionFile ? ['vision'] : [])],
    thinkingToggle: m.model.thinkingToggle,
    contextLength: m.model.ctx,
    family: m.model.engine,
    parameterSize: m.model.paramsB + 'B',
    quantization: m.build.quant,
  };
}

async function add(spec, name) {
  paths.ensure(paths.listDir());
  await writeFileAtomic(recordOf(name), JSON.stringify({ name, model: spec.model.id, quant: spec.build.quant, files: filesOf(spec).map(({ rel, size }) => ({ rel, size })), addedAt: Date.now() }, null, 2));
}

// 기록을 지우고, 남은 모델도 받는 중인 설치도(wanted) 쓰지 않는 파일을 지운다 → 남은 모델 수
async function remove(name, wanted = []) {
  const all = await readAll({ sure: true });
  if (!all.some((m) => m.name === name)) throw new Error('설치되지 않은 모델입니다: ' + name);
  const left = all.filter((m) => m.name !== name);
  // 큰 파일부터 지운다. 기록부터 지우면, 다른 프로그램이 파일을 잡고 있을 때 수십 GB 가 남아도 앱에서 지울 길이 없어진다
  const own = mainRel(all.find((m) => m.name === name));
  if (![...wanted, ...left.flatMap((m) => m.files.map((f) => f.rel))].includes(own)) {
    await sweep([absOf(own)]);
    if (fs.existsSync(absOf(own))) throw new Error(`파일을 지우지 못했습니다: ${path.basename(absOf(own))}. 다른 프로그램이 쓰는 중일 수 있습니다. 닫은 뒤에 다시 제거하세요.`);
  }
  await fsp.rm(recordOf(name), { force: true });
  await tidy(left, wanted);
  return left.length;
}

// 모델 폴더에서 left 의 모델들과 wanted(파일들의 rel)가 쓰지 않는 것을 지운다. 받다 만 조각은 앱을 끄느라 멈춘 것일 수 있어 그대로 둔다.
// tokenizer-serve 는 서버가 만드는 것이라 같은 계열의 모델이 하나라도 남아 있으면 둔다(지금 올라가 있을 수도 있다)
async function tidy(left, wanted = []) {
  const used = new Set([...wanted, ...left.flatMap((m) => [...m.files.map((f) => f.rel), ...(visionOf(m.model) ? [visionOf(m.model).rel] : [])])]);
  for (const family of new Set(catalog.models.map((m) => m.family))) {
    const root = path.join(paths.modelsDir(), family);
    const made = left.some((m) => m.model.family === family) ? `${family}/tokenizer-serve/` : null;
    const names = await fsp.readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
    for (const e of names) {
      const file = path.join(e.parentPath, e.name);
      const rel = `${family}/${path.relative(root, file).split(path.sep).join('/')}`;
      if (e.isFile() && !used.has(rel) && !/\.part(\.json)?$/.test(rel) && !(made && rel.startsWith(made))) await sweep([file]);
    }
    if (![...used].some((rel) => rel.startsWith(family + '/')) && !(await fsp.readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])).some((e) => e.isFile())) await sweep([root]);
  }
}

module.exports = { list, has, get, show, add, remove, readAll, tidy, filesOf, visionOf, absOf, sizeOf };

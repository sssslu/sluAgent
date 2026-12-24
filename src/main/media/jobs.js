// 만들기 작업: 한 번에 하나. 요청을 다듬고(크기 · 단계 · 시드), GPU 를 넘겨받아 엔진에 맡기고, 결과를 저장한다.
// 진행 상태는 emit('media:job', 상태) 로 화면에 알린다. 화면을 나갔다 들어와도 state() 로 이어서 볼 수 있다.
const store = require('./store');
const catalog = require('./catalog');
const outputs = require('./outputs');
const loras = require('./loras');
const gpu = require('./gpu');
const sd = require('./sd');
const Avi = require('../../shared/avi');

const MAX_INPUT = 48 * 1024 * 1024; // 입력 이미지(data URL)의 한계
const MAX_REFS = 9; // 참고 그림 수(MiniMax H3 Ref2VA 의 한계)
let cur = null;
let emit = () => {};
let lastSent = 0;
const runners = {}; // 엔진 id -> { normalize(payload, model), run(job, model, p, { onProgress, signal }) → 기록들 }

function setEmitter(fn) {
  emit = fn;
}

const num = (v, lo, hi, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
};
const int = (v, lo, hi, def) => Math.round(num(v, lo, hi, def));
const snap = (n, mult) => Math.max(mult, Math.round(n / mult) * mult);
const randomSeed = () => Math.floor(Math.random() * 2147483647);
const word = (v, def = '') => (typeof v === 'string' && /^[\w+.-]{1,40}$/.test(v) ? v : def);

function image(v) {
  if (!v) return '';
  if (typeof v !== 'string' || !/^data:image\/(png|jpeg|webp);base64,/.test(v)) throw new Error('입력 이미지는 PNG · JPEG · WebP 파일이어야 합니다.');
  if (v.length > MAX_INPUT) throw new Error('입력 이미지가 너무 큽니다.');
  return v;
}

// 화면에서 온 요청 → 엔진에 넘길 값. 모델(레시피)이 허용하는 범위로 맞춘다.
function normalizeSd(payload, m) {
  const recipe = catalog.recipeOf(m.recipe);
  const it = catalog.item(m.family);
  const d = it ? it.defaults : catalog.defaultsOf(recipe);
  const feats = new Set((recipe && recipe.features) || []);
  const mult = (recipe && recipe.sizeMultiple) || 8;
  const fixedSteps = catalog.fixedStepsOf(recipe); // 단계표가 정해진 모델: 적어 보낸 단계 수는 듣지 않는다
  const prompt = String(payload.prompt || '').trim().slice(0, 8000);
  if (!prompt) throw new Error('무엇을 만들지 적어 주세요.');
  const p = {
    kind: m.kind,
    prompt,
    negative: String(payload.negative || '').trim().slice(0, 4000),
    width: snap(num(payload.width, 64, 4096, d.width), mult),
    height: snap(num(payload.height, 64, 4096, d.height), mult),
    steps: fixedSteps || int(payload.steps, 1, 200, d.steps),
    fixedSteps,
    cfg: num(payload.cfg, 0, 30, d.cfg),
    seed: Number.isInteger(payload.seed) && payload.seed >= 0 ? payload.seed : randomSeed(),
    sampler: word(payload.sampler, d.sampler || ''),
    scheduler: word(payload.scheduler, d.scheduler || ''),
    flowShift: feats.has('flow_shift') ? (payload.flowShift === undefined || payload.flowShift === null || payload.flowShift === '' ? d.flowShift : num(payload.flowShift, 0, 30, d.flowShift)) : null,
    preview: feats.has('preview'),
    loras: feats.has('lora') ? loras.pick(payload.loras, { highNoise: feats.has('high_noise') }) : [],
  };
  if (m.kind === 'video') {
    const v = (recipe && recipe.video) || {};
    const step = v.frame_step || 1;
    const off = v.frame_offset || 0;
    const want = int(payload.frames, v.min_frames || 1, 721, d.frames || 33);
    p.frames = Math.max(off || 1, Math.ceil((want - off) / step) * step + off);
    p.fps = v.fixed_fps || int(payload.fps, 1, 60, d.fps || 16);
    // 'auto': 소리가 든 영상은 AVI, 아니면 WebM (sd.js 의 pickFormat)
    p.format = ['auto', 'webm', 'mp4', 'webp', 'avi'].includes(payload.format) ? payload.format : 'auto';
    p.initImage = feats.has('init_image') ? image(payload.initImage) : '';
    p.endImage = feats.has('end_image') ? image(payload.endImage) : '';
    p.refImages = feats.has('ref_images') && Array.isArray(payload.refImages) ? payload.refImages.slice(0, MAX_REFS).map(image).filter(Boolean) : [];
    p.canTile = feats.has('vae_tiling');
    p.task = p.refImages.length ? 'r2v' : p.initImage ? 'i2v' : 't2v';
  } else {
    p.count = int(payload.count, 1, 8, 1);
    // 그림 고치기: 고칠 그림을 참고 그림으로 넘긴다. 엔진이 그림을 "읽고" 시킨 것만 바꾼다.
    // (예전에는 이런 모델에도 아래의 img2img 만 썼다 — 원래 그림을 흐려 놓고 다시 그리는 방식이라, 시킨 것과 상관없이 그림이 뭉개지거나 그대로였다)
    const fam = catalog.family(m.family);
    const refs = Array.isArray(payload.refImages) ? payload.refImages.filter(Boolean) : [];
    if (refs.length && feats.has('ref_images')) {
      if (catalog.visionSlot(recipe) && !(fam && fam.visionInside) && !(m.slots && m.slots.llm_vision)) throw new Error('그림 고치기에 쓰는 파일이 빠져 있습니다. 왼쪽의 [빠진 파일 받기]를 눌러 받은 뒤 다시 하세요.');
      p.refImages = refs.slice(0, (it && it.limits && it.limits.maxRefs) || 4).map(image);
    } else p.refImages = [];
    if (fam && fam.noText && !p.refImages.length) throw new Error('이 모델은 그림을 고치는 모델입니다. 고칠 그림을 넣어 주세요.');
    p.initImage = !p.refImages.length && feats.has('img2img') ? image(payload.initImage) : '';
    p.strength = num(payload.strength, 0.05, 1, 0.75);
    p.task = p.refImages.length ? 'edit' : p.initImage ? 'i2i' : 't2i';
  }
  return p;
}

async function runSd(job, m, p, { onProgress, signal }) {
  const t0 = Date.now();
  const out = await sd.generate(m, p, { onProgress, signal });
  const meta = { model: m.id, modelName: m.name, quant: m.quant || '', task: p.task, prompt: p.prompt, negative: p.negative, width: p.width, height: p.height, steps: p.steps, cfg: p.cfg, sampler: p.sampler, scheduler: p.scheduler, loras: p.loras.map((l) => ({ file: l.file, weight: l.weight, highNoise: l.highNoise })), elapsedMs: Date.now() - t0 };
  const recs = [];
  if (p.kind === 'video') {
    let { frames, fps } = out;
    let poster = null;
    let sound = out.format === 'mp4' && sd.hasSound(m);
    if (out.format === 'avi') {
      // 화면이 AVI 를 통째로 읽지 않고도 목록에 첫 장면을 보여 줄 수 있게 한 장을 따로 둔다
      const info = Avi.parse(out.video);
      if (info.ok) {
        frames = info.frames.length;
        fps = info.fps;
        sound = !!(info.audio && info.audio.chunks.length);
        if (info.codec === 'mjpeg') poster = Buffer.from(Avi.frameBytes(out.video, info, 0));
      }
    }
    recs.push(await outputs.save({ kind: 'video', ext: out.format, data: out.video, id: job.id, poster, meta: { ...meta, seed: p.seed, frames, fps, seconds: fps ? frames / fps : 0, sound, refs: p.refImages.length } }));
  } else {
    for (let i = 0; i < out.images.length; i++) {
      recs.push(await outputs.save({ kind: 'image', ext: out.format === 'jpeg' ? 'jpg' : out.format, data: out.images[i], id: i ? `${job.id}-${i + 1}` : job.id, meta: { ...meta, seed: p.seed + i, ...(p.refImages.length ? { refs: p.refImages.length } : {}) } }));
    }
  }
  return recs;
}

runners.sd = { normalize: normalizeSd, run: runSd };
runners.audio = require('./audiojob');

// 다른 엔진(소리)을 붙인다
function register(engine, runner) {
  runners[engine] = runner;
}

const pub = (j) =>
  j && {
    id: j.id,
    kind: j.kind,
    model: j.model,
    modelName: j.modelName,
    status: j.status, // 'running' | 'done' | 'error' | 'cancelled'
    stage: j.stage,
    text: j.text,
    step: j.step,
    steps: j.steps,
    unit: j.unit,
    percent: j.percent,
    preview: j.preview,
    startedAt: j.startedAt,
    endedAt: j.endedAt,
    error: j.error,
    outputs: j.outputs,
    params: j.params,
  };

function push(force) {
  const now = Date.now();
  if (!force && now - lastSent < 150) return;
  lastSent = now;
  emit('media:job', pub(cur));
}

const state = () => pub(cur);
const busy = () => !!(cur && !cur.endedAt);
// 이 엔진의 작업이 시작됐는가. 엔진이 돌기 전(대화 모델을 내리고 엔진을 띄우는 몇 초)도 포함한다
const busyWith = (engine) => busy() && cur.engine === engine;

// 만들기 시작 → 작업 상태(바로 돌아온다. 그 뒤는 media:job 알림으로)
async function start(payload) {
  if (busy()) throw new Error('지금 다른 것을 만드는 중입니다. 끝나거나 중지한 뒤에 다시 하세요.');
  const m = await store.get(String((payload && payload.model) || ''));
  if (!m) throw new Error('설치된 모델을 찾을 수 없습니다. 목록에서 다시 골라 주세요.');
  const runner = runners[m.engine];
  if (!runner) throw new Error('이 모델을 돌릴 엔진이 없습니다.');
  const p = await runner.normalize(payload || {}, m);
  const { initImage, endImage, audio, voiceRef, refImages, ...shown } = p; // 큰 입력은 상태에 싣지 않는다
  const job = { id: outputs.newId(), engine: m.engine, kind: m.kind, model: m.id, modelName: m.name, status: 'running', stage: 'waiting', text: '준비 중', step: 0, steps: 0, unit: '', percent: 0, preview: null, startedAt: Date.now(), endedAt: 0, error: '', outputs: [], params: shown, ctrl: new AbortController() };
  cur = job;
  push(true);
  (async () => {
    try {
      await gpu.claim(m.engine);
      const recs = await runner.run(job, m, p, {
        signal: job.ctrl.signal,
        onProgress: (ev) => {
          if (cur !== job || job.endedAt) return;
          const stageChanged = job.stage !== ev.stage; // 단계가 바뀐 것은 놓치면 안 된다(알림이 몇 번뿐인 엔진도 있다)
          job.stage = ev.stage;
          job.text = ev.text;
          job.step = ev.step;
          job.steps = ev.steps;
          job.unit = ev.unit;
          job.percent = Math.max(job.percent, ev.percent || 0);
          if (ev.preview) job.preview = (ev.preview.startsWith('/9j/') ? 'data:image/jpeg;base64,' : 'data:image/png;base64,') + ev.preview;
          push(stageChanged);
        },
      });
      job.outputs = recs;
      job.status = 'done';
      job.percent = 100;
      job.text = '완료';
    } catch (e) {
      const cancelled = job.ctrl.signal.aborted || (e && e.name === 'AbortError');
      job.status = cancelled ? 'cancelled' : 'error';
      job.error = cancelled ? '' : String((e && e.message) || e);
      job.text = cancelled ? '중지했습니다' : '실패';
    } finally {
      job.endedAt = Date.now();
      job.preview = job.status === 'done' ? null : job.preview;
      if (cur === job) push(true);
      emit('media:changed', { outputs: job.kind });
    }
  })();
  return pub(job);
}

function cancel() {
  if (cur && !cur.endedAt) cur.ctrl.abort();
  return true;
}

module.exports = { setEmitter, register, start, cancel, state, busy, busyWith, normalizeSd };

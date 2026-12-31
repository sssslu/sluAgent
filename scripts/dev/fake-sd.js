// 가짜 sd-server (시험용). 진짜 엔진 · 모델 · GPU 없이 이미지 · 영상 만들기의 흐름을 흉내 낸다.
//   node fake-sd.js --model-dir <폴더> --listen-port <포트> --api-key-file <파일> …
// 응답 모양은 2026-12-16 에 진짜 sd-server(master-1248-c48ce01)를 띄워 받아 둔 것을 따랐다.
// 환경 변수:
//   FAKE_SD_STEP_MS   한 단계에 걸리는 시간(기본 30)
//   FAKE_SD_FAIL      'oom'(작업 실패) · 'exit'(만드는 중에 프로세스가 끝남) · 'reject'(제출 거절)
//                     'tight' · 'tight-exit': --offload-to-cpu 로 띄우지 않았을 때만 메모리가 모자란다(작업만 실패 · 프로세스까지 끝남)
//   FAKE_SD_HANG      이 파일이 생기면 그때부터 아무 요청에도 대답하지 않는다(프로세스는 떠 있고, 파일이 없어져도 풀리지 않는다)
//   FAKE_SD_LOG       받은 요청을 한 줄씩 적을 파일(JSON)
//   FAKE_SD_VIDEO     영상 결과로 돌려줄 파일(없으면 작은 가짜 바이트)
//   FAKE_SD_NO_FFMPEG 1 이면 FFmpeg 가 없는 PC 처럼 군다(쓸 수 있는 영상 형식에서 mp4 가 빠진다)
// AVI 로 달라고 하면 진짜 엔진처럼 MJPEG 그림 + (소리용 VAE 를 고른 모델이면) PCM 소리가 든 파일을 만든다.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const Avi = require('../../src/shared/avi');

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def;
};
if (argv.includes('--version')) {
  console.log('stable-diffusion.cpp version unknown, commit fake000');
  process.exit(0);
}
if (argv.includes('--list-devices')) {
  console.log('CPU\tFake CPU');
  process.exit(0);
}

const modelDir = path.resolve(arg('--model-dir', 'models'));
const port = Number(arg('--listen-port', '1234'));
const keyFile = arg('--api-key-file', '');
const key = keyFile ? fs.readFileSync(keyFile, 'utf8').trim() : '';
const STEP_MS = Number(process.env.FAKE_SD_STEP_MS || 30);
const TIGHT = { tight: 'oom', 'tight-exit': 'oom-exit' }[process.env.FAKE_SD_FAIL];
const FAIL = TIGHT ? (argv.includes('--offload-to-cpu') ? '' : TIGHT) : process.env.FAKE_SD_FAIL || '';
const HANG = process.env.FAKE_SD_HANG || '';
let stuck = false;
const LOG = process.env.FAKE_SD_LOG || '';
const note = (o) => LOG && fs.appendFileSync(LOG, JSON.stringify(o) + '\n');
note({ event: 'start', args: argv, pid: process.pid });

// 크기에 맞는 PNG 를 만든다(대각선으로 색이 변하는 그림) — 화면 시험에서 실제 그림처럼 보이게
function png(w, h, seed = 0) {
  const crcTable = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      raw[o + 1 + x * 3] = (x * 255) / w;
      raw[o + 2 + x * 3] = (y * 255) / h;
      raw[o + 3 + x * 3] = (seed * 37 + x + y) & 255;
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function scan(dir, rel = '') {
  let out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) out = out.concat(scan(path.join(dir, e.name), r));
    else out.push(r);
  }
  return out;
}

// AVI 결과: 작은 진짜 JPEG 장면들을 요청한 장수만큼 되풀이하고, 소리가 있는 모델이면 사인파를 넣는다
function aviFor(body) {
  const src = fs.readFileSync(path.join(__dirname, 'fixtures', 'clip-sound.avi'));
  const info = Avi.parse(src);
  const count = Math.max(1, body.video_frames || 33);
  const fps = body.fps || 24;
  const frames = [];
  for (let i = 0; i < count; i++) frames.push(Avi.frameBytes(src, info, i % info.frames.length));
  let audio = null;
  if (body.model && body.model.models && body.model.models.audio_vae) {
    const rate = 48000;
    const n = Math.round((count / fps) * rate);
    const pcm16 = new Int16Array(n * 2);
    for (let i = 0; i < n; i++) {
      const s = Math.round(Math.sin((i / rate) * 2 * Math.PI * 440) * 6000);
      pcm16[i * 2] = s;
      pcm16[i * 2 + 1] = s;
    }
    audio = { sampleRate: rate, channels: 2, pcm16 };
  }
  return Buffer.from(Avi.build({ width: info.width, height: info.height, fps, frames, audio }));
}
const VID_FORMATS = process.env.FAKE_SD_NO_FFMPEG === '1' ? ['webm', 'webp', 'avi'] : ['webm', 'webp', 'avi', 'mp4'];

let RECIPES = {};
try {
  RECIPES = require('../../assets/sd-recipes.json').recipes || {};
} catch {}

const jobs = new Map();
let seq = 0;
let current = { recipe: null, models: {} };

// loras 폴더의 LoRA 파일(진짜 엔진은 요청 때마다 다시 읽는다)
function loraFiles() {
  try {
    return fs.readdirSync(path.join(modelDir, 'loras')).filter((f) => /\.(safetensors|gguf|ckpt|pt)$/i.test(f));
  } catch {
    return [];
  }
}
const badLora = (body) => (Array.isArray(body.lora) ? body.lora : []).map((l) => path.join(modelDir, 'loras', l.path)).find((f) => /BAD/.test(fs.readFileSync(f, 'latin1').slice(0, 4096)));

function makeJob(kind, body) {
  const id = `job_fake_${String(seq++).padStart(8, '0')}`;
  // 진짜 엔진처럼: 레시피에 단계표(custom_sigmas)가 있으면 요청의 단계 수와 상관없이 그 표의 단계 수를 쓴다
  const sig = RECIPES[body.model && body.model.recipe] && RECIPES[body.model.recipe].defaults && RECIPES[body.model.recipe].defaults.custom_sigmas;
  const steps = Array.isArray(sig) && sig.length >= 2 ? sig.length - 1 : (body.sample_params && body.sample_params.sample_steps) || 20;
  const count = kind === 'img_gen' ? body.batch_count || 1 : 1;
  const j = { id, kind, body, created: Date.now(), steps, count, cancel: false, badLora: badLora(body) || '' };
  jobs.set(id, j);
  return j;
}

// 흐른 시간으로 지금 상태를 계산한다: 올리기(3틱) → [그리기(steps 틱) → 디코드(2틱)] × count → 저장
function view(j) {
  const base = { id: j.id, kind: j.kind, created: j.created, started: j.created, cancel_requested: j.cancel, queue_position: 0, preview: null, result: null, error: null };
  if (j.cancel) return { ...base, status: 'cancelled', progress: { stage: 'sampling', detail: '', pass: 1, completed: 0, total: j.steps, unit: 'steps', elapsed_ms: Date.now() - j.created, stage_elapsed_ms: 0 } };
  let t = Math.floor((Date.now() - j.created) / STEP_MS);
  const pr = (stage, pass, completed, total, unit) => ({ stage, detail: '', pass, completed, total, unit, elapsed_ms: Date.now() - j.created, stage_elapsed_ms: 0 });
  if (t < 1) return { ...base, status: 'generating', progress: pr('waiting', 0, null, null, null) };
  if (t < 4) return { ...base, status: 'generating', progress: pr('loading', 1, (t - 1) * 100, 309, 'tensors') };
  if (j.badLora) return { ...base, status: 'failed', progress: pr('loading', 1, 309, 309, 'tensors'), error: { code: 'generation_failed', message: `cannot inspect LoRA '${j.badLora}'` } };
  t -= 4;
  // 만들다 실패하기: 두 단계를 그린 뒤로는 언제 물어도 실패다(PC 가 바빠 늦게 물었다고 다 만든 것이 되지 않게)
  if (t >= 2 && j.steps > 2) {
    if (FAIL === 'oom') return { ...base, status: 'failed', progress: pr('sampling', 1, 2, j.steps, 'steps'), error: { code: 'generation_failed', message: 'CUDA error: out of memory' } };
    if (FAIL === 'oom-exit' || FAIL === 'exit') {
      console.error(FAIL === 'exit' ? '[E] fake: crashing on purpose' : '[E] fake: failed to allocate CUDA0 buffer');
      process.exit(3);
    }
  }
  for (let pass = 1; pass <= j.count; pass++) {
    if (t < j.steps) {
      const want = j.body.preview && j.body.preview !== 'none';
      return { ...base, status: 'generating', progress: pr('sampling', pass, t + 1, j.steps, 'steps'), preview: want && t >= 1 ? { pass, step: t, total_steps: j.steps, b64_json: png(32, 32, t).toString('base64') } : null };
    }
    t -= j.steps;
    if (t < 2) return { ...base, status: 'generating', progress: pr('vae_decode', pass, null, null, null) };
    t -= 2;
  }
  if (!j.result) {
    if (j.kind === 'vid_gen') {
      const fmt = j.body.output_format || 'webm';
      const file = process.env.FAKE_SD_VIDEO;
      // AVI 는 그때그때 만들고, MP4 는 FFmpeg 로 만들어 둔 작은 조각(소리 포함 · 조각난 MP4), WebM 은 FAKE_SD_VIDEO 로 준 파일
      const data = fmt === 'avi' ? aviFor(j.body) : fmt === 'mp4' ? fs.readFileSync(path.join(__dirname, 'fixtures', 'clip-sound-frag.mp4')) : fmt === 'webm' && file && fs.existsSync(file) ? fs.readFileSync(file) : Buffer.from('FAKE-VIDEO-' + fmt);
      j.result = { output_format: fmt, mime_type: fmt === 'mp4' ? 'video/mp4' : fmt === 'webp' ? 'image/webp' : fmt === 'avi' ? 'video/x-msvideo' : 'video/' + fmt, fps: j.body.fps || 16, frame_count: j.body.video_frames || 33, b64_json: data.toString('base64') };
    } else {
      const images = [];
      for (let i = 0; i < j.count; i++) images.push({ index: i, b64_json: png(Math.min(512, j.body.width || 64), Math.min(512, j.body.height || 64), (j.body.seed || 0) + i).toString('base64') });
      j.result = { images, output_format: j.body.output_format || 'png' };
    }
  }
  return { ...base, status: 'completed', completed: Date.now(), progress: pr('encoding', j.count, 1, 1, 'images'), result: j.result };
}

const send = (res, status, obj) => {
  const data = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length });
  res.end(data);
};

const server = http.createServer((req, res) => {
  if (stuck || (HANG && fs.existsSync(HANG))) return void (stuck = true);
  const chunks = [];
  req.on('data', (d) => chunks.push(d));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const auth = req.headers.authorization || '';
    if (key && auth !== 'Bearer ' + key && req.headers['x-api-key'] !== key) return send(res, 401, { error: { code: 401, message: 'Invalid API Key', type: 'authentication_error' } });
    let body = {};
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    } catch {
      return send(res, 400, { error: { code: 'invalid_json', message: 'bad json' } });
    }
    const p = url.pathname;
    if (req.method === 'GET' && p === '/sdcpp/v1/capabilities') return send(res, 200, { loras: loraFiles().map((f) => ({ name: f.replace(/\.[^.]+$/, ''), path: f, display_path: f })), features: { cancel_generating: true, cancel_queued: true }, generation_model_selection: true, output_formats_by_mode: { img_gen: ['png', 'jpeg', 'webp'], vid_gen: VID_FORMATS }, runtime: { state: current.recipe ? 'configured' : 'empty' } });
    if (req.method === 'POST' && p === '/sdcpp/v1/models/refresh') return send(res, 200, { errors: [] });
    if (req.method === 'GET' && p === '/sdcpp/v1/model-files') return send(res, 200, { errors: [], files: scan(modelDir).map((id) => ({ id, category: id.split('/')[0], name: id.split('/').slice(1).join('/') })) });
    if (req.method === 'GET' && p === '/sdcpp/v1/models/status') return send(res, 200, { error: null, models: current.models, recipe: current.recipe, state: current.recipe ? 'configured' : 'empty' });
    if (req.method === 'POST' && (p === '/sdcpp/v1/img_gen' || p === '/sdcpp/v1/vid_gen')) {
      note({ event: 'submit', path: p, body: { ...body, init_image: body.init_image ? `<${body.init_image.length}>` : undefined, end_image: body.end_image ? `<${body.end_image.length}>` : undefined, ref_images: Array.isArray(body.ref_images) ? body.ref_images.map((x) => `<${String(x).length}>`) : undefined } });
      if (FAIL === 'reject') return send(res, 400, { error: { code: 'invalid_request', message: 'fake: rejected' } });
      const sel = body.model || {};
      if (!sel.recipe) return send(res, 503, { error: { code: 'model_not_loaded', message: 'no model selected' } });
      if (p.endsWith('vid_gen') && body.output_format && !VID_FORMATS.includes(body.output_format)) return send(res, 400, { error: { code: 'invalid_request', message: 'unsupported output_format: ' + body.output_format } });
      for (const [slot, id] of Object.entries(sel.models || {})) {
        if (!fs.existsSync(path.join(modelDir, ...String(id).split('/')))) return send(res, 400, { error: { code: 'invalid_model_config', message: `slot ${slot}: file not found: ${id}` } });
      }
      // 진짜 엔진처럼: 없는 LoRA 는 까닭 없이 400, 읽을 수 없는 LoRA 는 작업이 실패한다
      const lora = Array.isArray(body.lora) ? body.lora : [];
      if (lora.some((l) => !l || typeof l.path !== 'string' || !loraFiles().includes(l.path) || typeof l.multiplier !== 'number')) return send(res, 400, { error: 'invalid generation parameters' });
      current = { recipe: sel.recipe, models: sel.models || {} };
      const j = makeJob(p.endsWith('img_gen') ? 'img_gen' : 'vid_gen', body);
      return send(res, 202, { id: j.id, kind: j.kind, status: 'queued', created: j.created, poll_url: '/sdcpp/v1/jobs/' + j.id });
    }
    const m = /^\/sdcpp\/v1\/jobs\/([\w-]+)(\/cancel)?$/.exec(p);
    if (m) {
      const j = jobs.get(m[1]);
      if (!j) return send(res, 404, { error: { code: 'job_not_found', message: 'no such job' } });
      if (m[2] && req.method === 'POST') {
        j.cancel = true;
        note({ event: 'cancel', id: j.id });
        return send(res, 200, { id: j.id, status: 'cancelled' });
      }
      return send(res, 200, view(j));
    }
    send(res, 404, { error: { code: 'not_found', message: p } });
  });
});
server.listen(port, '127.0.0.1', () => console.log(`[I] listening on: http://127.0.0.1:${port} --- fake`));

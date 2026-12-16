// 가짜 sd-server (시험용). 진짜 엔진 · 모델 · GPU 없이 이미지 · 영상 만들기의 흐름을 흉내 낸다.
//   node fake-sd.js --model-dir <폴더> --listen-port <포트> --api-key-file <파일> …
// 응답 모양은 2026-12-16 에 진짜 sd-server(master-1248-c48ce01)를 띄워 받아 둔 것을 따랐다.
// 환경 변수:
//   FAKE_SD_STEP_MS   한 단계에 걸리는 시간(기본 30)
//   FAKE_SD_FAIL      'oom'(작업 실패) · 'exit'(만드는 중에 프로세스가 끝남) · 'reject'(제출 거절)
//   FAKE_SD_LOG       받은 요청을 한 줄씩 적을 파일(JSON)
//   FAKE_SD_VIDEO     영상 결과로 돌려줄 파일(없으면 작은 가짜 바이트)
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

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
const FAIL = process.env.FAKE_SD_FAIL || '';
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
  const steps = (body.sample_params && body.sample_params.sample_steps) || 20;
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
  for (let pass = 1; pass <= j.count; pass++) {
    if (t < j.steps) {
      if (FAIL === 'oom' && t >= 2) return { ...base, status: 'failed', progress: pr('sampling', pass, t, j.steps, 'steps'), error: { code: 'generation_failed', message: 'CUDA error: out of memory' } };
      if (FAIL === 'exit' && t >= 2) {
        console.error('[E] fake: crashing on purpose');
        process.exit(3);
      }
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
      const data = file && fs.existsSync(file) ? fs.readFileSync(file) : Buffer.from('FAKE-VIDEO-' + fmt);
      j.result = { output_format: fmt, mime_type: fmt === 'mp4' ? 'video/mp4' : fmt === 'webp' ? 'image/webp' : 'video/' + fmt, fps: j.body.fps || 16, frame_count: j.body.video_frames || 33, b64_json: data.toString('base64') };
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
    if (req.method === 'GET' && p === '/sdcpp/v1/capabilities') return send(res, 200, { loras: loraFiles().map((f) => ({ name: f.replace(/\.[^.]+$/, ''), path: f, display_path: f })), features: { cancel_generating: true, cancel_queued: true }, generation_model_selection: true, output_formats_by_mode: { img_gen: ['png', 'jpeg', 'webp'], vid_gen: ['webm', 'webp', 'avi', 'mp4'] }, runtime: { state: current.recipe ? 'configured' : 'empty' } });
    if (req.method === 'POST' && p === '/sdcpp/v1/models/refresh') return send(res, 200, { errors: [] });
    if (req.method === 'GET' && p === '/sdcpp/v1/model-files') return send(res, 200, { errors: [], files: scan(modelDir).map((id) => ({ id, category: id.split('/')[0], name: id.split('/').slice(1).join('/') })) });
    if (req.method === 'GET' && p === '/sdcpp/v1/models/status') return send(res, 200, { error: null, models: current.models, recipe: current.recipe, state: current.recipe ? 'configured' : 'empty' });
    if (req.method === 'POST' && (p === '/sdcpp/v1/img_gen' || p === '/sdcpp/v1/vid_gen')) {
      note({ event: 'submit', path: p, body: { ...body, init_image: body.init_image ? `<${body.init_image.length}>` : undefined, end_image: body.end_image ? `<${body.end_image.length}>` : undefined } });
      if (FAIL === 'reject') return send(res, 400, { error: { code: 'invalid_request', message: 'fake: rejected' } });
      const sel = body.model || {};
      if (!sel.recipe) return send(res, 503, { error: { code: 'model_not_loaded', message: 'no model selected' } });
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

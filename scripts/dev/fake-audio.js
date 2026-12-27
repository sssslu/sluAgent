// 가짜 audiocpp_server (시험용). 진짜 엔진 · 모델 · GPU 없이 소리 만들기의 흐름을 흉내 낸다.
//   node fake-audio.js --config <설정 파일> --no-ui
// 요청 · 응답 모양은 audio.cpp v0.9.8 의 서버 문서(app/server/api.md)와 소스(server_protocol.cpp 의 task_result_json)를 따랐다.
// 진짜 엔진을 띄워 본 것이 아니므로, 진짜 엔진으로 확인하기 전에는 "문서대로 만든 가짜"다.
// 환경 변수:
//   FAKE_AUDIO_MS     요청 하나에 걸리는 시간(기본 300)
//   FAKE_AUDIO_FAIL   'oom'(메모리 부족으로 거절) · 'exit'(만드는 중에 프로세스가 끝남) · 'cut'(대답 없이 연결만 끊음) · 'bad'(요청 거절)
//   FAKE_AUDIO_LOG    받은 요청을 한 줄씩 적을 파일(JSON) — 큰 소리 자료는 길이와 형식만 적는다
const http = require('http');
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def;
};
if (argv.includes('--help') || argv.includes('--version')) {
  console.log('audiocpp_server (fake) v0.0.0');
  process.exit(0);
}
const configFile = arg('--config', '');
if (!configFile) {
  console.error('error: --config is required');
  process.exit(2);
}
let config;
try {
  config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
} catch (e) {
  console.error('error: failed to read config: ' + e.message);
  process.exit(2);
}
const base = path.dirname(path.resolve(configFile));
const WAIT = Number(process.env.FAKE_AUDIO_MS || 300);
const FAIL = process.env.FAKE_AUDIO_FAIL || '';
const LOG = process.env.FAKE_AUDIO_LOG || '';
const note = (o) => LOG && fs.appendFileSync(LOG, JSON.stringify(o) + '\n');
note({ event: 'start', args: argv, pid: process.pid, config });

// 사인파 PCM16 WAV
function wav(seconds, { rate = 24000, channels = 1, hz = 440 } = {}) {
  const frames = Math.max(1, Math.round(seconds * rate));
  const data = Buffer.alloc(frames * channels * 2);
  for (let i = 0; i < frames; i++) {
    const fade = Math.min(1, i / 400, (frames - i) / 400);
    const v = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 9000 * fade);
    for (let c = 0; c < channels; c++) data.writeInt16LE(v, (i * channels + c) * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function wavInfo(buf) {
  if (!buf || buf.length < 44 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let off = 12;
  let fmt = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('latin1', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { format: buf.readUInt16LE(off + 8), channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12), byteRate: buf.readUInt32LE(off + 16), bits: buf.readUInt16LE(off + 22) };
    else if (id === 'data') return fmt && fmt.byteRate ? { ...fmt, seconds: Math.min(size, buf.length - off - 8) / fmt.byteRate } : null;
    off += 8 + size + (size & 1);
  }
  return null;
}

const fromB64 = (s) => Buffer.from(String(s || '').replace(/^data:[^,]*,/, ''), 'base64');
const bad = (status, message, type = 'invalid_request_error') => ({ status, body: { error: { message, type } } });

function inlineWav(v, what, max) {
  if (v === undefined || v === null) return { missing: true };
  let data = v;
  if (typeof v === 'object') {
    if (v.type !== 'base64') return { error: `${what}: only inline base64 is supported by the fake` };
    data = v.data;
  }
  const buf = fromB64(data);
  if (max && buf.length > max) return { error: `${what} exceeds the inline limit` };
  const info = wavInfo(buf);
  if (!info) return { error: `${what} is not a readable WAV` };
  return { info, bytes: buf.length };
}

// 요청 하나 → { status, body }
function handle(body) {
  const entry = (config.models || []).find((m) => m.id === body.model);
  if (!entry) return bad(500, `unknown model '${body.model}'`, 'server_error');
  const file = path.resolve(base, entry.path);
  if (!fs.existsSync(file)) return bad(500, `model file not found: ${entry.path}`, 'server_error');
  const r = body.request || {};
  const seen = { event: 'run', model: body.model, family: entry.family, task: entry.task, keys: Object.keys(r).sort(), text: r.text, language: r.language, voice_id: r.voice_id, instruct: r.instruct, reference_text: r.reference_text, lyrics: r.lyrics, duration_sec: r.duration_sec, seed: r.seed, route: r.route, options: r.options };
  const src = inlineWav(r.audio_base64, 'audio_base64');
  const ref = inlineWav(r.voice_ref, 'voice_ref', 5 * 1024 * 1024);
  if (!src.missing) seen.audio = src.info || src.error;
  if (!ref.missing) seen.voice_ref = ref.info || ref.error;
  note(seen);
  if (FAIL === 'oom') return bad(503, 'insufficient_memory: estimated load needs 9000 MiB, 1200 MiB free', 'insufficient_memory');
  if (FAIL === 'bad') return bad(400, 'request option speed must be between 0.5 and 2');
  if (src.error) return bad(400, src.error);
  if (ref.error) return bad(400, ref.error);
  const t = entry.task;
  const out = {};
  const hz = 220 + ((String(r.voice_id || '').length * 37 + (Number(r.seed) || 0)) % 400);
  if (t === 'tts' || t === 'clon' || t === 'vdes') {
    if (!r.text) return bad(400, 'text is required');
    if (t === 'clon' && ref.missing) return bad(400, 'voice_ref is required for voice cloning');
    if (t === 'vdes' && !r.instruct) return bad(400, 'instruct is required for voice design');
    if (entry.family === 'qwen3_tts' && !ref.missing && !r.reference_text) return bad(400, 'reference_text is required unless x_vector_only_mode=true');
    const speed = Number((r.options && r.options.speed) || 1);
    out.audio = wav(Math.min(6, Math.max(0.5, String(r.text).length * 0.06)) / speed, { rate: 24000, channels: 1, hz });
  } else if (t === 'vc' || t === 'svc' || t === 's2s') {
    if (src.missing) return bad(400, 'audio is required');
    if (ref.missing) return bad(400, 'voice_ref is required');
    out.audio = wav(src.info.seconds, { rate: 24000, channels: 1, hz: 330 });
  } else if (t === 'asr') {
    if (src.missing) return bad(400, 'audio is required');
    out.text = `가짜 받아쓰기 ${src.info.seconds.toFixed(1)}초 ${src.info.rate}Hz ${src.info.channels}ch`;
    out.language = r.language || 'ko';
  } else if (t === 'gen') {
    if (!r.text) return bad(400, 'text is required');
    out.audio = wav(Math.max(0.5, Number(r.duration_sec || r.duration_seconds) || 10), { rate: 44100, channels: 2, hz });
  } else if (t === 'sep') {
    if (src.missing) return bad(400, 'audio is required');
    out.named = ['drums', 'bass', 'other', 'vocals'].map((id, i) => ({ id, audio: wav(src.info.seconds, { rate: 44100, channels: 2, hz: 110 * (i + 1) }) }));
  } else {
    return bad(400, `task ${t} is not implemented by the fake`);
  }
  const res = {};
  if (out.text !== undefined) {
    res.text = out.text;
    res.language = out.language;
  }
  let durMs = null;
  if (out.audio) {
    const info = wavInfo(out.audio);
    res.audio = out.audio.toString('base64');
    res.sample_rate = info.rate;
    res.channels = info.channels;
    durMs = info.seconds * 1000;
  }
  if (out.named) res.named_audio_outputs = out.named.map((o) => ({ id: o.id, audio: o.audio.toString('base64'), sample_rate: 44100, channels: 2 }));
  res.timing = durMs === null ? { wall_ms: WAIT } : { wall_ms: WAIT, audio_duration_ms: durMs, rtf: WAIT / durMs };
  return { status: 200, body: res };
}

const send = (res, status, obj) => {
  const data = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length });
  res.end(data);
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { status: 'ok', backend: config.backend || 'cpu', models: (config.models || []).length, version: 'fake', git: 'fake000' });
  if (req.method === 'GET' && url.pathname === '/v1/models') return send(res, 200, { object: 'list', data: (config.models || []).map((m) => ({ id: m.id, family: m.family, task: m.task, mode: m.mode })) });
  if (req.method === 'POST' && url.pathname === '/v1/tasks/run') {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send(res, 400, { error: { message: 'malformed JSON', type: 'invalid_request_error' } });
      }
      const out = handle(body);
      if (out.status !== 200) return send(res, out.status, out.body);
      if (FAIL === 'exit') return setTimeout(() => process.exit(3), Math.min(WAIT, 150));
      if (FAIL === 'cut') return req.socket.destroy();
      let gone = false;
      res.on('close', () => {
        if (!res.writableEnded) {
          gone = true;
          note({ event: 'client-gone', model: body.model });
        }
      });
      setTimeout(() => {
        if (!gone) send(res, 200, out.body);
      }, WAIT);
    });
    return;
  }
  send(res, 404, { error: { message: 'not found', type: 'not_found' } });
});

server.on('error', (e) => {
  console.error('error: failed to listen: ' + e.message);
  process.exit(1);
});
server.listen(Number(config.port), config.host || '127.0.0.1', () => {
  console.log(`audiocpp_server (fake) listening on ${config.host || '127.0.0.1'}:${config.port} backend=${config.backend} models=${(config.models || []).length}`);
});

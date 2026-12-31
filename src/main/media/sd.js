// 이미지 · 영상 엔진(stable-diffusion.cpp 의 sd-server) 연결.
//   - 서버는 모델 없이 뜨고, 요청마다 { recipe, models: { 슬롯: 파일 } } 로 모델을 고른다. 고른 모델은 그대로 올라가 있다.
//   - 127.0.0.1 의 빈 포트에 띄우고, 실행마다 새 난수 키를 파일로 넘긴다(명령줄에 키가 보이지 않게).
//   - 작업 폴더를 media 폴더로 두고 경로는 모두 상대 경로로 넘긴다(인자에 한글 경로가 들어가지 않게).
//   - 만들기는 비동기 작업이다: 제출(202) → /jobs/{id} 를 주기적으로 읽어 진행률 · 미리 보기 · 결과를 받는다.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { abortError } = require('../abort');
const paths = require('./paths');
const runtime = require('./runtime');
const proc = require('./proc');
const { request, bytesOf } = require('./http');

// pollMs: 작업 상태를 읽는 간격(시험에서 줄인다)
// lowVram(m, p): 이 모델로 부탁한 크기를 만들 때 그래픽카드 메모리에 한꺼번에 다 들어가지 않는가 — 그러면 엔진을 메모리를 아끼는 방식으로 띄운다
const cfg = { idleSeconds: 300, pollMs: 400, lowVram: null };
// 보낸 지 ms 가 지난 작업을 다음에 볼 때까지. 금방 끝나는 그림은 더 자주 본다: 늘 0.4초마다 보면 다 된 그림을 평균 0.2초 늦게 알아채고,
// 그동안 대기열의 다음 그림도 시작하지 못한다
const pace = (ms) => Math.min(cfg.pollMs, Math.max(60, ms * 0.05));
let srv = null; // { s, port, key, sig, offload, formats }
let starting = null;
let active = 0; // 만드는 중인 작업 수
// 통째로 올렸다가 메모리가 모자랐던 모델 -> 언제까지 처음부터 아끼는 방식으로 돌릴지(또는 엔진이 쉬다 꺼질 때까지): 30분, 헛수고가 길었으면 그 10배
const tight = new Map();
const TIGHT_MS = 30 * 60000;
const idle = proc.idler({
  busy: () => active > 0,
  seconds: () => cfg.idleSeconds,
  stop: () => {
    tight.clear();
    stop().catch(() => {});
  },
});

const STAGE = {
  queued: '차례를 기다리는 중',
  waiting: '준비 중',
  preparing: '준비 중',
  loading: '모델을 올리는 중',
  conditioning: '프롬프트를 읽는 중',
  sampling: '그리는 중',
  vae_encode: '입력 그림을 읽는 중',
  vae_decode: '그림으로 바꾸는 중',
  audio_decode: '소리를 만드는 중',
  upscaling: '크게 키우는 중',
  adetailer: '세부를 다듬는 중',
  encoding: '파일로 저장하는 중',
};

function configure(next) {
  Object.assign(cfg, next);
  if (next.lowVram) tight.clear(); // 셈하는 법이 바뀌었다
  idle.arm();
}

// 엔진이 끝나며 남긴 로그에서 까닭을 찾는다
function explainExit(log) {
  const tail = log.slice(-60).join('\n');
  if (/out of memory|failed to allocate|bad_alloc|not enough memory|insufficient memory|ErrorOutOfDeviceMemory/i.test(tail)) return '메모리가 부족해 엔진이 멈췄습니다. 그림 크기를 줄이거나, 더 작은 양자화 파일을 쓰거나, GPU 를 쓰는 다른 프로그램을 닫아 보세요.';
  if (/couldn't bind|bind failed|address already in use/i.test(tail)) return '엔진이 포트를 열지 못했습니다.';
  return '';
}

// offload: 가중치를 RAM 에 두고 쓸 때만 그래픽카드에 올린다(--offload-to-cpu). 글 인코더 · 생성 모델 · VAE 가 번갈아 올라가므로
//   전부 합친 것이 VRAM 보다 큰 모델도 돈다. 대신 만들 때마다 다시 올리느라 조금 느리다 — 그래서 다 들어가는 모델에는 쓰지 않는다.
//   서버를 띄울 때만 정할 수 있어서, 방식이 바뀌면(엔진 종류 · 쉬면 내리는 시간도) 서버를 다시 띄운다(모델 없이 뜨므로 금방이다).
async function ensure(signal, { offload = false } = {}) {
  if (starting) await starting.catch(() => {});
  const st = await runtime.status('sd');
  if (st.state !== 'ready') throw Object.assign(new Error('이미지 · 영상 엔진이 아직 설치되지 않았습니다.'), { code: 'no-engine' });
  const sig = JSON.stringify([st.exe, !!offload, cfg.idleSeconds]);
  if (srv && !srv.s.exited && srv.sig !== sig) await stop();
  if (srv && !srv.s.exited) return srv;
  if (starting) return starting;
  starting = (async () => {
    const root = paths.ensure(paths.root());
    paths.ensure(paths.modelsDir('sd'));
    paths.ensure(paths.runDir());
    const port = await proc.freePort();
    const key = crypto.randomBytes(24).toString('hex');
    const keyFile = path.join(paths.runDir(), 'sd-key.txt');
    fs.writeFileSync(keyFile, key + '\n', { mode: 0o600 });
    const args = ['--model-dir', 'models/sd', '--listen-ip', '127.0.0.1', '--listen-port', String(port), '--api-key-file', 'run/sd-key.txt', '--output-dir', 'run/sd-out', '--completed-ttl-seconds', '240', '--no-media-view', '--weight-residency-ttl', String(cfg.idleSeconds > 0 ? Math.round(cfg.idleSeconds) : -1), ...(offload ? ['--offload-to-cpu'] : [])];
    const mine = { s: null, port, key, sig, offload: !!offload, formats: null };
    mine.s = await proc.start({
      id: 'sd',
      exe: st.exe,
      preArgs: st.preArgs,
      args,
      cwd: root,
      logName: 'sd',
      signal,
      timeoutMs: 60000,
      explain: explainExit,
      ready: async () => {
        const r = await request({ port, path: '/sdcpp/v1/capabilities', headers: { Authorization: 'Bearer ' + key }, timeout: 2000 });
        if (r.status !== 200) return false;
        // 이 PC 에서 엔진이 쓸 수 있는 영상 형식(MP4 는 FFmpeg 가 있을 때만 목록에 든다 — 실제 엔진으로 확인)
        const c = r.json();
        const f = c && c.output_formats_by_mode && c.output_formats_by_mode.vid_gen;
        mine.formats = Array.isArray(f) ? f.map(String) : null;
        return true;
      },
    });
    mine.s.onExit = () => {
      if (srv === mine) srv = null;
    };
    try {
      fs.unlinkSync(keyFile); // 서버가 읽은 뒤에는 필요 없다
    } catch {}
    srv = mine;
    return mine;
  })().finally(() => {
    starting = null;
  });
  return starting;
}

async function stop() {
  const cur = srv;
  srv = null;
  if (cur) await cur.s.stop();
}

const busy = () => active > 0;
const pids = () => (srv && !srv.s.exited && srv.s.pid ? [srv.s.pid] : []);
const logTail = (n = 60) => (srv ? srv.s.log.slice(-n) : []);

function api(s, method, p, body, timeout = 30000, signal) {
  return request({ port: s.port, method, path: p, headers: { Authorization: 'Bearer ' + s.key }, body, timeout, signal });
}

function errorText(res) {
  const j = res.json();
  const e = j && j.error;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') return String(e.message || e.code || '');
  return res.text.slice(0, 200);
}

// 제출이 거절된 까닭
function explainSubmit(res) {
  const msg = errorText(res);
  if (res.status === 0) return '엔진에 연결하지 못했습니다: ' + msg;
  if (res.status === 429) return '엔진의 대기열이 가득 찼습니다. 잠시 뒤에 다시 하세요.';
  // 없는 LoRA 를 넣으면 엔진은 까닭 없이 이렇게만 답한다(실제 엔진으로 확인)
  if (res.status === 400 && /invalid generation parameters/i.test(msg)) return '엔진이 설정을 받지 않았습니다. LoRA 를 넣었다면 빼고 다시 해 보세요. 크기 · 단계 같은 값이 이 모델의 범위를 벗어났을 수도 있습니다.';
  if (/invalid_model_config|missing|not found/i.test(msg)) return '모델 파일을 찾지 못했습니다. 모델을 제거한 뒤 다시 설치해 보세요. (' + msg.slice(0, 200) + ')';
  return `엔진이 요청을 받지 않았습니다 (${res.status}): ${msg.slice(0, 240)}`;
}

function explainFail(err, log) {
  const msg = typeof err === 'string' ? err : String((err && (err.message || err.code)) || '');
  const all = msg + '\n' + log.slice(-40).join('\n');
  if (/out of memory|failed to allocate|bad_alloc|not enough memory|insufficient memory|ErrorOutOfDeviceMemory/i.test(all)) return '메모리가 부족해 만들지 못했습니다. 크기(또는 길이)를 줄이거나 더 작은 양자화 파일을 써 보세요.';
  const lora = /cannot inspect LoRA '([^']*)'|invalid lora|lora.*(?:failed|not found|mismatch)/i.exec(all);
  if (lora) return `LoRA 를 읽지 못했습니다${lora[1] ? ': ' + lora[1].replace(/^.*[\\/]/, '') : ''}. 파일이 깨졌거나 이 모델에 맞지 않는 LoRA 일 수 있습니다. 빼고 다시 해 보세요.`;
  if (/unsupported|unknown model|invalid model|failed to load|load.*failed/i.test(all)) return '모델을 올리지 못했습니다: ' + (msg || log.filter((l) => /\[E\]|error/i.test(l)).slice(-1)[0] || '').slice(0, 240);
  return '만들지 못했습니다: ' + (msg || log.filter((l) => /\[E\]|error/i.test(l)).slice(-1)[0] || '엔진이 까닭을 알려 주지 않았습니다.').slice(0, 240);
}

const b64 = (dataUrl) => String(dataUrl || '').replace(/^data:[^,]*,/, '');

// 소리까지 만드는 모델인가(소리용 VAE 가 딸린 모델 — MiniMax H3 계열)
const hasSound = (m) => !!(m && m.slots && m.slots.audio_vae);

// 영상을 어떤 파일로 받을지. '자동'이면: 소리가 든 영상은 AVI(엔진이 FFmpeg 없이 소리를 담을 수 있는 유일한 형식), 아니면 WebM.
// formats: 엔진이 알려 준 쓸 수 있는 형식(모르면 null)
function pickFormat(m, p, formats) {
  const want = p.format && p.format !== 'auto' ? p.format : hasSound(m) ? 'avi' : 'webm';
  if (formats && !formats.includes(want)) {
    if (want === 'mp4') throw new Error('MP4 로 저장하려면 이 PC 에 FFmpeg 가 설치되어 있어야 합니다. 파일 형식을 "자동"으로 바꿔 주세요.');
    throw new Error(`엔진이 ${want.toUpperCase()} 형식을 지원하지 않습니다. 파일 형식을 "자동"으로 바꿔 주세요.`);
  }
  return want;
}

// m: 설치된 모델 기록, p: 다듬은 요청(jobs.js 의 normalize 결과), opt: { format, tiling }
function buildBody(m, p, opt = {}) {
  // 단계표가 정해진 모델(fixedSteps)은 단계 수를 보내지 않는다 — 엔진이 레시피의 표를 그대로 쓴다
  const sample = p.fixedSteps ? { guidance: { txt_cfg: p.cfg } } : { sample_steps: p.steps, guidance: { txt_cfg: p.cfg } };
  if (p.sampler) sample.sample_method = p.sampler;
  if (p.scheduler) sample.scheduler = p.scheduler;
  if (p.flowShift !== null && p.flowShift !== undefined) sample.flow_shift = p.flowShift;
  const body = {
    model: { recipe: m.recipe, models: m.slots },
    prompt: p.prompt,
    negative_prompt: p.negative || '',
    width: p.width,
    height: p.height,
    seed: p.seed,
    sample_params: sample,
  };
  if (p.preview) {
    body.preview = 'proj';
    body.preview_interval = Math.max(1, Math.round(p.steps / 12));
  }
  // LoRA: 프롬프트의 <lora:…> 는 엔진이 읽지 않는다. path 는 loras 폴더 기준 상대 경로.
  const loras = [...(p.loras || []), ...(p.fastLora ? [p.fastLora] : [])];
  if (loras.length) body.lora = loras.map((l) => (l.highNoise ? { path: l.rel, multiplier: l.weight, is_high_noise: true } : { path: l.rel, multiplier: l.weight }));
  if (p.kind === 'video') {
    body.video_frames = p.frames;
    body.fps = p.fps;
    body.output_format = opt.format || (p.format && p.format !== 'auto' ? p.format : 'webm');
    if (p.initImage) body.init_image = b64(p.initImage);
    if (p.endImage) body.end_image = b64(p.endImage);
    // 참고 그림(MiniMax H3 Ref2VA): 글에서 <Picture 1>, <Picture 2> … 로 부른다. 시작 · 끝 그림과는 함께 못 쓴다.
    if (p.refImages && p.refImages.length) body.ref_images = p.refImages.map(b64);
    // 메모리가 빠듯하면 VAE 를 조각내어 푼다(마지막 단계에서 메모리가 모자라 다 만든 것을 버리지 않게)
    if (opt.tiling) body.vae_tiling_params = { enabled: true };
  } else {
    body.batch_count = 1; // 여러 장은 대기열이 한 장씩 이어서 만든다: 한 장이 끝날 때마다 저장되고, 멈춰도 만든 것은 남는다
    body.output_format = 'png';
    if (p.refImages && p.refImages.length) body.ref_images = p.refImages.map(b64); // 그림 고치기
    else if (p.initImage) {
      body.init_image = b64(p.initImage);
      body.strength = p.strength;
    }
  }
  return body;
}

// 진행 상태 → 0~100. 단계마다 걸리는 시간이 달라 어림으로 나눈다(그리는 단계가 대부분이다).
function percentOf(pr) {
  const frac = pr && pr.total ? Math.min(1, (pr.completed || 0) / pr.total) : 0;
  const within = (lo, hi) => lo + (hi - lo) * frac;
  switch (pr && pr.stage) {
    case 'loading':
      return within(0, 8);
    case 'conditioning':
    case 'vae_encode':
      return 10;
    case 'sampling':
      return within(12, 90);
    case 'vae_decode':
    case 'audio_decode':
      return 93;
    case 'upscaling':
    case 'adetailer':
      return 96;
    case 'encoding':
      return 99;
    default:
      return 0;
  }
}

// 하나를 만든다. onProgress({ stage, text, step, steps, unit, percent, preview?(base64 PNG) })
// → 이미지: { image: Buffer, format: 'png' }   영상: { video: Buffer, format, fps, frames }
async function generate(m, p, opts = {}) {
  active++;
  idle.off();
  try {
    const t0 = Date.now();
    let offload = t0 < (tight.get(m.id) || 0);
    if (!offload && cfg.lowVram) {
      try {
        offload = !!(await cfg.lowVram(m, p));
      } catch {
        offload = true; // 알 수 없으면 아끼는 쪽으로
      }
    }
    try {
      return await make(m, p, offload, opts);
    } catch (e) {
      // 통째로 올리다 메모리가 모자랐다: 같은 것을 아끼는 방식으로 한 번 더 한다
      if (offload || !/^메모리가 부족/.test(e.message) || (await runtime.status('sd')).variant === 'cpu') throw e;
      tight.set(m.id, Date.now() + Math.max(TIGHT_MS, (Date.now() - t0) * 10));
      if (opts.onProgress) opts.onProgress({ stage: 'waiting', text: '메모리가 모자라 아끼는 방식으로 다시 만드는 중', step: 0, steps: 0, unit: '', percent: 0, again: true });
      return await make(m, p, true, opts);
    }
  } finally {
    active--;
    idle.arm();
  }
}

async function make(m, p, offload, { onProgress, signal } = {}) {
  if (signal && signal.aborted) throw abortError();
  const s = await ensure(signal, { offload });
  // 대답이 없는 엔진은 끈다: 그대로 두면 다음 작업들도 같은 프로세스에 물어보고 차례로 실패한다
  const lost = async (text) => {
    const why = explainExit(s.s.log);
    await stop();
    throw new Error(why || text);
  };
  const format = p.kind === 'video' ? pickFormat(m, p, s.formats) : '';
  // 서버가 뜬 뒤에 설치한 파일도 보이게 한다(느린 디스크에서는 오래 걸리기도 한다. 대답이 없는 엔진은 아래의 제출에서 가려진다)
  await api(s, 'POST', '/sdcpp/v1/models/refresh', {}, 60000);
  if (signal && signal.aborted) throw abortError();
  // 제출은 중지 신호로 끊지 않는다: 끊으면 엔진은 이미 받은 작업을 아무도 기다리지 않는 채로 끝까지 만든다.
  // 중지는 작업 번호를 받은 뒤에 아래에서 엔진에 알린다.
  const sub = await api(s, 'POST', p.kind === 'video' ? '/sdcpp/v1/vid_gen' : '/sdcpp/v1/img_gen', buildBody(m, p, { format, tiling: offload && p.kind === 'video' && !!p.canTile }), 120000);
  if (!sub.status) await lost(explainSubmit(sub));
  const sj = sub.json();
  if ((sub.status !== 202 && sub.status !== 200) || !sj || !sj.id) throw new Error(explainSubmit(sub));
  const jobPath = '/sdcpp/v1/jobs/' + encodeURIComponent(sj.id);
  let lastPreview = '';
  let cancelSent = 0;
  let misses = 0;
  const sentAt = Date.now();
  for (;;) {
    if (signal && signal.aborted) {
      if (!cancelSent) {
        cancelSent = Date.now();
        await api(s, 'POST', jobPath + '/cancel', {}, 10000).catch(() => {});
      } else if (Date.now() - cancelSent > 15000) {
        await stop(); // 엔진이 멈추지 않는다: 프로세스를 끝낸다
        throw abortError();
      }
    }
    if (s.s.exited) throw new Error(explainExit(s.s.log) || explainFail('엔진이 도중에 끝났습니다.', s.s.log));
    const res = await api(s, 'GET', jobPath, undefined, 10000); // 대답이 없으면 스무 번(3분쯤)까지 다시 묻는다
    const j = res.json();
    if (res.status !== 200 || !j) {
      if (++misses > 20) await lost('엔진이 응답하지 않습니다.');
      await proc.sleep(cfg.pollMs);
      continue;
    }
    misses = 0;
    if (j.status === 'completed') {
      const r = j.result || {};
      if (p.kind === 'video') {
        if (!r.b64_json) throw new Error('엔진이 영상을 돌려주지 않았습니다.');
        return { video: bytesOf(r.b64_json), format: r.output_format || format || 'webm', fps: r.fps || p.fps, frames: r.frame_count || p.frames };
      }
      const pic = (r.images || []).find((i) => i && i.b64_json);
      if (!pic) throw new Error('엔진이 이미지를 돌려주지 않았습니다.');
      return { image: bytesOf(pic.b64_json), format: r.output_format || 'png' };
    }
    if (j.status === 'cancelled') throw abortError();
    if (j.status === 'failed') throw new Error(explainFail(j.error, s.s.log));
    const pr = j.progress || {};
    const stage = j.status === 'queued' ? 'queued' : pr.stage || 'waiting';
    const ev = { stage, text: STAGE[stage] || '만드는 중', step: pr.completed || 0, steps: pr.total || 0, unit: pr.unit || '', percent: percentOf(pr) };
    const pv = j.preview;
    if (pv && pv.b64_json) {
      const key = `${pv.pass}:${pv.step}`;
      if (key !== lastPreview) {
        lastPreview = key;
        ev.preview = pv.b64_json;
      }
    }
    if (onProgress && !(signal && signal.aborted)) onProgress(ev);
    await proc.sleep(pace(Date.now() - sentAt));
  }
}

const mode = () => (srv && !srv.s.exited ? { offload: srv.offload, formats: srv.formats } : null);

module.exports = { pace, configure, ensure, stop, busy, pids, logTail, generate, buildBody, pickFormat, hasSound, mode, percentOf, explainExit, explainFail, explainSubmit, STAGE };

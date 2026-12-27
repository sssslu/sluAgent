// 소리 엔진(audio.cpp 의 audiocpp_server) 연결.
//   - 서버는 설정 파일(media\audio-server.json)에 적힌 모델만 안다. 그래서 설치된 소리 모델을 모두 적어 넣고,
//     모델을 설치하거나 지워 목록이 바뀌면 다음 요청 때 서버를 다시 띄운다. 모델은 처음 쓸 때 올라간다(lazy_load).
//   - 모델 하나가 여러 일을 하면(목소리 복제 · 목소리 바꾸기) 일마다 항목을 하나씩 적는다(항목마다 task 가 하나다).
//   - 작업 폴더와 설정 파일을 media 폴더에 두고, 모델 경로는 상대 경로('/')로 적는다(한글 경로가 인자에 들어가지 않게).
//   - 이 엔진에는 접속 키가 없다. 127.0.0.1 의 빈 포트에만 열고, 앱이 쓰는 동안만 띄워 둔다.
//   - 요청은 POST /v1/tasks/run 하나로 한다: 끝날 때까지 기다렸다가 결과(소리 = base64 WAV, 글)를 한 번에 받는다.
//     진행률과 중지가 없어서, 중지하면 엔진 프로세스를 끝낸다(다음 요청 때 다시 뜬다).
const fs = require('fs');
const path = require('path');
const { abortError } = require('../abort');
const paths = require('./paths');
const runtime = require('./runtime');
const proc = require('./proc');
const store = require('./store');
const { request, bytesOf } = require('./http');

const cfg = { idleSeconds: 300 };
const CONFIG_NAME = 'audio-server.json';
const RUN_TIMEOUT = 3 * 3600 * 1000; // 긴 음악 · 긴 받아쓰기도 끊지 않는다
let srv = null; // { s, port, sig }
let starting = null;
let active = 0;
// 이 엔진에는 접속 키가 없어서, 쓰지 않는데 떠 있으면 이 PC 의 다른 프로그램이 쓸 수 있다
const idle = proc.idler({ busy: () => active > 0, seconds: () => cfg.idleSeconds, stop: () => stop().catch(() => {}) });

function configure(next) {
  Object.assign(cfg, next);
  idle.arm();
}

// 서버 설정에 적는 항목 이름: 모델 id 와 하는 일
const entryId = (m, mode) => `${store.safeId(m.id)}--${mode}`;

// 설치된 소리 모델 → 설정의 models 항목
function entriesOf(models) {
  const out = [];
  for (const m of models) {
    for (const md of m.modes || []) {
      out.push({ id: entryId(m, md.mode), family: m.audioFamily, path: 'models/audio/' + m.path, task: md.route, mode: 'offline' });
    }
  }
  return out;
}

function buildConfig(models, { port, backend }) {
  return {
    host: '127.0.0.1',
    port,
    backend,
    lazy_load: true,
    max_loaded_models: 1,
    idle_unload_ms: cfg.idleSeconds > 0 ? Math.round(cfg.idleSeconds * 1000) : 0,
    log_request_body: false,
    models: entriesOf(models),
  };
}

function explainExit(log) {
  const tail = log.slice(-60).join('\n');
  if (/out of memory|failed to allocate|bad_alloc|not enough memory|insufficient.memory|ErrorOutOfDeviceMemory/i.test(tail)) return '메모리가 부족해 소리 엔진이 멈췄습니다. 더 작은 모델(또는 더 작은 양자화 파일)을 쓰거나, GPU 를 쓰는 다른 프로그램을 닫아 보세요.';
  if (/couldn't bind|bind failed|address already in use|failed to listen/i.test(tail)) return '소리 엔진이 포트를 열지 못했습니다.';
  return '';
}

async function installedModels() {
  return (await store.list('audio')).filter((m) => !m.broken && m.path && m.audioFamily && Array.isArray(m.modes) && m.modes.length);
}

async function ensure(signal) {
  const st = await runtime.status('audio');
  if (st.state !== 'ready') throw Object.assign(new Error('소리 엔진이 아직 설치되지 않았습니다.'), { code: 'no-engine' });
  const models = await installedModels();
  if (!models.length) throw new Error('설치된 소리 모델이 없습니다.');
  const sig = JSON.stringify([st.exe, st.backend, cfg.idleSeconds, entriesOf(models)]);
  if (srv && !srv.s.exited && srv.sig === sig) return srv;
  if (starting) {
    await starting.catch(() => {});
    if (srv && !srv.s.exited && srv.sig === sig) return srv;
  }
  starting = (async () => {
    // 모델 목록이 바뀌었다: 지금 것을 끄고 새 설정으로 띄운다
    if (srv) await stop();
    const root = paths.ensure(paths.root());
    paths.ensure(paths.modelsDir('audio'));
    const port = await proc.freePort();
    fs.writeFileSync(path.join(root, CONFIG_NAME), JSON.stringify(buildConfig(models, { port, backend: st.backend }), null, 1));
    const mine = { s: null, port, sig };
    mine.s = await proc.start({
      id: 'audio',
      exe: st.exe,
      preArgs: st.preArgs,
      args: ['--config', CONFIG_NAME, '--no-ui'],
      cwd: root,
      logName: 'audio',
      signal,
      timeoutMs: 60000,
      explain: explainExit,
      ready: async () => {
        const r = await request({ port, path: '/health', timeout: 2000 });
        const j = r.json();
        return r.status === 200 && (!j || j.status === undefined || j.status === 'ok');
      },
    });
    mine.s.onExit = () => {
      if (srv === mine) srv = null;
    };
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

function errorText(res) {
  const j = res.json();
  const e = j && j.error;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') return String(e.message || e.type || '');
  return res.text.slice(0, 300);
}

// 엔진이 돌려준 오류 → 사람이 읽을 문구
function explainFail(res, log) {
  const msg = errorText(res);
  const all = msg + '\n' + log.slice(-40).join('\n');
  if (res.status === 0) return explainExit(log) || '소리 엔진과 연결이 끊겼습니다: ' + (log.filter((l) => /error|fail/i.test(l)).slice(-1)[0] || msg || '엔진이 도중에 끝났습니다.').slice(0, 240);
  if (/insufficient_memory|out of memory|failed to allocate|bad_alloc|not enough memory/i.test(all)) return '메모리가 부족해 만들지 못했습니다. 더 작은 모델(또는 더 작은 양자화 파일)을 쓰거나, 길이를 줄여 보세요.';
  if (res.status === 503) return '소리 엔진이 지금 요청을 받을 수 없습니다(다른 일을 하는 중이거나 메모리 부족): ' + msg.slice(0, 200);
  if (/sample.?rate|channels?/i.test(msg) && /expect|require|must|mismatch|unsupported/i.test(msg)) return '넣은 소리의 형식이 이 모델과 맞지 않습니다: ' + msg.slice(0, 240);
  if (/reference_text|reference text/i.test(msg)) return '이 모델은 목소리 녹음에서 말한 내용을 글로 같이 적어 줘야 합니다. (' + msg.slice(0, 200) + ')';
  if (res.status === 400) return '소리 엔진이 요청을 받지 않았습니다: ' + msg.slice(0, 280);
  return `소리 엔진 오류 (${res.status}): ${msg.slice(0, 280)}`;
}

const wavOf = (v) => (v && (typeof v === 'string' || Buffer.isBuffer(v)) ? bytesOf(v) : null);

// 하나를 돌린다. req = /v1/tasks/run 의 request(글 · 소리 · 옵션).
// → { text, language, audio: Buffer|null, sampleRate, channels, named: [{ id, audio: Buffer, sampleRate, channels }], timing }
async function run(m, mode, req, { signal } = {}) {
  active++;
  idle.off();
  try {
    if (signal && signal.aborted) throw abortError();
    const s = await ensure(signal);
    let res;
    try {
      res = await request({ port: s.port, method: 'POST', path: '/v1/tasks/run', body: { model: entryId(m, mode), request: req }, timeout: RUN_TIMEOUT, signal });
    } catch (e) {
      // 이 엔진은 하던 일을 멈추라는 요청을 받지 않는다: 프로세스를 끝내 계산과 메모리를 확실히 놓는다
      if (e && e.name === 'AbortError') await stop();
      throw e;
    }
    if (!res.status) await stop(); // 대답이 없거나 끊겼다: 다음 작업은 새로 띄운 엔진에서 한다
    const j = res.json();
    if (res.status !== 200 || !j) throw new Error(explainFail(res, s.s.log));
    const named = (Array.isArray(j.named_audio_outputs) ? j.named_audio_outputs : [])
      .map((o) => ({ id: String((o && o.id) || ''), audio: wavOf(o && o.audio), sampleRate: (o && o.sample_rate) || 0, channels: (o && o.channels) || 0 }))
      .filter((o) => o.audio && o.audio.length > 44);
    const audio = wavOf(j.audio);
    return {
      text: typeof j.text === 'string' ? j.text : '',
      language: typeof j.language === 'string' ? j.language : '',
      audio: audio && audio.length > 44 ? audio : null,
      sampleRate: j.sample_rate || 0,
      channels: j.channels || 0,
      named,
      segments: Array.isArray(j.segments) ? j.segments : [],
      timing: j.timing && typeof j.timing === 'object' ? j.timing : {},
    };
  } finally {
    active--;
    idle.arm();
  }
}

module.exports = { configure, ensure, stop, busy, pids, logTail, run, buildConfig, entriesOf, entryId, explainExit, explainFail, CONFIG_NAME };

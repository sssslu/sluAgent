// Strata 로 모델 올리기. 차례 · 붙잡기 · 유휴 · 종료는 engine/server.js 가 맡고, 여기서는 띄우는 방법만 정한다.
//   앱 → python serve\server.py → strata-<모델>.exe    메모리 수십 GB 를 쥐는 것은 맨 끝의 손자 프로세스다
// 서버는 모델이 다 올라간 뒤에야 포트를 연다. 어느 포트인지는 준비 파일(ready)에 적어 준다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const paths = require('./paths');
const catalog = require('./catalog');
const runtime = require('./runtime');
const chatApi = require('./chat');
const server = require('../engine/server');
const Fit = require('../../shared/fit');
const { sweep } = require('../engine/fetchfile');
const { abortError } = require('../abort');
const { exitWhy } = require('../engine/runtime');

const GiB = Fit.GiB;
const CTX = 32768; // 대화에서 고르지 않았을 때의 컨텍스트 길이
const CTX_MIN = 4096;
const LOAD_LIMIT_MS = 30 * 60000; // 느린 디스크에서 수십 GB 를 읽으면 몇 분씩 걸린다
const STOP_MS = 45000; // 고정해 둔 메모리 수십 GB 를 Windows 가 돌려받는 데 걸리는 시간
const stuckMs = () => Number(process.env.SLUAGENT_STRATA_STUCK_MS) || 15000; // 멈춘 질문을 엔진이 이만큼 지나도 놓지 않으면 새로 올린다(환경 변수는 시험용)
const PICTURES_S = 1800; // CPU 로 그림을 여러 장 읽는 동안 엔진이 조용해도 기다려 주는 시간(느린 CPU 로는 한 장에 1~3분. 서버의 기본 300초로는 세 장에 끊긴다)
// 그림은 그래픽카드로 읽거나('gpu') CPU 로 읽는다('cpu'): RTX 4080 SUPER · Ryzen 7 9800X3D 에서 1536×1152 한 장에 6초와 50초(2026-12-27).
// 이어서 물을 때는 읽어 둔 것을 다시 쓴다
const EYES = { own: 1.7, work: 2.4 }; // 그래픽카드로 읽을 때 드는 그래픽 메모리(GiB): 그림을 읽는 파일 + 읽느라 잡고 놓지 않는 자리(앱이 보내는 가장 큰 그림 1536×1536 에서 2.3)
// 그러고도 전문가를 둘 자리가 이만큼(GiB)은 남아야 한다. 더 모자라면 엔진이 컨텍스트를 4비트로 줄이고 글도 잘게 나눠 읽어, 그 뒤의 글 대화까지 나빠진다
// (엔진은 올리기 전 셈에서 그림을 읽는 파일의 몫을 두 번 뺀다. 그만큼 더 넉넉해야 한다). 12GB 카드는 CPU 로 읽게 된다
const EYES_ROOM = 2.6;
const ramKeep = (eyes) => (eyes === 'cpu' ? 6 : 4); // 올릴 때 비워 두는 RAM(GiB). CPU 로 그림을 읽는 동안에는 잠깐씩 2~3GiB 를 더 쓴다
const CHATS_MIB = 512; // 다른 대화로 옮겨 다녀도 읽어 둔 것을 남겨 두는 자리

// 지금 남은 메모리로 얼마나 올릴지 정한다. 엔진에 맡기면 빈 RAM 을 거의 다 쓰므로, 그래픽카드에 못 올릴 몫과 바꿔 넣을 여유만 준다
//   eyes: 그림을 읽을 곳('gpu' | 'cpu'). 그림이 없으면 ''
//   → { eyes, ok(뼈대와 컨텍스트가 그래픽카드에 들어가는가), keep(그래픽카드에 비워 둘 것), ram(RAM 에 둘 전문가), pin(그 가운데 고정할 것), ssd(SSD 에서 읽게 될 것) } GiB
function budgetOf(m, { ctx, eyes, card, careful }) {
  const total = os.totalmem() / GiB;
  const size = (card.vramBytes || 0) / GiB;
  const more = careful ? 1 : 0; // 지난번에 PC 가 꺼졌으면 그래픽카드를 더 비워 둔다
  const free = os.freemem() / GiB - ramKeep(eyes) - (eyes === 'cpu' ? m.model.vision.ram : 0);
  const onCard = eyes === 'gpu';
  const moe = { ...m.build, kvBytes: m.model.kvBytes };
  const p = Fit.strataPlan(moe, size, free, { ctx, desk: (card.usedBytes || 0) / GiB + more + (onCard ? EYES.own + EYES.work : 0) });
  const ram = Math.max(0, Math.min(moe.experts, moe.experts - p.hot + 2, free - moe.embd));
  // Windows 는 한 프로그램이 고정할 수 있는 RAM 을 절반쯤으로 막는다. 나머지는 고정하지 않은 RAM 에 둔다
  // 24GB 까지의 카드에서는 컨텍스트가 대화가 길어질 때 그래픽카드에 자란다(올릴 때는 자리를 잡지 않는다). 그 몫까지 비워 두지 않으면 긴 대화에서 카드가 꽉 차 몇 배 느려진다
  const grows = size <= 24.5 || ctx > 131072 ? (ctx * moe.kvBytes) / GiB : 0;
  return { eyes, ok: p.ok && (!onCard || p.hot >= EYES_ROOM), keep: size - Fit.strataVramCap(size) + more + grows + (onCard ? EYES.work : 0), ram, pin: Math.min(ram, total >= 60 ? 22 : Math.min(14, total * 0.45)), ssd: Math.max(0, moe.experts - p.hot - ram) };
}

const tailOf = (file, bytes = 16384) => {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.slice(-bytes);
  } catch {
    return '';
  }
};

function pick(m, { numCtx }) {
  const fit = (n) => Math.min(Math.max(n, CTX_MIN), m.meta.contextLength);
  if (numCtx > 0) return { ctx: fit(numCtx), explicit: true };
  return server.cfg.defaultCtx > 0 ? { ctx: fit(server.cfg.defaultCtx) } : { ctx: CTX, auto: true };
}

// 서버가 읽을 설정. Strata 의 설치 프로그램이 이 모델에 쓰는 것과 같은 모양이다(setup.py 의 install_nemochonk)
//   엔진은 모델 폴더에서 띄우고 파일 이름만 넘긴다(한글이 든 경로를 읽지 못하는 PC 가 있다)
function configOf(m, { ctx, card, log, mem }) {
  const dir = path.dirname(m.file);
  return {
    exe: 'component:' + catalog.engines[m.model.engine].id, // 서버가 꾸러미의 서명과 파일을 모두 확인하고 띄운다
    arch: m.model.engine,
    family: m.model.engine,
    model_name: m.model.engine,
    args: ['--model', path.basename(m.file), '--ctx', String(ctx), '--conversation-cache-mib', String(CHATS_MIB)],
    user_args: ['--ram-gib', mem.pin.toFixed(2)], // args 에 적은 메모리 값은 서버가 버리고 다시 계산한다
    cwd: dir,
    tokenizer: path.join(dir, 'tokenizer-serve'), // 처음 켤 때 서버가 tokenizer\ 에서 만든다
    log,
    lib_dirs: [],
    drafting: 'off',
    mtp: false,
    parallel: 1,
    sampling: m.model.sampling,
    undeclared_tool_calls: 'call', // 없는 도구를 부르면 글로 흘리지 말고 호출로 알려 준다
    // 그래픽카드에 비워 둘 양은 --vram-gib 가 아니라 이것으로 준다: 그 옵션은 카드를 더 작은 급으로 보게 해서 글을 빨리 읽는 기능까지 끈다(8GB 카드에서 몇 배 차이)
    env: { NCX_RESERVE_GIB: mem.keep.toFixed(2), NCX_RAM_TOTAL_GIB: mem.ram.toFixed(2), NCX_RAM_KEEP_GIB: String(ramKeep(mem.eyes)) },
    ...(mem.eyes ? { nemochonk_vision: path.basename(m.visionFile), nemochonk_vision_device: mem.eyes, ...(mem.eyes === 'cpu' ? { nemochonk_vision_ram_gib: m.model.vision.ram, engine_silence_s: PICTURES_S } : {}) } : {}),
    // 늘 적는다: 적지 않으면 CUDA 가 빠른 카드부터 번호를 매겨, 카드가 두 장인 PC 에서 다른 카드에 올라간다
    gpu: card.index,
    gpus_asked: true,
  };
}

// 엔진의 로그로 어디까지 왔는지 알려 준다(진행률은 알려 주지 않는다)
function stageOf(log) {
  if (/experts: (?:POOL|FULL)/.test(log)) return '거의 다 올렸습니다…';
  if (/trunk uploaded/.test(log)) return '모델을 그래픽카드와 RAM에 올리는 중… 잠시 PC가 느려질 수 있습니다';
  return '큰 모델을 읽는 중…';
}

// 엔진이 로그에 적은 것으로 어디에 얼마나 올렸는지 알아낸다 → { gpu, ram, ssd } 바이트. 모르면 null
function placeOf(log, build) {
  const num = (re) => Number((re.exec(log) || [])[1]);
  const trunk = num(/trunk uploaded: ([\d.]+) GiB/);
  const full = num(/experts: FULL[^\n]*?([\d.]+) GiB (?:total )?in VRAM/);
  const pool = /experts: [^\n]*?\(([\d.]+) GiB VRAM[^\n]*?pinned RAM ([\d.]+) GiB(?:, | \+ )pageable RAM ([\d.]+) GiB/.exec(log);
  if (!(trunk > 0) || !(full > 0 || pool)) return null;
  const [vram, pinned, pageable] = pool ? pool.slice(1).map(Number) : [full, 0, 0];
  const ssd = Math.max(0, build.experts - vram - pinned - pageable);
  const eyes = num(/vision encoder on GPU: VRAM ([\d.]+) GiB/) || 0;
  return { gpu: (trunk + vram + eyes) * GiB, ram: (pinned + pageable + build.embd) * GiB, ssd: ssd > 0.3 ? ssd * GiB : 0 };
}

// 준비되기 전에 끝났을 때의 까닭. 서버가 찍은 것과 엔진의 로그를 함께 본다(문구는 Strata 0.2.44 의 소스에서)
function explain(lines, log = '', code = 0) {
  // 덜 잡고 다시 해 본다는 줄은 실패가 아니다(그 뒤로도 잘 올라간다)
  const text = [...lines.slice(-80), ...log.split('\n')].filter((l) => !/backing off|retrying smaller|cudaMalloc retry|using synchronous/.test(l)).join('\n');
  const say = (kind, message) => ({ kind, message });
  if (/too old for Strata|needs NVIDIA driver|driver is too old/i.test(text)) return say('driver', 'NVIDIA 그래픽 드라이버가 오래됐습니다. 580 이상으로 올린 뒤 PC를 다시 켜고 해 보세요.');
  // 멀쩡히 도는 엔진도 로그에 "CPU experts: 8 threads (avx2)" 라고 적는다: 거절하는 말만 본다
  if (/does not support AVX2|illegal instruction|0xC000001D/i.test(text)) return say('cpu', '이 PC의 CPU는 이 엔진에 필요한 기능(AVX2)이 없습니다.');
  if (/Windows blocked the Strata engine/i.test(text)) return say('blocked', 'Windows의 스마트 앱 컨트롤이 엔진의 실행을 막았습니다.');
  const damaged = () => say('damaged', '엔진 파일이 손상됐거나 백신이 지웠습니다. 다시 보내면 엔진만 새로 받습니다(모델은 그대로 둡니다).');
  if (/failed its integrity check|No engine for this PC|0xC0000135/i.test(text)) return damaged();
  if (/promise only [\d.]+ GiB|page ?file|paging file|페이징 파일/i.test(text)) return say('oom', 'Windows의 가상 메모리가 모자랍니다. Windows 설정에서 페이징 파일 크기를 "시스템이 관리"로 바꿔 주세요.');
  if (/cudaMallocHost|cudaHostRegister|pinned-memory-exhausted|no host memory|bad_alloc|MemoryError/i.test(text)) return say('oom', 'RAM이 모자라 모델을 올리지 못했습니다. 다른 프로그램을 닫고 다시 해 보세요.');
  if (/VRAM budget too small|VRAM allocation failed|no VRAM is left|out of memory/i.test(text)) return say('vram', '그래픽카드 메모리가 모자라 모델을 올리지 못했습니다. 게임이나 그래픽카드를 쓰는 다른 프로그램을 닫거나 컨텍스트 길이를 줄이고 다시 해 보세요.');
  if (/CUDA error|no CUDA-capable device/i.test(text)) return say('driver', '그래픽 드라이버가 엔진의 요청을 처리하지 못했습니다. PC를 다시 켜고, 그래도 안 되면 NVIDIA 드라이버를 업데이트해 보세요.');
  if (/did not report READY/i.test(text)) return say('slow', '모델을 올리는 데 너무 오래 걸려 그만두었습니다. 다른 프로그램을 닫고 다시 해 보세요.');
  if (/expert read failed|gguf expert read|bad shape|missing tensor|tokenizer is missing/i.test(text)) return say('corrupt', '모델 파일이 온전하지 않습니다. 제거한 뒤 다시 설치하세요.');
  const last = lines.filter((l) => /EngineDied|Error|error|config |can't open file/.test(l)).pop() || '';
  if ([0xc0000135, 0xc000007b].includes(code) || /No module named|DLL load failed|can't open file/.test(last)) return damaged(); // 서버(전용 파이썬) 쪽 파일이 없다
  return say('other', '모델을 올리지 못했습니다: ' + (last ? last.replace(/^[\w.]*(?:EngineDied|Error): /, '').slice(0, 300) : exitWhy(code)));
}

// 이 서버가 띄운 엔진 프로세스들 → [{ pid, exe }]. Strata 가 띄울 때마다 procs\<PID>.json 을 적는다. 누가 띄웠는지까지 맞는 것만 믿는다(번호는 다른 프로그램이 다시 쓴다)
function kidsOf(pid) {
  const dir = path.join(paths.localDir(), 'Strata', 'procs');
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  for (const n of names) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (r.parent && r.parent.pid === pid && Number.isInteger(r.pid) && r.pid > 0) out.push({ pid: r.pid, exe: path.basename(String((r.cmd || [])[0] || '')) });
    } catch {}
  }
  return out;
}

// 올리다가(첫 답이 나오기 전에) PC 가 꺼졌는지 알아보는 표시. 그래픽카드를 한꺼번에 많이 쓰는 이 엔진을 켜다가 PC 가 꺼졌다는 보고가 있다:
// 그랬던 PC 에서 다시 저절로 켜서 또 꺼뜨리지 않게, 한 번 알리고 그다음부터는 그래픽카드를 더 비워 두고 올린다.
// 표시는 Windows 가 닫힐 때 지우는 파일(O_TEMPORARY)을 열어 두는 것이다: 앱이 어떻게 끝나든(작업 관리자로 끝내도, Windows 를 다시 시작해도)
// 저절로 사라지고, 전원이 나가거나 PC 가 멈췄을 때만 남는다
const markFile = () => path.join(paths.runDir(), 'starting.json');
const carefulFile = () => path.join(paths.runDir(), 'careful.json');
const O_TEMPORARY = 0x40; // libuv 의 UV_FS_O_TEMPORARY(node 의 fs.constants 에는 없다)
let mark = null; // 열어 둔 표시(fd)
function begin(name) {
  settled();
  try {
    const { O_CREAT, O_TRUNC, O_RDWR } = fs.constants;
    mark = fs.openSync(markFile(), O_CREAT | O_TRUNC | O_RDWR | O_TEMPORARY);
    fs.writeSync(mark, JSON.stringify({ name, at: Date.now() }));
    fs.fsyncSync(mark);
  } catch {}
  return mark;
}
// which: 이 표시일 때만 지운다(그 사이에 다른 모델을 올리기 시작했으면 그것의 표시다)
function settled(which = mark) {
  if (which === null || which !== mark) return;
  mark = null;
  try {
    fs.closeSync(which);
  } catch {}
}
const crashed = () => mark === null && fs.existsSync(markFile());
const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};
// 올린 뒤 첫 답까지 나왔다. 세 번 무사했으면 그래픽카드를 더 비워 두던 것도 그만둔다
function answered() {
  if (mark === null) return;
  settled();
  const c = readJson(carefulFile());
  try {
    if (c && (c.fine || 0) >= 2) fs.rmSync(carefulFile(), { force: true });
    else if (c) fs.writeFileSync(carefulFile(), JSON.stringify({ ...c, fine: (c.fine || 0) + 1 }));
  } catch {} // 다른 프로그램이 잡고 있다: 다음에 센다. 다 나온 답을 이것 때문에 실패로 만들지 않는다
}

let fresh = false; // 엔진을 새로 받은 뒤로 아직 한 번도 올라가지 않았다

// 그래픽카드로 그림을 읽다가 실패한 횟수. 카드마다 드는 메모리가 달라서 늘 실패하는 PC 도 있고, 그사이 다른 프로그램이 메모리를 가져갔을 뿐일 수도 있다:
// 그 질문만 CPU 로 다시 읽고(onCpu), 두 번 실패하면 앱을 끌 때까지 CPU 로 읽는다
let misses = 0;
const missed = () => misses++;

async function start(name, m, want, { vision, onCpu, signal, onStatus = () => {} }) {
  const { engine } = m.model;
  const custom = runtime.custom();
  let pc = await runtime.probe(engine);
  if (!pc.ok) throw new Error(pc.why);
  if (!fs.existsSync(m.file)) throw new Error('모델 파일을 찾을 수 없습니다. 제거한 뒤 다시 설치하세요: ' + m.file);
  if (crashed()) {
    fs.writeFileSync(carefulFile(), JSON.stringify({ at: Date.now(), name }));
    await sweep([markFile()]);
    throw new Error('지난번에 이 모델을 올리던 중에 PC가 꺼졌습니다. 그래도 쓰려면 다시 보내세요 — 당분간 그래픽카드 메모리를 더 비워 두고 올립니다. 또 꺼지면 이 모델은 쓰지 않는 것이 좋습니다.');
  }
  // 앱을 업데이트해 엔진의 판이 올라갔거나 그래픽 드라이버를 바꿔 다른 꾸러미가 필요해졌다
  if (!runtime.isReady(engine, pc.pack)) {
    const total = runtime.missing(engine, pc.pack).reduce((n, x) => n + x.part.size, 0);
    await runtime.ensure(engine, pc.pack, { signal, tell: (phase, n) => onStatus(phase === 'extract' || phase === 'check' ? 'Strata 엔진을 준비하는 중…' : `Strata 엔진을 받는 중… ${Math.floor((n / total) * 100)}%`) });
    fresh = true;
  }
  // 지금 비어 있는 메모리로 나눌 양을 정한다. 방금 내린 모델(어느 엔진이든)의 몫이 nvidia-smi 에는 1~2초 더 남아 보인다: 모자란다고 하기 전에, 줄고 있는 동안은 다시 본다
  const careful = fs.existsSync(carefulFile());
  // 그림을 읽을 곳. 앞의 것이 낫다(비어 있어도 자리가 모자랄 카드면 그래픽카드는 생각하지 않는다)
  const roomy = !onCpu && misses < 2 && budgetOf(m, { ctx: want.ctx, eyes: 'gpu', card: { ...pc.card, usedBytes: 0 } }).ok;
  const places = !vision ? [''] : roomy ? ['gpu', 'cpu'] : ['cpu'];
  // 되는 것 가운데 가장 나은 것. 더 비워 두려다 아예 못 올리지는 않게, 안 되면 덜 비운 것도 본다. 하나도 안 되면 마지막 것
  const plan = (ctx) => {
    const all = (careful ? [true, false] : [false]).flatMap((safe) => places.map((eyes) => budgetOf(m, { ctx, eyes, card: pc.card, careful: safe })));
    return all.find((x) => x.ok) || all.at(-1);
  };
  let mem;
  for (let was = Infinity, i = 0; ; i++) {
    const now = await runtime.probe(engine);
    if (now.ok) pc = now;
    mem = plan(want.ctx);
    if ((mem.ok && mem.eyes === places[0]) || i >= 10 || (i > 1 && pc.card.usedBytes >= was)) break;
    was = pc.card.usedBytes;
    await new Promise((r) => setTimeout(r, 1000));
    if (signal && signal.aborted) throw abortError();
  }
  // 몇 분 동안 읽고 나서야 실패하지 않게 먼저 알린다
  if (!mem.ok) throw new Error(want.ctx > CTX && plan(CTX).ok ? `컨텍스트 ${Math.round(want.ctx / 1024)}K 는 이 그래픽카드에 너무 깁니다. 대화 설정에서 줄이고 다시 보내세요.` : '그래픽카드 메모리가 모자라 모델을 올릴 수 없습니다. 게임이나 그래픽카드를 쓰는 다른 프로그램을 닫고 다시 해 보세요.');
  const dir = paths.ensure(paths.runDir());
  await sweep([path.join(runtime.tmpDir(), 'strata-nemochonk-images')]); // 지난번에 갑자기 꺼져 남은 그림
  for (const n of fs.readdirSync(dir)) if (/^ready-/.test(n)) await sweep([path.join(dir, n)]);
  await sweep([path.join(paths.localDir(), 'Strata', 'procs')]); // 지난번에 갑자기 꺼진 엔진의 기록
  const [conf, log, ready] = ['server.json', 'engine.log', `ready-${Date.now()}.json`].map((n) => path.join(dir, n));
  await sweep([log]);
  fs.writeFileSync(conf, JSON.stringify(configOf(m, { ctx: want.ctx, card: pc.card, log, mem }), null, 1));
  const marked = begin(name);
  const key = crypto.randomBytes(24).toString('hex');
  // --owner-fd 0: 이 앱이 갑자기 사라져 입력이 끊기면 서버가 엔진을 내리고 스스로 끝난다(메모리 수십 GB 가 남지 않게)
  const args = [path.join('serve', 'server.py'), '--engine', 'strata', '--config', conf, '--host', '127.0.0.1', '--port', '0', '--ready-file', ready, '--shutdown-timeout', '5', '--owner-fd', '0', '--offline'];
  const s = server.hatch({
    name,
    m,
    ctx: want.ctx,
    exe: custom || runtime.python(),
    args: custom ? [...JSON.parse(process.env.SLUAGENT_STRATA_PREARGS || '[]'), ...args] : args,
    cwd: custom ? dir : runtime.controlDir(),
    env: runtime.env({ STRATA_API_KEY: key, STRATA_OWNER_ATTEST_KEY: crypto.randomBytes(32).toString('hex'), STRATA_START_RETRIES: '1', ...(custom ? Object.fromEntries(Object.entries(process.env).filter(([k]) => /^FAKE_/.test(k))) : {}) }),
    port: 0,
    key,
    vision: !!vision,
    stdin: 'pipe',
    stopMs: STOP_MS,
    explain: (lines, code) => explain(lines, tailOf(log), code),
    more: { api: chatApi, family: '', eyes: mem.eyes, tail: () => tailOf(log) },
  });
  s.kids = () => kidsOf(s.proc.pid);
  s.exitPromise.then(() => settled(marked)); // 스스로든 이 앱이든 끝낸 것이면 PC 가 꺼진 것이 아니다
  const loading = server.awaitReady(
    s,
    { signal, onStatus },
    {
      limitMs: LOAD_LIMIT_MS,
      say: (sec) => `${stageOf(tailOf(log, 1 << 20))}${mem.ssd > 1 ? ' · RAM이 모자라 일부는 SSD에서 읽습니다(다른 프로그램을 닫으면 빨라집니다)' : ''} (${sec}초)`,
      ready: async () => {
        if (!s.port) {
          try {
            s.port = JSON.parse(fs.readFileSync(ready, 'utf8')).bound_port;
          } catch {
            return false;
          }
        }
        const h = await server.get(s.port, null, '/health', { timeout: 2000 });
        const j = h.status === 200 ? JSON.parse(h.text) : {};
        s.family = j.family || '';
        return !!j.loaded;
      },
    }
  );
  try {
    await loading;
  } catch (e) {
    // 그래픽카드의 메모리가 모자라거나, 그림을 읽는 파일이 그래픽카드에 올라가지 않는다(말없이 죽기도 한다). RAM 이 모자란 것은 CPU 로 읽으면 더 모자란다
    if (mem.eyes === 'gpu' && ['vram', 'driver', 'other'].includes(e.kind)) {
      missed();
      onStatus('그래픽카드로는 그림을 읽을 수 없어 CPU로 읽게 다시 올리는 중…');
      return start(name, m, want, { vision, onCpu: true, signal, onStatus });
    }
    // 다음에 엔진만 새로 받는다. 새로 받은 것도 그러면(백신이 받을 때마다 가져간다) 또 받아 봐야 같다: 636MB 를 되풀이해 받지 않는다
    if (e.kind === 'damaged' && fresh) e.message = '새로 받은 엔진도 파일이 없거나 바뀌어 실행되지 않습니다. 백신의 차단 · 격리 기록에서 허용한 뒤, 앱을 다시 켜고 해 보세요.';
    else if (e.kind === 'damaged') await runtime.forget(engine, pc.pack);
    throw e;
  }
  fresh = false;
  await server.readProps(s);
  s.place = placeOf(tailOf(log, 1 << 20), m.build);
  if (s.place) Object.assign(s, { memGpu: s.place.gpu, memHost: s.place.ram });
  return server.markReady(s);
}

// 이 서버를 그대로 써도 되는가. 아니면(false) 새로 올려야 한다.
//   - 본체가 멈춰도 서버는 살아서 대답한다: 그대로 보내면 말없이 몇 분 동안 모델을 다시 올린다
//   - 중지한 질문에 그림이 있었으면, 엔진은 남은 그림을 마저 읽느라(한 장에 1~3분) 다음 질문을 받지 않는다
async function alive(lease, { signal, onStatus = () => {} } = {}) {
  const ask = async (pathname) => {
    const h = await server.get(lease.port, lease.key, pathname, { timeout: 5000 });
    try {
      return JSON.parse(h.text);
    } catch {
      return {};
    }
  };
  // 서버가 아예 대답하지 않으면(두 번, 10초) 그것도 멈춘 것이다
  if (((await ask('/health')).loaded ?? (await ask('/health')).loaded) !== true) return false;
  let waited = false;
  for (const t0 = Date.now(); lease.alone() && (await ask('/status')).busy === true; waited = true) {
    if (signal && signal.aborted) break;
    if (Date.now() - t0 > stuckMs()) return false;
    onStatus('앞에서 멈춘 질문을 엔진이 정리하는 중…');
    await new Promise((r) => setTimeout(r, 500));
  }
  if (waited) onStatus('응답을 기다리는 중…');
  return true;
}

module.exports = { pick, start, alive, begin, answered, missed, _test: { forgive: () => (misses = 0) } };

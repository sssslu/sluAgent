// 진짜 Strata 엔진과 모델로 해 보기. 그래픽카드를 쓰고 30GB 를 받으므로 사용자에게 먼저 묻고 돌린다.
// 앱의 코드를 그대로 쓰되, 모든 것을 시험 폴더(%LOCALAPPDATA%\sluAgent-dev\strata)에 둔다.
//   node scripts/dev/try-strata.js pull              엔진 · 모델 · 그림을 읽는 파일을 받는다(끊기면 이어받는다)
//   node scripts/dev/try-strata.js run [빼는 것…]     올려서 재 본다. 빼는 것: --no-image --no-kill --no-orphan --no-stop --no-korean(각각 모델을 한 번 더 올린다)
//   node scripts/dev/try-strata.js clean             받은 것을 모두 지운다
//   MODEL=strata/…:… 로 다른 모델을 고른다. 결과와 주고받은 그대로의 스트림은 OUT(기본: 시험 폴더의 out)에 남긴다
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const Module = require('module');
const { spawn, execFileSync } = require('child_process');

const DEV = path.join(process.env.LOCALAPPDATA, 'sluAgent-dev', 'strata');
process.env.SLUAGENT_HOME = process.env.SLUAGENT_HOME || path.join(DEV, 'home');
process.env.OLLAMA_MODELS = path.join(DEV, 'none');
const OUT = process.env.OUT || path.join(DEV, 'out');
const MODEL = process.env.MODEL || 'strata/NemoChonk-Nano-95B-A7B:IQ2_XXS';
const [what = 'run', ...flags] = process.argv.slice(2);
// 설정(settings.js)이 쓰는 것만 있으면 된다
const { _load } = Module;
Module._load = (id, ...rest) => (id === 'electron' ? { safeStorage: { isEncryptionAvailable: () => false } } : _load(id, ...rest));

const engine = require('../../src/main/engine');
const strata = require('../../src/main/strata');
const runtime = require('../../src/main/strata/runtime');
const server = require('../../src/main/engine/server');
const api = require('../../src/main/strata/chat');

const GiB = 1024 ** 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const lines = [];
const log = (...a) => {
  const l = `[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${a.join(' ')}`;
  lines.push(l);
  console.log(l);
};
const g = (bytes) => (bytes / GiB).toFixed(1) + 'GiB';
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// 1초마다 그래픽카드와 RAM 을 본다 → { vram, util, watt, ram(남은 것) }
function watch() {
  const seen = { vram: 0, vramMax: 0, util: 0, watt: 0, ramMin: Infinity };
  const smi = spawn('nvidia-smi', ['--query-gpu=memory.used,utilization.gpu,power.draw', '--format=csv,noheader,nounits', '-l', '1'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  smi.on('error', () => {});
  let partial = '';
  smi.stdout.on('data', (d) => {
    const all = (partial + d).split('\n');
    partial = all.pop();
    for (const l of all) {
      const [vram, util, watt] = l.split(',').map(Number); // 카드가 여러 장이면 마지막 것(시험용이라 한 장만 본다)
      if (vram > 0) Object.assign(seen, { vram, util, vramMax: Math.max(seen.vramMax, vram), watt: Math.max(seen.watt, watt || 0) });
    }
  });
  const timer = setInterval(() => (seen.ramMin = Math.min(seen.ramMin, os.freemem())), 500);
  return { seen, stop: () => (clearInterval(timer), smi.kill()) };
}

// 앱 폴더 밖에 무엇을 쓰는지: 흔히 쓰는 자리들의 크기와 때
const OUTSIDE = ['%LOCALAPPDATA%\\Strata', '%APPDATA%\\Strata', '%USERPROFILE%\\.strata', '%USERPROFILE%\\.cache\\huggingface', '%USERPROFILE%\\.config\\strata', '%ProgramData%\\Strata', '%ProgramData%\\sluAgent-st', '%TEMP%'].map((p) => p.replace(/%(\w+)%/g, (_, k) => process.env[k]));
const outside = () => new Map(OUTSIDE.map((p) => [p, new Set(fs.existsSync(p) ? ['(폴더)', ...fs.readdirSync(p)] : [])]));

// 한 번 묻기 → { text, thinking, stats, toolCalls, first(첫 글자까지 ms) }
async function ask(messages, opts = {}, signal, onText = () => {}, onStatus = () => {}) {
  const t = Date.now();
  let [text, thinking, first] = ['', '', 0];
  let said = '';
  const r = await engine.chat(
    { model: MODEL, messages, ...opts },
    {
      onChunk: (c) => {
        first = first || Date.now() - t;
        text += c.content || '';
        thinking += c.thinking || '';
        onText(text, thinking);
      },
      onStatus: (s) => {
        onStatus(String(s));
        const plain = String(s).replace(/\d+/g, 'N');
        if (s && plain !== said) log('   · ' + s);
        said = plain;
      },
    },
    signal
  );
  return { text, thinking, first, ms: Date.now() - t, ...r };
}
const speed = (r) => `첫 글자 ${(r.first / 1000).toFixed(1)}초 · 읽기 ${r.stats.promptTokens}토큰 · 쓰기 ${r.stats.evalTokens}토큰 ${(r.stats.tokensPerSec || 0).toFixed(1)} tok/s · 끝 ${r.stats.doneReason}`;
// 한국어로 답하라고 했을 때 섞여 나온 한자 · 가나 · 깨진 글자
const odd = (s) => `한글 ${(s.match(/[가-힣]/g) || []).length} · 한자/가나 ${(s.match(/[\u3040-\u30ff\u4e00-\u9fff]/g) || []).length} · 깨짐 ${(s.match(/\ufffd/g) || []).length}`;

// 왼쪽 반은 빨강, 오른쪽 반은 파랑인 PNG. 크기는 앱이 보내는 가장 큰 사진과 같다
function png(w = 1536, h = 1152) {
  const crc = (b) => {
    let c = ~0;
    for (const x of b) for (let k = ((c ^= x), 0); k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    return ~c >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [len, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    len.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: w }, (_, x) => Buffer.from(x < w / 2 ? [220, 30, 30] : [30, 60, 220]))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(h).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}

// 앱을 거치지 않고 보내 받은 그대로를 파일로 남긴다(시험의 본보기로 쓴다)
async function tap(name, opts) {
  const lease = await server.acquire(MODEL, {});
  const body = JSON.stringify(api.bodyOf(lease, opts));
  const text = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: lease.port, method: 'POST', path: '/v1/chat/completions', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + lease.key } }, (res) => {
      let s = `HTTP ${res.statusCode}\n`;
      res.setEncoding('utf8');
      res.on('data', (d) => (s += d));
      res.on('end', () => resolve(s));
    });
    req.on('error', reject);
    req.end(body);
  });
  lease.release();
  fs.writeFileSync(path.join(OUT, name + '.request.json'), body);
  fs.writeFileSync(path.join(OUT, name + '.sse.txt'), text);
  return text;
}

const TOOLS = [{ type: 'function', function: { name: 'get_weather', description: '도시의 지금 날씨를 알려 준다', parameters: { type: 'object', properties: { city: { type: 'string', description: '도시 이름' } }, required: ['city'] } } }];
const user = (content, media) => ({ role: 'user', content, ...(media ? { media } : {}) });

async function run() {
  fs.mkdirSync(OUT, { recursive: true });
  const before = outside();
  const w = watch();
  await sleep(1500);
  log(`시작: 남은 RAM ${g(os.freemem())} / ${g(os.totalmem())} · 그래픽카드 ${w.seen.vram}MiB 사용 중`);
  const problems = [];
  const check = (name, ok, more = '') => {
    log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${more}`);
    if (!ok) problems.push(name);
  };
  const step = async (name, fn) => {
    log('── ' + name);
    try {
      await fn();
    } catch (e) {
      check(name, false, e.message + (e.detail ? ' | ' + e.detail : ''));
    }
  };

  let first;
  await step('올리고 첫 답', async () => {
    first = await ask([user('한국의 사계절을 두 문장으로 소개해 줘.')]);
    const [m] = await engine.loaded();
    log(`   올리는 데 ${(first.stats.loadMs / 1000).toFixed(1)}초 · ${speed(first)}`);
    log(`   그래픽카드 ${g(m.sizeVram)} · RAM ${g(m.sizeHost)} · SSD ${g(m.place ? m.place.ssd : 0)} · 컨텍스트 ${m.contextLength} · 실제 VRAM ${w.seen.vramMax}MiB(최대) · 남은 RAM 최소 ${g(w.seen.ramMin)}`);
    log('   답: ' + first.text.replace(/\s+/g, ' '));
    check('한국어로 답한다', /[가-힣]{2}/.test(first.text) && !/\ufffd/.test(first.text), odd(first.text + first.thinking));
    check('어디에 올렸는지 로그에서 읽는다', !!m.place);
  });
  await step('이어서 묻기(읽어 둔 것을 다시 쓰는가)', async () => {
    const r = await ask([user('한국의 사계절을 두 문장으로 소개해 줘.'), { role: 'assistant', content: first.text, thinking: first.thinking }, user('그중 가을만 한 문장으로.')]);
    log('   ' + speed(r) + ' · ' + r.text.replace(/\s+/g, ' ').slice(0, 200));
    check('빨리 답한다', r.first < 3000);
  });
  await step('짧은 질문 열 번: 끝나지 않는 답이 없는가', async () => {
    const got = [];
    for (const q of ['1부터 10까지 더하면? 숫자만.', '"네"라고만 해.', '안녕?', '한국의 수도는?', '사과를 영어로?', '물의 화학식은?', '오늘 기분이 별로야.', '3 곱하기 7은?', '고양이 울음소리를 흉내 내 봐.', '좋은 아침!']) got.push(await ask([user(q)]));
    log('   ' + got.map((r) => r.stats.evalTokens).join(' ') + ' 토큰 · ' + got[0].text.trim().slice(0, 40));
    check('모두 짧게 끝난다', /55/.test(got[0].text) && got.every((r) => r.stats.evalTokens < 1500 && r.text.trim()));
  });
  await step('생각 예산: 다 쓰면 답으로 넘어간다', async () => {
    process.env.SLUAGENT_THINK_BUDGET = '60';
    const r = await ask([user('소수가 무한히 많다는 것을 증명해 줘. 짧게.')]).finally(() => delete process.env.SLUAGENT_THINK_BUDGET);
    log('   ' + speed(r) + ` · 생각 ${r.thinking.length}자 · 답 ${r.text.length}자`);
    check('답이 나온다', r.text.trim().length > 20);
  });
  await step('도구', async () => {
    const q = [user('서울 날씨 알려 줘.')];
    const a = await ask(q, { tools: TOOLS });
    log('   ' + speed(a) + ' · ' + JSON.stringify(a.toolCalls));
    const [c] = a.toolCalls;
    check('도구를 부른다', !!c && c.name === 'get_weather' && /서울|seoul/i.test(JSON.stringify(c.args)) && !!c.engineId);
    const b = await ask([...q, { role: 'assistant', content: a.text, thinking: a.thinking, toolCalls: [{ id: 'c1', ...c }] }, { role: 'tool', name: c.name, callId: 'c1', content: '서울: 맑음, 영하 3도' }], { tools: TOOLS });
    log('   ' + speed(b) + ' · ' + b.text.replace(/\s+/g, ' ').slice(0, 200));
    check('결과로 답한다', /3/.test(b.text) && b.first < 3000);
  });
  await step('긴 글 읽기와 토큰 세기', async () => {
    const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'README.md'), 'utf8');
    const q = [user(doc + '\n\n위 글이 설명하는 프로그램의 이름만 답해.')];
    const lease = await server.acquire(MODEL, {});
    const n = await api.promptSize(lease, q, []);
    lease.release();
    const r = await ask(q);
    const seen = r.stats.promptTokens + 0;
    log(`   ${speed(r)} · 읽는 속도 ${(r.stats.promptTokens / (r.first / 1000)).toFixed(0)} tok/s · ${r.text.trim().slice(0, 60)}`);
    check('미리 센 토큰 수가 맞는다', Math.abs(n - seen) <= Math.max(16, seen * 0.02), `${n} / ${seen}`);
    check('글을 읽었다', /sluAgent/i.test(r.text));
  });
  await step('긴 대화를 이어 갈 때 앞의 것을 다시 읽지 않는가', async () => {
    const q = [user(fs.readFileSync(path.join(__dirname, '..', '..', 'README.md'), 'utf8').slice(0, 24000) + '\n\n위 글을 한 문장으로 요약해.')];
    const a = await ask(q);
    const b = await ask([...q, { role: 'assistant', content: a.text }, user('더 짧게.')]);
    log('   ' + speed(a) + '\n          → ' + speed(b));
    check('이어서 물으면 읽어 둔 것을 다시 쓴다', b.first < a.first / 2);
  });
  await step('넘치는 글', async () => {
    const e = await ask([user('가나다라마바사 '.repeat(20000))]).then(() => null, (x) => x);
    check('컨텍스트를 넘었다고 알린다', !!e && e.code === 'context' && e.promptTokens > 0, e ? `${e.message} | ${e.promptTokens} / ${e.ctx}` : '오류가 없다');
  });
  await step('중지', async () => {
    const ctrl = new AbortController();
    const t = Date.now();
    const e = await ask([user('아주 긴 옛날이야기를 해 줘.')], {}, ctrl.signal, (text, th) => text.length + th.length > 60 && ctrl.abort()).then(() => null, (x) => x);
    check('바로 멈춘다', !!e && e.name === 'AbortError', `${Date.now() - t}ms`);
    const r = await ask([user('고마워. "네"라고만 해.')]);
    check('멈춘 뒤에도 답한다', r.text.trim().length > 0, speed(r));
  });
  await step('긴 글을 읽다가 중지하면 엔진이 언제 놓는가', async () => {
    // 15초를 넘으면 앱이 모델을 새로 올린다(strata/server.js 의 alive): 그보다 오래 걸리면 그 한도를 늘려야 한다
    const text = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'main.js'), 'utf8').slice(0, 60000);
    for (const after of [1500, 4000]) {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), after);
      await ask([user(after + '\n' + text + '\n\n무엇을 하는 코드야?')], {}, ctrl.signal).catch(() => {});
      const lease = await server.acquire(MODEL, {});
      const t = Date.now();
      while (/"busy":\s*true/.test((await server.get(lease.port, lease.key, '/status')).text) && Date.now() - t < 120000) await sleep(100);
      lease.release();
      log(`   ${after}ms 뒤 중지 → ${Date.now() - t}ms 더 붙잡고 있었다`);
    }
  });
  await step('받은 그대로 남기기', async () => {
    await tap('plain', { messages: [user('안녕? 한 문장으로 인사해 줘.')] });
    await tap('tool', { messages: [user('부산 날씨 알려 줘.')], tools: TOOLS });
    await tap('overflow', { messages: [user('가나다라마바사 '.repeat(20000))] });
    log('   ' + OUT);
  });
  if (!flags.includes('--no-kill')) {
    await step('엔진 본체가 죽었을 때', async () => {
      const kid = server.pids()[1];
      check('본체의 PID 를 안다', kid > 0, String(server.pids()));
      if (!kid) return;
      process.kill(kid);
      await sleep(1500);
      const r = await ask([user('"네"라고만 해.')]);
      check('새로 올려서 답한다', r.text.trim().length > 0 && r.stats.loadMs > 0, `다시 올리는 데 ${(r.stats.loadMs / 1000).toFixed(1)}초(파일이 메모리에 남아 있을 때)`);
    });
  }
  if (!flags.includes('--no-image')) {
    await step('그림', async () => {
      const picture = () => ({ image: true, w: 1536, h: 1152, url: 'data:image/png;base64,' + png().toString('base64') });
      const q = user('이 그림의 왼쪽과 오른쪽은 각각 무슨 색이야?', [picture()]);
      const r = await ask([q], {}, undefined, () => {}, (s) => /그림을 읽는 중/.test(s) && Object.assign(w.seen, { ramMin: Infinity, vramMax: 0 }));
      const lease = await server.acquire(MODEL, { vision: true });
      lease.release();
      log(`   그림을 읽는 곳: ${lease.eyes} · 실제 VRAM 최대 ${w.seen.vramMax}MiB`);
      log(`   그림을 볼 수 있게 다시 올리는 데 ${(r.stats.loadMs / 1000).toFixed(1)}초 · ${speed(r)} · ${r.text.replace(/\s+/g, ' ').slice(0, 200)}`);
      log(`   그림을 읽는 동안 남은 RAM 최소 ${g(w.seen.ramMin)} (1GiB 아래로 내려가면 그림용 여유를 더 늘려야 한다)`);
      check('색을 맞힌다', /빨|적색|붉/.test(r.text) && /파|청색|푸/.test(r.text));
      check('어림한 토큰 수(1536x1152)가 맞는다', Math.abs(r.stats.promptTokens - 2352) < 300, String(r.stats.promptTokens));
      const next = await ask([q, { role: 'assistant', content: r.text, thinking: '…' }, user('두 색을 섞으면?')]);
      check('이어서 물으면 읽어 둔 그림을 다시 쓴다', next.first < 3000, speed(next));
      // 여러 장: 조용한 동안 서버가 엔진을 끊지 않는가. 읽는 도중에 중지하면 다음 질문은 얼마나 기다리는가
      const ctrl = new AbortController();
      const t = Date.now();
      const many = ask([user('세 그림이 같아?', [picture(), picture(), picture()])], {}, ctrl.signal).then(() => 'ok', (e) => e.name);
      setTimeout(() => ctrl.abort(), 5000);
      log(`   세 장을 읽다가 5초 뒤 중지: ${await many} (${Date.now() - t}ms)`);
      const after = Date.now();
      const n = await ask([user('"네"라고만 해.')]);
      check('중지한 뒤 다음 질문에 답한다', n.text.trim().length > 0, `${((Date.now() - after) / 1000).toFixed(1)}초 뒤 · 새로 올림 ${n.stats.loadMs > 0}`);
    });
  }
  await step('내리기', async () => {
    const pids = server.pids();
    const ram = os.freemem();
    const t = Date.now();
    await engine.unload(MODEL);
    check('프로세스가 모두 사라진다', !pids.some(alive), `${Date.now() - t}ms · PID ${pids}`);
    await sleep(2000);
    log(`   남은 RAM ${g(ram)} → ${g(os.freemem())} · 그래픽카드 ${w.seen.vram}MiB`);
  });
  if (!flags.includes('--no-stop')) {
    await step('올리는 중에 중지하고 바로 다시', async () => {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(), 6000);
      const ram = os.freemem();
      const e = await ask([user('"네"라고만 해.')], {}, ctrl.signal).then(() => null, (x) => x);
      const pids = server.pids();
      // 강제로 끝낸 뒤 그래픽카드 메모리가 언제 비는가(늦으면 바로 올리는 llama.cpp 가 자리가 없는 줄 안다)
      const card = [];
      for (let i = 0; i < 8; i++) card.push(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8', windowsHide: true }).trim()) && (await sleep(300));
      log(`   ${e && e.name} · 남은 프로세스 ${pids} · 남은 RAM ${g(ram)} → ${g(os.freemem())} · 그래픽카드(0.3초마다) ${card.join(' ')} MiB`);
      const r = await ask([user('"네"라고만 해.')]);
      const conf = JSON.parse(fs.readFileSync(path.join(process.env.SLUAGENT_HOME, 'st', 'run', 'server.json'), 'utf8'));
      check('곧바로 다시 올라간다', r.text.trim().length > 0, `${(r.stats.loadMs / 1000).toFixed(1)}초 · ${JSON.stringify(conf.env)} ${conf.user_args}`);
      await engine.unload(MODEL);
    });
  }
  if (!flags.includes('--no-korean')) {
    await step('사용자 이름이 한글인 PC(파일은 이어서 쓴다)', async () => {
      const root = path.join(os.tmpdir(), 'sluAgent-try-' + process.pid);
      const home = path.join(root, '홍 길동', 'home');
      const from = path.join(process.env.SLUAGENT_HOME, 'st');
      for (const e of fs.readdirSync(from, { recursive: true, withFileTypes: true })) {
        const file = path.join(e.parentPath, e.name);
        const rel = path.relative(from, file);
        if (!e.isFile() || !/^(ctl|e|models|list|marks)[\\/]/.test(rel) || /tokenizer-serve/.test(rel)) continue;
        fs.mkdirSync(path.dirname(path.join(home, 'st', rel)), { recursive: true });
        fs.linkSync(file, path.join(home, 'st', rel));
      }
      fs.mkdirSync(path.join(root, 'pd'), { recursive: true }); // 영문 경로를 만드는 곳(진짜는 C:\ProgramData)
      const kid = spawn(process.execPath, [__filename, 'child', 'picture'], { env: { ...process.env, SLUAGENT_HOME: home, OUT: path.join(root, 'out'), ProgramData: path.join(root, 'pd') }, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
      let text = '';
      kid.stdout.on('data', (d) => (text += d));
      while (!/PIDS .*\n/.test(text) && kid.exitCode === null) await sleep(300);
      log('   ' + text.trim().split('\n').slice(-3).join(' | ').slice(0, 400));
      check('한글 경로에서도 그림까지 된다', /SAID .*(빨|붉|적)/.test(text));
      kid.kill();
      await sleep(8000);
      execFileSync('cmd', ['/c', 'rd', '/s', '/q', root]);
    });
  }
  if (!flags.includes('--no-orphan')) {
    await step('앱이 갑자기 사라졌을 때', async () => {
      const kid = spawn(process.execPath, [__filename, 'child'], { env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
      let text = '';
      kid.stdout.on('data', (d) => (text += d));
      while (!/PIDS .*\n/.test(text) && kid.exitCode === null) await sleep(300);
      const pids = ((/PIDS (.*)/.exec(text) || [])[1] || '').split(',').map(Number).filter(Boolean);
      kid.kill();
      const t = Date.now();
      while (pids.some(alive) && Date.now() - t < 60000) await sleep(200);
      check('엔진이 스스로 끝난다', pids.length > 1 && !pids.some(alive), `${Date.now() - t}ms · PID ${pids}`);
    });
  }
  const after = outside();
  for (const p of OUTSIDE) {
    const made = [...after.get(p)].filter((n) => !before.get(p).has(n));
    if (made.length) log(`   앱 폴더 밖에 새로 생긴 것(다른 프로그램의 것일 수 있다): ${p} → ${made.join(' · ').slice(0, 400)}`);
  }
  w.stop();
  log(problems.length ? '문제: ' + problems.join(' · ') : '모두 됐다');
  fs.writeFileSync(path.join(OUT, 'run.log'), lines.join('\n') + '\n');
  fs.copyFileSync(path.join(process.env.SLUAGENT_HOME, 'st', 'run', 'engine.log'), path.join(OUT, 'engine.log'));
}

async function pull() {
  let told = 0;
  const say = (p) => {
    if (Date.now() - told < 5000 && p.phase === 'download') return;
    told = Date.now();
    log(`${p.phase} ${(p.percent || 0).toFixed(1)}% ${g(p.completed || 0)} / ${g(p.total || 0)}`);
  };
  log('이 PC: ' + JSON.stringify(await runtime.probe('nemochonk')));
  await strata.pull(MODEL, say);
  if (!flags.includes('--no-image')) await strata.visionPull(MODEL, say);
  log('다 받았다: ' + JSON.stringify(await strata.list()));
}

(async () => {
  if (what === 'child') {
    const eyes = process.argv[3] === 'picture' ? [{ image: true, w: 1536, h: 1152, url: 'data:image/png;base64,' + png().toString('base64') }] : null;
    const r = await ask([eyes ? user('왼쪽은 무슨 색이야?', eyes) : user('"네"라고만 해.')]);
    console.log('SAID ' + r.text.replace(/\s+/g, ' '));
    console.log('PIDS ' + server.pids());
    return setInterval(() => {}, 1000);
  }
  if (what === 'pull') await pull();
  else if (what === 'clean') execFileSync('cmd', ['/c', 'rd', '/s', '/q', DEV]);
  else await run();
  await engine.shutdown();
  process.exit(0);
})().catch(async (e) => {
  console.error(e);
  await engine.shutdown().catch(() => {});
  process.exit(1);
});

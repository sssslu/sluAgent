// 앱이 얼마나 빠르고 가벼운지 잰다(창 없이 · 가짜 엔진 · 인터넷과 GPU 를 쓰지 않는다). 고치기 전과 뒤를 견줄 때 쓴다.
//   node scripts/dev/perf.js <이름표> [--runs 3] [--chats 400] [--images 1500] [--idle 8] [--out 결과.json]
//   APP_EXE=<win-unpacked 의 exe> 를 주면 묶은 앱으로 잰다
// 오래 쓴 PC 를 흉내 낸다: 대화 400개, 메시지 200개짜리 긴 대화 하나, 만든 그림 1500장, 모델 하나.
// 재는 것: 켜지는 시간(프로세스가 뜬 때부터), 가만히 둘 때의 CPU 와 메모리(앱이 띄운 것까지 모두), 화면마다 걸리는 시간.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const args = process.argv.slice(2);
const TAG = args[0] || 'perf';
const opt = (n, d) => (args.includes('--' + n) ? args[args.indexOf('--' + n) + 1] : d);
const RUNS = Number(opt('runs', 3));
const CHATS = Number(opt('chats', 400));
const IMAGES = Number(opt('images', 1500));
const IDLE = Number(opt('idle', 8));
let PORT = Number(opt('port', 9471)); // 켤 때마다 하나씩 올린다: 막 끝난 앱의 포트는 곧바로 못 쓰기도 한다
const HF = PORT + 2000;
const DEV = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'ui');
const PROFILE = path.join(DEV, 'profile-perf-' + TAG);
const HOME = path.join(DEV, 'home-perf-' + TAG);
const MODEL = 'hf.co/mock/blind:Q4_K_M';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const say = (t) => process.stderr.write(`[${((Date.now() - T0) / 1000).toFixed(1)}초] ${t}\n`);
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

// ---------- 씨앗 ----------
const CODE = '```js\nfunction total(list) {\n  let sum = 0;\n  for (const x of list) sum += x.price * x.count;\n  return sum;\n}\n```';
const ANSWER = (i) => `## ${i}번째 답\n\n**요점**은 이렇습니다. 값이 바뀔 때마다 다시 셈하지 않고, 바뀐 것만 고칩니다.\n\n1. 먼저 목록을 읽습니다.\n2. 합계를 \`total()\` 로 구합니다.\n3. 화면에 적습니다.\n\n${CODE}\n\n| 항목 | 값 |\n|---|---|\n| 하나 | ${i} |\n| 둘 | ${i * 2} |\n\n${'설명을 조금 더 붙입니다. '.repeat(3)}`;
function seedChats() {
  const dir = path.join(PROFILE, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const put = (title, n, at) => {
    const id = crypto.randomUUID();
    const messages = [];
    for (let i = 0; i < n; i++) messages.push(i % 2 ? { role: 'assistant', content: ANSWER(i), at, stats: { evalCount: 200, tokensPerSec: 50 } } : { role: 'user', content: `${i}번째 질문입니다. 합계를 구하는 법을 알려 주세요.`, at });
    fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, model: MODEL, title, createdAt: at, updatedAt: at, system: '', numCtx: 0, think: null, agent: { enabled: false, cwd: '', web: false }, messages }));
    return id;
  };
  for (let i = 0; i < CHATS; i++) put(`지난 대화 ${i}`, 6, now - (i + 2) * 3600e3);
  return put('아주 긴 대화', 200, now - 3600e3); // 가짜 모델의 컨텍스트(32K)에 들어가야 답을 받아 볼 수 있다
}

// ---------- 앱 ----------
let mock = null;
function launch() {
  const t0 = Date.now();
  PORT++;
  // launch-ui.sh 와 같은 모양으로 바로 띄운다(bash 를 거치면 바쁜 PC 에서 가끔 돌아오지 않는다): 가짜 엔진, 창 없이, 소리 없이
  const fake = (f) => JSON.stringify([path.join(__dirname, f)]);
  const env = { ...process.env, SLUAGENT_HOME: HOME, OLLAMA_MODELS: path.join(HOME, 'none'), OLLAMA_CONTEXT_LENGTH: '', OLLAMA_KV_CACHE_TYPE: '', SLUAGENT_HF_BASE: `http://127.0.0.1:${HF}`, SLUAGENT_NO_RECS: '1', SLUAGENT_UPDATE_DRYRUN: '1' };
  Object.assign(env, { SLUAGENT_ENGINE_EXE: process.execPath, SLUAGENT_ENGINE_PREARGS: fake('fake-engine.js'), FAKE_LOAD_MS: '50', FAKE_CHAT_MS: '4' });
  Object.assign(env, { SLUAGENT_MEDIA_EXE_SD: process.execPath, SLUAGENT_MEDIA_PREARGS_SD: fake('fake-sd.js'), SLUAGENT_MEDIA_EXE_AUDIO: process.execPath, SLUAGENT_MEDIA_PREARGS_AUDIO: fake('fake-audio.js') });
  delete env.ELECTRON_RUN_AS_NODE;
  const quiet = ['--disable-gpu', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling', '--disable-features=CalculateNativeWinOcclusion', '--mute-audio'];
  spawn(path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'), ['.', '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE, '--hidden', ...quiet], { cwd: ROOT, env, detached: true, stdio: 'ignore' }).unref();
  return t0;
}
async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)));
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiting.has(m.id)) waiting.get(m.id)(m), waiting.delete(m.id);
  };
  const send = (method, params = {}) => new Promise((res) => (waiting.set(++id, res), ws.send(JSON.stringify({ id, method, params }))));
  const run = async (body) => {
    const r = await send('Runtime.evaluate', { expression: `(async () => { ${HELP} ${body} })()`, awaitPromise: true, returnByValue: true });
    if (r.error) throw new Error(r.error.message); // 화면이 아직 바뀌는 중
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
    return r.result?.result?.value;
  };
  const metrics = async () => Object.fromEntries((await send('Performance.getMetrics')).result.metrics.map((m) => [m.name, m.value]));
  return { send, run, metrics, close: () => ws.close() };
}
const HELP = `const w = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const until = async (f, ms = 20000) => { for (const t = performance.now(); performance.now() - t < ms; ) { const v = f(); if (v) return v; await w(4); } throw new Error('기다리다 끝남: ' + f); };
const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
const timed = async (f) => { const t = performance.now(); await f(); await frame(); return Math.round((performance.now() - t) * 10) / 10; };`;
async function page() {
  for (const t = Date.now(); ; ) {
    if (Date.now() - t > 30000) throw new Error('앱이 뜨지 않는다');
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const p = list.find((t) => t.type === 'page' && !/devtools/.test(t.url));
      if (p) return await connect(p.webSocketDebuggerUrl);
    } catch {}
    await wait(25);
  }
}
async function quit(p) {
  await p.run('setTimeout(() => window.close(), 20); return 1').catch(() => {});
  p.close();
  const t = Date.now();
  while (fs.existsSync(path.join(PROFILE, 'lockfile')) && Date.now() - t < 20000) await wait(50); // 앱이 끝나면 없어진다
  await wait(300);
  return Date.now() - t;
}

// 켜지는 중에는 화면이 한 번 바뀌어 묻던 것이 끊긴다: 다시 묻는다
async function again(p, body) {
  for (let i = 0; ; i++) {
    try {
      const v = await p.run(body);
      if (v !== undefined) return v;
    } catch (e) {
      if (i > 40) throw e;
    }
    await wait(25);
  }
}

// 앱과 앱이 띄운 것 모두: 지금까지 쓴 CPU(초)와 메모리(MB)
function tree() {
  const ps = `$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine, WorkingSetSize, PrivatePageCount, UserModeTime, KernelModeTime
$root = $all | Where-Object { $_.CommandLine -like '*profile-perf-${TAG}*' -and $_.CommandLine -notlike '*--type=*' -and $_.Name -notlike 'bash*' -and $_.Name -notlike 'powershell*' } | Select-Object -First 1
$ids = New-Object System.Collections.Generic.HashSet[int]; [void]$ids.Add([int]$root.ProcessId)
do { $n = $ids.Count; foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId)) { [void]$ids.Add([int]$p.ProcessId) } } } while ($ids.Count -ne $n)
$all | Where-Object { $ids.Contains([int]$_.ProcessId) } | ForEach-Object { $k = if ($_.CommandLine -match '--type=([a-z-]+)') { $matches[1] } elseif ($_.ProcessId -eq $root.ProcessId) { 'main' } else { $_.Name }; '{0}|{1}|{2}|{3}|{4}' -f $_.ProcessId, $k, [math]::Round(($_.UserModeTime + $_.KernelModeTime) / 1e7, 3), [math]::Round($_.WorkingSetSize / 1MB), [math]::Round($_.PrivatePageCount / 1KB / 1024) }`;
  const text = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  return text.split(/\r?\n/).filter(Boolean).map((l) => {
    const [pid, kind, cpu, ws, priv] = l.split('|');
    return { pid, kind, cpu: Number(cpu), ws: Number(ws), priv: Number(priv) };
  });
}
// 가만히 두고 IDLE 초 동안 쓴 CPU: 한 코어의 몇 %인가(종류마다)
async function idle() {
  say('가만히 두기');
  const a = tree();
  const t = Date.now();
  await wait(IDLE * 1000);
  const b = tree();
  const secs = (Date.now() - t) / 1000;
  const out = {};
  for (const p of b) {
    const before = a.find((x) => x.pid === p.pid);
    const used = p.cpu - (before ? before.cpu : 0);
    out[p.kind] = Math.round(((out[p.kind] || 0) + (used / secs) * 100) * 100) / 100;
  }
  out.all = Math.round(Object.values(out).reduce((x, y) => x + y, 0) * 100) / 100;
  return { cpuPercent: out, memoryMB: { ws: b.reduce((n, p) => n + p.ws, 0), private: b.reduce((n, p) => n + p.priv, 0), byKind: b.map((p) => `${p.kind} ${p.priv}`).join(' · ') } };
}

(async () => {
  if (fs.existsSync(PROFILE) || fs.existsSync(HOME)) throw new Error('새 이름표를 쓰세요(이미 있다): ' + TAG);
  mock = spawn(process.execPath, [path.join(__dirname, 'attach-mock.js'), String(HF), '1'], { stdio: 'ignore' });
  const out = { tag: TAG, at: new Date().toISOString(), chats: CHATS, images: IMAGES };
  try {
    seedChats();
    const seed = path.join(DEV, `perf-images-${IMAGES}`); // 그림 만들기는 1분쯤 걸린다: 한 번 만들어 두고 복사해 쓴다
    if (IMAGES && !fs.existsSync(path.join(seed, 'done'))) {
      say('그림 만들기(처음 한 번)');
      spawnSync(process.execPath, [path.join(__dirname, 'seed-gallery.js'), seed, String(IMAGES)], { stdio: 'ignore' });
      fs.writeFileSync(path.join(seed, 'done'), '');
    }
    fs.mkdirSync(HOME, { recursive: true });
    if (IMAGES) fs.cpSync(seed, HOME, { recursive: true });
    say('준비');
    // 모델 하나를 받아 둔다(재지 않는다)
    launch();
    let p = await page();
    await again(p, `await until(() => window.api); await window.api.models.pull('${MODEL}'); await until(() => $('.model-card .btn.primary'), 30000); return 1`);
    await quit(p);

    // ---- 켜기 ----
    say('켜기');
    const starts = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = launch();
      p = await page();
      const at = await again(p, `await until(() => $('.model-card .btn.primary')); const card = Date.now();
        await until(() => $$('.rec').length > 5); const list = Date.now();
        await until(() => $('.rt-pc')?.textContent); const hw = Date.now();
        const paint = performance.getEntriesByName('first-contentful-paint')[0];
        return { card, list, hw, page: performance.timeOrigin, paint: performance.timeOrigin + (paint ? paint.startTime : 0) }`);
      starts.push({ page: at.page - t0, paint: at.paint - t0, card: at.card - t0, list: at.list - t0, hw: at.hw - t0 });
      if (i < RUNS - 1) await quit(p);
    }
    out.startMs = Object.fromEntries(['page', 'paint', 'card', 'list', 'hw'].map((k) => [k, Math.round(median(starts.map((s) => s[k])))]));

    // ---- 가만히 두기: 첫 화면 ----
    await wait(4000);
    out.idleHome = await idle();

    // ---- 화면마다 ----
    await p.send('Performance.enable');
    const cost = async (name, body) => {
      say(name);
      const a = await p.metrics();
      const ms = await p.run(body);
      const b = await p.metrics();
      out.ops = out.ops || {};
      out.ops[name] = { ms, busyMs: Math.round((b.TaskDuration - a.TaskDuration) * 1000), script: Math.round((b.ScriptDuration - a.ScriptDuration) * 1000), layout: Math.round((b.LayoutDuration + b.RecalcStyleDuration - a.LayoutDuration - a.RecalcStyleDuration) * 1000), nodes: b.Nodes };
    };
    const type = (text) => `const i = $('.rec-search-input'); return await timed(async () => { for (const c of '${text}') { i.value += c; i.dispatchEvent(new Event('input', { bubbles: true })); await w(30); } await w(180); });`;
    await cost('순위에서 이름 찾기(5자)', type('gemma'));
    await cost('찾기 지우기', `const i = $('.rec-search-input'); return await timed(async () => { i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); await w(150); });`);
    await cost('필터 펴고 고르기', `return await timed(async () => { $('.filter-toggle').click(); await frame(); $('[data-facet="size:m"]').click(); await frame(); $('[data-facet="size:m"]').click(); await frame(); $('.filter-toggle').click(); });`);
    for (const k of ['image', 'video', 'audio', 'chat']) await cost('탭: ' + k, `return await timed(async () => { $('.kind-tabs [data-kind=${k}]').click(); await until(() => $('.kind-tabs [data-kind=${k}]')?.classList.contains('on') && $$('.rec').length > 3); });`);
    await cost('대화 화면 열기', `return await timed(async () => { $('.model-card .btn.primary').click(); await until(() => $$('.session').length > 3); });`);
    await cost('대화 목록 다시 그리기(한 번)', `const t = performance.now(); for (let n = 0; n < 10; n++) $('.scope-btn.on').click(); const ms = (performance.now() - t) / 10; await frame(); return Math.round(ms * 10) / 10;`);
    await cost('긴 대화 열기(200개)', `const s = $$('.session').find((e) => e.textContent.includes('아주 긴 대화')); return await timed(async () => { (s.querySelector('.session-main') || s).click(); await until(() => $$('.chat:not([hidden]) .msg').length >= 100); });`);
    await cost('긴 대화에서 글 적기(40자)', `const i = $('.chat:not([hidden]) .composer-input'); return await timed(async () => { for (let n = 0; n < 40; n++) { i.value += '가'; i.dispatchEvent(new Event('input', { bubbles: true })); await w(8); } });`);
    await cost('긴 대화에서 답 받기(6천 자)', `const c = $('.chat:not([hidden])'), i = $('.composer-input', c), last = () => $$('.msg', c).at(-1); i.value = '따라 해: ' + ${JSON.stringify(ANSWER(7).repeat(12).slice(0, 6000))}; i.dispatchEvent(new Event('input', { bubbles: true })); const ms = await timed(async () => { $('.btn.primary.send', c).click(); await until(() => $('.btn.danger.send', c) && !$('.btn.danger.send', c).hidden, 5000); await until(() => $('.btn.danger.send', c).hidden, 40000); }); if (last().innerText.length < 3000) throw new Error('답이 짧다: ' + last().innerText.slice(0, 200)); return ms;`);
    await wait(2500);
    out.idleChat = await idle();
    await cost('다른 대화로', `const s = $$('.session').find((e) => e.textContent.includes('지난 대화 3')); return await timed(async () => { (s.querySelector('.session-main') || s).click(); await until(() => $$('.chat:not([hidden]) .msg').length === 6); });`);
    await cost('긴 대화로 돌아오기', `const s = $$('.session').find((e) => e.textContent.includes('아주 긴 대화') || e.classList.contains('open') && !e.classList.contains('active')); return await timed(async () => { (s.querySelector('.session-main') || s).click(); await until(() => $$('.chat:not([hidden]) .msg').length > 100); });`);
    await cost('목록으로 나오기', `return await timed(async () => { $$('button').find((b) => b.textContent.includes('모델 목록')).click(); await until(() => $('.home') && $$('.rec').length > 5); });`);
    out.quitMs = await quit(p);

    // ---- 본체의 일(창 없이): 대화 목록 · 갤러리 ----
    const node = (body) => JSON.parse(execFileSync(process.execPath, ['-e', body], { encoding: 'utf8', env: { ...process.env, SLUAGENT_HOME: HOME }, cwd: ROOT }));
    out.main = {
      '대화 목록 읽기(ms)': node(`const s=require('./src/main/sessions');s.init(${JSON.stringify(PROFILE)});const t=performance.now();s.list().then((l)=>{const a=performance.now()-t;const t2=performance.now();s.list().then(()=>console.log(JSON.stringify({n:l.length,first:Math.round(a),again:Math.round((performance.now()-t2)*10)/10})))})`),
      '만든 그림 목록(ms)': node(`const o=require('./src/main/media/outputs');const f=o.list||o.query;const t=performance.now();Promise.resolve(f('image',{limit:60})).then((r)=>{const a=performance.now()-t;const t2=performance.now();Promise.resolve(f('image',{limit:60})).then(()=>console.log(JSON.stringify({total:r.total,first:Math.round(a),again:Math.round((performance.now()-t2)*10)/10})))})`),
    };
  } catch (e) {
    await page().then(quit).catch(() => {}); // 재다가 그만둔 앱을 남기지 않는다
    throw e;
  } finally {
    mock.kill();
  }
  const text = JSON.stringify(out, null, 1);
  if (opt('out', '')) fs.writeFileSync(opt('out', ''), text);
  console.log(text);
})().catch((e) => {
  console.log('ERR', e.stack || e);
  if (mock) mock.kill();
  process.exit(1);
});

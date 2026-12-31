// 확인: 대화에 붙인 그림 · 영상 장면 · 파일 — 저장, 보낼 메시지 만들기, 컨텍스트에 맞춰 줄이기, 엔진 요청 형식,
// 그림을 읽는 파일(mmproj) 받기, 그림이 있을 때만 그것까지 올리기. 가짜 엔진과 가짜 서버로 하고 GPU 를 쓰지 않는다.
//   node scripts/dev/test-attach.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'attach-test-' + process.pid);
fs.mkdirSync(tmp, { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
process.env.SLUAGENT_ENGINE_EXE = process.execPath;
process.env.SLUAGENT_ENGINE_PREARGS = JSON.stringify([path.join(__dirname, 'fake-engine.js')]);
process.env.SLUAGENT_FAKE_HW = path.join(tmp, 'hw.json');
fs.writeFileSync(process.env.SLUAGENT_FAKE_HW, JSON.stringify({ gpus: [{ name: 'Test GPU', vendor: 'nvidia', vramMB: 16384 }], ramMB: 32768, cpu: { name: 'Test CPU', cores: 8, threads: 16 } }));
process.env.FAKE_CHAT_LOG = path.join(tmp, 'chat.log');
process.env.FAKE_STARTS = path.join(tmp, 'starts.log');
for (const k of ['FAKE_LOAD_MS', 'FAKE_OOM_ABOVE', 'FAKE_CTX', 'FAKE_MM_BAD', 'SLUAGENT_THINK_BUDGET', 'SLUAGENT_ENGINE_ARGS', 'OLLAMA_CONTEXT_LENGTH', 'OLLAMA_KV_CACHE_TYPE']) delete process.env[k];

const settings = require('../../src/main/settings');
settings.init(path.join(tmp, 'user'));
const att = require('../../src/main/attachments');
const sessions = require('../../src/main/sessions');
const { buildMessages, shrinkFiles } = require('../../src/main/messages');
const chatApi = require('../../src/main/engine/chat');
const Think = require('../../src/main/engine/think');
const mock = require('./attach-mock');

const JPG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const SID = 'aaaaaaaa-0000-4000-8000-000000000001';
const MODE = { files: false, web: false };
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : []);
const lastChat = () => JSON.parse(lines(process.env.FAKE_CHAT_LOG).pop());
const tests = [];
const ok = (name, fn) => tests.push([name, fn]);
const img = (name, data = JPG) => ({ kind: 'image', name, data: new Uint8Array(data), w: 100, h: 50 });

ok('저장: 그림 · 영상 장면 · 글을 대화 폴더에 두고, 이름만 돌려준다', async () => {
  att.init(tmp);
  const r = await att.save(SID, [img('사진"<b>.png', PNG), { kind: 'video', name: 'v.mp4', seconds: 9.96, frames: [{ data: new Uint8Array(JPG), w: 640, h: 360, t: 1.25 }, { data: new Uint8Array(JPG), w: 640, h: 360, t: 70 }] }, { kind: 'file', name: 'a.pdf', format: 'PDF', text: '본문', total: 9, pages: 3 }]);
  assert.strictEqual(r[0].name, '사진  b .png', '글 속 태그로 읽힐 글자는 이름에서 뺀다');
  assert.ok(/^[a-f0-9]{24}\.png$/.test(r[0].file) && r[0].w === 100);
  assert.deepStrictEqual([r[1].seconds, r[1].frames.map((f) => f.t)], [10, [1.3, 70]]);
  assert.deepStrictEqual([r[2].format, r[2].chars, r[2].total, r[2].pages], ['PDF', 2, 9, 3]);
  assert.strictEqual(fs.readdirSync(path.join(tmp, 'attachments', SID)).length, 4);
  assert.strictEqual((await att.read(SID, r[2].file)).toString(), '본문');
  assert.ok(!JSON.stringify(r).includes('본문'), '대화 파일에 글을 넣지 않는다');
});
ok('저장: 잘못된 것이 하나라도 있으면 아무것도 남기지 않는다. 경로를 벗어난 이름은 거절한다', async () => {
  const id = SID.replace(/1$/, '2');
  const dir = path.join(tmp, 'attachments', id);
  await assert.rejects(() => att.save(id, [img('a.jpg'), img('b.jpg', Buffer.from('not an image'))]), /그림을 읽지 못/);
  await assert.rejects(() => att.save(id, [img('a.jpg'), { kind: 'file', name: 'x', text: ' ' }]), /안에 글이 없는/);
  await assert.rejects(() => att.save(id, [{ kind: 'video', name: 'x', frames: [] }]), /장면/);
  await assert.rejects(() => att.save(id, Array(11).fill(img('a.jpg'))), /10개/);
  assert.deepStrictEqual(fs.readdirSync(dir), []);
  await assert.rejects(async () => att.read(SID, '../../hw.json'), /잘못된 첨부/);
  await assert.rejects(async () => att.read('../..', 'a'.repeat(24) + '.jpg'), /잘못된/);
  await att.removeAll(id);
  assert.ok(!fs.existsSync(dir));
});

const F = (file, name = file) => ({ kind: 'file', name, file, format: 'TXT', chars: 1, total: 1 });
ok('보낼 메시지: 파일 글은 질문 앞에, 그림과 장면은 차례대로', () => {
  const s = {
    agent: {},
    messages: [
      { role: 'user', content: '요약해', attachments: [F('t1', '보고서.txt'), { kind: 'image', name: 'a.jpg', file: 'i1', w: 10, h: 10 }, { kind: 'image', name: 'b.jpg', file: 'i2', w: 10, h: 10 }] },
      { role: 'assistant', content: '네' },
      { role: 'user', content: '', attachments: [{ kind: 'video', name: 'v.mp4', seconds: 65, frames: [{ file: 'f1', t: 0.5 }, { file: 'f2', t: 64 }] }] },
    ],
  };
  const m = buildMessages(s, MODE, { texts: new Map([['t1', '가나다라마바사']]) });
  assert.strictEqual(m[0].content, '<attached_file name="보고서.txt">\n가나다라마바사\n</attached_file>\n\n요약해');
  assert.deepStrictEqual(m[0].media.map((p) => p.image || p.text), ['Image 1 ("a.jpg"):', 'i1', 'Image 2 ("b.jpg"):', 'i2']);
  assert.strictEqual(m[2].content, '');
  assert.deepStrictEqual(m[2].media.slice(1).map((p) => p.image || p.text), ['[0:00]', 'f1', '[1:04]', 'f2']);
  assert.ok(/2 still frames/.test(m[2].media[0].text));
  const brief = buildMessages({ agent: {}, messages: [{ role: 'user', content: '', attachments: [{ kind: 'video', name: 'v', seconds: 1.2, frames: [{ file: 'f1', t: 0.2 }, { file: 'f2', t: 0.6 }] }] }] }, MODE);
  assert.deepStrictEqual(brief[0].media.slice(1).map((p) => p.image || p.text), ['[0.2s]', 'f1', '[0.6s]', 'f2'], '짧은 영상은 소수점까지');
  // 줄일 때: 파일은 앞부분만(잘렸다고 적는다), 예전 그림은 이름만
  const cut = buildMessages(s, MODE, { texts: new Map([['t1', '가나다라마바사']]), fileCap: 3, lastMediaOnly: true });
  assert.ok(cut[0].content.includes('\n가나다\n') && /first 3 of 7 characters/.test(cut[0].content) && /"b.jpg" was attached/.test(cut[0].content));
  assert.ok(!cut[0].media && cut[2].media.length === 5);
  // 답 없이 끝난 차례 뒤에 다시 보내 사용자 메시지가 이어지면 그림도 함께 합친다
  const two = buildMessages({ agent: {}, messages: [s.messages[2], s.messages[0]] }, MODE, { texts: new Map() });
  assert.ok(two.length === 1 && two[0].media.length === 9 && /no longer available/.test(two[0].content));
  // 이모지 가운데서 자르지 않는다
  const e = buildMessages({ agent: {}, messages: [{ role: 'user', content: 'q', attachments: [F('t')] }] }, MODE, { texts: new Map([['t', '가😀나다']]), fileCap: 2 });
  assert.ok(e[0].content.includes('\n가\n'));
  // 붙인 것이 없는 대화는 예전과 똑같다
  assert.deepStrictEqual(buildMessages({ agent: {}, messages: [{ role: 'user', content: 'hi' }] }, MODE), [{ role: 'user', content: 'hi' }]);
});
ok('파일 줄이기: 넘친 만큼만, 긴 파일부터', () => {
  // 20000자 = 10000토큰, 한계 8192 → 70%(5734)에 맞춘다
  const cap = shrinkFiles([20000], 0, 10000, 8192, 20000);
  assert.ok(cap > 10500 && cap < 11500, String(cap));
  // 짧은 파일은 그대로 두고 긴 것만 자른다
  const two = shrinkFiles([500, 30000], 0, 15250, 8192, 30500);
  assert.ok(two > 9500 && two < 11500, String(two));
  // 그림이 5000토큰을 차지하면 그만큼 파일을 더 줄인다: 다시 세면 한계의 80% 아래여야 한다
  const withPics = shrinkFiles([200000], 0, 105000, 32768, 200000, 5000);
  assert.ok(withPics / 2 + 5000 < 32768 * 0.75 && withPics > 30000, String(withPics));
  assert.strictEqual(shrinkFiles([100], 0, 9000, 8192, 18000), 0, '파일을 줄여도 소용없으면 0');
  assert.strictEqual(shrinkFiles([], 0, 9000, 8192, 18000), 0);
});
ok('엔진 요청 형식: 그림은 image_url(data:), 글은 뒤에', () => {
  const o = chatApi.toOpenAI([{ role: 'user', content: '뭐야?', media: [{ text: 'A' }, { image: 'x', url: 'data:image/jpeg;base64,AAAA' }] }, { role: 'user', content: '글만' }]);
  assert.deepStrictEqual(o[0].content, [{ type: 'text', text: 'A' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }, { type: 'text', text: '뭐야?' }]);
  assert.strictEqual(o[1].content, '글만');
  assert.strictEqual(Think.imageTokens([{ media: [{ image: 'x', w: 1536, h: 1024 }, { image: 'y', w: 10, h: 10 }, { text: 'z' }] }]), 2007 + 280);
  // 생각 2단계에서 덧붙이는 안내가 그림을 지우지 않는다
  assert.ok(Think.withNotes([{ role: 'user', content: 'q', media: [1] }], '')[0].media);
});
ok('대화 목록: 글 없이 그림만 보낸 대화도 무엇인지 보인다', () => {
  const m = sessions.metaOf({ id: 'x', messages: [{ role: 'user', content: '', attachments: [{ kind: 'image', name: 'cat.png' }] }] });
  assert.deepStrictEqual([m.preview, m.messageCount], ['첨부: cat.png', 1]);
});

// ---------- 그림을 읽는 파일과 엔진 ----------
let srv;
let engine;
const SEES = 'hf.co/mock/sees:Q4_K_M';
const pic = { role: 'user', content: '뭐가 보여?', media: [{ image: 'i', w: 100, h: 50, url: 'data:image/jpeg;base64,' + JPG.toString('base64') }] };
const ask = async (model, messages, extra = {}) => {
  let text = '';
  const said = [];
  const r = await engine.chat({ model, messages, ...extra }, { onChunk: (c) => (text += c.content), onStatus: (t) => t && said.push(t) });
  return { text, said, r };
};
ok('그림 파일: 있는지 알아보고, 중간에 멈췄다 이어받고, 모델에 붙인다', async () => {
  srv = await mock.start(0, { visionMB: 3, slowMs: 10 });
  process.env.SLUAGENT_HF_BASE = srv.base;
  engine = require('../../src/main/engine');
  for (const n of [SEES, 'hf.co/mock/sees:Q8_0', 'hf.co/mock/blind:Q4_K_M', 'hf.co/mock/wrong:Q4_K_M']) await engine.pull(n);
  const info = await engine.visionInfo(SEES);
  assert.deepStrictEqual(info, { state: 'available', file: 'mmproj-Sees-F16.gguf', size: srv.visionSize, repo: 'mock/sees' });
  assert.ok(/그림을 볼 수 없습니다/.test((await engine.visionInfo('hf.co/mock/blind:Q4_K_M')).why));
  assert.ok(!(await engine.show(SEES)).capabilities.includes('vision'));
  await assert.rejects(() => ask(SEES, [pic]), { code: 'no-vision' });
  const ctrl = new AbortController();
  await assert.rejects(() => engine.visionPull(SEES, (p) => p.completed > 800000 && ctrl.abort(), ctrl.signal), { name: 'AbortError' });
  assert.strictEqual((await engine.visionInfo(SEES)).state, 'available');
  const seen = [];
  await engine.visionPull(SEES, (p) => seen.push(p));
  assert.ok(srv.hits.some((h) => /F16\.gguf bytes=\d{6,}-/.test(h)), '이어받아야 한다: ' + srv.hits.join(' | '));
  assert.ok(seen.every((p) => p.percent >= 0 && p.percent <= 100) && seen.some((p) => p.phase === 'verify'));
  assert.strictEqual((await engine.visionInfo(SEES)).state, 'ready');
  assert.ok((await engine.show(SEES)).capabilities.includes('vision'));
  // 같은 모델의 다른 양자화는 다시 받지 않고 잇는다
  const before = srv.hits.length;
  await engine.visionPull('hf.co/mock/sees:Q8_0');
  assert.strictEqual(srv.hits.length, before);
  assert.strictEqual((await engine.visionInfo('hf.co/mock/sees:Q8_0')).state, 'ready');
  // 이름만 그럴듯한 파일은 붙이지 않는다
  await assert.rejects(() => engine.visionPull('hf.co/mock/wrong:Q4_K_M'), /그림을 읽는 파일이 아닙니다/);
  assert.strictEqual((await engine.visionInfo('hf.co/mock/wrong:Q4_K_M')).state, 'available');
  assert.deepStrictEqual(fs.readdirSync(path.join(process.env.SLUAGENT_HOME, 'models', 'downloads')), []);
});
ok('엔진: 그림이 든 대화에서만 그림 파일까지 올리고, 그 뒤 글만 든 요청은 다시 올리지 않는다', async () => {
  let r = await ask(SEES, [{ role: 'user', content: '안녕' }]);
  assert.strictEqual(r.text, '그림 0장과 글 2자를 받았습니다.');
  assert.deepStrictEqual(lines(process.env.FAKE_STARTS).map((l) => l.split(' ').slice(3)), [[]]);
  r = await ask(SEES, [pic]);
  assert.strictEqual(r.text, '그림 1장과 글 6자를 받았습니다.');
  assert.ok(r.said.includes('그림을 볼 수 있게 모델을 다시 올리는 중…') && r.said.includes('그림을 읽는 중…'), r.said.join(' | '));
  assert.deepStrictEqual(lines(process.env.FAKE_STARTS).map((l) => l.split(' ').slice(3).join(' ')), ['', 'mmproj.gguf']);
  const got = lastChat().messages[0].parts;
  assert.deepStrictEqual(got, [{ image: 'image/jpeg', bytes: JPG.length, jpeg: true }, '뭐가 보여?']);
  await ask(SEES, [{ role: 'user', content: '글만' }]);
  await ask(SEES, [pic]);
  assert.strictEqual(lines(process.env.FAKE_STARTS).length, 2, '다시 올리지 않아야 한다');
});
ok('엔진: 답을 쓸 자리가 모자라면 보내기 전에 알린다(붙인 파일이 있을 때만)', async () => {
  const long = [{ role: 'user', content: '가'.repeat(14000) }]; // 7000 토큰
  await engine.unload(SEES);
  const e = await ask(SEES, long, { numCtx: 8192, precheck: true }).catch((x) => x);
  assert.deepStrictEqual([e.code, e.pre, e.ctx], ['context', true, 8192]);
  assert.ok(e.promptTokens >= 7000 && e.promptTokens < 7200);
  assert.ok(/7000자|14000자/.test((await ask(SEES, long, { numCtx: 8192 })).text), '미리 세지 않으면 그대로 보낸다');
});
ok('엔진: 맞지 않는 그림 파일이면 까닭을 알리고, 글만 든 대화는 계속 된다', async () => {
  await engine.unload(SEES);
  process.env.FAKE_MM_BAD = '1';
  await assert.rejects(() => ask(SEES, [pic]), /맞지 않아 올리지 못했습니다/);
  assert.ok(/글 2자/.test((await ask(SEES, [{ role: 'user', content: '글만' }])).text));
  delete process.env.FAKE_MM_BAD;
});
ok('그림을 볼 수 있게 짧은 컨텍스트로 올라가 있을 때: 글만 묻는 것은 그대로 답하고, 넘치면 제 길이로 다시 올려 답한다', async () => {
  const server = require('../../src/main/engine/server');
  const store = require('../../src/main/engine/store');
  const m = await store.get(SEES);
  const was = { vramBytes: server.cfg.vramBytes, kv: m.meta.kvElemsPerToken };
  // 글만이면 16K, 그림을 읽는 파일까지면 8K 로 잡히게 카드의 크기를 맞춘다
  const need = 16384 * 6000;
  m.meta.kvElemsPerToken = 6000 / (34 / 32);
  server.configure({ vramBytes: (need + 700 * 1048576 + m.size + m.vision.size * 0.75) / 0.9 });
  try {
    await server.unload(SEES);
    await ask(SEES, [pic]);
    assert.strictEqual(server.loaded()[0].contextLength, 8192);
    const pid = server.pids()[0];
    assert.match((await ask(SEES, [{ role: 'user', content: '가'.repeat(2000) }])).text, /글 2000자/);
    assert.strictEqual(server.pids()[0], pid, '다시 올리지 않는다');
    // 1만 토큰은 8K 를 넘고, 7천 토큰은 들어가지만 답이 천 토큰 만에 끊긴다(제 길이로는 다 쓴다)
    for (const chars of [20000, 14000]) {
      await ask(SEES, [pic]);
      assert.strictEqual(server.loaded()[0].contextLength, 8192);
      assert.match((await ask(SEES, [{ role: 'user', content: '가'.repeat(chars) }])).text, new RegExp(`글 ${chars}자`));
      assert.strictEqual(server.loaded()[0].contextLength, 16384);
    }
    await assert.rejects(() => ask(SEES, [{ role: 'user', content: '가'.repeat(40000) }]), { code: 'context' }); // 제 길이에도 넘치면 예전처럼 알린다
  } finally {
    m.meta.kvElemsPerToken = was.kv;
    server.configure({ vramBytes: was.vramBytes });
    await server.unload(SEES);
  }
});
ok('모델을 제거하면 그림 파일도 함께 사라진다', async () => {
  const dir = engine.store.dirOf(SEES);
  assert.ok(fs.existsSync(path.join(dir, 'mmproj.gguf')));
  await engine.unload(SEES);
  await engine.remove(SEES);
  assert.ok(!fs.existsSync(dir));
});


(async () => {
  let bad = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log('  ok  ' + name);
    } catch (e) {
      bad++;
      console.log('  NG  ' + name + '\n' + String(e.stack || e).split('\n').slice(0, 14).join('\n'));
    }
  }
  if (engine) await engine.shutdown().catch(() => {});
  if (srv) srv.server.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  console.log(`${bad ? 'FAIL' : 'OK'}: ${tests.length - bad}/${tests.length}`);
  process.exit(bad ? 1 : 0);
})();

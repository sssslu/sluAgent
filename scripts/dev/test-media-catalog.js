// 확인: 이미지 · 영상 목록의 순위 점수(LMArena) 붙이기와, 목록의 줄 세우기 · 이름 검색 · 필터 규칙(shared/mediafacets.js).
// 가짜 Hugging Face 서버와 가짜 순위 자료 서버로 한다 — 밖으로 나가지 않는다.
//   node scripts/dev/test-media-catalog.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const crypto = require('crypto');
const { fakeHF, listen, runner } = require('./media-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-catalog-test-' + Date.now());
fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'no-ollama');

const fam = (id, kind, recipe, arena, more = {}) => ({ id, kind, name: id, license: 'apache-2.0', recipe, arena, main: { slot: 'diffusion_model', category: 'diffusion_models', repo: 'own/' + id, dir: '', match: '^m-(Q\\d\\w*)\\.gguf$' }, parts: [], ...more });
const FAMILIES = [
  fam('img-plain', 'image', 'z-image-turbo', []), // 순위 자료에 이름을 적지 않은 모델
  fam('img-a', 'image', 'z-image-turbo', ['Model-A']),
  fam('img-a-turbo', 'image', 'z-image-turbo', ['Model-A Turbo']), // 비슷한 이름이지만 순위 자료에 없다
  fam('img-b', 'image', 'z-image-turbo', ['FLUX.9 [tiny] 4B']),
  fam('img-closed', 'image', 'z-image-turbo', ['Closed One']), // 비공개 모델로 올라 있다
  fam('img-late', 'image', 'z-image-turbo', ['Late Model']), // 둘째 쪽(100번째 뒤)에 있다
  fam('img-both', 'image', 'flux2-klein-4b', ['Model Both']), // 그리기도 하고 말로 고치기도 하는 모델(그림을 읽는 파일이 따로 필요 없다)
  fam('img-edit', 'image', 'qwen-image-edit-2511', ['Model Edit'], { noText: true, visionInside: true, maxRefs: 3 }), // 고치기만 하는 모델
  fam('img-novision', 'image', 'qwen-image-21', ['Model NoVision']), // 고치기에 쓰는 파일이 계열표에 없다
  fam('vid-t2v', 'video', 'wan21-t2v', ['Vid X']),
  fam('vid-i2v', 'video', 'wan22-i2v', ['Vid X'], { noText: true, extra: [] }),
  fam('vid-both', 'video', 'wan22-ti2v-5b', ['Vid Both']),
];
const famPath = require.resolve('../../src/main/media/families.json');
require.cache[famPath] = { id: famPath, filename: famPath, loaded: true, exports: FAMILIES };

const catalog = require('../../src/main/media/catalog');
const arena = require('../../src/main/media/arena');
const MF = require('../../src/shared/mediafacets');
require('../../src/main/request')._test.WAITS.fill(20); // 다시 물어보기까지 쉬는 시간을 줄인다

const REPOS = {};
for (const f of FAMILIES) REPOS['own/' + f.id] = { files: { 'm-Q4_0.gguf': crypto.randomBytes(2000), 'm-Q8_0.gguf': crypto.randomBytes(4000) } };

// 가짜 순위 자료 서버: datasets-server 의 /filter 처럼 where 조건을 적용해 돌려준다
const row = (model_name, rating, rank, more = {}) => ({ model_name, organization: 'org', license: 'Apache 2.0', rating, vote_count: 1000 + rank, rank, category: 'overall', leaderboard_publish_date: '2026-12-08', ...more });
const BOARD = {
  text_to_image: [
    row('Closed One', 1500.4, 1, { license: 'Proprietary' }),
    row('Model-A', 1226.6, 24),
    row('Model-A', 1300, 5, { category: 'portraits' }), // 다른 부문의 점수는 쓰지 않는다
    row('flux.9 (tiny) 4b', 1030.2, 77),
    ...Array.from({ length: 104 }, (_, i) => row('Filler ' + i, 1000 - i, 100 + i)),
    row('Late Model', 700, 300),
    row('Model Both', 900, 90),
    row('Model NoVision', 800, 95),
  ],
  image_edit: [row('Model Edit', 1233, 47), row('Model Both', 1187, 57), row('Model NoVision', 1363, 25), row('Model-A', 1100, 60)],
  text_to_video: [row('Vid X', 1132, 45, { leaderboard_publish_date: '2026-11-30' }), row('Vid Both', 1100, 50, { leaderboard_publish_date: '2026-11-30' })],
  image_to_video: [row('Vid X', 1171, 46, { leaderboard_publish_date: '2026-11-30' }), row('Vid Both', 1190, 40, { leaderboard_publish_date: '2026-11-30' })],
};
const seen = [];
let failMode = false;
let failBoard = ''; // 이 판만 받지 못하게 한다
const arenaServer = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  seen.push(url);
  const send = (status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (failMode || (failBoard && url.searchParams.get('config') === failBoard)) return send(500, { error: 'down' });
  if (url.pathname !== '/filter' || url.searchParams.get('dataset') !== 'lmarena-ai/leaderboard-dataset' || url.searchParams.get('split') !== 'latest') return send(404, { error: 'not found' });
  const where = url.searchParams.get('where') || '';
  let rows = (BOARD[url.searchParams.get('config')] || []).slice();
  if (where.includes(`"category"='overall'`)) rows = rows.filter((r) => r.category === 'overall');
  if (where.includes(`"license"<>'Proprietary'`)) rows = rows.filter((r) => r.license !== 'Proprietary');
  rows.sort((a, b) => b.rating - a.rating);
  const offset = Number(url.searchParams.get('offset')) || 0;
  const length = Number(url.searchParams.get('length')) || 100;
  send(200, { rows: rows.slice(offset, offset + length).map((r, i) => ({ row_idx: offset + i, row: r })), num_rows_total: rows.length });
});

const T = runner('test-media-catalog');
const GB = 1e9;

(async () => {
  const hf = await fakeHF(REPOS);
  await listen(arenaServer);
  process.env.SLUAGENT_HF_BASE = hf.base;
  const arenaBase = `http://127.0.0.1:${arenaServer.address().port}`;
  catalog.init(path.join(tmp, 'user'));
  const byId = (data, id) => data.items.find((i) => i.id === id);

  await T.test('가짜 Hugging Face 만 지정하면 순위 자료는 건너뛴다(밖으로 나가지 않는다)', async () => {
    delete process.env.SLUAGENT_ARENA_BASE;
    assert.strictEqual(arena.enabled(), false);
    const data = await catalog.refresh();
    assert.strictEqual(seen.length, 0);
    assert.ok(data.items.every((i) => i.score === null && i.variants.length === 2));
    assert.strictEqual(data.arena.ok, false);
    assert.strictEqual(data.arena.error, '');
  });

  await T.test('순위 점수 붙이기: 이름이 같은 공개 모델의 overall 점수만', async () => {
    process.env.SLUAGENT_ARENA_BASE = arenaBase;
    const data = await catalog.refresh();
    assert.strictEqual(data.version, catalog.VERSION);
    assert.strictEqual(data.arena.ok, true);
    assert.deepStrictEqual(data.arena.dates, { t2i: '2026-12-08', edit: '2026-12-08', t2v: '2026-11-30', i2v: '2026-11-30' });
    const a = byId(data, 'img-a');
    assert.deepStrictEqual(a.score, { board: 't2i', rating: 1227, rank: 24, votes: 1024, name: 'Model-A', date: '2026-12-08' });
    assert.strictEqual(byId(data, 'img-b').score.rating, 1030, '기호 · 대소문자가 달라도 같은 이름');
    assert.strictEqual(byId(data, 'img-b').score.name, 'flux.9 (tiny) 4b');
    assert.strictEqual(byId(data, 'img-a-turbo').score, null, '비슷한 이름의 점수를 끌어다 쓰지 않는다');
    assert.strictEqual(byId(data, 'img-plain').score, null);
    assert.strictEqual(byId(data, 'img-closed').score, null, '비공개 모델의 점수는 받지 않는다');
    assert.strictEqual(byId(data, 'img-late').score.rating, 700, '100개가 넘으면 다음 쪽도 읽는다');
    // 요청에 조건이 들어 있다
    const q = seen.filter((u) => u.searchParams.get('config') === 'text_to_image');
    assert.ok(q.length >= 2 && q.every((u) => /"category"='overall'/.test(u.searchParams.get('where')) && /"license"<>'Proprietary'/.test(u.searchParams.get('where'))));
    // 고치기 점수는 말로 고칠 수 있는 모델에만, 그리기 점수와 따로 붙는다
    const both = byId(data, 'img-both');
    assert.deepStrictEqual([both.tasks, both.score.board, both.scores.edit.rating], [['t2i', 'edit', 'i2i'], 't2i', 1187]);
    const ed = byId(data, 'img-edit');
    assert.deepStrictEqual([ed.tasks, ed.score.board, ed.score.rating, ed.limits.maxRefs], [['edit'], 'edit', 1233, 3]);
    const nv = byId(data, 'img-novision');
    assert.deepStrictEqual([nv.tasks, Object.keys(nv.scores), nv.limits.maxRefs], [['t2i', 'i2i'], ['t2i'], 0], '그림을 읽는 파일이 없으면 고치기를 내세우지 않는다');
    assert.deepStrictEqual(Object.keys(a.scores), ['t2i'], '고치지 못하는 모델에 고치기 점수를 붙이지 않는다');
  });

  await T.test('영상: 그 모델이 하는 일의 판 점수를 쓴다', async () => {
    const data = catalog.cached();
    const t2v = byId(data, 'vid-t2v');
    const i2v = byId(data, 'vid-i2v');
    const both = byId(data, 'vid-both');
    assert.deepStrictEqual(t2v.tasks, ['t2v']);
    assert.deepStrictEqual([t2v.score.board, t2v.score.rating, Object.keys(t2v.scores)], ['t2v', 1132, ['t2v']]);
    assert.deepStrictEqual(i2v.tasks, ['i2v']);
    assert.deepStrictEqual([i2v.score.board, i2v.score.rating, Object.keys(i2v.scores)], ['i2v', 1171, ['i2v']]);
    assert.deepStrictEqual(both.tasks, ['t2v', 'i2v']);
    assert.deepStrictEqual([both.score.board, both.score.rating, Object.keys(both.scores).sort()], ['t2v', 1100, ['i2v', 't2v']], '둘 다 하면 글 → 영상 점수가 순위에 쓰인다');
  });

  await T.test('한 판만 못 받으면 그 판은 지난번 점수를 쓴다', async () => {
    failBoard = 'text_to_video';
    const data = await catalog.refresh();
    failBoard = '';
    assert.deepStrictEqual([data.arena.ok, data.arena.missing, data.arena.dates.t2v], [true, ['t2v'], '2026-11-30']);
    assert.strictEqual(byId(data, 'vid-t2v').score.rating, 1132, '점수가 사라지면 안 된다');
    assert.strictEqual(byId(data, 'vid-both').score.board, 't2v', '다른 판의 점수로 바뀌면 안 된다');
    assert.strictEqual(byId(data, 'img-a').score.rating, 1227);
    assert.strictEqual((await catalog.refresh()).arena.missing, undefined);
  });

  await T.test('순위 자료를 못 받으면 지난번 점수를 그대로 쓰고, 목록은 새로 받는다', async () => {
    failMode = true;
    const data = await catalog.refresh();
    failMode = false;
    assert.strictEqual(data.arena.ok, false);
    assert.ok(/HTTP 500/.test(data.arena.error), data.arena.error);
    assert.deepStrictEqual(data.arena.dates, { t2i: '2026-12-08', edit: '2026-12-08', t2v: '2026-11-30', i2v: '2026-11-30' });
    assert.strictEqual(byId(data, 'img-a').score.rating, 1227);
    assert.strictEqual(byId(data, 'img-a-turbo').score, null);
    assert.strictEqual(byId(data, 'img-a').variants.length, 2);
    // 디스크에 적힌 것도 점수를 갖고 있다
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'user', 'media-catalog.json'), 'utf8'));
    assert.strictEqual(saved.items.find((i) => i.id === 'vid-i2v').score.rating, 1171);
  });

  await T.test('순위 자료를 일부라도 못 받은 목록은 하루가 아니라 30분 뒤에 다시 받는다', async () => {
    const stale = (data, minutes) => catalog.isStale({ ...data, fetchedAt: Date.now() - minutes * 60000 });
    failBoard = 'image_edit';
    const one = await catalog.refresh();
    failBoard = '';
    failMode = true;
    const none = await catalog.refresh();
    failMode = false;
    const all = await catalog.refresh();
    // 순위 자료를 묻지 않기로 한 때(가짜 Hugging Face 만 쓰는 시험)는 못 받은 것이 아니다
    delete process.env.SLUAGENT_ARENA_BASE;
    const off = await catalog.refresh();
    process.env.SLUAGENT_ARENA_BASE = arenaBase;
    await catalog.refresh();
    assert.deepStrictEqual([one, none, all, off].map((d) => [stale(d, 20), stale(d, 40), stale(d, 25 * 60)]), [[false, true, true], [false, true, true], [false, false, true], [false, false, true]]);
    assert.deepStrictEqual([one, none, all, off].map(catalog.partial), [true, true, false, false]);
  });

  await T.test('저장소를 확인하는 중에 취소하면 바로 멈춘다(답하지 않는 서버를 30초씩 기다리지 않는다)', async () => {
    const ctrl = new AbortController();
    // own/b 의 정보만 답하고 나머지(own/a 의 정보, own/b 의 파일 목록)에는 답하지 않는 서버. 파일 목록까지 물어 오면 취소한다
    const mute = http.createServer((req, res) => {
      if (req.url === '/api/models/own/b') res.end('{}');
      else if (req.url.includes('/tree/')) setTimeout(() => ctrl.abort(), 50);
    });
    await listen(mute);
    process.env.SLUAGENT_HF_BASE = `http://127.0.0.1:${mute.address().port}`;
    const look = catalog.lookup(ctrl.signal);
    const ends = Promise.all([look.repo('own/a'), look.dir('own/b', 'gguf')].map((p) => p.then(() => '받았다', (e) => e.name)));
    const got = await Promise.race([ends, new Promise((r) => setTimeout(r, 8000, '8초가 지나도 멈추지 않는다'))]);
    process.env.SLUAGENT_HF_BASE = hf.base;
    mute.close();
    mute.closeAllConnections();
    assert.deepStrictEqual(got, ['AbortError', 'AbortError']);
  });

  await T.test('저장소 하나가 잠깐 답하지 않으면 지난번에 확인한 파일 목록을 그대로 쓰고, 곧 다시 확인한다', async () => {
    const before = byId(catalog.cached(), 'img-a');
    const repo = require.cache[famPath].exports.find((f) => f.id === 'img-a').main.repo;
    const real = global.fetch;
    global.fetch = (url, o) => (String(url).startsWith(hf.base + '/api/models/' + repo) ? Promise.resolve(new Response('{}', { status: 429 })) : real(url, o));
    let data;
    try {
      data = await catalog.refresh();
    } finally {
      global.fetch = real;
    }
    const a = byId(data, 'img-a');
    assert.deepStrictEqual([a.unavailable, a.variants, a.partsBytes], ['', before.variants, before.partsBytes]);
    assert.ok(data.failed.count >= 1 && /요청이 너무 많음/.test(data.failed.why));
    assert.strictEqual(catalog.isStale(data), false);
    assert.strictEqual(catalog.isStale({ ...data, fetchedAt: Date.now() - 40 * 60000 }), true, '하루를 기다리지 않는다');
    // 인터넷이 아예 안 되면 지난 목록을 그대로 두고 까닭을 알린다
    global.fetch = () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }));
    try {
      await assert.rejects(() => catalog.refresh(), /인터넷에 연결되어 있지 않습니다/);
    } finally {
      global.fetch = real;
    }
    const good = await catalog.refresh();
    assert.strictEqual(good.failed, undefined);
    assert.strictEqual(catalog.isStale({ ...good, fetchedAt: Date.now() - 40 * 60000 }), false);
  });

  await T.test('메모리 어림: 글 인코더가 그래픽카드보다 크면 "빠르게"로 치지 않는다', async () => {
    const MediaFit = require('../../src/shared/mediafit');
    const G = 1024 ** 3;
    const it = (enc) => ({ kind: 'image', defaults: { width: 1024, height: 1024 }, parts: [{ size: enc * G }] });
    const v = { quant: 'Q4', size: 6 * G, bytes: 6 * G };
    const pc = { mode: 'gpu', vramBytes: 12 * G, ramBytes: 32 * G };
    assert.deepStrictEqual([MediaFit.fitOf(it(1), v, pc), MediaFit.fitOf(it(8), v, pc), MediaFit.fitOf(it(12), v, pc)], ['gpu', 'tight', 'partial']);
  });

  await T.test('예전 판의 저장 파일(점수 없음)은 쓰지 않는다', async () => {
    const dir = path.join(tmp, 'user-old');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'media-catalog.json'), JSON.stringify({ version: 1, fetchedAt: Date.now(), items: [{ id: 'img-a', kind: 'image', name: 'old', variants: [{ quant: 'Q4_0', bytes: 1 }], parts: [] }] }));
    catalog.init(dir);
    const data = catalog.cached();
    assert.ok(catalog.isStale(data));
    assert.ok(byId(data, 'img-a').name !== 'old');
    catalog.init(path.join(tmp, 'user'));
  });

  await T.test('줄 세우기: 점수가 높은 순, 점수 없는 모델은 뒤에 원래 순서대로, 순위는 점수 있는 것만', async () => {
    const data = catalog.cached();
    const images = data.items.filter((i) => i.kind === 'image');
    const img = MF.sortByScore(images, MF.boardFor('image', ''));
    // 고치기만 하는 모델(1233점)이 그리기 1227점 위로 올라가지 않는다: 판이 다르면 견줄 수 없다
    assert.deepStrictEqual(img.map((x) => [x.it.id, x.rank]), [['img-a', 1], ['img-b', 2], ['img-both', 3], ['img-novision', 4], ['img-late', 5], ['img-plain', 0], ['img-a-turbo', 0], ['img-closed', 0], ['img-edit', 0]]);
    const edit = MF.sortByScore(images, MF.boardFor('image', 'edit')).filter((x) => x.rank);
    assert.deepStrictEqual(edit.map((x) => [x.it.id, x.rank]), [['img-edit', 1], ['img-both', 2]], '고치기만 볼 때는 고치기 점수로');
    assert.strictEqual(MF.boardFor('video', 't2v'), '');
    const vid = MF.sortByScore(data.items.filter((i) => i.kind === 'video'));
    assert.deepStrictEqual(vid.map((x) => [x.it.id, x.rank]), [['vid-i2v', 1], ['vid-t2v', 2], ['vid-both', 3]]);
    // 같은 점수면 원래 순서
    const same = MF.sortByScore([{ id: 'x', score: { rating: 10 } }, { id: 'y', score: { rating: 10 } }, { id: 'z' }, { id: 'w', score: { rating: 11 } }]);
    assert.deepStrictEqual(same.map((x) => x.it.id + x.rank), ['w1', 'x2', 'y3', 'z0']);
    assert.deepStrictEqual(MF.sortByScore([]), []);
  });

  // ---------- 이름 검색 · 필터 규칙 ----------
  const it = (id, name, more = {}) => ({ id, name, maker: 'Alibaba · Qwen', kind: 'image', tasks: ['t2i'], license: 'apache-2.0', score: null, ...more });
  const rows = [
    { it: it('qwen-image-21', 'Qwen Image 2.1', { license: 'qwen-research', score: { rating: 1227 }, tasks: ['t2i', 'i2i'] }), v: {}, fit: 'tight', download: 13.4 * GB },
    { it: it('z-image-turbo', 'Z-Image Turbo', { maker: 'Alibaba · Tongyi-MAI', score: { rating: 1082 } }), v: {}, fit: 'gpu', download: 9.4 * GB },
    { it: it('sdxl', 'SDXL base 1.0', { maker: 'Stability AI', license: 'openrail++', tasks: ['t2i', 'i2i'] }), v: {}, fit: 'partial', download: 7.2 * GB },
    { it: it('sd15', 'Stable Diffusion 1.5', { maker: 'Runway', license: 'creativeml-openrail-m' }), v: {}, fit: 'cpu', download: 1.8 * GB },
    { it: it('big', 'Big Model 3.8', { maker: 'Someone', license: 'weird-new-license' }), v: {}, fit: 'no', download: 45 * GB },
    { it: it('broken', 'Broken', { maker: 'X' }), v: null, fit: null, download: 0 },
  ];
  const G = MF.groups('image', { hasHw: true });
  const ids = (sel) => rows.filter((r) => MF.passes(r, { ...MF.empty(), ...sel }, G)).map((r) => r.it.id);

  await T.test('이름 검색: 낱말이 모두 들어 있어야 하고, 대소문자 · 사이 기호는 가리지 않는다', async () => {
    assert.deepStrictEqual(ids({ q: 'qwen' }), ['qwen-image-21']);
    assert.deepStrictEqual(ids({ q: 'QWEN image2.1' }), ['qwen-image-21']);
    assert.deepStrictEqual(ids({ q: 'zimage' }), ['z-image-turbo']);
    assert.deepStrictEqual(ids({ q: 'alibaba' }), ['qwen-image-21', 'z-image-turbo'], '만든 곳으로도 찾는다');
    assert.deepStrictEqual(ids({ q: 'alibaba turbo' }), ['z-image-turbo']);
    assert.deepStrictEqual(ids({ q: 'stable 1.5' }), ['sd15']);
    assert.deepStrictEqual(ids({ q: '3-8' }), [], '점은 지우지 않는다(3.8 과 3-8 은 다르다)');
    assert.deepStrictEqual(ids({ q: '이미지→이미지' }).sort(), ['qwen-image-21', 'sdxl'], '하는 일의 이름으로도 찾는다(붙여 쓰면 그 일만)');
    assert.strictEqual(ids({ q: '글 이미지' }).length, rows.length, '띄어 쓰면 낱말마다 따로 찾는다');
    assert.deepStrictEqual(ids({ q: '   ' }).length, rows.length, '빈 검색어는 전부');
    assert.deepStrictEqual(ids({ q: 'nothing-like-this' }), []);
    assert.strictEqual(MF.matchesName(null, 'x'), false);
    assert.strictEqual(MF.shape({ q: 'a'.repeat(200) }).q.length, MF.Q_MAX);
  });

  await T.test('필터: 묶음 안에서는 하나라도, 묶음끼리는 모두', async () => {
    assert.deepStrictEqual(ids({ pc: ['fast'] }), ['qwen-image-21', 'z-image-turbo', 'sd15']);
    assert.deepStrictEqual(ids({ pc: ['slow'] }), ['sdxl']);
    assert.deepStrictEqual(ids({ pc: ['no'] }), ['big']);
    assert.deepStrictEqual(ids({ pc: ['slow', 'no'] }), ['sdxl', 'big']);
    assert.deepStrictEqual(ids({ size: '10' }), ['z-image-turbo', 'sdxl', 'sd15'], '받는 양 10GB 이하(받을 파일이 없는 항목은 빠진다)');
    assert.deepStrictEqual(ids({ size: '2' }), ['sd15']);
    assert.deepStrictEqual(ids({ lic: ['free'] }), ['z-image-turbo', 'broken']);
    assert.deepStrictEqual(ids({ lic: ['nc'] }), ['qwen-image-21']);
    assert.deepStrictEqual(ids({ lic: ['terms'] }), ['sdxl', 'sd15', 'big'], '모르는 라이선스는 "조건 있음"으로 친다');
    assert.deepStrictEqual(ids({ basis: ['scored'] }), ['qwen-image-21', 'z-image-turbo']);
    assert.deepStrictEqual(ids({ basis: ['none'] }), ['sdxl', 'sd15', 'big', 'broken']);
    assert.deepStrictEqual(ids({ task: 'i2i' }), ['qwen-image-21', 'sdxl']);
    assert.deepStrictEqual(ids({ task: 'i2i', pc: ['fast'], lic: ['nc', 'free'] }), ['qwen-image-21']);
    assert.deepStrictEqual(ids({ task: 'i2i', q: 'sdxl', size: '10', lic: ['terms'], basis: ['none'], pc: ['slow'] }), ['sdxl']);
    assert.deepStrictEqual(ids({ task: 'i2i', q: 'sdxl', size: '5' }), []);
  });

  await T.test('고르기 · 풀기 · 세기', async () => {
    const g = (key) => G.find((x) => x.key === key);
    let sel = MF.toggle(MF.empty(), g('pc'), 'fast');
    sel = MF.toggle(sel, g('pc'), 'slow');
    assert.deepStrictEqual(sel.pc, ['fast', 'slow']);
    sel = MF.toggle(sel, g('pc'), 'fast');
    assert.deepStrictEqual(sel.pc, ['slow']);
    sel = MF.toggle(sel, g('size'), '10');
    sel = MF.toggle(sel, g('size'), '5');
    assert.strictEqual(sel.size, '5', '하나만 고르는 묶음');
    sel = MF.toggle(sel, g('size'), '5');
    assert.strictEqual(sel.size, '', '다시 누르면 풀린다');
    assert.deepStrictEqual(MF.active({ ...MF.empty(), pc: ['no'], size: '20', lic: ['free'] }, G).map((x) => x.group.key + ':' + x.value), ['pc:no', 'size:20', 'lic:free']);
    // 선택지 옆 숫자: 다른 묶음의 조건과 검색어는 적용하고, 자기 묶음은 빼고 센다
    const c = MF.counts(rows, { ...MF.empty(), pc: ['fast'], lic: ['free'] }, G, 'image');
    assert.deepStrictEqual(c.pc, { fast: 1, slow: 0, no: 0 }, '라이선스 조건 안에서 센다');
    assert.deepStrictEqual(c.lic, { free: 1, terms: 1, nc: 1 }, '내 PC 조건 안에서 센다');
    assert.deepStrictEqual(c.task, { '': 1, t2i: 1, edit: 0, i2i: 0 });
    const c2 = MF.counts(rows, { ...MF.empty(), q: 'alibaba' }, G, 'image');
    assert.deepStrictEqual([c2.task[''], c2.basis.scored, c2.basis.none, c2.size['10']], [2, 2, 0, 1]);
    // 저장해 둔 값이 이상해도 깨지지 않는다
    assert.deepStrictEqual(MF.shape({ pc: 'x', size: 3, lic: [1, 'free'], q: null }), { q: '', task: '', pc: [], size: '', lic: ['free'], basis: [] });
    assert.deepStrictEqual(MF.clean({ task: 'tts', pc: ['fast', 'zzz'], size: '999', basis: ['scored'] }, 'audio', MF.groups('audio')), { q: '', task: 'tts', pc: ['fast'], size: '', lic: [], basis: [] });
  });

  await T.test('묶음: 사양을 모르면 "내 PC에서"가 없고, 소리에는 "순위 자료"가 없다', async () => {
    assert.deepStrictEqual(MF.groups('image', { hasHw: true }).map((x) => x.key), ['pc', 'size', 'lic', 'basis']);
    assert.deepStrictEqual(MF.groups('video', { hasHw: false }).map((x) => x.key), ['size', 'lic', 'basis']);
    assert.deepStrictEqual(MF.groups('audio', { hasHw: true }).map((x) => x.key), ['pc', 'size', 'lic']);
    // 사양을 모를 때 저장돼 있던 "내 PC에서" 조건은 무시된다(전부 걸러 버리지 않는다)
    assert.strictEqual(rows.filter((r) => MF.passes(r, { ...MF.empty(), pc: ['no'] }, MF.groups('image', { hasHw: false }))).length, rows.length);
    assert.deepStrictEqual(Object.keys(MF.TASKS), ['image', 'video', 'audio']);
    assert.strictEqual(MF.TASKS.audio.length, 8);
  });

  await T.test('앱에 넣어 둔 목록(assets/media-seed.json): 새 판이고, 점수는 계열표에 이름을 적은 모델에만', async () => {
    const seed = JSON.parse(fs.readFileSync(catalog.SEED_FILE, 'utf8'));
    const real = JSON.parse(fs.readFileSync(famPath, 'utf8'));
    assert.strictEqual(seed.version, catalog.VERSION);
    assert.ok(seed.arena && seed.arena.ok && seed.arena.dates.t2i, '순위 자료를 받은 채로 구워야 한다');
    assert.deepStrictEqual(seed.items.map((i) => i.id), real.map((f) => f.id));
    for (const i of seed.items) {
      const f = real.find((x) => x.id === i.id);
      if (i.score) {
        assert.ok((f.arena || []).some((n) => arena.norm(n) === arena.norm(i.score.name)), `${i.id}: 점수의 이름이 계열표와 다르다`);
        assert.ok(i.score.rating > 500 && i.score.rating < 2500 && ['t2i', 'edit', 't2v', 'i2v'].includes(i.score.board));
        assert.ok((i.kind === 'image') === ['t2i', 'edit'].includes(i.score.board));
      } else assert.ok(i.score === null);
    }
    // 말로 고칠 수 있다고 내세우는 모델: 그림을 읽는 파일이 딸려 있거나(llm_vision) 글 인코더에 들어 있거나 필요 없는 레시피여야 한다
    for (const i of seed.items.filter((x) => x.tasks.includes('edit'))) {
      const f = real.find((x) => x.id === i.id);
      const r = catalog.recipeOf(i.recipe);
      assert.ok(r.features.includes('ref_images') && (!catalog.visionSlot(r) || f.visionInside || i.parts.some((p) => p.slot === 'llm_vision')), i.id);
      assert.ok(i.limits.maxRefs >= 1, i.id);
    }
    const edits = seed.items.filter((x) => x.tasks.includes('edit')).map((x) => x.id);
    for (const id of ['qwen-image-21', 'qwen-image-21-turbo', 'flux2-klein-4b', 'qwen-image-edit-2511']) assert.ok(edits.includes(id), id);
    // 제작자 추천: 순서대로, 받을 수 있는 것. Chroma 는 ChromaMotion 과 같은 설정
    const picks = seed.items.filter((x) => x.pick).sort((a, b) => a.pick.order - b.pick.order);
    assert.deepStrictEqual(picks.map((x) => x.id), ['qwen-image-21', 'chroma1-hd', 'qwen-image-edit-2511']);
    assert.ok(picks.every((x) => !x.unavailable && x.variants.length && x.pick.use && x.pick.why));
    const chroma = picks[1];
    assert.deepStrictEqual([chroma.defaults.steps, chroma.defaults.cfg, chroma.defaults.scheduler, chroma.english, chroma.quality], [28, 3.5, 'beta', true, [16, 28, 40]]);
    assert.ok(/low quality/.test(chroma.defaults.negative));
    assert.deepStrictEqual(picks[2].tasks, ['edit']);
    // MiniMax H3 계열: 전부 목록에 있고, 영상은 소리 포함, 줄인 판은 단계 수가 정해져 있다
    const by = (id) => seed.items.find((i) => i.id === id);
    for (const id of ['minimax-h3', 'minimax-h3-pruned', 'hyperflow-h3-flash', 'minimax-h3-ref2va-pruned']) {
      const i = by(id);
      assert.ok(i && !i.unavailable && i.variants.length, id + ': 받을 파일이 없다');
      assert.deepStrictEqual([i.kind, i.sound, i.limits.fixedFps, i.limits.frameStep, i.limits.frameOffset, i.defaults.width, i.defaults.height, i.defaults.frames], ['video', true, 24, 17, 5, 864, 480, 56], id);
      assert.deepStrictEqual(i.parts.map((p) => p.slot).sort(), ['audio_vae', 'llm', 'vae'], id);
      assert.strictEqual(MF.licenseClass(i.license), 'terms', id);
    }
    assert.deepStrictEqual(by('minimax-h3-ref2va-pruned').tasks, ['t2v', 'r2v']);
    assert.deepStrictEqual(by('hyperflow-h3-flash').tasks, ['t2v', 'i2v']);
    assert.deepStrictEqual([by('hyperflow-h3-flash').limits.fixedSteps, by('minimax-h3-image').limits.fixedSteps, by('p-h3-image').limits.fixedSteps, by('minimax-h3-pruned').limits.fixedSteps], [6, 6, 8, 0]);
    assert.deepStrictEqual([by('hyperflow-h3-flash').defaults.steps, by('p-h3-image').defaults.steps], [6, 8]);
    assert.deepStrictEqual([by('minimax-h3').score.name, by('minimax-h3-image').score.name, by('minimax-h3-pruned').score, by('minimax-h3-image').sound], ['MiniMax H3', 'MiniMax H3-Image', null, false]);
    // 다른 모델: 소리는 없고, 단계 수가 정해진 것은 레시피에 단계표가 있는 Qwen Image 2.1 Turbo 뿐
    assert.ok(seed.items.filter((i) => !/h3/.test(i.id)).every((i) => i.sound === false), '다른 모델에 소리가 붙었다');
    assert.deepStrictEqual(seed.items.filter((i) => !/h3/.test(i.id) && i.limits.fixedSteps).map((i) => [i.id, i.limits.fixedSteps]), [['qwen-image-21-turbo', 8]]);
    assert.ok(MF.TASKS.video.some(([id]) => id === 'r2v'));
    const top = MF.sortByScore(seed.items.filter((i) => i.kind === 'image'));
    assert.ok(top[0].rank === 1 && top[0].it.score, '이미지 목록 맨 위는 점수가 있는 모델');
    for (let k = 1; k < top.length; k++) if (top[k].rank) assert.ok(top[k - 1].it.score.rating >= top[k].it.score.rating);
  });

  await hf.close();
  await new Promise((r) => arenaServer.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(T.done() ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

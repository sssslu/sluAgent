// 시험: 순위표 — 성능 점수만으로 순위를 매기는지, 여러 조건을 겹쳐 거르는 필터(shared/facets.js)의 규칙.
// 모델도 GPU 도 네트워크도 쓰지 않는다.
//   node scripts/dev/test-rank.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.SLUAGENT_HOME = process.env.OLLAMA_MODELS = path.join(os.tmpdir(), 'sluagent-rank-test-home'); // 실제 앱 폴더를 보지 않게(만들지는 않는다)
const Facets = require('../../src/shared/facets');
const Fit = require('../../src/shared/fit');
const recommend = require('../../src/main/recommend');
const request = require('../../src/main/request')._test;
request.WAITS.fill(20); // 다시 해 보기 전에 쉬는 시간을 줄인다

const GiB = 1024 ** 3;
const GB = 1e9;
const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 5);
let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log('  ✓ ' + name);
};

// ---------- 순위: 성능 점수만 ----------
// LMArena 에 Alpha 27B(1400점)·Beta 9B(1300점)·Gamma 9B(1300점)만 올라 있고, 1등 점수가 1500 이라고 하자
const arenaEntry = (name, overall) => ({ name, ...recommend.splitNameSize(name), ratings: { overall, coding: overall + 20 } });
const ARENA = { entries: [arenaEntry('alpha-27b', 1400), arenaEntry('beta-9b', 1300), arenaEntry('gamma-9b', 1300)], top: { overall: 1500 } };
const today = Date.now();
// 순위표에 올릴 후보(recommend.fetchHF 가 만드는 모양 가운데 점수에 쓰이는 것만)
const cand = (base, p, o = {}) => {
  const sp = recommend.splitNameSize(base);
  return {
    id: 'hf:unsloth/' + base + '-GGUF',
    name: base + '-GGUF',
    paramsB: p,
    downloads: o.dl || 0,
    createdAt: today - (o.age === undefined ? 10 : o.age) * DAY,
    updatedAt: today - (o.touched === undefined ? (o.age === undefined ? 10 : o.age) : o.touched) * DAY,
    pop01: o.pop === undefined ? 0.5 : o.pop,
    match: { k0: sp.key, kFull: sp.key, sizeB: sp.size || Math.round(p) },
  };
};
const ranked = (list) => recommend.scoreAll(list, ARENA);
const order = (list) => list.map((it) => it.name.replace('-GGUF', '')).join(' > ');

console.log('순위');
ok('성능 점수만으로 줄 세운다: 인기가 높고 방금 갱신했어도 순위가 오르지 않는다', () => {
  const r = ranked([cand('Beta-9B', 9, { pop: 1, dl: 9e6, touched: 0 }), cand('Alpha-27B', 27, { pop: 0, dl: 10, age: 300 })]);
  assert.strictEqual(order(r), 'Alpha-27B > Beta-9B');
  // (1400 − 1100) ÷ (1500 − 1100) = 75점, (1300 − 1100) ÷ 400 = 50점
  assert.deepStrictEqual(r.map((it) => it.score), [75, 50]);
  assert.deepStrictEqual(r[0].scoreParts, { quality: 75, basis: 'arena' });
  assert.ok(!('pop01' in r[0]) && !('match' in r[0]) && !('perf' in r[0]));
});
ok('평가가 없는 모델은 크기로 낮춰 잡는다(큰 모델이 위, 그래도 평가받은 같은 급보다 아래)', () => {
  const r = ranked([cand('Mystery-8B', 8), cand('Alpha-27B', 27), cand('Mystery-70B', 70), cand('Mystery-27B', 27), cand('Beta-9B', 9)]);
  assert.strictEqual(order(r), 'Alpha-27B > Mystery-70B > Mystery-27B > Beta-9B > Mystery-8B');
  assert.strictEqual(r[1].scoreParts.basis, 'none');
  assert.ok(r[1].score <= 63 && r[1].score > 60, String(r[1].score)); // 70B: 상한 70 × 0.9, 나온 지 열흘
  assert.ok(Math.abs(r[4].score - 27) < 1, String(r[4].score)); // 8B: 30 × 0.9
});
ok('같은 계열의 다른 크기는 그 점수에서 추정한다', () => {
  const r = ranked([cand('Alpha-13B', 13), cand('Alpha-27B', 27)]);
  assert.strictEqual(order(r), 'Alpha-27B > Alpha-13B');
  assert.deepStrictEqual([r[1].scoreParts.basis, r[1].arena.estimated], ['estimated', true]);
  assert.ok(r[1].arena.overall < 1400 && r[1].arena.overall > 1300, String(r[1].arena.overall));
});
ok('나이는 처음 올라온 날로 센다(설명서만 고쳐도 바뀌는 마지막 수정일이 아니라)', () => {
  // 둘 다 오늘 고쳤다. 300일 된 것은 점수가 깎이고, 600일 된 것은 평가도 없으므로 목록에서 빠진다
  const r = ranked([cand('Mystery-70B', 70, { age: 300, touched: 0 }), cand('Fresh-70B', 70, { age: 1 }), cand('Ancient-70B', 70, { age: 600, touched: 0 })]);
  assert.strictEqual(order(r), 'Fresh-70B > Mystery-70B');
  assert.ok(r[1].score < r[0].score * 0.7, `${r[1].score} / ${r[0].score}`);
  // 평가받은 모델은 오래돼도 남는다
  assert.strictEqual(order(ranked([cand('Alpha-27B', 27, { age: 900 })])), 'Alpha-27B');
});
ok('점수가 같으면 큰 모델, 그다음 많이 받은 모델이 위', () => {
  const r = ranked([cand('Gamma-9B', 9, { dl: 5 }), cand('Beta-9B', 9, { dl: 500 }), cand('Mystery-90B', 90, { dl: 1 }), cand('Mystery-70B', 70, { dl: 9e6 })]);
  assert.strictEqual(order(r), 'Mystery-90B > Mystery-70B > Beta-9B > Gamma-9B');
});
ok('내 모델의 점수: 순위표에 있으면 그 점수, 없으면 이름과 크기로 같은 방법으로 매긴다', () => {
  const entry = (name, overall) => ({ name, ...recommend.splitNameSize(name), ratings: { overall } });
  const data = {
    arena: { entries: [entry('Alpha 27B', 1400), entry('Beta 9B', 1300)], top: { overall: 1500 } },
    items: [{ source: 'hf', repo: 'up/Alpha-27B-GGUF', name: 'Alpha-27B-GGUF', score: 75, scoreParts: { basis: 'arena' } }, { source: 'strata', name: 'Big-95B', score: 60, scoreParts: { basis: 'none' } }],
    uncensored: [],
  };
  const now = new Date().toISOString();
  const own = (name, parameterSize) => ({ name, parameterSize, modifiedAt: now });
  const got = recommend.scoreOwned([own('hf.co/up/alpha-27b-gguf:Q4_K_M', '27B'), own('strata/Big-95B:IQ2_XXS', '95B'), own('hf.co/other/Huihui-Beta-9B-abliterated-GGUF:Q4_K_M', '9B'), own('beta:9b', '9B'), own('what:latest', '3B')], data);
  assert.deepStrictEqual([...got.values()].map((x) => x.scoreBasis), ['arena', 'none', 'inherited', 'arena', 'none']);
  const s = [...got.values()].map((x) => x.score);
  assert.ok(s[0] === 75 && s[1] === 60 && s[3] > s[2] && s[2] > s[4] && s[4] > 0, s.join());
  assert.strictEqual(recommend.scoreOwned([own('a', '1B')], null).size, 0);
});

ok('미검열 목록: 원본의 점수를 빌려 오되 조금 깎는다', () => {
  const r = recommend.scoreAll([cand('Alpha-27B', 27)], ARENA, { inherited: true });
  assert.deepStrictEqual([r[0].scoreParts.basis, r[0].score], ['inherited', 69.8]); // 75 × 0.93
});

// ---------- 필터 ----------
// 양자화 파일 셋(가중치당 3.5 / 4.8 / 8.5비트)을 가진 모델 하나
const item = (name, p, o = {}) => ({
  id: 'hf:' + (o.owner || 'unsloth') + '/' + name,
  source: 'hf',
  name,
  repo: (o.owner || 'unsloth') + '/' + name,
  family: (o.owner || 'unsloth') + '/' + name,
  maker: o.maker || 'google',
  paramsB: p,
  variants: [3.5, 4.8, 8.5].map((bpw, i) => ({ quant: ['Q3_K_M', 'Q4_K_M', 'Q8_0'][i], sizeBytes: Math.round((p * 1e9 * bpw) / 8) })),
  capabilities: o.caps || ['tools'],
  downloads: o.dl || 0,
  createdAt: o.created === undefined ? NOW - 200 * DAY : o.created,
  updatedAt: o.updated === undefined ? NOW - 200 * DAY : o.updated,
  scoreParts: { quality: o.q || 50, basis: o.basis || 'none' },
});

const ITEMS = [
  item('big-70b', 70, { maker: 'meta-llama', basis: 'arena', dl: 2e6, caps: ['tools', 'thinking'] }),
  item('mid-27b', 27, { maker: 'google', basis: 'arena', dl: 5e6, caps: ['tools', 'vision', 'thinking'], created: NOW - 3 * DAY, updated: NOW - 1 * DAY }),
  item('mid-12b', 12, { maker: 'google', basis: 'estimated', dl: 3e5, caps: ['tools', 'vision'], created: NOW - 20 * DAY }),
  item('small-8b', 8, { maker: 'Qwen', basis: 'none', dl: 4e4, caps: ['tools', 'thinking'], created: NOW - 60 * DAY }),
  item('small-4b', 4, { maker: 'Qwen', basis: 'none', dl: 9e3, caps: ['vision'], created: NOW - 400 * DAY, updated: NOW - 2 * DAY }),
  item('tiny-1b', 1, { maker: 'LiquidAI', basis: 'inherited', dl: 1.5e5, caps: [], created: 0, updated: NOW - 5 * DAY }),
  item('odd-3b', 3, { maker: 'solo-lab', basis: 'none', dl: 2e4, caps: ['tools'] }),
];
const names = (rows) => rows.map((r) => r.it.name).join(',');

// 이 PC: 12GB 그래픽카드 + RAM 16GB. 줄은 화면(home.js)과 같은 방법으로 만든다.
const MINE = { mode: 'gpu', vramBytes: 12 * GiB, ramBytes: 16 * GiB };
const rowsWith = (mine) => (vram) => {
  const view = vram ? { mode: 'gpu', vramBytes: Number(vram.slice(1)) * GiB, ramBytes: (mine || MINE).ramBytes } : mine;
  return ITEMS.map((it) => {
    const v = Fit.pickVariant(it.variants, it.paramsB, view || { mode: 'gpu', vramBytes: 4096 * GiB, ramBytes: 4096 * GiB });
    return { it, v, fit: view ? v.fit : null, fitMine: mine ? Fit.fitOf(v.sizeBytes, mine) : null };
  });
};
const rowsFor = rowsWith(MINE);
const { groups, ctx } = Facets.build(ITEMS, NOW);
const group = (key) => groups.find((g) => g.key === key);
const pick = (sel) => rowsFor(sel.vram || '').filter((r) => Facets.passes(r, sel, ctx));
const sel = (o) => ({ ...Facets.empty(), ...o });

console.log('필터');
ok('아무것도 고르지 않으면 전부 보인다', () => {
  assert.strictEqual(pick(Facets.empty()).length, ITEMS.length);
});
ok('모델 크기(any): 고른 것 가운데 하나라도 맞으면 통과', () => {
  assert.strictEqual(names(pick(sel({ size: ['s'] }))), 'small-4b,tiny-1b,odd-3b');
  assert.strictEqual(names(pick(sel({ size: ['s', 'xxl'] }))), 'big-70b,small-4b,tiny-1b,odd-3b');
  // 경계: 4B 는 "4B 이하", 10B 초과부터 "10~20B"
  assert.deepStrictEqual([4, 4.01, 10, 10.5, 20, 40, 40.1].map(Facets.sizeBucket), ['s', 'm', 'm', 'l', 'l', 'xl', 'xxl']);
});
ok('기능(all): 고른 것을 모두 갖춰야 통과', () => {
  assert.strictEqual(names(pick(sel({ caps: ['vision'] }))), 'mid-27b,mid-12b,small-4b');
  assert.strictEqual(names(pick(sel({ caps: ['vision', 'thinking'] }))), 'mid-27b');
});
ok('출시(one): 처음 올라온 날 기준, 그 날짜가 없을 때만 마지막 수정일', () => {
  assert.strictEqual(names(pick(sel({ age: '7' }))), 'mid-27b,tiny-1b'); // small-4b 는 이틀 전에 고쳤지만 올라온 지 400일
  assert.strictEqual(names(pick(sel({ age: '30' }))), 'mid-27b,mid-12b,tiny-1b');
  assert.strictEqual(names(pick(sel({ age: '90' }))), 'mid-27b,mid-12b,small-8b,tiny-1b');
});
ok('점수 근거: 원본 점수를 빌려 온 것은 "추정"에 든다', () => {
  assert.strictEqual(names(pick(sel({ basis: ['estimated'] }))), 'mid-12b,tiny-1b');
  assert.strictEqual(names(pick(sel({ basis: ['arena', 'estimated'] }))), 'big-70b,mid-27b,mid-12b,tiny-1b');
});
ok('다운로드(one)', () => {
  assert.strictEqual(names(pick(sel({ pop: '1000000' }))), 'big-70b,mid-27b');
  assert.strictEqual(pick(sel({ pop: '10000' })).length, 6);
});
ok('만든 곳: 모델이 둘 이상인 곳만 따로, 나머지는 "그 밖"', () => {
  assert.deepStrictEqual(
    group('maker').options.map((o) => o[0] + '=' + o[1]),
    ['google=Google', 'qwen=Qwen (Alibaba)', Facets.ETC + '=그 밖']
  );
  assert.strictEqual(names(pick(sel({ maker: ['qwen'] }))), 'small-8b,small-4b');
  assert.strictEqual(names(pick(sel({ maker: [Facets.ETC] }))), 'big-70b,tiny-1b,odd-3b');
  assert.strictEqual(names(pick(sel({ maker: ['google', Facets.ETC] }))), 'big-70b,mid-27b,mid-12b,tiny-1b,odd-3b');
});
ok('묶음끼리는 모두 맞아야 통과', () => {
  assert.strictEqual(names(pick(sel({ size: ['m', 'l', 'xl'], caps: ['tools'], age: '90' }))), 'mid-27b,mid-12b,small-8b');
  assert.strictEqual(names(pick(sel({ size: ['m', 'l', 'xl'], caps: ['tools'], age: '90', basis: ['none'] }))), 'small-8b');
  assert.strictEqual(pick(sel({ size: ['xxl'], age: '7' })).length, 0);
});

console.log('\n메모리 조건');
ok('내 PC에서: 12GB 카드에서 빠르게 / 느리게 / 못 돌림', () => {
  const fits = Object.fromEntries(rowsFor('').map((r) => [r.it.name, r.fitMine]));
  assert.strictEqual(fits['big-70b'], 'no'); // 가장 작은 쓸 만한 파일(30.6GB)도 VRAM + RAM 에 안 들어간다
  assert.ok(['partial', 'heavy'].includes(fits['mid-27b']), fits['mid-27b']);
  assert.ok(['gpu', 'tight'].includes(fits['small-8b']), fits['small-8b']);
  assert.strictEqual(names(pick(sel({ pc: ['no'] }))), 'big-70b');
  assert.strictEqual(names(pick(sel({ pc: ['slow'] }))), 'mid-27b');
  assert.strictEqual(pick(sel({ pc: ['fast', 'slow'] })).length, ITEMS.length - 1);
  // Strata 로 돌리는 모델: 그래픽카드와 RAM 이면 빠른 쪽, SSD 까지 쓰면 느린 쪽
  const big = (fitMine) => ['fast', 'slow', 'no'].filter((v) => Facets.passes({ ...rowsFor('')[0], fitMine }, sel({ pc: [v] }), ctx));
  assert.deepStrictEqual([big('moe'), big('ssd'), big('no')], [['fast'], ['slow'], ['no']]);
  assert.ok(Facets.matchesName({ name: 'NemoChonk', source: 'strata' }, 'strata') && !Facets.matchesName({ name: 'NemoChonk', source: 'hf' }, 'strata'));
});
ok('VRAM 크기: 그 크기의 그래픽카드에 전부 올라가는 것만, 그 크기에 맞는 파일로', () => {
  const v8 = pick(sel({ vram: 'v8' }));
  assert.strictEqual(names(v8), 'mid-12b,small-8b,small-4b,tiny-1b,odd-3b');
  assert.ok(v8.every((r) => ['gpu', 'tight'].includes(r.fit)));
  // 12B 는 8GB 카드에 맞추려고 더 작은 파일(Q3)을 고른다. 이 PC(12GB) 기준으로는 Q4 였다.
  assert.strictEqual(v8.find((r) => r.it.name === 'mid-12b').v.quant, 'Q3_K_M');
  assert.strictEqual(rowsFor('').find((r) => r.it.name === 'mid-12b').v.quant, 'Q4_K_M');
  assert.strictEqual(names(pick(sel({ vram: 'v4' }))), 'small-4b,tiny-1b,odd-3b');
  assert.strictEqual(names(pick(sel({ vram: 'v24' }))), 'mid-27b,mid-12b,small-8b,small-4b,tiny-1b,odd-3b');
});
ok('이 PC 의 사양을 아직 모를 때: "내 PC에서"는 거르지 않는다', () => {
  const unknown = rowsWith(null);
  assert.strictEqual(unknown('').filter((r) => Facets.passes(r, sel({ pc: ['no'] }), ctx)).length, ITEMS.length);
});
ok('그래픽카드가 없는 PC: CPU 로 쓸 만한 크기는 "빠르게", 큰 것은 "느리게"', () => {
  const cpu = rowsWith({ mode: 'cpu', vramBytes: 0, ramBytes: 32 * GiB });
  const by = (v) => names(cpu('').filter((r) => Facets.passes(r, sel({ pc: [v] }), ctx)));
  assert.strictEqual(by('fast'), 'mid-12b,small-8b,small-4b,tiny-1b,odd-3b');
  assert.strictEqual(by('slow'), 'mid-27b');
  assert.strictEqual(by('no'), 'big-70b');
});

console.log('\n이름 검색');
// 실제 순위표에 나오는 모양의 이름들(저장소 = 올린 곳/모델, maker = 원본을 만든 곳)
const named = (repo, maker, o = {}) => ({ ...item(repo.split('/')[1], o.p || 8, { owner: repo.split('/')[0], maker }), ...(o.original ? { uncensored: true, original: o.original } : {}) });
const NAMED = [
  named('unsloth/Qwen3.8-27B-GGUF', 'Qwen', { p: 27 }),
  named('unsloth/Qwen3-8B-GGUF', 'Qwen'),
  named('bartowski/google_gemma-3-27b-it-GGUF', 'google', { p: 27 }),
  named('unsloth/DeepSeek-R1-Distill-Qwen-14B-GGUF', 'deepseek-ai', { p: 14 }),
  named('bartowski/Meta-Llama-3.3-70B-Instruct-GGUF', 'meta-llama', { p: 70 }),
  named('huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF', 'Qwen', { p: 27, original: 'Qwen3.8-27B' }),
  named('mradermacher/Solo-Tune-7B-i1-GGUF', 'solo-lab', { p: 7 }),
];
const found = (q, list = NAMED) => list.filter((it) => Facets.matchesName(it, q)).map((it) => it.repo.split('/')[1].replace(/-GGUF$/, '')).join(',');
ok('대소문자를 가리지 않고, 이름의 일부만 적어도 찾는다', () => {
  assert.strictEqual(found('qwen'), 'Qwen3.8-27B,Qwen3-8B,DeepSeek-R1-Distill-Qwen-14B,Huihui-Qwen3.8-27B-abliterated');
  assert.strictEqual(found('GEMMA'), 'google_gemma-3-27b-it');
  assert.strictEqual(found('xyz'), '');
});
ok('띄어 쓴 낱말은 모두 들어 있어야 한다(순서는 상관없다)', () => {
  assert.strictEqual(found('qwen 27b'), 'Qwen3.8-27B,Huihui-Qwen3.8-27B-abliterated');
  assert.strictEqual(found('27b qwen'), 'Qwen3.8-27B,Huihui-Qwen3.8-27B-abliterated');
  assert.strictEqual(found('qwen 70b'), '');
});
ok('낱말 사이의 기호(- _ / 공백)는 가리지 않는다', () => {
  assert.strictEqual(found('gemma3'), 'google_gemma-3-27b-it');
  assert.strictEqual(found('gemma-3'), 'google_gemma-3-27b-it');
  assert.strictEqual(found('gemma 3 27b'), 'google_gemma-3-27b-it');
  assert.strictEqual(found('deepseek r1'), 'DeepSeek-R1-Distill-Qwen-14B');
  assert.strictEqual(found('llama3.3'), 'Meta-Llama-3.3-70B-Instruct');
  assert.strictEqual(found('unsloth/qwen3'), 'Qwen3.8-27B,Qwen3-8B');
});
ok('점은 지우지 않는다: "3.8"은 3 계열의 8B 에 맞지 않는다', () => {
  assert.strictEqual(found('qwen3.8'), 'Qwen3.8-27B,Huihui-Qwen3.8-27B-abliterated');
  assert.strictEqual(found('qwen3-8b'), 'Qwen3-8B');
  assert.strictEqual(found('qwen38'), 'Qwen3-8B'); // 기호 없이 붙여 쓴 것은 "3-8b" 쪽
});
ok('올린 곳 · 만든 곳(계정 이름과 흔히 부르는 이름) · 개조판의 원본 이름으로도 찾는다', () => {
  assert.strictEqual(found('bartowski'), 'google_gemma-3-27b-it,Meta-Llama-3.3-70B-Instruct');
  assert.strictEqual(found('huihui'), 'Huihui-Qwen3.8-27B-abliterated');
  assert.strictEqual(found('alibaba'), 'Qwen3.8-27B,Qwen3-8B,Huihui-Qwen3.8-27B-abliterated'); // Qwen = Alibaba
  assert.strictEqual(found('meta'), 'Meta-Llama-3.3-70B-Instruct');
  assert.strictEqual(found('solo-lab'), 'Solo-Tune-7B-i1');
  // 원본 이름은 저장소 이름과 다를 수 있다
  assert.strictEqual(found('basename', [{ repo: 'someone/Renamed-Tune-GGUF', name: 'Renamed-Tune-GGUF', maker: 'someone', original: 'BaseName-9B' }]), 'Renamed-Tune');
  // 서로 다른 칸에 걸쳐서는 맞지 않는다(저장소 이름의 끝 + 만든 곳의 앞)
  assert.strictEqual(found('ggufqwen'), '');
});
ok('빈 검색어(빈칸뿐인 것 포함)는 거르지 않는다', () => {
  assert.deepStrictEqual([Facets.queryWords(''), Facets.queryWords('   '), Facets.queryWords(null), Facets.queryWords(' - / ')], [[], [], [], []]);
  assert.strictEqual(found('   ').split(',').length, NAMED.length);
  assert.strictEqual(names(pick(sel({ q: '  ' }))).split(',').length, ITEMS.length);
});
ok('다른 조건과 겹친다: 이름이 맞고 고른 조건도 맞아야 통과', () => {
  assert.strictEqual(names(pick(sel({ q: 'mid' }))), 'mid-27b,mid-12b');
  assert.strictEqual(names(pick(sel({ q: 'mid', size: ['xl'] }))), 'mid-27b');
  assert.strictEqual(names(pick(sel({ q: 'google', caps: ['thinking'] }))), 'mid-27b');
  assert.strictEqual(names(pick(sel({ q: 'mid', size: ['s'] }))), '');
  assert.strictEqual(names(pick(sel({ q: 'small', vram: 'v8' }))), 'small-8b,small-4b');
});
ok('선택지 옆 개수도 검색한 이름 안에서 센다', () => {
  const c = Facets.counts(sel({ q: 'mid' }), groups, ctx, rowsFor);
  assert.deepStrictEqual(c.size, { s: 0, m: 0, l: 1, xl: 1, xxl: 0 });
  assert.deepStrictEqual(c.caps, { tools: 2, vision: 2, thinking: 1 });
  // 12B 는 가장 작은 파일(5.25GB)이 8GB 카드부터, 27B 는(11.8GB) 16GB 카드부터 전부 올라간다
  assert.deepStrictEqual([c.vram.v4, c.vram.v8, c.vram.v16], [0, 1, 2]);
  assert.deepStrictEqual(c.maker.google, 2);
});
ok('검색어는 조건을 바꿔도 남고, 모두 풀면 지워지고, 저장해 두지 않는다', () => {
  let s = sel({ q: 'qwen' });
  s = Facets.toggle(s, group('size'), 's');
  assert.deepStrictEqual([s.q, s.size], ['qwen', ['s']]);
  assert.strictEqual(Facets.clean({ q: 'qwen', maker: ['gone-lab'] }, groups).q, 'qwen');
  assert.strictEqual(Facets.empty().q, '');
  // 고른 조건(꼬리표)에는 들지 않는다 — 화면이 따로 적는다
  assert.deepStrictEqual(Facets.active(sel({ q: 'qwen' }), groups), []);
  // 길이 한도, 글자가 아닌 값
  assert.strictEqual(Facets.shape({ q: 'x'.repeat(200) }).q.length, Facets.Q_MAX);
  assert.strictEqual(Facets.shape({ q: 7 }).q, '');
  // 저장해 둔 설정에 섞여 있어도 읽지 않는다(앱을 다시 켜면 빈 칸)
  assert.deepStrictEqual(Facets.fromPrefs({ facets: { q: 'qwen', size: ['m'] } }), sel({ size: ['m'] }));
});

console.log('\n선택지 옆 개수');
ok('any·one: 같은 묶음의 다른 선택은 빼고 센다(더 고르면 늘어나는 개수)', () => {
  const c = Facets.counts(sel({ size: ['s'] }), groups, ctx, rowsFor);
  assert.deepStrictEqual(c.size, { s: 3, m: 1, l: 1, xl: 1, xxl: 1 });
  // 다른 묶음의 조건은 반영한다: 4B 이하 가운데 도구 호출이 되는 것은 odd-3b 하나
  assert.deepStrictEqual(c.caps, { tools: 1, vision: 1, thinking: 0 });
  assert.deepStrictEqual(Facets.counts(sel({ age: '7' }), groups, ctx, rowsFor).age, { 7: 2, 30: 3, 90: 4, 180: 4, 365: 6 });
});
ok('all: 이미 고른 것에 더했을 때의 개수', () => {
  const c = Facets.counts(sel({ caps: ['vision'] }), groups, ctx, rowsFor);
  assert.deepStrictEqual(c.caps, { tools: 2, vision: 3, thinking: 1 });
});
ok('VRAM: 선택지마다 그 크기의 그래픽카드 기준으로 센다', () => {
  const c = Facets.counts(Facets.empty(), groups, ctx, rowsFor);
  assert.deepStrictEqual([c.vram.v4, c.vram.v8, c.vram.v24, c.vram.v48], [3, 5, 6, 7]);
  // 다른 조건과 겹쳐서: 이미지 입력이 되고 8GB 에 올라가는 것
  assert.strictEqual(Facets.counts(sel({ caps: ['vision'] }), groups, ctx, rowsFor).vram.v8, 2);
});
ok('나눠 담는 묶음은 개수의 합이 전체와 같다', () => {
  const c = Facets.counts(Facets.empty(), groups, ctx, rowsFor);
  for (const key of ['pc', 'size', 'basis', 'maker']) assert.strictEqual(Object.values(c[key]).reduce((s, x) => s + x, 0), ITEMS.length, key);
});

console.log('\n선택 다루기');
ok('누르면 켜지고 다시 누르면 꺼진다. one 은 하나만 남는다', () => {
  let s = Facets.empty();
  s = Facets.toggle(s, group('size'), 's');
  s = Facets.toggle(s, group('size'), 'm');
  assert.deepStrictEqual(s.size, ['s', 'm']);
  s = Facets.toggle(s, group('size'), 's');
  assert.deepStrictEqual(s.size, ['m']);
  s = Facets.toggle(s, group('age'), '7');
  s = Facets.toggle(s, group('age'), '30');
  assert.strictEqual(s.age, '30');
  s = Facets.toggle(s, group('age'), '30');
  assert.strictEqual(s.age, '');
});
ok('지금 목록에 없는 선택지는 버린다(안 보이는 조건이 목록을 가리지 않게)', () => {
  const s = Facets.clean({ maker: ['google', 'gone-lab'], size: ['s', 'huge'], age: '5', vram: 'v8', pc: 'fast', caps: ['tools', 7] }, groups);
  assert.deepStrictEqual(s, { ...Facets.empty(), maker: ['google'], size: ['s'], vram: 'v8', caps: ['tools'] });
});
ok('고른 조건을 화면 순서대로 적는다', () => {
  const a = Facets.active(sel({ caps: ['thinking', 'tools'], vram: 'v8', maker: [Facets.ETC] }), groups);
  assert.deepStrictEqual(a.map((x) => x.group.key + ':' + x.label), ['vram:8GB 이하', 'caps:웹 검색 · 에이전트', 'caps:추론', 'maker:그 밖']);
});
ok('0.5.1 까지 저장해 둔 화면 설정을 옮긴다', () => {
  assert.deepStrictEqual(Facets.fromPrefs({ sort: 'coding', filters: ['tools', 'fit'] }), sel({ caps: ['tools'], pc: ['fast'] }));
  assert.deepStrictEqual(Facets.fromPrefs({ vram: 'run', filters: ['vision', 'thinking'] }), sel({ caps: ['vision', 'thinking'], pc: ['fast', 'slow'] }));
  assert.deepStrictEqual(Facets.fromPrefs({ vram: 'v8' }), sel({ vram: 'v8' }));
  assert.deepStrictEqual(Facets.fromPrefs({ vram: 'v7' }), Facets.empty());
  assert.deepStrictEqual(Facets.fromPrefs(null), Facets.empty());
  assert.deepStrictEqual(Facets.fromPrefs({ facets: { age: '30', size: ['m'], junk: 1 }, vram: 'v8' }), sel({ age: '30', size: ['m'] }));
});

// ---------- 순위 만들기: 소스 일부를 못 받았을 때 ----------
// 네트워크는 가짜다(global.fetch 를 바꿔 끼운다).
const TPL = '{% for m in messages %}{{ m.content }}{% endfor %}';
const hfModel = (id, p, base) => ({
  id,
  gguf: { total: p * 1e9, chat_template: TPL, context_length: 32768, architecture: 'test' },
  downloads: 1000 + p,
  likes: 10,
  trendingScore: p,
  createdAt: new Date(today - 30 * DAY).toISOString(),
  lastModified: new Date(today - 5 * DAY).toISOString(),
  tags: base ? ['gguf', 'base_model:quantized:' + base] : ['gguf'],
  pipeline_tag: 'text-generation',
});
const treeOf = (name, p) => [4.8, 8.5].map((bpw, i) => ({ type: 'file', path: `${name}-${['Q4_K_M', 'Q8_0'][i]}.gguf`, size: Math.round((p * 1e9 * bpw) / 8) }));
const MAIN = [hfModel('unsloth/Alpha-27B-GGUF', 27, 'lab/Alpha-27B'), hfModel('unsloth/Beta-9B-GGUF', 9, 'lab/Beta-9B'), hfModel('unsloth/Mystery-4B-GGUF', 4)];
const UNC = [hfModel('huihui-ai/Alpha-27B-abliterated-GGUF', 27, 'huihui-ai/Alpha-27B-abliterated'), hfModel('mlabonne/Beta-9B-abliterated-GGUF', 9)];
const TREES = {
  'unsloth/Alpha-27B-GGUF': treeOf('Alpha-27B', 27),
  'unsloth/Beta-9B-GGUF': treeOf('Beta-9B', 9),
  'unsloth/Mystery-4B-GGUF': treeOf('Mystery-4B', 4),
  'huihui-ai/Alpha-27B-abliterated-GGUF': treeOf('Alpha-27B-abliterated', 27),
  'mlabonne/Beta-9B-abliterated-GGUF': treeOf('Beta-9B-abliterated', 9),
};
const ARENA_ROWS = [
  { model_name: 'top-100b', rating: 1500, leaderboard_publish_date: '2026-12-01' },
  { model_name: 'alpha-27b', rating: 1400, leaderboard_publish_date: '2026-12-01' },
  { model_name: 'beta-9b', rating: 1300, leaderboard_publish_date: '2026-12-01' },
];
// failList(미검열 목록인가, 주소) · failTree(저장소) · failArena(부문) 가 true 를 돌려주는 요청은 실패한다(failTree 는 HTTP 상태를 돌려주어도 된다)
//   limit: 모델 목록을 물으면 429 와 함께 이만큼(초) 기다리라고 한다
// → { lists, trees }: 물어본 모델 목록의 주소들, 파일 목록을 물어본 저장소들
function fakeNet({ arena = true, failArena = () => false, failList = () => false, failTree = () => false, limit = 0 } = {}) {
  const net = { lists: [], trees: [] };
  request.blocked.clear();
  request.down.clear();
  const fail = (status, wait) => ({ ok: false, status, headers: new Headers(wait ? { 'Retry-After': String(wait) } : {}), json: async () => ({}), text: async () => '' });
  const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('datasets-server.huggingface.co')) return arena && !(await failArena(/"category"='(\w+)'/.exec(decodeURIComponent(u))[1])) ? json({ rows: ARENA_ROWS.map((row) => ({ row })), num_rows_total: ARENA_ROWS.length }) : fail(503);
    const tree = /\/api\/models\/(.+)\/tree\/main$/.exec(u);
    if (tree) {
      const bad = failTree(tree[1]);
      net.trees.push(tree[1]);
      return bad ? fail(bad === true ? 429 : bad) : json(TREES[tree[1]] || []);
    }
    if (u.includes('/api/models?')) {
      const unc = /search=(abliterated|uncensored|heretic)/.test(u);
      net.lists.push(u);
      return limit ? fail(429, limit) : failList(unc, u) ? fail(503) : json(unc ? UNC : MAIN);
    }
    throw new Error('예상하지 못한 주소: ' + u);
  };
  return net;
}
const rankNames = (list) => list.map((it) => it.name.replace("-GGUF", "")).join(" > ");
const rejects = async (p, re) => {
  let err = null;
  await p.catch((e) => (err = e));
  assert.ok(err && re.test(err.message), '실패해야 한다: ' + (err ? err.message : '성공함'));
};
const oka = async (name, fn) => {
  await fn();
  n++;
  console.log('  ✓ ' + name);
};

(async () => {
  console.log('\n순위 만들기(소스 일부를 못 받았을 때)');
  const realFetch = global.fetch;
  const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'rank-test-' + Date.now());
  fs.mkdirSync(tmp, { recursive: true });
  try {
    let first;
    await oka('다 받았을 때: 순위와 미검열 목록', async () => {
      fakeNet();
      first = await recommend.build({});
      assert.strictEqual(rankNames(first.items), 'Alpha-27B > Beta-9B > Mystery-4B');
      assert.deepStrictEqual(first.items.map((it) => [it.rank, it.score]).slice(0, 2), [[1, 75], [2, 50]]);
      assert.deepStrictEqual(first.items[0].variants.map((v) => v.quant), ['Q4_K_M', 'Q8_0']);
      assert.strictEqual(rankNames(first.uncensored), 'Alpha-27B-abliterated > Beta-9B-abliterated');
      assert.deepStrictEqual([first.sources.arena.ok, first.sources.hf.ok, first.sources.uncensored.ok], [true, true, true]);
      assert.strictEqual(recommend.isStale(first), false);
    });
    await oka('미검열 목록만 못 받으면 지난번 미검열 목록을 그대로 둔다(빈 목록으로 바꾸지 않는다)', async () => {
      fakeNet({ failList: (unc) => unc });
      const r = await recommend.build({ prev: first, prevArena: first.arena });
      assert.strictEqual(rankNames(r.items), 'Alpha-27B > Beta-9B > Mystery-4B');
      assert.deepStrictEqual(r.uncensored, first.uncensored);
      const s = r.sources.uncensored;
      assert.deepStrictEqual([s.ok, s.usedPrevious, s.count], [false, true, 2]);
      assert.ok(/연결하지 못했습니다: HTTP 503/.test(s.error), s.error);
      // 지난번 것이 없으면 빈 목록(그렇다고 본 순위까지 실패하지는 않는다)
      const bare = await recommend.build({});
      assert.deepStrictEqual([bare.items.length, bare.uncensored.length, bare.sources.uncensored.usedPrevious], [3, 0, false]);
      // 이렇게 메운 순위는 6시간이 아니라 20분 뒤에 다시 받는다
      const at = (data, minutes) => recommend.isStale({ ...data, updatedAt: Date.now() - minutes * 60000 });
      assert.deepStrictEqual([at(r, 5), at(r, 21), at(first, 21), at(first, 361)], [false, true, false, true]);
    });
    await oka('목록을 절반도 못 받으면 갱신 실패로 친다(짧아진 순위로 바꾸지 않는다)', async () => {
      // 13개 가운데 제공자별 목록 9개가 실패
      fakeNet({ failList: (unc, u) => !unc && /author=/.test(u) });
      await rejects(recommend.build({ prev: first }), /13개 가운데 4개만 받았습니다: HTTP 503/);
      fakeNet({ failList: (unc) => !unc });
      await rejects(recommend.build({ prev: first }), /Hugging Face 에 연결하지 못했습니다: HTTP 503/);
      // 몇 개만 실패한 것은 나머지로 계속한다
      fakeNet({ failList: (unc, u) => !unc && /author=ggml-org/.test(u) });
      const r = await recommend.build({ prev: first });
      assert.deepStrictEqual([r.items.length, r.sources.hf.ok], [3, true]);
    });
    await oka('파일 목록을 못 받은 모델은 지난번 양자화 목록으로 순위에 남는다', async () => {
      MAIN[1] = { ...MAIN[1], lastModified: new Date(today).toISOString() }; // 그사이 저장소가 바뀌어 파일 목록을 다시 봐야 한다
      fakeNet({ failTree: (id) => id === 'unsloth/Beta-9B-GGUF' });
      const r = await recommend.build({ prev: first });
      assert.strictEqual(rankNames(r.items), 'Alpha-27B > Beta-9B > Mystery-4B');
      assert.deepStrictEqual(r.items[1].variants, first.items[1].variants);
      assert.strictEqual(r.sources.hf.reused, 1);
      // 처음 보는 모델이면(지난번 것이 없으면) 이번에는 빠진다
      const bare = await recommend.build({});
      assert.strictEqual(rankNames(bare.items), 'Alpha-27B > Mystery-4B');
    });
    await oka('LMArena 를 못 받으면 지난번 점수로 매긴다', async () => {
      fakeNet({ arena: false });
      const r = await recommend.build({ prev: first, prevArena: first.arena });
      assert.deepStrictEqual([r.sources.arena.ok, r.sources.arena.usedPrevious], [false, true]);
      assert.deepStrictEqual(r.items.map((it) => it.score), first.items.map((it) => it.score));
    });
    await oka('갱신에 실패하면 저장해 둔 순위가 그대로 남는다', async () => {
      recommend.init(tmp);
      fakeNet();
      const saved = await recommend.refresh();
      const file = path.join(tmp, 'recommendations.json');
      assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).updatedAt, saved.updatedAt);
      fakeNet({ failList: (unc) => !unc });
      await rejects(recommend.refresh(), /연결하지 못했습니다/);
      assert.strictEqual((await recommend.cached()).updatedAt, saved.updatedAt);
      assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).items.length, 3);
      // 미검열 목록만 실패한 갱신: 저장된 파일에도 지난번 미검열 목록이 남는다
      fakeNet({ failList: (unc) => unc });
      await recommend.refresh();
      const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual([disk.uncensored.length, disk.sources.uncensored.usedPrevious], [2, true]);
      assert.deepStrictEqual(fs.readdirSync(tmp), ['recommendations.json']);
    });
    // 만든 지 minutes 분이 지났을 때 다시 받을 때가 됐는가
    const stale = (data, minutes) => recommend.isStale({ ...data, updatedAt: Date.now() - minutes * 60000 });
    await oka('한 부문의 점수만 못 받으면: 그 부문만 지난번 것으로 메우고 나머지 점수와 목록은 새것을 쓴다 · 6시간이 아니라 20분 뒤에 다시', async () => {
      // 지난번 점수: 종합은 모두 1200, 코딩은 지금보다 7점씩 높았다
      const before = { ...first.arena, entries: first.arena.entries.map((e) => ({ ...e, ratings: { overall: 1200, coding: e.ratings.coding + 7, korean: 1200 } })) };
      fakeNet({ failArena: (cat) => cat === 'coding' });
      const r = await recommend.build({ prev: first, prevArena: before });
      assert.deepStrictEqual(r.items.slice(0, 2).map((it) => [it.arena.overall, it.arena.coding, it.arena.korean]), [[1400, 1407, 1400], [1300, 1307, 1300]]);
      assert.deepStrictEqual([r.sources.arena.ok, r.sources.arena.missed, r.sources.hf.ok, r.items.length], [true, 1, true, 3]);
      assert.deepStrictEqual([stale(r, 5), stale(r, 21), recommend.partial(r), recommend.RETRY_MS], [false, true, true, 20 * 60000]);
      assert.deepStrictEqual([stale(first, 21), recommend.partial(first), recommend.partial(null)], [false, false, false]);
    });
    await oka('파일 목록을 못 받아 빠진 모델은 "못 받은 것"으로 세어 곧 다시 받는다 · 없어진 저장소는 세지 않는다', async () => {
      const missing = (status) => (id) => id === 'unsloth/Mystery-4B-GGUF' && status;
      fakeNet({ failTree: missing(503) });
      const r = await recommend.build({});
      assert.deepStrictEqual([rankNames(r.items), r.sources.hf.missed, stale(r, 21)], ['Alpha-27B > Beta-9B', 1, true]);
      fakeNet({ failTree: missing(404) });
      const gone = await recommend.build({});
      assert.deepStrictEqual([rankNames(gone.items), gone.sources.hf.missed, stale(gone, 21)], ['Alpha-27B > Beta-9B', 0, false]);
    });
    await oka('다시 받을 때: 그대로인 저장소의 파일 목록은 묻지 않고, 바뀐 저장소와 지난번에 못 받은 저장소만 묻는다(앱을 다시 켠 뒤에도)', async () => {
      const [ALPHA, BETA] = ['unsloth/Alpha-27B-GGUF', 'unsloth/Beta-9B-GGUF'];
      const touch = (i, days) => (MAIN[i] = { ...MAIN[i], lastModified: new Date(today - days * DAY).toISOString() });
      let net = fakeNet();
      const all = await recommend.build({});
      assert.deepStrictEqual(net.trees.sort(), Object.keys(TREES).sort(), '처음에는 모두 묻는다');
      net = fakeNet();
      const same = await recommend.build({ prev: all });
      assert.deepStrictEqual([net.trees, same.items, same.uncensored], [[], all.items, all.uncensored]);
      // Beta 저장소에 새 파일이 올라왔다
      touch(1, 2);
      TREES[BETA] = [...TREES[BETA], { type: 'file', path: 'Beta-9B-Q6_K.gguf', size: Math.round((9e9 * 6.5) / 8) }];
      net = fakeNet();
      let r = await recommend.build({ prev: all });
      assert.deepStrictEqual([net.trees, r.items[1].variants.map((v) => v.quant)], [[BETA], ['Q4_K_M', 'Q6_K', 'Q8_0']]);
      // Alpha 도 바뀌었는데 이번에는 못 받았다: 지난 것을 쓰고, 다음번에 다시 묻는다
      touch(0, 1);
      fakeNet({ failTree: (id) => id === ALPHA });
      recommend.init(tmp);
      r = await recommend.refresh();
      assert.deepStrictEqual([r.sources.hf.reused, r.items[0].variants], [1, all.items[0].variants]);
      const file = require.resolve('../../src/main/recommend');
      delete require.cache[file];
      const again = require(file); // 앱을 다시 켰다: 저장해 둔 순위에서 이어 간다
      again.init(tmp);
      net = fakeNet();
      r = await again.refresh();
      assert.deepStrictEqual([net.trees, r.sources.hf.reused, r.items.length, r.uncensored.length], [[ALPHA], 0, 3, 2]);
      net = fakeNet();
      await again.refresh();
      assert.deepStrictEqual(net.trees, []);
    });
    await oka('요청 제한에 걸리면: 나머지 목록까지 하나씩 물어보지 않고, 얼마 뒤에 될지 알린다', async () => {
      const net = fakeNet({ limit: 240 });
      await rejects(recommend.build({ prev: first }), /^Hugging Face 목록을 받지 못했습니다: 요청이 너무 많아 서버가 잠시 막았습니다\. 4분 뒤에 다시 해 주세요$/);
      assert.ok(net.lists.length <= 8, net.lists.length + '번 물었다'); // 한꺼번에 묻는 넷씩, 두 목록
    });
    await oka('요청 제한이 1초쯤 걸렸다 풀리면: 그동안 물어보려던 모델들이 빠지지 않는다', async () => {
      // 처음 받는 순위(지난 목록이 없다). 파일 목록을 일곱 번째 물을 때부터 1초 동안 막는다
      const id = (i) => `unsloth/Model${String.fromCharCode(65 + i)}x-${8 + i}B-GGUF`;
      const many = Array.from({ length: 20 }, (_, i) => ({ ...MAIN[0], id: id(i), gguf: { ...MAIN[0].gguf, total: (8 + i) * 1e9 }, tags: [] }));
      fakeNet();
      const plain = global.fetch;
      let until = 0;
      let n = 0;
      let refused = 0;
      global.fetch = async (url) => {
        const m = /\/api\/models\/(.+)\/tree\/main$/.exec(String(url));
        if (!m && /\/api\/models\?/.test(String(url)) && !/search=/.test(String(url))) return { ok: true, status: 200, text: async () => JSON.stringify(many) };
        if (!m) return plain(url);
        if (++n === 7) until = Date.now() + 1000;
        const no = Date.now() < until;
        await new Promise((r) => setTimeout(r, no ? 2 : 40)); // 막히기 전에 물은 것은 그 뒤에 답이 와서, 다음 모델을 물으려 한다
        if (no) return refused++, { ok: false, status: 429, headers: new Headers({ RateLimit: '"api";r=0;t=1' }), text: async () => '' };
        const at = many.findIndex((x) => x.id === m[1]);
        return { ok: true, status: 200, text: async () => JSON.stringify([{ type: 'file', path: 'm-Q4_K_M.gguf', size: Math.round(((8 + at) * 1e9 * 4.8) / 8) }]) };
      };
      const r = await recommend.build({});
      assert.ok(refused > 0);
      assert.deepStrictEqual([r.items.filter((x) => /^Model/.test(x.name)).length, r.sources.hf.missed], [20, 0]);
    });
    await oka('이미 받는 중이면 새로 시작하지 않고 그것을 함께 기다린다', async () => {
      const net = fakeNet();
      const [a, b] = await Promise.all([recommend.refresh(), recommend.refresh()]);
      assert.strictEqual(a, b);
      assert.strictEqual(new Set(net.lists).size, net.lists.length, '같은 목록을 두 번 물었다');
      assert.notStrictEqual(await recommend.refresh(), a); // 끝난 뒤에는 새로 받는다
    });
    await oka('갱신이 끝난 뒤에 늦게 온 진행 글은 넘기지 않는다(화면이 "받는 중"에 머물지 않게)', async () => {
      // 코딩 점수를 받아 둔 적이 없는 PC: 코딩을 못 받으면 한국어 점수가 오기를 기다리지 않고 갱신이 끝난다
      const dir = path.join(tmp, 'late');
      fs.mkdirSync(dir);
      const bare = { ...first.arena, entries: first.arena.entries.map((e) => ({ ...e, ratings: { overall: e.ratings.overall } })) };
      fs.writeFileSync(path.join(dir, 'recommendations.json'), JSON.stringify({ ...first, arena: bare }));
      const file = require.resolve('../../src/main/recommend');
      delete require.cache[file];
      const again = require(file);
      again.init(dir);
      let come;
      const late = new Promise((r) => (come = r));
      fakeNet({ failArena: (cat) => cat === 'coding' || (cat === 'korean' && late.then(() => false)) });
      const said = [];
      await again.refresh({ log: (m) => said.push(m) });
      const before = said.slice();
      come();
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(before.length > 0 && !before.some((m) => /korean/.test(m)), before.join(' / '));
      assert.deepStrictEqual(said, before);
    });
  } finally {
    global.fetch = realFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${n}개 통과`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

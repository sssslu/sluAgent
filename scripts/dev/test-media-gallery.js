// 확인: 만든 결과의 보관(media/outputs.js) — 보기 · 찾기 · 즐겨찾기 · 보관 · 휴지통 · 넣었던 그림 · 작은 그림, 그리고 ZIP(zip.js)과 파일 복사(clipfiles.js).
//   node scripts/dev/test-media-gallery.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { runner } = require('./media-fakes');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-gallery-test-' + Date.now());
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
fs.mkdirSync(tmp, { recursive: true });

const outputs = require('../../src/main/media/outputs');
const paths = require('../../src/main/media/paths');
const { writeZip } = require('../../src/main/media/zip');
const { copyFiles } = require('../../src/main/clipfiles');
const { POWERSHELL, TAR } = require('../../src/main/sysbin');

const T = runner('test-media-gallery');
const pic = (role, text, ext = 'png') => ({ role, ext, data: Buffer.from(text) });
const ids = (r) => r.items.map((o) => o.id);
const srcFiles = () => fs.readdirSync(paths.sourcesDir('image')).sort();

(async () => {
  const save = (n, meta, extra) => outputs.save({ kind: 'image', ext: 'png', data: Buffer.from('image-' + n), id: `20261226-1200${String(n).padStart(2, '0')}-0000`, meta: { seed: n, modelName: 'Chroma1-HD', prompt: 'p' + n, ...meta }, ...extra });
  const A = await save(1, { prompt: '눈 덮인 산장, 따뜻한 불빛' });
  const B = await save(2, { prompt: '붉은 재킷으로', modelName: 'Qwen Edit' }, { sources: [pic('ref', 'photo')] });
  const C = await save(3, { prompt: '푸른 재킷으로', modelName: 'Qwen Edit' }, { sources: [pic('ref', 'photo'), pic('ref', 'second', 'jpg')] });
  const D = await save(4, { prompt: '산과 호수' });

  await T.test('주소: 원본 · 작은 그림 · 넣었던 그림을 함께 알려 준다', () => {
    assert.match(A.url, /^sluagent-media:\/\/out\/image\/20261226-120001-0000\.png$/);
    assert.match(A.thumbUrl, /^sluagent-media:\/\/thumb\/image\/20261226-120001-0000\.jpg$/);
    assert.deepStrictEqual(C.sources.map((s) => [s.role, s.url.startsWith('sluagent-media://src/image/'), path.extname(s.file)]), [['ref', true, '.png'], ['ref', true, '.jpg']]);
    assert.strictEqual(fs.readFileSync(outputs.resolveUrl(C.sources[0].url).file, 'utf8'), 'photo');
  });

  await T.test('넣었던 그림은 같은 것이면 한 번만 둔다', () => {
    assert.strictEqual(srcFiles().length, 2);
    assert.strictEqual(B.sources[0].file, C.sources[0].file);
  });

  await T.test('보기와 수 · 차례 · 나눠 읽기 · 날짜별 수', async () => {
    const r = await outputs.list('image');
    assert.deepStrictEqual(ids(r), [D.id, C.id, B.id, A.id]);
    assert.deepStrictEqual(r.counts, { all: 4, favorite: 0, archived: 0, trash: 0 });
    assert.deepStrictEqual(ids(await outputs.list('image', { sort: 'old', offset: 1, limit: 2 })), [B.id, C.id]);
    const day = r.items[0].day;
    assert.match(day, /^\d{4}-\d\d-\d\d$/);
    assert.deepStrictEqual(r.days, { [day]: 4 });
    assert.strictEqual((await outputs.ids('image', { day })).length, 4);
    assert.strictEqual((await outputs.ids('image', { day: '2001-01-01' })).length, 0);
    assert.strictEqual((await outputs.list('nope')).total, 0);
  });

  await T.test('찾기: 글 · 모델 · 시드 · 날짜, 띄어 쓴 낱말은 모두 들어 있어야 한다', async () => {
    const find = async (q) => ids(await outputs.list('image', { q, sort: 'old' }));
    assert.deepStrictEqual(await find('재킷'), [B.id, C.id]);
    assert.deepStrictEqual(await find('qwen 푸른'), [C.id]);
    assert.deepStrictEqual(await find('  산  '), [A.id, D.id]);
    assert.deepStrictEqual(await find('CHROMA1 호수'), [D.id]);
    const d = new Date();
    assert.strictEqual((await find(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`)).length, 4);
    assert.deepStrictEqual(await find('없는말'), []);
  });

  await T.test('즐겨찾기 · 보관: 전체에는 그대로 보이고, 앱을 다시 켜도 남는다', async () => {
    assert.strictEqual(await outputs.mark('image', [A.id, B.id, 'nope'], { favorite: true }), 2);
    assert.strictEqual(await outputs.mark('image', [B.id], { archived: true, evil: '<x>' }), 1);
    const r = await outputs.list('image');
    assert.deepStrictEqual(r.counts, { all: 4, favorite: 2, archived: 1, trash: 0 });
    assert.deepStrictEqual(ids(await outputs.list('image', { view: 'favorite' })), [B.id, A.id]);
    const saved = JSON.parse(fs.readFileSync(path.join(paths.outputsDir('image'), B.id + '.json'), 'utf8'));
    assert.deepStrictEqual([saved.favorite, saved.archived, saved.evil, saved.url], [true, true, undefined, undefined]);
    await outputs.mark('image', [A.id], { favorite: false });
    assert.strictEqual('favorite' in JSON.parse(fs.readFileSync(path.join(paths.outputsDir('image'), A.id + '.json'), 'utf8')), false);
  });

  await T.test('휴지통: 다른 보기에서 빠지고, 되살리면 표시까지 그대로 돌아온다', async () => {
    await outputs.mark('image', [B.id, D.id], { trashed: true });
    let r = await outputs.list('image');
    assert.deepStrictEqual([ids(r), r.counts, r.trashBytes], [[C.id, A.id], { all: 2, favorite: 0, archived: 0, trash: 2 }, 'image-2'.length * 2]);
    assert.ok(fs.existsSync(outputs.fileOf(B)), '휴지통으로 옮겼을 뿐인데 파일을 지웠다');
    await outputs.mark('image', [B.id], { trashed: false });
    r = await outputs.list('image', { view: 'archived' });
    assert.deepStrictEqual([ids(r), r.items[0].favorite], [[B.id], true]);
  });

  await T.test('영구 삭제: 휴지통에 든 것만 지운다 · 넣었던 그림은 쓰는 결과가 하나도 없을 때 지운다', async () => {
    outputs.setShrink(() => Buffer.from('small'));
    await outputs.open(D.thumbUrl);
    const thumb = path.join(paths.thumbsDir('image'), D.id + '.jpg');
    assert.ok(fs.existsSync(thumb));
    assert.deepStrictEqual(await outputs.purge('image', [A.id, D.id, 'x']), { removed: [D.id], locked: 0 });
    assert.ok(fs.existsSync(outputs.fileOf(A)) && !fs.existsSync(outputs.fileOf(D)) && !fs.existsSync(thumb));
    await outputs.mark('image', [B.id, C.id], { trashed: true });
    await outputs.purge('image', [C.id]);
    assert.deepStrictEqual(srcFiles(), [B.sources[0].file], 'B 가 아직 쓰는 그림은 남아야 한다');
    await outputs.purge('image', [B.id]);
    assert.deepStrictEqual(srcFiles(), []);
    assert.strictEqual((await outputs.list('image', { view: 'trash' })).total, 0);
  });

  await T.test('다른 프로그램이 열어 둔 파일은 지우지 못했다고 알리고 기록을 남긴다', async () => {
    const E = await save(5, {});
    await outputs.mark('image', [E.id], { trashed: true });
    // 공유하지 않고 열어 둔다(그림 편집기가 잡고 있는 것처럼)
    const hold = require('child_process').spawn(POWERSHELL, ['-NoProfile', '-Command', `$f=[IO.File]::Open('${outputs.fileOf(E)}','Open','Read','None'); 'held'; Start-Sleep 20`], { windowsHide: true });
    await new Promise((r) => hold.stdout.once('data', r));
    try {
      assert.deepStrictEqual(await outputs.purge('image', [E.id]), { removed: [], locked: 1 });
      assert.strictEqual((await outputs.list('image', { view: 'trash' })).total, 1);
    } finally {
      hold.kill();
      await new Promise((r) => hold.once('close', r));
    }
    assert.strictEqual((await outputs.purge('image', [E.id])).removed.length, 1);
  });

  await T.test('작은 그림: 한 번만 만들고, 만들지 못하면 원본을 보여 준다', async () => {
    let made = 0;
    outputs.setShrink((file, px) => ((made += 1), px === 560 && fs.readFileSync(file).length ? Buffer.from('thumb') : null));
    const [x, y] = await Promise.all([outputs.open(A.thumbUrl), outputs.open(A.thumbUrl)]);
    assert.deepStrictEqual([made, fs.readFileSync(x.file, 'utf8'), x.mime, y.file === x.file], [1, 'thumb', 'image/jpeg', true]);
    const F = await save(6, {});
    outputs.setShrink(() => null);
    assert.deepStrictEqual(await outputs.open(F.thumbUrl), { file: outputs.fileOf(F), mime: 'image/png' });
    outputs.setShrink(() => {
      throw new Error('깨진 그림');
    });
    assert.strictEqual((await outputs.open(F.thumbUrl)).file, outputs.fileOf(F));
    assert.strictEqual(await outputs.open('sluagent-media://thumb/image/20200101-000000-0000.jpg'), null);
  });

  await T.test('탐색기에서 결과를 지우면 목록에서 빠지고, 남은 그림 조각은 다음에 켤 때 치운다', async () => {
    const G = await save(7, {}, { sources: [pic('init', 'lonely')] });
    outputs.setShrink(() => Buffer.from('small'));
    await outputs.open(G.thumbUrl);
    fs.rmSync(outputs.fileOf(G));
    assert.ok(!ids(await outputs.list('image')).includes(G.id));
    fs.rmSync(path.join(paths.outputsDir('image'), G.id + '.json'));
    await outputs.cleanup();
    assert.deepStrictEqual([srcFiles(), fs.existsSync(path.join(paths.thumbsDir('image'), G.id + '.jpg')), fs.existsSync(path.join(paths.thumbsDir('image'), A.id + '.jpg'))], [[], false, true]);
    // 그림 파일만 지우고 기록은 남겨 둔 경우: 기록까지 치운다
    const K = await save(9, {}, { sources: [pic('init', 'half gone')] });
    fs.rmSync(outputs.fileOf(K));
    await outputs.cleanup();
    assert.deepStrictEqual([srcFiles(), fs.existsSync(path.join(paths.outputsDir('image'), K.id + '.json'))], [[], false]);
    // 읽을 수 없는 기록이 있으면(그 결과의 그림일 수 있다) 손대지 않는다
    await save(8, {}, { sources: [pic('ref', 'keep me')] });
    fs.writeFileSync(path.join(paths.outputsDir('image'), '20261226-130000-0000.json'), '{깨진');
    fs.writeFileSync(path.join(paths.sourcesDir('image'), 'unknown.png'), 'maybe');
    await outputs.cleanup();
    assert.strictEqual(srcFiles().length, 2);
    fs.rmSync(path.join(paths.outputsDir('image'), '20261226-130000-0000.json'));
    // 폴더를 잠깐 읽지 못한 것을 "모두 지워졌다"로 보지 않는다
    const fsp = require('fs').promises;
    const real = fsp.readdir;
    const before = (await outputs.list('image')).total;
    fsp.readdir = async () => {
      throw Object.assign(new Error('잠김'), { code: 'EPERM' });
    };
    try {
      assert.strictEqual((await outputs.list('image')).total, before);
      await outputs.cleanup();
    } finally {
      fsp.readdir = real;
    }
    assert.strictEqual(srcFiles().length, 2);
  });

  await T.test('크게 보기에서 넘기기: 불러오지 않은 것까지, 보기에서 빠진 것에서도 앞뒤를 안다', async () => {
    const list = await outputs.ids('image', {});
    const [first, second, third] = list;
    let r = await outputs.near('image', second, {});
    assert.deepStrictEqual([r.item.id, r.n, r.total, r.prev.id, r.next.id], [second, 2, list.length, first, third]);
    r = await outputs.near('image', first, {});
    assert.deepStrictEqual([r.n, r.prev, r.next.id], [1, null, second]);
    r = await outputs.near('image', second, { sort: 'old' });
    assert.deepStrictEqual([r.n, r.prev.id, r.next.id], [list.length - 1, third, first]);
    await outputs.mark('image', [first, third], { favorite: true });
    r = await outputs.near('image', second, { view: 'favorite' }); // 이 보기에는 없는 것
    assert.deepStrictEqual([r.item.id, r.n, r.total, r.prev.id, r.next.id], [second, 0, 2, first, third]);
    assert.deepStrictEqual(await outputs.near('nope', second, {}), { item: null, n: 0, total: 0, prev: null, next: null });
    await outputs.mark('image', [first, third], { favorite: false });
  });

  await T.test('전용 주소는 정해진 폴더 밖을 내주지 않는다', () => {
    for (const bad of ['sluagent-media://out/image/..%2F..%2Fsecret.png', 'sluagent-media://out/image/a%5Cb.png', 'sluagent-media://src/image/..%2Fx.png', 'sluagent-media://out/other/x.png', 'sluagent-media://else/image/x.png', 'sluagent-media://constructor/image/x.png', 'file:///c:/x.png', `sluagent-media://out/image/${A.id}.json`, 'sluagent-media://out/image/sub/x.png', 'sluagent-media://out/image/%E0%A4%A']) {
      assert.strictEqual(outputs.resolveUrl(bad), null, bad);
    }
  });

  await T.test('많아도 빠르다: 3천 장의 목록 · 찾기 · 표시', async () => {
    const dir = paths.ensure(paths.outputsDir('video'));
    for (let i = 0; i < 3000; i++) {
      const id = `20260101-${String(Math.floor(i / 3600)).padStart(2, '0')}${String(Math.floor(i / 60) % 60).padStart(2, '0')}${String(i % 60).padStart(2, '0')}-0000`;
      fs.writeFileSync(path.join(dir, id + '.webm'), 'v');
      fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify({ id, kind: 'video', file: id + '.webm', ext: 'webm', bytes: 1, createdAt: 1767225600000 + i * 1000, prompt: 'clip ' + i, seed: i }));
    }
    const [a, b] = await Promise.all([outputs.list('video', { limit: 48 }), outputs.list('video', { limit: 1 })]); // 켜자마자 여럿이 부른다
    assert.deepStrictEqual([a.total, b.total], [3000, 3000]);
    const t1 = Date.now();
    for (let i = 0; i < 10; i++) await outputs.list('video', { q: 'clip 29', limit: 48 });
    const warm = (Date.now() - t1) / 10;
    assert.ok(warm < 150, `찾기 ${warm}ms`);
    // 앱을 다시 켰을 때(다른 프로세스): 읽어 둔 모음을 쓰되, 그사이 바뀐 기록은 새로 읽는다
    const some = a.items[0].id;
    await outputs.mark('video', [some], { favorite: true });
    const again = spawnSync(process.execPath, ['-e', `const o = require(${JSON.stringify(require.resolve('../../src/main/media/outputs'))}); const t = Date.now(); o.list('video', { view: 'favorite' }).then((r) => console.log(JSON.stringify([r.counts.all, r.items.map((x) => x.id), Date.now() - t])));`], { encoding: 'utf8' });
    const [all, fav, ms] = JSON.parse(again.stdout);
    assert.deepStrictEqual([all, fav], [3000, [some]], again.stderr);
    console.log('  (3천 장: 찾기 ' + warm + 'ms · 다시 켰을 때 첫 목록 ' + ms + 'ms)');
    assert.ok(ms < 3000, `다시 켰을 때 ${ms}ms`);
  });

  // ---------- ZIP ----------
  const FILES = [
    { name: '2026-12-26/한글 이름.png', data: crypto.randomBytes(3 * 1024 * 1024 + 17) },
    { name: '2026-12-26/empty.txt', data: Buffer.alloc(0) },
    { name: '2026-12-25/b.png', data: crypto.randomBytes(1000) },
  ].map((f, i) => {
    const file = path.join(tmp, 'zip-src-' + i);
    fs.writeFileSync(file, f.data);
    return { ...f, file, time: new Date(2026, 11, 26, 13, 5, 8).getTime() };
  });
  const same = (dir) => {
    for (const f of FILES) assert.ok(fs.readFileSync(path.join(dir, ...f.name.split('/'))).equals(f.data), f.name);
  };

  for (const [title, wide] of [['보통', false], ['ZIP64(4GB 를 넘을 때의 형식)', true]]) {
    await T.test(`ZIP ${title}: Windows 의 두 프로그램이 풀어도 내용이 그대로다`, async () => {
      const zip = path.join(tmp, `out-${wide}.zip`);
      await writeZip(zip, FILES, wide ? { limit: 0 } : undefined);
      const a = path.join(tmp, 'tar-' + wide);
      fs.mkdirSync(a);
      const t = spawnSync(TAR, ['-xf', zip, '-C', a], { encoding: 'utf8' });
      assert.strictEqual(t.status, 0, t.stderr);
      // tar 는 UTF-8 이름을 화면의 코드 페이지로 바꾸다가 실패할 수 있어, 한글 이름은 아래의 .NET 으로 본다
      const b = path.join(tmp, 'net-' + wide);
      const n = spawnSync(POWERSHELL, ['-NoProfile', '-Command', `Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory('${zip}', '${b}')`], { encoding: 'utf8' });
      assert.strictEqual(n.status, 0, n.stderr);
      same(b);
      assert.strictEqual(fs.statSync(path.join(b, '2026-12-25', 'b.png')).mtime.getHours(), 13);
    });
  }

  await T.test('ZIP: 도중에 실패하면 반쯤 쓴 파일을 남기지 않는다', async () => {
    const zip = path.join(tmp, 'bad.zip');
    const left = () => fs.readdirSync(tmp).filter((n) => n.startsWith('bad.zip'));
    await assert.rejects(() => writeZip(zip, [FILES[0], { name: 'x', file: path.join(tmp, 'no-such') }]));
    assert.deepStrictEqual(left(), []);
    const ctrl = new AbortController();
    const job = writeZip(zip, FILES, { signal: ctrl.signal });
    ctrl.abort();
    await assert.rejects(job, { name: 'AbortError' });
    assert.deepStrictEqual(left(), []);
  });

  await T.test('ZIP: 같은 이름으로 겹쳐 저장해도 먼저 것을 망가뜨리지 않는다', async () => {
    const zip = path.join(tmp, 'twice.zip');
    const [a, b] = await Promise.all([writeZip(zip, FILES), new Promise((r) => setTimeout(r, 3)).then(() => writeZip(zip, FILES))].map((p) => p.then(() => 'ok', (e) => e.message)));
    assert.deepStrictEqual([a, b], ['ok', 'ok']);
    assert.strictEqual(spawnSync(TAR, ['-tf', zip]).status, 0);
    assert.deepStrictEqual(fs.readdirSync(tmp).filter((n) => n.startsWith('twice')), ['twice.zip']);
  });

  await T.test('파일 복사: 한글 · 대괄호 · 따옴표가 든 경로를 그대로 넘긴다(클립보드는 건드리지 않고 확인한다)', async () => {
    const odd = ["그림 [1] '작은' & $x.png", 'plain.png'].map((n) => path.join(tmp, n));
    for (const f of odd) fs.writeFileSync(f, 'x');
    await copyFiles(odd, { dry: true });
    await assert.rejects(() => copyFiles([path.join(tmp, 'gone.png')], { dry: true }), /복사하지 못했습니다/);
  });

  const failed = T.done();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

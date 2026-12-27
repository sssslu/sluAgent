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
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
fs.mkdirSync(tmp, { recursive: true });

const outputs = require('../../src/main/media/outputs');
const paths = require('../../src/main/media/paths');
const { writeZip } = require('../../src/main/media/zip');
const { copyFiles } = require('../../src/main/clipfiles');
const { POWERSHELL, TAR } = require('../../src/main/sysbin');

const T = runner('test-media-gallery');
const fsp = fs.promises;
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

  await T.test('저장하다 디스크가 가득 차면 반쪽 그림도 반쪽 원본도 남기지 않고 까닭을 알린다 · 넣었던 그림만 남기지 못했으면 결과는 남긴다', async () => {
    const real = fsp.writeFile;
    const here = () => fs.readdirSync(paths.outputsDir('image'), { recursive: true }).sort();
    const photo = crypto.randomBytes(5000);
    const one = () => save(40, {}, { data: crypto.randomBytes(2000), sources: [{ role: 'ref', ext: 'png', data: photo }] });
    let left = 0; // 디스크에 남은 바이트: 들어가는 만큼만 쓰이고 오류가 난다
    fsp.writeFile = async (f, data, ...a) => {
      if (!String(f).startsWith(paths.outputsRoot())) return real(f, data, ...a);
      const buf = Buffer.from(data);
      const fit = buf.subarray(0, left);
      left -= fit.length;
      await real(f, fit, ...a);
      if (fit.length < buf.length) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    };
    try {
      const before = here();
      // 그림을 쓰다가 · 넣었던 그림을 쓰다가
      for (const n of [500, 3000]) {
        left = n;
        const e = await one().then(() => null, (x) => x);
        assert.deepStrictEqual(here(), before, `${n}바이트가 남았을 때 쓰다 만 것이 남았다`);
        assert.match(String(e), /^Error: 디스크가 가득 차 결과를 저장하지 못했습니다/);
      }
      left = Infinity; // 자리를 비웠다: 같은 그림을 다시 넣으면 온전한 것이 남는다
      const r = await one();
      assert.ok(fs.readFileSync(path.join(paths.sourcesDir('image'), r.sources[0].file)).equals(photo), '반쪽짜리를 다 쓰인 것으로 알았다');
      fsp.writeFile = async (f, ...a) => (String(f).startsWith(paths.sourcesDir('image')) ? Promise.reject(Object.assign(new Error('EPERM'), { code: 'EPERM' })) : real(f, ...a));
      const lone = await save(41, {}, { sources: [pic('ref', 'blocked')] });
      assert.deepStrictEqual([lone.sources, fs.existsSync(outputs.fileOf(lone))], [[], true]);
    } finally {
      fsp.writeFile = real;
    }
  });

  // ---------- 기록 모음(media\index) · 여럿을 한꺼번에 ----------
  const OUT = require.resolve('../../src/main/media/outputs');
  const anew = () => (delete require.cache[OUT], require(OUT)); // 앱을 다시 켠 것처럼: 읽어 둔 것이 없다
  const sounds = paths.outputsDir('audio');
  const shelfFile = path.join(paths.root(), 'index', 'audio.json');
  const shelf = () => Object.keys(JSON.parse(fs.readFileSync(shelfFile, 'utf8')));
  // 그날 0시부터 1초에 하나씩 만든 소리 n 개를 놓아둔다 → id 들
  const put = (day, n, more = () => ({})) => {
    fs.mkdirSync(sounds, { recursive: true });
    return Array.from({ length: n }, (_, i) => {
      const id = `${day}-00${String(Math.floor(i / 60)).padStart(2, '0')}${String(i % 60).padStart(2, '0')}-0000`;
      fs.writeFileSync(path.join(sounds, id + '.wav'), 'v');
      fs.writeFileSync(path.join(sounds, id + '.json'), JSON.stringify({ id, kind: 'audio', file: id + '.wav', ext: 'wav', bytes: 1, createdAt: 1767225600000 + i, text: `말 ${day} ${i}.`, ...more(i) }));
      return id;
    });
  };
  // 그동안 기록 파일을 연 수
  const opened = async (fn) => {
    const real = fsp.readFile;
    let n = 0;
    fsp.readFile = (f, ...a) => (path.dirname(String(f)) === sounds && n++, real(f, ...a));
    try {
      await fn();
    } finally {
      fsp.readFile = real;
    }
    return n;
  };

  await T.test('기록 모음: 몇 개를 영구 삭제해도 모음은 남고 지운 것의 글만 빠진다(다시 켰을 때 기록을 하나씩 열지 않는다)', async () => {
    const all = put('20260201', 260);
    const gone = [all[3], all[100], all[259]];
    let o = anew();
    assert.strictEqual(await opened(() => o.list('audio')), 260);
    await o.mark('audio', gone, { trashed: true });
    assert.strictEqual((await o.purge('audio', gone)).removed.length, 3);
    assert.ok(fs.existsSync(shelfFile), '모음을 통째로 버렸다');
    assert.deepStrictEqual([shelf().length, shelf().filter((id) => gone.includes(id)), /말 20260201 (3|100|259)\./.test(fs.readFileSync(shelfFile, 'utf8'))], [257, [], false]);
    o = anew();
    let r;
    assert.deepStrictEqual([await opened(async () => (r = await o.list('audio'))), r.total], [0, 257]);
  });

  await T.test('결과 파일만 없어진 기록은 부를 때마다 다시 읽지 않는다 · 모음에 든 다른 기록을 잃지 않는다 · 파일이 돌아오면 다시 보인다', async () => {
    const o = anew();
    const total = async () => (await o.list('audio')).total;
    assert.strictEqual(await total(), 257);
    const today = put('20260202', 150);
    assert.strictEqual(await total(), 407);
    today.push(...put('20260203', 150));
    assert.strictEqual(await total(), 557); // 조금씩 늘어난 것은 아직 모음에 없다
    for (const id of today) fs.renameSync(path.join(sounds, id + '.wav'), path.join(tmp, id + '.wav')); // 탐색기에서 다른 폴더로 옮겼다
    assert.strictEqual(await total(), 257);
    assert.strictEqual(await opened(total), 0, '부를 때마다 모두 다시 읽는다');
    assert.strictEqual(shelf().length, 257, '모음에 있던 것이 사라졌다');
    fs.renameSync(path.join(tmp, today[0] + '.wav'), path.join(sounds, today[0] + '.wav'));
    assert.deepStrictEqual([await total(), !!(await o.ids('audio')).find((id) => id === today[0])], [258, true]);
    for (const id of today) for (const e of ['.wav', '.json']) fs.rmSync(path.join(sounds, id + e), { force: true });
  });

  await T.test('남은 대기열이 만든 것 찾기(앱을 켤 때): 그 묶음보다 앞의 기록은 열지 않고, 많으면 기록 모음을 쓴다', async () => {
    const batch = '20260301-000000-0000';
    put('20260302', 5, (i) => ({ batch, nth: i }));
    put('20260303', 3, (i) => ({ batch: '20260301-000000-0001', nth: i }));
    fs.rmSync(shelfFile);
    let o = anew();
    let got;
    const find = async () => (got = (await o.ofBatch('audio', batch)).map((r) => r.nth).sort((a, b) => a - b));
    assert.deepStrictEqual([await opened(find), got], [8, [0, 1, 2, 3, 4]]);
    assert.strictEqual((await o.list('audio')).total, 257 + 8, '묶음을 찾은 뒤에도 갤러리는 모두 보여야 한다');
    put('20260304', 230, (i) => ({ batch, nth: 5 + i }));
    await anew().list('audio'); // 모음을 다시 만든다
    o = anew();
    assert.deepStrictEqual([await opened(find), got.length, got[234]], [0, 235, 234]);
  });

  await T.test('여럿을 한꺼번에 표시 · 영구 삭제: 여러 개씩 함께 하고, 잠긴 것이 끼어 있어도 나머지는 끝까지 한다', async () => {
    // 다른 프로그램이 잡고 있는 것처럼 연다: 닫을 때까지 아무도 이 파일을 열거나 지우지 못한다(libuv 의 UV_FS_O_EXLOCK — 공유 없이 열기)
    const grab = (name) => fs.openSync(path.join(sounds, name), fs.constants.O_RDWR | 0x10000000);
    // 그 일을 한 번에 몇 개까지 함께 하는가
    const widest = async (name, fn) => {
      const real = fsp[name];
      let [now, most] = [0, 0];
      fsp[name] = async (...a) => {
        most = Math.max(most, ++now);
        try {
          return await real(...a);
        } finally {
          now--;
        }
      };
      try {
        await fn();
      } finally {
        fsp[name] = real;
      }
      return most;
    };
    const all = put('20260501', 60);
    const o = anew();
    await o.list('audio');
    let fds = [grab(all[7] + '.json')];
    try {
      const n = await widest('writeFile', () => assert.rejects(() => o.mark('audio', all, { trashed: true }), /EBUSY|EPERM/));
      fs.closeSync(fds.pop());
      const missed = all.filter((id) => !JSON.parse(fs.readFileSync(path.join(sounds, id + '.json'), 'utf8')).trashedAt);
      assert.deepStrictEqual([missed, n > 4], [[all[7]], true], `한 번에 ${n}개씩`);
      assert.strictEqual(await o.mark('audio', [all[7], all[7]], { trashed: true }), 1, '같은 것을 두 번 셌다');
      const here = () => fs.readdirSync(sounds).filter((f) => f.startsWith('20260501'));
      fds = [grab(all[3] + '.wav'), grab(all[40] + '.json')]; // 결과 파일 하나와, 다른 것의 기록 하나
      let r;
      const m = await widest('rm', async () => (r = await o.purge('audio', all)));
      while (fds.length) fs.closeSync(fds.pop());
      assert.deepStrictEqual([r.removed.includes(all[3]), r.locked > 0, m > 4], [false, true, true], `한 번에 ${m}개씩`);
      assert.deepStrictEqual(here(), [all[3] + '.json', all[3] + '.wav', all[40] + '.json']);
      assert.deepStrictEqual(await o.ids('audio', { view: 'trash' }), [all[3]]);
      assert.deepStrictEqual((await o.purge('audio', [all[3]])).removed, [all[3]], '놓은 뒤에는 지워져야 한다');
      await anew().cleanup(); // 다음에 켤 때 남은 기록까지 치운다
      assert.deepStrictEqual(here(), []);
    } finally {
      for (const fd of fds) fs.closeSync(fd);
    }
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

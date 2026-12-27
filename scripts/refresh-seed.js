// 모델 순위를 지금 한 번 만들어 assets/seed-recs.json 에 저장한다.
// (앱 첫 실행 시 네트워크가 없어도 보여줄 기본 목록. 순위는 PC 사양과 무관하므로 어느 PC 에서 만들어도 같다.)
//   node scripts/refresh-seed.js [--dry]
const fs = require('fs');
const path = require('path');
const rec = require('../src/main/recommend');
const hardware = require('../src/main/hardware');
const Fit = require('../src/shared/fit');

const GiB = 1024 ** 3;

(async () => {
  const hw = await hardware.detect();
  const gpu = hardware.accelFor(hw, hw.auto);
  const mine = { mode: gpu ? 'gpu' : 'cpu', vramBytes: gpu ? gpu.vramBytes : 0, ramBytes: hw.ramBytes };
  // 다른 사양에서는 어떻게 보일지도 같이 찍어 본다
  const views = [
    ['이 PC', mine],
    ['8GB', { mode: 'gpu', vramBytes: 8 * GiB, ramBytes: 16 * GiB }],
    ['CPU16', { mode: 'cpu', vramBytes: 0, ramBytes: 16 * GiB }],
  ];
  const t0 = Date.now();
  // 리더보드 서버가 잠깐 안 될 때는 기존 기본 목록에 들어 있는 점수를 이어 쓴다
  const data = await rec.build({ log: (m) => console.log('  ·', m), prevArena: await rec.lastArena() });
  console.log(`\n${((Date.now() - t0) / 1000).toFixed(1)}초`);
  console.log('sources:', JSON.stringify(data.sources));
  const groups = [
    ['순위', data.items],
    ['미검열', data.uncensored || []],
  ];
  for (const [label, list] of groups) {
    console.log(`\n== ${label} (${list.length}) ==  [${views.map((v) => v[0]).join(' | ')}]`);
    for (const it of list) print(it);
  }
  function print(it) {
    const cells = views.map(([, b]) => {
      const v = Fit.pickVariant(it.variants, it.paramsB, b);
      return `${v.quant} ${(v.sizeBytes / 1e9).toFixed(1)}GB ${v.fit}`.padEnd(24);
    });
    console.log(
      String(it.rank).padStart(2),
      String(it.score).padStart(5),
      it.repo.padEnd(52).slice(0, 52),
      (it.paramsB + 'B').padStart(7),
      it.scoreParts.basis.padEnd(10),
      (it.createdAt ? Math.round((Date.now() - it.createdAt) / 86400000) + '일' : '?').padStart(6),
      String(it.maker || '').padEnd(14).slice(0, 14),
      cells.join('| '),
      it.arena ? `arena ${it.arena.estimated ? '≈' : ''}${it.arena.overall}` : '-',
      `(${it.variants.length}개 파일)`
    );
  }
  // 받지 못한 자료가 있으면 저장하지 않는다(예전에는 미검열 목록이 빈 채로 앱에 실릴 수 있었다)
  const lost = Object.entries(data.sources).filter(([, s]) => s.ok === false || s.missed > 0);
  if (lost.length && !process.argv.includes('--force')) {
    console.error('\n받지 못한 자료가 있어 저장하지 않았습니다: ' + lost.map(([k, s]) => k + ' ' + (s.error || `목록 ${s.missed}개`)).join(', ') + ' (--force 로 그대로 저장)');
    process.exit(1);
  }
  if (!process.argv.includes('--dry')) {
    const out = path.join(__dirname, '..', 'assets', 'seed-recs.json');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(data));
    console.log('\n저장:', out, `(${(fs.statSync(out).size / 1024).toFixed(0)}KB)`);
  }
})().catch((e) => {
  console.error('실패:', e);
  process.exit(1);
});

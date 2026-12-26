// 이미지 · 영상 모델 목록을 지금 한 번 만들어 assets/media-seed.json 에 저장한다.
// (앱 첫 실행 때 네트워크가 없어도 보여 줄 기본 목록. 계열표 src/main/media/families.json 을 고친 뒤에는 꼭 다시 돌린다.)
//   node scripts/refresh-media-seed.js [--dry] [--force]
// Hugging Face 의 공개 파일 목록만 읽는다(로그인 · 내려받기 없음). 확인하지 못한 계열이 있으면 저장하지 않는다(--force 로 저장).
const fs = require('fs');
const catalog = require('../src/main/media/catalog');
const MediaFit = require('../src/shared/mediafit');

const GiB = 1024 ** 3;
const dry = process.argv.includes('--dry');
const force = process.argv.includes('--force');

(async () => {
  if (process.env.SLUAGENT_HF_BASE) {
    console.error('SLUAGENT_HF_BASE 가 지정돼 있습니다(시험용 서버). 지우고 다시 돌리세요.');
    process.exit(2);
  }
  const t0 = Date.now();
  const data = await catalog.build({ log: (m) => console.log('  ·', m) });
  console.log(`\n${((Date.now() - t0) / 1000).toFixed(1)}초\n`);
  const views = [
    ['16GB', { mode: 'gpu', vramBytes: 16 * GiB, ramBytes: 32 * GiB }],
    ['8GB', { mode: 'gpu', vramBytes: 8 * GiB, ramBytes: 16 * GiB }],
    ['CPU16', { mode: 'cpu', vramBytes: 0, ramBytes: 16 * GiB }],
  ];
  const gb = (n) => (n / 1e9).toFixed(1) + 'GB';
  let bad = 0;
  for (const it of data.items) {
    if (it.unavailable) {
      bad++;
      console.log(`[${it.kind}] ${it.name}: 확인 실패 — ${it.unavailable}`);
      continue;
    }
    const cells = views.map(([label, b]) => {
      const v = MediaFit.pick(it, b);
      return `${label} ${v.quant} ${MediaFit.fitOf(it, v, b)}`.padEnd(24);
    });
    console.log(`[${it.kind}] ${it.name.padEnd(24)} ${(it.score ? 'LMArena ' + it.score.rating + '(' + it.score.board + ')' : '평가 없음').padEnd(18)} ${String(it.variants.length).padStart(2)}가지 ${gb(it.variants[0].bytes)}~${gb(it.variants[it.variants.length - 1].bytes)} + 딸린 파일 ${gb(it.partsBytes)}  ${cells.join('')}`);
  }
  console.log(`\n순위 자료: ${data.arena.ok ? '받음 ' + JSON.stringify(data.arena.dates) : '받지 못함 — ' + (data.arena.error || '건너뜀')}`);
  if (!data.arena.ok && !force) {
    console.error('순위 자료를 받지 못해 저장하지 않았습니다. (--force 로 그대로 저장)');
    process.exit(1);
  }
  if (data.arena.missing && !force) {
    console.error('순위 자료의 일부 판을 받지 못해 저장하지 않았습니다: ' + data.arena.missing.join(', ') + ' (잠시 뒤 다시, 또는 --force)');
    process.exit(1);
  }
  if (data.failed && !force) {
    console.error(`\n${data.failed.count}개 계열을 확인하지 못해 저장하지 않았습니다: ${data.failed.why} (잠시 뒤 다시, 또는 --force)`);
    process.exit(1);
  }
  if (bad && !force) {
    console.error(`\n${bad}개 계열을 확인하지 못해 저장하지 않았습니다. (--force 로 그대로 저장)`);
    process.exit(1);
  }
  if (dry) return console.log('\n(--dry: 저장하지 않음)');
  fs.writeFileSync(catalog.SEED_FILE, JSON.stringify(data, null, 1) + '\n');
  console.log(`\n저장: ${catalog.SEED_FILE} (${data.items.length}개 계열, ${(fs.statSync(catalog.SEED_FILE).size / 1024).toFixed(0)}KB)`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

// 확인: src/main/migrate.js — 예전 프로필(OllamaCover)의 대화·엔진 설정을 새 프로필로 복사.
// 임시 폴더에서만 한다(실제 프로필은 건드리지 않는다).
//   node scripts/dev/test-migrate.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const migrate = require('../../src/main/migrate');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sluagent-migrate-'));
const appData = path.join(tmp, 'Roaming');
const oldDir = path.join(appData, 'OllamaCover');
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

(async () => {
  delete process.env.SLUAGENT_MIGRATE_FROM;
  // 예전 프로필: 대화 둘, 설정(엔진 선택·엔진 설정·암호화된 웹 검색 키), 그리고 옮기지 않을 것들
  fs.mkdirSync(path.join(oldDir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'sessions', 'a.json'), JSON.stringify({ id: 'a', model: 'deepseek-r1:14b', messages: [{ role: 'user', content: '안녕' }] }));
  fs.writeFileSync(path.join(oldDir, 'sessions', 'b.json'), JSON.stringify({ id: 'b', model: 'x', messages: [] }));
  fs.writeFileSync(path.join(oldDir, 'sessions', 'note.txt'), 'not a session');
  fs.writeFileSync(path.join(oldDir, 'settings.json'), JSON.stringify({ backend: 'builtin', engine: { kvType: 'q8_0', defaultCtx: 32768, idleMinutes: 15 }, webSearch: { keyEnc: 'AAAA' } }));
  fs.writeFileSync(path.join(oldDir, 'recommendations.json'), '{}');
  const before = fs.readdirSync(oldDir).sort().join(',') + '|' + fs.readdirSync(path.join(oldDir, 'sessions')).sort().join(',');

  // 1) 시험용 프로필(--user-data-dir)에는 끌어오지 않는다
  const custom = path.join(tmp, 'custom');
  assert.strictEqual(await migrate.fromOllamaCover(custom, { appData, customProfile: true }), null);
  assert.ok(!fs.existsSync(custom));

  // 2) 처음 실행: 대화와 엔진 설정만 복사
  const dest = path.join(appData, 'sluAgent');
  let r = await migrate.fromOllamaCover(dest, { appData });
  assert.ok(r && r.sessions === 2 && r.skipped === 0 && r.failed === 0 && r.settings === true, JSON.stringify(r));
  assert.deepStrictEqual(fs.readdirSync(path.join(dest, 'sessions')).sort(), ['a.json', 'b.json']);
  assert.strictEqual(read(path.join(dest, 'sessions', 'a.json')).messages[0].content, '안녕');
  assert.deepStrictEqual(read(path.join(dest, 'settings.json')), { engine: { kvType: 'q8_0', defaultCtx: 32768, idleMinutes: 15 } }, '엔진 선택과 웹 검색 키는 옮기지 않는다');
  assert.ok(!fs.existsSync(path.join(dest, 'recommendations.json')));
  assert.ok(fs.existsSync(path.join(dest, migrate.MARK)));
  // 원본은 그대로
  assert.strictEqual(fs.readdirSync(oldDir).sort().join(',') + '|' + fs.readdirSync(path.join(oldDir, 'sessions')).sort().join(','), before);

  // 3) 두 번째 실행: 다시 하지 않는다(새 프로필에서 지운 대화가 되살아나지 않는다)
  fs.rmSync(path.join(dest, 'sessions', 'b.json'));
  assert.strictEqual(await migrate.fromOllamaCover(dest, { appData }), null);
  assert.ok(!fs.existsSync(path.join(dest, 'sessions', 'b.json')));

  // 4) 이미 대화·설정이 있는 프로필: 덮어쓰지 않는다
  const dest2 = path.join(tmp, 'dest2');
  fs.mkdirSync(path.join(dest2, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dest2, 'sessions', 'a.json'), JSON.stringify({ id: 'a', mine: true }));
  fs.writeFileSync(path.join(dest2, 'settings.json'), JSON.stringify({ engine: { kvType: 'f16', defaultCtx: 0, idleMinutes: 1 } }));
  process.env.SLUAGENT_MIGRATE_FROM = oldDir;
  r = await migrate.fromOllamaCover(dest2, { appData: '', customProfile: true });
  assert.ok(r.sessions === 1 && r.skipped === 1 && r.settings === false, JSON.stringify(r));
  assert.strictEqual(read(path.join(dest2, 'sessions', 'a.json')).mine, true);
  assert.strictEqual(read(path.join(dest2, 'settings.json')).engine.kvType, 'f16');

  // 5) 예전 프로필이 없는 PC, 같은 폴더를 가리키는 경우
  delete process.env.SLUAGENT_MIGRATE_FROM;
  assert.strictEqual(await migrate.fromOllamaCover(path.join(tmp, 'fresh'), { appData: path.join(tmp, 'NoSuch') }), null);
  assert.ok(!fs.existsSync(path.join(tmp, 'fresh', migrate.MARK)));
  process.env.SLUAGENT_MIGRATE_FROM = oldDir;
  assert.strictEqual(await migrate.fromOllamaCover(oldDir, {}), null);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('OK: 프로필 옮기기 5가지 확인 (대화·엔진 설정만 복사, 원본 유지, 한 번만, 덮어쓰지 않음)');
})().catch((e) => {
  console.error('FAIL:', e);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
  process.exit(1);
});

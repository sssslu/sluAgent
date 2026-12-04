// 확인: engine/store.js 의 가져오기(하드링크)·목록·제거. 임시 폴더를 저장소로 쓰므로 실제 앱 데이터는 건드리지 않는다.
// Ollama 저장소의 파일은 읽기와 하드링크 생성만 한다(내용을 바꾸지 않는다).
//   node scripts/dev/test-store.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

// Ollama 저장소와 같은 드라이브여야 하드링크가 된다
const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'store-test-' + Date.now());
process.env.SLUAGENT_HOME = tmp;
const store = require('../../src/main/engine/store');
const paths = require('../../src/main/engine/paths');

const free = () => {
  const s = fs.statfsSync(path.parse(tmp).root);
  return s.bavail * s.bsize;
};

(async () => {
  fs.mkdirSync(tmp, { recursive: true });
  const scan = await store.scanOllama();
  console.log('가져올 수 있는 모델:');
  for (const it of scan) console.log(' ', it.ok ? 'OK ' : 'NO ', it.name.padEnd(52), it.ok ? `${(it.size / 1e9).toFixed(1)}GB ${it.parameterSize} ${it.quantization}${it.defaults ? ' defaults=' + JSON.stringify(it.defaults) : ''}` : it.reason);
  const ok = scan.filter((x) => x.ok);
  assert.ok(ok.length > 0, 'Ollama 모델이 하나도 없습니다');

  // 다른 곳(실제 앱 저장소 등)에서 이미 걸어 둔 링크가 있을 수 있으므로 시작할 때의 링크 수를 기준으로 삼는다
  const baseLinks = new Map(ok.map((x) => [x.name, fs.statSync(x.blob).nlink]));
  const before = free();
  const results = await store.importOllama(ok.map((x) => x.name));
  const after = free();
  console.log('가져오기 결과:', results.map((r) => `${r.name}=${r.ok ? r.link : 'ERR ' + r.error}`).join(', '));
  assert.ok(results.every((r) => r.ok), '가져오기 실패가 있습니다');
  // 하드링크면 디스크를 더 쓰지 않는다(다른 프로그램의 쓰기를 감안해 1GB 여유)
  console.log(`디스크 여유 공간 변화: ${((before - after) / 1e6).toFixed(1)}MB`);
  assert.ok(before - after < 1e9, '디스크를 더 썼습니다(복사된 것 같습니다)');

  const list = await store.list();
  assert.strictEqual(list.length, ok.length);
  for (const it of ok) {
    const m = await store.get(it.name);
    const a = fs.statSync(it.blob);
    const b = fs.statSync(m.file);
    if (m.link === 'hardlink') {
      assert.strictEqual(String(a.ino), String(b.ino), '같은 파일이 아닙니다');
      assert.strictEqual(b.nlink, baseLinks.get(it.name) + 1, '링크가 하나 늘어야 합니다');
    }
    const s = await store.show(it.name);
    console.log(' ', it.name.padEnd(52), m.link, `nlink=${b.nlink}`, s.parameterSize, s.quantization, `ctx=${s.contextLength}`, s.capabilities.join(','));
  }
  assert.ok(await store.findBySha(ok[0].sha256), 'sha256 으로 찾지 못했습니다');

  // 다시 훑으면 이미 가져온 것으로 표시된다
  assert.ok((await store.scanOllama()).filter((x) => x.ok).every((x) => x.already));

  // 제거: 우리 쪽 링크만 사라지고 Ollama 쪽 파일은 그대로
  const first = ok[0];
  await store.remove(first.name);
  assert.ok(fs.existsSync(first.blob), 'Ollama 쪽 파일이 사라졌습니다!');
  assert.strictEqual(fs.statSync(first.blob).nlink, baseLinks.get(first.name), '링크 수가 처음으로 돌아와야 합니다');
  assert.strictEqual((await store.list()).length, ok.length - 1);
  assert.ok(!fs.existsSync(store.dirOf(first.name)));

  // 정리: 남은 링크도 지운다(원본은 남는다)
  for (const it of ok.slice(1)) await store.remove(it.name);
  for (const it of ok) assert.ok(fs.existsSync(it.blob));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`OK: ${ok.length}개 모델 가져오기·목록·제거 확인, Ollama 원본 ${ok.length}개 그대로 (${paths.ollamaModels()})`);
})().catch((e) => {
  console.error('FAIL:', e.message);
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {}
  process.exit(1);
});

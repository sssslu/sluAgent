// 손으로 돌리는 확인: 진짜 이미지 엔진(CPU 전용 빌드)으로 설치 → 이미지 한 장 → 중지 → 종료까지.
// 엔진 zip 과 모델 파일은 미리 받아 둔 것을 쓴다(이 스크립트는 인터넷에서 아무것도 받지 않는다).
//   node scripts/dev/e2e-media-image.js <sd CPU zip> <SD 1.5 GGUF> [가로 세로 단계]
// GPU 를 쓰지 않는다(SLUAGENT_ENGINE_VARIANT=cpu). 시험 폴더는 끝나면 지운다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { fakeRelease } = require('./media-fakes');

const [zip, model, W = '512', H = '512', STEPS = '20'] = process.argv.slice(2);
if (!zip || !model) {
  console.error('사용법: node scripts/dev/e2e-media-image.js <sd CPU zip> <SD 1.5 GGUF> [가로 세로 단계]');
  process.exit(2);
}
const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'media-e2e-' + Date.now());
fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.SLUAGENT_ENGINE_VARIANT = 'cpu';
for (const k of Object.keys(process.env)) if (/^(SLUAGENT_MEDIA_|FAKE_SD_)/.test(k)) delete process.env[k];

const media = require('../../src/main/media');
const store = require('../../src/main/media/store');
const runtime = require('../../src/main/media/runtime');
const spec = require('../../src/main/media/engines.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function finish(label, timeout = 30 * 60000) {
  const t0 = Date.now();
  let last = '';
  for (;;) {
    const j = media.job();
    const line = `${j.text} ${j.step || 0}/${j.steps || 0} ${Math.round(j.percent)}%${j.preview ? ' (미리 보기 ' + j.preview.length + '자)' : ''}`;
    if (line !== last) {
      last = line;
      console.log(`  [${label} ${Math.round((Date.now() - t0) / 1000)}s] ${line}`);
    }
    if (j.status !== 'running' && !media.busy()) return j;
    if (Date.now() - t0 > timeout) throw new Error('끝나지 않는다');
    await sleep(500);
  }
}

(async () => {
  const name = spec.sd.variants.cpu.files[0].name;
  const rel = await fakeRelease({ ['sd/' + name]: fs.readFileSync(zip) });
  process.env.SLUAGENT_MEDIA_BASE = rel.base;
  media.init({ userData: path.join(tmp, 'user'), send: () => {} });
  media.applyConfig({ idleMinutes: 5 });
  let pid = 0;
  try {
    console.log('1) 엔진 설치(받아 둔 zip 을 가짜 릴리스 서버로 건넨다 — 크기와 sha256 은 앱에 적힌 값으로 확인한다)');
    const r = await runtime.install('sd', {});
    const st = await runtime.status('sd');
    console.log('   ', JSON.stringify({ state: st.state, build: st.build, variant: st.variant, version: r.version, exe: path.basename(st.exe) }));
    assert.strictEqual(st.state, 'ready');
    assert.ok(r.version, '버전(커밋)을 읽지 못했다');

    console.log('2) 모델 놓기(하드링크) + 기록');
    const relPath = 'checkpoints/second-state__stable-diffusion-v1-5-GGUF/' + path.basename(model);
    const abs = store.absOf('sd', relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    try {
      fs.linkSync(model, abs);
    } catch {
      fs.copyFileSync(model, abs);
    }
    await store.add({ id: 'sd/sd15/Q4_0', kind: 'image', engine: 'sd', family: 'sd15', name: 'Stable Diffusion 1.5', quant: 'Q4_0', recipe: 'sd1-checkpoint', slots: { model: relPath }, files: [{ rel: relPath, size: fs.statSync(abs).size, sha256: '', repo: 'second-state/stable-diffusion-v1-5-GGUF', path: path.basename(model), revision: 'local' }] });

    console.log(`3) 이미지 한 장 (${W}×${H}, ${STEPS}단계, CPU)`);
    await media.generate({ model: 'sd/sd15/Q4_0', prompt: 'a photo of a red apple on a wooden table, studio lighting', negative: 'blurry, low quality', width: Number(W), height: Number(H), steps: Number(STEPS), seed: 42 });
    const j = await finish('만들기');
    assert.strictEqual(j.status, 'done', j.error);
    const rec = j.outputs[0];
    const file = media.outputs.fileOf(rec);
    const buf = fs.readFileSync(file);
    assert.strictEqual(buf.subarray(1, 4).toString(), 'PNG');
    console.log('   ', JSON.stringify({ file: rec.file, bytes: rec.bytes, size: buf.readUInt32BE(16) + 'x' + buf.readUInt32BE(20), seed: rec.seed, elapsedSec: Math.round(rec.elapsedMs / 1000) }));
    assert.deepStrictEqual([buf.readUInt32BE(16), buf.readUInt32BE(20)], [Number(W), Number(H)]);
    fs.copyFileSync(file, path.join(path.dirname(tmp), 'e2e-out.png'));
    [pid] = media.pids();
    assert.ok(pid && alive(pid));

    console.log('4) 만드는 중에 중지');
    await media.generate({ model: 'sd/sd15/Q4_0', prompt: 'a castle', width: Number(W), height: Number(H), steps: 30, seed: 1 });
    for (let i = 0; i < 600 && !(media.job().stage === 'sampling' && media.job().step >= 2); i++) await sleep(200);
    const t0 = Date.now();
    media.control('stop');
    const c = await finish('중지');
    console.log('    중지까지', Date.now() - t0, 'ms →', c.status);
    assert.strictEqual(c.status, 'cancelled');
    assert.ok(alive(pid), '중지했는데 엔진 프로세스까지 끝났다(다음 만들기가 느려진다)');

    console.log('5) 중지 뒤에 다시 만들기(같은 엔진, 모델은 올라가 있다)');
    await media.generate({ model: 'sd/sd15/Q4_0', prompt: 'a blue ball', width: 256, height: 256, steps: 4, seed: 7 });
    const again = await finish('다시');
    assert.strictEqual(again.status, 'done', again.error);
    assert.deepStrictEqual(media.pids(), [pid], '엔진을 다시 띄웠다');

    console.log('6) 대화가 메모리를 가져가면 엔진을 끈다 → 종료');
    await media.yieldTo('chat');
    await sleep(500);
    assert.ok(!alive(pid));
    console.log('모두 통과');
  } finally {
    await media.shutdown().catch(() => {});
    await rel.close();
    await sleep(500);
    if (pid && alive(pid)) console.log('!! 엔진 프로세스가 남았다:', pid);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error('실패:', e);
  process.exitCode = 1;
});

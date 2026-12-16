// 확인: AVI 읽기 · 쓰기(src/shared/avi.js) — 소리가 든 영상을 앱이 직접 풀어 재생하는 데 쓴다.
//   node scripts/dev/test-avi.js
// fixtures/clip-sound.avi 는 FFmpeg 로 만든 작은 파일이다(MJPEG 96×54 · 12장 · 24장/초 + PCM16 16kHz 1채널 0.5초).
//   남이 쓴 AVI(색인 idx1 · JUNK · INFO 조각이 섞인 것)도 읽는지 보려고 둔다.
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { runner } = require('./media-fakes');
const Avi = require('../../src/shared/avi');

const T = runner('test-avi');
const clip = fs.readFileSync(path.join(__dirname, 'fixtures', 'clip-sound.avi'));

(async () => {
  await T.test('FFmpeg 가 만든 AVI: 크기 · 장수 · 초당 장수 · 소리 형식을 읽는다', async () => {
    const i = Avi.parse(clip);
    assert.deepStrictEqual([i.ok, i.error, i.width, i.height, i.fps, i.codec, i.frames.length, i.seconds], [true, '', 96, 54, 24, 'mjpeg', 12, 0.5]);
    assert.deepStrictEqual([i.audio.format, i.audio.channels, i.audio.sampleRate, i.audio.bits, i.audio.bytes], ['pcm', 1, 16000, 16, 16000]);
    // 장면은 저마다 온전한 JPEG(시작 FFD8 · 끝 FFD9)이고 허프만 표가 들어 있다
    for (let k = 0; k < i.frames.length; k++) {
      const f = Avi.frameBytes(clip, i, k);
      assert.deepStrictEqual([f[0], f[1]], [0xff, 0xd8], '장면 ' + k);
      assert.ok(Avi.hasHuffman(f), '장면 ' + k + ': 허프만 표가 없다');
    }
    assert.strictEqual(Avi.frameBytes(clip, i, 99), null);
  });

  await T.test('소리: PCM16 을 -1~1 로 풀고, 조각 경계에 걸친 표본도 잇는다', async () => {
    const i = Avi.parse(clip);
    const a = Avi.decodeAudio(clip, i);
    assert.deepStrictEqual([a.sampleRate, a.channels.length, a.length], [16000, 1, 8000]);
    const peak = a.channels[0].reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    assert.ok(peak > 0.05 && peak <= 1, '사인파가 아니다: ' + peak);
    // 440Hz: 0을 건너는 횟수가 0.5초에 440번 안팎
    let cross = 0;
    for (let k = 1; k < a.length; k++) if (a.channels[0][k - 1] < 0 !== a.channels[0][k] < 0) cross++;
    assert.ok(Math.abs(cross - 440) < 8, '주파수가 다르다: ' + cross);
    assert.strictEqual(Avi.decodeAudio(clip, { audio: null }), null);
  });

  await T.test('만들기 → 다시 읽기: 두 채널 소리 · 홀수 길이 조각', async () => {
    const i = Avi.parse(clip);
    const frames = [];
    for (let k = 0; k < 30; k++) frames.push(Avi.frameBytes(clip, i, k % i.frames.length));
    const rate = 48000;
    const n = Math.round((30 / 24) * rate);
    const pcm16 = new Int16Array(n * 2);
    for (let k = 0; k < n; k++) {
      pcm16[k * 2] = 12000; // 왼쪽
      pcm16[k * 2 + 1] = -6000; // 오른쪽
    }
    const out = Avi.build({ width: 96, height: 54, fps: 24, frames, audio: { sampleRate: rate, channels: 2, pcm16 } });
    const j = Avi.parse(out);
    assert.deepStrictEqual([j.ok, j.width, j.height, j.fps, j.codec, j.frames.length, j.audio.channels, j.audio.sampleRate, j.audio.bytes], [true, 96, 54, 24, 'mjpeg', 30, 2, rate, n * 4]);
    for (let k = 0; k < 30; k++) assert.ok(Buffer.from(Avi.frameBytes(out, j, k)).equals(Buffer.from(frames[k])), '장면 ' + k + ' 이 달라졌다');
    const a = Avi.decodeAudio(out, j);
    assert.strictEqual(a.length, n);
    assert.ok(Math.abs(a.channels[0][1000] - 12000 / 32768) < 1e-6 && Math.abs(a.channels[1][1000] + 6000 / 32768) < 1e-6);
    // 소리 없는 AVI
    const silent = Avi.parse(Avi.build({ width: 96, height: 54, fps: 12.5, frames: frames.slice(0, 3), audio: null }));
    assert.deepStrictEqual([silent.ok, silent.frames.length, silent.fps, silent.audio], [true, 3, 12.5, null]);
  });

  await T.test('잘린 파일 · AVI 가 아닌 것 · 영상이 없는 것: 죽지 않고 알린다', async () => {
    const half = Avi.parse(clip.subarray(0, Math.floor(clip.length / 2)));
    assert.ok(half.ok && half.frames.length > 0 && half.frames.length < 12, '온전한 조각까지만 읽어야 한다');
    for (const cut of [0, 3, 11, 12, 40, 200, 2000]) assert.doesNotThrow(() => Avi.parse(clip.subarray(0, cut)), '길이 ' + cut);
    assert.deepStrictEqual([Avi.parse(Buffer.from('not an avi file at all')).ok, Avi.parse(Buffer.alloc(0)).ok], [false, false]);
    assert.match(Avi.parse(Buffer.from('RIFF\0\0\0\0WAVEfmt ')).error, /AVI 파일이 아닙니다/);
    // 조각 크기가 터무니없어도 끝없이 돌지 않는다
    const bad = Buffer.from(clip);
    bad.writeUInt32LE(0xfffffff0, 16);
    assert.doesNotThrow(() => Avi.parse(bad));
    // 무작위 바이트를 섞어도 예외를 던지지 않는다
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let round = 0; round < 200; round++) {
      const b = Buffer.from(clip);
      for (let k = 0; k < 12; k++) b[Math.floor(rnd() * 12000)] = Math.floor(rnd() * 256);
      const r = Avi.parse(b);
      if (r.ok) {
        Avi.decodeAudio(b, r);
        Avi.frameBytes(b, r, 0);
      }
    }
  });

  await T.test('JPEG 의 허프만 표 확인', async () => {
    assert.strictEqual(Avi.hasHuffman(Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0, 4, 1, 2, 0xff, 0xda, 0, 2])), false);
    assert.strictEqual(Avi.hasHuffman(Uint8Array.from([0xff, 0xd8, 0xff, 0xc4, 0, 4, 1, 2, 0xff, 0xda, 0, 2])), true);
    assert.strictEqual(Avi.hasHuffman(Uint8Array.from([0xff, 0xd8])), false);
  });

  process.exit(T.done() ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

// AVI(MJPEG 그림 + PCM 소리) 재생기.
// 소리까지 만드는 영상 모델(MiniMax H3 계열)의 결과는 엔진이 FFmpeg 없이 AVI 로만 소리를 담아 준다.
// Chromium 은 AVI 를 재생하지 못하므로, 파일을 통째로 읽어 직접 푼다(src/shared/avi.js):
//   그림 = 장면마다 든 JPEG 을 canvas 에 그리고, 소리 = PCM 을 WebAudio 로 낸다.
import { api, h, icon, clock } from './util.js';

const Avi = window.Avi;
// 짧은 영상(1분 안쪽)은 초를 소수 한 자리까지 — 몇 초짜리 영상에서 0:00 / 0:02 로는 알아볼 수 없다
const fmtPos = (pos, total) => (total < 60 ? `${pos.toFixed(1)} / ${total.toFixed(1)}초` : `${clock(pos)} / ${clock(total)}`);
const TICK_MS = 15;

// o: 결과 기록({ kind, id, posterUrl }). controls: 재생 막대를 붙일지, muted: 소리를 끈 채 시작할지
// 돌려받은 요소는 곧바로 화면에 붙여야 한다. 화면에서 빠지면 스스로 멈추고 메모리를 놓는다.
export function aviPlayer(o, { controls = true, muted = false } = {}) {
  const canvas = h('canvas', { class: 'avi-canvas', hidden: true });
  const poster = o.posterUrl ? h('img', { class: 'avi-poster', src: o.posterUrl, alt: '' }) : null;
  const note = h('div', { class: 'avi-note' }, '불러오는 중…');
  const stage = h('div', { class: 'avi-stage' }, poster, canvas, note);
  const root = h('div', { class: 'avi-player', 'data-avi': o.id }, stage);

  let bytes = null;
  let info = null;
  let pcm = null; // { sampleRate, channels, length }
  let actx = null;
  let gain = null;
  let abuf = null;
  let src = null;
  let playing = false;
  let pos = 0; // 지금 위치(초)
  let t0 = 0; // 재생을 시작한 때의 시계
  let p0 = 0; // 재생을 시작한 때의 위치
  let drawn = -1;
  let decoding = false;
  let timer = 0;
  let dead = false;
  let failed = '';
  let isMuted = !!muted;
  const g2d = canvas.getContext('2d');
  const duration = () => (info && info.fps ? info.frames.length / info.fps : 0);

  // 재생 막대
  let playBtn = null;
  let seek = null;
  let timeEl = null;
  let soundBtn = null;
  let dragging = false; // 위치 막대를 끄는 중(그동안에는 막대를 재생에 맞춰 옮기지 않는다)
  let look = ''; // 단추들의 지금 모습
  if (controls) {
    playBtn = h('button', { class: 'icon-btn', type: 'button', 'data-act': 'avi-play', title: '재생 · 멈춤', onClick: () => (playing ? pause() : play()) });
    seek = h('input', {
      type: 'range',
      class: 'avi-seek',
      min: 0,
      max: 0,
      step: 1,
      value: 0,
      'aria-label': '위치',
      onInput: (e) => seekTo(Number(e.target.value) / ((info && info.fps) || 1)),
      onPointerdown: () => (dragging = true),
      onPointerup: () => (dragging = false),
      onPointercancel: () => (dragging = false),
    });
    timeEl = h('span', { class: 'avi-time' }, '');
    soundBtn = h('button', { class: 'btn small ghost', type: 'button', 'data-act': 'avi-sound', onClick: () => setMuted(!isMuted) });
    root.appendChild(h('div', { class: 'avi-bar' }, playBtn, seek, timeEl, soundBtn));
    stage.addEventListener('click', () => info && (playing ? pause() : play()));
    stage.classList.add('clickable');
  }

  function syncBar() {
    if (!controls) return;
    timeEl.textContent = fmtPos(Math.min(pos, duration()), duration());
    if (info && !dragging) seek.value = String(Math.min(info.frames.length - 1, Math.floor(pos * info.fps)));
    // 단추는 모습이 달라질 때만 고친다: 1초에 예순 번씩 새로 그리면 누르는 사이에 안의 그림이 바뀌어 그 누름이 사라진다
    const next = [playing, !!pcm, isMuted].join();
    if (next === look) return;
    look = next;
    playBtn.replaceChildren(icon(playing ? 'stop' : 'play', 15));
    playBtn.title = playing ? '멈춤' : '재생';
    soundBtn.replaceChildren(icon('wave', 13), !pcm ? '소리 없음' : isMuted ? '소리 꺼짐' : '소리 켜짐');
    soundBtn.disabled = !pcm;
    soundBtn.title = !pcm ? '이 영상에는 소리가 없습니다' : isMuted ? '눌러서 소리를 켭니다' : '눌러서 소리를 끕니다';
  }

  function fail(msg) {
    failed = msg;
    note.textContent = msg;
    stop();
  }

  async function draw(index) {
    if (decoding || !info || dead) return;
    decoding = true;
    try {
      const jpeg = Avi.frameBytes(bytes, info, index);
      const bmp = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }));
      if (dead) return bmp.close();
      g2d.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      bmp.close();
      drawn = index;
      if (canvas.hidden) {
        canvas.hidden = false;
        if (poster) poster.remove();
        note.textContent = '';
      }
    } catch {
      if (drawn < 0) fail('이 영상은 앱에서 재생하지 못합니다. [폴더에서 보기]로 열어 보세요.');
    } finally {
      decoding = false;
    }
  }

  function startAudio() {
    stopAudio();
    if (!pcm || isMuted) return;
    try {
      if (!actx) {
        actx = new AudioContext();
        gain = actx.createGain();
        gain.connect(actx.destination);
        abuf = actx.createBuffer(pcm.channels.length, Math.max(1, pcm.length), pcm.sampleRate);
        pcm.channels.forEach((c, i) => abuf.copyToChannel(c, i));
      }
      if (actx.state === 'suspended') actx.resume().catch(() => {});
      if (pos >= abuf.duration) return;
      src = actx.createBufferSource();
      src.buffer = abuf;
      src.connect(gain);
      src.start(0, pos);
    } catch {
      src = null; // 소리를 못 내도 그림은 계속 재생한다
    }
  }
  function stopAudio() {
    if (!src) return;
    try {
      src.stop();
    } catch {}
    src.disconnect();
    src = null;
  }

  function play() {
    if (!info || failed || dead) return;
    if (pos >= duration() - 1e-6) pos = 0;
    playing = true;
    t0 = performance.now();
    p0 = pos;
    startAudio();
    syncBar();
  }
  function pause() {
    playing = false;
    stopAudio();
    syncBar();
  }
  function seekTo(sec) {
    pos = Math.max(0, Math.min(duration(), sec));
    if (playing) {
      t0 = performance.now();
      p0 = pos;
      startAudio();
    }
    tickOnce();
  }
  function setMuted(v) {
    isMuted = !!v;
    if (playing) startAudio();
    syncBar();
  }

  function tickOnce() {
    if (!info) return;
    if (playing) {
      pos = p0 + (performance.now() - t0) / 1000;
      if (pos >= duration()) {
        // 끝까지 갔다: 처음부터 다시
        pos = 0;
        t0 = performance.now();
        p0 = 0;
        startAudio();
      }
    }
    const index = Math.min(info.frames.length - 1, Math.floor(pos * info.fps));
    if (index !== drawn) draw(index);
    syncBar();
  }

  function loop() {
    if (dead) return;
    if (!root.isConnected) return stop(); // 화면에서 빠졌다(창을 닫았거나 다시 그렸다)
    tickOnce();
    timer = setTimeout(loop, TICK_MS);
  }

  function stop() {
    dead = true;
    playing = false;
    clearTimeout(timer);
    stopAudio();
    if (actx) actx.close().catch(() => {});
    actx = null;
    bytes = null;
  }

  (async () => {
    try {
      const data = await api.media.outputBytes(o.kind, o.id);
      // 파일을 읽는 사이에 화면에서 빠졌으면 시작하지 않는다(예전에는 보이지 않는 채로 끝없이 돌며 소리를 냈다)
      if (dead || !root.isConnected) return stop();
      bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      const parsed = Avi.parse(bytes);
      if (!parsed.ok) return fail(parsed.error || '이 영상은 앱에서 재생하지 못합니다.');
      if (parsed.codec !== 'mjpeg') return fail('이 AVI 는 앱에서 재생하지 못하는 방식으로 저장되어 있습니다. [폴더에서 보기]로 열어 보세요.');
      info = parsed;
      canvas.width = info.width;
      canvas.height = info.height;
      pcm = Avi.decodeAudio(bytes, info);
      if (seek) seek.max = String(info.frames.length - 1);
      await draw(0);
      if (failed) return;
      play();
      syncBar();
      loop();
    } catch (e) {
      fail(String((e && e.message) || e));
    }
  })();

  syncBar();
  // 시험 · 다른 화면에서 들여다볼 수 있게
  root._avi = {
    state: () => ({ loaded: !!info, failed, frames: info ? info.frames.length : 0, fps: info ? info.fps : 0, width: info ? info.width : 0, height: info ? info.height : 0, drawn, playing, pos, hasAudio: !!pcm, muted: isMuted, audioSeconds: pcm ? pcm.length / pcm.sampleRate : 0, sounding: !!src, dead }),
    play,
    pause,
    seekTo,
    setMuted,
    stop,
  };
  return root;
}

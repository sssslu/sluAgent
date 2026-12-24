// 대화에 붙일 것 준비하기: 그림은 줄여서 JPEG 로, 영상은 장면 몇 장으로, 문서는 글로 바꾼다.
//   prepare(file) → { kind, name, size, sub(설명), thumb(미리보기 주소), payload(보낼 것) }   못 붙이는 파일이면 오류
// 그림을 줄이는 까닭: 모델은 그림을 작은 네모로 나눠 읽는다. 큰 사진을 그대로 보내면 그것만으로 컨텍스트가 차고 읽는 데 오래 걸린다.
import { api, fmtBytes, fmtDuration } from './util.js';

const IMAGE_SIDE = 1536; // 긴 쪽 픽셀
const FRAME_SIDE = 640;
const MAX_FRAMES = 8;
const MAX_DOC = 64 * 1024 * 1024;
const MAX_AVI = 768 * 1024 * 1024;

const IMAGE_EXT = /\.(jpe?g|jfif|png|webp|gif|bmp|avif|ico)$/i;
const VIDEO_EXT = /\.(mp4|m4v|webm|mov|mkv|avi|ogv)$/i;
const AUDIO_EXT = /\.(mp3|wav|flac|m4a|aac|ogg|oga|opus|wma)$/i;

// 확장자를 먼저 본다: .ts(TypeScript)를 Windows 가 영상(video/mp2t)이라고 알려 주는 일이 있다
export function kindOf(file) {
  const n = file.name || '';
  if (IMAGE_EXT.test(n)) return 'image';
  if (VIDEO_EXT.test(n)) return 'video';
  if (AUDIO_EXT.test(n)) return 'audio';
  if (!/\.[a-z0-9]+$/i.test(n)) {
    if (/^image\/(?!svg)/.test(file.type)) return 'image';
    if (/^video\//.test(file.type)) return 'video';
    if (/^audio\//.test(file.type)) return 'audio';
  }
  return 'file';
}

const fit = (w, h, side) => {
  const k = Math.min(1, side / Math.max(w, h));
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
};

async function toJpeg(source, w, h, side, quality) {
  const [cw, ch] = fit(w, h, side);
  const c = document.createElement('canvas');
  c.width = cw;
  c.height = ch;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; // 투명한 자리는 흰색으로(JPEG 에서 검게 되지 않게)
  g.fillRect(0, 0, cw, ch);
  g.imageSmoothingQuality = 'high';
  g.drawImage(source, 0, 0, cw, ch);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', quality));
  if (!blob) throw new Error('그림을 바꾸지 못했습니다.');
  return { data: new Uint8Array(await blob.arrayBuffer()), w: cw, h: ch, blob };
}

async function image(file) {
  let bmp;
  try {
    bmp = await createImageBitmap(file); // 사진에 적힌 회전 방향까지 맞춰 준다
  } catch {
    throw new Error('그림을 읽지 못했습니다. JPG · PNG · WebP · GIF · BMP 파일을 붙일 수 있습니다.');
  }
  const { width, height } = bmp;
  const j = await toJpeg(bmp, width, height, IMAGE_SIDE, 0.92);
  bmp.close();
  return { sub: `${width}×${height}`, thumb: URL.createObjectURL(j.blob), payload: { kind: 'image', name: file.name || '붙여넣은 그림', data: j.data, w: j.w, h: j.h } };
}

// 길이에 맞춰 고르게: 짧은 영상은 서너 장, 길면 8장
const countFor = (seconds) => Math.min(MAX_FRAMES, Math.max(3, Math.ceil(seconds)));
const wait = (el, ok, ms, what) =>
  new Promise((resolve, reject) => {
    const done = (fn) => (v) => {
      clearTimeout(timer);
      el.removeEventListener(ok, good);
      el.removeEventListener('error', bad);
      fn(v);
    };
    const good = done(resolve);
    const bad = done(() => reject(new Error(what)));
    const timer = setTimeout(bad, ms);
    el.addEventListener(ok, good);
    el.addEventListener('error', bad);
  });

const CANT_VIDEO = '이 영상을 열지 못했습니다(앱이 모르는 압축 형식일 수 있습니다). MP4(H.264)나 WebM 으로 바꿔 다시 붙여 보세요.';

async function video(file) {
  if (/\.avi$/i.test(file.name)) return avi(file);
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true;
  v.preload = 'auto';
  try {
    const meta = wait(v, 'loadeddata', 30000, CANT_VIDEO);
    v.src = url;
    await meta;
    if (!(v.videoWidth > 0)) throw new Error('그림이 없는 영상입니다.');
    if (!Number.isFinite(v.duration)) {
      // 길이가 적혀 있지 않은 파일(화면 녹화 WebM 등): 맨 끝으로 보내 보면 길이를 알게 된다
      const end = wait(v, 'seeked', 30000, CANT_VIDEO);
      v.currentTime = 1e7;
      await end;
    }
    const seconds = Number.isFinite(v.duration) ? v.duration : v.currentTime || 0;
    const n = countFor(seconds);
    const frames = [];
    for (let i = 0; i < n; i++) {
      const t = ((i + 0.5) * seconds) / n;
      const at = wait(v, 'seeked', 20000, CANT_VIDEO);
      v.currentTime = t;
      await at;
      frames.push({ ...(await toJpeg(v, v.videoWidth, v.videoHeight, FRAME_SIDE, 0.88)), t });
    }
    return videoResult(file, seconds, frames);
  } finally {
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  }
}

// AVI(이 앱의 영상 엔진이 내는 소리가 든 영상)는 Chromium 이 열지 못한다: 앱의 AVI 해석기로 장면을 꺼낸다
async function avi(file) {
  if (file.size > MAX_AVI) throw new Error('영상이 너무 큽니다.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const info = window.Avi.parse(bytes);
  if (!info.ok || info.codec !== 'mjpeg' || !info.frames.length) throw new Error(CANT_VIDEO);
  const n = Math.min(info.frames.length, countFor(info.seconds));
  const frames = [];
  for (let i = 0; i < n; i++) {
    const idx = Math.min(info.frames.length - 1, Math.floor(((i + 0.5) * info.frames.length) / n));
    let bmp;
    try {
      bmp = await createImageBitmap(new Blob([window.Avi.frameBytes(bytes, info, idx)], { type: 'image/jpeg' }));
    } catch {
      continue;
    }
    frames.push({ ...(await toJpeg(bmp, bmp.width, bmp.height, FRAME_SIDE, 0.88)), t: info.fps ? idx / info.fps : 0 });
    bmp.close();
  }
  if (!frames.length) throw new Error(CANT_VIDEO);
  return videoResult(file, info.seconds, frames);
}

const videoResult = (file, seconds, frames) => ({
  sub: `${fmtDuration(seconds * 1000)} · 장면 ${frames.length}장`,
  thumb: URL.createObjectURL(frames[0].blob),
  thumbs: frames.map((f) => ({ t: f.t, url: URL.createObjectURL(f.blob) })),
  payload: { kind: 'video', name: file.name || '영상', seconds, frames: frames.map(({ data, w, h, t }) => ({ data, w, h, t })) },
});

async function doc(file) {
  if (file.size > MAX_DOC) throw new Error(`파일이 너무 큽니다(${fmtBytes(file.size)}). ${MAX_DOC >> 20}MB 까지 붙일 수 있습니다.`);
  if (!file.size) throw new Error('빈 파일이거나 폴더입니다. 폴더는 안의 파일을 골라 붙이세요.');
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    throw new Error('파일을 읽지 못했습니다(폴더이거나 다른 프로그램이 쓰는 중일 수 있습니다).');
  }
  const r = await api.attach.readFile(file.name, bytes);
  return { sub: docSub(r), note: r.note || '', payload: { kind: 'file', name: file.name, format: r.format, text: r.text, total: r.total, pages: r.pages, note: r.note } };
}

export const docSub = (a) => [a.format, a.pages ? a.pages + '쪽' : '', (a.total || 0).toLocaleString('ko') + '자'].filter(Boolean).join(' · ');

export async function prepare(file) {
  const kind = kindOf(file);
  if (kind === 'audio') throw new Error('소리 파일은 아직 대화에 붙일 수 없습니다.');
  const r = kind === 'image' ? await image(file) : kind === 'video' ? await video(file) : await doc(file);
  return { kind, name: r.payload.name, size: file.size, ...r };
}

// 다 쓴 미리보기 주소를 놓는다
export function release(d) {
  if (d.thumb) URL.revokeObjectURL(d.thumb);
  for (const t of d.thumbs || []) URL.revokeObjectURL(t.url);
}

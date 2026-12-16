// 소리 입력 준비: 사용자가 고른 파일이나 마이크 녹음을, 소리 모델이 받는 모양(PCM16 WAV, 정해진 표본율 · 채널 수)으로 바꾼다.
// 소리 엔진은 WAV 만 받고 표본율을 스스로 맞춰 준다고 약속하지 않아서, 보내기 전에 여기서 맞춘다.
// 파일은 화면 안에서만 읽는다(인터넷으로 나가지 않는다).

const MAX_FILE_BYTES = 600 * 1024 * 1024;

// PCM16 WAV 로 싼다. chans: Float32Array 들(채널마다)
function encodeWav(chans, rate) {
  const n = chans[0].length;
  const c = chans.length;
  const buf = new ArrayBuffer(44 + n * c * 2);
  const v = new DataView(buf);
  const str = (o, s) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + n * c * 2, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, c, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * c * 2, true);
  v.setUint16(32, c * 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, n * c * 2, true);
  const out = new Int16Array(buf, 44);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < c; k++) {
      const s = Math.max(-1, Math.min(1, chans[k][i]));
      out[i * c + k] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

const blobToDataUrl = (blob) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('소리를 읽지 못했습니다.'));
    r.readAsDataURL(blob);
  });

// 파일(또는 녹음) → { dataUrl, blob, seconds, rate, channels, cut(잘라 냈는가), fullSeconds }
//   spec: { rate, channels, maxSec }
export async function toWav(blob, spec = {}) {
  const rate = spec.rate || 24000;
  const channels = spec.channels === 2 ? 2 : 1;
  if (!blob || !blob.size) throw new Error('빈 파일입니다.');
  if (blob.size > MAX_FILE_BYTES) throw new Error('파일이 너무 큽니다(600MB 까지).');
  let decoded;
  try {
    // 바라는 표본율의 오프라인 컨텍스트로 풀면, 푸는 김에 그 표본율로 바꿔 준다
    const ctx = new OfflineAudioContext(channels, 1, rate);
    decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
  } catch {
    throw new Error('이 파일에서 소리를 읽지 못했습니다. WAV · MP3 · M4A · FLAC · OGG 파일을 써 보세요.');
  }
  const fullSeconds = decoded.duration;
  if (!(fullSeconds > 0.05)) throw new Error('소리가 너무 짧습니다.');
  const frames = Math.min(decoded.length, spec.maxSec ? Math.floor(spec.maxSec * rate) : decoded.length);
  const src = [];
  for (let i = 0; i < decoded.numberOfChannels; i++) src.push(decoded.getChannelData(i).subarray(0, frames));
  let chans;
  if (channels === 1) {
    if (src.length === 1) chans = [src[0]];
    else {
      const mono = new Float32Array(frames);
      for (const ch of src) for (let i = 0; i < frames; i++) mono[i] += ch[i];
      for (let i = 0; i < frames; i++) mono[i] /= src.length;
      chans = [mono];
    }
  } else chans = src.length >= 2 ? [src[0], src[1]] : [src[0], src[0]];
  const wav = encodeWav(chans, rate);
  return { dataUrl: await blobToDataUrl(wav), blob: wav, seconds: frames / rate, rate, channels, cut: frames < decoded.length, fullSeconds };
}

// 마이크 녹음을 시작한다 → { stop(): Promise<Blob>, cancel(), startedAt }
export async function startRecording() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
  } catch (e) {
    const name = (e && e.name) || '';
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') throw new Error('마이크를 찾지 못했습니다. 마이크가 연결되어 있는지 확인하세요.');
    throw new Error('마이크를 쓸 수 없습니다. Windows 설정의 "개인 정보 및 보안 → 마이크"에서 데스크톱 앱의 마이크 사용이 켜져 있는지 확인하세요.');
  }
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  rec.addEventListener('dataavailable', (e) => e.data && e.data.size && chunks.push(e.data));
  const release = () => stream.getTracks().forEach((t) => t.stop());
  const done = new Promise((resolve) => rec.addEventListener('stop', () => resolve(new Blob(chunks, { type: rec.mimeType || 'audio/webm' })), { once: true }));
  rec.start(250);
  return {
    startedAt: Date.now(),
    async stop() {
      if (rec.state !== 'inactive') rec.stop();
      const blob = await done;
      release();
      return blob;
    },
    cancel() {
      try {
        if (rec.state !== 'inactive') rec.stop();
      } catch {}
      release();
    },
  };
}

// 초 → "1:05" 또는 "4.2초"
export function fmtSeconds(s) {
  if (!(s > 0)) return '';
  if (s < 59.5) return (s < 10 ? s.toFixed(1) : Math.round(s)) + '초';
  const total = Math.round(s);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

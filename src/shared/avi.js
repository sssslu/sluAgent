// AVI 읽기 · 쓰기(작은 것만). 메인 프로세스(require)와 화면(<script>, window.Avi)이 이 파일 하나를 같이 쓴다.
//
// 왜 있는가: 이미지 · 영상 엔진(sd-server)은 FFmpeg 없이 소리가 든 영상을 AVI(MJPEG 그림 + PCM 소리)로만 내준다.
//   WebM 은 소리가 빠지고, MP4 는 PC 에 FFmpeg 가 있어야 한다. 그런데 Chromium 은 AVI 를 재생하지 못한다.
//   그래서 화면이 AVI 를 직접 풀어 그림은 canvas 에, 소리는 WebAudio 로 내보낸다(js/aviplayer.js).
//
// parse(bytes) 는 잘린 파일도 읽는다(목록에서 앞부분만 받아 첫 장면을 볼 때): 온전히 들어 있는 조각까지만 돌려준다.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Avi = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const fourcc = (u8, o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  const u32 = (dv, o) => dv.getUint32(o, true);
  const u16 = (dv, o) => dv.getUint16(o, true);

  // → { ok, error, width, height, fps, codec: 'mjpeg'|'rgb'|'other', bits, frames: [{ offset, size }], audio: null | { format: 'pcm'|'float'|'other', channels, sampleRate, bits, chunks: [{ offset, size }], bytes }, seconds }
  function parse(input) {
    const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const out = { ok: false, error: '', width: 0, height: 0, fps: 0, codec: 'other', bits: 0, frames: [], audio: null, seconds: 0 };
    if (u8.length < 12 || fourcc(u8, 0) !== 'RIFF' || fourcc(u8, 8) !== 'AVI ') {
      out.error = 'AVI 파일이 아닙니다.';
      return out;
    }
    const streams = []; // { type: 'vids'|'auds'|…, scale, rate }
    let usPerFrame = 0;
    let videoIdx = -1;
    let audioIdx = -1;

    function header(start, end) {
      let p = start;
      let cur = null;
      while (p + 8 <= end) {
        const id = fourcc(u8, p);
        const size = u32(dv, p + 4);
        const body = p + 8;
        const stop = Math.min(end, body + size);
        const have = stop - body; // 실제로 들어 있는 바이트(잘린 파일에서는 적힌 크기보다 적다)
        if (id === 'LIST') {
          const kind = body + 4 <= end ? fourcc(u8, body) : '';
          if (kind === 'strl') cur = null;
          header(body + 4, stop);
        } else if (id === 'avih' && have >= 40) {
          usPerFrame = u32(dv, body);
          out.width = u32(dv, body + 32);
          out.height = u32(dv, body + 36);
        } else if (id === 'strh' && have >= 28) {
          cur = { type: fourcc(u8, body), scale: u32(dv, body + 20), rate: u32(dv, body + 24) };
          streams.push(cur);
          if (cur.type === 'vids' && videoIdx < 0) videoIdx = streams.length - 1;
          if (cur.type === 'auds' && audioIdx < 0) audioIdx = streams.length - 1;
        } else if (id === 'strf' && cur) {
          if (cur.type === 'vids' && have >= 20 && streams.indexOf(cur) === videoIdx) {
            out.width = u32(dv, body + 4) || out.width;
            out.height = Math.abs(dv.getInt32(body + 8, true)) || out.height;
            out.bits = u16(dv, body + 14);
            const comp = u32(dv, body + 16);
            const tag = fourcc(u8, body + 16).toUpperCase();
            out.codec = tag === 'MJPG' || tag === 'JPEG' ? 'mjpeg' : comp === 0 ? 'rgb' : 'other';
          } else if (cur.type === 'auds' && have >= 16 && streams.indexOf(cur) === audioIdx) {
            let tag = u16(dv, body);
            const bits = u16(dv, body + 14);
            // WAVE_FORMAT_EXTENSIBLE: 진짜 형식은 뒤쪽 SubFormat 의 앞 두 바이트
            if (tag === 0xfffe && have >= 26) tag = u16(dv, body + 24);
            out.audio = { format: tag === 1 ? 'pcm' : tag === 3 ? 'float' : 'other', channels: u16(dv, body + 2), sampleRate: u32(dv, body + 4), bits, chunks: [], bytes: 0 };
          }
        }
        p = body + size + (size & 1);
      }
    }

    function movi(start, end) {
      let p = start;
      while (p + 8 <= end) {
        const id = fourcc(u8, p);
        const size = u32(dv, p + 4);
        const body = p + 8;
        if (id === 'LIST') {
          movi(body + 4, Math.min(end, body + size)); // 'rec ' 묶음
        } else {
          if (body + size > u8.length) return; // 잘린 조각: 여기까지
          const n = parseInt(id.slice(0, 2), 10);
          const kind = id.slice(2);
          if (n === videoIdx && (kind === 'dc' || kind === 'db')) {
            if (size) out.frames.push({ offset: body, size });
          } else if (n === audioIdx && kind === 'wb' && out.audio && size) {
            out.audio.chunks.push({ offset: body, size });
            out.audio.bytes += size;
          }
        }
        p = body + size + (size & 1);
      }
    }

    // RIFF 가 여럿일 수 있다(큰 파일의 'AVIX'). 차례로 훑는다.
    let p = 0;
    while (p + 12 <= u8.length && fourcc(u8, p) === 'RIFF') {
      const riffSize = u32(dv, p + 4);
      const end = Math.min(u8.length, p + 8 + riffSize);
      let q = p + 12;
      while (q + 8 <= end) {
        const id = fourcc(u8, q);
        const size = u32(dv, q + 4);
        const body = q + 8;
        if (id === 'LIST' && body + 4 <= u8.length) {
          const kind = fourcc(u8, body);
          if (kind === 'hdrl') header(body + 4, Math.min(end, body + size));
          else if (kind === 'movi') movi(body + 4, Math.min(u8.length, body + size));
        }
        q = body + size + (size & 1);
      }
      p = p + 8 + riffSize + (riffSize & 1);
    }

    const v = streams[videoIdx];
    out.fps = v && v.scale && v.rate ? v.rate / v.scale : usPerFrame ? 1e6 / usPerFrame : 0;
    if (videoIdx < 0) out.error = '영상 줄기가 없는 AVI 입니다.';
    else if (!out.frames.length) out.error = '장면을 찾지 못했습니다.';
    else if (!(out.fps > 0)) out.error = '초당 장수를 알 수 없습니다.';
    else out.ok = true;
    out.seconds = out.fps > 0 ? out.frames.length / out.fps : 0;
    return out;
  }

  // 소리 줄기를 채널별 Float32Array 로 → { sampleRate, channels: [Float32Array], length } (지원하지 않는 형식이면 null)
  function decodeAudio(input, info) {
    const a = info && info.audio;
    if (!a || !a.chunks.length || !a.channels || !a.sampleRate) return null;
    const src = input instanceof Uint8Array ? input : new Uint8Array(input);
    const bytesPer = a.bits / 8;
    if (!((a.format === 'pcm' && [8, 16, 24, 32].includes(a.bits)) || (a.format === 'float' && a.bits === 32))) return null;
    // 조각들을 한 줄로 잇는다(표본이 조각 경계에 걸쳐 있어도 되게)
    const u8 = new Uint8Array(a.bytes);
    let w = 0;
    for (const ch of a.chunks) {
      u8.set(src.subarray(ch.offset, ch.offset + ch.size), w);
      w += ch.size;
    }
    const dv = new DataView(u8.buffer);
    const frame = bytesPer * a.channels;
    const length = Math.floor(a.bytes / frame);
    const channels = [];
    for (let c = 0; c < a.channels; c++) channels.push(new Float32Array(length));
    let o = 0;
    for (let i = 0; i < length; i++) {
      for (let c = 0; c < a.channels; c++, o += bytesPer) {
        let s;
        if (a.format === 'float') s = dv.getFloat32(o, true);
        else if (a.bits === 16) s = dv.getInt16(o, true) / 32768;
        else if (a.bits === 8) s = (u8[o] - 128) / 128;
        else if (a.bits === 24) s = ((u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16)) << 8) / 2147483648;
        else s = dv.getInt32(o, true) / 2147483648;
        channels[c][i] = s;
      }
    }
    return { sampleRate: a.sampleRate, channels, length };
  }

  // 장면 하나의 바이트(복사하지 않는다)
  const frameBytes = (input, info, index) => {
    const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
    const f = info.frames[index];
    return f ? u8.subarray(f.offset, f.offset + f.size) : null;
  };

  // JPEG 에 허프만 표(DHT)가 들어 있는가. 일부 MJPEG 은 표를 빼고 쓴다 — 그런 장면은 브라우저가 풀지 못한다.
  function hasHuffman(jpeg) {
    let p = 2;
    while (p + 4 <= jpeg.length && jpeg[p] === 0xff) {
      const m = jpeg[p + 1];
      if (m === 0xc4) return true;
      if (m === 0xda) return false; // 그림 자료가 시작됐다
      p += 2 + ((jpeg[p + 2] << 8) | jpeg[p + 3]);
    }
    return false;
  }

  // ---- 쓰기(시험용 가짜 엔진과 시험이 쓴다) ----
  // frames: JPEG 바이트들, audio: { sampleRate, channels, pcm16: Int16Array(채널이 번갈아 든 표본) } | null
  function build({ width, height, fps, frames, audio }) {
    const parts = [];
    const str = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
    const le32 = (n) => {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setUint32(0, n >>> 0, true);
      return b;
    };
    const le16 = (n) => {
      const b = new Uint8Array(2);
      new DataView(b.buffer).setUint16(0, n, true);
      return b;
    };
    const cat = (list) => {
      const n = list.reduce((s, b) => s + b.length, 0);
      const out = new Uint8Array(n);
      let o = 0;
      for (const b of list) {
        out.set(b, o);
        o += b.length;
      }
      return out;
    };
    const chunk = (id, data) => cat([str(id), le32(data.length), data, data.length & 1 ? new Uint8Array(1) : new Uint8Array(0)]);
    const listOf = (kind, items) => chunk('LIST', cat([str(kind), ...items]));
    const scale = 1000;
    const rate = Math.round(fps * scale);
    const avih = cat([le32(Math.round(1e6 / fps)), le32(0), le32(0), le32(0x10), le32(frames.length), le32(0), le32(audio ? 2 : 1), le32(0), le32(width), le32(height), new Uint8Array(16)]);
    const vstrh = cat([str('vids'), str('MJPG'), le32(0), le32(0), le32(0), le32(scale), le32(rate), le32(0), le32(frames.length), le32(0), le32(0xffffffff), le32(0), new Uint8Array(8)]);
    const vstrf = cat([le32(40), le32(width), le32(height), le16(1), le16(24), str('MJPG'), le32(width * height * 3), le32(0), le32(0), le32(0), le32(0)]);
    const strls = [listOf('strl', [chunk('strh', vstrh), chunk('strf', vstrf)])];
    let pcm = null;
    if (audio) {
      pcm = new Uint8Array(audio.pcm16.buffer, audio.pcm16.byteOffset, audio.pcm16.byteLength);
      const align = audio.channels * 2;
      const astrh = cat([str('auds'), le32(0), le32(0), le32(0), le32(0), le32(align), le32(audio.sampleRate * align), le32(0), le32(pcm.length / align), le32(0), le32(0xffffffff), le32(align), new Uint8Array(8)]);
      const astrf = cat([le16(1), le16(audio.channels), le32(audio.sampleRate), le32(audio.sampleRate * align), le16(align), le16(16)]);
      strls.push(listOf('strl', [chunk('strh', astrh), chunk('strf', astrf)]));
    }
    const hdrl = listOf('hdrl', [chunk('avih', avih), ...strls]);
    // 소리는 장면마다 그 길이만큼 끼워 넣는다(진짜 파일처럼 섞인 모양)
    const body = [];
    const per = audio ? Math.ceil(audio.sampleRate / fps) * audio.channels * 2 : 0;
    let ao = 0;
    frames.forEach((f, i) => {
      body.push(chunk('00dc', f));
      if (pcm) {
        const end = i === frames.length - 1 ? pcm.length : Math.min(pcm.length, ao + per);
        if (end > ao) body.push(chunk('01wb', pcm.subarray(ao, end)));
        ao = end;
      }
    });
    const moviList = listOf('movi', body);
    const riffBody = cat([str('AVI '), hdrl, moviList]);
    parts.push(str('RIFF'), le32(riffBody.length), riffBody);
    return cat(parts);
  }

  return { parse, decodeAudio, frameBytes, hasHuffman, build };
});

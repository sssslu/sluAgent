// 큰 파일 내려받기(엔진 zip, 모델 파일 공통).
//   - <dest>.part 에 받고, 끊기면 Range 로 이어받는다. 무엇을 받던 중인지는 <dest>.part.json 에 적어 둔다.
//   - 다 받으면 크기와 sha256 을 확인한 뒤 <dest> 로 이름을 바꾼다.
//   - 일시적인 오류(연결 끊김, 5xx, 429, 멈춤)는 잠깐 쉬었다가 이어서 다시 시도한다.
//   - 사용자가 취소하면 받던 조각을 바로 지운다. 앱을 끄느라 멈춘 것은 남겨서 다음에 이어받는다(abort.js).
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const tls = require('tls');
const { once } = require('events');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const { abortError, cancelled, sleep } = require('../abort');
const { UA } = require('../useragent');

const STALL_MS = 60000;
const MAX_TRIES = 6; // 조금도 나아가지 못한 채 이만큼 실패하면 그만둔다
const SPARE_BYTES = 1024 ** 3; // 받고 나서도 이만큼은 남아야 한다

class FetchError extends Error {
  constructor(message, { retry = false, status = 0, held = false } = {}) {
    super(message);
    this.retry = retry;
    this.held = held;
    this.status = status;
  }
}

const CERT = /CERT|SELF_SIGNED|UNABLE_TO_/;
// 연결하지 못한 까닭을 화면에 보일 말로. 주소를 못 찾거나 망에 닿지 못하는 것은 거의 인터넷이 끊긴 경우다
// (예전에는 "ENOTFOUND" 같은 코드만 보여서, 설치가 왜 안 되는지 알기 어려웠다). 그 밖에는 코드를 그대로 둔다.
function netWhy(e) {
  const code = String((e && e.cause && e.cause.code) || (e && e.code) || '');
  if (/^(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH)$/.test(code)) return '인터넷에 연결되어 있지 않습니다';
  if ((e && e.name === 'TimeoutError') || /^(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/.test(code)) return '응답이 없습니다(시간 초과)';
  if (/^(ECONNRESET|ECONNABORTED|EPIPE|UND_ERR_SOCKET)$/.test(code)) return `연결이 도중에 끊겼습니다(${code})`;
  if (/^(EACCES|EPERM)$/.test(code)) return `백신이나 방화벽이 연결을 막았습니다(${code})`;
  if (CERT.test(code)) return `보안 인증서를 확인하지 못했습니다. 백신의 HTTPS 검사나 회사 · 학교 인터넷, 틀린 PC 날짜 때문일 수 있습니다(${code})`;
  return code || String((e && e.cause && e.cause.message) || (e && e.message) || e);
}

// 보안 연결을 가운데서 다시 서명하는 PC(백신의 "HTTPS 검사", 회사 · 학교 망): 그 인증서는 Windows 에만 등록되어 있어 fetch 가 거절한다.
// 처음 걸렸을 때 한 번, Windows 가 믿는 인증서를 더해 준다(브라우저와 같은 기준이 된다)
let roots = null; // null: 아직 해 보지 않았다, true · false: 더했는가
const certs = {
  tried: () => roots !== null,
  // 이 연결 오류는 다시 해 볼 만한가. before: 그 요청을 보내기 전에 이미 더해 본 뒤였는가(한꺼번에 보낸 요청이 모두 다시 해 볼 수 있게)
  again(e, before) {
    if (!CERT.test(String((e && e.cause && e.cause.code) || ''))) return true;
    if (before) return false;
    if (roots === null) {
      try {
        tls.setDefaultCACertificates([...tls.getCACertificates('default'), ...tls.getCACertificates('system')]);
        roots = true;
      } catch {
        roots = false;
      }
    }
    return roots;
  },
};

const sizeOf = (file) => fsp.stat(file).then((st) => st.size, () => 0);
const gb = (n) => (n / 1e9).toFixed(1) + 'GB';

// 받을 자리가 있는지 본다. files: [{ dest, size }] — 이어받을 조각은 이미 디스크에 있으므로 뺀다
async function checkSpace(dir, files, spare = SPARE_BYTES, note = '') {
  let need = 0;
  for (const f of files) need += Math.max(0, f.size - Math.max(await sizeOf(f.dest + '.part'), await sizeOf(f.dest + '.copying')));
  const st = await fsp.statfs(dir).catch(() => null);
  const free = st ? Number(st.bavail) * Number(st.bsize) : Infinity;
  if (free < need + spare) throw new Error(`디스크 공간이 부족합니다. 필요 ${gb(need)}${note} + 여유 ${spare >= 1e9 ? '1GB' : gb(spare)}, 남은 공간 ${gb(free)}.`);
}

// 같은 파일(key)을 다루는 일을 한 번에 하나만 돌린다. 같은 모델의 다른 양자화 둘에서 그림용 파일을 동시에 받으면
// 두 내려받기가 조각 파일 하나에 번갈아 써서 깨졌다(1GB 를 다 받은 뒤에야 체크섬이 틀렸다고 알았다).
const lines = new Map(); // key → 지금 도는 일
async function oneAtATime(key, signal, fn) {
  while (lines.has(key)) {
    await new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(abortError('취소됨'));
      if (signal) signal.addEventListener('abort', () => reject(abortError('취소됨')), { once: true });
      lines.get(key).then(resolve);
    });
  }
  const job = fn();
  lines.set(key, job.catch(() => {}));
  try {
    return await job;
  } finally {
    lines.delete(key);
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

// 파일 전체의 sha256 (확인 단계 진행률을 알려 준다)
function sha256File(file, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let done = 0;
    const rs = fs.createReadStream(file, { highWaterMark: 4 << 20 });
    const onAbort = () => rs.destroy(abortError('취소됨'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    rs.on('data', (b) => {
      hash.update(b);
      done += b.length;
      if (onProgress) onProgress(done);
    });
    rs.on('error', reject);
    rs.on('end', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(hash.digest('hex'));
    });
  });
}

// 큰 파일을 복사한다. onProgress(지금까지 복사한 바이트)
async function copyFile(src, dest, { onProgress, signal } = {}) {
  let done = 0;
  const count = new Transform({
    transform(b, _enc, next) {
      done += b.length;
      if (onProgress) onProgress(done);
      next(null, b);
    },
  });
  await pipeline(fs.createReadStream(src, { highWaterMark: 4 << 20 }), count, fs.createWriteStream(dest), { signal });
}

// 하드링크로 이어도 되는가: 같은 드라이브여야 한다. OneDrive 폴더의 파일은 잇지 않고 복사한다 —
// 이어 둔 파일은 OneDrive 가 동기화하지 못하고, "공간 확보"로 내용이 비워지면 이쪽 파일까지 비게 된다
const oneDrives = () => ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'].map((k) => process.env[k]).filter(Boolean).map((d) => path.resolve(d).toLowerCase() + path.sep);
function canLink(src, toDir) {
  const from = path.resolve(src);
  return path.parse(from).root.toLowerCase() === path.parse(path.resolve(toDir)).root.toLowerCase() && !oneDrives().some((d) => from.toLowerCase().startsWith(d));
}

// 백신 등이 파일을 잠깐 잡고 있을 수 있어 이름 바꾸기는 몇 번 다시 해 본다
//   limit: 모두 합쳐 이만큼 기다린다. 방금 푼 엔진 폴더(수백 MB 의 DLL)는 검사가 오래 걸릴 수 있어 부르는 쪽이 늘려 준다
const HELD = /^(EPERM|EBUSY|EACCES)$/;
const INSTALL_WAIT_MS = 90000;
async function renameRetry(from, to, { limit = 15000, signal } = {}) {
  const t0 = Date.now();
  for (let i = 0; ; i++) {
    try {
      await fsp.rm(to, { force: true });
      await fsp.rename(from, to);
      return;
    } catch (e) {
      if (!HELD.test(e.code)) throw e;
      const wait = Math.min(2000, 400 * (i + 1));
      if (Date.now() - t0 + wait > limit) throw Object.assign(new Error(`다른 프로그램(백신 등)이 파일을 잡고 있어 제자리에 놓지 못했습니다. 잠시 뒤에 다시 시도하세요. (${e.code} · ${path.basename(to).replace(/^\.tmp-(new|old)-(.*?)(-\d{13})?$/, '$2')})`), { code: e.code });
      await sleep(wait, signal);
    }
  }
}

// 다 만든 폴더(from)를 제자리(final)에 놓는다. 쓰던 것이 있으면, 새것을 옮길 수 있게 된 것(백신이 놓은 것)을 본 뒤에야 옆으로 치운다.
// 끝내 놓지 못하면 쓰던 것이 그대로 남는다.
async function swapDir(from, final, { signal } = {}) {
  const at = (what) => path.join(path.dirname(final), `.tmp-${what}-${path.basename(final)}-${Date.now()}`); // 지난번에 못 지운 것과 이름이 겹치지 않게
  const [fresh, old] = [at('new'), at('old')];
  const opts = { limit: INSTALL_WAIT_MS, signal };
  try {
    await renameRetry(from, fresh, opts);
    const had = fs.existsSync(final);
    if (had) await renameRetry(final, old, opts);
    await renameRetry(fresh, final, opts).catch(async (e) => {
      if (had) await renameRetry(old, final).catch(() => {});
      throw e;
    });
  } catch (e) {
    await sweep([fresh]);
    throw e;
  }
  await sweep([old]);
}

// 받으면서 체크섬을 셈한다: 다 받은 뒤에 파일을 처음부터 다시 읽지 않아도 된다(하드디스크에서는 30GB 를 다시 읽는 데 몇 분이 걸렸다).
// 조각의 앞부분부터 빠짐없이 본 것만 믿는다. 앱을 껐다 켜서 이어받은 것처럼 못 본 부분이 있으면 셈을 버리고, 예전처럼 파일을 읽어 확인한다.
function tally() {
  let hash = crypto.createHash('sha256');
  let seen = 0;
  return {
    // 이제 have 바이트 뒤부터 온다(0 = 처음부터 다시)
    from(have) {
      if (!have) [hash, seen] = [crypto.createHash('sha256'), 0];
      else if (have !== seen) hash = null;
    },
    add(b) {
      if (!hash) return;
      hash.update(b);
      seen += b.length;
    },
    // length 바이트짜리 파일의 체크섬. 셈하지 못했으면 ''
    digest: (length) => (hash && seen === length ? hash.copy().digest('hex') : ''),
  };
}

// 한 번의 연결로 받을 수 있는 만큼 받는다. 끝까지 받았으면 true.
async function attempt({ url, part, size, headers, onBytes, signal, sum }) {
  let have = 0;
  try {
    have = (await fsp.stat(part)).size;
  } catch {}
  if (size && have > size) {
    await fsp.rm(part, { force: true });
    have = 0;
  }
  if (size && have === size) return true;

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(abortError('취소됨'));
  if (signal) {
    if (signal.aborted) throw abortError('취소됨');
    signal.addEventListener('abort', onAbort, { once: true });
  }
  let stall = null;
  const arm = () => {
    clearTimeout(stall);
    stall = setTimeout(() => ctrl.abort(new FetchError('내려받기가 멈췄습니다', { retry: true })), STALL_MS);
  };
  let out = null;
  let finished = false;
  try {
    arm();
    const before = certs.tried();
    let res;
    try {
      res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': UA, ...(headers || {}), ...(have ? { Range: `bytes=${have}-` } : {}) } });
    } catch (e) {
      if (signal && signal.aborted) throw abortError('취소됨');
      if (ctrl.signal.reason instanceof FetchError) throw ctrl.signal.reason;
      throw new FetchError('서버에 연결하지 못했습니다: ' + netWhy(e), { retry: certs.again(e, before) });
    }
    if (res.status === 416 && have) {
      // 받아 둔 조각이 서버 파일과 맞지 않는다 → 처음부터
      await fsp.rm(part, { force: true });
      throw new FetchError('이어받기 위치가 맞지 않아 처음부터 다시 받습니다', { retry: true });
    }
    if (res.status === 401 || res.status === 403) throw new FetchError(`내려받을 권한이 없습니다 (HTTP ${res.status}). 로그인이 필요하거나 접근이 제한된 파일입니다.`, { status: res.status });
    if (res.status === 404) throw new FetchError('파일을 찾을 수 없습니다 (HTTP 404). 저장소에서 지워졌거나 이름이 바뀌었습니다.', { status: 404 });
    if (res.status === 429 || res.status >= 500) throw new FetchError(`서버가 잠시 요청을 받지 않습니다 (HTTP ${res.status})`, { retry: true, status: res.status });
    if (res.status !== 200 && res.status !== 206) throw new FetchError(`내려받기 실패 (HTTP ${res.status})`, { status: res.status });

    let append = false;
    if (have && res.status === 206) {
      const m = /bytes (\d+)-/.exec(res.headers.get('content-range') || '');
      append = !!m && Number(m[1]) === have;
      if (!append) throw new FetchError('서버가 다른 위치의 내용을 보냈습니다', { retry: true });
    } else {
      have = 0; // 200 이면 서버가 처음부터 보낸다
    }
    if (sum) sum.from(have);
    out = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
    // 파일 쓰기 오류: 적어 두고 받던 연결을 끊는다(아래의 읽기·기다리기가 그 자리에서 풀린다).
    // 예전에는 "쓰기 오류가 나면 거절되는 약속" 하나를 만들어 두고 조각을 읽을 때마다 Promise.race 로 견주었는데,
    // 그 약속이 끝나지 않는 동안 견준 조각이 모두 메모리에 남았다 — 받은 만큼(수 GB~수십 GB) 메모리를 썼다.
    let outErr = null;
    out.on('error', (e) => {
      outErr = outErr || e;
      ctrl.abort(e);
    });
    const failed = (e) => {
      if (signal && signal.aborted) return abortError('취소됨');
      const w = outErr || (e && e.code && /^E(NOSPC|ACCES|PERM|IO|BUSY|DQUOT)/.test(e.code) ? e : null);
      if (w) return new FetchError(w.code === 'ENOSPC' ? '디스크 공간이 부족합니다.' : HELD.test(w.code) ? `받던 파일을 다른 프로그램(백신 등)이 잡고 있어 쓰지 못했습니다 (${w.code}). 잠시 뒤에 다시 시도하세요.` : '파일을 쓰지 못했습니다: ' + w.message, { retry: HELD.test(w.code), held: true });
      if (ctrl.signal.reason instanceof FetchError) return ctrl.signal.reason;
      return new FetchError('연결이 끊겼습니다: ' + ((e && e.cause && e.cause.code) || (e && e.message) || e), { retry: true });
    };
    onBytes(have);
    const reader = res.body.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        arm();
        if (sum) sum.add(chunk.value);
        have += chunk.value.length;
        // 디스크가 받는 속도를 못 따라가면 비워질 때까지 기다린다(쓰기 오류나 중지가 오면 바로 풀린다)
        if (!out.write(chunk.value)) await once(out, 'drain', { signal: ctrl.signal });
        if (outErr) throw outErr;
        onBytes(have);
      }
      await new Promise((resolve, reject) => out.end((e) => (e || outErr ? reject(e || outErr) : resolve())));
    } catch (e) {
      throw failed(e);
    }
    out = null;
    finished = true;
    if (size && have !== size) throw new FetchError(`받은 크기가 다릅니다 (${have} / ${size})`, { retry: have < size });
    return true;
  } finally {
    clearTimeout(stall);
    if (signal) signal.removeEventListener('abort', onAbort);
    // 끝까지 받지 못하고 나가는 길이면 연결을 놓는다(그냥 두면 서버가 보내는 것을 뒤에서 계속 받는다)
    if (!finished) ctrl.abort();
    if (out) await new Promise((r) => out.end(r));
  }
}

// 파일 · 폴더들을 지운다. 방금 끝난 프로그램이나 백신이 잠깐 잡고 있을 수 있어 몇 번(5초쯤) 다시 해 본다. 끝내 못 지워도 오류를 내지 않는다
// (fs.rm 의 maxRetries 는 폴더 안의 것마다 · 겹마다 따로 기다려서, 못 지우는 파일 하나에 1분이 걸렸다)
async function sweep(list) {
  for (const f of list) {
    for (let n = 1; n <= 8; n++) {
      if (await fsp.rm(f, { force: true, recursive: true }).then(() => true, () => false)) break;
      if (n < 8) await sleep(150 * n);
    }
  }
}

// 받던 조각을 지운다
const dropPartial = (dest) => sweep([dest + '.part', dest + '.part.json']);

// 파일 하나를 받는다. onProgress({ phase: 'download' | 'offline'(끊겨서 이어지기를 기다림) | 'verify', completed, total })
//   keep(): 취소해도 조각을 남겨야 하는가(같은 파일을 기다리는 다른 설치가 있을 때)
async function fetchFile({ keep, ...opts }) {
  try {
    return await download(opts);
  } catch (e) {
    if (cancelled(opts.signal) && !(keep && keep())) await dropPartial(opts.dest);
    throw e;
  }
}

async function download({ url, dest, size = 0, sha256 = '', headers, onProgress, signal, retryDelay = 1500 }) {
  const part = dest + '.part';
  const side = part + '.json';
  const want = { url, size, sha256 };
  const prev = await readJson(side);
  // 다른 파일을 받던 조각이면 버린다. 체크섬을 아는 파일은 체크섬과 크기가 같으면 같은 파일이다 — 주소는 달라도 된다.
  // (Hugging Face 주소에는 저장소의 커밋이 들어가서, 받는 도중에 저장소에 설명 글 한 줄만 바뀌어도 주소가 달라진다.
  //  예전에는 주소까지 같아야 이어받아서, 그런 저장소의 큰 모델은 멈췄다가 다시 받을 때 처음부터 받았다.)
  const same = prev && prev.size === size && (sha256 ? prev.sha256 === sha256 : !prev.sha256 && prev.url === url);
  if (!same) await fsp.rm(part, { force: true });
  await fsp.writeFile(side, JSON.stringify(want), 'utf8');
  const report = (phase, completed) => onProgress && onProgress({ phase, completed, total: size });

  // 받은 양이 늘고 있으면 몇 번이 끊겨도 계속한다. 예전에는 횟수를 파일 전체에 대고 세어서, 큰 모델을 밤새 받다가
  // 여섯 번 끊기거나 인터넷이 20초쯤 끊기면 그만두었다.
  const sum = sha256 ? tally() : null;
  let best = await sizeOf(part);
  const began = best;
  let movedAt = Date.now();
  for (let tryNo = 1; ; tryNo++) {
    try {
      await attempt({ url, part, size, headers, signal, sum, onBytes: (n) => report('download', n) });
      break;
    } catch (e) {
      if (e.name === 'AbortError' || !e.retry) throw e;
      const now = await sizeOf(part);
      if (now > best) {
        best = now;
        movedAt = Date.now();
        tryNo = 1;
      } else if (tryNo >= MAX_TRIES && !(best > began && Date.now() - movedAt < retryDelay * 400)) throw e; // 받던 중에 끊긴 것은 10분까지 기다린다(공유기 재시작 · 절전)
      if (tryNo > 1 && !e.status && !e.held) report('offline', now); // 이어지기를 기다리는 중이라고 알린다(말없이 멈춰 있으면 고장난 줄 알고 취소한다)
      await sleep(Math.min(retryDelay * 20, retryDelay * 2 ** (tryNo - 1)), signal);
    }
  }

  if (sha256) {
    report('verify', 0);
    const right = String(sha256).toLowerCase();
    // 받으면서 셈한 것이 맞으면 된 것이다. 아니면(셈하지 못했거나 다르면) 파일을 읽어서 정한다
    if (sum.digest(await sizeOf(part)) !== right && (await sha256File(part, (n) => report('verify', n), signal)) !== right) {
      await fsp.rm(part, { force: true });
      await fsp.rm(side, { force: true });
      throw Object.assign(new FetchError('받은 파일이 원본과 다릅니다(체크섬 불일치). 다시 시도하세요.'), { spoiled: true }); // spoiled: 다 받았는데 다르다(또 받아도 같을 수 있다)
    }
  }
  await renameRetry(part, dest);
  await fsp.rm(side, { force: true });
  return dest;
}

module.exports = { fetchFile, dropPartial, sweep, sha256File, copyFile, canLink, renameRetry, swapDir, checkSpace, oneAtATime, netWhy, certs };

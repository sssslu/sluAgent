// 큰 파일 내려받기(엔진 zip, 모델 파일 공통).
//   - <dest>.part 에 받고, 끊기면 Range 로 이어받는다. 무엇을 받던 중인지는 <dest>.part.json 에 적어 둔다.
//   - 다 받으면 크기와 sha256 을 확인한 뒤 <dest> 로 이름을 바꾼다.
//   - 일시적인 오류(연결 끊김, 5xx, 429, 멈춤)는 잠깐 쉬었다가 이어서 다시 시도한다.
const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const { once } = require('events');

const UA = 'sluAgent/0.3 (local desktop app)';
const STALL_MS = 60000;
const MAX_TRIES = 6;

class FetchError extends Error {
  constructor(message, { retry = false, status = 0 } = {}) {
    super(message);
    this.retry = retry;
    this.status = status;
  }
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => (clearTimeout(t), reject(abortError())), { once: true });
  });

// 연결하지 못한 까닭을 화면에 보일 말로. 주소를 못 찾거나 망에 닿지 못하는 것은 거의 인터넷이 끊긴 경우다
// (예전에는 "ENOTFOUND" 같은 코드만 보여서, 설치가 왜 안 되는지 알기 어려웠다). 그 밖에는 코드를 그대로 둔다.
function netWhy(e) {
  const code = String((e && e.cause && e.cause.code) || (e && e.code) || '');
  if (/^(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH)$/.test(code)) return '인터넷에 연결되어 있지 않습니다';
  if ((e && e.name === 'TimeoutError') || /^(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/.test(code)) return '응답이 없습니다(시간 초과)';
  return code || String((e && e.cause && e.cause.message) || (e && e.message) || e);
}

function abortError() {
  const e = new Error('취소됨');
  e.name = 'AbortError';
  return e;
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
    const onAbort = () => rs.destroy(abortError());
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

// 백신 등이 파일을 잠깐 잡고 있을 수 있어 이름 바꾸기는 몇 번 다시 해 본다
async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try {
      await fsp.rm(to, { force: true });
      await fsp.rename(from, to);
      return;
    } catch (e) {
      if (i >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      await sleep(400 * (i + 1));
    }
  }
}

// 한 번의 연결로 받을 수 있는 만큼 받는다. 끝까지 받았으면 true.
async function attempt({ url, part, size, headers, onBytes, signal }) {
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
  const onAbort = () => ctrl.abort(abortError());
  if (signal) {
    if (signal.aborted) throw abortError();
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
    let res;
    try {
      res = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': UA, ...(headers || {}), ...(have ? { Range: `bytes=${have}-` } : {}) } });
    } catch (e) {
      if (signal && signal.aborted) throw abortError();
      if (ctrl.signal.reason instanceof FetchError) throw ctrl.signal.reason;
      throw new FetchError('서버에 연결하지 못했습니다: ' + netWhy(e), { retry: true });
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
      if (signal && signal.aborted) return abortError();
      const w = outErr || (e && e.code && /^E(NOSPC|ACCES|PERM|IO|BUSY|DQUOT)/.test(e.code) ? e : null);
      if (w) return new FetchError(w.code === 'ENOSPC' ? '디스크 공간이 부족합니다.' : '파일을 쓰지 못했습니다: ' + w.message);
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

// 파일 하나를 받는다. onProgress({ phase: 'download' | 'verify', completed, total })
async function fetchFile({ url, dest, size = 0, sha256 = '', headers, onProgress, signal, retryDelay = 1500 }) {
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

  let lastErr = null;
  for (let tryNo = 1; tryNo <= MAX_TRIES; tryNo++) {
    try {
      await attempt({ url, part, size, headers, signal, onBytes: (n) => report('download', n) });
      lastErr = null;
      break;
    } catch (e) {
      if (e.name === 'AbortError' || !e.retry || tryNo === MAX_TRIES) throw e;
      lastErr = e;
      await sleep(retryDelay * tryNo, signal);
    }
  }
  if (lastErr) throw lastErr;

  if (sha256) {
    report('verify', 0);
    const got = await sha256File(part, (n) => report('verify', n), signal);
    if (got !== String(sha256).toLowerCase()) {
      await fsp.rm(part, { force: true });
      await fsp.rm(side, { force: true });
      throw new FetchError('받은 파일이 원본과 다릅니다(체크섬 불일치). 다시 시도하세요.');
    }
  }
  await renameRetry(part, dest);
  await fsp.rm(side, { force: true });
  return dest;
}

module.exports = { fetchFile, sha256File, renameRetry, FetchError, abortError, netWhy };

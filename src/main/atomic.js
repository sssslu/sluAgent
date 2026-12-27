// 작은 기록 파일(설정, 모델 기록, 순위 캐시)을 "전부 쓰였거나 예전 그대로이거나" 둘 중 하나가 되게 쓴다.
// 임시 파일에 다 쓴 뒤 이름을 바꾼다. 쓰는 도중에 앱이 죽거나 전원이 나가도 반쯤 쓰인 파일이 남지 않는다 —
// 반쯤 쓰인 설정 파일은 다음 실행 때 읽지 못해, 저장해 둔 설정(엔진 종류, 웹 검색 키)이 통째로 사라진다.
// electron 에 의존하지 않는다(node 스크립트에서도 쓴다).
const fs = require('fs');
const fsp = require('fs/promises');

const using = new Set(); // 쓰는 중인 임시 이름. 같은 파일을 거의 동시에 두 번 쓰면 같은 임시 파일에 함께 써서 내용이 섞인다
function tmpOf(file) {
  let name;
  for (let n = 0; !name || using.has(name); n++) name = `${file}.${process.pid}${n ? '-' + n : ''}.tmp`;
  using.add(name);
  return name;
}

// 이름 바꾸기가 막혔을 때만(다른 프로그램이 파일을 잡고 있는 등) 그 자리에 쓴다. 이것도 안 되면 오류가 나간다.
// 임시 파일을 쓰지 못한 것(디스크가 꽉 참 등)이면 원래 파일에 손대지 않는다 — 예전에는 이때도 그 자리에 쓰려고 해서,
// 디스크가 꽉 찬 채로 답을 저장하면 멀쩡하던 대화 파일까지 비워졌다.
function writeFileAtomicSync(file, text) {
  const tmp = tmpOf(file);
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', flush: true }); // 디스크에 다 쓴 뒤에 이름을 바꾼다(아니면 전원이 나갔을 때 0 으로 채워진 파일이 남을 수 있다)
    try {
      fs.renameSync(tmp, file);
    } catch {
      fs.writeFileSync(file, text, 'utf8');
    }
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    using.delete(tmp);
  }
}

// 같은 파일에 쓰는 것은 부른 차례대로 하나씩(겹치면 '그 자리에 쓰기'끼리 섞이고, 먼저 부른 옛 글이 나중에 남기도 한다)
const turns = new Map();
function writeFileAtomic(file, text) {
  const job = (turns.get(file) || Promise.resolve()).then(() => put(file, text));
  const tail = job.then(() => {}, () => {}).then(() => turns.get(file) === tail && turns.delete(file));
  turns.set(file, tail);
  return job;
}
async function put(file, text) {
  const tmp = tmpOf(file);
  try {
    await fsp.writeFile(tmp, text, { encoding: 'utf8', flush: true });
    try {
      await fsp.rename(tmp, file);
    } catch {
      await fsp.writeFile(file, text, 'utf8');
    }
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    using.delete(tmp);
  }
}

// 읽기: 다른 프로그램(백신 · 백업)이 잠깐 잡고 있으면 1초쯤 다시 해 본다. 없는 파일이면 바로 오류
async function readSteady(file) {
  for (let i = 0; ; i++) {
    try {
      return await fsp.readFile(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT' || i >= 7) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

// 설치 표시(.ok.json) 읽기 → 내용. 없거나 깨졌으면 null. 있는데 다른 프로그램이 잠깐 잡고 있어 못 읽었으면 지난번에 읽은 것(없으면 {}) —
// 잠긴 것을 없는 것으로 보면, 멀쩡한 엔진을 "설치되지 않음"으로 알고 수백 MB 를 다시 받는다
const marks = new Map();
function readMark(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j !== 'object') return null;
    marks.set(file, j);
    return j;
  } catch (e) {
    return e.code && e.code !== 'ENOENT' ? marks.get(file) || {} : null;
  }
}

module.exports = { writeFileAtomic, writeFileAtomicSync, readSteady, readMark };

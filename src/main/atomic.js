// 작은 기록 파일(설정, 모델 기록, 순위 캐시)을 "전부 쓰였거나 예전 그대로이거나" 둘 중 하나가 되게 쓴다.
// 임시 파일에 다 쓴 뒤 이름을 바꾼다. 쓰는 도중에 앱이 죽거나 전원이 나가도 반쯤 쓰인 파일이 남지 않는다 —
// 반쯤 쓰인 설정 파일은 다음 실행 때 읽지 못해, 저장해 둔 설정(엔진 종류, 웹 검색 키)이 통째로 사라진다.
// electron 에 의존하지 않는다(node 스크립트에서도 쓴다).
const fs = require('fs');
const fsp = require('fs/promises');

const tmpOf = (file) => `${file}.${process.pid}.tmp`;

// 이름 바꾸기가 막혔을 때만(다른 프로그램이 파일을 잡고 있는 등) 그 자리에 쓴다. 이것도 안 되면 오류가 나간다.
// 임시 파일을 쓰지 못한 것(디스크가 꽉 참 등)이면 원래 파일에 손대지 않는다 — 예전에는 이때도 그 자리에 쓰려고 해서,
// 디스크가 꽉 찬 채로 답을 저장하면 멀쩡하던 대화 파일까지 비워졌다.
function writeFileAtomicSync(file, text) {
  const tmp = tmpOf(file);
  const clean = () => {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
  };
  try {
    fs.writeFileSync(tmp, text, 'utf8');
  } catch (e) {
    clean();
    throw e;
  }
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, text, 'utf8');
    clean();
  }
}

async function writeFileAtomic(file, text) {
  const tmp = tmpOf(file);
  const clean = () => fsp.rm(tmp, { force: true }).catch(() => {});
  try {
    await fsp.writeFile(tmp, text, 'utf8');
  } catch (e) {
    await clean();
    throw e;
  }
  try {
    await fsp.rename(tmp, file);
  } catch {
    await fsp.writeFile(file, text, 'utf8');
    await clean();
  }
}

module.exports = { writeFileAtomic, writeFileAtomicSync };

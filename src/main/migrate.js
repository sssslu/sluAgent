// 예전 이름(OllamaCover)으로 쓰던 데이터를 새 프로필로 처음 한 번 복사한다.
//   <예전 프로필>\sessions\*.json  → <새 프로필>\sessions\      (대화)
//   <예전 프로필>\settings.json 의 engine 항목 → 새 settings.json   (컨텍스트·KV·유휴 시간)
// 원본은 건드리지 않는다(예전 버전 exe 를 다시 열어도 그대로 쓸 수 있다). 사용자가 대화를 지우면 그 대화의 원본도 지운다(main.js).
// 옮기지 않는 것: 웹 검색 키(예전 프로필의 암호화 키로 잠겨 있어 새 프로필에서 풀 수 없다),
//                 화면 설정(열려 있던 탭, 정렬·필터 — 브라우저 저장소에 있다), 추천 목록 캐시.
// electron 에 의존하지 않으므로 node 스크립트로 시험할 수 있다.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const MARK = 'migrated-from-ollamacover.json';

//   appData: %APPDATA%.  customProfile: --user-data-dir 로 띄웠는가(시험용 프로필에는 실제 대화를 끌어오지 않는다).
//   시험할 때는 SLUAGENT_MIGRATE_FROM 으로 예전 프로필 폴더를 직접 준다.
const oldProfile = ({ appData = '', customProfile = false } = {}) => process.env.SLUAGENT_MIGRATE_FROM || (customProfile || !appData ? '' : path.join(appData, 'OllamaCover'));
async function fromOllamaCover(userData, where) {
  const from = oldProfile(where);
  if (!from) return null;
  const same = path.resolve(from).toLowerCase() === path.resolve(userData).toLowerCase();
  const mark = path.join(userData, MARK);
  if (same || fs.existsSync(mark) || !fs.existsSync(from)) return null;

  const result = { from, at: Date.now(), sessions: 0, skipped: 0, failed: 0, settings: false };
  await fsp.mkdir(path.join(userData, 'sessions'), { recursive: true });

  let files = [];
  try {
    files = (await fsp.readdir(path.join(from, 'sessions'))).filter((f) => f.endsWith('.json'));
  } catch {}
  for (const f of files) {
    const dest = path.join(userData, 'sessions', f);
    if (fs.existsSync(dest)) {
      result.skipped++; // 같은 대화가 이미 있으면 덮어쓰지 않는다
      continue;
    }
    try {
      await fsp.copyFile(path.join(from, 'sessions', f), dest);
      result.sessions++;
    } catch {
      result.failed++;
    }
  }

  try {
    const old = JSON.parse(await fsp.readFile(path.join(from, 'settings.json'), 'utf8'));
    if (old && old.engine && typeof old.engine === 'object') {
      const file = path.join(userData, 'settings.json');
      let cur = {};
      try {
        cur = JSON.parse(await fsp.readFile(file, 'utf8')) || {};
      } catch {}
      if (!cur.engine) {
        cur.engine = old.engine;
        await fsp.writeFile(file, JSON.stringify(cur, null, 2), 'utf8');
        result.settings = true;
      }
    }
  } catch {}

  // 표시를 남겨 다시 하지 않는다. 복사에 실패한 대화가 있으면 남기지 않고 다음 실행 때 다시 해 본다.
  if (!result.failed) await fsp.writeFile(mark, JSON.stringify(result, null, 2), 'utf8').catch(() => {});
  return result;
}

module.exports = { fromOllamaCover, oldProfile, MARK };

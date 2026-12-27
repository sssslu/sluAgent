// Strata 엔진의 데이터 위치. 사용자가 따로 깐 Strata(%LOCALAPPDATA%\Strata)와 섞이지 않게 모든 것을 이 폴더 하나에 둔다.
//   %LOCALAPPDATA%\sluAgent\st\        이름이 짧은 까닭: 엔진 꾸러미 안의 경로가 길어서, 여기까지 길면 Windows 의 260자 제한에 걸린다
//     ctl\<판>\          Control: 전용 파이썬과 API 서버
//     e\                엔진 꾸러미(Strata 가 정해 둔 폴더 모양 그대로 — 서버가 켤 때마다 서명과 파일을 확인한다)
//     models\<모델>\     모델 파일(저장소에 올라온 이름 그대로)
//     list\             설치한 모델의 기록
//     marks\            확인까지 끝낸 꾸러미의 표시(꾸러미 폴더 안에는 아무것도 더 넣지 않는다)
//     dl\               받는 중인 엔진 꾸러미
//     run\              켤 때마다 쓰는 설정 · 로그
//     home\ tmp\ cache\  Strata 와 그래픽 드라이버가 사용자 폴더로 알고 쓰는 곳
const path = require('path');
const { home, ensure } = require('../engine/paths');

const at = (...parts) => path.join(home(), 'st', ...parts);

module.exports = {
  ensure,
  root: () => at(),
  controlDir: (version) => at('ctl', version),
  componentsDir: () => at('e'),
  modelsDir: () => at('models'),
  listDir: () => at('list'),
  marksDir: () => at('marks'),
  downloadsDir: () => at('dl'),
  runDir: () => at('run'),
  homeDir: () => at('home'),
  localDir: () => at('home', 'AppData', 'Local'),
  tmpDir: () => at('tmp'),
  cacheDir: () => at('cache'),
};

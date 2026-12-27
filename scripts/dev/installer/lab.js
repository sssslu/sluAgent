// make.js 와 run.js 가 함께 쓰는 것
const fs = require('fs');
const os = require('os');
const path = require('path');

const LAB = path.join(os.tmpdir(), 'sluAgent-installer'); // 만든 앱과 설치해 본 것
const NAME = 'sluAgentLab'; // 시험용 앱의 이름(진짜와 달라야 한다)
const UPDATER_DIR = NAME.toLowerCase() + '-updater'; // %LOCALAPPDATA% 아래에 설치 파일이 자기 사본을 잠깐 두는 폴더
const API_PORT = 18080; // 가짜 릴리스 서버

// 만들어 둔 설치 파일. 없으면 ''
function setupOf(version) {
  const dir = path.join(LAB, 'out-' + version);
  const n = fs.existsSync(dir) ? fs.readdirSync(dir).find((f) => /^sluAgent-Setup-.*\.exe$/.test(f)) : '';
  return n ? path.join(dir, n) : '';
}

module.exports = { LAB, NAME, UPDATER_DIR, API_PORT, setupOf };

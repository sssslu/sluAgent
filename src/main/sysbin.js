// Windows 기본 프로그램을 전체 경로로 부른다.
// 이름만 주고 실행하면(예: 'powershell.exe') 자식 프로세스의 작업 폴더를 PATH 보다 먼저 뒤진다.
// 그러면 사용자가 연 작업 폴더에 같은 이름의 파일이 들어 있을 때, 승인 창에는 평범한 명령만 보였는데
// 실제로는 그 파일이 실행된다. 그래서 앱이 직접 띄우는 프로그램은 모두 여기서 경로를 받아 쓴다.
const fs = require('fs');
const path = require('path');

const winDir = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
const sys32 = path.join(winDir, 'System32');

const POWERSHELL = path.join(sys32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const TASKKILL = path.join(sys32, 'taskkill.exe');
const TASKLIST = path.join(sys32, 'tasklist.exe');
const TAR = path.join(sys32, 'tar.exe');

// 드라이브 글자로 시작하거나 네트워크 경로인 것만 믿는다('.' · 상대 경로 · '\폴더' 는 현재 위치에 따라 달라진다)
const rooted = (p) => /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p);

// 이름으로 프로그램을 찾는다. System32 를 먼저 보고, 그다음 PATH 에 적힌 폴더를 차례로 본다.
// 현재 폴더는 보지 않는다. 없으면 null.
const found = new Map();
function findExe(name) {
  if (found.has(name)) return found.get(name);
  const dirs = [sys32, ...String(process.env.PATH || process.env.Path || '').split(path.delimiter)];
  for (const raw of dirs) {
    const dir = String(raw || '').trim().replace(/^"|"$/g, '');
    if (!dir || !rooted(dir)) continue;
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).isFile()) {
        found.set(name, file);
        return file;
      }
    } catch {}
  }
  return null;
}

module.exports = { POWERSHELL, TASKKILL, TASKLIST, TAR, findExe };

// 사람이 읽는 짧은 기록 파일(마지막 200줄). 설치 · 업데이트가 어디서 왜 멈췄는지 남긴다.
// "업데이트가 가끔 실패한다"는 제보를 받고도, 알림은 몇 초 만에 사라져서 무슨 일이 있었는지 아무도 몰랐다.
//   앱 업데이트        updates\log.txt
//   엔진 설치 · 업데이트  engine\logs\install.log, media\logs\install.log
const fsp = require('fs/promises');
const path = require('path');

const KEEP = 200;
const lines = new Map(); // 파일 → 앞의 쓰기가 끝나는 약속(차례대로 쓴다)

// 한 줄 적는다. 적지 못해도 하던 일을 막지 않는다
function journal(file, text) {
  const line = `${new Date().toLocaleString('sv-SE')} ${String(text).replace(/\s*[\r\n]+\s*/g, ' · ').slice(0, 600)}\n`;
  const job = (lines.get(file) || Promise.resolve())
    .then(async () => {
      const old = await fsp.readFile(file, 'utf8').catch(() => '');
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, old.split('\n').slice(-KEEP).join('\n') + line, 'utf8');
    })
    .catch(() => {});
  lines.set(file, job);
  return job;
}

module.exports = { journal };

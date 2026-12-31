// 지운 대화의 글이 디스크에 남았는지 폴더를 통째로 훑는다(UTF-8 · UTF-16, 브라우저 저장소의 파일까지).
//   node scripts/dev/leftovers.js <폴더…> [--word ZAP]
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const at = args.indexOf('--word');
const word = at >= 0 ? args.splice(at, 2)[1] : 'ZAP';
const marks = [Buffer.from(word, 'utf8'), Buffer.from(word, 'utf16le')];
const found = [];
let files = 0;
for (const dir of args) {
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const file = path.join(e.parentPath, e.name);
    let b;
    try {
      if (fs.statSync(file).size > 200 << 20) continue;
      b = fs.readFileSync(file);
    } catch {
      continue;
    }
    files++;
    for (const m of marks) {
      const i = b.indexOf(m);
      if (i < 0) continue;
      const near = b.subarray(Math.max(0, i - 30), i + 90).toString(m.length > word.length ? 'utf16le' : 'utf8').replace(/[^\x20-\x7e가-힣]+/g, '·');
      found.push(`${path.relative(path.dirname(dir), file)}  ${near}`);
      break;
    }
  }
}
console.log(found.length ? `"${word}" 이 남은 파일 ${found.length}개(${files}개 가운데)\n  ` + found.join('\n  ') : `"${word}" 이 남은 파일 없음(${files}개를 봤다)`);
process.exit(found.length ? 1 : 0);

// 시험용: 갤러리에 예전에 만든 것처럼 보이는 그림들을 채운다(사흘에 걸쳐). 앱을 띄우기 전에 돌린다.
//   node scripts/dev/seed-gallery.js <시험 데이터 폴더(SLUAGENT_HOME)> [장수]     sluAgent-dev 아래의 폴더만 받는다
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const home = path.resolve(process.argv[2] || '');
if (!home.toLowerCase().includes('sluagent-dev')) throw new Error('시험 폴더(sluAgent-dev 아래)에만 채웁니다: ' + home);
process.env.SLUAGENT_HOME = home;
const outputs = require('../../src/main/media/outputs');
const paths = require('../../src/main/media/paths');

// 단색 PNG
function png(w, h, rgb) {
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(td.length + 8);
    out.writeUInt32BE(data.length, 0);
    td.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(td), td.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2], 8);
  const line = Buffer.concat([Buffer.from([0]), Buffer.concat(Array(w).fill(Buffer.from(rgb)))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(h).fill(line)))), chunk('IEND', Buffer.alloc(0))]);
}

(async () => {
  const n = Number(process.argv[3]) || 120;
  const day = 24 * 3600 * 1000;
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  for (let i = 0; i < n; i++) {
    const at = new Date(noon.getTime() - (3 - Math.floor((i * 3) / n)) * day + i * 1000); // 사흘 전부터 어제까지
    const id = outputs.newId(at);
    const rec = await outputs.save({ kind: 'image', ext: 'png', id, data: png(1024, 768, [(i * 7) % 256, (i * 13) % 256, 90 + (i % 100)]), meta: { prompt: `예전 그림 ${i}`, seed: 5000 + i, width: 1024, height: 768, steps: 20, cfg: 7, model: 'sd/sd15/Q4_0', modelName: 'Stable Diffusion 1.5', quant: 'Q4_0', task: 't2i', loras: [] } });
    const file = path.join(paths.outputsDir('image'), id + '.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), createdAt: at.getTime() }));
    if (!i) console.log('첫 그림:', rec.file);
  }
  console.log(n + '장');
})();

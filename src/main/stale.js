// 받다 만 파일 치우기. 받는 중에 앱을 닫으면 조각을 남겨 두고 다음에 이어받는다(취소하면 그 자리에서 지운다).
// 그런데 다시 받지 않으면 수 GB~수십 GB 가 아무 데도 보이지 않은 채 영영 남았다: 한 달 동안 손대지 않은 것은 앱을 켤 때 지운다.
const fsp = require('fs/promises');
const path = require('path');
const paths = require('./engine/paths');
const media = require('./media/paths');
const strata = require('./strata/paths');

const KEEP_MS = 30 * 24 * 3600 * 1000;

// 볼 자리. all: 그 안의 것이 모두 받는 중에 쓰는 것이다. 아니면 조각(.part)만 — 큰 모델은 설치된 모델 파일 옆에 바로 받는다
const places = () => [
  { dir: paths.downloadsDir(), all: true },
  { dir: media.downloadsDir(), all: true },
  { dir: path.join(paths.buildsDir(), '.download'), all: true },
  ...['sd', 'audio'].map((id) => ({ dir: path.join(media.enginesDir(id), '.download'), all: true })),
  { dir: strata.downloadsDir(), all: true },
  { dir: strata.modelsDir(), all: false },
];

// 한 달 넘은 것을 지운다 → 지운 바이트 수. 창이 뜨기 전에 하는 일이라, 다른 프로그램이 잡고 있어 못 지운 것은 기다리지 않고 다음에 켤 때 지운다
const drop = (file) => fsp.rm(file, { force: true }).then(() => true, () => false);
async function clean({ now = Date.now() } = {}) {
  let freed = 0;
  for (const { dir, all } of places()) {
    const list = (await fsp.readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])).filter((e) => e.isFile()).map((e) => path.join(e.parentPath || e.path, e.name));
    const have = new Set(list);
    for (const file of list) {
      const note = file.endsWith('.part.json'); // 조각에 딸린 메모: 받기 시작할 때만 적으므로, 나이는 조각의 것으로 본다
      if (!all && !note && !file.endsWith('.part')) continue;
      if (note && have.has(file.slice(0, -5))) continue;
      const st = await fsp.stat(file).catch(() => null);
      if (!st || now - st.mtimeMs < KEEP_MS) continue;
      if (!(await drop(file))) continue;
      freed += st.size;
      if (!note) await drop(file + '.json');
    }
  }
  return freed;
}

module.exports = { clean, KEEP_MS };

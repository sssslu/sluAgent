// 화면 시험(ui/flow-strata.js)에 쓰는 가짜 서버: Strata 모델 파일들을 작은 파일로 내주고, 그것을 가리키는 목록(catalog)을 쓴다.
//   node scripts/dev/strata-mock.js <포트> <목록을 쓸 파일> [모델 파일 크기MB=4] [조각마다 쉬는 시간 ms=30]
//   앱: SLUAGENT_STRATA_CATALOG=<그 파일> SLUAGENT_HF_BASE=http://127.0.0.1:<포트> 와 가짜 서버(SLUAGENT_STRATA_EXE · PREARGS)로 띄운다
const fs = require('fs');
const crypto = require('crypto');
const { fakeHF, sha256 } = require('./media-fakes');

const [port, out, mb = 4, slowMs = 30] = process.argv.slice(2);
const list = JSON.parse(JSON.stringify(require('../../src/main/strata/catalog.json')));
const repos = {};
const small = (f, size) => {
  repos[f.repo] = repos[f.repo] || { files: {} };
  const data = repos[f.repo].files[f.path] || crypto.randomBytes(size); // 두 모델이 같이 쓰는 파일은 하나다
  repos[f.repo].files[f.path] = data;
  Object.assign(f, { size: data.length, sha256: sha256(data) });
};
for (const m of list.models) {
  for (const f of m.kit) small(f, 2000);
  small(m.vision, 500000);
  for (const b of m.builds) small(b.file, Number(mb) * 1e6);
}
fs.writeFileSync(out, JSON.stringify(list));
fakeHF(repos, { port: Number(port) }).then((s) => {
  s.opts.slowMs = Number(slowMs);
  console.log('strata-mock', s.base, 'pid', process.pid);
});

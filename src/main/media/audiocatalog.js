// 설치할 수 있는 소리 모델 목록. scripts/refresh-audio-catalog.js 가 구워 둔 assets/audio-catalog.json 을 읽는다.
//   audio.cpp 의 모델 명세(model_specs)는 엔진 빌드와 한 몸이라, 엔진 버전을 올릴 때 목록도 같이 다시 굽는다(실행 중에 새로 받지 않는다).
//   소리 모델에는 공통 성능 순위가 없다. 목록 순서는 계열표(audio-families.json)에 적은 순서이고 순위가 아니다.
// 항목: { id, kind: 'audio', engine: 'audio', name, maker, about, license, url, status, tasks: [하는 일], variants: [{ quant, pkg, repo, path, size, sha256, bytes }],
//         audio: { family, modes: [{ mode, route, taskRoute? }], voices, voiceField, defaultVoice, langs, langAuto, speed, instruct, refText, lyrics, seconds, seed, ref, input } }
const DATA = require('../../../assets/audio-catalog.json');
const engines = require('./engines.json');

const items = () => (DATA && Array.isArray(DATA.items) ? DATA.items : []);
const item = (id) => items().find((i) => i.id === id) || null;

// 목록을 구울 때의 엔진 빌드와 지금 앱이 쓰는 빌드가 같은가(다르면 목록을 다시 구워야 한다)
const matchesEngine = () => DATA.engineTag === engines.audio.tag;

// 모델 파일이 놓일 곳(models\audio 기준): <소유자>__<저장소>/<저장소 안 경로>
const relOf = (repo, file) => `${repo.replace('/', '__')}/${file}`;

// 목록 항목 + 양자화 → 설치 계획(install.run 에 넘긴다)
function plan(it, quant) {
  const q = String(quant || '').toUpperCase();
  const v = it.variants.find((x) => x.quant === q);
  if (!v) throw new Error(`이 모델에 ${quant} 파일이 없습니다.`);
  const rel = relOf(v.repo, v.path);
  return {
    id: `audio/${it.id}/${q}`,
    kind: 'audio',
    engine: 'audio',
    family: it.id,
    name: it.name,
    quant: q,
    license: it.license || '',
    audioFamily: it.audio.family,
    pkg: v.pkg,
    modes: it.audio.modes,
    path: rel,
    files: [{ repo: v.repo, path: v.path, rel, size: v.size, sha256: v.sha256 }],
  };
}

module.exports = { items, item, plan, relOf, matchesEngine, engineTag: () => DATA.engineTag };

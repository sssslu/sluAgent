// 이미지 · 영상 · 소리(미디어) 쪽 데이터 폴더. 대화 엔진과 같은 뿌리(%LOCALAPPDATA%\sluAgent, 시험 때는 SLUAGENT_HOME) 아래에 둔다.
//   media\engines\<엔진>\<태그>-<종류>\   실행 파일과 DLL        media\engines\shared\<이름>\   여러 빌드가 같이 쓰는 런타임
//   media\models\<엔진>\…                 모델 파일              media\manifests\               설치된 모델 기록
//   media\downloads\                      받는 중인 파일         media\run\                     실행 중 임시 파일(키 · 설정)
//   media\logs\                           엔진 로그              outputs\<종류>\                만든 결과
const path = require('path');
const base = require('../engine/paths');

const root = () => path.join(base.home(), 'media');

module.exports = {
  ensure: base.ensure,
  root,
  enginesDir: (id) => path.join(root(), 'engines', id),
  sharedDir: (key) => path.join(root(), 'engines', 'shared', key),
  modelsDir: (engine) => path.join(root(), 'models', engine),
  manifestsDir: () => path.join(root(), 'manifests'),
  downloadsDir: () => path.join(root(), 'downloads'),
  runDir: () => path.join(root(), 'run'),
  logsDir: () => path.join(root(), 'logs'),
  outputsRoot: () => path.join(base.home(), 'outputs'),
  outputsDir: (kind) => path.join(base.home(), 'outputs', kind),
};

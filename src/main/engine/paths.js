// 내장 엔진의 데이터 위치. 엔진 파일과 모델은 용량이 커서 exe 옆이나 로밍 폴더가 아니라 여기에 둔다.
//   %LOCALAPPDATA%\sluAgent\
//     engine\builds\<빌드>\   llama-server.exe 와 DLL
//     engine\cudart\<버전>\   CUDA 런타임
//     engine\logs\
//     models\store\<id>\      model.gguf, manifest.json
//     models\downloads\       받는 중인 .part
// 시험할 때는 환경 변수 SLUAGENT_HOME 으로 다른 폴더를 쓴다.
const fs = require('fs');
const os = require('os');
const path = require('path');

function home() {
  if (process.env.SLUAGENT_HOME) return path.resolve(process.env.SLUAGENT_HOME);
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(local, 'sluAgent');
}

const at = (...parts) => path.join(home(), ...parts);

function ensure(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Ollama 가 모델을 두는 곳(가져오기용). 사용자가 OLLAMA_MODELS 로 옮겼을 수 있다.
function ollamaModels() {
  return process.env.OLLAMA_MODELS ? path.resolve(process.env.OLLAMA_MODELS) : path.join(os.homedir(), '.ollama', 'models');
}

module.exports = {
  home,
  ensure,
  engineDir: () => at('engine'),
  buildsDir: () => at('engine', 'builds'),
  cudartDir: () => at('engine', 'cudart'),
  logsDir: () => at('engine', 'logs'),
  storeDir: () => at('models', 'store'),
  downloadsDir: () => at('models', 'downloads'),
  ollamaModels,
};

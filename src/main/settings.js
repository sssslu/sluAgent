// 앱 설정: userData/settings.json
// 웹 검색 API 키는 Windows 계정에 묶어 암호화(safeStorage)해서 저장하고, 화면(렌더러)으로는 내보내지 않는다.
const fs = require('fs');
const path = require('path');
const { safeStorage } = require('electron');
const { writeFileAtomicSync } = require('./atomic');

let file = null;
let data = {};

function init(dir) {
  file = path.join(dir, 'settings.json');
  data = {};
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    // 파일이 없으면 처음 실행이다. 있는데 읽지 못했으면(다른 프로그램이 잡고 있음) 이번에는 기본값으로 돌되 그 파일을 덮어쓰지 않는다
    if (e.code !== 'ENOENT') file = null;
    return;
  }
  try {
    const j = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('설정이 아닌 내용');
    data = j;
  } catch {
    // 읽지 못하는 설정 파일(손으로 고치다 틀렸거나 디스크 오류): 기본값으로 시작한다.
    // 다음에 설정을 저장하면 이 파일을 덮어쓰므로, 그 전에 원래 내용을 옆에 남겨 둔다(예전에는 말없이 사라졌다).
    try {
      fs.copyFileSync(file, file + '.bad');
    } catch {}
  }
}

// 반쯤 쓰인 파일이 남지 않게 쓴다(남으면 다음 실행 때 읽지 못해 엔진 설정과 웹 검색 키가 통째로 사라진다)
function save() {
  if (!file) return;
  try {
    writeFileAtomicSync(file, JSON.stringify(data, null, 2));
  } catch {}
}

// 일반 설정값 (engine: 컨텍스트·KV·유휴 시간, engineBuild: 업데이트로 받은 엔진 빌드, engineVariant: 고른 엔진 종류, autoUpdate: 앱 자동 업데이트)
function get(key, def) {
  return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : def;
}

function set(key, value) {
  data[key] = value;
  save();
  return value;
}

// 앱에 저장한 키가 먼저, 없으면 환경 변수 OLLAMA_API_KEY
function webKey() {
  const enc = data.webSearch && data.webSearch.keyEnc;
  if (enc) {
    try {
      if (safeStorage.isEncryptionAvailable()) return safeStorage.decryptString(Buffer.from(enc, 'base64'));
    } catch {}
  }
  return (process.env.OLLAMA_API_KEY || '').trim();
}

function webStatus() {
  const saved = !!(data.webSearch && data.webSearch.keyEnc);
  return { hasKey: !!webKey(), source: saved ? 'app' : process.env.OLLAMA_API_KEY ? 'env' : null };
}

function setWebKey(key) {
  const k = String(key || '').trim();
  if (!k) {
    if (data.webSearch) delete data.webSearch.keyEnc;
    save();
    return webStatus();
  }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('이 PC에서는 키를 암호화해 저장할 수 없습니다. 대신 환경 변수 OLLAMA_API_KEY 에 키를 넣어 두면 앱이 그것을 씁니다.');
  data.webSearch = { ...(data.webSearch || {}), keyEnc: safeStorage.encryptString(k).toString('base64') };
  save();
  return webStatus();
}

module.exports = { init, get, set, webKey, webStatus, setWebKey };

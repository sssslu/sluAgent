// 앱 설정: userData/settings.json
// 웹 검색 API 키는 Windows 계정에 묶어 암호화(safeStorage)해서 저장하고, 화면(렌더러)으로는 내보내지 않는다.
const fs = require('fs');
const path = require('path');
const { safeStorage } = require('electron');

let file = null;
let data = {};

function init(dir) {
  file = path.join(dir, 'settings.json');
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    data = {};
  }
}

function save() {
  if (!file) return;
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  } catch {}
}

// 일반 설정값 (engine: 컨텍스트·KV·유휴 시간, engineBuild: 업데이트로 받은 엔진 빌드)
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

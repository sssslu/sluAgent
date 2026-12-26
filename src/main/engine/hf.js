// Hugging Face 저장소에서 받을 GGUF 파일 고르기.
//   이름 형식: hf.co/<소유자>/<저장소>:<양자화>   (추천 목록의 pullName 과 같다)
// 리비전(커밋)을 먼저 고정해서, 파일 목록과 실제로 받는 파일이 같은 시점의 것이 되게 한다.
const { netWhy } = require('./fetchfile');
const { abortError } = require('../abort');
const { UA } = require('../useragent');

// 시험할 때는 가짜 서버 주소로 바꾼다
const base = () => (process.env.SLUAGENT_HF_BASE || 'https://huggingface.co').replace(/\/+$/, '');

// 파일 이름에서 양자화 표기를 뽑는다. "Model.Q4_K_M.gguf" → "Q4_K_M", "model-IQ3_XXS.gguf" → "IQ3_XXS"
function quantOf(file) {
  // 나뉜 파일의 "-00001-of-00003" 꼬리는 떼고 본다
  const name = String(file)
    .replace(/\.gguf$/i, '')
    .replace(/-\d{5}-of-\d{5}$/, '');
  const m = /[-._]((?:i?q\d[a-z0-9_]*)|pq\d[a-z0-9_]*|bf16|f16|f32)(?:[-._][a-z0-9]+)?$/i.exec(name);
  return m ? m[1].toUpperCase() : '';
}

function parseName(name) {
  const m = /^hf\.co\/([\w.-]+\/[\w.-]+):([\w.-]+)$/i.exec(String(name || '').trim());
  if (!m) return null;
  return { repo: m[1], quant: m[2].toUpperCase() };
}

// 오류의 transient: 저장소의 잘못이 아니라 잠깐의 일이다(연결 끊김 · 요청 제한 · 서버 오류) — 조금 뒤에는 될 수 있다
async function getJson(url, what, signal) {
  const later = (text) => Object.assign(new Error(text), { transient: true });
  const broken = (e) => (signal && signal.aborted ? abortError('취소됨') : later(`Hugging Face 에 연결하지 못했습니다: ${netWhy(e)}`));
  const limit = AbortSignal.timeout(30000);
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: signal ? AbortSignal.any([limit, signal]) : limit });
  } catch (e) {
    throw broken(e);
  }
  if (res.status === 401 || res.status === 403) throw new Error(`접근이 제한된 저장소입니다 (${what}). Hugging Face 에 로그인해 약관에 동의해야 받을 수 있는 모델은 아직 지원하지 않습니다.`);
  if (res.status === 404) throw new Error(`저장소를 찾을 수 없습니다 (${what}). 지워졌거나 이름이 바뀌었습니다.`);
  if (res.status === 429) throw later('Hugging Face 가 요청을 잠시 막았습니다(요청이 너무 많음). 조금 뒤에 다시 시도하세요.');
  if (!res.ok) throw later(`Hugging Face 응답 오류 (HTTP ${res.status})`);
  return res.json().catch((e) => {
    throw broken(e);
  });
}

// 저장소의 지금 판과 그 안의 파일 전부 → { revision, files: [{ path, size, sha256 }] }
async function repoFiles(repo, signal) {
  const info = await getJson(`${base()}/api/models/${repo}`, repo, signal);
  const revision = info.sha || 'main';
  const tree = await getJson(`${base()}/api/models/${repo}/tree/${revision}?recursive=true`, repo, signal);
  return { revision, files: filesIn(tree) };
}

const filesIn = (tree) => (Array.isArray(tree) ? tree : []).filter((f) => f.type === 'file').map((f) => ({ path: f.path, size: (f.lfs && f.lfs.size) || f.size || 0, sha256: (f.lfs && f.lfs.oid) || '' }));
const fileUrl = (repo, revision, path) => `${base()}/${repo}/resolve/${revision}/${path.split('/').map(encodeURIComponent).join('/')}`;

// { repo, quant, revision, file, size, sha256, url }
async function resolve(name, signal) {
  const p = parseName(name);
  if (!p) throw new Error('모델 이름을 알 수 없습니다: ' + name);
  const { revision, files } = await repoFiles(p.repo, signal);
  const ggufs = files.filter((f) => /\.gguf$/i.test(f.path) && !/mmproj/i.test(f.path));
  const match = ggufs.filter((f) => quantOf(f.path) === p.quant);
  if (!match.length) {
    const have = [...new Set(ggufs.map((f) => quantOf(f.path)).filter(Boolean))].slice(0, 12);
    throw new Error(`이 저장소에 ${p.quant} 파일이 없습니다.${have.length ? ' 있는 것: ' + have.join(', ') : ''}`);
  }
  const whole = match.filter((f) => !/-\d{5}-of-\d{5}/.test(f.path));
  if (!whole.length) throw new Error('여러 파일로 나뉜 모델은 아직 지원하지 않습니다. 한 파일로 된 다른 양자화를 고르세요.');
  // 같은 양자화가 여럿이면 이름이 가장 짧은(가장 기본인) 것
  whole.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
  const f = whole[0];
  if (!f.size) throw new Error('파일 크기를 알 수 없습니다: ' + f.path);
  return { repo: p.repo, quant: p.quant, revision, file: f.path, size: f.size, sha256: f.sha256, url: fileUrl(p.repo, revision, f.path) };
}

// 저장소에서 그림을 읽는 파일(mmproj)을 찾는다 → { repo, revision, file, size, sha256, url } 또는 null
//   near: 모델 파일의 경로. 한 저장소에 여러 모델이 폴더로 나뉘어 있으면 같은 폴더의 것을 고른다
const VISION_ORDER = ['F16', 'BF16', 'Q8_0', 'F32'];
async function resolveVision(repo, near = '', signal) {
  const { revision, files } = await repoFiles(repo, signal);
  const dirOf = (p) => p.slice(0, p.lastIndexOf('/') + 1);
  const rank = (p) => {
    const i = VISION_ORDER.indexOf(quantOf(p));
    return i < 0 ? VISION_ORDER.length : i;
  };
  let list = files.filter((f) => /mmproj/i.test(f.path) && /\.gguf$/i.test(f.path));
  const same = list.filter((f) => dirOf(f.path) === dirOf(near));
  if (same.length) list = same;
  list.sort((a, b) => rank(a.path) - rank(b.path) || a.path.length - b.path.length || a.path.localeCompare(b.path));
  const f = list[0];
  if (!f) return null;
  return { repo, revision, file: f.path, size: f.size, sha256: f.sha256, url: fileUrl(repo, revision, f.path) };
}

module.exports = { resolve, resolveVision, parseName, quantOf, getJson, filesIn, fileUrl, base };

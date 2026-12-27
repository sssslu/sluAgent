// Strata 엔진으로 돌리는 모델의 목록(catalog.json)과 이름.
//   모델 이름: strata/<이름>:<양자화>     예: strata/NemoChonk-Nano-95B-A7B:IQ2_XXS
//   sampling: 제작사가 권하는 값. NemoChonk 의 min_p 만 다르다(권장 0.005): 2비트로 줄인 파일에서 한국어 답 75개 가운데 6개에 한자 · 가나 · 아랍 글자가
//             섞였는데 0.05 로는 75개에 하나도 없었다(2026-12-27, 같은 질문들)
const fs = require('fs');

// 시험용: SLUAGENT_STRATA_CATALOG=<json 파일> 로 작은 가짜 파일들을 가리킨다
const data = process.env.SLUAGENT_STRATA_CATALOG ? JSON.parse(fs.readFileSync(process.env.SLUAGENT_STRATA_CATALOG, 'utf8')) : require('./catalog.json');

const nameOf = (model, build) => `strata/${model.name}:${build.quant}`;
const byName = new Map(data.models.flatMap((m) => m.builds.map((b) => [nameOf(m, b).toLowerCase(), { model: m, build: b }])));
const find = (name) => byName.get(String(name || '').toLowerCase()) || null; // → { model, build }

const hfBase = () => (process.env.SLUAGENT_HF_BASE || 'https://huggingface.co').replace(/\/+$/, '');
const urlOf = (f) => `${hfBase()}/${f.repo}/resolve/${f.revision}/${f.path.split('/').map(encodeURIComponent).join('/')}`;
const packUrl = (p) => (process.env.SLUAGENT_STRATA_BASE ? process.env.SLUAGENT_STRATA_BASE.replace(/\/+$/, '') + '/' : data.base + p.tag + '/') + p.name;

module.exports = { ...data, nameOf, find, urlOf, packUrl };

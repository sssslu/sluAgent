// 소리 모델 목록을 만들어 assets/audio-catalog.json 에 저장한다.
//   node scripts/refresh-audio-catalog.js [--dry] [--specs <명세를 받아 둔 폴더>]
// 재료: (1) src/main/media/audio-families.json — 앱이 다루기로 고른 계열(어떤 일을 하는지 · 엔진에 넘길 값)
//       (2) audio.cpp 저장소의 model_specs/<family>.json — 고정한 엔진 빌드와 같은 태그의 명세(묶음 파일 · 목소리 · 언어)
//       (3) Hugging Face 의 공개 파일 목록 — 크기 · sha256
// 공개 파일만 읽는다(로그인 · 내려받기 없음). 엔진 빌드(engines.json 의 audio.tag)나 계열표를 고치면 다시 돌린다.
// 소리 모델에는 공통 성능 순위가 없어서, 목록 순서는 계열표에 적은 순서다(순위가 아니다).
const fs = require('fs');
const path = require('path');
const catalog = require('../src/main/media/catalog');
const engines = require('../src/main/media/engines.json');
const families = require('../src/main/media/audio-families.json');

const OUT = path.join(__dirname, '..', 'assets', 'audio-catalog.json');
const TAG = engines.audio.tag;
const RAW = `https://raw.githubusercontent.com/0xShug0/audio.cpp/${TAG}/model_specs/`;
const args = process.argv.slice(2);
const dry = args.includes('--dry');
const specsDir = args.includes('--specs') ? args[args.indexOf('--specs') + 1] : null;

async function spec(family) {
  if (specsDir) return JSON.parse(fs.readFileSync(path.join(specsDir, `model_specs__${family}.json`), 'utf8'));
  const r = await fetch(RAW + family + '.json', { headers: { 'User-Agent': 'catalog-check' } });
  if (!r.ok) throw new Error(`명세를 받지 못했습니다: ${family} (${r.status})`);
  return r.json();
}

// Kokoro 목소리 이름: 첫 글자 = 언어, 둘째 글자 = 성별
const KOKORO_LANG = { a: '미국 영어', b: '영국 영어', e: '스페인어', f: '프랑스어', h: '힌디어', i: '이탈리아어', j: '일본어', p: '포르투갈어', z: '중국어' };
function kokoroLabel(id) {
  const m = /^([a-z])([fm])_(.+)$/.exec(id);
  if (!m) return id;
  const name = m[3].charAt(0).toUpperCase() + m[3].slice(1);
  return `${name} · ${KOKORO_LANG[m[1]] || m[1]} ${m[2] === 'f' ? '여성' : '남성'}`;
}

const LANG_KO = { zh: '중국어', en: '영어', ja: '일본어', ko: '한국어', de: '독일어', fr: '프랑스어', ru: '러시아어', pt: '포르투갈어', es: '스페인어', it: '이탈리아어', yue: '광둥어', ar: '아랍어', id: '인도네시아어', th: '태국어', vi: '베트남어', tr: '터키어', hi: '힌디어', ms: '말레이어', nl: '네덜란드어', sv: '스웨덴어', da: '덴마크어', fi: '핀란드어', pl: '폴란드어', cs: '체코어', fil: '필리핀어', fa: '페르시아어', el: '그리스어', hu: '헝가리어', mk: '마케도니아어', ro: '루마니아어', no: '노르웨이어', sw: '스와힐리어', he: '히브리어', uk: '우크라이나어' };

(async () => {
  if (process.env.SLUAGENT_HF_BASE) {
    console.error('SLUAGENT_HF_BASE 가 지정돼 있습니다(시험용 서버). 지우고 다시 돌리세요.');
    process.exit(2);
  }
  const look = catalog.lookup();
  const items = [];
  for (const f of families) {
    const s = await spec(f.family);
    const dflt = (s.package_defaults && s.package_defaults.download) || {};
    const variants = [];
    for (const [quant, pkgId] of Object.entries(f.packages)) {
      const pk = s.packages.find((p) => p.id === pkgId);
      if (!pk) throw new Error(`${f.id}: 명세에 묶음 ${pkgId} 가 없습니다.`);
      const dl = pk.download || dflt;
      if (dl.kind !== 'huggingface_snapshot' || dl.gated) throw new Error(`${f.id}: ${pkgId} 는 Hugging Face 공개 저장소가 아닙니다.`);
      if (pk.files.length !== 1 || !/\.gguf$/.test(pk.files[0])) throw new Error(`${f.id}: ${pkgId} 는 GGUF 파일 하나짜리 묶음이 아닙니다(아직 다루지 못함).`);
      const file = pk.files[0];
      const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
      const hit = (await look.dir(dl.repo, dir)).find((g) => g.path === file);
      if (!hit || !hit.size) throw new Error(`${f.id}: 파일을 찾을 수 없습니다 — ${dl.repo}/${file}`);
      variants.push({ quant, pkg: pkgId, repo: dl.repo, path: file, size: hit.size, sha256: hit.sha256, more: [], bytes: hit.size });
    }
    variants.sort((a, b) => a.bytes - b.bytes);
    // 권하는 양자화: 엔진 명세가 권하는 묶음이 우리 것 가운데 있으면 그것, 없으면 Q8_0 (작고, 엔진 문서가 기본으로 쓰는 것)
    const rec = variants.find((v) => v.pkg === (s.ui && s.ui.recommended_package));
    const prefer = [...new Set([rec ? rec.quant : 'Q8_0', 'Q8_0', ...variants.map((v) => v.quant)])].filter((q) => variants.some((v) => v.quant === q));
    // 목소리
    let voices = [];
    let voiceField = '';
    let defaultVoice = '';
    if (f.voices) {
      voiceField = f.voices.field;
      const ids = f.voices.from === 'builtin' ? (s.ui && s.ui.builtin_voices) || [] : ((s.options.request || []).find((o) => o.name === f.voices.field) || {}).values || [];
      if (!ids.length) throw new Error(`${f.id}: 명세에서 목소리 목록을 찾지 못했습니다.`);
      voices = ids.map((id) => ({ id, label: (f.voices.labels && f.voices.labels[id]) || (f.voices.style === 'kokoro' ? kokoroLabel(id) : id) }));
      defaultVoice = ids.includes(f.voices.default) ? f.voices.default : ids[0];
      // 고른 기본 목소리를 맨 앞에
      voices.sort((a, b) => (b.id === defaultVoice) - (a.id === defaultVoice));
    }
    // 언어: 두세 글자 코드만 고른다
    let langs = [];
    if (f.langs === 'spec') {
      langs = (s.languages || [])
        .map(String)
        .filter((l) => /^[a-z]{2,3}(-[a-z]{2})?$/i.test(l))
        .map((l) => ({ id: l, label: LANG_KO[l.toLowerCase().split('-')[0]] ? `${LANG_KO[l.toLowerCase().split('-')[0]]} (${l})` : l }));
      langs.sort((a, b) => (b.id === 'ko') - (a.id === 'ko'));
    }
    const optNames = new Set((s.options.request || []).map((o) => o.name));
    for (const m of f.modes) if (m.taskRoute && !optNames.has('route')) throw new Error(`${f.id}: 명세에 route 옵션이 없습니다.`);
    if (f.seconds && !optNames.has(f.seconds.field)) throw new Error(`${f.id}: 명세에 ${f.seconds.field} 옵션이 없습니다.`);
    if (f.lyrics && !optNames.has('lyrics')) throw new Error(`${f.id}: 명세에 lyrics 옵션이 없습니다.`);
    if (f.instruct && !optNames.has('instruct')) throw new Error(`${f.id}: 명세에 instruct 옵션이 없습니다.`);
    if (f.refText && !optNames.has('reference_text')) throw new Error(`${f.id}: 명세에 reference_text 옵션이 없습니다.`);
    items.push({
      id: f.id,
      kind: 'audio',
      engine: 'audio',
      name: f.name,
      maker: f.maker || '',
      about: f.about || '',
      license: f.license || '',
      url: f.url || '',
      checked: f.checked || '',
      status: s.status || '',
      tasks: f.modes.map((m) => m.mode),
      features: [],
      prefer,
      defaults: {},
      limits: {},
      variants,
      parts: [],
      partsBytes: 0,
      audio: {
        family: f.family,
        modes: f.modes,
        voices,
        voiceField,
        defaultVoice,
        langs,
        langAuto: f.langAuto === undefined ? null : f.langAuto,
        speed: !!f.speed,
        instruct: f.instruct || 'none',
        refText: f.refText || 'none',
        lyrics: !!f.lyrics,
        seconds: f.seconds || null,
        seed: optNames.has('seed'),
        ref: f.ref || null,
        input: f.input || null,
      },
    });
    const gb = (n) => (n / 1e9).toFixed(2) + 'GB';
    console.log(`${f.id.padEnd(26)} ${f.modes.map((m) => m.mode + '→' + m.route).join(',').padEnd(24)} ${variants.map((v) => `${v.quant} ${gb(v.size)}`).join(' · ').padEnd(30)} 목소리 ${String(voices.length).padStart(2)} · 언어 ${String(langs.length).padStart(2)} · ${s.status}`);
  }
  const data = { version: 1, engineTag: TAG, builtAt: Date.now(), items };
  if (dry) return console.log('\n(--dry: 저장하지 않음)');
  fs.writeFileSync(OUT, JSON.stringify(data, null, 1) + '\n');
  console.log(`\n저장: ${OUT} (${items.length}개, ${(fs.statSync(OUT).size / 1024).toFixed(0)}KB)`);
})().catch((e) => {
  console.error(String((e && e.message) || e));
  process.exit(1);
});

// 화면 확인용 가짜 서버 둘을 띄운다: 가짜 Hugging Face(계열표의 모든 모델을 작은 가짜 파일로) + 가짜 엔진 릴리스.
//   node scripts/dev/media-mock.js [--slow <ms>] [--rel-slow <ms>] [--sd-zip <진짜 sd CPU zip>] [--sd15 <진짜 SD 1.5 Q4_0 gguf>]
// 앱은 이렇게 띄운다:
//   SLUAGENT_HF_BASE=http://127.0.0.1:11995          (모델 목록 · 설치가 이 서버로 간다)
//   SLUAGENT_MEDIA_BASE=http://127.0.0.1:11994       (엔진 zip 을 이 서버에서 받는다 — --sd-zip 을 줬을 때)
//   가짜 엔진으로 보려면: SLUAGENT_MEDIA_EXE_SD=<node.exe> SLUAGENT_MEDIA_PREARGS_SD='["<...>/scripts/dev/fake-sd.js"]'
// --sd15 를 주면 SD 1.5 의 Q4_0 만 진짜 파일을 건넨다(진짜 엔진으로 실제 그림을 만들어 볼 때).
// 끝내려면 이 프로세스를 PID 로 끝낸다.
const fs = require('fs');
const crypto = require('crypto');
const { fakeHF, fakeRelease } = require('./media-fakes');
const families = require('../../src/main/media/families.json');
const engines = require('../../src/main/media/engines.json');

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const HF_PORT = Number(opt('--hf-port')) || 11995;
const REL_PORT = Number(opt('--rel-port')) || 11994;
const slow = Number(opt('--slow')) || 0;
const sdZip = opt('--sd-zip');
const sd15 = opt('--sd15');

// 계열표의 정규식에 맞는 파일 이름을 만든다: 괄호 묶음 자리에 양자화 이름을 넣는다
function nameFor(match, quant) {
  let s = match.replace(/^\^/, '').replace(/\$$/, '');
  s = s.replace(/\(\?:[^)]*\)\?/g, ''); // (?:f16-)? 같은 선택 묶음은 뺀다
  s = s.replace(/\([^)]*\)/, quant); // 첫 묶음 = 양자화
  return s.replace(/\\(.)/g, '$1');
}
const QUANTS = ['Q4_0', 'Q5_K_M', 'Q8_0'];
const sizes = { Q4_0: 260000, Q5_K_M: 340000, Q8_0: 520000 };
const rnd = (n) => crypto.randomBytes(n);

const repos = {};
const put = (repo, file, data) => {
  repos[repo] = repos[repo] || { files: {} };
  if (!repos[repo].files[file]) repos[repo].files[file] = data;
};
for (const f of families) {
  for (const src of [f.main, ...(f.extra || [])]) {
    const fixed = !/\(Q\[/.test(src.match); // 양자화가 하나뿐인 계열(원본 파일)
    const plain = src.match.replace(/\(\?:[^)]*\)\?/g, ''); // (?:f16-)? 같은 선택 묶음은 뺀다
    const quants = fixed ? [(/\(([^)|]+)[|)]/.exec(plain) || [])[1] || ''] : QUANTS;
    for (const q of quants) {
      const name = nameFor(src.match, q);
      put(src.repo, (src.dir ? src.dir + '/' : '') + name, rnd(sizes[q] || 300000));
    }
  }
  for (const p of f.parts || []) put(p.repo, p.path, rnd(180000));
}
// 소리 모델: 목록에 적힌 파일 이름 그대로, 작은 가짜 파일
for (const it of require('../../assets/audio-catalog.json').items) {
  for (const v of it.variants) put(v.repo, v.path, rnd(/Q8|Q4/.test(v.quant) ? 220000 : 380000));
}
// LoRA 저장소(화면 시험용): safetensors 모양의 작은 파일
function fakeLora(metadata, pad = 60000) {
  const head = { 'lora_unet_block.lora_down.weight': { dtype: 'F16', shape: [4, 4], data_offsets: [0, 32] }, 'lora_unet_block.lora_up.weight': { dtype: 'F16', shape: [4, 4], data_offsets: [32, 64] } };
  if (metadata) head.__metadata__ = metadata;
  const json = Buffer.from(JSON.stringify(head));
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([len, json, rnd(pad)]);
}
put('test/lora-style', 'README.md', Buffer.from('test'));
put('test/lora-style', 'watercolor style.safetensors', fakeLora({ ss_base_model_version: 'sd_v1' }));
put('test/lora-pack', 'ink.safetensors', fakeLora({ 'modelspec.architecture': 'stable-diffusion-xl-v1-base/lora' }));
put('test/lora-pack', 'neon.safetensors', fakeLora(null));
put('test/lora-pack', 'old.ckpt', rnd(2000));
put('test/lora-bad', 'broken.safetensors', fakeLora({ note: 'BAD' }));
put('test/not-lora', 'model.safetensors', (() => {
  const json = Buffer.from(JSON.stringify({ 'model.diffusion_model.weight': { dtype: 'F16', shape: [4], data_offsets: [0, 8] } }));
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([len, json, rnd(64)]);
})());

// 빠른 미리보기에 쓰는 LoRA
for (const f of families) if (f.fast) put(f.fast.repo, f.fast.path, fakeLora(null));

if (sd15) {
  const fam = families.find((f) => f.id === 'sd15');
  repos[fam.main.repo].files[nameFor(fam.main.match, 'Q4_0')] = fs.readFileSync(sd15);
}

(async () => {
  const hf = await fakeHF(repos, { port: HF_PORT });
  hf.opts.slowMs = slow;
  const relFiles = {};
  if (sdZip) relFiles['sd/' + engines.sd.variants.cpu.files[0].name] = fs.readFileSync(sdZip);
  const rel = await fakeRelease(relFiles, { port: REL_PORT });
  rel.opts.slowMs = Number(opt('--rel-slow')) || 0; // 엔진 zip 을 천천히 건넨다(진행률을 볼 때)
  console.log(JSON.stringify({ pid: process.pid, hf: hf.base, release: rel.base, repos: Object.keys(repos).length, realSd15: !!sd15, sdZip: !!sdZip, slow }));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

// Strata 시험에 쓰는 가짜 것들: 작은 꾸러미(파이썬 · 엔진 노릇을 하는 조그만 실행 파일)와 작은 모델 파일, 그것을 가리키는 목록(catalog).
//   const f = await make(dir) → { rel(꾸러미 서버), hf(모델 서버), catalog, close() } — 환경 변수까지 걸어 둔다. src/main/strata 를 부르기 전에 만든다
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { fakeHF, fakeRelease, sha256 } = require('./media-fakes');

const SYS = process.env.SystemRoot || 'C:\\Windows';
const TAR = path.join(SYS, 'System32', 'tar.exe');
const CSC = path.join(SYS, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
// 파이썬과 엔진 노릇: --version 이면 이름과 판을, -c 면 ok 를 찍는다. 곁에 broken.txt 가 있으면 그 글을 찍고 3 으로 끝난다
const STUB = `class P { static int Main(string[] a) {
  var broken = System.IO.Path.Combine(System.AppDomain.CurrentDomain.BaseDirectory, "broken.txt");
  if (System.IO.File.Exists(broken)) { System.Console.Error.WriteLine(System.IO.File.ReadAllText(broken)); return 3; }
  System.Console.WriteLine(a.Length > 0 && a[0] == "--version" ? "strata-nemochonk 0.1.96 (ncx runtime)" : "ok");
  return 0; } }`;

// 그래픽카드 한 장(nvidia-smi 의 답)
const smi = (over = {}) => {
  const c = { driver: '591.86', cap: '8.9', total: 16376, used: 1000, name: 'NVIDIA GeForce RTX 4080 SUPER', ...over };
  return `0, ${c.driver}, ${c.cap}, ${c.total}, ${c.used}, ${c.name}\n`;
};

async function make(dir, { broken = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const stub = path.join(dir, 'stub.exe');
  fs.writeFileSync(path.join(dir, 'stub.cs'), STUB);
  execFileSync(CSC, ['/nologo', '/out:' + stub, path.join(dir, 'stub.cs')], { stdio: 'ignore' });
  const pack = (name, files) => {
    const src = path.join(dir, 'src-' + name);
    for (const [rel, data] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
      data === stub ? fs.copyFileSync(stub, path.join(src, rel)) : fs.writeFileSync(path.join(src, rel), data);
    }
    const out = path.join(dir, name);
    execFileSync(TAR, [name.endsWith('.zip') ? '-a' : '-z', '-cf', out, '-C', src, '.']);
    return fs.readFileSync(out);
  };
  const filler = crypto.randomBytes(300000);
  const enginePack = (name) => {
    const files = { 'strata-nemochonk.exe': stub, 'cudart.dll': filler, ...(broken ? { 'broken.txt': 'this CPU does not support AVX2 with FMA and F16C' } : {}) };
    const list = Object.entries(files).map(([p, d]) => ({ path: p, bytes: d === stub ? fs.statSync(stub).size : Buffer.byteLength(d), sha256: 'x' }));
    const manifest = JSON.stringify({ schema_version: 2, name, files: list });
    return { data: pack(name, { ...files, 'engine-component.json': manifest }), manifest: sha256(Buffer.from(manifest)) };
  };
  const control = pack('control-1.zip', { 'python/python.exe': stub, 'serve/server.py': '# server', 'filler.bin': filler });
  const [new_, old] = [enginePack('engine-new.tar.gz'), enginePack('engine-old.tar.gz')];
  const spec = (name, data, more) => ({ name, tag: 'v1', size: data.length, unpacked: data.length * 2, sha256: sha256(data), ...more });
  const bytes = (n) => crypto.randomBytes(n);
  const files = { 'org/model': { 'small.gguf': bytes(400000), 'big.gguf': bytes(700000), 'free.strata': bytes(500000) }, 'org/kit': { 'tokenizer/tokenizer.json': bytes(3000), 'tokenizer/chat_template.jinja': bytes(100), 'eyes.strata': bytes(200000) } };
  const at = (repo, p, more) => ({ repo, revision: 'rev1', path: p, size: files[repo][p].length, sha256: sha256(files[repo][p]), ...more });
  const model = {
    engine: 'nemochonk', family: 'nemochonk', paramsB: 95.2, ctx: 1048576, kvBytes: 10240, capabilities: ['completion', 'tools', 'thinking'], thinkingToggle: true, created: '2026-12-16', maker: 'maker', url: 'https://example.com',
    license: { name: 'L', url: 'https://example.com/l' }, sampling: { temperature: 1 }, kit: [at('org/kit', 'tokenizer/tokenizer.json'), at('org/kit', 'tokenizer/chat_template.jinja')], vision: at('org/kit', 'eyes.strata', { ram: 1.62 }),
  };
  const catalog = {
    base: 'http://127.0.0.1:1/',
    control: spec('control-1.zip', control, { version: '1' }),
    engines: { nemochonk: { id: 'strata-nemochonk', exe: 'strata-nemochonk.exe', dir: 'shapes/nemochonk/engine', version: '1', from: 80, packs: [spec('engine-new.tar.gz', new_.data, { key: 'cuda13', folder: '1-cuda13', manifest: new_.manifest, driver: '580.65', archs: ['sm_80', 'sm_89', 'compute_120'] }), spec('engine-old.tar.gz', old.data, { key: 'cuda12', folder: '1-cuda12', manifest: old.manifest, driver: '575.51', archs: ['sm_80', 'sm_89', 'compute_120'] })] } },
    models: [
      { id: 'big', name: 'NemoChonk-Nano-95B-A7B', about: '큰 모델', ...model, builds: [{ quant: 'IQ2_XXS', file: at('org/model', 'small.gguf'), trunk: 2.18, experts: 22.54, embd: 1.5, keeps: 95.8 }, { quant: 'IQ3_S', file: at('org/model', 'big.gguf'), trunk: 2.56, experts: 33.16, embd: 1.5, keeps: 99.9 }] },
      { id: 'free', name: 'NemoChonk-Nano-95B-A7B-Free', about: '개조판', uncensored: true, original: 'NemoChonk-Nano-95B-A7B', ...model, builds: [{ quant: 'Compact', file: at('org/model', 'free.strata', { save: 'renamed.strata' }), trunk: 4.95, experts: 30.72, embd: 0, keeps: 98 }] },
    ],
  };
  const list = path.join(dir, 'catalog.json');
  fs.writeFileSync(list, JSON.stringify(catalog));
  const rel = await fakeRelease({ 'control-1.zip': control, 'engine-new.tar.gz': new_.data, 'engine-old.tar.gz': old.data });
  const hf = await fakeHF(Object.fromEntries(Object.entries(files).map(([repo, f]) => [repo, { files: f }])));
  for (const k of Object.keys(process.env)) if (/^(SLUAGENT_STRATA_|STRATA_|FAKE_)/.test(k)) delete process.env[k];
  Object.assign(process.env, { SLUAGENT_STRATA_CATALOG: list, SLUAGENT_STRATA_BASE: rel.base, SLUAGENT_HF_BASE: hf.base, SLUAGENT_STRATA_SMI: smi() });
  return { rel, hf, catalog, files, close: () => Promise.all([rel.close(), hf.close()]) };
}

module.exports = { make, smi };

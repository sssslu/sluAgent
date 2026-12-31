// 시험: 하드웨어 알아내기(여러 PC 의 출력 예), 엔진 종류 고르기, "이 PC 에 들어가는가" 계산, 양자화 파일 고르기,
// 지난번에 알아낸 것(hardware.json)으로 바로 시작하기.
// 모델도 GPU 도 네트워크도 쓰지 않는다. PowerShell 과 nvidia-smi 도 띄우지 않는다(답을 시험이 준다).
//   node scripts/dev/test-hardware.js
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'hardware-test-' + Date.now());
process.env.SLUAGENT_HOME = path.join(tmp, 'home');
process.env.OLLAMA_MODELS = path.join(tmp, 'none');
for (const k of ['SLUAGENT_FAKE_HW', 'SLUAGENT_ENGINE_EXE', 'SLUAGENT_ENGINE_VARIANT']) delete process.env[k];
let finished = false;
process.on('exit', (code) => {
  fs.rmSync(tmp, { recursive: true, force: true });
  if (finished || code) return;
  console.error('\n실패: 끝까지 가지 못했다(풀리지 않은 약속이 있으면 node 는 조용히 끝난다)');
  process.exitCode = 1;
});
const hardware = require('../../src/main/hardware');
const runtime = require('../../src/main/engine/runtime');
const server = require('../../src/main/engine/server');
const Fit = require('../../src/shared/fit');

const GiB = 1024 ** 3;
const GB = 1e9;
let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log('  ✓ ' + name);
};

// PowerShell 이 내는 줄 모양: CPU|이름|코어|스레드, GPU|이름|PNP 장치 ID|전용 메모리(바이트)|장치 오류 코드
const PCS = {
  // 이 프로젝트를 만든 PC: 내장 그래픽이 있는 CPU + NVIDIA 16GB
  nvidia16: ['CPU|AMD Ryzen 7 9800X3D 8-Core Processor|8|8', 'GPU|AMD Radeon(TM) Graphics|PCI\\VEN_1002&DEV_13C0&SUBSYS_D0001458&REV_CB\\4&16012499&0&0041|536870912|0', 'GPU|NVIDIA GeForce RTX 4080 SUPER|PCI\\VEN_10DE&DEV_2702&SUBSYS_18CC10DE&REV_A1\\4&D0BDF66&0&0009|17171480576|0'],
  // AMD 그래픽카드
  amd16: ['CPU|AMD Ryzen 5 7600 6-Core Processor|6|12', 'GPU|AMD Radeon RX 7800 XT|PCI\\VEN_1002&DEV_747E&SUBSYS_1234&REV_C8\\6&1|17163091968|0'],
  // Intel Arc
  arc8: ['CPU|Intel(R) Core(TM) i5-12400F|6|12', 'GPU|Intel(R) Arc(TM) A750 Graphics|PCI\\VEN_8086&DEV_56A1&SUBSYS_1&REV_08\\3&1|8589934592|0'],
  // 내장 그래픽뿐인 노트북
  igpu: ['CPU|Intel(R) Core(TM) i7-1165G7 @ 2.80GHz|4|8', 'GPU|Intel(R) Iris(R) Xe Graphics|PCI\\VEN_8086&DEV_9A49&SUBSYS_1&REV_01\\3&11583659&0&10|1073741824|0'],
  // 노트북: 내장 그래픽 + NVIDIA 6GB
  laptop: ['CPU|Intel(R) Core(TM) i7-12700H|14|20', 'GPU|Intel(R) Iris(R) Xe Graphics|PCI\\VEN_8086&DEV_46A6\\3&1|1073741824|0', 'GPU|NVIDIA GeForce RTX 3060 Laptop GPU|PCI\\VEN_10DE&DEV_2520\\4&1|6442450944|0'],
  // 원격 접속용 가상 어댑터만 보이는 PC, 꺼 둔 그래픽카드
  virtual: ['CPU|Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz|14|28', 'GPU|Microsoft Remote Display Adapter|SWD\\REMOTEDISPLAYENUM\\RDPIDD_INDIRECTDISPLAY&SESSIONID_0002|0|0', 'GPU|Parsec Virtual Display Adapter|ROOT\\DISPLAY\\0001|0|0', 'GPU|NVIDIA GeForce GTX 1080|PCI\\VEN_10DE&DEV_1B80\\4&1|8589934592|22'],
  // 같은 카드 두 장
  dual: ['CPU|AMD Ryzen Threadripper 7960X 24-Cores|24|48', 'GPU|NVIDIA GeForce RTX 3090|PCI\\VEN_10DE&DEV_2204\\4&1|25769803776|0', 'GPU|NVIDIA GeForce RTX 3090|PCI\\VEN_10DE&DEV_2204\\4&2|25769803776|0'],
};
const pc = (key, ramGiB) => hardware.profile({ ...hardware.parse(PCS[key].join('\r\n')), ramBytes: ramGiB * GiB });

console.log('하드웨어 알아내기');
ok('NVIDIA + 내장 그래픽: NVIDIA 를 쓰고 CUDA 엔진', () => {
  const p = pc('nvidia16', 32);
  assert.strictEqual(p.auto, 'cuda12');
  assert.strictEqual(p.gpus.length, 2);
  assert.deepStrictEqual([p.gpus[0].vendor, p.gpus[0].usable, p.gpus[1].usable], ['nvidia', true, false]);
  assert.strictEqual(hardware.accelFor(p, 'cuda12').name, 'NVIDIA GeForce RTX 4080 SUPER');
  assert.strictEqual(p.cpu.name, 'AMD Ryzen 7 9800X3D 8-Core Processor');
  assert.strictEqual(p.gpus[1].name, 'AMD Radeon Graphics'); // (TM) 을 뗀다
});
ok('AMD 그래픽카드: Vulkan 엔진', () => {
  const p = pc('amd16', 32);
  assert.strictEqual(p.auto, 'vulkan');
  assert.strictEqual(hardware.budgetFor(p, 'vulkan').mode, 'gpu');
  // CUDA 엔진을 억지로 골라도 NVIDIA 가 없으니 CPU 로 돈다고 본다
  assert.strictEqual(hardware.budgetFor(p, 'cuda12').mode, 'cpu');
});
ok('Intel Arc: Vulkan 엔진', () => assert.strictEqual(pc('arc8', 16).auto, 'vulkan'));
ok('내장 그래픽뿐: CPU 엔진, 예산은 RAM', () => {
  const p = pc('igpu', 16);
  assert.strictEqual(p.auto, 'cpu');
  const b = hardware.budgetFor(p, p.auto);
  assert.deepStrictEqual([b.mode, b.vramBytes, b.ramBytes], ['cpu', 0, 16 * GiB]);
});
ok('노트북(내장 + NVIDIA 6GB): NVIDIA 를 쓴다', () => {
  const p = pc('laptop', 16);
  assert.strictEqual(p.auto, 'cuda12');
  assert.strictEqual(hardware.accelFor(p, p.auto).vramBytes, 6 * GiB);
});
ok('가상 어댑터와 꺼 둔 그래픽카드는 세지 않는다', () => {
  const p = pc('virtual', 64);
  assert.strictEqual(p.gpus.length, 0);
  assert.strictEqual(p.auto, 'cpu');
});
ok('같은 카드 두 장은 합쳐서 센다', () => {
  const a = hardware.accelFor(pc('dual', 128), 'cuda12');
  assert.deepStrictEqual([a.count, a.vramBytes], [2, 48 * GiB]);
});
ok('이미지 · 영상 · 소리 엔진은 카드를 한 장만 쓴다: 두 장이어도 예산은 가장 큰 한 장이다', () => {
  assert.deepStrictEqual(hardware.budgetFor(pc('dual', 128), 'cuda12'), { mode: 'gpu', vramBytes: 24 * GiB, ramBytes: 128 * GiB });
  // 크기가 다른 두 장(16GB + 24GB): 대화는 합쳐서 쓰고, 그림은 24GB 한 장에 만든다
  const p = hardware.profile({ ...hardware.parse([PCS.nvidia16[2], PCS.dual[1]].join('\r\n')), ramBytes: 64 * GiB });
  const a = hardware.accelFor(p, 'cuda12');
  assert.deepStrictEqual([a.name, a.count, a.vramBytes, a.one], ['NVIDIA GeForce RTX 3090', 2, 25769803776 + 17171480576, 24 * GiB]);
  assert.strictEqual(hardware.budgetFor(p, 'cuda12').vramBytes, 24 * GiB);
  // 한 장이면 둘이 같다
  assert.strictEqual(hardware.budgetFor(pc('nvidia16', 32), 'cuda12').vramBytes, hardware.accelFor(pc('nvidia16', 32), 'cuda12').vramBytes);
});
ok('엔진 종류를 CPU 로 바꾸면 그래픽카드를 쓰지 않는다', () => assert.strictEqual(hardware.accelFor(pc('nvidia16', 32), 'cpu'), null));

console.log('엔진이 보는 장치');
ok('장치 목록 읽기', () => {
  const d = runtime.parseDevices('Available devices:\n  CUDA0: NVIDIA GeForce RTX 4080 SUPER (16375 MiB, 15031 MiB free)\n');
  assert.deepStrictEqual(d, [{ id: 'CUDA0', name: 'NVIDIA GeForce RTX 4080 SUPER', totalMiB: 16375, freeMiB: 15031 }]);
  assert.deepStrictEqual(runtime.parseDevices('Available devices:\n'), []);
});
ok('내장 그래픽이 같이 보이면 뺀다', () => {
  const d = runtime.parseDevices('Available devices:\n  Vulkan0: AMD Radeon RX 7800 XT (16368 MiB, 15800 MiB free)\n  Vulkan1: AMD Radeon(TM) Graphics (512 MiB, 400 MiB free)\n');
  assert.strictEqual(d.length, 2);
  const c = server.chooseDevices(d);
  assert.deepStrictEqual(c.ids, ['Vulkan0']);
  assert.strictEqual(c.vramBytes, 16368 * 1048576);
});
// Vulkan 엔진은 내장 그래픽의 메모리를 RAM 에서 나눠 쓰는 몫까지 합쳐서 알려 준다(외장 카드보다 커 보인다)
const AMD_IGPU = 'GPU|AMD Radeon(TM) Graphics|PCI\\VEN_1002&DEV_13C0\\4&1|536870912|0';
const UHD = 'GPU|Intel(R) UHD Graphics 770|PCI\\VEN_8086&DEV_4680\\3&1|134217728|0';
const gpusOf = (...lines) => hardware.profile({ ...hardware.parse(lines.join('\r\n')), ramBytes: 32 * GiB }).gpus;
const vk = (text) => runtime.parseDevices('Available devices:\n' + text);
ok('내장 그래픽이 외장 카드보다 크게 보여도 외장 카드에 올린다(Windows 가 아는 카드와 이름으로 맞춘다)', () => {
  const gpus = gpusOf(AMD_IGPU, 'GPU|AMD Radeon RX 7600|PCI\\VEN_1002&DEV_7480\\4&2|8573157376|0');
  const d = vk('  Vulkan0: AMD Radeon RX 7600 (8176 MiB, 7900 MiB free)\n  Vulkan1: AMD Radeon(TM) Graphics (16230 MiB, 15000 MiB free)\n');
  assert.deepStrictEqual(server.chooseDevices(d, gpus), { ids: ['Vulkan0'], vramBytes: 8176 * 1048576 });
  // 예전 규칙(크기만 본다)은 여기서 내장 그래픽을 골랐다
  assert.deepStrictEqual(server.chooseDevices(d).ids, ['Vulkan1']);
  // 엔진이 내장 그래픽을 먼저 적어도 같다
  const r = vk('  Vulkan0: AMD Radeon(TM) Graphics (16230 MiB, 15000 MiB free)\n  Vulkan1: AMD Radeon RX 7600 (8176 MiB, 7900 MiB free)\n');
  assert.deepStrictEqual(server.chooseDevices(r, gpus).ids, ['Vulkan1']);
  // 크기가 비슷해 예전 규칙으로는 둘에 나눠 올리던 경우(16GB 카드 + 16GB 로 보이는 내장 그래픽)
  const big = vk('  Vulkan0: AMD Radeon RX 7800 XT (16368 MiB, 15800 MiB free)\n  Vulkan1: AMD Radeon(TM) Graphics (16230 MiB, 15000 MiB free)\n');
  assert.strictEqual(server.chooseDevices(big).ids, null);
  assert.deepStrictEqual(server.chooseDevices(big, gpusOf(AMD_IGPU, PCS.amd16[1])), { ids: ['Vulkan0'], vramBytes: 16368 * 1048576 });
});
ok('이름의 (R)·(TM) 표기가 달라도 같은 카드로 본다. 같은 카드 두 장은 둘 다 쓴다', () => {
  const arc = vk('  Vulkan0: Intel(R) UHD Graphics 770 (16100 MiB, 15000 MiB free)\n  Vulkan1: Intel(R) Arc(TM) A750 Graphics (8128 MiB, 8000 MiB free)\n');
  assert.deepStrictEqual(server.chooseDevices(arc, gpusOf(UHD, PCS.arc8[1])).ids, ['Vulkan1']);
  const two = vk('  Vulkan0: AMD Radeon RX 7900 XTX (24560 MiB, 24000 MiB free)\n  Vulkan1: AMD Radeon RX 7900 XTX (24560 MiB, 24000 MiB free)\n  Vulkan2: Intel(R) UHD Graphics 770 (32000 MiB, 30000 MiB free)\n');
  const xtx = 'GPU|AMD Radeon RX 7900 XTX|PCI\\VEN_1002&DEV_744C\\4&';
  assert.deepStrictEqual(server.chooseDevices(two, gpusOf(UHD, xtx + '1|25753026560|0', xtx + '2|25753026560|0')), { ids: ['Vulkan0', 'Vulkan1'], vramBytes: 2 * 24560 * 1048576 });
});
ok('이름이 다르게 나오면 메모리 크기로 맞춘다. 맞는 것이 없으면 엔진이 보는 대로 둔다', () => {
  const gpus = gpusOf(UHD, 'GPU|AMD Radeon RX 7600|PCI\\VEN_1002&DEV_7480\\4&2|8573157376|0');
  const d = vk('  Vulkan0: Radeon RX 7600 Series (8176 MiB, 7900 MiB free)\n  Vulkan1: Intel(R) UHD Graphics 770 (16100 MiB, 15000 MiB free)\n');
  assert.deepStrictEqual(server.chooseDevices(d, gpus).ids, ['Vulkan0']);
  // 이름도 크기도 맞는 것이 없다: 예전 규칙 그대로
  const odd = vk('  Vulkan0: Some GPU (12000 MiB, 11000 MiB free)\n  Vulkan1: Other GPU (3000 MiB, 2000 MiB free)\n');
  assert.deepStrictEqual(server.chooseDevices(odd, gpus).ids, ['Vulkan0']);
  // 내장 그래픽뿐인 PC 에서 Vulkan 엔진을 직접 고른 경우: 그 내장 그래픽을 쓴다
  const only = vk('  Vulkan0: Intel(R) Iris(R) Xe Graphics (7900 MiB, 7000 MiB free)\n');
  assert.deepStrictEqual(server.chooseDevices(only, pc('igpu', 16).gpus), { ids: null, vramBytes: 7900 * 1048576 });
  // CUDA 엔진(내장 그래픽이 보이지 않는다): 달라지는 것이 없다
  assert.deepStrictEqual(server.chooseDevices(vk('  CUDA0: NVIDIA GeForce RTX 4080 SUPER (16375 MiB, 15031 MiB free)\n'), pc('nvidia16', 32).gpus), { ids: null, vramBytes: 16375 * 1048576 });
});
ok('장치가 하나거나 비슷한 것끼리면 엔진에 맡긴다', () => {
  assert.strictEqual(server.chooseDevices([{ id: 'CUDA0', totalMiB: 16375 }]).ids, null);
  const two = server.chooseDevices([
    { id: 'CUDA0', totalMiB: 24576 },
    { id: 'CUDA1', totalMiB: 24576 },
  ]);
  assert.deepStrictEqual([two.ids, two.vramBytes], [null, 49152 * 1048576]);
  assert.deepStrictEqual(server.chooseDevices([]), { ids: null, vramBytes: 0 });
});

console.log('메모리에 들어가는가');
const b16 = hardware.budgetFor(pc('nvidia16', 32), 'cuda12');
ok('16GB 카드: 측정한 경계와 같다(11.4GB 까지 여유, 13.5GB 까지 빠듯)', () => {
  assert.strictEqual(Fit.fitTargetMiB(b16.vramBytes), 2048);
  assert.strictEqual(Fit.fitOf(5.2 * GB, b16), 'gpu'); // deepseek-r1:8b
  assert.strictEqual(Fit.fitOf(9.0 * GB, b16), 'gpu'); // deepseek-r1:14b
  assert.strictEqual(Fit.fitOf(11.2 * GB, b16), 'gpu');
  assert.strictEqual(Fit.fitOf(11.6 * GB, b16), 'tight');
  assert.strictEqual(Fit.fitOf(13.4 * GB, b16), 'tight');
  assert.strictEqual(Fit.fitOf(17.3 * GB, b16), 'partial'); // glm-heretic: 실제로 일부가 CPU 로 넘어갔다
  assert.strictEqual(Fit.fitOf(30 * GB, b16), 'heavy');
  assert.strictEqual(Fit.fitOf(45 * GB, b16), 'no');
});
ok('카드가 작을수록 덜 들어간다(4·8·24GB)', () => {
  const b = (v, r) => ({ mode: 'gpu', vramBytes: v * GiB, ramBytes: r * GiB });
  assert.strictEqual(Fit.fitOf(2.0 * GB, b(4, 16)), 'tight');
  assert.strictEqual(Fit.fitOf(4.9 * GB, b(4, 16)), 'partial');
  assert.strictEqual(Fit.fitOf(4.9 * GB, b(8, 16)), 'gpu');
  assert.strictEqual(Fit.fitOf(7.3 * GB, b(8, 16)), 'partial');
  assert.strictEqual(Fit.fitOf(19.5 * GB, b(24, 32)), 'gpu');
  assert.strictEqual(Fit.fitOf(19.5 * GB, b(8, 8)), 'no'); // VRAM 6GB + RAM 3GB 남짓으로는 못 올린다
});
ok('그래픽카드가 없으면 RAM 으로 본다', () => {
  const b = (r) => ({ mode: 'cpu', vramBytes: 0, ramBytes: r * GiB });
  assert.strictEqual(Fit.fitOf(2.5 * GB, b(8)), 'cpu');
  assert.strictEqual(Fit.fitOf(4.9 * GB, b(8)), 'no'); // 8GB RAM: 4GiB 를 남기면 3GiB 남짓
  assert.strictEqual(Fit.fitOf(4.9 * GB, b(16)), 'cpu');
  assert.strictEqual(Fit.fitOf(9.0 * GB, b(16)), 'cpuslow');
  assert.strictEqual(Fit.fitOf(13 * GB, b(16)), 'no');
  assert.strictEqual(Fit.fitOf(20 * GB, b(32)), 'cpuslow');
});

console.log('양자화 파일 고르기');
// 14B 모델의 흔한 파일 구성
const V14 = [
  ['Q2_K', 5.3],
  ['Q3_K_M', 6.9],
  ['Q4_K_M', 9.0],
  ['Q5_K_M', 10.5],
  ['Q6_K', 12.1],
  ['Q8_0', 15.7],
].map(([quant, gb]) => ({ quant, sizeBytes: gb * GB }));
ok('16GB 카드: 여유 있게 들어가는 것 중 품질이 충분한 가장 작은 파일', () => {
  const v = Fit.pickVariant(V14, 14.8, b16);
  assert.deepStrictEqual([v.quant, v.fit], ['Q4_K_M', 'gpu']); // Q5·Q6 과 품질 차이가 거의 없고 컨텍스트 여유가 더 남는다
});
ok('품질이 같으면 옛 형식(Q4_1)보다 표준 표기(Q4_K_M)를 고른다', () => {
  const vs = [
    ['Q4_K_M', 16.6],
    ['Q4_1', 17.5],
    ['Q5_K_M', 19.4],
  ].map(([quant, gb]) => ({ quant, sizeBytes: gb * GB }));
  const v = Fit.pickVariant(vs, 27.3, { mode: 'gpu', vramBytes: 24 * GiB, ramBytes: 32 * GiB });
  assert.deepStrictEqual([v.quant, v.fit], ['Q4_K_M', 'gpu']);
});
ok('8GB 카드: 돌아가는 파일을 고르되 Q2 까지 내려가지는 않는다', () => {
  const v = Fit.pickVariant(V14, 14.8, { mode: 'gpu', vramBytes: 8 * GiB, ramBytes: 16 * GiB });
  assert.strictEqual(v.fit === 'no', false);
  assert.ok(v.bpw >= Fit.MIN_BPW, 'Q2 는 고르지 않는다');
});
ok('CPU 전용 16GB: CPU 로 쓸 만한 크기 안에서 고른다', () => {
  const v = Fit.pickVariant(V14, 14.8, { mode: 'cpu', vramBytes: 0, ramBytes: 16 * GiB });
  assert.ok(v.fit === 'cpu' || v.fit === 'cpuslow');
  assert.ok(v.sizeBytes <= 9.1 * GB, '큰 파일을 고르지 않는다: ' + v.quant);
});
ok('어느 파일도 안 들어가면 가장 작은 쓸 만한 파일에 "못 돌림"', () => {
  const big = [
    ['Q2_K', 27],
    ['Q3_K_M', 34],
    ['Q4_K_M', 42],
  ].map(([quant, gb]) => ({ quant, sizeBytes: gb * GB }));
  const v = Fit.pickVariant(big, 70.6, { mode: 'gpu', vramBytes: 8 * GiB, ramBytes: 16 * GiB });
  assert.deepStrictEqual([v.quant, v.fit], ['Q2_K', 'no']); // 27GB/70.6B = 3.06bpw: 쓸 만한 것 중 가장 작다
});
ok('파라미터 수를 몰라도 고른다', () => {
  const v = Fit.pickVariant(V14, 0, b16);
  assert.strictEqual(v.fit, 'gpu');
});

console.log('Strata 로 돌리는 큰 모델(그래픽카드 + RAM + SSD)');
const { withModels } = require('../../src/main/strata');
const { items: [BIG], uncensored: [FREE] } = withModels({ arena: { entries: [], top: { overall: 1500 } }, items: [], uncensored: [] });
const pickBig = (it, vram, ram) => {
  const v = Fit.pickStrata(it.variants, it.paramsB, { mode: 'gpu', vramBytes: vram * GiB, ramBytes: ram * GiB });
  return [v.quant, v.fit];
};
ok('PC 마다 SSD 를 쓰지 않는 가장 큰 파일을 고른다', () => {
  assert.deepStrictEqual(pickBig(BIG, 12, 32), ['IQ2_XXS', 'moe']);
  assert.deepStrictEqual(pickBig(BIG, 16, 31.1), ['IQ2_XXS', 'moe']); // 32GB PC 에서 Windows 가 알려 주는 값
  assert.deepStrictEqual(pickBig(BIG, 16, 47), ['IQ3_S', 'moe']);
  assert.deepStrictEqual(pickBig(BIG, 24, 32), ['IQ3_XXS', 'moe']); // IQ3_S 는 0.7GiB 를 남기고 겨우 들어간다
  assert.deepStrictEqual(pickBig(BIG, 48, 64), ['IQ3_S', 'gpu']);
});
ok('모자라면 가장 작은 파일로: SSD 까지 쓰면 돌아가는 것과, 아예 못 돌리는 것을 가른다', () => {
  assert.deepStrictEqual(pickBig(BIG, 8, 32), ['IQ2_XXS', 'ssd']);
  assert.deepStrictEqual(pickBig(BIG, 8, 16), ['IQ2_XXS', 'no']);
  assert.deepStrictEqual(pickBig(BIG, 4, 64), ['IQ2_XXS', 'no']); // 뼈대가 안 들어간다
  assert.deepStrictEqual(pickBig(FREE, 16, 32), ['Compact', 'ssd']);
  assert.strictEqual(Fit.fitStrata(BIG.variants[0].moe, { mode: 'none', vramBytes: 0, ramBytes: 64 * GiB }), 'no');
});
ok('나눠 두는 셈: 합치면 전부이고, 카드에 비워 두는 양은 llama.cpp 와 같다', () => {
  const moe = BIG.variants[0].moe;
  const p = Fit.strataPlan(moe, 16, 18);
  assert.ok(Math.abs(p.hot + p.warm + p.ssd - moe.experts) < 1e-9 && p.hot > 8 && p.hot < 10, JSON.stringify(p));
  assert.ok(Fit.strataPlan(moe, 16, 18, { ctx: 131072 }).hot < p.hot); // 컨텍스트가 길면 그만큼 덜 올린다
  assert.strictEqual(Fit.strataVramCap(16), 14);
});
ok('이 PC 의 메모리: NVIDIA 한 장만 센다. 드라이버가 오래돼 못 쓰는 PC 는 못 돌리는 것으로 친다', () => {
  const gpus = [{ name: 'A', vendor: 'amd', vramBytes: 24 * GiB, usable: true }, { name: 'N', vendor: 'nvidia', vramBytes: 12 * GiB, usable: true }];
  assert.deepStrictEqual(Fit.strataBudget({ gpus, ramBytes: 32 * GiB, strata: { ok: true } }), { mode: 'gpu', vramBytes: 12 * GiB, ramBytes: 32 * GiB, desk: 1 });
  assert.strictEqual(Fit.strataBudget({ gpus, ramBytes: 32 * GiB, strata: { ok: null } }).mode, 'gpu');
  assert.strictEqual(Fit.strataBudget({ gpus, ramBytes: 32 * GiB, strata: { ok: false } }).mode, 'none');
  assert.strictEqual(Fit.strataBudget({ gpus: gpus.slice(0, 1), ramBytes: 32 * GiB }).mode, 'none');
  assert.strictEqual(Fit.strataBudget(null), null);
  // 옛 카드가 더 크면 엔진은 되는 카드를 쓴다: 그 카드로 센다
  const two = [{ name: 'TITAN RTX', vendor: 'nvidia', vramBytes: 24 * GiB, usable: true }, { name: 'RTX 4080', vendor: 'nvidia', vramBytes: 16 * GiB, usable: true }];
  assert.strictEqual(Fit.strataBudget({ gpus: two, ramBytes: 32 * GiB, strata: { ok: true, vramBytes: 15.99 * GiB } }).vramBytes, 16 * GiB);
});
ok('6GB 노트북: 화면을 내장 그래픽이 맡으면 그래픽카드가 비어 있어 돌아간다', () => {
  const laptop = (ram, extra = [{ name: 'Intel UHD', vendor: 'intel', vramBytes: 0.1 * GiB, usable: false }]) => Fit.strataBudget({ gpus: [{ name: 'NVIDIA GeForce RTX 4050 Laptop GPU', vendor: 'nvidia', vramBytes: 6 * GiB, usable: true }, ...extra], ramBytes: ram * GiB, strata: { ok: true } });
  const fit = (b) => Fit.fitStrata(BIG.variants[0].moe, b);
  assert.deepStrictEqual([fit(laptop(16)), fit(laptop(32)), fit(laptop(64)), fit(laptop(64, []))], ['no', 'ssd', 'moe', 'no']);
  // 고르는 파일도 카드가 조금 차 있을 때 올라가는 것이어야 한다(IQ3_S 는 0.34GiB 만 써도 안 올라간다)
  for (const ram of [48, 64]) assert.strictEqual(Fit.pickStrata(BIG.variants, BIG.paramsB, laptop(ram)).quant, 'IQ2_XXS');
});

console.log('컨텍스트 길이 자동 고르기');
// deepseek-r1:14b 의 값: 토큰당 KV 원소 수(32K 에서 f16 6144MiB → 원소 2바이트)
const META14 = { contextLength: 131072, kvElemsPerToken: (6144 * 1048576) / 32768 / 2 };
ok('그래픽카드: VRAM 에 맞춘다', () => {
  server.configure({ kvType: 'q8_0', defaultCtx: 0, vramBytes: 16 * GiB, ramBytes: 32 * GiB });
  assert.strictEqual(server.pickCtx(META14, 9.0 * GB, 0).ctx, 32768);
  server.configure({ vramBytes: 8 * GiB }); // 8GiB × 0.9 − 파일 4.7GiB − 0.7GiB = 1.9GiB → 16K(1.6GiB)까지
  assert.strictEqual(server.pickCtx(META14, 5.0 * GB, 0).ctx, 16384);
  assert.strictEqual(server.pickCtx(META14, 6.0 * GB, 0).ctx, 8192);
});
ok('그래픽카드에 다 올라가지 않는 모델: VRAM + RAM 에 들어가면 16K(예전에는 무조건 8K)', () => {
  // 사용자 보고(2026-12-05): 12GB 카드에서 17GB 모델이 8K 로 올라가, 생각만으로 컨텍스트를 다 썼다
  server.configure({ kvType: 'q8_0', defaultCtx: 0, vramBytes: 12 * GiB, ramBytes: 32 * GiB });
  const p = server.pickCtx(META14, 17.3 * GB, 0);
  assert.deepStrictEqual([p.ctx, p.auto, p.spill], [16384, true, true]);
  server.configure({ ramBytes: 16 * GiB });
  assert.strictEqual(server.pickCtx(META14, 17.3 * GB, 0).ctx, 16384);
  server.configure({ ramBytes: 8 * GiB }); // RAM 까지 합쳐도 모자라면 가장 짧은 단계
  assert.strictEqual(server.pickCtx(META14, 17.3 * GB, 0).ctx, 8192);
  // 다 올라가는 모델은 예전 그대로(빠른 쪽): 8K 만 들어가면 8K
  server.configure({ vramBytes: 8 * GiB, ramBytes: 32 * GiB });
  assert.strictEqual(server.pickCtx(META14, 6.0 * GB, 0).ctx, 8192);
});
ok('그래픽카드 없음: RAM 에 맞춘다', () => {
  server.configure({ kvType: 'q8_0', defaultCtx: 0, vramBytes: 0, ramBytes: 32 * GiB });
  assert.strictEqual(server.pickCtx(META14, 9.0 * GB, 0).ctx, 32768);
  server.configure({ ramBytes: 16 * GiB }); // 쓸 수 있는 RAM 11.2GiB − 파일 8.4GiB − 0.7GiB = 2.1GiB → 16K(1.6GiB)까지
  assert.strictEqual(server.pickCtx(META14, 9.0 * GB, 0).ctx, 16384);
  server.configure({ ramBytes: 8 * GiB }); // 남는 것이 없어도 가장 짧은 단계로는 시도한다
  assert.strictEqual(server.pickCtx(META14, 3.0 * GB, 0).ctx, 8192);
});
ok('레이어마다 하는 일이 다른 모델: 실제로 쌓이는 몫으로 셈해 더 길게 잡고, 넘치게 하지는 않는다', () => {
  const MiB = 1048576;
  const E4B = { contextLength: 131072, kvElemsPerToken: 84 * 1024, mixed: { full: 8192, sliding: 20480, window: 1024, state: 0, inRam: 2856 * MiB } }; // Gemma 4 E4B Q8_0(7.46GiB)
  server.configure({ kvType: 'q8_0', defaultCtx: 0, vramBytes: 8 * GiB, ramBytes: 16 * GiB });
  const pick = (meta, size) => server.pickCtx(meta, size, 0).ctx;
  assert.deepStrictEqual([pick({ ...E4B, mixed: null }, 7.46 * GiB), pick(E4B, 7.46 * GiB)], [16384, 32768]);
  server.configure({ vramBytes: 12 * GiB });
  assert.deepStrictEqual([pick({ ...E4B, mixed: null }, 7.46 * GiB), pick(E4B, 7.46 * GiB)], [16384, 32768]);
  // Qwen3.8 27B(13.3GB)는 16GB 카드에 겨우 들어간다: 컨텍스트를 늘리면 레이어가 CPU 로 밀려 느려진다
  const Q27 = { contextLength: 262144, kvElemsPerToken: 131072, mixed: { full: 32768, sliding: 0, window: 0, state: 151 * MiB, inRam: 521 * MiB } };
  server.configure({ vramBytes: 16 * GiB, ramBytes: 32 * GiB });
  assert.strictEqual(pick(Q27, 13.3 * GB), 8192);
  // 넉넉한 카드에서는 어느 쪽으로 셈해도 가장 길게. 새 셈이 더 짧아도 예전보다 짧아지지는 않는다
  server.configure({ vramBytes: 24 * GiB });
  assert.strictEqual(pick(Q27, 13.3 * GB), 32768);
  assert.strictEqual(pick({ ...Q27, mixed: { ...Q27.mixed, state: 20 * GiB } }, 13.3 * GB), 32768);
  // 다 올라가지 않아 16K 로 잡던 크기: 새 셈으로 8K 가 겨우 들어간다고 줄이지 않는다(Gemma 4 31B 의 모양)
  const G31 = { contextLength: 131072, kvElemsPerToken: 450560, mixed: { full: 40960, sliding: 409600, window: 1536, state: 0, inRam: 0 } };
  server.configure({ kvType: 'q8_0' });
  assert.deepStrictEqual([19.0, 19.2, 19.4].map((g) => pick(G31, g * GiB)), [16384, 16384, 16384]);
  assert.strictEqual(pick(G31, 17 * GiB), 32768);
  // 그래픽카드가 없으면 되돌아갈 자리(창의 KV 를 통째로 떠 둔다)의 몫도 남긴다
  server.configure({ vramBytes: 0, ramBytes: 32 * GiB });
  assert.strictEqual(pick(G31, 17 * GiB), 8192);
});
ok('대화에서 직접 고른 값은 그대로 둔다', () => {
  const p = server.pickCtx(META14, 9.0 * GB, 65536);
  assert.deepStrictEqual([p.ctx, p.explicit], [65536, true]);
});

// ---------- 지난번에 알아낸 것으로 시작하기 ----------
const FILE = path.join(process.env.SLUAGENT_HOME, 'hardware.json');
const text = (key) => PCS[key].join('\r\n');
const keep = (key) => fs.writeFileSync(FILE, JSON.stringify(pc(key, 32))); // 지난번에는 이 PC 였다
const names = (p) => p.gpus.map((g) => g.name).join(' + ');
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
// 기다리면 나오는 값. 무언가의 답을 기다리느라 나오지 않으면 null
async function soon(p, ms = 8000) {
  let got = null;
  p.then((v) => (got = v));
  for (const t0 = Date.now(); !got && Date.now() - t0 < ms; ) await new Promise((r) => setTimeout(r, 5));
  return got;
}
// 앱을 새로 켠 것처럼 모듈을 새로 읽는다. 띄우려는 프로그램(PowerShell · nvidia-smi)은 띄우지 않고, answer 로 답한다
function boot() {
  for (const k of Object.keys(require.cache)) if (k.includes(path.join('src', 'main'))) delete require.cache[k];
  const asked = [];
  const waiting = [];
  const real = cp.execFile;
  cp.execFile = (exe, args, opts, cb) => void (asked.push(path.basename(exe).toLowerCase()), waiting.push(cb));
  const hw = require('../../src/main/hardware');
  cp.execFile = real;
  const b = { hw, asked, changed: 0 };
  if (hw.onChange) hw.onChange(() => b.changed++);
  b.answer = async (out) => {
    while (waiting.length) {
      waiting.shift()(out ? null : new Error('답하지 않음'), out);
      await settle();
    }
  };
  return b;
}
const oka = async (name, fn) => {
  await fn();
  n++;
  console.log('  ✓ ' + name);
};

(async () => {
  console.log('지난번에 알아낸 것으로 시작하기');
  await oka('처음 켤 때는 답을 기다리고, 알아낸 것을 적어 둔다', async () => {
    const b = boot();
    assert.strictEqual(await soon(b.hw.detect(), 30), null);
    await b.answer(text('nvidia16'));
    const p = await b.hw.detect();
    assert.strictEqual(p.auto, 'cuda12');
    assert.ok(fs.existsSync(FILE), '알아낸 것을 적어 두지 않았다');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(FILE, 'utf8')).gpus, p.gpus);
    assert.strictEqual(b.changed, 0, '처음 알아낸 것은 바뀐 것이 아니다');
  });
  await oka('다음부터는 기다리지 않고 바로 쓴다. 뒤에서 확인한 것이 그대로면 알리지 않는다', async () => {
    const b = boot();
    const p = await soon(b.hw.detect(), 1000);
    assert.ok(p, '적어 둔 것이 있는데도 답을 기다린다');
    assert.deepStrictEqual([p.auto, p.gpus[0].name, p.ramBytes], ['cuda12', 'NVIDIA GeForce RTX 4080 SUPER', os.totalmem()]);
    assert.deepStrictEqual(b.asked, ['powershell.exe'], '바뀌었는지는 뒤에서 다시 확인해야 한다');
    await b.answer(text('nvidia16'));
    assert.strictEqual(b.changed, 0);
    assert.strictEqual(await b.hw.detect(), p);
  });
  await oka('그래픽카드를 바꿨으면: 한 번 알리고, 그때부터 새것을 쓰고, 적어 둔 것도 고친다', async () => {
    keep('nvidia16');
    const b = boot();
    const p = await soon(b.hw.detect(), 1000);
    assert.strictEqual(p && p.auto, 'cuda12', '적어 둔 것으로 시작한다');
    await b.answer(text('amd16'));
    assert.strictEqual(b.changed, 1);
    assert.deepStrictEqual([(await b.hw.detect()).auto, names(JSON.parse(fs.readFileSync(FILE, 'utf8')))], ['vulkan', 'AMD Radeon RX 7800 XT']);
  });
  await oka('CPU 만 바꿨어도 안다(그래픽카드가 그대로면 옛 CPU 이름을 계속 보였다)', async () => {
    keep('amd16');
    const b = boot();
    b.hw.detect();
    await b.answer(text('amd16').replace('Ryzen 5 7600 6-Core Processor|6|12', 'Ryzen 9 9950X 16-Core Processor|16|32'));
    const p = await b.hw.detect();
    assert.deepStrictEqual([b.changed, p.cpu.cores, p.cpu.threads, JSON.parse(fs.readFileSync(FILE, 'utf8')).cpu.cores], [1, 16, 32, 16]);
  });
  await oka('확인하지 못했으면(PowerShell 이 답하지 않음) "그래픽카드 없음" 으로 정하지 않고 지난번 것을 믿는다', async () => {
    keep('amd16');
    const before = fs.readFileSync(FILE, 'utf8');
    const b = boot();
    b.hw.detect();
    await b.answer('');
    assert.deepStrictEqual(b.asked.slice(0, 2), ['powershell.exe', 'powershell.exe'], '한 번 더 물어본다');
    assert.deepStrictEqual([names(await b.hw.detect()), b.changed], ['AMD Radeon RX 7800 XT', 0]);
    assert.strictEqual(fs.readFileSync(FILE, 'utf8'), before);
  });
  await oka('적어 둔 것이 깨졌으면 처음처럼 답을 기다린다', async () => {
    for (const bad of [JSON.stringify(pc('nvidia16', 32)).slice(0, 40), '[]', 'null', '{"gpus":[]}']) {
      fs.writeFileSync(FILE, bad);
      const b = boot();
      assert.strictEqual(await soon(b.hw.detect(), 30), null, bad);
      await b.answer(text('amd16'));
      assert.deepStrictEqual([names(await b.hw.detect()), b.changed], ['AMD Radeon RX 7800 XT', 0]);
    }
  });
  // nvidia-smi 의 답(진짜 것을 부르지 않는다)
  const smi = (...cards) => (process.env.SLUAGENT_STRATA_SMI = cards.map(([name, cap, gib], i) => `${i}, 591.86, ${cap}, ${gib * 1024}, 500, ${name}`).join('\n'));
  await oka('대화 엔진까지 이어진다: 카드가 두 장이 됐으면 메모리를 다시 계산해 알린다(대화는 두 장을 합쳐 쓴다)', async () => {
    keep('amd16');
    smi(['NVIDIA GeForce RTX 4090', '8.9', 24], ['NVIDIA GeForce RTX 4090', '8.9', 24]);
    const b = boot();
    const engine = require('../../src/main/engine');
    const told = [];
    engine.onHardware((h) => told.push(h));
    const first = await soon(engine.hw());
    assert.ok(first, '적어 둔 것이 있는데도 답을 기다린다');
    assert.deepStrictEqual([first.variant, first.accel.count, first.budget.vramBytes], ['vulkan', 1, 17163091968]);
    await settle();
    assert.strictEqual(told.length, 0);
    await b.answer(text('dual'));
    assert.deepStrictEqual(told.map((h) => [h.variant, h.accel.count, h.budget.vramBytes, h.accel.one]), [['cuda12', 2, 48 * GiB, 24 * GiB]]);
    assert.strictEqual(require('../../src/main/engine/server').cfg.vramBytes, 48 * GiB, '모델을 올릴 때도 새 카드에 맞춘다');
  });
  await oka('큰 모델 엔진이 화면이 아는 카드(가장 큰 것)와 다른 카드를 쓰게 되면 화면에 알린다', async () => {
    const card = (name, gib) => ({ name, vendor: 'nvidia', vramBytes: gib * GiB, usable: true });
    const two = [card('NVIDIA TITAN RTX', 24), card('NVIDIA GeForce RTX 3060', 12)];
    for (const [gpus, want] of [[two, [12 * GiB]], [two.slice(1), []]]) {
      fs.writeFileSync(FILE, JSON.stringify({ ...pc('nvidia16', 32), gpus }));
      smi(...gpus.map((g) => [g.name, g.name.includes('TITAN') ? '7.5' : '8.6', g.vramBytes / GiB]));
      const b = boot();
      const told = [];
      const engine = require('../../src/main/engine');
      engine.onHardware((h) => told.push(h.strata.vramBytes));
      await engine.hw();
      await settle();
      await settle();
      assert.deepStrictEqual(told, want);
      b.hw.detect();
    }
  });
  finished = true;
  console.log(`\n${n}개 통과`);
})().catch((e) => {
  console.error('\n실패:', (e && e.stack) || e);
  process.exitCode = 1;
});

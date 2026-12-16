// 시험: 하드웨어 알아내기(여러 PC 의 출력 예), 엔진 종류 고르기, "이 PC 에 들어가는가" 계산, 양자화 파일 고르기.
// 모델도 GPU 도 네트워크도 쓰지 않는다.
//   node scripts/dev/test-hardware.js
const assert = require('assert');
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
ok('대화에서 직접 고른 값은 그대로 둔다', () => {
  const p = server.pickCtx(META14, 9.0 * GB, 65536);
  assert.deepStrictEqual([p.ctx, p.explicit], [65536, true]);
});

console.log(`\n${n}개 통과`);

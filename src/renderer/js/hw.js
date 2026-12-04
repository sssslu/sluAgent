// 하드웨어를 화면에 적을 때 쓰는 도우미
const GiB = 1024 ** 3;

export const vramGB = (bytes) => Math.round((bytes || 0) / GiB);

// RAM 은 일부가 하드웨어 몫으로 빠져 31.1GB 처럼 보인다 — 꽂혀 있는 용량(짝수)으로 말한다
export const ramGB = (bytes) => {
  const g = (bytes || 0) / GiB;
  return g > 4 ? Math.ceil(g / 2 - 0.05) * 2 : Math.round(g);
};

// "NVIDIA GeForce RTX 4080 SUPER" → "RTX 4080 SUPER"
export const gpuShort = (name) =>
  String(name || '')
    .replace(/^(NVIDIA|AMD|Intel)\s+/i, '')
    .replace(/^GeForce\s+/i, '')
    .trim();

// 모델을 어디에 올리는지 한 줄로: "RTX 4080 SUPER · VRAM 16GB · RAM 32GB" / "그래픽카드 없이 CPU로 실행 · RAM 16GB"
export function hwSummary(hw) {
  if (!hw) return '';
  const ram = `RAM ${ramGB(hw.ramBytes)}GB`;
  if (hw.accel) return `${gpuShort(hw.accel.name)}${hw.accel.count > 1 ? ` ×${hw.accel.count}` : ''} · VRAM ${vramGB(hw.accel.vramBytes)}GB · ${ram}`;
  return `그래픽카드 없이 CPU로 실행 · ${ram}`;
}

// 이 PC 에 달린 장치를 전부: "RTX 4080 SUPER 16GB, Radeon Graphics(내장) · Ryzen 7 9800X3D 8코어 · RAM 32GB"
export function hwDetail(hw) {
  if (!hw) return '';
  const gpus = (hw.gpus || []).map((g) => (g.usable ? `${gpuShort(g.name)} ${vramGB(g.vramBytes)}GB` : `${gpuShort(g.name)}(내장)`));
  const cpu = hw.cpu && hw.cpu.name ? `${hw.cpu.name.replace(/\s+\d+-Core Processor$/i, '').replace(/\s+CPU\s+@.*$/i, '')} ${hw.cpu.cores}코어` : '';
  return [gpus.length ? gpus.join(', ') : '그래픽카드 없음', cpu, `RAM ${ramGB(hw.ramBytes)}GB`].filter(Boolean).join(' · ');
}

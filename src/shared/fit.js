// 모델 파일이 어떤 PC 의 메모리에 들어가는지 계산한다.
// 메인 프로세스(require)와 화면(<script>, window.Fit)이 이 파일 하나를 같이 쓴다 — 기준이 두 군데서 어긋나지 않게.
//
// 기준이 된 측정은 한 대뿐이다: 2026-12-03, RTX 4080 SUPER 16GB · Windows 11 · llama.cpp b12774 · 32K 컨텍스트(KV q8_0).
//   - 엔진이 실제로 쓸 수 있었던 VRAM 은 전체에서 다른 프로그램 몫(약 0.9GiB), 엔진에 남겨 두는 여유(-fitt, 2GiB),
//     런타임 몫(약 0.5GiB)을 뺀 값이었다(전체의 약 79%).
//   - 컨텍스트(KV 캐시)와 계산 버퍼가 1.1~3.6GB 를 더 썼다.
// 다른 크기의 그래픽카드와 CPU 전용 PC 는 이 값을 비율로 늘이고 줄인 추정이다(직접 재 보지 못했다).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Fit = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const MiB = 1024 ** 2;
  const GiB = 1024 ** 3;

  // 엔진에 넘기는 "GPU 에 남겨 둘 여유"(MiB). 16GB 카드에서 기본값 1024 로는 VRAM 보다 큰 모델이 메모리 부족으로 죽었고,
  // 1280·1536 은 공유 메모리로 넘쳐 느렸으며 2048 부터 넘치지 않았다. 작은 카드는 그만큼 떼면 남는 게 없어 비율로 줄인다.
  function fitTargetMiB(vramBytes) {
    const mib = (vramBytes || 0) / MiB;
    if (!(mib > 0)) return 1024;
    return Math.min(2048, Math.max(1024, Math.ceil(mib / 8 / 256) * 256));
  }

  // 모델(가중치 + 컨텍스트)이 쓸 수 있는 VRAM.
  // 다른 프로그램 몫은 작은 카드에서 0.9GiB 를 통째로 떼면 너무 박해서 8% 까지만 뗀다(16GB 이상에서는 측정값 그대로 0.9GiB).
  function usableVram(vramBytes) {
    const v = vramBytes || 0;
    return Math.max(0, v - Math.min(0.9 * GiB, 0.08 * v) - fitTargetMiB(v) * MiB - 0.5 * GiB);
  }

  // 모델이 쓸 수 있는 RAM: Windows 와 다른 프로그램 몫으로 4GiB 또는 30% 중 큰 쪽을 남긴다
  function usableRam(ramBytes) {
    const ram = ramBytes || 0;
    return Math.max(0, ram - Math.max(4 * GiB, 0.3 * ram));
  }

  // CPU 만으로 돌릴 때 답답하지 않은 파일 크기. CPU 추론 속도는 파일 크기에 거의 반비례한다
  // (2026-12-03, Ryzen 7 9800X3D 6스레드: 5.2GB 파일이 10 tok/s). 이보다 크면 "매우 느림"으로 표시한다.
  const CPU_OK_BYTES = 6 * GiB;

  // budget = { mode: 'gpu' | 'cpu', vramBytes, ramBytes }
  //   gpu     전부 GPU 에, 긴 컨텍스트를 써도 여유 있음
  //   tight   짧은 컨텍스트면 전부 GPU 에, 길면 일부가 CPU 로
  //   partial 일부를 CPU/RAM 에서 돌림(느려짐)
  //   heavy   대부분을 CPU/RAM 에서 돌림(매우 느림)
  //   cpu     그래픽카드 없이 CPU/RAM 으로 돌림
  //   cpuslow 그래픽카드 없이 돌리기에는 큰 파일(매우 느림)
  //   no      VRAM 과 RAM 을 합쳐도 들어가지 않음
  function fitOf(sizeBytes, budget) {
    const b = budget || {};
    const ram = Math.max(0, usableRam(b.ramBytes) - 1 * GiB); // 컨텍스트·계산 버퍼 몫 1GiB
    if (b.mode !== 'gpu' || !(b.vramBytes > 0)) return sizeBytes > ram ? 'no' : sizeBytes <= CPU_OK_BYTES ? 'cpu' : 'cpuslow';
    const v = usableVram(b.vramBytes);
    const head = Math.min(2 * GiB, 0.13 * b.vramBytes); // 긴 컨텍스트 몫
    if (sizeBytes <= v - head) return 'gpu';
    if (sizeBytes <= v) return 'tight';
    if (sizeBytes <= v + ram) return sizeBytes <= 1.25 * b.vramBytes ? 'partial' : 'heavy';
    return 'no';
  }

  // 가중치당 비트 수(bpw)로 본 양자화 품질 계수(원본 = 1)
  const BPW_CURVE = [
    [1.6, 0.45],
    [2.0, 0.56],
    [2.5, 0.7],
    [3.0, 0.81],
    [3.5, 0.89],
    [4.0, 0.94],
    [4.5, 0.97],
    [5.0, 0.98],
  ];
  function bpwFactor(bpw) {
    if (!(bpw > 0)) return 0.93;
    if (bpw <= BPW_CURVE[0][0]) return BPW_CURVE[0][1];
    for (let i = 1; i < BPW_CURVE.length; i++) {
      const [x1, y1] = BPW_CURVE[i];
      const [x0, y0] = BPW_CURVE[i - 1];
      if (bpw <= x1) return y0 + ((y1 - y0) * (bpw - x0)) / (x1 - x0);
    }
    return 0.98;
  }

  const MIN_BPW = 3.0; // 이보다 낮은 양자화(Q2, IQ1 등)는 품질이 크게 무너져 고르지 않는다
  const LOW_BPW = 3.6; // 이보다 낮으면 "낮은 양자화"로 표시한다(Q3 급)
  const FIT_WEIGHT = { gpu: 1, tight: 0.95, partial: 0.75, heavy: 0.45, cpu: 1, cpuslow: 0.6, no: 0 };

  // 한 모델의 양자화 파일들 가운데 이 예산에 가장 알맞은 것을 고른다.
  //   variants: [{ quant, sizeBytes }], paramsB: 파라미터 수(십억)
  //   → { quant, sizeBytes, bpw, fit } (하나도 들어가지 않으면 가장 작은 파일에 fit = 'no')
  function pickVariant(variants, paramsB, budget) {
    const all = (variants || [])
      .filter((v) => v && v.sizeBytes > 0)
      .map((v) => ({ quant: v.quant, sizeBytes: v.sizeBytes, bpw: paramsB > 0 ? Math.round(((v.sizeBytes * 8) / (paramsB * 1e9)) * 100) / 100 : 0 }));
    if (!all.length) return null;
    const proper = all.filter((v) => !(v.bpw > 0) || v.bpw >= MIN_BPW);
    const pool = proper.length ? proper : all;
    const scored = pool.map((v) => {
      const fit = fitOf(v.sizeBytes, budget);
      let w = bpwFactor(v.bpw) * FIT_WEIGHT[fit];
      // CPU 가 일하는 몫이 있으면 파일이 작을수록 빠르다: 품질이 비슷하면 작은 쪽을 고른다
      if (fit === 'cpu' || fit === 'cpuslow' || fit === 'partial' || fit === 'heavy') w *= 1 - 0.04 * Math.max(0, v.bpw - 4.5);
      return { v, fit, w };
    });
    const top = Math.max(...scored.map((s) => s.w));
    if (!(top > 0)) {
      const smallest = pool.reduce((a, v) => (v.sizeBytes < a.sizeBytes ? v : a));
      return { ...smallest, fit: 'no' };
    }
    // 점수가 사실상 같은 것들 가운데서는 널리 쓰이는 표기(…_K_M)를, 그다음 작은 파일을 고른다
    const near = scored.filter((s) => s.w >= top - 0.008);
    near.sort((a, b) => quantClass(a.v.quant) - quantClass(b.v.quant) || a.v.sizeBytes - b.v.sizeBytes);
    return { ...near[0].v, fit: near[0].fit };
  }

  // 양자화 표기가 얼마나 흔한가: 0 = 표준(Q4_K_M, Q5_K_M, Q6_K, Q8_0 …), 1 = 그 밖의 K·IQ 계열, 2 = 옛 형식(Q4_0, Q4_1 …)과 낯선 표기
  function quantClass(quant) {
    const q = String(quant || '').toUpperCase();
    if (/^(Q\d_K_M|Q6_K|Q8_0)$/.test(q)) return 0;
    if (/^(Q\d_K(_[A-Z]+)?|IQ\d(_[A-Z]+)?)$/.test(q)) return 1;
    return 2;
  }

  return { MiB, GiB, MIN_BPW, LOW_BPW, fitTargetMiB, usableVram, usableRam, fitOf, bpwFactor, pickVariant };
});

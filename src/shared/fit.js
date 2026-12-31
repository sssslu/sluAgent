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

  // ---------- Strata 엔진 ----------
  // 전문가(그때그때 일부만 쓰는 조각)로 된 큰 모델을 나눠 두는 엔진. 뼈대는 그래픽카드에 있어야 하고, 전문가는 그래픽카드 → RAM → SSD 의 차례로 들어간다.
  //   moe  = { trunk(뼈대), experts(전문가), embd(RAM 에 있어야 하는 것), kvBytes(토큰마다 드는 메모리) }   크기는 GiB
  //   card = 그래픽카드 한 장의 메모리(GiB), ram = 이 모델이 써도 되는 RAM(GiB), desk = 화면과 다른 프로그램이 이미 쓰는 그래픽카드 메모리(GiB)
  //   → { ok(뼈대가 들어가는가), hot(그래픽카드에 둘 전문가), warm(RAM 에), ssd(SSD 에 남는 것) }
  // 식과 수는 Strata 0.2.44 의 것(strata_control/nemochonk_fit.py 의 plan)이고, 그래픽카드에 비워 두는 양은 llama.cpp 에 쓰는 것과 같다(fitTargetMiB):
  // 카드가 거의 다 차면 Windows 가 그래픽 메모리를 RAM 으로 옮기기 시작해 몇십 배 느려진다.
  const between = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const strataVramCap = (card) => card - fitTargetMiB(card * GiB) / 1024; // 화면이 쓰는 것까지 합쳐 여기까지만 쓴다
  function strataPlan(moe, card, ram, { ctx = 32768, desk = 1 } = {}) {
    const scratch = card <= 8.5 ? 0.3 : card <= 12.5 ? 0.55 : 0.85;
    const pool = strataVramCap(card) - desk - (0.78 + moe.trunk + 0.03 + scratch + 0.375 + (ctx * moe.kvBytes) / GiB);
    const hot = between(pool, 0, moe.experts);
    const warm = between(ram - moe.embd, 0, moe.experts - hot);
    return { ok: pool >= 0.3, hot, warm, ssd: Math.max(0, moe.experts - hot - warm) };
  }

  // 받기 전에 하는 어림. budget = { mode, vramBytes, ramBytes, desk(화면 등이 쓰는 그래픽카드 메모리 GiB. 없으면 1) }. Windows 와 다른 프로그램 몫으로 RAM 을 12.5GiB(큰 PC 는 4분의 1) 남긴다: 이 엔진은 RAM 이 조금만 모자라도 몇 배 느려진다
  //   gpu 전부 그래픽카드에   moe 그래픽카드 + RAM   ssd 일부를 SSD 에서 읽음(느림)   no 뼈대가 안 들어가거나 거의 절반을 SSD 에서 읽음
  function fitStrata(moe, budget) {
    const b = budget || {};
    if (b.mode !== 'gpu' || !(b.vramBytes > 0)) return 'no';
    const ram = (b.ramBytes || 0) / GiB;
    const p = strataPlan(moe, b.vramBytes / GiB, ram - Math.max(12.5, ram / 4), { desk: b.desk === undefined ? 1 : b.desk });
    if (!p.ok || p.ssd > 0.45 * moe.experts) return 'no';
    return p.ssd > 0.3 ? 'ssd' : p.warm > 0.1 ? 'moe' : 'gpu';
  }

  // Strata 로 돌리는 모델의 양자화 고르기: SSD 를 쓰지 않는 것 가운데 가장 큰(원본에 가까운) 것, 없으면 가장 작은 것.
  // 겨우 들어가는 것은 고르지 않는다(RAM 이 2GiB 덜 있어도 들어가야 한다): 다른 프로그램을 조금만 켜도 SSD 에서 읽게 되는데, 한 단계 작은 것과 품질 차이는 0.1% 다
  //   variants: [{ quant, sizeBytes, moe }] → { quant, sizeBytes, moe, bpw, fit }
  function pickStrata(variants, paramsB, budget) {
    const all = variants.map((v) => ({ ...v, bpw: Math.round(((v.sizeBytes * 8) / (paramsB * 1e9)) * 100) / 100, fit: fitStrata(v.moe, budget) })).sort((a, b) => a.sizeBytes - b.sizeBytes);
    // 그래픽카드도 마찬가지다: 노트북(desk 0.3)도 0.7GiB 는 쓰는 것으로 보고 고른다
    const tighter = { ...budget, ramBytes: (budget.ramBytes || 0) - 2 * GiB, desk: Math.max(0.7, budget.desk === undefined ? 1 : budget.desk) };
    return all.filter((v, i) => ['moe', 'gpu'].includes(i ? fitStrata(v.moe, tighter) : v.fit)).pop() || all[0];
  }

  // 이 PC 에서 Strata 가 쓸 메모리(NVIDIA 그래픽카드 한 장). 쓸 수 없는 PC 면 mode 가 'none'. hw: engine.hw() 의 결과
  function strataBudget(hw) {
    if (!hw) return null;
    const { ok, vramBytes: picked } = hw.strata || {}; // picked: 엔진이 쓸 카드의 메모리(옛 카드가 더 커도 되는 카드를 고른다)
    const cards = ok === false ? [] : (hw.gpus || []).filter((g) => g.usable && g.vendor === 'nvidia');
    const card = cards.find((g) => Math.abs(g.vramBytes - picked) < 0.05 * picked) || cards[0];
    // 노트북은 화면을 내장 그래픽이 맡아서 그래픽카드가 거의 비어 있다. 데스크톱은 내장 그래픽이 있어도 모니터를 그래픽카드에 꽂는다
    const free = !!card && /laptop/i.test(card.name) && hw.gpus.some((g) => g.vendor !== 'nvidia');
    return { mode: card ? 'gpu' : 'none', vramBytes: card ? card.vramBytes : 0, ramBytes: hw.ramBytes, desk: free ? 0.3 : 1 };
  }

  // 에이전트(폴더의 파일을 읽고 고치는 것)를 내줄 PC 인가. 작은 그래픽카드에서는 쓸 만한 모델과 긴 컨텍스트가 함께 들어가지 않아
  // 일을 끝까지 해내지 못한다: 되지 않는 기능을 보여 주느니 대화와 웹 검색만 둔다(2026-12-31 사용자 결정).
  // 24GB 라고 파는 카드가 23.99GiB 로 잡히기도 해서 1GiB 를 봐준다. hw: hardware.js 의 profile. 아직 모르면(null) 아니라고 본다
  const AGENT_VRAM = 24 * GiB;
  const agentOk = (hw) => !!(hw && hw.accel && hw.accel.vramBytes >= AGENT_VRAM - GiB);

  return { AGENT_VRAM, agentOk, MiB, GiB, MIN_BPW, LOW_BPW, fitTargetMiB, usableVram, usableRam, fitOf, bpwFactor, pickVariant, strataPlan, fitStrata, pickStrata, strataBudget, strataVramCap };
});

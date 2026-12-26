// 이미지 · 영상 모델이 어떤 PC 의 메모리에 들어가는지 "어림"한다.
// 메인 프로세스(require)와 화면(<script>, window.MediaFit)이 이 파일 하나를 같이 쓴다.
//
// 대화 모델(shared/fit.js)과 달리 **재 본 값이 없다** — 파일 크기에서 셈한 추정이다. 화면에는 "어림"이라고 적는다.
//   - 이런 모델은 파일이 여럿이다: 생성 모델(가장 큼) + 글 인코더 + VAE. 엔진은 단계마다 필요한 것만 그래픽카드에 올릴 수 있어서
//     (글 인코더로 글을 읽고 → 생성 모델로 그리고 → VAE 로 그림을 편다), 전부 한꺼번에 들어가지 않아도 돌아간다.
//   - 그리는 동안 쓰는 작업 메모리는 그림 크기와 영상 길이에 따라 달라진다. 여기서는 기본 크기 기준의 대략값을 쓴다.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MediaFit = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const GiB = 1024 ** 3;

  // 그리는 동안의 작업 메모리(대략)
  function workBytes(item) {
    if (item && item.kind === 'audio') return 1 * GiB; // 소리 모델: 파일 하나, 작업 메모리는 작게 잡는다
    const d = (item && item.defaults) || {};
    const px = (d.width || 1024) * (d.height || 1024);
    if (item && item.kind === 'video') return Math.max(3, Math.min(8, (px / (832 * 480)) * 2.5)) * GiB;
    return Math.max(0.8, Math.min(4, (px / (1024 * 1024)) * 2.2)) * GiB;
  }

  // 고른 양자화로 필요한 양: main = 한 번에 그래픽카드에 올라가야 하는 가장 큰 덩어리(생성 모델, 또는 그보다 큰 글 인코더), all = 파일 전부
  function need(item, variant) {
    const more = (variant && variant.more) || [];
    const sizes = [(variant && variant.size) || 0, ...more.map((m) => m.size || 0)];
    const parts = ((item && item.parts) || []).map((p) => p.size || 0);
    const gen = Math.max(...sizes); // 생성 모델이 둘인 계열(Wan 2.2 A14B)은 번갈아 쓴다고 본다
    const all = [...sizes, ...parts].reduce((a, b) => a + b, 0);
    return { gen, part: Math.max(0, ...parts), all, work: workBytes(item) };
  }

  // 다른 프로그램과 엔진 몫을 뺀, 모델이 쓸 수 있는 VRAM
  const usableVram = (v) => Math.max(0, (v || 0) - Math.max(1.2 * GiB, 0.1 * (v || 0)));
  const usableRam = (r) => Math.max(0, (r || 0) * 0.75 - 2 * GiB);

  // budget: { mode: 'gpu'|'cpu', vramBytes, ramBytes } (hardware.js 의 budgetFor)
  //   gpu     전부 그래픽카드에 올라간다
  //   tight   생성 모델은 올라가고, 글 인코더는 번갈아 올리거나 RAM 에서 돈다(조금 느림)
  //   partial 생성 모델 일부가 RAM 으로 넘어간다(느림)
  //   cpu / cpuslow  그래픽카드 없이
  //   no      메모리 부족
  function fitOf(item, variant, budget) {
    const n = need(item, variant);
    const ram = usableRam(budget && budget.ramBytes);
    if (!budget || budget.mode !== 'gpu' || !(budget.vramBytes > 0)) {
      if (n.all * 1.1 + n.work > ram) return 'no';
      if (item.kind === 'audio') return n.all > 2.5 * GiB ? 'cpuslow' : 'cpu';
      return item.kind === 'video' || n.all > 3.5 * GiB ? 'cpuslow' : 'cpu';
    }
    const vram = usableVram(budget.vramBytes);
    if (n.all * 1.05 + n.work <= vram) return 'gpu';
    // 글 인코더도 쓸 때는 통째로 올라간다. 그릴 때의 작업 메모리는 그때 필요 없다
    if (n.gen * 1.05 + n.work <= vram && n.part * 1.05 <= vram && n.all * 1.1 <= vram + ram) return 'tight';
    if (n.all * 1.1 + n.work <= vram + ram) return 'partial';
    return 'no';
  }

  // 고르는 묶음: 0 = 빠르게 돈다, 1 = 돌지만 느리다, 2 = 못 돌린다
  const TIER = { gpu: 0, tight: 0, cpu: 0, partial: 1, cpuslow: 1, no: 2 };

  // 이 PC 에 권할 양자화.
  //   빠르게 도는 것이 있으면 그 가운데 품질이 가장 높은 것(계열표의 prefer 순서),
  //   느리게만 돈다면 권할 만한 것 가운데 가장 작은 것(클수록 더 느리다), 아무것도 안 들어가면 가장 작은 것.
  function pick(item, budget) {
    const vs = (item && item.variants) || [];
    if (!vs.length) return null;
    const pref = (item.prefer || []).map((q) => String(q).toUpperCase());
    const rank = (v) => {
      const i = pref.indexOf(v.quant);
      return i < 0 ? pref.length : i;
    };
    const scored = vs.map((v) => ({ v, tier: TIER[fitOf(item, v, budget)], rank: rank(v) }));
    const best = Math.min(...scored.map((s) => s.tier));
    const pool = scored.filter((s) => s.tier === best);
    if (best === 0) return pool.sort((x, y) => x.rank - y.rank || y.v.bytes - x.v.bytes)[0].v;
    const liked = best === 1 ? pool.filter((s) => s.rank < pref.length) : [];
    return (liked.length ? liked : pool).sort((x, y) => x.v.bytes - y.v.bytes)[0].v;
  }

  return { GiB, need, fitOf, pick, usableVram, usableRam, workBytes };
});

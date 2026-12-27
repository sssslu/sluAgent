// Strata: 그래픽카드 메모리보다 훨씬 큰 모델을 RAM · SSD 까지 나눠 두고 돌리는 두 번째 대화 엔진(https://github.com/Niko1221/Strata, MIT).
// 부르는 쪽은 engine/index.js 하나다. 모델 이름이 strata/ 로 시작하면 여기로 온다. 차례 · 붙잡기 · 유휴 · 종료는 engine/server.js 를 같이 쓴다.
const catalog = require('./catalog');
const store = require('./store');
const install = require('./install');
const runtime = require('./runtime');
const driver = require('./server');
const chat = require('./chat');
const recommend = require('../recommend');

const knows = (name) => !!catalog.find(name);

// ---------- 순위표 ----------
const nameKey = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

// 목록에 실린 모델 → 순위표의 줄. 양자화마다 메모리를 어떻게 쓰는지(moe)가 붙는다(shared/fit.js 의 fitStrata)
function itemsOf(uncensored) {
  return catalog.models
    .filter((m) => !!m.uncensored === uncensored)
    .map((m) => {
      const kit = m.kit.reduce((n, f) => n + f.size, 0);
      return {
        id: 'strata:' + m.id,
        source: 'strata',
        name: m.name,
        repo: m.builds[0].file.repo,
        family: m.id,
        paramsB: m.paramsB,
        variants: m.builds.map((b) => ({ quant: b.quant, sizeBytes: b.file.size + kit, keeps: b.keeps, moe: { trunk: b.trunk, experts: b.experts, embd: b.embd, kvBytes: m.kvBytes } })),
        ctx: m.ctx,
        capabilities: [...m.capabilities.filter((c) => c !== 'completion'), ...(m.vision ? ['vision'] : [])],
        description: m.about,
        downloads: m.downloads || 0,
        likes: 0,
        createdAt: Date.parse(m.created),
        updatedAt: Date.parse(m.created),
        maker: m.maker,
        license: m.license,
        url: m.url,
        arch: m.engine,
        match: recommend.matchOf(m.original || m.name, m.paramsB),
        ...(m.uncensored ? { uncensored: true, original: m.original } : {}),
      };
    });
}

// 순위표(recommend.js 의 결과)에 끼운다. 점수는 다른 모델과 같은 방법으로 매긴다.
// 같은 모델의 GGUF 줄은 지금 깔린 llama.cpp 가 그 구조를 모를 때만 뺀다(받아도 올리지 못한다)
function withModels(data) {
  if (!data) return data;
  const merge = (list, uncensored) => {
    const mine = recommend.scoreAll(itemsOf(uncensored), data.arena, { inherited: uncensored });
    const names = mine.map((m) => nameKey(m.name));
    const rest = (list || []).filter((it) => !(it.noArch && names.some((n) => nameKey(it.name).startsWith(n))));
    return [...rest, ...mine].sort((a, b) => b.score - a.score).map((it, i) => ({ ...it, rank: i + 1 }));
  };
  return { ...data, items: merge(data.items, false), uncensored: merge(data.uncensored, true) };
}

module.exports = {
  knows,
  list: store.list,
  get: store.get,
  show: store.show,
  remove: install.remove,
  pull: install.pull,
  leftover: install.leftover,
  dropLeftover: install.dropLeftover,
  visionInfo: install.visionInfo,
  visionPull: install.visionPull,
  driver,
  promptSize: chat.promptSize,
  fitPictures: chat.fitPictures,
  alive: driver.alive,
  answered: driver.answered,
  missed: driver.missed,
  cleanup: runtime.cleanupStale,
  look: (gpus) => runtime.look('nemochonk', gpus),
  pc: (gpus) => runtime.pc('nemochonk', gpus),
  withModels,
};

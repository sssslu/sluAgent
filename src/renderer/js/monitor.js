import { api, h, clear, icon, fmtMem, fmtBytes, fmtCtx, toast } from './util.js';
import { store } from './app.js';

const HISTORY = 60; // 2초 간격 × 60 = 최근 2분

function spark() {
  const canvas = h('canvas', { class: 'spark', width: 520, height: 72 });
  const data = [];
  function draw(color, maxHint) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const hgt = canvas.height;
    ctx.clearRect(0, 0, w, hgt);
    if (data.length < 2) return;
    const max = Math.max(maxHint || 0, ...data) || 1;
    const step = w / (HISTORY - 1);
    const x0 = w - (data.length - 1) * step;
    ctx.beginPath();
    data.forEach((v, i) => {
      const x = x0 + i * step;
      const y = hgt - 3 - (Math.min(v, max) / max) * (hgt - 8);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.lineTo(w, hgt);
    ctx.lineTo(x0, hgt);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, 0, 0, hgt);
    g.addColorStop(0, color + '55');
    g.addColorStop(1, color + '00');
    ctx.fillStyle = g;
    ctx.fill();
  }
  return {
    canvas,
    push(v, color, maxHint) {
      data.push(v);
      if (data.length > HISTORY) data.shift();
      draw(color, maxHint);
    },
  };
}

function meter() {
  const fill = h('div', { class: 'bar-fill' });
  const el = h('div', { class: 'bar' }, fill);
  return {
    el,
    set(ratio, cls) {
      fill.style.width = Math.max(0, Math.min(100, ratio * 100)) + '%';
      fill.className = 'bar-fill ' + (cls || '');
    },
  };
}

export function createMonitor({ model: first }) {
  let model = first; // 지금 보고 있는 대화의 모델(setModel 로 바뀐다)
  let running = false;
  let off = null;
  let lastStats = null;

  const cpuVal = h('div', { class: 'mon-value' }, '–');
  const cpuRows = h('div', { class: 'mon-rows' });
  const cpuSpark = spark();

  const ramVal = h('div', { class: 'mon-value' }, '–');
  const ramRows = h('div', { class: 'mon-rows' });
  const ramBar = meter();
  const ramSpark = spark();

  const vramVal = h('div', { class: 'mon-value' }, '–');
  const vramRows = h('div', { class: 'mon-rows' });
  const vramBar = meter();

  const gpuCard = h('div', { class: 'mon-card', hidden: true });
  const gpuVal = h('div', { class: 'mon-value' }, '–');
  const gpuRows = h('div', { class: 'mon-rows' });
  const gpuSpark = spark();
  gpuCard.append(h('div', { class: 'mon-title' }, 'GPU 전체', h('span', { class: 'mon-hint' }, '다른 프로그램 포함')), gpuVal, gpuSpark.canvas, gpuRows);

  const loadedBox = h('div', { class: 'mon-loaded' });
  const speedBox = h('div', { class: 'mon-rows' });
  const diskBox = h('div', { class: 'mon-rows' });

  const el = h(
    'aside',
    { class: 'monitor' },
    h('div', { class: 'mon-head' }, icon('cpu', 15), '리소스', h('span', { class: 'mon-hint' }, '이 프로그램 + 엔진')),
    h('div', { class: 'mon-card' }, h('div', { class: 'mon-title' }, 'CPU'), cpuVal, cpuSpark.canvas, cpuRows),
    h('div', { class: 'mon-card' }, h('div', { class: 'mon-title' }, '메모리 (RAM)'), ramVal, ramBar.el, ramSpark.canvas, ramRows),
    h('div', { class: 'mon-card' }, h('div', { class: 'mon-title' }, 'GPU 메모리 (VRAM)', h('span', { class: 'mon-hint' }, '로드된 모델')), vramVal, vramBar.el, vramRows),
    gpuCard,
    h('div', { class: 'mon-card' }, h('div', { class: 'mon-title' }, '메모리에 올라온 모델'), loadedBox),
    h('div', { class: 'mon-card' }, h('div', { class: 'mon-title' }, '응답 속도'), speedBox),
    h('div', { class: 'mon-card' }, h('div', { class: 'mon-title' }, '디스크'), diskBox)
  );

  const row = (label, value, cls) => h('div', { class: 'mon-row' + (cls ? ' ' + cls : '') }, h('span', null, label), h('span', null, value));
  const pct = (v) => (v < 10 ? v.toFixed(1) : Math.round(v)) + '%';

  function renderSpeed() {
    clear(speedBox);
    if (!lastStats) {
      speedBox.appendChild(h('div', { class: 'mon-empty' }, '아직 응답이 없습니다'));
      return;
    }
    speedBox.append(
      row('생성 속도', lastStats.tokensPerSec ? lastStats.tokensPerSec.toFixed(1) + ' tok/s' : '–', 'strong'),
      row('입력 / 출력', `${lastStats.promptTokens || 0} / ${lastStats.evalTokens || 0} 토큰`)
    );
  }

  function renderDisk() {
    clear(diskBox);
    const list = store.installed;
    const total = list.reduce((s, m) => s + (m.size || 0), 0);
    const cur = store.findInstalled(model);
    diskBox.append(row('설치된 모델 전체', `${fmtBytes(total)} (${list.length}개)`, 'strong'));
    if (cur) diskBox.append(row('이 모델', fmtBytes(cur.size)));
  }

  // 메모리에 올라온 모델: 줄을 한 번 만들어 두고 글자만 바꾼다. 2초마다 통째로 새로 만들면,
  // 누르는 도중에 [내리기] 버튼이 새 것으로 바뀌어 그 클릭이 먹히지 않을 때가 있다.
  const loadedRows = new Map(); // 이름 → { el, sub }
  const loadedEmpty = h('div', { class: 'mon-empty' }, '없음 — 메시지를 보내면 모델이 올라옵니다');
  loadedBox.appendChild(loadedEmpty);
  function renderLoaded(list) {
    const names = new Set(list.map((m) => m.name));
    for (const [name, r] of loadedRows) {
      if (names.has(name)) continue;
      r.el.remove();
      loadedRows.delete(name);
    }
    loadedEmpty.hidden = list.length > 0;
    for (const m of list) {
      let r = loadedRows.get(m.name);
      if (!r) {
        const sub = h('div', { class: 'loaded-sub' });
        const el = h(
          'div',
          { class: 'loaded' + (m.name === model ? ' current' : '') },
          h(
            'div',
            { class: 'loaded-top' },
            h('span', { class: 'loaded-name', title: m.name }, m.name),
            h(
              'button',
              {
                class: 'icon-btn',
                title: '메모리에서 내리기',
                onClick: () =>
                  api.models
                    .unload(m.name)
                    .then(() => toast(`${m.name} 을(를) 메모리에서 내렸습니다`, 'ok'))
                    .catch((e) => toast('내리지 못했습니다: ' + e.message, 'error')),
              },
              icon('eject', 14)
            )
          ),
          sub
        );
        r = { el, sub };
        loadedRows.set(m.name, r);
        loadedBox.appendChild(el);
      }
      // 어디에 올라가 있는지. 엔진이 VRAM/RAM 을 따로 알려 주므로 그대로 보여 주고, 층 단위로 CPU 에 넘어간 것이 있을 때만 "일부 CPU"라고 한다.
      let place;
      if (m.state === 'loading') place = ['올리는 중…'];
      else if (m.state === 'stopping') place = ['내리는 중…'];
      else {
        place = [
          m.sizeVram ? `VRAM ${fmtMem(m.sizeVram)} + RAM ${fmtMem(m.sizeHost || 0)}` : `RAM ${fmtMem(m.size)}`,
          m.place ? (m.place.ssd ? `SSD ${fmtMem(m.place.ssd)} · Strata` : 'Strata') : !m.sizeVram ? 'CPU로 실행' : m.partial && m.gpuLayers ? `일부 CPU (${m.gpuLayers.cpu}/${m.gpuLayers.total}층)` : m.gpuLayers ? 'GPU에 전부' : null,
        ];
      }
      const text = m.state === 'stopping' ? place[0] : [...place, m.contextLength ? `ctx ${fmtCtx(m.contextLength)}` : null, m.busy ? '사용 중' : expiresText(m.expiresAt)].filter(Boolean).join(' · ');
      if (r.sub.textContent !== text) r.sub.textContent = text;
    }
  }

  function expiresText(iso) {
    if (!iso) return '';
    const ms = Date.parse(iso) - Date.now();
    if (!isFinite(ms)) return '';
    if (ms > 86400000 * 365) return '계속 유지';
    if (ms <= 0) return '곧 해제';
    if (ms < 60000) return Math.round(ms / 1000) + '초 후 해제';
    return Math.round(ms / 60000) + '분 후 해제';
  }

  function onData(d) {
    // CPU
    cpuVal.textContent = pct(d.total.cpu);
    cpuSpark.push(d.total.cpu, '#7c9cff', 25);
    clear(cpuRows).append(row('이 프로그램(화면)', pct(d.app.cpu)), row('엔진' + (d.engine.count ? '' : ' (꺼짐)'), pct(d.engine.cpu)), row('논리 코어', d.cores + '개', 'dim'));

    // RAM
    ramVal.textContent = fmtMem(d.total.mem);
    ramBar.set(d.total.mem / d.system.memTotal);
    ramSpark.push(d.total.mem / 1073741824, '#4cc38a', 2);
    clear(ramRows).append(
      row('이 프로그램(화면)', fmtMem(d.app.mem)),
      row('엔진', fmtMem(d.engine.mem)),
      row('시스템 전체', `${fmtMem(d.system.memTotal - d.system.memFree)} / ${fmtMem(d.system.memTotal)}`, 'dim')
    );

    // VRAM
    const totalVram = d.gpu ? d.gpu.memTotalMB * 1048576 : d.gpuInfo ? d.gpuInfo.vramMB * 1048576 : 0;
    vramVal.textContent = totalVram ? `${fmtMem(d.modelVram)} / ${fmtMem(totalVram)}` : fmtMem(d.modelVram);
    vramBar.set(totalVram ? d.modelVram / totalVram : 0, 'violet');
    clear(vramRows);
    if (d.gpu) {
      const used = d.gpu.memUsedMB * 1048576;
      vramRows.append(row('GPU 전체 사용 중', `${fmtMem(used)} (${Math.round((used / totalVram) * 100)}%)`, 'dim'));
    }
    if (d.gpuInfo) {
      // 일부가 CPU 로 넘어갔을 때만 센다 — 전부 GPU 에 올라가도 임베딩 표는 RAM 에 남는다
      const spill = d.loaded.reduce((s, m) => s + (m.partial ? m.sizeHost || 0 : 0), 0);
      if (spill > 64 * 1048576) vramRows.append(row('CPU/RAM으로 넘어간 양', fmtMem(spill), 'warn'));
    } else if (store.hw) {
      vramRows.append(h('div', { class: 'mon-empty' }, '그래픽카드 없이 CPU와 RAM으로 돌립니다'));
    }

    // GPU 전체(사용률·온도·전력은 NVIDIA 에서만 알 수 있다)
    const hasUtil = !!d.gpu && d.gpu.util != null;
    gpuCard.hidden = !hasUtil;
    if (hasUtil) {
      gpuVal.textContent = Math.round(d.gpu.util) + '%';
      gpuSpark.push(d.gpu.util, '#e5b454', 100);
      clear(gpuRows);
      if (d.gpu.temp != null) gpuRows.append(row('온도', Math.round(d.gpu.temp) + '°C'));
      if (d.gpu.powerW != null) gpuRows.append(row('전력', Math.round(d.gpu.powerW) + 'W'));
    }

    renderLoaded(d.loaded || []);
    renderDisk();
  }

  // 창을 내려 두었거나 가려 두었으면 재지 않는다(보는 사람이 없는데 PowerShell 과 nvidia-smi 를 계속 돌렸다 — 메모리 100MB 남짓)
  let hideTimer = null;
  function measure() {
    if (off) return;
    off = api.on('monitor:data', onData);
    api.monitor.start().catch(() => {});
  }
  function pause() {
    if (!off) return;
    off();
    off = null;
    api.monitor.stop().catch(() => {});
  }
  function onShown() {
    clearTimeout(hideTimer);
    if (document.hidden) hideTimer = setTimeout(pause, 30000);
    else measure();
  }

  renderSpeed();
  renderDisk();
  const unsub = store.subscribe((what) => {
    if (what === 'installed') renderDisk();
  });

  return {
    el,
    setModel(name) {
      if (name === model) return;
      model = name;
      for (const [n, r] of loadedRows) r.el.classList.toggle('current', n === model);
      renderDisk();
    },
    start() {
      if (running) return;
      running = true;
      document.addEventListener('visibilitychange', onShown);
      measure();
    },
    stop() {
      if (!running) return;
      running = false;
      document.removeEventListener('visibilitychange', onShown);
      clearTimeout(hideTimer);
      pause();
    },
    setLastStats(s) {
      lastStats = s;
      renderSpeed();
    },
    dispose() {
      this.stop();
      unsub();
    },
  };
}

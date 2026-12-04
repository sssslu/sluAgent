// 앱 설정 창(엔진 정보·업데이트·설정)과 "Ollama 모델 가져오기" 창
import { api, h, icon, fmtBytes, toast, modal } from './util.js';
import { refreshBackend, refreshInstalled } from './app.js';
import { hwDetail } from './hw.js';

const IDLE_OPTIONS = [
  [1, '1분'],
  [5, '5분'],
  [15, '15분'],
  [60, '1시간'],
  [0, '내리지 않음'],
];
const CTX_DEFAULTS = [
  [0, '자동 (메모리에 맞춤)'],
  [8192, '8K'],
  [16384, '16K'],
  [32768, '32K'],
  [65536, '64K'],
];
const KV_OPTIONS = [
  ['q8_0', 'q8_0 — 메모리 절반, 품질 차이 거의 없음 (권장)'],
  ['f16', 'f16 — 원본 정밀도, 메모리를 가장 많이 씀'],
  ['q4_0', 'q4_0 — 가장 적게 쓰지만 도구 호출이 불안정해질 수 있음'],
];

const select = (options, value) => h('select', { class: 'select wide' }, options.map(([v, l]) => h('option', { value: String(v), selected: String(v) === String(value) }, l)));

// 이 PC 의 Ollama 저장소에 있는 모델을 앱으로 가져온다(복사 없이 연결)
export async function openImportDialog() {
  let list;
  try {
    list = await api.imports.scan();
  } catch (e) {
    toast('Ollama 모델을 찾지 못했습니다: ' + e.message, 'error', 6000);
    return;
  }
  if (!list.length) {
    toast('Ollama 저장소에 모델이 없습니다');
    return;
  }
  const boxes = new Map();
  const rows = list.map((it) => {
    const can = it.ok && !it.already;
    const box = h('input', { type: 'checkbox', checked: can, disabled: !can });
    boxes.set(it.name, box);
    const note = it.already ? '이미 가져옴' : it.ok ? [it.parameterSize, it.quantization, fmtBytes(it.size)].filter(Boolean).join(' · ') : it.reason;
    return h('label', { class: 'import-row' + (can ? '' : ' off') }, box, h('span', { class: 'import-name ellipsis', title: it.name }, it.name), h('span', { class: 'import-note' + (it.ok ? '' : ' bad') }, note));
  });
  const ok = await modal({
    title: 'Ollama 모델 가져오기',
    width: 620,
    body: h(
      'div',
      null,
      h('div', { class: 'info-body' }, h('p', null, '파일을 복사하지 않고 같은 파일을 가리키게만 합니다(하드링크). 디스크를 더 쓰지 않고, 나중에 Ollama 를 지워도 모델은 남습니다. 기존 대화도 그대로 이어집니다.')),
      h('div', { class: 'import-list' }, rows)
    ),
    actions: [
      { label: '취소', value: false },
      { label: '가져오기', value: true, kind: 'primary' },
    ],
  });
  if (ok !== true) return;
  const names = list.filter((it) => boxes.get(it.name).checked && it.ok && !it.already).map((it) => it.name);
  if (!names.length) return;
  try {
    const results = await api.imports.run(names);
    const done = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);
    const copied = done.filter((r) => r.link !== 'hardlink');
    if (done.length) toast(`${done.length}개 모델을 가져왔습니다` + (copied.length ? ` (${copied.length}개는 연결 대신 원래 위치를 참조)` : ''), 'ok', 5000);
    for (const f of failed) toast(`${f.name} 가져오기 실패: ${f.error}`, 'error', 8000);
  } catch (e) {
    toast('가져오기 실패: ' + e.message, 'error', 8000);
  }
  refreshInstalled();
}

export async function openAppSettings() {
  let cfg, est, hw;
  try {
    [cfg, est, hw] = await Promise.all([api.engine.config(), api.engine.status(), api.hw.get()]);
  } catch (e) {
    toast('설정을 불러오지 못했습니다: ' + e.message, 'error', 6000);
    return;
  }
  // 엔진 종류: 자동이면 이 PC 의 그래픽카드에 맞춰 고른다. 드라이버 문제 등으로 맞지 않을 때 직접 바꿀 수 있다.
  const variants = est.variants || [];
  const autoLabel = (variants.find((v) => v.id === est.auto) || {}).label || '';
  const curVariant = est.preferred || 'auto';
  const variantSel = select(
    [['auto', `자동 — 이 PC에 맞춤${autoLabel ? ' (' + autoLabel + ')' : ''}`], ...variants.map((v) => [v.id, `${v.label} · ${v.installed ? '설치됨' : '내려받기 ' + fmtBytes(v.downloadBytes, 0)}`])],
    curVariant
  );
  const closeDialog = () => document.querySelector('.overlay .modal-actions .btn')?.click();
  const idle = select(IDLE_OPTIONS, cfg.idleMinutes);
  const ctx = select(CTX_DEFAULTS.some(([v]) => v === cfg.defaultCtx) ? CTX_DEFAULTS : [...CTX_DEFAULTS, [cfg.defaultCtx, Math.round(cfg.defaultCtx / 1024) + 'K']], cfg.defaultCtx);
  const kv = select(KV_OPTIONS, cfg.kvType);
  const stateText = { ready: '설치됨', missing: '설치 안 됨', installing: '설치 중', error: '설치 실패' }[est.state] || est.state;
  const devices = h('pre', { class: 'tool-pre', hidden: true });
  const devBtn = h('button', { class: 'btn small', type: 'button' }, '장치 확인');
  devBtn.addEventListener('click', async () => {
    devBtn.disabled = true;
    try {
      devices.textContent = (await api.engine.devices()) || '엔진이 설치되어 있지 않거나 장치 목록을 받지 못했습니다.';
    } catch (e) {
      devices.textContent = '확인 실패: ' + e.message;
    }
    devices.hidden = false;
    devBtn.disabled = false;
  });
  const logBtn = h('button', { class: 'btn small', type: 'button' }, '엔진 로그');
  logBtn.addEventListener('click', async () => {
    const text = await api.engine.log().catch((e) => '로그를 읽지 못했습니다: ' + e.message);
    devices.textContent = text || '지금 올라가 있는 모델이 없어 로그가 없습니다.';
    devices.hidden = false;
  });
  let wantImport = false;
  const importBtn = h('button', { class: 'btn small', type: 'button' }, icon('download', 13), 'Ollama 모델 가져오기…');

  // 엔진 업데이트: 확인 → (새 버전이 있으면) 받기. 받는 진행은 홈 화면 위쪽에 나온다.
  const updBox = h('div', { class: 'form-row' });
  const updNote = h('span', { class: 'hint upd-note' }, est.updated ? `업데이트로 받은 버전을 쓰는 중입니다. 앱과 함께 시험한 버전은 ${est.pinnedBuild} 입니다.` : '');
  const checkBtn = h('button', { class: 'btn small', type: 'button' }, '업데이트 확인');
  const revertBtn = h('button', { class: 'btn small', type: 'button', hidden: !est.updated }, `시험한 버전(${est.pinnedBuild})으로 되돌리기`);
  updBox.append(checkBtn, revertBtn);
  checkBtn.addEventListener('click', async () => {
    checkBtn.disabled = true;
    updNote.textContent = '확인하는 중…';
    try {
      const u = await api.engine.checkUpdate();
      // 안정 릴리스 이름(v1.1.0)과 그것이 가리키는 빌드(b12774)
      const name = u.stable ? `${u.stable} (${u.latest})` : u.latest;
      if (!u.newer) updNote.textContent = `최신 안정 버전을 쓰고 있습니다 — ${u.latest === u.current ? name : u.current}.`;
      else if (!u.installable) updNote.textContent = `새 버전 ${name} 이(가) 있지만 ${u.reason}`;
      else {
        updNote.textContent = `새 버전 ${name} · ${String(u.publishedAt).slice(0, 10)} · ${u.label} · 내려받기 ${fmtBytes(u.downloadBytes, 0)}. 이 버전은 앱과 함께 시험한 것이 아니므로, 문제가 생기면 여기서 되돌릴 수 있습니다.`;
        const goBtn = h('button', { class: 'btn small primary', type: 'button' }, `${u.latest} 으로 업데이트`);
        goBtn.addEventListener('click', async () => {
          goBtn.disabled = true;
          try {
            await api.engine.update();
            closeDialog();
            toast('새 엔진을 내려받습니다. 진행 상태는 모델 목록 화면 위쪽에 나옵니다.', 'ok', 6000);
          } catch (e) {
            toast('업데이트를 시작하지 못했습니다: ' + e.message, 'error', 7000);
            goBtn.disabled = false;
          }
        });
        updBox.append(goBtn);
      }
    } catch (e) {
      updNote.textContent = e.message;
    }
    checkBtn.disabled = false;
  });
  revertBtn.addEventListener('click', async () => {
    revertBtn.disabled = true;
    try {
      const st = await api.engine.revert();
      closeDialog();
      toast(`엔진을 ${st.build} 으로 되돌렸습니다`, 'ok', 5000);
      refreshBackend();
    } catch (e) {
      toast('되돌리지 못했습니다: ' + e.message, 'error', 7000);
      revertBtn.disabled = false;
    }
  });

  const body = h(
    'div',
    { class: 'form' },
    h('div', { class: 'form-sep' }, '엔진'),
    h('div', { class: 'form-row' }, h('span', null, `llama.cpp ${est.build} · ${est.label} · ${stateText}`), devBtn, logBtn),
    devices,
    est.gpuMissing ? h('span', { class: 'hint bad' }, '이 엔진이 그래픽카드를 찾지 못해 CPU로만 돌아갑니다. 그래픽 드라이버를 최신으로 올리거나 아래에서 엔진 종류를 바꿔 보세요.') : null,
    updBox,
    updNote,
    variants.length
      ? h(
          'label',
          null,
          '엔진 종류',
          variantSel,
          h('span', { class: 'hint' }, `이 PC: ${hwDetail(hw)}. 자동은 NVIDIA 그래픽카드면 CUDA, AMD·Intel 그래픽카드면 Vulkan, 쓸 만한 그래픽카드가 없으면 CPU 엔진을 고릅니다. 바꾸면 그 종류의 엔진을 한 번 내려받습니다.`)
        )
      : null,
    h('label', null, '쓰지 않을 때 모델을 내리는 시간', idle, h('span', { class: 'hint' }, '이 시간 동안 대화가 없으면 엔진 프로세스를 끝내 메모리를 비웁니다. 앱을 닫으면 항상 바로 끝냅니다.')),
    h('label', null, '기본 컨텍스트 길이', ctx, h('span', { class: 'hint' }, '대화 설정에서 따로 정하지 않았을 때 쓰는 값입니다. 길수록 메모리(VRAM 또는 RAM)를 더 씁니다.')),
    h('label', null, 'KV 캐시 형식', kv),
    h('div', { class: 'form-sep' }, 'Ollama 에서 옮겨 오기'),
    h('div', { class: 'form-row' }, importBtn),
    h('span', { class: 'hint' }, '예전에 Ollama 로 받아 둔 모델을 다시 내려받지 않고 가져옵니다. 가져온 뒤에는 Ollama 를 지워도 됩니다.')
  );
  const pending = modal({
    title: '앱 설정',
    width: 560,
    body,
    actions: [
      { label: '닫기', value: false },
      { label: '저장', value: true, kind: 'primary' },
    ],
  });
  importBtn.addEventListener('click', () => {
    wantImport = true;
    closeDialog(); // 설정 창을 닫고 가져오기 창을 연다
  });
  const save = await pending;
  if (wantImport) return openImportDialog();
  if (save !== true) return;
  try {
    await api.engine.setConfig({ idleMinutes: Number(idle.value), defaultCtx: Number(ctx.value), kvType: kv.value });
    if (variants.length && variantSel.value !== curVariant) {
      const st = await api.engine.setVariant(variantSel.value);
      toast(st.state === 'ready' ? `엔진 종류를 바꿨습니다 — ${st.label}` : `엔진 종류를 바꿨습니다 — ${st.label}. 모델 목록 화면 위쪽에서 엔진을 내려받으세요.`, 'ok', 7000);
    } else {
      toast('설정을 저장했습니다. 컨텍스트·KV 설정은 다음에 모델을 올릴 때부터 적용됩니다.', 'ok', 5000);
    }
    refreshBackend();
  } catch (e) {
    toast('저장 실패: ' + e.message, 'error', 6000);
  }
}

// 앱 설정 창(엔진 정보·업데이트·설정)과 "Ollama 모델 가져오기" 창
import { api, h, icon, fmtBytes, toast, modal, confirmDialog } from './util.js';
import { store, refreshBackend, refreshInstalled, refreshMediaStatus, installMediaEngine } from './app.js';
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

// 창을 여는 데 잠깐 걸린다(먼저 메인 프로세스에 물어본다). 그 사이에 버튼을 한 번 더 누르면 같은 창이 두 장 겹쳐 떴다.
let busy = false;
const once = (fn) => async () => {
  if (busy) return;
  busy = true;
  try {
    await fn();
  } finally {
    busy = false;
  }
};

// 이 PC 의 Ollama 저장소에 있는 모델을 앱으로 가져온다(복사 없이 연결)
export const openImportDialog = once(showImportDialog);
export const openAppSettings = once(showAppSettings);

async function showImportDialog() {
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
      h(
        'div',
        { class: 'info-body' },
        h('p', null, '파일을 복사하지 않고 같은 파일을 가리키게만 합니다(하드링크). 디스크를 더 쓰지 않고, 나중에 Ollama 를 지워도 모델은 남습니다. 기존 대화도 그대로 이어집니다.'),
        h('p', { class: 'muted' }, 'Ollama 모델 폴더가 이 앱과 다른 드라이브에 있으면 그렇게 연결할 수 없어, 그 자리의 파일을 그대로 씁니다. 그런 모델은 Ollama 모델 폴더를 지우면 함께 사라집니다 — 해당하는 모델이 있으면 가져온 뒤에 알려 드립니다.')
      ),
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
    // 하드링크로 연결하지 못한 모델(다른 드라이브): Ollama 폴더의 파일을 그대로 가리킨다
    const linked = done.filter((r) => r.link === 'reference');
    if (done.length) toast(`${done.length}개 모델을 가져왔습니다`, 'ok', 5000);
    for (const f of failed) toast(`${f.name} 가져오기 실패: ${f.error}`, 'error', 8000);
    refreshInstalled();
    // 몇 초 뒤 사라지는 알림으로는 부족하다: 이 모델들은 Ollama 를 지우면 같이 없어진다
    if (linked.length) {
      await modal({
        title: 'Ollama 모델 폴더를 지우면 안 되는 모델이 있습니다',
        width: 560,
        body: h(
          'div',
          { class: 'info-body' },
          h('p', null, `아래 ${linked.length}개 모델은 Ollama 모델 폴더가 다른 드라이브에 있어 연결하지 못했습니다. 대신 그 자리의 파일을 그대로 씁니다.`),
          h('ul', null, linked.map((r) => h('li', null, h('code', null, r.name)))),
          h('p', null, h('strong', null, 'Ollama 프로그램은 지워도 되지만, Ollama 모델 폴더(.ollama)를 지우면 이 모델들도 함께 사라집니다.'), ' 폴더까지 지우려면 먼저 이 모델들을 이 앱의 순위표에서 다시 설치하세요.')
        ),
        actions: [{ label: '확인', value: true, kind: 'primary' }],
      });
    }
    return;
  } catch (e) {
    toast('가져오기 실패: ' + e.message, 'error', 8000);
  }
  refreshInstalled();
}

async function showAppSettings() {
  let cfg, est, hw, mst;
  try {
    [cfg, est, hw, mst] = await Promise.all([api.engine.config(), api.engine.status(), api.hw.get(), api.media.status().catch(() => null)]);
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
  const updNote = h('span', { class: 'hint upd-note' + (est.updateError ? ' bad' : '') }, est.updateError ? `지난번 엔진 업데이트가 끝나지 않았습니다: ${est.updateError}` : est.updated ? `업데이트로 받은 버전을 쓰는 중입니다. 앱과 함께 시험한 버전은 ${est.pinnedBuild} 입니다.` : '');
  const checkBtn = h('button', { class: 'btn small', type: 'button' }, '업데이트 확인');
  const revertBtn = h('button', { class: 'btn small', type: 'button', hidden: !est.updated }, `시험한 버전(${est.pinnedBuild})으로 되돌리기`);
  updBox.append(checkBtn, revertBtn);
  let goBtn = null; // [업데이트] 단추. 확인을 여러 번 눌러도 하나만 둔다(예전에는 누를 때마다 하나씩 늘었다)
  checkBtn.addEventListener('click', async () => {
    checkBtn.disabled = true;
    updNote.classList.remove('bad');
    updNote.textContent = '확인하는 중…';
    if (goBtn) goBtn.remove();
    goBtn = null;
    try {
      const u = await api.engine.checkUpdate();
      // 안정 릴리스 이름(v1.1.0)과 그것이 가리키는 빌드(b12774)
      const name = u.stable ? `${u.stable} (${u.latest})` : u.latest;
      if (!u.newer) updNote.textContent = `최신 안정 버전을 쓰고 있습니다 — ${u.latest === u.current ? name : u.current}.`;
      else if (!u.installable) updNote.textContent = `새 버전 ${name} 이(가) 있지만 ${u.reason}`;
      else {
        updNote.textContent = `새 버전 ${name} · ${String(u.publishedAt).slice(0, 10)} · ${u.label} · 내려받기 ${fmtBytes(u.downloadBytes, 0)}. 이 버전은 앱과 함께 시험한 것이 아니므로, 문제가 생기면 여기서 되돌릴 수 있습니다.`;
        const btn = h('button', { class: 'btn small primary', type: 'button' }, `${u.latest} 으로 업데이트`);
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            await api.engine.update();
            closeDialog();
            toast('새 엔진을 내려받습니다. 받는 동안에도 대화할 수 있고, 진행 상태는 모델 목록 화면 위쪽에 나옵니다.', 'ok', 6000);
          } catch (e) {
            toast('업데이트를 시작하지 못했습니다: ' + e.message, 'error', 7000);
            btn.disabled = false;
          }
        });
        goBtn = btn;
        updBox.append(btn);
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

  // 이미지 · 영상 · 소리 엔진: 상태 · 설치 · 다시 설치 · 로그, 그리고 폴더 열기
  const STATE = { ready: '설치됨', missing: '설치 안 됨', installing: '설치 중', error: '설치 실패' };
  const WHAT = { sd: '이미지 · 영상', audio: '소리' };
  const mediaLog = h('pre', { class: 'tool-pre', hidden: true, 'data-media-log': '' });
  const mediaRows = Object.values((mst && mst.engines) || {}).map((e) => {
    const custom = e.build === 'custom';
    const act = h('button', { class: 'btn small', type: 'button', 'data-act': 'media-engine-install', 'data-engine': e.id, hidden: custom || e.state === 'installing' }, e.state === 'ready' ? '다시 설치' : `설치 (${fmtBytes(e.downloadBytes || 0, 0)})`);
    act.addEventListener('click', async () => {
      if (e.state === 'ready') {
        const ok = await confirmDialog({ title: '엔진 다시 설치', message: `${e.name} 엔진을 지우고 다시 내려받습니다. 받아 둔 모델과 만든 결과는 그대로 둡니다.`, confirmLabel: '다시 설치' });
        if (!ok) return;
      }
      act.disabled = true;
      try {
        if (e.state === 'ready') await api.media.reinstallEngine(e.id);
        else await installMediaEngine(e.id);
        refreshMediaStatus();
        toast(`${e.name} 엔진을 내려받는 중입니다. 진행은 ${WHAT[e.id] || ''} 화면 위쪽에 나옵니다.`, 'ok', 6000);
      } catch (err) {
        toast('시작하지 못했습니다: ' + err.message, 'error', 7000);
        act.disabled = false;
      }
    });
    const log = h('button', { class: 'btn small', type: 'button', 'data-act': 'media-engine-log', 'data-engine': e.id }, '엔진 로그');
    log.addEventListener('click', async () => {
      const text = await api.media.engineLog(e.id).catch((err) => '로그를 읽지 못했습니다: ' + err.message);
      mediaLog.textContent = text || '이 엔진을 아직 쓴 적이 없어 로그가 없습니다.';
      mediaLog.hidden = false;
    });
    return [
      h('div', { class: 'form-row', 'data-media-engine': e.id }, h('span', null, `${WHAT[e.id] || e.what || ''} — ${e.name} ${custom ? '' : e.build + ' · '}${e.label} · ${STATE[e.state] || e.state}`), act, log),
      e.state === 'error' && e.error ? h('span', { class: 'hint bad' }, String(e.error)) : null,
      e.updateError ? h('span', { class: 'hint bad' }, `지난번 다시 설치가 끝나지 않았습니다: ${e.updateError}`) : null,
      e.gpuMissing ? h('span', { class: 'hint bad' }, '이 엔진이 그래픽카드를 찾지 못해 CPU로만 돌아갑니다. 그래픽 드라이버를 최신으로 올려 보세요.') : null,
    ];
  });
  const folderBtn = (which, label) => {
    const b = h('button', { class: 'btn small', type: 'button', 'data-act': 'media-folder', 'data-folder': which }, icon('folder', 13), label);
    b.addEventListener('click', () => api.media.openFolder(which).catch((err) => toast('폴더를 열지 못했습니다: ' + err.message, 'error', 6000)));
    return b;
  };
  const mediaSection = mst
    ? [
        h('div', { class: 'form-sep' }, '이미지 · 영상 · 소리 엔진'),
        ...mediaRows.flat(),
        mediaLog,
        h('div', { class: 'form-row' }, folderBtn('outputs', '만든 결과'), folderBtn('models', '모델 파일'), folderBtn('loras', 'LoRA'), folderBtn('logs', '로그')),
        h('span', { class: 'hint' }, '대화 · 이미지(영상) · 소리 엔진은 그래픽카드 메모리를 한 번에 하나만 씁니다 — 다른 것을 시작하면 쓰던 것을 먼저 내립니다. 쓰지 않을 때 내리는 시간은 위의 설정을 같이 씁니다. 소리 엔진(audio.cpp)은 이 PC 안(127.0.0.1)에서만 열립니다.'),
      ]
    : [];

  // 앱 업데이트: 지금 버전 · 자동 업데이트 켜기/끄기 · 지금 확인
  const appNote = h('span', { class: 'hint', 'data-upd-note': '' });
  const autoBox = h('input', { type: 'checkbox', 'data-f': 'autoUpdate', checked: !store.update || store.update.auto !== false });
  const appCheck = h('button', { class: 'btn small', type: 'button', 'data-act': 'update-check' }, '지금 확인');
  const appGo = h('button', { class: 'btn small primary', type: 'button', 'data-act': 'update-go', hidden: true });
  const drawApp = () => {
    const u = store.update || {};
    const texts = {
      checking: '확인하는 중…',
      none: `최신 버전을 쓰고 있습니다${u.latest ? ' (' + u.latest + ')' : ''}.`,
      downloading: `새 버전 ${u.latest} 받는 중… ${Math.floor(u.percent || 0)}%`,
      ready: u.error || (u.installAt ? `새 버전 ${u.latest} 을 받아 두었습니다. 곧 앱을 껐다가 새 버전으로 다시 켭니다(위쪽 알림에서 미룰 수 있습니다).` : `새 버전 ${u.latest} 을 받아 두었습니다. 설치하면 앱이 꺼졌다가 새 버전으로 다시 켜집니다.`),
      installing: '설치를 시작합니다. 앱이 꺼졌다가 저절로 다시 켜집니다(보통 1분 안)…',
      available: `새 버전 ${u.latest} 이 있습니다.${u.supported ? '' : ' ' + (u.error || u.why || '')}`,
      manual: u.error || '',
      error: u.error || '',
    };
    appNote.textContent = texts[u.state] !== undefined ? texts[u.state] : u.supported === false && u.why ? u.why + ' 새 버전이 있는지는 확인할 수 있습니다.' : '';
    appNote.classList.toggle('bad', u.state === 'error' || u.state === 'manual' || (u.state === 'ready' && !!u.error));
    appCheck.disabled = ['checking', 'downloading', 'installing'].includes(u.state);
    const go = u.state === 'ready' ? '다시 시작해 설치' : u.state === 'available' && u.supported ? '받아서 설치' : u.state === 'error' && u.latest && u.latest !== u.current ? '지금 다시 받기' : u.state === 'manual' && u.retry ? '다시 해 보기' : u.state === 'manual' || (u.state === 'available' && !u.supported) ? '릴리스 페이지 열기' : '';
    appGo.hidden = !go;
    appGo.textContent = go;
  };
  const offApp = store.subscribe((what) => what === 'update' && drawApp());
  drawApp();
  appCheck.addEventListener('click', () => api.update.check().catch((e) => toast(e.message, 'error', 6000)));
  appGo.addEventListener('click', () => {
    const u = store.update || {};
    const run = u.state === 'ready' ? api.update.install() : (u.state === 'available' && u.supported) || u.state === 'error' || (u.state === 'manual' && u.retry) ? api.update.download() : api.update.openPage();
    run.catch((e) => toast(e.message, 'error', 7000));
  });
  autoBox.addEventListener('change', () => api.update.setAuto(autoBox.checked).catch((e) => toast(e.message, 'error', 6000)));

  const body = h(
    'div',
    { class: 'form' },
    h('div', { class: 'form-sep' }, '앱 업데이트'),
    h('div', { class: 'form-row', 'data-sec': 'app-update' }, h('span', null, `sluAgent ${(store.update && store.update.current) || ''}`), appCheck, appGo),
    h('label', { class: 'check-row' }, autoBox, h('span', null, '앱을 켤 때 새 버전을 확인하고 자동으로 설치')),
    appNote,
    h('span', { class: 'hint' }, '새 버전은 이 앱의 GitHub 릴리스에서 받습니다. 무언가 하는 중(답하는 중 · 만드는 중 · 받는 중)이면 저절로 끄지 않고, 위쪽 알림의 단추를 누를 때 설치합니다.'),
    h('div', { class: 'form-sep' }, '엔진'),
    h('div', { class: 'form-row' }, h('span', null, `llama.cpp ${est.build} · ${est.label} · ${stateText}`), devBtn, logBtn),
    devices,
    est.gpuMissing ? h('span', { class: 'hint bad' }, '이 엔진이 그래픽카드를 찾지 못해 CPU로만 돌아갑니다. 그래픽 드라이버를 최신으로 올리거나 아래에서 엔진 종류를 바꿔 보세요.') : null,
    updBox,
    updNote,
    hw && hw.strata
      ? h(
          'div',
          { class: 'form-row', 'data-sec': 'strata' },
          h('span', null, `큰 모델 — Strata ${hw.strata.version} · ${hw.strata.ok === false ? '이 PC에서는 못 씀(' + hw.strata.tag + ')' : hw.strata.ready ? '설치됨' : '설치 안 됨'}`),
          h('button', { class: 'link', type: 'button', onClick: () => api.openExternal('https://github.com/Niko1221/Strata') }, '만든 곳')
        )
      : null,
    hw && hw.strata ? h('span', { class: 'hint' }, 'VRAM보다 훨씬 큰 모델을 그래픽카드와 RAM에 나눠 돌리는 엔진입니다. 순위표에서 "Strata" 표시가 있는 모델을 설치할 때 함께 받고, 그런 모델을 모두 제거하면 같이 지웁니다.') : null,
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
    ...mediaSection,
    h('div', { class: 'form-sep' }, 'Ollama 에서 옮겨 오기'),
    h('div', { class: 'form-row' }, importBtn),
    h('span', { class: 'hint' }, '예전에 Ollama 로 받아 둔 모델을 다시 내려받지 않고 가져옵니다. 가져온 뒤에는 Ollama 프로그램을 지워도 됩니다(모델 폴더까지 지워도 되는지는 가져올 때 알려 드립니다).')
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
  offApp();
  if (wantImport) return showImportDialog();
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

// 만들기 화면(이미지 · 영상): 왼쪽에 무엇을 만들지 적는 칸, 오른쪽에 진행 상황 · 대기열 · 만든 것들.
// 만들기는 메인 프로세스가 대기열에서 하나씩 돌린다(media/queue.js). 이 화면을 나갔다 들어와도 이어서 보인다.
import { api, h, add, clear, patch, icon, fmtBytes, fmtDuration, fmtNum, timeAgo, toast, confirmDialog, copyText } from './util.js';
import { store, navigate, refreshMediaStatus, refreshMediaModels, refreshMediaLoras, installMediaModel } from './app.js';
import { engineChip, engineBanner, fillModels } from './studio-common.js';
import { queued, runButtons, batchText, queueView, tellQueued, once } from './studio-queue.js';
import { mountGallery } from './gallery.js';
import { openViewer, row } from './viewer.js';
import { loraField, loraText } from './studio-lora.js';
import { kindOf } from './kinds.js';
import { aviPlayer } from './aviplayer.js';

const SAMPLERS = ['euler', 'euler_a', 'heun', 'dpm2', 'dpm++2s_a', 'dpm++2m', 'dpm++2mv2', 'lcm', 'ddim_trailing', 'tcd', 'res_multistep', 'er_sde'];
const MAX_INPUT_BYTES = 30 * 1024 * 1024;
const MAX_REFS = 9; // 참고 그림 수(MiniMax H3 Ref2VA 의 한계)
const MAX_COUNT = 9999; // 한 번에 예약할 수 있는 장수(media/queue.js 와 같은 값)
const KEEP_HINT = '넣은 그림은 결과와 함께 이 PC에 보관합니다(원본과 비교하고 다시 쓸 수 있게). 결과를 영구 삭제하면 같이 지웁니다.';
const VIDEO_FORMATS = ['auto', 'webm', 'mp4', 'avi', 'webp'];

const snapTo = (n, mult) => Math.max(mult, Math.round(n / mult) * mult);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// 모델의 기본 크기와 같은 넓이로, 비율만 바꾼 크기들
function sizePresets(d, mult, kind) {
  const area = (d.width || 1024) * (d.height || 1024);
  const ratios =
    kind === 'video'
      ? [
          [16, 9],
          [9, 16],
          [1, 1],
        ]
      : [
          [1, 1],
          [4, 3],
          [3, 4],
          [16, 9],
          [9, 16],
        ];
  const out = [];
  const near = (a, b) => Math.abs(a - b) / b < 0.04;
  const make = (a, b, scale, tag) => {
    let w = snapTo(Math.sqrt((area * scale * a) / b), mult);
    let hh = snapTo(Math.sqrt((area * scale * b) / a), mult);
    // 모델의 기본 크기와 같은 비율이면 그 크기를 그대로 쓴다(1280×704 처럼 딱 떨어지지 않는 기본값)
    if (scale === 1 && near(a / b, d.width / d.height)) [w, hh] = [d.width, d.height];
    if (scale === 1 && near(b / a, d.width / d.height) && a !== b) [w, hh] = [d.height, d.width];
    out.push({ label: `${a}:${b}` + (tag ? ' ' + tag : ''), w, h: hh });
  };
  for (const [a, b] of ratios) make(a, b, 1, '');
  if (kind === 'video') for (const [a, b] of ratios.slice(0, 2)) make(a, b, 0.42, '작게');
  return out;
}

// 그림 파일 → data URL
function readImageFile(file) {
  return new Promise((resolve, reject) => {
    if (!file) return reject(new Error('파일이 없습니다.'));
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return reject(new Error('PNG · JPEG · WebP 그림만 쓸 수 있습니다.'));
    if (file.size > MAX_INPUT_BYTES) return reject(new Error('그림 파일이 너무 큽니다(30MB 까지).'));
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('그림 파일을 읽지 못했습니다.'));
    r.readAsDataURL(file);
  });
}

const loadImage = (src) =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('그림을 열지 못했습니다.'));
    img.src = src;
  });

// 시작 그림을 만들 크기에 맞춘다(가운데를 기준으로 잘라 채운다) → PNG data URL
async function fitImage(src, w, hh) {
  const img = await loadImage(src);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = hh;
  const s = Math.max(w / img.naturalWidth, hh / img.naturalHeight);
  const dw = img.naturalWidth * s;
  const dh = img.naturalHeight * s;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, (w - dw) / 2, (hh - dh) / 2, dw, dh);
  return c.toDataURL('image/png');
}

// 참고 그림을 긴 변이 max 를 넘지 않게 줄인다 → PNG data URL
async function shrinkImage(src, max) {
  const img = await loadImage(src);
  const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(img.naturalWidth * s));
  c.height = Math.max(1, Math.round(img.naturalHeight * s));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}

export function mountStudio(root, { kind, model }) {
  const K = kindOf(kind);
  const M = store.media;
  const isVideo = kind === 'video';
  const lastKey = 'studio:last:' + kind;
  let modelId = model || localStorage.getItem(lastKey) || '';
  let form = null; // 지금 모델의 입력값
  let initImage = ''; // 시작 그림(data URL). 저장하지 않는다
  let refImages = []; // 참고 그림들(data URL). 저장하지 않는다
  let fastPull = null; // 미리보기용 파일을 받는 중이면 그 진행
  let fastFor = ''; // 다 받으면 미리보기를 켤 모델(받는 사이에 다른 품질을 고르면 켜지 않는다)
  let galleryTimer = null;
  let shape = ''; // 지금 그려 둔 입력 칸의 모양(formShape)

  const models = () => M.models.filter((m) => m.kind === kind && !m.broken);
  const current = () => models().find((m) => m.id === modelId) || null;
  const itemOf = (m) => (m && M.catalog ? M.catalog.items.find((i) => i.id === m.family) : null) || null;
  const engine = () => M.engines[K.engine] || null;

  // 모델의 기본값 · 한계(목록을 아직 못 읽었으면 무난한 값)
  function specOf(m) {
    const it = itemOf(m);
    const d = (it && it.defaults) || (isVideo ? { width: 832, height: 480, steps: 20, cfg: 5, frames: 33, fps: 16 } : { width: 1024, height: 1024, steps: 20, cfg: 7 });
    const lim = (it && it.limits) || { sizeMultiple: 16, frameStep: 4, frameOffset: 1, fixedFps: 0, fixedSteps: 0 };
    const feats = new Set((it && it.features) || []);
    return {
      d,
      lim,
      feats,
      canInit: isVideo ? feats.has('init_image') : feats.has('img2img'),
      needInit: isVideo && it && !(it.tasks || []).includes('t2v'),
      canRef: isVideo && feats.has('ref_images'), // 참고 그림을 받는 모델
      // 그림을 넣어 말로 고치는 이미지 모델. editOnly: 고치기만 하는 모델, noVision: 고치기에 쓰는 파일이 빠진 채 설치된 모델(0.8.0 까지의 Qwen Image 2.1)
      canEdit: !isVideo && !!it && (it.tasks || []).includes('edit'),
      editOnly: !isVideo && !!it && (it.tasks || []).includes('edit') && !(it.tasks || []).includes('t2i'),
      noVision: !isVideo && !!it && (it.tasks || []).includes('edit') && (it.parts || []).some((p) => p.slot === 'llm_vision') && !(m.slots && m.slots.llm_vision),
      maxRefs: isVideo ? MAX_REFS : lim.maxRefs || 4,
      quality: (it && Array.isArray(it.quality) && it.quality.length === 3 && it.quality) || null,
      fast: (it && it.fast) || null, // 몇 단계 만에 대강 보여 주는 미리보기(작은 파일 하나가 더 필요하다)
      english: !!(it && it.english),
      sound: !!(it && it.sound), // 소리까지 만드는 모델
      fixedSteps: lim.fixedSteps || 0, // 단계 수가 정해진 모델
    };
  }

  const formKey = (id) => 'studio:form:' + id;
  function loadForm(m) {
    const { d } = specOf(m);
    const base = { prompt: '', negative: d.negative || '', mode: 'edit', width: d.width, height: d.height, steps: d.steps, cfg: d.cfg, seed: '', count: 1, sampler: '', strength: 0.75, frames: d.frames || 33, fps: d.fps || 16, format: 'auto', more: false, loras: [], fast: false };
    try {
      const saved = JSON.parse(localStorage.getItem(formKey(m.id)) || 'null');
      if (saved && typeof saved === 'object') return { ...base, ...saved };
    } catch {}
    // 처음 쓰는 모델: 같은 종류에서 마지막으로 쓴 글을 가져온다
    try {
      const p = JSON.parse(localStorage.getItem('studio:prompt:' + kind) || 'null');
      if (p) return { ...base, prompt: p.prompt || '', negative: p.negative || base.negative };
    } catch {}
    return base;
  }
  function saveForm() {
    if (!form || !modelId) return;
    try {
      localStorage.setItem(formKey(modelId), JSON.stringify(form));
      localStorage.setItem('studio:prompt:' + kind, JSON.stringify({ prompt: form.prompt, negative: form.negative }));
    } catch {}
  }

  // 이미지 모델에 그림을 넣었을 때: 말로 고치기(true)인가, 밑그림으로 다시 그리기인가
  const editing = (s) => s.canEdit && (s.editOnly || !s.canInit || !form || form.mode !== 'init');

  // ---------- 뼈대 ----------
  const modelSel = h('select', { class: 'select model-select', title: '만들 때 쓸 모델', onChange: (e) => pickModel(e.target.value) });
  const statusBox = h('div', { class: 'status-chips' });
  const formBox = h('aside', { class: 'studio-form' });
  const bannerBox = h('div', { class: 'contents' }); // 엔진 안내
  const resultBox = h('div', { class: 'contents' }); // 만드는 중 · 방금 만든 것
  const queueBox = h('div', { class: 'contents' }); // 기다리는 것들
  const nowBox = h('div', { class: 'stage-now' }, bannerBox, resultBox, queueBox);
  const gallery = mountGallery({ K, cell: thumbOf, open: enlarge, onGone: gone, cls: isVideo ? 'video' : '', sizes: true });
  const view = h(
    'div',
    { class: 'studio' },
    h(
      'header',
      { class: 'topbar' },
      h('button', { class: 'icon-btn', title: '모델 목록으로', 'data-act': 'back', onClick: () => navigate('home', { kind }) }, icon('back', 18)),
      h('div', { class: 'studio-title' }, icon(K.icon, 17), K.make),
      modelSel,
      h('div', { class: 'topbar-right' }, statusBox)
    ),
    h('div', { class: 'studio-body' }, formBox, h('main', { class: 'studio-stage' }, nowBox, gallery.el))
  );
  root.appendChild(view);

  // ---------- 위쪽 ----------
  const renderModels = () => (modelId = fillModels(modelSel, models(), modelId));
  const renderStatus = () => patch(statusBox, engineChip(K.engine));

  function pickModel(id) {
    saveForm();
    modelId = id;
    try {
      localStorage.setItem(lastKey, id);
    } catch {}
    const m = current();
    form = m ? loadForm(m) : null;
    renderForm();
  }

  // ---------- 입력 칸 ----------
  let goBtn = null;
  let sizeNote = null;
  // 입력 칸의 모양을 정하는 것들. 이것이 그대로면 목록을 새로 받아도 칸을 다시 만들지 않는다(쓰던 글의 커서와 한글 조합이 끊긴다)
  function formShape() {
    const m = current();
    if (!m) return 'none:' + M.modelsLoaded;
    const s = specOf(m);
    return JSON.stringify([m.id, m.slots, { ...s, feats: [...s.feats] }]);
  }
  // 모양이 달라졌을 때만 다시 만들고, 쓰던 칸으로 초점을 돌려놓는다
  function refreshForm() {
    if (formBox.firstChild && formShape() === shape) return;
    const at = document.activeElement;
    const key = formBox.contains(at) && at.dataset.f;
    const sel = key ? [at.selectionStart, at.selectionEnd] : [];
    renderForm();
    const again = key && formBox.querySelector(`[data-f="${key}"]`);
    if (!again) return;
    again.focus();
    if (sel[0] != null) again.setSelectionRange(...sel);
  }
  function renderForm() {
    shape = formShape();
    clear(formBox);
    goBtn = null;
    const m = current();
    if (!m) {
      formBox.appendChild(
        h(
          'div',
          { class: 'empty form-empty' },
          M.modelsLoaded ? `설치된 ${K.label} 모델이 없습니다.` : '불러오는 중…',
          M.modelsLoaded ? h('div', { style: { marginTop: '12px' } }, h('button', { class: 'btn primary', onClick: () => navigate('home', { kind }) }, '모델 목록으로')) : null
        )
      );
      return;
    }
    if (!form) form = loadForm(m);
    const spec = specOf(m);
    const { d, lim, feats, canInit, needInit, canRef, sound, fixedSteps } = spec;
    const isEdit = editing(spec);
    const mult = lim.sizeMultiple || 8;
    // LoRA 를 받는 모델에만 칸을 보인다
    const loraUi = feats.has('lora')
      ? loraField({
          get: () => (Array.isArray(form.loras) ? form.loras : []),
          set: (list) => {
            form.loras = list;
            saveForm();
          },
          highNoise: feats.has('high_noise'),
        })
      : null;
    const field = (label, control, hint) => h('label', { class: 'fld' }, h('span', { class: 'fld-label' }, label), control, hint ? h('span', { class: 'fld-hint' }, hint) : null);
    const numInput = (key, { min, max, step = 1, width = 84, placeholder = '', onDone = null } = {}) =>
      h('input', {
        class: 'input num',
        type: 'number',
        min,
        max,
        step,
        placeholder,
        value: form[key],
        style: { width: width + 'px' },
        'data-f': key,
        onInput: (e) => {
          form[key] = e.target.value === '' ? '' : Number(e.target.value);
          saveForm();
          if (onDone) onDone(false);
        },
        onChange: () => onDone && onDone(true),
      });

    // Ctrl + Enter: 글 칸 어디에서나 만들기 시작
    const goByKey = (e) => {
      if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      if (!e.repeat && !goBtn.disabled) go();
    };
    // 무엇을 만들지
    const prompt = h('textarea', {
      class: 'input prompt',
      rows: 5,
      placeholder: isEdit && (spec.editOnly || refImages.length) ? '무엇을 바꿀지 적어 주세요. 예: 얼굴과 구도는 그대로 두고 옷만 검은 재킷으로 바꿔 줘' : isVideo ? '만들 영상을 적어 주세요. 예: 노을 지는 바닷가를 천천히 걷는 강아지, 카메라가 따라간다' : '만들 그림을 적어 주세요. 예: 눈 덮인 산장, 창문에 따뜻한 불빛, 사진',
      'data-f': 'prompt',
      onInput: (e) => {
        form.prompt = e.target.value;
        saveForm();
        syncGo();
        syncLang();
      },
      onKeydown: goByKey,
    });
    prompt.value = form.prompt;
    // 한글을 모르는 모델에 한글로 적으면 엉뚱한 그림이 나온다 — 모델이 나쁜 것으로 오해하기 쉬워서 그 자리에서 알린다
    const langHint = h('div', { class: 'note warn lang-note', hidden: true }, '이 모델은 한글을 알아듣지 못해 엉뚱한 그림이 나옵니다. 영어로 적어 주세요.');
    const syncLang = () => (langHint.hidden = !(spec.english && /[ㄱ-ㅎㅏ-ㅣ가-힣]/.test(form.prompt || '')));
    syncLang();
    const negative = h('textarea', {
      class: 'input negative',
      rows: 2,
      placeholder: '나오지 않았으면 하는 것. 예: 흐릿함, 글자, 워터마크',
      'data-f': 'negative',
      onInput: (e) => {
        form.negative = e.target.value;
        saveForm();
      },
      onKeydown: goByKey,
    });
    negative.value = form.negative;
    const negHint = h('span', { class: 'fld-hint' });
    const syncNegHint = () => {
      negHint.textContent = Number(form.fast && spec.fast ? spec.fast.cfg : form.cfg) <= 1 ? '이 설정(CFG 1 이하)에서는 "빼고 싶은 것"이 듣지 않습니다.' : '';
    };

    // 크기
    const wIn = numInput('width', { min: 64, max: 4096, step: mult, onDone: (done) => done && fixSize() });
    const hIn = numInput('height', { min: 64, max: 4096, step: mult, onDone: (done) => done && fixSize() });
    sizeNote = h('span', { class: 'fld-hint' });
    const presetBox = h('div', { class: 'chips' });
    const drawPresets = () => {
      clear(presetBox);
      for (const p of sizePresets(d, mult, kind)) {
        presetBox.appendChild(
          h(
            'button',
            {
              class: 'chip toggle' + (Number(form.width) === p.w && Number(form.height) === p.h ? ' on' : ''),
              type: 'button',
              title: `${p.w}×${p.h}`,
              onClick: () => {
                form.width = p.w;
                form.height = p.h;
                wIn.value = p.w;
                hIn.value = p.h;
                saveForm();
                drawPresets();
                syncSizeNote();
              },
            },
            p.label
          )
        );
      }
    };
    const syncSizeNote = () => {
      const big = Number(form.width) * Number(form.height) > d.width * d.height * 1.6;
      sizeNote.textContent = big ? '기본 크기보다 많이 큽니다. 느려지거나 메모리가 모자랄 수 있습니다.' : `${mult}의 배수로 맞춥니다.`;
    };
    function fixSize() {
      form.width = snapTo(clamp(Number(form.width) || d.width, 64, 4096), mult);
      form.height = snapTo(clamp(Number(form.height) || d.height, 64, 4096), mult);
      wIn.value = form.width;
      hIn.value = form.height;
      saveForm();
      drawPresets();
      syncSizeNote();
    }
    drawPresets();
    syncSizeNote();

    // 시작 그림
    let initBox = null;
    if (canInit && !isEdit) {
      initBox = h('div', { class: 'init-box' });
      const fileIn = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', style: { display: 'none' }, onChange: (e) => takeFile(e.target.files && e.target.files[0]) });
      const takeFile = async (file) => {
        try {
          initImage = await readImageFile(file);
          // 그림의 비율에 맞춰 크기를 고른다(넓이는 그대로)
          const img = await loadImage(initImage);
          const area = Number(form.width) * Number(form.height) || d.width * d.height;
          const r = img.naturalWidth / img.naturalHeight;
          form.width = snapTo(clamp(Math.sqrt(area * r), 64, 4096), mult);
          form.height = snapTo(clamp(Math.sqrt(area / r), 64, 4096), mult);
          wIn.value = form.width;
          hIn.value = form.height;
          saveForm();
          drawPresets();
          syncSizeNote();
        } catch (e) {
          toast(e.message, 'error', 5000);
        }
        fileIn.value = '';
        drawInit();
        syncGo();
      };
      const drawInit = () => {
        clear(initBox);
        initBox.appendChild(fileIn);
        if (initImage) {
          initBox.appendChild(
            h(
              'div',
              { class: 'init-have' },
              h('img', { src: initImage, alt: '시작 그림' }),
              h(
                'div',
                { class: 'init-side' },
                isVideo ? h('div', { class: 'fld-hint' }, '이 그림에서 시작하는 영상을 만듭니다. 만들 크기에 맞게 가운데를 잘라 씁니다.') : h('div', { class: 'fld-hint' }, '이 그림을 바탕으로 다시 그립니다. 만들 크기에 맞게 가운데를 잘라 씁니다.'),
                h('div', { class: 'fld-hint' }, KEEP_HINT),
                h(
                  'button',
                  {
                    class: 'btn small',
                    type: 'button',
                    onClick: () => {
                      initImage = '';
                      drawInit();
                      syncGo();
                    },
                  },
                  icon('close', 13),
                  '그림 빼기'
                )
              )
            )
          );
          if (!isVideo) {
            const val = h('span', { class: 'range-val' }, Math.round(form.strength * 100) + '%');
            initBox.appendChild(
              field(
                '바꾸는 정도',
                h(
                  'div',
                  { class: 'range-row' },
                  h('input', {
                    type: 'range',
                    min: 5,
                    max: 100,
                    step: 5,
                    value: Math.round(form.strength * 100),
                    'data-f': 'strength',
                    onInput: (e) => {
                      form.strength = Number(e.target.value) / 100;
                      val.textContent = e.target.value + '%';
                      saveForm();
                    },
                  }),
                  val
                ),
                '낮으면 원래 그림에 가깝고, 높으면 많이 바뀝니다.'
              )
            );
          }
        } else {
          initBox.appendChild(
            h(
              'button',
              {
                class: 'drop',
                type: 'button',
                'data-act': 'pick-init',
                onClick: () => fileIn.click(),
                onDragover: (e) => {
                  e.preventDefault();
                  e.currentTarget.classList.add('over');
                },
                onDragleave: (e) => e.currentTarget.classList.remove('over'),
                onDrop: (e) => {
                  e.preventDefault();
                  e.currentTarget.classList.remove('over');
                  takeFile(e.dataTransfer.files && e.dataTransfer.files[0]);
                },
              },
              icon('upload', 16),
              needInit ? '시작 그림 고르기 (필요)' : '시작 그림 고르기 (선택)',
              h('span', { class: 'drop-sub' }, '여기에 끌어다 놓거나, 복사한 그림을 붙여 넣어도 됩니다')
            )
          );
        }
      };
      drawInit();
      initBox._take = takeFile;
    }

    // 참고 그림: 그림 속 인물 · 물건을 영상에 등장시킨다(MiniMax H3 Ref2VA). 글에서 <Picture 1> 처럼 부른다.
    // 이미지에서는 "고칠 그림"이다: 모델이 그림을 읽고, 적은 대로 고친다.
    let refBox = null;
    const maxRefs = spec.maxRefs;
    const tagged = isVideo || !!lim.refTag; // 글에서 <Picture 1> 처럼 부르는 모델
    if (canRef || isEdit) {
      refBox = h('div', { class: 'init-box', 'data-box': 'refs' });
      const refIn = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true, style: { display: 'none' }, onChange: (e) => takeRefs(e.target.files) });
      const takeRefs = async (files) => {
        for (const file of Array.from(files || [])) {
          if (refImages.length >= maxRefs) {
            toast(`${isEdit ? '그림은' : '참고 그림은'} ${maxRefs}장까지 넣을 수 있습니다.`, 'error', 4000);
            break;
          }
          try {
            const src = await shrinkImage(await readImageFile(file), isEdit ? 1536 : 1024);
            if (isEdit && !refImages.length) await sizeLike(src); // 고칠 그림의 비율 그대로 만든다
            refImages.push(src);
          } catch (e) {
            toast(e.message, 'error', 5000);
          }
        }
        refIn.value = '';
        drawRefs();
        syncGo();
      };
      const sizeLike = async (src) => {
        const img = await loadImage(src);
        const r = img.naturalWidth / img.naturalHeight;
        const area = d.width * d.height;
        form.width = snapTo(clamp(Math.sqrt(area * r), 64, 4096), mult);
        form.height = snapTo(clamp(Math.sqrt(area / r), 64, 4096), mult);
        wIn.value = form.width;
        hIn.value = form.height;
        saveForm();
        drawPresets();
        syncSizeNote();
      };
      const insertTag = (n) => {
        const tag = `<Picture ${n}>`;
        prompt.setRangeText(tag, prompt.selectionStart, prompt.selectionEnd, 'end');
        form.prompt = prompt.value;
        saveForm();
        syncGo();
        prompt.focus();
      };
      const drawRefs = () => {
        clear(refBox);
        refBox.appendChild(refIn);
        if (spec.noVision) {
          // 예전 버전에서 설치한 모델: 그림을 읽는 파일이 없다
          const part = itemOf(m).parts.find((p) => p.slot === 'llm_vision');
          const st = M.pulls.get(m.id);
          refBox.appendChild(
            h(
              'div',
              { class: 'note warn vision-missing' },
              h('div', null, st ? `빠진 파일을 받는 중… ${Math.floor(st.percent || 0)}%` : `이 모델로 그림을 고치려면 파일 하나(${fmtBytes(part.size)})가 더 필요합니다. 나머지는 이미 있어서 이것만 받습니다.`),
              st ? null : h('button', { class: 'btn small primary', type: 'button', 'data-act': 'get-vision', onClick: () => installMediaModel(m.family, m.quant) }, icon('download', 13), '빠진 파일 받기')
            )
          );
          return;
        }
        if (refImages.length) {
          refBox.appendChild(
            h(
              'div',
              { class: 'ref-list' },
              refImages.map((src, i) =>
                h(
                  'div',
                  { class: 'ref-item', 'data-ref': i + 1 },
                  h('img', { src, alt: `${isEdit ? '고칠' : '참고'} 그림 ${i + 1}` }),
                  tagged ? h('button', { class: 'ref-tag', type: 'button', title: '눌러서 글에 이 이름을 넣습니다', onClick: () => insertTag(i + 1) }, `<Picture ${i + 1}>`) : refImages.length > 1 ? h('span', { class: 'ref-tag' }, `그림 ${i + 1}`) : null,
                  h(
                    'button',
                    {
                      class: 'ref-del',
                      type: 'button',
                      title: '이 그림 빼기',
                      onClick: () => {
                        refImages.splice(i, 1);
                        drawRefs();
                        syncGo();
                      },
                    },
                    icon('close', 11)
                  )
                )
              )
            )
          );
        }
        if (refImages.length) refBox.appendChild(h('span', { class: 'fld-hint' }, KEEP_HINT));
        if (refImages.length < maxRefs) {
          refBox.appendChild(
            h(
              'button',
              {
                class: 'drop',
                type: 'button',
                'data-act': 'pick-ref',
                onClick: () => refIn.click(),
                onDragover: (e) => {
                  e.preventDefault();
                  e.currentTarget.classList.add('over');
                },
                onDragleave: (e) => e.currentTarget.classList.remove('over'),
                onDrop: (e) => {
                  e.preventDefault();
                  e.currentTarget.classList.remove('over');
                  takeRefs(e.dataTransfer.files);
                },
              },
              icon('upload', 16),
              isEdit ? (refImages.length ? `그림 더 넣기 (${refImages.length}/${maxRefs})` : spec.editOnly ? '고칠 그림 고르기 (필요)' : '고칠 그림 고르기 (선택)') : refImages.length ? `참고 그림 더 넣기 (${refImages.length}/${maxRefs})` : '참고 그림 고르기 (선택)',
              h('span', { class: 'drop-sub' }, '여기에 끌어다 놓거나, 복사한 그림을 붙여 넣어도 됩니다')
            )
          );
        }
        if (isEdit) {
          refBox.appendChild(h('span', { class: 'fld-hint' }, (refImages.length ? '위의 칸에 무엇을 바꾸고 무엇을 남길지 적으세요. 예: 얼굴과 구도는 그대로 두고 옷만 검은 재킷으로 바꿔 줘' : '그림을 넣으면 적은 대로 그 그림을 고칩니다. 넣지 않으면 새로 그립니다.') + (tagged && refImages.length ? ' 그림은 글에서 <Picture 1> 처럼 부릅니다.' : '')));
          return;
        }
        refBox.appendChild(h('span', { class: 'fld-hint' }, '그림 속 인물 · 물건을 영상에 등장시킵니다. 글에서 <Picture 1>, <Picture 2> 처럼 불러 주세요. 예: <Picture 1> 의 여자가 카페에서 커피를 마신다'));
      };
      drawRefs();
      refBox._take = (file) => takeRefs([file]);
      refBox._draw = drawRefs;
    }
    // 두 방식을 다 할 수 있는 모델: 어느 쪽인지 고른다
    const modeBox =
      spec.canEdit && canInit && !spec.editOnly
        ? h(
            'div',
            { class: 'chips edit-mode' },
            [
              ['edit', '말로 고치기', '그림을 읽고 시킨 것만 바꿉니다.'],
              ['init', '밑그림으로 다시 그리기', '그림을 흐리게 만든 뒤 그 위에 새로 그립니다. 구도만 빌리고 싶을 때 씁니다.'],
            ].map(([v, t, tip]) =>
              h(
                'button',
                {
                  class: 'chip toggle' + ((v === 'edit') === isEdit ? ' on' : ''),
                  type: 'button',
                  title: tip,
                  'data-mode': v,
                  onClick: () => {
                    form.mode = v;
                    saveForm();
                    renderForm();
                  },
                },
                t
              )
            )
          )
        : null;

    // 품질: 단계 수를 세 가지로(값은 [자세히]의 단계 칸과 같다). 미리보기가 되는 모델이면 그것까지 넷
    const qualityBox = spec.quality && !fixedSteps ? h('div', { class: 'chips', 'data-box': 'quality' }) : null;
    const fastNote = h('div', { class: 'contents' });
    const setQuality = (fast, n) => {
      fastFor = '';
      form.fast = fast;
      if (!fast) form.steps = n;
      saveForm();
      formBox._quality();
    };
    const drawQuality = () => {
      if (!qualityBox) return;
      const chip = (id, label, on, title, onClick) => h('button', { class: 'chip toggle' + (on ? ' on' : ''), type: 'button', title, 'data-quality': id, onClick }, label);
      patch(
        qualityBox,
        spec.fast ? chip('fast', `미리보기 · ${spec.fast.steps}단계`, form.fast, '아주 빨리 대강의 결과를 봅니다. 세부는 떨어지니, 마음에 들면 표준이나 높음으로 다시 만드세요.', pickFast) : null,
        ['빠르게', '표준', '높음'].map((t, i) => chip(spec.quality[i], `${t} · ${spec.quality[i]}단계`, !form.fast && Number(form.steps) === spec.quality[i], '', () => setQuality(false, spec.quality[i])))
      );
      drawFastNote();
    };
    const drawFastNote = () => {
      patch(fastNote, fastPull ? h('div', { class: 'note info fast-pull' }, h('span', { class: 'grow' }, `미리보기에 쓰는 파일을 받는 중… ${Math.floor(fastPull.percent || 0)}%`), h('button', { class: 'btn small', type: 'button', onClick: () => api.media.cancelLoraImport().catch(() => {}) }, '취소')) : null);
    };
    // 미리보기: 단계 수를 크게 줄여 주는 LoRA 를 쓴다. 처음 누르면 그 파일을 받을지 묻는다
    async function pickFast() {
      if (fastPull) return;
      if (!(M.loras || []).some((l) => l.file.toLowerCase() === spec.fast.file.toLowerCase())) {
        const ok = await confirmDialog({ title: '빠른 미리보기', message: `${spec.fast.steps}단계 만에 대강의 결과를 보여 줍니다. 여기에 쓰는 파일 하나(${fmtBytes(spec.fast.size)})를 처음 한 번 받아야 합니다.`, confirmLabel: '받기' });
        if (!ok) return;
        fastFor = m.id;
        try {
          const r = await api.media.importLoraHF(spec.fast.spec);
          if (r.cancelled) return;
          await refreshMediaLoras();
        } catch (e) {
          return toast('받지 못했습니다: ' + e.message, 'error', 7000);
        }
        if (fastFor !== m.id || (current() || {}).id !== m.id) return; // 받는 사이에 다른 품질이나 모델로 바꿨다
      }
      setQuality(true);
    }

    // 자세히
    const seedIn = numInput('seed', { min: 0, max: 2147483646, width: 150, placeholder: '무작위' });
    const sampler = h(
      'select',
      {
        class: 'select',
        'data-f': 'sampler',
        onChange: (e) => {
          form.sampler = e.target.value;
          saveForm();
        },
      },
      h('option', { value: '', selected: !form.sampler }, '모델 기본값' + (d.sampler ? ` (${d.sampler})` : '')),
      SAMPLERS.map((s) => h('option', { value: s, selected: form.sampler === s }, s))
    );
    const secondsNote = h('span', { class: 'fld-hint' });
    const syncSeconds = () => {
      if (!isVideo) return;
      const step = lim.frameStep || 1;
      const off = lim.frameOffset || 0;
      const want = Math.max(1, Number(form.frames) || d.frames || 33);
      const frames = Math.max(off || 1, Math.ceil((want - off) / step) * step + off);
      const fps = lim.fixedFps || Number(form.fps) || d.fps || 16;
      secondsNote.textContent = `${frames}프레임 = 약 ${(frames / fps).toFixed(1)}초` + (step > 1 ? ` (이 모델은 ${step}의 배수 + ${off} 프레임만 만듭니다)` : '');
    };
    const moreBox = h(
      'details',
      {
        class: 'more',
        open: !!form.more,
        onToggle: (e) => {
          form.more = e.target.open;
          saveForm();
        },
      },
      h('summary', null, '자세히'),
      h(
        'div',
        { class: 'more-grid' },
        fixedSteps
          ? field('단계', h('input', { class: 'input num', type: 'number', value: fixedSteps, disabled: true, style: { width: '84px' }, 'data-f': 'steps' }), `이 모델은 ${fixedSteps}단계로 정해져 있습니다.`)
          : field('단계', numInput('steps', { min: 1, max: 200, onDone: drawQuality }), `기본 ${d.steps}. 많을수록 오래 걸립니다.`),
        field('CFG', numInput('cfg', { min: 0, max: 30, step: 0.5, onDone: syncNegHint }), `기본 ${d.cfg}. 글을 얼마나 따를지.`),
        field('시드', h('div', { class: 'seed-row' }, seedIn, h('button', { class: 'icon-btn', type: 'button', title: '무작위로', onClick: () => ((form.seed = ''), (seedIn.value = ''), saveForm()) }, icon('dice', 16))), '같은 시드와 설정이면 같은 결과가 나옵니다.'),
        field('샘플러', sampler)
      )
    );

    // 미리보기에서는 단계와 CFG 가 정해져 있다
    function syncFast() {
      const on = !!(spec.fast && form.fast);
      for (const k of ['steps', 'cfg']) {
        const el = moreBox.querySelector(`[data-f=${k}]`);
        if (!el || fixedSteps) continue;
        el.disabled = on;
        el.value = on ? spec.fast[k] : form[k];
      }
      syncNegHint();
    }

    // 만들기 단추. 만드는 중에 또 누르면 대기열에 들어간다
    goBtn = h('button', { class: 'btn primary block go', type: 'button', 'data-act': 'go', onClick: () => go() });
    const goHint = h('div', { class: 'fld-hint center' }, 'Ctrl + Enter 로도 시작합니다');

    const scroll = h('div', { class: 'form-scroll' });
    add(
      scroll,
      field(isVideo ? '만들 영상' : isEdit && (spec.editOnly || refImages.length) ? '어떻게 고칠까요' : '만들 그림', prompt),
      langHint,
      // 고치기만 하는 모델은 그림이 먼저다
      ...(spec.editOnly && refBox ? [h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, '고칠 그림'), refBox)] : []),
      h('label', { class: 'fld' }, h('span', { class: 'fld-label' }, '빼고 싶은 것'), negative, negHint),
      ...(initBox ? [h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, modeBox ? '그림 넣기' : '시작 그림'), modeBox, initBox)] : []),
      ...(refBox && !spec.editOnly ? [h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, isEdit ? '그림 넣기' : '참고 그림'), isEdit ? modeBox : null, refBox)] : []),
      ...(qualityBox ? [h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, '품질'), qualityBox, fastNote, h('span', { class: 'fld-hint' }, '단계가 많을수록 세부가 살아나고, 그만큼 오래 걸립니다.'))] : []),
      h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, '크기'), presetBox, h('div', { class: 'size-row' }, wIn, h('span', { class: 'x' }, '×'), hIn, h('span', { class: 'unit' }, '픽셀')), sizeNote),
      isVideo
        ? h(
            'div',
            { class: 'fld' },
            h('span', { class: 'fld-label' }, '길이'),
            h(
              'div',
              { class: 'size-row' },
              numInput('frames', { min: 1, max: 721, onDone: syncSeconds }),
              h('span', { class: 'unit' }, '프레임'),
              lim.fixedFps ? h('span', { class: 'unit' }, `· 초당 ${lim.fixedFps}장 고정`) : [numInput('fps', { min: 1, max: 60, width: 68, onDone: syncSeconds }), h('span', { class: 'unit' }, '장/초')]
            ),
            secondsNote
          )
        : field('장수', numInput('count', { min: 1, max: MAX_COUNT, width: 84 }), '몇 장이든 됩니다. 시드를 하나씩 올려 가며 한 장씩 만들고, 도중에 멈췄다가 이어갈 수 있습니다.'),
      isVideo
        ? field(
            '파일 형식',
            h(
              'select',
              {
                class: 'select',
                'data-f': 'format',
                onChange: (e) => {
                  form.format = e.target.value;
                  saveForm();
                },
              },
              [
                ['auto', sound ? '자동 (AVI · 소리 포함)' : '자동 (WebM)'],
                ['webm', 'WebM' + (sound ? ' · 소리 없음' : '')],
                ['mp4', 'MP4' + (sound ? ' · 소리 포함' : '')],
                ['avi', 'AVI' + (sound ? ' · 소리 포함' : '')],
                ['webp', '움직이는 WebP' + (sound ? ' · 소리 없음' : '')],
              ].map(([v, t]) => h('option', { value: v, selected: (VIDEO_FORMATS.includes(form.format) ? form.format : 'auto') === v }, t))
            ),
            sound
              ? '이 모델은 소리도 함께 만듭니다. 소리는 AVI 와 MP4 에만 담깁니다. MP4 는 이 PC 에 FFmpeg 가 설치되어 있어야 만들 수 있습니다.'
              : '자동이면 앱 안에서 바로 재생되는 WebM 으로 만듭니다. MP4 는 이 PC 에 FFmpeg 가 설치되어 있어야 만들 수 있습니다.'
          )
        : null,
      loraUi ? loraUi.el : null,
      moreBox
    );
    add(formBox, scroll, h('div', { class: 'form-foot' }, goBtn, goHint));
    formBox._init = initBox || refBox; // 붙여 넣은 그림이 갈 곳
    formBox._refs = refBox;
    formBox._lora = loraUi;
    formBox._quality = () => {
      drawQuality();
      syncFast();
    };
    formBox._quality();
    formBox._fastNote = drawFastNote;
    syncSeconds();
    syncGo();
  }

  // ---------- 만들기 ----------
  const job = () => M.job;
  const running = () => !!(job() && job().status === 'running');

  function syncGo() {
    if (!goBtn) return;
    const e = engine();
    const m = current();
    const s = m && specOf(m);
    const noPic = s && s.editOnly && !refImages.length;
    const need = s && ((s.needInit && !initImage) || noPic);
    const ready = e && e.state === 'ready';
    const wait = queued(); // 만드는 중이거나 기다리는 것이 있다: 그 뒤에 선다
    goBtn.disabled = !ready || !form || !String(form.prompt || '').trim() || !!need;
    goBtn.title = !ready ? '엔진을 먼저 내려받아야 합니다' : noPic ? '고칠 그림을 먼저 넣어 주세요' : need ? '이 모델은 시작 그림이 있어야 합니다' : wait ? '지금 것이 끝나면 이어서 만듭니다' : '';
    clear(goBtn).append(icon(wait ? 'plus' : 'wand', 15), wait ? '대기열에 넣기' : s && editing(s) && refImages.length && !s.noVision ? '그림 고치기' : K.make);
  }

  async function start() {
    const m = current();
    if (!m || !form) return;
    if (!String(form.prompt || '').trim()) return toast('무엇을 만들지 적어 주세요.', 'error');
    const spec = specOf(m);
    const { d, lim, fixedSteps, canRef, maxRefs } = spec;
    const isEdit = editing(spec);
    const mult = lim.sizeMultiple || 8;
    const width = snapTo(clamp(Number(form.width) || d.width, 64, 4096), mult);
    const height = snapTo(clamp(Number(form.height) || d.height, 64, 4096), mult);
    const count = isVideo ? 1 : clamp(Math.round(Number(form.count)) || 1, 1, MAX_COUNT);
    const payload = {
      model: m.id,
      prompt: form.prompt,
      negative: form.negative,
      width,
      height,
      steps: fixedSteps || Number(form.steps) || d.steps,
      cfg: form.cfg === '' ? d.cfg : Number(form.cfg),
      seed: form.seed === '' || form.seed == null ? -1 : Math.floor(Number(form.seed)),
      sampler: form.sampler || '',
      fast: !!(spec.fast && form.fast),
    };
    if (isVideo) Object.assign(payload, { frames: Number(form.frames) || d.frames, fps: Number(form.fps) || d.fps, format: VIDEO_FORMATS.includes(form.format) ? form.format : 'auto' });
    else Object.assign(payload, { count, strength: form.strength });
    if ((canRef || (isEdit && !spec.noVision)) && refImages.length) payload.refImages = refImages.slice(0, maxRefs);
    if (spec.feats.has('lora') && Array.isArray(form.loras) && form.loras.length) payload.loras = form.loras;
    try {
      goBtn.disabled = true;
      if (initImage && !isEdit) payload.initImage = await fitImage(initImage, width, height);
      const r = await api.media.generate(payload);
      Object.assign(M, { job: r.job, queue: r.queue });
      store.emit('media:job');
      tellQueued(r, count);
    } catch (e) {
      toast(String(e.message || e), 'error', 7000);
      syncGo();
    }
  }
  const go = once(start);

  // ---------- 지금 만드는 것 ----------
  let elapsedEl = null;
  let shown = ''; // 지금 보이는 것(만드는 중이면 'running')
  function renderNow() {
    patch(bannerBox, engineBanner(K));
    patch(queueBox, queueView());
    const j = job();
    if (running()) {
      if (shown !== 'running') clear(resultBox);
      shown = 'running';
      patch(resultBox, runningView(j));
      elapsedEl = resultBox.querySelector('.now-time');
      return;
    }
    // 방금 만든 영상은 재생 중일 수 있다: 달라진 것이 없으면 그대로 둔다
    const key = JSON.stringify(j ? [j.id, j.status, (j.outputs || []).map((o) => o.id)] : null);
    if (key === shown) return;
    shown = key;
    elapsedEl = null;
    add(clear(resultBox), endedView(j));
  }

  function runningView(j) {
    const pct = Math.max(0, Math.min(100, j.percent || 0));
    const other = j.kind !== kind ? ` (${kindOf(j.kind) ? kindOf(j.kind).label : j.kind})` : '';
    return h(
      'div',
      { class: 'now-run' },
      h('div', { class: 'now-pic' + (j.preview ? '' : ' blank'), style: j.params && j.params.width ? { aspectRatio: `${j.params.width} / ${j.params.height}` } : null }, j.preview ? h('img', { src: j.preview, alt: '미리 보기' }) : h('span', { class: 'spinner big' })),
      h(
        'div',
        { class: 'now-info' },
        h('div', { class: 'now-stage' }, `${j.text || '준비 중'}` + (j.steps ? ` ${j.step}/${j.steps}` : '') + other),
        h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: { width: pct + '%' } })),
        h('div', { class: 'now-sub' }, `${j.modelName} · `, h('span', { class: 'now-time' }, fmtDuration(Date.now() - j.startedAt)), h('span', { class: 'now-batch' }, batchText(j).map((t) => ' · ' + t))),
        h('div', { class: 'now-prompt' }, (j.params && j.params.prompt) || ''),
        runButtons()
      )
    );
  }

  // 만들고 있지 않을 때: 안내 · 실패한 까닭 · 방금 만든 것
  function endedView(j) {
    if (!j) return h('div', { class: 'now-empty' }, icon(K.icon, 30), h('div', null, isVideo ? '왼쪽에 만들 영상을 적고 [영상 만들기]를 누르세요.' : '왼쪽에 만들 그림을 적고 [이미지 만들기]를 누르세요.'), h('div', { class: 'muted' }, '만드는 중에 또 누르면 대기열에 들어가 차례로 만듭니다. 만드는 동안에는 대화 모델이 메모리에서 내려갑니다.'));
    const b = j.batch || {};
    const made = j.kind === kind ? j.outputs || [] : [];
    const banner = (cls, text) => h('div', { class: 'banner ' + cls }, h('div', null, text));
    const these = (n) => fmtNum(n) + (K.unit === '장' ? '장은' : '개는');
    const note =
      j.status === 'error'
        ? h('div', { class: 'banner bad' }, h('div', null, h('strong', null, '만들지 못했습니다. '), j.error || '알 수 없는 오류'), j.kind === kind ? h('button', { class: 'btn', onClick: () => go() }, icon('refresh', 14), '다시 시도') : null)
        : j.status === 'cancelled'
        ? banner('info', '만들기를 중지했습니다.' + (b.done ? ` 그 전에 만든 ${these(b.done)} 그대로 있습니다.` : ''))
        : b.failed
        ? banner('warn', `${these(b.failed)} 만들지 못했습니다. ${b.error || ''}`)
        : null;
    if (!made.length) return note;
    // 고친 그림 한 장이면 원본과 나란히 보여 준다
    const one = made.length === 1 && sourcesOf(made[0]).length ? made[0] : null;
    const many = b.total > 4; // 여럿이면 마지막 넷만 보여 준다(media/queue.js)
    return [
      note,
      one ? compareEl(one, () => enlarge(one)) : h('div', { class: 'now-done' + (made.length === 1 ? ' one' : many ? ' many' : '') }, made.map((o) => h('button', { class: 'now-out', type: 'button', title: '크게 보기', onClick: () => enlarge(o) }, mediaEl(o, { big: true, controls: o.ext !== 'avi' })))),
      h('div', { class: 'now-cap' }, `${j.modelName} · ${fmtDuration(j.endedAt - j.startedAt)} 걸림 · ` + (many ? `${fmtNum(b.done)}장을 만들었습니다. 모두 아래 목록에 있습니다.` : `시드 ${made.map((o) => o.seed).join(', ')}`)),
    ];
  }

  // ---------- 원본과 비교 ----------
  const sourcesOf = (o) => (o.kind === 'image' ? (o.sources || []).filter((s) => s.role !== 'end') : []);
  // 넣었던 그림과 결과를 나란히. onOpen: 결과를 눌렀을 때(없으면 누를 수 없다)
  function compareEl(o, onOpen) {
    const pics = sourcesOf(o);
    const left = h('img', { src: pics[0].url, alt: '원본' });
    const choose = h('span', { class: 'contents' });
    const pick = (n) => {
      left.src = pics[n].url;
      if (pics.length > 1) patch(choose, pics.map((_, i) => h('button', { class: 'chip toggle' + (i === n ? ' on' : ''), type: 'button', title: `그림 ${i + 1}`, onClick: () => pick(i) }, String(i + 1))));
    };
    pick(0);
    const result = h('img', { src: o.url, alt: o.prompt || '결과' });
    return h('div', { class: 'compare' }, h('figure', null, left, h('figcaption', null, '원본', choose)), h('figure', null, onOpen ? h('button', { class: 'now-out', type: 'button', title: '크게 보기', onClick: onOpen }, result) : result, h('figcaption', null, '결과')));
  }

  // ---------- 만든 것들 ----------
  // big: 크게(자동 재생), controls: 재생 막대, sound: 소리를 켠 채 시작(크게 보기 창에서만)
  function mediaEl(o, { big = false, controls = true, sound = false } = {}) {
    if (o.kind === 'video' && o.ext === 'avi') {
      // AVI 는 Chromium 이 재생하지 못한다: 작게는 첫 장면만, 크게는 앱이 직접 풀어 재생한다
      if (big) return aviPlayer(o, { controls, muted: !sound });
      return o.posterUrl ? h('img', { src: o.posterUrl, alt: o.prompt || '', loading: 'lazy' }) : h('div', { class: 'no-play' }, icon('video', 18), 'AVI');
    }
    if (o.kind === 'video') {
      const noPlay = (el) => el.replaceWith(h('div', { class: 'no-play' }, icon('video', big ? 26 : 18), big ? '이 형식은 앱에서 재생하지 못합니다. [폴더에서 보기]로 열어 보세요.' : '재생 안 됨'));
      if (o.ext === 'webp') {
        const im = h('img', { src: o.url, alt: o.prompt || '', loading: 'lazy' });
        im.addEventListener('error', () => noPlay(im));
        return im;
      }
      const v = h('video', { src: o.url, loop: true, playsinline: true, preload: 'metadata' });
      v.muted = !(sound && o.sound);
      if (big) {
        v.autoplay = true;
        v.controls = controls;
      } else {
        v.addEventListener('mouseenter', () => v.play().catch(() => {}));
        v.addEventListener('mouseleave', () => v.pause());
      }
      v.addEventListener('error', () => noPlay(v));
      return v;
    }
    return h('img', { src: big ? o.url : o.thumbUrl, alt: o.prompt || '', loading: 'lazy' });
  }

  // 목록의 한 칸
  function thumbOf(o, { check, star, tags }) {
    return h(
      'div',
      { class: 'thumb gal-open' },
      h('button', { class: 'thumb-open', type: 'button', title: (o.prompt || '').slice(0, 300) }, mediaEl(o)),
      check,
      star,
      tags,
      o.kind === 'video' && o.seconds ? h('span', { class: 'thumb-badge' }, icon('play', 10), `${o.seconds.toFixed(1)}초`) : null,
      o.kind === 'video' && o.sound ? h('span', { class: 'thumb-badge left', title: '소리가 들어 있습니다' }, icon('wave', 10), '소리') : null
    );
  }

  // 휴지통으로 가거나 지워진 것은 "방금 만든 것"에서도 뺀다
  function gone(ids) {
    if (!M.job || !(M.job.outputs || []).some((o) => ids.includes(o.id))) return;
    M.job = { ...M.job, outputs: M.job.outputs.filter((o) => !ids.includes(o.id)) };
    renderNow();
  }

  // ---------- 크게 보기 ----------
  const compareOn = () => localStorage.getItem('viewer:compare') !== 'off';
  function enlarge(o) {
    openViewer(o, { gallery, content: contentOf });
  }

  function contentOf(o, { close, wide, redraw }) {
    const pics = sourcesOf(o);
    const both = pics.length > 0 && compareOn();
    const setBoth = (on) => {
      localStorage.setItem('viewer:compare', on ? 'on' : 'off');
      redraw();
    };
    const inputs = o.kind === 'video' && o.sources ? h('span', { class: 'src-list' }, o.sources.map((s) => h('img', { src: s.url, alt: '넣은 그림' }))) : o.refs ? `${o.refs}장` : '';
    wide(both);
    return {
      media: () => (both ? compareEl(o) : mediaEl(o, { big: true, sound: true })),
      info: [
        h('div', { class: 'viewer-prompt' }, o.prompt || ''),
        o.negative ? h('div', { class: 'viewer-neg' }, '빼고 싶은 것: ' + o.negative) : null,
        pics.length ? h('div', { class: 'seg', role: 'group', 'aria-label': '보는 방법' }, h('button', { class: 'seg-btn' + (both ? ' on' : ''), type: 'button', 'data-act': 'compare', onClick: () => setBoth(true) }, icon('compare', 13), '원본과 나란히'), h('button', { class: 'seg-btn' + (both ? '' : ' on'), type: 'button', 'data-act': 'only', onClick: () => setBoth(false) }, '결과만')) : null,
        h(
          'div',
          { class: 'vrows' },
          row('모델', `${o.modelName || ''}${o.quant ? ' · ' + o.quant : ''}`),
          row('크기', o.width ? `${o.width}×${o.height}` : ''),
          row('길이', o.frames ? `${o.frames}프레임 · ${o.fps}장/초 · ${(o.seconds || 0).toFixed(1)}초` : ''),
          row('소리', o.kind === 'video' && o.sound ? '있음' : ''),
          row(o.kind === 'image' || o.task === 'i2v' ? '넣은 그림' : '참고 그림', inputs),
          row('단계 · CFG', o.steps ? `${o.steps} · ${o.cfg}` + (o.fast ? ' (빠른 미리보기)' : '') : ''),
          row('시드', o.seed),
          row('샘플러', o.sampler),
          row('LoRA', loraText(o.loras)),
          row('걸린 시간', o.elapsedMs ? fmtDuration(o.elapsedMs) : ''),
          row('만든 때', o.createdAt ? `${new Date(o.createdAt).toLocaleString('ko-KR')} (${timeAgo(o.createdAt)})` : ''),
          row('파일', `${o.file} · ${fmtBytes(o.bytes)}`)
        ),
      ],
      actions: [
        o.kind === 'image' && !o.trashedAt ? h('button', { class: 'btn primary', type: 'button', 'data-act': 'edit-this', onClick: () => editThis(o, close) }, icon('edit', 14), '이 그림 고치기') : null,
        h('button', { class: 'btn', type: 'button', 'data-act': 'reuse', onClick: () => reuse(o, close) }, icon('refresh', 14), '이 설정으로 다시'),
        h('button', { class: 'btn', type: 'button', onClick: (e) => copyText(o.prompt || '', e.currentTarget) }, icon('copy', 14), '글 복사'),
      ],
    };
  }

  // 결과를 만들 때 넣었던 그림들 → { refs: [data URL], init: data URL }
  async function picturesOf(o) {
    const out = { refs: [], init: '' };
    for (const s of o.sources || []) {
      const type = /\.jpg$/.test(s.file) ? 'image/jpeg' : /\.webp$/.test(s.file) ? 'image/webp' : 'image/png';
      const src = await readImageFile(new File([await api.media.sourceBytes(o.kind, s.file)], s.file, { type }));
      if (s.role === 'ref') out.refs.push(src);
      else if (s.role === 'init') out.init = src;
    }
    return out;
  }

  // 결과의 설정 · 넣었던 그림을 왼쪽에 그대로 채운다
  async function reuse(o, close) {
    const cur = models().find((x) => x.id === o.model);
    if (!cur) return toast('이 결과를 만든 모델이 지금은 설치되어 있지 않습니다.', 'error');
    const used = o.refs || o.task === 'i2i' || o.task === 'i2v'; // 그림을 넣어 만든 결과인가
    const pics = await picturesOf(o).catch(() => ({ refs: [], init: '' }));
    if (cur.id !== modelId) {
      saveForm();
      modelId = cur.id;
      renderModels();
    }
    form = { ...loadForm(cur), prompt: o.prompt || '', negative: o.negative || '', width: o.width, height: o.height, ...(o.fast ? {} : { steps: o.steps, cfg: o.cfg }), fast: !!o.fast, seed: o.seed, count: 1, sampler: o.sampler || '', mode: o.task === 'i2i' ? 'init' : 'edit', loras: Array.isArray(o.loras) ? o.loras.map((l) => ({ file: l.file, weight: l.weight, highNoise: !!l.highNoise })) : [] };
    if (o.frames) Object.assign(form, { frames: o.frames, fps: o.fps });
    if (o.strength) form.strength = o.strength;
    refImages = pics.refs;
    initImage = pics.init;
    saveForm();
    renderForm();
    close();
    const lost = used && !pics.refs.length && !pics.init;
    toast('이 결과의 설정을 왼쪽에 채웠습니다. ' + (lost ? '넣었던 그림은 남아 있지 않으니 다시 넣어 주세요.' : '시드도 같아서 그대로 만들면 같은 결과가 나옵니다.'), 'ok', 5000);
  }

  // 이 그림을 고칠 그림으로 넣는다. 지금 모델이 고치지 못하는 모델이면 고칠 수 있는 모델로 바꾼다
  async function editThis(o, close) {
    const able = (m) => m && specOf(m).canEdit && !specOf(m).noVision;
    const target = able(current()) ? current() : models().find(able);
    if (!target) return toast('설치된 모델 가운데 그림을 고치는 모델이 없습니다. 이미지 목록의 [제작자 추천]에서 Qwen Image Edit 을 설치하면 됩니다.', 'error', 8000);
    try {
      const bytes = await api.media.outputBytes(o.kind, o.id);
      const src = await readImageFile(new File([bytes], o.file, { type: o.mime || 'image/png' }));
      if (target.id !== modelId) {
        saveForm();
        modelId = target.id;
        renderModels();
      }
      const spec = specOf(target);
      const mult = spec.lim.sizeMultiple || 8;
      const area = spec.d.width * spec.d.height;
      form = { ...loadForm(target), mode: 'edit', prompt: '', seed: '', width: snapTo(Math.sqrt((area * o.width) / o.height), mult), height: snapTo(Math.sqrt((area * o.height) / o.width), mult) };
      refImages = [await shrinkImage(src, 1536)];
      saveForm();
      renderForm();
      close();
      formBox.querySelector('[data-f=prompt]')?.focus();
      toast(`${target.name} 에 이 그림을 넣었습니다. 무엇을 바꿀지 적어 주세요.`, 'ok', 5000);
    } catch (e) {
      toast('그림을 가져오지 못했습니다: ' + e.message, 'error', 6000);
    }
  }

  // 복사한 그림을 붙여 넣으면 그림 칸(시작 그림 · 고칠 그림 · 참고 그림)으로.
  // Excel · Word 에서 복사하면 글과 그림이 함께 온다: 글이 있으면 글을 붙여넣는다
  const onPaste = (e) => {
    const box = formBox._init;
    if (!box || !box._take || !e.clipboardData || e.clipboardData.getData('text/plain')) return;
    const item = [...e.clipboardData.items].find((i) => i.kind === 'file' && /^image\//.test(i.type));
    if (!item) return;
    e.preventDefault();
    box._take(item.getAsFile());
  };
  document.addEventListener('paste', onPaste);

  const unsub = store.subscribe((what) => {
    if (what === 'media:engines') {
      renderStatus();
      renderNow();
      syncGo();
    } else if (what === 'media:models') {
      const had = modelId;
      renderModels();
      if (modelId !== had) form = current() ? loadForm(current()) : null;
      refreshForm(); // 고르던 모델이 없어졌거나, 빠진 파일을 받았다
    } else if (what === 'media:catalog') {
      // 모델의 기본값 · 한계를 이제 알게 됐다: 아직 손대지 않은 칸은 그 값으로
      if (current() && !localStorage.getItem(formKey(modelId)) && formShape() !== shape) form = loadForm(current());
      refreshForm();
    } else if (what === 'media:job' || what === 'media:queue') {
      renderNow();
      syncGo();
    } else if (what === 'media:pulls') {
      if (formBox._refs && formBox._refs._draw && current() && specOf(current()).noVision) formBox._refs._draw(); // 빠진 파일을 받는 진행률
    } else if (what === 'media:loras') {
      if (formBox._lora) formBox._lora.render(); // 지워진 파일은 "파일 없음"으로
    } else if (what === 'media:outputs') {
      clearTimeout(galleryTimer);
      galleryTimer = setTimeout(gallery.load, 150);
    }
  });
  const offPull = api.on('media:loraPull', (st) => {
    fastPull = st && st.active && current() && specOf(current()).fast && st.spec === specOf(current()).fast.spec ? st : null;
    if (formBox._fastNote) formBox._fastNote();
  });

  renderModels();
  renderStatus();
  form = current() ? loadForm(current()) : null;
  renderForm();
  renderNow();
  gallery.load();
  refreshMediaStatus();
  refreshMediaModels();
  refreshMediaLoras();
  api.media
    .state()
    .then((s) => {
      Object.assign(M, { job: s.job || M.job, queue: s.queue });
      renderNow();
      syncGo();
    })
    .catch(() => {});
  const tick = setInterval(() => {
    const j = job();
    if (elapsedEl && j && j.status === 'running') elapsedEl.textContent = fmtDuration(Date.now() - j.startedAt);
  }, 1000);

  return () => {
    saveForm();
    unsub();
    offPull();
    gallery.dispose();
    clearInterval(tick);
    clearTimeout(galleryTimer);
    document.removeEventListener('paste', onPaste);
  };
}

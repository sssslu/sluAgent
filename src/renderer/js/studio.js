// 만들기 화면(이미지 · 영상): 왼쪽에 무엇을 만들지 적는 칸, 오른쪽에 진행 상황과 만든 것들.
// 만들기 작업은 메인 프로세스가 하나씩 돌린다(media/jobs.js). 이 화면을 나갔다 들어와도 이어서 보인다.
import { api, h, add, clear, icon, fmtBytes, fmtDuration, timeAgo, toast, confirmDialog, modal, copyText } from './util.js';
import { store, navigate, refreshMediaStatus, refreshMediaModels, refreshMediaLoras, installMediaEngine, installMediaModel } from './app.js';
import { loraField, loraText } from './studio-lora.js';
import { kindOf, ENGINE_NAME } from './kinds.js';
import { aviPlayer } from './aviplayer.js';

const SAMPLERS = ['euler', 'euler_a', 'heun', 'dpm2', 'dpm++2s_a', 'dpm++2m', 'dpm++2mv2', 'lcm', 'ddim_trailing', 'tcd', 'res_multistep', 'er_sde'];
const MAX_INPUT_BYTES = 30 * 1024 * 1024;
const PAGE = 48;
const MAX_REFS = 9; // 참고 그림 수(MiniMax H3 Ref2VA 의 한계)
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
  let gallery = { total: 0, items: [], loading: false };
  let lastJobId = '';
  let galleryTimer = null;
  let lastSlots = '';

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
      english: !!(it && it.english),
      sound: !!(it && it.sound), // 소리까지 만드는 모델
      fixedSteps: lim.fixedSteps || 0, // 단계 수가 정해진 모델
    };
  }

  const formKey = (id) => 'studio:form:' + id;
  function loadForm(m) {
    const { d } = specOf(m);
    const base = { prompt: '', negative: d.negative || '', mode: 'edit', width: d.width, height: d.height, steps: d.steps, cfg: d.cfg, seed: '', count: 1, sampler: '', strength: 0.75, frames: d.frames || 33, fps: d.fps || 16, format: 'auto', more: false, loras: [] };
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
  const nowBox = h('div', { class: 'stage-now' });
  const galHead = h('div', { class: 'gallery-head' });
  const galBox = h('div', { class: 'gallery' + (isVideo ? ' video' : '') });
  const galMore = h('div', { class: 'gallery-more' });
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
    h('div', { class: 'studio-body' }, formBox, h('main', { class: 'studio-stage' }, nowBox, galHead, galBox, galMore))
  );
  root.appendChild(view);

  // ---------- 위쪽 ----------
  function renderModels() {
    clear(modelSel);
    const list = models();
    if (!current() && list.length) modelId = list[0].id;
    if (!list.length) modelId = '';
    for (const m of list) modelSel.appendChild(h('option', { value: m.id, selected: m.id === modelId }, `${m.name} · ${m.quant}`));
    modelSel.style.display = list.length ? '' : 'none';
  }

  function renderStatus() {
    clear(statusBox);
    const e = engine();
    const p = M.engineProgress[K.engine] || (e && e.state === 'installing' ? e : null);
    const cls = !M.enginesLoaded || p ? 'idle' : e && e.state === 'ready' ? 'good' : 'bad';
    const text = !M.enginesLoaded ? '엔진 확인 중…' : p ? `엔진 내려받는 중 ${Math.round(p.percent || 0)}%` : e && e.state === 'ready' ? `엔진 · ${ENGINE_NAME[K.engine]} ${e.version || ''}`.trim() : '엔진 설치 필요';
    statusBox.appendChild(h('div', { class: 'chip status ' + cls }, h('span', { class: 'dot' }), text));
  }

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
  function renderForm() {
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
      onKeydown: (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          start();
        }
      },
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
    });
    negative.value = form.negative;
    const negHint = h('span', { class: 'fld-hint' });
    const syncNegHint = () => {
      negHint.textContent = Number(form.cfg) <= 1 ? '이 설정(CFG 1 이하)에서는 "빼고 싶은 것"이 듣지 않습니다.' : '';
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

    // 품질: 단계 수를 세 가지로(값은 [자세히]의 단계 칸과 같다)
    const qualityBox = spec.quality && !fixedSteps ? h('div', { class: 'chips', 'data-box': 'quality' }) : null;
    const drawQuality = () => {
      if (!qualityBox) return;
      clear(qualityBox);
      ['빠르게', '표준', '높음'].forEach((t, i) => {
        const n = spec.quality[i];
        qualityBox.appendChild(
          h(
            'button',
            {
              class: 'chip toggle' + (Number(form.steps) === n ? ' on' : ''),
              type: 'button',
              'data-quality': n,
              onClick: () => {
                form.steps = n;
                const s = formBox.querySelector('[data-f=steps]');
                if (s) s.value = n;
                saveForm();
                drawQuality();
              },
            },
            `${t} · ${n}단계`
          )
        );
      });
    };
    drawQuality();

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

    // 만들기 단추
    goBtn = h('button', { class: 'btn primary block go', type: 'button', 'data-act': 'go', onClick: () => (running() ? stop() : start()) });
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
      ...(qualityBox ? [h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, '품질'), qualityBox, h('span', { class: 'fld-hint' }, '단계가 많을수록 세부가 살아나고, 그만큼 오래 걸립니다.'))] : []),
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
        : field('장수', numInput('count', { min: 1, max: 8, width: 68 }), '한 번에 만들 장수(1~8). 시드를 하나씩 올려 가며 만듭니다.'),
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
    syncNegHint();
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
    clear(goBtn);
    goBtn.classList.toggle('danger', running());
    goBtn.classList.toggle('primary', !running());
    if (running()) {
      goBtn.disabled = false;
      goBtn.append(icon('stop', 15), '중지');
      return;
    }
    const s = m && specOf(m);
    const noPic = s && s.editOnly && !refImages.length;
    const need = s && ((s.needInit && !initImage) || noPic);
    const ready = e && e.state === 'ready';
    goBtn.disabled = !ready || !form || !String(form.prompt || '').trim() || need;
    goBtn.title = !ready ? '엔진을 먼저 내려받아야 합니다' : noPic ? '고칠 그림을 먼저 넣어 주세요' : need ? '이 모델은 시작 그림이 있어야 합니다' : '';
    goBtn.append(icon('wand', 15), s && editing(s) && refImages.length && !s.noVision ? '그림 고치기' : K.make);
  }

  async function start() {
    const m = current();
    if (!m || !form || running()) return;
    if (!String(form.prompt || '').trim()) return toast('무엇을 만들지 적어 주세요.', 'error');
    const spec = specOf(m);
    const { d, lim, fixedSteps, canRef, maxRefs } = spec;
    const isEdit = editing(spec);
    const mult = lim.sizeMultiple || 8;
    const width = snapTo(clamp(Number(form.width) || d.width, 64, 4096), mult);
    const height = snapTo(clamp(Number(form.height) || d.height, 64, 4096), mult);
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
    };
    if (isVideo) Object.assign(payload, { frames: Number(form.frames) || d.frames, fps: Number(form.fps) || d.fps, format: VIDEO_FORMATS.includes(form.format) ? form.format : 'auto' });
    else Object.assign(payload, { count: Number(form.count) || 1, strength: form.strength });
    if ((canRef || (isEdit && !spec.noVision)) && refImages.length) payload.refImages = refImages.slice(0, maxRefs);
    if (specOf(m).feats.has('lora') && Array.isArray(form.loras) && form.loras.length) payload.loras = form.loras;
    try {
      if (initImage && !isEdit) payload.initImage = await fitImage(initImage, width, height);
      goBtn.disabled = true;
      M.job = await api.media.generate(payload);
      store.emit('media:job');
    } catch (e) {
      toast(String(e.message || e), 'error', 7000);
      syncGo();
    }
  }

  const stop = () => api.media.cancel().catch(() => {});

  // ---------- 지금 만드는 것 ----------
  let elapsedEl = null;
  function renderNow() {
    const j = job();
    const e = engine();
    const p = M.engineProgress[K.engine] || (e && e.state === 'installing' ? e : null);
    clear(nowBox);
    elapsedEl = null;
    if (M.enginesLoaded && (!e || e.state !== 'ready')) {
      // 엔진이 없으면 여기서 바로 받을 수 있게
      const pct = p ? Math.max(0, Math.min(100, p.percent || 0)) : 0;
      nowBox.appendChild(
        p
          ? h('div', { class: 'banner info' }, h('div', { class: 'banner-grow' }, h('div', null, h('strong', null, '엔진을 설치하는 중입니다. '), `${pct.toFixed(0)}%` + (p.total ? ` · ${fmtBytes(p.completed)} / ${fmtBytes(p.total)}` : '')), h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: { width: pct + '%' } }))), h('button', { class: 'btn', onClick: () => api.media.cancelEngine(K.engine).catch(() => {}) }, '취소'))
          : h(
              'div',
              { class: 'banner ' + (e && e.state === 'error' ? 'bad' : 'warn') },
              h('div', null, h('strong', null, e && e.state === 'error' ? '엔진 설치에 실패했습니다. ' : `${K.engineWhat}이 아직 없습니다. `), e && e.state === 'error' ? String(e.error || '') + ' ' : '', `${ENGINE_NAME[K.engine]} 엔진(${(e && e.label) || ''}, 약 ${fmtBytes((e && e.downloadBytes) || 0, 0)})을 한 번 내려받으면 됩니다.`),
              h('button', { class: 'btn primary', 'data-act': 'install-engine', onClick: () => installMediaEngine(K.engine) }, icon('download', 14), '엔진 내려받기')
            )
      );
    }
    if (!j) {
      nowBox.appendChild(h('div', { class: 'now-empty' }, icon(K.icon, 30), h('div', null, isVideo ? '왼쪽에 만들 영상을 적고 [영상 만들기]를 누르세요.' : '왼쪽에 만들 그림을 적고 [이미지 만들기]를 누르세요.'), h('div', { class: 'muted' }, '만드는 동안에는 대화 모델이 메모리에서 내려갑니다. 한 번에 하나씩 만듭니다.')));
      return;
    }
    if (j.status === 'running') {
      const pct = Math.max(0, Math.min(100, j.percent || 0));
      elapsedEl = h('span', { class: 'now-time' }, fmtDuration(Date.now() - j.startedAt));
      const other = j.kind !== kind ? ` (${kindOf(j.kind) ? kindOf(j.kind).label : j.kind})` : '';
      nowBox.appendChild(
        h(
          'div',
          { class: 'now-run' },
          h('div', { class: 'now-pic' + (j.preview ? '' : ' blank'), style: j.params && j.params.width ? { aspectRatio: `${j.params.width} / ${j.params.height}` } : null }, j.preview ? h('img', { src: j.preview, alt: '미리 보기' }) : h('span', { class: 'spinner big' })),
          h(
            'div',
            { class: 'now-info' },
            h('div', { class: 'now-stage' }, `${j.text || '준비 중'}` + (j.steps ? ` ${j.step}/${j.steps}` : '') + other),
            h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: { width: pct + '%' } })),
            h('div', { class: 'now-sub' }, `${j.modelName} · `, elapsedEl, j.params && j.params.count > 1 ? ` · ${j.params.count}장` : ''),
            h('div', { class: 'now-prompt' }, (j.params && j.params.prompt) || ''),
            h('button', { class: 'btn danger', 'data-act': 'stop', onClick: stop }, icon('stop', 14), '중지')
          )
        )
      );
      return;
    }
    if (j.status === 'error') {
      nowBox.appendChild(h('div', { class: 'banner bad' }, h('div', null, h('strong', null, '만들지 못했습니다. '), j.error || '알 수 없는 오류'), j.kind === kind ? h('button', { class: 'btn', onClick: start }, icon('refresh', 14), '다시 시도') : null));
      return;
    }
    if (j.status === 'cancelled') {
      nowBox.appendChild(h('div', { class: 'banner info' }, h('div', null, '만들기를 중지했습니다.')));
      return;
    }
    if (j.kind !== kind || !j.outputs || !j.outputs.length) return;
    // 방금 만든 것을 크게
    nowBox.appendChild(
      h(
        'div',
        { class: 'now-done n' + Math.min(4, j.outputs.length) },
        j.outputs.map((o) => h('button', { class: 'now-out', type: 'button', title: '크게 보기', onClick: () => openViewer(o) }, mediaEl(o, { big: true, controls: o.ext !== 'avi' })))
      )
    );
    nowBox.appendChild(h('div', { class: 'now-cap' }, `${j.modelName} · ${fmtDuration(j.endedAt - j.startedAt)} 걸림 · 시드 ${j.outputs.map((o) => o.seed).join(', ')}`));
  }

  // ---------- 만든 것들 ----------
  // big: 크게(자동 재생), controls: 재생 막대, sound: 소리를 켠 채 시작(크게 보기 창에서만)
  function mediaEl(o, { big = false, controls = true, sound = false } = {}) {
    if (o.kind === 'video' && o.ext === 'avi') {
      // AVI 는 Chromium 이 재생하지 못한다: 작게는 첫 장면만, 크게는 앱이 직접 풀어 재생한다
      if (big) return aviPlayer(o, { controls, muted: !sound, autoplay: true });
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
    return h('img', { src: o.url, alt: o.prompt || '', loading: 'lazy' });
  }

  async function loadGallery(reset = true) {
    if (gallery.loading) return;
    gallery.loading = true;
    try {
      const r = await api.media.outputs(kind, { offset: reset ? 0 : gallery.items.length, limit: reset ? Math.max(PAGE, gallery.items.length) : PAGE });
      gallery = { total: r.total, items: reset ? r.items : [...gallery.items, ...r.items], loading: false };
    } catch {
      gallery.loading = false;
    }
    renderGallery();
  }

  function renderGallery() {
    clear(galHead);
    clear(galBox);
    clear(galMore);
    galHead.append(
      h('h3', null, '만든 것'),
      h('span', { class: 'sec-sub' }, gallery.total ? `${gallery.total}${K.unit}` : ''),
      h('button', { class: 'btn small ghost', style: { marginLeft: 'auto' }, title: '결과가 저장된 폴더를 엽니다', onClick: () => api.media.openOutputs(kind).catch((e) => toast(e.message, 'error')) }, icon('folder', 14), '폴더 열기')
    );
    if (!gallery.items.length) {
      galBox.appendChild(h('div', { class: 'empty' }, isVideo ? '아직 만든 영상이 없습니다.' : '아직 만든 이미지가 없습니다.'));
      return;
    }
    for (const o of gallery.items) {
      galBox.appendChild(
        h(
          'button',
          { class: 'thumb', type: 'button', 'data-out': o.id, title: (o.prompt || '').slice(0, 300), onClick: () => openViewer(o) },
          mediaEl(o),
          o.kind === 'video' && o.seconds ? h('span', { class: 'thumb-badge' }, icon('play', 10), `${o.seconds.toFixed(1)}초`) : null,
          o.kind === 'video' && o.sound ? h('span', { class: 'thumb-badge left', title: '소리가 들어 있습니다' }, icon('wave', 10), '소리') : null
        )
      );
    }
    if (gallery.items.length < gallery.total) galMore.appendChild(h('button', { class: 'btn', onClick: () => loadGallery(false) }, `더 보기 (${gallery.total - gallery.items.length}${K.unit} 남음)`));
  }

  // 결과 하나를 크게 보고, 저장 · 다시 쓰기 · 삭제
  function openViewer(o) {
    let close = () => {};
    const row = (k, v) => (v === undefined || v === null || v === '' ? null : h('div', { class: 'vrow' }, h('span', { class: 'vk' }, k), h('span', { class: 'vv' }, String(v))));
    const reuse = () => {
      const m = models().find((x) => x.id === o.model);
      if (m && m.id !== modelId) {
        modelId = m.id;
        renderModels();
      }
      const cur = current();
      if (!cur) return toast('이 결과를 만든 모델이 지금은 설치되어 있지 않습니다.', 'error');
      form = { ...loadForm(cur), prompt: o.prompt || '', negative: o.negative || '', width: o.width, height: o.height, steps: o.steps, cfg: o.cfg, seed: o.seed, sampler: o.sampler || '', loras: Array.isArray(o.loras) ? o.loras.map((l) => ({ file: l.file, weight: l.weight, highNoise: !!l.highNoise })) : [] };
      if (o.frames) Object.assign(form, { frames: o.frames, fps: o.fps });
      saveForm();
      renderForm();
      close();
      toast('이 결과의 설정을 왼쪽에 채웠습니다. 시드도 같아서 그대로 만들면 같은 결과가 나옵니다.', 'ok', 5000);
    };
    // 이 그림을 고칠 그림으로 넣는다. 지금 모델이 고치지 못하는 모델이면 고칠 수 있는 모델로 바꾼다
    const editThis = async () => {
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
    };
    const body = h(
      'div',
      { class: 'viewer' },
      h('div', { class: 'viewer-media' }, mediaEl(o, { big: true, sound: true })),
      h(
        'div',
        { class: 'viewer-side' },
        h('div', { class: 'viewer-prompt' }, o.prompt || ''),
        o.negative ? h('div', { class: 'viewer-neg' }, '빼고 싶은 것: ' + o.negative) : null,
        h(
          'div',
          { class: 'vrows' },
          row('모델', `${o.modelName || ''}${o.quant ? ' · ' + o.quant : ''}`),
          row('크기', o.width ? `${o.width}×${o.height}` : ''),
          row('길이', o.frames ? `${o.frames}프레임 · ${o.fps}장/초 · ${(o.seconds || 0).toFixed(1)}초` : ''),
          row('소리', o.kind === 'video' && o.sound ? '있음' : ''),
          row(o.kind === 'image' ? '넣은 그림' : '참고 그림', o.refs ? `${o.refs}장` : ''),
          row('단계 · CFG', o.steps ? `${o.steps} · ${o.cfg}` : ''),
          row('시드', o.seed),
          row('샘플러', o.sampler),
          row('LoRA', loraText(o.loras)),
          row('걸린 시간', o.elapsedMs ? fmtDuration(o.elapsedMs) : ''),
          row('만든 때', o.createdAt ? `${new Date(o.createdAt).toLocaleString('ko-KR')} (${timeAgo(o.createdAt)})` : ''),
          row('파일', `${o.file} · ${fmtBytes(o.bytes)}`)
        ),
        h(
          'div',
          { class: 'viewer-actions' },
          o.kind === 'image' ? h('button', { class: 'btn primary', 'data-act': 'edit-this', onClick: editThis }, icon('edit', 14), '이 그림 고치기') : null,
          h('button', { class: 'btn', onClick: reuse }, icon('refresh', 14), '이 설정으로 다시'),
          h('button', { class: 'btn', onClick: (e) => copyText(o.prompt || '', e.currentTarget) }, icon('copy', 14), '글 복사'),
          h(
            'button',
            {
              class: 'btn',
              onClick: () =>
                api.media
                  .exportOutput(o.kind, o.id)
                  .then((p) => p && toast('저장했습니다: ' + p, 'ok', 5000))
                  .catch((e) => toast('저장하지 못했습니다: ' + e.message, 'error', 6000)),
            },
            icon('download', 14),
            '다른 곳에 저장'
          ),
          h('button', { class: 'btn', onClick: () => api.media.revealOutput(o.kind, o.id).catch((e) => toast(e.message, 'error')) }, icon('folder', 14), '폴더에서 보기'),
          h(
            'button',
            {
              class: 'btn ghost danger-text',
              onClick: async () => {
                const ok = await confirmDialog({ title: '결과 삭제', message: '이 결과 파일을 지웁니다. 되돌릴 수 없습니다.', confirmLabel: '삭제', danger: true });
                if (!ok) return;
                try {
                  await api.media.removeOutput(o.kind, o.id);
                  close();
                  if (M.job && M.job.outputs) M.job = { ...M.job, outputs: M.job.outputs.filter((x) => x.id !== o.id) };
                  renderNow();
                  loadGallery(true);
                } catch (e) {
                  toast('삭제하지 못했습니다: ' + e.message, 'error', 6000);
                }
              },
            },
            icon('trash', 14),
            '삭제'
          )
        )
      )
    );
    modal({ body, width: 1040, cls: 'viewer-modal', actions: [{ label: '닫기', value: false }], onOpen: (c) => (close = c) });
  }

  // 복사한 그림을 붙여 넣으면 시작 그림으로
  const onPaste = (e) => {
    const box = formBox._init;
    if (!box || !box._take || !e.clipboardData) return;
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
      const slots = JSON.stringify((current() || {}).slots || null);
      const more = slots !== lastSlots; // 빠진 파일을 받았다
      lastSlots = slots;
      if (more && modelId === had && current() && formBox.firstChild) renderForm();
      else if (modelId !== had || !formBox.firstChild || !current()) {
        form = current() ? loadForm(current()) : null;
        renderForm();
      }
    } else if (what === 'media:catalog') {
      // 모델의 기본값 · 한계를 이제 알게 됐다: 아직 손대지 않은 칸은 그 값으로
      if (current() && !localStorage.getItem(formKey(modelId))) form = loadForm(current());
      renderForm();
    } else if (what === 'media:job') {
      const j = job();
      renderNow();
      syncGo();
      if (j && j.status !== 'running' && j.id !== lastJobId) {
        lastJobId = j.id;
        loadGallery(true);
      }
    } else if (what === 'media:pulls') {
      if (formBox._refs && formBox._refs._draw && current() && specOf(current()).noVision) formBox._refs._draw(); // 빠진 파일을 받는 진행률
    } else if (what === 'media:loras') {
      if (formBox._lora) formBox._lora.render(); // 지워진 파일은 "파일 없음"으로
    } else if (what === 'media:outputs') {
      clearTimeout(galleryTimer);
      galleryTimer = setTimeout(() => loadGallery(true), 150);
    }
  });

  renderModels();
  renderStatus();
  form = current() ? loadForm(current()) : null;
  renderForm();
  renderNow();
  renderGallery();
  loadGallery(true);
  refreshMediaStatus();
  refreshMediaModels();
  refreshMediaLoras();
  api.media
    .job()
    .then((j) => {
      if (j) {
        M.job = j;
        if (j.status !== 'running') lastJobId = j.id;
        renderNow();
        syncGo();
      }
    })
    .catch(() => {});
  const tick = setInterval(() => {
    const j = job();
    if (elapsedEl && j && j.status === 'running') elapsedEl.textContent = fmtDuration(Date.now() - j.startedAt);
  }, 1000);

  return () => {
    saveForm();
    unsub();
    clearInterval(tick);
    clearTimeout(galleryTimer);
    document.removeEventListener('paste', onPaste);
  };
}

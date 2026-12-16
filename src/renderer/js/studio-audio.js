// 소리 화면: 왼쪽에 입력(모델이 하는 일마다 다르다), 오른쪽에 지금 하는 것과 그동안 만든 것.
//   하는 일: 글 → 음성 · 목소리 복제 · 목소리 설계 · 목소리 바꾸기 · 받아쓰기 · 음악 · 효과음 · 소리 나누기
// 이미지 · 영상 화면(studio.js)과 같은 뼈대를 쓴다. 소리 엔진은 진행률을 알려 주지 않아서 흐른 시간만 보여 준다.
import { api, h, add, clear, icon, fmtBytes, fmtDuration, timeAgo, toast, confirmDialog, modal, copyText } from './util.js';
import { store, navigate, refreshMediaStatus, refreshMediaModels, installMediaEngine } from './app.js';
import { kindOf, ENGINE_NAME, AUDIO_TASKS } from './kinds.js';
import { toWav, startRecording, fmtSeconds } from './wav.js';

const PAGE = 40;
const kind = 'audio';
const TEXT_MODES = ['tts', 'clone', 'design', 'music', 'sfx'];
const FILE_ACCEPT = 'audio/*,video/mp4,video/webm,.wav,.mp3,.m4a,.flac,.ogg,.opus,.aac,.wma,.mp4,.webm';
const EMPTY_HINT = {
  tts: '왼쪽에 읽을 글을 적고 목소리를 골라 [읽어 주기]를 누르세요.',
  clone: '왼쪽에 흉내 낼 목소리 녹음을 넣고, 읽을 글을 적으세요.',
  design: '왼쪽에 어떤 목소리인지 설명하고, 읽을 글을 적으세요.',
  vc: '왼쪽에 바꿀 소리와, 닮게 할 목소리 녹음을 넣으세요.',
  asr: '왼쪽에 받아 적을 소리 파일을 넣거나 마이크로 녹음하세요.',
  music: '왼쪽에 어떤 음악인지 적고 [음악 만들기]를 누르세요.',
  sfx: '왼쪽에 어떤 소리인지 적고 [효과음 만들기]를 누르세요.',
  sep: '왼쪽에 나눌 노래 파일을 넣으세요.',
};

export function mountStudioAudio(root, { model }) {
  const K = kindOf(kind);
  const M = store.media;
  const lastKey = 'studio:last:' + kind;
  let modelId = model || localStorage.getItem(lastKey) || '';
  let form = null;
  const inputs = { audio: null, voiceRef: null }; // 넣은 소리(저장하지 않는다): { dataUrl, url, seconds, name, cut, fullSeconds }
  const recorders = new Set();
  let pickerCleanups = []; // 입력 칸을 다시 그릴 때 하던 녹음을 멈춘다
  let gallery = { total: 0, items: [], loading: false };
  let lastJobId = '';
  let galleryTimer = null;

  const models = () => M.models.filter((m) => m.kind === kind && !m.broken);
  const current = () => models().find((m) => m.id === modelId) || null;
  const itemOf = (m) => (m && M.catalog ? M.catalog.items.find((i) => i.id === m.family && i.kind === kind) : null) || null;
  const audioOf = (m) => {
    const it = itemOf(m);
    return it ? it.audio : null;
  };
  const engine = () => M.engines[K.engine] || null;
  const modesOf = (m) => ((m && m.modes) || []).map((x) => x.mode).filter((x) => AUDIO_TASKS[x]);
  const modeNow = () => {
    const m = current();
    const list = modesOf(m);
    return form && list.includes(form.mode) ? form.mode : list[0] || '';
  };

  const formKey = (id) => 'studio:form:' + id;
  const textKey = (mode) => `studio:text:${kind}:${mode}`;
  function loadForm(m) {
    const a = audioOf(m);
    const list = modesOf(m);
    const base = { mode: list[0] || '', text: '', voice: (a && a.defaultVoice) || '', language: '', speed: 1, instruct: '', refText: '', lyrics: '', seconds: a && a.seconds ? a.seconds.def : 30, seed: '', more: false };
    try {
      const saved = JSON.parse(localStorage.getItem(formKey(m.id)) || 'null');
      if (saved && typeof saved === 'object') return { ...base, ...saved };
    } catch {}
    // 처음 쓰는 모델: 같은 일을 하던 다른 모델에서 마지막으로 쓴 글을 가져온다
    try {
      const t = localStorage.getItem(textKey(base.mode));
      if (t) base.text = t;
    } catch {}
    return base;
  }
  function saveForm() {
    if (!form || !modelId) return;
    try {
      localStorage.setItem(formKey(modelId), JSON.stringify(form));
      if (TEXT_MODES.includes(form.mode)) localStorage.setItem(textKey(form.mode), form.text || '');
    } catch {}
  }

  function setInput(key, v) {
    const old = inputs[key];
    if (old && old.url) URL.revokeObjectURL(old.url);
    inputs[key] = v;
  }
  function resetInputs() {
    for (const r of recorders) r.cancel();
    recorders.clear();
    setInput('audio', null);
    setInput('voiceRef', null);
  }

  // ---------- 뼈대 ----------
  const modelSel = h('select', { class: 'select model-select', title: '쓸 모델', onChange: (e) => pickModel(e.target.value) });
  const statusBox = h('div', { class: 'status-chips' });
  const formBox = h('aside', { class: 'studio-form' });
  const nowBox = h('div', { class: 'stage-now' });
  const galHead = h('div', { class: 'gallery-head' });
  const galBox = h('div', { class: 'aud-list' });
  const galMore = h('div', { class: 'gallery-more' });
  const view = h(
    'div',
    { class: 'studio studio-audio' },
    h(
      'header',
      { class: 'topbar' },
      h('button', { class: 'icon-btn', title: '모델 목록으로', 'data-act': 'back', onClick: () => navigate('home', { kind }) }, icon('back', 18)),
      h('div', { class: 'studio-title' }, icon(K.icon, 17), K.label),
      modelSel,
      h('div', { class: 'topbar-right' }, statusBox)
    ),
    h('div', { class: 'studio-body' }, formBox, h('main', { class: 'studio-stage' }, nowBox, galHead, galBox, galMore))
  );
  root.appendChild(view);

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
    resetInputs();
    modelId = id;
    try {
      localStorage.setItem(lastKey, id);
    } catch {}
    const m = current();
    form = m ? loadForm(m) : null;
    renderForm();
    renderNow();
  }

  // ---------- 소리 넣기(파일 · 마이크) ----------
  // spec: { rate, channels, maxSec } — 이 모델이 받는 모양으로 바꿔서 들고 있는다
  function audioPicker(key, { hint, spec, recordable = true }) {
    const box = h('div', { class: 'aud-box', 'data-in': key });
    let busy = false;
    let rec = null;
    let recTimer = null;
    const fileIn = h('input', { type: 'file', accept: FILE_ACCEPT, style: { display: 'none' }, onChange: (e) => take(e.target.files && e.target.files[0]) });

    async function take(file, name) {
      if (!file || busy) return;
      busy = true;
      draw();
      try {
        const r = await toWav(file, spec);
        setInput(key, { dataUrl: r.dataUrl, url: URL.createObjectURL(r.blob), seconds: r.seconds, fullSeconds: r.fullSeconds, cut: r.cut, name: name || file.name || '소리' });
      } catch (e) {
        toast(e.message, 'error', 7000);
      }
      busy = false;
      fileIn.value = '';
      draw();
      syncGo();
    }

    async function record() {
      if (rec || busy) return;
      try {
        rec = await startRecording();
      } catch (e) {
        return toast(e.message, 'error', 9000);
      }
      recorders.add(rec);
      draw();
    }
    async function endRecord(keep) {
      const r = rec;
      if (!r) return;
      rec = null;
      clearInterval(recTimer);
      recorders.delete(r);
      if (!keep) {
        r.cancel();
        return draw();
      }
      const blob = await r.stop();
      await take(blob, `녹음 ${new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`);
    }

    function draw() {
      clear(box);
      clearInterval(recTimer);
      box.appendChild(fileIn);
      const cur = inputs[key];
      if (busy) {
        box.appendChild(h('div', { class: 'aud-wait' }, h('span', { class: 'spinner' }), ' 소리를 읽는 중…'));
        return;
      }
      if (rec) {
        const time = h('span', { class: 'aud-rec-time' }, '0.0초');
        const limit = spec.maxSec || 0;
        recTimer = setInterval(() => {
          const s = (Date.now() - rec.startedAt) / 1000;
          time.textContent = fmtSeconds(s) || '0.0초';
          if (limit && s >= limit) endRecord(true);
        }, 200);
        box.appendChild(
          h(
            'div',
            { class: 'aud-rec' },
            h('span', { class: 'rec-dot' }),
            h('span', null, '녹음 중 '),
            time,
            limit ? h('span', { class: 'muted' }, ` / ${fmtSeconds(limit)}`) : null,
            h('span', { class: 'grow' }),
            h('button', { class: 'btn small primary', type: 'button', 'data-act': 'rec-stop', onClick: () => endRecord(true) }, icon('stop', 13), '녹음 끝'),
            h('button', { class: 'btn small ghost', type: 'button', onClick: () => endRecord(false) }, '취소')
          )
        );
        return;
      }
      if (cur) {
        box.appendChild(
          h(
            'div',
            { class: 'aud-have' },
            h('div', { class: 'aud-name', title: cur.name }, icon('wave', 14), h('span', null, cur.name), h('span', { class: 'muted' }, fmtSeconds(cur.seconds))),
            h('audio', { controls: true, src: cur.url, preload: 'metadata' }),
            cur.cut ? h('div', { class: 'fld-hint' }, `전체 ${fmtSeconds(cur.fullSeconds)} 가운데 앞 ${fmtSeconds(cur.seconds)}만 씁니다(이 모델에 넣을 수 있는 길이).`) : null,
            h(
              'button',
              {
                class: 'btn small',
                type: 'button',
                'data-act': 'clear-' + key,
                onClick: () => {
                  setInput(key, null);
                  draw();
                  syncGo();
                },
              },
              icon('close', 13),
              '빼기'
            )
          )
        );
        return;
      }
      box.appendChild(
        h(
          'div',
          { class: 'aud-empty' },
          h('button', { class: 'btn small', type: 'button', 'data-act': 'pick-' + key, onClick: () => fileIn.click() }, icon('upload', 13), '파일 고르기'),
          recordable ? h('button', { class: 'btn small', type: 'button', 'data-act': 'rec-' + key, onClick: record }, icon('mic', 13), '마이크로 녹음') : null
        )
      );
      if (hint) box.appendChild(h('div', { class: 'fld-hint' }, hint));
    }

    box.addEventListener('dragover', (e) => {
      e.preventDefault();
      box.classList.add('drag');
    });
    box.addEventListener('dragleave', () => box.classList.remove('drag'));
    box.addEventListener('drop', (e) => {
      e.preventDefault();
      box.classList.remove('drag');
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) take(f);
    });
    box._take = take; // 시험에서 파일을 바로 넣을 때 쓴다
    pickerCleanups.push(() => {
      clearInterval(recTimer);
      if (rec) {
        rec.cancel();
        recorders.delete(rec);
        rec = null;
      }
    });
    draw();
    return box;
  }

  // ---------- 입력 칸 ----------
  let goBtn = null;
  let goHint = null;
  function renderForm() {
    for (const fn of pickerCleanups) fn();
    pickerCleanups = [];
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
    const a = audioOf(m);
    if (!a) {
      formBox.appendChild(h('div', { class: 'empty form-empty' }, M.catalog ? '이 모델의 정보를 찾을 수 없습니다. 모델을 제거한 뒤 다시 설치해 주세요.' : '불러오는 중…'));
      return;
    }
    if (!form) form = loadForm(m);
    const mode = modeNow();
    form.mode = mode;
    const list = modesOf(m);
    const field = (label, control, hint) => h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, label), control, hint ? h('span', { class: 'fld-hint' }, hint) : null);
    const textArea = (key, { rows, placeholder }) => {
      const t = h('textarea', {
        class: 'input' + (key === 'text' ? ' prompt' : ''),
        rows,
        placeholder,
        'data-f': key,
        onInput: (e) => {
          form[key] = e.target.value;
          saveForm();
          syncGo();
        },
        onKeydown: (e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            start();
          }
        },
      });
      t.value = form[key] || '';
      return t;
    };

    const scroll = h('div', { class: 'form-scroll' });
    // 한 모델이 여러 일을 할 때
    if (list.length > 1) {
      add(
        scroll,
        h(
          'div',
          { class: 'seg mode-tabs', role: 'tablist', 'aria-label': '할 일 고르기' },
          list.map((x) =>
            h(
              'button',
              {
                class: 'seg-btn' + (x === mode ? ' on' : ''),
                type: 'button',
                role: 'tab',
                'data-mode': x,
                onClick: () => {
                  if (x === mode) return;
                  form.mode = x;
                  saveForm();
                  renderForm();
                  renderNow();
                },
              },
              AUDIO_TASKS[x]
            )
          )
        )
      );
    }

    if (mode === 'tts' || mode === 'clone' || mode === 'design') {
      add(scroll, field('읽을 글', textArea('text', { rows: 6, placeholder: '소리 내어 읽을 글을 적어 주세요.' })));
    }
    if (mode === 'music' || mode === 'sfx') {
      add(
        scroll,
        field(
          mode === 'music' ? '어떤 음악' : '어떤 소리',
          textArea('text', { rows: 4, placeholder: mode === 'music' ? '분위기 · 장르 · 악기를 적어 주세요. 예: 따뜻한 로파이 힙합, 부드러운 전자 피아노' : '예: 자갈길을 걷는 발소리, 가까이에서' }),
          a.langs.length ? '' : '영어로 적으면 더 잘 알아듣습니다.'
        )
      );
    }

    if (mode === 'tts' && a.voices.length) {
      add(
        scroll,
        field(
          '목소리',
          h(
            'select',
            {
              class: 'select',
              'data-f': 'voice',
              onChange: (e) => {
                form.voice = e.target.value;
                saveForm();
              },
            },
            a.voices.map((v) => h('option', { value: v.id, selected: v.id === (form.voice || a.defaultVoice) }, v.label))
          ),
          `정해진 목소리 ${a.voices.length}개 가운데 고릅니다.`
        )
      );
    }

    if (mode === 'clone') {
      add(
        scroll,
        field('흉내 낼 목소리', audioPicker('voiceRef', { spec: a.ref || { rate: 24000, channels: 1, maxSec: 30 }, hint: '한 사람이 또렷하게 말하는 5~15초짜리 녹음이 좋습니다. 본인 목소리이거나 허락받은 목소리만 쓰세요.' })),
        a.refText !== 'none'
          ? field('녹음에서 말한 내용' + (a.refText === 'required' ? '' : ' (선택)'), textArea('refText', { rows: 2, placeholder: '위 녹음에서 말한 문장을 그대로 적어 주세요.' }), a.refText === 'required' ? '이 모델은 녹음 내용을 글로 알려 줘야 목소리를 흉내 냅니다.' : '')
          : null
      );
    }

    if (mode === 'design' || (mode === 'tts' && a.instruct !== 'none')) {
      add(
        scroll,
        field(
          mode === 'design' ? '어떤 목소리' : '말투 (선택)',
          textArea('instruct', { rows: 2, placeholder: mode === 'design' ? '예: 차분하고 낮은 중년 남성 해설자' : '예: 밝고 빠르게, 속삭이듯이' }),
          mode === 'design' ? '목소리를 글로 설명하면 그런 목소리를 만들어 읽습니다.' : ''
        )
      );
    }

    if (mode === 'vc') {
      add(
        scroll,
        field('바꿀 소리', audioPicker('audio', { spec: a.input || { rate: 24000, channels: 1, maxSec: 120 }, hint: '이 소리에서 말한 내용과 말투는 그대로 두고 목소리만 바꿉니다.' })),
        field('닮게 할 목소리', audioPicker('voiceRef', { spec: a.ref || { rate: 24000, channels: 1, maxSec: 30 }, hint: '이 사람의 목소리로 바꿉니다. 5~15초짜리 또렷한 녹음이 좋습니다. 본인 목소리이거나 허락받은 목소리만 쓰세요.' }))
      );
    }

    if (mode === 'asr') {
      add(scroll, field('받아 적을 소리', audioPicker('audio', { spec: a.input || { rate: 16000, channels: 1, maxSec: 1800 }, hint: '말소리가 든 파일(영상 파일도 됩니다)을 넣거나 바로 녹음하세요.' })));
    }
    if (mode === 'sep') {
      add(scroll, field('나눌 소리', audioPicker('audio', { recordable: false, spec: a.input || { rate: 44100, channels: 2, maxSec: 600 }, hint: '노래 파일을 넣으면 보컬 · 드럼 · 베이스 · 나머지로 나눕니다.' })));
    }

    if (a.langs.length && mode !== 'vc' && mode !== 'sep') {
      const auto = a.langAuto !== null;
      add(
        scroll,
        field(
          '언어',
          h(
            'select',
            {
              class: 'select',
              'data-f': 'language',
              onChange: (e) => {
                form.language = e.target.value;
                saveForm();
              },
            },
            auto ? h('option', { value: '', selected: !form.language }, '자동으로 알아내기') : null,
            a.langs.map((l, i) => h('option', { value: l.id, selected: form.language ? l.id === form.language : !auto && i === 0 }, l.label))
          )
        )
      );
    }

    if (mode === 'music' && a.lyrics) {
      add(scroll, field('가사 (선택)', textArea('lyrics', { rows: 5, placeholder: '노래 가사를 적으면 그 가사로 부릅니다. 비워 두면 연주곡이 됩니다.' })));
    }

    if ((mode === 'music' || mode === 'sfx') && a.seconds) {
      const val = h('span', { class: 'range-val wide' }, fmtSeconds(Number(form.seconds) || a.seconds.def));
      add(
        scroll,
        field(
          '길이',
          h(
            'div',
            { class: 'range-row' },
            h('input', {
              type: 'range',
              min: a.seconds.min,
              max: a.seconds.max,
              step: 1,
              value: Number(form.seconds) || a.seconds.def,
              'data-f': 'seconds',
              onInput: (e) => {
                form.seconds = Number(e.target.value);
                val.textContent = fmtSeconds(form.seconds);
                saveForm();
              },
            }),
            val
          ),
          '길수록 오래 걸리고 메모리를 더 씁니다.'
        )
      );
    }

    if (mode === 'tts' && a.speed) {
      const val = h('span', { class: 'range-val' }, `${Number(form.speed || 1).toFixed(2)}×`);
      add(
        scroll,
        field(
          '빠르기',
          h(
            'div',
            { class: 'range-row' },
            h('input', {
              type: 'range',
              min: 0.5,
              max: 2,
              step: 0.05,
              value: form.speed || 1,
              'data-f': 'speed',
              onInput: (e) => {
                form.speed = Number(e.target.value);
                val.textContent = `${form.speed.toFixed(2)}×`;
                saveForm();
              },
            }),
            val
          )
        )
      );
    }

    if (a.seed && mode !== 'asr' && mode !== 'sep') {
      add(
        scroll,
        h(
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
            { class: 'more-one' },
            field(
              '시드',
              h(
                'div',
                { class: 'seed-row' },
                h('input', {
                  class: 'input num',
                  type: 'number',
                  min: 0,
                  step: 1,
                  placeholder: '무작위',
                  value: form.seed,
                  style: { width: '140px' },
                  'data-f': 'seed',
                  onInput: (e) => {
                    form.seed = e.target.value === '' ? '' : Math.max(0, Math.floor(Number(e.target.value)));
                    saveForm();
                  },
                }),
                h(
                  'button',
                  {
                    class: 'icon-btn',
                    type: 'button',
                    title: '무작위로',
                    onClick: () => {
                      form.seed = '';
                      saveForm();
                      renderForm();
                    },
                  },
                  icon('dice', 16)
                )
              ),
              '같은 시드와 같은 입력이면 같은 소리가 나옵니다. 비워 두면 매번 다릅니다.'
            )
          )
        )
      );
    }

    goBtn = h('button', { class: 'btn go primary', type: 'button', 'data-act': 'go', onClick: () => (running() ? stop() : start()) });
    goHint = h('span', { class: 'fld-hint center' });
    add(formBox, scroll, h('div', { class: 'form-foot' }, goBtn, goHint));
    syncGo();
  }

  // ---------- 하기 ----------
  const job = () => M.job;
  const running = () => !!(job() && job().status === 'running');

  // 아직 빠진 것(없으면 '')
  function missing() {
    const m = current();
    const a = audioOf(m);
    if (!m || !a || !form) return '모델을 고르세요';
    const mode = modeNow();
    const text = String(form.text || '').trim();
    if (TEXT_MODES.includes(mode) && !text) return mode === 'music' || mode === 'sfx' ? '어떤 소리를 만들지 적어 주세요' : '읽을 글을 적어 주세요';
    if (mode === 'clone') {
      if (!inputs.voiceRef) return '흉내 낼 목소리 녹음을 넣어 주세요';
      if (a.refText === 'required' && !String(form.refText || '').trim()) return '녹음에서 말한 내용을 적어 주세요';
    }
    if (mode === 'design' && !String(form.instruct || '').trim()) return '어떤 목소리인지 적어 주세요';
    if (mode === 'vc') {
      if (!inputs.audio) return '바꿀 소리를 넣어 주세요';
      if (!inputs.voiceRef) return '닮게 할 목소리 녹음을 넣어 주세요';
    }
    if ((mode === 'asr' || mode === 'sep') && !inputs.audio) return mode === 'asr' ? '받아 적을 소리를 넣어 주세요' : '나눌 소리를 넣어 주세요';
    return '';
  }

  function syncGo() {
    if (!goBtn) return;
    const e = engine();
    clear(goBtn);
    goBtn.classList.toggle('danger', running());
    goBtn.classList.toggle('primary', !running());
    if (running()) {
      goBtn.disabled = false;
      goBtn.title = '';
      goBtn.append(icon('stop', 15), '중지');
      if (goHint) goHint.textContent = '';
      return;
    }
    const ready = e && e.state === 'ready';
    const miss = missing();
    goBtn.disabled = !ready || !!miss;
    goBtn.title = !ready ? '엔진을 먼저 내려받아야 합니다' : miss;
    goBtn.append(icon(modeNow() === 'asr' ? 'edit' : 'wave', 15), goLabel(modeNow()));
    if (goHint) goHint.textContent = ready && miss ? miss : '';
  }

  const goLabel = (mode) => ({ tts: '읽어 주기', clone: '이 목소리로 읽기', design: '읽어 주기', vc: '목소리 바꾸기', asr: '받아 적기', music: '음악 만들기', sfx: '효과음 만들기', sep: '소리 나누기' }[mode] || '시작');

  async function start() {
    const m = current();
    if (!m || !form || running()) return;
    const miss = missing();
    if (miss) return toast(miss + '.', 'error');
    const mode = modeNow();
    const payload = {
      model: m.id,
      mode,
      text: form.text,
      voice: form.voice,
      language: form.language,
      speed: Number(form.speed) || 1,
      instruct: form.instruct,
      refText: form.refText,
      lyrics: form.lyrics,
      seconds: Number(form.seconds) || undefined,
      seed: form.seed === '' || form.seed == null ? -1 : Math.floor(Number(form.seed)),
    };
    if (inputs.audio && ['vc', 'asr', 'sep'].includes(mode)) Object.assign(payload, { audio: inputs.audio.dataUrl, audioName: inputs.audio.name });
    if (inputs.voiceRef && ['clone', 'vc'].includes(mode)) Object.assign(payload, { voiceRef: inputs.voiceRef.dataUrl, refName: inputs.voiceRef.name });
    try {
      goBtn.disabled = true;
      M.job = await api.media.generate(payload);
      store.emit('media:job');
    } catch (e) {
      toast(String(e.message || e), 'error', 7000);
      syncGo();
    }
  }

  const stop = () => api.media.cancel().catch(() => {});

  // ---------- 결과 하나 ----------
  const taskLabel = (o) => AUDIO_TASKS[o.task] || '소리';
  // 목록에서 이 결과를 부르는 이름
  function titleOf(o) {
    if (o.ext === 'txt') return o.text || '';
    if (o.task === 'vc' || o.task === 'sep') return (o.audioName || taskLabel(o)) + (o.label ? ` · ${o.label}` : '');
    return o.prompt || taskLabel(o);
  }
  function playerOf(o, { big = false } = {}) {
    if (o.ext === 'txt') {
      return h('div', { class: 'aud-text' + (big ? ' big' : '') }, o.text || '');
    }
    const a = h('audio', { controls: true, src: o.url, preload: big ? 'metadata' : 'none' });
    a.addEventListener('error', () => a.replaceWith(h('div', { class: 'no-play' }, icon('wave', 16), '재생하지 못했습니다. [폴더에서 보기]로 열어 보세요.')));
    return a;
  }

  // ---------- 지금 하는 것 ----------
  let elapsedEl = null;
  function renderNow() {
    const j = job();
    const e = engine();
    const p = M.engineProgress[K.engine] || (e && e.state === 'installing' ? e : null);
    clear(nowBox);
    elapsedEl = null;
    if (M.enginesLoaded && (!e || e.state !== 'ready')) {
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
      nowBox.appendChild(h('div', { class: 'now-empty' }, icon(K.icon, 30), h('div', null, EMPTY_HINT[modeNow()] || '왼쪽에서 시작하세요.'), h('div', { class: 'muted' }, '하는 동안에는 대화 모델이 메모리에서 내려갑니다. 한 번에 하나씩 합니다.')));
      return;
    }
    if (j.status === 'running') {
      elapsedEl = h('span', { class: 'now-time' }, fmtDuration(Date.now() - j.startedAt));
      const other = j.kind !== kind ? ` (${kindOf(j.kind) ? kindOf(j.kind).label : j.kind})` : '';
      const own = j.kind === kind;
      nowBox.appendChild(
        h(
          'div',
          { class: 'now-run audio' },
          h('div', { class: 'now-wave' }, h('span', { class: 'spinner big' })),
          h(
            'div',
            { class: 'now-info' },
            h('div', { class: 'now-stage' }, `${j.text || '준비 중'}` + (j.steps ? ` ${j.step}/${j.steps}` : '') + other),
            own ? h('div', { class: 'bar indet' }, h('div', { class: 'bar-fill' })) : h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: { width: Math.max(0, Math.min(100, j.percent || 0)) + '%' } })),
            h('div', { class: 'now-sub' }, `${j.modelName} · `, elapsedEl),
            own ? h('div', { class: 'now-note' }, '소리 엔진은 얼마나 됐는지 알려 주지 않습니다. 처음에는 모델을 올리느라 더 걸립니다.') : null,
            h('div', { class: 'now-prompt' }, (j.params && (j.params.text || j.params.prompt || j.params.audioName)) || ''),
            h('button', { class: 'btn danger', 'data-act': 'stop', onClick: stop }, icon('stop', 14), '중지')
          )
        )
      );
      return;
    }
    if (j.status === 'error') {
      nowBox.appendChild(h('div', { class: 'banner bad' }, h('div', null, h('strong', null, '하지 못했습니다. '), j.error || '알 수 없는 오류'), j.kind === kind ? h('button', { class: 'btn', onClick: start }, icon('refresh', 14), '다시 시도') : null));
      return;
    }
    if (j.status === 'cancelled') {
      nowBox.appendChild(h('div', { class: 'banner info' }, h('div', null, '중지했습니다.')));
      return;
    }
    if (j.kind !== kind || !j.outputs || !j.outputs.length) return;
    // 방금 만든 것
    nowBox.appendChild(
      h(
        'div',
        { class: 'now-done-audio' },
        j.outputs.map((o) =>
          h(
            'div',
            { class: 'aud-card', 'data-out': o.id },
            h('div', { class: 'aud-card-top' }, h('span', { class: 'tag accent' }, o.label || taskLabel(o)), o.seconds ? h('span', { class: 'muted' }, fmtSeconds(o.seconds)) : null, h('span', { class: 'grow' }), o.ext === 'txt' ? h('button', { class: 'btn small', onClick: (e) => copyText(o.text || '', e.currentTarget) }, icon('copy', 13), '복사') : null, h('button', { class: 'btn small ghost', onClick: () => openViewer(o) }, '자세히')),
            playerOf(o, { big: true })
          )
        )
      )
    );
    nowBox.appendChild(h('div', { class: 'now-cap' }, `${j.modelName} · ${fmtDuration(j.endedAt - j.startedAt)} 걸림` + (j.outputs[0].seed !== null && j.outputs[0].seed !== undefined ? ` · 시드 ${j.outputs[0].seed}` : '')));
  }

  // ---------- 만든 것들 ----------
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
      galBox.appendChild(h('div', { class: 'empty' }, '아직 만든 소리가 없습니다.'));
      return;
    }
    for (const o of gallery.items) {
      galBox.appendChild(
        h(
          'div',
          { class: 'aud-row', 'data-out': o.id },
          h(
            'div',
            { class: 'aud-row-main' },
            h('div', { class: 'aud-row-title', title: titleOf(o).slice(0, 400) }, h('span', { class: 'tag mini' }, taskLabel(o)), h('span', { class: 'aud-row-text' }, titleOf(o))),
            h('div', { class: 'aud-row-sub' }, [o.modelName, o.voiceLabel, o.seconds ? fmtSeconds(o.seconds) : '', o.createdAt ? timeAgo(o.createdAt) : ''].filter(Boolean).join(' · '))
          ),
          o.ext === 'txt' ? h('button', { class: 'btn small', onClick: (e) => copyText(o.text || '', e.currentTarget) }, icon('copy', 13), '복사') : playerOf(o),
          h('button', { class: 'icon-btn', title: '자세히 · 저장 · 삭제', 'data-act': 'detail', onClick: () => openViewer(o) }, icon('info', 16))
        )
      );
    }
    if (gallery.items.length < gallery.total) galMore.appendChild(h('button', { class: 'btn', onClick: () => loadGallery(false) }, `더 보기 (${gallery.total - gallery.items.length}${K.unit} 남음)`));
  }

  // 결과 하나를 자세히 보고, 저장 · 다시 쓰기 · 삭제
  function openViewer(o) {
    let close = () => {};
    const row = (k, v) => (v === undefined || v === null || v === '' ? null : h('div', { class: 'vrow' }, h('span', { class: 'vk' }, k), h('span', { class: 'vv' }, String(v))));
    const reuse = () => {
      const m = models().find((x) => x.id === o.model);
      if (m && m.id !== modelId) {
        resetInputs();
        modelId = m.id;
        renderModels();
      }
      const cur = current();
      if (!cur) return toast('이 결과를 만든 모델이 지금은 설치되어 있지 않습니다.', 'error');
      form = { ...loadForm(cur), mode: modesOf(cur).includes(o.task) ? o.task : modesOf(cur)[0], text: o.prompt || '', voice: o.voice || '', language: o.task === 'asr' ? '' : o.language || '', instruct: o.instruct || '', refText: o.refText || '', lyrics: o.lyrics || '', seed: o.seed === null || o.seed === undefined ? '' : o.seed };
      if (o.speed) form.speed = o.speed;
      if ((o.task === 'music' || o.task === 'sfx') && o.seconds) form.seconds = Math.round(o.seconds);
      saveForm();
      renderForm();
      renderNow();
      close();
      toast('이 결과의 설정을 왼쪽에 채웠습니다.' + (o.audioName || o.refName ? ' 넣었던 소리 파일은 다시 넣어 주세요.' : ''), 'ok', 5000);
    };
    const canReuse = o.task !== 'sep' && o.task !== 'asr';
    const body = h(
      'div',
      { class: 'viewer audio' },
      h('div', { class: 'viewer-media audio' }, playerOf(o, { big: true })),
      h(
        'div',
        { class: 'viewer-side' },
        o.prompt ? h('div', { class: 'viewer-prompt' }, o.prompt) : null,
        o.lyrics ? h('div', { class: 'viewer-neg' }, '가사: ' + o.lyrics) : null,
        h(
          'div',
          { class: 'vrows' },
          row('하는 일', taskLabel(o) + (o.label ? ` · ${o.label}` : '')),
          row('모델', `${o.modelName || ''}${o.quant ? ' · ' + o.quant : ''}`),
          row('목소리', o.voiceLabel || o.voice),
          row(o.task === 'design' ? '목소리 설명' : '말투', o.instruct),
          row('언어', o.language),
          row('넣은 소리', o.audioName),
          row('목소리 녹음', o.refName),
          row('녹음 내용', o.refText),
          row('길이', o.seconds ? fmtSeconds(o.seconds) : ''),
          row('형식', o.sampleRate ? `${o.sampleRate}Hz · ${o.channels === 2 ? '스테레오' : '모노'} · WAV` : ''),
          row('빠르기', o.speed && o.speed !== 1 ? `${o.speed}×` : ''),
          row('시드', o.seed),
          row('걸린 시간', o.elapsedMs ? fmtDuration(o.elapsedMs) : ''),
          row('만든 때', o.createdAt ? `${new Date(o.createdAt).toLocaleString('ko-KR')} (${timeAgo(o.createdAt)})` : ''),
          row('파일', `${o.file} · ${fmtBytes(o.bytes)}`)
        ),
        h(
          'div',
          { class: 'viewer-actions' },
          canReuse ? h('button', { class: 'btn', 'data-act': 'reuse', onClick: reuse }, icon('refresh', 14), '이 설정으로 다시') : null,
          h('button', { class: 'btn', onClick: (e) => copyText(o.ext === 'txt' ? o.text || '' : o.prompt || '', e.currentTarget) }, icon('copy', 14), '글 복사'),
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
              'data-act': 'delete',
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
    modal({ body, width: 860, cls: 'viewer-modal', actions: [{ label: '닫기', value: false }], onOpen: (c) => (close = c) });
  }

  const unsub = store.subscribe((what) => {
    if (what === 'media:engines') {
      renderStatus();
      renderNow();
      syncGo();
    } else if (what === 'media:models') {
      const had = modelId;
      renderModels();
      if (modelId !== had || !formBox.firstChild || !current()) {
        if (modelId !== had) resetInputs();
        form = current() ? loadForm(current()) : null;
        renderForm();
      }
    } else if (what === 'media:catalog') {
      // 모델이 하는 일 · 목소리 목록을 이제 알게 됐다. 이미 그려 둔 입력 칸(넣어 둔 소리)은 건드리지 않는다
      if (!goBtn) {
        if (current()) form = loadForm(current());
        renderForm();
        renderNow();
      }
    } else if (what === 'media:job') {
      const j = job();
      renderNow();
      syncGo();
      if (j && j.status !== 'running' && j.id !== lastJobId) {
        lastJobId = j.id;
        loadGallery(true);
      }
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
    for (const fn of pickerCleanups) fn();
    resetInputs();
    unsub();
    clearInterval(tick);
    clearTimeout(galleryTimer);
  };
}

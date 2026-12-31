// 소리 화면: 왼쪽에 입력(모델이 하는 일마다 다르다), 오른쪽에 지금 하는 것과 그동안 만든 것.
//   하는 일: 글 → 음성 · 목소리 복제 · 목소리 설계 · 목소리 바꾸기 · 받아쓰기 · 음악 · 효과음 · 소리 나누기
// 이미지 · 영상 화면(studio.js)과 같은 뼈대를 쓴다. 소리 엔진은 진행률을 알려 주지 않아서 흐른 시간만 보여 준다.
import { api, h, add, clear, patch, icon, fmtBytes, fmtDuration, timeAgo, toast, copyText } from './util.js';
import { store, navigate, refreshMediaStatus, refreshMediaModels } from './app.js';
import { engineChip, engineBanner, fillModels } from './studio-common.js';
import { queued, runButtons, batchText, queueView, tellQueued, once } from './studio-queue.js';
import { mountGallery } from './gallery.js';
import { openViewer, row } from './viewer.js';
import { kindOf, AUDIO_TASKS, AUDIO_ABOUT } from './kinds.js';
import { toWav, startRecording, fmtSeconds } from './wav.js';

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

// 눌러서 채우는 예시: [단추의 글, 넣을 글]. add: 적은 글 뒤에 덧붙인다(다시 누르면 뺀다), 아니면 통째로 바꾼다
// 음악 · 효과음 모델은 영어를 훨씬 잘 알아들어서 영어로 넣는다
const IDEAS = {
  music: { add: true, list: [['로파이', 'lo-fi hip hop'], ['발라드', 'emotional ballad'], ['재즈', 'smooth jazz'], ['댄스', 'upbeat dance pop'], ['록', 'rock band'], ['영화 음악', 'cinematic orchestra'], ['잔잔하게', 'calm and gentle'], ['신나게', 'energetic'], ['슬프게', 'melancholic'], ['피아노', 'piano'], ['통기타', 'acoustic guitar'], ['신시사이저', 'warm synthesizer']] },
  voice: { add: true, list: [['여성 보컬', 'female vocals'], ['남성 보컬', 'male vocals']] }, // 가사를 부를 수 있는 모델에만
  sfx: { list: [['빗소리', 'heavy rain on a window'], ['천둥', 'distant thunder rumble'], ['파도', 'ocean waves on a beach'], ['발소리', 'footsteps on gravel, close up'], ['문 여는 소리', 'old wooden door creaking open'], ['박수', 'crowd applause in a hall'], ['폭발', 'big explosion with falling debris'], ['알림음', 'soft notification chime']] },
  design: { list: ['차분하고 낮은 중년 남성 해설자', '밝고 또렷한 젊은 여성 아나운서', '따뜻하게 동화를 읽어 주는 할머니', '장난기 많은 어린아이'].map((t) => [t, t]) },
  tts: { list: ['밝고 빠르게', '차분하게', '속삭이듯이', '슬프게'].map((t) => [t, t]) },
};
// 가사에 넣는 구간 표시(음악 모델이 알아듣는 말)
const LYRIC_PARTS = [['절', '[verse]'], ['후렴', '[chorus]'], ['브리지', '[bridge]']];
const LENGTHS = [3, 5, 10, 30, 60, 120, 180];

export function mountStudioAudio(root, { model, mode: wanted = '' }) {
  const K = kindOf(kind);
  const M = store.media;
  const lastKey = 'studio:last:' + kind;
  let modelId = model || localStorage.getItem(lastKey) || '';
  let form = null;
  const inputs = { audio: null, voiceRef: null }; // 넣은 소리(저장하지 않는다): { dataUrl, url, seconds, name, cut, fullSeconds }
  const recorders = new Set();
  let pickerCleanups = []; // 입력 칸을 다시 그릴 때 하던 녹음을 멈춘다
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
  const bannerBox = h('div', { class: 'contents' }); // 엔진 안내
  const resultBox = h('div', { class: 'contents' }); // 하는 중 · 방금 만든 것
  const queueBox = h('div', { class: 'contents' }); // 기다리는 것들
  const nowBox = h('div', { class: 'stage-now' }, bannerBox, resultBox, queueBox);
  const gallery = mountGallery({ K, cell: rowOf, open: enlarge, onGone: gone, cls: 'list' });
  const view = h(
    'div',
    { class: 'studio studio-audio' },
    h(
      'header',
      { class: 'topbar' },
      h('button', { class: 'icon-btn', title: '모델 목록으로', 'data-act': 'back', onClick: () => navigate('home', { kind }) }, icon('back', 18)),
      h('div', { class: 'studio-title' }, icon(K.icon, 17), K.tab),
      modelSel,
      h('div', { class: 'topbar-right' }, statusBox)
    ),
    h('div', { class: 'studio-body' }, formBox, h('main', { class: 'studio-stage' }, nowBox, gallery.el))
  );
  root.appendChild(view);

  const renderModels = () => (modelId = fillModels(modelSel, models(), modelId));
  const renderStatus = () => patch(statusBox, engineChip(K.engine));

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

    let asking = false; // 마이크를 여는 중
    async function record() {
      if (rec || busy || asking) return;
      asking = true;
      let r;
      try {
        r = await startRecording();
      } catch (e) {
        return toast(e.message, 'error', 9000);
      } finally {
        asking = false;
      }
      // 마이크가 열리는 사이에 이 칸이 사라졌으면(화면을 나감, 모델을 바꿈) 바로 끈다 — 두면 앱을 끌 때까지 마이크가 켜져 있다
      if (!box.isConnected) return r.cancel();
      rec = r;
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
          h('div', { class: 'aud-drop' }, icon('upload', 20), '소리 파일을 여기에 끌어다 놓으세요'),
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

  // ---------- 목소리 고르기 ----------
  // 이름표는 "Heart · 미국 영어 여성" 모양이다. 많으면(Kokoro 54개) 말마다 나눠 보여 준다
  function voicePicker(a) {
    const list = a.voices.map((v) => {
      const [name, rest = ''] = v.label.split(' · ');
      const m = /^(.*?)\s*(여성|남성)?$/.exec(rest);
      return { id: v.id, name, lang: m[1] || '그 밖', sex: m[2] || '' };
    });
    const picked = () => list.find((v) => v.id === form.voice) || list.find((v) => v.id === a.defaultVoice) || list[0];
    const langs = [...new Set(list.map((v) => v.lang))];
    const split = list.length > 12 && langs.length > 1;
    let lang = picked().lang;
    const box = h('div', { class: 'voices', 'data-f': 'voice' });
    const draw = () => {
      box.dataset.value = picked().id;
      patch(
        box,
        split ? h('div', { class: 'ideas' }, langs.map((l) => h('button', { class: 'chip toggle' + (l === lang ? ' on' : ''), type: 'button', 'data-lang': l, onClick: () => ((lang = l), draw()) }, l))) : null,
        h(
          'div',
          { class: 'voice-grid', role: 'radiogroup', 'aria-label': '목소리' },
          list
            .filter((v) => !split || v.lang === lang)
            .map((v) =>
              h(
                'button',
                {
                  class: 'voice' + (v === picked() ? ' on' : ''),
                  type: 'button',
                  role: 'radio',
                  'aria-checked': v === picked() ? 'true' : 'false',
                  'data-voice': v.id,
                  onClick: () => {
                    form.voice = v.id;
                    saveForm();
                    draw();
                  },
                },
                h('strong', null, v.name),
                h('span', null, (split ? [v.sex] : [v.lang, v.sex]).filter(Boolean).join(' '))
              )
            )
        )
      );
    };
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
            if (!e.repeat && !goBtn.disabled) go();
          }
        },
      });
      t.value = form[key] || '';
      return t;
    };

    // 예시 단추들. key: 채울 칸
    const ideas = (key, { add: more, list: items }) => {
      const box = h('div', { class: 'ideas' });
      const parts = () => String(form[key] || '').split(',').map((s) => s.trim()).filter(Boolean);
      const has = (t) => (more ? parts().includes(t) : String(form[key] || '').trim() === t);
      const draw = () => patch(box, items.map(([label, t]) => h('button', { class: 'chip toggle' + (has(t) ? ' on' : ''), type: 'button', title: label === t ? '' : t, 'data-idea': t, onClick: () => put(t) }, label)));
      const put = (t) => {
        form[key] = !more ? t : has(t) ? parts().filter((x) => x !== t).join(', ') : [...parts(), t].join(', ');
        const el = scroll.querySelector(`[data-f="${key}"]`);
        el.value = form[key];
        el.dispatchEvent(new Event('input'));
        draw();
      };
      draw();
      box._draw = draw;
      return box;
    };
    const scroll = h('div', { class: 'form-scroll' });
    scroll.addEventListener('input', () => scroll.querySelectorAll('.ideas').forEach((b) => b._draw && b._draw()));
    const [title, about] = AUDIO_ABOUT[mode] || ['', ''];
    add(scroll, h('div', { class: 'form-lead' }, h('h2', null, title), h('p', null, about)));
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
      const count = h('span', { class: 'fld-hint', 'data-count': '' });
      const box = textArea('text', { rows: 7, placeholder: '소리 내어 읽을 글을 적어 주세요.' });
      const tell = () => {
        const t = String(form.text || '').trim();
        const wide = (t.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || []).length; // 한글 · 한자 · 가나는 한 자가 한 소리마디쯤이다
        const sec = Math.max(1, Math.round(wide / 5.5 + (t.length - wide) / 14));
        count.textContent = t ? `${t.length.toLocaleString()}자 · 읽는 데 약 ${sec < 60 ? sec + '초' : Math.round(sec / 60) + '분'}` : '';
      };
      box.addEventListener('input', tell);
      tell();
      add(scroll, h('div', { class: 'fld' }, h('span', { class: 'fld-label' }, '읽을 글'), box, count));
    }
    if (mode === 'music' || mode === 'sfx') {
      add(
        scroll,
        field(
          mode === 'music' ? '어떤 음악' : '어떤 소리',
          textArea('text', { rows: 4, placeholder: mode === 'music' ? '분위기 · 장르 · 악기를 적어 주세요. 예: 따뜻한 로파이 힙합, 부드러운 전자 피아노' : '예: 자갈길을 걷는 발소리, 가까이에서' }),
          a.langs.length ? '' : '영어로 적으면 더 잘 알아듣습니다. 아래를 누르면 영어로 채워 줍니다.'
        ),
        ideas('text', mode === 'sfx' ? IDEAS.sfx : a.lyrics ? { add: true, list: [...IDEAS.music.list, ...IDEAS.voice.list] } : IDEAS.music)
      );
    }

    if (mode === 'tts' && a.voices.length) {
      add(
        scroll,
        field(
          '목소리',
          voicePicker(a),
          ''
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
          ''
        ),
        ideas('instruct', IDEAS[mode])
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
      const box = textArea('lyrics', { rows: 7, placeholder: '노래 가사를 적으면 그 가사로 부릅니다. 비워 두면 연주곡이 됩니다.' });
      const putPart = (tag) => {
        const at = box.selectionStart ?? box.value.length;
        const before = box.value.slice(0, at);
        const text = (before && !before.endsWith('\n') ? '\n' : '') + tag + '\n';
        box.value = before + text + box.value.slice(at);
        box.dispatchEvent(new Event('input'));
        box.focus();
        box.setSelectionRange(at + text.length, at + text.length);
      };
      add(scroll, field('가사 (선택)', box), h('div', { class: 'ideas' }, h('span', { class: 'muted' }, '구간 넣기'), LYRIC_PARTS.map(([label, tag]) => h('button', { class: 'chip toggle', type: 'button', title: tag, 'data-part': tag, onClick: () => putPart(tag) }, label))));
    }

    if ((mode === 'music' || mode === 'sfx') && a.seconds) {
      const val = h('span', { class: 'range-val wide' }, fmtSeconds(Number(form.seconds) || a.seconds.def));
      const quick = h('div', { class: 'ideas' });
      const drawQuick = () => patch(quick, LENGTHS.filter((s) => s >= a.seconds.min && s <= a.seconds.max).map((s) => h('button', { class: 'chip toggle' + (Number(form.seconds) === s ? ' on' : ''), type: 'button', 'data-len': String(s), onClick: () => setLen(s) }, s < 60 ? `${s}초` : `${s / 60}분`)));
      const setLen = (s) => {
        const el = scroll.querySelector('[data-f=seconds]');
        el.value = String(s);
        el.dispatchEvent(new Event('input'));
      };
      quick._draw = drawQuick;
      drawQuick();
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
                drawQuick();
              },
            }),
            val
          )
        ),
        quick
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

    goBtn = h('button', { class: 'btn go primary', type: 'button', 'data-act': 'go', onClick: () => go() });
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
    const ready = e && e.state === 'ready';
    const miss = missing();
    const wait = queued(); // 하는 중이거나 기다리는 것이 있다: 그 뒤에 선다
    goBtn.disabled = !ready || !!miss;
    goBtn.title = !ready ? '엔진을 먼저 내려받아야 합니다' : miss || (wait ? '지금 것이 끝나면 이어서 합니다' : '');
    clear(goBtn).append(icon(wait ? 'plus' : modeNow() === 'asr' ? 'edit' : 'wave', 15), wait ? '대기열에 넣기' : goLabel(modeNow()));
    if (goHint) goHint.textContent = ready && miss ? miss : '';
  }

  const goLabel = (mode) => ({ tts: '읽어 주기', clone: '이 목소리로 읽기', design: '읽어 주기', vc: '목소리 바꾸기', asr: '받아 적기', music: '음악 만들기', sfx: '효과음 만들기', sep: '소리 나누기' }[mode] || '시작');

  async function start() {
    const m = current();
    if (!m || !form) return;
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
      const r = await api.media.generate(payload);
      Object.assign(M, { job: r.job, queue: r.queue });
      store.emit('media:job');
      tellQueued(r);
    } catch (e) {
      toast(String(e.message || e), 'error', 7000);
      syncGo();
    }
  }
  const go = once(start);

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
  let shown = ''; // 지금 보이는 것(하는 중이면 'running')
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
    // 방금 만든 소리는 듣는 중일 수 있다: 달라진 것이 없으면 그대로 둔다
    const key = JSON.stringify(j ? [j.id, j.status, (j.outputs || []).map((o) => o.id)] : modeNow());
    if (key === shown) return;
    shown = key;
    elapsedEl = null;
    add(clear(resultBox), endedView(j));
  }

  function runningView(j) {
    const other = j.kind !== kind ? ` (${kindOf(j.kind) ? kindOf(j.kind).label : j.kind})` : '';
    const own = j.kind === kind;
    return h(
      'div',
      { class: 'now-run audio' },
      h('div', { class: 'now-wave' }, h('span', { class: 'spinner big' })),
      h(
        'div',
        { class: 'now-info' },
        h('div', { class: 'now-stage' }, `${j.text || '준비 중'}` + (j.steps ? ` ${j.step}/${j.steps}` : '') + other),
        own ? h('div', { class: 'bar indet' }, h('div', { class: 'bar-fill' })) : h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: { width: Math.max(0, Math.min(100, j.percent || 0)) + '%' } })),
        h('div', { class: 'now-sub' }, `${j.modelName} · `, h('span', { class: 'now-time' }, fmtDuration(Date.now() - j.startedAt)), h('span', { class: 'now-batch' }, batchText(j).map((t) => ' · ' + t))),
        own ? h('div', { class: 'now-note' }, '소리 엔진은 얼마나 됐는지 알려 주지 않습니다. 처음에는 모델을 올리느라 더 걸립니다.') : null,
        h('div', { class: 'now-prompt' }, (j.params && (j.params.text || j.params.prompt || j.params.audioName)) || ''),
        runButtons()
      )
    );
  }

  // 하고 있지 않을 때: 안내 · 실패한 까닭 · 방금 만든 것
  function endedView(j) {
    if (!j) return h('div', { class: 'now-empty' }, icon(K.icon, 30), h('div', null, EMPTY_HINT[modeNow()] || '왼쪽에서 시작하세요.'), h('div', { class: 'muted' }, '하는 중에 또 누르면 대기열에 들어가 차례로 합니다. 하는 동안에는 대화 모델이 메모리에서 내려갑니다.'));
    if (j.status === 'error') return h('div', { class: 'banner bad' }, h('div', null, h('strong', null, '하지 못했습니다. '), j.error || '알 수 없는 오류'), j.kind === kind ? h('button', { class: 'btn', onClick: () => go() }, icon('refresh', 14), '다시 시도') : null);
    if (j.status === 'cancelled') return h('div', { class: 'banner info' }, h('div', null, '중지했습니다.'));
    if (j.kind !== kind || !j.outputs || !j.outputs.length) return null;
    return [
      h(
        'div',
        { class: 'now-done-audio' },
        j.outputs.map((o) =>
          h(
            'div',
            { class: 'aud-card', 'data-out': o.id },
            h('div', { class: 'aud-card-top' }, h('span', { class: 'tag accent' }, o.label || taskLabel(o)), o.seconds ? h('span', { class: 'muted' }, fmtSeconds(o.seconds)) : null, h('span', { class: 'grow' }), o.ext === 'txt' ? h('button', { class: 'btn small', onClick: (e) => copyText(o.text || '', e.currentTarget) }, icon('copy', 13), '복사') : null, h('button', { class: 'btn small ghost', onClick: () => enlarge(o) }, '자세히')),
            playerOf(o, { big: true })
          )
        )
      ),
      h('div', { class: 'now-cap' }, `${j.modelName} · ${fmtDuration(j.endedAt - j.startedAt)} 걸림` + (j.outputs[0].seed !== null && j.outputs[0].seed !== undefined ? ` · 시드 ${j.outputs[0].seed}` : '')),
    ];
  }

  // ---------- 만든 것들 ----------
  // 목록의 한 줄
  function rowOf(o, { check, star, tags }) {
    return h(
      'div',
      { class: 'aud-row' },
      check,
      h(
        'div',
        { class: 'aud-row-main' },
        h('div', { class: 'aud-row-title', title: titleOf(o).slice(0, 400) }, h('span', { class: 'tag mini' }, taskLabel(o)), h('span', { class: 'aud-row-text' }, titleOf(o)), tags),
        h('div', { class: 'aud-row-sub' }, [o.modelName, o.voiceLabel, o.seconds ? fmtSeconds(o.seconds) : '', new Date(o.createdAt).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' })].filter(Boolean).join(' · '))
      ),
      o.ext === 'txt' ? h('button', { class: 'btn small', onClick: (e) => copyText(o.text || '', e.currentTarget) }, icon('copy', 13), '복사') : playerOf(o),
      star,
      h('button', { class: 'icon-btn gal-open', title: '자세히 · 저장 · 휴지통', 'data-act': 'detail' }, icon('info', 16))
    );
  }

  // 휴지통으로 가거나 지워진 것은 "방금 만든 것"에서도 뺀다
  function gone(ids) {
    if (!M.job || !(M.job.outputs || []).some((o) => ids.includes(o.id))) return;
    M.job = { ...M.job, outputs: M.job.outputs.filter((o) => !ids.includes(o.id)) };
    renderNow();
  }

  // ---------- 자세히 보기 ----------
  function enlarge(o) {
    openViewer(o, { gallery, content: contentOf, width: 860, cls: 'audio' });
  }

  function contentOf(o, { close }) {
    return {
      media: () => playerOf(o, { big: true }),
      info: [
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
      ],
      actions: [
        o.task !== 'sep' && o.task !== 'asr' ? h('button', { class: 'btn', 'data-act': 'reuse', onClick: () => reuse(o, close) }, icon('refresh', 14), '이 설정으로 다시') : null,
        h('button', { class: 'btn', onClick: (e) => copyText(o.ext === 'txt' ? o.text || '' : o.prompt || '', e.currentTarget) }, icon('copy', 14), '글 복사'),
      ],
    };
  }

  function reuse(o, close) {
    const cur = models().find((x) => x.id === o.model);
    if (!cur) return toast('이 결과를 만든 모델이 지금은 설치되어 있지 않습니다.', 'error');
    if (cur.id !== modelId) {
      saveForm();
      resetInputs();
      modelId = cur.id;
      renderModels();
    }
    form = { ...loadForm(cur), mode: modesOf(cur).includes(o.task) ? o.task : modesOf(cur)[0], text: o.prompt || '', voice: o.voice || '', language: o.task === 'asr' ? '' : o.language || '', instruct: o.instruct || '', refText: o.refText || '', lyrics: o.lyrics || '', seed: o.seed === null || o.seed === undefined ? '' : o.seed };
    if (o.speed) form.speed = o.speed;
    if ((o.task === 'music' || o.task === 'sfx') && o.seconds) form.seconds = Math.round(o.seconds);
    saveForm();
    renderForm();
    renderNow();
    close();
    toast('이 결과의 설정을 왼쪽에 채웠습니다.' + (o.audioName || o.refName ? ' 넣었던 소리 파일은 다시 넣어 주세요.' : ''), 'ok', 5000);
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
    } else if (what === 'media:job' || what === 'media:queue') {
      renderNow();
      syncGo();
    } else if (what === 'media:outputs') {
      clearTimeout(galleryTimer);
      galleryTimer = setTimeout(gallery.load, 150);
    }
  });

  renderModels();
  renderStatus();
  form = current() ? loadForm(current()) : null;
  if (form && modesOf(current()).includes(wanted)) form.mode = wanted;
  renderForm();
  renderNow();
  gallery.load();
  refreshMediaStatus();
  refreshMediaModels();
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
    for (const fn of pickerCleanups) fn();
    resetInputs();
    unsub();
    gallery.dispose();
    clearInterval(tick);
    clearTimeout(galleryTimer);
  };
}

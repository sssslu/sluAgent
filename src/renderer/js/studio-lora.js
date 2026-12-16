// 만들기 화면(이미지 · 영상)의 LoRA 칸: 고른 LoRA 와 세기, 그리고 가져오기 · 지우기 창.
//   loraField({ get, set, highNoise }) → { el, render() }
//     get() → [{ file, weight, highNoise }] (폼에 든 값)   set(list) → 폼에 넣고 저장
//     highNoise: 두 단계로 그리는 모델(Wan 2.2 A14B)인가 — 맞으면 "앞 단계에" 표시를 고를 수 있다
import { api, h, add, clear, icon, fmtBytes, timeAgo, toast, confirmDialog, modal } from './util.js';
import { store, refreshMediaLoras } from './app.js';

export const LORA_MAX = 8;
const M = () => store.media;
const stemOf = (file) => String(file).replace(/\.[^.]+$/, '');
const clampW = (v) => (Number.isFinite(Number(v)) && v !== '' ? Math.round(Math.min(4, Math.max(-4, Number(v))) * 100) / 100 : 1);

// 화면에 적을 한 줄: "이름 × 0.8"
export const loraText = (list) => (Array.isArray(list) ? list.map((l) => `${stemOf(l.file)} × ${l.weight}${l.highNoise ? ' (앞 단계)' : ''}`).join(', ') : '');

export function loraField({ get, set, highNoise = false }) {
  const rows = h('div', { class: 'lora-rows' });
  const addBtn = h('button', { class: 'btn small', type: 'button', 'data-act': 'lora-add', onClick: () => openPicker() }, icon('plus', 14), 'LoRA 넣기');
  const count = h('span', { class: 'fld-count' });
  const el = h(
    'div',
    { class: 'fld lora-fld', 'data-in': 'lora' },
    h('span', { class: 'fld-label' }, 'LoRA', count),
    rows,
    h('div', { class: 'lora-foot' }, addBtn),
    h('span', { class: 'fld-hint' }, '그림체 · 인물 같은 것을 덧입히는 작은 파일입니다. 이 모델용으로 만든 것만 듣습니다. 세기는 보통 0.6 ~ 1.')
  );
  const known = () => (M().loras || []).map((l) => l.file);

  function render() {
    const list = get();
    clear(rows);
    count.textContent = list.length ? ` ${list.length}` : '';
    addBtn.disabled = list.length >= LORA_MAX;
    addBtn.title = list.length >= LORA_MAX ? `한 번에 ${LORA_MAX}개까지 넣을 수 있습니다` : '';
    const have = M().loras ? known() : null;
    list.forEach((l, i) => {
      const gone = have && !have.includes(l.file);
      const w = h('input', {
        class: 'input num',
        type: 'number',
        min: -4,
        max: 4,
        step: 0.05,
        value: l.weight,
        style: { width: '72px' },
        title: '세기. 0 이면 넣지 않은 것과 같고, 음수는 반대로 작용합니다.',
        'data-f': 'lora-weight',
        onChange: (e) => {
          const next = get().slice();
          next[i] = { ...next[i], weight: clampW(e.target.value) };
          e.target.value = next[i].weight;
          set(next);
        },
      });
      rows.appendChild(
        h(
          'div',
          { class: 'lora-row' + (gone ? ' gone' : ''), 'data-lora': l.file },
          h('span', { class: 'lora-name', title: l.file }, stemOf(l.file), gone ? h('span', { class: 'lora-gone' }, '파일 없음') : null),
          h('span', { class: 'lora-x' }, '×'),
          w,
          highNoise
            ? h(
                'label',
                { class: 'lora-hn', title: '이 모델은 두 단계로 그립니다(앞 단계 = 큰 움직임과 구도, 뒤 단계 = 세부). LoRA 가 앞 단계용(high noise)이면 켜세요.' },
                h('input', {
                  type: 'checkbox',
                  checked: !!l.highNoise,
                  'data-f': 'lora-hn',
                  onChange: (e) => {
                    const next = get().slice();
                    next[i] = { ...next[i], highNoise: e.target.checked };
                    set(next);
                  },
                }),
                '앞 단계에'
              )
            : null,
          h(
            'button',
            {
              class: 'icon-btn',
              type: 'button',
              title: '빼기',
              'data-act': 'lora-drop',
              onClick: () => {
                set(get().filter((_, k) => k !== i));
                render();
              },
            },
            icon('close', 14)
          )
        )
      );
    });
  }

  // ---------- 가져오기 · 고르기 창 ----------
  function openPicker() {
    let close = () => {};
    let choose = null; // { repo, files: [{ path, size }] } — 저장소에 LoRA 가 여럿일 때
    let pull = null; // 받는 중인 상태
    let busy = false;
    const listBox = h('div', { class: 'lora-list' });
    const pullBox = h('div', { class: 'lora-pull' });
    const hfIn = h('input', {
      class: 'input grow',
      type: 'text',
      spellcheck: false,
      placeholder: '만든이/저장소 또는 파일 주소',
      'data-f': 'lora-hf',
      onKeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          fromHF(hfIn.value);
        }
      },
    });
    const hfBtn = h('button', { class: 'btn', type: 'button', 'data-act': 'lora-hf-go', onClick: () => fromHF(hfIn.value) }, icon('download', 14), '받기');
    const fileBtn = h('button', { class: 'btn', type: 'button', 'data-act': 'lora-file', onClick: () => fromFile() }, icon('folder', 14), '내 파일에서 가져오기');

    const use = (file) => {
      const cur = get();
      if (cur.length >= LORA_MAX) return toast(`한 번에 ${LORA_MAX}개까지 넣을 수 있습니다.`, 'error');
      if (cur.some((l) => l.file === file) && !highNoise) return;
      set([...cur, { file, weight: 1, highNoise: false }]);
      render();
      drawList();
    };

    function drawList() {
      clear(listBox);
      const list = M().loras;
      if (!list) return void listBox.appendChild(h('div', { class: 'empty small' }, '불러오는 중…'));
      if (!list.length) return void listBox.appendChild(h('div', { class: 'empty small' }, '가져온 LoRA 가 없습니다. 아래에서 가져오세요.'));
      const used = get().map((l) => l.file);
      for (const l of list) {
        const inUse = used.includes(l.file);
        listBox.appendChild(
          h(
            'div',
            { class: 'lora-item', 'data-lora': l.file },
            h(
              'div',
              { class: 'lora-item-main' },
              h('div', { class: 'lora-item-name', title: l.file }, l.name),
              h('div', { class: 'lora-item-sub' }, [fmtBytes(l.bytes), l.base ? '학습 기준 · ' + l.base : '', l.source && l.source !== 'file' ? l.source.split('/').slice(0, 2).join('/') : '', l.addedAt ? timeAgo(l.addedAt) : ''].filter(Boolean).join(' · '))
            ),
            h('button', { class: 'btn small' + (inUse && !highNoise ? '' : ' primary'), type: 'button', disabled: inUse && !highNoise, 'data-act': 'lora-use', onClick: () => use(l.file) }, inUse && !highNoise ? '넣음' : '넣기'),
            h(
              'button',
              {
                class: 'icon-btn',
                type: 'button',
                title: '이 LoRA 파일 지우기',
                'data-act': 'lora-remove',
                onClick: async () => {
                  const ok = await confirmDialog({ title: 'LoRA 지우기', message: `"${l.name}" 파일을 지웁니다(${fmtBytes(l.bytes)}). 다시 쓰려면 다시 가져와야 합니다.`, confirmLabel: '지우기', danger: true });
                  if (!ok) return;
                  try {
                    await api.media.removeLora(l.file);
                    if (get().some((x) => x.file === l.file)) set(get().filter((x) => x.file !== l.file));
                    await refreshMediaLoras();
                    render();
                  } catch (e) {
                    toast('지우지 못했습니다: ' + e.message, 'error', 6000);
                  }
                },
              },
              icon('trash', 14)
            )
          )
        );
      }
    }

    function drawPull() {
      clear(pullBox);
      hfBtn.disabled = busy || !!pull;
      fileBtn.disabled = busy || !!pull;
      if (pull) {
        const pct = Math.min(100, pull.percent || 0);
        const what = pull.phase === 'download' ? `받는 중 ${pct.toFixed(0)}%` + (pull.total ? ` · ${fmtBytes(pull.completed)} / ${fmtBytes(pull.total)}` : '') : pull.phase === 'verify' ? '받은 파일을 확인하는 중' : pull.phase === 'finalize' ? '마무리하는 중' : '저장소를 확인하는 중';
        add(
          pullBox,
          h('div', { class: 'lora-pull-row' }, h('div', { class: 'grow' }, h('div', { class: 'lora-pull-text' }, what), h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: { width: pct + '%' } }))), h('button', { class: 'btn small', type: 'button', 'data-act': 'lora-hf-cancel', onClick: () => api.media.cancelLoraImport().catch(() => {}) }, '취소'))
        );
        return;
      }
      if (choose) {
        add(
          pullBox,
          h('div', { class: 'lora-choose-head' }, `이 저장소에는 LoRA 파일이 ${choose.files.length}개 있습니다. 받을 것을 고르세요.`),
          h(
            'div',
            { class: 'lora-choose' },
            choose.files.map((f) => h('button', { class: 'lora-choice', type: 'button', disabled: busy, 'data-act': 'lora-hf-pick', 'data-path': f.path, onClick: () => fromHF(choose.repo + '/' + f.path) }, h('span', { class: 'lora-choice-name' }, f.path), h('span', { class: 'lora-choice-size' }, fmtBytes(f.size))))
          )
        );
      }
    }

    async function fromHF(spec) {
      const s = String(spec || '').trim();
      if (!s || busy || pull) return;
      busy = true;
      drawPull();
      try {
        const r = await api.media.importLoraHF(s);
        if (r && r.cancelled) return;
        if (r && r.choose) {
          choose = { repo: r.repo, files: r.choose };
          return;
        }
        choose = null;
        hfIn.value = '';
        await refreshMediaLoras();
        toast(r.already ? `이미 가져온 LoRA 입니다: ${r.name}` : `LoRA 를 가져왔습니다: ${r.name}`, 'ok', 4000);
      } catch (e) {
        toast(String(e.message || e), 'error', 8000);
      } finally {
        busy = false;
        pull = null;
        if (pullBox.isConnected) {
          drawPull();
          drawList();
        }
      }
    }

    async function fromFile() {
      if (busy || pull) return;
      busy = true;
      drawPull();
      try {
        const r = await api.media.pickLora();
        await refreshMediaLoras();
        if (r.added.length) toast(r.added.length === 1 ? `LoRA 를 가져왔습니다: ${r.added[0].name}` : `LoRA ${r.added.length}개를 가져왔습니다.`, 'ok', 4000);
        if (r.errors.length) toast('가져오지 못했습니다 — ' + r.errors.join(' / '), 'error', 9000);
      } catch (e) {
        toast(String(e.message || e), 'error', 8000);
      } finally {
        busy = false;
        if (pullBox.isConnected) {
          drawPull();
          drawList();
        }
      }
    }

    const offPull = api.on('media:loraPull', (st) => {
      pull = st && st.active ? st : null;
      if (pullBox.isConnected) drawPull();
    });
    const unsub = store.subscribe((what) => {
      if (what === 'media:loras' && listBox.isConnected) drawList();
    });
    const body = h(
      'div',
      { class: 'lora-picker' },
      listBox,
      h(
        'div',
        { class: 'lora-import' },
        h('div', { class: 'lora-import-title' }, 'LoRA 가져오기'),
        h('div', { class: 'lora-import-row' }, fileBtn, h('span', { class: 'fld-hint' }, '.safetensors · .gguf · .ckpt · .pt — 앱 폴더에 복사해 둡니다(원래 파일은 그대로).')),
        h('div', { class: 'lora-import-row' }, hfIn, hfBtn),
        h('span', { class: 'fld-hint' }, 'Hugging Face 저장소(예: 만든이/저장소)나 파일의 주소를 적으면 받아 옵니다. .safetensors · .gguf 만 받습니다.'),
        pullBox
      )
    );
    drawList();
    refreshMediaLoras().then(() => listBox.isConnected && drawList());
    api.media
      .loraPull()
      .then((st) => {
        pull = st && st.active ? st : null;
        if (pullBox.isConnected) drawPull();
      })
      .catch(() => {});
    modal({ title: 'LoRA', body, width: 620, cls: 'lora-modal', actions: [{ label: '닫기', value: false }], onOpen: (c) => (close = c) }).then(() => {
      unsub();
      if (typeof offPull === 'function') offPull();
      render();
    });
    void close;
  }

  render();
  return { el, render };
}

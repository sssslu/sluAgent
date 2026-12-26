// 가진 모델 파일 가져오기 창: 다른 프로그램(ChromaMotion · ComfyUI 등)이 받아 둔 모델 파일을 다시 받지 않고 쓴다.
// 찾고 가려내는 일은 main 의 media/adopt.js 가 한다. 가져오는 진행은 보통 설치와 같은 자리에 보인다.
import { api, h, add, clear, icon, fmtBytes, toast, modal } from './util.js';
import { kindOf } from './kinds.js';

export function openAdopt() {
  let close = () => {};
  let found = null; // { dir, files, items }
  let busy = false;
  const chosen = new Set(); // 고른 항목의 key
  const places = h('div', { class: 'adopt-places' });
  const result = h('div', { class: 'adopt-result' });
  const go = h('button', { class: 'btn primary', type: 'button', 'data-act': 'adopt-go', disabled: true, onClick: run }, icon('download', 14), '고른 것 가져오기');
  const body = h(
    'div',
    { class: 'adopt' },
    h('p', null, 'ChromaMotion 이나 ComfyUI 처럼 다른 프로그램이 받아 둔 모델 파일을 다시 받지 않고 씁니다. 그 프로그램의 폴더를 고르면 이 앱의 목록에 있는 것과 똑같은 파일을 찾습니다.'),
    h('p', { class: 'muted' }, '원래 폴더의 파일은 그대로 둡니다. 어느 쪽에서 지워도 다른 쪽은 계속 쓸 수 있습니다.'),
    places,
    result,
    h('div', { class: 'modal-actions' }, h('button', { class: 'btn', type: 'button', onClick: () => close() }, '닫기'), go)
  );

  function drawPlaces(list) {
    add(
      clear(places),
      list.map((p) => h('button', { class: 'btn', type: 'button', title: p.dir, onClick: () => look(p.dir) }, icon('folder', 14), `${p.name} 폴더에서 찾기`)),
      h('button', { class: 'btn', type: 'button', 'data-act': 'adopt-pick', onClick: pick }, icon('folder', 14), list.length ? '다른 폴더 고르기' : '폴더 고르기')
    );
  }
  async function pick() {
    const dir = await api.media.adoptPick().catch(() => null);
    if (dir) look(dir);
  }
  async function look(dir) {
    if (busy) return;
    busy = true;
    chosen.clear();
    found = null;
    go.disabled = true;
    add(clear(result), h('div', { class: 'empty small' }, h('span', { class: 'spinner' }), ` 모델 파일을 찾는 중… ${dir}`));
    try {
      found = await api.media.adoptScan(dir);
      for (const it of found.items) if (!it.installed && !it.download) chosen.add(it.key); // 더 받을 것이 없는 것만 미리 골라 둔다
      draw();
    } catch (e) {
      add(clear(result), h('div', { class: 'note bad' }, e.message));
    }
    busy = false;
  }

  function draw() {
    clear(result);
    if (!found.items.length) {
      add(result, h('div', { class: 'empty small' }, found.files ? `모델 파일 ${found.files}개를 찾았지만, 이 앱의 목록에 있는 것과 같은 파일은 없습니다.` : '이 폴더에는 모델 파일(.gguf · .safetensors)이 없습니다.'));
      return;
    }
    add(
      result,
      h('div', { class: 'adopt-dir', title: found.dir }, found.dir),
      found.items.map((it) => {
        const got = it.parts.filter((p) => p.state !== 'missing').length;
        const parts = it.parts.map((p) => `${{ found: '찾음', have: '이미 있음', missing: '없음' }[p.state]} · ${p.name} (${fmtBytes(p.size)})`).join('\n');
        const sub = it.installed ? '이미 설치되어 있습니다' : it.download ? `파일 ${it.parts.length}개 가운데 ${got}개를 찾았습니다. 나머지 ${fmtBytes(it.download)} 는 인터넷에서 받습니다` : '필요한 파일이 모두 있습니다';
        return h(
          'label',
          { class: 'adopt-row' + (it.installed ? ' off' : ''), title: parts, 'data-key': it.key },
          h('input', { type: 'checkbox', checked: chosen.has(it.key), disabled: it.installed, onChange: (e) => (e.target.checked ? chosen.add(it.key) : chosen.delete(it.key), foot()) }),
          h('span', { class: 'adopt-main' }, h('span', { class: 'adopt-name' }, `${it.name} · ${it.quant}`, h('span', { class: 'tag mini' }, it.kind === 'lora' ? 'LoRA' : kindOf(it.kind).label)), h('span', { class: 'adopt-sub' }, sub)),
          h('span', { class: 'adopt-size' }, fmtBytes(it.take))
        );
      }),
      h('div', { class: 'note info adopt-note' })
    );
    foot();
  }

  // 고른 것에 맞춰 단추와 안내를 고친다
  function foot() {
    const list = found.items.filter((it) => chosen.has(it.key));
    const copied = list.filter((it) => it.copy).reduce((n, it) => n + it.take, 0);
    const fetched = list.reduce((n, it) => n + it.download, 0);
    go.disabled = !list.length;
    result.querySelector('.adopt-note').textContent = !list.length
      ? '가져올 것을 고르세요.'
      : (copied ? `다른 드라이브나 OneDrive 폴더에 있는 파일이라 복사합니다. 디스크를 ${fmtBytes(copied)} 더 씁니다.` : '찾은 파일은 같은 드라이브에 있어서 디스크를 더 쓰지 않습니다.') + (fetched ? ` 없는 파일 ${fmtBytes(fetched)} 는 인터넷에서 받습니다.` : '');
  }

  async function run() {
    go.disabled = true;
    const kinds = [...new Set(found.items.filter((it) => chosen.has(it.key) && it.kind !== 'lora').map((it) => kindOf(it.kind).label))];
    try {
      await api.media.adoptRun([...chosen]);
      close();
      toast(kinds.length ? `가져오는 중입니다. 같은 파일인지 확인하느라 조금 걸립니다. 진행은 [${kinds.join('] · [')}] 탭의 "내 모델"에 보입니다.` : '가져왔습니다.', 'ok', 6000);
    } catch (e) {
      toast('가져오지 못했습니다: ' + e.message, 'error', 7000);
      go.disabled = false;
    }
  }

  drawPlaces([]);
  api.media.adoptPlaces().then(drawPlaces).catch(() => {});
  modal({ title: '가진 모델 파일 가져오기', body, width: 640, cls: 'adopt-modal', onOpen: (c) => (close = c) });
}

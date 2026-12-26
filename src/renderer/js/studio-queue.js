// 만들기 대기열의 화면 조각들: 몇 번째인지 · 남은 시간 · 일시정지 / 이어가기 / 중지, 그리고 기다리는 것들.
// 이미지 · 영상 · 소리가 한 줄에 서므로 세 화면이 같이 쓴다(차례를 정하는 것은 main 의 media/queue.js).
import { api, h, icon, fmtNum, fmtLeft, toast, confirmDialog } from './util.js';
import { store } from './app.js';
import { kindOf } from './kinds.js';

const LISTED = 5;
const Q = () => store.media.queue;

// 만드는 중이거나 기다리는 것이 있는가(그러면 새 요청은 줄 뒤에 선다)
export const queued = () => Q().active || Q().waiting > 0;

export async function control(action, id) {
  try {
    store.media.queue = await api.media.control(action, id);
    store.emit('media:queue');
  } catch (e) {
    toast(e.message, 'error', 6000);
  }
}

async function confirmed(action, title, message, label) {
  if (await confirmDialog({ title, message, confirmLabel: label, danger: true })) control(action);
}
const stopAll = () => (Q().waiting ? confirmed('stop', '모두 중지할까요?', `지금 만드는 것을 멈추고, 기다리는 ${fmtNum(Q().waiting)}개도 취소합니다. 이미 만든 것은 그대로 남습니다.`, '모두 중지') : control('stop'));

// 한 번 들은 뒤 잠깐은 듣지 않는다: 누르면 같은 자리에 다른 단추가 나타나서(일시정지 → 이어가기, 빼면 아래 줄이 올라온다)
// 두 번 누른 것이 앞의 누름을 되돌리거나 다른 것까지 뺐다
let pressed = -1e9;
const calmly = (fn) => () => {
  if (performance.now() - pressed < 500) return;
  pressed = performance.now();
  fn();
};
const btn = (act, label, ic, title, onClick, cls = '') => h('button', { class: 'btn ' + cls, type: 'button', 'data-act': act, title, onClick: calmly(onClick) }, icon(ic, 14), label);
const resumeBtn = () => btn('resume', '이어가기', 'play', '남은 것을 이어서 만듭니다', () => control('resume'), 'primary');

// 만드는 중일 때의 단추들. 기다리는 것이 없으면 [중지] 하나면 된다
export function runButtons() {
  const q = Q();
  if (!q.waiting) return btn('stop', '중지', 'stop', '', stopAll, 'danger');
  return h(
    'div',
    { class: 'run-acts' },
    q.paused ? resumeBtn() : btn('pause', '일시정지', 'pause', '지금 만드는 것을 마치면 멈춥니다', () => control('pause')),
    btn('skip', '이것만 건너뛰기', 'skip', '지금 만드는 것만 중지하고 다음 것으로 넘어갑니다', () => control('skip')),
    btn('stop', '모두 중지', 'stop', '지금 것을 멈추고 기다리는 것도 모두 취소합니다', stopAll, 'danger')
  );
}

// 만드는 중인 것 옆에 적을 말: "3/120장째 · 남은 시간 약 1시간 20분"
export function batchText(j) {
  const q = Q();
  const b = j.batch || {};
  return [b.total > 1 ? `${fmtNum(b.index + 1)}/${fmtNum(b.total)}장째` : '', b.failed ? `실패 ${fmtNum(b.failed)}` : '', q.waiting && q.etaAt ? '남은 시간 ' + fmtLeft(q.etaAt - Date.now()) : ''].filter(Boolean);
}

// 만들지 못한 것들: 다음 것으로 넘어간 뒤에도 무엇이 왜 안 됐는지 알 수 있게, 닫을 때까지 남긴다
function troubleView() {
  const j = store.media.job;
  const shown = j && j.status !== 'running' && j.batch ? j.batch.id : ''; // 방금 끝난 것의 까닭은 바로 위에 이미 보인다
  const list = Q().troubles.filter((t) => t.id !== shown);
  if (!list.length) return null;
  const line = (t) => h('div', { class: 'queue-trouble', title: t.title }, `${fmtNum(t.failed)}${kindOf(t.kind).unit} · ${t.title.slice(0, 60) || kindOf(t.kind).label} — ${t.error}`);
  return h('div', { class: 'banner bad', 'data-box': 'troubles' }, h('div', { class: 'banner-grow' }, h('strong', null, '만들지 못한 것이 있습니다'), list.slice(-LISTED).reverse().map(line)), btn('forget', '닫기', 'close', '이 알림 지우기', () => control('forget'), 'ghost'));
}

// 만들지 못한 것 · 기다리는 것들. 멈춰 있으면 까닭과 [이어가기]를 함께 보인다
export const queueView = () => [troubleView(), waitView()];
function waitView() {
  const q = Q();
  if (!q.waiting) return null;
  const rows = q.batches.filter((b) => b.left > 0);
  const hidden = q.more + Math.max(0, rows.length - LISTED);
  const row = (b) => {
    const K = kindOf(b.kind);
    return h(
      'div',
      { class: 'queue-row', 'data-batch': b.id },
      icon(K.icon, 14),
      h('span', { class: 'queue-n' }, `${fmtNum(b.left)}${K.unit}`),
      h('span', { class: 'queue-title', title: b.title }, b.title || K.label),
      h('span', { class: 'queue-model' }, b.modelName),
      h('button', { class: 'icon-btn', type: 'button', title: '대기열에서 빼기: ' + (b.title.slice(0, 60) || K.label), 'data-act': 'drop', onClick: calmly(() => control('drop', b.id)) }, icon('close', 13))
    );
  };
  return h(
    'div',
    { class: 'queue' + (q.paused ? ' paused' : ''), 'data-box': 'queue' },
    h(
      'div',
      { class: 'queue-head' },
      h('div', { class: 'grow' }, h('strong', null, !q.paused ? '기다리는 것' : q.running ? '지금 것을 마치면 멈춥니다' : '대기열을 멈춰 두었습니다'), ` · ${fmtNum(q.waiting)}개 남음`, q.paused && q.reason ? h('div', { class: 'queue-why' }, q.reason) : null),
      q.paused && !q.running ? resumeBtn() : null,
      btn('clear', '대기 취소', 'close', '아직 시작하지 않은 것을 모두 취소합니다', () => confirmed('clear', '대기를 취소할까요?', `아직 시작하지 않은 ${fmtNum(q.waiting)}개를 취소합니다. 이미 만든 것${q.running ? '과 지금 만드는 것' : ''}은 그대로 둡니다.`, '대기 취소'), 'ghost')
    ),
    h('div', { class: 'queue-list' }, rows.slice(0, LISTED).map(row), hidden ? h('div', { class: 'queue-more' }, `그 밖에 ${fmtNum(hidden)}건 더`) : null)
  );
}

// 대기열에 넣은 뒤 알릴 말(바로 시작했으면 알릴 것이 없다). r: generate 가 돌려준 것
export function tellQueued(r, count = 1) {
  const what = count > 1 ? `${fmtNum(count)}장을 ` : '';
  if (r.queue.paused) toast(`${what}대기열에 넣었습니다. [이어가기]를 누르면 시작합니다.`, 'ok', 6000);
  else if (r.ahead) toast(`${what}대기열에 넣었습니다. 앞에 ${fmtNum(r.ahead)}개가 있습니다.`, 'ok', 4000);
}

// 두 번 누른 것이 같은 요청 둘이 되지 않게: 한 번 들은 뒤 잠깐은 듣지 않는다
export function once(fn, ms = 600) {
  let at = -1e9;
  return () => {
    if (performance.now() - at < ms) return;
    at = performance.now();
    fn();
  };
}

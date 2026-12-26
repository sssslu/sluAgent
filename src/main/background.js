// 창을 닫고도 이어서 만들기. 만들기 대기열이 도는 동안에는
//   - PC 가 저절로 잠들지 않게 하고(화면은 꺼져도 된다)
//   - 창을 닫으면 물어본다: 창만 닫고 계속 만들기 / 앱 끄기   (묻는 창은 화면 쪽 app.js 가 띄운다)
//   - 창만 닫았으면 알림 영역에 아이콘을 두고, 다 만들면 알리고 앱을 끝낸다 — 앱을 닫으면 그래픽카드가 비워지는 것은 그대로다.
const { Tray, Menu, Notification, nativeImage, powerSaveBlocker } = require('electron');
const path = require('path');

const ICON = path.join(__dirname, '..', '..', 'assets', 'icon.png');
const NOTICE_MS = 3000; // 알림이 뜰 시간을 주고 끝낸다

// window(): 앱의 창, quit(): 앱 끄기, pause(): 지금 것까지만 만들고 멈추기, quiet: 시험 실행(아이콘 · 알림을 띄우지 않는다)
function create({ window, quit, pause, quiet = false }) {
  let queue = { active: false, waiting: 0, paused: false, reason: '', troubles: [] };
  let blocker = null;
  let away = false; // 창을 닫고 만드는 중인가
  let ending = false; // 다 만들어서 끄는 중인가
  let since = 0; // 창을 닫은 때(그 뒤의 실패만 알린다)
  let tray = null;

  const left = () => queue.waiting + (queue.running ? 1 : 0);
  const show = () => {
    away = ending = false;
    if (tray) tray.destroy();
    tray = null;
    const win = window();
    if (!win || quiet) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };

  function renderTray() {
    if (!tray) return;
    tray.setToolTip(`sluAgent · 만드는 중 (${left()}개 남음)`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `만드는 중 · ${left()}개 남음`, enabled: false },
        { type: 'separator' },
        { label: '창 열기', click: show },
        { label: '지금 것까지만 만들고 끄기', click: pause, visible: queue.waiting > 0 },
        { label: '앱 끄기', click: () => ((away = false), quit()) },
      ])
    );
  }

  // 창만 닫는다
  function hide() {
    if (!queue.active) return quit(); // 묻는 사이에 다 만들었다
    away = true;
    since = Date.now();
    const win = window();
    if (win) win.hide();
    if (quiet) return;
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
    tray.on('click', show);
    renderTray();
  }

  function finished() {
    if (ending) return;
    ending = true;
    const failed = queue.troubles.filter((t) => t.at >= since).reduce((n, t) => n + t.failed, 0);
    const text = queue.waiting > 0 ? `${queue.waiting}개를 남기고 멈췄습니다. ${queue.reason}`.trim() : failed ? `${failed}개는 만들지 못하고 나머지를 마쳤습니다. 앱을 끕니다.` : '다 만들었습니다. 앱을 끕니다.';
    if (!quiet && Notification.isSupported()) new Notification({ title: 'sluAgent', body: text, icon: ICON }).show();
    setTimeout(() => ending && quit(), quiet ? 0 : NOTICE_MS); // 그사이 창을 다시 열었으면 끄지 않는다
  }

  // 대기열이 달라질 때마다
  function onQueue(state) {
    queue = state;
    if (queue.active && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension');
    else if (!queue.active && blocker !== null) {
      powerSaveBlocker.stop(blocker);
      blocker = null;
    }
    if (!away) return;
    if (queue.active) renderTray();
    else finished();
  }

  return { onQueue, hide, show, working: () => queue.active, away: () => away, awake: () => blocker !== null };
}

module.exports = { create };

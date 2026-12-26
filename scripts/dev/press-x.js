// 시험용: 앱 창의 X 단추를 누른 것과 같은 신호(WM_CLOSE)를 보낸다. 창을 띄우지 않은 앱(--hidden)에도 된다.
// 화면에서 window.close() 를 부르는 것으로는 안 된다 — 그것은 닫기 전에 묻는 절차(close 이벤트)를 건너뛴다(Electron 45 에서 확인).
//   node scripts/dev/press-x.js <CDP 포트>
const { spawnSync } = require('child_process');
const { POWERSHELL } = require('../../src/main/sysbin');

const port = Number(process.argv[2]);
if (!Number.isInteger(port)) throw new Error('CDP 포트를 주세요.');
// 그 포트를 연 프로세스(이 시험 앱)의 창 가운데 제목이 sluAgent 인 것에만 보낸다
const ps = `
$owner = (Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction Stop | Select-Object -First 1).OwningProcess
Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public class X { delegate bool P(IntPtr h, IntPtr l); [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l); [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n); [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr a, IntPtr b); public static int Close(uint id) { int n = 0; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); var s = new StringBuilder(64); GetWindowText(h, s, 64); if (p == id && s.ToString() == "sluAgent") { PostMessage(h, 0x10, IntPtr.Zero, IntPtr.Zero); n++; } return true; }, IntPtr.Zero); return n; } }'
[X]::Close([uint32]$owner)`;
const r = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true });
if (r.status !== 0 || r.stdout.trim() !== '1') throw new Error('창을 찾지 못했습니다: ' + r.stdout.trim() + ' ' + r.stderr.trim());

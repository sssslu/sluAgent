// 이 PC 의 하드웨어(그래픽카드 · RAM · CPU)를 알아낸다. Electron 에 의존하지 않는다.
//   - 그래픽카드는 Windows 가 지금 인식하는 것(Win32_VideoController)만 본다. 전용 메모리는 레지스트리의 64비트 값을 읽는다
//     (Win32_VideoController.AdapterRAM 은 32비트라 4GB 에서 잘린다).
//   - 제조사는 PCI 제조사 번호로 구분한다. 가상 디스플레이 어댑터(원격 접속, 가상 모니터)는 여기서 걸러진다.
//   - 전용 메모리가 작은 내장 그래픽은 모델을 올리는 장치로 치지 않는다(RAM 을 나눠 쓰는 것이라 CPU 로 돌리는 것과 다르지 않다).
// 시험할 때는 SLUAGENT_FAKE_HW=<json 파일> 로 다른 PC 인 척한다: { gpus: [{ name, vendor, vramMB }], ramMB, cpu: { name, cores, threads } }
const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { POWERSHELL, findExe } = require('./sysbin');
const { writeFileAtomicSync } = require('./atomic');
const paths = require('./engine/paths');

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const VENDORS = { '10DE': 'nvidia', '1002': 'amd', '1022': 'amd', '8086': 'intel' }; // PCI 제조사 번호
const MIN_ACCEL_BYTES = 1.9 * GiB; // 이보다 작으면 모델을 올릴 장치로 보지 않는다(내장 그래픽, 아주 오래된 카드)

const SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  // 장치 이름에 한글 등이 섞여 있어도 깨지지 않게 UTF-8 로 내보낸다(기본값은 Windows 의 코드 페이지 — 한국어는 949)
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
  '$c = Get-CimInstance Win32_Processor | Select-Object -First 1',
  "if ($c) { 'CPU|{0}|{1}|{2}' -f ([string]$c.Name).Trim(), $c.NumberOfCores, $c.NumberOfLogicalProcessors }",
  'foreach ($v in Get-CimInstance Win32_VideoController) {',
  '  $mem = [uint64]0',
  "  $drv = (Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\' + $v.PNPDeviceID)).Driver",
  '  if ($drv) {',
  "    $q = (Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\' + $drv)).'HardwareInformation.qwMemorySize'",
  '    if ($q -is [byte[]]) { if ($q.Length -ge 8) { $mem = [BitConverter]::ToUInt64($q, 0) } } elseif ($q) { $mem = [uint64]$q }',
  '  }',
  '  if (-not $mem -and $v.AdapterRAM) { $mem = [uint64]$v.AdapterRAM }',
  "  'GPU|{0}|{1}|{2}|{3}' -f $v.Name, $v.PNPDeviceID, $mem, [int]$v.ConfigManagerErrorCode",
  '}',
].join('\n');

const cleanName = (s) =>
  String(s || '')
    .replace(/\((R|TM|C)\)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

// PowerShell 출력 → { cpu, gpus }
function parse(text) {
  const out = { cpu: null, gpus: [] };
  for (const line of String(text || '').split(/\r?\n/)) {
    const p = line.trim().split('|');
    if (p[0] === 'CPU' && p.length >= 4) {
      out.cpu = { name: cleanName(p[1]), cores: parseInt(p[2], 10) || 0, threads: parseInt(p[3], 10) || 0 };
    } else if (p[0] === 'GPU' && p.length >= 4) {
      const ven = (/VEN_([0-9A-F]{4})/i.exec(p[2]) || [])[1];
      const vendor = ven ? VENDORS[ven.toUpperCase()] : null;
      if (!vendor) continue; // 가상 어댑터, 알 수 없는 장치
      if (parseInt(p[4], 10) > 0) continue; // 꺼 둔 장치, 드라이버 문제
      out.gpus.push({ name: cleanName(p[1]), vendor, vramBytes: Number(p[3]) || 0 });
    }
  }
  return out;
}

// 알아낸 값 → 화면과 엔진이 쓰는 모양
//   { cpu: { name, cores, threads }, ramBytes, gpus: [{ name, vendor, vramBytes, usable }], auto: 'cuda12' | 'vulkan' | 'cpu' }
function profile(raw) {
  const cpus = os.cpus() || [];
  const cpu = raw.cpu && raw.cpu.name ? raw.cpu : { name: cleanName(cpus[0] && cpus[0].model), cores: 0, threads: cpus.length };
  if (!cpu.threads) cpu.threads = cpus.length;
  if (!cpu.cores) cpu.cores = cpu.threads;
  const gpus = (raw.gpus || []).map((g) => ({ name: g.name, vendor: g.vendor, vramBytes: g.vramBytes, usable: g.vramBytes >= MIN_ACCEL_BYTES }));
  gpus.sort((a, b) => b.vramBytes - a.vramBytes || (a.vendor === 'nvidia' ? -1 : 1));
  const p = { cpu, ramBytes: raw.ramBytes || os.totalmem(), gpus, auto: 'cpu' };
  const best = accelFor(p, 'vulkan');
  if (best) p.auto = best.vendor === 'nvidia' ? 'cuda12' : 'vulkan';
  return p;
}

// 엔진 종류(variant)에 따라 모델을 올릴 그래픽카드. 없으면 null(= CPU 와 RAM 으로 돌린다).
//   같은 제조사의 비슷한 크기 카드가 여러 장이면 합쳐서 센다(one: 가장 큰 한 장).
function accelFor(p, variant) {
  if (!p || variant === 'cpu') return null;
  const ok = (p.gpus || []).filter((g) => g.usable && (variant !== 'cuda12' || g.vendor === 'nvidia'));
  if (!ok.length) return null;
  const top = ok[0];
  const group = ok.filter((g) => g.vendor === top.vendor && g.vramBytes >= top.vramBytes * 0.6);
  return { name: top.name, vendor: top.vendor, vramBytes: group.reduce((s, g) => s + g.vramBytes, 0), one: top.vramBytes, count: group.length };
}

// 이미지 · 영상 · 소리 모델이 들어갈 메모리 예산(shared/mediafit.js 의 fitOf 에 넘긴다).
//   이 엔진들은 대화 엔진과 달리 그래픽카드를 한 장만 쓴다(sd-server --help 의 --auto-fit: "otherwise select one GPU"): 합치지 않고 한 장으로 센다
function budgetFor(p, variant) {
  const gpu = accelFor(p, variant);
  return { mode: gpu ? 'gpu' : 'cpu', vramBytes: gpu ? gpu.one : 0, ramBytes: (p && p.ramBytes) || 0 };
}

// 프로그램은 전체 경로로 부른다(이름만 주면 현재 폴더의 같은 이름 파일이 먼저 실행된다 — sysbin.js)
function runPowerShell(timeout) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve('');
    execFile(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT], { windowsHide: true, timeout, maxBuffer: 1 << 20 }, (err, stdout) => resolve(err ? '' : String(stdout || '')));
  });
}

// PowerShell 을 못 쓸 때(정책으로 막힌 PC): NVIDIA 만이라도 알아본다
function nvidiaFallback() {
  return new Promise((resolve) => {
    const smi = findExe('nvidia-smi.exe');
    if (!smi) return resolve([]);
    execFile(smi, ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      resolve(
        String(stdout)
          .split(/\r?\n/)
          .map((l) => l.split(',').map((s) => s.trim()))
          .filter((a) => a.length >= 2 && Number(a[1]) > 0)
          .map(([name, mem]) => ({ name: cleanName(name), vendor: 'nvidia', vramBytes: Number(mem) * MiB }))
      );
    });
  });
}

function readFake() {
  const file = process.env.SLUAGENT_FAKE_HW;
  if (!file) return null;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return {
      cpu: j.cpu ? { name: String(j.cpu.name || ''), cores: Number(j.cpu.cores) || 0, threads: Number(j.cpu.threads) || Number(j.cpu.cores) || 0 } : null,
      ramBytes: (Number(j.ramMB) || 0) * MiB,
      gpus: (j.gpus || []).map((g) => ({ name: String(g.name || ''), vendor: String(g.vendor || ''), vramBytes: (Number(g.vramMB) || 0) * MiB })),
    };
  } catch {
    return null;
  }
}

let memo = null;
let changed = null; // engine/index.js 가 건다: 지난번에 알아 둔 것과 달라졌다
// 지난번에 알아낸 것(<데이터 폴더>\hardware.json). 그래픽카드는 거의 바뀌지 않으므로 먼저 이것으로 시작하고, 뒤에서 다시 확인한다
const keepFile = () => path.join(paths.home(), 'hardware.json');
function readKept() {
  try {
    const p = JSON.parse(fs.readFileSync(keepFile(), 'utf8'));
    return p && Array.isArray(p.gpus) && p.cpu && p.auto ? { ...p, ramBytes: os.totalmem() } : null;
  } catch {
    return null;
  }
}

// 한 번만 알아낸다(앱을 켜 둔 채로 그래픽카드를 바꾸는 일은 없다)
function detect() {
  if (!memo) {
    let sure = false; // PowerShell 이 제대로 답했는가
    const probe = (async () => {
      const fake = readFake();
      if (fake) return profile(fake);
      let text = await runPowerShell(20000);
      // 아무것도 못 받았으면 한 번 더 넉넉히 기다려 본다. PC 를 켠 직후에는 20초 안에 답이 안 올 수 있고,
      // 여기서 "그래픽카드 없음" 으로 정해지면 앱을 다시 켤 때까지 그대로 간다(엔진 종류도 CPU 용으로 고른다).
      if (!text.trim()) text = await runPowerShell(45000);
      const raw = parse(text);
      sure = !!raw.cpu;
      if (!raw.gpus.length) raw.gpus = await nvidiaFallback();
      return profile(raw);
    })();
    const kept = process.env.SLUAGENT_FAKE_HW ? null : readKept();
    memo = kept ? Promise.resolve(kept) : probe;
    probe.then((p) => {
      if (!sure) return; // 답을 못 받았다: 지난번에 알아낸 것을 그대로 믿는다
      if (kept && JSON.stringify([kept.cpu, kept.gpus, kept.auto]) === JSON.stringify([p.cpu, p.gpus, p.auto])) return;
      memo = Promise.resolve(p);
      try {
        paths.ensure(paths.home()); // 처음 켜는 것이면 아직 없다
        writeFileAtomicSync(keepFile(), JSON.stringify(p));
      } catch {}
      if (kept && changed) changed();
    }, () => {});
  }
  return memo;
}

module.exports = { onChange: (fn) => (changed = fn), detect, parse, profile, accelFor, budgetFor, MIN_ACCEL_BYTES };

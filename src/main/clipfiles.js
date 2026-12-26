// 파일들을 클립보드에 넣는다 — 탐색기나 메신저에서 Ctrl+V 로 파일째 붙여넣을 수 있게.
// Electron 의 clipboard 는 글과 그림만 넣을 수 있어서 Windows PowerShell 에 맡긴다.
const { spawn } = require('child_process');
const { POWERSHELL } = require('./sysbin');

// 경로는 표준 입력으로 넘긴다: 명령줄은 길이에 한계가 있고(몇백 장이면 넘친다), 따옴표나 한글이 깨질 일도 없다.
// Get-Item: 없는 파일이 섞여 있으면 여기서 멈춘다(Set-Clipboard 는 없는 경로도 말없이 넣는다)
const script = (dry) => `$ErrorActionPreference = 'Stop'; [Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false; $p = @([Console]::In.ReadToEnd() -split "\`n" | Where-Object { $_ }); $null = Get-Item -LiteralPath $p; Set-Clipboard -LiteralPath $p${dry ? ' -WhatIf' : ''}`;

// dry: 실제로 넣지 않고 무엇을 하려는지만 적는다(시험용 — 사용자의 클립보드를 건드리지 않게) → PowerShell 이 남긴 글
function copyFiles(files, { dry = false } = {}) {
  return new Promise((resolve, reject) => {
    const ps = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Sta', '-Command', script(dry)], { windowsHide: true, timeout: 30000 });
    let out = '';
    let err = '';
    ps.stdout.on('data', (b) => (out += b));
    ps.stderr.on('data', (b) => (err += b));
    ps.on('error', reject);
    ps.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error('파일을 복사하지 못했습니다.' + (err.trim() ? ' (' + err.trim().split('\n')[0].slice(0, 200) + ')' : '')))));
    ps.stdin.on('error', () => {}); // 프로그램이 읽기 전에 끝났다: 위에서 알린다
    ps.stdin.end(files.join('\n'), 'utf8');
  });
}

module.exports = { copyFiles };

// 확인: 에이전트 도구(src/main/tools.js) — 파일 인코딩 지키기, 승인 미리보기, 긴 줄, 검색, 명령 실행.
//   node scripts/dev/test-tools.js
//   앱과 같은 실행 환경으로(CP949 확장 글자까지 본다):
//     ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe scripts/dev/test-tools.js
// 인터넷 접속 없음. 짧은 PowerShell 명령을 몇 번 실제로 띄운다. 만든 파일은 끝나면 지운다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
// 이 변수가 켜져 있으면 Windows 가 현재 폴더에서 프로그램을 찾지 않는다. 보통 PC 에는 없으므로 끄고 시험한다
// (켜 둔 채로는 "작업 폴더의 powershell.exe" 시험이 예전 코드에서도 통과해 버린다).
delete process.env.NoDefaultCurrentDirectoryInExePath;
const tools = require('../../src/main/tools');

const root = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'sluAgent-dev', 'tools-test-' + Date.now());
fs.mkdirSync(root, { recursive: true });
const inElectron = !!process.versions.electron;
const run = (name, args, signal) => tools.execute(name, args, root, signal);
const put = (name, bytes) => fs.writeFileSync(path.join(root, name), Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
const get = (name) => fs.readFileSync(path.join(root, name));
const bytes = (...parts) => Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));

// CP949 바이트(인코더 없이 직접 적는다)
const HANGUL = [0xc7, 0xd1, 0xb1, 0xdb]; // 한글
const SETTING = [0xbc, 0xb3, 0xc1, 0xa4]; // 설정
const GANADA = [0xb0, 0xa1, 0xb3, 0xaa, 0xb4, 0xd9]; // 가나다
const GANA = [0xb0, 0xa1, 0xb3, 0xaa]; // 가나

let n = 0;
const ok = (what) => console.log(`  ✓ ${what}`) || n++;

(async () => {
  // ---------- 인코딩 ----------
  console.log('인코딩 지키기');
  put('old.ini', bytes('; ', HANGUL, ' ', SETTING, '\r\nname=old\r\n; ', GANADA, '\r\n'));
  let r = await run('read_file', { path: 'old.ini' });
  assert(r.ok && r.text.includes('한글 설정') && r.text.includes('가나다'), 'CP949 파일을 제대로 읽어야 한다: ' + r.text);
  ok('CP949 파일의 한글을 그대로 읽는다');

  r = await run('edit_file', { path: 'old.ini', old_text: 'name=old', new_text: 'name=new' });
  assert(r.ok && r.text.includes('CP949'), r.text);
  assert(get('old.ini').equals(bytes('; ', HANGUL, ' ', SETTING, '\r\nname=new\r\n; ', GANADA, '\r\n')), '고치지 않은 한글은 바이트까지 그대로여야 한다');
  ok('CP949 파일을 한 군데 고쳐도 나머지 한글이 그대로다');

  r = await run('edit_file', { path: 'old.ini', old_text: 'name=new', new_text: 'name=가나' });
  assert(r.ok, r.text);
  assert(get('old.ini').equals(bytes('; ', HANGUL, ' ', SETTING, '\r\nname=', GANA, '\r\n; ', GANADA, '\r\n')), '새로 넣은 한글도 CP949 로 써야 한다');
  ok('새로 넣는 한글도 CP949 로 쓴다');

  const before = get('old.ini');
  r = await run('edit_file', { path: 'old.ini', old_text: 'name=', new_text: 'name=😀' });
  assert(!r.ok && r.text.includes('쓸 수 없습니다'), r.text);
  assert(get('old.ini').equals(before), '쓸 수 없는 글자면 파일을 건드리지 않아야 한다');
  ok('CP949 에 없는 글자를 넣으려 하면 거절하고 파일은 그대로 둔다');

  r = await run('write_file', { path: 'old.ini', content: 'name=가나\r\n' });
  assert(r.ok && r.text.includes('CP949'), r.text);
  assert(get('old.ini').equals(bytes('name=', GANA, '\r\n')), '덮어쓸 때도 원래 인코딩을 지켜야 한다');
  r = await run('write_file', { path: 'old.ini', content: 'name=😀\n' });
  assert(r.ok && r.text.includes('UTF-8 로 저장'), r.text);
  assert(get('old.ini').equals(Buffer.from('name=😀\r\n', 'utf8')));
  ok('덮어쓸 때 인코딩을 지키고, 못 지키면 UTF-8 로 쓰고 그렇게 알린다');

  put('uhc.txt', bytes('a=', [0x8c, 0x63], '\n')); // 똠 (CP949 확장 영역)
  r = await run('edit_file', { path: 'uhc.txt', old_text: 'a=', new_text: 'b=' });
  if (inElectron) {
    assert(r.ok, r.text);
    assert(get('uhc.txt').equals(bytes('b=', [0x8c, 0x63], '\n')));
    ok('CP949 확장 글자(똠)도 그대로 지킨다 (Electron)');
  } else {
    // Node 에 든 표에는 확장 글자가 없다 → 정확히 못 읽으니 고치지 않는다(파일은 안전)
    if (!r.ok) assert(get('uhc.txt').equals(bytes('a=', [0x8c, 0x63], '\n')));
    else assert(get('uhc.txt').equals(bytes('b=', [0x8c, 0x63], '\n')));
    ok('CP949 확장 글자: 읽지 못하면 고치지 않고, 읽으면 그대로 지킨다 (Node)');
  }

  put('bom.ps1', bytes([0xef, 0xbb, 0xbf], Buffer.from('# 주석\n$value = 1\n', 'utf8')));
  r = await run('edit_file', { path: 'bom.ps1', old_text: '$value = 1', new_text: '$value = 2' });
  assert(r.ok && r.text.includes('BOM'), r.text);
  assert(get('bom.ps1').equals(bytes([0xef, 0xbb, 0xbf], Buffer.from('# 주석\n$value = 2\n', 'utf8'))), 'BOM 이 남아 있어야 한다');
  ok('UTF-8 BOM 을 지킨다');

  put('u16.txt', bytes([0xff, 0xfe], Buffer.from('first\r\n둘째\r\n', 'utf16le')));
  r = await run('read_file', { path: 'u16.txt' });
  assert(r.ok && r.text.includes('1: first') && r.text.includes('2: 둘째'), r.text);
  r = await run('edit_file', { path: 'u16.txt', old_text: 'first', new_text: '1st' });
  assert(r.ok && r.text.includes('UTF-16'), r.text);
  assert(get('u16.txt').equals(bytes([0xff, 0xfe], Buffer.from('1st\r\n둘째\r\n', 'utf16le'))));
  ok('UTF-16 파일(PowerShell 의 > 가 만드는 형식)을 읽고, 고쳐도 UTF-16 이다');

  const odd = bytes('a', [0xff, 0xfe, 0xff], 'b\nname=1\n');
  put('odd.txt', odd);
  r = await run('read_file', { path: 'odd.txt' });
  assert(r.ok && r.text.includes('인코딩을 알 수 없는'), r.text);
  r = await run('edit_file', { path: 'odd.txt', old_text: 'name=1', new_text: 'name=2' });
  assert(!r.ok && r.text.includes('고치지 않았습니다'), r.text);
  assert(get('odd.txt').equals(odd), '알 수 없는 인코딩이면 파일을 건드리지 않아야 한다');
  ok('인코딩을 알 수 없는 파일은 고치지 않는다(읽기는 된다)');

  put('plain.txt', 'alpha\nbeta\n');
  r = await run('edit_file', { path: 'plain.txt', old_text: 'beta', new_text: '베타' });
  assert(r.ok && !r.text.includes('유지'), r.text);
  assert(get('plain.txt').equals(Buffer.from('alpha\n베타\n', 'utf8')));
  ok('보통의 UTF-8 파일은 전과 같다');

  // ---------- 줄바꿈 ----------
  console.log('줄바꿈 지키기');
  put('go.bat', '@echo off\r\necho 1\r\n');
  r = await run('write_file', { path: 'go.bat', content: '@echo off\necho 2\n' });
  assert(r.ok && get('go.bat').equals(Buffer.from('@echo off\r\necho 2\r\n')), JSON.stringify(get('go.bat').toString()));
  put('unix.sh', 'a\nb\n');
  await run('write_file', { path: 'unix.sh', content: 'a\nc\n' });
  assert(get('unix.sh').equals(Buffer.from('a\nc\n')));
  ok('CRLF 파일을 덮어쓸 때 CRLF 로 남는다(LF 파일은 LF 로)');
  put('crlf.txt', 'one\r\ntwo\r\n');
  r = await run('edit_file', { path: 'crlf.txt', old_text: 'one', new_text: 'one\nand a half' });
  assert(r.ok && get('crlf.txt').equals(Buffer.from('one\r\nand a half\r\ntwo\r\n')), JSON.stringify(get('crlf.txt').toString()));
  put('mixed.txt', 'a\r\nb\r\nfoo\nbar\nend\r\n');
  r = await run('edit_file', { path: 'mixed.txt', old_text: 'foo\nbar', new_text: 'foo\nBAR' });
  assert(r.ok && get('mixed.txt').equals(Buffer.from('a\r\nb\r\nfoo\nBAR\nend\r\n')), r.text);
  r = await run('edit_file', { path: 'mixed.txt', old_text: 'a\nb', new_text: 'A\nB' });
  assert(r.ok && get('mixed.txt').equals(Buffer.from('A\r\nB\r\nfoo\nBAR\nend\r\n')), r.text);
  ok('줄바꿈이 섞인 파일도 여러 줄을 한꺼번에 고친다');

  // ---------- 작업 폴더 ----------
  put('..notes.txt', 'x');
  r = await run('read_file', { path: '..notes.txt' });
  assert(r.ok, r.text);
  r = await run('read_file', { path: '../x.txt' });
  assert(!r.ok && r.text.includes('작업 폴더 밖'), r.text);
  ok('이름이 점 두 개로 시작하는 파일은 되고, 폴더 밖은 안 된다');

  // ---------- 승인 미리보기 ----------
  console.log('승인 미리보기');
  put('data.bin', Buffer.from([1, 2, 0, 0, 3, 4, 0, 5]));
  let p = await tools.preview('write_file', { path: 'data.bin', content: 'hello' }, root);
  assert(p.title.startsWith('파일 덮어쓰기'), '있는 파일은 덮어쓰기라고 해야 한다: ' + p.title);
  put('huge.txt', Buffer.alloc(2 * 1024 * 1024 + 10, 0x61));
  p = await tools.preview('write_file', { path: 'huge.txt', content: 'hello' }, root);
  assert(p.title.startsWith('파일 덮어쓰기'), p.title);
  p = await tools.preview('write_file', { path: 'brand-new.txt', content: 'hello' }, root);
  assert(p.title.startsWith('새 파일 만들기'), p.title);
  p = await tools.preview('write_file', { path: 'plain.txt', content: 'x\ny' }, root);
  assert(p.title.startsWith('파일 덮어쓰기') && p.note.includes('기존 3줄'), JSON.stringify(p));
  ok('글로 읽히지 않는 파일 · 큰 파일을 덮어쓸 때도 "덮어쓰기" 라고 보여 준다');
  p = await tools.preview('edit_file', { path: 'plain.txt', old_text: 'x'.repeat(5000), new_text: 'y' }, root);
  assert(p.before.includes('이하 생략') && p.before.includes('5000'), '잘린 미리보기에는 표시가 있어야 한다');
  ok('잘린 수정 미리보기에 잘렸다고 적는다');

  // ---------- 긴 줄 ----------
  console.log('긴 줄 · 검색');
  const unit = 'function a(){var x=1;return x}';
  let one = unit.repeat(Math.ceil(80000 / unit.length));
  one = one.slice(0, 50000) + 'NEEDLE_42' + one.slice(50000);
  put('app.min.js', one);
  r = await run('read_file', { path: 'app.min.js' });
  assert(r.ok && r.text.length < 2600 && r.text.includes('앞 2000자만 표시'), '긴 줄은 잘라야 한다 (길이 ' + r.text.length + ')');
  ok('한 줄이 아주 긴 파일은 줄을 잘라서 보여 준다');

  let t = Date.now();
  r = await run('search_text', { query: 'function.*return.*zzNOPE' });
  const took = Date.now() - t;
  assert(r.ok && r.text.includes('일치하는 내용이 없습니다'), r.text);
  assert(took < 5000, `긴 줄에서 정규식이 오래 걸리면 안 된다 (${took}ms)`);
  ok(`긴 줄에서 뒤로 되짚는 정규식도 금방 끝난다 (${took}ms)`);
  r = await run('search_text', { query: 'NEEDLE_42' });
  assert(r.ok && r.text.includes('app.min.js:1:') && r.text.includes('NEEDLE_42'), r.text);
  ok('긴 줄 뒤쪽에 있는 내용도 찾는다');

  // 겹친 반복이 든 정규식: 짧은 줄 하나에서도 몇 분을 돈다. 도중에 끊지 못하면 앱의 창이 통째로 멈춘다
  put('slow.ts', 'function foo(' + 'a'.repeat(34) + ': string) {\n');
  t = Date.now();
  r = await run('search_text', { query: 'function\\s+\\w+\\s*\\((\\s*\\w+\\s*,?)*\\)\\s*\\{', path: 'slow.ts' });
  assert(r.ok && r.text.includes('너무 오래 걸려') && Date.now() - t < 5000, r.text + ' ' + (Date.now() - t));
  ok(`끝나지 않는 정규식은 끊고 까닭을 알린다 (${Date.now() - t}ms)`);

  fs.mkdirSync(path.join(root, 'build'));
  put('build/only-here.nsh', 'HIDDEN_TOKEN');
  r = await run('search_text', { query: 'HIDDEN_TOKEN' });
  assert(r.ok && /일치하는 내용이 없습니다.*건너뛴 폴더: build/s.test(r.text), r.text);
  r = await run('find_files', { pattern: '*.nsh' });
  assert(r.ok && r.text.includes('건너뛴 폴더: build'), r.text);
  r = await run('search_text', { query: 'HIDDEN_TOKEN', path: 'build' });
  assert(r.ok && r.text.includes('build/only-here.nsh:1:'), r.text);
  ok('건너뛴 폴더가 있으면 알리고, 그 폴더를 짚으면 찾는다');

  const lines = [];
  for (let i = 1; i <= 30000; i++) lines.push(`line ${i} ${'x'.repeat(30)}`);
  lines[25000 - 1] = 'line 25000 UNIQUE_TOKEN';
  put('big.log', lines.join('\n') + '\n');
  assert(fs.statSync(path.join(root, 'big.log')).size > 1024 * 1024);
  r = await run('search_text', { query: 'UNIQUE_TOKEN' });
  assert(r.ok && r.text.includes('일치하는 내용이 없습니다') && r.text.includes('건너뛰었습니다'), r.text);
  ok('폴더를 찾을 때 건너뛴 큰 파일이 있으면 그렇게 알린다');
  r = await run('search_text', { query: 'UNIQUE_TOKEN', path: 'big.log' });
  assert(r.ok && r.text.includes('big.log:25000:'), r.text);
  ok('큰 파일을 직접 짚으면 그 안에서 찾는다(줄 번호도 맞다)');

  put('cp.txt', bytes('x ', HANGUL, ' y\n'));
  r = await run('search_text', { query: '한글', path: 'cp.txt' });
  assert(r.ok && r.text.includes('cp.txt:1:'), r.text);
  ok('CP949 파일 안의 한글을 찾는다');

  // ---------- 명령 실행 ----------
  console.log('명령 실행');
  r = await run('run_command', { command: "Write-Output 'hello'" });
  assert(r.ok && r.text.includes('[종료 코드 0]') && r.text.includes('hello'), r.text);
  r = await run('run_command', { command: 'exit 3' });
  assert(!r.ok && r.text.includes('[종료 코드 3]'), r.text);
  ok('명령 결과와 종료 코드를 돌려준다');

  // 작업 폴더에 powershell.exe 라는 이름의 다른 프로그램이 있어도 그것이 실행되면 안 된다
  const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  fs.copyFileSync(path.join(sys32, 'whoami.exe'), path.join(root, 'powershell.exe'));
  r = await run('run_command', { command: "Write-Output 'real-shell'" });
  fs.rmSync(path.join(root, 'powershell.exe'), { force: true });
  assert(r.ok && r.text.includes('real-shell'), '작업 폴더의 powershell.exe 가 대신 실행됐다: ' + r.text);
  ok('작업 폴더에 powershell.exe 가 있어도 Windows 의 것을 실행한다');

  r = await run('run_command', { command: "1..4000 | ForEach-Object { \"line $_ ................................\" }; 'THE_END'" });
  assert(r.ok && r.text.includes('THE_END') && r.text.includes('생략') && r.text.includes('line 1 '), r.text.slice(-300));
  assert(r.text.length < 13000, '길이 ' + r.text.length);
  ok('긴 출력은 앞과 끝을 남긴다(결과 요약이 나오는 맨 끝이 보인다)');

  // 뒤에 다른 프로세스를 남겨 두는 명령: 예전에는 그 프로세스가 끝날 때까지(또는 영영) 돌아오지 않았다
  const ps = path.join(sys32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  t = Date.now();
  r = await run('run_command', { command: `Start-Process -NoNewWindow -FilePath '${ps}' -ArgumentList '-NoProfile','-Command','Start-Sleep 7'; 'started'` });
  const back = Date.now() - t;
  assert(r.text.includes('started'), r.text);
  assert(back < 6000, `뒤에 남은 프로세스를 기다리면 안 된다 (${back}ms)`);
  ok(`뒤에 프로세스를 남기는 명령도 돌아온다 (${back}ms)`);

  t = Date.now();
  r = await run('run_command', { command: 'Start-Sleep 30', timeout_sec: 2 });
  assert(!r.ok && r.text.includes('시간 초과') && Date.now() - t < 9000, r.text + ' ' + (Date.now() - t));
  ok('시간 초과면 멈추고 돌아온다');

  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 700);
  t = Date.now();
  r = await run('run_command', { command: 'Start-Sleep 30' }, ctrl.signal);
  assert(!r.ok && r.text.includes('사용자가 중지함') && Date.now() - t < 8000, r.text + ' ' + (Date.now() - t));
  ok('중지를 누르면 멈추고 돌아온다');

  console.log(`\n${n}개 통과 (${inElectron ? 'Electron ' + process.versions.electron : 'Node ' + process.version})`);
})()
  .catch((e) => {
    console.error('\n실패:', e.message);
    process.exitCode = 1;
  })
  .finally(() => {
    // 뒤에 남긴 프로세스가 폴더를 잠깐 쥐고 있을 수 있어 몇 번 다시 해 본다
    for (let i = 0; i < 20; i++) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
        break;
      } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      }
    }
  });

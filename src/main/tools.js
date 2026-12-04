// 에이전트 도구: 작업 폴더 안의 파일 읽기/찾기/쓰기 + PowerShell 명령 실행 + 웹 검색·페이지 읽기(web.js)
// - 파일 도구는 작업 폴더 밖으로 나갈 수 없다(심볼릭 링크·정션으로 빠져나가는 것도 막는다).
// - 쓰기·명령 실행은 호출하는 쪽(main.js)에서 사용자 승인을 받은 뒤에만 실행한다.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn, execFile } = require('child_process');
const web = require('./web');

const MAX_READ_CHARS = 24000;
const MAX_READ_LINES = 400;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CMD_CHARS = 12000;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.venv', 'venv', '__pycache__', '.cache', 'target', '.idea', '.vs']);

const str = { type: 'string' };
const DEFS = [
  {
    name: 'list_dir',
    kind: 'read',
    description: 'List the files and folders inside a directory of the workspace. Use this first to see what exists.',
    parameters: { type: 'object', properties: { path: { ...str, description: 'Directory path relative to the workspace. Use "." for the workspace root.' } }, required: [] },
  },
  {
    name: 'read_file',
    kind: 'read',
    description: 'Read a text file from the workspace. Returns the content with line numbers. Long files are returned in parts; use start_line to continue.',
    parameters: {
      type: 'object',
      properties: {
        path: { ...str, description: 'File path relative to the workspace.' },
        start_line: { type: 'integer', description: 'First line to read (1-based). Default 1.' },
        max_lines: { type: 'integer', description: `Maximum number of lines to return. Default ${MAX_READ_LINES}.` },
      },
      required: ['path'],
    },
  },
  {
    name: 'find_files',
    kind: 'read',
    description: 'Find files by name anywhere under the workspace. Supports * and ? wildcards, e.g. "*.py" or "test_*.js".',
    parameters: { type: 'object', properties: { pattern: { ...str, description: 'File name pattern, e.g. "*.md".' }, path: { ...str, description: 'Directory to search in. Default is the workspace root.' } }, required: ['pattern'] },
  },
  {
    name: 'search_text',
    kind: 'read',
    description: 'Search file contents under the workspace for a text or regular expression. Returns matching lines as path:line: text.',
    parameters: {
      type: 'object',
      properties: {
        query: { ...str, description: 'Text or regular expression to search for.' },
        path: { ...str, description: 'Directory or file to search in. Default is the workspace root.' },
        file_pattern: { ...str, description: 'Only search files whose name matches this pattern, e.g. "*.ts".' },
      },
      required: ['query'],
    },
  },
  {
    name: 'write_file',
    kind: 'write',
    description: 'Create a new file or completely overwrite an existing file in the workspace with the given content. Parent folders are created automatically.',
    parameters: { type: 'object', properties: { path: { ...str, description: 'File path relative to the workspace.' }, content: { ...str, description: 'The full new content of the file.' } }, required: ['path', 'content'] },
  },
  {
    name: 'edit_file',
    kind: 'write',
    description: 'Edit an existing file by replacing an exact piece of text with new text. old_text must match the file exactly (including whitespace) and must be unique unless replace_all is true. Read the file first.',
    parameters: {
      type: 'object',
      properties: {
        path: { ...str, description: 'File path relative to the workspace.' },
        old_text: { ...str, description: 'Exact text currently in the file.' },
        new_text: { ...str, description: 'Text to put in its place.' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence. Default false.' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
  },
  {
    name: 'run_command',
    kind: 'command',
    description: 'Run a Windows PowerShell command in the workspace folder and return its output and exit code. Use for running scripts, tests, git, package managers, etc. Do not run interactive programs.',
    parameters: {
      type: 'object',
      properties: { command: { ...str, description: 'The PowerShell command line to run.' }, timeout_sec: { type: 'integer', description: 'Seconds before the command is stopped. Default 60, maximum 300.' } },
      required: ['command'],
    },
  },
  {
    name: 'web_search',
    kind: 'web',
    description: 'Search the web. Returns a short list of results (title, URL, snippet). Use it for recent events, current versions or prices, and any fact you are not sure about.',
    parameters: { type: 'object', properties: { query: { ...str, description: 'Search keywords, like you would type into a search engine. Keep it short.' } }, required: ['query'] },
  },
  {
    name: 'web_fetch',
    kind: 'web',
    description: 'Open one web page and return its text. Use it to read a search result when the snippet is not enough.',
    parameters: { type: 'object', properties: { url: { ...str, description: 'Full URL starting with http:// or https://, usually copied from a web_search result.' } }, required: ['url'] },
  },
];

const KIND = Object.fromEntries(DEFS.map((d) => [d.name, d.kind]));
// 켜진 기능에 맞는 도구만 모델에게 준다: files = 파일·명령 도구, web = 웹 도구
const enabledDefs = ({ files, web: w } = {}) => DEFS.filter((d) => (d.kind === 'web' ? !!w : !!files));
// 키가 없어 위키백과만 검색할 때는 모델에게 그렇게 알려 준다
const WIKI_SEARCH = {
  description: 'Search Wikipedia (Korean and English encyclopedia articles). Returns article titles, URLs and snippets. Good for facts about people, places, products, software and events. It cannot find news or shopping pages.',
  parameters: { type: 'object', properties: { query: { ...str, description: 'A short topic name, like an article title (for example "Python programming language"). Do not write a full question.' } }, required: ['query'] },
};
const schema = (opts) =>
  enabledDefs(opts).map((d) => {
    const x = d.name === 'web_search' && !(opts && opts.webFull) ? { ...d, ...WIKI_SEARCH } : d;
    return { type: 'function', function: { name: x.name, description: x.description, parameters: x.parameters } };
  });
const names = (opts) => enabledDefs(opts).map((d) => d.name);

// ---------- 경로 ----------
function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// 작업 폴더 기준으로 경로를 풀고, 실제 위치(링크를 따라간 결과)도 작업 폴더 안인지 확인한다.
async function resolveIn(root, p) {
  const rootReal = await fsp.realpath(root);
  const raw = String(p == null || p === '' ? '.' : p).trim();
  const abs = path.resolve(rootReal, raw);
  if (!inside(rootReal, abs)) throw new Error(`작업 폴더 밖의 경로는 사용할 수 없습니다: ${raw}`);
  // 존재하는 가장 가까운 상위 경로의 실제 위치를 확인
  let probe = abs;
  for (;;) {
    try {
      const real = await fsp.realpath(probe);
      if (!inside(rootReal, real)) throw new Error(`작업 폴더 밖을 가리키는 링크입니다: ${raw}`);
      break;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return { abs, rel: path.relative(rootReal, abs).replace(/\\/g, '/') || '.', root: rootReal };
}

function wildcard(pattern) {
  const esc = String(pattern || '*')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp('^' + esc + '$', 'i');
}

function fmtSize(n) {
  if (n >= 1048576) return (n / 1048576).toFixed(1) + 'MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + 'KB';
  return n + 'B';
}

async function readText(abs) {
  const st = await fsp.stat(abs);
  if (st.isDirectory()) throw new Error('폴더입니다. list_dir 를 사용하세요.');
  if (st.size > MAX_FILE_BYTES) throw new Error(`파일이 너무 큽니다 (${fmtSize(st.size)}). search_text 로 필요한 부분을 찾으세요.`);
  const buf = await fsp.readFile(abs);
  if (buf.subarray(0, 4096).includes(0)) throw new Error('텍스트 파일이 아닙니다(바이너리).');
  return buf.toString('utf8').replace(/^﻿/, '');
}

async function* walk(dir, root, depth = 0) {
  if (depth > 12) return;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue; // 링크는 따라가지 않는다
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      yield* walk(full, root, depth + 1);
    } else if (e.isFile()) {
      yield full;
    }
  }
}

// ---------- 도구 구현 ----------
const impl = {
  async list_dir(root, a) {
    const { abs, rel } = await resolveIn(root, a.path);
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    entries.sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
    const lines = [];
    for (const e of entries.slice(0, 300)) {
      if (e.isDirectory()) lines.push(`[dir]  ${e.name}/`);
      else {
        let size = '';
        try {
          size = fmtSize((await fsp.stat(path.join(abs, e.name))).size);
        } catch {}
        lines.push(`[file] ${e.name}  (${size})`);
      }
    }
    if (!lines.length) return `${rel} 은(는) 비어 있습니다.`;
    return `${rel} 의 내용 (${entries.length}개${entries.length > 300 ? ', 처음 300개만 표시' : ''}):\n` + lines.join('\n');
  },

  async read_file(root, a) {
    if (!a.path) throw new Error('path 가 필요합니다.');
    const { abs, rel } = await resolveIn(root, a.path);
    const text = await readText(abs);
    const all = text.split(/\r?\n/);
    if (all.length > 1 && all[all.length - 1] === '') all.pop(); // 파일 끝 줄바꿈으로 생기는 빈 줄 제외
    const start = Math.max(1, parseInt(a.start_line, 10) || 1);
    const max = Math.min(2000, Math.max(1, parseInt(a.max_lines, 10) || MAX_READ_LINES));
    const out = [];
    let chars = 0;
    let i = start - 1;
    for (; i < all.length && out.length < max; i++) {
      const line = `${i + 1}: ${all[i]}`;
      chars += line.length + 1;
      if (chars > MAX_READ_CHARS && out.length) break;
      out.push(line);
    }
    const more = i < all.length;
    return `${rel} (${all.length}줄 중 ${start}~${start + out.length - 1}줄)\n` + out.join('\n') + (more ? `\n… 이어서 읽으려면 start_line=${i + 1}` : '');
  },

  async find_files(root, a) {
    const { abs, root: rr } = await resolveIn(root, a.path);
    const re = wildcard(path.basename(String(a.pattern || '*')));
    const found = [];
    for await (const f of walk(abs, rr)) {
      if (re.test(path.basename(f))) found.push(path.relative(rr, f).replace(/\\/g, '/'));
      if (found.length >= 200) break;
    }
    if (!found.length) return `"${a.pattern}" 에 맞는 파일이 없습니다.`;
    return `${found.length}개${found.length >= 200 ? ' (처음 200개)' : ''}:\n` + found.join('\n');
  },

  async search_text(root, a) {
    if (!a.query) throw new Error('query 가 필요합니다.');
    const { abs, root: rr } = await resolveIn(root, a.path);
    let re;
    try {
      re = new RegExp(a.query, 'i');
    } catch {
      re = new RegExp(String(a.query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }
    const nameRe = a.file_pattern ? wildcard(a.file_pattern) : null;
    const st = await fsp.stat(abs);
    const files = st.isFile() ? [abs] : walk(abs, rr);
    const hits = [];
    let scanned = 0;
    for await (const f of files) {
      if (nameRe && !nameRe.test(path.basename(f))) continue;
      let text;
      try {
        const s = await fsp.stat(f);
        if (s.size > 1024 * 1024) continue;
        const buf = await fsp.readFile(f);
        if (buf.subarray(0, 2048).includes(0)) continue;
        text = buf.toString('utf8');
      } catch {
        continue;
      }
      scanned++;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          hits.push(`${path.relative(rr, f).replace(/\\/g, '/')}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          if (hits.length >= 60) break;
        }
      }
      if (hits.length >= 60 || scanned >= 4000) break;
    }
    if (!hits.length) return `"${a.query}" 와 일치하는 내용이 없습니다 (파일 ${scanned}개 검색).`;
    return `${hits.length}건${hits.length >= 60 ? ' (처음 60건)' : ''}:\n` + hits.join('\n');
  },

  async write_file(root, a) {
    if (!a.path) throw new Error('path 가 필요합니다.');
    if (typeof a.content !== 'string') throw new Error('content 는 문자열이어야 합니다.');
    const { abs, rel } = await resolveIn(root, a.path);
    let existed = false;
    try {
      existed = (await fsp.stat(abs)).isFile();
    } catch {}
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, a.content, 'utf8');
    return `${rel} ${existed ? '덮어씀' : '새로 만듦'} (${a.content.split('\n').length}줄, ${fmtSize(Buffer.byteLength(a.content))})`;
  },

  async edit_file(root, a) {
    if (!a.path) throw new Error('path 가 필요합니다.');
    if (typeof a.old_text !== 'string' || !a.old_text) throw new Error('old_text 가 필요합니다.');
    if (typeof a.new_text !== 'string') throw new Error('new_text 는 문자열이어야 합니다.');
    const { abs, rel } = await resolveIn(root, a.path);
    const raw = await readText(abs);
    // 파일이 CRLF 면 모델이 준 LF 텍스트를 CRLF 로 맞춰서 찾는다
    const crlf = raw.includes('\r\n');
    const fix = (s) => (crlf ? s.replace(/\r?\n/g, '\r\n') : s);
    const oldT = fix(a.old_text);
    const newT = fix(a.new_text);
    const count = raw.split(oldT).length - 1;
    if (count === 0) throw new Error('old_text 를 파일에서 찾지 못했습니다. read_file 로 정확한 내용을 다시 확인하세요.');
    if (count > 1 && !a.replace_all) throw new Error(`old_text 가 ${count}군데 있습니다. 더 길게 지정하거나 replace_all=true 를 쓰세요.`);
    const next = a.replace_all ? raw.split(oldT).join(newT) : raw.replace(oldT, () => newT);
    await fsp.writeFile(abs, next, 'utf8');
    return `${rel} 수정함 (${a.replace_all ? count : 1}군데)`;
  },

  run_command(root, a, signal) {
    const command = String(a.command || '').trim();
    if (!command) return Promise.reject(new Error('command 가 필요합니다.'));
    const timeoutSec = Math.min(300, Math.max(1, parseInt(a.timeout_sec, 10) || 60));
    return new Promise((resolve) => {
      // 한글 출력이 깨지지 않도록 콘솔 인코딩을 UTF-8 로 맞춘 뒤 실행
      const script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; " + command;
      const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        cwd: root,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let total = 0;
      let done = false;
      let reason = '';
      const onData = (d) => {
        total += d.length;
        if (out.length < MAX_CMD_CHARS * 4) out += d.toString('utf8');
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      const kill = (why) => {
        if (done) return;
        reason = why;
        // 자식 프로세스까지 함께 종료
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      };
      const timer = setTimeout(() => kill(`시간 초과(${timeoutSec}초)로 중지됨`), timeoutSec * 1000);
      const onAbort = () => kill('사용자가 중지함');
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      const finish = (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        let text = out.replace(/\r\n/g, '\n').trimEnd();
        if (text.length > MAX_CMD_CHARS) {
          const head = text.slice(0, MAX_CMD_CHARS * 0.4);
          const tail = text.slice(-MAX_CMD_CHARS * 0.6);
          text = `${head}\n… (${text.length - MAX_CMD_CHARS}자 생략) …\n${tail}`;
        }
        const status = reason ? reason : `종료 코드 ${code}`;
        resolve({ text: `[${status}]\n${text || '(출력 없음)'}`, ok: !reason && code === 0 });
      };
      child.on('error', (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ text: `[실행 실패] ${e.message}`, ok: false });
      });
      child.on('close', (code) => finish(code));
    });
  },
};

// 웹 도구 (작업 폴더와 무관)
const webImpl = {
  async web_search(a, signal, extra) {
    try {
      return web.formatSearch(await web.search(a.query, { signal, key: extra && extra.key }));
    } catch (e) {
      if (e && e.empty) {
        const tip = e.engine === '위키백과' ? '위키백과 문서 제목이 될 만한 짧은 낱말(이름·제품명)로 다시 검색하세요.' : '검색어를 더 짧게 하거나 다른 말로 바꿔 보세요.';
        return { ok: true, text: `"${a.query}" 에 대한 검색 결과가 없습니다 (${e.engine}). ${tip}` };
      }
      throw e;
    }
  },
  async web_fetch(a, signal, extra) {
    if (!a.url) throw new Error('url 이 필요합니다.');
    return web.formatPage(await web.fetchPage(a.url, { signal, hint: extra && extra.hint, key: extra && extra.key }));
  },
};

// 실행. 항상 { ok, text } 를 돌려준다(모델에게 오류도 그대로 전달하기 위해).
async function execute(name, args, root, signal, extra) {
  if (webImpl[name]) {
    try {
      const r = await webImpl[name](args || {}, signal, extra);
      if (r && typeof r === 'object') return { ok: !!r.ok, text: String(r.text) };
      return { ok: true, text: String(r) };
    } catch (e) {
      return { ok: false, text: '오류: ' + String((e && e.message) || e) };
    }
  }
  const fn = impl[name];
  if (!fn) return { ok: false, text: `알 수 없는 도구: ${name}. 사용 가능: ${DEFS.map((d) => d.name).join(', ')}` };
  if (!root) return { ok: false, text: '작업 폴더가 지정되지 않았습니다.' };
  try {
    const r = await fn(root, args || {}, signal);
    if (r && typeof r === 'object') return { ok: !!r.ok, text: String(r.text) };
    return { ok: true, text: String(r) };
  } catch (e) {
    const msg = e && e.code === 'ENOENT' ? '파일이나 폴더가 없습니다: ' + (args?.path || '') : String((e && e.message) || e);
    return { ok: false, text: '오류: ' + msg };
  }
}

// 승인 창에 보여 줄 미리보기 (실행 전)
async function preview(name, args, root) {
  const a = args || {};
  try {
    if (name === 'run_command') return { title: 'PowerShell 명령 실행', detail: String(a.command || ''), lang: 'powershell' };
    if (name === 'web_fetch') return { title: '웹 페이지 열기', note: '검색 결과나 내 메시지에 없던 주소', detail: String(a.url || '') };
    if (name === 'write_file') {
      const { abs, rel } = await resolveIn(root, a.path);
      let existed = false;
      let oldLines = 0;
      try {
        const t = await readText(abs);
        existed = true;
        oldLines = t.split('\n').length;
      } catch {}
      const content = String(a.content ?? '');
      return {
        title: existed ? `파일 덮어쓰기: ${rel}` : `새 파일 만들기: ${rel}`,
        note: existed ? `기존 ${oldLines}줄 → ${content.split('\n').length}줄` : `${content.split('\n').length}줄`,
        detail: content.length > 6000 ? content.slice(0, 6000) + '\n… (이하 생략)' : content,
      };
    }
    if (name === 'edit_file') {
      const { rel } = await resolveIn(root, a.path);
      return { title: `파일 수정: ${rel}`, note: a.replace_all ? '일치하는 모든 곳' : '', before: String(a.old_text ?? '').slice(0, 3000), after: String(a.new_text ?? '').slice(0, 3000) };
    }
  } catch (e) {
    return { title: name, error: String(e.message || e) };
  }
  return { title: name, detail: JSON.stringify(a, null, 2) };
}

module.exports = { DEFS, KIND, schema, names, execute, preview, resolveIn };

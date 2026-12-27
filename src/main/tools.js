// 에이전트 도구: 작업 폴더 안의 파일 읽기/찾기/쓰기 + PowerShell 명령 실행 + 웹 검색·페이지 읽기(web.js)
// - 파일 도구는 작업 폴더 밖으로 나갈 수 없다(심볼릭 링크·정션으로 빠져나가는 것도 막는다).
// - 쓰기·명령 실행은 호출하는 쪽(main.js)에서 사용자 승인을 받은 뒤에만 실행한다.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const vm = require('vm');
const { spawn, execFile } = require('child_process');
const web = require('./web');
const textfile = require('./textfile');
const { POWERSHELL, TASKKILL } = require('./sysbin');

const MAX_READ_CHARS = 24000;
const MAX_READ_LINES = 400;
const MAX_LINE_CHARS = 2000; // 한 줄에서 보여 주는 길이, 정규식에 한 번에 넘기는 길이
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_BYTES = 1024 * 1024; // 폴더를 훑으며 찾을 때 이보다 큰 파일은 건너뛴다
const MAX_SEARCH_ONE = 256 * 1024 * 1024; // 파일 하나를 짚어서 찾을 때의 한계
const MAX_SEARCH_HITS = 60;
const SEARCH_BUDGET_MS = 20000;
const MATCH_BUDGET_MS = 1500; // 글 한 묶음에 정규식을 돌리는 시간. 보통은 1ms 도 걸리지 않는다
const MAX_SEARCH_FILES = 4000;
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
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// 작업 폴더 기준으로 경로를 풀고, 실제 위치(링크를 따라간 결과)도 작업 폴더 안인지 확인한다.
async function resolveIn(root, p) {
  const rootReal = await fsp.realpath(root);
  const raw = String(p == null || p === '' ? '.' : p).trim();
  // 고른 폴더가 정션 · 네트워크 드라이브면 실제 위치와 이름이 다르다. 모델은 안내에 적힌(고른) 이름으로 전체 경로를 쓴다
  const given = path.resolve(root);
  const abs = path.isAbsolute(raw) && inside(given, path.resolve(raw)) ? path.join(rootReal, path.relative(given, path.resolve(raw))) : path.resolve(rootReal, raw);
  if (!inside(rootReal, abs)) throw new Error(`작업 폴더 밖의 경로는 사용할 수 없습니다: ${raw}`);
  // 존재하는 가장 가까운 상위 경로의 실제 위치를 확인
  let probe = abs;
  let place = rootReal; // 링크를 따라간 실제 자리
  for (;;) {
    try {
      const real = await fsp.realpath(probe);
      place = path.join(real, path.relative(probe, abs));
      if (!inside(rootReal, real)) throw new Error(`작업 폴더 밖을 가리키는 링크입니다: ${raw}`);
      break;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      // 가리키는 곳이 없는 링크: 여기에 쓰면 작업 폴더 밖에 새 파일이 생길 수 있다
      if (await fsp.lstat(probe).then(() => true, () => false)) throw new Error(`가리키는 곳이 없는 링크입니다: ${raw}`);
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return { abs, rel: path.relative(rootReal, abs).replace(/\\/g, '/') || '.', root: rootReal, place: path.relative(rootReal, place).replace(/\\/g, '/') };
}

// 파일 이름만 견준다: "src/**/*.ts" → "*.ts". "*.{ts,tsx}" 와 "*.ts, *.tsx" 는 여러 개 중 하나라는 뜻이다
function wildcard(pattern) {
  const whole = String(pattern || '*');
  const base = (p) => p.trim().split(/[\\/]/).pop() || '*';
  const star = (p) => p.replace(/\*/g, '.*').replace(/\?(?!:)/g, '.');
  const any = whole.split(/,(?![^{]*\})/).filter((p) => p.trim()).map((p) => star(base(p).replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\{([^{}]*)\}/g, (m, x) => '(?:' + x.split(',').join('|') + ')')));
  any.push(star(base(whole).replace(/[.+^${}()|[\]\\]/g, '\\$&'))); // 이름에 쉼표나 중괄호가 든 파일도 있다("보고서, 최종.docx")
  return new RegExp('^(?:' + any.join('|') + ')$', 'i');
}

function fmtSize(n) {
  if (n >= 1048576) return (n / 1048576).toFixed(1) + 'MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + 'KB';
  return n + 'B';
}

// 텍스트 파일을 읽는다 → { text, enc, bom }. 인코딩은 textfile.js 가 알아낸다(UTF-8 · UTF-16 · CP949).
async function readDoc(abs) {
  const st = await fsp.stat(abs);
  if (st.isDirectory()) throw new Error('폴더입니다. list_dir 를 사용하세요.');
  if (st.size > MAX_FILE_BYTES) throw new Error(`파일이 너무 큽니다 (${fmtSize(st.size)}). search_text 의 path 에 이 파일을 주고 필요한 부분을 찾으세요.`);
  const doc = textfile.decode(await fsp.readFile(abs));
  if (doc.enc === 'binary') throw new Error('텍스트 파일이 아닙니다(바이너리).');
  return doc;
}
const readText = async (abs) => (await readDoc(abs)).text;

// 파일의 줄을 묶음으로 내놓는다(작은 파일은 한 묶음, 큰 파일은 읽은 조각마다 한 묶음). 텍스트가 아니면 아무것도 내놓지 않는다.
async function* lineBatches(file, size) {
  if (size <= MAX_SEARCH_BYTES) {
    const doc = textfile.decode(await fsp.readFile(file));
    if (doc.enc !== 'binary') yield doc.text.split(/\r?\n/);
    return;
  }
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const dec = textfile.streamDecoder(buf.subarray(0, Math.min(bytesRead, 65536)));
    if (!dec) return;
    let carry = '';
    let pos = 0;
    while (bytesRead > 0) {
      pos += bytesRead;
      const parts = (carry + dec.decode(buf.subarray(0, bytesRead), { stream: true })).split(/\r?\n/);
      carry = parts.pop();
      // 줄바꿈 없이 아주 길게 이어지는 줄: 쌓아 두지 않고 지금까지 것을 한 줄로 친다(줄 번호는 그만큼 밀린다)
      if (carry.length > 4 * 1024 * 1024) {
        parts.push(carry);
        carry = '';
      }
      if (parts.length) yield parts;
      ({ bytesRead } = await fh.read(buf, 0, buf.length, pos));
    }
    carry += dec.decode();
    if (carry) yield [carry];
  } finally {
    await fh.close();
  }
}

const isDir = (p) => fsp.stat(p).then((s) => s.isDirectory(), () => false);
// skipped: 들어가지 않고 건너뛴 폴더 이름을 여기에 모은다
async function* walk(dir, skipped, depth = 0) {
  if (depth > 40) return;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      if (await isDir(full)) skipped.add(e.name + '(링크)'); // 따라가지 않는다: 작업 폴더 밖으로 나가거나 끝없이 돌 수 있다
      continue;
    }
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) {
        skipped.add(e.name);
        continue;
      }
      yield* walk(full, skipped, depth + 1);
    } else if (e.isFile()) {
      yield full;
    }
  }
}

const skipNote = (skipped) => (skipped.size ? `건너뛴 폴더: ${[...skipped].join(', ')}. 그 안에서 찾으려면 path 로 그 폴더를 짚으세요` : '');

// 모델이 쓴 정규식을 시간 제한을 두고 돌린다 → (글들) => [[몇 번째 글, 맞은 자리], …]
// 정규식 한 번은 도중에 멈출 수 없다. 겹친 반복이 든 식은 짧은 줄 하나에서도 몇 분을 돌아서, 그동안 창이 통째로 멈추고
// [중지]도 먹지 않았다. vm 의 시간 제한만이 돌고 있는 정규식을 끊을 수 있다(넘으면 ERR_SCRIPT_EXECUTION_TIMEOUT).
function matcher(re) {
  const box = vm.createContext({ re, texts: [] });
  const script = new vm.Script('(() => { const out = []; for (let i = 0; i < texts.length; i++) { const at = texts[i].search(re); if (at >= 0) out.push([i, at]); } return out; })()');
  return (texts) => {
    box.texts = texts;
    return script.runInContext(box, { timeout: MATCH_BUDGET_MS });
  };
}

// ---------- 도구 구현 ----------
// 오래된 호출에 든 긴 글을 줄여 보낼 때 남기는 표시(messages.js). 모델이 이것을 파일 내용으로 베껴 쓰면 멀쩡한 파일을 덮어쓴다
const omitted = (n) => `[omitted from the history: ${n} characters]`;
const OMITTED = /^\[omitted from the history: \d+ characters\]$/;
const full = (v, name) => {
  if (OMITTED.test(v.trim())) throw new Error(`${name} 에 내용 대신 생략 표시가 들어 있습니다. 실제 내용을 모두 쓰세요.`);
};

// 이 자리에 파일을 쓸 수 있는가(승인을 묻기 전에 본다). 안 되면 오류
async function canWrite(abs, root) {
  const at = (p) => path.relative(root, p).replace(/\\/g, '/') || '.';
  for (let p = abs; ; p = path.dirname(p)) {
    const st = await fsp.stat(p).catch(() => null);
    if (!st && path.dirname(p) === p) return ''; // 드라이브가 사라졌다: 쓸 때 알린다
    if (!st) continue; // 아직 없다: 위의 폴더를 본다
    if (p === abs && st.isDirectory()) throw new Error(`${at(p)} 은(는) 폴더입니다.`);
    if (p !== abs && !st.isDirectory()) throw new Error(`${at(p)} 은(는) 폴더가 아니라 파일이어서 그 안에 만들 수 없습니다.`);
    if (p === abs) await fsp.access(p, fs.constants.W_OK).catch(() => Promise.reject(new Error(`${at(p)} 은(는) 읽기 전용 파일이라 쓸 수 없습니다.`)));
    return '';
  }
}

const impl = {
  async list_dir(root, a) {
    const { abs, rel } = await resolveIn(root, a.path);
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    entries.sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
    const lines = [];
    for (const e of entries.slice(0, 300)) {
      if (e.isDirectory()) lines.push(`[dir]  ${e.name}/`);
      else if (e.isSymbolicLink() && (await isDir(path.join(abs, e.name)))) lines.push(`[dir]  ${e.name}/  (링크)`);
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
    const doc = await readDoc(abs);
    const all = doc.text.split(/\r?\n/);
    if (all.length > 1 && all[all.length - 1] === '') all.pop(); // 파일 끝 줄바꿈으로 생기는 빈 줄 제외
    const start = Math.max(1, parseInt(a.start_line, 10) || 1);
    const max = Math.min(2000, Math.max(1, parseInt(a.max_lines, 10) || MAX_READ_LINES));
    const out = [];
    let chars = 0;
    let i = start - 1;
    for (; i < all.length && out.length < max; i++) {
      // 한 줄이 아주 긴 파일(한 줄짜리 JSON, 압축된 JS)은 줄마다 자른다. 자르지 않으면 한 줄이 통째로(최대 2MB) 대화에 들어가
      // 그 뒤로는 무엇을 보내도 컨텍스트가 넘친다.
      const body = all[i].length > MAX_LINE_CHARS ? `${all[i].slice(0, MAX_LINE_CHARS)} … (이 줄은 ${all[i].length}자입니다. 앞 ${MAX_LINE_CHARS}자만 표시)` : all[i];
      const line = `${i + 1}: ${body}`;
      chars += line.length + 1;
      if (chars > MAX_READ_CHARS && out.length) break;
      out.push(line);
    }
    const more = i < all.length;
    const warn = doc.enc === 'unknown' ? '\n(인코딩을 알 수 없는 파일입니다. 일부 글자가 깨져 보일 수 있습니다.)' : '';
    return `${rel} (${all.length}줄 중 ${start}~${start + out.length - 1}줄)${warn}\n` + out.join('\n') + (more ? `\n… 이어서 읽으려면 start_line=${i + 1}` : '');
  },

  async find_files(root, a, signal) {
    const { abs, root: rr } = await resolveIn(root, a.path);
    const re = wildcard(a.pattern);
    const found = [];
    const skipped = new Set();
    for await (const f of walk(abs, skipped)) {
      if (signal && signal.aborted) throw new Error('사용자가 중지함');
      if (re.test(path.basename(f))) found.push(path.relative(rr, f).replace(/\\/g, '/'));
      if (found.length >= 200) break;
    }
    if (!found.length) return `"${a.pattern}" 에 맞는 파일이 없습니다.${skipped.size ? ` (${skipNote(skipped)}.)` : ''}`;
    return `${found.length}개${found.length >= 200 ? ' (처음 200개)' : ''}:\n` + found.join('\n');
  },

  async search_text(root, a, signal) {
    if (!a.query) throw new Error('query 가 필요합니다.');
    const { abs, root: rr } = await resolveIn(root, a.path);
    // 글자 그대로도 함께 찾는다: arr[0] · foo(1, 2) · $name 은 올바른 정규식이지만 자기 자신과는 결코 맞지 않는다
    const plain = String(a.query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let re;
    try {
      if (/\|\||^\||\|$/.test(a.query) && new RegExp(a.query).test('')) throw new Error('모든 줄에 맞는 식'); // a || b 의 || 처럼: 글자 그대로만 찾는다
      re = new RegExp(`(?:${a.query})|(?:${plain})`, 'i');
    } catch {
      re = new RegExp(plain, 'i');
    }
    const nameRe = a.file_pattern ? wildcard(a.file_pattern) : null;
    const st = await fsp.stat(abs);
    const one = st.isFile();
    if (one && st.size > MAX_SEARCH_ONE) throw new Error(`파일이 너무 큽니다 (${fmtSize(st.size)}).`);
    const hits = [];
    let scanned = 0;
    let tooBig = 0;
    let stopped = '';
    const skipped = new Set();
    const find = matcher(re);
    // 이 프로세스(창을 그리는 프로세스) 안에서 돈다. 그래서 긴 줄은 조각으로 나눠 보고(한 줄짜리 80KB 파일에서 평범한 식
    // 하나가 34초 걸렸다), 틈틈이 다른 일에 차례를 넘기고, 정해 둔 시간이 지나면 거기서 멈춘다.
    const t0 = Date.now();
    let lastYield = t0;
    const due = () => Date.now() - lastYield > 40;
    const tick = async () => {
      if (signal && signal.aborted) throw new Error('사용자가 중지함');
      if (Date.now() - t0 > SEARCH_BUDGET_MS) {
        stopped = '시간이 오래 걸려 중간에 멈췄습니다. 검색 범위(path · file_pattern)를 좁히거나 더 단순한 검색어를 쓰세요';
        return false;
      }
      await new Promise((r) => setImmediate(r));
      lastYield = Date.now();
      return true;
    };
    // 줄 묶음 하나를 본다 → 계속해도 되면 true. no: 이 묶음 앞까지의 줄 수
    const scan = async (rel, no, lines) => {
      let group = []; // { n: 줄 번호, line, p: 조각의 시작, text }
      let chars = 0;
      let lastHit = 0; // 한 줄은 한 번만 적는다
      const flush = async () => {
        let found;
        try {
          found = find(group.map((g) => g.text));
        } catch (e) {
          if (e.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw e;
          stopped = '이 정규식은 너무 오래 걸려 중간에 멈췄습니다. 반복(+ *)을 겹쳐 쓰지 않은 더 단순한 검색어를 쓰세요';
          return false;
        }
        for (const [i, m] of found) {
          const { n, line, p } = group[i];
          if (n === lastHit) continue;
          lastHit = n;
          const at = p + m;
          hits.push(line.length <= MAX_LINE_CHARS ? `${rel}:${n}: ${line.trim().slice(0, 200)}` : `${rel}:${n}: ${at > 60 ? '…' : ''}${line.slice(Math.max(0, at - 60), at + 140).trim()}…`);
          if (hits.length >= MAX_SEARCH_HITS) return false;
        }
        group = [];
        chars = 0;
        return !due() || tick();
      };
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (let p = 0; p === 0 || (line.length > MAX_LINE_CHARS && p < line.length); p += MAX_LINE_CHARS - 200) {
          const text = line.length > MAX_LINE_CHARS ? line.slice(p, p + MAX_LINE_CHARS) : line;
          group.push({ n: no + i + 1, line, p, text });
          chars += text.length;
          if ((group.length >= 256 || chars > 32768) && !(await flush())) return false;
        }
      }
      return !group.length || flush();
    };
    outer: for await (const f of one ? [abs] : walk(abs, skipped)) {
      if (nameRe && !nameRe.test(path.basename(f))) continue;
      const rel = path.relative(rr, f).replace(/\\/g, '/');
      let no = 0;
      try {
        const size = one ? st.size : (await fsp.stat(f)).size;
        if (!one && size > MAX_SEARCH_BYTES) {
          tooBig++;
          continue;
        }
        for await (const lines of lineBatches(f, size)) {
          if (!no) scanned++;
          if (!(await scan(rel, no, lines))) break outer;
          no += lines.length;
        }
      } catch (e) {
        if (one || (signal && signal.aborted)) throw e;
        continue; // 읽지 못한 파일은 넘어간다
      }
      if (scanned >= MAX_SEARCH_FILES) {
        stopped = `파일 ${MAX_SEARCH_FILES}개까지만 찾았습니다. 검색 범위(path · file_pattern)를 좁히세요`;
        break;
      }
      if (due() && !(await tick())) break;
    }
    const notes = [];
    if (tooBig) notes.push(`${fmtSize(MAX_SEARCH_BYTES)} 를 넘는 파일 ${tooBig}개는 건너뛰었습니다. 그 파일을 path 로 짚으면 검색합니다`);
    if (stopped) notes.push(stopped);
    if (!hits.length && skipped.size) notes.push(skipNote(skipped));
    const tail = notes.length ? `\n(${notes.join('. ')}.)` : '';
    if (!hits.length) return `"${a.query}" 와 일치하는 내용이 없습니다 (파일 ${scanned}개 검색).${tail}`;
    return `${hits.length}건${hits.length >= MAX_SEARCH_HITS ? ` (처음 ${MAX_SEARCH_HITS}건)` : ''}:\n` + hits.join('\n') + tail;
  },

  // dry: 되는지만 보고 쓰지 않는다(승인을 묻기 전)
  async write_file(root, a, signal, { dry = false } = {}) {
    if (!a.path) throw new Error('path 가 필요합니다.');
    if (typeof a.content !== 'string') throw new Error('content 는 문자열이어야 합니다.');
    full(a.content, 'content');
    const { abs, rel, root: rr } = await resolveIn(root, a.path);
    if (dry) return canWrite(abs, rr);
    let existed = false;
    let keep = null; // 있던 파일이 보통의 UTF-8 이 아니면 그 인코딩(BOM 포함)을 지킨다
    let content = a.content;
    try {
      const st = await fsp.stat(abs);
      existed = st.isFile();
      if (existed && st.size <= MAX_FILE_BYTES) {
        const doc = textfile.decode(await fsp.readFile(abs));
        if (textfile.writable(doc) && !textfile.plain(doc)) keep = doc;
        // 줄바꿈도 지킨다: 모델은 늘 \n 으로 쓰는데, 그대로 두면 파일 전체가 바뀐 것으로 보이고(git) .bat 은 잘못 돌 수 있다
        const crlf = doc.text.split('\r\n').length - 1;
        if (crlf > 0 && crlf * 2 >= doc.text.split('\n').length - 1) content = content.replace(/\r?\n/g, '\r\n');
      }
    } catch {}
    let data = null;
    let encNote = '';
    if (keep) {
      try {
        data = textfile.encode(content, keep);
        encNote = `, ${textfile.label(keep)} 유지`;
      } catch {
        encNote = `, 원래 ${textfile.label(keep)} 였지만 그 인코딩에 없는 글자가 있어 UTF-8 로 저장`;
      }
    }
    if (!data) data = Buffer.from(content, 'utf8');
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, data);
    return `${rel} ${existed ? '덮어씀' : '새로 만듦'} (${a.content.split('\n').length}줄, ${fmtSize(data.length)}${encNote})`;
  },

  async edit_file(root, a, signal, { dry = false } = {}) {
    if (!a.path) throw new Error('path 가 필요합니다.');
    if (typeof a.old_text !== 'string' || !a.old_text) throw new Error('old_text 가 필요합니다.');
    if (typeof a.new_text !== 'string') throw new Error('new_text 는 문자열이어야 합니다.');
    full(a.new_text, 'new_text');
    const { abs, rel, root: rr } = await resolveIn(root, a.path);
    const doc = await readDoc(abs);
    // 정확히 읽지 못한 파일을 다시 쓰면 읽지 못한 글자가 모두 깨진 채로 저장된다
    if (!textfile.writable(doc)) throw new Error('이 파일은 인코딩을 알 수 없어(UTF-8 · UTF-16 · CP949 가 아님) 고치면 글자가 깨집니다. 고치지 않았습니다.');
    const raw = doc.text;
    // 파일이 CRLF 면 모델이 준 LF 텍스트를 CRLF 로 맞춰서 찾는다. 다만 줄바꿈이 섞인 파일에서 LF 로 된 부분을 준 것이면 그대로 찾는다
    const crlf = raw.includes('\r\n') && !(/(^|[^\r])\n/.test(a.old_text) && raw.includes(a.old_text));
    const fix = (s) => (crlf ? s.replace(/\r?\n/g, '\r\n') : s);
    const oldT = fix(a.old_text);
    const newT = fix(a.new_text);
    const count = raw.split(oldT).length - 1;
    if (count === 0) throw new Error('old_text 를 파일에서 찾지 못했습니다. read_file 로 정확한 내용을 다시 확인하세요.');
    if (count > 1 && !a.replace_all) throw new Error(`old_text 가 ${count}군데 있습니다. 더 길게 지정하거나 replace_all=true 를 쓰세요.`);
    const next = a.replace_all ? raw.split(oldT).join(newT) : raw.replace(oldT, () => newT);
    let data;
    try {
      data = textfile.encode(next, doc); // 원래 인코딩 · BOM 그대로
    } catch (e) {
      if (e && e.code === 'EENCODE') throw new Error(`이 파일은 ${textfile.label(doc)} 인코딩인데, 넣으려는 글자 "${e.char}" 는 그 인코딩으로 쓸 수 없습니다. 고치지 않았습니다.`);
      throw e;
    }
    if (dry) return canWrite(abs, rr);
    await fsp.writeFile(abs, data);
    return `${rel} 수정함 (${a.replace_all ? count : 1}군데${textfile.plain(doc) ? '' : `, ${textfile.label(doc)} 유지`})`;
  },

  run_command(root, a, signal) {
    const command = String(a.command || '').trim();
    if (!command) return Promise.reject(new Error('command 가 필요합니다.'));
    const timeoutSec = Math.min(300, Math.max(1, parseInt(a.timeout_sec, 10) || 60));
    return new Promise((resolve) => {
      // 한글 출력이 깨지지 않도록 콘솔 인코딩을 UTF-8 로 맞춘 뒤 실행.
      // 작업 폴더로 한 번 더 옮긴다: 이름에 [ ] 가 든 폴더에서는 PowerShell 이 시작 폴더를 찾지 못하고 자기 폴더(System32)에서 시작한다
      const script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; Set-Location -LiteralPath ([Environment]::CurrentDirectory); " + command;
      // 전체 경로로 부른다: 이름만 주면 작업 폴더에 있는 powershell.exe 가 먼저 실행된다(sysbin.js)
      const child = spawn(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        cwd: root,
        env: { ...process.env, PYTHONIOENCODING: process.env.PYTHONIOENCODING || 'utf-8' }, // Python 은 파이프에 ANSI(한국어 Windows 는 CP949)로 써서 한글이 깨진다
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      // 출력은 앞부분과 끝부분을 따로 모은다(긴 빌드·시험 기록에서 결과 요약은 맨 끝에 나온다)
      const HEAD = Math.floor(MAX_CMD_CHARS * 0.4);
      const TAIL = MAX_CMD_CHARS - HEAD;
      let head = '';
      let tail = '';
      let total = 0;
      let done = false;
      let reason = '';
      let exitCode = null;
      let grace = null;
      const onData = (s) => {
        total += s.length;
        if (head.length < HEAD) {
          const take = HEAD - head.length;
          head += s.slice(0, take);
          s = s.slice(take);
        }
        if (!s) return;
        tail += s;
        if (tail.length > TAIL * 2) tail = tail.slice(-TAIL);
      };
      for (const pipe of [child.stdout, child.stderr]) {
        pipe.setEncoding('utf8'); // 조각 경계에서 한글이 반으로 잘리지 않게
        pipe.on('data', onData);
      }
      const finish = (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(grace);
        if (signal) signal.removeEventListener('abort', onAbort);
        child.stdout.destroy();
        child.stderr.destroy();
        tail = tail.slice(-TAIL);
        const cut = total - head.length - tail.length;
        const text = (cut > 0 ? `${head}\n… (${cut}자 생략) …\n${tail}` : head + tail).replace(/\r\n/g, '\n').trimEnd();
        const status = reason ? reason : `종료 코드 ${code}`;
        resolve({ text: `[${status}]\n${text || '(출력 없음)'}`, ok: !reason && code === 0 });
      };
      // 'close' 는 출력 통로를 쥔 프로세스가 모두 끝나야 온다. 명령이 뒤에 다른 프로세스를 남겨 두면(Start-Process 등)
      // PowerShell 이 끝난 뒤에도 오지 않아서, 예전에는 이 도구가 영영 돌아오지 않았다(대화는 "생성 중" 으로 멈추고
      // 붙잡아 둔 모델도 풀리지 않았다). 그래서 PowerShell 이 끝나면 남은 출력을 잠깐만 기다리고 마친다.
      const later = (code) => {
        clearTimeout(grace);
        grace = setTimeout(() => finish(code), 1500);
      };
      const kill = (why) => {
        if (done || reason) return;
        reason = why;
        // 자식 프로세스까지 함께 종료. 끝났다는 신호가 오지 않아도 잠깐 뒤에는 마친다.
        execFile(TASKKILL, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => later(exitCode));
      };
      const timer = setTimeout(() => kill(`시간 초과(${timeoutSec}초)로 중지됨`), timeoutSec * 1000);
      const onAbort = () => kill('사용자가 중지함');
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      child.on('error', (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(grace);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve({ text: `[실행 실패] ${e.message}`, ok: false });
      });
      child.on('exit', (code) => {
        exitCode = code;
        later(code);
      });
      child.on('close', (code) => finish(code == null ? exitCode : code));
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

// 해 봐야 안 되는 쓰기인가(고칠 글을 찾지 못함, 폴더 밖 등) → 그 까닭, 되면 ''. 승인을 묻기 전에 본다
async function doomed(name, args, root) {
  if (name !== 'write_file' && name !== 'edit_file') return '';
  try {
    await impl[name](root, args || {}, null, { dry: true });
    return '';
  } catch (e) {
    return '오류: ' + (e && e.code === 'ENOENT' ? '파일이나 폴더가 없습니다: ' + (args?.path || '') : String((e && e.message) || e));
  }
}

// 승인 창에 보여 줄 미리보기 (실행 전)
async function preview(name, args, root) {
  const a = args || {};
  try {
    if (name === 'run_command') {
      // 빈 줄을 잔뜩 넣어 뒷부분을 승인 창 아래로 밀어내지 못하게 줄이고, 몇 줄인지도 알린다
      const detail = String(a.command || '').replace(/(?:[ \t]*\r?\n){4,}/g, (m) => `\n\n… (빈 줄 ${m.split('\n').length - 2}개)\n\n`);
      const lines = detail.split('\n').length;
      return { title: 'PowerShell 명령 실행', note: lines > 8 ? `${lines}줄 — 끝까지 확인하세요` : '', detail, lang: 'powershell' };
    }
    if (name === 'web_fetch') return { title: '웹 페이지 열기', note: '검색 결과나 내 메시지에 없던 주소', detail: String(a.url || '') };
    if (name === 'write_file') {
      const { abs, rel } = await resolveIn(root, a.path);
      // 있는 파일인지는 파일 자체로 판단한다. 예전에는 "글로 읽히면 있는 파일" 로 쳐서, 그림 · 엑셀 · DB · 2MB 넘는 파일을
      // 덮어쓰는데도 승인 창에는 "새 파일 만들기" 라고 나왔다.
      let existed = false;
      let old = '';
      try {
        const st = await fsp.stat(abs);
        if (st.isDirectory()) throw new Error(`${rel} 은(는) 폴더입니다. 파일 경로를 주어야 합니다.`);
        existed = true;
        try {
          old = `기존 ${(await readText(abs)).split('\n').length}줄`;
        } catch {
          old = `기존 파일 ${fmtSize(st.size)}(글로 된 파일이 아니거나 너무 큼) — 내용이 모두 바뀝니다`;
        }
      } catch (e) {
        if (!e || e.code !== 'ENOENT') throw e;
      }
      const content = String(a.content ?? '');
      return {
        title: existed ? `파일 덮어쓰기: ${rel}` : `새 파일 만들기: ${rel}`,
        note: existed ? `${old} → ${content.split('\n').length}줄` : `${content.split('\n').length}줄`,
        detail: content.length > 6000 ? content.slice(0, 6000) + `\n… (이하 생략, 전체 ${content.length}자)` : content,
      };
    }
    if (name === 'edit_file') {
      const { rel } = await resolveIn(root, a.path);
      const cut = (v) => {
        const s = String(v ?? '');
        return s.length > 3000 ? s.slice(0, 3000) + `\n… (이하 생략, 전체 ${s.length}자)` : s;
      };
      return { title: `파일 수정: ${rel}`, note: a.replace_all ? '일치하는 모든 곳' : '', before: cut(a.old_text), after: cut(a.new_text) };
    }
  } catch (e) {
    return { title: name, error: String(e.message || e) };
  }
  return { title: name, detail: JSON.stringify(a, null, 2) };
}

// 다른 프로그램(git, 편집기)이 저절로 실행하는 설정이 든 폴더인가
const RUNS_LATER = /(^|\/)\.(git|husky|vscode|idea)(\/|$|:)/i;
const runsLater = (root, p) => resolveIn(root, p).then((r) => RUNS_LATER.test(r.place) || RUNS_LATER.test(r.rel), () => false);

module.exports = { KIND, schema, names, execute, preview, runsLater, doomed, omitted };

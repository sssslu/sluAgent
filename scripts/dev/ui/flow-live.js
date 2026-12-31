// 화면 확인(쓰는 중인 답): 끝부분만 다시 그리는 liveMarkdown 이 글 전체를 한 번에 그린 것과 똑같은지.
//   bash scripts/dev/launch-ui.sh <포트> fake <이름표>
//   node scripts/dev/cdp.js <포트> evalfile scripts/dev/ui/flow-live.js
// 글을 1~40자씩 이어 붙이며 그릴 때마다 견준다. 모델도 엔진도 쓰지 않는다.
(async () => {
  const { renderMarkdown, liveMarkdown } = await import(new URL('js/util.js', location.href).href);
  const out = {};
  const ok = (name, v, more) => (out[name] = v ? true : 'NG ' + (more === undefined ? '' : JSON.stringify(more)));
  // 늘 같은 순서로 나오는 난수(실패하면 다시 해 볼 수 있게)
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed % n);

  const DOCS = {
    '문단 · 제목 · 굵게': '# 제목\n\n첫 문단입니다. **굵게** 와 `코드`.\n둘째 줄.\n\n제목 둘\n===\n\n끝 문단 [링크](https://example.com).\n\n---\n\n마지막',
    '목록(느슨한 목록 · 안의 코드)': '먼저:\n\n- 하나\n- 둘\n\n- 셋(느슨해진다)\n\n  이어지는 문단\n\n  ```js\n  const a = 1;\n  ```\n\n1. 번호\n2. 번호 둘\n\n10. 열\n\n끝.',
    '표 · 인용': '앞\n\n| 가 | 나 |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\n> 인용 하나\n이어지는 줄\n\n> 인용 둘\n>\n> - 목록\n\n뒤',
    '코드(닫히지 않은 것 · 물결 · 들여쓰기)': '설명\n\n```python\ndef f():\n\n    return "```"\n\n# 주석\n```\n\n~~~\n물결\n~~~\n\n    들여 쓴 코드\n\n    또\n\n글\n\n```\n닫히지 않음\n\n더',
    'HTML 이 뒤를 감싼다': '앞 문단\n\n<div align="center">\n\n## 가운데\n\n글\n\n</div>\n\n<details>\n<summary>펼치기</summary>\n\n안\n\n</details>\n\n뒤 문단\n\n끝',
    '꺾쇠와 <script>': 'List<String> 을 씁니다.\n\n<script>\nalert(1)\n</script>\n\n<style>b{}</style> 뒤\n\n끝 <package> 끝',
    '줄바꿈이 \\r\\n 인 글': '하나\r\n\r\n둘\r\n\r\n- 셋\r\n- 넷\r\n\r\n끝',
    '빈 줄 없이 붙은 # · *** · ```': '추천 문구입니다\n#여행 #맛집 어때요\n\n첫 줄\n***중요***: 둘째 줄\n\n명령은\n```npm i``` 입니다\n\n> 인용\n#태그 도 인용\n\n| 가 | 나 |\n|---|---|\n| 1 | 2 |\n#표 | 의 줄\n\n문장\n- 목록\n#목록 뒤\n\n끝\n---x',
    '빈 줄이 많은 글': '\n\n\n하나\n\n\n\n\n둘\n \n\t\n셋\n\n\n',
    '할 일 · 취소선 · 이모지': '- [x] 했다\n- [ ] 안 했다\n\n~~지움~~ 😀😀\n\n가나다라 👨‍👩‍👧 끝\n\n마침',
  };
  // 위의 조각들을 섞은 긴 글
  DOCS['섞은 긴 글'] = Array.from({ length: 24 }, (_, i) => Object.values(DOCS)[(i * 5) % 4]).join('\n\n');

  for (const [name, text] of Object.entries(DOCS)) {
    let bad = null;
    for (let round = 0; round < 6 && !bad; round++) {
      const box = document.createElement('div');
      box.className = 'md';
      const live = liveMarkdown(box);
      let n = 0;
      while (n < text.length && !bad) {
        n = Math.min(text.length, n + 1 + rnd(round < 3 ? 6 : 40));
        live.draw(text.slice(0, n));
        const want = renderMarkdown(text.slice(0, n)).innerHTML;
        // 요소 사이의 빈 글(줄바꿈)만 다른 것은 보이는 것이 같다
        const flat = (html) => html.replace(/>\s+</g, '><').trim();
        if (flat(box.innerHTML) !== flat(want)) bad = { n, got: box.innerHTML.slice(-160), want: want.slice(-160) };
      }
    }
    ok(name, !bad, bad);
  }

  // 다 쓰인 앞부분은 다시 만들지 않는다: 요소가 그대로 남아 있고, 다시 그릴 끝부분은 짧다
  const box = document.createElement('div');
  const live = liveMarkdown(box);
  const long = Array.from({ length: 200 }, (_, i) => `## ${i}\n\n문단 ${i} 입니다.\n\n\`\`\`js\nlet a = ${i};\n\`\`\``).join('\n\n');
  let first = null;
  let most = 0;
  for (let n = 0; n < long.length; n += 25) {
    live.draw(long.slice(0, n));
    if (n > 200 && !first) first = box.firstChild;
    if (n > 200) most = Math.max(most, live.left());
  }
  ok('앞의 요소는 처음 것 그대로다', first === box.firstChild);
  ok('다시 그리는 끝부분은 짧다(글이 길어져도)', most < 200, most);
  // 제목 줄에 빈 줄 없이 목록이 붙은 답(흔한 모양)도
  live.reset();
  const lists = Array.from({ length: 100 }, (_, i) => `**${i}. 제목**\n- 하나 ${i}\n- 둘 ${i}`).join('\n\n');
  most = 0;
  for (let n = 0; n < lists.length; n += 25) {
    live.draw(lists.slice(0, n));
    most = Math.max(most, live.left());
  }
  ok('제목에 바로 붙은 목록이 이어지는 글에서도 짧다', most < 200, most);
  live.reset();
  live.draw(long.slice(0, 400));

  live.reset();
  live.draw('새로 시작');
  ok('처음부터 다시(본문이 사실은 생각이었을 때)', box.textContent.trim() === '새로 시작', box.innerHTML);

  // 코드 단추: 앞의 코드를 복사하는 단추가 쓰는 중에도 같은 요소로 남는다
  live.reset();
  live.draw('```js\nconst a = 1;\n```\n\n다음 문단');
  const copy = box.querySelector('.code-copy');
  live.draw('```js\nconst a = 1;\n```\n\n다음 문단이 더 이어진다.\n\n또 하나');
  ok('쓰는 중에도 앞 코드의 [복사]는 같은 단추다', !!copy && copy.isConnected === false && box.querySelector('.code-copy') === copy);

  const bad = Object.entries(out).filter(([, v]) => v !== true);
  return JSON.stringify({ pass: `${Object.keys(out).length - bad.length}/${Object.keys(out).length}`, bad: Object.fromEntries(bad) }, null, 1);
})();

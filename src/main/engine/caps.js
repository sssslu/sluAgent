// 대화 템플릿(Jinja)으로 모델의 기능을 판별한다. 추천 목록(recommend.js)과 내장 엔진이 같이 쓴다.
//   tools          : 템플릿이 도구 목록(tools 변수)을 프롬프트에 넣는다
//   thinking       : 생각(추론)을 내보낸다
//   thinkingToggle : 생각을 켜고 끌 수 있다(enable_thinking). DeepSeek R1 처럼 항상 생각하는 모델은 false
function fromTemplate(template) {
  const t = String(template || '');
  // tool_calls(지난 호출을 다시 그리는 부분)만 있고 tools 를 쓰지 않는 템플릿은 도구를 알려 줄 방법이 없다.
  // DeepSeek R1 이 그렇다 — 엔진(llama-server)도 이런 템플릿은 "도구 미지원"으로 보고 tools 를 버린다(2026-12-03 확인).
  const tools = /\btools\b/.test(t);
  const thinking = /<\/?think>|reasoning_content|enable_thinking/.test(t);
  const thinkingToggle = /enable_thinking/.test(t);
  const capabilities = ['completion'];
  if (tools) capabilities.push('tools');
  if (thinking) capabilities.push('thinking');
  return { capabilities, tools, thinking, thinkingToggle };
}

module.exports = { fromTemplate };

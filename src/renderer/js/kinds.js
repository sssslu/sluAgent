// 앱이 다루는 종류: 대화(글) · 이미지 · 영상 · 소리. 홈 위쪽의 전환 단추와, 종류마다 쓰는 엔진 · 문구를 한곳에 둔다.
import { h, icon } from './util.js';
import { navigate } from './app.js';

export const KINDS = [
  { id: 'chat', label: '대화', icon: 'chat', engine: null },
  { id: 'image', label: '이미지', icon: 'image', engine: 'sd', make: '이미지 만들기', unit: '장', engineWhat: '이미지 · 영상을 만드는 엔진' },
  { id: 'video', label: '영상', icon: 'video', engine: 'sd', make: '영상 만들기', unit: '개', engineWhat: '이미지 · 영상을 만드는 엔진' },
  { id: 'audio', label: '소리', icon: 'wave', engine: 'audio', make: '사용하기', unit: '개', engineWhat: '소리를 다루는 엔진' },
];

// 소리 모델이 하는 일(목록 · 소리 화면이 같이 쓴다)
export const AUDIO_TASKS = Object.fromEntries(window.MediaFacets.TASKS.audio); // shared/mediafacets.js

export const kindOf = (id) => KINDS.find((k) => k.id === id) || null;
export const engineOf = (id) => {
  const k = kindOf(id);
  return k ? k.engine : null;
};

// 엔진 파일을 받는 단계
export const ENGINE_PHASE = { download: '내려받는 중', offline: '연결이 끊겨 기다리는 중', verify: '받은 파일 확인 중', extract: '압축 푸는 중', check: '실행 확인 중 — 백신이 새 파일을 검사하면 몇 분 걸리기도 합니다', waiting: '받아 두었습니다. 지금 하는 답이 끝나면 바꿉니다' };

// 엔진 이름(상태 표시용)
export const ENGINE_NAME = { sd: 'stable-diffusion.cpp', audio: 'audio.cpp' };

// 홈 위쪽의 종류 전환
export function kindTabs(current) {
  return h(
    'div',
    { class: 'seg kind-tabs', role: 'tablist', 'aria-label': '무엇을 할지 고르기' },
    KINDS.map((k) =>
      h(
        'button',
        {
          class: 'seg-btn' + (k.id === current ? ' on' : ''),
          role: 'tab',
          'aria-selected': k.id === current ? 'true' : 'false',
          'data-kind': k.id,
          onClick: () => {
            if (k.id !== current) navigate('home', { kind: k.id });
          },
        },
        icon(k.icon, 14),
        k.label
      )
    )
  );
}

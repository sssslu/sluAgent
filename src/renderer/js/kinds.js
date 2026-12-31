// 앱이 다루는 종류: 대화(글) · 이미지 · 영상 · 소리. 홈 위쪽의 전환 단추와, 종류마다 쓰는 엔진 · 문구를 한곳에 둔다.
//   label: 문장 속에서 부르는 말, tab: 위쪽 단추, badge: 모델 이름 옆에 붙는 종류
import { h, icon } from './util.js';
import { store, navigate } from './app.js';

export const KINDS = [
  { id: 'chat', label: '대화', tab: 'LLM · 대화', badge: 'LLM', icon: 'chat', engine: null },
  { id: 'image', label: '이미지', tab: '이미지 생성', badge: '이미지 생성', icon: 'image', engine: 'sd', make: '이미지 만들기', unit: '장', engineWhat: '이미지 · 영상을 만드는 엔진' },
  { id: 'video', label: '영상', tab: '영상 생성', badge: '영상 생성', icon: 'video', engine: 'sd', make: '영상 만들기', unit: '개', engineWhat: '이미지 · 영상을 만드는 엔진' },
  { id: 'audio', label: '소리', tab: '소리', badge: '소리', icon: 'wave', engine: 'audio', make: '사용하기', unit: '개', engineWhat: '소리를 다루는 엔진' },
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
        k.tab
      )
    )
  );
}

// 모델 이름 옆의 종류 배지. "사진을 볼 줄 아는 LLM"을 그림 그리는 모델로 아는 일이 있어, 어디서나 같은 말과 색으로 붙인다
const WHAT = {
  chat: '글로 대화하는 모델입니다. 그림을 그리지는 못합니다.',
  image: '글을 적으면 그림을 그려 주는 모델입니다. 대화는 하지 못합니다.',
  video: '글이나 그림으로 영상을 만드는 모델입니다. 대화는 하지 못합니다.',
  audio: '목소리 · 음악 · 효과음처럼 소리를 다루는 모델입니다. 대화는 하지 못합니다.',
};
export const kindBadge = (id) => h('span', { class: 'kind-badge k-' + id, title: WHAT[id] }, icon(kindOf(id).icon, 12), kindOf(id).badge);

// 소리 모델이 하는 일마다: [부르는 말, 한 줄 설명, 그림] — 목록의 묶음과 소리 화면의 제목이 같이 쓴다
export const AUDIO_ABOUT = {
  tts: ['글 읽어 주기', '글을 적으면 정해진 목소리로 읽어 줍니다.', 'wave'],
  clone: ['목소리 복제', '짧은 녹음을 들려주면 그 목소리로 글을 읽습니다.', 'mic'],
  design: ['목소리 설계', '"차분한 중년 남성"처럼 적은 목소리를 만들어 읽습니다.', 'wand'],
  vc: ['목소리 바꾸기', '말한 내용은 그대로 두고 다른 사람의 목소리로 바꿉니다.', 'swap'],
  asr: ['받아쓰기', '말소리를 글로 받아 적습니다.', 'edit'],
  music: ['음악 만들기', '분위기를 적으면 노래나 연주곡을 만듭니다.', 'play'],
  sfx: ['효과음 만들기', '"자갈길을 걷는 발소리"처럼 적은 소리를 만듭니다.', 'bolt'],
  sep: ['소리 나누기', '노래에서 보컬 · 드럼 · 베이스를 따로 떼어 냅니다.', 'compare'],
};

// 목록 위의 한 줄: 여기 있는 것이 무엇을 하는 모델인지
export function kindIntro(id) {
  const go = (to) => h('button', { class: 'link', type: 'button', 'data-go': to, onClick: () => navigate('home', { kind: to }) }, kindOf(to).tab);
  const text = {
    chat: ['글로 대화하는 모델입니다. 그림을 그리지는 못합니다 — 그림은 ', go('image'), '에서 그립니다.'],
    image: '글을 적으면 그림을 그려 주는 모델입니다.',
    video: '글이나 그림으로 영상을 만드는 모델입니다.',
    audio: '하려는 일을 찾아 그 아래의 모델을 설치하세요. 서로 하는 일이 달라 순위는 없습니다.',
  };
  return h('div', { class: 'kind-intro' }, text[id]);
}

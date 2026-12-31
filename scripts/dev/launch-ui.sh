#!/bin/bash
# 화면 시험용으로 앱을 띄운다(실제 앱 데이터 · 실제 프로필과 섞이지 않는다).
#   bash scripts/dev/launch-ui.sh <cdp 포트> <fake|real> <이름표>
#   데이터는 $LOCALAPPDATA/sluAgent-dev/ui/home-<이름표>, 프로필은 profile-<이름표>. 이름표를 바꾸면 빈 상태에서 시작한다.
#     UI_HOME=<폴더> 를 주면 데이터는 거기 것을 쓴다(받아 둔 진짜 모델로 시험할 때)
#   fake: 이미지 · 영상 · 소리 엔진을 모두 가짜(node 스크립트)로, 마이크도 가짜 장치로.
#   real: 진짜 CPU 엔진(가짜 릴리스 서버 11994 에서 받는다 — media-mock.js --sd-zip).
# 창을 띄우지 않는다(--hidden): 화면은 메모리 안에서만 그려지고 CDP 로 보고 누른다. PC 를 쓰는 사람을 방해하지 않게.
#   눈으로 보면서 하려면 SHOW=1 bash scripts/dev/launch-ui.sh … (그때도 다른 창의 포커스는 빼앗지 않는다)
#   묶은 앱으로 보려면 APP_EXE=<win-unpacked 의 sluAgent.exe> (npx electron-builder --win dir -c.directories.output=<임시 폴더>)
#   저장 · 폴더 고르기 창 대신: SLUAGENT_TEST_SAVE=<저장할 폴더>, SLUAGENT_TEST_FOLDER=<고를 폴더>
# 시험 창이 다른 창에 가려져도 타이머가 느려지지 않게 띄운다(느려지면 흐름 시험이 진행 표시를 놓치고 몇 배 오래 걸린다).
# 소리는 끈 채로 띄운다(--mute-audio): 소리가 든 영상 · 음성 시험이 사용자의 스피커로 나가지 않게.
# 먼저 가짜 서버를 띄워 둔다: node scripts/dev/media-mock.js --slow 30
# 끝낼 때: node scripts/dev/cdp.js <포트> eval "window.close()"  (이름으로 프로세스를 끝내지 않는다)
cd "$(dirname "$0")/../.." || exit 1
DEV="$LOCALAPPDATA/sluAgent-dev"
TAG="${3:-a}"
mkdir -p "$DEV/ui"
NODEW=$(cygpath -w "$(which node)")
FAKE=$(cygpath -w "$(pwd)/scripts/dev/fake-sd.js")
FAKEA=$(cygpath -w "$(pwd)/scripts/dev/fake-audio.js")
export SLUAGENT_HOME="$(cygpath -w "${UI_HOME:-$DEV/ui/home-$TAG}")"
PROFW="$(cygpath -w "$DEV/ui/profile-$TAG")"
export SLUAGENT_HF_BASE="${SLUAGENT_HF_BASE:-http://127.0.0.1:11995}"
# 앱 업데이트 시험(SLUAGENT_UPDATE_API 를 줬을 때): 설치 프로그램을 실제로 띄우지 않는다
export SLUAGENT_UPDATE_DRYRUN="${SLUAGENT_UPDATE_DRYRUN:-1}"
# 순위를 진짜 Hugging Face 에서 새로 받지 않는다(시험을 여러 번 돌리면 이 PC 의 요청이 막힌다). 받아 보려면 SLUAGENT_NO_RECS= 로
export SLUAGENT_NO_RECS="${SLUAGENT_NO_RECS-1}"
export OLLAMA_CONTEXT_LENGTH= OLLAMA_KV_CACHE_TYPE=
export OLLAMA_MODELS="$SLUAGENT_HOME\\none"
# 대화 시험(FAKE_CHAT=1): 대화 엔진도 가짜(fake-engine.js)로. 받은 요청은 fake-chat-<이름표>.log 에 적힌다
if [ -n "$FAKE_CHAT" ]; then
  export SLUAGENT_ENGINE_EXE="$NODEW"
  export SLUAGENT_ENGINE_PREARGS="$(node -e "console.log(JSON.stringify([process.argv[1]]))" "$(cygpath -w "$(pwd)/scripts/dev/fake-engine.js")")"
  export FAKE_CHAT_LOG="$(cygpath -w "$DEV/ui/fake-chat-$TAG.log")"
fi
if [ "$2" = "real" ]; then
  export SLUAGENT_ENGINE_VARIANT=cpu SLUAGENT_MEDIA_BASE=http://127.0.0.1:11994
else
  export SLUAGENT_MEDIA_EXE_SD="$NODEW"
  export SLUAGENT_MEDIA_PREARGS_SD="$(node -e "console.log(JSON.stringify([process.argv[1]]))" "$FAKE")"
  export FAKE_SD_STEP_MS="${FAKE_SD_STEP_MS:-250}"
  export FAKE_SD_VIDEO="$(cygpath -w "$(pwd)/scripts/dev/fixtures/tiny-vp8.webm")"
  export SLUAGENT_MEDIA_EXE_AUDIO="$NODEW"
  export SLUAGENT_MEDIA_PREARGS_AUDIO="$(node -e "console.log(JSON.stringify([process.argv[1]]))" "$FAKEA")"
  export FAKE_AUDIO_MS="${FAKE_AUDIO_MS:-1500}"
  export FAKE_AUDIO_LOG="$(cygpath -w "$DEV/ui/fake-audio-$TAG.log")"
fi
( ${APP_EXE:-node_modules/electron/dist/electron.exe .} --remote-debugging-port=$1 --user-data-dir="$PROFW" $([ -n "$SHOW" ] && echo --no-focus || echo --hidden) --disable-gpu --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-background-timer-throttling --disable-features=CalculateNativeWinOcclusion --mute-audio --use-fake-device-for-media-stream --use-fake-ui-for-media-stream > "$DEV/ui/app-$TAG.log" 2>&1 & )

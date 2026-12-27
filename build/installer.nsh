; 설치 프로그램에 덧붙이는 것들(electron-builder 의 NSIS 틀에 끼워 넣는다). 새 설치 프로그램과 새 제거 프로그램에 함께 들어간다.
;
; 업데이트할 때 설치 프로그램은 PC 에 이미 있는 "옛" 제거 프로그램을 돌린다. 그것은 바꿀 수 없으므로, 그것이 실패하지 않게 여기서 준비한다.
;   - 앱이 끝나기를 제대로 기다린다. 틀은 프로세스가 하나만 남으면 "꺼졌다"고 잘못 알고(PowerShell 5.1 의 .Count),
;     파일을 못 옮겨 "sluAgent cannot be closed" · "Failed to uninstall old application files" 라는 영어 창을 띄운 뒤 앱을 끈 채로 끝났다.
;   - 옛 파일을 모두 옮길 수 있을 때까지(백신 검사 등) 기다린다. 끝내 안 되면 옛 버전을 그대로 두고 다시 켜 준다.
;     까닭은 앱이 읽어서 알린다(updates\installer.ini — src/main/updater.js).
;   - 풀 자리가 있는지 옛 버전을 지우기 전에 보고, 다 설치한 뒤 빠진 파일이 없는지 본다.
;   - 설치하는 동안 지워진 바로 가기를 되살린다.
; 경고 하나도 빌드 오류가 된다(-WX). customCheckAppRunning 을 정의하면 틀의 GetProcessInfo · _CHECK_APP_RUNNING 은 쓸 수 없다.

!include "LogicLib.nsh"
!include "WinMessages.nsh"
!define SLU_EXE "${PRODUCT_FILENAME}.exe" ; 틀의 APP_EXECUTABLE_FILENAME 은 이 자리에서 아직 정해지지 않았다

; ---- 문구: 틀(messages.yml)에 한국어가 없어 영어로 뜨던 것을 덮어쓴다. 6030 은 "같은 문구를 두 번 정했다"는 경고다
; 설치 창의 글은 한 줄(306픽셀)만 보인다. 한글로 25자를 넘기지 않는다
!macro customHeader
  !pragma warning push
  !pragma warning disable 6030
  LangString installing ${LANG_KOREAN} "설치 중입니다. 끝나면 앱이 켜집니다..."
  LangString appRunning ${LANG_KOREAN} "${PRODUCT_NAME} 이(가) 켜져 있습니다.$\r$\n[확인]을 누르면 앱을 닫고 계속합니다. 만들거나 받던 것은 멈춥니다."
  LangString appCannotBeClosed ${LANG_KOREAN} "다른 프로그램(백신 검사 등)이 ${PRODUCT_NAME} 폴더의 파일을 쓰고 있어 바꾸지 못하고 있습니다.$\r$\n앱이 켜져 있으면 닫고, 조금 기다렸다가 [다시 시도]를 눌러 주세요."
  LangString uninstallFailed ${LANG_KOREAN} "이전 버전의 파일을 바꾸지 못해 설치를 멈췄습니다. 쓰던 버전은 그대로 있습니다.$\r$\nPC 를 다시 시작한 뒤 앱을 켜거나 설치 파일을 다시 실행해 주세요."
  LangString decompressionFailed ${LANG_KOREAN} "새 버전의 파일을 다 풀지 못했습니다. 디스크에 남은 공간이 모자라거나 백신이 파일을 막았을 수 있습니다.$\r$\n공간을 비우거나 백신의 차단 기록을 확인한 뒤 [다시 시도]를 눌러 주세요."
  !pragma warning pop
!macroend

; ---- 이 폴더의 앱이 아직 살아 있는가: 실행 중인 exe 는 쓰기로 열리지 않는다(오류 32). ${_OUT} == 32 이면 살아 있다.
; PowerShell · WMI 를 쓰지 않아 곧바로 알 수 있고, 하나만 남아도, 이름에 작은따옴표가 있어도, 관리자 권한으로 켰어도 안다
!macro sluExeBusy _OUT
  StrCpy $R8 "$INSTDIR\${SLU_EXE}"
  System::Call 'kernel32::CreateFileW(w R8, i 0x40000000, i 7, p 0, i 3, i 0, p 0) p.r1 ?e'
  Pop ${_OUT}
  ${If} $1 != -1
    System::Call 'kernel32::CloseHandle(p r1)'
    StrCpy ${_OUT} 0
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER
  Var sluHeld ; 다른 프로그램이 잡고 있는 파일(앱 폴더 안의 이름). 없으면 빈칸
  Var sluUpdating ; 1 이면 앱이 띄운 업데이트다(이 아래의 함수들은 틀의 ${isUpdated} 를 쓸 수 없는 자리에 있다)
  Var sluHadDesktop
  Var sluHadMenu

  ; 폴더 안의 파일을 모두 옮길 수 있는지 본다(폴더를 스택에 넣고 부른다). 잡힌 것을 하나 찾으면 $sluHeld 에 적고 그만둔다
  Function sluFindHeld
    Exch $0
    Push $1
    Push $2
    Push $3
    FindFirst $1 $2 "$0\*.*"
    ${DoWhile} $2 != ""
      ${If} $sluHeld != ""
        ${ExitDo}
      ${EndIf}
      ${If} $2 != "."
      ${AndIf} $2 != ".."
        ${If} ${FileExists} "$0\$2\*.*"
          Push "$0\$2"
          Call sluFindHeld
        ${Else}
          ; 지우기 권한(DELETE)으로 열리면 이름을 바꿀 수 있는 파일이다. 남이 여는 것은 모두 허락한다(7)
          System::Call 'kernel32::CreateFile(t "$0\$2", i 0x10000, i 7, p 0, i 3, i 0, p 0) p.r3'
          ${If} $3 = -1
            StrLen $3 "$INSTDIR\"
            StrCpy $sluHeld "$0\$2" "" $3
          ${Else}
            System::Call 'kernel32::CloseHandle(p r3)'
          ${EndIf}
        ${EndIf}
      ${EndIf}
      FindNext $1 $2
    ${Loop}
    FindClose $1
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; 설치 창의 글을 바꾼다(글을 스택에 넣고 부른다)
  Function sluSay
    Exch $1
    ${IfNot} ${Silent} ; 창 없이 도는 설치(/S)에서는 $hwndparent 가 비어 있어, 남의 대화 상자를 찾아 거기에 쓸 수 있다
      Push $0
      FindWindow $0 "#32770" "" $hwndparent
      FindWindow $0 "#32770" "" $hwndparent $0
      GetDlgItem $0 $0 1000
      SendMessage $0 ${WM_SETTEXT} 0 "STR:$1"
      Pop $0
    ${EndIf}
    Pop $1
  FunctionEnd

  ; 어디까지 갔는지 앱이 읽을 수 있게 적어 둔다(앱 폴더 안의 이름과 숫자만 적으므로 글자가 깨질 일이 없다)
  Function sluNote
    Push $0
    ReadEnvStr $0 "SLUAGENT_UPDATE_DIR"
    ${If} $0 == ""
      StrCpy $0 "$LOCALAPPDATA\sluAgent\updates"
    ${EndIf}
    ${If} ${FileExists} "$0\*.*"
      WriteINIStr "$0\installer.ini" "last" "version" "${VERSION}"
      WriteINIStr "$0\installer.ini" "last" "held" "$sluHeld"
      WriteINIStr "$0\installer.ini" "last" "code" "$R0"
    ${EndIf}
    Pop $0
  FunctionEnd

  ; 바꾸지 못했다: 옛 버전은 그대로 있다. 업데이트하던 것이면 앱을 다시 켜 준다
  Function sluGiveUp
    Call sluNote
    ${If} $sluUpdating == "1"
    ${AndIf} ${FileExists} "$INSTDIR\${SLU_EXE}"
      HideWindow
      Exec '"$INSTDIR\${SLU_EXE}"'
    ${EndIf}
    SetErrorLevel 2
    Quit
  FunctionEnd
!endif

!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    ${If} ${isUpdated}
      StrCpy $sluUpdating "1"
      Push "새 버전으로 바꾸는 중입니다. 끝나면 다시 켜집니다."
      Call sluSay
    ${EndIf}
  !endif

  ; 1. 앱 끝내기
  !insertmacro sluExeBusy $R0
  ${If} $R0 == 32
    ${IfNot} ${isUpdated}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION|MB_TOPMOST|MB_SETFOREGROUND "$(appRunning)" /SD IDOK IDOK sluAskClose
      Quit
      sluAskClose:
      ; 먼저 창을 닫으라고 한다: 바로 끝내면 올려 둔 모델(엔진 프로세스)이 메모리에 남는다
      nsExec::Exec /TIMEOUT=10000 '"$SYSDIR\taskkill.exe" /IM "${SLU_EXE}"'
      Pop $R0
    ${EndIf}
    ; 창이 사라진 뒤에도 앱의 본체는 5~10초 더 남는다. 스스로 끝나게 두고, 15초가 지나면 끝낸다
    StrCpy $R2 30
    !ifdef BUILD_UNINSTALLER
      ${If} ${isUpdated}
        StrCpy $R2 4 ; 설치 프로그램이 이미 기다렸다. 여기서 켜져 있으면 사용자가 그사이 다시 켠 것이다
      ${EndIf}
    !endif
    ${For} $R1 1 $R2
      Sleep 500
      !insertmacro sluExeBusy $R0
      ${If} $R0 != 32
        Goto sluClosed
      ${EndIf}
    ${Next}
    !ifdef BUILD_UNINSTALLER
      sluKill: ; 설치 프로그램에서는 쓰지 않는다(안 쓰는 이름표도 빌드 오류가 된다)
    !endif
    ${For} $R1 1 60 ; 끝낸 프로세스도 바로 사라지지 않는다(바쁜 PC 에서 5초 넘게 걸리는 것을 보았다)
      ${nsProcess::KillProcess} "${SLU_EXE}" $R0
      Sleep 500
      !insertmacro sluExeBusy $R0
      ${If} $R0 != 32
        Goto sluClosed
      ${EndIf}
    ${Next}
    ; 아직 남아 있어도 업데이트 · 설치는 여기서 묻지 않는다: 바쁜 PC 에서는 끝난 프로세스가 사라지는 데 20초가 넘기도 하는데(그때는 끝내기도 안 듣는다),
    ; 실행 중인 exe 는 옮길 수 있으므로 막는 것은 "잡고 있는 파일"뿐이다. 그것은 아래(2)와 customRemoveFiles 가 보고 기다린다
    !ifdef BUILD_UNINSTALLER
      ${IfNot} ${isUpdated} ; 손으로 하는 제거: 돌고 있는 exe 는 지울 수 없다
        ${nsProcess::FindProcess} "${SLU_EXE}" $R0
        ${If} $R0 != 603 ; 603: 그런 프로세스가 없다(exe 를 백신이 보는 중일 뿐이다)
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION|MB_TOPMOST|MB_SETFOREGROUND "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY sluKill
          SetErrorLevel 2
          Quit
        ${EndIf}
      ${EndIf}
    !endif
    sluClosed:
  ${EndIf}

  !ifndef BUILD_UNINSTALLER
    ; 2. 옛 파일을 모두 옮길 수 있을 때까지 기다린다. 2분이 지나도 안 풀리면 물어본다
    ${If} ${FileExists} "$INSTDIR\${SLU_EXE}"
      StrCpy $R1 0
      ${Do}
        StrCpy $sluHeld ""
        Push "$INSTDIR"
        Call sluFindHeld
        ${If} $sluHeld == ""
          ${ExitDo}
        ${EndIf}
        !insertmacro sluExeBusy $R0
        ${If} $R0 == 32 ; 그사이 사용자가 앱을 다시 켰다
          ${nsProcess::KillProcess} "${SLU_EXE}" $R0
        ${EndIf}
        IntOp $R1 $R1 + 1
        ${If} $R1 = 4
          Push "백신 등이 앱 파일을 검사하고 있어 기다립니다..."
          Call sluSay
        ${EndIf}
        ${If} $R1 >= 120
          StrCpy $R1 0
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION|MB_TOPMOST|MB_SETFOREGROUND "$(appCannotBeClosed)$\r$\n$\r$\n$sluHeld" /SD IDCANCEL IDRETRY +3
          StrCpy $R0 1
          Call sluGiveUp
        ${EndIf}
        Sleep 1000
      ${Loop}
      ; 기다린다고 적어 둔 글을 되돌린다(그대로 두면 설치가 끝날 때까지 백신을 기다린다고 나온다)
      ${If} $sluUpdating == "1"
        Push "새 버전으로 바꾸는 중입니다. 끝나면 다시 켜집니다."
      ${Else}
        Push "$(installing)"
      ${EndIf}
      Call sluSay
    ${EndIf}

    ; 3. 풀 자리가 있는지 옛 버전을 지우기 "전에" 본다. 푸는 도구(Nsis7z)는 디스크가 꽉 차도 아무 말 없이 끝나, 모자란 파일이 그대로 설치된다.
    ;    필요한 양 = 압축 파일 + 푼 것 + 옮긴 것 + 설치 파일 사본 - 지워질 옛 버전 = 푼 크기의 약 1.65배
    IntOp $R1 ${APP_64_UNPACKED_SIZE} / 600
    sluCheckSpace:
    StrCpy $R8 "$TEMP"
    System::Call 'kernel32::GetDiskFreeSpaceExW(w R8, *l.r2, p 0, p 0) i.r3'
    ${If} $3 != 0
      System::Int64Op $2 / 1048576
      Pop $2
      ${If} $2 < $R1
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION|MB_TOPMOST|MB_SETFOREGROUND "디스크에 남은 공간이 모자라 설치하지 못하고 있습니다. 아직 아무것도 바꾸지 않았습니다.$\r$\n공간을 비운 뒤 [다시 시도]를 눌러 주세요.$\r$\n$\r$\n$TEMP: 남은 공간 $2MB, 필요한 공간 $R1MB" /SD IDCANCEL IDRETRY sluCheckSpace
        StrCpy $R0 3
        Call sluGiveUp
      ${EndIf}
    ${EndIf}

    ; 4. 설치하는 몇 초~몇십 초 동안에는 바로 가기가 가리키는 파일이 없다. 그때 누르면 Windows 가 "바로 가기를 삭제하시겠습니까?"라고 묻는다.
    ;    업데이트는 바로 가기를 새로 만들지 않으므로, 지금 있던 것이 끝에 없어졌으면 되살린다(사용자가 전에 지운 것은 되살리지 않는다)
    ${If} ${FileExists} "$newDesktopLink"
      StrCpy $sluHadDesktop 1
    ${EndIf}
    ${If} ${FileExists} "$newStartMenuLink"
      StrCpy $sluHadMenu 1
    ${EndIf}
  !endif
!macroend

; 옛 버전을 치운 결과($R0: 제거 프로그램이 돌려준 값. 띄우지도 못했으면 0 그대로다 — 틀과 같이 그 위에 덮어 설치한다)
!macro customUnInstallCheck
  ${If} $R0 != 0
    ${If} $sluUpdating != "1"
      MessageBox MB_OK|MB_ICONEXCLAMATION|MB_TOPMOST|MB_SETFOREGROUND "$(uninstallFailed) ($R0)" /SD IDOK
    ${EndIf}
    Call sluGiveUp
  ${EndIf}
  ClearErrors
!macroend

!macro customInstall
  ; 설치 파일이 %LOCALAPPDATA%\sluagent-updater 에 남기는 자기 사본(120MB)을 지운다. electron-updater 가 쓰는 것인데 이 앱은 쓰지 않고, 제거 프로그램도 지우지 않는다
  !ifdef APP_INSTALLER_STORE_FILE
    Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  !endif
  Delete "$LOCALAPPDATA\sluagent-updater\installer.exe"
  RMDir "$LOCALAPPDATA\sluagent-updater"

  ; 빠지거나 잘린 파일이 없는지 크기로 본다(디스크가 꽉 찼거나 백신이 새 exe 를 치운 경우). 백신이 새 파일을 검사하느라 잡고 있으면 크기를 읽지 못하므로 15초까지 다시 본다
  sluVerify:
  ${For} $R1 1 15
    ${GetSize} "$INSTDIR" "/S=0K" $R0 $1 $2
    SetDetailsPrint none
    ${If} $R0 >= ${APP_64_UNPACKED_SIZE}
      Goto sluVerified
    ${EndIf}
    Sleep 1000
  ${Next}
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION|MB_TOPMOST|MB_SETFOREGROUND "$(decompressionFailed)$\r$\n$\r$\n$INSTDIR ($R0 / ${APP_64_UNPACKED_SIZE} KB)" /SD IDCANCEL IDRETRY sluExtractAgain
  ${If} ${FileExists} "$INSTDIR\${SLU_EXE}"
    Goto sluVerified ; 앱 파일은 있다: 빠진 것이 없어도 되는 파일(백신이 지운 dll 하나 등)일 수 있으니 켜 본다
  ${EndIf}
  SetErrorLevel 2
  Quit
  sluExtractAgain:
  SetOutPath "$INSTDIR"
  Nsis7z::Extract "$PLUGINSDIR\app-$packageArch.7z"
  Goto sluVerify
  sluVerified:

  ${If} $sluHadMenu == 1
  ${AndIfNot} ${FileExists} "$newStartMenuLink"
    CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  ${EndIf}
  ${If} $sluHadDesktop == 1
  ${AndIfNot} ${FileExists} "$newDesktopLink"
    CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
  ${EndIf}
!macroend

; (제거 프로그램) 파일 치우기. 틀과 같은 일이다: 업데이트면 임시 폴더로 옮기고, 하나라도 잡혀 있으면 모두 되돌려 놓는다.
; 다만 한 번에 그만두지 않고 1초 간격으로 열 번까지 해 본다
!macro customRemoveFiles
  ${If} ${isUpdated}
    CreateDirectory "$PLUGINSDIR\old-install"
    StrCpy $R5 0
    sluMoveAway:
    Push ""
    Call un.atomicRMDir
    Pop $R0
    ${If} $R0 != 0
      Push ""
      Call un.restoreFiles
      Pop $R0
      IntOp $R5 $R5 + 1
      ${If} $R5 < 10
        !insertmacro sluExeBusy $R0
        ${If} $R0 == 32 ; 그사이 사용자가 앱을 다시 켰다
          ${nsProcess::KillProcess} "${SLU_EXE}" $R0
        ${EndIf}
        Sleep 1000
        Goto sluMoveAway
      ${EndIf}
      Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
    ${EndIf}
  ${EndIf}
  SetOutPath $TEMP
  RMDir /r $INSTDIR
!macroend

!macro customUnInstall
  Delete "$LOCALAPPDATA\sluagent-updater\installer.exe"
  RMDir "$LOCALAPPDATA\sluagent-updater"
!macroend

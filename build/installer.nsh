; The installer keeps a copy of itself (about 120 MB) in %LOCALAPPDATA%\sluagent-updater
; for electron-updater. This app does not use electron-updater, and the uninstaller never
; removes that copy, so delete it right after installing (and on uninstall, for older installs).

!macro customInstall
  !ifdef APP_INSTALLER_STORE_FILE
    Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
  !endif
  Delete "$LOCALAPPDATA\sluagent-updater\installer.exe"
  RMDir "$LOCALAPPDATA\sluagent-updater"
!macroend

!macro customUnInstall
  Delete "$LOCALAPPDATA\sluagent-updater\installer.exe"
  RMDir "$LOCALAPPDATA\sluagent-updater"
!macroend

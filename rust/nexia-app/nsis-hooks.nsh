; ย้ายจาก Nexia Launcher ตัวเก่า (Electron) — ถอนตัวเก่าออกเงียบ ๆ หลังติดตั้งตัวใหม่
; ไฟล์ของผู้เล่น (%APPDATA%\.nexia, บัญชี, ตั้งค่า) ไม่ถูกลบ
!include LogicLib.nsh
!include FileFunc.nsh

!macro NSIS_HOOK_POSTINSTALL
  StrCpy $0 "$LOCALAPPDATA\Programs\nexia-launcher\Uninstall Nexia Launcher.exe"
  IfFileExists $0 0 nexia_no_old
    ; _?= = รันตัวถอนในที่เดิม (ไม่ก๊อปไป temp) เพื่อให้ ExecWait รอจนเสร็จจริง
    ExecWait '"$0" /S /KEEP_APP_DATA --updated _?=$LOCALAPPDATA\Programs\nexia-launcher'
    Sleep 500
    RMDir /r "$LOCALAPPDATA\Programs\nexia-launcher"
    ; ตัวถอนของเก่าอาจลบทางลัดชื่อเดียวกัน → สร้างใหม่ให้ชี้ตัวใหม่
    SetShellVarContext current
    CreateShortCut "$DESKTOP\Nexia Launcher.lnk" "$INSTDIR\Nexia Launcher.exe"
    CreateShortCut "$SMPROGRAMS\Nexia Launcher.lnk" "$INSTDIR\Nexia Launcher.exe"
  nexia_no_old:
  ; อัปเดตจากตัว Electron (electron-updater ส่ง --force-run) / ตัว Rust → เปิดแอปใหม่ให้เอง
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "--force-run" $2
  ${IfNot} ${Errors}
    Exec '"$INSTDIR\Nexia Launcher.exe"'
  ${EndIf}
!macroend

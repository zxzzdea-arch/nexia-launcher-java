; ย้ายจาก Nexia Launcher ตัวเก่า (Electron) — ถอนตัวเก่าออกเงียบ ๆ หลังติดตั้งตัวใหม่
; ไฟล์ของผู้เล่น (%APPDATA%\.nexia, บัญชี, ตั้งค่า) ไม่ถูกลบ
; ตัว Electron อาจอยู่ที่ Programs\nexia-launcher หรือ Programs\Nexia Launcher (ตัวใหม่อยู่ที่ $LOCALAPPDATA\Nexia Launcher ไม่ชนกัน)
!include LogicLib.nsh
!include FileFunc.nsh

!macro NEXIA_REMOVE_OLD DIR
  ; มีตัวถอนของเก่า → รันให้เสร็จก่อน (_?= = รันในที่เดิม ExecWait จะรอจนจบจริง) แล้วลบโฟลเดอร์ทิ้ง
  IfFileExists "${DIR}\Uninstall Nexia Launcher.exe" 0 +5
    ExecWait '"${DIR}\Uninstall Nexia Launcher.exe" /S /KEEP_APP_DATA --updated _?=${DIR}'
    Sleep 300
    RMDir /r "${DIR}"
    StrCpy $3 "1"
  ; ไม่มีตัวถอนแต่ยังมีตัวแอปเก่าค้าง → ลบโฟลเดอร์
  IfFileExists "${DIR}\Nexia Launcher.exe" 0 +3
    RMDir /r "${DIR}"
    StrCpy $3 "1"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  StrCpy $3 "0"
  !insertmacro NEXIA_REMOVE_OLD "$LOCALAPPDATA\Programs\nexia-launcher"
  !insertmacro NEXIA_REMOVE_OLD "$LOCALAPPDATA\Programs\Nexia Launcher"
  ${If} $3 == "1"
    ; ตัวถอนของเก่าอาจลบทางลัดชื่อเดียวกัน → สร้างใหม่ให้ชี้ตัวใหม่
    SetShellVarContext current
    CreateShortCut "$DESKTOP\Nexia Launcher.lnk" "$INSTDIR\Nexia Launcher.exe"
    CreateShortCut "$SMPROGRAMS\Nexia Launcher.lnk" "$INSTDIR\Nexia Launcher.exe"
  ${EndIf}
  ; อัปเดตจากตัว Electron (electron-updater ส่ง --force-run) / ตัว Rust → เปิดแอปใหม่ให้เอง
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} $1 "--force-run" $2
  ${IfNot} ${Errors}
    Exec '"$INSTDIR\Nexia Launcher.exe"'
  ${EndIf}
!macroend

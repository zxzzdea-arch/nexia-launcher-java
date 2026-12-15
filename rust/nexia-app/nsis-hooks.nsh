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

; ลบรายการ "Nexia Launcher 2.0.1" (ตัว Electron) ออกจาก Settings → Apps
; ตัวถอนของ Electron ที่รันด้วย --updated จะไม่ลบรายการของตัวเอง → ลบเฉพาะรายการที่ตัวถอนชี้ไปที่โฟลเดอร์ Electron เก่า
!macro NEXIA_DROP_OLD_ENTRY
  StrCpy $4 0
  nexia_reg_loop:
    ClearErrors
    EnumRegKey $5 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall" $4
    IfErrors nexia_reg_done
    StrCmp $5 "" nexia_reg_done
    ReadRegStr $6 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$5" "UninstallString"
    StrCpy $9 $6 1
    StrCmp $9 '"' 0 +2
      StrCpy $6 $6 "" 1
    StrCpy $7 "$LOCALAPPDATA\Programs\nexia-launcher\"
    StrLen $8 $7
    StrCpy $9 $6 $8
    StrCmp $9 $7 nexia_reg_del
    StrCpy $7 "$LOCALAPPDATA\Programs\Nexia Launcher\"
    StrLen $8 $7
    StrCpy $9 $6 $8
    StrCmp $9 $7 nexia_reg_del
    IntOp $4 $4 + 1
    Goto nexia_reg_loop
  nexia_reg_del:
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\$5"
    Goto nexia_reg_loop
  nexia_reg_done:
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; เก็บค่า register เดิมของตัวติดตั้งไว้ (ใช้ $0-$9 ชั่วคราว)
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  StrCpy $3 "0"
  !insertmacro NEXIA_REMOVE_OLD "$LOCALAPPDATA\Programs\nexia-launcher"
  !insertmacro NEXIA_REMOVE_OLD "$LOCALAPPDATA\Programs\Nexia Launcher"
  !insertmacro NEXIA_DROP_OLD_ENTRY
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
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

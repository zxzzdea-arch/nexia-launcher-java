; ย้ายจาก Nexia Launcher ตัวเก่า (Electron) — ถอนตัวเก่าออกเงียบ ๆ หลังติดตั้งตัวใหม่
; ไฟล์ของผู้เล่น (%APPDATA%\.nexia, บัญชี, ตั้งค่า) ไม่ถูกลบ
!macro NSIS_HOOK_POSTINSTALL
  StrCpy $0 "$LOCALAPPDATA\Programs\nexia-launcher\Uninstall Nexia Launcher.exe"
  IfFileExists $0 0 +3
    ExecWait '"$0" /S /KEEP_APP_DATA --updated'
    RMDir /r "$LOCALAPPDATA\Programs\nexia-launcher"
!macroend

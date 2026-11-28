# Nexia Launcher

Minecraft Java launcher ของ Novalabs Studio — instance จากแอดมิน, whitelist ด้วยชื่อ Microsoft, อัปเดตมอดอัตโนมัติ, Discord status

- **ดาวน์โหลด:** หน้า [Releases](https://github.com/zxzzdea-arch/nexia-launcher-java/releases/latest) → `Nexia-Launcher-Setup-x.x.x.exe`
- **หน้าแอดมิน:** https://zxzzdea-arch.github.io/nexia-launcher-java/
- **API:** https://nexia-launcher-api.zxzzdea.workers.dev

## ออกเวอร์ชันใหม่
1. แก้ `"version"` ใน `package.json` (เช่น 1.0.1)
2. แท็บ **Actions → Build Nexia Launcher → Run workflow**
3. ได้ .exe ใน Releases — launcher ที่ลงไว้แล้วจะอัปเดตตัวเอง

`backend/` = โค้ด Cloudflare Worker (ใช้งานอยู่แล้ว ไม่ต้อง deploy จากที่นี่)

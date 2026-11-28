// แก้ลิงก์นี้เป็นลิงก์ Worker ของคุณก่อน build
module.exports = {
  API_URL: 'https://nexia-launcher-api.zxzzdea.workers.dev',
  // โฟลเดอร์ที่ launcher "คุม" — ไฟล์ที่ไม่มีใน manifest จะถูกลบ (กันผู้เล่นใส่มอดเอง)
  MANAGED_DIRS: ['mods'],
  PARALLEL_DOWNLOADS: 4,
  // Discord Rich Presence: ใส่ Application ID จาก https://discord.com/developers/applications (เว้นว่าง = ปิด)
  DISCORD_CLIENT_ID: '1576193089763156208',
  // รูปโลโก้บน Discord (ใช้ลิงก์รูปจาก GitHub Pages ไม่ต้องอัปโหลด Art Asset)
  DISCORD_LOGO_URL: 'https://zxzzdea-arch.github.io/nexia-launcher-java/discord.png',
};

// เข้าสู่ระบบ Microsoft ในตัว Nexia (ไม่ต้องใช้ Minecraft Launcher ตัวจริง)
// เก็บเฉพาะ refresh token แบบเข้ารหัสด้วย Windows (safeStorage/DPAPI) — ไม่เคยเห็นหรือเก็บรหัสผ่าน
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const { Auth } = require('msmc');

const dir = () => app.getPath('userData');
const tokFile = () => path.join(dir(), 'ms-auth.bin');
const accFile = () => path.join(dir(), 'account.json');

let cached = null; // { name, uuid, mc (msmc Minecraft), exp }

function readAccount() {
  try { const a = JSON.parse(fs.readFileSync(accFile(), 'utf8')); return a && a.name && a.uuid ? a : null; } catch { return null; }
}
function saveToken(t) {
  try {
    if (!safeStorage.isEncryptionAvailable()) return;
    fs.writeFileSync(tokFile() + '.tmp', safeStorage.encryptString(t));
    fs.renameSync(tokFile() + '.tmp', tokFile());
  } catch {}
}
function loadToken() {
  try { return safeStorage.decryptString(fs.readFileSync(tokFile())); } catch { return null; }
}

function thai(e) {
  const m = String(e?.message || e || '');
  if (/gui\.closed/.test(m)) return 'ปิดหน้าต่างเข้าสู่ระบบก่อนเสร็จ';
  if (/xsts|child|underage|2148916238/i.test(m)) return 'บัญชีนี้เป็นบัญชีเด็ก ต้องให้ผู้ปกครองเพิ่มเข้า Family ก่อน';
  if (/2148916233|no.*xbox/i.test(m)) return 'บัญชีนี้ยังไม่มีโปรไฟล์ Xbox — เข้า xbox.com สร้างโปรไฟล์ก่อน';
  if (/fetch|ENOTFOUND|ECONN|network/i.test(m)) return 'เชื่อมต่อ Microsoft ไม่ได้ เช็กอินเทอร์เน็ต';
  return m || 'เข้าสู่ระบบไม่สำเร็จ';
}

async function finish(xbox) {
  const mc = await xbox.getMinecraft();
  if (!mc.profile || !mc.profile.id) {
    throw new Error('บัญชีนี้ยังไม่มี Minecraft: Java Edition (หรือยังไม่ได้ตั้งชื่อในเกม)');
  }
  const uuid = String(mc.profile.id).replace(/-/g, '').toLowerCase();
  const acc = { name: mc.profile.name, uuid };
  fs.writeFileSync(accFile(), JSON.stringify(acc));
  saveToken(xbox.save());
  cached = { ...acc, mc, exp: Date.now() + 20 * 3600 * 1000 };
  return acc;
}

// เปิดหน้าต่าง Microsoft ให้ล็อกอิน
async function login(parent) {
  const auth = new Auth('select_account');
  let xbox;
  try {
    xbox = await auth.launch('electron', {
      width: 500, height: 680, resizable: false, title: 'เข้าสู่ระบบ Microsoft', parent, modal: !!parent,
      backgroundColor: '#ffffff', autoHideMenuBar: true,
    });
  } catch (e) { throw new Error(thai(e)); }
  try { return await finish(xbox); } catch (e) { throw new Error(thai(e)); }
}

// ขอ token ใหม่ก่อนเปิดเกม (ไม่ต้องล็อกอินซ้ำ)
async function session() {
  if (cached && cached.exp > Date.now() && cached.mc.validate()) return cached;
  const t = loadToken();
  if (!t) throw new Error('LOGIN_REQUIRED');
  try {
    const xbox = await new Auth('select_account').refresh(t);
    await finish(xbox);
    return cached;
  } catch (e) {
    const m = thai(e);
    if (/อินเทอร์เน็ต/.test(m)) throw new Error(m);
    throw new Error('LOGIN_REQUIRED');
  }
}

function logout() {
  cached = null;
  for (const f of [tokFile(), accFile()]) { try { fs.rmSync(f, { force: true }); } catch {} }
}

// Minecraft access token สำหรับยืนยันตัวกับเซิร์ฟเวอร์ Nexia (ไม่ส่งไปที่อื่น)
async function token() {
  try {
    const s = await session();
    return s?.mc?.mcToken || s?.mc?.mclc?.()?.access_token || null;
  } catch { return null; }
}

module.exports = { readAccount, login, session, logout, token };

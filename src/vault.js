// คลังมอดเข้ารหัส — มอดถูกเก็บแบบ AES-256-GCM ชื่อไฟล์สุ่ม ในโฟลเดอร์ซ่อน
// key สุ่มต่อเครื่อง เก็บด้วย Windows DPAPI (safeStorage) → ก๊อปไปเครื่องอื่นเปิดไม่ได้
// ตอนกดเล่นจะถอดรหัสลง mods/ ด้วยชื่อสุ่มใหม่ทุกครั้ง และลบทิ้งเมื่อปิดเกม
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const SYS = path.join(APPDATA, '.nexia', '.sys');
const MAGIC = Buffer.from('NXV2');
const HEAD = MAGIC.length + 12, TAG = 16;

let KEY = null;
function key() {
  if (KEY) return KEY;
  let electron = null;
  try { electron = require('electron'); } catch {}
  const ss = electron?.safeStorage;
  const kf = path.join(electron?.app ? electron.app.getPath('userData') : SYS, 'vault.key');
  try {
    const raw = fs.readFileSync(kf);
    KEY = ss?.isEncryptionAvailable() ? Buffer.from(ss.decryptString(raw), 'base64') : raw;
    if (KEY.length === 32) return KEY;
  } catch {}
  KEY = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(kf), { recursive: true });
  fs.writeFileSync(kf, ss?.isEncryptionAvailable() ? ss.encryptString(KEY.toString('base64')) : KEY);
  return KEY;
}
const mac = (s, n = 40) => crypto.createHmac('sha256', key()).update(s).digest('hex').slice(0, n);

function hide(p) {
  if (process.platform !== 'win32') return;
  try { spawn('attrib', ['+h', '+s', p], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}); } catch {}
}

async function ensureSys() {
  if (!fs.existsSync(SYS)) { await fsp.mkdir(SYS, { recursive: true }); hide(SYS); }
}
const instDir = (id) => path.join(SYS, mac('inst\0' + id, 16));
const vaultFile = (id, rel) => path.join(instDir(id), mac('file\0' + id + '\0' + rel.toLowerCase()) + '.dat');
const tmpFile = (id, rel) => path.join(SYS, 'tmp', mac('tmp\0' + id + '\0' + rel.toLowerCase(), 24));
const encSize = (plain) => plain + HEAD + TAG;

// เข้ารหัสไฟล์ plain → vault (ลบ plain ทิ้งถ้า removeSrc)
async function seal(id, rel, src, removeSrc = true) {
  await ensureSys();
  const dest = vaultFile(id, rel);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const tmp = dest + '.w';
  let first = true;
  const t = new Transform({
    transform(chunk, _e, cb) { const h = first ? Buffer.concat([MAGIC, iv]) : null; first = false; const u = c.update(chunk); cb(null, h ? Buffer.concat([h, u]) : u); },
    flush(cb) { if (first) this.push(Buffer.concat([MAGIC, iv])); this.push(c.final()); this.push(c.getAuthTag()); cb(); },
  });
  await pipeline(fs.createReadStream(src), t, fs.createWriteStream(tmp));
  await fsp.rename(tmp, dest);
  if (removeSrc) await fsp.rm(src, { force: true });
  return dest;
}

// ถอดรหัส vault → dest (ตรวจ tag ถ้าไฟล์ถูกแก้จะ error)
async function open(id, rel, dest) {
  const f = vaultFile(id, rel);
  const st = await fsp.stat(f);
  const fd = await fsp.open(f, 'r');
  const head = Buffer.alloc(HEAD), tag = Buffer.alloc(TAG);
  await fd.read(head, 0, HEAD, 0); await fd.read(tag, 0, TAG, st.size - TAG); await fd.close();
  if (!head.subarray(0, 4).equals(MAGIC)) throw new Error('ไฟล์มอดเสีย');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), head.subarray(4));
  d.setAuthTag(tag);
  if (st.size === HEAD + TAG) { d.final(); await fsp.writeFile(dest, Buffer.alloc(0)); return; }
  await pipeline(fs.createReadStream(f, { start: HEAD, end: st.size - TAG - 1 }), d, fs.createWriteStream(dest));
}

async function has(id, rel, plainSize) {
  try { return (await fsp.stat(vaultFile(id, rel))).size === encSize(plainSize); } catch { return false; }
}
async function remove(id, rel) { await fsp.rm(vaultFile(id, rel), { force: true }); }

// ลบไฟล์มอดที่ถอดรหัสไว้ (เฉพาะไฟล์ชั้นบนของ mods/ — เก็บโฟลเดอร์ cache ของมอดอื่นไว้ เช่น .connector)
async function wipe(gameDir) {
  const dir = path.join(gameDir, 'mods');
  let ents = [];
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  let n = 0;
  for (const e of ents) {
    if (!e.isFile()) continue;
    try { await fsp.rm(path.join(dir, e.name), { force: true }); n++; } catch {}
  }
  return n;
}

// ถอดรหัสมอดที่เปิดใช้งานลง mods/ ด้วยชื่อสุ่ม
async function materialize(id, gameDir, rels, progress) {
  const dir = path.join(gameDir, 'mods');
  await fsp.mkdir(dir, { recursive: true });
  await wipe(gameDir);
  const nonce = crypto.randomBytes(8).toString('hex');
  let i = 0;
  for (const rel of rels) {
    const name = mac('run\0' + nonce + '\0' + rel, 28) + '.jar';
    await open(id, rel, path.join(dir, name));
    progress?.(++i, rels.length);
  }
  hide(path.join(dir, '*.jar'));
}

// อ่าน modId จาก jar (ใช้ตอนเข้ารหัส เก็บไว้ในสถานะ)
function modInfo(file) {
  const out = { ids: [] };
  try {
    const AdmZip = require('adm-zip');
    const z = new AdmZip(file);
    const toml = z.getEntry('META-INF/mods.toml')?.getData().toString('utf8');
    if (toml) {
      let inMods = false;
      for (const line of toml.split(/\r?\n/)) {
        const t = line.trim();
        if (t.startsWith('[')) inMods = /^\[\[\s*mods\s*\]\]/.test(t);
        const m = inMods && t.match(/^modId\s*=\s*["']([^"']+)["']/);
        if (m) out.ids.push(m[1]);
        const dn = inMods && t.match(/^displayName\s*=\s*["']([^"']+)["']/);
        if (dn && !out.name) out.name = dn[1];
      }
    }
    const fab = z.getEntry('fabric.mod.json')?.getData().toString('utf8');
    if (fab) { try { const j = JSON.parse(fab); if (!out.ids.length && j.id) out.ids.push(j.id); if (!out.name) out.name = j.name; } catch {} }
  } catch {}
  return out;
}

module.exports = { seal, open, has, remove, wipe, materialize, modInfo, tmpFile, vaultFile, encSize, ensureSys };

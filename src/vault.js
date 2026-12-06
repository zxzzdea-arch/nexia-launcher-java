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
// รูปแบบไฟล์ key: "D1" + ข้อมูลที่ล็อกด้วย DPAPI หรือ "R1" + key ดิบ (กรณีเครื่องไม่รองรับ)
// ห้ามสร้าง key ใหม่ทับของเดิมเด็ดขาด ถ้าอ่านไม่ได้ → เก็บไฟล์เดิมไว้เป็น .bak ก่อน
function key() {
  if (KEY) return KEY;
  let electron = null;
  try { electron = require('electron'); } catch {}
  const ss = electron?.safeStorage;
  const canEnc = (() => { try { return !!ss?.isEncryptionAvailable(); } catch { return false; } })();
  const kf = path.join(electron?.app ? electron.app.getPath('userData') : SYS, 'vault.key');
  let raw = null;
  try { raw = fs.readFileSync(kf); } catch {}
  if (raw && raw.length) {
    const tag = raw.subarray(0, 2).toString();
    try {
      if (raw.length === 32 && tag !== 'R1' && tag !== 'D1') KEY = raw; // ไฟล์ดิบจาก v1.2.0
      else if (tag === 'R1') KEY = Buffer.from(raw.subarray(2).toString(), 'base64');
      else if (tag === 'D1' && canEnc) KEY = Buffer.from(ss.decryptString(raw.subarray(2)), 'base64');
      else if (canEnc) KEY = Buffer.from(ss.decryptString(raw), 'base64'); // ไฟล์จาก v1.2.0
    } catch { KEY = null; }
    if (KEY && KEY.length === 32) return KEY;
    try { fs.copyFileSync(kf, kf + '.bak-' + Date.now()); } catch {}
  }
  KEY = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(kf), { recursive: true });
  const b64 = KEY.toString('base64');
  const data = canEnc ? Buffer.concat([Buffer.from('D1'), ss.encryptString(b64)]) : Buffer.from('R1' + b64);
  fs.writeFileSync(kf + '.tmp', data); fs.renameSync(kf + '.tmp', kf);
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

// ---- ไฟล์ระหว่างโหลด: เข้ารหัสแบบ AES-CTR (เลื่อนตำแหน่งได้ → โหลดต่อจากที่ค้างได้) ไม่มี jar จริงบนดิสก์ ----
const ctrTmp = (id, rel) => path.join(SYS, 'tmp', mac('ctr\0' + id + '\0' + rel.toLowerCase(), 24) + '.bin');
const ctrIv = (id, rel) => crypto.createHash('sha256').update('ctriv\0' + id + '\0' + rel.toLowerCase()).digest().subarray(0, 16);
function ctrAt(id, rel, offset = 0) {
  const base = BigInt('0x' + ctrIv(id, rel).toString('hex'));
  const ctr = (base + BigInt(Math.floor(offset / 16))) & ((1n << 128n) - 1n);
  const c = crypto.createCipheriv('aes-256-ctr', key(), Buffer.from(ctr.toString(16).padStart(32, '0'), 'hex'));
  if (offset % 16) c.update(Buffer.alloc(offset % 16));
  return c;
}
async function ctrSha1(id, rel, file) {
  const h = crypto.createHash('sha1');
  await pipeline(fs.createReadStream(file), ctrAt(id, rel, 0), new Transform({ transform(c, _e, cb) { h.update(c); cb(); } }));
  return h.digest('hex');
}
// แปลงไฟล์ CTR → ห้องนิรภัย (GCM) ตรง ๆ ในหน่วยความจำ/stream แล้วคืนข้อมูลมอด
async function sealCtr(id, rel, src) {
  await ensureSys();
  const st = await fsp.stat(src);
  const dest = vaultFile(id, rel);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const keep = st.size <= 160 * 1048576, parts = [];
  let first = true;
  const t = new Transform({
    transform(chunk, _e, cb) { if (keep) parts.push(chunk); const h = first ? Buffer.concat([MAGIC, iv]) : null; first = false; const u = c.update(chunk); cb(null, h ? Buffer.concat([h, u]) : u); },
    flush(cb) { if (first) this.push(Buffer.concat([MAGIC, iv])); this.push(c.final()); this.push(c.getAuthTag()); cb(); },
  });
  const tmp = dest + '.w';
  await pipeline(fs.createReadStream(src), ctrAt(id, rel, 0), t, fs.createWriteStream(tmp));
  await fsp.rename(tmp, dest);
  await fsp.rm(src, { force: true });
  return keep ? modInfo(Buffer.concat(parts)) : { ids: [] };
}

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

async function sha1Of(id, rel) {
  const f = vaultFile(id, rel);
  const st = await fsp.stat(f);
  const fd = await fsp.open(f, 'r');
  const head = Buffer.alloc(HEAD), tag = Buffer.alloc(TAG);
  await fd.read(head, 0, HEAD, 0); await fd.read(tag, 0, TAG, st.size - TAG); await fd.close();
  const d = crypto.createDecipheriv('aes-256-gcm', key(), head.subarray(4)); d.setAuthTag(tag);
  const h = crypto.createHash('sha1');
  if (st.size > HEAD + TAG) await pipeline(fs.createReadStream(f, { start: HEAD, end: st.size - TAG - 1 }), d, new Transform({ transform(c, _e, cb) { h.update(c); cb(); } }));
  else d.final();
  return h.digest('hex');
}
async function has(id, rel, plainSize) {
  try { return (await fsp.stat(vaultFile(id, rel))).size === encSize(plainSize); } catch { return false; }
}
async function remove(id, rel) { await fsp.rm(vaultFile(id, rel), { force: true }); }
async function removeAll(id) { await fsp.rm(instDir(id), { recursive: true, force: true }); }

// ลบไฟล์มอดที่ถอดรหัสไว้ (เฉพาะไฟล์ชั้นบนของ mods/ — เก็บโฟลเดอร์ cache ของมอดอื่นไว้ เช่น .connector)
async function wipe(gameDir) {
  // instance Custom: มอดเป็นไฟล์ของผู้เล่นเอง ห้ามลบเด็ดขาด
  try { await fsp.access(path.join(gameDir, 'nexia-custom.json')); return 0; } catch {}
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
// error ที่มาจากโปรแกรมกันไวรัส (บล็อก/ลบไฟล์ตอนเขียน) — ไม่ใช่ไฟล์เสีย ห้ามลบของในห้องนิรภัย
const isAvErr = (e) => /EPERM|EACCES|EBUSY|UNKNOWN|ENOENT/.test(e?.code || '') || /virus|unwanted|operation not permitted/i.test(e?.message || '');
const isCorrupt = (e) => /authenticate|ไฟล์มอดเสีย|bad decrypt/i.test(e?.message || '');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ถอดรหัสมอดที่เปิดใช้งานลง mods/ ด้วยชื่อสุ่ม
// คืน array ไฟล์เสีย + .blocked = ไฟล์ที่โปรแกรมกันไวรัสบล็อก/ลบทิ้ง (ของในห้องนิรภัยยังอยู่)
async function materialize(id, gameDir, rels, progress) {
  const dir = path.join(gameDir, 'mods');
  await fsp.mkdir(dir, { recursive: true });
  await wipe(gameDir);
  const nonce = crypto.randomBytes(8).toString('hex');
  const bad = [], blocked = [], outs = [];
  let i = 0;
  for (const rel of rels) {
    const out = path.join(dir, mac('run\0' + nonce + '\0' + rel, 28) + '.jar');
    let done = false;
    if (!(await fsp.stat(vaultFile(id, rel)).catch(() => null))) { bad.push(rel); progress?.(++i, rels.length); continue; }
    for (let t = 0; t < 3 && !done; t++) {
      try { await open(id, rel, out); done = true; }
      catch (e) {
        await fsp.rm(out, { force: true }).catch(() => {});
        if (isCorrupt(e) || !isAvErr(e)) { bad.push(rel); await remove(id, rel).catch(() => {}); break; }
        if (t === 2) blocked.push(rel); else await wait(400);
      }
    }
    if (done) outs.push([rel, out]);
    progress?.(++i, rels.length);
  }
  // แอนตี้ไวรัสบางตัวลบไฟล์ทิ้งหลังเขียนเสร็จ (เช่น Essential) → เช็กอีกรอบ
  if (outs.length && !bad.length) {
    await wait(1200);
    for (const [rel, out] of outs) { try { await fsp.access(out); } catch { blocked.push(rel); } }
  }
  bad.blocked = blocked;
  return bad;
}

// อ่าน modId จาก jar (ใช้ตอนเข้ารหัส เก็บไว้ในสถานะ)
function modInfo(file) {
  const out = { ids: [] };
  try {
    const AdmZip = require('adm-zip');
    const z = new AdmZip(file);
    const toml = (z.getEntry('META-INF/mods.toml') || z.getEntry('META-INF/neoforge.mods.toml'))?.getData().toString('utf8');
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

module.exports = { ctrTmp, ctrAt, ctrSha1, sealCtr, seal, open, has, sha1Of, removeAll, remove, wipe, materialize, modInfo, tmpFile, vaultFile, encSize, ensureSys };

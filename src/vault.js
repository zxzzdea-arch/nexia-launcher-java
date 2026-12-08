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
// ไฟล์สถานะเข้ารหัส (AES-256-GCM ด้วย key ของเครื่อง) — เปิดอ่านด้วย Notepad ไม่ได้, ก๊อปไปเครื่องอื่นก็ถอดไม่ได้
const JMAGIC = Buffer.from('NXS1');
function sealJson(obj) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([JMAGIC, iv, body, c.getAuthTag()]);
}
function openJson(buf) {
  if (!buf || buf.length < 32 || !buf.subarray(0, 4).equals(JMAGIC)) throw new Error('bad state');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), buf.subarray(4, 16));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return JSON.parse(Buffer.concat([d.update(buf.subarray(16, buf.length - 16)), d.final()]).toString('utf8'));
}
// สุ่มขนาด jar ทุกครั้งที่ถอด: ใส่ "zip comment" ความยาวสุ่มท้ายไฟล์ (มาตรฐาน zip — Java/Forge/Fabric อ่านได้ปกติ)
// → เทียบ size กับอะไรก็จับคู่ไม่ได้ เพราะ size เปลี่ยนทุกรอบ
const SAFE = Buffer.from('abcdefghijklmnoqrstuvwxyzABCDEFGHIJKLMNOQRSTUVWXYZ0123456789'); // ไม่มีตัว P → ไม่เกิดลายเซ็น "PK" ปลอม
// CRC32 (zip ต้องใช้) — เขียนเองกัน Node/Electron บางรุ่นไม่มี zlib.crc32
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const safeBytes = (n) => { const r = crypto.randomBytes(n); for (let i = 0; i < n; i++) r[i] = SAFE[r[i] % SAFE.length]; return r; };
// สุ่มขนาด + ฝังลายน้ำผู้เล่น (wm = token ที่ server เซ็นมา) ลง jar ที่เพิ่งถอด:
//  1) เพิ่มไฟล์ซ่อนใน META-INF/ (ชื่อสุ่ม) ที่มีลายน้ำอยู่ตรงตำแหน่งสุ่ม  2) zip comment ความยาวสุ่ม + ลายน้ำอีกชุด
// แก้แค่ส่วนท้ายไฟล์ (central directory) ไม่แตะข้อมูลมอด → เร็ว ไม่กระทบเกม
async function padZip(file, wm) {
  const fd = await fsp.open(file, 'r+');
  try {
    const { size } = await fd.stat();
    if (size < 22) return;
    const n = Math.min(size, 22 + 65535);
    const buf = Buffer.alloc(n);
    await fd.read(buf, 0, n, size - n);
    let at = -1;
    for (let i = n - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50 && i + 22 + buf.readUInt16LE(i + 20) === n) { at = i; break; }
    if (at < 0 || buf.readUInt16LE(at + 20) !== 0) return; // ไม่ใช่ zip ปกติ หรือมี comment อยู่แล้ว → ไม่แตะ
    const eocdPos = size - n + at;
    const mark = wm && /^NXWM1\.[A-Za-z0-9_-]{40,600}\.$/.test(wm) ? Buffer.from(wm) : null;
    // comment: ความยาวสุ่ม + ลายน้ำแทรกตำแหน่งสุ่ม
    const clen = 2048 + crypto.randomInt(56000);
    const comment = safeBytes(clen);
    if (mark) mark.copy(comment, crypto.randomInt(clen - mark.length));
    const total = buf.readUInt16LE(at + 10), cdSize = buf.readUInt32LE(at + 12), cdOff = buf.readUInt32LE(at + 16);
    const plainZip = total !== 0xffff && cdOff !== 0xffffffff && cdOff + cdSize === eocdPos;
    if (!mark || !plainZip) { // zip64 / แปลก → ใส่แค่ comment
      const l = Buffer.alloc(2); l.writeUInt16LE(clen);
      await fd.write(l, 0, 2, eocdPos + 20); await fd.write(comment, 0, clen, size);
      return;
    }
    const cd = Buffer.alloc(cdSize); await fd.read(cd, 0, cdSize, cdOff);
    const tm = cdSize >= 16 && cd.readUInt32LE(0) === 0x02014b50 ? cd.readUInt32LE(12) : 0x5a210000; // เวลาเดียวกับไฟล์อื่นในมอด (กลมกลืน)
    const name = Buffer.from('META-INF/' + crypto.randomBytes(5).toString('hex') + '.dat');
    const dlen = 512 + crypto.randomInt(3500);
    const data = crypto.randomBytes(dlen); mark.copy(data, crypto.randomInt(dlen - mark.length));
    const crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(10, 4); lh.writeUInt32LE(tm, 10);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(dlen, 18); lh.writeUInt32LE(dlen, 22); lh.writeUInt16LE(name.length, 26);
    const ce = Buffer.alloc(46); ce.writeUInt32LE(0x02014b50, 0); ce.writeUInt16LE(20, 4); ce.writeUInt16LE(10, 6); ce.writeUInt32LE(tm, 12);
    ce.writeUInt32LE(crc, 16); ce.writeUInt32LE(dlen, 20); ce.writeUInt32LE(dlen, 24); ce.writeUInt16LE(name.length, 28); ce.writeUInt32LE(cdOff, 42);
    const newCdOff = cdOff + 30 + name.length + dlen, newCdSize = cdSize + 46 + name.length;
    const eo = Buffer.from(buf.subarray(at, at + 22));
    eo.writeUInt16LE(buf.readUInt16LE(at + 8) + 1, 8); eo.writeUInt16LE(total + 1, 10); eo.writeUInt32LE(newCdSize, 12); eo.writeUInt32LE(newCdOff, 16); eo.writeUInt16LE(clen, 20);
    const tail = Buffer.concat([lh, name, data, cd, ce, name, eo, comment]);
    await fd.write(tail, 0, tail.length, cdOff);
    await fd.truncate(cdOff + tail.length);
  } finally { await fd.close(); }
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
const OURS = /^([0-9a-f]{28}|zz-extra-[0-9a-f]{8,16})\.jar$/; // ชื่อไฟล์ที่ materialize / extras สร้าง
// ซ่อนไฟล์มอดที่ถอดไว้ (Hidden + System) หลังเกมโหลดมอดเสร็จแล้ว — เกมยังเปิดไฟล์ตามชื่อได้ปกติ
// แค่ไม่โผล่ใน File Explorer · ซ่อนเฉพาะไฟล์ของ launcher เอง · ถ้าทำไม่ได้ก็ข้าม ไม่กระทบอะไร
async function hideLoaded(gameDir) {
  if (process.platform !== 'win32') return 0;
  try { await fsp.access(path.join(gameDir, 'nexia-custom.json')); return 0; } catch {}
  const dir = path.join(gameDir, 'mods');
  let names = [];
  try { names = (await fsp.readdir(dir)).filter((n) => OURS.test(n)); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    await new Promise((res) => {
      try {
        const c = spawn('attrib', ['+h', '+s', path.join(dir, name)], { windowsHide: true, stdio: 'ignore' });
        c.on('error', () => res()); c.on('close', (code) => { if (code === 0) n++; res(); });
      } catch { res(); }
    });
  }
  return n;
}
async function wipe(gameDir) {
  // instance Custom: มอดเป็นไฟล์ของผู้เล่นเอง ห้ามลบเด็ดขาด
  try { await fsp.access(path.join(gameDir, 'nexia-custom.json')); return 0; } catch {}
  const dir = path.join(gameDir, 'mods');
  let ents = [];
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return 0; }
  let n = 0;
  for (const e of ents) {
    // ลบเฉพาะไฟล์ที่ launcher ถอดเอง (ชื่อสุ่ม) — ไฟล์อื่นของผู้เล่นไม่แตะเด็ดขาด
    if (!e.isFile() || !OURS.test(e.name)) continue;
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
async function materialize(id, gameDir, rels, progress, wm) {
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
      try { await open(id, rel, out); await padZip(out, wm).catch(() => {}); done = true; }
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
  bad.wrote = outs.map(([, out]) => path.basename(out)); // ชื่อสุ่มของมอดที่เราถอดลง mods/ รอบนี้ (ใช้เป็น allowlist กันมอดเถื่อน)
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

module.exports = { hideLoaded, OURS, sealJson, openJson, padZip, hide, ctrTmp, ctrAt, ctrSha1, sealCtr, seal, open, has, sha1Of, removeAll, remove, wipe, materialize, modInfo, tmpFile, vaultFile, encSize, ensureSys };

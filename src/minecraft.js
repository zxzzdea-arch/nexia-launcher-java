// API ของ Nexia + ซิงก์ไฟล์ instance จาก database (โหลดต่อ/ลองใหม่/เช็ก SHA1)
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { API_URL, MANAGED_DIRS, PARALLEL_DOWNLOADS } = require('./config');

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const NEXIA_DIR = path.join(APPDATA, '.nexia');
const INSTANCES_DIR = path.join(NEXIA_DIR, 'instances');

const instanceDir = (id) => path.join(INSTANCES_DIR, id);

// ---------------- API ----------------
const authHeaders = (acc) => ({ 'X-Nexia-Name': encodeURIComponent(acc?.name || ''), 'X-Nexia-Uuid': acc?.uuid || '' });

async function api(acc, p, tries = 3) {
  for (let i = 1; ; i++) {
    let res;
    try {
      res = await fetch(API_URL.replace(/\/+$/, '') + '/api' + p, { headers: authHeaders(acc), signal: AbortSignal.timeout(20000) });
    } catch (e) {
      if (i >= tries) throw new Error('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ (' + netReason(e) + ')');
      await sleep(1000 * i); continue;
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (res.status >= 500 && i < tries) { await sleep(1000 * i); continue; }
    throw new Error(data.error || `HTTP ${res.status}`);
  }
}

// ---------------- helpers ----------------
function insideDir(base, rel) {
  const full = path.resolve(base, rel);
  const b = path.resolve(base) + path.sep;
  if (!full.startsWith(b)) throw new Error('path อันตราย: ' + rel);
  return full;
}

function sha1File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fallback; }
}
async function writeJson(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
  await fsp.rename(tmp, file);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function netReason(e) {
  const c = e?.cause?.code || e?.code || '';
  if (e?.name === 'TimeoutError' || /timeout|stall/i.test(e?.message || '')) return 'หมดเวลา/เน็ตค้าง';
  if (/ENOTFOUND|EAI_AGAIN/.test(c)) return 'ไม่มีอินเทอร์เน็ต';
  if (/ECONNRESET|EPIPE|UND_ERR_SOCKET|ECONNREFUSED/.test(c) || /terminated|other side closed/i.test(e?.message || '')) return 'การเชื่อมต่อหลุด';
  return e?.message || String(e);
}
class Fatal extends Error {} // error ที่ลองใหม่ไปก็ไม่หาย (เช่น ไม่มีสิทธิ์ / ไม่มีไฟล์)

const STALL_MS = Number(process.env.NEXIA_STALL_MS) || 30000;      // ไม่มีข้อมูลเข้ามา 30 วิ = ถือว่าค้าง
const CONNECT_MS = 20000;    // รอเซิร์ฟเวอร์ตอบไม่เกิน 20 วิ
const RETRIES = 5;

// โหลดไฟล์แบบทนทาน: โหลดต่อจาก .part (Range), ลองใหม่อัตโนมัติ, จับเน็ตค้าง, เช็กขนาด+SHA1
async function download(url, dest, headers = {}, opts = {}) {
  const { onBytes, size, sha1, log = () => {}, label = path.basename(dest), retries = RETRIES } = opts;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const part = dest + '.part';
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    let start = 0;
    try { start = (await fsp.stat(part)).size; } catch {}
    if (size != null && start > size) { await fsp.rm(part, { force: true }); start = 0; }

    const ctrl = new AbortController();
    let timer = setTimeout(() => ctrl.abort(new Error('timeout')), CONNECT_MS);
    const kick = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(new Error('stall')), STALL_MS); };
    try {
      if (size != null && start === size && size > 0) {
        // .part ครบแล้ว (เช่น แอปปิดก่อน rename) → ไปเช็ก hash เลย
      } else {
        const h = { ...headers };
        if (start > 0) h.Range = `bytes=${start}-`;
        const res = await fetch(url, { headers: h, signal: ctrl.signal });
        if (res.status === 416) { await fsp.rm(part, { force: true }); throw new Error('ช่วงไฟล์ไม่ตรง เริ่มใหม่'); }
        if ([401, 403, 404].includes(res.status)) throw new Fatal(`เซิร์ฟเวอร์ปฏิเสธ (${res.status})`);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        if (start > 0 && res.status !== 206) { start = 0; } // เซิร์ฟไม่รองรับโหลดต่อ → เริ่มใหม่
        if (start > 0) log(`โหลดต่อ ${label} จาก ${(start / 1048576).toFixed(1)} MB`);
        let got = start;
        onBytes?.(got);
        kick();
        const body = Readable.fromWeb(res.body);
        body.on('data', (c) => { got += c.length; kick(); onBytes?.(got); });
        await pipeline(body, fs.createWriteStream(part, { flags: start > 0 ? 'a' : 'w' }));
      }
      clearTimeout(timer);

      // ตรวจไฟล์
      const st = await fsp.stat(part);
      if (size != null && st.size !== size) {
        if (st.size > size) await fsp.rm(part, { force: true });
        throw new Error(`ไฟล์ไม่ครบ (${st.size}/${size} bytes)`);
      }
      if (sha1) {
        const real = await sha1File(part);
        if (real !== sha1) { await fsp.rm(part, { force: true }); throw new Error('ไฟล์เสีย (SHA1 ไม่ตรง) โหลดใหม่ทั้งไฟล์'); }
      }
      await renameRetry(part, dest);
      return;
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;
      if (e instanceof Fatal) throw new Error(`${label}: ${e.message}`);
      if (attempt < retries) {
        const wait = Math.min(15000, 1000 * 2 ** (attempt - 1));
        log(`⚠ ${label}: ${netReason(e)} — ลองใหม่ครั้งที่ ${attempt + 1}/${retries} ใน ${wait / 1000} วิ`, 'warn');
        opts.onRetry?.(attempt, netReason(e));
        await sleep(wait);
      }
    }
  }
  throw new Error(`${label}: โหลดไม่สำเร็จหลังลอง ${retries} ครั้ง (${netReason(lastErr)})`);
}

// Windows บางทีล็อกไฟล์ชั่วคราว (antivirus/เกมเปิดอยู่) → ลอง rename ซ้ำ
async function renameRetry(a, b) {
  for (let i = 0; ; i++) {
    try { await fsp.rename(a, b); return; } catch (e) {
      if (i >= 8 || !/EPERM|EBUSY|EACCES/.test(e.code)) {
        if (/EPERM|EBUSY|EACCES/.test(e.code)) throw new Fatal('ไฟล์ถูกใช้งานอยู่ — ปิดเกมก่อนแล้วลองใหม่: ' + path.basename(b));
        throw e;
      }
      await sleep(400 * (i + 1));
    }
  }
}

async function walk(dir, base = dir, out = []) {
  let ents = [];
  try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

// ---------------- สถานะเครื่อง ----------------
async function localState(id) {
  return readJson(path.join(instanceDir(id), '.nexia-state.json'), { version: 0, files: {} });
}

// ---------------- ซิงก์ไฟล์ ----------------
async function syncFiles(acc, inst, files, progress, log = () => {}) {
  const dir = instanceDir(inst.id);
  await fsp.mkdir(dir, { recursive: true });
  const statePath = path.join(dir, '.nexia-state.json');
  const state = await readJson(statePath, { version: 0, files: {} });
  const cache = state.files || {};
  const wanted = new Set(files.map((f) => f.path.toLowerCase()));

  // 1) ลบไฟล์ในโฟลเดอร์ที่คุมแต่ไม่มีใน manifest
  for (const md of MANAGED_DIRS) {
    for (const rel of await walk(path.join(dir, md))) {
      const p = `${md}/${rel}`;
      if (p.endsWith('.part') && wanted.has(p.slice(0, -5).toLowerCase())) continue; // ไฟล์ที่โหลดค้างไว้ เก็บไว้โหลดต่อ
      if (!wanted.has(p.toLowerCase())) {
        await fsp.rm(insideDir(dir, p), { force: true });
        log('ลบไฟล์ที่ไม่ได้อยู่ใน instance: ' + p, 'warn');
        delete cache[p];
      }
    }
  }

  // 2) เช็กว่าไฟล์ไหนต้องโหลด (ใช้ cache ขนาด+เวลา จะได้ไม่ต้อง hash ใหม่ทุกครั้ง)
  progress({ stage: 'check', text: 'กำลังตรวจไฟล์...' });
  const need = [];
  for (const f of files) {
    const full = insideDir(dir, f.path);
    let st = null;
    try { st = await fsp.stat(full); } catch {}
    if (!st || st.size !== f.size) { need.push(f); continue; }
    const c = cache[f.path];
    if (c && c.size === st.size && c.mtime === st.mtimeMs && c.sha1 === f.sha1) continue;
    const h = await sha1File(full);
    if (h === f.sha1) cache[f.path] = { size: st.size, mtime: st.mtimeMs, sha1: h };
    else need.push(f);
  }

  // 3) โหลดไฟล์ที่ขาด/เปลี่ยน — ไฟล์ไหนพังจะลองใหม่เอง, ไฟล์อื่นโหลดต่อไม่หยุด
  log(need.length ? `ต้องโหลด ${need.length} ไฟล์ (${(need.reduce((s2, f) => s2 + f.size, 0) / 1048576).toFixed(1)} MB)` : 'ไฟล์ครบแล้ว ไม่ต้องโหลด');
  const total = need.reduce((s2, f) => s2 + f.size, 0);
  const got = new Map();
  let count = 0, lastEmit = 0, saving = Promise.resolve();
  const failed = [];
  const emit = (text, force) => {
    const now = Date.now(); if (!force && now - lastEmit < 120) return; lastEmit = now;
    let d = 0; for (const v of got.values()) d += v;
    progress({ stage: 'download', text, percent: total ? Math.min(1, d / total) : 1 });
  };
  // บันทึกสถานะทีละไฟล์ — ปิดแอปกลางคันก็ไม่ต้องเช็กใหม่ทั้งหมด
  const saveState = () => (saving = saving.then(() => writeJson(statePath, { ...state, files: cache })).catch(() => {}));
  const queue = [...need];
  const worker = async () => {
    while (queue.length) {
      const f = queue.shift();
      const full = insideDir(dir, f.path);
      const url = `${API_URL.replace(/\/+$/, '')}/api/instances/${encodeURIComponent(inst.id)}/file?path=${encodeURIComponent(f.path)}`;
      try {
        await download(url, full, authHeaders(acc), {
          size: f.size, sha1: f.sha1, label: f.path, log,
          onBytes: (n) => { got.set(f.path, n); emit(`กำลังโหลด ${count + 1}/${need.length}: ${path.basename(f.path)}`); },
          onRetry: (n, why) => { got.set(f.path, 0); emit(`${why} — ลองใหม่ (${n + 1}/${RETRIES}): ${path.basename(f.path)}`, true); },
        });
        const st = await fsp.stat(full);
        cache[f.path] = { size: st.size, mtime: st.mtimeMs, sha1: f.sha1 };
        got.set(f.path, f.size);
        count++;
        log('✓ ' + f.path);
        saveState();
      } catch (e) {
        got.set(f.path, 0);
        failed.push(f.path);
        log('✗ ' + e.message, 'error');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_DOWNLOADS, need.length) }, worker));
  await saving;
  if (failed.length) {
    await writeJson(statePath, { ...state, files: cache }); // เวอร์ชันยังไม่อัปเดต = ครั้งหน้าจะเช็กใหม่
    throw new Error(`โหลดไม่สำเร็จ ${failed.length} ไฟล์ (สำเร็จ ${count}/${need.length}) — กดเล่นอีกครั้งเพื่อโหลดต่อจากที่ค้าง`);
  }

  for (const k of Object.keys(cache)) if (!files.find((f) => f.path === k)) delete cache[k];
  await writeJson(statePath, { ...state, version: inst.version, files: cache });
  return need.length;
}

module.exports = { download, syncFiles, api, localState, instanceDir, NEXIA_DIR };

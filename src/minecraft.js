// API ของ Nexia + ซิงก์ไฟล์ instance จาก database (โหลดต่อ/ลองใหม่/เช็ก SHA1)
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { API_URL, MANAGED_DIRS, PARALLEL_DOWNLOADS } = require('./config');
const vault = require('./vault');

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const NEXIA_DIR = path.join(APPDATA, '.nexia');
const INSTANCES_DIR = path.join(NEXIA_DIR, 'instances');

// instance ที่ผู้เล่นสร้างเอง (id ขึ้นต้น c_) เก็บแยกโฟลเดอร์ custom/
const isCustom = (id) => /^c_[a-z0-9]{6,20}$/.test(String(id || ''));
const instanceDir = (id) => isCustom(id) ? path.join(NEXIA_DIR, 'custom', id) : path.join(INSTANCES_DIR, id);

// ---------------- API ----------------
// ยืนยันตัวตนด้วย Minecraft access token (เซิร์ฟเวอร์เช็กกับ Mojang ว่าเป็นบัญชีนี้จริง — ปลอมชื่อไม่ได้)
let tokenProvider = async () => null;
function setTokenProvider(fn) { tokenProvider = fn; }
async function authHeaders(acc) {
  const h = { 'X-Nexia-Name': encodeURIComponent(acc?.name || ''), 'X-Nexia-Uuid': acc?.uuid || '' };
  const t = await tokenProvider().catch(() => null);
  if (t) h.Authorization = 'Bearer ' + t;
  return h;
}

// เซิร์ฟเวอร์ Nexia มี 2 ทาง: workers.dev กับโดเมน nexiateam.site — เน็ตบางเจ้าเข้า workers.dev ไม่ได้ → สลับให้เอง
const BASES = [...new Set([API_URL, 'https://nexiateam.site'].map((u) => u.replace(/\/+$/, '')))];
let BASE = null, baseAt = 0;
async function apiBase(force) {
  if (BASE && !force && Date.now() - baseAt < 10 * 60000) return BASE;
  const ping = (u) => fetch(u + '/api/latest?ping=' + Date.now(), { signal: AbortSignal.timeout(8000) }).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return u; });
  // ทางหลักได้ก่อน ทางสำรองเริ่มช้ากว่านิดหน่อย
  try { BASE = await Promise.any(BASES.map((u, i) => (i ? sleep(700 * i).then(() => ping(u)) : ping(u)))); }
  catch { BASE = BASES[0]; }
  baseAt = Date.now();
  return BASE;
}
const otherBase = (b) => BASES.find((x) => x !== b) || b;

async function api(acc, p, tries = 3) {
  for (let i = 1; ; i++) {
    let res;
    const base = await apiBase(i > 1);
    try {
      res = await fetch(base + '/api' + p, { headers: await authHeaders(acc), signal: AbortSignal.timeout(20000) });
    } catch (e) {
      if (i >= tries) throw new Error('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ (' + netReason(e) + ') — เช็กเน็ต หรือกด "ทดสอบการเชื่อมต่อ" ในตั้งค่า');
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
class Fatal extends Error {}
const cancelled = () => Object.assign(new Error('CANCELLED'), { cancelled: true }); // error ที่ลองใหม่ไปก็ไม่หาย (เช่น ไม่มีสิทธิ์ / ไม่มีไฟล์)

const STALL_MS = Number(process.env.NEXIA_STALL_MS) || 30000;      // ไม่มีข้อมูลเข้ามา 30 วิ = ถือว่าค้าง
const CONNECT_MS = 20000;    // รอเซิร์ฟเวอร์ตอบไม่เกิน 20 วิ
const RETRIES = 5;

// โหลดไฟล์แบบทนทาน: โหลดต่อจาก .part (Range), ลองใหม่อัตโนมัติ, จับเน็ตค้าง, เช็กขนาด+SHA1
async function download(url, dest, headers = {}, opts = {}) {
  const { onBytes, size, sha1, log = () => {}, label = path.basename(dest), retries = RETRIES, signal } = opts;
  if (signal?.aborted) throw cancelled();
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const part = dest + '.part';
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    let start = 0;
    try { start = (await fsp.stat(part)).size; } catch {}
    if (size != null && start > size) { await fsp.rm(part, { force: true }); start = 0; }

    const ctrl = new AbortController();
    let timer = setTimeout(() => ctrl.abort(new Error('timeout')), CONNECT_MS);
    const onAbort = () => ctrl.abort(cancelled());
    signal?.addEventListener('abort', onAbort, { once: true });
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
        const enc = opts.cipherAt ? [opts.cipherAt(start)] : [];   // เข้ารหัสระหว่างโหลด (ไฟล์ jar จริงไม่แตะดิสก์)
        await pipeline(body, ...enc, fs.createWriteStream(part, { flags: start > 0 ? 'a' : 'w' }));
      }
      clearTimeout(timer);

      // ตรวจไฟล์
      const st = await fsp.stat(part);
      if (size != null && st.size !== size) {
        if (st.size > size) await fsp.rm(part, { force: true });
        throw new Error(`ไฟล์ไม่ครบ (${st.size}/${size} bytes)`);
      }
      if (sha1) {
        const real = opts.hashFile ? await opts.hashFile(part) : await sha1File(part);
        if (real !== sha1) { await fsp.rm(part, { force: true }); throw new Error('ไฟล์เสีย (SHA1 ไม่ตรง) โหลดใหม่ทั้งไฟล์'); }
      }
      signal?.removeEventListener('abort', onAbort);
      await renameRetry(part, dest);
      return;
    } catch (e) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) throw cancelled();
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
        if (/EPERM|EBUSY|EACCES/.test(e.code)) throw new Fatal('ไฟล์ถูกล็อก (เกมยังเปิดอยู่ หรือโปรแกรมกันไวรัสบล็อก): ' + path.basename(b));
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
// มอด (mods/) เก็บเข้ารหัสใน vault · ไฟล์อื่น (config ฯลฯ) วางตรงใน instance
const isVaulted = (p) => MANAGED_DIRS.some((d) => p.toLowerCase().startsWith(d + '/')) && /\.jar$/i.test(p);

async function syncFiles(acc, inst, files, progress, log = () => {}, opt = {}) {
  const { signal, skip = new Set() } = opt;
  const dir = instanceDir(inst.id);
  await fsp.mkdir(dir, { recursive: true });
  await vault.ensureSys();
  const statePath = path.join(dir, '.nexia-state.json');
  const state = await readJson(statePath, { version: 0, files: {} });
  const cache = state.files || {};
  const wanted = new Set(files.map((f) => f.path));

  // 1) มอดที่แอดมินลบ/เปลี่ยนเวอร์ชัน → ลบของเก่าออกจากเครื่อง
  for (const p of Object.keys(cache)) {
    if (wanted.has(p)) continue;
    if (cache[p].v) { await vault.remove(inst.id, p); log('ลบมอดเก่า: ' + p.split('/').pop(), 'warn'); }
    else { try { await fsp.rm(insideDir(dir, p), { force: true }); } catch {} }
    delete cache[p];
  }
  // ไฟล์อื่นในโฟลเดอร์ที่คุม (ไม่ใช่ jar ของเรา) เช่นมอดที่ผู้เล่นใส่เอง — ไม่ใช่ตอนเกมเปิด
  if (!opt.gameRunning) {
    for (const md of MANAGED_DIRS) {
      for (const rel of await walk(path.join(dir, md))) {
        if (rel.includes('/')) continue; // โฟลเดอร์ย่อย (cache ของมอด) ไม่แตะ
        const p = `${md}/${rel}`;
        if (wanted.has(p) && !isVaulted(p)) continue;
        // ย้ายมอด plain เดิม (จากเวอร์ชันก่อน) เข้า vault แทนการโหลดใหม่
        const f = files.find((x) => isVaulted(x.path) && x.path.split('/').pop().toLowerCase() === rel.toLowerCase());
        const full = path.join(dir, md, rel);
        if (f && !cache[f.path]?.v) {
          try {
            const st = await fsp.stat(full);
            if (st.size === f.size && (await sha1File(full)) === f.sha1) {
              const info = vault.modInfo(full);
              await vault.seal(inst.id, f.path, full);
              cache[f.path] = { v: 1, sha1: f.sha1, size: f.size, ...info };
              continue;
            }
          } catch {}
        }
        await fsp.rm(full, { force: true }).catch(() => {});
      }
    }
  }

  // 2) เช็กว่าไฟล์ไหนต้องโหลด
  progress({ stage: 'check', text: 'กำลังตรวจไฟล์...' });
  const need = [];
  for (const f of files) {
    if (skip.has(f.path)) continue;
    const c = cache[f.path];
    if (isVaulted(f.path)) {
      const ok = await vault.has(inst.id, f.path, f.size);
      if (ok && c && c.v && c.sha1 === f.sha1) continue;
      // สถานะหาย/ไม่ตรงแต่ไฟล์ยังอยู่ → ตรวจของจริงก่อน ไม่ต้องโหลดใหม่
      if (ok) {
        try { if ((await vault.sha1Of(inst.id, f.path)) === f.sha1) { cache[f.path] = { ...(c || {}), v: 1, sha1: f.sha1, size: f.size }; continue; } } catch {}
      }
      need.push(f); continue;
    }
    // ไฟล์อื่น (config ฯลฯ): เกมแก้ไฟล์เองได้ → โหลดใหม่เฉพาะเมื่อไม่มีไฟล์ หรือแอดมินเปลี่ยนไฟล์บนเซิร์ฟเวอร์
    const full = insideDir(dir, f.path);
    let st = null;
    try { st = await fsp.stat(full); } catch {}
    if (!st) { need.push(f); continue; }
    if (c && c.sha1 === f.sha1) continue;
    const h = await sha1File(full);
    if (h === f.sha1) cache[f.path] = { size: st.size, mtime: st.mtimeMs, sha1: h };
    else need.push(f);
  }

  // 3) โหลด — ไฟล์ไหนพังจะลองใหม่เอง, ไฟล์อื่นโหลดต่อไม่หยุด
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
  const saveState = () => (saving = saving.then(() => writeJson(statePath, { ...state, files: cache })).catch(() => {}));
  const queue = [...need];
  const worker = async () => {
    while (queue.length) {
      if (signal?.aborted) return;
      const f = queue.shift();
      const vaulted = isVaulted(f.path);
      const full = vaulted ? vault.ctrTmp(inst.id, f.path) : insideDir(dir, f.path);
      const urlOf = (b) => `${b}/api/instances/${encodeURIComponent(inst.id)}/file?path=${encodeURIComponent(f.path)}`;
      const nice = path.basename(f.path);
      try {
        const dl = async (b, retries) => download(urlOf(b), full, await authHeaders(acc), {
          size: f.size, sha1: f.sha1, label: nice, log, signal, retries,
          // มอด: เข้ารหัสตั้งแต่ตอนโหลด → แอนตี้ไวรัสไม่เห็นไฟล์ jar ระหว่างโหลด (Essential โดนลบบ่อย)
          cipherAt: vaulted ? (off) => vault.ctrAt(inst.id, f.path, off) : undefined,
          hashFile: vaulted ? (p) => vault.ctrSha1(inst.id, f.path, p) : undefined,
          onBytes: (n) => { got.set(f.path, n); emit(`กำลังโหลด ${count + 1}/${need.length}: ${nice}`); },
          onRetry: (n, why) => { got.set(f.path, 0); emit(`${why} — ลองใหม่ (${n + 1}/${RETRIES}): ${nice}`, true); },
        });
        const b0 = await apiBase();
        try { await dl(b0); }
        catch (e) {
          if (e.cancelled || signal?.aborted || otherBase(b0) === b0 || /\((401|403|404)\)/.test(e.message)) throw e;
          log(`⚠ ${nice}: ลองโหลดผ่านเซิร์ฟเวอร์สำรอง (${otherBase(b0).replace(/^https:\/\//, '')})`, 'warn');
          await dl(otherBase(b0), 3);
        }
        if (vaulted) {
          const info = await vault.sealCtr(inst.id, f.path, full);
          cache[f.path] = { v: 1, sha1: f.sha1, size: f.size, ...info };
        } else {
          const st = await fsp.stat(full);
          cache[f.path] = { size: st.size, mtime: st.mtimeMs, sha1: f.sha1 };
        }
        got.set(f.path, f.size);
        count++;
        log('✓ ' + nice);
        saveState();
      } catch (e) {
        if (e.cancelled || signal?.aborted) return;
        got.set(f.path, 0);
        failed.push(f.path);
        log('✗ ' + e.message, 'error');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_DOWNLOADS, need.length) }, worker));
  await saving;
  if (signal?.aborted) { await writeJson(statePath, { ...state, files: cache }); throw cancelled(); }
  if (failed.length) {
    await writeJson(statePath, { ...state, files: cache });
    throw new Error(`โหลดไม่สำเร็จ ${failed.length} ไฟล์ (สำเร็จ ${count}/${need.length}) — กดเล่นอีกครั้งเพื่อโหลดต่อจากที่ค้าง`);
  }
  await writeJson(statePath, { ...state, version: inst.version, files: cache });
  return need.length;
}

// มอดที่จะใช้เล่น (เปิดใช้งาน + มีใน vault) และปัญหาที่เจอ
async function modPlan(inst, files, disabled = new Set()) {
  const state = await localState(inst.id);
  const cache = state.files || {};
  const mods = files.filter((f) => isVaulted(f.path) && !disabled.has(f.path));
  const byId = new Map(), warn = [];
  for (const f of mods) for (const id of cache[f.path]?.ids || []) { if (!byId.has(id)) byId.set(id, []); byId.get(id).push(f.path.split('/').pop()); }
  for (const [id, l] of byId) if (l.length > 1) warn.push(`มอดซ้ำ "${id}": ${l.join(' , ')} — ปิดอันใดอันหนึ่งในแท็บเนื้อหา`);
  return { rels: mods.map((f) => f.path), warn };
}

async function removeLocal(id, rel) {
  await vault.remove(id, rel);
  const statePath = path.join(instanceDir(id), '.nexia-state.json');
  const st = await readJson(statePath, { version: 0, files: {} });
  if (st.files) delete st.files[rel];
  await writeJson(statePath, st);
}

module.exports = { renameRetry, apiBase, isCustom, setTokenProvider, download, syncFiles, modPlan, removeLocal, isVaulted, api, localState, instanceDir, NEXIA_DIR, cancelled };

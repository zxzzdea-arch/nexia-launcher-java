// ส่วนติดตั้ง: ซิงก์ไฟล์จาก database, ติดตั้ง Forge/Fabric, เพิ่มโปรไฟล์เข้า Minecraft Launcher ตัวจริง
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { API_URL, MANAGED_DIRS, PARALLEL_DOWNLOADS } = require('./config');

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const MC_DIR = path.join(APPDATA, '.minecraft');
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

// ---------------- บัญชีจาก Minecraft Launcher ----------------
// อ่านแค่ชื่อกับ UUID ของบัญชีที่ล็อกอินไว้ (ไม่แตะ token ใด ๆ)
async function readAccounts() {
  const files = ['launcher_accounts_microsoft_store.json', 'launcher_accounts.json'];
  const out = new Map();
  for (const f of files) {
    const j = await readJson(path.join(MC_DIR, f), null);
    if (!j || !j.accounts) continue;
    for (const [localId, a] of Object.entries(j.accounts)) {
      const prof = a.minecraftProfile;
      if (!prof || !prof.name || !prof.id) continue;
      const uuid = String(prof.id).replace(/-/g, '').toLowerCase();
      const prev = out.get(uuid);
      out.set(uuid, { name: prof.name, uuid, active: (prev && prev.active) || j.activeAccountLocalId === localId });
    }
  }
  return [...out.values()].sort((a, b) => b.active - a.active);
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

// ---------------- Java (ใช้ตัวที่มากับ Minecraft Launcher) ----------------
async function findJava() {
  const roots = [
    path.join(MC_DIR, 'runtime'),
    path.join(LOCALAPPDATA, 'Packages', 'Microsoft.4297127D64EC6_8wekyb3d8bbwe', 'LocalCache', 'Local', 'runtime'),
    'C:\\Program Files (x86)\\Minecraft Launcher\\runtime',
  ];
  const prefer = ['java-runtime-gamma', 'java-runtime-delta', 'java-runtime-beta', 'java-runtime-alpha'];
  for (const root of roots) {
    for (const name of prefer) {
      const files = await walk(path.join(root, name)).catch(() => []);
      const j = files.find((f) => /(^|\/)bin\/java\.exe$/i.test(f));
      if (j) return path.join(root, name, j);
    }
  }
  if (process.env.JAVA_HOME) {
    const j = path.join(process.env.JAVA_HOME, 'bin', 'java.exe');
    if (fs.existsSync(j)) return j;
  }
  return 'java'; // หวังว่าจะมีใน PATH
}

function run(cmd, args, cwd, onLine) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, windowsHide: true });
    const feed = (d) => String(d).split(/\r?\n/).filter(Boolean).forEach(onLine);
    p.stdout.on('data', feed); p.stderr.on('data', feed);
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error('ตัวติดตั้งจบด้วย code ' + code))));
  });
}

// ---------------- ติดตั้ง loader ----------------
async function ensureLauncherProfiles() {
  const f = path.join(MC_DIR, 'launcher_profiles.json');
  if (!fs.existsSync(f)) {
    throw new Error('ยังไม่พบ Minecraft Launcher ตัวจริง — เปิด Minecraft Launcher แล้วล็อกอินสักครั้งก่อน');
  }
  return f;
}

async function installLoader(inst, progress, javaPath, log = () => {}) {
  const mc = inst.mc_version;
  if (inst.loader === 'vanilla') return mc;

  if (inst.loader === 'fabric') {
    const id = `fabric-loader-${inst.loader_version}-${mc}`;
    const file = path.join(MC_DIR, 'versions', id, `${id}.json`);
    if (fs.existsSync(file)) return id;
    progress({ stage: 'loader', text: `กำลังติดตั้ง Fabric ${inst.loader_version}...` });
    const tmp = path.join(NEXIA_DIR, 'cache', `fabric-${mc}-${inst.loader_version}.json`);
    try {
      await download(`https://meta.fabricmc.net/v2/versions/loader/${mc}/${inst.loader_version}/profile/json`, tmp, {}, { label: 'Fabric profile', log });
    } catch (e) { throw new Error('ติดตั้ง Fabric ไม่สำเร็จ: ' + e.message.replace(/^.*?: /, '')); }
    let json; try { json = JSON.parse(await fsp.readFile(tmp, 'utf8')); } catch { await fsp.rm(tmp, { force: true }); throw new Error('ข้อมูล Fabric เสีย ลองใหม่อีกครั้ง'); }
    await writeJson(file, json);
    return json.id || id;
  }

  if (inst.loader === 'forge') {
    const id = `${mc}-forge-${inst.loader_version}`;
    if (fs.existsSync(path.join(MC_DIR, 'versions', id, `${id}.json`))) return id;
    await ensureLauncherProfiles();
    progress({ stage: 'loader', text: `กำลังโหลด Forge ${inst.loader_version}...` });
    const full = `${mc}-${inst.loader_version}`;
    const jar = path.join(NEXIA_DIR, 'cache', `forge-${full}-installer.jar`);
    if (!fs.existsSync(jar)) {
      await download(`https://maven.minecraftforge.net/net/minecraftforge/forge/${full}/forge-${full}-installer.jar`, jar, {}, {
        label: 'Forge installer', log,
        onBytes: (n) => progress({ stage: 'loader', text: `กำลังโหลด Forge ${inst.loader_version}... ${(n / 1048576).toFixed(1)} MB` }),
      });
    }
    const java = javaPath || (await findJava());
    log('ใช้ Java: ' + java);
    progress({ stage: 'loader', text: 'กำลังติดตั้ง Forge (ครั้งแรกใช้เวลา 1-3 นาที)...' });
    const onLine = (line) => { progress({ stage: 'loader', text: 'Forge: ' + line.slice(0, 90) }); log('[forge] ' + line); };
    try {
      await run(java, ['-jar', jar, '--installClient', MC_DIR], path.dirname(jar), onLine);
    } catch (e) {
      // ตัวติดตั้ง Forge โหลด library จากเน็ตเอง — เน็ตหลุดก็พังได้ → ลองอีก 1 ครั้ง (ไฟล์ที่โหลดแล้วจะไม่โหลดซ้ำ)
      log('⚠ ติดตั้ง Forge ไม่สำเร็จ (' + e.message + ') ลองใหม่อีกครั้ง...', 'warn');
      await sleep(3000);
      try { await run(java, ['-jar', jar, '--installClient', MC_DIR], path.dirname(jar), onLine); }
      catch (e2) { await fsp.rm(jar, { force: true }); throw new Error('ติดตั้ง Forge ไม่สำเร็จ — เช็กอินเทอร์เน็ตแล้วกดอีกครั้ง (' + e2.message + ')'); }
    }
    if (!fs.existsSync(path.join(MC_DIR, 'versions', id, `${id}.json`))) throw new Error('ติดตั้ง Forge ไม่สำเร็จ');
    return id;
  }
  throw new Error('ไม่รู้จัก loader: ' + inst.loader);
}

// ---------------- เพิ่มโปรไฟล์เข้า Minecraft Launcher ----------------
async function writeProfile(inst, versionId, opts = {}) {
  const f = await ensureLauncherProfiles();
  const data = await readJson(f, { profiles: {} });
  data.profiles = data.profiles || {};
  const now = new Date().toISOString();
  const keyName = `nexia-${inst.id}`;
  const old = data.profiles[keyName] || {};
  const ram = Number(opts.ramMb) || inst.ram_mb;
  const profile = {
    ...old,
    name: `Nexia • ${inst.name}`,
    type: 'custom',
    created: old.created || now,
    lastUsed: now, // ใหม่สุด = ถูกเลือกไว้ตอนเปิด Launcher
    lastVersionId: versionId,
    gameDir: instanceDir(inst.id),
    icon: old.icon || 'Furnace',
    javaArgs: [`-Xmx${ram}M`, `-Xms${Math.min(1024, ram)}M`, '-XX:+UseG1GC', '-XX:+UnlockExperimentalVMOptions',
      '-XX:G1NewSizePercent=20', '-XX:MaxGCPauseMillis=50', opts.extraArgs || ''].join(' ').trim(),
  };
  if (opts.javaPath) profile.javaDir = opts.javaPath; else delete profile.javaDir;
  data.profiles[keyName] = profile;
  await writeJson(f, data);
  return ram;
}

// ---------------- เปิด Minecraft Launcher ----------------
function openOfficialLauncher() {
  const exes = [
    'C:\\Program Files (x86)\\Minecraft Launcher\\MinecraftLauncher.exe',
    'C:\\Program Files\\Minecraft Launcher\\MinecraftLauncher.exe',
    path.join(LOCALAPPDATA, 'Programs', 'Minecraft Launcher', 'MinecraftLauncher.exe'),
  ];
  const exe = exes.find((e) => fs.existsSync(e));
  if (exe) {
    spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
  } else {
    // เวอร์ชัน Microsoft Store / Xbox app
    spawn('explorer.exe', ['shell:AppsFolder\\Microsoft.4297127D64EC6_8wekyb3d8bbwe!Minecraft'], { detached: true, stdio: 'ignore' }).unref();
  }
}

function isOfficialLauncherRunning() {
  return new Promise((resolve) => {
    const p = spawn('tasklist', ['/NH', '/FO', 'CSV'], { windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', () => resolve(/"(Minecraft|MinecraftLauncher)\.exe"/i.test(out)));
    p.on('error', () => resolve(false));
  });
}

// ---------------- ขั้นตอนหลัก: กด "เล่น" ----------------
async function prepareAndPlay(acc, id, opts = {}) {
  const progress = opts.progress || (() => {});
  const log = opts.log || (() => {});
  progress({ stage: 'fetch', text: 'กำลังดึงข้อมูลจากเซิร์ฟเวอร์...' });
  const { instance, files } = await api(acc, `/instances/${encodeURIComponent(id)}/manifest`);
  log(`${instance.name}: Minecraft ${instance.mc_version} ${instance.loader} ${instance.loader_version || ''} · ${files.length} ไฟล์ · v${instance.version}`);
  await ensureLauncherProfiles();
  if (await isOfficialLauncherRunning()) {
    throw new Error('ปิด Minecraft Launcher ตัวจริงก่อน แล้วกดอีกครั้ง (ไม่งั้นมันจะเขียนทับโปรไฟล์)');
  }
  const versionId = await installLoader(instance, progress, opts.javaPath, log);
  log('เวอร์ชันที่ใช้: ' + versionId);
  const n = await syncFiles(acc, instance, files, progress, log);
  const ram = await writeProfile(instance, versionId, opts);
  log(`เขียนโปรไฟล์ "Nexia • ${instance.name}" (RAM ${ram} MB)`);
  const statePath = path.join(instanceDir(id), '.nexia-state.json');
  const st = await readJson(statePath, {});
  await writeJson(statePath, { ...st, lastPlayed: Date.now() });
  progress({ stage: 'done', text: n ? `อัปเดต ${n} ไฟล์แล้ว กำลังเปิด Minecraft Launcher...` : 'ไฟล์ล่าสุดแล้ว กำลังเปิด Minecraft Launcher...', percent: 1 });
  openOfficialLauncher();
}

module.exports = { download, readAccounts, openOfficialLauncher, syncFiles, installLoader, api, localState, prepareAndPlay, instanceDir, MC_DIR };

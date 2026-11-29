// ตรวจหา Java ในเครื่อง + ทดสอบว่ารันได้จริง + เลือกตัวที่ตรงกับเวอร์ชันเกม
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const PF = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432].filter(Boolean);
const NEXIA_RUNTIME = path.join(APPDATA, '.nexia', 'runtime');

const exists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
const dirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(p, d.name)); } catch { return []; } };

// java.exe → javaw.exe (ไม่มีหน้าต่าง console) ถ้ามี
function toJavaw(p) {
  if (!p) return p;
  const w = path.join(path.dirname(p), 'javaw.exe');
  return /java\.exe$/i.test(p) && exists(w) ? w : p;
}
function toJava(p) {
  const j = path.join(path.dirname(p), 'java.exe');
  return exists(j) ? j : p;
}

// อ่านไฟล์ release ของ JDK/JRE (เร็ว ไม่ต้องรัน)
function readRelease(home) {
  try {
    const t = fs.readFileSync(path.join(home, 'release'), 'utf8');
    const v = (t.match(/^JAVA_VERSION="?([^"\r\n]+)"?/m) || [])[1];
    const arch = (t.match(/^OS_ARCH="?([^"\r\n]+)"?/m) || [])[1];
    const vendor = (t.match(/^IMPLEMENTOR="?([^"\r\n]+)"?/m) || [])[1];
    return v ? { version: v, arch, vendor } : null;
  } catch { return null; }
}
const majorOf = (v) => { const m = String(v || '').match(/^(?:1\.)?(\d+)/); return m ? Number(m[1]) : 0; };

// รัน java -version จริง (ตรวจว่าไม่พัง) — คืน { ok, version, major, arch, error }
function probe(exe, timeout = 15000) {
  return new Promise((resolve) => {
    const java = toJava(exe);
    if (!exists(java)) return resolve({ ok: false, error: 'ไม่พบไฟล์ ' + java });
    let out = '';
    let done = false;
    const p = spawn(java, ['-version'], { windowsHide: true });
    const t = setTimeout(() => { if (!done) { done = true; try { p.kill(); } catch {} resolve({ ok: false, error: 'Java ไม่ตอบสนอง (timeout)' }); } }, timeout);
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
    p.on('error', (e) => { if (done) return; done = true; clearTimeout(t); resolve({ ok: false, error: e.message }); });
    p.on('close', (code) => {
      if (done) return; done = true; clearTimeout(t);
      const v = (out.match(/version "([^"]+)"/) || [])[1];
      const arch = /64-Bit/i.test(out) ? 'x64' : 'x86';
      if (code !== 0 || !v) return resolve({ ok: false, error: (out.trim().split(/\r?\n/).pop() || 'exit ' + code).slice(0, 200) });
      resolve({ ok: true, version: v, major: majorOf(v), arch });
    });
  });
}

function candidateHomes() {
  const homes = new Map(); // home → source
  const add = (home, src) => { if (home && exists(path.join(home, 'bin', 'javaw.exe')) && !homes.has(path.resolve(home).toLowerCase())) homes.set(path.resolve(home).toLowerCase(), { home: path.resolve(home), src }); };
  for (const d of dirs(NEXIA_RUNTIME)) add(d, 'Nexia');
  // Minecraft Launcher ตัวจริง (ทั้งแบบ .exe และ Microsoft Store)
  const mcRuntimes = [
    path.join(APPDATA, '.minecraft', 'runtime'),
    path.join(LOCAL, 'Packages', 'Microsoft.4297127D64EC6_8wekyb3d8bbwe', 'LocalCache', 'Local', 'runtime'),
    ...PF.map((p) => path.join(p, 'Minecraft Launcher', 'runtime')),
  ];
  for (const r of mcRuntimes) for (const comp of dirs(r)) for (const plat of dirs(comp)) for (const inner of dirs(plat)) add(inner, 'Minecraft Launcher');
  if (process.env.JAVA_HOME) add(process.env.JAVA_HOME, 'JAVA_HOME');
  const vendors = ['Java', 'Eclipse Adoptium', 'Eclipse Foundation', 'AdoptOpenJDK', 'Zulu', 'Microsoft', 'BellSoft', 'Amazon Corretto', 'Semeru', 'Temurin', 'OpenJDK', 'GraalVM'];
  for (const pf of PF) for (const v of vendors) for (const d of dirs(path.join(pf, v))) { add(d, v); for (const d2 of dirs(d)) add(d2, v); }
  for (const d of dirs(path.join(os.homedir(), '.jdks'))) add(d, '.jdks');
  return [...homes.values()];
}

function wherePath() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([]);
    execFile('where', ['javaw.exe'], { windowsHide: true, timeout: 5000 }, (err, out) => resolve(err ? [] : String(out).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)));
  });
}

// รายการ Java ทั้งหมดในเครื่อง พร้อมเวอร์ชัน
async function detect({ test = false } = {}) {
  const list = candidateHomes().map((c) => ({ ...c, path: path.join(c.home, 'bin', 'javaw.exe') }));
  for (const p of await wherePath()) {
    if (/\\Oracle\\Java\\javapath\\/i.test(p)) continue; // ทางลัดของ Oracle — ซ้ำ
    const home = path.dirname(path.dirname(p));
    if (!list.some((x) => x.home.toLowerCase() === home.toLowerCase())) list.push({ home, src: 'PATH', path: p });
  }
  const out = [];
  for (const c of list) {
    const r = readRelease(c.home);
    let info = r ? { version: r.version, major: majorOf(r.version), arch: /64/.test(r.arch || 'x64') ? 'x64' : 'x86', vendor: r.vendor } : null;
    if (!info || test) { const p = await probe(c.path, 8000); info = p.ok ? { ...info, ...p } : { ...(info || {}), ok: false, error: p.error }; }
    else info.ok = true;
    out.push({ ...c, ...info });
  }
  return out.sort((a, b) => (b.major || 0) - (a.major || 0));
}

// เลือก Java ที่เหมาะกับ major ที่ต้องการ (ใช้เป็นตัวสำรองตอน Java ของ Nexia พัง)
async function bestFor(major) {
  const all = (await detect()).filter((j) => j.ok !== false && j.arch !== 'x86');
  const pick = all.find((j) => j.major === major) || all.filter((j) => j.major > major).sort((a, b) => a.major - b.major)[0];
  if (!pick) return null;
  const p = await probe(pick.path);
  return p.ok ? { ...pick, ...p } : null;
}

module.exports = { detect, probe, bestFor, toJavaw, majorOf, NEXIA_RUNTIME };

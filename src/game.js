// ตัวเปิดเกมของ Nexia เอง — ติดตั้ง Java / Minecraft / Forge / Fabric แล้วเปิดเกมตรง ๆ
// ทำงานแบบเดียวกับ Minecraft Launcher ตัวจริง (อ่าน version json, ใช้ jvm args ของ Forge ครบ)
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const AdmZip = require('adm-zip');
const { download, cancelled, renameRetry } = require('./minecraft');
const crypto = require('crypto');
let SIGNAL = null; // ยกเลิกการเตรียมเกม
let PREFER_JAVA = ''; // Java ที่ผู้เล่นเลือกเอง (ว่าง = อัตโนมัติ)
const javaMod = require('./java');
const verified = new Set(); // Java ที่ทดสอบผ่านแล้วในรอบนี้
const checkCancel = () => { if (SIGNAL?.aborted) throw cancelled(); };

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const NEXIA_DIR = path.join(APPDATA, '.nexia');
const ROOT = path.join(NEXIA_DIR, 'minecraft');          // versions / libraries / assets ของ Nexia (แยกจาก .minecraft)
const RUNTIME = path.join(NEXIA_DIR, 'runtime');
const CACHE = path.join(NEXIA_DIR, 'cache');

const MANIFEST = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
const JAVA_ALL = 'https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json';
const LIB_URL = 'https://libraries.minecraft.net/';
const ASSET_URL = 'https://resources.download.minecraft.net/';
const OS_ARCH = process.arch === 'ia32' ? 'x86' : 'x64';

const readJson = async (f, fb = null) => { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return fb; } };
const writeJson = async (f, d) => { await fsp.mkdir(path.dirname(f), { recursive: true }); await fsp.writeFile(f + '.tmp', JSON.stringify(d)); await fsp.rename(f + '.tmp', f); };
const exists = (f) => fs.existsSync(f);
const size = async (f) => { try { return (await fsp.stat(f)).size; } catch { return -1; } };

async function getJson(url, cacheFile, log) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (cacheFile) await writeJson(cacheFile, j);
    return j;
  } catch (e) {
    const c = cacheFile && (await readJson(cacheFile));
    if (c) { log?.('ออฟไลน์ — ใช้ข้อมูลที่เคยโหลดไว้: ' + path.basename(cacheFile), 'warn'); return c; }
    throw new Error('โหลดข้อมูลจาก Mojang ไม่ได้ (' + (e.message || e) + ')');
  }
}

// โหลดหลายไฟล์พร้อมกัน — ไฟล์ที่มีอยู่แล้วและขนาดตรงจะข้าม
async function fetchAll(label, jobs, progress, log, n = 16, stuckMs = 0) {
  const need = [];
  for (const j of jobs) {
    const s = await size(j.dest);
    if (s >= 0 && (j.size == null || s === j.size)) continue;
    need.push(j);
  }
  if (!need.length) return 0;
  const total = need.reduce((a, j) => a + (j.size || 0), 0);
  log(`${label}: ต้องโหลด ${need.length} ไฟล์ (${(total / 1048576).toFixed(1)} MB)`);
  let done = 0, bytes = 0, last = 0;
  const failed = [];
  const tick = () => {
    const now = Date.now(); if (now - last < 150) return; last = now;
    progress({ stage: 'download', text: `${label} ${done}/${need.length}`, percent: total ? Math.min(1, bytes / total) : done / need.length });
  };
  const q = [...need];
  // ตัวเฝ้า: ถ้าไม่มีข้อมูลเข้ามาเลยนานเกิน stuckMs → หยุดแล้วไปใช้แหล่งอื่น (กันค้างไม่จบ)
  const stuck = new AbortController();
  let lastMove = Date.now();
  const wd = stuckMs ? setInterval(() => { if (Date.now() - lastMove > stuckMs) stuck.abort(); }, 2000) : null;
  const sig = SIGNAL ? AbortSignal.any([SIGNAL, stuck.signal]) : stuck.signal;
  try {
    await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => {
      while (q.length) {
        if (sig.aborted) return;
        const j = q.shift();
        let got = 0;
        try {
          await download(j.url, j.dest, {}, { size: j.size, sha1: j.sha1, log, signal: sig, label: path.basename(j.dest), retries: stuckMs ? 3 : undefined, onBytes: (b) => { if (b > got) lastMove = Date.now(); bytes += b - got; got = b; tick(); } });
          done++; lastMove = Date.now(); tick();
        } catch (e) { if (e.cancelled) return; bytes -= got; failed.push(j); log('✗ ' + e.message, 'error'); }
      }
    }));
  } finally { if (wd) clearInterval(wd); }
  checkCancel();
  if (stuck.signal.aborted) throw new Error(`${label}: การโหลดค้าง (ไม่มีข้อมูลเข้ามา ${Math.round(stuckMs / 1000)} วิ)`);
  if (failed.length) throw new Error(`${label}: โหลดไม่สำเร็จ ${failed.length} ไฟล์ — กดเล่นอีกครั้งเพื่อโหลดต่อ`);
  return need.length;
}

// ---------------- rules ----------------
function allowed(rules) {
  if (!rules || !rules.length) return true;
  let ok = false;
  for (const r of rules) {
    let match = true;
    if (r.features) match = false; // ไม่ใช้ demo / quick play / custom resolution
    if (r.os) {
      if (r.os.name && r.os.name !== 'windows') match = false;
      if (r.os.arch && r.os.arch !== OS_ARCH) match = false;
      if (r.os.version) { try { if (!new RegExp(r.os.version).test(os.release())) match = false; } catch {} }
    }
    if (match) ok = r.action === 'allow';
  }
  return ok;
}

// maven "g:a:v[:classifier][@ext]" → path
function mavenPath(name) {
  let [coords, ext = 'jar'] = name.split('@');
  const [g, a, v, c] = coords.split(':');
  return `${g.replace(/\./g, '/')}/${a}/${v}/${a}-${v}${c ? '-' + c : ''}.${ext}`;
}
const libKey = (name) => { const p = name.split('@')[0].split(':'); return [p[0], p[1], p[3] || ''].join(':'); };

// ---------------- Java ----------------
async function ensureJava(component, progress, log) {
  component = component || 'jre-legacy';
  const base = path.join(RUNTIME, component);
  const javaw = path.join(base, 'bin', 'javaw.exe');
  const java = path.join(base, 'bin', 'java.exe');
  const mark = path.join(base, '.nexia-ok');
  progress({ stage: 'java', text: `กำลังตรวจ Java (${component})...` });
  let all;
  try { all = await getJson(JAVA_ALL, path.join(CACHE, 'java-all.json'), log); }
  catch (e) { if (exists(javaw)) return { javaw, java }; throw e; }
  const plat = OS_ARCH === 'x86' ? 'windows-x86' : 'windows-x64';
  const entry = all[plat]?.[component]?.[0];
  if (!entry) { if (exists(javaw)) return { javaw, java }; throw new Error('ไม่พบ Java ' + component + ' สำหรับ Windows'); }
  if (exists(javaw) && (await fsp.readFile(mark, 'utf8').catch(() => '')) === entry.manifest.sha1) return { javaw, java };
  const man = await getJson(entry.manifest.url, path.join(CACHE, `java-${component}.json`), log);
  const jobs = [];
  for (const [p, f] of Object.entries(man.files)) {
    if (f.type !== 'file') continue;
    const dest = path.resolve(base, p);
    if (!dest.startsWith(path.resolve(base) + path.sep)) continue;
    jobs.push({ url: f.downloads.raw.url, dest, sha1: f.downloads.raw.sha1, size: f.downloads.raw.size });
  }
  await fetchAll('Java ' + (entry.version?.name || component), jobs, progress, log, 8, 60000);
  await fsp.writeFile(mark, entry.manifest.sha1);
  return { javaw, java };
}

// สำรอง: โหลด Java จาก Adoptium (Temurin) เผื่อ CDN ของ Mojang โดนบล็อก
// แหล่ง Java สำรอง (zip) — Adoptium → Azul Zulu → Microsoft OpenJDK
// แต่ละแหล่งคนละ CDN: ถ้าเน็ต/ไฟร์วอลล์บล็อกที่หนึ่ง อีกที่มักยังผ่าน
const JAVA_SOURCES = [
  { id: 'adoptium', name: 'Adoptium (Temurin)', resolve: async (major, arch) => {
    try {
      const r = await fetch(`https://api.adoptium.net/v3/assets/latest/${major}/hotspot?architecture=${arch}&image_type=jre&os=windows&vendor=eclipse`, { signal: AbortSignal.timeout(15000) });
      if (r.ok) { const a = (await r.json()).find((x) => x.binary?.package?.link?.endsWith('.zip')); if (a) return { url: a.binary.package.link, sha256: a.binary.package.checksum, size: a.binary.package.size }; }
    } catch {}
    return { url: `https://api.adoptium.net/v3/binary/latest/${major}/ga/windows/${arch}/jre/hotspot/normal/eclipse?project=jdk` };
  } },
  { id: 'zulu', name: 'Azul Zulu', resolve: async (major, arch) => {
    const r = await fetch(`https://api.azul.com/metadata/v1/zulu/packages/?java_version=${major}&os=windows&arch=${arch === 'x32' ? 'i686' : 'x64'}&archive_type=zip&java_package_type=jre&javafx_bundled=false&latest=true&release_status=ga&availability_types=CA&page_size=1`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('Azul ' + r.status);
    const a = (await r.json())[0]; if (!a?.download_url) throw new Error('Azul ไม่มี Java ' + major);
    let sha256; try { const d = await (await fetch('https://api.azul.com/metadata/v1/zulu/packages/' + a.package_uuid, { signal: AbortSignal.timeout(15000) })).json(); sha256 = d.sha256_hash; } catch {}
    return { url: a.download_url, sha256 };
  } },
  { id: 'msjdk', name: 'Microsoft OpenJDK', resolve: async (major, arch) => {
    if (![11, 17, 21, 25].includes(major) || arch !== 'x64') throw new Error('Microsoft ไม่มี Java ' + major);
    return { url: `https://aka.ms/download-jdk/microsoft-jdk-${major}-windows-x64.zip` };
  } },
];
const sha256File = (f) => new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('error', rej).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))); });
const zipJavaDir = (src, major) => path.join(RUNTIME, (src === 'adoptium' ? 'adoptium-' : src + '-') + major);
async function ensureJavaZip(src, major, progress, log) {
  major = major || 8;
  const base = zipJavaDir(src.id, major);
  const javaw = path.join(base, 'bin', 'javaw.exe'), java = path.join(base, 'bin', 'java.exe');
  if (exists(javaw) && !exists(base + '.partial')) return { javaw, java };
  const arch = OS_ARCH === 'x86' ? 'x32' : 'x64';
  progress({ stage: 'java', text: `กำลังหา Java ${major} จาก ${src.name}...` });
  log(`ลองโหลด Java ${major} จาก ${src.name}`, 'warn');
  const info = await src.resolve(major, arch);
  const zip = path.join(CACHE, `${src.id}-${major}-${arch}.zip`);
  for (let attempt = 1; attempt <= 2; attempt++) {
    await download(info.url, zip, {}, { label: `${src.name} Java ${major}`, log, signal: SIGNAL, retries: 4, size: info.size,
      onBytes: (n) => progress({ stage: 'download', text: `Java ${major} (${src.name}) ${(n / 1048576).toFixed(0)}${info.size ? ' / ' + (info.size / 1048576).toFixed(0) : ''} MB`, percent: info.size ? n / info.size : undefined }) });
    if (info.sha256) {
      const h = await sha256File(zip);
      if (h.toLowerCase() !== String(info.sha256).toLowerCase()) { await fsp.rm(zip, { force: true }); if (attempt === 2) throw new Error(`ไฟล์ Java จาก ${src.name} เสีย (hash ไม่ตรง)`); log('⚠ ไฟล์ Java เสีย — โหลดใหม่', 'warn'); continue; }
    }
    let z; try { z = new AdmZip(zip); z.getEntries(); } catch { await fsp.rm(zip, { force: true }); if (attempt === 2) throw new Error(`ไฟล์ Java จาก ${src.name} เสีย`); log('⚠ ไฟล์ zip Java เสีย — โหลดใหม่', 'warn'); continue; }
    progress({ stage: 'java', text: 'กำลังแตกไฟล์ Java...' });
    let root = null;
    for (const e of z.getEntries()) { const m = e.entryName.match(/^(?:([^/]+)\/)?bin\/javaw\.exe$/i); if (m) { root = m[1] ? m[1] + '/' : ''; break; } }
    if (root == null) throw new Error(`ไฟล์ Java จาก ${src.name} ไม่สมบูรณ์`);
    // แตกลงโฟลเดอร์ชั่วคราวก่อน เสร็จแล้วค่อยย้าย — กันโฟลเดอร์ครึ่งๆ กลางๆ ถ้าแอนตี้ไวรัส/ไฟดับ
    const tmp = base + '.partial';
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    await fsp.mkdir(tmp, { recursive: true });
    const ents = z.getEntries().filter((e) => !e.isDirectory && e.entryName.startsWith(root));
    let k = 0;
    for (const e of ents) {
      checkCancel();
      const out = path.resolve(tmp, e.entryName.slice(root.length));
      if (!out.startsWith(path.resolve(tmp) + path.sep)) continue;
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await fsp.writeFile(out, e.getData());
      if (++k % 20 === 0) { progress({ stage: 'java', text: `กำลังแตกไฟล์ Java ${k}/${ents.length}`, percent: k / ents.length }); await new Promise((r) => setImmediate(r)); }
    }
    await fsp.rm(base, { recursive: true, force: true }).catch(() => {});
    await renameRetry(tmp, base);
    await fsp.rm(zip, { force: true }).catch(() => {});
    if (!exists(javaw)) throw new Error('แตกไฟล์ Java แล้วไม่พบ javaw.exe — แอนตี้ไวรัสอาจลบไฟล์ [AV]');
    return { javaw, java };
  }
  throw new Error(`โหลด Java จาก ${src.name} ไม่สำเร็จ`);
}
const ensureJavaAdoptium = (major, progress, log) => ensureJavaZip(JAVA_SOURCES[0], major, progress, log);

// เลือก Java: ตัวที่ผู้เล่นเลือก → Java ของ Nexia (ทดสอบก่อน ถ้าพังโหลดใหม่) → Java อื่นในเครื่องที่เวอร์ชันตรง
async function resolveJava(component, required, progress, log) {
  required = required || 8;
  const ok = async (exe) => {
    if (verified.has(exe)) return { ok: true };
    const p = await javaMod.probe(exe);
    if (p.ok) verified.add(exe);
    return p;
  };
  if (PREFER_JAVA) {
    const exe = javaMod.toJavaw(PREFER_JAVA);
    const p = await ok(exe);
    if (p.ok && (p.major == null || p.major >= required)) {
      if (p.major && p.major !== required) log(`⚠ ใช้ Java ${p.major} ที่เลือกไว้ (เกมนี้แนะนำ Java ${required})`, 'warn');
      return { javaw: exe, java: path.join(path.dirname(exe), 'java.exe') };
    }
    log(p.ok ? `⚠ Java ${p.major} ที่เลือกไว้ใช้กับเกมนี้ไม่ได้ (ต้อง Java ${required} ขึ้นไป) — สลับเป็นอัตโนมัติ` : `⚠ Java ที่เลือกไว้เปิดไม่ได้ (${p.error}) — สลับเป็นอัตโนมัติ`, 'warn');
  }
  // 0) ยังไม่เคยโหลด Java ของ Nexia + ในเครื่องมี Java เวอร์ชันตรงอยู่แล้ว → ใช้เลย ไม่ต้องรอโหลด
  const nexiaJ = path.join(RUNTIME, component || 'jre-legacy', 'bin', 'javaw.exe');
  const zipJ = JAVA_SOURCES.map((x) => path.join(zipJavaDir(x.id, required), 'bin', 'javaw.exe')).filter((f) => exists(f) && !exists(path.dirname(path.dirname(f)) + '.partial'));
  const adoptJ = zipJ[0];
  if (!exists(nexiaJ) && !adoptJ) {
    progress({ stage: 'java', text: `กำลังหา Java ${required} ในเครื่อง...` });
    const b0 = await javaMod.bestFor(required).catch(() => null);
    if (b0 && b0.major === required) { log(`ใช้ Java ${b0.version} ที่มีในเครื่องอยู่แล้ว (${b0.src}) — ไม่ต้องโหลด`, 'ok'); verified.add(b0.path); return { javaw: b0.path, java: path.join(path.dirname(b0.path), 'java.exe') }; }
  } else if (!exists(nexiaJ) && adoptJ) {
    const j = { javaw: adoptJ, java: path.join(path.dirname(adoptJ), 'java.exe') };
    if ((await ok(j.java)).ok) return j;
  }
  // 1) Java ของ Mojang (ลองโหลด + ทดสอบ, พังแล้วโหลดใหม่ 1 ครั้ง)
  let mojangErr = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const j = await ensureJava(component, progress, log);
      const p = await ok(j.java);
      if (p.ok) return j;
      mojangErr = p.error;
      log(`⚠ Java ที่โหลดไว้เปิดไม่ได้ (${p.error}) — ${attempt === 1 ? 'ลบแล้วโหลดใหม่' : 'เปลี่ยนไปใช้แหล่งอื่น'}`, 'warn');
      await fsp.rm(path.join(RUNTIME, component || 'jre-legacy'), { recursive: true, force: true }).catch(() => {});
    } catch (e) {
      if (e.cancelled) throw e;
      mojangErr = e.message; log('⚠ ' + e.message, 'warn');
      break;
    }
  }
  // 2) Java อื่นในเครื่องที่เวอร์ชันตรง
  progress({ stage: 'java', text: `กำลังหา Java ${required} ในเครื่อง...` });
  const b = await javaMod.bestFor(required);
  if (b) { log(`ใช้ Java ${b.version} จากเครื่อง (${b.src})`, 'warn'); verified.add(b.path); return { javaw: b.path, java: path.join(path.dirname(b.path), 'java.exe') }; }
  // 3) แหล่งสำรอง: Adoptium → Azul → Microsoft (คนละ CDN กับ Mojang)
  const errs = mojangErr ? ['Mojang: ' + mojangErr] : [];
  for (const src of JAVA_SOURCES) {
    try {
      const j = await ensureJavaZip(src, required, progress, log);
      const p = await ok(j.java);
      if (p.ok) { log(`ใช้ Java จาก ${src.name} สำเร็จ`, 'ok'); return j; }
      await fsp.rm(zipJavaDir(src.id, required), { recursive: true, force: true }).catch(() => {});
      errs.push(src.name + ': เปิดไม่ได้ (' + p.error + ')'); log(`⚠ Java จาก ${src.name} เปิดไม่ได้ (${p.error})`, 'warn');
    } catch (e) { if (e.cancelled) throw e; errs.push(src.name + ': ' + e.message); log(`⚠ โหลดจาก ${src.name} ไม่ได้: ${e.message}`, 'warn'); }
  }
  const av = errs.some((x) => /\[AV\]|EPERM|EACCES|EBUSY|virus/i.test(x));
  throw new Error(`โหลด Java ${required} ไม่สำเร็จจากทุกแหล่ง (${errs.join(' · ').slice(0, 400)}) — ลองปิดแอนตี้ไวรัสชั่วคราว, เปลี่ยนเน็ต/ปิด VPN, หรือเลือก Java ${required} เองในตั้งค่า${av ? ' [AV]' : ''}`);
}

// ---------------- versions ----------------
async function ensureVanilla(mc, log) {
  const file = path.join(ROOT, 'versions', mc, mc + '.json');
  const have = await readJson(file);
  if (have) return have;
  const m = await getJson(MANIFEST, path.join(CACHE, 'version_manifest_v2.json'), log);
  const v = m.versions.find((x) => x.id === mc);
  if (!v) throw new Error('ไม่พบ Minecraft ' + mc);
  const j = await getJson(v.url, null, log);
  await writeJson(file, j);
  return j;
}

async function readVersion(id) {
  const v = await readJson(path.join(ROOT, 'versions', id, id + '.json'));
  if (!v) throw new Error('ไม่พบไฟล์เวอร์ชัน ' + id);
  if (!v.inheritsFrom) return { ...v, jarFrom: v.id };
  const p = await readVersion(v.inheritsFrom);
  return {
    ...p, ...v,
    libraries: [...(v.libraries || []), ...(p.libraries || [])],
    arguments: (v.arguments || p.arguments) ? {
      game: [...(p.arguments?.game || []), ...(v.arguments?.game || [])],
      jvm: [...(p.arguments?.jvm || []), ...(v.arguments?.jvm || [])],
    } : undefined,
    minecraftArguments: v.minecraftArguments || p.minecraftArguments,
    assetIndex: v.assetIndex || p.assetIndex, assets: v.assets || p.assets,
    downloads: p.downloads || v.downloads, logging: v.logging || p.logging,
    javaVersion: v.javaVersion || p.javaVersion, jarFrom: p.jarFrom,
  };
}

async function clientJar(mc, vjson, progress, log) {
  const jar = path.join(ROOT, 'versions', mc, mc + '.jar');
  const c = vjson.downloads?.client;
  if (c) await fetchAll('Minecraft ' + mc, [{ url: c.url, dest: jar, sha1: c.sha1, size: c.size }], progress, log);
  return jar;
}

function run(cmd, args, cwd, onLine) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, windowsHide: true });
    const kill = () => { try { spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true }).on('error', () => p.kill()); } catch { p.kill(); } };
    SIGNAL?.addEventListener('abort', kill, { once: true });
    const feed = (d) => String(d).split(/\r?\n/).filter(Boolean).forEach(onLine);
    p.stdout.on('data', feed); p.stderr.on('data', feed);
    p.on('error', reject);
    p.on('close', (code) => { SIGNAL?.removeEventListener('abort', kill); if (SIGNAL?.aborted) return reject(cancelled()); code === 0 ? resolve() : reject(new Error('ตัวติดตั้งจบด้วย code ' + code)); });
  });
}

// ติดตั้ง loader แล้วคืน id ของเวอร์ชันที่จะเปิด
async function ensureLoader(inst, progress, log) {
  const mc = inst.mc_version;
  const vanilla = await ensureVanilla(mc, log);
  const jar = await clientJar(mc, vanilla, progress, log);
  if (inst.loader === 'vanilla' || !inst.loader) return mc;
  const lv = inst.loader_version;
  if (!lv) throw new Error('instance นี้ยังไม่ได้ตั้งเวอร์ชันของ ' + inst.loader);

  if (inst.loader === 'fabric') {
    const id = `fabric-loader-${lv}-${mc}`;
    const file = path.join(ROOT, 'versions', id, id + '.json');
    if (exists(file)) return id;
    progress({ stage: 'loader', text: `กำลังติดตั้ง Fabric ${lv}...` });
    const j = await getJson(`https://meta.fabricmc.net/v2/versions/loader/${mc}/${lv}/profile/json`, null, log);
    await writeJson(path.join(ROOT, 'versions', j.id, j.id + '.json'), j);
    return j.id;
  }

  if (inst.loader === 'forge') {
    const id = `${mc}-forge-${lv}`;
    if (exists(path.join(ROOT, 'versions', id, id + '.json'))) return id;
    const full = `${mc}-${lv}`;
    return forgeLike({ name: 'Forge', id, url: `https://maven.minecraftforge.net/net/minecraftforge/forge/${full}/forge-${full}-installer.jar`, jarName: `forge-${full}-installer.jar` }, mc, vanilla, jar, progress, log);
  }

  if (inst.loader === 'neoforge') {
    // 1.20.1 = net.neoforged:forge (1.20.1-47.1.x) · ที่เหลือ = net.neoforged:neoforge
    const legacy = /^1\.20\.1-/.test(lv);
    const art = legacy ? 'forge' : 'neoforge';
    const guess = legacy ? `1.20.1-forge-${lv.slice(7)}` : `neoforge-${lv}`;
    if (exists(path.join(ROOT, 'versions', guess, guess + '.json'))) return guess;
    return forgeLike({ name: 'NeoForge', id: null, url: `https://maven.neoforged.net/releases/net/neoforged/${art}/${lv}/${art}-${lv}-installer.jar`, jarName: `neoforge-${lv}-installer.jar` }, mc, vanilla, jar, progress, log);
  }
  throw new Error('ไม่รู้จัก loader: ' + inst.loader);
}

// ติดตั้ง Forge / NeoForge ด้วยตัวติดตั้งของมันเอง (--installClient) แล้วคืน id เวอร์ชัน
async function forgeLike(o, mc, vanilla, jar, progress, log) {
  const { java } = await resolveJava(vanilla.javaVersion?.component, vanilla.javaVersion?.majorVersion, progress, log);
  const inst_jar = path.join(CACHE, o.jarName);
  progress({ stage: 'loader', text: `กำลังโหลด ${o.name}...` });
  if (!exists(inst_jar)) await download(o.url, inst_jar, {}, { label: o.name + ' installer', log });
  // id จริงอยู่ใน install_profile.json ของตัวติดตั้ง
  let id = o.id;
  try { const pj = JSON.parse(new AdmZip(inst_jar).getEntry('install_profile.json').getData().toString('utf8')); id = pj.version || pj.install?.target || id; } catch {}
  if (!id) { await fsp.rm(inst_jar, { force: true }); throw new Error(`ไฟล์ติดตั้ง ${o.name} เสีย — กดอีกครั้งเพื่อโหลดใหม่`); }
  if (exists(path.join(ROOT, 'versions', id, id + '.json'))) return id;
  const lp = path.join(ROOT, 'launcher_profiles.json');
  if (!exists(lp)) await writeJson(lp, { profiles: {}, version: 3 });
  if (!exists(jar)) throw new Error('ไม่พบไฟล์ Minecraft ' + mc);
  progress({ stage: 'loader', text: `กำลังติดตั้ง ${o.name} (ครั้งแรก 1-3 นาที)...` });
  const tag = '[' + o.name.toLowerCase() + '] ';
  const onLine = (l) => { progress({ stage: 'loader', text: o.name + ': ' + l.slice(0, 90) }); log(tag + l); };
  try { await run(java, ['-jar', inst_jar, '--installClient', ROOT], CACHE, onLine); }
  catch (e) {
    if (e.cancelled) throw e;
    log(`⚠ ติดตั้ง ${o.name} ไม่สำเร็จ ลองใหม่อีกครั้ง... (${e.message})`, 'warn');
    try { await run(java, ['-jar', inst_jar, '--installClient', ROOT], CACHE, onLine); }
    catch (e2) { await fsp.rm(inst_jar, { force: true }); throw new Error(`ติดตั้ง ${o.name} ไม่สำเร็จ — เช็กเน็ตแล้วกดอีกครั้ง (${e2.message})`); }
  }
  if (!exists(path.join(ROOT, 'versions', id, id + '.json'))) throw new Error(`ติดตั้ง ${o.name} แล้วไม่พบเวอร์ชัน ${id}`);
  return id;
}

// ---------------- libraries / natives / assets ----------------
async function libraries(v, progress, log) {
  const libDir = path.join(ROOT, 'libraries');
  const seen = new Set();
  const cp = [], jobs = [], natives = [];
  for (const lib of v.libraries || []) {
    if (!allowed(lib.rules)) continue;
    // natives แบบเก่า (ก่อน 1.19)
    if (lib.natives) {
      const cls = lib.natives.windows?.replace('${arch}', OS_ARCH === 'x64' ? '64' : '32');
      const a = cls && lib.downloads?.classifiers?.[cls];
      if (a) { const dest = path.join(libDir, a.path); jobs.push({ url: a.url, dest, sha1: a.sha1, size: a.size }); natives.push({ file: dest, exclude: lib.extract?.exclude || [] }); }
      if (!lib.downloads?.artifact) continue;
    }
    const key = libKey(lib.name);
    if (seen.has(key)) continue;
    seen.add(key);
    const art = lib.downloads?.artifact;
    const rel = art?.path || mavenPath(lib.name);
    const dest = path.join(libDir, rel);
    const url = art ? art.url : (lib.url || LIB_URL).replace(/\/?$/, '/') + rel;
    if (url) jobs.push({ url, dest, sha1: art?.sha1 || lib.sha1, size: art?.size ?? lib.size });
    cp.push(dest);
  }
  await fetchAll('Libraries', jobs, progress, log);
  const missing = cp.filter((f) => !exists(f));
  if (missing.length) throw new Error('ไฟล์ library หาย ' + missing.length + ' ไฟล์ (เช่น ' + path.basename(missing[0]) + ') — ลองลบ Forge แล้วติดตั้งใหม่');
  return { cp, natives, libDir };
}

async function extractNatives(list, dir) {
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  await fsp.mkdir(dir, { recursive: true });
  for (const n of list) {
    const zip = new AdmZip(n.file);
    for (const e of zip.getEntries()) {
      if (e.isDirectory || n.exclude.some((x) => e.entryName.startsWith(x))) continue;
      const out = path.resolve(dir, e.entryName);
      if (!out.startsWith(path.resolve(dir) + path.sep)) continue;
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await fsp.writeFile(out, e.getData());
    }
  }
}

async function assets(v, progress, log) {
  const ai = v.assetIndex;
  if (!ai) return;
  const idxFile = path.join(ROOT, 'assets', 'indexes', ai.id + '.json');
  await fetchAll('Asset index', [{ url: ai.url, dest: idxFile, sha1: ai.sha1, size: ai.size }], progress, log);
  const idx = await readJson(idxFile, { objects: {} });
  const jobs = [];
  const legacy = idx.map_to_resources || idx.virtual;
  for (const [name, o] of Object.entries(idx.objects || {})) {
    const h = o.hash;
    jobs.push({ url: ASSET_URL + h.slice(0, 2) + '/' + h, dest: path.join(ROOT, 'assets', 'objects', h.slice(0, 2), h), sha1: h, size: o.size, name });
  }
  await fetchAll('Assets', jobs, progress, log, 24);
  if (legacy) { // เวอร์ชันเก่ามาก ต้อง copy เป็นไฟล์ชื่อจริง
    const vdir = path.join(ROOT, idx.map_to_resources ? 'resources' : path.join('assets', 'virtual', ai.id));
    for (const j of jobs) { const out = path.join(vdir, j.name); if (!exists(out)) { await fsp.mkdir(path.dirname(out), { recursive: true }); await fsp.copyFile(j.dest, out); } }
    return vdir;
  }
}

// ---------------- ตรวจมอดก่อนเปิด (ไม่บล็อก แค่เตือน) ----------------
function scanMods(gameDir, mc) {
  const dir = path.join(gameDir, 'mods');
  const ids = new Map(); const warn = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.jar')); } catch { return warn; }
  for (const f of files) {
    // ชื่อไฟล์บอกเวอร์ชันเกมคนละตัว เช่น +1.20.4 / -mc1.19.2
    const m = f.match(/(?:\+|[-_]mc|mc)(1\.\d{1,2}(?:\.\d{1,2})?)(?![\d])/i);
    if (m && m[1] !== mc && !mc.startsWith(m[1] + '.') && m[1] !== mc.replace(/\.0$/, '')) warn.push(`มอด ${f} น่าจะเป็นของ Minecraft ${m[1]} (instance นี้ ${mc})`);
    let mid = [];
    try {
      const z = new AdmZip(path.join(dir, f));
      const toml = (z.getEntry('META-INF/mods.toml') || z.getEntry('META-INF/neoforge.mods.toml'))?.getData().toString('utf8');
      if (toml) {
        let inMods = false;
        for (const line of toml.split(/\r?\n/)) {
          const t = line.trim();
          if (t.startsWith('[')) inMods = /^\[\[\s*mods\s*\]\]/.test(t);
          const mm = inMods && t.match(/^modId\s*=\s*["']([^"']+)["']/);
          if (mm) mid.push(mm[1]);
        }
      }
      const fab = z.getEntry('fabric.mod.json')?.getData().toString('utf8');
      if (!mid.length && fab) { try { const id = JSON.parse(fab).id; if (id) mid.push(id); } catch {} }
    } catch {}
    for (const id of mid) { if (!ids.has(id)) ids.set(id, []); ids.get(id).push(f); }
  }
  for (const [id, fl] of ids) if (fl.length > 1) warn.push(`มอดซ้ำ "${id}": ${fl.join(' , ')} — เกมจะแครช ต้องลบอันใดอันหนึ่ง`);
  return warn;
}

// ---------------- เปิดเกม ----------------
async function launch({ inst, gameDir, auth, ramMb, javaPath, extraArgs, appVersion, progress, log, signal, prepareMods }) {
  SIGNAL = signal || null;
  PREFER_JAVA = javaPath || '';
  await fsp.mkdir(gameDir, { recursive: true });
  const versionId = await ensureLoader(inst, progress, log);
  const v = await readVersion(versionId);
  log('เวอร์ชันที่ใช้: ' + versionId);

  const java = (await resolveJava(v.javaVersion?.component, v.javaVersion?.majorVersion, progress, log)).javaw;
  log('Java: ' + java);

  // jar ของเวอร์ชัน (Forge ต้องเป็นชื่อ <id>.jar เพื่อให้ ignoreList ทำงาน)
  const parentJar = path.join(ROOT, 'versions', v.jarFrom, v.jarFrom + '.jar');
  const jar = path.join(ROOT, 'versions', versionId, versionId + '.jar');
  if (jar !== parentJar && (await size(jar)) !== (await size(parentJar))) await fsp.copyFile(parentJar, jar);

  progress({ stage: 'check', text: 'กำลังตรวจไฟล์เกม...' });
  const { cp, natives, libDir } = await libraries(v, progress, log);
  const nativesDir = path.join(ROOT, 'natives', versionId);
  if (natives.length) await extractNatives(natives, nativesDir); else await fsp.mkdir(nativesDir, { recursive: true });
  const legacyAssets = await assets(v, progress, log);

  let logArg = null;
  const lg = v.logging?.client;
  if (lg?.file) {
    const f = path.join(ROOT, 'assets', 'log_configs', lg.file.id);
    await fetchAll('Log config', [{ url: lg.file.url, dest: f, sha1: lg.file.sha1, size: lg.file.size }], progress, log);
    logArg = lg.argument.replace('${path}', f);
  }

  checkCancel();
  if (prepareMods) await prepareMods();
  checkCancel();

  const sep = ';';
  const classpath = [...cp, jar].join(sep);
  const fields = {
    natives_directory: nativesDir, launcher_name: 'nexia-launcher', launcher_version: appVersion,
    classpath, classpath_separator: sep, library_directory: libDir, version_name: versionId,
    auth_player_name: auth.name, auth_uuid: auth.uuid, auth_access_token: auth.access_token, auth_session: auth.access_token,
    auth_xuid: auth.meta?.xuid || '0', clientid: auth.client_token || '0', user_type: 'msa', user_properties: '{}',
    version_type: v.type || 'release', game_directory: gameDir,
    assets_root: path.join(ROOT, 'assets'), game_assets: legacyAssets || path.join(ROOT, 'assets'),
    assets_index_name: v.assetIndex?.id || v.assets || inst.mc_version,
  };
  const sub = (s) => String(s).replace(/\$\{(\w+)\}/g, (m, k) => (k in fields ? fields[k] : m));
  const flat = (list) => {
    const out = [];
    for (const a of list || []) {
      if (typeof a === 'string') out.push(sub(a));
      else if (a && allowed(a.rules)) (Array.isArray(a.value) ? a.value : [a.value]).forEach((x) => out.push(sub(x)));
    }
    return out;
  };

  const ram = Math.max(1024, Number(ramMb) || 4096);
  let jvm = [`-Xmx${ram}M`, `-Xms${Math.min(1024, ram)}M`, '-XX:+UseG1GC', '-XX:+UnlockExperimentalVMOptions', '-XX:G1NewSizePercent=20',
    '-XX:G1ReservePercent=20', '-XX:MaxGCPauseMillis=50', '-XX:G1HeapRegionSize=32M'];
  if (extraArgs) jvm.push(...extraArgs.split(/\s+/).filter(Boolean));
  if (logArg) jvm.push(logArg);
  if (v.arguments?.jvm) jvm.push(...flat(v.arguments.jvm));
  else jvm.push(`-Djava.library.path=${nativesDir}`, '-cp', classpath);
  const game = v.arguments?.game ? flat(v.arguments.game) : sub(v.minecraftArguments || '').split(' ').filter(Boolean);

  // คำสั่งยาวเกิน Windows (32k) → ย้าย jvm args ไปไว้ในไฟล์ @argfile (ไม่มี token ในนั้น)
  let jvmFinal = jvm;
  if ([...jvm, ...game].join(' ').length > 30000 && (v.javaVersion?.majorVersion || 8) >= 9) {
    const af = path.join(ROOT, 'natives', versionId + '.args');
    await fsp.writeFile(af, jvm.map((a) => '"' + a.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join('\n'));
    jvmFinal = ['@' + af];
  }
  const args = [...jvmFinal, v.mainClass, ...game];

  progress({ stage: 'launch', text: 'กำลังเปิด Minecraft...', percent: 1 });
  log(`เปิดเกม: ${v.mainClass} · RAM ${ram} MB · ${cp.length} libraries`);
  const child = spawn(java, args, { cwd: gameDir, detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false });
  await new Promise((res, rej) => { child.once('spawn', res); child.once('error', (e) => rej(new Error('เปิด Java ไม่ได้: ' + e.message))); });
  return { child, versionId };
}

// หาสาเหตุแครช
function crashInfo(gameDir, since) {
  const out = {};
  const pick = (dir, re) => {
    try {
      return fs.readdirSync(dir).filter((f) => re.test(f)).map((f) => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs }))
        .filter((x) => x.t >= since - 2000).sort((a, b) => b.t - a.t)[0]?.f || null;
    } catch { return null; }
  };
  out.report = pick(path.join(gameDir, 'crash-reports'), /\.txt$/);
  out.hs = pick(gameDir, /^hs_err_pid.*\.log$/);
  if (out.report) {
    try {
      const t = fs.readFileSync(out.report, 'utf8');
      out.description = (t.match(/^Description:\s*(.+)$/m) || [])[1];
      out.cause = (t.match(/^\s*(?:Caused by: )?([\w.$]+(?:Exception|Error)[^\r\n]*)/m) || [])[1];
    } catch {}
  }
  return out;
}

module.exports = { launch, crashInfo, scanMods, ROOT, NEXIA_DIR, RUNTIME };

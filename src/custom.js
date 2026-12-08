// Instance ที่ผู้เล่นสร้างเอง (Custom) — เก็บในเครื่องผู้เล่นเท่านั้น มอดเป็นไฟล์ปกติ (ไม่เข้ารหัส)
// ส่งออก/นำเข้าเป็นไฟล์ .nxpack (zip): nxpack.json + overrides/ · มอดจาก Modrinth ส่งเป็นลิงก์ (เพื่อนเปิดแล้วโหลดเอง)
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const mc = require('./minecraft');
const extras = require('./extras');

const ROOT = path.join(mc.NEXIA_DIR, 'custom');
const META = 'nexia-custom.json';
const LOADERS = ['vanilla', 'fabric', 'forge', 'neoforge'];
const KIND_DIRS = ['mods', 'resourcepacks', 'shaderpacks'];

const newId = () => 'c_' + crypto.randomBytes(6).toString('hex');
const cleanName = (n) => String(n || '').replace(/[\x00-\x1f<>]/g, '').trim().slice(0, 48);
const okVer = (v) => /^[0-9A-Za-z._+-]{1,40}$/.test(String(v || ''));

async function readJson(f, fb = null) { try { return JSON.parse(await fsp.readFile(f, 'utf8')); } catch { return fb; } }
async function writeJson(f, d) { await fsp.mkdir(path.dirname(f), { recursive: true }); await fsp.writeFile(f + '.tmp', JSON.stringify(d, null, 2)); await fsp.rename(f + '.tmp', f); }

function validate(o) {
  const name = cleanName(o.name);
  if (!name) throw new Error('ใส่ชื่อ instance ก่อน');
  if (!okVer(o.mc_version)) throw new Error('เลือกเวอร์ชัน Minecraft ก่อน');
  const loader = LOADERS.includes(o.loader) ? o.loader : 'vanilla';
  if (loader !== 'vanilla' && !okVer(o.loader_version)) throw new Error('เลือกเวอร์ชัน loader ก่อน');
  const ram = Math.min(65536, Math.max(1024, Math.round(Number(o.ram_mb) || 4096)));
  return { name, mc_version: o.mc_version, loader, loader_version: loader === 'vanilla' ? '' : o.loader_version, ram_mb: ram, description: String(o.description || '').slice(0, 300) };
}

// รูปแบนเนอร์ / ไอคอนของ instance (เก็บเป็นไฟล์ในโฟลเดอร์ instance)
const IMG = { banner: 'nexia-banner.webp', icon: 'nexia-icon.webp' };
const VID = ['nexia-banner.mp4', 'nexia-banner.webm'];
const VID_MAX = 30 * 1048576;
async function imgUrl(id, kind) {
  if (kind === 'banner') for (const v of VID) {
    const f = path.join(mc.instanceDir(id), v);
    try { const st = await fsp.stat(f); return require('url').pathToFileURL(f).href + '?t=video&v=' + Math.round(st.mtimeMs); } catch {}
  }
  try { const b = await fsp.readFile(path.join(mc.instanceDir(id), IMG[kind])); return 'data:image/webp;base64,' + b.toString('base64'); } catch { return ''; }
}
async function setImage(id, kind, dataUrl) {
  await get(id);
  if (!IMG[kind]) throw new Error('ประเภทรูปไม่ถูกต้อง');
  const f = path.join(mc.instanceDir(id), IMG[kind]);
  if (kind === 'banner') for (const v of VID) await fsp.rm(path.join(mc.instanceDir(id), v), { force: true }).catch(() => {});
  if (!dataUrl) { await fsp.rm(f, { force: true }); return ''; }
  const m = String(dataUrl).match(/^data:image\/webp;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error('ไฟล์รูปไม่ถูกต้อง');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 5 * 1048576) throw new Error('รูปใหญ่เกิน 5 MB');
  if (buf.subarray(0, 4).toString('latin1') !== 'RIFF' || buf.subarray(8, 12).toString('latin1') !== 'WEBP') throw new Error('ไฟล์รูปไม่ถูกต้อง');
  await fsp.writeFile(f + '.tmp', buf); await fsp.rename(f + '.tmp', f);
  return dataUrl;
}

// แบนเนอร์วิดีโอ (MP4 / WebM ไม่เกิน 30 MB) — ตรวจหัวไฟล์ว่าเป็นวิดีโอจริง
async function setVideo(id, buf, type) {
  await get(id);
  const b = Buffer.from(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf || []);
  if (!b.length) throw new Error('ไฟล์วิดีโอว่าง');
  if (b.length > VID_MAX) throw new Error('วิดีโอใหญ่เกิน 30 MB');
  const mp4 = b.subarray(4, 8).toString('latin1') === 'ftyp', webm = b.readUInt32BE(0) === 0x1a45dfa3;
  if (!(mp4 && /mp4/.test(type)) && !(webm && /webm/.test(type))) throw new Error('ไฟล์วิดีโอไม่ถูกต้อง (รองรับ MP4 / WebM)');
  const dir = mc.instanceDir(id), name = mp4 ? VID[0] : VID[1];
  for (const v of VID) await fsp.rm(path.join(dir, v), { force: true }).catch(() => {});
  await fsp.rm(path.join(dir, IMG.banner), { force: true }).catch(() => {});
  await fsp.writeFile(path.join(dir, name + '.tmp'), b); await fsp.rename(path.join(dir, name + '.tmp'), path.join(dir, name));
  return imgUrl(id, 'banner');
}

async function list() {
  let ents = [];
  try { ents = await fsp.readdir(ROOT, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of ents) {
    if (!e.isDirectory() || !mc.isCustom(e.name)) continue;
    const m = await readJson(path.join(ROOT, e.name, META));
    if (m && m.id === e.name) { m.banner_url = await imgUrl(m.id, 'banner'); m.icon_url = await imgUrl(m.id, 'icon'); out.push(m); }
  }
  return out.sort((a, b) => (b.lastPlayed || b.created || 0) - (a.lastPlayed || a.created || 0));
}
const get = async (id) => {
  if (!mc.isCustom(id)) throw new Error('ไม่พบ instance');
  const m = await readJson(path.join(mc.instanceDir(id), META));
  if (!m) throw new Error('ไม่พบ instance');
  return m;
};
async function create(o) {
  const v = validate(o);
  const id = newId();
  const m = { id, ...v, custom: true, created: Date.now(), lastPlayed: 0 };
  const dir = mc.instanceDir(id);
  for (const d of KIND_DIRS) await fsp.mkdir(path.join(dir, d), { recursive: true });
  await writeJson(path.join(dir, META), m);
  return m;
}
async function update(id, o) {
  const m = await get(id);
  const v = validate({ ...m, ...o });
  const next = { ...m, ...v };
  if (o.modpack && typeof o.modpack === 'object') next.modpack = { project: String(o.modpack.project || ''), version: String(o.modpack.version || ''), number: String(o.modpack.number || '').slice(0, 64) };
  delete next.banner_url; delete next.icon_url;
  await writeJson(path.join(mc.instanceDir(id), META), next);
  return next;
}
async function touch(id) { try { const m = await get(id); m.lastPlayed = Date.now(); await writeJson(path.join(mc.instanceDir(id), META), m); } catch {} }
async function remove(id) {
  await get(id);
  const dir = mc.instanceDir(id);
  if (!dir.startsWith(ROOT + path.sep)) throw new Error('path ไม่ถูกต้อง');
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

// ไฟล์ในเครื่อง (รูปแบบเดียวกับ manifest ของ instance เซิร์ฟเวอร์) — ไฟล์ .disabled แสดงเป็นปิดอยู่
async function files(id) {
  const m = await get(id);
  const dir = mc.instanceDir(id);
  const out = [], disabled = [];
  for (const d of ['mods', 'resourcepacks', 'shaderpacks']) {
    const base = path.join(dir, d);
    const walk = async (rel, depth) => {
      let ents = [];
      try { ents = await fsp.readdir(path.join(base, rel), { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) { if (d !== 'mods' && depth < 4) await walk(r, depth + 1); continue; }
        if (d === 'mods' && rel) continue;
        if (/\.(part|tmp)$|\.part-/.test(e.name)) continue;
        const st = await fsp.stat(path.join(base, r)).catch(() => null); if (!st) continue;
        let p = d + '/' + r;
        if (p.endsWith('.disabled')) { p = p.slice(0, -9); disabled.push(p); }
        out.push({ path: p, size: st.size });
      }
    };
    await walk('', 0);
  }
  return { instance: m, files: out.sort((a, b) => a.path.localeCompare(b.path)), disabled };
}
const inside = (id, rel) => {
  const dir = mc.instanceDir(id);
  const full = path.resolve(dir, String(rel || ''));
  if (!full.startsWith(dir + path.sep)) throw new Error('path ไม่ถูกต้อง');
  return full;
};
async function toggle(id, rel, on) {
  const f = inside(id, rel);
  if (on) await fsp.rename(f + '.disabled', f).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  else await fsp.rename(f, f + '.disabled').catch((e) => { if (e.code !== 'ENOENT') throw e; });
  await syncExtras(id);
}
async function del(id, rel) {
  const f = inside(id, rel);
  await fsp.rm(f, { force: true }); await fsp.rm(f + '.disabled', { force: true });
  await syncExtras(id);
}
// ให้รายการคลังเสริมตรงกับไฟล์จริง (ผู้เล่นลบ/ปิดมอดเองในโฟลเดอร์)
async function syncExtras(id) {
  const dir = mc.instanceDir(id);
  const lst = await extras.readList(dir);
  let changed = false;
  for (const x of lst) {
    const f = path.join(dir, x.kind === 'mod' ? 'mods' : x.kind === 'shader' ? 'shaderpacks' : 'resourcepacks', x.file);
    const on = fs.existsSync(f), off = fs.existsSync(f + '.disabled');
    if (!on && !off) { x.gone = true; changed = true; }
    else if (x.enabled !== on) { x.enabled = on; changed = true; }
  }
  if (changed) await extras.writeList(dir, lst.filter((x) => !x.gone));
}
async function addFiles(id, paths) {
  await get(id);
  let n = 0;
  for (const src of paths) {
    const name = path.basename(src);
    const ext = name.toLowerCase().split('.').pop();
    const sub = ext === 'jar' ? 'mods' : ext === 'zip' ? 'resourcepacks' : null;
    if (!sub) continue;
    await fsp.mkdir(path.join(mc.instanceDir(id), sub), { recursive: true });
    await fsp.copyFile(src, path.join(mc.instanceDir(id), sub, name)); n++;
  }
  return n;
}

// ---------- เวอร์ชัน ----------
const cacheJ = new Map();
async function getJ(url) {
  const c = cacheJ.get(url); if (c && Date.now() - c.t < 10 * 60000) return c.j;
  const r = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'NexiaStudio/NexiaLauncher' } });
  if (!r.ok) throw new Error('โหลดรายการเวอร์ชันไม่ได้ (' + r.status + ')');
  const j = await r.json(); cacheJ.set(url, { t: Date.now(), j }); return j;
}
async function mcVersions(snap) {
  const j = await getJ('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
  return j.versions.filter((v) => v.type === 'release' || (snap && v.type === 'snapshot')).map((v) => ({ id: v.id, type: v.type }));
}
async function loaderVersions(loader, mcv) {
  if (!okVer(mcv)) return [];
  if (loader === 'fabric') {
    const j = await getJ(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcv)}`);
    return j.slice(0, 40).map((x) => ({ id: x.loader.version, rec: !!x.loader.stable }));
  }
  if (loader === 'forge') {
    const p = await getJ('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
    const rec = p.promos[mcv + '-recommended'], lat = p.promos[mcv + '-latest'];
    const out = [];
    if (rec) out.push({ id: rec, rec: true });
    if (lat && lat !== rec) out.push({ id: lat, rec: !rec });
    return out;
  }
  if (loader === 'neoforge') {
    // NeoForge: 1.20.1 ใช้ net.neoforged:forge (1.20.1-47.1.x) · 1.20.2+ ใช้ net.neoforged:neoforge
    //   1.21.1 → 21.1.x · 1.21 → 21.0.x · ระบบเลขใหม่ 26.3 → 26.3.0.x · 26.3.1 → 26.3.1.x
    const legacy = mcv === '1.20.1';
    const j = await getJ('https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/' + (legacy ? 'forge' : 'neoforge'));
    let pre;
    if (legacy) pre = '1.20.1-';
    else {
      const old = mcv.match(/^1\.(\d+)(?:\.(\d+))?$/);
      if (old) pre = `${old[1]}.${old[2] || 0}.`;
      else { const parts = mcv.split('.'); if (!/^\d+(\.\d+){1,2}$/.test(mcv)) return []; pre = parts.length === 2 ? mcv + '.0.' : mcv + '.'; }
    }
    const num = (v) => v.replace(/^1\.20\.1-/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
    const cmp = (a, b) => { const x = num(a), y = num(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0); } return 0; };
    const vs = (j.versions || []).filter((v) => v.startsWith(pre) && okVer(v)).sort(cmp);
    const stable = vs.find((v) => !/alpha|beta|rc/i.test(v)) || vs[0];
    return vs.slice(0, 40).map((id) => ({ id, rec: id === stable }));
  }
  return [];
}

// ---------- ส่งออก / นำเข้า .nxpack ----------
const MAX_PACK = 1024 * 1048576;
async function exportPack(id, dest, opt = {}) {
  const m = await get(id);
  const dir = mc.instanceDir(id);
  const ex = (await extras.readList(dir)).filter((x) => x.enabled !== false);
  const viaLink = new Set();
  const modrinth = [];
  for (const x of ex) {
    const sub = x.kind === 'mod' ? 'mods' : x.kind === 'shader' ? 'shaderpacks' : 'resourcepacks';
    if (!fs.existsSync(path.join(dir, sub, x.file))) continue;
    modrinth.push({ project: x.project, version: x.version, kind: x.kind, file: x.file, title: x.title, sha1: x.sha1 || '' });
    viaLink.add(sub + '/' + x.file);
  }
  const z = new AdmZip();
  const addDir = (rel) => {
    const base = path.join(dir, rel);
    if (!fs.existsSync(base)) return;
    const walk = (r) => {
      for (const e of fs.readdirSync(path.join(base, r), { withFileTypes: true })) {
        const rr = r ? r + '/' + e.name : e.name;
        const relp = rel + '/' + rr;
        if (e.isDirectory()) walk(rr);
        else if (!viaLink.has(relp) && !/\.(disabled|part|tmp)$|\.part-/.test(e.name)) z.addLocalFile(path.join(base, rr), 'overrides/' + path.posix.dirname(relp));
      }
    };
    walk('');
  };
  for (const d of ['mods', 'config', 'resourcepacks', 'shaderpacks', 'kubejs', 'defaultconfigs']) addDir(d);
  if (opt.options && fs.existsSync(path.join(dir, 'options.txt'))) z.addLocalFile(path.join(dir, 'options.txt'), 'overrides');
  if (opt.saves) addDir('saves');
  for (const f of [...Object.values(IMG), ...VID]) if (fs.existsSync(path.join(dir, f))) z.addLocalFile(path.join(dir, f), 'overrides');
  const manifest = { format: 1, generator: 'Nexia Launcher', name: m.name, description: m.description || '', mc_version: m.mc_version, loader: m.loader, loader_version: m.loader_version, ram_mb: m.ram_mb, modrinth, exported: Date.now() };
  z.addFile('nxpack.json', Buffer.from(JSON.stringify(manifest, null, 2)));
  await new Promise((res, rej) => z.writeZip(dest, (e) => (e ? rej(e) : res())));
  return { file: dest, mods: modrinth.length, size: (await fsp.stat(dest)).size };
}

async function importPack(file, inst, log = () => {}, progress = () => {}) {
  const st = await fsp.stat(file);
  if (st.size > MAX_PACK) throw new Error('ไฟล์ .nxpack ใหญ่เกินไป');
  const z = new AdmZip(file);
  const mf = z.getEntry('nxpack.json');
  if (!mf) throw new Error('ไม่ใช่ไฟล์ .nxpack ของ Nexia');
  let man; try { man = JSON.parse(mf.getData().toString('utf8')); } catch { throw new Error('ไฟล์ .nxpack เสีย'); }
  if (man.format !== 1) throw new Error('ไฟล์ .nxpack เวอร์ชันนี้ยังไม่รองรับ — อัปเดต Nexia ก่อน');
  const m = await create({ name: man.name, mc_version: man.mc_version, loader: man.loader, loader_version: man.loader_version, ram_mb: man.ram_mb, description: man.description });
  const dir = mc.instanceDir(m.id);
  try {
    // overrides/ → แตกลงโฟลเดอร์ instance (กัน zip-slip, ข้ามไฟล์ที่ไม่ควรมี)
    const ents = z.getEntries().filter((e) => !e.isDirectory && e.entryName.startsWith('overrides/'));
    let total = 0, k = 0;
    for (const e of ents) {
      const rel = e.entryName.slice('overrides/'.length);
      if (!rel || /(^|\/)\.\.(\/|$)|^\/|\\|:/.test(rel)) continue;
      if (!/^(mods|config|resourcepacks|shaderpacks|kubejs|defaultconfigs|saves)\/|^options\.txt$|^nexia-(banner|icon)\.webp$|^nexia-banner\.(mp4|webm)$/.test(rel)) continue;
      if (/\.(exe|bat|cmd|ps1|vbs|msi|dll|scr|lnk)$/i.test(rel)) continue;
      total += e.header.size; if (total > 4 * MAX_PACK) throw new Error('ไฟล์ข้างในใหญ่ผิดปกติ');
      const out = path.resolve(dir, rel);
      if (!out.startsWith(dir + path.sep)) continue;
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await fsp.writeFile(out, e.getData());
      if (++k % 25 === 0) progress({ text: `กำลังแตกไฟล์ ${k}/${ents.length}` });
    }
    // มอด/shader/resource pack จาก Modrinth → โหลดจาก Modrinth (ตรวจ hash)
    const list = Array.isArray(man.modrinth) ? man.modrinth.slice(0, 1000) : [];
    let i = 0;
    for (const x of list) {
      i++;
      progress({ text: `กำลังโหลดจาก Modrinth ${i}/${list.length}: ${String(x.title || x.file || '').slice(0, 40)}`, percent: i / Math.max(1, list.length) });
      try { await extras.install({ gameDir: dir, versionId: String(x.version), inst: m, noDeps: true, log }); }
      catch (e) { log(`⚠ โหลด ${x.title || x.file} ไม่สำเร็จ: ${e.message}`, 'warn'); }
    }
  } catch (e) { await remove(m.id).catch(() => {}); throw e; }
  return m;
}

// ---------- ลงมอดแพคของ Modrinth (.mrpack) เป็น instance ใหม่ ----------
// รูปแบบไฟล์: https://support.modrinth.com/en/articles/8802351-modrinth-modpack-format-mrpack
const MR_LOADERS = { 'fabric-loader': 'fabric', forge: 'forge', neoforge: 'neoforge' };
const MR_HOSTS = /^https:\/\/(cdn\.modrinth\.com|github\.com|raw\.githubusercontent\.com|objects\.githubusercontent\.com|release-assets\.githubusercontent\.com|gitlab\.com)\//i;
async function importMrpack(file, meta = {}, log = () => {}, progress = () => {}) {
  const st = await fsp.stat(file);
  if (st.size > MAX_PACK) throw new Error('ไฟล์มอดแพคใหญ่เกินไป');
  const z = new AdmZip(file);
  const ie = z.getEntry('modrinth.index.json');
  if (!ie) throw new Error('ไม่ใช่ไฟล์มอดแพคของ Modrinth (.mrpack)');
  let idx; try { idx = JSON.parse(ie.getData().toString('utf8')); } catch { throw new Error('ไฟล์มอดแพคเสีย'); }
  if (idx.formatVersion !== 1 || idx.game !== 'minecraft') throw new Error('มอดแพคนี้ยังไม่รองรับ');
  const deps = idx.dependencies || {};
  if (!deps.minecraft) throw new Error('มอดแพคไม่ได้ระบุเวอร์ชัน Minecraft');
  if (deps['quilt-loader']) throw new Error('มอดแพคนี้ใช้ Quilt — Nexia ยังไม่รองรับ Quilt');
  const lk = Object.keys(MR_LOADERS).find((k) => deps[k]);
  const loader = lk ? MR_LOADERS[lk] : 'vanilla';
  const m = await create({
    name: String(meta.title || idx.name || 'Modpack').slice(0, 48), mc_version: String(deps.minecraft),
    loader, loader_version: lk ? String(deps[lk]) : '', ram_mb: 6144,
    description: String(idx.summary || (meta.number ? 'มอดแพค ' + meta.number : '')).slice(0, 300),
  });
  const dir = mc.instanceDir(m.id);
  const okRel = (rel) => rel && !/(^|\/)\.\.(\/|$)|^\/|\\|:/.test(rel) && !/\.(exe|bat|cmd|ps1|vbs|msi|scr|lnk)$/i.test(rel);
  const failed = [];
  try {
    // 1) ไฟล์ที่ต้องโหลด (มอด/shader/resource pack) — ตรวจ sha1, ลองทุกลิงก์ที่ให้มา
    const files = (Array.isArray(idx.files) ? idx.files : []).filter((f) => f && f.env?.client !== 'unsupported' && okRel(String(f.path || '').replace(/\\/g, '/')));
    if (files.length > 3000) throw new Error('มอดแพคนี้มีไฟล์เยอะผิดปกติ');
    let done = 0, i = 0;
    const work = async () => {
      while (i < files.length) {
        const f = files[i++];
        const rel = String(f.path).replace(/\\/g, '/');
        const out = path.resolve(dir, rel);
        if (!out.startsWith(dir + path.sep)) { done++; continue; }
        const urls = (f.downloads || []).filter((u) => MR_HOSTS.test(u));
        let ok = false, last = '';
        for (const u of urls) {
          try { await extras.dl(u, out, { size: f.fileSize, sha1: f.hashes?.sha1, label: path.basename(rel), log }); ok = true; break; }
          catch (e) { if (e.cancelled) throw e; last = e.message; }
        }
        if (!ok) { failed.push(rel); log(`⚠ โหลด ${path.basename(rel)} ไม่สำเร็จ: ${last || 'ไม่มีลิงก์ที่เชื่อถือได้'}`, 'warn'); }
        done++;
        progress({ text: `กำลังลงมอดแพค ${done}/${files.length}: ${path.basename(rel).slice(0, 40)}`, percent: done / Math.max(1, files.length) });
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, files.length) }, work));
    // 2) overrides/ แล้วตามด้วย client-overrides/ (ทับกันได้)
    for (const pre of ['overrides/', 'client-overrides/']) {
      const ents = z.getEntries().filter((e) => !e.isDirectory && e.entryName.startsWith(pre));
      let total = 0, k = 0;
      for (const e of ents) {
        const rel = e.entryName.slice(pre.length);
        if (!okRel(rel)) continue;
        total += e.header.size; if (total > 4 * MAX_PACK) throw new Error('ไฟล์ข้างในใหญ่ผิดปกติ');
        const out = path.resolve(dir, rel);
        if (!out.startsWith(dir + path.sep)) continue;
        await fsp.mkdir(path.dirname(out), { recursive: true });
        await fsp.writeFile(out, e.getData());
        if (++k % 40 === 0) progress({ text: `กำลังแตกไฟล์มอดแพค ${k}/${ents.length}` });
      }
    }
  } catch (e) { await remove(m.id).catch(() => {}); throw e; }
  if (meta.project) await update(m.id, { modpack: { project: meta.project, version: meta.version, number: meta.number } }).catch(() => {});
  return { m, failed };
}

module.exports = { importMrpack, setVideo, setImage,  list, get, create, update, touch, remove, files, toggle, del, addFiles, syncExtras, mcVersions, loaderVersions, exportPack, importPack };

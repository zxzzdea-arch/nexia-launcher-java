// คลังของเสริมจาก Modrinth — ผู้เล่นลงมอด / shader / resource pack เพิ่มเองได้ต่อ instance
// ไฟล์มอดเสริมเก็บใน <instance>/.nexia-extras/mods (ไม่โดนระบบซิงก์ลบ) แล้วก๊อปลง mods/ ตอนกดเล่น
// shader → shaderpacks/  ·  resource pack → resourcepacks/
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { download } = require('./minecraft');

const API = 'https://api.modrinth.com/v2';
const UA = 'NexiaStudio/NexiaLauncher (nexiateam.site)';
const KINDS = { mod: 'mods', shader: 'shaderpacks', resourcepack: 'resourcepacks' };

const extrasDir = (gameDir) => path.join(gameDir, '.nexia-extras');
const listFile = (gameDir) => path.join(extrasDir(gameDir), 'extras.json');

async function get(p) {
  const r = await fetch(API + p, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
  if (r.status === 404) throw new Error('ไม่พบใน Modrinth');
  if (r.status === 429) throw new Error('Modrinth ให้รอสักครู่ (ค้นหาถี่เกินไป)');
  if (!r.ok) throw new Error('เชื่อมต่อ Modrinth ไม่ได้ (' + r.status + ')');
  return r.json();
}
const q = (o) => Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => k + '=' + encodeURIComponent(typeof v === 'string' ? v : JSON.stringify(v))).join('&');
const loaderOf = (inst) => String(inst.loader || '').toLowerCase();

// แปลงลิงก์ modrinth.com/mod/<slug> → slug
function parseLink(s) {
  const m = String(s || '').trim().match(/^(?:https?:\/\/)?(?:www\.)?modrinth\.com\/(mod|shader|resourcepack|plugin|datapack|modpack)\/([A-Za-z0-9_.-]{2,64})/i);
  return m ? m[2] : null;
}

async function search({ kind, query, inst, offset = 0 }) {
  if (!KINDS[kind]) throw new Error('ประเภทไม่ถูกต้อง');
  const slug = parseLink(query);
  if (slug) {
    const p = await get('/project/' + encodeURIComponent(slug));
    return { hits: [slim(p)], total: 1 };
  }
  const facets = [['project_type:' + kind]];
  if (inst.mc_version) facets.push(['versions:' + inst.mc_version]);
  if (kind === 'mod' && loaderOf(inst)) facets.push(['categories:' + loaderOf(inst)]);
  const r = await get('/search?' + q({ query: query || '', facets, limit: 20, offset: Math.max(0, offset | 0), index: query ? 'relevance' : 'downloads' }));
  return { hits: (r.hits || []).map(slim), total: r.total_hits || 0 };
}
function slim(p) {
  return {
    id: p.project_id || p.id, slug: p.slug, title: p.title, desc: p.description,
    icon: p.icon_url || '', downloads: p.downloads || 0, kind: p.project_type,
    author: p.author || '', categories: p.categories || p.display_categories || [],
  };
}

// รุ่นที่ใช้กับ instance นี้ได้ — อันแรกที่เป็น release คือ "แนะนำ"
async function versions({ id, kind, inst }) {
  const opt = { game_versions: inst.mc_version ? [inst.mc_version] : null };
  if (kind === 'mod' && loaderOf(inst)) opt.loaders = [loaderOf(inst)];
  let list = await get('/project/' + encodeURIComponent(id) + '/version?' + q(opt));
  const ok = list.length > 0;
  if (!ok) list = (await get('/project/' + encodeURIComponent(id) + '/version')).slice(0, 15); // ไม่มีรุ่นที่ตรง → แสดงทั้งหมดพร้อมเตือน
  const rec = ok ? (list.find((v) => v.featured && v.version_type === 'release') || list.find((v) => v.version_type === 'release') || list[0]) : null;
  return {
    compatible: ok,
    recommended: rec?.id || null,
    list: list.slice(0, 30).map((v) => ({
      id: v.id, name: v.name, number: v.version_number, type: v.version_type,
      games: v.game_versions || [], loaders: v.loaders || [], date: v.date_published,
      size: (v.files.find((f) => f.primary) || v.files[0])?.size || 0,
    })),
  };
}

async function readList(gameDir) {
  try { const j = JSON.parse(await fsp.readFile(listFile(gameDir), 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; }
}
async function writeList(gameDir, list) {
  await fsp.mkdir(extrasDir(gameDir), { recursive: true });
  const f = listFile(gameDir);
  await fsp.writeFile(f + '.tmp', JSON.stringify(list, null, 2));
  await fsp.rename(f + '.tmp', f);
}
// instance Custom: มอดอยู่ใน mods/ ตรง ๆ (ไม่ซ่อน) · instance เซิร์ฟเวอร์: เก็บแยกใน .nexia-extras แล้วก๊อปตอนกดเล่น
const isCustomDir = (gameDir) => fs.existsSync(path.join(gameDir, 'nexia-custom.json'));
const fileOf = (gameDir, x) => x.kind === 'mod' && !isCustomDir(gameDir) ? path.join(extrasDir(gameDir), 'mods', x.file) : path.join(gameDir, KINDS[x.kind], x.file);
const safeName = (n) => /^[^\\/:*?"<>|\x00-\x1f]{1,180}$/.test(n) && !/^\.+$/.test(n);

async function sha512(file) {
  return new Promise((res, rej) => { const h = crypto.createHash('sha512'); fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });
}

// ติดตั้งรุ่นที่เลือก (+ มอดที่ต้องใช้ร่วม ที่ยังไม่มี)
async function install({ gameDir, versionId, inst, haveIds = [], noMods = false, noDeps = false, log = () => {}, depth = 0 }) {
  const v = await get('/version/' + encodeURIComponent(versionId));
  const p = await get('/project/' + encodeURIComponent(v.project_id));
  const kind = p.project_type;
  if (!KINDS[kind]) throw new Error('ลงได้เฉพาะ มอด / shader / resource pack');
  if (kind === 'mod' && noMods) throw new Error('ปิดเกมก่อนแล้วค่อยลงมอด (shader / resource pack ลงตอนเปิดเกมได้)');
  const f = v.files.find((x) => x.primary) || v.files[0];
  if (!f) throw new Error('รุ่นนี้ไม่มีไฟล์');
  if (!/^https:\/\/cdn\.modrinth\.com\//.test(f.url)) throw new Error('ลิงก์ไฟล์ไม่ใช่ของ Modrinth');
  if (!safeName(f.filename) || (kind === 'mod' && !/\.jar$/i.test(f.filename)) || (kind !== 'mod' && !/\.zip$/i.test(f.filename))) throw new Error('ชื่อไฟล์ไม่ถูกต้อง: ' + f.filename);
  if (f.size > 300 * 1048576) throw new Error('ไฟล์ใหญ่เกินไป');

  const list = await readList(gameDir);
  const old = list.find((x) => x.project === p.id);
  const item = { project: p.id, slug: p.slug, title: p.title, icon: p.icon_url || '', kind, version: v.id, number: v.version_number, file: f.filename, size: f.size, sha1: f.hashes?.sha1 || '', enabled: true, added: Date.now(), ids: [] };
  const dest = fileOf(gameDir, item);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part-' + crypto.randomBytes(4).toString('hex');
  try {
    await download(f.url, tmp, { 'User-Agent': UA }, { size: f.size, sha1: f.hashes?.sha1, label: f.filename, log });
    if (f.hashes?.sha512 && (await sha512(tmp)) !== f.hashes.sha512) throw new Error('ไฟล์ที่โหลดมาไม่ตรงกับ Modrinth');
    if (old) for (const o of [fileOf(gameDir, old), fileOf(gameDir, old) + '.disabled']) { if (o !== dest) await fsp.rm(o, { force: true }).catch(() => {}); }
    await fsp.rename(tmp, dest);
  } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
  if (kind === 'mod') { try { item.ids = require('./vault').modInfo(dest).ids || []; } catch {} }
  const next = (await readList(gameDir)).filter((x) => x.project !== p.id);
  next.push(item);
  await writeList(gameDir, next);
  log(`✓ ลง${kind === 'mod' ? 'มอด' : kind === 'shader' ? ' shader' : ' resource pack'} ${p.title} ${v.version_number}`, 'ok');

  // มอดที่ต้องใช้ร่วม (required) → ลงให้ด้วยถ้ายังไม่มี
  const added = [item.title];
  if (kind === 'mod' && depth < 2 && !noDeps) {
    const have = new Set([...haveIds, ...next.flatMap((x) => [x.slug, ...(x.ids || [])])].map((s) => String(s).toLowerCase()));
    for (const d of v.dependencies || []) {
      if (d.dependency_type !== 'required' || !d.project_id) continue;
      if (next.some((x) => x.project === d.project_id)) continue;
      try {
        const dp = await get('/project/' + encodeURIComponent(d.project_id));
        if (have.has(String(dp.slug).toLowerCase()) || have.has(String(dp.slug).replace(/-/g, '_').toLowerCase())) continue;
        const dv = d.version_id ? { recommended: d.version_id } : await versions({ id: d.project_id, kind: 'mod', inst });
        if (!dv.recommended) { log(`⚠ ${p.title} ต้องใช้ ${dp.title} แต่หารุ่นที่ตรงไม่เจอ`, 'warn'); continue; }
        const r = await install({ gameDir, versionId: dv.recommended, inst, haveIds, noMods, log, depth: depth + 1 });
        added.push(...r.added);
      } catch (e) { log(`⚠ ลงมอดที่ต้องใช้ร่วมไม่สำเร็จ: ${e.message}`, 'warn'); }
    }
  }
  return { item, added };
}

async function setEnabled(gameDir, project, on) {
  const list = await readList(gameDir);
  const x = list.find((i) => i.project === project); if (!x) throw new Error('ไม่พบรายการนี้');
  if (x.kind !== 'mod' || isCustomDir(gameDir)) {
    // shader/resource pack (และมอดของ Custom): ปิด = เปลี่ยนชื่อไฟล์ให้เกมไม่เห็น
    const a = fileOf(gameDir, x), b = a + '.disabled';
    try { on ? await fsp.rename(b, a) : await fsp.rename(a, b); }
    catch (e) { if (/EBUSY|EPERM|EACCES/.test(e.code)) throw new Error('ไฟล์นี้เกมใช้อยู่ — ปิดใช้งานในเกมก่อน (ตั้งค่า → Shader/Resource Packs) แล้วลองใหม่'); }
  }
  x.enabled = !!on;
  await writeList(gameDir, list);
}
async function remove(gameDir, project) {
  const list = await readList(gameDir);
  const x = list.find((i) => i.project === project); if (!x) return;
  for (const f of [fileOf(gameDir, x), fileOf(gameDir, x) + '.disabled']) {
    try { await fsp.rm(f, { force: true }); }
    catch (e) { if (/EBUSY|EPERM|EACCES/.test(e.code)) throw new Error('ไฟล์นี้เกมใช้อยู่ — ปิดใช้งานในเกมก่อนแล้วค่อยลบ'); }
  }
  await writeList(gameDir, list.filter((i) => i !== x));
}

// สถานะ: รายการของเสริม + ไฟล์ใน shaderpacks/resourcepacks ที่ไม่ได้มาจากแอดมินหรือคลัง
async function state(gameDir, adminPaths) {
  const list = await readList(gameDir);
  const cust = isCustomDir(gameDir);
  for (const x of list) { try { await fsp.access(fileOf(gameDir, x) + ((x.kind !== 'mod' || cust) && !x.enabled ? '.disabled' : '')); x.missing = false; } catch { x.missing = true; } }
  const known = new Set([...adminPaths, ...list.filter((x) => x.kind !== 'mod').map((x) => KINDS[x.kind] + '/' + x.file)].map((s) => s.toLowerCase()));
  const loose = [];
  for (const d of ['shaderpacks', 'resourcepacks']) {
    let ents = [];
    try { ents = await fsp.readdir(path.join(gameDir, d), { withFileTypes: true }); } catch {}
    for (const e of ents) {
      const rel = d + '/' + e.name;
      if (/\.(disabled|part)$|\.part-/i.test(e.name) || known.has(rel.toLowerCase())) continue;
      if (e.isFile() || e.isDirectory()) loose.push(rel);
    }
  }
  return { list, loose };
}

// ตอนกดเล่น: ก๊อปมอดเสริมที่เปิดใช้งานลง mods/
async function materialize(gameDir, log = () => {}) {
  const list = (await readList(gameDir)).filter((x) => x.kind === 'mod' && x.enabled);
  const dir = path.join(gameDir, 'mods');
  await fsp.mkdir(dir, { recursive: true });
  let n = 0;
  for (const x of list) {
    try { await fsp.copyFile(fileOf(gameDir, x), path.join(dir, 'zz-extra-' + crypto.randomBytes(4).toString('hex') + '.jar')); n++; }
    catch { log(`⚠ ไม่พบไฟล์มอดเสริม ${x.title} — ลองลงใหม่ในคลังเสริม`, 'warn'); }
  }
  return n;
}

module.exports = { search, versions, install, setEnabled, remove, state, materialize, readList, writeList, parseLink, isCustomDir };

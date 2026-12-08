const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const mc = require('./minecraft');
mc.setTokenProvider(() => require('./auth').token());
const game = require('./game');
const auth = require('./auth');
const vault = require('./vault');
const javaMod = require('./java');
const custom = require('./custom');
const { Presence } = require('./discord');
const { DISCORD_CLIENT_ID, DISCORD_LOGO_URL } = require('./config');
const LOGO = DISCORD_LOGO_URL || 'nexia';

let win;
const busy = new Set();
const games = new Map(); // id → { child, since }
const preps = new Map(); // id → AbortController (กำลังเตรียม)
const launcherLog = [];

// ---------- settings ----------
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const readSettings = () => { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; } };
const writeSettings = (s) => { const f = settingsFile(); fs.writeFileSync(f + '.tmp', JSON.stringify(s, null, 2)); fs.renameSync(f + '.tmp', f); };
const DEFAULTS = { defaultRam: 0, ramOverrides: {}, javaPath: '', minimizeOnPlay: true, javaArgs: '', discordRpc: true, disabledMods: {}, javaOverrides: {}, lang: 'th', accent: '#ffffff', tone: 'dark' };
const getSettings = () => ({ ...DEFAULTS, ...readSettings() });

// ---------- log ----------
// ส่งข้อความไปหน้าจอแบบปลอดภัย (หน้าต่างถูกปิด/กำลังโหลดใหม่ → ข้ามไป ไม่ error)
function send(ch, ...a) { try { if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(ch, ...a); } catch {} }
function log(line, level = 'info', id = null) {
  const e = { t: Date.now(), level, id, line: String(line) };
  launcherLog.push(e);
  if (launcherLog.length > 3000) launcherLog.splice(0, launcherLog.length - 3000);
  send('log', e);
}

// ---------- Discord status ----------
const rpc = new Presence(DISCORD_CLIENT_ID, (l, lv) => log(l, lv));
const appStart = Date.now();
const P = { view: 'home', id: null, prep: null, playing: null, insts: new Map() };
const cap = (x) => (x ? x[0].toUpperCase() + x.slice(1) : '');
function updatePresence() {
  const inst = (id) => P.insts.get(id);
  const art = (i) => (i?.icon_url
    ? { largeImageKey: i.icon_url, largeImageText: i.name, smallImageKey: LOGO, smallImageText: 'Nexia Launcher' }
    : { largeImageKey: LOGO, largeImageText: i ? i.name : 'Nexia Launcher' });
  let a;
  if (P.playing && inst(P.playing.id)) {
    const i = inst(P.playing.id);
    a = i.custom
      ? { details: `กำลังเล่น ${i.name}`, state: `Custom instance · Minecraft ${i.mc_version} ${cap(i.loader)}`, startTimestamp: P.playing.since, ...art(i) }
      : { details: `กำลังเล่น ${i.name}`, state: `เซิร์ฟเวอร์ · Minecraft ${i.mc_version} · ${cap(i.loader)}`, startTimestamp: P.playing.since, ...art(i) };
  } else if (P.prep && inst(P.prep.id)) {
    const i = inst(P.prep.id);
    a = { details: `กำลังเตรียม ${i.name}`, state: P.prep.pct != null ? `อัปเดต ${P.prep.pct}%` : 'กำลังติดตั้ง...', startTimestamp: appStart, ...art(i) };
  } else if (P.view === 'instance' && inst(P.id)) {
    const i = inst(P.id);
    a = { details: `กำลังดู ${i.name}`, state: i.custom ? 'Custom instance · Nexia Launcher' : 'อยู่ใน Nexia Launcher', startTimestamp: appStart, ...art(i) };
  } else {
    const label = { library: 'กำลังเลือก instance', custom: 'กำลังจัดการ instance ของตัวเอง', settings: 'อยู่ในหน้าตั้งค่า', logs: 'อยู่ในหน้า Log' }[P.view] || 'อยู่ในหน้าหลัก';
    a = { details: label, state: 'Nexia Launcher', startTimestamp: appStart, ...art(null) };
  }
  rpc.set(a);
}

// ---------- ตรวจว่าเกมของ instance ไหนเปิดอยู่ (ดูจาก --gameDir ของ java) ----------
let watching = false;
function listJavaCmdlines() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve([]);
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='javaw.exe' OR Name='java.exe'\" | ForEach-Object { $_.CommandLine }"], { windowsHide: true });
    let out = '';
    ps.stdout.on('data', (d) => (out += d));
    ps.on('close', () => resolve(out.split(/\r?\n/).filter(Boolean)));
    ps.on('error', () => resolve([]));
  });
}
async function watchGame() {
  if (watching || games.size) return; watching = true;
  try {
    const lines = (await listJavaCmdlines()).map((l) => l.toLowerCase().replace(/\//g, '\\'));
    let found = null;
    for (const id of P.insts.keys()) {
      const dir = mc.instanceDir(id).toLowerCase().replace(/\//g, '\\');
      if (lines.some((l) => l.includes(dir))) { found = id; break; }
    }
    const cur = P.playing?.id || null;
    if (found !== cur) {
      P.playing = found ? { id: found, since: Date.now() } : null;
      if (found) log(`เกมเปิดแล้ว: ${P.insts.get(found)?.name}`, 'ok', found); else if (cur) log('เกมปิดแล้ว', 'info', cur);
      send('game:running', found);
      updatePresence();
    }
  } finally { watching = false; }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1240, height: 760, minWidth: 980, minHeight: 620,
    frame: false, backgroundColor: '#09090a', show: false,
    icon: path.join(__dirname, 'renderer', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: !app.isPackaged, spellcheck: false },
  });
  // หน้าจอแอปแครช/ค้าง → โหลดใหม่เอง (เกมที่เปิดอยู่ไม่โดนปิด)
  let reloads = 0;
  win.webContents.on('render-process-gone', (_e, d) => {
    log(`หน้าจอแอปหยุดทำงาน (${d.reason}) — กำลังเปิดใหม่`, 'warn');
    if (reloads++ < 3 && win && !win.isDestroyed()) setTimeout(() => win.reload(), 800);
  });
  win.webContents.on('did-fail-load', (_e, code, desc, _u, isMain) => {
    if (isMain && code !== -3 && reloads++ < 3) { log(`โหลดหน้าจอแอปไม่สำเร็จ (${desc}) — ลองใหม่`, 'warn'); setTimeout(() => win?.reload(), 1000); }
  });
  win.on('unresponsive', () => log('หน้าจอแอปไม่ตอบสนองชั่วคราว', 'warn'));
  // ห้ามเปิดลิงก์/หน้าต่างใหม่ในแอป — ลิงก์ภายนอกเปิดในเบราว์เซอร์
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); } });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // F5 / Ctrl+R = รีเฟรชรายการ (ไม่ให้รีโหลดทั้งหน้า)
  win.webContents.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown') return;
    const k = String(i.key).toLowerCase();
    if (k === 'f5' || ((i.control || i.meta) && k === 'r')) { e.preventDefault(); send('refresh-key'); }
  });
  // คลิกขวา: คัดลอก / วาง / เลือกทั้งหมด
  win.webContents.on('context-menu', (_e, p) => {
    const { Menu } = require('electron');
    const items = [];
    if (!p.isEditable) return; // นอกช่องพิมพ์ไม่มีเมนูคัดลอก
    items.push({ role: 'cut', label: 'ตัด' }, { role: 'copy', label: 'คัดลอก' }, { role: 'paste', label: 'วาง' }, { type: 'separator' }, { role: 'selectAll', label: 'เลือกทั้งหมด' });
    Menu.buildFromTemplate(items).popup({ window: win });
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.on('did-finish-load', () => { if (upd.state !== 'idle') setTimeout(() => send('updater', upd), 1200); });
  win.on('maximize', () => send('maximized', true));
  win.on('unmaximize', () => send('maximized', false));
}

// กันแอปเด้งทั้งตัวจาก error ที่ไม่ได้ดัก — บันทึกลง Log แทน
process.on('uncaughtException', (e) => { try { log('⚠ ข้อผิดพลาดภายใน: ' + (e?.stack || e).toString().split('\n').slice(0, 3).join(' | '), 'error'); } catch {} });
process.on('unhandledRejection', (e) => { try { log('⚠ ข้อผิดพลาดภายใน: ' + String(e?.message || e).slice(0, 300), 'warn'); } catch {} });
app.on('child-process-gone', (_e, d) => { if (d.type !== 'Utility' || d.reason !== 'clean-exit') try { log(`โปรเซส ${d.type} หยุด (${d.reason})`, 'warn'); } catch {} });

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', (_e, argv) => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } offerPacks(argv); });

app.whenReady().then(() => {
  createWindow();
  offerPacks(process.argv.slice(1));
  rpc.setEnabled(getSettings().discordRpc);
  updatePresence();
  setInterval(watchGame, 8000);
  // เผื่อเกม/แอปปิดไม่ปกติ: ลบมอดที่ถอดรหัสค้างไว้ (ถ้าไม่มีเกมเปิดอยู่)
  setTimeout(async () => {
    if ((await listJavaCmdlines()).some((l) => /\.nexia/i.test(l))) return;
    try { for (const d of fs.readdirSync(path.join(mc.NEXIA_DIR, 'instances'))) await vault.wipe(mc.instanceDir(d)); } catch {}
  }, 3000);
  log(`Nexia Launcher v${app.getVersion()} — ${os.type()} ${os.release()}, RAM ${Math.round(os.totalmem() / 1073741824)} GB`);
  setupUpdater();
});

// ---------- อัปเดตลอนเชอร์: เช็กทันทีที่เปิด → ถามกลางจอ → กดอัปเดตค่อยโหลด ----------
let upd = { state: 'idle', current: app.getVersion() };
const sendUpd = (u) => { upd = { ...upd, ...u }; send('updater', upd); };
ipcMain.handle('updater:state', () => upd);
// เทียบเวอร์ชัน a > b ? (1.10.0 > 1.9.9) — ไม่สนส่วน -beta
const verNum = (v) => String(v || '').replace(/^v/, '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0);
function newer(a, b) { const x = verNum(a), y = verNum(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; }
let updater = null;
function setupUpdater() {
  if (!app.isPackaged) return;
  try {
    const { autoUpdater } = require('electron-updater');
    updater = autoUpdater;
    autoUpdater.autoDownload = false;            // ให้ผู้เล่นเลือกก่อน
    autoUpdater.allowDowngrade = false;          // ห้ามอัปย้อนเวอร์ชัน
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('update-available', (i) => { if (!newer(i.version, app.getVersion())) return; log('พบเวอร์ชันใหม่ ' + i.version); sendUpd({ state: 'available', version: i.version, error: '' }); });
    autoUpdater.on('update-not-available', () => { if (upd.state === 'checking') sendUpd({ state: 'idle' }); });
    autoUpdater.on('download-progress', (p) => sendUpd({ state: 'downloading', percent: p.percent, bps: p.bytesPerSecond, transferred: p.transferred, total: p.total }));
    autoUpdater.on('update-downloaded', () => {
      sendUpd({ state: 'ready', percent: 100 });
      if (upd.installNow && !games.size) setTimeout(() => autoUpdater.quitAndInstall(true, true), 900);
    });
    autoUpdater.on('error', (e) => { log('อัปเดตไม่สำเร็จ: ' + e.message, 'warn'); if (upd.state === 'downloading' || upd.installNow) sendUpd({ state: 'error', error: e.message }); });
    // ใช้เซิร์ฟเวอร์ที่เข้าถึงได้ (workers.dev หรือ nexiateam.site)
    let feed = '';
    const useFeed = async () => { const b = await mc.apiBase().catch(() => ''); if (b && b + '/dl/' !== feed) { feed = b + '/dl/'; autoUpdater.setFeedURL({ provider: 'generic', url: feed }); } };
    updater.useFeed = useFeed;
    const check = async () => { if (['downloading', 'ready'].includes(upd.state)) return; await useFeed(); autoUpdater.checkForUpdates().catch(() => {}); };
    check();
    setInterval(check, 30 * 60 * 1000);
  } catch {}
}
// หน้า Launcher Version: ดูเวอร์ชันที่ใช้ + ล่าสุดบนเซิร์ฟเวอร์ แล้วสั่งเช็กอัปเดตใหม่
ipcMain.handle('updater:check', async () => {
  const current = app.getVersion();
  let latest = null, date = null, error = '';
  try {
    const r = await fetch((await mc.apiBase(true)) + '/api/latest?t=' + Date.now(), { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json(); latest = j.version || null; date = j.date || null;
  } catch (e) { error = 'เช็กเวอร์ชันล่าสุดไม่ได้: ' + e.message; }
  if (updater && !['downloading', 'ready'].includes(upd.state)) {
    try { await updater.useFeed?.(); await updater.checkForUpdates(); } catch (e) { if (!error) error = e.message; }
  }
  return { current, latest, date, newer: !!latest && newer(latest, current), packaged: app.isPackaged, error, state: upd };
});
ipcMain.handle('updater:download', async () => {
  if (!updater) throw new Error('อัปเดตได้เฉพาะตัวที่ติดตั้งแล้ว');
  if (!upd.version || !newer(upd.version, app.getVersion())) throw new Error('ใช้เวอร์ชันล่าสุดอยู่แล้ว — อัปย้อนเวอร์ชันไม่ได้');
  sendUpd({ state: 'downloading', percent: 0, installNow: true, error: '' });
  await updater.downloadUpdate();
});
ipcMain.handle('updater:install', () => { if (updater) updater.quitAndInstall(true, true); });
app.on('window-all-closed', () => { for (const g of games.values()) { try { g.child.stdout.destroy(); g.child.stderr.destroy(); g.child.unref(); } catch {} } app.quit(); });
app.on('before-quit', () => { rpc.stop(); });

// ---------- window ----------
ipcMain.on('win', (_e, a) => {
  if (a === 'min') win.minimize();
  else if (a === 'max') win.isMaximized() ? win.unmaximize() : win.maximize();
  else if (a === 'close') win.close();
});

// ---------- system / settings ----------
ipcMain.handle('system:info', () => ({
  discordReady: rpc.configured,
  totalRam: Math.floor(os.totalmem() / 1048576),
  freeRam: Math.floor(os.freemem() / 1048576),
  version: app.getVersion(),
  dataDir: path.join(process.env.APPDATA || os.homedir(), '.nexia'),
}));
ipcMain.handle('settings:get', () => getSettings());
ipcMain.handle('settings:set', (_e, patch) => {
  const s = getSettings();
  for (const k of Object.keys(DEFAULTS)) if (k in patch) s[k] = patch[k];
  writeSettings(s);
  if ('discordRpc' in patch) { rpc.setEnabled(patch.discordRpc); if (patch.discordRpc) updatePresence(); }
  return true;
});
ipcMain.handle('settings:pickJava', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'เลือก java.exe หรือ javaw.exe', filters: [{ name: 'Java', extensions: ['exe'] }], properties: ['openFile'] });
  if (r.canceled) return '';
  const p = javaMod.toJavaw(r.filePaths[0]);
  const t = await javaMod.probe(p);
  if (!t.ok) throw new Error('ไฟล์นี้เปิด Java ไม่ได้: ' + t.error);
  return p;
});
// ---------- Java ----------
ipcMain.handle('java:detect', async () => javaMod.detect());
ipcMain.handle('java:test', async (_e, p) => javaMod.probe(p));
ipcMain.handle('java:reinstall', async () => {
  if (games.size || busy.size) throw new Error('ปิดเกมก่อนแล้วค่อยติดตั้ง Java ใหม่');
  await fs.promises.rm(javaMod.NEXIA_RUNTIME, { recursive: true, force: true });
  log('ลบ Java ของ Nexia แล้ว — จะโหลดใหม่ตอนกดเล่นครั้งถัดไป', 'warn');
});
ipcMain.handle('java:setOverride', (_e, id, p) => {
  const s = readSettings();
  const o = { ...(s.javaOverrides || {}) };
  if (p) o[id] = p; else delete o[id];
  writeSettings({ ...s, javaOverrides: o });
});
// ---------- ล้าง instance (ลบทุกอย่าง โหลดใหม่หมด) ----------
ipcMain.handle('instances:clear', async (_e, id) => {
  if (mc.isCustom(id)) throw new Error('ใช้ปุ่มลบ instance แทน');
  if (games.has(id) || busy.has(id)) throw new Error('ปิดเกม/รอโหลดเสร็จก่อนแล้วค่อยล้าง');
  await vault.removeAll(id);
  await fs.promises.rm(mc.instanceDir(id), { recursive: true, force: true, maxRetries: 3 });
  const s = readSettings();
  const d = { ...(s.disabledMods || {}) }; delete d[id];
  writeSettings({ ...s, disabledMods: d });
  log('ล้าง instance แล้ว — กดเล่นเพื่อโหลดใหม่ทั้งหมด', 'warn', id);
});
// เฝ้าโฟลเดอร์ของเสริม: ไฟล์หาย / ลากไฟล์มาวางเอง → แท็บมอดรีโหลดเอง
let cWatch = null;
ipcMain.handle('content:watch', (_e, id) => {
  if (cWatch) { cWatch(); cWatch = null; }
  if (!id || (!mc.isCustom(id) && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(String(id)))) return false;
  const dir = mc.instanceDir(id);
  // instance เซิร์ฟเวอร์: mods อยู่ในห้องนิรภัย (ไฟล์ใน mods/ โผล่แค่ตอนเล่น) เลยเฝ้าแค่ resource/shader
  const subs = mc.isCustom(id) ? ['mods', 'resourcepacks', 'shaderpacks'] : ['resourcepacks', 'shaderpacks'];
  const ws = []; let t = null;
  const fire = () => { clearTimeout(t); t = setTimeout(() => { if (!win?.isDestroyed()) send('content:changed', id); }, 700); };
  for (const sub of subs) { try { const w = fs.watch(path.join(dir, sub), fire); w.on('error', () => {}); ws.push(w); } catch {} }
  try { const w = fs.watch(dir, (_ev, f) => { if (f && subs.includes(String(f))) fire(); }); w.on('error', () => {}); ws.push(w); } catch {}
  cWatch = () => { clearTimeout(t); for (const w of ws) { try { w.close(); } catch {} } };
  return ws.length > 0;
});
ipcMain.handle('open:path', (_e, p) => {
  if (p !== 'data' && !mc.isCustom(p) && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(String(p || ''))) throw new Error('path ไม่ถูกต้อง');
  const target = p === 'data' ? path.join(process.env.APPDATA || os.homedir(), '.nexia') : mc.instanceDir(p);
  fs.mkdirSync(target, { recursive: true });
  shell.openPath(target);
});

// ---------- account (ล็อกอิน Microsoft ในตัว Nexia) ----------
async function currentAccount() { return auth.readAccount(); }
// เปิดลิงก์ภายนอก — อนุญาตเฉพาะเว็บทางการของ Minecraft / Nexia เท่านั้น
ipcMain.handle('open:url', (_e, u) => {
  if (typeof u === 'string' && /^https:\/\/(www\.)?(minecraft\.net|nexiateam\.site)\//.test(u)) require('electron').shell.openExternal(u);
});
// สกินจริงจาก Mojang (ดึงจากเครื่องผู้เล่น ไม่ผ่านเว็บอื่น) → ส่งเป็น data URL ให้หน้าจอ
ipcMain.handle('skin:get', async () => {
  const acc = auth.readAccount();
  const uuid = String(acc?.uuid || '').replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(uuid)) return null;
  const get = (u) => fetch(u, { signal: AbortSignal.timeout(12000) });
  const r = await get('https://sessionserver.mojang.com/session/minecraft/profile/' + uuid + '?unsigned=true');
  if (!r.ok) throw new Error('ดึงโปรไฟล์จาก Mojang ไม่ได้ (' + r.status + ')');
  const j = await r.json();
  const tp = (j.properties || []).find((x) => x.name === 'textures');
  if (!tp) return { skin: null };
  const tx = JSON.parse(Buffer.from(tp.value, 'base64').toString('utf8')).textures || {};
  const png = async (u) => {
    if (!u || !/^https?:\/\/textures\.minecraft\.net\/texture\/[0-9a-f]+$/i.test(u)) return null;
    const res = await get(u.replace(/^http:/, 'https:'));
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 2e6 || buf.readUInt32BE(0) !== 0x89504e47) return null;
    return 'data:image/png;base64,' + buf.toString('base64');
  };
  return {
    skin: await png(tx.SKIN?.url),
    slim: tx.SKIN?.metadata?.model === 'slim',
    cape: await png(tx.CAPE?.url).catch(() => null),
  };
});
ipcMain.handle('account:get', async () => ({ current: auth.readAccount() }));
ipcMain.handle('account:login', async () => {
  const a = await auth.login(win);
  log('เข้าสู่ระบบเป็น ' + a.name, 'ok');
  return a;
});
ipcMain.handle('account:logout', () => { auth.logout(); log('ออกจากระบบ'); });

// ---------- instances ----------
// ---------- แคชวิดีโอแบนเนอร์ไว้ในเครื่อง: โหลดครั้งเดียว ครั้งต่อไปเปิดจากไฟล์ทันที ----------
const mediaJobs = new Map();
const mediaDir = () => path.join(process.env.APPDATA || os.homedir(), '.nexia', 'cache', 'media');
function cachedVideo(url) {
  if (!/^https:\/\//.test(url) || !/[?&]t=video\b/.test(url)) return null;
  const key = require('crypto').createHash('sha1').update(url).digest('hex').slice(0, 24);
  const base = path.join(mediaDir(), key);
  for (const ext of ['.mp4', '.webm']) if (fs.existsSync(base + ext)) return require('url').pathToFileURL(base + ext).href + '?t=video';
  if (!mediaJobs.has(key)) mediaJobs.set(key, (async () => {
    try {
      await fs.promises.mkdir(mediaDir(), { recursive: true });
      const tmp = base + '.dl';
      await mc.download(url, tmp, {}, { label: 'แบนเนอร์วิดีโอ', retries: 3 });
      const head = Buffer.alloc(8); const fd = await fs.promises.open(tmp, 'r'); await fd.read(head, 0, 8, 0); await fd.close();
      const ext = head.subarray(4, 8).toString('latin1') === 'ftyp' ? '.mp4' : head.readUInt32BE(0) === 0x1a45dfa3 ? '.webm' : null;
      if (!ext) { await fs.promises.rm(tmp, { force: true }); return; }
      await fs.promises.rename(tmp, base + ext);
      // เก็บไม่เกิน ~400MB — ลบไฟล์เก่าสุดก่อน
      const all = (await fs.promises.readdir(mediaDir())).filter((f) => /\.(mp4|webm)$/.test(f));
      const st = await Promise.all(all.map(async (f) => ({ f, ...(await fs.promises.stat(path.join(mediaDir(), f))) })));
      let total = st.reduce((a, x) => a + x.size, 0);
      for (const x of st.sort((a, b) => a.mtimeMs - b.mtimeMs)) { if (total < 400 * 1048576) break; if (x.f.startsWith(key)) continue; await fs.promises.rm(path.join(mediaDir(), x.f), { force: true }).catch(() => {}); total -= x.size; }
      send('media:ready');
    } catch {} finally { mediaJobs.delete(key); }
  })());
  return null;
}
ipcMain.handle('instances:list', async () => {
  const acc = await currentAccount();
  if (!acc) throw new Error('NO_ACCOUNT');
  let data;
  try { data = await mc.api(acc, '/instances'); data.whitelisted = true; }
  catch (e) {
    if (!/NOT_WHITELISTED/.test(e.message)) throw e;
    return { player: acc.name, whitelisted: false, instances: [] }; // เข้าแอปได้ แต่ไม่มี instance
  }
  const s = getSettings();
  for (const i of data.instances) {
    const st = await mc.localState(i.id);
    i.installed = st.version > 0;
    i.needsUpdate = st.version !== i.version;
    i.lastPlayed = st.lastPlayed || 0;
    i.ram = s.ramOverrides[i.id] || s.defaultRam || i.ram_mb;
    i.running = busy.has(i.id);
    if (i.banner_url) { i.banner_src = i.banner_url; const local = cachedVideo(i.banner_url); if (local) i.banner_url = local; }
    P.insts.set(i.id, i);
  }
  updatePresence(); watchGame();
  return data;
});

ipcMain.handle('instances:manifest', async (_e, id) => mc.isCustom(id) ? custom.files(id) : mc.api(await currentAccount(), `/instances/${encodeURIComponent(id)}/manifest`));

function setPlaying(id) {
  P.playing = id ? { id, since: Date.now() } : null;
  send('game:running', id);
  updatePresence();
}

function attachGame(id, child, gameDir, s) {
  const since = Date.now();
  games.set(id, { child, since });
  if (!mc.isCustom(id)) mc.readState(id).then((st) => mc.writeState(id, { ...st, lastPlayed: since })).catch(() => {});

  // เก็บ output ท้าย ๆ ไว้ดูตอนแครช + ส่ง error เข้า log
  const tailLines = [];
  const SECRET = /accessToken|access_token|--uuid|Bearer\s/i;
  let buf = '';
  const onData = (d) => {
    buf += d.toString('utf8');
    const lines = buf.split(/\r?\n/); buf = lines.pop();
    for (const l of lines) {
      if (!l.trim() || SECRET.test(l)) continue;
      tailLines.push(l); if (tailLines.length > 80) tailLines.shift();
      send('gameout', { id, line: l });
      if (/\b(ERROR|FATAL)\b|Exception|Caused by|Mixin apply failed|Missing or unsupported mandatory/i.test(l)) log('[game] ' + l.slice(0, 400), 'error', id);
    }
  };
  // เกมถึงหน้าเมนูแล้ว (โหลดมอดครบ) → ซ่อนไฟล์มอดที่ถอดไว้ไม่ให้เห็นใน Explorer
  let hidden = false;
  const READY = /Sound engine started|Created: \d+x\d+x\d+ minecraft:textures\/atlas\/blocks/;
  const onReady = (d) => {
    if (hidden || mc.isCustom(id) || !READY.test(d.toString('utf8'))) return;
    hidden = true;
    setTimeout(() => { if (games.has(id)) vault.hideLoaded(gameDir).then((n) => n && log(`🔒 ซ่อนไฟล์มอดแล้ว ${n} ไฟล์`, 'info', id)).catch(() => {}); }, 3000);
  };
  child.stdout.on('data', onReady); child.stderr.on('data', onReady);
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  child.once('close', (code) => {
    games.delete(id);
    setTimeout(() => vault.wipe(gameDir).catch(() => {}), 1500); // ลบมอดที่ถอดรหัสไว้
    const secs = Math.round((Date.now() - since) / 1000);
    if (code === 0) log(`เกมปิดแล้ว (เล่น ${Math.floor(secs / 60)} นาที)`, 'ok', id);
    else {
      const c = game.crashInfo(gameDir, since);
      log(`✗ เกมปิดตัวผิดปกติ (exit code ${code}) หลังเปิด ${secs} วิ`, 'error', id);
      if (c.description) log('สาเหตุ: ' + c.description + (c.cause ? ' — ' + c.cause : ''), 'error', id);
      if (c.report) log('Crash report: ' + c.report, 'warn', id);
      if (c.hs) log('Java แครช: ' + c.hs, 'warn', id);
      if (!c.report) tailLines.slice(-25).forEach((l) => log('  ' + l.slice(0, 300), 'warn', id));
      send('game:crash', { id, code, description: c.description || '', report: c.report || '' });
      if (win?.isMinimized()) win.restore();
    }
    setPlaying(null);
  });
  setPlaying(id);
  log('✓ เปิด Minecraft แล้ว — Forge โหลดมอดอาจใช้เวลา 1-3 นาที', 'ok', id);
  if (s.minimizeOnPlay) setTimeout(() => win?.minimize(), 2500);
}

// เล่น instance Custom: ไม่ต้องดึงจากเซิร์ฟเวอร์ ไม่มี vault — มอดอยู่ใน mods/ ตรง ๆ
async function playCustom(id, sess, s, ctl, progress, L) {
  const instance = await custom.get(id);
  const gameDir = mc.instanceDir(id);
  L(`${instance.name} (Custom): Minecraft ${instance.mc_version} ${instance.loader} ${instance.loader_version || ''}`);
  await custom.syncExtras(id).catch(() => {});
  const { child } = await game.launch({
    inst: instance, gameDir, auth: sess.mc.mclc(), appVersion: app.getVersion(),
    ramMb: s.ramOverrides[id] || instance.ram_mb || s.defaultRam || 4096,
    javaPath: (s.javaOverrides || {})[id] || s.javaPath, extraArgs: s.javaArgs, progress, log: L, signal: ctl.signal,
  });
  custom.touch(id);
  attachGame(id, child, gameDir, s);
}

// ---------- ทดสอบการเชื่อมต่อ (หาว่าเน็ตบล็อกเว็บไหน) ----------
ipcMain.handle('net:test', async () => {
  const T = [
    ['เซิร์ฟเวอร์ Nexia (หลัก)', 'https://nexia-launcher-api.zxzzdea.workers.dev/api/latest', true],
    ['เซิร์ฟเวอร์ Nexia (สำรอง)', 'https://nexiateam.site/api/latest', true],
    ['ล็อกอิน Microsoft', 'https://login.live.com/'],
    ['Xbox Live', 'https://user.auth.xboxlive.com/'],
    ['Minecraft (ข้อมูลเวอร์ชัน)', 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json', true],
    ['Minecraft (libraries)', 'https://libraries.minecraft.net/'],
    ['Minecraft (assets)', 'https://resources.download.minecraft.net/'],
    ['Forge', 'https://maven.minecraftforge.net/'],
    ['NeoForge', 'https://maven.neoforged.net/'],
    ['Fabric', 'https://meta.fabricmc.net/v2/versions/loader', true],
    ['Modrinth', 'https://api.modrinth.com/v2/', true],
    ['Modrinth (ไฟล์)', 'https://cdn.modrinth.com/'],
    ['Java (Adoptium)', 'https://api.adoptium.net/v3/info/available_releases', true],
  ];
  const one = async ([name, url, needOk]) => {
    const t0 = Date.now();
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(10000), redirect: 'manual' });
      await r.arrayBuffer().catch(() => {});
      const ok = needOk ? r.ok : r.status < 500 || r.status === 503;
      return { name, host: new URL(url).host, ok, ms: Date.now() - t0, err: ok ? '' : 'HTTP ' + r.status };
    } catch (e) { return { name, host: new URL(url).host, ok: false, ms: Date.now() - t0, err: netReasonOf(e) }; }
  };
  const res = await Promise.all(T.map(one));
  // ความเร็วโหลดจากเซิร์ฟเวอร์ Nexia (2 MB)
  let speed = null;
  try {
    const b = await mc.apiBase(true);
    const l = await (await fetch(b + '/api/latest?t=' + Date.now(), { signal: AbortSignal.timeout(10000) })).json();
    if (l.exe) {
      const t0 = Date.now();
      const r = await fetch(`${b}/dl/${encodeURIComponent(l.exe)}`, { headers: { Range: 'bytes=0-2097151' }, signal: AbortSignal.timeout(30000) });
      const n = (await r.arrayBuffer()).byteLength;
      speed = { mbps: n / 1048576 / ((Date.now() - t0) / 1000), via: new URL(b).host };
    }
  } catch {}
  for (const x of res) log(`[ทดสอบเน็ต] ${x.ok ? '✓' : '✗'} ${x.name} (${x.host}) ${x.ms}ms ${x.err}`, x.ok ? 'info' : 'warn');
  if (speed) log(`[ทดสอบเน็ต] ความเร็วโหลดจาก ${speed.via}: ${speed.mbps.toFixed(2)} MB/s`);
  return { res, speed, at: Date.now() };
});
function netReasonOf(e) {
  const c = e?.cause?.code || e?.code || '';
  if (e?.name === 'TimeoutError' || /timeout/i.test(e?.message)) return 'หมดเวลา (เน็ตช้าหรือถูกบล็อก)';
  if (/ENOTFOUND|EAI_AGAIN/.test(c)) return 'หาเว็บไม่เจอ (DNS ถูกบล็อก?)';
  if (/ECONNRESET|ECONNREFUSED/.test(c)) return 'ถูกตัดการเชื่อมต่อ (อาจถูกบล็อก)';
  if (/CERT|SSL|TLS/i.test(c + (e?.message || ''))) return 'ใบรับรอง SSL ผิด (แอนตี้ไวรัส/เน็ตสแกน HTTPS?)';
  return c || e?.message || 'ผิดพลาด';
}

// ---------- โปรแกรมกันไวรัส ----------
// error ที่ดูเหมือนแอนตี้ไวรัสบล็อก/ลบไฟล์ → ติด [AV] ให้หน้าจอขึ้นวิธีแก้
function avTag(e) {
  if (!e || /\[AV\]/.test(e.message || '')) return e;
  if (/^(EPERM|EACCES|EBUSY|UNKNOWN)$/.test(e.code || '') || /virus|unwanted|operation not permitted|ไฟล์ถูกใช้งานอยู่|ไฟล์ถูกล็อก/i.test(e.message || '')) e.message = (e.message || 'ไฟล์ถูกบล็อก') + ' [AV]';
  return e;
}
const NEXIA_ROOT = () => path.join(process.env.APPDATA || os.homedir(), '.nexia');
// เพิ่มโฟลเดอร์ .nexia เป็นข้อยกเว้นของ Windows Defender (ขอสิทธิ์ผู้ดูแลผ่าน UAC — ผู้เล่นกดยืนยันเอง)
ipcMain.handle('av:exclude', async () => {
  if (process.platform !== 'win32') throw new Error('ใช้ได้เฉพาะ Windows');
  const dir = NEXIA_ROOT();
  fs.mkdirSync(dir, { recursive: true });
  const inner = `try { Add-MpPreference -ExclusionPath '${dir.replace(/'/g, "''")}' -ErrorAction Stop; exit 0 } catch { exit 2 }`;
  const enc = Buffer.from(inner, 'utf16le').toString('base64');
  const outer = `try { $p = Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${enc}'; exit $p.ExitCode } catch { exit 1223 }`;
  const code = await new Promise((res) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', outer], { windowsHide: true });
    p.on('close', res); p.on('error', () => res(-1));
  });
  if (code === 1223) throw new Error('ยกเลิกการขอสิทธิ์ผู้ดูแล (UAC) — ต้องกด Yes ถึงจะเพิ่มได้');
  if (code !== 0) throw new Error('เพิ่มข้อยกเว้นใน Windows Defender ไม่ได้ — ถ้าใช้แอนตี้ไวรัสตัวอื่น ให้เพิ่มโฟลเดอร์นี้ในโปรแกรมนั้นเอง');
  log('เพิ่ม ' + dir + ' เป็นข้อยกเว้นของ Windows Defender แล้ว', 'ok');
  return dir;
});
ipcMain.handle('av:path', () => NEXIA_ROOT());

ipcMain.handle('instances:play', async (_e, id) => {
  if (busy.has(id)) return;
  if (games.size) throw new Error('มีเกมเปิดอยู่แล้ว — ปิดเกมเดิมก่อน');
  busy.add(id);
  const ctl = new AbortController();
  preps.set(id, ctl);
  const s = getSettings();
  const progress = (p) => {
    send('progress', { id, ...p });
    const pct = typeof p.percent === 'number' ? Math.floor(p.percent * 10) * 10 : null; // ทีละ 10% กัน rate limit
    if (!P.prep || P.prep.pct !== pct) { P.prep = { id, pct }; updatePresence(); }
    if (p.text && !['download', 'loader'].includes(p.stage)) log(p.text, 'info', id);
  };
  const L = (line, level) => log(line, level, id);
  try {
    log(`── เริ่มเตรียม ${id} ──`, 'info', id);
    progress({ stage: 'auth', text: 'กำลังยืนยันบัญชี Microsoft...' });
    let sess;
    try { sess = await auth.session(); }
    catch (e) { if (/LOGIN_REQUIRED/.test(e.message)) throw new Error('LOGIN_REQUIRED'); throw e; }
    const acc = { name: sess.name, uuid: sess.uuid };
    if (mc.isCustom(id)) return await playCustom(id, sess, s, ctl, progress, L);
    progress({ stage: 'fetch', text: 'กำลังดึงข้อมูลจากเซิร์ฟเวอร์...' });
    const { instance, files, wm } = await mc.api(acc, `/instances/${encodeURIComponent(id)}/manifest`);
    L(`${instance.name}: Minecraft ${instance.mc_version} ${instance.loader} ${instance.loader_version || ''} · ${files.length} ไฟล์ · v${instance.version}`);
    const disabled = new Set((getSettings().disabledMods || {})[id] || []);
    const n = await mc.syncFiles(acc, instance, files, progress, L, { signal: ctl.signal, skip: disabled });
    if (n) L(`อัปเดตไฟล์ instance ${n} ไฟล์`, 'ok');
    const gameDir = mc.instanceDir(id);
    const { child } = await game.launch({
      inst: instance, gameDir, auth: sess.mc.mclc(), appVersion: app.getVersion(),
      ramMb: s.ramOverrides[id] || s.defaultRam || instance.ram_mb,
      javaPath: (s.javaOverrides || {})[id] || s.javaPath, extraArgs: s.javaArgs, progress, log: L, signal: ctl.signal,
      prepareMods: async () => {
        const plan = await mc.modPlan(instance, files, disabled);
        plan.warn.forEach((w) => L('⚠ ' + w, 'warn'));
        if (disabled.size) L(`ปิดใช้งานไว้ ${disabled.size} มอด`);
        progress({ stage: 'mods', text: `กำลังเตรียมมอด 0/${plan.rels.length}...`, percent: 0 });
        const bad = await vault.materialize(id, gameDir, plan.rels, (i, t) => progress({ stage: 'mods', text: `กำลังเตรียมมอด ${i}/${t}...`, percent: i / t }), wm);
        const extraNames = bad.length ? [] : await extras.materialize(gameDir, L);
        if (extraNames.length) L(`มอดเสริม (คลังเสริม) ${extraNames.length} ตัว`);
        if (bad.blocked?.length && !bad.length) {
          await vault.wipe(gameDir);
          const names = bad.blocked.map((r) => r.split('/').pop()).slice(0, 3).join(', ');
          throw new Error(`โปรแกรมกันไวรัสบล็อกไฟล์มอด ${bad.blocked.length} ไฟล์ (${names}) [AV]`);
        }
        if (bad.length) {
          await vault.wipe(gameDir);
          for (const rel of bad) await mc.removeLocal(id, rel); // ลบเฉพาะไฟล์ที่เสีย ไฟล์อื่นเก็บไว้
          throw new Error(`ไฟล์มอดเสีย ${bad.length} ไฟล์ (${bad.map((r) => r.split('/').pop()).slice(0, 3).join(', ')}) — กดเล่นอีกครั้งเพื่อโหลดเฉพาะไฟล์นั้น`);
        }
      },
    });
    attachGame(id, child, gameDir, s);
  } catch (e) {
    vault.wipe(mc.instanceDir(id)).catch(() => {});
    if (e.cancelled || ctl.signal.aborted) { log('ยกเลิกแล้ว', 'warn', id); throw new Error('CANCELLED'); }
    avTag(e);
    log('✗ ' + e.message, 'error', id);
    if (/\[AV\]/.test(e.message)) log('ⓘ ไฟล์ถูกโปรแกรมกันไวรัสบล็อก — กด "เพิ่มข้อยกเว้น Windows Defender" ในหน้าต่างที่ขึ้นมา หรือในตั้งค่า', 'warn', id);
    throw e;
  } finally {
    preps.delete(id);
    busy.delete(id);
    P.prep = null; updatePresence();
  }
});
ipcMain.handle('game:kill', (_e, id) => {
  const p = preps.get(id);
  if (p) { p.abort(); log('กำลังยกเลิก...', 'warn', id); return true; }
  const g = games.get(id); if (!g) return false;
  try { spawn('taskkill', ['/PID', String(g.child.pid), '/T', '/F'], { windowsHide: true }); } catch { g.child.kill(); }
  log('สั่งปิดเกม', 'warn', id);
  return true;
});
// ---------- จัดการมอดในเครื่อง ----------
ipcMain.handle('mods:local', async (_e, id) => {
  if (mc.isCustom(id)) {
    const f = await custom.files(id);
    const info = {};
    for (const x of f.files) if (/^mods\/[^/]+\.jar$/i.test(x.path)) {
      const full = path.join(mc.instanceDir(id), x.path + (f.disabled.includes(x.path) ? '.disabled' : ''));
      try { info[x.path] = vault.modInfo(full); } catch {}
    }
    return { info, disabled: f.disabled, running: games.has(id) || busy.has(id) };
  }
  const st = await mc.localState(id);
  const info = {};
  for (const [p, c] of Object.entries(st.files || {})) if (c.v) info[p] = { ids: c.ids || [], name: c.name || '' };
  return { info, disabled: (getSettings().disabledMods || {})[id] || [], running: games.has(id) || busy.has(id) };
});
function setDisabled(id, rel, off) {
  const s = getSettings();
  const d = { ...(s.disabledMods || {}) };
  const set = new Set(d[id] || []);
  off ? set.add(rel) : set.delete(rel);
  d[id] = [...set];
  writeSettings({ ...readSettings(), disabledMods: d });
}
// ---------- คลังของเสริม (Modrinth) ----------
const extras = require('./extras');
const instInfo = (o) => ({ mc_version: String(o?.mc_version || '').slice(0, 20), loader: String(o?.loader || '').slice(0, 20) });
const notBusy = (id, what) => { if (games.has(id) || busy.has(id)) throw new Error('ปิดเกมก่อนแล้วค่อย' + what); };
ipcMain.handle('extras:search', (_e, o) => extras.search({ kind: o.kind, query: String(o.query || '').slice(0, 200), inst: instInfo(o.inst), offset: o.offset }));
ipcMain.handle('extras:versions', (_e, o) => extras.versions({ id: String(o.id), kind: o.kind, inst: instInfo(o.inst) }));
ipcMain.handle('extras:state', (_e, id, adminPaths) => extras.state(mc.instanceDir(id), Array.isArray(adminPaths) ? adminPaths.map(String) : []));
ipcMain.handle('extras:install', async (_e, id, versionId, inst) => {
  const running = games.has(id) || busy.has(id);   // เกมเปิดอยู่: ลงได้แค่ shader / resource pack
  let haveIds = [];
  if (mc.isCustom(id)) {   // Custom: ดู id ของมอดที่มีอยู่ใน mods/ กันลงมอดที่ต้องใช้ร่วมซ้ำ
    const dir = path.join(mc.instanceDir(id), 'mods');
    for (const n of (await fs.promises.readdir(dir).catch(() => []))) if (/\.jar(\.disabled)?$/i.test(n)) { try { haveIds.push(...(vault.modInfo(path.join(dir, n)).ids || [])); } catch {} }
  } else {
    const st = await mc.localState(id);
    haveIds = Object.values(st.files || {}).flatMap((c) => c.ids || []);
  }
  try {
    const r = await extras.install({ gameDir: mc.instanceDir(id), versionId: String(versionId), inst: instInfo(inst), haveIds, noMods: running, log: (l, lv) => log(l, lv || 'info', id) });
    return r.added;
  } catch (e) { throw avTag(e); }
});
const notBusyMod = async (id, project, what) => { const x = (await extras.readList(mc.instanceDir(id))).find((i) => i.project === project); if (!x || x.kind === 'mod') notBusy(id, what); };
ipcMain.handle('extras:toggle', async (_e, id, project, on) => { await notBusyMod(id, String(project), 'เปิด/ปิดมอด'); await extras.setEnabled(mc.instanceDir(id), String(project), on); });
ipcMain.handle('extras:remove', async (_e, id, project) => { await notBusyMod(id, String(project), 'ลบมอด'); await extras.remove(mc.instanceDir(id), String(project)); log('ลบของเสริมออกแล้ว', 'warn', id); });
ipcMain.handle('extras:openFolder', async (_e, id, kind) => {
  const d = path.join(mc.instanceDir(id), kind === 'shader' ? 'shaderpacks' : 'resourcepacks');
  fs.mkdirSync(d, { recursive: true }); require('electron').shell.openPath(d);
});
// ---------- Instance Custom (ผู้เล่นสร้างเอง) ----------
async function refreshCustom() {
  const l = await custom.list();
  const s = getSettings();
  for (const [k, v] of P.insts) if (v.custom) P.insts.delete(k);
  for (const i of l) { i.ram = s.ramOverrides[i.id] || i.ram_mb; i.installed = true; i.version = 0; P.insts.set(i.id, i); }
  return l;
}
ipcMain.handle('custom:list', async () => { const l = await refreshCustom(); updatePresence(); return l; });
ipcMain.handle('custom:create', async (_e, o) => { const m = await custom.create(o || {}); log(`สร้าง instance ${m.name} (Custom)`, 'ok', m.id); await refreshCustom(); return m; });
ipcMain.handle('custom:update', async (_e, id, o) => { const m = await custom.update(String(id), o || {}); await refreshCustom(); return m; });
ipcMain.handle('custom:setVideo', async (_e, id, buf, type) => { const r = await custom.setVideo(String(id), buf, String(type || '')); await refreshCustom(); return r; });
ipcMain.handle('custom:setImage', async (_e, id, kind, dataUrl) => { const r = await custom.setImage(String(id), String(kind), dataUrl ? String(dataUrl) : null); await refreshCustom(); return r; });
ipcMain.handle('custom:delete', async (_e, id) => {
  if (games.has(id) || busy.has(id)) throw new Error('ปิดเกมก่อนแล้วค่อยลบ instance');
  await custom.remove(String(id));
  const s = readSettings(); const r = { ...(s.ramOverrides || {}) }, j = { ...(s.javaOverrides || {}) }; delete r[id]; delete j[id];
  writeSettings({ ...s, ramOverrides: r, javaOverrides: j });
  await refreshCustom(); log('ลบ instance Custom แล้ว', 'warn');
});
ipcMain.handle('custom:mcVersions', (_e, snap) => custom.mcVersions(!!snap));
ipcMain.handle('custom:loaderVersions', (_e, loader, mcv) => custom.loaderVersions(String(loader), String(mcv)));
ipcMain.handle('custom:addFiles', async (_e, id) => {
  const r = await dialog.showOpenDialog(win, { title: 'เพิ่มไฟล์มอด / resource pack', properties: ['openFile', 'multiSelections'], filters: [{ name: 'มอด / Resource pack', extensions: ['jar', 'zip'] }] });
  if (r.canceled || !r.filePaths.length) return 0;
  return custom.addFiles(String(id), r.filePaths);
});
ipcMain.handle('custom:export', async (_e, id, opt) => {
  const m = await custom.get(String(id));
  const safe = m.name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'instance';
  const r = await dialog.showSaveDialog(win, { title: 'ส่งออก .nxpack', defaultPath: path.join(app.getPath('desktop'), safe + '.nxpack'), filters: [{ name: 'Nexia Pack', extensions: ['nxpack'] }] });
  if (r.canceled || !r.filePath) return null;
  const out = await custom.exportPack(m.id, r.filePath, { saves: !!opt?.saves, options: !!opt?.options });
  log(`ส่งออก ${m.name} → ${path.basename(out.file)} (${(out.size / 1048576).toFixed(1)} MB)`, 'ok', m.id);
  shell.showItemInFolder(out.file);
  return out;
});
async function importNxpack(file) {
  const prog = (p) => send('custom:importProgress', p);
  prog({ text: 'กำลังนำเข้า…' });
  try {
    const m = await custom.importPack(file, null, (l, lv) => log(l, lv || 'info'), prog);
    await refreshCustom(); log(`นำเข้า ${m.name} แล้ว`, 'ok', m.id);
    return m;
  } finally { prog({ done: true }); }
}
// ---------- มอดแพค Modrinth → instance ของฉัน ----------
let packBusy = false;
async function installMrpack(getFile) {
  if (packBusy) throw new Error('กำลังลงมอดแพคอื่นอยู่ — รอให้เสร็จก่อน');
  packBusy = true;
  const prog = (p) => send('custom:importProgress', p);
  const lg = (l, lv) => log(l, lv || 'info');
  try {
    prog({ text: 'กำลังเตรียมมอดแพค…' });
    const meta = await getFile(prog, lg);
    const { m, failed } = await custom.importMrpack(meta.file, meta, lg, prog);
    if (meta.temp) fs.promises.unlink(meta.file).catch(() => {});
    await refreshCustom(); log(`ลงมอดแพค ${m.name} แล้ว${failed.length ? ` — โหลดไม่สำเร็จ ${failed.length} ไฟล์` : ''}`, failed.length ? 'warn' : 'ok', m.id);
    return { ...m, failed };
  } catch (e) { throw avTag(e); }
  finally { packBusy = false; prog({ done: true }); }
}
ipcMain.handle('pack:search', (_e, o) => extras.searchPacks({ query: String(o?.query || '').slice(0, 200), offset: o?.offset }));
ipcMain.handle('pack:versions', (_e, id) => extras.packVersions(String(id)));
ipcMain.handle('pack:install', (_e, versionId) => installMrpack(async (send, lg) => {
  send({ text: 'กำลังโหลดไฟล์มอดแพค…' });
  const r = await extras.fetchPack(String(versionId), path.join(NEXIA_ROOT(), 'cache', 'packs'), lg);
  return { ...r, temp: true };
}));
ipcMain.handle('pack:file', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'เลือกไฟล์มอดแพค (.mrpack)', properties: ['openFile'], filters: [{ name: 'Modrinth Modpack', extensions: ['mrpack'] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  const file = r.filePaths[0];
  return installMrpack(async () => ({ file, title: path.basename(file).replace(/\.mrpack$/i, '') }));
});
ipcMain.handle('custom:import', async (_e, file) => {
  if (!file) {
    const r = await dialog.showOpenDialog(win, { title: 'นำเข้า .nxpack', properties: ['openFile'], filters: [{ name: 'Nexia Pack', extensions: ['nxpack', 'zip'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    file = r.filePaths[0];
  }
  else if (!pendingPacks.includes(file)) throw new Error('เปิดไฟล์นี้ไม่ได้');
  if (!fs.existsSync(file)) throw new Error('ไม่พบไฟล์');
  pendingPacks = pendingPacks.filter((f) => f !== file);
  return importNxpack(file);
});
// เปิดไฟล์ .nxpack (ดับเบิลคลิก) → ส่งให้หน้าจอถามก่อนนำเข้า
let pendingPacks = [];
function offerPacks(argv) {
  const files = (argv || []).filter((a) => /\.nxpack$/i.test(a) && fs.existsSync(a));
  if (!files.length) return;
  pendingPacks.push(...files);
  const go = () => files.forEach((f) => send('custom:openPack', f));
  if (win?.webContents.isLoading()) win.webContents.once('did-finish-load', () => setTimeout(go, 1500)); else go();
}
ipcMain.handle('custom:pending', () => pendingPacks.slice());

// ---------- ซ่อมมอด: ตรวจทุกไฟล์มอดกับเซิร์ฟเวอร์ ไฟล์เสีย/หาย → โหลดใหม่ ----------
ipcMain.handle('mods:repair', async (_e, id) => {
  if (mc.isCustom(id)) throw new Error('instance Custom ไม่ต้องซ่อม — มอดเป็นไฟล์ในเครื่องคุณเอง');
  if (games.has(id) || busy.has(id)) throw new Error('ปิดเกม/รอโหลดเสร็จก่อนแล้วค่อยซ่อม');
  busy.add(id);
  const prog = (p) => send('repair:progress', { id, ...p });
  const L = (line, level) => log(line, level, id);
  try {
    L('── ซ่อมมอด ──');
    prog({ text: 'กำลังยืนยันบัญชี...' });
    let sess;
    try { sess = await auth.session(); } catch (e) { if (/LOGIN_REQUIRED/.test(e.message)) throw new Error('LOGIN_REQUIRED'); throw e; }
    const acc = { name: sess.name, uuid: sess.uuid };
    const { instance, files } = await mc.api(acc, `/instances/${encodeURIComponent(id)}/manifest`);
    const gameDir = mc.instanceDir(id);
    await vault.wipe(gameDir).catch(() => {});            // มอดที่ค้างจากเกมที่แครชไปก่อนหน้า
    const mods = files.filter((f) => mc.isVaulted(f.path));
    let bad = 0;
    for (let i = 0; i < mods.length; i++) {
      const f = mods[i];
      prog({ text: `กำลังตรวจมอด ${i + 1}/${mods.length}`, percent: (i + 1) / mods.length * 0.5 });
      let ok = false;
      try { ok = (await vault.has(id, f.path, f.size)) && (await vault.sha1Of(id, f.path)) === f.sha1; } catch {}
      if (!ok) { bad++; L('✗ มอดเสีย/หาย: ' + f.path.split('/').pop(), 'warn'); await mc.removeLocal(id, f.path); }
    }
    // โหลดเฉพาะมอดที่เสีย (ไฟล์อื่นอย่าง config ไม่แตะ เพราะผู้เล่นอาจแก้เอง)
    const skip = new Set(files.filter((f) => !mc.isVaulted(f.path)).map((f) => f.path));
    const n = await mc.syncFiles(acc, instance, files, (p) => {
      if (p.stage === 'download') prog({ text: p.text, percent: 0.5 + (p.percent || 0) * 0.5 });
    }, L, { skip });
    // ของเสริมจากคลังเสริมที่ไฟล์หาย
    const st = await extras.state(gameDir, files.map((f) => f.path));
    const lost = st.list.filter((x) => x.missing);
    L(bad ? `ซ่อมแล้ว: โหลดมอดใหม่ ${n} ไฟล์` : `มอดครบทั้ง ${mods.length} ตัว ไม่มีไฟล์เสีย`, 'ok');
    return { checked: mods.length, bad, fixed: n, lostExtras: lost.map((x) => x.title) };
  } finally { busy.delete(id); prog({ done: true }); }
});

// ---------- Screenshots ของ instance ----------
const shotDir = (id) => path.join(mc.instanceDir(id), 'screenshots');
const shotName = (n) => { n = String(n || ''); if (!/^[^\\/:*?"<>|]{1,200}\.(png|jpe?g)$/i.test(n) || n.startsWith('.')) throw new Error('ชื่อไฟล์ไม่ถูกต้อง'); return n; };
ipcMain.handle('shots:list', async (_e, id) => {
  const { nativeImage } = require('electron');
  let ents = [];
  try { ents = await fs.promises.readdir(shotDir(id), { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of ents) {
    if (!e.isFile() || !/\.(png|jpe?g)$/i.test(e.name)) continue;
    const full = path.join(shotDir(id), e.name);
    const st = await fs.promises.stat(full).catch(() => null); if (!st) continue;
    out.push({ name: e.name, size: st.size, mtime: st.mtimeMs, full });
  }
  out.sort((a, b) => b.mtime - a.mtime);
  // รูปย่อ (เฉพาะ 120 รูปล่าสุด กันช้า)
  return out.map((x, i) => {
    let thumb = '';
    if (i < 120) { try { const im = nativeImage.createFromPath(x.full); if (!im.isEmpty()) thumb = im.resize({ width: 360, quality: 'good' }).toDataURL(); } catch {} }
    return { name: x.name, size: x.size, mtime: x.mtime, thumb };
  });
});
ipcMain.handle('shots:full', async (_e, id, name) => {
  const { nativeImage } = require('electron');
  const im = nativeImage.createFromPath(path.join(shotDir(id), shotName(name)));
  if (im.isEmpty()) throw new Error('เปิดรูปไม่ได้');
  const sz = im.getSize();
  return (sz.width > 2560 ? im.resize({ width: 2560, quality: 'best' }) : im).toDataURL();
});
ipcMain.handle('shots:save', async (_e, id, names) => {
  const list = (Array.isArray(names) ? names : [names]).map(shotName);
  if (!list.length) return null;
  if (list.length === 1) {
    const r = await dialog.showSaveDialog(win, { title: 'บันทึกรูป', defaultPath: path.join(app.getPath('pictures'), list[0]), filters: [{ name: 'รูปภาพ', extensions: ['png', 'jpg', 'jpeg'] }] });
    if (r.canceled || !r.filePath) return null;
    await fs.promises.copyFile(path.join(shotDir(id), list[0]), r.filePath);
    return r.filePath;
  }
  const r = await dialog.showOpenDialog(win, { title: `เลือกโฟลเดอร์ที่จะบันทึก ${list.length} รูป`, defaultPath: app.getPath('pictures'), properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  for (const n of list) await fs.promises.copyFile(path.join(shotDir(id), n), path.join(r.filePaths[0], n));
  return r.filePaths[0];
});
ipcMain.handle('shots:copy', async (_e, id, name) => {
  const { nativeImage, clipboard } = require('electron');
  clipboard.writeImage(nativeImage.createFromPath(path.join(shotDir(id), shotName(name))));
});
ipcMain.handle('shots:delete', async (_e, id, name) => { await shell.trashItem(path.join(shotDir(id), shotName(name))); });
ipcMain.handle('shots:folder', async (_e, id) => { fs.mkdirSync(shotDir(id), { recursive: true }); shell.openPath(shotDir(id)); });
ipcMain.handle('shots:show', async (_e, id, name) => { shell.showItemInFolder(path.join(shotDir(id), shotName(name))); });

ipcMain.handle('mods:toggle', async (_e, id, rel, enabled) => {
  if (mc.isCustom(id)) {
    if (/^mods\//.test(rel) && (games.has(id) || busy.has(id))) throw new Error('ปิดเกมก่อนแล้วค่อยเปิด/ปิดมอด');
    return custom.toggle(id, rel, enabled);
  }
  if (games.has(id) || busy.has(id)) throw new Error('ปิดเกมก่อนแล้วค่อยเปิด/ปิดมอด');
  setDisabled(id, rel, !enabled);
  log(`${enabled ? 'เปิด' : 'ปิด'}ใช้งานมอด ${rel.split('/').pop()}`, 'info', id);
});
ipcMain.handle('mods:delete', async (_e, id, rel) => {
  if (mc.isCustom(id)) {
    if (/^mods\//.test(rel) && (games.has(id) || busy.has(id))) throw new Error('ปิดเกมก่อนแล้วค่อยลบมอด');
    await custom.del(id, rel); log(`ลบ ${rel.split('/').pop()}`, 'warn', id); return;
  }
  if (games.has(id) || busy.has(id)) throw new Error('ปิดเกมก่อนแล้วค่อยลบมอด');
  await mc.removeLocal(id, rel);
  setDisabled(id, rel, true);
  log(`ลบมอด ${rel.split('/').pop()} ออกจากเครื่อง (เปิดใช้งานใหม่ = โหลดกลับมา)`, 'warn', id);
});

ipcMain.handle('open:crash', (_e, id) => {
  const d = path.join(mc.instanceDir(id), 'crash-reports');
  fs.mkdirSync(d, { recursive: true }); shell.openPath(d);
});

ipcMain.on('presence:view', (_e, v) => { P.view = v.view; P.id = v.id || null; updatePresence(); });
ipcMain.handle('game:running', () => P.playing?.id || null);

// ---------- logs ----------
ipcMain.handle('logs:launcher', () => launcherLog);

let tail = null;
ipcMain.handle('logs:game:start', (_e, id) => {
  if (tail) clearInterval(tail.timer);
  const file = path.join(mc.instanceDir(id), 'logs', 'latest.log');
  let pos = 0, mtime = 0;
  const read = (first) => {
    fs.stat(file, (err, st) => {
      if (err) { if (first) send('gamelog', { id, reset: true, text: '' }); return; }
      if (st.size < pos || st.mtimeMs < mtime) pos = 0; // เกมเปิดใหม่ → ไฟล์ถูกสร้างใหม่
      if (first) pos = Math.max(0, st.size - 200000);
      if (st.size === pos && !first) return;
      const reset = first || pos === 0;
      const stream = fs.createReadStream(file, { start: pos, end: Math.max(pos, st.size - 1), encoding: 'utf8' });
      let text = '';
      stream.on('data', (d) => (text += d));
      stream.on('end', () => { pos = st.size; mtime = st.mtimeMs; send('gamelog', { id, reset, text }); });
    });
  };
  read(true);
  tail = { id, timer: setInterval(() => read(false), 1000) };
});
ipcMain.handle('logs:game:stop', () => { if (tail) clearInterval(tail.timer); tail = null; });

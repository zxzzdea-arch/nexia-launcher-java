const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const mc = require('./minecraft');
const { Presence } = require('./discord');
const { DISCORD_CLIENT_ID, DISCORD_LOGO_URL } = require('./config');
const LOGO = DISCORD_LOGO_URL || 'nexia';

let win;
const busy = new Set();
const launcherLog = [];

// ---------- settings ----------
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
const readSettings = () => { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; } };
const writeSettings = (s) => fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
const DEFAULTS = { defaultRam: 0, ramOverrides: {}, javaPath: '', minimizeOnPlay: true, javaArgs: '', discordRpc: true };
const getSettings = () => ({ ...DEFAULTS, ...readSettings() });

// ---------- log ----------
function log(line, level = 'info', id = null) {
  const e = { t: Date.now(), level, id, line: String(line) };
  launcherLog.push(e);
  if (launcherLog.length > 3000) launcherLog.splice(0, launcherLog.length - 3000);
  win?.webContents.send('log', e);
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
    a = { details: `กำลังเล่น ${i.name}`, state: `Minecraft ${i.mc_version} · ${cap(i.loader)}`, startTimestamp: P.playing.since, ...art(i) };
  } else if (P.prep && inst(P.prep.id)) {
    const i = inst(P.prep.id);
    a = { details: `กำลังเตรียม ${i.name}`, state: P.prep.pct != null ? `อัปเดต ${P.prep.pct}%` : 'กำลังติดตั้ง...', startTimestamp: appStart, ...art(i) };
  } else if (P.view === 'instance' && inst(P.id)) {
    const i = inst(P.id);
    a = { details: `กำลังดู ${i.name}`, state: 'อยู่ใน Nexia Launcher', startTimestamp: appStart, ...art(i) };
  } else {
    const label = { library: 'กำลังเลือก instance', settings: 'อยู่ในหน้าตั้งค่า', logs: 'อยู่ในหน้า Log' }[P.view] || 'อยู่ในหน้าหลัก';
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
  if (watching) return; watching = true;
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
      win?.webContents.send('game:running', found);
      updatePresence();
    }
  } finally { watching = false; }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1240, height: 760, minWidth: 980, minHeight: 620,
    frame: false, backgroundColor: '#09090a', show: false,
    icon: path.join(__dirname, 'renderer', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('maximize', () => win.webContents.send('maximized', true));
  win.on('unmaximize', () => win.webContents.send('maximized', false));
}

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(() => {
  createWindow();
  rpc.setEnabled(getSettings().discordRpc);
  updatePresence();
  setInterval(watchGame, 8000);
  log(`Nexia Launcher v${app.getVersion()} — ${os.type()} ${os.release()}, RAM ${Math.round(os.totalmem() / 1073741824)} GB`);
  if (app.isPackaged) {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.on('update-available', (i) => { log('พบเวอร์ชันใหม่ ' + i.version); win?.webContents.send('updater', { state: 'available', version: i.version }); });
      autoUpdater.on('download-progress', (p) => win?.webContents.send('updater', { state: 'downloading', percent: p.percent }));
      autoUpdater.on('update-downloaded', () => win?.webContents.send('updater', { state: 'ready' }));
      autoUpdater.on('error', (e) => log('อัปเดตไม่สำเร็จ: ' + e.message, 'warn'));
      ipcMain.handle('updater:install', () => autoUpdater.quitAndInstall());
      autoUpdater.checkForUpdates().catch(() => {});
    } catch {}
  }
});
app.on('window-all-closed', () => app.quit());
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
  const r = await dialog.showOpenDialog(win, { title: 'เลือก java.exe', filters: [{ name: 'Java', extensions: ['exe'] }], properties: ['openFile'] });
  return r.canceled ? '' : r.filePaths[0];
});
ipcMain.handle('open:path', (_e, p) => {
  const target = p === 'data' ? path.join(process.env.APPDATA || os.homedir(), '.nexia') : mc.instanceDir(p);
  fs.mkdirSync(target, { recursive: true });
  shell.openPath(target);
});

// ---------- account (อ่านจาก Minecraft Launcher) ----------
async function currentAccount() {
  const list = await mc.readAccounts();
  const pick = readSettings().accountUuid;
  return (pick && list.find((a) => a.uuid === pick)) || null; // ต้องกดเข้าสู่ระบบที่หน้าแรกก่อน
}
ipcMain.handle('account:get', async () => {
  const accounts = await mc.readAccounts();
  const cur = await currentAccount();
  return { accounts, current: cur };
});
ipcMain.handle('account:select', async (_e, uuid) => {
  const a = (await mc.readAccounts()).find((x) => x.uuid === uuid);
  if (!a) throw new Error('ไม่พบบัญชีนี้ใน Minecraft Launcher');
  writeSettings({ ...readSettings(), accountUuid: uuid });
  log('เข้าสู่ระบบเป็น ' + a.name);
});
ipcMain.handle('account:logout', () => { const s = readSettings(); delete s.accountUuid; writeSettings(s); log('ออกจากระบบ'); });
ipcMain.handle('mc:openLauncher', () => mc.openOfficialLauncher());

// ---------- instances ----------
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
    P.insts.set(i.id, i);
  }
  updatePresence(); watchGame();
  return data;
});

ipcMain.handle('instances:manifest', async (_e, id) => mc.api(await currentAccount(), `/instances/${encodeURIComponent(id)}/manifest`));

ipcMain.handle('instances:play', async (_e, id) => {
  if (busy.has(id)) return;
  busy.add(id);
  const s = getSettings();
  try {
    log(`── เริ่มเตรียม ${id} ──`, 'info', id);
    await mc.prepareAndPlay(await currentAccount(), id, {
      ramMb: s.ramOverrides[id] || s.defaultRam || 0,
      javaPath: s.javaPath,
      extraArgs: s.javaArgs,
      progress: (p) => {
        win?.webContents.send('progress', { id, ...p });
        const pct = typeof p.percent === 'number' ? Math.floor(p.percent * 10) * 10 : null; // ทีละ 10% กัน rate limit
        if (!P.prep || P.prep.pct !== pct) { P.prep = { id, pct }; updatePresence(); }
        if (p.text && p.stage !== 'download') log(p.text, 'info', id);
      },
      log: (line, level) => log(line, level, id),
    });
    log('✓ เปิด Minecraft Launcher แล้ว', 'ok', id);
    if (s.minimizeOnPlay) setTimeout(() => win?.minimize(), 1200);
  } catch (e) {
    log('✗ ' + e.message, 'error', id);
    throw e;
  } finally {
    busy.delete(id);
    P.prep = null; updatePresence();
  }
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
      if (err) { if (first) win?.webContents.send('gamelog', { id, reset: true, text: '' }); return; }
      if (st.size < pos || st.mtimeMs < mtime) pos = 0; // เกมเปิดใหม่ → ไฟล์ถูกสร้างใหม่
      if (first) pos = Math.max(0, st.size - 200000);
      if (st.size === pos && !first) return;
      const reset = first || pos === 0;
      const stream = fs.createReadStream(file, { start: pos, end: Math.max(pos, st.size - 1), encoding: 'utf8' });
      let text = '';
      stream.on('data', (d) => (text += d));
      stream.on('end', () => { pos = st.size; mtime = st.mtimeMs; win?.webContents.send('gamelog', { id, reset, text }); });
    });
  };
  read(true);
  tail = { id, timer: setInterval(() => read(false), 1000) };
});
ipcMain.handle('logs:game:stop', () => { if (tail) clearInterval(tail.timer); tail = null; });

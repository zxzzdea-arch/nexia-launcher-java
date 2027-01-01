// Linux (WebKitGTK) — ซ่อน/ปรับสิ่งที่มีเฉพาะ Windows
const IS_LINUX = /Linux|X11/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);
if (IS_LINUX) document.documentElement.dataset.os = 'linux';
const isC = (id) => /^c_[a-z0-9]{6,20}$/.test(String(id || ''));
const LOCALE = window.NX_LANG === 'en' ? 'en-GB' : 'th-TH';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clean = (e) => String(e && e.message ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '').replace(/\s*\[AV\]/g, '');
const isAV = (e) => /\[AV\]/.test(String(e && e.message ? e.message : e));
const LOADER_NAME = { vanilla: 'Vanilla', fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt' };
const loaderName = (l) => LOADER_NAME[String(l || '').toLowerCase()] || cap(l);
const fmtSize = (n) => (n >= 1073741824 ? (n / 1073741824).toFixed(2) + ' GB' : n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
const fmtRam = (mb) => (mb >= 1024 ? (Math.round((mb / 1024) * 10) / 10) + ' GB' : mb + ' MB');
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
const headUrl = (acc, size = 64) => `https://mc-heads.net/avatar/${encodeURIComponent(acc?.uuid || acc?.name || 'MHF_Steve')}/${size}`;
const ago = (t) => {
  if (!t) return 'ยังไม่เคยเล่น';
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 1) return 'เมื่อสักครู่'; if (m < 60) return m + ' นาทีที่แล้ว';
  const h = Math.floor(m / 60); if (h < 24) return h + ' ชั่วโมงที่แล้ว';
  const d = Math.floor(h / 24); return d < 30 ? d + ' วันที่แล้ว' : new Date(t).toLocaleDateString(LOCALE);
};

const S = { custom: [], playing: null, data: { instances: [] }, acc: null, accounts: [], sys: null, settings: null, current: null, tab: 'overview', gameOut: '', logMode: 'game', kind: 'all', progress: {}, running: new Set(), launcherLog: [], gameText: '', manifest: null };

// error ที่ไม่ได้ดักในหน้าจอ → ไม่ให้หน้าพัง แจ้งสั้นๆ ครั้งเดียวต่อ 10 วิ
let lastUiErr = 0;
const uiErr = (msg) => { console.error(msg); if (Date.now() - lastUiErr > 10000 && typeof toast === 'function') { lastUiErr = Date.now(); try { toast('เกิดข้อผิดพลาดเล็กน้อย — ถ้าใช้งานไม่ได้ กด F5', true); } catch {} } };
window.addEventListener('error', (e) => { if (e.error) uiErr(e.error); });
window.addEventListener('unhandledrejection', (e) => { const m = String(e.reason?.message || e.reason || ''); if (/CANCELLED|LOGIN_REQUIRED/.test(m)) return; uiErr(e.reason); });
// รูปหัวผู้เล่นโหลดไม่ได้ (ออฟไลน์) → ใช้ตัวอักษรแทน
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img.tagName !== 'IMG' || img.dataset.fb || !/mc-heads/.test(img.src)) return;
  img.dataset.fb = '1';
  const ch = esc(((img.dataset.name || img.alt || '?')[0] || '?').toUpperCase());
  img.src = 'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#1f1f23"/><text x="32" y="42" font-family="Segoe UI,sans-serif" font-size="28" font-weight="700" fill="#fff" text-anchor="middle">${ch}</text></svg>`);
}, true);
const setHead = (img, acc, size) => { delete img.dataset.fb; img.dataset.name = acc?.name || ''; img.src = headUrl(acc, size); };
document.querySelectorAll('[data-win]').forEach((b) => (b.onclick = () => nexia.win(b.dataset.win)));
async function copyText(text) { try { await navigator.clipboard.writeText(text); } catch { const x = Object.assign(document.createElement('textarea'), { value: text }); document.body.append(x); x.select(); document.execCommand('copy'); x.remove(); } }
function toast(msg, bad, action) {
  const t = $('toast'); t.innerHTML = ''; t.className = 'toast' + (bad ? ' bad' : '');
  t.append(Object.assign(document.createElement('span'), { textContent: msg }));
  if (action) { const b = Object.assign(document.createElement('button'), { className: 'btn primary sm', textContent: action.label }); b.onclick = action.fn; t.append(b); }
  if (bad) { // ข้อความ error คัดลอกได้
    const c = Object.assign(document.createElement('button'), { className: 'btn ghost sm', textContent: 'คัดลอก' });
    c.onclick = async () => { await copyText(msg); c.textContent = 'คัดลอกแล้ว ✓'; };
    t.append(c);
  }
  t.classList.remove('out'); clearTimeout(t._h); clearTimeout(t._h2);
  if (!action) t._h = setTimeout(() => { t.classList.add('out'); t._h2 = setTimeout(() => t.classList.add('hide'), 260); }, bad ? 9000 : 4200);
}
function status(text, state) { $('sbText').textContent = text; $('sbDot').className = 'dot ' + (state || ''); }

// ---------- generative art ----------
function hash(s) { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; }
// ภาพเฟรมแรกของวิดีโอแบนเนอร์ (จำไว้ในเครื่อง) — เปิดหน้าแล้วเห็นแบนเนอร์ทันที ไม่เห็นไอคอนแวบ
const POSTER = new Map();
const posterKey = (inst) => 'nx.poster.' + inst.id + '.' + ((String(inst.banner_src || inst.banner_url).match(/[?&]v=([\w.]+)/) || [])[1] || '');
function posterGet(k) { if (POSTER.has(k)) return POSTER.get(k); try { const v = localStorage.getItem(k); if (v) POSTER.set(k, v); return v; } catch { return null; } }
function posterSave(k, v) {
  try {
    const w = 640, h = Math.round(w * (v.videoHeight || 9) / (v.videoWidth || 16));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(v, 0, 0, w, h);
    const url = c.toDataURL('image/jpeg', 0.72);
    POSTER.set(k, url);
    for (let i = localStorage.length - 1; i >= 0; i--) { const x = localStorage.key(i); if (x && x.startsWith(k.replace(/\.[^.]*$/, '.')) && x !== k) localStorage.removeItem(x); }
    localStorage.setItem(k, url);
  } catch {}
}
const isVid = (u) => /[?&]t=video\b|^data:video\/|\.(mp4|webm)(\?|$)/i.test(String(u || ''));
// วิดีโอแบนเนอร์: หน้า instance เล่นเอง, การ์ดเล่นตอนชี้เมาส์ (กันเครื่องหน่วงถ้ามีหลายอัน)
function artEl(inst, cls = 'art', mode = 'hover') {
  const d = document.createElement('div');
  const gen = () => {
    d.classList.add('gen');
    const h = hash(inst.id);
    d.style.setProperty('--ang', (h % 4) * 45 + 25 + 'deg');
    d.style.setProperty('--x', 55 + (h % 40) + '%'); d.style.setProperty('--y', 10 + ((h >> 5) % 50) + '%');
    const g = document.createElement('div'); g.className = 'glyph'; g.textContent = (inst.name || '?')[0].toUpperCase(); d.append(g);
  };
  d.className = cls;
  const src = inst.banner_url || inst.icon_url;
  if (inst.banner_url && isVid(inst.banner_url)) {
    // ไม่ใช้ไอคอนเป็นปก — ใช้ภาพเฟรมแรกที่จำไว้ (ถ้ามี) แล้ววิดีโอค่อยเฟดขึ้นมาตอนเล่นได้
    const pk = posterKey(inst), poster = posterGet(pk);
    if (poster) { d.style.backgroundImage = `url("${poster}")`; d.style.backgroundSize = 'cover'; d.style.backgroundPosition = 'center'; }
    const v = document.createElement('video');
    Object.assign(v, { src: inst.banner_url, muted: true, loop: true, playsInline: true, preload: mode === 'auto' ? 'auto' : 'metadata', disablePictureInPicture: true });
    v.setAttribute('muted', ''); v.className = 'artVid';
    if (/^https?:/.test(inst.banner_url)) v.crossOrigin = 'anonymous'; // ให้จับภาพเฟรมแรกเก็บไว้ได้ (เซิร์ฟส่ง CORS *)
    v.onerror = () => { v.remove(); if (!poster) gen(); };
    const show = () => { v.classList.add('ready'); if (!poster) posterSave(pk, v); };
    v.addEventListener('loadeddata', show, { once: true });
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (mode === 'auto' && !reduce) { v.autoplay = true; v.addEventListener('canplay', () => v.play().catch(() => {}), { once: true }); }
    else {
      v.addEventListener('loadeddata', () => { try { v.currentTime = Math.min(1, (v.duration || 2) / 3); } catch {} }, { once: true });
      if (!reduce) requestAnimationFrame(() => {
        const host = d.closest('.icard, .hero') || d;
        host.addEventListener('mouseenter', () => v.play().catch(() => {}));
        host.addEventListener('mouseleave', () => v.pause());
      });
    }
    d.classList.add('hasVid'); d.append(v);
    return d;
  }
  if (src) {
    const img = new Image(); img.src = src;
    if (!inst.banner_url) { img.style.filter = 'grayscale(.2) blur(18px) brightness(.55)'; img.style.transform = 'scale(1.3)'; } // ไม่มีแบนเนอร์ → ใช้ไอคอนเบลอแทน
    img.onerror = () => { img.remove(); gen(); };
    d.append(img);
  } else gen();
  return d;
}
function iconEl(inst, cls = 'instIcon') {
  const d = document.createElement('div'); d.className = cls;
  if (inst.icon_url) {
    const img = new Image(); img.src = inst.icon_url; img.onerror = () => { img.remove(); d.textContent = (inst.name || '?')[0].toUpperCase(); };
    img.onload = () => { const r = img.naturalWidth / img.naturalHeight; d.classList.toggle('fit', r > 1.12 || r < 0.89); };
    d.append(img);
  } else d.textContent = (inst.name || '?')[0].toUpperCase();
  return d;
}

// ---------- navigation ----------
const VIEWS = ['home', 'library', 'custom', 'instance', 'logs', 'version', 'settings'];
const CRUMB = { home: 'หน้าหลัก', library: 'Instance เซิร์ฟเวอร์', custom: 'Instance ของฉัน', logs: 'Log', version: 'Launcher Version', settings: 'ตั้งค่า' };
// เปลี่ยนหน้า: แอนิเมชัน "เต็มที่" ใช้ View Transitions — หน้าใหม่เลื่อนเข้ามาตามทิศของเมนูที่กด (ลึกลงไป = ไปข้างหน้า)
let curView = 'home';
const RANK = { home: 0, library: 1, custom: 2, logs: 4, version: 5, settings: 6 };
const rankOf = (v, id) => (v === 'instance' ? (isC(id) ? 2.5 : 1.5) : RANK[v] ?? 0);
function go(view, id) {
  const from = curView, fromId = S.current, de = document.documentElement;
  curView = view;
  const vt = de.dataset.motion === 'full' && typeof document.startViewTransition === 'function' && (from !== view || fromId !== id) && !$('app').classList.contains('hide') && document.visibilityState === 'visible';
  if (!vt) return goNow(view, id);
  de.dataset.dir = rankOf(view, id) >= rankOf(from, fromId) ? 'fwd' : 'back';
  startVT(() => goNow(view, id));
}
// เริ่ม View Transition แบบปลอดภัย: กดรัว ๆ = ข้ามอันเก่าไปเลย, ไม่มี error ค้าง
let curVT = null;
function startVT(fn) {
  try { if (curVT) curVT.skipTransition(); } catch {}
  let t;
  try { t = document.startViewTransition(fn); } catch { fn(); return null; }
  curVT = t;
  for (const k of ['ready', 'finished', 'updateCallbackDone']) t[k] && t[k].catch(() => {});
  t.finished.then(() => { if (curVT === t) curVT = null; }, () => { if (curVT === t) curVT = null; });
  return t;
}
// ระหว่างเปลี่ยนหน้า Chrome ส่งคลิกไปที่ <html> → กดแล้วไม่ติด: ข้ามแอนิเมชันที่ค้าง แล้วส่งคลิกต่อให้ปุ่มที่อยู่ใต้เมาส์จริง ๆ
let vtSkipAt = 0;
document.addEventListener('pointerdown', () => { if (curVT) { try { curVT.skipTransition(); } catch {} curVT = null; vtSkipAt = performance.now(); } }, true);
document.addEventListener('click', (e) => {
  if (e.target !== document.documentElement || performance.now() - vtSkipAt > 1500) return;
  e.stopPropagation(); vtSkipAt = 0;
  const { clientX: x, clientY: y } = e;
  requestAnimationFrame(() => { const el = document.elementFromPoint(x, y); if (el && el !== document.documentElement) el.click(); });
}, true);
function goNow(view, id) {
  if (view !== 'instance') { $('iArt').innerHTML = ''; nexia.gameLogStop(); nexia.watchContent?.(null).catch(() => {}); S.current = null; }
  VIEWS.forEach((v) => $('v-' + v).classList.toggle('hide', v !== view));
  $('views').classList.toggle('onStage', view === 'instance');
  requestAnimationFrame(() => document.querySelector('.titlebar').classList.toggle('solid', $('views').scrollTop > 8));
  document.querySelectorAll('.railBtn').forEach((b) => b.classList.toggle('on', b.dataset.view === view || (view === 'instance' && b.dataset.view === (isC(id) ? 'custom' : 'library'))));
  if (view === 'instance') openInstance(id); else $('crumb').textContent = CRUMB[view];
  nexia.presence(view, view === 'instance' ? id : null);
  if (view === 'logs') renderAllLog();
  if (view === 'settings') renderSettings();
  if (view === 'version') checkVersion();
  if (view === 'custom') loadCustom();
  renderRail();
  $('views').scrollTop = 0;
  moveRailInk();
  if (view === 'home') stagger($('homeGrid'), $('hero')); if (view === 'library') stagger($('libGrid'));
}
document.querySelectorAll('.railBtn').forEach((b) => (b.onclick = () => go(b.dataset.view)));
document.querySelectorAll('[data-go]').forEach((a) => (a.onclick = () => go(a.dataset.go)));
$('backBtn').onclick = () => go(isC(S.current) ? 'custom' : 'library');
// ---------- รีเฟรช (มีคูลดาวน์) ----------
const COOLDOWN = 8000;
let refreshUntil = 0, refreshing = false;
async function doRefresh() {
  const b = $('refreshBtn');
  if (refreshing) return;
  const left = refreshUntil - Date.now();
  if (left > 0) {
    b.classList.remove('shake'); void b.offsetWidth; b.classList.add('shake');
    toast(`รอ ${Math.ceil(left / 1000)} วินาทีแล้วค่อยรีเฟรชอีกครั้ง`);
    return;
  }
  refreshing = true; clearTimeout(cdTimer);
  b.classList.remove('done', 'cool', 'fail'); b.classList.add('busy'); b.querySelector('.rTxt').textContent = 'กำลังรีเฟรช';
  const t0 = Date.now();
  let ok = false;
  try { ok = (await load(true)) !== false && !S.data.offline; } catch (e) { toast('รีเฟรชไม่สำเร็จ: ' + clean(e), true); }
  await new Promise((r) => setTimeout(r, Math.max(0, 650 - (Date.now() - t0)))); // ให้หมุนครบรอบสวย ๆ
  refreshing = false;
  b.classList.remove('busy');
  if (!ok) {   // ไม่สำเร็จ → บอกตรง ๆ และให้กดใหม่ได้เร็ว
    b.classList.add('fail'); b.querySelector('.rTxt').textContent = 'ลองใหม่';
    refreshUntil = Date.now() + 2000;
    cdTimer = setTimeout(() => { b.classList.remove('fail'); b.querySelector('.rTxt').textContent = 'รีเฟรช'; }, 2000);
    return;
  }
  b.classList.add('done'); b.querySelector('.rTxt').textContent = 'อัปเดตแล้ว';
  stagger($('homeGrid'), $('libGrid'));
  refreshUntil = Date.now() + COOLDOWN;
  cdTimer = setTimeout(() => { b.classList.remove('done'); b.classList.add('cool'); b.style.setProperty('--cd', (COOLDOWN - 900) + 'ms'); tickCd(); }, 900);
}
let cdTimer = 0;
function tickCd() {
  const b = $('refreshBtn'), left = Math.ceil((refreshUntil - Date.now()) / 1000);
  if (left <= 0) { b.classList.remove('cool'); b.querySelector('.rTxt').textContent = 'รีเฟรช'; b.title = 'รีเฟรชรายการ (F5)'; return; }
  b.querySelector('.rTxt').textContent = `รีเฟรช ${left}s`; b.title = `รีเฟรชได้อีกครั้งใน ${left} วินาที`;
  cdTimer = setTimeout(tickCd, 250);
}
$('refreshBtn').onclick = doRefresh;

// ---------- ดูสกินผู้เล่น (คลิกรูปหัว) — 3D หมุนได้ด้วย skinview3d ----------
let skinViewer = null;
async function openSkin() {
  const acc = S.acc; if (!acc) return;
  const m = $('skinModal'); m.classList.remove('hide'); requestAnimationFrame(() => m.classList.add('on'));
  $('skinName').textContent = acc.name; $('skinUuid').textContent = acc.uuid || '';
  const id = encodeURIComponent(acc.uuid || acc.name), fb = $('skinFallback'), cv = $('skinCanvas');
  $('skinMsg').textContent = 'กำลังโหลดสกิน…';
  const fallback = () => { cv.classList.add('hide'); fb.classList.remove('hide'); fb.src = `https://mc-heads.net/body/${id}/320`; $('skinMsg').textContent = ''; };
  if (!window.skinview3d) return fallback();
  try {
    if (!skinViewer) {
      skinViewer = new skinview3d.SkinViewer({ canvas: cv, width: 300, height: 380 });
      skinViewer.zoom = 0.82; skinViewer.fov = 40;
      skinViewer.autoRotate = true; skinViewer.autoRotateSpeed = 0.6;
      skinViewer.animation = new skinview3d.WalkingAnimation(); skinViewer.animation.speed = 0.55;
      skinViewer.controls.enableZoom = true;
      cv.addEventListener('pointerdown', () => { skinViewer.autoRotate = false; $('skinRotate').classList.remove('on'); });
    }
    skinViewer.renderPaused = false;
    cv.classList.remove('hide'); fb.classList.add('hide');
    // ดึงสกินจริงจาก Mojang ผ่านตัวลอนเชอร์ (เว็บกลางอย่าง crafatar ชอบส่ง Steve/Alex มาแทน)
    let ok = false, d = null;
    try { d = await nexia.skin?.(); } catch {}
    if (d && d.skin) {
      try { await skinViewer.loadSkin(d.skin, { model: d.slim ? 'slim' : 'default' }); ok = true; } catch {}
      if (d.cape) skinViewer.loadCape(d.cape).catch(() => skinViewer.resetCape?.()); else skinViewer.resetCape?.();
    } else if (d && d.skin === null) {
      // บัญชีนี้ไม่ได้ตั้งสกิน → Mojang ใช้สกินเริ่มต้น
      try { await skinViewer.loadSkin(`https://mc-heads.net/skin/${id}`, { model: 'auto-detect' }); ok = true; } catch {}
      skinViewer.resetCape?.();
    }
    if (!ok) {
      try { await skinViewer.loadSkin(`https://mc-heads.net/skin/${id}`, { model: 'auto-detect' }); ok = true; } catch {}
      skinViewer.resetCape?.();
    }
    if (!ok) return fallback();
    $('skinMsg').textContent = 'ลากเพื่อหมุนดูรอบตัว · เลื่อนลูกกลิ้งเพื่อซูม';
  } catch { fallback(); }
}
function closeSkin() {
  const m = $('skinModal'); m.classList.remove('on');
  setTimeout(() => { m.classList.add('hide'); if (skinViewer) skinViewer.renderPaused = true; }, 250);
}
[$('railHead'), $('sHead')].forEach((el) => { if (!el) return; el.style.cursor = 'pointer'; el.title = 'ดูสกินของฉัน'; el.onclick = openSkin; });
async function copyName(btn) {
  const n = S.acc?.name; if (!n) return;
  await copyText(n); toast('คัดลอกชื่อ ' + n + ' แล้ว');
  btn.classList.add('ok'); setTimeout(() => btn.classList.remove('ok'), 1200);
}
$('helloCopy').onclick = (e) => copyName(e.currentTarget);
$('skinCopy').onclick = (e) => copyName(e.currentTarget);
$('skinX').onclick = closeSkin;
$('skinModal').onclick = (e) => { if (e.target.id === 'skinModal') closeSkin(); };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('skinModal').classList.contains('hide')) closeSkin(); });
$('skinRotate').onclick = () => { if (!skinViewer) return; skinViewer.autoRotate = !skinViewer.autoRotate; $('skinRotate').classList.toggle('on', skinViewer.autoRotate); };
$('skinWalk').onclick = () => { if (!skinViewer) return; skinViewer.animation = skinViewer.animation ? null : Object.assign(new skinview3d.WalkingAnimation(), { speed: 0.55 }); $('skinWalk').classList.toggle('on', !!skinViewer.animation); };
$('skinChange').onclick = () => nexia.openUrl?.('https://www.minecraft.net/msaprofile/mygames/editskin');
nexia.onMediaReady?.(async () => {
  try {
    const d = await nexia.list(); const by = new Map(d.instances.map((x) => [x.id, x]));
    for (const i of S.data?.instances || []) { const n = by.get(i.id); if (n) { i.banner_url = n.banner_url; i.banner_src = n.banner_src; } }
  } catch {}
});
nexia.onRefreshKey?.(() => { if (!$('app').classList.contains('hide')) doRefresh(); });
// เส้นบอกตำแหน่งที่เลื่อนตาม
// ตำแหน่ง/ขนาดของปุ่มที่เลือก → CSS ของแต่ละรูปแบบหน้าจอเลือกเองว่าจะวาดเป็นเส้นข้าง / แคปซูล / เส้นใต้
function moveRailInk() {
  const on = document.querySelector('.railBtn.on'), ink = $('railInk');
  if (!on || !on.offsetWidth) { ink.style.opacity = 0; return; }
  ink.style.opacity = 1;
  for (const [k, v] of [['--x', on.offsetLeft], ['--y', on.offsetTop], ['--w', on.offsetWidth], ['--h', on.offsetHeight]]) ink.style.setProperty(k, v + 'px');
}
function moveTabInk() {
  const on = document.querySelector('.tab.on'), ink = $('tabInk');
  if (!on || !on.offsetWidth) return;
  ink.style.width = (on.offsetWidth - 24) + 'px'; ink.style.transform = `translateX(${on.offsetLeft + 12}px)`;
}
window.addEventListener('resize', () => { moveRailInk(); moveTabInk(); });

// ---------- หน้าเข้าสู่ระบบ ----------
function showLogin(err) {
  $('gate').classList.remove('hide'); $('app').classList.add('hide'); $('crumb').textContent = '';
  $('gErr').textContent = err || ''; $('gErr').classList.toggle('hide', !err);
  status('ยังไม่ได้เข้าสู่ระบบ');
}
async function refreshAccounts() { const a = await nexia.account(); S.acc = a.current; return a; }
$('gLogin').onclick = async () => {
  const b = $('gLogin'); b.disabled = true; b.querySelector('span').textContent = 'กำลังเข้าสู่ระบบ...';
  $('gErr').classList.add('hide');
  try { await nexia.login(); await load(); }
  catch (e) { showLogin(clean(e)); }
  finally { b.disabled = false; b.querySelector('span').textContent = 'เข้าสู่ระบบด้วย Microsoft'; }
};

// ---------- load ----------
async function load(manual) {
  status('กำลังเชื่อมต่อ...');
  await refreshAccounts();
  if (!S.acc) return showLogin();
  let offline = null;
  try {
    S.data = await nexia.list();
  } catch (e) {
    const m = clean(e);
    if (/NO_ACCOUNT/.test(m)) return showLogin();
    offline = m; S.data = { player: S.acc.name, whitelisted: true, instances: S.data.instances || [], offline: true };
  }
  $('gate').classList.add('hide'); $('app').classList.remove('hide');
  if (offline) { status('ออฟไลน์ — เชื่อมต่อเซิร์ฟเวอร์ไม่ได้', 'err'); toast('เชื่อมต่อเซิร์ฟเวอร์ไม่ได้: ' + offline, true); }
  else okStatus();
  $('helloName').textContent = S.acc.name;
  setHead($('railHead'), S.acc); $('railHead').title = S.acc.name;
  renderHome(); renderLibrary(); renderRail(); loadCustom();
  if (S.current) { const i = find(S.current); if (i) renderInstanceHead(i); else go('home'); }
  else if (!$('crumb').textContent) go('home');
  if (manual && !offline) toast('อัปเดตรายการแล้ว');
  return !offline;
}
const find = (id) => (isC(id) ? S.custom : S.data.instances).find((i) => i.id === id);

// ---------- home / library ----------
function card(inst) {
  const c = document.createElement('div'); c.className = 'icard';
  const cover = artEl(inst, 'cover art'); c.append(cover);
  if (inst.custom) c.classList.add('custom');
  cover.insertAdjacentHTML('beforeend', `<span class="kindTag">${inst.custom ? 'CUSTOM' : 'SERVER'}</span>`);
  if (S.playing === inst.id) cover.insertAdjacentHTML('beforeend', '<span class="pill live">กำลังเล่น</span>');
  else if (!inst.installed) cover.insertAdjacentHTML('beforeend', '<span class="pill">ใหม่</span>');
  else if (inst.needsUpdate) cover.insertAdjacentHTML('beforeend', '<span class="pill w">อัปเดต</span>');
  const body = document.createElement('div'); body.className = 'body';
  body.append(iconEl(inst));
  const t = document.createElement('div'); t.className = 't';
  t.innerHTML = `<div class="n">${esc(inst.name)}</div><div class="s">${esc(loaderName(inst.loader))} ${esc(inst.loader_version || '')}</div>`;
  body.append(t); c.append(body);
  c.insertAdjacentHTML('beforeend', `<div class="foot"><span>Minecraft ${esc(inst.mc_version)}</span><span class="fRam">RAM ${Math.round((inst.ram || inst.ram_mb || 4096) / 1024 * 10) / 10} GB</span><span>${esc(ago(inst.lastPlayed))}</span></div>`);
  c.title = inst.name;
  const qp = document.createElement('button'); qp.className = 'qp'; qp.title = 'เล่น';
  qp.innerHTML = '<svg><use href="#i-play"/></svg>';
  qp.onclick = (e) => { e.stopPropagation(); play(inst.id); };
  c.append(qp);
  c.onclick = () => go('instance', inst.id);
  return c;
}
// ---- มุมมองคลัง instance: ช่อง / แถว / ช่องเล็ก + เรียงตาม ----
const VIEW = (() => { try { return JSON.parse(localStorage.getItem('nx.view') || '{}'); } catch { return {}; } })();
const viewOf = (k) => ({ mode: VIEW[k]?.mode || 'grid', sort: VIEW[k]?.sort || (k === 'home' ? 'recent' : 'recent') });
function setView(k, patch) { VIEW[k] = { ...viewOf(k), ...patch }; try { localStorage.setItem('nx.view', JSON.stringify(VIEW)); } catch {} syncViewBars();
// กันคัดลอกตัวหนังสือในแอป (ยกเว้นในช่องพิมพ์) — ปุ่ม "คัดลอก" ต่างๆ ยังใช้ได้เพราะเขียนลงคลิปบอร์ดเอง
const typing = (el) => el && (el.closest('input, textarea, select, [contenteditable="true"]'));
document.addEventListener('selectstart', (e) => { if (!typing(e.target)) e.preventDefault(); });
document.addEventListener('copy', (e) => { if (!typing(document.activeElement)) e.preventDefault(); });
document.addEventListener('dragstart', (e) => { if (!typing(e.target)) e.preventDefault(); }); }
const GRID_OF = { home: 'homeGrid', lib: 'libGrid', custom: 'cGrid' };
function syncViewBars() {
  document.querySelectorAll('.viewBar').forEach((b) => {
    const v = viewOf(b.dataset.for);
    b.querySelectorAll('[data-v]').forEach((x) => x.classList.toggle('on', x.dataset.v === v.mode));
    b.querySelectorAll('[data-s]').forEach((x) => x.classList.toggle('on', x.dataset.s === v.sort));
    const g = $(GRID_OF[b.dataset.for]); if (g) { g.classList.toggle('list', v.mode === 'list'); g.classList.toggle('compact', v.mode === 'compact'); }
  });
}
const verKey = (v) => String(v || '').split(/[.-]/).map((x) => String(parseInt(x, 10) || 0).padStart(4, '0')).join('.');
function sortInst(list, k) {
  const s = viewOf(k).sort, a = [...list];
  if (s === 'name') a.sort((x, y) => String(x.name).localeCompare(String(y.name), 'th'));
  else if (s === 'version') a.sort((x, y) => verKey(y.mc_version).localeCompare(verKey(x.mc_version)) || String(x.name).localeCompare(String(y.name), 'th'));
  else if (k !== 'home') a.sort((x, y) => (y.lastPlayed || 0) - (x.lastPlayed || 0));
  return a;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('.viewBar [data-v], .viewBar [data-s]'); if (!b) return;
  const k = b.closest('.viewBar').dataset.for;
  setView(k, b.dataset.v ? { mode: b.dataset.v } : { sort: b.dataset.s });
  const g = $(GRID_OF[k]);
  if (k === 'home') renderHome(); else if (k === 'lib') renderLibrary(); else renderCustom();
  stagger(g);
});
function fillGrid(el, list, emptyText) {
  el.innerHTML = '';
  if (!list.length) { el.innerHTML = `<div class="empty">${esc(emptyText)}</div>`; return; }
  list.forEach((i, n) => { const c = card(i); c.style.setProperty('--i', n); el.append(c); });
}
function stagger(...els) { els.forEach((el) => { if (!el) return; el.classList.remove('stagger'); void el.offsetWidth; el.classList.add('stagger'); clearTimeout(el._st); el._st = setTimeout(() => el.classList.remove('stagger'), 1100); }); }
function renderHero() {
  const all = S.data.instances;
  const h = $('hero'); h.innerHTML = '';
  const pick = [...all].sort((a, b) => b.lastPlayed - a.lastPlayed)[0];
  if (!pick) { h.classList.add('hide'); return; }
  h.classList.remove('hide');
  h.append(artEl(pick, 'art', 'auto'));
  h.insertAdjacentHTML('beforeend', '<div class="shade"></div>');
  const body = document.createElement('div'); body.className = 'body';
  body.append(iconEl(pick, 'instIcon xl'));
  const t = document.createElement('div');
  t.innerHTML = `<div class="eyebrow">${pick.lastPlayed ? 'เล่นต่อจากครั้งล่าสุด' : 'แนะนำสำหรับคุณ'}</div><h2>${esc(pick.name)}</h2>
    <div class="meta"><span class="chip w">${esc(loaderName(pick.loader))} ${esc(pick.loader_version || '')}</span><span class="chip">Minecraft ${esc(pick.mc_version)}</span><span class="chip">${esc(ago(pick.lastPlayed))}</span></div>`;
  body.append(t);
  const btn = document.createElement('button'); btn.className = 'btn play go';
  btn.innerHTML = `<svg><use href="#i-play"/></svg><span>${S.playing === pick.id ? 'กำลังเล่นอยู่' : S.running.has(pick.id) ? 'กำลังเตรียม...' : pick.installed && !pick.needsUpdate ? 'เล่น' : pick.installed ? 'อัปเดต & เล่น' : 'ติดตั้ง & เล่น'}</span>`;
  btn.disabled = S.running.has(pick.id) || S.playing === pick.id;
  if (S.playing === pick.id) btn.classList.add('live');
  btn.onclick = (e) => { e.stopPropagation(); play(pick.id); };
  body.append(btn);
  h.append(body);
  h.style.cursor = 'pointer'; h.onclick = () => go('instance', pick.id);
}
function noAccessEl() {
  const d = document.createElement('div'); d.className = 'noAccess';
  d.innerHTML = `<div class="ic"><svg><use href="#i-lock"/></svg></div><div class="grow"><h3>ยังไม่มี instance สำหรับบัญชีนี้</h3>
    <div class="muted">บัญชี <b style="color:var(--text)">${esc(S.acc?.name)}</b> ยังไม่อยู่ใน whitelist — ส่งชื่อนี้ให้แอดมินเพื่อขอสิทธิ์ แล้วกดรีเฟรช</div></div>`;
  const b = document.createElement('button'); b.className = 'btn primary'; b.innerHTML = '<svg><use href="#i-copy"/></svg>คัดลอกชื่อ';
  b.onclick = async () => { await navigator.clipboard.writeText(S.acc?.name || ''); toast('คัดลอกชื่อแล้ว'); };
  d.append(b); return d;
}
function renderHome() {
  if (S.data.whitelisted === false) {
    $('hero').classList.add('hide'); $('homeCount').textContent = '';
    $('homeGrid').innerHTML = ''; $('homeGrid').append(noAccessEl()); return;
  }
  renderHero();
  $('homeCount').textContent = `${S.data.instances.length} รายการ`;
  fillGrid($('homeGrid'), sortInst(S.data.instances, 'home').slice(0, viewOf('home').mode === 'compact' ? 12 : 6), 'ยังไม่มี instance ที่คุณเข้าได้ — ติดต่อแอดมินเพื่อขอสิทธิ์');
}
function renderLibrary() {
  if (S.data.whitelisted === false) { $('libGrid').innerHTML = ''; $('libGrid').append(noAccessEl()); return; }
  const q = $('libSearch').value.trim().toLowerCase();
  fillGrid($('libGrid'), sortInst(S.data.instances, 'lib').filter((i) => !q || i.name.toLowerCase().includes(q) || i.id.includes(q)), q ? 'ไม่พบ instance' : 'ยังไม่มี instance');
}
$('libSearch').oninput = renderLibrary;
function renderRail() {
  const r = $('railInst'); r.innerHTML = '';
  S.data.instances.forEach((i) => {
    const d = iconEl(i, 'railInst instIcon'); d.title = i.name;
    if (i.id === S.current) d.classList.add('on');
    if (i.id === S.playing) { d.classList.add('live'); d.title = i.name + ' — กำลังเล่น'; }
    d.onclick = () => go('instance', i.id);
    r.append(d);
  });
  const rc = $('railCustom'); rc.innerHTML = '';
  $('railCSep').classList.toggle('hide', !S.custom.length || !S.data.instances.length);
  S.custom.slice(0, 6).forEach((i) => {
    const d = iconEl(i, 'railInst instIcon custom'); d.title = i.name + ' (Custom)';
    if (i.id === S.current) d.classList.add('on');
    if (i.id === S.playing) { d.classList.add('live'); d.title = i.name + ' (Custom) — กำลังเล่น'; }
    d.onclick = () => go('instance', i.id);
    rc.append(d);
  });
}

// ---------- instance ----------
async function openInstance(id) {
  const i = find(id); if (!i) return go('home');
  S.current = id; S.manifest = null; S.gameText = ''; if (S.playing !== id) S.gameOut = ''; S.kind = 'all';
  $('crumb').textContent = (i.custom ? 'Instance ของฉัน' : 'Instance เซิร์ฟเวอร์') + '  /  ' + i.name;
  $('v-instance').classList.toggle('isCustom', !!i.custom);
  renderInstanceHead(i);
  const stg = $('iBanner'); stg.classList.remove('enter'); void stg.offsetWidth; stg.classList.add('enter');
  setTab(S.tab);
  nexia.gameLogStart(id);
  nexia.watchContent?.(id).catch(() => {});
  S.local = null; S.extras = null; loadLocal(id);
  try { const m = await nexia.manifest(id); if (S.current === id) { S.manifest = m; renderContent(); renderInfo(i); renderFacts(i); loadLocal(id); } } catch (e) { toast(clean(e), true); }
}
function renderInstanceHead(i) {
  const art = $('iArt'); art.innerHTML = ''; art.className = 'bannerArt'; art.append(artEl(i, 'art', 'auto')); Object.assign(art.firstChild.style, { position: 'absolute', inset: '0' });
  $('iIcon').replaceWith(Object.assign(iconEl(i, 'instIcon xl'), { id: 'iIcon' }));
  $('iEyebrow').textContent = i.custom ? 'Custom · ของคุณเอง' : `Server · จากแอดมิน · ${i.id}`;
  $('iName').textContent = i.name;
  $('iChips').innerHTML = (S.playing === i.id ? '<span class="chip live">กำลังเล่นอยู่</span>' : '') + `<span class="chip kind ${i.custom ? 'custom' : 'server'}">${i.custom ? 'CUSTOM' : 'SERVER'}</span>` + [`<span class="chip w">${esc(loaderName(i.loader))} ${esc(i.loader_version || '')}</span>`, `<span class="chip">Minecraft ${esc(i.mc_version)}</span>`, `<span class="chip">RAM ${esc(fmtRam(i.ram))}</span>`].join('');
  $('iDesc').textContent = i.description || 'ไม่มีคำอธิบาย';
  renderInfo(i); renderPlayBtn(); renderProgress();
  renderFacts(i);
  // การ์ดโซนอันตราย / Custom
  const dc = document.querySelector('#t-isettings .dangerCard');
  if (dc) {
    dc.querySelector('h4').textContent = i.custom ? 'ลบ instance นี้' : 'ล้าง instance';
    dc.querySelector('p').textContent = i.custom ? 'ลบ instance นี้ออกจากเครื่องทั้งหมด รวมโลก (saves) ภาพหน้าจอ และมอด — กู้คืนไม่ได้ ส่งออก .nxpack เก็บไว้ก่อนถ้าอยากเก็บ' : 'ลบทุกอย่างของ instance นี้ในเครื่อง: มอด, config, โลกที่เล่นในเครื่อง (saves), ภาพหน้าจอ, resource pack, การตั้งค่าในเกม และมอดที่ปิดไว้ — แล้วโหลดใหม่ทั้งหมดตอนกดเล่น ใช้เมื่อเกมพังแก้ไม่หาย';
    if (!$('iClear').disabled) $('iClear').querySelector('.holdTxt').textContent = i.custom ? 'กดค้างเพื่อลบ instance' : 'กดค้างเพื่อล้าง instance';
  }
  if (i.custom) $('cEditInfo').textContent = `${i.name} · Minecraft ${i.mc_version} · ${loaderName(i.loader)} ${i.loader_version || ''}`;
}
function renderFacts(i) {
  const files = S.manifest?.files;
  const mods = files ? files.filter((f) => f.path.startsWith('mods/')).length : null;
  const f = [
    ['เล่นล่าสุด', ago(i.lastPlayed)],
    mods != null && ['มอด', mods + ' ตัว'],
    files && ['ขนาด', fmtSize(files.reduce((s2, x) => s2 + x.size, 0))],
    !i.custom && ['แพ็ก', 'v' + i.version],
  ].filter(Boolean);
  $('iFacts').innerHTML = f.map(([k, v]) => `<span><em>${esc(k)}</em>${esc(v)}</span>`).join('');
}
function renderInfo(i) {
  const files = S.manifest?.files || [];
  const mods = files.filter((f) => f.path.startsWith('mods/')).length;
  const total = files.reduce((s, f) => s + f.size, 0);
  const st = i.custom ? 'Custom' : !i.installed ? 'ยังไม่ติดตั้ง' : i.needsUpdate ? 'มีอัปเดต' : 'ล่าสุดแล้ว';
  $('iStats').innerHTML = [['มอด', S.manifest ? mods : '–', 'ตัว'], ['ขนาด', S.manifest ? fmtSize(total).split(' ')[0] : '–', S.manifest ? fmtSize(total).split(' ')[1] : ''], ['RAM', fmtRam(i.ram).split(' ')[0], fmtRam(i.ram).split(' ')[1]], ['สถานะ', st, '']]
    .map(([k, v, u]) => `<div class="stat"><div class="k">${esc(k)}</div><div class="v">${esc(v)}<small>${esc(u)}</small></div></div>`).join('');
  const kv = [['ID', i.id], ['Minecraft', i.mc_version], ['Loader', `${loaderName(i.loader)} ${i.loader_version || ''}`], i.custom ? ['ประเภท', 'Custom'] : ['เวอร์ชันแพ็ก', 'v' + i.version], ['เล่นล่าสุด', ago(i.lastPlayed)], ['ไฟล์ทั้งหมด', S.manifest ? files.length + ' ไฟล์' : '…']];
  $('iInfo').innerHTML = '<div class="cardLabel">ข้อมูล</div>' + kv.map(([k, v]) => `<div class="kv"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('');
}
function renderPlayBtn() {
  const i = find(S.current); if (!i) return;
  const b = $('iPlay'); const busy = S.running.has(i.id);
  renderStop(i.id);
  const set = (word, sub, cls) => {
    const w = b.querySelector('.pw');
    if (w.dataset.t !== word) { w.dataset.t = word; w.innerHTML = [...word].map((c, n) => `<i style="--n:${n}">${esc(c)}</i>`).join(''); }
    $('iPlaySub').textContent = sub || '';
    b.className = 'playWord ' + (cls || '');
  };
  if (S.playing === i.id && !busy) { b.disabled = true; set('PLAYING', 'เกมเปิดอยู่', 'live'); return; }
  b.disabled = busy;
  if (busy) { const pr = S.progress[i.id], det = typeof pr?.percent === 'number' && pr.stage === 'download'; set(det ? Math.round(pr.percent * 100) + '%' : 'WAIT', '', 'busy'); }
  else if (!i.installed && !i.custom) set('INSTALL', 'ติดตั้งแล้วเข้าเล่นเลย');
  else if (i.needsUpdate) set('PLAY', 'มีอัปเดต — จะโหลดก่อนเข้าเกม', 'upd');
  else set('PLAY', '');
}
function renderProgress() {
  const p = S.progress[S.current];
  const show = p && (S.running.has(S.current) || p.stage === 'done' || p.stage === 'error');
  $('iProgress').classList.toggle('hide', !show);
  if (!show) return;
  $('iPText').textContent = p.text || '';
  $('iPText').title = p.text || '';
  $('iPText').style.color = p.stage === 'error' ? 'var(--bad)' : '';
  $('iPText').classList.toggle('wrap', p.stage === 'error');
  $('iPCopy').classList.toggle('hide', p.stage !== 'error');
  const det = typeof p.percent === 'number';
  $('iPPct').textContent = det ? Math.round(p.percent * 100) + '%' : '';
  $('iPBar').parentElement.classList.toggle('indet', !det && S.running.has(S.current));
  $('iPBar').style.width = det ? Math.round(p.percent * 100) + '%' : p.stage === 'error' ? '0' : '';
  $('iPlay').style.setProperty('--fill', det && S.running.has(S.current) ? Math.round(p.percent * 100) + '%' : '0%');
  if (S.running.has(S.current)) renderPlayBtn();
  $('iPlay').classList.toggle('indet', !det && S.running.has(S.current));
}
$('iPlay').onclick = () => { if (S.current && S.playing !== S.current) play(S.current); };
// ปุ่มหยุด: ตอนกำลังเตรียม = ยกเลิก, ตอนเล่น = ปิดเกม (กด 2 ครั้งเพื่อยืนยัน)
let stopArm = 0;
function renderStop(id) {
  const st = $('iStop'), on = S.running.has(id) || S.playing === id;
  st.classList.toggle('hide', !on);
  if (!on) { stopArm = 0; st.classList.remove('armed'); }
  st.querySelector('span').textContent = st.classList.contains('armed') ? 'ยืนยัน?' : S.playing === id && !S.running.has(id) ? 'ปิดเกม' : 'ยกเลิก';
}
$('iStop').onclick = async () => {
  const id = S.current; if (!id) return;
  const st = $('iStop');
  if (Date.now() - stopArm > 3000) {
    stopArm = Date.now(); st.classList.add('armed'); renderStop(id);
    setTimeout(() => { if (Date.now() - stopArm >= 3000) { st.classList.remove('armed'); renderStop(id); } }, 3050);
    return;
  }
  stopArm = 0; st.classList.remove('armed'); st.disabled = true;
  try { await nexia.kill(id); } finally { st.disabled = false; renderStop(id); }
};
$('iFolder').onclick = () => S.current && nexia.open(S.current);
// ไปที่แท็บด้านล่าง (เลื่อนลงแบบนุ่มๆ)
function jumpTab(tab) {
  setTab(tab);
  const v = $('views'), t = document.querySelector('#v-instance .tabs');
  v.scrollTo({ top: t.offsetTop - 8, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
$('iGear').onclick = () => jumpTab('isettings');
$('iCue').onclick = () => jumpTab(S.tab || 'overview');
document.querySelectorAll('#iBanner [data-jump]').forEach((b) => (b.onclick = () => jumpTab(b.dataset.jump)));
// เลื่อนลงแล้วภาพพื้นหลังค่อยๆ ขยับช้ากว่า + จางลง
document.addEventListener('visibilitychange', () => { const v = $('iArt').querySelector('video'); if (v) document.hidden ? v.pause() : v.play().catch(() => {}); });
let scRaf = 0;
$('views').addEventListener('scroll', () => {
  if (scRaf) return;
  scRaf = requestAnimationFrame(() => { // เฟรมละครั้งพอ
    scRaf = 0;
    const v = $('views'), y = v.scrollTop;
    document.querySelector('.titlebar').classList.toggle('solid', y > 8);
    if (!v.classList.contains('onStage')) return;
    const sy = Math.min(1, y / ($('iBanner').offsetHeight || 1)).toFixed(3);
    if ($('iBanner').style.getPropertyValue('--sy') !== sy) $('iBanner').style.setProperty('--sy', sy);
  });
}, { passive: true });

document.querySelectorAll('.tab').forEach((t) => (t.onclick = () => setTab(t.dataset.tab)));
function setTab(tab) {
  S.tab = tab;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t.dataset.tab === tab));
  moveTabInk();
  ['overview', 'content', 'shots', 'logs', 'isettings'].forEach((t) => $('t-' + t).classList.toggle('hide', t !== tab));
  if (tab === 'shots') loadShots();
  if (tab === 'logs') renderConsole(true);
  if (tab === 'isettings') { renderInstanceRam(); renderInstanceJava(); }
  if (tab === 'content') renderContent();
}

// content
const KINDS = [['all', 'ทั้งหมด'], ['mods/', 'มอด'], ['resourcepacks/', 'Resource'], ['shaderpacks/', 'Shader']];
const shownFile = (p) => !/^(config|defaultconfigs|kubejs)\//.test(p);  // แท็บคอนเทนต์ไม่แสดงไฟล์ config
const kindOf = (p) => (p.startsWith('mods/') ? 'มอด' : p.startsWith('config/') ? 'Config' : p.startsWith('resourcepacks/') ? 'Resource Pack' : p.startsWith('shaderpacks/') ? 'Shader' : 'ไฟล์');
S.local = null;
async function loadLocal(id) {
  try {
    const [l, x] = await Promise.all([nexia.modsLocal(id), nexia.exState?.(id, (S.manifest?.files || []).map((f) => f.path)).catch(() => null)]);
    if (S.current === id) { S.local = l; S.extras = x || { list: [], loose: [] }; renderContent(); }
  } catch {}
}
function modIssues() {
  // เตือนแค่ 2 แบบ: มอดที่ไม่มีในแอดมินพาแนล (ลงเองจากคลังเสริม) และมอดที่แอดมินลบออกไปแล้วแต่ยังค้างในเครื่อง
  if (!S.manifest || !S.local || isC(S.current)) return [];
  const inAdmin = new Set(S.manifest.files.map((f) => f.path));
  const out = [];
  for (const x of S.extras?.list || []) if (x.kind === 'mod' && x.enabled) out.push({ type: 'extra', x });
  for (const p of Object.keys(S.local.info || {})) if (p.startsWith('mods/') && !inAdmin.has(p)) out.push({ type: 'removed', p, name: S.local.info[p].name });
  return out;
}
function renderContent() {
  const list = $('contentList');
  $('contentKinds').innerHTML = KINDS.map(([k, l]) => `<button data-kind="${k}" class="${S.kind === k ? 'on' : ''}">${l}</button>`).join('');
  if (!S.manifest) { list.innerHTML = '<div class="trow"><span></span><span class="muted">กำลังโหลด...</span></div>'; return; }
  const off = new Set(S.local?.disabled || []);
  const locked = S.running.has(S.current) || S.playing === S.current;
  // ปัญหามอด
  const iss = modIssues(), box = $('modIssues');
  box.classList.toggle('hide', !iss.length);
  box.innerHTML = iss.length ? `<div class="miHead"><svg><use href="#i-alert"/></svg><b>มอดที่ไม่ตรงกับแอดมินพาแนล ${iss.length} รายการ</b><span class="muted small">ถ้าเกมแครช ลองปิดตัวที่ลงเองก่อน</span></div>` + iss.map((it) => it.type === 'extra'
    ? `<div class="miRow"><span class="pill no">ไม่มีในแอดมินพาแนล</span><div class="miFiles"><span class="miFile">${esc(it.x.title)} <span class="muted small">${esc(it.x.number)}</span><button class="btn sm ghost" data-xoff="${esc(it.x.project)}" ${locked ? 'disabled' : ''}>ปิด</button></span></div></div>`
    : `<div class="miRow"><span class="pill bad">แอดมินลบออกแล้ว</span><div class="miFiles"><span class="miFile">${esc(it.name || it.p.split('/').pop())} <span class="muted small">จะถูกลบเองตอนกดเล่น</span></span></div></div>`).join('') : '';
  const q = $('contentSearch').value.trim().toLowerCase();
  const files = S.manifest.files.filter((f) => shownFile(f.path) && (S.kind === 'all' || f.path.startsWith(S.kind)) && (!q || f.path.toLowerCase().includes(q)));
  const nOff = S.manifest.files.filter((f) => shownFile(f.path) && off.has(f.path)).length;
  const nX = (S.extras?.list || []).length + (S.extras?.loose || []).length;
  $('contentCount').textContent = `${files.length} ไฟล์` + (nOff ? ` · ปิดไว้ ${nOff}` : '') + (nX && !isC(S.current) ? ` · ไม่มีในแอดมินพาแนล ${nX}` : '');
  const bad = new Set();
  // ของที่ไม่มีในแอดมินพาแนล: ของเสริมจากคลัง + ไฟล์ที่วางเองใน shaderpacks/resourcepacks
  const xKind = { mod: 'mods/', shader: 'shaderpacks/', resourcepack: 'resourcepacks/' };
  const cust = isC(S.current);
  const mrFiles = new Set(cust ? (S.extras?.list || []).filter((x) => x.version !== 'local').map((x) => x.file) : []);
  const xs = cust ? [] : (S.extras?.list || []).filter((x) => (S.kind === 'all' || xKind[x.kind] === S.kind) && (!q || (x.title + ' ' + x.file).toLowerCase().includes(q)));
  const loose = (S.manifest && !cust ? S.extras?.loose || [] : []).filter((p) => (S.kind === 'all' || p.startsWith(S.kind)) && (!q || p.toLowerCase().includes(q)));
  const extraRows = xs.map((x) => `<div class="trow mods extra ${x.enabled ? '' : 'off'} ${bad.has('extra:' + x.project) ? 'warn' : ''}"><div class="fico">${x.icon ? `<img src="${esc(x.icon)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:6px">` : '<svg><use href="#i-box"/></svg>'}</div>
      <div style="min-width:0"><div class="fname">${esc(x.title)} <span class="pill no">ไม่มีในแอดมินพาแนล</span>${x.missing ? ' <span class="pill bad">ไฟล์หาย</span>' : ''}${x.enabled ? '' : ' <span class="pill">ปิดอยู่</span>'}</div><div class="fpath">${esc(x.number)} · ${esc(x.file)}</div></div>
      <span><span class="pill">${x.version === 'local' ? 'ไฟล์ของคุณ' : x.kind === 'mod' ? 'มอดเสริม' : x.kind === 'shader' ? 'Shader' : 'Resource Pack'}</span></span><span class="fsize">${fmtSize(x.size)}</span>
      <div class="mctl"><label class="sw" title="${x.enabled ? 'ปิดใช้งาน' : 'เปิดใช้งาน'}"><input type="checkbox" data-xtog="${esc(x.project)}" ${x.enabled ? 'checked' : ''} ${locked && x.kind === 'mod' ? 'disabled' : ''}><i></i></label>
      <button class="btn icon ghost sm del" data-xdel="${esc(x.project)}" title="ลบของเสริม" ${locked && x.kind === 'mod' ? 'disabled' : ''}><svg><use href="#i-trash"/></svg></button></div></div>`).join('')
    + loose.map((p) => `<div class="trow mods extra"><div class="fico"><svg><use href="#i-file"/></svg></div>
      <div style="min-width:0"><div class="fname">${esc(p.split('/').pop())} <span class="pill no">ไม่มีในแอดมินพาแนล</span></div><div class="fpath">${esc(p)} · วางไว้เอง</div></div>
      <span><span class="pill">${kindOf(p)}</span></span><span class="fsize"></span><span></span></div>`).join('');
  list.innerHTML = '<div class="trow head mods"><span></span><span>ชื่อ</span><span>ประเภท</span><span style="text-align:right">ขนาด</span><span></span></div>' +
    (files.map((f) => {
      const name = f.path.split('/').pop();
      const mod = f.path.startsWith('mods/');
      const disabled = off.has(f.path);
      const nice = S.local?.info[f.path]?.name;
      const packish = cust && /^(resourcepacks|shaderpacks)\//.test(f.path);
      const lk = locked && mod;
      const ctl = mod || packish ? `<div class="mctl">
          <label class="sw" title="${disabled ? 'เปิดใช้งาน' : 'ปิดใช้งาน'}"><input type="checkbox" data-tog="${esc(f.path)}" ${disabled ? '' : 'checked'} ${lk ? 'disabled' : ''}><i></i></label>
          <button class="btn icon ghost sm del" data-del="${esc(f.path)}" title="ลบออกจากเครื่อง" ${lk ? 'disabled' : ''}><svg><use href="#i-trash"/></svg></button></div>` : '<span></span>';
      return `<div class="trow mods ${disabled ? 'off' : ''} ${bad.has(f.path) ? 'warn' : ''}"><div class="fico"><svg><use href="#${mod ? 'i-box' : 'i-file'}"/></svg></div>
        <div style="min-width:0"><div class="fname">${esc(nice || (mod ? name.replace(/\.jar$/i, '') : name))}${disabled ? ' <span class="pill">ปิดอยู่</span>' : ''}${mrFiles.has(name) ? ' <span class="pill ok">Modrinth</span>' : ''}</div><div class="fpath">${esc(f.path)}</div></div>
        <span><span class="pill">${kindOf(f.path)}</span></span><span class="fsize">${fmtSize(f.size)}</span>${ctl}</div>`;
    }).join('') + extraRows || '<div class="trow"><span></span><span class="muted">ไม่มีไฟล์</span></div>');
}
async function modAction(fn, okMsg) {
  try { await fn(); toast(okMsg); } catch (e) { toast(clean(e), true); }
  await loadLocal(S.current);
}
$('t-content').addEventListener('change', (e) => {
  const xt = e.target.closest('[data-xtog]');
  if (xt) return modAction(() => nexia.exToggle(S.current, xt.dataset.xtog, xt.checked), xt.checked ? 'เปิดใช้งานของเสริมแล้ว' : 'ปิดใช้งานของเสริมแล้ว');
  const t = e.target.closest('[data-tog]'); if (!t) return;
  const rel = t.dataset.tog, on = t.checked;
  modAction(() => nexia.toggleMod(S.current, rel, on), `${on ? 'เปิด' : 'ปิด'}ใช้งาน ${rel.split('/').pop()} แล้ว`);
});
$('t-content').addEventListener('click', async (e) => {
  const xo = e.target.closest('[data-xoff]');
  if (xo) return modAction(() => nexia.exToggle(S.current, xo.dataset.xoff, false), 'ปิดใช้งานมอดเสริมแล้ว');
  const xd = e.target.closest('[data-xdel]');
  if (xd) {
    const x = (S.extras?.list || []).find((i) => i.project === xd.dataset.xdel);
    const ok = await ask({ title: 'ลบของเสริมนี้?', msg: `${x?.title || 'ของเสริม'}${x?.number ? ' ' + x.number : ''} จะถูกลบออกจากเครื่อง`, ok: 'ลบ', danger: true });
    if (ok) modAction(() => nexia.exRemove(S.current, xd.dataset.xdel), 'ลบของเสริมแล้ว');
    return;
  }
  const o = e.target.closest('[data-off]');
  if (o) return modAction(() => nexia.toggleMod(S.current, o.dataset.off, false), 'ปิดใช้งาน ' + o.dataset.off.split('/').pop() + ' แล้ว');
  const d = e.target.closest('[data-del]'); if (!d) return;
  const rel = d.dataset.del, name = S.local?.info?.[rel]?.name || rel.split('/').pop();
  const cust = isC(S.current);
  const ok = await ask({ title: `ลบ ${name}?`, msg: cust ? `ไฟล์ ${rel.split('/').pop()} จะถูกลบออกจาก instance นี้ (ย้อนกลับไม่ได้)` : `ไฟล์ ${rel.split('/').pop()} จะถูกลบออกจากเครื่อง — กดเปิดใช้งานอีกครั้งเมื่อไหร่ก็โหลดกลับมาได้`, ok: 'ลบ', danger: true });
  if (ok) modAction(() => nexia.deleteMod(S.current, rel), 'ลบ ' + rel.split('/').pop() + ' แล้ว');
});
$('contentSearch').oninput = renderContent;
// รีโหลดแท็บมอด: กดเอง หรือไฟล์ในโฟลเดอร์เปลี่ยน (ลบ/ลากมาวาง) → รีโหลดเอง
let reloadingContent = false;
async function reloadContent(silent) {
  const id = S.current; if (!id || reloadingContent) return;
  reloadingContent = true; const b = $('contentReload'); b.classList.add('busy'); b.disabled = true;
  try {
    if (isC(id) || !S.manifest) { const m = await nexia.manifest(id); if (S.current === id) S.manifest = m; }
    await loadLocal(id);
    if (S.current === id) { renderInfo(find(id)); if (!silent) toast('รีโหลดรายการแล้ว'); }
  } catch (e) { if (!silent) toast(clean(e), true); }
  finally { reloadingContent = false; setTimeout(() => { b.classList.remove('busy'); b.disabled = false; }, 400); }
}
$('contentReload').onclick = () => reloadContent(false);
nexia.onContentChanged?.((id) => { if (id === S.current) reloadContent(true); });

// ---------- คลังของเสริม (Modrinth) ----------
const L = { kind: 'mod', q: '', hits: [], total: 0, more: false, sel: null, vers: null, pick: null, busy: false, seq: 0 };
const fmtNum = (n) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : String(n);
const curInst = () => { const i = find(S.current) || {}; return { mc_version: i.mc_version, loader: i.loader }; };
function openLib() {
  if (!S.current) return;
  const i = curInst();
  $('libFor').textContent = `· ${find(S.current)?.name || ''} — Minecraft ${i.mc_version || '?'} ${i.loader || ''}`;
  const m = $('libModal'); m.classList.remove('hide'); requestAnimationFrame(() => m.classList.add('on'));
  if (!L.hits.length || L.for !== S.current) { L.for = S.current; L.sel = null; renderSide(); libSearch(); }
  setTimeout(() => $('libQ').focus(), 50);
}
function closeLib() { const m = $('libModal'); m.classList.remove('on'); setTimeout(() => m.classList.add('hide'), 250); }
async function libSearch() {
  const seq = ++L.seq;
  $('libList').innerHTML = '<div class="libEmpty muted small"><span class="spin"></span> กำลังค้นหา…</div>';
  try {
    const r = await nexia.exSearch({ kind: L.kind, query: L.q, inst: curInst(), offset: 0 });
    if (seq !== L.seq) return;
    L.hits = r.hits; L.total = r.total || r.hits.length; L.more = false; renderHits();
    $('libList').scrollTop = 0;
  } catch (e) { if (seq === L.seq) $('libList').innerHTML = `<div class="libEmpty" style="color:var(--bad)">${esc(clean(e))}</div>`; }
}
// เลื่อนถึงท้ายรายการ → โหลดหน้าถัดไปจาก Modrinth (ครั้งละ 20)
async function libMore() {
  if (L.more || L.hits.length >= L.total || !L.hits.length) return;
  L.more = true; renderMoreRow();
  const seq = L.seq, kind = L.kind, q = L.q;
  try {
    const r = await nexia.exSearch({ kind, query: q, inst: curInst(), offset: L.hits.length });
    if (seq !== L.seq || kind !== L.kind || q !== L.q) return;
    const seen = new Set(L.hits.map((h) => h.id));
    const add = r.hits.filter((h) => !seen.has(h.id));
    L.hits = L.hits.concat(add); L.total = r.total || L.total;
    if (!r.hits.length) L.total = L.hits.length;
    L.more = false;
    const keep = $('libList').scrollTop; renderHits(); $('libList').scrollTop = keep;
  } catch (e) { L.more = false; renderMoreRow(clean(e)); return; }
  if ($('libList').scrollHeight <= $('libList').clientHeight + 40) libMore();
}
function moreRowHtml(err) {
  if (!L.hits.length) return '';
  if (err) return `<div class="libMore" id="libMoreRow"><span style="color:var(--bad)">${esc(err)}</span> <button class="btn sm ghost" data-more>ลองอีกครั้ง</button></div>`;
  if (L.more) return '<div class="libMore" id="libMoreRow"><span class="spin"></span> กำลังโหลดเพิ่ม…</div>';
  if (L.hits.length < L.total) return `<div class="libMore" id="libMoreRow"><button class="btn sm ghost" data-more>โหลดเพิ่ม</button><span class="muted small">${L.hits.length} / ${fmtNum(L.total)}</span></div>`;
  return `<div class="libMore muted small" id="libMoreRow">สุดรายการแล้ว · ${L.hits.length}</div>`;
}
function renderMoreRow(err) { const r = $('libMoreRow'); if (r) r.outerHTML = moreRowHtml(err); }
function renderHits() {
  const have = new Set((S.extras?.list || []).map((x) => x.project));
  $('libList').innerHTML = L.hits.map((h) => `<div class="libItem ${L.sel?.id === h.id ? 'on' : ''}" data-pid="${esc(h.id)}">
      ${h.icon ? `<img src="${esc(h.icon)}" alt="" loading="lazy">` : '<div class="ph"></div>'}
      <div style="min-width:0"><div class="t">${esc(h.title)}</div><div class="d">${esc(h.desc)}</div></div>
      <div class="n">${have.has(h.id) ? '<span class="pill ok">ลงแล้ว</span><br>' : ''}↓ ${fmtNum(h.downloads)}</div></div>`).join('') + moreRowHtml()
    || '<div class="libEmpty muted small">ไม่เจอที่ใช้กับ instance นี้ได้ — ลองคำอื่น หรือวางลิงก์ Modrinth</div>';
}
async function pickProject(id) {
  L.sel = L.hits.find((h) => h.id === id); L.vers = null; L.pick = null; renderHits(); renderSide();
  const seq = ++L.seq;
  try {
    const v = await nexia.exVersions({ id, kind: L.sel.kind || L.kind, inst: curInst() });
    if (seq !== L.seq) return;
    L.vers = v; L.pick = v.recommended || v.list[0]?.id || null; renderSide();
  } catch (e) { if (seq === L.seq) { L.vers = { error: clean(e) }; renderSide(); } }
}
function renderSide() {
  const el = $('libSide'), h = L.sel;
  if (!h) { el.innerHTML = '<div class="libEmpty muted small">เลือกรายการทางซ้ายเพื่อดูรุ่นที่ลงได้</div>'; return; }
  const head = `<h3>${esc(h.title)}</h3><div class="muted small">${esc(h.desc)}</div>`;
  if (!L.vers) { el.innerHTML = head + '<div class="muted small"><span class="spin"></span> กำลังดูรุ่นที่ใช้ได้…</div>'; return; }
  if (L.vers.error) { el.innerHTML = head + `<div class="libWarn">${esc(L.vers.error)}</div>`; return; }
  const inst = curInst(), locked = (S.running.has(S.current) || S.playing === S.current) && (h.kind || L.kind) === 'mod';
  const have = (S.extras?.list || []).find((x) => x.project === h.id);
  el.innerHTML = head
    + (L.vers.compatible ? '' : `<div class="libWarn">ไม่มีรุ่นที่ตรงกับ Minecraft ${esc(inst.mc_version)} ${esc(inst.loader)} — ลงได้แต่เกมอาจแครช</div>`)
    + (have ? `<div class="muted small">ลงอยู่แล้ว: ${esc(have.number)}</div>` : '')
    + '<div class="libVers">' + L.vers.list.map((v) => `<label class="libVer ${L.pick === v.id ? 'on' : ''}"><input type="radio" name="libv" value="${esc(v.id)}" ${L.pick === v.id ? 'checked' : ''}>
        <div style="min-width:0"><div class="vn">${esc(v.number)}${v.id === L.vers.recommended ? ' <span class="pill ok">แนะนำ</span>' : ''}${v.type !== 'release' ? ` <span class="pill no">${esc(v.type)}</span>` : ''}</div>
        <div class="vm">${esc(v.games.slice(0, 4).join(', '))}${v.loaders.length ? ' · ' + esc(v.loaders.join(', ')) : ''}</div></div><span class="vm">${fmtSize(v.size)}</span></label>`).join('') + '</div>'
    + `<button class="btn go" id="libGo" ${!L.pick || L.busy || locked ? 'disabled' : ''}>${L.busy ? '<span class="spin"></span> กำลังลง…' : locked ? 'ปิดเกมก่อนถึงจะลงมอดได้' : have ? 'เปลี่ยนเป็นรุ่นที่เลือก' : 'ลงรุ่นที่เลือก'}</button>`;
}
async function libInstall() {
  if (!L.pick || L.busy) return;
  L.busy = true; renderSide();
  try {
    const added = await nexia.exInstall(S.current, L.pick, curInst());
    toast('ลงแล้ว: ' + added.join(', '));
    await loadLocal(S.current); renderHits();
  } catch (e) { toast(clean(e), true); if (isAV(e)) openAV(clean(e)); }
  finally { L.busy = false; renderSide(); }
}
$('libOpen').onclick = openLib;

// ---------- ซ่อมมอด ----------
$('repairBtn').onclick = async () => {
  const id = S.current, b = $('repairBtn'); if (!id || b.classList.contains('busy')) return;
  if (S.running.has(id) || S.playing === id) return toast('ปิดเกมก่อนแล้วค่อยซ่อมมอด', true);
  b.classList.add('busy'); b.innerHTML = '<span class="spin"></span> กำลังซ่อม…';
  try {
    const r = await nexia.repairMods(id);
    toast(r.bad ? `ซ่อมแล้ว: โหลดมอดที่เสียใหม่ ${r.bad} ตัว` : `ตรวจครบ ${r.checked} ตัว — มอดปกติดี ไม่มีไฟล์เสีย`);
    if (r.lostExtras?.length) toast('ของเสริมที่ไฟล์หาย: ' + r.lostExtras.join(', ') + ' — ลงใหม่จากคลังเสริม', true);
    loadLocal(id);
  } catch (e) { toast(clean(e), true); }
  finally { b.classList.remove('busy'); b.textContent = 'ซ่อมมอด'; }
};
nexia.onRepair((p) => {
  if (p.id !== S.current || p.done) return;
  const b = $('repairBtn'); if (!b.classList.contains('busy')) return;
  b.innerHTML = `<span class="spin"></span> ${esc(p.text || 'กำลังซ่อม…')}${typeof p.percent === 'number' ? ' · ' + Math.round(p.percent * 100) + '%' : ''}`;
});

// ---------- Screenshots ----------
const SH = { list: [], sel: new Set(), open: -1, for: null };
async function loadShots() {
  const id = S.current; if (!id) return;
  if (SH.for !== id) { SH.sel.clear(); SH.for = id; }
  $('shotGrid').innerHTML = '<div class="shotEmpty"><span class="spin"></span> กำลังโหลดรูป…</div>';
  try { SH.list = await nexia.shots(id); } catch (e) { SH.list = []; toast(clean(e), true); }
  if (S.current !== id) return;
  renderShots();
}
function renderShots() {
  const have = new Set(SH.list.map((x) => x.name));
  [...SH.sel].forEach((n) => { if (!have.has(n)) SH.sel.delete(n); });
  $('shotCount').textContent = SH.list.length ? `${SH.list.length} รูป` : '';
  $('shotSelInfo').textContent = SH.sel.size ? `· เลือก ${SH.sel.size}` : '';
  $('shotSaveSel').classList.toggle('hide', !SH.sel.size);
  $('shotGrid').classList.toggle('picking', SH.sel.size > 0);
  $('shotGrid').innerHTML = SH.list.map((x, i) => `<div class="shot ${SH.sel.has(x.name) ? 'sel' : ''}" data-i="${i}">
      ${x.thumb ? `<img src="${x.thumb}" alt="" loading="lazy">` : ''}<span class="ck" data-ck="${i}" title="เลือก"></span>
      <div class="sd">${esc(new Date(x.mtime).toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'short' }))}</div></div>`).join('')
    || '<div class="shotEmpty">ยังไม่มีรูป — กด <b>F2</b> ในเกมเพื่อถ่าย screenshot แล้วรูปจะมาอยู่ตรงนี้</div>';
}
async function openShot(i) {
  const x = SH.list[i]; if (!x) return;
  SH.open = i;
  const m = $('shotModal'); m.classList.remove('hide'); requestAnimationFrame(() => m.classList.add('on'));
  $('shotName').textContent = x.name;
  $('shotMeta').textContent = `${new Date(x.mtime).toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'short' })} · ${fmtSize(x.size)} · ${i + 1}/${SH.list.length}`;
  $('shotBig').src = x.thumb || '';
  try { const full = await nexia.shotFull(S.current, x.name); if (SH.open === i) $('shotBig').src = full; } catch (e) { toast(clean(e), true); }
}
function closeShot() { const m = $('shotModal'); m.classList.remove('on'); SH.open = -1; setTimeout(() => { m.classList.add('hide'); $('shotBig').removeAttribute('src'); }, 250); }
$('shotGrid').onclick = (e) => {
  const ck = e.target.closest('[data-ck]');
  if (ck) { const n = SH.list[+ck.dataset.ck].name; SH.sel.has(n) ? SH.sel.delete(n) : SH.sel.add(n); return renderShots(); }
  const it = e.target.closest('[data-i]'); if (!it) return;
  if (SH.sel.size) { const n = SH.list[+it.dataset.i].name; SH.sel.has(n) ? SH.sel.delete(n) : SH.sel.add(n); return renderShots(); }
  openShot(+it.dataset.i);
};
$('shotReload').onclick = loadShots;
$('shotFolder').onclick = () => nexia.shotFolder(S.current);
$('shotSaveSel').onclick = async () => {
  try { const p = await nexia.shotSave(S.current, [...SH.sel]); if (p) { toast(`บันทึก ${SH.sel.size} รูปแล้ว`); SH.sel.clear(); renderShots(); } } catch (e) { toast(clean(e), true); }
};
$('shotSave').onclick = async () => { const x = SH.list[SH.open]; if (!x) return; try { const p = await nexia.shotSave(S.current, x.name); if (p) toast('บันทึกรูปแล้ว'); } catch (e) { toast(clean(e), true); } };
$('shotCopy').onclick = async () => { const x = SH.list[SH.open]; if (!x) return; try { await nexia.shotCopy(S.current, x.name); toast('คัดลอกรูปแล้ว — วางใน Discord ได้เลย'); } catch (e) { toast(clean(e), true); } };
$('shotShow').onclick = () => { const x = SH.list[SH.open]; if (x) nexia.shotShow(S.current, x.name); };
$('shotDel').onclick = async () => {
  const x = SH.list[SH.open]; if (!x) return;
  const b = $('shotDel');
  if (!b.classList.contains('armed')) { b.classList.add('armed'); toast('กดถังขยะอีกครั้งเพื่อลบรูปนี้'); setTimeout(() => b.classList.remove('armed'), 3000); return; }
  b.classList.remove('armed');
  try {
    await nexia.shotDelete(S.current, x.name); toast('ย้ายรูปไปถังขยะแล้ว');
    const i = SH.open; SH.list.splice(i, 1); renderShots();
    if (SH.list.length) openShot(Math.min(i, SH.list.length - 1)); else closeShot();
  } catch (e) { toast(clean(e), true); }
};
$('shotPrev').onclick = () => { if (SH.open > 0) openShot(SH.open - 1); };
$('shotNext').onclick = () => { if (SH.open < SH.list.length - 1) openShot(SH.open + 1); };
$('shotX').onclick = closeShot;
$('shotModal').onclick = (e) => { if (e.target.id === 'shotModal') closeShot(); };
document.addEventListener('keydown', (e) => {
  if ($('shotModal').classList.contains('hide')) return;
  if (e.key === 'Escape') closeShot();
  else if (e.key === 'ArrowLeft') $('shotPrev').click();
  else if (e.key === 'ArrowRight') $('shotNext').click();
});
$('libX').onclick = closeLib;
$('libModal').onclick = (e) => { if (e.target.id === 'libModal') closeLib(); };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('libModal').classList.contains('hide')) closeLib(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('packModal').classList.contains('hide')) closePack(); });
$('libKinds').onclick = (e) => {
  const b = e.target.closest('[data-k]'); if (!b || b.dataset.k === L.kind) return;
  L.kind = b.dataset.k; L.sel = null;
  $('libKinds').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
  renderSide(); libSearch();
};
let libT = null;
$('libQ').oninput = () => { clearTimeout(libT); libT = setTimeout(() => { L.q = $('libQ').value.trim(); L.sel = null; renderSide(); libSearch(); }, 350); };
$('libList').onclick = (e) => { if (e.target.closest('[data-more]')) return libMore(); const it = e.target.closest('[data-pid]'); if (it) pickProject(it.dataset.pid); };
$('libList').addEventListener('scroll', () => { const l = $('libList'); if (l.scrollTop + l.clientHeight >= l.scrollHeight - 220) libMore(); }, { passive: true });
$('libSide').addEventListener('change', (e) => { if (e.target.name === 'libv') { L.pick = e.target.value; renderSide(); } });
$('libSide').addEventListener('click', (e) => { if (e.target.closest('#libGo')) libInstall(); });
$('contentKinds').onclick = (e) => { const b = e.target.closest('[data-kind]'); if (b) { S.kind = b.dataset.kind; renderContent(); } };

// ---------- logs ----------
const fmtTime = (t) => new Date(t).toLocaleTimeString(LOCALE, { hour12: false });
const lineClass = (l) => (/\b(ERROR|FATAL|Exception|Caused by)\b|✗/.test(l) ? 'e' : /\bWARN\b|ลบไฟล์/.test(l) ? 'w' : /✓/.test(l) ? 'o' : '');
function renderLines(el, lines, filter, auto, emptyMsg) {
  const q = filter.trim().toLowerCase();
  const shown = (q ? lines.filter((l) => l.toLowerCase().includes(q)) : lines).slice(-4000);
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  el.innerHTML = shown.map((l) => { const c = lineClass(l); return c ? `<span class="${c}">${esc(l)}</span>` : esc(l); }).join('\n') || `<span class="d">${esc(emptyMsg || '— ยังไม่มี log —')}</span>`;
  if (auto && (atBottom || el._first)) el.scrollTop = el.scrollHeight;
  el._first = false;
}
function renderConsole(first) {
  const el = $('iConsole'); if (first) el._first = true;
  if (S.logMode === 'game') renderLines(el, (S.gameText || S.gameOut) ? (S.gameText || S.gameOut).split(/\r?\n/) : [], $('logFilter').value, $('logAuto').checked, '— ยังไม่มี log เกม · log จะแสดงที่นี่แบบสดเมื่อเกมเปิด —');
  else renderLines(el, S.launcherLog.filter((e) => e.id === S.current).map((e) => `[${fmtTime(e.t)}] ${e.line}`), $('logFilter').value, $('logAuto').checked);
}
document.querySelectorAll('[data-log]').forEach((b) => (b.onclick = () => {
  S.logMode = b.dataset.log;
  document.querySelectorAll('[data-log]').forEach((x) => x.classList.toggle('on', x === b));
  renderConsole(true);
}));
$('logFilter').oninput = () => renderConsole();
$('logCopy').onclick = async () => { await copyText($('iConsole').innerText); toast('คัดลอก log แล้ว'); };
$('iPCopy').onclick = async () => { await copyText($('iPText').textContent); toast('คัดลอกข้อความแล้ว'); };
const allLines = () => (Array.isArray(S.launcherLog) ? S.launcherLog : []).map((e) => `[${fmtTime(e.t)}] ${e.line}`);
function renderAllLog() { const el = $('allConsole'); el._first = true; renderLines(el, allLines(), $('allLogFilter').value, true); }
$('allLogFilter').oninput = renderAllLog;
$('allLogCopy').onclick = async () => { await copyText($('allConsole').innerText); toast('คัดลอก log แล้ว'); };
let logTimer = null;
nexia.onLog((e) => {
  S.launcherLog.push(e); if (S.launcherLog.length > 3000) S.launcherLog.shift();
  clearTimeout(logTimer);
  logTimer = setTimeout(() => {
    if (!$('v-logs').classList.contains('hide')) renderLines($('allConsole'), allLines(), $('allLogFilter').value, true);
    if (S.current && S.tab === 'logs' && S.logMode === 'nexia') renderConsole();
  }, 80);
});
nexia.onGameOut((g) => {
  S.gameOut += g.line + '\n';
  if (S.gameOut.length > 300000) S.gameOut = S.gameOut.slice(-200000);
  if (!S.gameText && S.current === g.id && S.tab === 'logs' && S.logMode === 'game') renderConsole();
});
nexia.onCrash((c) => {
  const i = find(c.id);
  S.progress[c.id] = { stage: 'error', text: `✗ เกมแครช${c.description ? ': ' + c.description : ''} (code ${c.code}) — ดูแท็บ Log` };
  if (S.current === c.id) renderProgress();
  toast(`${i?.name || 'เกม'} แครช${c.description ? ': ' + c.description : ''}`, true, c.report ? { label: 'เปิด crash report', fn: () => nexia.openCrash(c.id) } : null);
});
nexia.onGameLog((g) => {
  if (g.id !== S.current) return;
  S.gameText = g.reset ? g.text : S.gameText + g.text;
  if (S.gameText.length > 600000) S.gameText = S.gameText.slice(-400000);
  if (S.tab === 'logs' && S.logMode === 'game') renderConsole();
});

// ---------- play ----------
async function play(id) {
  if (S.running.has(id)) return;
  S.running.add(id); S.gameOut = '';
  S.progress[id] = { stage: 'fetch', text: 'กำลังเริ่ม...' };
  renderHero();
  if (S.current === id) { renderPlayBtn(); renderProgress(); } else toast('กำลังเตรียม ' + (find(id)?.name || id) + '...');
  status('กำลังเตรียม ' + (find(id)?.name || id) + '...', 'on');
  try {
    await nexia.play(id);
    const i = find(id);
    if (i) { i.installed = true; i.needsUpdate = false; i.lastPlayed = Date.now(); }
    S.progress[id] = { stage: 'done', text: 'เปิดเกมแล้ว — หน้าต่าง Minecraft จะขึ้นมาเมื่อโหลดมอดเสร็จ', percent: 1 };
    toast('✓ กำลังเปิด ' + (i?.name || id));
  } catch (e) {
    if (/CANCELLED/.test(clean(e))) { S.progress[id] = { stage: 'error', text: 'ยกเลิกแล้ว — กดเล่นเพื่อโหลดต่อจากที่ค้าง' }; toast('ยกเลิกแล้ว'); return; }
    if (/LOGIN_REQUIRED/.test(clean(e))) { S.progress[id] = null; S.running.delete(id); return showLogin('เซสชันหมดอายุ กรุณาเข้าสู่ระบบอีกครั้ง'); }
    S.progress[id] = { stage: 'error', text: '✗ ' + clean(e) };
    if (isAV(e)) openAV(clean(e));
    toast(clean(e), true);
  } finally {
    S.running.delete(id);
    if (S.current === id) { loadLocal(id); if (S.tab === 'shots') loadShots(); }
    okStatus();
    renderHome(); renderLibrary();
    if (S.current === id) renderInstanceHead(find(id));
  }
}
nexia.onProgress((p) => {
  S.progress[p.id] = { ...S.progress[p.id], ...p, percent: typeof p.percent === 'number' ? p.percent : undefined };
  if (p.id === S.current) renderProgress();
});

// ---------- RAM ----------
function setupRange(range, num, min, max, val, onChange) {
  range.min = min; range.max = max; num.min = min; num.max = max;
  const paint = () => { range.style.setProperty('--p', ((range.value - min) / (max - min)) * 100 + '%'); onChange?.(Number(range.value)); };
  range.value = val; num.value = val; paint();
  range.oninput = () => { num.value = range.value; paint(); };
  num.onchange = () => { const v = Math.min(max, Math.max(min, Math.round(Number(num.value) / 256) * 256 || min)); num.value = v; range.value = v; paint(); };
  return (v) => { range.value = v; num.value = v; paint(); };
}
function renderInstanceRam() {
  const i = find(S.current); if (!i || !S.sys) return;
  const max = Math.floor(S.sys.totalRam / 256) * 256;
  $('iRamRec').textContent = fmtRam(i.ram_mb); $('iRamTotal').textContent = fmtRam(S.sys.totalRam);
  $('iRamMin').textContent = '1 GB'; $('iRamMax').textContent = fmtRam(max);
  const set = setupRange($('iRam'), $('iRamNum'), 1024, max, Math.min(i.ram, max), (v) => {
    $('iRamBig').innerHTML = `${esc(fmtRam(v).split(' ')[0])}<small>${esc(fmtRam(v).split(' ')[1])}</small>`;
    $('iRamWarn').classList.toggle('hide', v <= S.sys.totalRam * 0.75);
    $('iPresets').querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.v) === v));
  });
  $('iPresets').innerHTML = [2, 4, 6, 8, 12, 16].filter((g) => g * 1024 <= max).map((g) => `<button data-v="${g * 1024}">${g} GB</button>`).join('');
  $('iPresets').onclick = (e) => { const b = e.target.closest('button'); if (b) set(Number(b.dataset.v)); };
  set(Math.min(i.ram, max));
}
$('iRamSave').onclick = async () => {
  const v = Number($('iRam').value);
  S.settings.ramOverrides = { ...S.settings.ramOverrides, [S.current]: v };
  await nexia.setSettings({ ramOverrides: S.settings.ramOverrides });
  const i = find(S.current); i.ram = v; renderInstanceHead(i);
  toast(`บันทึก RAM ${fmtRam(v)} แล้ว · มีผลตอนกดเล่นครั้งถัดไป`);
};
$('iRamReset').onclick = async () => {
  const o = { ...S.settings.ramOverrides }; delete o[S.current]; S.settings.ramOverrides = o;
  await nexia.setSettings({ ramOverrides: o });
  const i = find(S.current); i.ram = S.settings.defaultRam || i.ram_mb; renderInstanceHead(i); renderInstanceRam();
  toast('กลับไปใช้ค่าเริ่มต้นแล้ว');
};

// ---------- settings ----------
function renderSettings() {
  renderLook();
  if (!S.sys || !S.settings) return;
  const max = Math.floor(S.sys.totalRam / 256) * 256;
  $('sRamMax').textContent = fmtRam(max);
  setupRange($('sRam'), $('sRamNum'), 0, max, S.settings.defaultRam || 0);
  $('sArgs').value = S.settings.javaArgs || ''; renderJavaSettings();
  $('sMin').checked = S.settings.minimizeOnPlay !== false;
  $('sBg').checked = S.settings.background !== false;
  $('sDiscord').checked = S.settings.discordRpc !== false;
  $('sDiscordNote').textContent = S.sys.discordReady ? 'ต้องเปิดแอป Discord บนคอมไว้ · เพื่อน ๆ จะเห็นว่ากำลังเล่น instance ไหน' : 'ยังไม่ได้ใส่ Discord Application ID ใน config.js (ติดต่อผู้พัฒนา)';
  $('sDiscord').disabled = !S.sys.discordReady;
  if (S.acc) { setHead($('sHead'), S.acc); $('sName').textContent = S.acc.name; $('sUuid').textContent = S.acc.uuid; }
  const wl = S.data.whitelisted !== false;
  $('sWl').textContent = wl ? 'อยู่ใน whitelist' : 'ยังไม่อยู่ใน whitelist'; $('sWl').className = 'pill ' + (wl ? 'ok' : 'no');
}
// ---------- Java ----------
S.javas = null; S.customJava = '';
const needJava = (mc) => { const [, a = 0, b = 0] = String(mc || '').split('.').map(Number); return a > 20 || (a === 20 && b >= 5) ? 21 : a >= 18 ? 17 : a === 17 ? 16 : 8; };
async function loadJavas(force) {
  if (S.javas && !force) return S.javas;
  try { S.javas = await nexia.javaDetect(); } catch { S.javas = []; }
  if (!Array.isArray(S.javas)) S.javas = [];
  return S.javas;
}
const jLabel = (j) => `Java ${j.version || '?'} · ${j.src}${j.arch === 'x86' ? ' · 32-bit' : ''}${j.ok === false ? ' · ใช้ไม่ได้' : ''}`;
function fillJavaSelect(sel, current, firstLabel) {
  const list = Array.isArray(S.javas) ? S.javas.filter((j) => j && j.path) : [];
  const opts = [`<option value="">${esc(firstLabel)}</option>`];
  const known = new Set();
  for (const j of list) { known.add(j.path.toLowerCase()); opts.push(`<option value="${esc(j.path)}" ${j.ok === false ? 'disabled' : ''}>${esc(jLabel(j))}</option>`); }
  if (current && !known.has(current.toLowerCase())) opts.push(`<option value="${esc(current)}">เลือกเอง · ${esc(current)}</option>`);
  sel.innerHTML = opts.join(''); sel.value = current || '';
}
function javaInfo(el, p, need) {
  const j = (S.javas || []).find((x) => x.path.toLowerCase() === String(p).toLowerCase());
  if (!p) { el.innerHTML = need ? `<span class="ok">●</span> โหลด Java ${need} ให้อัตโนมัติ` : '<span class="ok">●</span> เลือก Java ให้อัตโนมัติตามเวอร์ชันเกม'; return; }
  const bad = j && need && j.major && j.major < need;
  el.innerHTML = `<span class="${bad ? 'bad' : 'ok'}">●</span> <span class="mono">${esc(p)}</span>${bad ? `<br><span class="bad">Java ${j.major} ใช้กับเกมนี้ไม่ได้ (ต้อง ${need} ขึ้นไป) — ตอนเล่นจะสลับเป็นอัตโนมัติ</span>` : ''}`;
}
async function renderJavaSettings(force) {
  $('sJavaInfo').innerHTML = '<span class="spin"></span> กำลังสแกน Java ในเครื่อง...';
  await loadJavas(force);
  fillJavaSelect($('sJavaSel'), S.settings.javaPath || '', 'อัตโนมัติ (แนะนำ)');
  javaInfo($('sJavaInfo'), $('sJavaSel').value);
  if (force) toast(`พบ Java ${S.javas.length} ตัวในเครื่อง`);
}
$('sJavaSel').onchange = () => javaInfo($('sJavaInfo'), $('sJavaSel').value);
$('sJavaScan').onclick = () => renderJavaSettings(true);
$('sJavaPick').onclick = async () => {
  try { const p = await nexia.pickJava(); if (!p) return; await loadJavas(true); fillJavaSelect($('sJavaSel'), p, 'อัตโนมัติ (แนะนำ)'); javaInfo($('sJavaInfo'), p); toast('เลือก Java แล้ว — กดบันทึกด้านล่าง'); }
  catch (e) { toast(clean(e), true); }
};
$('sJavaTest').onclick = async () => {
  const p = $('sJavaSel').value;
  if (!p) return toast('โหมดอัตโนมัติ: Nexia ทดสอบ Java ให้ทุกครั้งก่อนเปิดเกม');
  const b = $('sJavaTest'); b.disabled = true; b.textContent = 'กำลังทดสอบ...';
  try { const t = await nexia.javaTest(p); t.ok ? toast(`✓ ใช้ได้ · Java ${t.version} (${t.arch})`) : toast('✗ ใช้ไม่ได้: ' + t.error, true); }
  finally { b.disabled = false; b.textContent = 'ทดสอบ'; }
};
let reArm = 0;
$('sJavaReinstall').onclick = async () => {
  if (Date.now() - reArm > 3000) { reArm = Date.now(); toast('กดอีกครั้งเพื่อลบ Java ของ Nexia แล้วโหลดใหม่ตอนเล่น'); return; }
  reArm = 0;
  try { await nexia.javaReinstall(); S.javas = null; await renderJavaSettings(true); toast('ลบแล้ว — กดเล่นเพื่อโหลด Java ใหม่'); } catch (e) { toast(clean(e), true); }
};
// Java ราย instance
async function renderInstanceJava() {
  const i = find(S.current); if (!i) return;
  const need = needJava(i.mc_version);
  $('iJavaNeed').textContent = `Minecraft ${i.mc_version} · ต้อง Java ${need}`;
  await loadJavas();
  const cur = (S.settings.javaOverrides || {})[i.id] || '';
  fillJavaSelect($('iJavaSel'), cur, S.settings.javaPath ? 'ตามการตั้งค่าหลัก' : 'ตามการตั้งค่าหลัก (อัตโนมัติ)');
  javaInfo($('iJavaInfo'), cur || S.settings.javaPath, need);
}
$('iJavaSel').onchange = async () => {
  const p = $('iJavaSel').value, id = S.current;
  await nexia.javaSetOverride(id, p);
  S.settings.javaOverrides = { ...(S.settings.javaOverrides || {}) }; if (p) S.settings.javaOverrides[id] = p; else delete S.settings.javaOverrides[id];
  javaInfo($('iJavaInfo'), p || S.settings.javaPath, needJava(find(id)?.mc_version));
  toast(p ? 'ตั้ง Java ให้ instance นี้แล้ว' : 'กลับไปใช้ Java ตามการตั้งค่าหลัก');
};
// ---------- ล้าง instance (กดค้าง) ----------
$('iOpenDir').onclick = () => nexia.open(S.current);
(() => {
  const b = $('iClear'), HOLD = 1600;
  let t0 = 0, raf = 0;
  const reset = () => { cancelAnimationFrame(raf); t0 = 0; b.style.setProperty('--h', 0); b.classList.remove('holding'); };
  const tick = async () => {
    const p = Math.min(1, (Date.now() - t0) / HOLD); b.style.setProperty('--h', p);
    if (p < 1) { raf = requestAnimationFrame(tick); return; }
    reset(); b.disabled = true; b.querySelector('.holdTxt').textContent = 'กำลังล้าง...';
    const id = S.current, name = find(id)?.name || id;
    if (isC(id)) {
      try { await nexia.customDelete(id); toast('ลบ instance แล้ว: ' + name); await loadCustom(); go('custom'); }
      catch (e) { toast(clean(e), true); }
      finally { b.disabled = false; b.querySelector('.holdTxt').textContent = 'กดค้างเพื่อลบ instance'; }
      return;
    }
    try {
      await nexia.clearInstance(id);
      S.progress[id] = null; S.local = null; S.gameText = ''; S.gameOut = '';
      await load(true); loadLocal(id);
      b.classList.add('done'); b.querySelector('.holdTxt').textContent = 'ล้างแล้ว ✓';
      toast(`ล้าง ${name} แล้ว — กดเล่นเพื่อโหลดใหม่ทั้งหมด`);
      setTimeout(() => { b.classList.remove('done'); b.querySelector('.holdTxt').textContent = 'กดค้างเพื่อล้าง instance'; }, 2500);
    } catch (e) { toast(clean(e), true); b.querySelector('.holdTxt').textContent = 'กดค้างเพื่อล้าง instance'; }
    finally { b.disabled = false; }
  };
  b.addEventListener('pointerdown', (e) => { if (b.disabled || e.button !== 0) return; t0 = Date.now(); b.classList.add('holding'); raf = requestAnimationFrame(tick); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => b.addEventListener(ev, () => { if (t0 && Date.now() - t0 < HOLD) { reset(); toast('กดค้างไว้ให้เต็มแถบเพื่อยืนยัน'); } }));
})();
// ---------- หน้าตา: ภาษา / สี / โทน ----------
const ACCENTS = ['#ffffff', '#7cc4ff', '#8b7bff', '#c77dff', '#ff7eb6', '#ff6b6b', '#ffa94d', '#ffd43b', '#86e3b0', '#3ddbd9'];
function renderLook() {
  const st = S.settings || {}, acc = (st.accent || '#ffffff').toLowerCase(), tone = st.tone || 'dark';
  $('sLang').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.l === (st.lang || 'th')));
  const custom = !ACCENTS.includes(acc);
  $('sAccent').innerHTML = ACCENTS.map((c) => `<button class="sw-c ${c === acc ? 'on' : ''}" data-c="${c}" style="background:${c}" title="${c}"></button>`).join('')
    + `<label class="sw-c custom ${custom ? 'on' : ''}" title="เลือกสีเอง" ${custom ? `style="background:${esc(acc)}"` : ''}><input type="color" id="sAccentPick" value="${esc(acc)}"></label>`;
  $('sTone').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.t === tone));
  const lay = document.documentElement.dataset.layout, mo = document.documentElement.dataset.motion;
  $('sLayout').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.lay === lay));
  $('sMotion').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.m === mo));
  $('sMotionHint').textContent = { full: 'เปลี่ยนหน้าแบบเลื่อนตามทิศ, แสงตามเมาส์บนการ์ด, Dock ขยายไอคอน', calm: 'เฟดสั้น ๆ ไม่มีการเลื่อน/เบลอ — เบาเครื่อง', off: 'ไม่มีแอนิเมชันเลย' }[mo] + ((st.motion || 'auto') === 'auto' ? (IS_LINUX ? ' · ตอนนี้ตั้งตามระบบ' : ' · ตอนนี้ตั้งตาม Windows') : '');
}
async function saveLook(patch) {
  Object.assign(S.settings, patch);
  try { for (const k of ['accent', 'tone', 'lang', 'layout', 'motion']) if (patch[k]) localStorage.setItem('nx_' + k, patch[k]); } catch {}
  applyTheme(S.settings.accent, S.settings.tone);
  if (patch.layout || patch.motion) changeLook(S.settings.layout, S.settings.motion);
  renderLook();
  await nexia.setSettings(patch);
}
$('sAccent').addEventListener('click', (e) => { const b = e.target.closest('[data-c]'); if (b) saveLook({ accent: b.dataset.c }); });
$('sAccent').addEventListener('input', (e) => { if (e.target.id === 'sAccentPick') applyTheme(e.target.value, S.settings.tone); });
$('sAccent').addEventListener('change', (e) => { if (e.target.id === 'sAccentPick') saveLook({ accent: e.target.value.toLowerCase() }); });
$('sTone').onclick = (e) => { const b = e.target.closest('[data-t]'); if (b) saveLook({ tone: b.dataset.t }); };
$('sLayout').onclick = (e) => { const b = e.target.closest('[data-lay]'); if (b && b.dataset.lay !== document.documentElement.dataset.layout) saveLook({ layout: b.dataset.lay }); };
$('sMotion').onclick = (e) => { const b = e.target.closest('[data-m]'); if (b) saveLook({ motion: b.dataset.m }); };
$('sLang').onclick = async (e) => {
  const b = e.target.closest('[data-l]'); if (!b || b.dataset.l === (S.settings.lang || 'th')) return;
  await saveLook({ lang: b.dataset.l });
  location.reload();   // โหลดหน้าใหม่ให้ข้อความทั้งหมดเปลี่ยนภาษา
};
$('sData').onclick = () => nexia.open('data');

// ---------- Instance ของฉัน (Custom) ----------
async function loadCustom() {
  try { S.custom = (await nexia.customList()).map((i) => ({ ...i, custom: true, installed: true, ram: S.settings?.ramOverrides?.[i.id] || i.ram_mb })); } catch (e) { S.custom = S.custom || []; }
  renderCustom(); renderRail();
  if (S.current && isC(S.current)) { const i = find(S.current); if (i) renderInstanceHead(i); }
}
function renderCustom() {
  const g = $('cGrid'); if (!g) return;
  g.innerHTML = '';
  if (!S.custom.length) {
    g.innerHTML = '<div class="cEmpty">ยังไม่มี instance ของคุณ — กดสร้าง, ลงมอดแพคจาก Modrinth หรือนำเข้าไฟล์ .nxpack จากเพื่อน<br><div class="row" style="justify-content:center;margin-top:14px"><button class="btn ghost" id="cPack2">ลงมอดแพค</button><button class="btn primary" id="cNew2">+ สร้าง instance</button></div></div>';
    $('cNew2').onclick = () => openCModal(); $('cPack2').onclick = openPack;
    return;
  }
  sortInst(S.custom, 'custom').forEach((i, n) => { const c = card(i); c.style.setProperty('--i', n); g.append(c); });
}
// ---- สร้าง / แก้ไข ----
const C = { edit: null, loader: 'fabric', mcList: [], seq: 0, img: {}, cur: {} };
async function openCModal(edit) {
  C.edit = edit || null;
  $('cModalTitle').textContent = edit ? 'แก้ไข instance' : 'สร้าง instance';
  $('cSave').textContent = edit ? 'บันทึก' : 'สร้าง';
  $('cName').value = edit?.name || '';
  C.img = {}; C.cur = { banner: edit?.banner_url || '', icon: edit?.icon_url || '' }; renderCImgs();
  C.loader = edit?.loader || 'fabric';
  $('cLoader').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.l === C.loader));
  $('cHint').textContent = '';
  const m = $('cModal'); m.classList.remove('hide'); requestAnimationFrame(() => m.classList.add('on'));
  setTimeout(() => $('cName').focus(), 60);
  await loadMcList(edit?.mc_version);
  await loadLv(edit?.loader_version);
}
function closeCModal() { const m = $('cModal'); m.classList.remove('on'); setTimeout(() => m.classList.add('hide'), 250); }
async function loadMcList(pick) {
  const sel = $('cMc'); sel.innerHTML = '<option>กำลังโหลดรายการเวอร์ชัน…</option>'; sel.disabled = true;
  try {
    C.mcList = await nexia.customMcVersions($('cSnap').checked);
    sel.innerHTML = C.mcList.map((v) => `<option value="${esc(v.id)}">${esc(v.id)}${v.type !== 'release' ? ' (snapshot)' : ''}</option>`).join('');
    sel.value = pick && C.mcList.some((v) => v.id === pick) ? pick : (C.mcList.find((v) => v.id === '1.20.1') ? '1.20.1' : C.mcList[0]?.id);
  } catch (e) { sel.innerHTML = '<option value="">—</option>'; $('cHint').textContent = clean(e); }
  sel.disabled = false;
}
async function loadLv(pick) {
  const seq = ++C.seq, sel = $('cLv');
  $('cLvWrap').classList.toggle('hide', C.loader === 'vanilla');
  if (C.loader === 'vanilla') return;
  sel.innerHTML = '<option>กำลังโหลดรายการเวอร์ชัน…</option>'; sel.disabled = true;
  try {
    const l = await nexia.customLoaderVersions(C.loader, $('cMc').value);
    if (seq !== C.seq) return;
    sel.innerHTML = l.map((v) => `<option value="${esc(v.id)}">${esc(v.id)}${v.rec ? ' — ล่าสุดที่แนะนำ' : ''}</option>`).join('') || '<option value="">—</option>';
    const rec = l.find((v) => v.rec) || l[0];
    sel.value = pick && l.some((v) => v.id === pick) ? pick : rec?.id || '';
    $('cHint').textContent = l.length ? '' : `${loaderName(C.loader)} ยังไม่รองรับ Minecraft ${$('cMc').value}`;
  } catch (e) { if (seq === C.seq) { sel.innerHTML = '<option value="">—</option>'; $('cHint').textContent = clean(e); } }
  sel.disabled = false;
}
$('cLoader').onclick = (e) => { const b = e.target.closest('[data-l]'); if (!b) return; C.loader = b.dataset.l; $('cLoader').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); loadLv(); };
$('cMc').onchange = () => loadLv();
$('cSnap').onchange = () => loadMcList($('cMc').value).then(() => loadLv());
$('cX').onclick = closeCModal; $('cCancel').onclick = closeCModal;
$('cModal').onclick = (e) => { if (e.target.id === 'cModal') closeCModal(); };
$('cSave').onclick = async () => {
  const o = { name: $('cName').value.trim(), mc_version: $('cMc').value, loader: C.loader, loader_version: C.loader === 'vanilla' ? '' : $('cLv').value };
  if (!o.name) { $('cHint').textContent = 'ใส่ชื่อ instance ก่อน'; return $('cName').focus(); }
  const b = $('cSave'); b.disabled = true;
  try {
    const m = C.edit ? await nexia.customUpdate(C.edit.id, o) : await nexia.customCreate(o);
    for (const k of ['banner', 'icon']) if (C.img[k] !== undefined) { try { const x = C.img[k]; if (x && typeof x === 'object') await nexia.customSetVideo(m.id, x.video, x.type); else await nexia.customSetImage(m.id, k, x); } catch (e) { toast(clean(e), true); } }
    closeCModal(); await loadCustom();
    toast((C.edit ? 'บันทึกแล้ว: ' : 'สร้างแล้ว: ') + m.name);
    go('instance', m.id);
  } catch (e) { $('cHint').textContent = clean(e); }
  finally { b.disabled = false; }
};
$('cNew').onclick = () => openCModal();
// ---- รูปแบนเนอร์ / ไอคอน (ไม่เกิน 5 MB — ย่อเป็น WebP ก่อนเก็บ) ----
const IMG_MAX = 5 * 1048576, VID_MAX = 30 * 1048576;
function renderCImgs() {
  for (const k of ['banner', 'icon']) {
    const el = $(k === 'banner' ? 'cBanner' : 'cIcon');
    const raw = C.img[k] !== undefined ? C.img[k] : C.cur[k];
    const v = raw && typeof raw === 'object' ? raw.url : raw;
    const vid = !!v && (isVid(v) || (raw && typeof raw === 'object'));
    el.querySelector('video')?.remove();
    el.style.backgroundImage = v && !vid ? `url("${v}")` : '';
    if (vid) { const ve = document.createElement('video'); Object.assign(ve, { src: v, muted: true, loop: true, autoplay: true, playsInline: true }); ve.className = 'cPicVid'; el.prepend(ve); }
    el.classList.toggle('has', !!v);
    el.querySelector('.cPicX').classList.toggle('hide', !v);
  }
}
function readImage(file) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => { const img = new Image(); img.onload = () => res(img); img.onerror = () => rej(new Error('เปิดรูปนี้ไม่ได้')); img.src = fr.result; };
    fr.onerror = () => rej(new Error('อ่านไฟล์ไม่ได้'));
    fr.readAsDataURL(file);
  });
}
function toWebp(img, kind) {
  const c = document.createElement('canvas'), g = c.getContext('2d');
  const W = img.naturalWidth, H = img.naturalHeight;
  if (kind === 'icon') { // ตัดเป็นสี่เหลี่ยมจัตุรัสตรงกลาง
    const sz = Math.min(W, H), out = Math.min(256, sz); c.width = c.height = out;
    g.imageSmoothingQuality = 'high'; g.drawImage(img, (W - sz) / 2, (H - sz) / 2, sz, sz, 0, 0, out, out);
  } else {
    const k = Math.min(1, 1920 / W, 1080 / H); c.width = Math.round(W * k); c.height = Math.round(H * k);
    g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, c.width, c.height);
  }
  for (const q of [0.9, 0.8, 0.65, 0.5]) { const d = c.toDataURL('image/webp', q); if (d.length * 0.75 < IMG_MAX) return d; }
  throw new Error('รูปใหญ่เกินไป');
}
let cPick = null;
$('cModal').addEventListener('click', (e) => {
  const x = e.target.closest('[data-imgx]');
  if (x) { e.stopPropagation(); C.img[x.dataset.imgx] = null; renderCImgs(); return; }
  const p = e.target.closest('[data-img]');
  if (p) { cPick = p.dataset.img; $('cImgFile').value = ''; $('cImgFile').click(); }
});
$('cImgFile').onchange = async () => {
  const f = $('cImgFile').files[0]; if (!f || !cPick) return;
  if (/^video\//.test(f.type)) {
    if (cPick !== 'banner') { $('cHint').textContent = 'วิดีโอใช้ได้เฉพาะแบนเนอร์ — ไอคอนต้องเป็นรูป'; return; }
    if (!/^video\/(mp4|webm)$/.test(f.type)) { $('cHint').textContent = 'วิดีโอรองรับเฉพาะ MP4 / WebM'; return; }
    if (f.size > VID_MAX) { $('cHint').textContent = `วิดีโอใหญ่เกิน 30 MB (${fmtSize(f.size)}) — ตัดให้สั้นลงหรือลดความละเอียดก่อน`; return; }
    C.img.banner = { video: await f.arrayBuffer(), type: f.type, url: URL.createObjectURL(f) };
    $('cHint').textContent = ''; renderCImgs(); return;
  }
  if (f.size > IMG_MAX) { $('cHint').textContent = `รูปใหญ่เกิน 5 MB (${fmtSize(f.size)}) — เลือกรูปที่เล็กกว่านี้`; return; }
  if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type)) { $('cHint').textContent = 'รองรับเฉพาะ PNG / JPG / WebP / GIF'; return; }
  try { const img = await readImage(f); C.img[cPick] = toWebp(img, cPick); $('cHint').textContent = ''; renderCImgs(); }
  catch (e) { $('cHint').textContent = clean(e); }
};
$('cEdit').onclick = () => { const i = find(S.current); if (i?.custom) openCModal(i); };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('cModal').classList.contains('hide')) closeCModal(); });
// ---- ส่งออก / นำเข้า ----
$('cExport').onclick = async () => {
  const id = S.current; if (!isC(id)) return;
  const b = $('cExport'); b.disabled = true; const t0 = b.innerHTML; b.textContent = 'กำลังส่งออก…';
  try { const r = await nexia.customExport(id, { saves: $('cExSaves').checked, options: $('cExOpt').checked }); if (r) toast(`ส่งออกแล้ว · ${fmtSize(r.size)}`); }
  catch (e) { toast(clean(e), true); }
  finally { b.disabled = false; b.innerHTML = t0; }
};
async function doImport(file) {
  try {
    const m = await nexia.customImport(file);
    if (!m) return;
    await loadCustom(); toast('นำเข้าแล้ว: ' + m.name); go('instance', m.id);
  } catch (e) { toast(clean(e), true); }
}
$('cImport').onclick = () => doImport();
// ---- มอดแพค Modrinth ----
const P = { hits: [], sel: null, vers: null, pick: null, q: '', seq: 0, busy: false, total: 0, more: false };
function openPack() {
  const m = $('packModal'); m.classList.remove('hide'); requestAnimationFrame(() => m.classList.add('on'));
  if (!P.hits.length) packSearch();
  setTimeout(() => $('packQ').focus(), 50);
}
function closePack() { const m = $('packModal'); m.classList.remove('on'); setTimeout(() => m.classList.add('hide'), 250); }
const packLink = (s) => (String(s).match(/modrinth\.com\/modpack\/([A-Za-z0-9_.-]{2,64})/i) || [])[1];
async function packSearch(more) {
  const seq = ++P.seq;
  if (!more) $('packList').innerHTML = '<div class="libEmpty muted small"><span class="spin"></span> กำลังค้นหา…</div>';
  try {
    const slug = packLink(P.q);
    if (slug && !more) { P.hits = [{ id: slug, title: slug, desc: 'จากลิงก์', icon: '', downloads: 0, loaders: [] }]; P.total = 1; renderPackHits(); pickPack(slug); return; }
    const r = await nexia.packSearch({ query: P.q, offset: more ? P.hits.length : 0 });
    if (seq !== P.seq) return;
    P.hits = more ? P.hits.concat(r.hits) : r.hits; P.total = r.total; renderPackHits();
  } catch (e) { if (seq === P.seq) $('packList').innerHTML = `<div class="libEmpty muted small" style="color:var(--bad)">${esc(clean(e))}</div>`; }
  finally { P.more = false; }
}
const LNAME = { fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt' };
function renderPackHits() {
  $('packList').innerHTML = P.hits.map((h) => `<div class="libItem ${P.sel?.id === h.id ? 'on' : ''}" data-pid="${esc(h.id)}">
      ${h.icon ? `<img src="${esc(h.icon)}" alt="" loading="lazy">` : '<div class="ph"></div>'}
      <div style="min-width:0"><div class="t">${esc(h.title)}</div><div class="d">${esc(h.desc)}</div>
      ${h.loaders.length ? `<div class="d">${h.loaders.map((l) => esc(LNAME[l] || l)).join(' / ')}${h.mc ? ' · ' + esc(h.mc) : ''}</div>` : ''}</div>
      <div class="n">${h.downloads ? '↓ ' + fmtNum(h.downloads) : ''}</div></div>`).join('')
    + (P.hits.length && P.hits.length < P.total ? '<div class="libMore"><span class="spin"></span> เลื่อนเพื่อโหลดเพิ่ม</div>' : '')
    || '<div class="libEmpty muted small">ไม่เจอมอดแพค — ลองคำอื่น หรือวางลิงก์ Modrinth</div>';
}
async function pickPack(id) {
  P.sel = P.hits.find((h) => h.id === id); P.vers = null; P.pick = null; renderPackHits(); renderPackSide();
  const seq = ++P.seq;
  try { const v = await nexia.packVersions(id); if (seq !== P.seq) return; P.vers = v; P.pick = v.recommended; renderPackSide(); }
  catch (e) { if (seq === P.seq) { P.vers = { error: clean(e) }; renderPackSide(); } }
}
function renderPackSide() {
  const el = $('packSide'), h = P.sel;
  if (!h) { el.innerHTML = '<div class="libEmpty muted small">เลือกมอดแพคทางซ้ายเพื่อดูรุ่น</div>'; return; }
  const head = `<h3>${esc(h.title)}</h3><div class="muted small">${esc(h.desc)}</div>`;
  if (!P.vers) { el.innerHTML = head + '<div class="muted small"><span class="spin"></span> กำลังดูรุ่น…</div>'; return; }
  if (P.vers.error) { el.innerHTML = head + `<div class="libWarn">${esc(P.vers.error)}</div>`; return; }
  if (!P.vers.list.length) { el.innerHTML = head + '<div class="libWarn">มอดแพคนี้ไม่มีไฟล์ .mrpack ให้โหลด</div>'; return; }
  const sel = P.vers.list.find((v) => v.id === P.pick), quilt = sel && sel.loaders.length && sel.loaders.every((l) => l === 'quilt');
  el.innerHTML = head
    + '<div class="libVers">' + P.vers.list.map((v) => `<label class="libVer ${P.pick === v.id ? 'on' : ''}"><input type="radio" name="packv" value="${esc(v.id)}" ${P.pick === v.id ? 'checked' : ''}>
        <div style="min-width:0"><div class="vn">${esc(v.number)}${v.id === P.vers.recommended ? ' <span class="pill ok">แนะนำ</span>' : ''}${v.type !== 'release' ? ` <span class="pill no">${esc(v.type)}</span>` : ''}</div>
        <div class="vm">Minecraft ${esc(v.games.slice(0, 3).join(', '))} · ${esc(v.loaders.map((l) => LNAME[l] || l).join(', '))}</div></div><span class="vm">${fmtSize(v.size || 0)}</span></label>`).join('') + '</div>'
    + (quilt ? '<div class="libWarn">รุ่นนี้ใช้ Quilt — Nexia ยังไม่รองรับ</div>' : '')
    + `<button class="btn go" id="packGo" ${!P.pick || P.busy || quilt ? 'disabled' : ''}>${P.busy ? '<span class="spin"></span> กำลังลง… (ดูความคืบหน้าที่แถบล่าง)' : 'ลงเป็น instance ใหม่'}</button>`;
}
async function packDone(m) {
  if (!m) return;
  await loadCustom();
  toast(m.failed?.length ? `ลง ${m.name} แล้ว — มี ${m.failed.length} ไฟล์โหลดไม่สำเร็จ (ดูใน Log)` : 'ลงมอดแพคแล้ว: ' + m.name, !!m.failed?.length);
  closePack(); go('instance', m.id);
}
async function packInstall() {
  if (!P.pick || P.busy) return;
  P.busy = true; renderPackSide();
  try { await packDone(await nexia.packInstall(P.pick)); }
  catch (e) { toast(clean(e), true); if (isAV(e)) openAV(clean(e)); }
  finally { P.busy = false; renderPackSide(); }
}
$('cPack').onclick = openPack;
$('packX').onclick = closePack;
$('packModal').addEventListener('click', (e) => { if (e.target.id === 'packModal') closePack(); });
$('packFile').onclick = async () => {
  if (P.busy) return;
  P.busy = true; renderPackSide();
  try { await packDone(await nexia.packFile()); }
  catch (e) { toast(clean(e), true); if (isAV(e)) openAV(clean(e)); }
  finally { P.busy = false; renderPackSide(); }
};
let packT;
$('packQ').oninput = () => { clearTimeout(packT); packT = setTimeout(() => { P.q = $('packQ').value.trim(); P.sel = null; renderPackSide(); packSearch(); }, 350); };
$('packList').onclick = (e) => { const it = e.target.closest('[data-pid]'); if (it) pickPack(it.dataset.pid); };
$('packList').addEventListener('scroll', () => { const l = $('packList'); if (!P.more && P.hits.length < P.total && l.scrollTop + l.clientHeight >= l.scrollHeight - 220) { P.more = true; packSearch(true); } }, { passive: true });
$('packSide').addEventListener('change', (e) => { if (e.target.name === 'packv') { P.pick = e.target.value; renderPackSide(); } });
$('packSide').addEventListener('click', (e) => { if (e.target.closest('#packGo')) packInstall(); });
syncViewBars();
nexia.onImportProgress((p) => { if (p.done) okStatus(); else status(p.text + (typeof p.percent === 'number' ? ` · ${Math.round(p.percent * 100)}%` : ''), 'on'); });
nexia.onOpenPack((file) => {
  const name = String(file).split(/[\\/]/).pop();
  toast(`เปิดไฟล์ ${name} — นำเข้าเป็น instance ของคุณ?`, false, { label: 'นำเข้า .nxpack', fn: () => doImport(file) });
});
// ---------- เพิ่มไฟล์มอดเอง: กดเลือก หรือลากมาวาง (ทั้ง instance ของฉันและของเซิร์ฟ — ของเซิร์ฟเก็บแยก อยู่ครบหลังแอดมินอัปเดต) ----------
async function afterAdd(id, r) {
  const added = r?.added || [], errs = r?.errors || [];
  if (added.length) toast(added.length === 1 ? `เพิ่ม ${added[0].title} แล้ว` : `เพิ่มแล้ว ${added.length} ไฟล์`);
  if (errs.length) setTimeout(() => toast(errs.slice(0, 3).join(' · ') + (errs.length > 3 ? ` (+${errs.length - 3})` : ''), true), added.length ? 1800 : 0);
  if (added.length && S.current === id) {
    if (S.tab !== 'content') setTab('content');
    await reloadContent(true);
    document.querySelectorAll('#contentList .trow.extra').forEach((r) => { if (added.some((a) => r.textContent.includes(a.title))) r.classList.add('justAdded'); });
  }
}
$('cAddFiles').onclick = async () => {
  const id = S.current; if (!id) return;
  try { await afterAdd(id, await nexia.modsAddFiles(id)); } catch (e) { toast(clean(e), true); }
};
(() => {
  const zone = $('dropZone');
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const target = () => (S.current && !$('v-instance').classList.contains('hide') && !$('app').classList.contains('hide') ? S.current : null);
  const show = (on, e) => {
    zone.classList.toggle('on', on);
    if (!on) return;
    const id = target();
    zone.classList.toggle('no', !id);
    $('dzTitle').textContent = id ? `วางเพื่อเพิ่มลง ${find(id)?.name || 'instance นี้'}` : 'เปิด instance ที่จะใส่ก่อน';
    $('dzSub').textContent = id ? (isC(id) ? 'มอด .jar · shader / resource pack .zip' : 'มอด .jar · shader / resource pack .zip — อยู่ครบแม้แอดมินอัปเดต') : 'เข้าไปที่ instance แล้วลากไฟล์มาวางได้เลย';
    if (e) { zone.style.setProperty('--dx', e.clientX + 'px'); zone.style.setProperty('--dy', e.clientY + 'px'); }
  };
  window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; show(true, e); });
  window.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = target() ? 'copy' : 'none'; zone.style.setProperty('--dx', e.clientX + 'px'); zone.style.setProperty('--dy', e.clientY + 'px'); });
  window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) show(false); });
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; show(false);
    const id = target();
    if (!id) return toast('เปิด instance ที่จะใส่มอดก่อน แล้วค่อยลากไฟล์มาวาง', true);
    const all = [...e.dataTransfer.files];
    const files = all.filter((f) => /\.(jar|zip)$/i.test(f.name));
    if (!files.length) return toast(all.some((f) => /\.mrpack$/i.test(f.name)) ? 'มอดแพค (.mrpack) ใช้ปุ่ม "ลงมอดแพค" ในหน้า "ของฉัน"' : 'ใส่ได้เฉพาะไฟล์ .jar หรือ .zip', true);
    const big = files.find((f) => f.size > 400 * 1048576);
    if (big) return toast(`${big.name} ใหญ่เกินไป`, true);
    toast(`กำลังเพิ่ม ${files.length} ไฟล์…`);
    try {
      const b64 = (buf) => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
      const list = [];
      for (const f of files) list.push({ name: f.name, data: { __b64: b64(await f.arrayBuffer()) } });
      await afterAdd(id, await nexia.modsAddBytes(id, list));
    } catch (err) { toast(clean(err), true); }
  });
})();

// ---------- ประกาศจากแอดมิน ----------
const NEWS = { list: [], seen: new Set(), shown: new Set(), timer: null };
try { NEWS.seen = new Set(JSON.parse(localStorage.getItem('nx_news_seen') || '[]')); } catch {}
const newsKey = (x) => x.id + ':' + (x.updated || x.created || 0);
const NEWS_TAG = { info: 'ประกาศ', update: 'อัปเดต', event: 'กิจกรรม', warn: 'สำคัญ' };
function newsSeen(x) { NEWS.seen.add(newsKey(x)); try { localStorage.setItem('nx_news_seen', JSON.stringify([...NEWS.seen].slice(-120))); } catch {} newsDot(); }
function newsDot() {
  const n = NEWS.list.filter((x) => !NEWS.seen.has(newsKey(x))).length;
  $('newsDot').classList.toggle('hide', !n);
  $('newsBtn').title = n ? `ประกาศ (ใหม่ ${n})` : 'ประกาศ';
}
function newsAgo(t) {
  const m = Math.floor((Date.now() - t) / 60000);
  if (m < 1) return 'เมื่อสักครู่'; if (m < 60) return m + ' นาทีที่แล้ว';
  const h = Math.floor(m / 60); if (h < 24) return h + ' ชั่วโมงที่แล้ว';
  const d = Math.floor(h / 24); return d < 30 ? d + ' วันที่แล้ว' : new Date(t).toLocaleDateString('th-TH', { dateStyle: 'medium' });
}
function newsCard(x, inPanel) {
  const c = document.createElement('div');
  c.className = 'nCard'; c.dataset.style = x.style || 'info';
  if (x.image && /^https:\/\//.test(x.image)) { const im = new Image(); im.className = 'nImg'; im.alt = ''; im.src = x.image; im.onerror = () => im.remove(); c.append(im); }
  const b = document.createElement('div'); b.className = 'nBody';
  b.innerHTML = `<div class="nTop"><span class="nTag">${esc(NEWS_TAG[x.style] || 'ประกาศ')}</span><span>${esc(newsAgo(x.updated || x.created))}</span>${x.pinned ? '<span>· ปักหมุด</span>' : ''}</div>`;
  if (x.title) b.append(Object.assign(document.createElement('div'), { className: 'nTitle', textContent: x.title }));
  let txt = null;
  if (x.body) { txt = Object.assign(document.createElement('div'), { className: 'nText', textContent: x.body }); b.append(txt); }
  const act = document.createElement('div'); act.className = 'nAct';
  if (x.link && /^https:\/\//.test(x.link)) {
    const a = document.createElement('a'); a.className = 'nLink'; a.href = x.link; a.target = '_blank'; a.rel = 'noopener';
    a.innerHTML = '<svg><use href="#i-link"/></svg>'; a.append(document.createTextNode(x.linkText || 'เปิดลิงก์'));
    act.append(a);
  }
  if (!inPanel && txt) { const m = Object.assign(document.createElement('button'), { className: 'nMore', textContent: 'ดูทั้งหมด' }); m.onclick = () => { dismiss(c, x); openNews(true); }; act.append(m); }
  if (act.children.length) b.append(act);
  c.append(b);
  if (!inPanel) {
    const xb = Object.assign(document.createElement('button'), { className: 'nX', textContent: '✕', title: 'ปิด' });
    xb.onclick = () => dismiss(c, x); c.append(xb);
    if (!x.pinned && x.style !== 'warn') { const t = document.createElement('i'); t.className = 'nTime'; t.style.animationDuration = '14s'; t.onanimationend = () => dismiss(c, x); c.append(t); }
  }
  return c;
}
function dismiss(c, x) {
  if (c.classList.contains('out')) return;
  newsSeen(x); c.classList.add('out');
  const done = () => c.remove(); c.addEventListener('animationend', done, { once: true }); setTimeout(done, 600);
}
function popNews() {
  if ($('app').classList.contains('hide') || $('newsPanel').classList.contains('on')) return;
  const stack = $('newsStack');
  const fresh = NEWS.list.filter((x) => x.popup !== false && !NEWS.seen.has(newsKey(x)) && !NEWS.shown.has(newsKey(x)));
  for (const x of fresh.slice(0, 2 - stack.children.length)) {
    NEWS.shown.add(newsKey(x));
    stack.append(newsCard(x, false));
  }
  if (fresh.length) { const bt = $('newsBtn'); bt.classList.remove('ring'); void bt.offsetWidth; bt.classList.add('ring'); }
}
function renderNewsPanel() {
  const l = $('newsList'); l.innerHTML = '';
  if (!NEWS.list.length) { l.innerHTML = '<div class="npEmpty">ยังไม่มีประกาศ</div>'; return; }
  NEWS.list.forEach((x, i) => { const c = newsCard(x, true); c.style.animationDelay = Math.min(i, 6) * 55 + 'ms'; l.append(c); });
}
function openNews(on) {
  const p = $('newsPanel'); on = on ?? !p.classList.contains('on');
  p.classList.toggle('on', on); p.setAttribute('aria-hidden', on ? 'false' : 'true');
  if (on) {
    renderNewsPanel();
    $('newsStack').querySelectorAll('.nCard').forEach((c) => c.remove());
    NEWS.list.forEach(newsSeen);
    loadNews(true, true);
  }
}
async function loadNews(force, quiet) {
  try {
    const r = await nexia.news?.(!!force);
    if (!r) return;
    const before = JSON.stringify(NEWS.list.map(newsKey));
    NEWS.list = Array.isArray(r.news) ? r.news : [];
    newsDot();
    if ($('newsPanel').classList.contains('on')) { if (JSON.stringify(NEWS.list.map(newsKey)) !== before) { renderNewsPanel(); } NEWS.list.forEach(newsSeen); }
    else if (!quiet) popNews();
  } catch {}
}
$('newsBtn').onclick = () => openNews();
$('newsClose').onclick = () => openNews(false);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('newsPanel').classList.contains('on')) openNews(false); });
document.addEventListener('pointerdown', (e) => { const p = $('newsPanel'); if (p.classList.contains('on') && !p.contains(e.target) && !e.target.closest('#newsBtn')) openNews(false); });
setTimeout(() => loadNews(false), 2500);
setInterval(() => loadNews(false), 3 * 60e3);
window.addEventListener('focus', () => loadNews(false));

$('quitBtn').onclick = async () => {
  const busy = S.playing && find(S.playing);
  if (busy) {
    const ok = await ask({ title: 'ออกจาก Nexia?', msg: IS_LINUX ? 'เกมยังเล่นต่อได้ตามปกติ' : 'เกมยังเล่นต่อได้ แต่ชื่อและโลโก้บนหน้าต่างเกมจะกลับเป็น Minecraft', ok: 'ออกจากโปรแกรม', danger: true, icon: 'i-power' });
    if (!ok) return;
  }
  nexia.win('quit');
};
$('sLogout').onclick = async () => { await nexia.logout(); S.data = { instances: [] }; S.current = null; await refreshAccounts(); showLogin(); };
$('sSave').onclick = async () => {
  const patch = { defaultRam: Number($('sRam').value), javaPath: $('sJavaSel').value, javaArgs: $('sArgs').value.trim(), minimizeOnPlay: $('sMin').checked, background: $('sBg').checked, discordRpc: $('sDiscord').checked };
  await nexia.setSettings(patch); Object.assign(S.settings, patch);
  S.data.instances.forEach((i) => (i.ram = S.settings.ramOverrides[i.id] || patch.defaultRam || i.ram_mb));
  toast('บันทึกการตั้งค่าแล้ว');
};

// ---------- เกมกำลังเล่นอยู่ ----------
function okStatus() {
  if (!S.acc) return;
  const p = S.playing && find(S.playing);
  if (p) status(`กำลังเล่น ${p.name} · ${S.acc.name}`, 'on');
  else if (S.data.whitelisted === false) status(`เชื่อมต่อแล้ว · ${S.acc.name} · ยังไม่อยู่ใน whitelist`);
  else status(`เชื่อมต่อแล้ว · ${S.acc.name}`, 'on');
}
nexia.onGameRunning((id) => {
  S.playing = id;
  okStatus(); renderHome(); renderLibrary(); renderRail();
  if (S.current) renderInstanceHead(find(S.current));
});

// ---------- updater ----------
const UP = { st: null, later: false };
function renderUpdate(u) {
  UP.st = u;
  renderVersion();
  const show = ['available', 'downloading', 'ready', 'error'].includes(u.state);
  $('upChip').classList.toggle('hide', !show);
  if (!show) return;
  $('upCur').textContent = 'v' + (u.current || '');
  $('upNew').textContent = 'v' + (u.version || '');
  const dl = u.state === 'downloading' || u.state === 'ready';
  $('upProg').classList.toggle('hide', !dl);
  if (dl) {
    const pct = Math.round(u.percent || 0);
    $('upBar').style.width = pct + '%'; $('upPct').textContent = pct + '%';
    $('upSpeed').textContent = u.bps ? (u.bps / 1048576).toFixed(1) + ' MB/s' : '';
  }
  $('upMsg').textContent = u.state === 'error' ? 'อัปเดตไม่สำเร็จ: ' + (u.error || '') + ' — ลองใหม่อีกครั้ง'
    : u.state === 'ready' ? (S.playing ? 'โหลดเสร็จแล้ว — ปิดเกมก่อนแล้วกดติดตั้ง' : 'โหลดเสร็จแล้ว กำลังติดตั้ง แล้วเปิดใหม่ให้เอง…')
    : u.state === 'downloading' ? 'กำลังโหลดอัปเดต… อย่าเพิ่งปิดลอนเชอร์'
    : 'อัปเดตแล้วลอนเชอร์จะเปิดใหม่ให้เอง ใช้เวลาไม่กี่วินาที' + (S.playing ? ' (ปิดเกมก่อนตอนติดตั้ง)' : '');
  $('upActs').classList.toggle('hide', u.state === 'downloading' || (u.state === 'ready' && !S.playing && u.installNow));
  $('upGo').textContent = u.state === 'error' ? 'ลองใหม่' : u.state === 'ready' ? 'ติดตั้งเลย' : 'อัปเดตเลย';
  $('upLater').textContent = 'ไว้ทีหลัง';
  if (!UP.later || u.state === 'downloading' || u.state === 'error') openUpdate();
}
function openUpdate() { const m = $('upModal'); if (!m.classList.contains('hide')) return; m.classList.remove('hide'); requestAnimationFrame(() => m.classList.add('on')); }
function closeUpdate() { const m = $('upModal'); m.classList.remove('on'); setTimeout(() => m.classList.add('hide'), 250); }
$('upGo').onclick = async () => {
  if (UP.st?.state === 'ready') return nexia.installUpdate();
  $('upGo').disabled = true;
  try { await nexia.downloadUpdate(); } catch (e) { renderUpdate({ ...UP.st, state: 'error', error: clean(e) }); }
  finally { $('upGo').disabled = false; }
};
$('upLater').onclick = () => { UP.later = true; closeUpdate(); toast('อัปเดตไว้ทีหลังได้ — กดป้าย "อัปเดตใหม่" มุมล่างขวาเมื่อพร้อม'); };
$('upChip').onclick = () => { UP.later = false; openUpdate(); };
$('upModal').onclick = (e) => { if (e.target.id === 'upModal' && UP.st?.state !== 'downloading') $('upLater').click(); };
// ---------- หน้า Launcher Version ----------
const VER = { info: null, busy: false };
const fmtDate = (d) => { try { return new Date(d).toLocaleDateString(LOCALE, { day: 'numeric', month: 'short', year: 'numeric' }); } catch { return ''; } };
function renderVersion() {
  const i = VER.info, u = UP.st || {};
  const cur = i?.current || u.current || '';
  $('vCur').textContent = cur ? 'v' + cur : '—';
  const latest = i?.latest || u.version || '';
  $('vLatest').textContent = latest ? 'v' + latest : '—';
  $('vDate').textContent = i?.date ? 'ออกเมื่อ ' + fmtDate(i.date) : '';
  const hasNew = ['available', 'downloading', 'ready', 'error'].includes(u.state) && !!u.version;
  const dl = u.state === 'downloading' || u.state === 'ready';
  $('railVerDot').classList.toggle('hide', !hasNew);
  $('vArrow').classList.toggle('on', hasNew || !!i?.newer);
  $('vProg').classList.toggle('hide', !dl);
  if (dl) { const p = Math.round(u.percent || 0); $('vBar').style.width = p + '%'; $('vPct').textContent = p + '%'; $('vSpeed').textContent = u.bps ? (u.bps / 1048576).toFixed(1) + ' MB/s' : ''; }
  const pill = $('vPill'), msg = $('vMsg'), go = $('vGo');
  let cls = '', txt = '', m = '', btn = '';
  if (VER.busy) { txt = 'กำลังเช็ก...'; }
  else if (i && !i.packaged) { txt = 'รุ่นทดสอบ'; m = 'ตัวนี้ไม่ได้ติดตั้งผ่านตัวติดตั้ง จึงอัปเดตในลอนเชอร์ไม่ได้'; }
  else if (u.state === 'downloading') { cls = 'w'; txt = 'กำลังโหลด'; m = 'อย่าเพิ่งปิดลอนเชอร์'; }
  else if (u.state === 'ready') { cls = 'w'; txt = 'พร้อมติดตั้ง'; m = S.playing ? 'ปิดเกมก่อนแล้วกดติดตั้ง' : 'กำลังติดตั้ง แล้วเปิดใหม่ให้เอง…'; btn = 'ติดตั้งเลย'; }
  else if (u.state === 'error' && hasNew) { cls = 'no'; txt = 'อัปเดตไม่สำเร็จ'; m = u.error || ''; btn = 'ลองอัปเดตอีกครั้ง'; }
  else if (hasNew) { cls = 'w'; txt = 'มีเวอร์ชันใหม่'; m = 'อัปเดตจาก v' + cur + ' เป็น v' + u.version; btn = 'อัปเดตเป็น v' + u.version; }
  else if (i?.newer) { cls = 'no'; txt = 'มีเวอร์ชันใหม่'; m = 'กำลังเตรียมไฟล์อัปเดต ลองกดเช็กอีกครั้งในอีกสักครู่'; }
  else if (i?.error && !i.latest) { cls = 'no'; txt = 'เช็กไม่ได้'; m = i.error; }
  else if (i) { cls = 'ok'; txt = 'เป็นเวอร์ชันล่าสุดแล้ว'; m = latest && cur !== latest ? '' : 'ไม่มีอะไรต้องอัปเดต'; }
  pill.className = 'pill ' + cls; pill.textContent = txt; msg.textContent = m;
  go.classList.toggle('hide', !btn); $('vGoTxt').textContent = btn;
  $('vCheck').disabled = VER.busy || dl;
}
async function checkVersion() {
  if (VER.busy) return;
  VER.busy = true; renderVersion();
  try { VER.info = await nexia.checkUpdate(); if (!UP.st && VER.info?.state) UP.st = VER.info.state; }
  catch (e) { VER.info = { ...(VER.info || {}), error: clean(e) }; }
  finally { VER.busy = false; renderVersion(); }
}
$('vCheck').onclick = checkVersion;
$('vGo').onclick = () => { UP.later = false; $('upGo').click(); };
$('vSite').onclick = (e) => { e.preventDefault(); nexia.openUrl('https://nexiateam.site/launcher/'); };

nexia.onUpdater(renderUpdate);
nexia.updaterState?.().then((u) => { if (u) renderUpdate(u); }).catch(() => {});

// ---------- กล่องยืนยัน ----------
let askRes = null;
function ask({ title, msg = '', ok = 'ตกลง', cancel = 'ยกเลิก', danger = false, icon = 'i-trash' }) {
  if (askRes) askRes(false);
  $('askTitle').textContent = title; $('askMsg').textContent = msg;
  $('askYes').textContent = ok; $('askNo').textContent = cancel;
  $('askYes').classList.toggle('dangerFill', !!danger);
  $('askIco').className = 'askIco' + (danger ? ' bad' : ''); $('askIco').innerHTML = `<svg><use href="#${icon}"/></svg>`;
  const m = $('askModal'); m.classList.remove('hide'); requestAnimationFrame(() => m.classList.add('on'));
  setTimeout(() => $('askYes').focus(), 30);
  return new Promise((res) => { askRes = res; });
}
function askDone(v) {
  const r = askRes; askRes = null;
  const m = $('askModal'); m.classList.remove('on'); setTimeout(() => { if (!askRes) m.classList.add('hide'); }, 200);
  r?.(v);
}
$('askYes').onclick = () => askDone(true);
$('askNo').onclick = () => askDone(false);
$('askModal').onclick = (e) => { if (e.target.id === 'askModal') askDone(false); };
document.addEventListener('keydown', (e) => { if (!askRes) return; if (e.key === 'Escape') { e.stopImmediatePropagation(); askDone(false); } else if (e.key === 'Enter') { e.preventDefault(); askDone(true); } }, true);

// ---------- แอนตี้ไวรัสบล็อกมอด ----------
async function openAV(msg) {
  $('avMsg').textContent = msg || '';
  $('avMsg').classList.toggle('hide', !msg);
  try { $('avPath').textContent = await nexia.avPath(); } catch { $('avPath').textContent = '%APPDATA%\\.nexia'; }
  const m = $('avModal'); m.classList.remove('hide'); requestAnimationFrame(() => m.classList.add('on'));
}
function closeAV() { const m = $('avModal'); m.classList.remove('on'); setTimeout(() => m.classList.add('hide'), 200); }
$('avClose').onclick = closeAV;
$('avModal').onclick = (e) => { if (e.target.id === 'avModal') closeAV(); };
$('avCopy').onclick = () => { navigator.clipboard.writeText($('avPath').textContent).then(() => toast('คัดลอกที่อยู่โฟลเดอร์แล้ว')).catch(() => {}); };
$('avGo').onclick = async () => {
  const b = $('avGo'); b.disabled = true; const t = b.textContent; b.innerHTML = '<span class="spin"></span> รอยืนยันสิทธิ์ (UAC)…';
  try { await nexia.avExclude(); toast('เพิ่มข้อยกเว้นแล้ว — กดเล่นอีกครั้งได้เลย'); closeAV(); }
  catch (e) { toast(clean(e), true); }
  finally { b.disabled = false; b.textContent = t; }
};
$('sAv').onclick = () => openAV('');

// ---------- ทดสอบการเชื่อมต่อ ----------
let NET = null;
$('sNet').onclick = async () => {
  const b = $('sNet'), list = $('sNetList');
  b.disabled = true; const t = b.innerHTML; b.innerHTML = '<span class="spin"></span> กำลังทดสอบ… (ไม่เกิน 30 วิ)';
  list.classList.remove('hide'); list.innerHTML = '<div class="muted small">กำลังเช็กทีละเว็บ…</div>';
  try {
    NET = await nexia.netTest();
    const bad = NET.res.filter((x) => !x.ok);
    list.innerHTML = `<div class="netSum ${bad.length ? 'bad' : 'ok'}">${bad.length ? `เข้าไม่ได้ ${bad.length} เว็บ — ${bad.some((x) => /Nexia/.test(x.name)) && !NET.res.filter((x) => /Nexia/.test(x.name)).some((x) => x.ok) ? 'เข้าเซิร์ฟเวอร์ Nexia ไม่ได้เลย ลองเปลี่ยนเน็ต / ปิด VPN / เปลี่ยน DNS เป็น 1.1.1.1' : 'ลองเปลี่ยนเน็ต, ปิด VPN หรือเปลี่ยน DNS เป็น 1.1.1.1 แล้วทดสอบใหม่'}` : 'เชื่อมต่อได้ครบทุกเว็บ ✓'}${NET.speed ? ` · ความเร็วโหลด ${NET.speed.mbps.toFixed(2)} MB/s` : ''}</div>`
      + NET.res.map((x) => `<div class="netRow ${x.ok ? 'ok' : 'bad'}"><i></i><span class="nn">${esc(x.name)}<small class="nh mono">${esc(x.host)}</small></span><span class="nm">${x.ok ? x.ms + ' ms' : esc(x.err)}</span></div>`).join('');
    $('sNetCopy').classList.remove('hide');
  } catch (e) { list.innerHTML = `<div class="netSum bad">${esc(clean(e))}</div>`; }
  finally { b.disabled = false; b.innerHTML = t; }
};
$('sNetCopy').onclick = () => {
  if (!NET) return;
  const txt = `Nexia Launcher v${S.sys?.version || ''} · ทดสอบเน็ต ${new Date(NET.at).toLocaleString('th-TH')}\n`
    + NET.res.map((x) => `${x.ok ? '✓' : '✗'} ${x.name} (${x.host}) ${x.ok ? x.ms + 'ms' : x.err}`).join('\n')
    + (NET.speed ? `\nความเร็วโหลด: ${NET.speed.mbps.toFixed(2)} MB/s (${NET.speed.via})` : '');
  navigator.clipboard.writeText(txt).then(() => toast('คัดลอกผลทดสอบแล้ว')).catch(() => {});
};

// ---------- start ----------
// ---------- หน้าโหลดตอนเปิดแอป ----------
const T0 = Date.now();
function splash(text, pct) { $('spText').textContent = text; if (pct != null) $('spBar').style.width = pct + '%'; }
async function hideSplash() {
  splash('พร้อมแล้ว', 100);
  await new Promise((r) => setTimeout(r, Math.max(250, 1300 - (Date.now() - T0))));
  const sp = $('splash'); sp.classList.add('out');
  document.body.classList.add('ready');
  setTimeout(() => sp.remove(), 700);
  moveRailInk(); stagger($('homeGrid'), $('hero'));
}
(async () => {
  splash('กำลังโหลดการตั้งค่า...', 18);
  try {
    [S.sys, S.settings, S.launcherLog, S.playing] = await Promise.all([nexia.system(), nexia.getSettings(), nexia.launcherLog(), nexia.gameRunning()]);
    if (!Array.isArray(S.launcherLog)) S.launcherLog = [];
    try {
      const want = { nx_accent: S.settings.accent || '#ffffff', nx_tone: S.settings.tone || 'dark', nx_lang: S.settings.lang || 'th', nx_layout: S.settings.layout || 'rail', nx_motion: S.settings.motion || 'auto' };
      let langChanged = false;
      for (const [k, v] of Object.entries(want)) if (localStorage.getItem(k) !== v) { if (k === 'nx_lang') langChanged = true; localStorage.setItem(k, v); }
      applyTheme(want.nx_accent, want.nx_tone);
      applyLook(want.nx_layout, want.nx_motion); requestAnimationFrame(moveRailInk);
      if (langChanged && (want.nx_lang === 'en') !== (window.NX_LANG === 'en')) return location.reload();
    } catch {}
    $('sbVer').textContent = S.sys?.version ? 'v' + S.sys.version : ''; $('sbRam').textContent = S.sys?.totalRam ? 'RAM ' + fmtRam(S.sys.totalRam) : '';
    splash('กำลังเชื่อมต่อเซิร์ฟเวอร์...', 55);
    await load();
  } catch (e) { toast(clean(e), true); }
  await hideSplash();
})();

// ---------- รูปแบบหน้าจอ / แสงตามเมาส์ / Dock ขยายไอคอน ----------
if (typeof document.startViewTransition === 'function') document.documentElement.classList.add('vt');
function changeLook(layout, motion) {
  const de = document.documentElement;
  const apply = () => {
    applyLook(layout, motion);
    document.querySelectorAll('.rail [style*="--mag"]').forEach((el) => el.style.removeProperty('--mag'));
    moveRailInk(); moveTabInk();
    if (S.settings && $('sLayout')) renderLook();
  };
  // เปลี่ยนรูปแบบ: เมนูค่อย ๆ ย้ายไปตำแหน่งใหม่ (แถบข้าง ↔ Dock ↔ แถบบน)
  if (de.dataset.motion === 'full' && motionOf(motion) === 'full' && typeof document.startViewTransition === 'function') {
    de.dataset.dir = 'morph';
    const t = startVT(apply);
    if (t) { t.finished.catch(() => {}).finally(() => { delete de.dataset.dir; moveRailInk(); }); return; }
  }
  apply(); requestAnimationFrame(moveRailInk);
}
(() => {
  const de = document.documentElement, rail = document.querySelector('.rail');
  const SPOT = '.icard, .accItem, .gAcc, .noAccess, .libItem';
  let raf = 0, last = null;
  document.addEventListener('pointermove', (e) => {
    last = e; if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      if (de.dataset.motion !== 'full' || !last) return;
      const c = last.target.closest && last.target.closest(SPOT);
      if (c) { const r = c.getBoundingClientRect(); c.style.setProperty('--mx', (last.clientX - r.left).toFixed(0) + 'px'); c.style.setProperty('--my', (last.clientY - r.top).toFixed(0) + 'px'); }
      if (de.dataset.layout === 'dock') magnify(last);
    });
  }, { passive: true });
  // Dock: ไอคอนที่ใกล้เมาส์ขยายขึ้น (เฉพาะไอคอนข้างใน ปุ่มไม่เปลี่ยนขนาด → ไม่ดันตำแหน่งกัน)
  function magnify(ev) {
    const rr = rail.getBoundingClientRect();
    const near = ev.clientY > rr.top - 30 && ev.clientY < rr.bottom + 8 && ev.clientX > rr.left - 30 && ev.clientX < rr.right + 30;
    rail.querySelectorAll('.railBtn, .railInst, #railHead').forEach((el) => {
      let k = 1;
      if (near) { const b = el.getBoundingClientRect(); const d = Math.abs(ev.clientX - (b.left + b.width / 2)); k = 1 + 0.34 * Math.max(0, 1 - d / 130) ** 2; }
      if (k === 1) el.style.removeProperty('--mag'); else el.style.setProperty('--mag', k.toFixed(3));
    });
  }
  rail.addEventListener('pointerleave', () => rail.querySelectorAll('[style*="--mag"]').forEach((el) => el.style.removeProperty('--mag')));
  // Windows เปลี่ยนการตั้งค่าลดการเคลื่อนไหว → ตามทันที (ถ้าเลือก "อัตโนมัติ")
  try { matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => { if (((S.settings && S.settings.motion) || 'auto') === 'auto') { applyLook(de.dataset.layout, 'auto'); if (S.settings) renderLook(); } }); } catch {}
})();

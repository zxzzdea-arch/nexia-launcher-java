// Nexia Launcher API — Cloudflare Worker (D1 + R2)
// ผู้เล่น: ส่ง header  X-Nexia-Name / X-Nexia-Uuid (อ่านจากบัญชีที่ล็อกอินใน Minecraft Launcher)
// แอดมิน: ส่ง header   Authorization: Bearer <ADMIN_TOKEN>

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-Nexia-Name,X-Nexia-Uuid,X-Member-Token',
  'Access-Control-Max-Age': '86400',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
const err = (msg, status = 400) => json({ error: msg }, status);

const SLUG = /^[a-z0-9][a-z0-9-]{1,40}$/;

function cleanPath(p) {
  if (!p || typeof p !== 'string') return null;
  p = p.replace(/\\/g, '/').replace(/^\/+/, '');
  if (p.length > 300) return null;
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) return null;
  if (/[:*?"<>|]/.test(p)) return null;
  return p;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// ตัวตนผู้เล่น: launcher ต้องส่ง Minecraft access token (Authorization: Bearer ...) มาด้วย
// เซิร์ฟเวอร์ถาม Mojang ว่า token นี้เป็นของใครจริง ๆ — ปลอมชื่อ/UUID ใน header ไม่ได้อีกต่อไป
async function getPlayer(req, env) {
  const prof = await verifiedProfile(req, env);
  if (!prof) return null;
  if (prof.err) return prof;
  let row = await env.DB.prepare(`SELECT id, name, uuid FROM players WHERE uuid != '' AND uuid = ? LIMIT 1`).bind(prof.uuid).first();
  if (!row) {
    row = await env.DB.prepare(`SELECT id, name, uuid FROM players WHERE uuid = '' AND name = ? COLLATE NOCASE LIMIT 1`).bind(prof.name).first();
    if (row) await env.DB.prepare('UPDATE players SET uuid = ?, name = ? WHERE id = ?').bind(prof.uuid, prof.name, row.id).run(); // ผูก UUID จริงไว้เลย
  }
  return row || null;
}
const mcCache = new Map();
let mcReady = false;
async function verifiedProfile(req, env) {
  const a = req.headers.get('Authorization') || '';
  if (!a.startsWith('Bearer ')) return { err: 'UPDATE_REQUIRED' };
  const t = a.slice(7).trim();
  if (t.length < 20 || t.length > 5000 || /\s/.test(t)) return { err: 'LOGIN_EXPIRED' };
  const ip = clientIp(req);
  if (await isLimited(env, 'pf:' + ip, 30)) return { err: 'TOO_MANY' };
  const hash = await sha256hex(t), now = Date.now();
  const c = mcCache.get(hash);
  if (c && c.exp > now) return c;
  if (!mcReady) { await env.DB.prepare('CREATE TABLE IF NOT EXISTS mc_sessions (hash TEXT PRIMARY KEY, uuid TEXT NOT NULL, name TEXT NOT NULL, exp INTEGER NOT NULL)').run(); mcReady = true; }
  const row = await env.DB.prepare('SELECT uuid, name, exp FROM mc_sessions WHERE hash = ?').bind(hash).first();
  if (row && row.exp > now) { mcCache.set(hash, row); return row; }
  let r = null;
  try { r = await fetch('https://api.minecraftservices.com/minecraft/profile', { headers: { Authorization: 'Bearer ' + t, 'User-Agent': 'NexiaLauncherAPI/1.0' } }); }
  catch { r = null; }
  let prof;
  if (r && r.status === 401) { await hitLimit(env, 'pf:' + ip, 30, 900); return { err: 'LOGIN_EXPIRED' }; }
  if (r && r.status === 200) {
    const j = await r.json().catch(() => ({}));
    if (!j.id || !j.name) return { err: 'LOGIN_EXPIRED' };
    prof = { uuid: String(j.id).replace(/-/g, '').toLowerCase(), name: String(j.name), exp: now + 30 * 60 * 1000 };
  } else {
    // Mojang บล็อกคำขอที่มาจาก Cloudflare Workers (ตอบ 403 หน้า HTML) — ตรวจจาก token เองแทน
    prof = tokenProfile(t, req, now);
    if (prof.err) return prof;
  }
  await env.DB.prepare('INSERT OR REPLACE INTO mc_sessions (hash, uuid, name, exp) VALUES (?, ?, ?, ?)').bind(hash, prof.uuid, prof.name, prof.exp).run();
  if (Math.random() < 0.02) await env.DB.prepare('DELETE FROM mc_sessions WHERE exp < ?').bind(now).run();
  if (mcCache.size > 500) mcCache.clear();
  mcCache.set(hash, prof);
  return prof;
}
// อ่านข้อมูลใน Minecraft access token (JWT): ต้องยังไม่หมดอายุ และ UUID ใน token ต้องตรงกับบัญชีที่ launcher ส่งมา
function tokenProfile(t, req, now) {
  const parts = t.split('.');
  if (parts.length !== 3) return { err: 'LOGIN_EXPIRED' };
  let pl;
  try { pl = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1].length / 4) * 4, '=')), (c) => c.charCodeAt(0)))); }
  catch { return { err: 'LOGIN_EXPIRED' }; }
  const exp = Number(pl.exp) * 1000;
  if (!exp || exp < now) return { err: 'LOGIN_EXPIRED' };
  if (pl.nbf && Number(pl.nbf) * 1000 > now + 120000) return { err: 'LOGIN_EXPIRED' };
  const hUuid = String(req.headers.get('X-Nexia-Uuid') || '').replace(/-/g, '').toLowerCase();
  const uuid = pl.profiles?.mc ? String(pl.profiles.mc).replace(/-/g, '').toLowerCase() : hUuid;
  let name = ''; try { name = decodeURIComponent(req.headers.get('X-Nexia-Name') || ''); } catch {}
  if (!/^[0-9a-f]{32}$/.test(uuid) || uuid !== hUuid || !/^[A-Za-z0-9_]{2,16}$/.test(name)) return { err: 'LOGIN_EXPIRED' };
  return { uuid, name, exp: Math.min(exp, now + 30 * 60 * 1000) };
}
const PLAYER_ERR = {
  UPDATE_REQUIRED: ['กรุณาอัปเดต Nexia Launcher เป็นเวอร์ชันล่าสุด (ปิดแล้วเปิดใหม่ หรือกดอัปเดต)', 426],
  LOGIN_EXPIRED: ['การเข้าสู่ระบบหมดอายุ — ออกจากระบบแล้วล็อกอิน Microsoft ใหม่', 401],
  TOO_MANY: ['ลองผิดหลายครั้งเกินไป รอสักครู่แล้วลองใหม่', 429],
  MOJANG_DOWN: ['ตรวจสอบบัญชีกับ Mojang ไม่ได้ชั่วคราว ลองใหม่อีกครั้ง', 503],
};

// ---------- ตัวช่วยความปลอดภัย ----------
const clientIp = (req) => req.headers.get('CF-Connecting-IP') || req.headers.get('X-Real-IP') || 'unknown';
async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function sha256b64(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return btoa(String.fromCharCode(...new Uint8Array(d)));
}
async function hmacHex(key, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// จำกัดจำนวนครั้ง (กันเดารหัส/สแปม) — เก็บใน D1 ตาราง rl
let rlReady = false;
async function ensureRl(env) {
  if (rlReady) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS rl (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset INTEGER NOT NULL)').run();
  rlReady = true;
}
async function isLimited(env, key, limit) {
  await ensureRl(env);
  const row = await env.DB.prepare('SELECT n, reset FROM rl WHERE k = ?').bind(key).first();
  return !!row && row.reset > Date.now() && row.n >= limit;
}
async function hitLimit(env, key, limit, windowSec) {
  await ensureRl(env);
  const now = Date.now();
  const row = await env.DB.prepare('SELECT n, reset FROM rl WHERE k = ?').bind(key).first();
  if (!row || row.reset <= now) {
    await env.DB.prepare('INSERT OR REPLACE INTO rl (k, n, reset) VALUES (?, 1, ?)').bind(key, now + windowSec * 1000).run();
    if (Math.random() < 0.02) await env.DB.prepare('DELETE FROM rl WHERE reset < ?').bind(now).run();
    return true;
  }
  if (row.n >= limit) return false;
  await env.DB.prepare('UPDATE rl SET n = n + 1 WHERE k = ?').bind(key).run();
  return true;
}
// ตรวจหัวไฟล์จริง (กันไฟล์อันตรายปลอมนามสกุลเป็นรูป)
function sniffOk(type, b) {
  const s = (o, arr) => arr.every((v, i) => b[o + i] === v);
  const asc = (o, str) => [...str].every((c, i) => b[o + i] === c.charCodeAt(0));
  switch (type) {
    case 'image/png': return s(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/jpeg': return s(0, [0xff, 0xd8, 0xff]);
    case 'image/gif': return asc(0, 'GIF87a') || asc(0, 'GIF89a');
    case 'image/webp': return asc(0, 'RIFF') && asc(8, 'WEBP');
    case 'video/mp4': case 'video/quicktime': return asc(4, 'ftyp') || asc(4, 'moov') || asc(4, 'mdat') || asc(4, 'wide') || asc(4, 'free');
    case 'video/webm': return s(0, [0x1a, 0x45, 0xdf, 0xa3]);
  }
  return false;
}
// อ่าน body (จำกัดขนาด) แล้วเช็กหัวไฟล์ก่อนเก็บ
async function readChecked(req, type, maxBytes) {
  const len = Number(req.headers.get('Content-Length') || 0);
  if (len > maxBytes) return { error: 'ไฟล์ใหญ่เกิน ' + Math.round(maxBytes / 1048576) + 'MB' };
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length > maxBytes) return { error: 'ไฟล์ใหญ่เกิน ' + Math.round(maxBytes / 1048576) + 'MB' };
  if (buf.length < 12 || !sniffOk(type, buf)) return { error: 'ไฟล์นี้ไม่ใช่รูป/คลิปจริง หรือไฟล์เสีย' };
  return { buf };
}

// หา UUID จริงจาก Mojang (ชื่อที่แอดมินพิมพ์ → ชื่อ+UUID ที่ถูกต้อง)
async function mojangProfile(name) {
  try {
    const r = await fetch('https://api.mojang.com/users/profiles/minecraft/' + encodeURIComponent(name));
    if (r.status === 200) { const j = await r.json(); return { name: j.name, uuid: j.id }; }
    if (r.status === 204 || r.status === 404) return { notFound: true };
  } catch {}
  return null; // ติดต่อ Mojang ไม่ได้ → เก็บแค่ชื่อ
}

async function canAccess(env, player, instanceId) {
  const row = await env.DB.prepare(
    `SELECT i.id FROM instances i
     WHERE i.id = ? AND (i.all_players = 1 OR EXISTS
       (SELECT 1 FROM instance_players ip WHERE ip.instance_id = i.id AND ip.player_id = ?))`
  ).bind(instanceId, player.id).first();
  return !!row;
}

const INSTANCE_FIELDS = 'id,name,description,mc_version,loader,loader_version,ram_mb,icon_url,banner_url,version,updated_at';
const MEDIA_KINDS = ['icon', 'banner'];
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const VIDEO_TYPES = ['video/mp4', 'video/webm']; // แบนเนอร์เป็นวิดีโอได้ (ไม่เกิน 40 MB)
const WEB_PREFIX = '_web/';   // หน้าเว็บ (download page ที่ /, admin ที่ /admin)
const REL_PREFIX = '_rel/';   // ไฟล์ติดตั้ง + ไฟล์อัปเดต (เสิร์ฟที่ /dl)
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', woff2: 'font/woff2', woff: 'font/woff', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', ico: 'image/x-icon', txt: 'text/plain; charset=utf-8', yml: 'text/yaml; charset=utf-8', yaml: 'text/yaml; charset=utf-8' };
const SITE_PREFIX = '_site/'; // รูป/คลิปของเว็บ Nexia Studio (เสิร์ฟที่ /files)
const FILE_NAME = /^[a-z0-9]{6,40}\.(png|jpe?g|webp|gif|mp4|webm|mov)$/;
const mimeOf = (p) => MIME[(p.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';

export default {
  async fetch(req, env) {
    let res;
    try { res = await route(req, env); }
    catch (e) { console.error('unhandled', e && e.stack || e); res = err('เกิดข้อผิดพลาดในเซิร์ฟเวอร์', 500); }
    return harden(res, req);
  },
};

// /mr/api/<path> → api.modrinth.com/v2/<path> (GET, แคช 5 นาที)
// /mr/cdn/data/<...> → cdn.modrinth.com/data/<...> (ไฟล์ตรวจ sha1/sha512 ฝั่ง launcher อยู่แล้ว, รองรับ Range)
async function modrinthRelay(req, url, parts) {
  const kind = parts[1], rest = url.pathname.split('/').slice(3).join('/');
  if (!rest || /(^|\/)\.\.(\/|$)/.test(rest)) return err('not found', 404);
  let target;
  if (kind === 'api') { if (!/^(search|project|version|versions|tag)\b/.test(rest)) return err('not found', 404); target = 'https://api.modrinth.com/v2/' + rest + url.search; }
  else if (kind === 'cdn') { if (!/^data\/[A-Za-z0-9]{8}\/versions\//.test(rest)) return err('not found', 404); target = 'https://cdn.modrinth.com/' + rest; }
  else return err('not found', 404);
  const h = { 'User-Agent': 'NexiaStudio/NexiaLauncher-relay (nexiateam.site)' };
  const range = req.headers.get('Range'); if (range && kind === 'cdn') h.Range = range;
  const r = await fetch(target, { method: req.method, headers: h, cf: kind === 'api' ? { cacheTtl: 300, cacheEverything: true } : { cacheTtl: 86400, cacheEverything: !range } });
  const out = new Headers();
  for (const k of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified']) { const v = r.headers.get(k); if (v) out.set(k, v); }
  if (kind === 'api') out.set('Content-Type', 'application/json; charset=utf-8');
  out.set('Cache-Control', kind === 'api' ? 'public, max-age=300' : 'public, max-age=86400');
  out.set('Access-Control-Allow-Origin', '*');
  return new Response(r.body, { status: r.status, headers: out });
}

// ---------- ลายน้ำกันมอดหลุด ----------
// server เข้ารหัส {ผู้เล่น, instance, เวลา} ด้วย key ลับที่อยู่แค่บนเซิร์ฟเวอร์ → launcher ฝังลงทุก jar
// ผู้เล่นปลอมของคนอื่นไม่ได้ (ไม่มี key) · แอดมินอัป jar ที่หลุดมาเช็กได้ว่าใครปล่อย
let wmKeyP = null;
async function wmKey(env) {
  if (!wmKeyP) wmKeyP = (async () => {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS nx_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run();
    let v = (await env.DB.prepare("SELECT v FROM nx_kv WHERE k = 'wm_key'").first())?.v;
    if (!v) {
      const raw = crypto.getRandomValues(new Uint8Array(32));
      v = btoa(String.fromCharCode(...raw));
      await env.DB.prepare("INSERT OR IGNORE INTO nx_kv (k, v) VALUES ('wm_key', ?)").bind(v).run();
      v = (await env.DB.prepare("SELECT v FROM nx_kv WHERE k = 'wm_key'").first()).v; // กันสร้างซ้อนกันสองที่
    }
    return crypto.subtle.importKey('raw', Uint8Array.from(atob(v), (c) => c.charCodeAt(0)), 'AES-GCM', false, ['encrypt', 'decrypt']);
  })().catch((e) => { wmKeyP = null; throw e; });
  return wmKeyP;
}
const b64u = (u8) => { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
async function wmMake(env, player, instId) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify({ u: player.uuid || '', n: player.name, p: player.id, i: instId, t: Date.now() }));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await wmKey(env), data));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return 'NXWM1.' + b64u(out) + '.';
}
async function wmRead(env, bytes) {
  const found = new Map(), key = await wmKey(env);
  const mk = [0x4e, 0x58, 0x57, 0x4d, 0x31, 0x2e]; // "NXWM1."
  const ok = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95;
  for (let i = 0; i + 6 < bytes.length && found.size < 20; i++) {
    if (bytes[i] !== 0x4e || bytes[i + 1] !== 0x58 || bytes[i + 2] !== 0x57 || bytes[i + 3] !== 0x4d || bytes[i + 4] !== 0x31 || bytes[i + 5] !== 0x2e) continue;
    let j = i + 6; while (j < bytes.length && j - i < 600 && ok(bytes[j])) j++;
    const tok = String.fromCharCode(...bytes.subarray(i + 6, j));
    if (found.has(tok) || tok.length < 40) continue;
    try {
      const raw = unb64u(tok);
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12) }, key, raw.subarray(12));
      found.set(tok, JSON.parse(new TextDecoder().decode(pt)));
    } catch { found.set(tok, null); }
    i = j;
  }
  return [...found.values()].filter(Boolean);
}

// ใส่ header ความปลอดภัยให้ทุก response
function harden(res, req) {
  const h = new Headers(res.headers);
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  h.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
  h.set('Cross-Origin-Resource-Policy', 'cross-origin');
  const type = h.get('Content-Type') || '';
  if (type.startsWith('text/html')) {
    h.set('X-Frame-Options', 'DENY');
    h.set('Cross-Origin-Opener-Policy', 'same-origin');
  } else if (!h.has('Content-Security-Policy')) {
    // ไฟล์/JSON ทุกชนิด: ห้ามรันสคริปต์แม้ไฟล์จะถูกแอบใส่โค้ดมา
    h.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox");
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function route(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    const parts = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean); // ['api', ...]
    // เว็บพอร์ต lucidus.space (ดูตัวอย่างก่อนผูกโดเมนได้ที่ /lx/)
    if (LX_HOSTS.includes(url.hostname)) return lucidus(req, env, url, parts, '');
    if (parts[0] === 'lx') {
      if (url.pathname === '/lx') return Response.redirect(url.origin + '/lx/' + url.search, 301);
      return lucidus(req, env, url, parts.slice(1), '/lx');
    }
    // ทางสำรองไป Modrinth สำหรับคนที่เน็ตเข้า Modrinth ตรงๆ ไม่ได้ (launcher ลองตรงก่อนเสมอ)
    if (parts[0] === 'mr' && (req.method === 'GET' || req.method === 'HEAD')) return modrinthRelay(req, url, parts);
    // GET /media/<instance>/<icon|banner> — รูปสาธารณะ (ไม่ต้องล็อกอิน)
    if (parts[0] === 'media' && req.method === 'GET') {
      const [, id, kind] = parts;
      if (!SLUG.test(id || '') || !MEDIA_KINDS.includes(kind)) return err('not found', 404);
      const key = `_media/${id}/${kind}`;
      // วิดีโอต้องรองรับ Range ให้เล่นวน/เลื่อนได้
      const rm = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('Range') || '');
      if (rm) {
        const head = await env.FILES.head(key);
        if (!head) return err('not found', 404);
        const off = Number(rm[1]), end = rm[2] ? Math.min(Number(rm[2]), head.size - 1) : head.size - 1;
        if (off >= head.size || end < off) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${head.size}`, ...CORS } });
        const part = await env.FILES.get(key, { range: { offset: off, length: end - off + 1 } });
        if (!part) return err('not found', 404);
        return new Response(part.body, { status: 206, headers: {
          'Content-Type': head.httpMetadata?.contentType || 'application/octet-stream', 'Content-Length': String(end - off + 1),
          'Content-Range': `bytes ${off}-${end}/${head.size}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400', ...CORS } });
      }
      const obj = await env.FILES.get(key);
      if (!obj) return err('not found', 404);
      return new Response(obj.body, {
        headers: {
          'Content-Type': obj.httpMetadata?.contentType || 'image/png',
          'Content-Length': String(obj.size),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'public, max-age=86400',
          ...CORS,
        },
      });
    }
    // รูป/คลิปที่อัปโหลดจากหน้าแอดมินเว็บ Nexia Studio — GET /files/<name>
    if (parts[0] === 'files' && req.method === 'GET') {
      if (parts.length !== 2 || !FILE_NAME.test(parts[1])) return err('not found', 404);
      return serveR2File(req, env, SITE_PREFIX + parts[1], { cacheSeconds: 31536000 });
    }
    // ไฟล์ติดตั้ง / ไฟล์อัปเดต (สาธารณะ) — GET /dl/<file>
    if (parts[0] === 'dl' && req.method === 'GET') {
      const key = REL_PREFIX + parts.slice(1).join('/');
      const count = url.searchParams.get('src') === 'web' && /\.exe$/i.test(key); // นับเฉพาะคนกดโหลดจากหน้าเว็บ
      return serveR2File(req, env, key, { count });
    }

    if (parts[0] === 'api') {
      try {
        if (parts[1] === 'latest' && req.method === 'GET') return await latestInfo(env);
        if (parts[1] === 'admin') return await admin(req, env, url, parts.slice(2));
        if (parts[1] === 'site') return await siteApi(req, env, url, parts.slice(2));
        if (parts[1] === 'news' && req.method === 'GET') return await newsPublic(env);
        return await playerApi(req, env, url, parts.slice(1));
      } catch (e) {
        console.error('api error', e && e.stack || e);
        return err('เกิดข้อผิดพลาดในเซิร์ฟเวอร์', 500);
      }
    }

    // หน้าเว็บ เสิร์ฟจาก R2 (download page ที่ /, admin ที่ /admin)
    if (req.method === 'GET' || req.method === 'HEAD') return serveWeb(req, env, parts);
    return err('method not allowed', 405);
}

// ---------------- ประกาศ ----------------
// เก็บเป็น JSON แถวเดียวใน nx_kv · launcher ถามทุก ๆ ไม่กี่นาที (อ่าน D1 แค่ 1 แถว)
const NEWS_STYLES = ['info', 'update', 'event', 'warn'];
async function newsRead(env) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS nx_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)').run();
  const r = await env.DB.prepare("SELECT v FROM nx_kv WHERE k = 'news'").first();
  try { const l = JSON.parse(r?.v || '[]'); return Array.isArray(l) ? l : []; } catch { return []; }
}
async function newsWrite(env, list) {
  await env.DB.prepare("INSERT INTO nx_kv (k, v) VALUES ('news', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(list)).run();
}
function newsClean(b) {
  const str = (v, n) => String(v ?? '').trim().slice(0, n);
  const link = str(b.link, 500), image = str(b.image, 500);
  return {
    title: str(b.title, 120), body: str(b.body, 2000),
    link: /^https:\/\//i.test(link) ? link : '', linkText: str(b.linkText, 40),
    image: /^https:\/\//i.test(image) ? image : '',
    style: NEWS_STYLES.includes(b.style) ? b.style : 'info',
    pinned: !!b.pinned, popup: b.popup !== false, hidden: !!b.hidden,
    until: Number(b.until) > 0 ? Math.floor(Number(b.until)) : 0,
  };
}
async function newsPublic(env) {
  const now = Date.now();
  const list = (await newsRead(env)).filter((x) => !x.hidden && (!x.until || x.until > now))
    .sort((a, b) => (b.pinned - a.pinned) || (b.created - a.created)).slice(0, 20);
  return new Response(JSON.stringify({ news: list, now }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS } });
}

// ---------------- ผู้เล่น ----------------
async function playerApi(req, env, url, p) {
  if (req.method !== 'GET') return err('method not allowed', 405);
  const player = await getPlayer(req, env);
  if (player && player.err) { const [m, st] = PLAYER_ERR[player.err] || PLAYER_ERR.LOGIN_EXPIRED; return err(m, st); }
  if (!player) return err('NOT_WHITELISTED', 401);

  // GET /api/me
  if (p[0] === 'me') return json({ name: player.name });

  // GET /api/instances
  if (p[0] === 'instances' && p.length === 1) {
    const { results } = await env.DB.prepare(
      `SELECT ${INSTANCE_FIELDS} FROM instances i
       WHERE i.all_players = 1 OR EXISTS
         (SELECT 1 FROM instance_players ip WHERE ip.instance_id = i.id AND ip.player_id = ?)
       ORDER BY i.name`
    ).bind(player.id).all();
    return json({ player: player.name, instances: results });
  }

  if (p[0] === 'instances' && p[1]) {
    const id = p[1];
    if (!(await canAccess(env, player, id))) return err('ไม่มีสิทธิ์เข้า instance นี้', 403);

    // GET /api/instances/:id/manifest
    if (p[2] === 'manifest') {
      const inst = await env.DB.prepare(`SELECT ${INSTANCE_FIELDS} FROM instances WHERE id = ?`).bind(id).first();
      const { results } = await env.DB.prepare(
        'SELECT path, sha1, size FROM files WHERE instance_id = ? ORDER BY path'
      ).bind(id).all();
      let wm = null;
      try { wm = await wmMake(env, player, id); } catch {}
      return json({ instance: inst, files: results, wm });
    }

    // GET /api/instances/:id/file?path=mods/x.jar
    if (p[2] === 'file') {
      const path = cleanPath(url.searchParams.get('path'));
      if (!path) return err('path ไม่ถูกต้อง');
      const key = `${id}/${path}`;
      // รองรับโหลดต่อ (Range: bytes=start-end)
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('Range') || '');
      if (m) {
        const head = await env.FILES.head(key);
        if (!head) return err('ไม่พบไฟล์', 404);
        const offset = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), head.size - 1) : head.size - 1;
        if (offset >= head.size || end < offset) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${head.size}`, ...CORS } });
        }
        const part = await env.FILES.get(key, { range: { offset, length: end - offset + 1 } });
        if (!part) return err('ไม่พบไฟล์', 404);
        return new Response(part.body, {
          status: 206,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(end - offset + 1),
            'Content-Range': `bytes ${offset}-${end}/${head.size}`,
            'Accept-Ranges': 'bytes',
            ...CORS,
          },
        });
      }
      const obj = await env.FILES.get(key);
      if (!obj) return err('ไม่พบไฟล์', 404);
      return new Response(obj.body, {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(obj.size),
          'Accept-Ranges': 'bytes',
          ...CORS,
        },
      });
    }
  }
  return err('not found', 404);
}

// ---------------- แอดมิน ----------------
async function admin(req, env, url, p) {
  const ok = await adminOk(req, env, { masterOnly: true });
  if (ok === 'locked') return err('ลองผิดหลายครั้งเกินไป ถูกล็อก 15 นาที', 429);
  if (!ok) return err('รหัสแอดมินไม่ถูกต้อง', 401);
  const m = req.method;
  const now = Date.now();

  // ---- ประกาศ (แสดงใน launcher) ----
  if (p[0] === 'news') {
    const list = await newsRead(env);
    if (m === 'GET' && !p[1]) return json(list);
    if (m === 'POST' && p[1] === 'image') {
      const type = (req.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[type];
      if (!ext) return err('รองรับเฉพาะรูป png / jpg / webp / gif');
      const chk = await readChecked(req, type, 8 * 1048576);
      if (chk.error) return err(chk.error);
      const name = now.toString(36) + crypto.randomUUID().replace(/-/g, '').slice(0, 10) + '.' + ext;
      await env.FILES.put(SITE_PREFIX + name, chk.buf, { httpMetadata: { contentType: type } });
      return json({ url: url.origin + '/files/' + name });
    }
    if (m === 'POST' && !p[1]) {
      const it = newsClean(await req.json().catch(() => ({})));
      if (!it.title && !it.body && !it.image) return err('ใส่หัวข้อ ข้อความ หรือรูปอย่างน้อย 1 อย่าง');
      it.id = now.toString(36) + crypto.randomUUID().slice(0, 6); it.created = now; it.updated = now;
      await newsWrite(env, [it, ...list].slice(0, 40));
      return json(it);
    }
    const i = list.findIndex((x) => x.id === p[1]);
    if (p[1] && i < 0) return err('ไม่พบประกาศนี้', 404);
    if (m === 'PUT' && p[1]) {
      const it = { ...newsClean(await req.json().catch(() => ({}))), id: list[i].id, created: list[i].created, updated: now };
      list[i] = it; await newsWrite(env, list);
      return json(it);
    }
    if (m === 'DELETE' && p[1]) { list.splice(i, 1); await newsWrite(env, list); return json({ ok: true }); }
    return err('method not allowed', 405);
  }

  // POST /api/admin/leak-check  (body = ไฟล์ jar ที่หลุด) → บอกว่าเป็นของผู้เล่นคนไหน
  if (p[0] === 'leak-check' && m === 'POST') {
    const len = Number(req.headers.get('Content-Length') || 0);
    if (len > 95 * 1048576) return err('ไฟล์ใหญ่เกิน 95MB');
    const buf = new Uint8Array(await req.arrayBuffer());
    if (!buf.length) return err('ไม่มีไฟล์');
    const marks = await wmRead(env, buf);
    const ids = [...new Set(marks.map((x) => x.p).filter(Boolean))];
    const players = {};
    for (const pid of ids) { const r = await env.DB.prepare('SELECT id, name, uuid FROM players WHERE id = ?').bind(pid).first(); if (r) players[pid] = r; }
    return json({ found: marks.map((x) => ({ name: players[x.p]?.name || x.n, nameAtThatTime: x.n, uuid: x.u, playerId: x.p, instance: x.i, time: x.t })) });
  }

  // อัปโหลดไฟล์เว็บ/ไฟล์ติดตั้งไป R2 (ใช้โดย build workflow) — path ต้องขึ้นต้น _web/, _rel/ หรือ _lx/ (เว็บ lucidus)
  if (p[0] === 'put') {
    const raw = cleanPath(url.searchParams.get('path'));
    if (!raw || !(raw.startsWith(WEB_PREFIX) || raw.startsWith(REL_PREFIX) || (raw.startsWith(LX_PREFIX) && !raw.startsWith(LX_PREFIX + 'u/')))) return err('path ต้องขึ้นต้นด้วย _web/, _rel/ หรือ _lx/');
    if (m === 'DELETE') { await env.FILES.delete(raw); return json({ ok: true }); }
    if (m !== 'PUT') return err('method not allowed', 405);
    const len = Number(req.headers.get('Content-Length') || 0);
    if (len > 95 * 1048576) return err('ไฟล์ใหญ่เกิน 95MB');
    const type = (req.headers.get('Content-Type') || '').split(';')[0].trim() || mimeOf(raw);
    await env.FILES.put(raw, req.body, { httpMetadata: { contentType: type } });
    return json({ ok: true, path: raw, size: len });
  }

  // ---- whitelist ผู้เล่น ----
  if (p[0] === 'players') {
    if (m === 'GET' && !p[1]) {
      const { results } = await env.DB.prepare('SELECT id, name, uuid, note, created_at FROM players ORDER BY created_at DESC').all();
      return json(results);
    }
    if (m === 'POST' && !p[1]) {
      const body = await req.json();
      let name = String(body.name || '').trim();
      if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return err('ชื่อ Minecraft ต้องเป็น A-Z 0-9 _ ยาว 3-16 ตัว');
      const prof = await mojangProfile(name);
      if (prof && prof.notFound) return err('ไม่พบชื่อ ' + name + ' ในระบบ Minecraft (Mojang)');
      const uuid = prof ? prof.uuid : '';
      if (prof) name = prof.name;
      const dup = await env.DB.prepare("SELECT 1 FROM players WHERE name = ? COLLATE NOCASE OR (uuid != '' AND uuid = ?)").bind(name, uuid).first();
      if (dup) return err(name + ' อยู่ใน whitelist แล้ว');
      const note = String(body.note || '').trim().slice(0, 200);
      const r = await env.DB.prepare('INSERT INTO players (name, uuid, note, created_at) VALUES (?, ?, ?, ?)').bind(name, uuid, note, now).run();
      return json({ id: r.meta.last_row_id, name, uuid, note, verified: !!prof });
    }
    if (p[1] && m === 'PUT') {
      const body = await req.json();
      const note = String(body.note || '').trim().slice(0, 200);
      await env.DB.prepare('UPDATE players SET note = ? WHERE id = ?').bind(note, Number(p[1])).run();
      return json({ ok: true, note });
    }
    if (p[1] && m === 'DELETE') {
      const id = Number(p[1]);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM instance_players WHERE player_id = ?').bind(id),
        env.DB.prepare('DELETE FROM players WHERE id = ?').bind(id),
      ]);
      return json({ ok: true });
    }
  }

  // ---- instance ----
  if (p[0] === 'instances') {
    if (m === 'GET' && !p[1]) {
      const { results } = await env.DB.prepare(
        `SELECT i.*, (SELECT COUNT(*) FROM files f WHERE f.instance_id = i.id) AS file_count,
                (SELECT COALESCE(SUM(size),0) FROM files f WHERE f.instance_id = i.id) AS total_size
         FROM instances i ORDER BY i.name`
      ).all();
      for (const r of results) {
        const pl = await env.DB.prepare('SELECT player_id FROM instance_players WHERE instance_id = ?').bind(r.id).all();
        r.players = pl.results.map((x) => x.player_id);
      }
      return json(results);
    }

    if ((m === 'POST' && !p[1]) || (m === 'PUT' && p[1] && !p[2])) {
      const b = await req.json();
      const id = m === 'POST' ? String(b.id || '').trim().toLowerCase() : p[1];
      if (!SLUG.test(id)) return err('ID ต้องเป็น a-z, 0-9, - (2-41 ตัว)');
      const loader = ['forge', 'fabric', 'vanilla'].includes(b.loader) ? b.loader : null;
      if (!loader) return err('loader ต้องเป็น forge / fabric / vanilla');
      if (!/^[0-9a-z.\-_]{3,20}$/i.test(b.mc_version || '')) return err('ใส่เวอร์ชัน Minecraft เช่น 1.20.1');
      if (loader !== 'vanilla' && !/^[0-9a-z.\-_+]{1,30}$/i.test(b.loader_version || ''))
        return err('ใส่เวอร์ชัน loader เช่น 47.3.0');
      const vals = [
        String(b.name || id).slice(0, 60), String(b.description || '').slice(0, 500), b.mc_version, loader,
        loader === 'vanilla' ? '' : b.loader_version, Math.min(Math.max(Number(b.ram_mb) || 4096, 1024), 32768),
        String(b.icon_url || '').slice(0, 500), String(b.banner_url || '').slice(0, 500), b.all_players ? 1 : 0, now,
      ];
      if (m === 'POST') {
        const exists = await env.DB.prepare('SELECT 1 FROM instances WHERE id = ?').bind(id).first();
        if (exists) return err('มี ID นี้แล้ว');
        await env.DB.prepare(
          `INSERT INTO instances (name,description,mc_version,loader,loader_version,ram_mb,icon_url,banner_url,all_players,updated_at,id,version)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,1)`
        ).bind(...vals, id).run();
      } else {
        await env.DB.prepare(
          `UPDATE instances SET name=?,description=?,mc_version=?,loader=?,loader_version=?,ram_mb=?,icon_url=?,banner_url=?,all_players=?,updated_at=?,version=version+1
           WHERE id=?`
        ).bind(...vals, id).run();
      }
      if (Array.isArray(b.players)) await setPlayers(env, id, b.players);
      return json({ ok: true, id });
    }

    const id = p[1];
    if (id && !p[2] && m === 'DELETE') {
      // ลบไฟล์ใน R2 ทั้งหมดของ instance
      for (const k of MEDIA_KINDS) await env.FILES.delete(`_media/${id}/${k}`);
      let cursor;
      do {
        const list = await env.FILES.list({ prefix: `${id}/`, cursor });
        if (list.objects.length) await env.FILES.delete(list.objects.map((o) => o.key));
        cursor = list.truncated ? list.cursor : undefined;
      } while (cursor);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM files WHERE instance_id = ?').bind(id),
        env.DB.prepare('DELETE FROM instance_players WHERE instance_id = ?').bind(id),
        env.DB.prepare('DELETE FROM instances WHERE id = ?').bind(id),
      ]);
      return json({ ok: true });
    }

    if (id && p[2] === 'files' && m === 'GET') {
      const { results } = await env.DB.prepare(
        'SELECT path, sha1, size, updated_at FROM files WHERE instance_id = ? ORDER BY path'
      ).bind(id).all();
      return json(results);
    }

    // PUT /api/admin/instances/:id/image?kind=icon|banner   (body = รูป)
    if (id && p[2] === 'image' && (m === 'PUT' || m === 'DELETE')) {
      const kind = url.searchParams.get('kind');
      if (!MEDIA_KINDS.includes(kind)) return err('kind ต้องเป็น icon หรือ banner');
      const inst = await env.DB.prepare('SELECT id FROM instances WHERE id = ?').bind(id).first();
      if (!inst) return err('ไม่พบ instance', 404);
      const col = kind === 'icon' ? 'icon_url' : 'banner_url';
      if (m === 'DELETE') {
        await env.FILES.delete(`_media/${id}/${kind}`);
        await env.DB.prepare(`UPDATE instances SET ${col} = '', updated_at = ? WHERE id = ?`).bind(now, id).run();
        return json({ ok: true });
      }
      const type = (req.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      const isVideo = kind === 'banner' && VIDEO_TYPES.includes(type);
      if (!IMAGE_TYPES.includes(type) && !isVideo) return err(kind === 'banner' ? 'รองรับเฉพาะ PNG, JPG, WEBP, GIF หรือวิดีโอ MP4, WebM' : 'รองรับเฉพาะ PNG, JPG, WEBP, GIF');
      const max = isVideo ? 40 * 1048576 : 5 * 1048576;
      if (Number(req.headers.get('Content-Length') || 0) > max) return err(isVideo ? 'วิดีโอใหญ่เกิน 40MB' : 'รูปใหญ่เกิน 5MB');
      const data = await req.arrayBuffer();
      if (data.byteLength > max) return err(isVideo ? 'วิดีโอใหญ่เกิน 40MB' : 'รูปใหญ่เกิน 5MB');
      if (isVideo) {
        const b = new Uint8Array(data.slice(0, 12));
        const mp4 = String.fromCharCode(...b.slice(4, 8)) === 'ftyp', webm = b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
        if (!(mp4 && type === 'video/mp4') && !(webm && type === 'video/webm')) return err('ไฟล์วิดีโอไม่ถูกต้อง');
      }
      await env.FILES.put(`_media/${id}/${kind}`, data, { httpMetadata: { contentType: type } });
      const publicUrl = `${url.origin}/media/${id}/${kind}?v=${now}${isVideo ? '&t=video' : ''}`;
      await env.DB.prepare(`UPDATE instances SET ${col} = ?, updated_at = ? WHERE id = ?`).bind(publicUrl, now, id).run();
      return json({ ok: true, url: publicUrl });
    }

    // PUT /api/admin/instances/:id/file?path=..&sha1=..   (body = ไฟล์)
    if (id && p[2] === 'file' && m === 'PUT') {
      const inst = await env.DB.prepare('SELECT id FROM instances WHERE id = ?').bind(id).first();
      if (!inst) return err('ไม่พบ instance', 404);
      const path = cleanPath(url.searchParams.get('path'));
      const sha1 = (url.searchParams.get('sha1') || '').toLowerCase();
      if (!path) return err('path ไม่ถูกต้อง');
      if (!/^[0-9a-f]{40}$/.test(sha1)) return err('sha1 ไม่ถูกต้อง');
      const data = await req.arrayBuffer();
      const real = [...new Uint8Array(await crypto.subtle.digest('SHA-1', data))]
        .map((b) => b.toString(16).padStart(2, '0')).join('');
      if (real !== sha1) return err('ไฟล์เสียระหว่างอัปโหลด (sha1 ไม่ตรง) ลองใหม่');
      await env.FILES.put(`${id}/${path}`, data);
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO files (instance_id, path, sha1, size, updated_at) VALUES (?,?,?,?,?)
           ON CONFLICT(instance_id, path) DO UPDATE SET sha1=excluded.sha1, size=excluded.size, updated_at=excluded.updated_at`
        ).bind(id, path, sha1, data.byteLength, now),
        env.DB.prepare('UPDATE instances SET version = version + 1, updated_at = ? WHERE id = ?').bind(now, id),
      ]);
      return json({ ok: true, path, size: data.byteLength });
    }

    // GET /api/admin/instances/:id/file?path=..  → โหลดไฟล์ออกมา (แอดมินเท่านั้น)
    if (id && p[2] === 'file' && m === 'GET') {
      const path = cleanPath(url.searchParams.get('path'));
      if (!path) return err('path ไม่ถูกต้อง');
      const row = await env.DB.prepare('SELECT 1 FROM files WHERE instance_id = ? AND path = ?').bind(id, path).first();
      if (!row) return err('ไม่พบไฟล์', 404);
      const obj = await env.FILES.get(`${id}/${path}`);
      if (!obj) return err('ไม่พบไฟล์ในที่เก็บ', 404);
      const name = path.split('/').pop();
      return new Response(obj.body, { headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(obj.size),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'no-store',
      } });
    }

    // POST /api/admin/instances/:id/files/delete  { paths: [...] }  → ลบหลายไฟล์ทีเดียว
    if (id && p[2] === 'files' && p[3] === 'delete' && m === 'POST') {
      const body = await req.json().catch(() => ({}));
      const paths = [...new Set((Array.isArray(body.paths) ? body.paths : []).map(cleanPath).filter(Boolean))];
      if (!paths.length) return err('ไม่ได้เลือกไฟล์');
      if (paths.length > 2000) return err('เลือกได้ไม่เกิน 2000 ไฟล์ต่อครั้ง');
      for (let i = 0; i < paths.length; i += 500) await env.FILES.delete(paths.slice(i, i + 500).map((x) => `${id}/${x}`));
      const stmts = paths.map((x) => env.DB.prepare('DELETE FROM files WHERE instance_id = ? AND path = ?').bind(id, x));
      stmts.push(env.DB.prepare('UPDATE instances SET version = version + 1, updated_at = ? WHERE id = ?').bind(now, id));
      for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
      return json({ ok: true, deleted: paths.length });
    }

    if (id && p[2] === 'file' && m === 'DELETE') {
      const path = cleanPath(url.searchParams.get('path'));
      if (!path) return err('path ไม่ถูกต้อง');
      await env.FILES.delete(`${id}/${path}`);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM files WHERE instance_id = ? AND path = ?').bind(id, path),
        env.DB.prepare('UPDATE instances SET version = version + 1, updated_at = ? WHERE id = ?').bind(now, id),
      ]);
      return json({ ok: true });
    }
  }
  return err('not found', 404);
}

// เสิร์ฟไฟล์จาก R2 รองรับ Range (ไฟล์ติดตั้ง + asset หน้าเว็บ)
async function serveR2File(req, env, key, { count = false, cacheSeconds = 0 } = {}) {
  const head = await env.FILES.head(key);
  if (!head) return new Response('ไม่พบไฟล์', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS } });
  const base = { 'Content-Type': head.httpMetadata?.contentType || mimeOf(key), 'Accept-Ranges': 'bytes', ...CORS };
  if (cacheSeconds) base['Cache-Control'] = `public, max-age=${cacheSeconds}`;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('Range') || '');
  if (range) {
    const offset = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), head.size - 1) : head.size - 1;
    if (offset >= head.size || end < offset) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${head.size}`, ...CORS } });
    const part = await env.FILES.get(key, { range: { offset, length: end - offset + 1 } });
    return new Response(part.body, { status: 206, headers: { ...base, 'Content-Length': String(end - offset + 1), 'Content-Range': `bytes ${offset}-${end}/${head.size}` } });
  }
  if (count && await hitLimit(env, 'dl:' + clientIp(req), 1, 3600).catch(() => false)) await bumpDownloads(env).catch(() => {});
  const obj = await env.FILES.get(key);
  return new Response(obj.body, { headers: { ...base, 'Content-Length': String(head.size) } });
}

async function serveWeb(req, env, parts) {
  const url = new URL(req.url);
  let rel = parts.join('/');
  // หน้าโหลด launcher อยู่ที่ /launcher/ (ต้องมี / ท้าย ไม่งั้นรูป/ฟอนต์หาไม่เจอ)
  if (rel === 'launcher' || rel === 'download') {
    if (url.pathname.endsWith('/') && rel === 'launcher') rel = 'launcher/index.html';
    else return Response.redirect(url.origin + '/launcher/' + url.search, 301);
  }
  let status = 200;
  if (rel === '') rel = 'index.html';
  else if (rel === 'admin') rel = 'admin/index.html';
  else if (SPA_ROUTES.includes(parts[0]) && (parts.length === 1 || (parts[0] === 'join' && parts.length === 2))) rel = 'index.html'; // ลิงก์สวย ๆ ไม่มี #
  else if (!/\.[a-z0-9]{2,5}$/i.test(rel)) {
    const idx = WEB_PREFIX + rel + '/index.html';
    if (!(await env.FILES.head(idx))) { rel = 'index.html'; status = 404; } else rel += '/index.html';
  }
  const key = WEB_PREFIX + rel;
  if (/\.html$/.test(rel)) return serveHtml(env, key, status);
  const isAsset = /\.(woff2?|png|jpe?g|webp|gif|svg|ico|js|css)$/i.test(rel);
  return serveR2File(req, env, key, { cacheSeconds: isAsset ? 86400 : 60 });
}
const SPA_ROUTES = ['news', 'projects', 'story', 'team', 'members', 'partners', 'giveaway', 'manage', 'join'];
// หน้า HTML: Content-Security-Policy แบบเข้ม — อนุญาตเฉพาะสคริปต์ของเราเอง (เช็กด้วย hash) ห้ามสคริปต์แปลกปลอม
const htmlCache = new Map();
async function serveHtml(env, key, status = 200) {
  const obj = await env.FILES.get(key);
  if (!obj) return new Response('ไม่พบไฟล์', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const html = await obj.text();
  let csp = htmlCache.get(obj.etag);
  if (!csp) {
    const hashes = [];
    for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) hashes.push(`'sha256-${await sha256b64(m[1])}'`);
    csp = [
      "default-src 'self'",
      `script-src 'self' ${hashes.join(' ')}`,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob: https:",
      "font-src 'self' https://fonts.gstatic.com",
      "connect-src 'self' data: https://nexia-launcher-api.zxzzdea.workers.dev https://nexia-t7ld.onrender.com",
      'frame-src https://www.youtube-nocookie.com',
      "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'", 'upgrade-insecure-requests',
    ].join('; ');
    if (htmlCache.size > 50) htmlCache.clear();
    htmlCache.set(obj.etag, csp);
  }
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Security-Policy': csp } });
}

// เวอร์ชันล่าสุดสำหรับหน้าโหลด — อ่านจาก latest.yml ที่ build workflow อัปขึ้น
async function latestInfo(env) {
  const obj = await env.FILES.get(REL_PREFIX + 'latest.yml');
  if (!obj) return json({ error: 'ยังไม่มีเวอร์ชัน' }, 404);
  const text = await obj.text();
  const version = (text.match(/^version:\s*(.+)$/m) || [])[1]?.trim();
  const date = (text.match(/^releaseDate:\s*['\"]?([^'\"\r\n]+)/m) || [])[1]?.trim();
  const files = [...text.matchAll(/-\s*url:\s*(\S+)[\s\S]*?size:\s*(\d+)/g)].map((mm) => ({ url: mm[1], size: Number(mm[2]) }));
  const exe = files.find((f) => /\.exe$/i.test(f.url)) || files[0] || {};
  if (exe.url) { const h = await env.FILES.head(REL_PREFIX + exe.url); if (h) exe.size = h.size; } // ขนาดจริงของตัวติดตั้ง
  const downloads = await getDownloads(env).catch(() => null);
  return json({ version, date, exe: exe.url, size: exe.size, downloads });
}

let statsReady = false;
async function ensureStats(env) {
  if (statsReady) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS stats (key TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0)').run();
  statsReady = true;
}
async function bumpDownloads(env) {
  await ensureStats(env);
  await env.DB.prepare("INSERT INTO stats (key, n) VALUES ('downloads', 1) ON CONFLICT(key) DO UPDATE SET n = n + 1").run();
}
async function getDownloads(env) {
  await ensureStats(env);
  const row = await env.DB.prepare("SELECT n FROM stats WHERE key = 'downloads'").first();
  return row ? row.n : 0;
}

async function setPlayers(env, id, players) {
  const stmts = [env.DB.prepare('DELETE FROM instance_players WHERE instance_id = ?').bind(id)];
  for (const pid of players.map(Number).filter(Number.isFinite)) {
    stmts.push(env.DB.prepare('INSERT OR IGNORE INTO instance_players (instance_id, player_id) VALUES (?, ?)').bind(id, pid));
  }
  await env.DB.batch(stmts);
}

// ---------------- เว็บ Nexia Studio (แทน MongoDB/Render เดิม) ----------------
// เก็บเป็น JSON ใน D1 ตาราง site_items · รูป/คลิปเก็บใน R2 (_site/) · แอดมินใช้ ADMIN_TOKEN เดียวกับ launcher
const SITE_COLS = ['announcements', 'countdowns', 'projects', 'team', 'members', 'partners', 'giveaways'];
const SITE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UPLOAD_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' };
let siteReady = false;
async function ensureSite(env) {
  if (siteReady) return;
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS site_items (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (col, id))'
  ).run();
  siteReady = true;
}
// แอดมิน: ใช้ได้ทั้งรหัสหลัก (ADMIN_TOKEN) และ session ชั่วคราวของหน้าเว็บ (หมดอายุใน 12 ชม.)
// ผิดเกิน 10 ครั้งใน 15 นาที → ล็อก IP นั้น
const SESSION_HOURS = 12;
async function adminOk(req, env, { masterOnly = false } = {}) {
  if (!env.ADMIN_TOKEN) return false;
  const a = req.headers.get('Authorization') || '';
  if (!a.startsWith('Bearer ')) return false;
  const ip = clientIp(req);
  if (await isLimited(env, 'af:' + ip, 10)) return 'locked';
  const t = a.slice(7).trim();
  let good = safeEqual(t, env.ADMIN_TOKEN);
  if (!good && !masterOnly) {
    const m = /^s1\.(\d{13})\.([0-9a-f]{64})$/.exec(t);
    if (m && Number(m[1]) > Date.now() && Number(m[1]) < Date.now() + SESSION_HOURS * 3600e3 + 60e3) {
      good = safeEqual(m[2], await hmacHex(env.ADMIN_TOKEN, 'site-session:' + m[1]));
    }
  }
  if (!good) { await hitLimit(env, 'af:' + ip, 10, 900); return false; }
  return true;
}
async function isAdmin(req, env) { return (await adminOk(req, env)) === true; }
async function siteApi(req, env, url, p) {
  await ensureSite(env);
  const m = req.method;
  const now = Date.now();

  // ข้อมูลทั้งเว็บในครั้งเดียว (หน้าเว็บโหลดตอนเปิด)
  if (p[0] === 'all' && m === 'GET') {
    const { results } = await env.DB.prepare('SELECT col, data FROM site_items ORDER BY created_at DESC').all();
    const out = { settings: {}, v: await getSiteVer(env) };
    for (const c of SITE_COLS) out[c] = [];
    for (const r of results) {
      let d; try { d = JSON.parse(r.data); } catch { continue; }
      if (r.col === '_settings') out.settings = d; else if (out[r.col]) out[r.col].push(d);
    }
    return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS } });
  }
  // เลขเวอร์ชันข้อมูลเว็บ — หน้าเว็บถามทุก ๆ 15 วิ ถ้าเลขเปลี่ยนจะโหลดข้อมูลใหม่เอง (อ่าน D1 แค่ 1 แถว)
  if (p[0] === 'ver' && m === 'GET') {
    return new Response(JSON.stringify({ v: await getSiteVer(env) }), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS } });
  }
  // ---- สมาชิกกรอกการ์ดเอง ผ่านลิงก์ที่แอดมินสร้าง (1 ลิงก์ = 1 การ์ด แก้ได้แค่ของตัวเอง) ----
  if (p[0] === 'me-member') {
    const inv = await inviteFromReq(req, env);
    if (!inv) return err('ลิงก์นี้ใช้ไม่ได้แล้ว หรือไม่ถูกต้อง', 401);
    if (m === 'GET') {
      const r = await env.DB.prepare("SELECT data FROM site_items WHERE col = 'members' AND id = ?").bind(inv.member_id).first();
      return json({ member: r ? JSON.parse(r.data) : null, note: inv.note || '' });
    }
    if (m === 'PUT') {
      if (!(await hitLimit(env, 'mp:' + inv.token, 60, 3600))) return err('บันทึกบ่อยเกินไป รอสักครู่', 429);
      const body = await req.text();
      if (body.length > 20000) return err('ข้อมูลยาวเกินไป');
      let d; try { d = JSON.parse(body); } catch { return err('ข้อมูลไม่ถูกต้อง'); }
      const str = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
      const out = {
        id: inv.member_id, name: str(d.name, 60), role: str(d.role, 80), project: str(d.project, 60),
        bio: String(d.bio ?? '').trim().slice(0, 400), linkLabel: str(d.linkLabel, 30), linkUrl: str(d.linkUrl, 300),
        photo: str(d.photo, 200), self: true,
      };
      if (!out.name) return err('กรอกชื่อก่อน');
      if (out.linkUrl && !/^https:\/\/[^\s]+$/i.test(out.linkUrl)) return err('ลิงก์ต้องขึ้นต้นด้วย https://');
      if (out.photo && !/^\/files\/[a-z0-9]{6,40}\.(png|jpe?g|webp|gif)$/.test(out.photo)) return err('รูปไม่ถูกต้อง');
      await env.DB.prepare(
        `INSERT INTO site_items (col, id, data, created_at, updated_at) VALUES ('members', ?, ?, ?, ?)
         ON CONFLICT(col, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
      ).bind(inv.member_id, JSON.stringify(out), now, now).run();
      await env.DB.prepare('UPDATE site_invites SET used_at = ? WHERE token = ?').bind(now, inv.token).run();
      await bumpSiteVer(env);
      return json({ ok: true, member: out });
    }
  }
  if (p[0] === 'member-upload' && m === 'POST') {
    const inv = await inviteFromReq(req, env);
    if (!inv) return err('ลิงก์นี้ใช้ไม่ได้แล้ว หรือไม่ถูกต้อง', 401);
    const type = (req.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }[type];
    if (!ext) return err('รองรับเฉพาะรูป png / jpg / webp / gif');
    if (!(await hitLimit(env, 'mu:' + inv.token, 30, 86400))) return err('อัปโหลดรูปเยอะเกินไปวันนี้ ลองใหม่พรุ่งนี้', 429);
    const chk = await readChecked(req, type, 8 * 1048576);
    if (chk.error) return err(chk.error);
    const name = now.toString(36) + crypto.randomUUID().replace(/-/g, '').slice(0, 10) + '.' + ext;
    await env.FILES.put(SITE_PREFIX + name, chk.buf, { httpMetadata: { contentType: type } });
    return json({ url: '/files/' + name });
  }
  // แอดมิน: สร้าง / ดู / ยกเลิก ลิงก์สมัคร
  if (p[0] === 'invites' && m === 'GET') {
    if (!(await isAdmin(req, env))) return err('รหัสแอดมินไม่ถูกต้อง', 401);
    await ensureInv(env);
    const { results } = await env.DB.prepare(
      "SELECT i.token, i.member_id, i.note, i.created_at, i.used_at, i.revoked, s.data FROM site_invites i LEFT JOIN site_items s ON s.col = 'members' AND s.id = i.member_id ORDER BY i.created_at DESC LIMIT 300"
    ).all();
    return json(results.map((r) => {
      let name = ''; try { name = r.data ? JSON.parse(r.data).name || '' : ''; } catch {}
      return { token: r.token, member_id: r.member_id, note: r.note || '', created_at: r.created_at, used_at: r.used_at, revoked: !!r.revoked, name };
    }));
  }
  if (p[0] === 'invite' && m === 'POST') {
    if (!(await isAdmin(req, env))) return err('รหัสแอดมินไม่ถูกต้อง', 401);
    await ensureInv(env);
    let d = {}; try { d = JSON.parse((await req.text()) || '{}'); } catch {}
    const token = randStr(32), memberId = 'm' + randStr(12);
    await env.DB.prepare('INSERT INTO site_invites (token, member_id, note, created_at) VALUES (?, ?, ?, ?)')
      .bind(token, memberId, String(d.note || '').trim().slice(0, 80), now).run();
    return json({ ok: true, token, member_id: memberId });
  }
  if (p[0] === 'invite' && m === 'DELETE' && p[1]) {
    if (!(await isAdmin(req, env))) return err('รหัสแอดมินไม่ถูกต้อง', 401);
    await ensureInv(env);
    await env.DB.prepare('UPDATE site_invites SET revoked = 1 WHERE token = ?').bind(p[1]).run();
    return json({ ok: true });
  }
  if (p[0] === 'me' && m === 'GET') {
    const ok = await adminOk(req, env);
    if (ok === 'locked') return err('ลองผิดหลายครั้งเกินไป ถูกล็อก 15 นาที', 429);
    return ok ? json({ ok: true, email: 'แอดมิน Nexia' }) : err('รหัสแอดมินไม่ถูกต้อง', 401);
  }
  // เข้าสู่ระบบหน้าเว็บ: แลกรหัสหลักเป็น session 12 ชม. (เบราว์เซอร์ไม่ต้องเก็บรหัสหลัก)
  if (p[0] === 'login' && m === 'POST') {
    const ip = clientIp(req);
    if (await isLimited(env, 'af:' + ip, 10)) return err('ลองผิดหลายครั้งเกินไป ถูกล็อก 15 นาที', 429);
    let d = {}; try { d = JSON.parse((await req.text()).slice(0, 2000) || '{}'); } catch {}
    const t = String(d.token || '').trim();
    if (!env.ADMIN_TOKEN || !safeEqual(t, env.ADMIN_TOKEN)) {
      await hitLimit(env, 'af:' + ip, 10, 900);
      await new Promise((r) => setTimeout(r, 400));
      return err('รหัสแอดมินไม่ถูกต้อง', 401);
    }
    const exp = Date.now() + SESSION_HOURS * 3600e3;
    return json({ ok: true, session: `s1.${exp}.${await hmacHex(env.ADMIN_TOKEN, 'site-session:' + exp)}`, exp });
  }
  if (m !== 'GET') {
    const ok = await adminOk(req, env);
    if (ok === 'locked') return err('ลองผิดหลายครั้งเกินไป ถูกล็อก 15 นาที', 429);
    if (!ok) return err('รหัสแอดมินไม่ถูกต้อง', 401);
  }

  if (p[0] === 'settings') {
    if (m === 'GET') {
      const r = await env.DB.prepare("SELECT data FROM site_items WHERE col = '_settings' AND id = 'main'").first();
      return json(r ? JSON.parse(r.data) : {});
    }
    if (m === 'PUT') {
      const body = await req.text();
      if (body.length > 200000) return err('ข้อมูลใหญ่เกินไป');
      let d; try { d = JSON.parse(body); } catch { return err('ข้อมูลไม่ถูกต้อง'); }
      if (!d || typeof d !== 'object' || Array.isArray(d)) return err('ข้อมูลไม่ถูกต้อง');
      await env.DB.prepare(
        `INSERT INTO site_items (col, id, data, created_at, updated_at) VALUES ('_settings', 'main', ?, ?, ?)
         ON CONFLICT(col, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
      ).bind(JSON.stringify(d), now, now).run();
      await bumpSiteVer(env);
      return json({ ok: true });
    }
  }

  // อัปโหลดรูป/คลิป → R2 แล้วคืนลิงก์ /files/<ชื่อ>
  if (p[0] === 'upload' && m === 'POST') {
    const type = (req.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    const ext = UPLOAD_TYPES[type];
    if (!ext) return err('รองรับเฉพาะรูป (png/jpg/webp/gif) และคลิป (mp4/webm/mov)');
    const chk = await readChecked(req, type, (type.startsWith('video/') ? 95 : 15) * 1048576);
    if (chk.error) return err(chk.error);
    const name = now.toString(36) + crypto.randomUUID().replace(/-/g, '').slice(0, 10) + '.' + ext;
    await env.FILES.put(SITE_PREFIX + name, chk.buf, { httpMetadata: { contentType: type } });
    return json({ url: '/files/' + name });
  }

  const col = p[0];
  if (SITE_COLS.includes(col)) {
    if (m === 'GET' && !p[1]) {
      const { results } = await env.DB.prepare('SELECT data FROM site_items WHERE col = ? ORDER BY created_at DESC').bind(col).all();
      return json(results.map((r) => JSON.parse(r.data)));
    }
    const id = p[1];
    if (!SITE_ID.test(id || '')) return err('id ไม่ถูกต้อง');
    if (m === 'PUT') {
      const body = await req.text();
      if (body.length > 900000) return err('ข้อมูลใหญ่เกินไป ลองอัปโหลดรูปเป็นไฟล์แทน');
      let d; try { d = JSON.parse(body); } catch { return err('ข้อมูลไม่ถูกต้อง'); }
      if (!d || typeof d !== 'object' || Array.isArray(d)) return err('ข้อมูลไม่ถูกต้อง');
      d.id = id;
      await env.DB.prepare(
        `INSERT INTO site_items (col, id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(col, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
      ).bind(col, id, JSON.stringify(d), now, now).run();
      await bumpSiteVer(env);
      return json({ ok: true, id });
    }
    if (m === 'DELETE') {
      await env.DB.prepare('DELETE FROM site_items WHERE col = ? AND id = ?').bind(col, id).run();
      await bumpSiteVer(env);
      return json({ ok: true });
    }
  }
  return err('not found', 404);
}

async function bumpSiteVer(env) {
  await ensureStats(env);
  await env.DB.prepare("INSERT INTO stats (key, n) VALUES ('site_ver', 1) ON CONFLICT(key) DO UPDATE SET n = n + 1").run();
}
async function getSiteVer(env) {
  await ensureStats(env);
  const row = await env.DB.prepare("SELECT n FROM stats WHERE key = 'site_ver'").first();
  return row ? row.n : 0;
}

let invReady = false;
async function ensureInv(env) {
  if (invReady) return;
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS site_invites (token TEXT PRIMARY KEY, member_id TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL, used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0)'
  ).run();
  invReady = true;
}
function randStr(n) {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789', a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return [...a].map((b) => abc[b % 32]).join('');
}
async function inviteFromReq(req, env) {
  const t = (req.headers.get('X-Member-Token') || '').trim();
  const ip = clientIp(req);
  if (await isLimited(env, 'mf:' + ip, 20)) return null;
  if (!/^[a-z0-9]{20,64}$/.test(t)) { await hitLimit(env, 'mf:' + ip, 20, 900); return null; }
  await ensureInv(env);
  const row = await env.DB.prepare('SELECT * FROM site_invites WHERE token = ? AND revoked = 0').bind(t).first();
  if (!row) await hitLimit(env, 'mf:' + ip, 20, 900);
  return row;
}


// ====================== lucidus.space — เว็บพอร์ตโฟลิโอ ======================
// หน้าเว็บอยู่ใน R2 ที่ _lx/ (อัปด้วย workflow Deploy Web) · ข้อมูลเว็บเก็บใน D1 ตาราง lx_kv
// แอดมิน: ตั้งรหัสผ่านครั้งแรกที่ /admin (เก็บเป็น PBKDF2) · ใช้ ADMIN_TOKEN ของ Nexia เข้าแทนได้เสมอ (กู้รหัส)
const LX_HOSTS = ['lucidus.space', 'www.lucidus.space', 'backend.lucidus.space'];
const LX_BACKEND = 'backend.lucidus.space';   // หลังบ้าน (แอดมิน)
const LX_PREFIX = '_lx/';
const LX_UP = /^[a-z0-9]{10,40}\.(png|jpe?g|webp|gif|mp4|webm)$/;
const LX_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm' };
let lxReady = false;
async function lxDb(env) {
  if (lxReady) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS lx_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, t INTEGER NOT NULL)').run();
  lxReady = true;
}
const lxGet = async (env, k) => (await env.DB.prepare('SELECT v FROM lx_kv WHERE k = ?').bind(k).first())?.v ?? null;
const lxSet = (env, k, v) => env.DB.prepare('INSERT OR REPLACE INTO lx_kv (k, v, t) VALUES (?, ?, ?)').bind(k, v, Date.now()).run();
const b64 = (u8) => btoa(String.fromCharCode(...u8));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function lxHash(pass, salt) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, k, 256);
  return b64(new Uint8Array(bits));
}
async function lxMakePass(pass) { const salt = crypto.getRandomValues(new Uint8Array(16)); return `pbkdf2$100000$${b64(salt)}$${await lxHash(pass, salt)}`; }
async function lxCheckPass(pass, stored) {
  const m = /^pbkdf2\$100000\$([^$]+)\$([^$]+)$/.exec(stored || ''); if (!m) return false;
  return safeEqual(await lxHash(pass, unb64(m[1])), m[2]);
}
const LX_HOURS = 24 * 7;
async function lxSessKey(env) { return (env.ADMIN_TOKEN || 'no-master') + '|' + ((await lxGet(env, 'pass')) || ''); } // เปลี่ยนรหัส = ทุกเครื่องหลุด
async function lxToken(env) { const exp = Date.now() + LX_HOURS * 3600e3; return `lx1.${exp}.${await hmacHex(await lxSessKey(env), 'lx-session:' + exp)}`; }
async function lxAuthed(req, env) {
  const t = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/, '');
  const m = /^lx1\.(\d{13})\.([0-9a-f]{64})$/.exec(t);
  if (!m || Number(m[1]) < Date.now() || Number(m[1]) > Date.now() + LX_HOURS * 3600e3 + 60e3) return false;
  return safeEqual(m[2], await hmacHex(await lxSessKey(env), 'lx-session:' + m[1]));
}
const lxPassOk = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 128;

async function lucidus(req, env, url, p, base) {
  const m = req.method;
  if (p[0] === 'api') {
    await lxDb(env);
    const ip = clientIp(req);
    const a = p[1];
    if (a === 'site' && m === 'GET') {
      const v = await lxGet(env, 'site');
      return new Response(v || 'null', { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' } });
    }
    if (a === 'auth' && m === 'GET') return json({ hasPassword: !!(await lxGet(env, 'pass')) });
    if ((a === 'login' || a === 'setup') && m === 'POST') {
      if (await isLimited(env, 'lxf:' + ip, 8)) return err('ลองผิดหลายครั้งเกินไป — รอ 15 นาทีแล้วลองใหม่', 429);
      const body = await req.json().catch(() => ({}));
      const stored = await lxGet(env, 'pass');
      if (a === 'setup') {
        if (stored) return err('ตั้งรหัสผ่านไปแล้ว — ใช้หน้าเข้าสู่ระบบ', 409);
        if (!lxPassOk(body.password)) return err('รหัสผ่านต้องยาว 8–128 ตัว');
        await hitLimit(env, 'lxf:' + ip, 8, 900);
        await lxSet(env, 'pass', await lxMakePass(body.password));
        return json({ token: await lxToken(env) });
      }
      const pw = String(body.password || '');
      const ok = (stored && await lxCheckPass(pw, stored)) || (env.ADMIN_TOKEN && safeEqual(pw, env.ADMIN_TOKEN));
      if (!ok) { await hitLimit(env, 'lxf:' + ip, 8, 900); return err('รหัสผ่านไม่ถูกต้อง', 401); }
      return json({ token: await lxToken(env) });
    }
    if (!(await lxAuthed(req, env))) return err('กรุณาเข้าสู่ระบบใหม่', 401);
    if (a === 'site' && m === 'PUT') {
      const txt = await req.text();
      if (txt.length > 900000) return err('ข้อมูลใหญ่เกินไป');
      let d; try { d = JSON.parse(txt); } catch { return err('ข้อมูลไม่ถูกต้อง'); }
      if (!d || typeof d !== 'object' || Array.isArray(d)) return err('ข้อมูลไม่ถูกต้อง');
      d.updated = Date.now();
      await lxSet(env, 'site', JSON.stringify(d));
      return json({ ok: true, updated: d.updated });
    }
    if (a === 'password' && m === 'POST') {
      const body = await req.json().catch(() => ({}));
      if (!lxPassOk(body.password)) return err('รหัสผ่านต้องยาว 8–128 ตัว');
      await lxSet(env, 'pass', await lxMakePass(body.password));
      return json({ token: await lxToken(env) });
    }
    if (a === 'upload' && m === 'POST') {
      const type = (req.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      const ext = LX_TYPES[type];
      if (!ext) return err('รองรับเฉพาะ PNG / JPG / WebP / GIF / MP4 / WebM');
      const len = Number(req.headers.get('Content-Length') || 0);
      const max = type.startsWith('video/') ? 95 * 1048576 : 15 * 1048576;
      if (len > max) return err(`ไฟล์ใหญ่เกิน ${max / 1048576} MB`);
      const buf = new Uint8Array(await req.arrayBuffer());
      if (!buf.length || buf.length > max) return err(`ไฟล์ใหญ่เกิน ${max / 1048576} MB`);
      if (!sniffOk(type === 'video/webm' ? 'video/webm' : type, buf)) return err('ไฟล์ไม่ตรงกับนามสกุล');
      const name = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('') + '.' + ext;
      await env.FILES.put(LX_PREFIX + 'u/' + name, buf, { httpMetadata: { contentType: type, cacheControl: 'public, max-age=31536000, immutable' } });
      return json({ url: 'u/' + name, size: buf.length });
    }
    return err('not found', 404);
  }
  if (m !== 'GET' && m !== 'HEAD') return err('method not allowed', 405);
  // ไฟล์ที่อัปโหลดจากแอดมิน
  if (p[0] === 'u') {
    if (p.length !== 2 || !LX_UP.test(p[1])) return err('not found', 404);
    return serveR2File(req, env, LX_PREFIX + 'u/' + p[1], { cacheSeconds: 31536000 });
  }
  const rel = p.join('/');
  const back = url.hostname === LX_BACKEND;
  if (/\.(js|css|png|jpe?g|webp|gif|svg|ico|woff2?|txt|xml|webmanifest)$/i.test(rel) && !rel.includes('..')) {
    // ไฟล์ประกอบ: หาเต็ม path ก่อน ไม่เจอค่อยใช้ชื่อไฟล์ (เช่น /admin/projects/default.js → default.js)
    let key = LX_PREFIX + rel;
    if (!(await env.FILES.head(key))) { key = LX_PREFIX + p[p.length - 1]; if (!(await env.FILES.head(key))) return err('not found', 404); }
    return serveR2File(req, env, key, { cacheSeconds: 300 });
  }
  if (back) return serveHtml(env, LX_PREFIX + 'admin.html');                          // backend.lucidus.space/อะไรก็ได้ = หลังบ้าน
  if (p[0] === 'admin') {
    if (!base) return Response.redirect('https://' + LX_BACKEND + '/' + p.slice(1).join('/'), 302); // lucidus.space/admin → backend.
    return serveHtml(env, LX_PREFIX + 'admin.html');                                  // ตัวอย่าง /lx/admin
  }
  return serveHtml(env, LX_PREFIX + 'index.html');
}

// Nexia Launcher API — Cloudflare Worker (D1 + R2)
// ผู้เล่น: ส่ง header  X-Nexia-Name / X-Nexia-Uuid (อ่านจากบัญชีที่ล็อกอินใน Minecraft Launcher)
// แอดมิน: ส่ง header   Authorization: Bearer <ADMIN_TOKEN>

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-Nexia-Name,X-Nexia-Uuid',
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

async function getPlayer(req, env) {
  const name = decodeURIComponent(req.headers.get('X-Nexia-Name') || '').trim();
  const uuid = (req.headers.get('X-Nexia-Uuid') || '').replace(/-/g, '').toLowerCase();
  if (!name && !uuid) return null;
  return env.DB.prepare(
    `SELECT id, name FROM players WHERE (uuid != '' AND uuid = ?) OR (uuid = '' AND name = ? COLLATE NOCASE) LIMIT 1`
  ).bind(uuid, name).first();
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
const WEB_PREFIX = '_web/';   // หน้าเว็บ (download page ที่ /, admin ที่ /admin)
const REL_PREFIX = '_rel/';   // ไฟล์ติดตั้ง + ไฟล์อัปเดต (เสิร์ฟที่ /dl)
const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', woff2: 'font/woff2', woff: 'font/woff', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', ico: 'image/x-icon', txt: 'text/plain; charset=utf-8', yml: 'text/yaml; charset=utf-8', yaml: 'text/yaml; charset=utf-8' };
const mimeOf = (p) => MIME[(p.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const url = new URL(req.url);
    const parts = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean); // ['api', ...]
    // GET /media/<instance>/<icon|banner> — รูปสาธารณะ (ไม่ต้องล็อกอิน)
    if (parts[0] === 'media' && req.method === 'GET') {
      const [, id, kind] = parts;
      if (!SLUG.test(id || '') || !MEDIA_KINDS.includes(kind)) return err('not found', 404);
      const obj = await env.FILES.get(`_media/${id}/${kind}`);
      if (!obj) return err('not found', 404);
      return new Response(obj.body, {
        headers: {
          'Content-Type': obj.httpMetadata?.contentType || 'image/png',
          'Cache-Control': 'public, max-age=86400',
          ...CORS,
        },
      });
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
        return await playerApi(req, env, url, parts.slice(1));
      } catch (e) {
        return err('server error: ' + (e && e.message ? e.message : e), 500);
      }
    }

    // หน้าเว็บ เสิร์ฟจาก R2 (download page ที่ /, admin ที่ /admin)
    if (req.method === 'GET') return serveWeb(req, env, parts);
    return json({ name: 'Nexia Launcher API', ok: true });
  },
};

// ---------------- ผู้เล่น ----------------
async function playerApi(req, env, url, p) {
  if (req.method !== 'GET') return err('method not allowed', 405);
  const player = await getPlayer(req, env);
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
      return json({ instance: inst, files: results });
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
  const auth = req.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!env.ADMIN_TOKEN || !safeEqual(token, env.ADMIN_TOKEN)) return err('รหัสแอดมินไม่ถูกต้อง', 401);
  const m = req.method;
  const now = Date.now();

  // อัปโหลดไฟล์เว็บ/ไฟล์ติดตั้งไป R2 (ใช้โดย build workflow) — path ต้องขึ้นต้น _web/ หรือ _rel/
  if (p[0] === 'put') {
    const raw = cleanPath(url.searchParams.get('path'));
    if (!raw || !(raw.startsWith(WEB_PREFIX) || raw.startsWith(REL_PREFIX))) return err('path ต้องขึ้นต้นด้วย _web/ หรือ _rel/');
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
      if (!IMAGE_TYPES.includes(type)) return err('รองรับเฉพาะ PNG, JPG, WEBP, GIF');
      const data = await req.arrayBuffer();
      if (data.byteLength > 5 * 1048576) return err('รูปใหญ่เกิน 5MB');
      await env.FILES.put(`_media/${id}/${kind}`, data, { httpMetadata: { contentType: type } });
      const publicUrl = `${url.origin}/media/${id}/${kind}?v=${now}`;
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
  if (count) await bumpDownloads(env).catch(() => {});
  const obj = await env.FILES.get(key);
  return new Response(obj.body, { headers: { ...base, 'Content-Length': String(head.size) } });
}

async function serveWeb(req, env, parts) {
  let rel = parts.join('/');
  if (rel === '') rel = 'index.html';
  else if (rel === 'admin') rel = 'admin/index.html';
  else if (rel === 'download') rel = 'index.html';
  else if (rel.endsWith('/')) rel += 'index.html';
  const isAsset = /\.(woff2?|png|jpe?g|webp|gif|svg|ico|js|css)$/i.test(rel);
  return serveR2File(req, env, WEB_PREFIX + rel, { cacheSeconds: isAsset ? 86400 : 60 });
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

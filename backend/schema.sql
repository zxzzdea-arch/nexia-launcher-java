-- Nexia Launcher database (Cloudflare D1)
CREATE TABLE IF NOT EXISTS players (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,   -- ชื่อ Minecraft (บัญชี Microsoft)
  uuid TEXT DEFAULT '',                       -- UUID จาก Mojang (ไม่มีขีด)
  note TEXT DEFAULT '',                       -- โน้ตของแอดมิน
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS instances (
  id TEXT PRIMARY KEY,                -- slug เช่น zero-day
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  mc_version TEXT NOT NULL,           -- 1.20.1
  loader TEXT NOT NULL,               -- forge | fabric | vanilla
  loader_version TEXT DEFAULT '',     -- 47.3.0 / 0.16.9
  ram_mb INTEGER DEFAULT 4096,
  icon_url TEXT DEFAULT '',
  banner_url TEXT DEFAULT '',
  all_players INTEGER DEFAULT 0,      -- 1 = ผู้เล่นใน whitelist ทุกคนเห็น
  version INTEGER DEFAULT 1,          -- เพิ่มทุกครั้งที่ไฟล์เปลี่ยน
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS instance_players (
  instance_id TEXT NOT NULL,
  player_id INTEGER NOT NULL,
  PRIMARY KEY (instance_id, player_id)
);

CREATE TABLE IF NOT EXISTS files (
  instance_id TEXT NOT NULL,
  path TEXT NOT NULL,                 -- mods/xxx.jar, config/xxx.toml
  sha1 TEXT NOT NULL,
  size INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (instance_id, path)
);

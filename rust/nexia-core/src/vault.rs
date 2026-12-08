//! ห้องนิรภัยมอด — มอดของเซิร์ฟเก็บแบบ AES-256-GCM ชื่อไฟล์สุ่มในโฟลเดอร์ซ่อน
//! ตอนกดเล่นถอดลง mods/ ด้วยชื่อสุ่มใหม่ทุกครั้ง แล้วลบทิ้งเมื่อปิดเกม
//! รูปแบบไฟล์/ชื่อไฟล์ตรงกับตัว Electron เดิมทุกไบต์ (ผู้เล่นย้ายมาแล้วไม่ต้องโหลดมอดใหม่)
use crate::crypto::{self, mac, Ctr};
use crate::{paths, zipmark, Error, Result};
use std::path::{Path, PathBuf};

pub const MAGIC: &[u8; 4] = b"NXV2";
const HEAD: u64 = 4 + 12;
const TAG: u64 = 16;

pub fn enc_size(plain: u64) -> u64 { plain + HEAD + TAG }

fn inst_dir(id: &str) -> PathBuf { paths::sys_dir().join(mac(&format!("inst\0{id}"), 16)) }
pub fn vault_file(id: &str, rel: &str) -> PathBuf {
    inst_dir(id).join(mac(&format!("file\0{id}\0{}", rel.to_lowercase()), 40) + ".dat")
}
/// ไฟล์ระหว่างโหลด (เข้ารหัส CTR)
pub fn ctr_tmp(id: &str, rel: &str) -> PathBuf {
    paths::sys_dir().join("tmp").join(mac(&format!("ctr\0{id}\0{}", rel.to_lowercase()), 24) + ".bin")
}

pub fn ensure_sys() -> Result<()> {
    let s = paths::sys_dir();
    if !s.exists() { std::fs::create_dir_all(&s)?; hide(&s); }
    Ok(())
}

/// ซ่อนไฟล์/โฟลเดอร์ (Hidden + System) บน Windows
pub fn hide(p: &Path) {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let w: Vec<u16> = p.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            let a = windows_sys::Win32::Storage::FileSystem::GetFileAttributesW(w.as_ptr());
            if a != u32::MAX { windows_sys::Win32::Storage::FileSystem::SetFileAttributesW(w.as_ptr(), a | 0x2 | 0x4); }
        }
    }
    #[cfg(not(windows))]
    let _ = p;
}

/// SHA1 ของไฟล์ CTR (ถอดในหน่วยความจำ)
pub fn ctr_sha1(id: &str, rel: &str, file: &Path) -> Result<String> {
    let mut d = std::fs::read(file)?;
    Ctr::at(id, rel, 0).apply(&mut d);
    Ok(crypto::sha1_hex(&d))
}

/// ไฟล์ CTR → ห้องนิรภัย (GCM) แล้วคืนข้อมูลมอด (id/ชื่อ)
pub fn seal_ctr(id: &str, rel: &str, src: &Path) -> Result<ModInfo> {
    ensure_sys()?;
    let mut plain = std::fs::read(src)?;
    Ctr::at(id, rel, 0).apply(&mut plain);
    let info = if plain.len() <= 160 * 1048576 { mod_info(&plain) } else { ModInfo::default() };
    write_vault(id, rel, plain)?;
    let _ = std::fs::remove_file(src);
    Ok(info)
}

/// ไฟล์ปกติ → ห้องนิรภัย
pub fn seal(id: &str, rel: &str, src: &Path, remove_src: bool) -> Result<PathBuf> {
    ensure_sys()?;
    let dest = write_vault(id, rel, std::fs::read(src)?)?;
    if remove_src { let _ = std::fs::remove_file(src); }
    Ok(dest)
}

fn write_vault(id: &str, rel: &str, plain: Vec<u8>) -> Result<PathBuf> {
    let dest = vault_file(id, rel);
    std::fs::create_dir_all(dest.parent().unwrap())?;
    let tmp = dest.with_extension("dat.w");
    std::fs::write(&tmp, crypto::gcm_seal(MAGIC, plain))?;
    std::fs::rename(&tmp, &dest)?;
    Ok(dest)
}

/// ถอดรหัสห้องนิรภัย → dest (ถ้าไฟล์ถูกแก้ จะ error)
pub fn open(id: &str, rel: &str, dest: &Path) -> Result<()> {
    let data = std::fs::read(vault_file(id, rel))?;
    let plain = crypto::gcm_open(MAGIC, &data)?;
    std::fs::write(dest, plain)?;
    Ok(())
}

pub fn sha1_of(id: &str, rel: &str) -> Result<String> {
    Ok(crypto::sha1_hex(&crypto::gcm_open(MAGIC, &std::fs::read(vault_file(id, rel))?)?))
}

pub fn has(id: &str, rel: &str, plain_size: u64) -> bool {
    std::fs::metadata(vault_file(id, rel)).map(|m| m.len() == enc_size(plain_size)).unwrap_or(false)
}
pub fn remove(id: &str, rel: &str) { let _ = std::fs::remove_file(vault_file(id, rel)); }
pub fn remove_all(id: &str) { let _ = std::fs::remove_dir_all(inst_dir(id)); }

/// ชื่อไฟล์ที่ launcher ถอดเอง: 28 hex หรือ zz-extra-<hex> — ไฟล์อื่นในโฟลเดอร์ mods ของผู้เล่น ห้ามแตะ
pub fn is_ours(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".jar") else { return false };
    let hex = |s: &str| s.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c));
    (stem.len() == 28 && hex(stem))
        || stem.strip_prefix("zz-extra-").map(|h| (8..=16).contains(&h.len()) && hex(h)).unwrap_or(false)
}

fn is_custom_dir(game_dir: &Path) -> bool { game_dir.join("nexia-custom.json").exists() }

/// ลบไฟล์มอดที่ถอดไว้ (เฉพาะของ launcher)
pub fn wipe(game_dir: &Path) -> usize {
    if is_custom_dir(game_dir) { return 0; }
    let Ok(rd) = std::fs::read_dir(game_dir.join("mods")) else { return 0 };
    let mut n = 0;
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if e.file_type().map(|t| t.is_file()).unwrap_or(false) && is_ours(&name) {
            if remove_file_any(&e.path()).is_ok() { n += 1; }
        }
    }
    n
}

/// ลบไฟล์ได้แม้ถูกตั้ง Hidden/System/ReadOnly
fn remove_file_any(p: &Path) -> std::io::Result<()> {
    std::fs::remove_file(p).or_else(|_| {
        if let Ok(m) = std::fs::metadata(p) { let mut perm = m.permissions(); #[allow(clippy::permissions_set_readonly_false)] perm.set_readonly(false); let _ = std::fs::set_permissions(p, perm); }
        std::fs::remove_file(p)
    })
}

/// ซ่อนไฟล์มอดที่ถอดไว้หลังเกมโหลดเสร็จ (เกมยังเปิดตามชื่อได้ปกติ)
pub fn hide_loaded(game_dir: &Path) -> usize {
    if !cfg!(windows) || is_custom_dir(game_dir) { return 0; }
    let Ok(rd) = std::fs::read_dir(game_dir.join("mods")) else { return 0 };
    let mut n = 0;
    for e in rd.flatten() {
        if is_ours(&e.file_name().to_string_lossy()) { hide(&e.path()); n += 1; }
    }
    n
}

#[derive(Default, Debug)]
pub struct Materialized {
    /// ไฟล์เสีย (ลบออกจากห้องนิรภัยแล้ว ให้โหลดใหม่)
    pub bad: Vec<String>,
    /// ไฟล์ที่โปรแกรมกันไวรัสบล็อก (ของในห้องนิรภัยยังอยู่)
    pub blocked: Vec<String>,
    /// ชื่อไฟล์สุ่มที่ถอดลง mods/ รอบนี้
    pub wrote: Vec<String>,
}

fn is_av(e: &Error) -> bool {
    let m = e.message.to_lowercase();
    e.is_av() || m.contains("denied") || m.contains("being used") || m.contains("virus") || m.contains("not found") || m.contains("os error 2")
}

/// ถอดมอดลง mods/ ด้วยชื่อสุ่ม + สุ่มขนาด + ฝังลายน้ำ
pub fn materialize(id: &str, game_dir: &Path, rels: &[String], wm: Option<&str>, mut progress: impl FnMut(usize, usize)) -> Result<Materialized> {
    let dir = game_dir.join("mods");
    std::fs::create_dir_all(&dir)?;
    wipe(game_dir);
    let nonce = hex::encode(rand::random::<[u8; 8]>());
    let mut r = Materialized::default();
    let mut outs = vec![];
    for (i, rel) in rels.iter().enumerate() {
        let out = dir.join(mac(&format!("run\0{nonce}\0{rel}"), 28) + ".jar");
        if !vault_file(id, rel).exists() { r.bad.push(rel.clone()); progress(i + 1, rels.len()); continue; }
        let mut done = false;
        for t in 0..3 {
            match open(id, rel, &out) {
                Ok(()) => { let _ = zipmark::pad_zip(&out, wm); done = true; break; }
                Err(e) => {
                    let _ = std::fs::remove_file(&out);
                    if e.message.contains("ไฟล์มอดเสีย") || !is_av(&e) { r.bad.push(rel.clone()); remove(id, rel); break; }
                    if t == 2 { r.blocked.push(rel.clone()); } else { std::thread::sleep(std::time::Duration::from_millis(400)); }
                }
            }
        }
        if done { outs.push((rel.clone(), out)); }
        progress(i + 1, rels.len());
    }
    // แอนตี้ไวรัสบางตัวลบไฟล์ทิ้งหลังเขียนเสร็จ → เช็กอีกรอบ
    if !outs.is_empty() && r.bad.is_empty() {
        std::thread::sleep(std::time::Duration::from_millis(1200));
        for (rel, out) in &outs { if !out.exists() { r.blocked.push(rel.clone()); } }
    }
    r.wrote = outs.iter().map(|(_, o)| o.file_name().unwrap().to_string_lossy().to_string()).collect();
    Ok(r)
}

#[derive(Default, Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ModInfo {
    #[serde(default)]
    pub ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// อ่าน modId / ชื่อจาก jar (Forge/NeoForge mods.toml, Fabric fabric.mod.json)
pub fn mod_info(jar: &[u8]) -> ModInfo {
    let mut out = ModInfo::default();
    let Ok(mut z) = zip::ZipArchive::new(std::io::Cursor::new(jar)) else { return out };
    let mut read = |name: &str| -> Option<String> {
        let mut f = z.by_name(name).ok()?;
        let mut s = String::new();
        std::io::Read::read_to_string(&mut f, &mut s).ok()?;
        Some(s)
    };
    if let Some(toml) = read("META-INF/mods.toml").or_else(|| read("META-INF/neoforge.mods.toml")) {
        let mut in_mods = false;
        for line in toml.lines() {
            let t = line.trim();
            if t.starts_with('[') { in_mods = t.replace(' ', "").starts_with("[[mods]]"); }
            if !in_mods { continue; }
            if let Some(v) = toml_str(t, "modId") { out.ids.push(v); }
            if out.name.is_none() { if let Some(v) = toml_str(t, "displayName") { out.name = Some(v); } }
        }
    }
    if let Some(fab) = read("fabric.mod.json") {
        if let Ok(j) = serde_json::from_str::<serde_json::Value>(&fab) {
            if out.ids.is_empty() { if let Some(id) = j["id"].as_str() { out.ids.push(id.into()); } }
            if out.name.is_none() { out.name = j["name"].as_str().map(Into::into); }
        }
    }
    out
}

fn toml_str(line: &str, key: &str) -> Option<String> {
    let rest = line.strip_prefix(key)?.trim_start().strip_prefix('=')?.trim();
    let q = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
    let inner = &rest[1..];
    Some(inner[..inner.find(q)?].to_string())
}

#[cfg(test)]
mod tests {
    #[test]
    fn ours_names() {
        assert!(super::is_ours("0123456789abcdef0123456789ab.jar"));
        assert!(super::is_ours("zz-extra-deadbeefcafebabe.jar"));
        assert!(!super::is_ours("my-minimap.jar"));
        assert!(!super::is_ours("0123456789abcdef0123456789ab.jar.disabled"));
    }
}

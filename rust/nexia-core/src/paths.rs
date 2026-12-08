//! ตำแหน่งไฟล์ — ต้องตรงกับ launcher ตัว Electron เดิม (ผู้เล่นย้ายมาแล้วของเดิมใช้ต่อได้)
use std::path::PathBuf;

/// %APPDATA% (Windows) — ระบบอื่น/ตอนทดสอบใช้ env APPDATA หรือ ~/.config
pub fn appdata() -> PathBuf {
    if let Some(v) = std::env::var_os("APPDATA") {
        return PathBuf::from(v);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    home.join(".config")
}

/// %APPDATA%/.nexia — instance, cache, runtime ทั้งหมด
pub fn nexia_root() -> PathBuf { appdata().join(".nexia") }

/// %APPDATA%/.nexia/.sys — ห้องนิรภัยมอด (ซ่อน)
pub fn sys_dir() -> PathBuf { nexia_root().join(".sys") }

/// โฟลเดอร์ userData ของ Electron ตัวเดิม (มี vault.key + Local State)
pub fn electron_user_data() -> PathBuf { appdata().join("Nexia Launcher") }

pub fn instances_dir() -> PathBuf { nexia_root().join("instances") }

pub fn custom_dir() -> PathBuf { nexia_root().join("custom") }

/// โฟลเดอร์เกมของ instance (instance เซิร์ฟเวอร์ / instance ที่สร้างเอง ขึ้นต้นด้วย c_)
pub fn instance_dir(id: &str) -> PathBuf {
    if id.starts_with("c_") { custom_dir().join(id) } else { instances_dir().join(id) }
}

pub fn is_custom(id: &str) -> bool { id.starts_with("c_") }

/// รวม path แบบปลอดภัย: ห้ามหลุดออกนอก base (กัน ../)
pub fn inside(base: &std::path::Path, rel: &str) -> Result<PathBuf, crate::Error> {
    let rel = rel.replace('\\', "/");
    if rel.is_empty() || rel.starts_with('/') || rel.contains(':') {
        return Err(crate::Error::msg(format!("path อันตราย: {rel}")));
    }
    let mut out = base.to_path_buf();
    for part in rel.split('/') {
        match part {
            "" | "." => continue,
            ".." => return Err(crate::Error::msg(format!("path อันตราย: {rel}"))),
            p => out.push(p),
        }
    }
    Ok(out)
}

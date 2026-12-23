//! กุญแจห้องนิรภัย (AES-256) ต่อเครื่อง
//!
//! ลำดับการหา key:
//!  1. ไฟล์ของตัวใหม่ `.sys/vault2.key` ("N1" + ข้อมูลล็อกด้วย DPAPI, หรือ "R1" + base64 ถ้าเครื่องไม่รองรับ)
//!  2. ย้ายจากตัว Electron เดิม: `%APPDATA%/Nexia Launcher/vault.key`
//!     - "D1" + blob ของ Electron safeStorage (ล็อกด้วย key ใน `Local State` ซึ่งล็อกด้วย DPAPI อีกชั้น)
//!     - "R1" + base64 / ไฟล์ดิบ 32 ไบต์ (v1.2.0)
//!     ได้ key เดิม → ห้องนิรภัยที่ผู้เล่นโหลดไว้ใช้ต่อได้เลย ไม่ต้องโหลดมอดใหม่
//!  3. ไม่เจอ → สุ่มใหม่ (ไม่เขียนทับไฟล์เดิมเด็ดขาด)
use crate::{paths, Error, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use std::sync::OnceLock;

pub type Key = [u8; 32];
static KEY: OnceLock<Key> = OnceLock::new();

pub fn key() -> &'static Key {
    KEY.get_or_init(|| load_or_create().unwrap_or_else(|_| rand::random()))
}

/// ใช้ในการทดสอบ: ตั้ง key เอง
pub fn set_key_for_tests(k: Key) -> bool { KEY.set(k).is_ok() }

fn new_key_file() -> std::path::PathBuf { paths::sys_dir().join("vault2.key") }

fn load_or_create() -> Result<Key> {
    let kf = new_key_file();
    if let Ok(raw) = std::fs::read(&kf) {
        if let Some(k) = parse_new(&raw) { return Ok(k); }
        let _ = std::fs::copy(&kf, kf.with_extension(format!("bak-{}", now_ms())));
    }
    let k = migrate_from_electron().unwrap_or_else(rand::random);
    std::fs::create_dir_all(paths::sys_dir())?;
    let data = match dpapi::protect(B64.encode(k).as_bytes()) {
        Ok(blob) => [b"N1".as_slice(), &blob].concat(),
        Err(_) => [b"R1".as_slice(), B64.encode(k).as_bytes()].concat(),
    };
    let tmp = kf.with_extension("tmp");
    std::fs::write(&tmp, data)?;
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600)); }
    std::fs::rename(&tmp, &kf)?;
    Ok(k)
}

fn parse_new(raw: &[u8]) -> Option<Key> {
    let (tag, body) = raw.split_at(2.min(raw.len()));
    let b64 = match tag {
        b"N1" => dpapi::unprotect(body).ok()?,
        b"R1" => body.to_vec(),
        _ => return None,
    };
    to_key(&B64.decode(b64).ok()?)
}

fn to_key(v: &[u8]) -> Option<Key> { v.try_into().ok() }

fn now_ms() -> u128 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0) }

/// อ่าน key จาก launcher ตัว Electron (ถ้ามี)
pub fn migrate_from_electron() -> Option<Key> {
    for kf in [paths::electron_user_data().join("vault.key"), paths::sys_dir().join("vault.key")] {
        let Ok(raw) = std::fs::read(&kf) else { continue };
        if raw.is_empty() { continue; }
        let tag = &raw[..2.min(raw.len())];
        let k = if raw.len() == 32 && tag != b"R1" && tag != b"D1" {
            to_key(&raw)
        } else if tag == b"R1" {
            B64.decode(&raw[2..]).ok().and_then(|v| to_key(&v))
        } else {
            let blob = if tag == b"D1" { &raw[2..] } else { &raw[..] };
            electron_safe_storage_decrypt(blob).ok().and_then(|s| B64.decode(s).ok()).and_then(|v| to_key(&v))
        };
        if k.is_some() { return k; }
    }
    None
}

/// ถอด blob ของ Electron safeStorage บน Windows:
/// "v10" + nonce(12) + ciphertext + tag(16) · AES-256-GCM ด้วย key จาก `Local State` → os_crypt.encrypted_key
/// (base64 ของ "DPAPI" + ข้อมูลที่ล็อกด้วย DPAPI)
pub fn electron_safe_storage_decrypt(blob: &[u8]) -> Result<Vec<u8>> {
    use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
    if blob.len() < 3 + 12 + 16 || &blob[..3] != b"v10" {
        // ไม่มี prefix = รูปแบบ DPAPI ตรง ๆ (Electron รุ่นเก่ามาก)
        return dpapi::unprotect(blob);
    }
    let ls = std::fs::read_to_string(paths::electron_user_data().join("Local State"))?;
    let v: serde_json::Value = serde_json::from_str(&ls)?;
    let enc = v["os_crypt"]["encrypted_key"].as_str().ok_or_else(|| Error::msg("ไม่พบ os_crypt key"))?;
    let enc = B64.decode(enc).map_err(|_| Error::msg("os_crypt key เสีย"))?;
    let enc = enc.strip_prefix(b"DPAPI").ok_or_else(|| Error::msg("os_crypt key รูปแบบไม่รู้จัก"))?;
    let aes_key = dpapi::unprotect(enc)?;
    let cipher = Aes256Gcm::new_from_slice(&aes_key).map_err(|_| Error::msg("os_crypt key ยาวผิด"))?;
    cipher.decrypt(Nonce::from_slice(&blob[3..15]), &blob[15..]).map_err(|_| Error::msg("ถอด safeStorage ไม่ได้"))
}

/// Windows DPAPI (ล็อกกับบัญชีผู้ใช้ Windows) — ระบบอื่นใช้ไม่ได้
pub mod dpapi {
    use crate::{Error, Result};

    #[cfg(windows)]
    pub fn protect(data: &[u8]) -> Result<Vec<u8>> { call(data, true) }
    #[cfg(windows)]
    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>> { call(data, false) }

    #[cfg(windows)]
    fn call(data: &[u8], enc: bool) -> Result<Vec<u8>> {
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = unsafe {
            if enc {
                CryptProtectData(&input, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut out)
            } else {
                CryptUnprotectData(&input, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut out)
            }
        };
        if ok == 0 { return Err(Error::msg("DPAPI ใช้ไม่ได้")); }
        let v = unsafe { std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec() };
        unsafe { LocalFree(out.pbData as _) };
        Ok(v)
    }

    // Linux / macOS: ไม่มี DPAPI → ล็อกด้วย AES-256-GCM ที่ผูกกับเครื่อง (machine-id) + ผู้ใช้ (uid)
    // ก๊อปไฟล์ key ไปเครื่องอื่น/ผู้ใช้อื่นแล้วเปิดไม่ได้ · รูปแบบ: "LX1" + nonce(12) + ciphertext+tag
    #[cfg(not(windows))]
    fn machine_key() -> [u8; 32] {
        use sha2::{Digest, Sha256};
        let id = ["/etc/machine-id", "/var/lib/dbus/machine-id"].iter().find_map(|p| std::fs::read_to_string(p).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())).unwrap_or_else(|| std::env::var("HOSTNAME").unwrap_or_default());
        #[cfg(unix)]
        let uid = home_uid();
        #[cfg(not(unix))]
        let uid = 0u32;
        let mut h = Sha256::new();
        h.update(b"nexia-launcher/vault-key/v1\0"); h.update(id.as_bytes()); h.update(uid.to_le_bytes());
        h.finalize().into()
    }
    #[cfg(unix)]
    fn home_uid() -> u32 {
        // uid จากเจ้าของโฟลเดอร์ home (ไม่ต้องพึ่ง libc)
        use std::os::unix::fs::MetadataExt;
        std::env::var_os("HOME").and_then(|h| std::fs::metadata(h).ok()).map(|m| m.uid()).unwrap_or(0)
    }
    #[cfg(not(windows))]
    pub fn protect(data: &[u8]) -> Result<Vec<u8>> {
        use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
        let n: [u8; 12] = rand::random();
        let c = Aes256Gcm::new_from_slice(&machine_key()).map_err(|_| Error::msg("key"))?;
        let ct = c.encrypt(Nonce::from_slice(&n), data).map_err(|_| Error::msg("ล็อกข้อมูลไม่ได้"))?;
        Ok([b"LX1".as_slice(), &n, &ct].concat())
    }
    #[cfg(not(windows))]
    pub fn unprotect(blob: &[u8]) -> Result<Vec<u8>> {
        use aes_gcm::{aead::Aead, Aes256Gcm, KeyInit, Nonce};
        if blob.len() < 3 + 12 + 16 || &blob[..3] != b"LX1" { return Err(Error::msg("รูปแบบข้อมูลไม่รู้จัก")); }
        let c = Aes256Gcm::new_from_slice(&machine_key()).map_err(|_| Error::msg("key"))?;
        c.decrypt(Nonce::from_slice(&blob[3..15]), &blob[15..]).map_err(|_| Error::msg("ถอดข้อมูลไม่ได้ (คนละเครื่อง/ผู้ใช้)"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip() {
        let blob = dpapi::protect(b"nexia-secret").expect("protect");
        assert_ne!(blob, b"nexia-secret");
        assert_eq!(dpapi::unprotect(&blob).expect("unprotect"), b"nexia-secret");
    }

    #[test]
    fn parse_r1_key() {
        let k: Key = [7u8; 32];
        let raw = [b"R1".as_slice(), B64.encode(k).as_bytes()].concat();
        assert_eq!(parse_new(&raw), Some(k));
    }

    #[test]
    fn parse_n1_key() {
        let k: Key = [9u8; 32];
        let raw = [b"N1".as_slice(), &dpapi::protect(B64.encode(k).as_bytes()).unwrap()].concat();
        assert_eq!(parse_new(&raw), Some(k));
    }
}

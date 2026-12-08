//! การเข้ารหัส — รูปแบบไฟล์ตรงกับตัว Electron ทุกไบต์
use crate::{keys, Error, Result};
use aes_gcm::{aead::{AeadInPlace, KeyInit}, Aes256Gcm, Nonce, Tag};
use ctr::cipher::{KeyIvInit, StreamCipher, StreamCipherSeek};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};

type Aes256Ctr = ctr::Ctr128BE<aes::Aes256>;

/// HMAC-SHA256(key, s) เป็น hex ตัดเหลือ n ตัว (ใช้ตั้งชื่อไฟล์ในห้องนิรภัย)
pub fn mac(s: &str, n: usize) -> String {
    let mut m = <Hmac<Sha256> as Mac>::new_from_slice(keys::key()).expect("hmac");
    m.update(s.as_bytes());
    let h = hex::encode(m.finalize().into_bytes());
    h[..n.min(h.len())].to_string()
}

/// AES-256-CTR ที่ "เลื่อนตำแหน่งได้" — ใช้เข้ารหัสไฟล์ระหว่างโหลด (โหลดต่อจากที่ค้างได้)
/// iv = sha256("ctriv\0" + id + "\0" + rel.lower())[..16]
pub struct Ctr(Aes256Ctr);

impl Ctr {
    pub fn at(id: &str, rel: &str, offset: u64) -> Self {
        let mut h = Sha256::new();
        h.update(format!("ctriv\0{id}\0{}", rel.to_lowercase()).as_bytes());
        let iv: [u8; 16] = h.finalize()[..16].try_into().unwrap();
        let mut c = Aes256Ctr::new(keys::key().into(), &iv.into());
        c.seek(offset);
        Ctr(c)
    }
    /// เข้ารหัส/ถอดรหัส (CTR ใช้ฟังก์ชันเดียวกัน)
    pub fn apply(&mut self, buf: &mut [u8]) { self.0.apply_keystream(buf); }
}

/// AES-256-GCM แบบมี header: MAGIC + iv(12) + ciphertext + tag(16)
pub fn gcm_seal(magic: &[u8; 4], mut plain: Vec<u8>) -> Vec<u8> {
    let iv: [u8; 12] = rand::random();
    let c = Aes256Gcm::new(keys::key().into());
    let tag = c.encrypt_in_place_detached(Nonce::from_slice(&iv), b"", &mut plain).expect("gcm");
    let mut out = Vec::with_capacity(4 + 12 + plain.len() + 16);
    out.extend_from_slice(magic);
    out.extend_from_slice(&iv);
    out.extend_from_slice(&plain);
    out.extend_from_slice(&tag);
    out
}

pub fn gcm_open(magic: &[u8; 4], data: &[u8]) -> Result<Vec<u8>> {
    if data.len() < 4 + 12 + 16 || &data[..4] != magic { return Err(Error::msg("ไฟล์มอดเสีย")); }
    let iv = &data[4..16];
    let (body, tag) = data[16..].split_at(data.len() - 16 - 16);
    let mut buf = body.to_vec();
    Aes256Gcm::new(keys::key().into())
        .decrypt_in_place_detached(Nonce::from_slice(iv), b"", &mut buf, Tag::from_slice(tag))
        .map_err(|_| Error::msg("ไฟล์มอดเสีย (authenticate ไม่ผ่าน)"))?;
    Ok(buf)
}

pub fn sha1_hex(data: &[u8]) -> String {
    use sha1::Sha1;
    hex::encode(Sha1::digest(data))
}

/// ไฟล์สถานะเข้ารหัส "NXS1"
pub fn seal_json<T: serde::Serialize>(v: &T) -> Result<Vec<u8>> { Ok(gcm_seal(b"NXS1", serde_json::to_vec(v)?)) }
pub fn open_json<T: serde::de::DeserializeOwned>(data: &[u8]) -> Result<T> {
    let plain = gcm_open(b"NXS1", data).map_err(|_| Error::msg("bad state"))?;
    Ok(serde_json::from_slice(&plain)?)
}

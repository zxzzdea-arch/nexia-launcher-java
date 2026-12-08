//! สุ่มขนาด jar + ฝังลายน้ำผู้เล่น (token ที่เซิร์ฟเวอร์เซ็น) — แก้แค่ท้ายไฟล์ ไม่แตะข้อมูลมอด
//!  1) ไฟล์ซ่อน META-INF/<สุ่ม>.dat ที่มีลายน้ำอยู่ตำแหน่งสุ่ม
//!  2) zip comment ยาวสุ่ม 2–58 KB + ลายน้ำอีกชุด
use rand::Rng;
use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

/// ไม่มีตัว P → ไม่เกิดลายเซ็น "PK" ปลอมใน comment
const SAFE: &[u8] = b"abcdefghijklmnoqrstuvwxyzABCDEFGHIJKLMNOQRSTUVWXYZ0123456789";

fn crc32(b: &[u8]) -> u32 {
    let mut c: u32 = 0xffff_ffff;
    for &x in b {
        c ^= x as u32;
        for _ in 0..8 { c = if c & 1 != 0 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 }; }
    }
    !c
}

fn safe_bytes(n: usize) -> Vec<u8> {
    let mut r = rand::thread_rng();
    (0..n).map(|_| SAFE[r.gen_range(0..SAFE.len())]).collect()
}

fn valid_mark(wm: &str) -> bool {
    let Some(mid) = wm.strip_prefix("NXWM1.").and_then(|s| s.strip_suffix('.')) else { return false };
    (40..=600).contains(&mid.len()) && mid.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

fn u16le(b: &[u8], i: usize) -> u16 { u16::from_le_bytes([b[i], b[i + 1]]) }
fn u32le(b: &[u8], i: usize) -> u32 { u32::from_le_bytes(b[i..i + 4].try_into().unwrap()) }

pub fn pad_zip(file: &Path, wm: Option<&str>) -> std::io::Result<()> {
    let mut f = OpenOptions::new().read(true).write(true).open(file)?;
    let size = f.metadata()?.len();
    if size < 22 { return Ok(()); }
    let n = size.min(22 + 65535) as usize;
    let mut buf = vec![0u8; n];
    f.seek(SeekFrom::Start(size - n as u64))?;
    f.read_exact(&mut buf)?;
    let mut at = None;
    for i in (0..=n - 22).rev() {
        if u32le(&buf, i) == 0x0605_4b50 && i + 22 + u16le(&buf, i + 20) as usize == n { at = Some(i); break; }
    }
    let Some(at) = at else { return Ok(()) };
    if u16le(&buf, at + 20) != 0 { return Ok(()); } // มี comment อยู่แล้ว → ไม่แตะ
    let eocd_pos = size - n as u64 + at as u64;
    let mark = wm.filter(|w| valid_mark(w)).map(|w| w.as_bytes().to_vec());
    let mut rng = rand::thread_rng();
    let clen = 2048 + rng.gen_range(0..56000usize);
    let mut comment = safe_bytes(clen);
    if let Some(m) = &mark { let p = rng.gen_range(0..clen - m.len()); comment[p..p + m.len()].copy_from_slice(m); }
    let total = u16le(&buf, at + 10);
    let cd_size = u32le(&buf, at + 12);
    let cd_off = u32le(&buf, at + 16);
    let plain = total != 0xffff && cd_off != 0xffff_ffff && cd_off as u64 + cd_size as u64 == eocd_pos;
    let Some(mark) = mark.filter(|_| plain) else {
        // zip64 / แปลก / ไม่มีลายน้ำ → ใส่แค่ comment
        f.seek(SeekFrom::Start(eocd_pos + 20))?;
        f.write_all(&(clen as u16).to_le_bytes())?;
        f.seek(SeekFrom::Start(size))?;
        f.write_all(&comment)?;
        return Ok(());
    };
    let mut cd = vec![0u8; cd_size as usize];
    f.seek(SeekFrom::Start(cd_off as u64))?;
    f.read_exact(&mut cd)?;
    let tm = if cd.len() >= 16 && u32le(&cd, 0) == 0x0201_4b50 { u32le(&cd, 12) } else { 0x5a21_0000 };
    let name = format!("META-INF/{}.dat", hex::encode(rand::random::<[u8; 5]>())).into_bytes();
    let dlen = 512 + rng.gen_range(0..3500usize);
    let mut data: Vec<u8> = (0..dlen).map(|_| rng.gen()).collect();
    let p = rng.gen_range(0..dlen - mark.len());
    data[p..p + mark.len()].copy_from_slice(&mark);
    let crc = crc32(&data);
    let nl = name.len() as u16;
    let mut lh = vec![0u8; 30];
    lh[0..4].copy_from_slice(&0x0403_4b50u32.to_le_bytes());
    lh[4..6].copy_from_slice(&10u16.to_le_bytes());
    lh[10..14].copy_from_slice(&tm.to_le_bytes());
    lh[14..18].copy_from_slice(&crc.to_le_bytes());
    lh[18..22].copy_from_slice(&(dlen as u32).to_le_bytes());
    lh[22..26].copy_from_slice(&(dlen as u32).to_le_bytes());
    lh[26..28].copy_from_slice(&nl.to_le_bytes());
    let mut ce = vec![0u8; 46];
    ce[0..4].copy_from_slice(&0x0201_4b50u32.to_le_bytes());
    ce[4..6].copy_from_slice(&20u16.to_le_bytes());
    ce[6..8].copy_from_slice(&10u16.to_le_bytes());
    ce[12..16].copy_from_slice(&tm.to_le_bytes());
    ce[16..20].copy_from_slice(&crc.to_le_bytes());
    ce[20..24].copy_from_slice(&(dlen as u32).to_le_bytes());
    ce[24..28].copy_from_slice(&(dlen as u32).to_le_bytes());
    ce[28..30].copy_from_slice(&nl.to_le_bytes());
    ce[42..46].copy_from_slice(&cd_off.to_le_bytes());
    let new_cd_off = cd_off + 30 + nl as u32 + dlen as u32;
    let new_cd_size = cd_size + 46 + nl as u32;
    let mut eo = buf[at..at + 22].to_vec();
    eo[8..10].copy_from_slice(&(u16le(&buf, at + 8) + 1).to_le_bytes());
    eo[10..12].copy_from_slice(&(total + 1).to_le_bytes());
    eo[12..16].copy_from_slice(&new_cd_size.to_le_bytes());
    eo[16..20].copy_from_slice(&new_cd_off.to_le_bytes());
    eo[20..22].copy_from_slice(&(clen as u16).to_le_bytes());
    let tail = [lh, name.clone(), data, cd, ce, name, eo, comment].concat();
    f.seek(SeekFrom::Start(cd_off as u64))?;
    f.write_all(&tail)?;
    f.set_len(cd_off as u64 + tail.len() as u64)?;
    Ok(())
}

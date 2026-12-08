//! โหลดไฟล์แบบทนทาน: โหลดต่อจาก .part (Range), ลองใหม่อัตโนมัติ, จับเน็ตค้าง, เช็กขนาด + SHA1
//! โล่กันแอนตี้ไวรัส: ระหว่างโหลด .part ถูกเข้ารหัส → แอนตี้ไวรัสแก้/ลบกลางทางไม่ได้
//! ตรวจ SHA1 จากข้อมูลที่ถอดในหน่วยความจำ แล้วค่อยเขียนไฟล์จริงครั้งเดียวตอนท้าย
use crate::crypto::{sha1_hex, Ctr};
use crate::error::net_reason;
use crate::{Error, Result};
use futures_util::StreamExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

pub const STALL: Duration = Duration::from_secs(30);
pub const CONNECT: Duration = Duration::from_secs(20);
pub const RETRIES: u32 = 5;

/// การเข้ารหัสระหว่างโหลด
#[derive(Clone)]
pub enum Cipher {
    /// ไม่เข้ารหัส (ไฟล์ไม่มี SHA1 ให้ตรวจ)
    None,
    /// โล่กันแอนตี้ไวรัส: เข้ารหัสระหว่างโหลด แล้วถอดเป็นไฟล์จริงตอนท้าย
    Shield,
    /// มอดของเซิร์ฟ: เก็บเป็นไฟล์ CTR ต่อเลย (ผู้เรียกจะ seal เข้าห้องนิรภัย) — ไม่มี jar จริงลงดิสก์
    Vault { id: String, rel: String },
}

pub struct Opts<'a> {
    pub size: Option<u64>,
    pub sha1: Option<String>,
    pub label: String,
    pub retries: u32,
    pub cipher: Cipher,
    pub headers: Vec<(String, String)>,
    pub cancel: Option<Arc<AtomicBool>>,
    pub on_bytes: Option<&'a (dyn Fn(u64) + Send + Sync)>,
    pub log: Option<&'a (dyn Fn(&str) + Send + Sync)>,
}

impl Default for Opts<'_> {
    fn default() -> Self {
        Self { size: None, sha1: None, label: String::new(), retries: RETRIES, cipher: Cipher::Shield, headers: vec![], cancel: None, on_bytes: None, log: None }
    }
}

pub fn client() -> &'static reqwest::Client {
    static C: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(concat!("NexiaLauncher/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(CONNECT)
            .pool_idle_timeout(Duration::from_secs(30))
            .build()
            .expect("http client")
    })
}

fn shield_ctr(dest: &Path, off: u64) -> Ctr { Ctr::at("\0shield", &dest.to_string_lossy(), off) }

pub async fn download(url: &str, dest: &Path, mut o: Opts<'_>) -> Result<()> {
    let label = if o.label.is_empty() { dest.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default() } else { o.label.clone() };
    if o.sha1.is_none() && matches!(o.cipher, Cipher::Shield) { o.cipher = Cipher::None; }
    let cancelled = || o.cancel.as_ref().map(|c| c.load(Ordering::Relaxed)).unwrap_or(false);
    if cancelled() { return Err(Error::cancelled()); }
    if let Some(p) = dest.parent() { tokio::fs::create_dir_all(p).await?; }
    let part = with_ext(dest, "part");
    let out = with_ext(dest, "nx");
    let log = |m: &str| if let Some(l) = o.log { l(m) };
    let mut last = String::new();
    let mut bad_hash = 0;
    for attempt in 1..=o.retries.max(1) {
        match try_once(url, dest, &part, &out, &o, &label, &mut bad_hash).await {
            Ok(()) => return Ok(()),
            Err(e) if e.cancelled || cancelled() => return Err(Error::cancelled()),
            Err(e) if e.fatal => return Err(e.prefixed(&label)),
            Err(e) => {
                last = e.message.clone();
                if attempt < o.retries {
                    let wait = Duration::from_millis((1000u64 << (attempt - 1)).min(15000));
                    log(&format!("⚠ {label}: {last} — ลองใหม่ครั้งที่ {}/{} ใน {} วิ", attempt + 1, o.retries, wait.as_secs()));
                    sleep_cancellable(wait, &o.cancel).await;
                }
            }
        }
    }
    Err(Error::msg(format!("{label}: โหลดไม่สำเร็จหลังลอง {} ครั้ง ({last})", o.retries)))
}

async fn sleep_cancellable(d: Duration, c: &Option<Arc<AtomicBool>>) {
    let end = tokio::time::Instant::now() + d;
    while tokio::time::Instant::now() < end {
        if c.as_ref().map(|c| c.load(Ordering::Relaxed)).unwrap_or(false) { return; }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

fn with_ext(p: &Path, ext: &str) -> PathBuf {
    let mut s = p.as_os_str().to_owned();
    s.push(".");
    s.push(ext);
    PathBuf::from(s)
}

fn keystream(o: &Opts, dest: &Path, off: u64) -> Option<Ctr> {
    match &o.cipher {
        Cipher::None => None,
        Cipher::Shield => Some(shield_ctr(dest, off)),
        Cipher::Vault { id, rel } => Some(Ctr::at(id, rel, off)),
    }
}

async fn try_once(url: &str, dest: &Path, part: &Path, out: &Path, o: &Opts<'_>, label: &str, bad_hash: &mut u32) -> Result<()> {
    let mut start = tokio::fs::metadata(part).await.map(|m| m.len()).unwrap_or(0);
    if let Some(sz) = o.size { if start > sz { let _ = tokio::fs::remove_file(part).await; start = 0; } }
    let complete = o.size.map(|sz| sz > 0 && start == sz).unwrap_or(false);
    if !complete {
        let mut req = client().get(url);
        for (k, v) in &o.headers { req = req.header(k, v); }
        if start > 0 { req = req.header("Range", format!("bytes={start}-")); }
        let res = tokio::time::timeout(CONNECT, req.send()).await.map_err(|_| Error::msg("หมดเวลา/เน็ตค้าง"))?.map_err(|e| Error::msg(net_reason(&e)))?;
        let st = res.status().as_u16();
        if st == 416 { let _ = tokio::fs::remove_file(part).await; return Err(Error::msg("ช่วงไฟล์ไม่ตรง เริ่มใหม่")); }
        if [401, 403, 404].contains(&st) { return Err(Error::fatal(format!("เซิร์ฟเวอร์ปฏิเสธ ({st})"))); }
        if !res.status().is_success() { return Err(Error::msg(format!("HTTP {st}"))); }
        if start > 0 && st != 206 { start = 0; }
        if start > 0 { if let Some(l) = o.log { l(&format!("โหลดต่อ {label} จาก {:.1} MB", start as f64 / 1048576.0)); } }
        let mut f = tokio::fs::OpenOptions::new().create(true).write(true).append(start > 0).truncate(start == 0).open(part).await?;
        let mut ks = keystream(o, dest, start);
        let mut got = start;
        if let Some(cb) = o.on_bytes { cb(got); }
        let mut body = res.bytes_stream();
        loop {
            if o.cancel.as_ref().map(|c| c.load(Ordering::Relaxed)).unwrap_or(false) { return Err(Error::cancelled()); }
            let next = tokio::time::timeout(STALL, body.next()).await.map_err(|_| Error::msg("หมดเวลา/เน็ตค้าง"))?;
            let Some(chunk) = next else { break };
            let mut chunk = chunk.map_err(|e| Error::msg(net_reason(&e)))?.to_vec();
            if let Some(k) = ks.as_mut() { k.apply(&mut chunk); }
            f.write_all(&chunk).await?;
            got += chunk.len() as u64;
            if let Some(cb) = o.on_bytes { cb(got); }
        }
        f.flush().await?;
        drop(f);
    }
    let len = tokio::fs::metadata(part).await?.len();
    if let Some(sz) = o.size {
        if len != sz {
            if len > sz {
                // ได้ไฟล์เกินขนาด = ไฟล์บนเซิร์ฟไม่ใช่ตัวเดียวกับในรายการ (แอดมินเพิ่งอัปทับ) — ไม่ต้องลองซ้ำหลายรอบ
                let _ = tokio::fs::remove_file(part).await;
                *bad_hash += 1;
                if *bad_hash >= 2 { return Err(Error::fatal(format!("ไฟล์บนเซิร์ฟเวอร์ไม่ตรงกับรายการ (SHA1 ไม่ตรง · ขนาด {len}/{sz})"))); }
                return Err(Error::msg(format!("ขนาดไฟล์ไม่ตรง ({len}/{sz} bytes) โหลดใหม่ทั้งไฟล์")));
            }
            return Err(Error::msg(format!("ไฟล์ไม่ครบ ({len}/{sz} bytes)")));
        }
    }
    if let Some(want) = &o.sha1 {
        let mut data = tokio::fs::read(part).await?;
        if let Some(mut k) = keystream(o, dest, 0) { k.apply(&mut data); }
        let real = sha1_hex(&data);
        if &real != want {
            let _ = tokio::fs::remove_file(part).await;
            let name = dest.to_string_lossy().to_lowercase();
            if (name.ends_with(".jar") || name.ends_with(".zip")) && !data.starts_with(b"PK") {
                let head = String::from_utf8_lossy(&data[..data.len().min(64)]).to_lowercase();
                let html = data.first() == Some(&b'<') || head.contains("html") || head.contains("doctype");
                return Err(Error::fatal(format!("เนื้อไฟล์ถูกเปลี่ยนระหว่างโหลด{} — มักเกิดจากโปรแกรมกันไวรัสแบบสแกนเว็บ (Avast/AVG Web Shield, Kaspersky ฯลฯ) หรือเน็ตที่กรองเว็บ [AV]", if html { " (ได้หน้าเว็บแทนไฟล์)" } else { "" })));
            }
            *bad_hash += 1;
            if *bad_hash >= 2 { return Err(Error::fatal("ไฟล์บนเซิร์ฟเวอร์ไม่ตรงกับรายการ (SHA1 ไม่ตรง)")); }
            return Err(Error::msg("ไฟล์เสีย (SHA1 ไม่ตรง) โหลดใหม่ทั้งไฟล์"));
        }
        if matches!(o.cipher, Cipher::Shield) {
            // เขียนไฟล์จริงครั้งเดียว หลังตรวจ hash ผ่านแล้ว
            tokio::fs::write(out, &data).await.map_err(|_| Error::fatal(format!("เขียนไฟล์ไม่ได้ — โปรแกรมกันไวรัสอาจบล็อก {label} [AV]")))?;
            if let Err(e) = rename_retry(out, dest).await { let _ = tokio::fs::remove_file(out).await; return Err(e); }
            let _ = tokio::fs::remove_file(part).await;
            if tokio::fs::metadata(dest).await.is_err() { return Err(Error::fatal(format!("ไฟล์หายทันทีหลังโหลดเสร็จ — โปรแกรมกันไวรัสลบ {label} [AV]"))); }
            return Ok(());
        }
    }
    rename_retry(part, dest).await
}

/// Windows บางทีล็อกไฟล์ชั่วคราว (แอนตี้ไวรัส/เกมเปิดอยู่) → ลอง rename ซ้ำ
pub async fn rename_retry(a: &Path, b: &Path) -> Result<()> {
    for i in 0.. {
        match tokio::fs::rename(a, b).await {
            Ok(()) => return Ok(()),
            Err(e) => {
                let locked = matches!(e.kind(), std::io::ErrorKind::PermissionDenied) || matches!(e.raw_os_error(), Some(32) | Some(5));
                if !locked { return Err(e.into()); }
                if i >= 8 { return Err(Error::fatal(format!("ไฟล์ถูกล็อก (เกมยังเปิดอยู่ หรือโปรแกรมกันไวรัสบล็อก): {} [AV]", b.file_name().unwrap_or_default().to_string_lossy()))); }
                tokio::time::sleep(Duration::from_millis(400 * (i + 1))).await;
            }
        }
    }
    unreachable!()
}

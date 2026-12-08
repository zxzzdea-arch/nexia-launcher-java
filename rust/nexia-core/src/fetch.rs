//! โหลดหลายไฟล์พร้อมกัน — ไฟล์ที่มีอยู่แล้วและขนาดตรงจะข้าม · มีตัวเฝ้ากันค้าง
use crate::download::{download, Cipher, Opts};
use crate::report::Ctx;
use crate::{Error, Result};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct Job {
    pub url: String,
    pub dest: PathBuf,
    pub sha1: Option<String>,
    pub size: Option<u64>,
}

/// คืนจำนวนไฟล์ที่โหลดจริง · `stuck` = ไม่มีข้อมูลเข้าเลยนานเท่านี้ → หยุด (ให้ไปลองแหล่งอื่น)
pub async fn fetch_all(ctx: &Ctx, label: &str, jobs: Vec<Job>, parallel: usize, stuck: Option<Duration>) -> Result<usize> {
    let need: Vec<Job> = jobs.into_iter().filter(|j| match std::fs::metadata(&j.dest) {
        Ok(m) => j.size.map(|s| s != m.len()).unwrap_or(false),
        Err(_) => true,
    }).collect();
    if need.is_empty() { return Ok(0); }
    let total: u64 = need.iter().filter_map(|j| j.size).sum();
    ctx.log(format!("{label}: ต้องโหลด {} ไฟล์ ({:.1} MB)", need.len(), total as f64 / 1048576.0));
    let n = need.len();
    let queue = Arc::new(Mutex::new(need));
    let done = Arc::new(AtomicUsize::new(0));
    let bytes = Arc::new(AtomicU64::new(0));
    let last_move = Arc::new(Mutex::new(Instant::now()));
    let last_tick = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));
    let failed = Arc::new(AtomicUsize::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    // ยกเลิก = ปุ่มยกเลิกของผู้เล่น หรือ ตัวเฝ้าเห็นว่าค้าง
    let cancel = Arc::new(AtomicBool::new(false));
    let watchdog = {
        let (cancel, stop, last_move, ctx_cancel) = (cancel.clone(), stop.clone(), last_move.clone(), ctx.cancel.clone());
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if ctx_cancel.load(Ordering::Relaxed) { cancel.store(true, Ordering::Relaxed); }
                if let Some(s) = stuck { if last_move.lock().unwrap().elapsed() > s { stop.store(true, Ordering::Relaxed); cancel.store(true, Ordering::Relaxed); } }
                if cancel.load(Ordering::Relaxed) { break; }
            }
        })
    };
    let mut set = tokio::task::JoinSet::new();
    for _ in 0..parallel.min(n).max(1) {
        let (queue, done, bytes, last_move, last_tick, failed, cancel, ctx) = (queue.clone(), done.clone(), bytes.clone(), last_move.clone(), last_tick.clone(), failed.clone(), cancel.clone(), ctx.clone());
        let label = label.to_string();
        set.spawn(async move {
            loop {
                if cancel.load(Ordering::Relaxed) { return; }
                let Some(j) = queue.lock().unwrap().pop() else { return };
                let got = Arc::new(AtomicU64::new(0));
                let on_bytes = {
                    let (got, bytes, last_move, last_tick, done, ctx, label) = (got.clone(), bytes.clone(), last_move.clone(), last_tick.clone(), done.clone(), ctx.clone(), label.clone());
                    move |b: u64| {
                        let prev = got.swap(b, Ordering::Relaxed);
                        if b > prev { *last_move.lock().unwrap() = Instant::now(); bytes.fetch_add(b - prev, Ordering::Relaxed); }
                        let mut t = last_tick.lock().unwrap();
                        if t.elapsed() > Duration::from_millis(150) {
                            *t = Instant::now();
                            let d = done.load(Ordering::Relaxed);
                            let pct = if total > 0 { (bytes.load(Ordering::Relaxed) as f64 / total as f64).min(1.0) } else { d as f64 / n as f64 };
                            ctx.progress("download", format!("{label} {d}/{n}"), Some(pct));
                        }
                    }
                };
                let log = { let ctx = ctx.clone(); move |m: &str| ctx.warn(m) };
                let o = Opts { size: j.size, sha1: j.sha1.clone(), label: j.dest.file_name().unwrap_or_default().to_string_lossy().into(), retries: if stuck.is_some() { 3 } else { crate::download::RETRIES }, cipher: if j.sha1.is_some() { Cipher::Shield } else { Cipher::None }, cancel: Some(cancel.clone()), on_bytes: Some(&on_bytes), log: Some(&log), ..Default::default() };
                match download(&j.url, &j.dest, o).await {
                    Ok(()) => { done.fetch_add(1, Ordering::Relaxed); *last_move.lock().unwrap() = Instant::now(); }
                    Err(e) if e.cancelled => return,
                    Err(e) => { bytes.fetch_sub(got.load(Ordering::Relaxed).min(bytes.load(Ordering::Relaxed)), Ordering::Relaxed); failed.fetch_add(1, Ordering::Relaxed); ctx.error(format!("✗ {}", e.message)); }
                }
            }
        });
    }
    while set.join_next().await.is_some() {}
    cancel.store(true, Ordering::Relaxed);
    let _ = watchdog.await;
    ctx.check()?;
    if stop.load(Ordering::Relaxed) { return Err(Error::msg(format!("{label}: การโหลดค้าง (ไม่มีข้อมูลเข้ามา {} วิ)", stuck.unwrap().as_secs()))); }
    let f = failed.load(Ordering::Relaxed);
    if f > 0 { return Err(Error::msg(format!("{label}: โหลดไม่สำเร็จ {f} ไฟล์ — กดเล่นอีกครั้งเพื่อโหลดต่อ"))); }
    Ok(n)
}

/// โหลด JSON (มี cache สำรองไว้ใช้ตอนออฟไลน์)
pub async fn get_json(ctx: &Ctx, url: &str, cache: Option<&std::path::Path>) -> Result<serde_json::Value> {
    let r: Result<serde_json::Value> = async {
        let res = crate::download::client().get(url).timeout(Duration::from_secs(20)).send().await?;
        if !res.status().is_success() { return Err(Error::msg(format!("HTTP {}", res.status()))); }
        Ok(res.json().await?)
    }.await;
    match r {
        Ok(j) => {
            if let Some(c) = cache { let _ = write_json(c, &j); }
            Ok(j)
        }
        Err(e) => {
            if let Some(c) = cache.and_then(|c| read_json(c)) {
                ctx.warn(format!("ออฟไลน์ — ใช้ข้อมูลที่เคยโหลดไว้: {}", cache.unwrap().file_name().unwrap_or_default().to_string_lossy()));
                return Ok(c);
            }
            Err(Error::msg(format!("โหลดข้อมูลไม่ได้ ({})", e.message)))
        }
    }
}

pub fn read_json(p: &std::path::Path) -> Option<serde_json::Value> { serde_json::from_slice(&std::fs::read(p).ok()?).ok() }
pub fn write_json(p: &std::path::Path, v: &serde_json::Value) -> Result<()> {
    if let Some(d) = p.parent() { std::fs::create_dir_all(d)?; }
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(v)?)?;
    std::fs::rename(&tmp, p)?;
    Ok(())
}

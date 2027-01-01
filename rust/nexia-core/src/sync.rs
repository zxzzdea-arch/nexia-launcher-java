//! ซิงก์ไฟล์ของ instance เซิร์ฟเวอร์ลงโฟลเดอร์เกม — มอดอยู่ใน mods/ ด้วยชื่อจริง (2.3.1 เลิกเข้ารหัส/ซ่อน)
//! ของเดิมที่เข้ารหัสไว้ (ก่อน 2.3.1) ถอดออกมาให้เองครั้งเดียว ไม่ต้องโหลดใหม่ · มอดที่ปิดไว้ = ชื่อลงท้าย .disabled
//! พอร์ตจาก syncFiles ใน minecraft.js — ไม่ลบมอดที่ผู้เล่นใส่เอง
use crate::download::{download, Cipher, Opts};
use crate::report::Ctx;
use crate::state::{self, FileEntry};
use crate::{api, crypto, paths, vault, Error, Result};
use futures_util::stream::{self, StreamExt};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const MANAGED_DIRS: [&str; 1] = ["mods"];
const PARALLEL: usize = 4;

#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct RemoteFile { pub path: String, pub size: u64, pub sha1: String }

#[derive(Debug, Clone)]
pub struct Account { pub name: String, pub uuid: String }

/// ขอ token ล่าสุด (ผู้เรียก refresh ให้ถ้าหมดอายุ)
pub type TokenFn = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;

pub fn is_mod_jar(p: &str) -> bool {
    let l = p.to_lowercase();
    MANAGED_DIRS.iter().any(|d| l.starts_with(&format!("{d}/"))) && l.ends_with(".jar")
}
fn base_name(p: &str) -> &str { p.rsplit('/').next().unwrap_or(p) }

fn enc(s: &str) -> String { url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20") }

async fn headers(acc: &Account, token: &TokenFn) -> Vec<(String, String)> {
    let mut h = vec![("X-Nexia-Name".into(), enc(&acc.name)), ("X-Nexia-Uuid".into(), acc.uuid.clone())];
    if let Some(t) = token().await { h.push(("Authorization".into(), format!("Bearer {t}"))); }
    h
}

fn sha1_file(p: &std::path::Path) -> Option<String> { std::fs::read(p).ok().map(|b| crypto::sha1_hex(&b)) }

/// skip = ไม่ต้องตรวจ/โหลด · disabled = มอดที่ผู้เล่นปิดไว้ (ไม่โหลด + เก็บเป็น .disabled)
#[derive(Default)]
pub struct SyncOpts { pub skip: HashSet<String>, pub disabled: HashSet<String>, pub game_running: bool, pub version: Option<i64> }

/// ไฟล์ของมอดที่ปิดไว้: mods/x.jar → mods/x.jar.disabled
pub fn off_path(p: &std::path::Path) -> PathBuf { PathBuf::from(format!("{}.disabled", p.display())) }

/// จัดมอดของแอดมินให้พร้อมก่อนตรวจ: ถอดของเก่าจากห้องนิรภัยลง mods/ + ปิด/เปิดตามที่ผู้เล่นเลือก
/// คืนรายการที่ถอดสำเร็จ (ตรวจ SHA1 แล้ว) — ถอดไม่ได้ = ปล่อยให้ขั้นต่อไปโหลดใหม่
fn arrange(ctx: &Ctx, inst_id: &str, dir: &std::path::Path, files: &[RemoteFile], disabled: &HashSet<String>) -> Vec<RemoteFile> {
    let len = |p: &std::path::Path| std::fs::metadata(p).map(|m| m.len()).ok();
    let jars: Vec<&RemoteFile> = files.iter().filter(|f| is_mod_jar(&f.path)).collect();
    let old = jars.iter().filter(|f| vault::vault_file(inst_id, &f.path).exists()).count();
    let (mut moved, mut i) = (vec![], 0);
    for f in jars {
        let Ok(on) = paths::inside(dir, &f.path) else { continue };
        let off = off_path(&on);
        let (want, other) = if disabled.contains(&f.path) { (&off, &on) } else { (&on, &off) };
        if other.exists() {
            if want.exists() { let _ = std::fs::remove_file(other); } else { let _ = std::fs::rename(other, want); }
        }
        if !vault::vault_file(inst_id, &f.path).exists() { continue; }
        i += 1;
        ctx.progress("check", format!("กำลังย้ายมอด {i}/{old}..."), Some(i as f64 / old.max(1) as f64));
        if len(want) != Some(f.size) && vault::has(inst_id, &f.path, f.size) {
            let _ = std::fs::create_dir_all(want.parent().unwrap_or(dir));
            let tmp = PathBuf::from(format!("{}.nx", want.display()));
            let ok = vault::open(inst_id, &f.path, &tmp).is_ok() && sha1_file(&tmp).as_deref() == Some(f.sha1.as_str()) && std::fs::rename(&tmp, want).is_ok();
            if ok { moved.push(f.clone()); } else { let _ = std::fs::remove_file(&tmp); }
        }
        vault::remove(inst_id, &f.path);
    }
    if !moved.is_empty() { ctx.ok(format!("ย้ายมอดไปที่โฟลเดอร์ mods แล้ว {} ไฟล์ (ไม่ต้องโหลดใหม่)", moved.len())); }
    moved
}

fn jar_info(p: &std::path::Path) -> vault::ModInfo {
    if std::fs::metadata(p).map(|m| m.len() > 160 * 1048576).unwrap_or(true) { return Default::default(); }
    std::fs::read(p).map(|b| vault::mod_info(&b)).unwrap_or_default()
}

/// มอดที่ควรอยู่ใน mods/ แต่หายไป (มักโดนโปรแกรมกันไวรัสลบ)
pub fn missing_mods(inst_id: &str, files: &[RemoteFile], disabled: &HashSet<String>) -> Vec<String> {
    let dir = paths::instance_dir(inst_id);
    files.iter().filter(|f| is_mod_jar(&f.path) && !disabled.contains(&f.path)).filter(|f| !paths::inside(&dir, &f.path).map(|p| p.exists()).unwrap_or(false)).map(|f| f.path.clone()).collect()
}

/// คืนจำนวนไฟล์ที่โหลด
pub async fn sync_files(ctx: &Ctx, acc: &Account, token: TokenFn, inst_id: &str, files: &[RemoteFile], o: SyncOpts) -> Result<usize> {
    let dir = paths::instance_dir(inst_id);
    std::fs::create_dir_all(&dir)?;
    let mut st = state::read(inst_id);
    let mut cache: BTreeMap<String, FileEntry> = std::mem::take(&mut st.files);
    let wanted: HashSet<&str> = files.iter().map(|f| f.path.as_str()).collect();

    // 1) มอดที่แอดมินลบ/เปลี่ยน → เอาของเก่าออก
    for p in cache.keys().cloned().collect::<Vec<_>>() {
        if wanted.contains(p.as_str()) { continue; }
        if is_mod_jar(&p) { vault::remove(inst_id, &p); ctx.warn(format!("ลบมอดเก่า: {}", base_name(&p))); }
        if let Ok(f) = paths::inside(&dir, &p) { if is_mod_jar(&p) { let _ = std::fs::remove_file(off_path(&f)); } let _ = std::fs::remove_file(f); }
        cache.remove(&p);
    }
    if !o.game_running {
        vault::wipe(&dir); // jar ชื่อสุ่มที่เวอร์ชันก่อน 2.3.1 ถอดค้างไว้ — มอดของผู้เล่นไม่แตะ
        let (c2, id, d2, fs, off) = (ctx.clone(), inst_id.to_string(), dir.clone(), files.to_vec(), o.disabled.clone());
        let moved = tokio::task::spawn_blocking(move || arrange(&c2, &id, &d2, &fs, &off)).await.map_err(|e| Error::msg(e.to_string()))?;
        for f in moved {
            let e = cache.entry(f.path.clone()).or_default();
            e.v = 0; e.sha1 = f.sha1; e.size = f.size;
        }
        for e in cache.values_mut() { e.v = 0; }
    }

    // 2) ไฟล์ไหนต้องโหลด
    ctx.progress("check", "กำลังตรวจไฟล์...", None);
    let mut need: Vec<RemoteFile> = vec![];
    for f in files {
        if o.skip.contains(&f.path) || o.disabled.contains(&f.path) { continue; }
        let c = cache.get(&f.path);
        // config ฯลฯ: เกมแก้เองได้ → โหลดใหม่เมื่อไม่มีไฟล์ หรือแอดมินเปลี่ยนไฟล์
        let full = paths::inside(&dir, &f.path)?;
        let Ok(meta) = std::fs::metadata(&full) else { need.push(f.clone()); continue };
        // มอดต้องขนาดตรงด้วย (ไฟล์ถูกแก้/โหลดไม่ครบ = โหลดใหม่)
        let jar = is_mod_jar(&f.path);
        if c.map(|c| c.sha1 == f.sha1).unwrap_or(false) && (!jar || meta.len() == f.size) { continue; }
        if sha1_file(&full).as_deref() == Some(f.sha1.as_str()) { let i = if jar { jar_info(&full) } else { Default::default() }; cache.insert(f.path.clone(), FileEntry { sha1: f.sha1.clone(), size: meta.len(), ids: i.ids, name: i.name, ..Default::default() }); }
        else { need.push(f.clone()); }
    }

    // 3) โหลด
    let total: u64 = need.iter().map(|f| f.size).sum();
    ctx.log(if need.is_empty() { "ไฟล์ครบแล้ว ไม่ต้องโหลด".to_string() } else { format!("ต้องโหลด {} ไฟล์ ({:.1} MB)", need.len(), total as f64 / 1048576.0) });
    let shared = Shared { cache: Mutex::new(cache), got: Mutex::new(HashMap::new()), count: Mutex::new(0), last: Mutex::new(Instant::now() - Duration::from_secs(1)), total, n: need.len(), st: Mutex::new(st) };
    let run = |list: Vec<RemoteFile>, pass: u32, par: usize| {
        let (sh, acc, token, dir) = (&shared, acc, token.clone(), dir.clone());
        async move {
            stream::iter(list).map(|f| { let token = token.clone(); let dir = dir.clone(); async move { (f.path.clone(), one(ctx, sh, acc, &token, inst_id, &dir, &f, pass).await) } })
                .buffer_unordered(par.max(1)).collect::<Vec<_>>().await
        }
    };
    let mut failed: Vec<(String, String)> = vec![];
    for (p, r) in run(need.clone(), 1, PARALLEL).await {
        match r { Ok(()) => {}, Err(e) if e.cancelled => break, Err(e) => { ctx.warn(format!("⚠ {}", e.message)); failed.push((p, e.message)); } }
    }
    // รอบ 2: ดึงรายการไฟล์ล่าสุด (แอดมินอาจเพิ่งอัปทับ) แล้วโหลดทีละ 2
    if !failed.is_empty() && !ctx.cancelled() {
        tokio::time::sleep(Duration::from_millis(2500)).await;
        let retry: Vec<String> = failed.drain(..).map(|x| x.0).collect();
        ctx.warn(format!("ลองโหลด {} ไฟล์ที่ไม่สำเร็จอีกรอบ...", retry.len()));
        shared.emit(ctx, &format!("ลองโหลดไฟล์ที่ไม่สำเร็จอีกรอบ ({} ไฟล์)...", retry.len()), true);
        let mut fresh: Option<Vec<RemoteFile>> = None;
        api::base(true).await;
        if let Some(t) = token().await {
            match api::get(&acc.name, &acc.uuid, &t, &format!("/instances/{}/manifest", enc(inst_id))).await {
                Ok(m) => fresh = serde_json::from_value(m["files"].clone()).ok(),
                Err(e) => ctx.warn(format!("⚠ ดึงรายการไฟล์ใหม่ไม่ได้: {}", e.message)),
            }
        }
        let src = fresh.as_deref().unwrap_or(files);
        let mut queue = vec![];
        for p in retry {
            let Some(nf) = src.iter().find(|x| x.path == p) else { ctx.log(format!("ข้าม {} — แอดมินเอาออกจาก instance แล้ว", base_name(&p))); *shared.count.lock().unwrap() += 1; continue };
            if need.iter().find(|x| x.path == p).map(|o| o != nf).unwrap_or(false) { ctx.warn(format!("{}: แอดมินเปลี่ยนไฟล์ระหว่างโหลด — ใช้ไฟล์ล่าสุด", base_name(&p))); }
            let tmp = paths::inside(&dir, &p)?;
            let _ = std::fs::remove_file(PathBuf::from(format!("{}.part", tmp.display())));
            queue.push(nf.clone());
        }
        for (p, r) in run(queue, 2, 2).await {
            match r { Ok(()) => {}, Err(e) if e.cancelled => break, Err(e) => { ctx.error(format!("✗ {}", e.message)); failed.push((p, e.message)); } }
        }
    }
    let cache = shared.cache.into_inner().unwrap();
    let mut st = shared.st.into_inner().unwrap();
    st.files = cache;
    let count = *shared.count.lock().unwrap();
    if ctx.cancelled() { state::write(inst_id, &st)?; return Err(Error::cancelled()); }
    if !failed.is_empty() {
        state::write(inst_id, &st)?;
        let reasons = failed.iter().take(3).map(|(p, w)| format!("{}: {}", base_name(p), w.split_once(": ").map(|x| x.1).unwrap_or(w))).collect::<Vec<_>>().join(" · ");
        let missing = failed.iter().any(|x| x.1.contains("(404)"));
        let av = failed.iter().any(|x| { let l = x.1.to_lowercase(); ["eperm", "eacces", "ebusy", "ถูกล็อก", "virus", "[av]", "กันไวรัส", "denied"].iter().any(|k| l.contains(k)) });
        return Err(Error::msg(format!("โหลดไม่สำเร็จ {} ไฟล์ (สำเร็จ {count}/{}) — {reasons}{}{}{}", failed.len(), need.len(), if failed.len() > 3 { " …" } else { "" },
            if missing { " — ไฟล์นี้ไม่มีบนเซิร์ฟเวอร์ แจ้งแอดมินให้อัปโหลดใหม่" } else { " — กดเล่นอีกครั้งเพื่อโหลดต่อจากที่ค้าง" }, if av { " [AV]" } else { "" })));
    }
    if let Some(v) = o.version { st.version = v; }
    if !o.game_running { vault::remove_all(inst_id); }
    state::write(inst_id, &st)?;
    Ok(need.len())
}

struct Shared {
    cache: Mutex<BTreeMap<String, FileEntry>>,
    got: Mutex<HashMap<String, u64>>,
    count: Mutex<usize>,
    last: Mutex<Instant>,
    total: u64,
    n: usize,
    st: Mutex<state::State>,
}
impl Shared {
    fn emit(&self, ctx: &Ctx, text: &str, force: bool) {
        { let mut l = self.last.lock().unwrap(); if !force && l.elapsed() < Duration::from_millis(120) { return; } *l = Instant::now(); }
        let d: u64 = self.got.lock().unwrap().values().sum();
        ctx.progress("download", text, Some(if self.total > 0 { (d as f64 / self.total as f64).min(1.0) } else { 1.0 }));
    }
    fn save(&self, inst_id: &str) {
        let mut st = self.st.lock().unwrap().clone();
        st.files = self.cache.lock().unwrap().clone();
        let _ = state::write(inst_id, &st);
    }
}

#[allow(clippy::too_many_arguments)]
async fn one(ctx: &Ctx, sh: &Shared, acc: &Account, token: &TokenFn, inst_id: &str, dir: &std::path::Path, f: &RemoteFile, pass: u32) -> Result<()> {
    ctx.check()?;
    let full = paths::inside(dir, &f.path)?;
    let nice = base_name(&f.path).to_string();
    let url_of = |b: &str| format!("{b}/api/instances/{}/file?path={}", enc(inst_id), enc(&f.path));
    let on = |n: u64| { sh.got.lock().unwrap().insert(f.path.clone(), n); let c = *sh.count.lock().unwrap(); sh.emit(ctx, &format!("กำลังโหลด {}/{}: {nice}", c + 1, sh.n), false); };
    let log = |m: &str| ctx.warn(m);
    let (on_r, log_r, nice_r, full_r, url_r) = (&on, &log, &nice, &full, &url_of);
    let dl = move |b: String, retries: u32| async move {
        let h = headers(acc, token).await;
        download(&url_r(&b), full_r, Opts {
            size: Some(f.size), sha1: Some(f.sha1.clone()), label: nice_r.clone(), retries,
            // เข้ารหัสเฉพาะระหว่างโหลด (แอนตี้ไวรัสไม่ขัดกลางทาง) แล้วเขียนเป็นไฟล์จริงตอนจบ
            cipher: Cipher::Shield,
            headers: h, cancel: Some(ctx.cancel.clone()), on_bytes: Some(on_r), log: Some(log_r),
        }).await
    };
    let b0 = api::base(false).await;
    if let Err(e) = dl(b0.clone(), if pass > 1 { 4 } else { crate::download::RETRIES }).await {
        if e.cancelled || e.message.contains("(403)") || e.message.contains("(404)") || e.message.contains("SHA1 ไม่ตรง") { return Err(e.prefixed_if(&nice)); }
        let other = api::other_base(&b0);
        let b1 = if e.message.contains("(401)") || other == b0 { b0.clone() } else { other };
        ctx.warn(format!("⚠ {nice}: {}", if b1 == b0 { "ลองใหม่อีกครั้ง".to_string() } else { format!("ลองโหลดผ่านเซิร์ฟเวอร์สำรอง ({})", b1.trim_start_matches("https://")) }));
        dl(b1, 3).await.map_err(|e| e.prefixed_if(&nice))?;
    }
    let size = std::fs::metadata(&full)?.len();
    let info = if is_mod_jar(&f.path) { let p = full.clone(); tokio::task::spawn_blocking(move || jar_info(&p)).await.unwrap_or_default() } else { Default::default() };
    sh.cache.lock().unwrap().insert(f.path.clone(), FileEntry { sha1: f.sha1.clone(), size, ids: info.ids, name: info.name, ..Default::default() });
    sh.got.lock().unwrap().insert(f.path.clone(), f.size);
    *sh.count.lock().unwrap() += 1;
    ctx.ok(format!("✓ {nice}"));
    sh.save(inst_id);
    Ok(())
}

pub fn remove_local(inst_id: &str, rel: &str) -> Result<()> {
    vault::remove(inst_id, rel);
    let f = paths::inside(&paths::instance_dir(inst_id), rel)?;
    for p in [off_path(&f), f] {
        match std::fs::remove_file(&p) { Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()), _ => {} }
    }
    let mut st = state::read(inst_id);
    st.files.remove(rel);
    state::write(inst_id, &st)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn mod_jars() {
        assert!(is_mod_jar("mods/Essential.JAR"));
        assert!(!is_mod_jar("config/x.jar"));
        assert!(!is_mod_jar("mods/sub.toml"));
    }
}

#[cfg(test)]
mod send_check {
    fn is_send<T: Send>(_: &T) {}
    #[allow(dead_code, unreachable_code, unused_variables, clippy::diverging_sub_expression)]
    fn futures_are_send() {
        let ctx: crate::report::Ctx = unimplemented!();
        let acc: super::Account = unimplemented!();
        let tok: super::TokenFn = unimplemented!();
        is_send(&super::sync_files(&ctx, &acc, tok, "x", &[], super::SyncOpts::default()));
        let o: crate::game::LaunchOpts = unimplemented!();
        is_send(&crate::game::prepare(&ctx, &o));
        is_send(&crate::java::resolve(&ctx, None, None, None));
        is_send(&crate::auth::session());
        is_send(&crate::custom::import_mrpack(&ctx, std::path::Path::new("x"), &Default::default()));
        is_send(&crate::custom::import_pack(&ctx, std::path::Path::new("x")));
        let io: crate::extras::InstallOpts = unimplemented!();
        is_send(&crate::extras::install(&io, "v", 0));
    }
}

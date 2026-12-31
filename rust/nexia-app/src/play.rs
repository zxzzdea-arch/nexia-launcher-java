//! รายการ instance, กดเล่น, ดูเกมที่เปิด, จัดการมอด, ซ่อมมอด
use crate::background;
use crate::state::{asset_of, err, now_ms, Game, Nx, UiReporter, R};
use nexia_core::game::{self, Auth, InstanceSpec, LaunchOpts};
use nexia_core::report::Ctx;
use nexia_core::sync::{self, Account, RemoteFile, SyncOpts, TokenFn};
use nexia_core::{api, auth, crypto, custom, extras, paths, settings, state, vault};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::Manager;

fn ce(e: nexia_core::Error) -> String { e.message }
fn enc(s: &str) -> String { url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20") }

async fn session() -> Result<auth::Session, String> {
    auth::session().await.map_err(|e| if e.message.contains("LOGIN_REQUIRED") { "LOGIN_REQUIRED".to_string() } else { e.message })
}
fn token_fn() -> TokenFn { Arc::new(|| Box::pin(auth::token())) }

/// error ที่ดูเหมือนแอนตี้ไวรัสบล็อก → ติด [AV] ให้หน้าจอขึ้นวิธีแก้
pub fn av_tag(m: String) -> String {
    let l = m.to_lowercase();
    if m.contains("[AV]") { return m; }
    if ["os error 5)", "os error 32)", "os error 225)", "access is denied", "virus", "unwanted", "operation not permitted", "ไฟล์ถูกล็อก", "ไฟล์ถูกใช้งานอยู่"].iter().any(|k| l.contains(k)) { return format!("{m} [AV]"); }
    m
}

// ---------------- รายการ ----------------
pub async fn list(nx: &Arc<Nx>) -> R {
    let acc = auth::read_account().ok_or("NO_ACCOUNT")?;
    let sess = session().await?;
    let mut data = match api::get(&acc.name, &acc.uuid, &sess.access_token, "/instances").await {
        Ok(d) => d,
        Err(e) if e.message.contains("NOT_WHITELISTED") => return Ok(json!({ "player": acc.name, "whitelisted": false, "instances": [] })),
        Err(e) => return Err(e.message),
    };
    data["whitelisted"] = json!(true);
    let st = settings::get();
    if let Some(list) = data["instances"].as_array_mut() {
        for i in list.iter_mut() {
            let id = i["id"].as_str().unwrap_or("").to_string();
            let ls = state::read(&id);
            i["installed"] = json!(ls.version > 0);
            i["needsUpdate"] = json!(Some(ls.version) != i["version"].as_i64());
            i["lastPlayed"] = json!(ls.last_played.unwrap_or(0));
            i["ram"] = json!(settings::ram_for(&st, &id, i["ram_mb"].as_u64().unwrap_or(4096) as u32));
            i["running"] = json!(nx.busy.lock().unwrap().contains(&id));
            if let Some(u) = i["banner_url"].as_str().map(String::from) { i["banner_src"] = json!(u); if let Some(local) = cached_video(nx, &u) { i["banner_url"] = json!(local); } }
            nx.p.lock().unwrap().insts.insert(id, i.clone());
        }
    }
    nx.update_presence();
    Ok(data)
}

pub async fn manifest(id: &str) -> R {
    let s = session().await?;
    api::get(&s.name, &s.uuid, &s.access_token, &format!("/instances/{}/manifest", enc(id))).await.map_err(ce)
}

/// แบนเนอร์วิดีโอ: โหลดเก็บในเครื่องครั้งเดียว ครั้งต่อไปเปิดจากไฟล์ทันที (เก็บไม่เกิน ~400MB)
fn cached_video(nx: &Arc<Nx>, url: &str) -> Option<String> {
    if !url.starts_with("https://") || !(url.contains("?t=video") || url.contains("&t=video")) { return None; }
    let dir = paths::nexia_root().join("cache").join("media");
    let key = crypto::sha1_hex(url.as_bytes())[..24].to_string();
    for ext in ["mp4", "webm"] { let f = dir.join(format!("{key}.{ext}")); if f.exists() { return Some(asset_of(&f) + "?t=video"); } }
    static JOBS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
    if JOBS.lock().unwrap().contains(&key) { return None; }
    JOBS.lock().unwrap().push(key.clone());
    let (nx, url) = (nx.clone(), url.to_string());
    tauri::async_runtime::spawn(async move {
        let r: Result<(), String> = async {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let tmp = dir.join(format!("{key}.dl"));
            nexia_core::download::download(&url, &tmp, nexia_core::download::Opts { label: "แบนเนอร์วิดีโอ".into(), retries: 3, cipher: nexia_core::download::Cipher::None, ..Default::default() }).await.map_err(ce)?;
            let head = std::fs::read(&tmp).map(|b| b[..b.len().min(8)].to_vec()).unwrap_or_default();
            let ext = if head.len() == 8 && &head[4..8] == b"ftyp" { "mp4" } else if head.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) { "webm" } else { let _ = std::fs::remove_file(&tmp); return Ok(()) };
            std::fs::rename(&tmp, dir.join(format!("{key}.{ext}"))).map_err(|e| e.to_string())?;
            let mut all: Vec<(PathBuf, u64, std::time::SystemTime)> = std::fs::read_dir(&dir).into_iter().flatten().flatten()
                .filter(|e| { let n = e.file_name().to_string_lossy().to_string(); n.ends_with(".mp4") || n.ends_with(".webm") })
                .filter_map(|e| { let m = e.metadata().ok()?; Some((e.path(), m.len(), m.modified().ok()?)) }).collect();
            let mut total: u64 = all.iter().map(|x| x.1).sum();
            all.sort_by_key(|x| x.2);
            for (p, sz, _) in all { if total < 400 * 1048576 { break; } if p.file_name().map(|n| n.to_string_lossy().starts_with(&key)).unwrap_or(false) { continue; } let _ = std::fs::remove_file(p); total -= sz; }
            nx.send("media:ready", Value::Null);
            Ok(())
        }.await;
        let _ = r;
        JOBS.lock().unwrap().retain(|k| k != &key);
    });
    None
}

// ---------------- กดเล่น ----------------
pub async fn play(nx: &Arc<Nx>, id: String) -> R {
    if nx.busy.lock().unwrap().contains(&id) { return Ok(Value::Null); }
    if !nx.games.lock().unwrap().is_empty() { return err("มีเกมเปิดอยู่แล้ว — ปิดเกมเดิมก่อน"); }
    nx.busy.lock().unwrap().insert(id.clone());
    let ctx = Ctx::new(Arc::new(UiReporter { nx: nx.clone(), id: Some(id.clone()), ch: "progress" }));
    nx.preps.lock().unwrap().insert(id.clone(), ctx.cancel.clone());
    let r = play_inner(nx, &id, &ctx).await;
    nx.preps.lock().unwrap().remove(&id);
    nx.busy.lock().unwrap().remove(&id);
    nx.p.lock().unwrap().prep = None;
    nx.update_presence();
    match r {
        Ok(()) => Ok(Value::Null),
        Err(m) => {
            if !nx.games.lock().unwrap().contains_key(&id) { vault::wipe(&paths::instance_dir(&id)); }
            background::reveal(nx); // กด X ระหว่างเตรียมเกมแล้วเปิดไม่ได้ → ต้องเห็นว่าเพราะอะไร
            if ctx.cancelled() || m == "CANCELLED" { nx.log("ยกเลิกแล้ว", "warn", Some(&id)); return err("CANCELLED"); }
            if m == "LOGIN_REQUIRED" { return err(m); }
            let m = av_tag(m);
            nx.log(format!("✗ {m}"), "error", Some(&id));
            if m.contains("[AV]") { nx.log("ⓘ ไฟล์ถูกโปรแกรมกันไวรัสบล็อก — กด \"เพิ่มข้อยกเว้น Windows Defender\" ในหน้าต่างที่ขึ้นมา หรือในตั้งค่า", "warn", Some(&id)); }
            err(m)
        }
    }
}

async fn play_inner(nx: &Arc<Nx>, id: &str, ctx: &Ctx) -> Result<(), String> {
    let st = settings::get();
    let lg = |m: String, lv: &str| nx.log(m, lv, Some(id));
    lg(format!("── เริ่มเตรียม {id} ──"), "info");
    ctx.progress("auth", "กำลังยืนยันบัญชี Microsoft...", None);
    let sess = session().await?;
    let auth_ = Auth { name: sess.name.clone(), uuid: sess.uuid.clone(), access_token: sess.access_token.clone(), xuid: sess.xuid.clone(), client_token: None };
    let game_dir = paths::instance_dir(id);
    let java_path = settings::java_for(&st, id);
    let extra_args = st["javaArgs"].as_str().filter(|x| !x.trim().is_empty()).map(String::from);
    let version = nx.app.package_info().version.to_string();

    if custom::is_custom(id) {
        let m = custom::get(id).map_err(ce)?;
        lg(format!("{} (Custom): Minecraft {} {} {}", m.name, m.mc_version, m.loader, m.loader_version), "info");
        let _ = custom::sync_extras(id);
        let spec = InstanceSpec { mc_version: m.mc_version.clone(), loader: Some(m.loader.clone()), loader_version: Some(m.loader_version.clone()) };
        let o = LaunchOpts { inst: &spec, game_dir: game_dir.clone(), auth: auth_, ram_mb: settings::ram_for(&st, id, m.ram_mb), java_path, extra_args, app_version: version };
        let p = game::prepare(ctx, &o).await.map_err(ce)?;
        for w in game::scan_mods(&game_dir, &m.mc_version) { lg(format!("⚠ {w}"), "warn"); }
        ctx.check().map_err(ce)?;
        let child = game::spawn(&p).map_err(ce)?;
        custom::touch(id);
        attach(nx, id, child, game_dir, &st);
        return Ok(());
    }

    ctx.progress("fetch", "กำลังดึงข้อมูลจากเซิร์ฟเวอร์...", None);
    let man = api::get(&sess.name, &sess.uuid, &sess.access_token, &format!("/instances/{}/manifest", enc(id))).await.map_err(ce)?;
    let inst = &man["instance"];
    let files: Vec<RemoteFile> = serde_json::from_value(man["files"].clone()).map_err(|_| "รายการไฟล์จากเซิร์ฟเวอร์ไม่ถูกต้อง".to_string())?;
    let wm = man["wm"].as_str().map(String::from);
    let (mcv, loader, lv) = (inst["mc_version"].as_str().unwrap_or("").to_string(), inst["loader"].as_str().unwrap_or("").to_string(), inst["loader_version"].as_str().unwrap_or("").to_string());
    lg(format!("{}: Minecraft {mcv} {loader} {lv} · {} ไฟล์ · v{}", inst["name"].as_str().unwrap_or(id), files.len(), inst["version"]), "info");
    let disabled = settings::disabled_mods(&st, id);
    let acc = Account { name: sess.name.clone(), uuid: sess.uuid.clone() };
    let n = sync::sync_files(ctx, &acc, token_fn(), id, &files, SyncOpts { skip: disabled.clone(), game_running: false, version: inst["version"].as_i64() }).await.map_err(ce)?;
    if n > 0 { lg(format!("อัปเดตไฟล์ instance {n} ไฟล์"), "ok"); }
    let spec = InstanceSpec { mc_version: mcv.clone(), loader: Some(loader), loader_version: Some(lv) };
    let o = LaunchOpts { inst: &spec, game_dir: game_dir.clone(), auth: auth_, ram_mb: settings::ram_for(&st, id, inst["ram_mb"].as_u64().unwrap_or(4096) as u32), java_path, extra_args, app_version: version };
    let p = game::prepare(ctx, &o).await.map_err(ce)?;
    // มอด: ถอดจากห้องนิรภัยลง mods/ ชื่อสุ่ม (ทำตอนท้ายสุด ก่อนเปิดเกมทันที)
    let (rels, warn) = sync::mod_plan(id, &files, &disabled);
    for w in warn { lg(format!("⚠ {w}"), "warn"); }
    if !disabled.is_empty() { lg(format!("ปิดใช้งานไว้ {} มอด", disabled.len()), "info"); }
    ctx.progress("mods", format!("กำลังเตรียมมอด 0/{}...", rels.len()), Some(0.0));
    let (id2, gd, ctx2) = (id.to_string(), game_dir.clone(), ctx.clone());
    let mat = tokio::task::spawn_blocking(move || vault::materialize(&id2, &gd, &rels, wm.as_deref(), |i, t| ctx2.progress("mods", format!("กำลังเตรียมมอด {i}/{t}..."), Some(i as f64 / t.max(1) as f64)))).await.map_err(|e| e.to_string())?.map_err(ce)?;
    if !mat.blocked.is_empty() && mat.bad.is_empty() {
        vault::wipe(&game_dir);
        let names: Vec<&str> = mat.blocked.iter().take(3).map(|r| r.rsplit('/').next().unwrap_or(r)).collect();
        return err(format!("โปรแกรมกันไวรัสบล็อกไฟล์มอด {} ไฟล์ ({}) [AV]", mat.blocked.len(), names.join(", ")));
    }
    if !mat.bad.is_empty() {
        vault::wipe(&game_dir);
        for rel in &mat.bad { let _ = sync::remove_local(id, rel); }
        let names: Vec<&str> = mat.bad.iter().take(3).map(|r| r.rsplit('/').next().unwrap_or(r)).collect();
        return err(format!("ไฟล์มอดเสีย {} ไฟล์ ({}) — กดเล่นอีกครั้งเพื่อโหลดเฉพาะไฟล์นั้น", mat.bad.len(), names.join(", ")));
    }
    let extra = extras::materialize(&game_dir, &|l| lg(l.to_string(), "warn")).map_err(ce)?;
    if !extra.is_empty() { lg(format!("มอดเสริม (คลังเสริม) {} ตัว", extra.len()), "info"); }
    for w in game::scan_mods(&game_dir, &mcv).into_iter().filter(|w| w.contains("มอดซ้ำ")) { lg(format!("⚠ {w}"), "warn"); }
    if ctx.cancelled() { return err("CANCELLED"); }
    let child = game::spawn(&p).map_err(ce)?;
    attach(nx, id, child, game_dir, &st);
    Ok(())
}

fn word(l: &str, w: &str) -> bool {
    l.match_indices(w).any(|(i, _)| {
        let before = l[..i].chars().last().map(|c| !c.is_alphanumeric()).unwrap_or(true);
        let after = l[i + w.len()..].chars().next().map(|c| !c.is_alphanumeric()).unwrap_or(true);
        before && after
    })
}
fn is_err_line(l: &str) -> bool {
    word(l, "ERROR") || word(l, "FATAL") || l.contains("Exception") || l.contains("Caused by") || l.to_lowercase().contains("mixin apply failed") || l.to_lowercase().contains("missing or unsupported mandatory")
}
fn secret(l: &str) -> bool { let x = l.to_lowercase(); x.contains("accesstoken") || x.contains("access_token") || x.contains("--uuid") || x.contains("bearer ") }

/// ผูกกับเกมที่เปิดแล้ว: ส่ง output ไปหน้าจอ, ซ่อนมอดตอนถึงเมนู, ดูแลตอนปิด/แครช
fn attach(nx: &Arc<Nx>, id: &str, mut child: tokio::process::Child, game_dir: PathBuf, st: &Value) {
    use tokio::io::AsyncBufReadExt;
    let since = now_ms();
    let pid = child.id().unwrap_or(0);
    nx.games.lock().unwrap().insert(id.to_string(), Game { pid, since });
    if !custom::is_custom(id) { let mut s = state::read(id); s.last_played = Some(since); let _ = state::write(id, &s); }
    let tail = Arc::new(std::sync::Mutex::new(std::collections::VecDeque::<String>::new()));
    let hidden = Arc::new(AtomicBool::new(custom::is_custom(id)));
    let mut readers = vec![];
    for out in [child.stdout.take().map(|x| Box::new(x) as Box<dyn tokio::io::AsyncRead + Unpin + Send>), child.stderr.take().map(|x| Box::new(x) as _)].into_iter().flatten() {
        let (nx, id, tail, hidden, gd) = (nx.clone(), id.to_string(), tail.clone(), hidden.clone(), game_dir.clone());
        readers.push(tauri::async_runtime::spawn(async move {
            let mut lines = tokio::io::BufReader::new(out).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                // เกมถึงหน้าเมนูแล้ว → ซ่อนไฟล์มอดที่ถอดไว้
                if !hidden.load(Ordering::Relaxed) && (l.contains("Sound engine started") || (l.contains("Created: ") && l.contains("minecraft:textures/atlas/blocks"))) {
                    hidden.store(true, Ordering::Relaxed);
                    let (nx, id, gd) = (nx.clone(), id.clone(), gd.clone());
                    tauri::async_runtime::spawn(async move { tokio::time::sleep(Duration::from_secs(3)).await; if nx.games.lock().unwrap().contains_key(&id) { let n = vault::hide_loaded(&gd); if n > 0 { nx.log(format!("🔒 ซ่อนไฟล์มอดแล้ว {n} ไฟล์"), "info", Some(&id)); } } });
                }
                if l.trim().is_empty() || secret(&l) { continue; }
                { let mut t = tail.lock().unwrap(); t.push_back(l.clone()); if t.len() > 80 { t.pop_front(); } }
                nx.send("gameout", json!({ "id": id, "line": l }));
                if is_err_line(&l) { nx.log(format!("[game] {}", l.chars().take(400).collect::<String>()), "error", Some(&id)); }
            }
        }));
    }
    let (nx2, id2) = (nx.clone(), id.to_string());
    tauri::async_runtime::spawn(async move {
        let code = child.wait().await.ok().and_then(|s| s.code());
        for r in readers { let _ = r.await; }
        nx2.games.lock().unwrap().remove(&id2);
        { let gd = game_dir.clone(); tauri::async_runtime::spawn(async move { tokio::time::sleep(Duration::from_millis(1500)).await; vault::wipe(&gd); }); }
        let secs = (now_ms() - since) / 1000;
        if code == Some(0) { nx2.log(format!("เกมปิดแล้ว (เล่น {} นาที)", secs / 60), "ok", Some(&id2)); }
        else {
            let c = game::crash_info(&game_dir, since);
            nx2.log(format!("✗ เกมปิดตัวผิดปกติ (exit code {}) หลังเปิด {secs} วิ", code.map(|c| c.to_string()).unwrap_or("?".into())), "error", Some(&id2));
            if let Some(d) = &c.description { nx2.log(format!("สาเหตุ: {d}{}", c.cause.as_ref().map(|x| format!(" — {x}")).unwrap_or_default()), "error", Some(&id2)); }
            if let Some(r) = &c.report { nx2.log(format!("Crash report: {r}"), "warn", Some(&id2)); }
            if let Some(h) = &c.hs { nx2.log(format!("Java แครช: {h}"), "warn", Some(&id2)); }
            if c.report.is_none() { let t: Vec<String> = tail.lock().unwrap().iter().cloned().collect(); for l in t.iter().skip(t.len().saturating_sub(25)) { nx2.log(format!("  {}", l.chars().take(300).collect::<String>()), "warn", Some(&id2)); } }
            nx2.send("game:crash", json!({ "id": id2, "code": code, "description": c.description.unwrap_or_default(), "report": c.report.unwrap_or_default() }));
            if let Some(w) = nx2.app.get_webview_window("main") { if w.is_minimized().unwrap_or(false) { let _ = w.unminimize(); } }
            background::reveal(&nx2);
        }
        nx2.set_playing(None);
        background::game_ended(&nx2);
    });
    nx.set_playing(Some(id));
    background::brand::start(nx, id, pid);
    nx.log("✓ เปิด Minecraft แล้ว — Forge โหลดมอดอาจใช้เวลา 1-3 นาที", "ok", Some(id));
    if st["minimizeOnPlay"].as_bool().unwrap_or(true) {
        let app = nx.app.clone();
        tauri::async_runtime::spawn(async move { tokio::time::sleep(Duration::from_millis(2500)).await; if background::is_hidden() { return; } if let Some(w) = app.get_webview_window("main") { let _ = w.minimize(); } });
    }
}

// ---------------- มอดในเครื่อง ----------------
pub fn mods_local(nx: &Arc<Nx>, id: &str) -> R {
    let running = nx.is_active(id);
    if custom::is_custom(id) {
        let (_, files, disabled) = custom::files(id).map_err(ce)?;
        let mut info = serde_json::Map::new();
        for f in files.iter().filter(|f| f.path.starts_with("mods/") && f.path.to_lowercase().ends_with(".jar") && !f.path[5..].contains('/')) {
            let full = paths::instance_dir(id).join(format!("{}{}", f.path, if disabled.contains(&f.path) { ".disabled" } else { "" }));
            if let Ok(b) = std::fs::read(full) { info.insert(f.path.clone(), serde_json::to_value(vault::mod_info(&b)).unwrap_or_default()); }
        }
        return Ok(json!({ "info": info, "disabled": disabled, "running": running }));
    }
    let st = state::read(id);
    let info: serde_json::Map<String, Value> = st.files.iter().filter(|(_, c)| c.v > 0).map(|(p, c)| (p.clone(), json!({ "ids": c.ids, "name": c.name.clone().unwrap_or_default() }))).collect();
    Ok(json!({ "info": info, "disabled": settings::disabled_mods(&settings::get(), id), "running": running }))
}
fn set_disabled(id: &str, rel: &str, off: bool) -> Result<(), String> {
    let mut d = settings::get()["disabledMods"].as_object().cloned().unwrap_or_default();
    let mut set: Vec<String> = d.get(id).and_then(|v| v.as_array()).into_iter().flatten().filter_map(|x| x.as_str().map(String::from)).collect();
    set.retain(|x| x != rel);
    if off { set.push(rel.to_string()); }
    d.insert(id.to_string(), json!(set));
    settings::set(json!({ "disabledMods": d }).as_object().unwrap()).map_err(ce)?;
    Ok(())
}
pub fn mods_toggle(nx: &Arc<Nx>, id: &str, rel: &str, on: bool) -> R {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if custom::is_custom(id) {
        if rel.starts_with("mods/") && nx.is_active(id) { return err("ปิดเกมก่อนแล้วค่อยเปิด/ปิดมอด"); }
        custom::toggle(id, rel, on).map_err(ce)?;
        return Ok(Value::Null);
    }
    if nx.is_active(id) { return err("ปิดเกมก่อนแล้วค่อยเปิด/ปิดมอด"); }
    set_disabled(id, rel, !on)?;
    nx.log(format!("{}ใช้งานมอด {name}", if on { "เปิด" } else { "ปิด" }), "info", Some(id));
    Ok(Value::Null)
}
pub fn mods_delete(nx: &Arc<Nx>, id: &str, rel: &str) -> R {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if custom::is_custom(id) {
        if rel.starts_with("mods/") && nx.is_active(id) { return err("ปิดเกมก่อนแล้วค่อยลบมอด"); }
        custom::del(id, rel).map_err(ce)?;
        nx.log(format!("ลบ {name}"), "warn", Some(id));
        return Ok(Value::Null);
    }
    if nx.is_active(id) { return err("ปิดเกมก่อนแล้วค่อยลบมอด"); }
    sync::remove_local(id, rel).map_err(ce)?;
    set_disabled(id, rel, true)?;
    nx.log(format!("ลบมอด {name} ออกจากเครื่อง (เปิดใช้งานใหม่ = โหลดกลับมา)"), "warn", Some(id));
    Ok(Value::Null)
}

pub fn not_busy_mod(nx: &Arc<Nx>, id: &str, project: &str, what: &str) -> Result<(), String> {
    let x = extras::read_list(&paths::instance_dir(id)).into_iter().find(|i| i.project == project);
    if (x.is_none() || x.map(|x| x.kind == "mod").unwrap_or(false)) && nx.is_active(id) { return err(format!("ปิดเกมก่อนแล้วค่อย{what}")); }
    Ok(())
}

pub async fn extras_install(nx: &Arc<Nx>, id: String, version: String, inst: extras::InstRef) -> R {
    let running = nx.is_active(&id);
    let dir = paths::instance_dir(&id);
    let mut have: Vec<String> = vec![];
    if custom::is_custom(&id) {
        for e in std::fs::read_dir(dir.join("mods")).into_iter().flatten().flatten() {
            let n = e.file_name().to_string_lossy().to_lowercase();
            if n.ends_with(".jar") || n.ends_with(".jar.disabled") { if let Ok(b) = std::fs::read(e.path()) { have.extend(vault::mod_info(&b).ids); } }
        }
    } else { have = state::read(&id).files.values().flat_map(|c| c.ids.clone()).collect(); }
    let (nx2, id2) = (nx.clone(), id.clone());
    let log = move |l: &str| nx2.log(l, if l.starts_with('✓') { "ok" } else if l.starts_with('⚠') { "warn" } else { "info" }, Some(&id2));
    let o = extras::InstallOpts { game_dir: &dir, inst: &inst, have_ids: &have, no_mods: running, no_deps: false, log: &log };
    let (_, added) = extras::install(&o, &version, 0).await.map_err(|e| av_tag(e.message))?;
    Ok(json!(added))
}

/// ไฟล์ที่ผู้เล่นลากมาวาง / เลือกเอง → ลงเป็นของเสริม (instance เซิร์ฟ: อยู่ครบหลังแอดมินอัปเดต)
pub fn mods_add(nx: &Arc<Nx>, id: &str, files: Vec<(String, Vec<u8>)>) -> R {
    let running = nx.is_active(id);
    let dir = paths::instance_dir(id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut have: Vec<String> = vec![];
    if custom::is_custom(id) {
        for e in std::fs::read_dir(dir.join("mods")).into_iter().flatten().flatten() {
            let n = e.file_name().to_string_lossy().to_lowercase();
            if n.ends_with(".jar") || n.ends_with(".jar.disabled") { if let Ok(b) = std::fs::read(e.path()) { have.extend(vault::mod_info(&b).ids); } }
        }
    } else {
        have = state::read(id).files.values().flat_map(|c| c.ids.clone()).collect();
        have.extend(extras::read_list(&dir).into_iter().flat_map(|x| x.ids));
    }
    let (mut added, mut errors) = (vec![], vec![]);
    for (name, b) in files {
        if running && name.to_lowercase().ends_with(".jar") { errors.push(format!("{name}: ปิดเกมก่อนแล้วค่อยลงมอด")); continue; }
        match extras::add_local(&dir, &name, &b, &have) {
            Ok(x) => { have.extend(x.ids.clone()); nx.log(format!("✓ ลงไฟล์ของคุณ: {} ({})", x.title, x.file), "ok", Some(id)); added.push(json!({ "title": x.title, "kind": x.kind })); }
            Err(e) => errors.push(e.to_string()),
        }
    }
    Ok(json!({ "added": added, "errors": errors }))
}

// ---------------- ซ่อมมอด ----------------
pub async fn repair(nx: &Arc<Nx>, id: String) -> R {
    if custom::is_custom(&id) { return err("instance Custom ไม่ต้องซ่อม — มอดเป็นไฟล์ในเครื่องคุณเอง"); }
    if nx.is_active(&id) { return err("ปิดเกม/รอโหลดเสร็จก่อนแล้วค่อยซ่อม"); }
    nx.busy.lock().unwrap().insert(id.clone());
    let rep = Arc::new(UiReporter { nx: nx.clone(), id: Some(id.clone()), ch: "repair:progress" });
    let ctx = Ctx::new(rep.clone());
    let r: R = async {
        let lg = |m: String, lv: &str| nx.log(m, lv, Some(&id));
        lg("── ซ่อมมอด ──".into(), "info");
        ctx.progress("repair", "กำลังยืนยันบัญชี...", None);
        let s = session().await?;
        let man = api::get(&s.name, &s.uuid, &s.access_token, &format!("/instances/{}/manifest", enc(&id))).await.map_err(ce)?;
        let files: Vec<RemoteFile> = serde_json::from_value(man["files"].clone()).map_err(|e| e.to_string())?;
        let gd = paths::instance_dir(&id);
        vault::wipe(&gd);
        let mods: Vec<&RemoteFile> = files.iter().filter(|f| sync::is_vaulted(&f.path)).collect();
        let mut bad = 0;
        for (i, f) in mods.iter().enumerate() {
            ctx.progress("repair", format!("กำลังตรวจมอด {}/{}", i + 1, mods.len()), Some((i + 1) as f64 / mods.len() as f64 * 0.5));
            let ok = vault::has(&id, &f.path, f.size) && vault::sha1_of(&id, &f.path).ok().as_deref() == Some(f.sha1.as_str());
            if !ok { bad += 1; lg(format!("✗ มอดเสีย/หาย: {}", f.path.rsplit('/').next().unwrap_or("")), "warn"); let _ = sync::remove_local(&id, &f.path); }
        }
        let skip: HashSet<String> = files.iter().filter(|f| !sync::is_vaulted(&f.path)).map(|f| f.path.clone()).collect();
        let half = Arc::new(HalfReporter(rep.clone()));
        let ctx2 = Ctx { rep: half, cancel: ctx.cancel.clone() };
        let n = sync::sync_files(&ctx2, &Account { name: s.name.clone(), uuid: s.uuid.clone() }, token_fn(), &id, &files, SyncOpts { skip, game_running: false, version: None }).await.map_err(ce)?;
        let (list, _) = extras::state(&gd, &files.iter().map(|f| f.path.clone()).collect::<Vec<_>>());
        let lost: Vec<String> = list.iter().filter(|x| x.missing == Some(true)).map(|x| x.title.clone()).collect();
        lg(if bad > 0 { format!("ซ่อมแล้ว: โหลดมอดใหม่ {n} ไฟล์") } else { format!("มอดครบทั้ง {} ตัว ไม่มีไฟล์เสีย", mods.len()) }, "ok");
        Ok(json!({ "checked": mods.len(), "bad": bad, "fixed": n, "lostExtras": lost }))
    }.await;
    nx.busy.lock().unwrap().remove(&id);
    nx.send("repair:progress", json!({ "id": id, "done": true }));
    r
}
/// ช่วงโหลดตอนซ่อม: แสดงเป็นครึ่งหลังของแถบ
struct HalfReporter(Arc<UiReporter>);
impl nexia_core::report::Reporter for HalfReporter {
    fn progress(&self, p: nexia_core::report::Progress) { if p.stage == "download" { self.0.progress(nexia_core::report::Progress { percent: Some(0.5 + p.percent.unwrap_or(0.0) * 0.5), ..p }); } }
    fn log(&self, l: &str, lv: nexia_core::report::Level) { self.0.log(l, lv) }
}

#[allow(dead_code)]
fn _unused(_: &Path) {}

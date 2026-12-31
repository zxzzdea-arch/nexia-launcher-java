//! Nexia Launcher (Tauri) — หน้าจอเดิม + แกน Rust (nexia-core)
//! หน้าจอเรียก window.nexia.xxx() → shim ส่งเป็น call("ช่อง", [args]) → dispatch() ที่นี่ (ชื่อช่องเดียวกับ Electron)
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod background;
mod extra;
mod play;
mod state;
mod updater;

use base64::Engine;
use nexia_core::{auth, custom, extras, java, paths, settings, vault};
use serde_json::{json, Value};
use state::{err, Nx, R};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

const DISCORD_CLIENT_ID: &str = "1576193089763156208";

#[tauri::command]
async fn call(app: AppHandle, ch: String, args: Vec<Value>) -> Result<Value, String> {
    let nx = app.state::<Arc<Nx>>().inner().clone();
    dispatch(&nx, &ch, &args).await
}

fn a(args: &[Value], i: usize) -> &Value { args.get(i).unwrap_or(&Value::Null) }
fn s(args: &[Value], i: usize) -> String { match a(args, i) { Value::String(x) => x.clone(), Value::Null => String::new(), v => v.to_string() } }
fn b(args: &[Value], i: usize) -> bool { a(args, i).as_bool().unwrap_or(false) || a(args, i).as_u64().map(|x| x > 0).unwrap_or(false) }
/// ArrayBuffer จาก shim มาเป็น {__b64}
fn bytes(v: &Value) -> Vec<u8> { v["__b64"].as_str().and_then(|x| base64::engine::general_purpose::STANDARD.decode(x).ok()).unwrap_or_default() }
fn ok() -> R { Ok(Value::Null) }
fn to<T: serde::Serialize>(v: T) -> R { serde_json::to_value(v).map_err(|e| e.to_string()) }
fn ce(e: nexia_core::Error) -> String { e.message }

/// id ของ instance ที่ส่งมาจากหน้าจอ — กัน path แปลก ๆ
pub fn valid_id(id: &str) -> bool {
    custom::is_custom(id) || (!id.is_empty() && id.len() <= 41 && id.bytes().next().map(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).unwrap_or(false) && id.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'))
}
fn id_arg(args: &[Value], i: usize) -> Result<String, String> { let id = s(args, i); if valid_id(&id) { Ok(id) } else { err("instance ไม่ถูกต้อง") } }

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> { tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string()) }

async fn dispatch(nx: &Arc<Nx>, ch: &str, args: &[Value]) -> R {
    let app = &nx.app;
    match ch {
        // ---------- หน้าต่าง ----------
        "win" => {
            let w = app.get_webview_window("main").ok_or("no window")?;
            match s(args, 0).as_str() {
                "min" => { let _ = w.minimize(); }
                "max" => { if w.is_maximized().unwrap_or(false) { let _ = w.unmaximize(); } else { let _ = w.maximize(); } }
                "close" => { let _ = w.close(); }
                "quit" => { app.exit(0); }
                _ => {}
            }
            ok()
        }
        "system:info" => {
            let mut sys = sysinfo::System::new();
            sys.refresh_memory();
            Ok(json!({ "discordReady": nx.presence.configured, "totalRam": sys.total_memory() / 1048576, "freeRam": sys.available_memory() / 1048576,
                "version": app.package_info().version.to_string(), "dataDir": paths::nexia_root() }))
        }
        // ---------- ตั้งค่า ----------
        "settings:get" => Ok(settings::get()),
        "settings:set" => {
            let patch = a(args, 0).as_object().cloned().unwrap_or_default();
            settings::set(&patch).map_err(ce)?;
            if let Some(on) = patch.get("discordRpc").and_then(|v| v.as_bool()) { nx.presence.set_enabled(on); if on { nx.update_presence(); } }
            Ok(json!(true))
        }
        "settings:pickJava" => {
            let app2 = app.clone();
            let Some(f) = blocking(move || { let d = app2.dialog().file(); if cfg!(windows) { d.set_title("เลือก java.exe หรือ javaw.exe").add_filter("Java", &["exe"]) } else { d.set_title("เลือกไฟล์ java (เช่น /usr/lib/jvm/.../bin/java)") }.blocking_pick_file() }).await? else { return Ok(json!("")) };
            let p = java::to_javaw(&f.into_path().map_err(|e| e.to_string())?);
            let t = java::probe(&p, Duration::from_secs(15)).await;
            if !t.ok { return err(format!("ไฟล์นี้เปิด Java ไม่ได้: {}", t.error.unwrap_or_default())); }
            Ok(json!(p))
        }
        // ---------- Java ----------
        "java:detect" => to(java::detect(false).await),
        "java:test" => {
            let p = java::probe(Path::new(&s(args, 0)), Duration::from_secs(15)).await;
            Ok(json!({ "ok": p.ok, "version": p.version, "major": p.major, "arch": p.arch, "error": p.error }))
        }
        "java:reinstall" => {
            if nx.any_active() { return err("ปิดเกมก่อนแล้วค่อยติดตั้ง Java ใหม่"); }
            let _ = std::fs::remove_dir_all(java::runtime_dir());
            nx.log("ลบ Java ของ Nexia แล้ว — จะโหลดใหม่ตอนกดเล่นครั้งถัดไป", "warn", None);
            ok()
        }
        "java:setOverride" => {
            let (id, p) = (id_arg(args, 0)?, s(args, 1));
            let mut o = settings::get()["javaOverrides"].as_object().cloned().unwrap_or_default();
            if p.is_empty() { o.remove(&id); } else { o.insert(id, json!(p)); }
            settings::set(json!({ "javaOverrides": o }).as_object().unwrap()).map_err(ce)?;
            ok()
        }
        "instances:clear" => {
            let id = id_arg(args, 0)?;
            if custom::is_custom(&id) { return err("ใช้ปุ่มลบ instance แทน"); }
            if nx.is_active(&id) { return err("ปิดเกม/รอโหลดเสร็จก่อนแล้วค่อยล้าง"); }
            vault::remove_all(&id);
            let dir = paths::instance_dir(&id);
            blocking(move || std::fs::remove_dir_all(dir)).await?.ok();
            let mut d = settings::get()["disabledMods"].as_object().cloned().unwrap_or_default();
            d.remove(&id);
            settings::set(json!({ "disabledMods": d }).as_object().unwrap()).map_err(ce)?;
            nx.log("ล้าง instance แล้ว — กดเล่นเพื่อโหลดใหม่ทั้งหมด", "warn", Some(&id));
            ok()
        }
        "content:watch" => { let id = s(args, 0); Ok(json!(nx.watch_content(if valid_id(&id) { Some(id) } else { None }))) }
        "open:path" => {
            let p = s(args, 0);
            let target = if p == "data" { paths::nexia_root() } else if valid_id(&p) { paths::instance_dir(&p) } else { return err("path ไม่ถูกต้อง") };
            open_dir(app, target)
        }
        "open:crash" => open_dir(app, paths::instance_dir(&id_arg(args, 0)?).join("crash-reports")),
        "open:url" => {
            let u = s(args, 0);
            if u.starts_with("https://") && u.len() < 2048 { let _ = app.opener().open_url(&u, None::<&str>); }
            ok()
        }
        // ---------- บัญชี ----------
        "skin:get" => extra::skin().await,
        "account:get" => Ok(json!({ "current": auth::read_account() })),
        "account:login" => {
            let acc = extra::login_window(app).await?;
            nx.log(format!("เข้าสู่ระบบเป็น {}", acc.name), "ok", None);
            to(acc)
        }
        "account:logout" => { auth::logout(); nx.log("ออกจากระบบ", "info", None); ok() }
        // ---------- instance ----------
        "instances:list" => play::list(nx).await,
        "instances:manifest" => {
            let id = id_arg(args, 0)?;
            if custom::is_custom(&id) {
                let (m, files, disabled) = custom::files(&id).map_err(ce)?;
                return Ok(json!({ "instance": m, "files": files, "disabled": disabled }));
            }
            play::manifest(&id).await
        }
        "instances:play" => play::play(nx, id_arg(args, 0)?).await,
        "game:kill" => Ok(json!(nx.kill(&id_arg(args, 0)?))),
        "game:running" => Ok(json!(nx.p.lock().unwrap().playing.as_ref().map(|x| x.0.clone()))),
        "presence:view" => {
            let v = a(args, 0);
            { let mut p = nx.p.lock().unwrap(); p.view = v["view"].as_str().unwrap_or("home").to_string(); p.id = v["id"].as_str().map(String::from); }
            nx.update_presence();
            ok()
        }
        "net:test" => extra::net_test(nx).await,
        "av:exclude" => extra::av_exclude(nx).await,
        "av:path" => Ok(json!(paths::nexia_root())),
        // ---------- มอดในเครื่อง ----------
        "mods:local" => play::mods_local(nx, &id_arg(args, 0)?),
        "mods:toggle" => play::mods_toggle(nx, &id_arg(args, 0)?, &s(args, 1), b(args, 2)),
        "mods:delete" => play::mods_delete(nx, &id_arg(args, 0)?, &s(args, 1)),
        "mods:repair" => play::repair(nx, id_arg(args, 0)?).await,
        // ---------- คลังของเสริม ----------
        "extras:search" => {
            let o = a(args, 0);
            extras::search(o["kind"].as_str().unwrap_or(""), &o["query"].as_str().unwrap_or("").chars().take(200).collect::<String>(), &inst_ref(&o["inst"]), o["offset"].as_u64().unwrap_or(0) as u32).await.map_err(ce)
        }
        "extras:versions" => { let o = a(args, 0); extras::versions(o["id"].as_str().unwrap_or(""), o["kind"].as_str().unwrap_or(""), &inst_ref(&o["inst"])).await.map_err(ce) }
        "extras:state" => {
            let id = id_arg(args, 0)?;
            let admin: Vec<String> = a(args, 1).as_array().into_iter().flatten().filter_map(|x| x.as_str().map(String::from)).collect();
            let (list, loose) = extras::state(&paths::instance_dir(&id), &admin);
            Ok(json!({ "list": list, "loose": loose }))
        }
        "extras:install" => play::extras_install(nx, id_arg(args, 0)?, s(args, 1), inst_ref(a(args, 2))).await,
        "extras:toggle" => {
            let (id, project) = (id_arg(args, 0)?, s(args, 1));
            play::not_busy_mod(nx, &id, &project, "เปิด/ปิดมอด")?;
            extras::set_enabled(&paths::instance_dir(&id), &project, b(args, 2)).map_err(ce)?;
            ok()
        }
        "extras:remove" => {
            let (id, project) = (id_arg(args, 0)?, s(args, 1));
            play::not_busy_mod(nx, &id, &project, "ลบมอด")?;
            extras::remove(&paths::instance_dir(&id), &project).map_err(ce)?;
            nx.log("ลบของเสริมออกแล้ว", "warn", Some(&id));
            ok()
        }
        "extras:openFolder" => open_dir(app, paths::instance_dir(&id_arg(args, 0)?).join(if s(args, 1) == "shader" { "shaderpacks" } else { "resourcepacks" })),
        // ---------- instance ของฉัน (Custom) ----------
        "custom:list" => { let l = nx.refresh_custom(); nx.update_presence(); Ok(json!(l)) }
        "custom:create" => {
            let m = custom::create(&serde_json::from_value(a(args, 0).clone()).unwrap_or_default()).map_err(ce)?;
            nx.log(format!("สร้าง instance {} (Custom)", m.name), "ok", Some(&m.id));
            nx.refresh_custom();
            to(m)
        }
        "custom:update" => { let m = custom::update(&id_arg(args, 0)?, &serde_json::from_value(a(args, 1).clone()).unwrap_or_default()).map_err(ce)?; nx.refresh_custom(); to(m) }
        "custom:setVideo" => {
            let id = id_arg(args, 0)?;
            let (buf, mime) = (bytes(a(args, 1)), s(args, 2));
            let r = blocking(move || custom::set_video(&id, &buf, &mime)).await?.map_err(ce)?;
            nx.refresh_custom();
            Ok(json!(state::asset_url(&r)))
        }
        "custom:setImage" => { let r = custom::set_image(&id_arg(args, 0)?, s(args, 1) == "banner", &s(args, 2)).map_err(ce)?; nx.refresh_custom(); Ok(json!(r)) }
        "custom:delete" => {
            let id = id_arg(args, 0)?;
            if nx.is_active(&id) { return err("ปิดเกมก่อนแล้วค่อยลบ instance"); }
            let id2 = id.clone();
            blocking(move || custom::remove(&id2)).await?.map_err(ce)?;
            let st = settings::get();
            let mut r = st["ramOverrides"].as_object().cloned().unwrap_or_default();
            let mut j = st["javaOverrides"].as_object().cloned().unwrap_or_default();
            r.remove(&id); j.remove(&id);
            settings::set(json!({ "ramOverrides": r, "javaOverrides": j }).as_object().unwrap()).map_err(ce)?;
            nx.refresh_custom();
            nx.log("ลบ instance Custom แล้ว", "warn", None);
            ok()
        }
        "custom:mcVersions" => to(custom::mc_versions(b(args, 0)).await.map_err(ce)?),
        "custom:loaderVersions" => to(custom::loader_versions(&s(args, 0), &s(args, 1)).await.map_err(ce)?),
        // ลากไฟล์มาวาง: [{name, data:{__b64}}] · เลือกไฟล์: เปิดหน้าต่างเลือก
        // ประกาศจากแอดมิน (ไม่ต้องล็อกอิน) — เก็บไว้ 60 วิ กันถามถี่
        "news:list" => {
            static NEWS: std::sync::Mutex<Option<(std::time::Instant, Value)>> = std::sync::Mutex::new(None);
            if !b(args, 0) { if let Some((t, v)) = NEWS.lock().unwrap().as_ref() { if t.elapsed() < std::time::Duration::from_secs(60) { return Ok(v.clone()); } } }
            let base = nexia_core::api::base(false).await;
            let v: Value = async { nexia_core::download::client().get(format!("{base}/api/news")).timeout(std::time::Duration::from_secs(12)).send().await?.error_for_status()?.json::<Value>().await }.await.map_err(|e: reqwest::Error| format!("โหลดประกาศไม่ได้ ({e})"))?;
            *NEWS.lock().unwrap() = Some((std::time::Instant::now(), v.clone()));
            Ok(v)
        }
        "mods:addBytes" => {
            let id = id_arg(args, 0)?;
            let list: Vec<(String, Vec<u8>)> = a(args, 1).as_array().into_iter().flatten().take(50)
                .filter_map(|f| { let b = bytes(&f["data"]); if b.is_empty() { return None; } Some((f["name"].as_str()?.chars().take(180).collect::<String>(), b)) }).collect();
            let nx2 = nx.clone();
            blocking(move || play::mods_add(&nx2, &id, list)).await?
        }
        "mods:addFiles" => {
            let id = id_arg(args, 0)?;
            let app2 = app.clone();
            let files = blocking(move || app2.dialog().file().set_title("เพิ่มมอด / shader / resource pack").add_filter("มอด / Shader / Resource pack", &["jar", "zip"]).blocking_pick_files()).await?.unwrap_or_default();
            let mut list = vec![];
            for f in files.into_iter().filter_map(|f| f.into_path().ok()).take(50) {
                let name = f.file_name().map(|x| x.to_string_lossy().to_string()).unwrap_or_default();
                match std::fs::read(&f) { Ok(b) => list.push((name, b)), Err(e) => return Err(format!("{name}: เปิดไฟล์ไม่ได้ ({e})")) }
            }
            if list.is_empty() { return Ok(json!({ "added": [], "errors": [] })); }
            let nx2 = nx.clone();
            blocking(move || play::mods_add(&nx2, &id, list)).await?
        }
        "custom:addFiles" => {
            let id = id_arg(args, 0)?;
            let app2 = app.clone();
            let files = blocking(move || app2.dialog().file().set_title("เพิ่มไฟล์มอด / resource pack").add_filter("มอด / Resource pack", &["jar", "zip"]).blocking_pick_files()).await?.unwrap_or_default();
            let paths: Vec<PathBuf> = files.into_iter().filter_map(|f| f.into_path().ok()).collect();
            if paths.is_empty() { return Ok(json!(0)); }
            Ok(json!(blocking(move || custom::add_files(&id, &paths)).await?.map_err(ce)?))
        }
        "custom:export" => extra::export(nx, id_arg(args, 0)?, a(args, 1).clone()).await,
        "custom:import" => extra::import(nx, s(args, 0)).await,
        "custom:pending" => Ok(json!(nx.pending_packs.lock().unwrap().clone())),
        "pack:search" => { let o = a(args, 0); extras::search_packs(&o["query"].as_str().unwrap_or("").chars().take(200).collect::<String>(), o["offset"].as_u64().unwrap_or(0) as u32).await.map_err(ce) }
        "pack:versions" => extras::pack_versions(&s(args, 0)).await.map_err(ce),
        "pack:install" => extra::pack_install(nx, Some(s(args, 0)), None).await,
        "pack:file" => {
            let app2 = app.clone();
            let Some(f) = blocking(move || app2.dialog().file().set_title("เลือกไฟล์มอดแพค (.mrpack)").add_filter("Modrinth Modpack", &["mrpack"]).blocking_pick_file()).await? else { return ok() };
            extra::pack_install(nx, None, Some(f.into_path().map_err(|e| e.to_string())?)).await
        }
        // ---------- รูปในเกม ----------
        "shots:list" => extra::shots_list(id_arg(args, 0)?).await,
        "shots:full" => extra::shot_full(id_arg(args, 0)?, s(args, 1)).await,
        "shots:save" => extra::shots_save(nx, id_arg(args, 0)?, a(args, 1).clone()).await,
        "shots:copy" => extra::shot_copy(nx, id_arg(args, 0)?, s(args, 1)).await,
        "shots:delete" => { let f = extra::shot_path(&id_arg(args, 0)?, &s(args, 1))?; blocking(move || trash::delete(f)).await?.map_err(|e| e.to_string())?; ok() }
        "shots:folder" => open_dir(app, paths::instance_dir(&id_arg(args, 0)?).join("screenshots")),
        "shots:show" => { let f = extra::shot_path(&id_arg(args, 0)?, &s(args, 1))?; let _ = app.opener().reveal_item_in_dir(f); ok() }
        // ---------- log ----------
        "logs:launcher" => Ok(json!(nx.launcher_log.lock().unwrap().iter().cloned().collect::<Vec<_>>())),
        "logs:game:start" => { nx.tail_start(id_arg(args, 0)?); ok() }
        "logs:game:stop" => { nx.tail_stop(); ok() }
        // ---------- อัปเดต ----------
        "updater:state" => Ok(nx.upd.lock().unwrap().clone()),
        "updater:check" => updater::check_now(nx).await,
        "updater:download" => updater::download(nx).await,
        "updater:install" => updater::install(nx),
        "test:report" => {
            let Ok(f) = std::env::var("NEXIA_SELFTEST") else { return err("ไม่รู้จักคำสั่ง test:report") };
            let r = a(args, 0);
            let _ = std::fs::write(&f, serde_json::to_vec_pretty(r).unwrap_or_default());
            let fails = r["fail"].as_array().map(|x| x.len()).unwrap_or(1);
            let app = app.clone();
            tauri::async_runtime::spawn(async move { tokio::time::sleep(Duration::from_millis(300)).await; app.exit(if fails == 0 { 0 } else { 1 }); });
            ok()
        }
        _ => err(format!("ไม่รู้จักคำสั่ง {ch}")),
    }
}

fn inst_ref(o: &Value) -> extras::InstRef {
    extras::InstRef { mc_version: o["mc_version"].as_str().unwrap_or("").chars().take(20).collect(), loader: o["loader"].as_str().map(|l| l.chars().take(20).collect()) }
}

fn open_dir(app: &AppHandle, d: PathBuf) -> R {
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    let _ = app.opener().open_path(d.to_string_lossy(), None::<&str>);
    ok()
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            background::show(app);
            app.state::<Arc<Nx>>().offer_packs(&argv);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![call])
        .setup(|app| {
            let h = app.handle().clone();
            let nx = tauri::async_runtime::block_on(async { Nx::new(h.clone(), DISCORD_CLIENT_ID) });
            app.manage(nx.clone());
            let w = app.get_webview_window("main").unwrap();
            #[cfg(windows)]
            if let Err(e) = background::tray::build(&h) { nx.log(format!("สร้างไอคอนข้างนาฬิกาไม่ได้: {e}"), "warn", None); }
            {
                let (nx, w2) = (nx.clone(), w.clone());
                w.on_window_event(move |e| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = e { if background::on_close(&nx) { api.prevent_close(); } }
                    if let tauri::WindowEvent::Resized(_) = e {
                        let m = w2.is_maximized().unwrap_or(false);
                        if nx.maximized.swap(m, std::sync::atomic::Ordering::Relaxed) != m { nx.send("maximized", json!(m)); }
                    }
                });
            }
            nx.offer_packs(&std::env::args().collect::<Vec<_>>());
            nx.presence.set_enabled(settings::get()["discordRpc"].as_bool().unwrap_or(true));
            nx.update_presence();
            nx.log(format!("Nexia Launcher v{} (Rust) — {} {}, RAM {} GB", h.package_info().version, sysinfo::System::name().unwrap_or_default(), sysinfo::System::os_version().unwrap_or_default(),
                { let mut s = sysinfo::System::new(); s.refresh_memory(); (s.total_memory() as f64 / 1073741824.0).round() }), "info", None);
            state::start_background(nx.clone());
            updater::start(nx.clone());
            Ok(())
        })
        .on_page_load(|w, p| {
            if p.event() == tauri::webview::PageLoadEvent::Finished {
                let w = w.clone();
                // ให้หน้าจอวาด splash ก่อนแล้วค่อยโชว์หน้าต่าง (กันจอขาวแวบ)
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    if let Some(win) = w.app_handle().get_webview_window("main") {
                        let _ = win.show();
                        if std::env::var("NEXIA_SELFTEST").is_ok() { let _ = win.eval(include_str!("selftest.js")); }
                    }
                    let nx = w.app_handle().state::<Arc<Nx>>().inner().clone();
                    let u = nx.upd.lock().unwrap().clone();
                    if u["state"] != "idle" { tokio::time::sleep(Duration::from_millis(1200)).await; nx.send("updater", u); }
                });
            }
        })
        .build(tauri::generate_context!())
        .expect("เปิด Nexia Launcher ไม่ได้")
        .run(|app, e| {
            if let tauri::RunEvent::Exit = e { background::brand::stop(); app.state::<Arc<Nx>>().presence.set_enabled(false); }
        });
}

#[allow(dead_code)]
fn _emit_check(app: &AppHandle) { let _ = app.emit("nx", json!({})); }

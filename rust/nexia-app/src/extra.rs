//! ล็อกอิน, สกิน, ทดสอบเน็ต, แอนตี้ไวรัส, .nxpack/.mrpack, รูปในเกม
use crate::state::{err, Nx, UiReporter, R};
use base64::Engine;
use nexia_core::report::Ctx;
use nexia_core::{api, auth, custom, extras, paths};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

fn ce(e: nexia_core::Error) -> String { e.message }
fn b64(b: &[u8]) -> String { base64::engine::general_purpose::STANDARD.encode(b) }

// ---------------- ล็อกอิน Microsoft (หน้าต่างของแอปเอง) ----------------
pub async fn login_window(app: &AppHandle) -> Result<auth::Account, String> {
    if let Some(w) = app.get_webview_window("login") { let _ = w.set_focus(); return err("หน้าต่างเข้าสู่ระบบเปิดอยู่แล้ว"); }
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
    let tx = Arc::new(std::sync::Mutex::new(Some(tx)));
    let (t1, t2) = (tx.clone(), tx.clone());
    let url = auth::authorize_url().parse().map_err(|_| "ลิงก์ล็อกอินไม่ถูกต้อง")?;
    let mut wb = WebviewWindowBuilder::new(app, "login", WebviewUrl::External(url));
    if let Some(main) = app.get_webview_window("main") { wb = wb.parent(&main).map_err(|e| e.to_string())?; }
    let w = wb
        .title("เข้าสู่ระบบ Microsoft").inner_size(500.0, 680.0).resizable(false).center()
        .on_navigation(move |u| {
            if let Some(r) = auth::code_from_redirect(u.as_str()) { if let Some(tx) = t1.lock().unwrap().take() { let _ = tx.send(r); } return false; }
            // อยู่ในเว็บของ Microsoft เท่านั้น
            u.scheme() == "https" && u.host_str().map(|h| h.ends_with("live.com") || h.ends_with("microsoft.com") || h.ends_with("microsoftonline.com") || h.ends_with("xboxlive.com") || h.ends_with("msauth.net") || h.ends_with("msftauth.net") || h.ends_with("xbox.com") || h.ends_with("bing.com") || h.ends_with("office.com") || h.ends_with("live.net")).unwrap_or(false)
        })
        .build().map_err(|e| format!("เปิดหน้าต่างเข้าสู่ระบบไม่ได้: {e}"))?;
    w.on_window_event(move |e| if let tauri::WindowEvent::Destroyed = e { if let Some(tx) = t2.lock().unwrap().take() { let _ = tx.send(Err("ปิดหน้าต่างเข้าสู่ระบบก่อนเสร็จ".into())); } });
    let r = rx.await.unwrap_or_else(|_| Err("ปิดหน้าต่างเข้าสู่ระบบก่อนเสร็จ".into()));
    if let Some(w) = app.get_webview_window("login") { let _ = w.destroy(); }
    let code = r?;
    auth::login_with_code(&code).await.map_err(ce)
}

// ---------------- สกินจาก Mojang ----------------
pub async fn skin() -> R {
    let Some(acc) = auth::read_account() else { return Ok(Value::Null) };
    let uuid = acc.uuid.replace('-', "").to_lowercase();
    if uuid.len() != 32 || !uuid.bytes().all(|c| c.is_ascii_hexdigit()) { return Ok(Value::Null); }
    let c = nexia_core::download::client();
    let r = c.get(format!("https://sessionserver.mojang.com/session/minecraft/profile/{uuid}?unsigned=true")).timeout(Duration::from_secs(12)).send().await.map_err(|e| e.to_string())?;
    if !r.status().is_success() { return err(format!("ดึงโปรไฟล์จาก Mojang ไม่ได้ ({})", r.status().as_u16())); }
    let j: Value = r.json().await.map_err(|e| e.to_string())?;
    let Some(tp) = j["properties"].as_array().and_then(|a| a.iter().find(|x| x["name"] == "textures")) else { return Ok(json!({ "skin": null })) };
    let tx: Value = base64::engine::general_purpose::STANDARD.decode(tp["value"].as_str().unwrap_or("")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let png = |u: Option<&str>| {
        let u = u.map(|u| u.replacen("http://", "https://", 1));
        async move {
            let u = u?;
            let rest = u.strip_prefix("https://textures.minecraft.net/texture/")?;
            if rest.is_empty() || !rest.bytes().all(|c| c.is_ascii_hexdigit()) { return None; }
            let b = c.get(&u).timeout(Duration::from_secs(12)).send().await.ok()?.bytes().await.ok()?;
            (b.len() < 2_000_000 && b.starts_with(&[0x89, 0x50, 0x4e, 0x47])).then(|| format!("data:image/png;base64,{}", b64(&b)))
        }
    };
    let t = &tx["textures"];
    Ok(json!({ "skin": png(t["SKIN"]["url"].as_str()).await, "slim": t["SKIN"]["metadata"]["model"] == "slim", "cape": png(t["CAPE"]["url"].as_str()).await }))
}

// ---------------- ทดสอบการเชื่อมต่อ ----------------
pub async fn net_test(nx: &Arc<Nx>) -> R {
    let t: [(&str, &str, bool); 15] = [
        ("เซิร์ฟเวอร์ Nexia (หลัก)", "https://nexia-launcher-api.zxzzdea.workers.dev/api/latest", true),
        ("เซิร์ฟเวอร์ Nexia (สำรอง)", "https://nexiateam.site/api/latest", true),
        ("ล็อกอิน Microsoft", "https://login.live.com/", false),
        ("Xbox Live", "https://user.auth.xboxlive.com/", false),
        ("Minecraft (ข้อมูลเวอร์ชัน)", "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json", true),
        ("Minecraft (libraries)", "https://libraries.minecraft.net/", false),
        ("Minecraft (assets)", "https://resources.download.minecraft.net/", false),
        ("Forge", "https://maven.minecraftforge.net/", false),
        ("NeoForge", "https://maven.neoforged.net/", false),
        ("Fabric", "https://meta.fabricmc.net/v2/versions/loader", true),
        ("Modrinth", "https://api.modrinth.com/v2/", true),
        ("Modrinth (ไฟล์)", "https://cdn.modrinth.com/", false),
        ("Java (Adoptium)", "https://api.adoptium.net/v3/info/available_releases", true),
        ("Java (Azul)", "https://api.azul.com/metadata/v1/zulu/packages/?page_size=1", true),
        ("Discord", "https://discord.com/api/v10/gateway", true),
    ];
    let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).timeout(Duration::from_secs(10)).user_agent("NexiaLauncher").build().map_err(|e| e.to_string())?;
    let futs = t.iter().map(|(name, url, need)| { let c = client.clone(); async move {
        let t0 = Instant::now();
        let host = url::Url::parse(url).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_default();
        match c.get(*url).send().await {
            Ok(r) => { let s = r.status().as_u16(); let _ = r.bytes().await; let ok = if *need { (200..300).contains(&s) } else { s < 500 || s == 503 }; json!({ "name": name, "host": host, "ok": ok, "ms": t0.elapsed().as_millis() as u64, "err": if ok { String::new() } else { format!("HTTP {s}") } }) }
            Err(e) => json!({ "name": name, "host": host, "ok": false, "ms": t0.elapsed().as_millis() as u64, "err": nexia_core::error::net_reason(&e) }),
        }
    } });
    let res: Vec<Value> = futures_util::future::join_all(futs).await;
    let mut speed = Value::Null;
    let b = api::base(true).await;
    if let Ok(l) = async { nexia_core::download::client().get(format!("{b}/api/latest")).timeout(Duration::from_secs(10)).send().await?.json::<Value>().await }.await {
        if let Some(exe) = l["exe"].as_str() {
            let t0 = Instant::now();
            if let Ok(r) = nexia_core::download::client().get(format!("{b}/dl/{}", url::form_urlencoded::byte_serialize(exe.as_bytes()).collect::<String>())).header("Range", "bytes=0-2097151").timeout(Duration::from_secs(30)).send().await {
                if let Ok(by) = r.bytes().await { speed = json!({ "mbps": by.len() as f64 / 1048576.0 / t0.elapsed().as_secs_f64().max(0.001), "via": b.trim_start_matches("https://") }); }
            }
        }
    }
    for x in &res { nx.log(format!("[ทดสอบเน็ต] {} {} ({}) {}ms {}", if x["ok"] == true { "✓" } else { "✗" }, x["name"].as_str().unwrap_or(""), x["host"].as_str().unwrap_or(""), x["ms"], x["err"].as_str().unwrap_or("")), if x["ok"] == true { "info" } else { "warn" }, None); }
    if let Some(m) = speed["mbps"].as_f64() { nx.log(format!("[ทดสอบเน็ต] ความเร็วโหลดจาก {}: {m:.2} MB/s", speed["via"].as_str().unwrap_or("")), "info", None); }
    Ok(json!({ "res": res, "speed": speed, "at": crate::state::now_ms() }))
}
// ---------------- Windows Defender ----------------
pub async fn av_exclude(nx: &Arc<Nx>) -> R {
    if !cfg!(windows) { return err("ใช้ได้เฉพาะ Windows"); }
    let dir = paths::nexia_root();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let d = dir.to_string_lossy().replace('\'', "''");
    let inner = format!("try {{ Add-MpPreference -ExclusionPath '{d}' -ErrorAction Stop; exit 0 }} catch {{ exit 2 }}");
    let utf16: Vec<u8> = inner.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let outer = format!("try {{ $p = Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','{}'; exit $p.ExitCode }} catch {{ exit 1223 }}", b64(&utf16));
    let mut c = tokio::process::Command::new("powershell.exe");
    c.args(["-NoProfile", "-NonInteractive", "-Command", &outer]);
    #[cfg(windows)]
    c.creation_flags(0x0800_0000);
    let code = c.status().await.map(|s| s.code().unwrap_or(-1)).unwrap_or(-1);
    if code == 1223 { return err("ยกเลิกการขอสิทธิ์ผู้ดูแล (UAC) — ต้องกด Yes ถึงจะเพิ่มได้"); }
    if code != 0 { return err("เพิ่มข้อยกเว้นใน Windows Defender ไม่ได้ — ถ้าใช้แอนตี้ไวรัสตัวอื่น ให้เพิ่มโฟลเดอร์นี้ในโปรแกรมนั้นเอง"); }
    nx.log(format!("เพิ่ม {} เป็นข้อยกเว้นของ Windows Defender แล้ว", dir.display()), "ok", None);
    Ok(json!(dir))
}

// ---------------- .nxpack / .mrpack ----------------
pub async fn export(nx: &Arc<Nx>, id: String, opt: Value) -> R {
    let m = custom::get(&id).map_err(ce)?;
    let safe: String = m.name.chars().map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c }).collect::<String>().trim().to_string();
    let app = nx.app.clone();
    let desk = app.path().desktop_dir().unwrap_or_default();
    let name = format!("{}.nxpack", if safe.is_empty() { "instance" } else { &safe });
    let Some(f) = tokio::task::spawn_blocking(move || app.dialog().file().set_title("ส่งออก .nxpack").set_directory(desk).set_file_name(name).add_filter("Nexia Pack", &["nxpack"]).blocking_save_file()).await.map_err(|e| e.to_string())? else { return Ok(Value::Null) };
    let dest = f.into_path().map_err(|e| e.to_string())?;
    let (d2, o) = (dest.clone(), custom::ExportOpts { saves: opt["saves"].as_bool().unwrap_or(false), options: opt["options"].as_bool().unwrap_or(false) });
    let id2 = id.clone();
    let (mods, size) = tokio::task::spawn_blocking(move || custom::export_pack(&id2, &d2, &o)).await.map_err(|e| e.to_string())?.map_err(ce)?;
    nx.log(format!("ส่งออก {} → {} ({:.1} MB)", m.name, dest.file_name().unwrap_or_default().to_string_lossy(), size as f64 / 1048576.0), "ok", Some(&id));
    let _ = nx.app.opener().reveal_item_in_dir(&dest);
    Ok(json!({ "file": dest, "mods": mods, "size": size }))
}

pub async fn import(nx: &Arc<Nx>, file: String) -> R {
    let file = if file.is_empty() {
        let app = nx.app.clone();
        let Some(f) = tokio::task::spawn_blocking(move || app.dialog().file().set_title("นำเข้า .nxpack").add_filter("Nexia Pack", &["nxpack", "zip"]).blocking_pick_file()).await.map_err(|e| e.to_string())? else { return Ok(Value::Null) };
        f.into_path().map_err(|e| e.to_string())?
    } else {
        if !nx.pending_packs.lock().unwrap().contains(&file) { return err("เปิดไฟล์นี้ไม่ได้"); }
        PathBuf::from(&file)
    };
    if !file.is_file() { return err("ไม่พบไฟล์"); }
    nx.pending_packs.lock().unwrap().retain(|f| Path::new(f) != file);
    let ctx = Ctx::new(Arc::new(UiReporter { nx: nx.clone(), id: None, ch: "custom:importProgress" }));
    nx.send("custom:importProgress", json!({ "text": "กำลังนำเข้า…" }));
    let r = custom::import_pack(&ctx, &file).await;
    nx.send("custom:importProgress", json!({ "done": true }));
    let m = r.map_err(|e| crate::play::av_tag(e.message))?;
    nx.refresh_custom();
    nx.log(format!("นำเข้า {} แล้ว", m.name), "ok", Some(&m.id));
    serde_json::to_value(m).map_err(|e| e.to_string())
}

pub async fn pack_install(nx: &Arc<Nx>, version: Option<String>, file: Option<PathBuf>) -> R {
    if nx.pack_busy.swap(true, Ordering::SeqCst) { return err("กำลังลงมอดแพคอื่นอยู่ — รอให้เสร็จก่อน"); }
    let ctx = Ctx::new(Arc::new(UiReporter { nx: nx.clone(), id: None, ch: "custom:importProgress" }));
    let r: R = async {
        nx.send("custom:importProgress", json!({ "text": "กำลังเตรียมมอดแพค…" }));
        let (path, meta, temp) = match (version, file) {
            (Some(v), _) => {
                nx.send("custom:importProgress", json!({ "text": "กำลังโหลดไฟล์มอดแพค…" }));
                let n2 = nx.clone();
                let log = move |l: &str| n2.log(l, "warn", None);
                let f = extras::fetch_pack(&v, &paths::nexia_root().join("cache").join("packs"), &log).await.map_err(ce)?;
                (f.file.clone(), custom::PackMeta { title: f.title, project: f.project, version: f.version, number: f.number }, true)
            }
            (None, Some(p)) => { let t = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default(); (p, custom::PackMeta { title: t, ..Default::default() }, false) }
            _ => return Ok(Value::Null),
        };
        let res = custom::import_mrpack(&ctx, &path, &meta).await;
        if temp { let _ = std::fs::remove_file(&path); }
        let (m, failed) = res.map_err(|e| crate::play::av_tag(e.message))?;
        nx.refresh_custom();
        nx.log(format!("ลงมอดแพค {} แล้ว{}", m.name, if failed.is_empty() { String::new() } else { format!(" — โหลดไม่สำเร็จ {} ไฟล์", failed.len()) }), if failed.is_empty() { "ok" } else { "warn" }, Some(&m.id));
        let mut v = serde_json::to_value(&m).map_err(|e| e.to_string())?;
        v["failed"] = json!(failed);
        Ok(v)
    }.await;
    nx.pack_busy.store(false, Ordering::SeqCst);
    nx.send("custom:importProgress", json!({ "done": true }));
    r
}

// ---------------- รูปในเกม ----------------
fn shot_dir(id: &str) -> PathBuf { paths::instance_dir(id).join("screenshots") }
pub fn shot_path(id: &str, name: &str) -> Result<PathBuf, String> {
    let l = name.to_lowercase();
    let ok = !name.is_empty() && name.chars().count() <= 200 && !name.starts_with('.') && !name.chars().any(|c| "\\/:*?\"<>|".contains(c)) && (l.ends_with(".png") || l.ends_with(".jpg") || l.ends_with(".jpeg"));
    if !ok { return err("ชื่อไฟล์ไม่ถูกต้อง"); }
    Ok(shot_dir(id).join(name))
}
fn data_url_jpeg(img: &image::DynamicImage, q: u8) -> Option<String> {
    let mut b = vec![];
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut b, q).encode_image(&img.to_rgb8()).ok()?;
    Some(format!("data:image/jpeg;base64,{}", b64(&b)))
}
pub async fn shots_list(id: String) -> R {
    tokio::task::spawn_blocking(move || {
        let mut v: Vec<(String, u64, u64, PathBuf)> = std::fs::read_dir(shot_dir(&id)).into_iter().flatten().flatten().filter_map(|e| {
            let n = e.file_name().to_string_lossy().to_string();
            let l = n.to_lowercase();
            if !(l.ends_with(".png") || l.ends_with(".jpg") || l.ends_with(".jpeg")) { return None; }
            let m = e.metadata().ok().filter(|m| m.is_file())?;
            let t = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64;
            Some((n, m.len(), t, e.path()))
        }).collect();
        v.sort_by(|a, b| b.2.cmp(&a.2));
        // รูปย่อเฉพาะ 120 รูปล่าสุด (เก็บ cache ไว้ ไม่ต้องย่อใหม่ทุกครั้ง)
        let cache = paths::nexia_root().join("cache").join("thumbs");
        let _ = std::fs::create_dir_all(&cache);
        Ok(json!(v.iter().enumerate().map(|(i, (n, size, mt, p))| {
            let mut thumb = String::new();
            if i < 120 {
                let key = nexia_core::crypto::sha1_hex(format!("{}|{mt}|{size}", p.display()).as_bytes());
                let cf = cache.join(format!("{}.jpg", &key[..24]));
                if let Ok(b) = std::fs::read(&cf) { thumb = format!("data:image/jpeg;base64,{}", b64(&b)); }
                else if let Ok(img) = image::open(p) {
                    let t = img.resize(360, 360 * img.height() / img.width().max(1), image::imageops::FilterType::Triangle);
                    if let Some(u) = data_url_jpeg(&t, 82) { if let Some(raw) = u.split(',').nth(1).and_then(|x| base64::engine::general_purpose::STANDARD.decode(x).ok()) { let _ = std::fs::write(&cf, raw); } thumb = u; }
                }
            }
            json!({ "name": n, "size": size, "mtime": mt, "thumb": thumb })
        }).collect::<Vec<_>>()))
    }).await.map_err(|e| e.to_string())?
}
pub async fn shot_full(id: String, name: String) -> R {
    let f = shot_path(&id, &name)?;
    tokio::task::spawn_blocking(move || {
        let b = std::fs::read(&f).map_err(|_| "เปิดรูปไม่ได้".to_string())?;
        let img = image::load_from_memory(&b).map_err(|_| "เปิดรูปไม่ได้".to_string())?;
        if img.width() <= 2560 { let mime = if name.to_lowercase().ends_with(".png") { "png" } else { "jpeg" }; return Ok(json!(format!("data:image/{mime};base64,{}", b64(&b)))); }
        let r = img.resize(2560, 2560 * img.height() / img.width(), image::imageops::FilterType::Lanczos3);
        Ok(json!(data_url_jpeg(&r, 92)))
    }).await.map_err(|e| e.to_string())?
}
pub async fn shots_save(nx: &Arc<Nx>, id: String, names: Value) -> R {
    let list: Vec<String> = match names { Value::Array(a) => a.into_iter().filter_map(|x| x.as_str().map(String::from)).collect(), Value::String(s) => vec![s], _ => vec![] };
    let files: Vec<PathBuf> = list.iter().map(|n| shot_path(&id, n)).collect::<Result<_, _>>()?;
    if files.is_empty() { return Ok(Value::Null); }
    let app = nx.app.clone();
    let pics = app.path().picture_dir().unwrap_or_default();
    if files.len() == 1 {
        let n = list[0].clone();
        let Some(f) = tokio::task::spawn_blocking(move || app.dialog().file().set_title("บันทึกรูป").set_directory(pics).set_file_name(n).add_filter("รูปภาพ", &["png", "jpg", "jpeg"]).blocking_save_file()).await.map_err(|e| e.to_string())? else { return Ok(Value::Null) };
        let dest = f.into_path().map_err(|e| e.to_string())?;
        std::fs::copy(&files[0], &dest).map_err(|e| e.to_string())?;
        return Ok(json!(dest));
    }
    let t = format!("เลือกโฟลเดอร์ที่จะบันทึก {} รูป", files.len());
    let Some(d) = tokio::task::spawn_blocking(move || app.dialog().file().set_title(t).set_directory(pics).blocking_pick_folder()).await.map_err(|e| e.to_string())? else { return Ok(Value::Null) };
    let d = d.into_path().map_err(|e| e.to_string())?;
    for (f, n) in files.iter().zip(&list) { std::fs::copy(f, d.join(n)).map_err(|e| e.to_string())?; }
    Ok(json!(d))
}
pub async fn shot_copy(nx: &Arc<Nx>, id: String, name: String) -> R {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    let f = shot_path(&id, &name)?;
    let img = tokio::task::spawn_blocking(move || image::open(f).map(|i| i.to_rgba8())).await.map_err(|e| e.to_string())?.map_err(|_| "เปิดรูปไม่ได้".to_string())?;
    let (w, h) = img.dimensions();
    nx.app.clipboard().write_image(&tauri::image::Image::new_owned(img.into_raw(), w, h)).map_err(|e| e.to_string())?;
    Ok(Value::Null)
}

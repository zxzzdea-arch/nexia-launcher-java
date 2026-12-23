//! อัปเดตตัวเอง: อ่าน /dl/latest.yml (รูปแบบเดียวกับที่ตัว Electron ใช้) → ถามผู้เล่น → โหลด → ตรวจ sha512 → ติดตั้งเงียบแล้วเปิดใหม่
use crate::state::{err, Nx, R};
use base64::Engine;
use nexia_core::download::{download as dl_file, Cipher, Opts};
use nexia_core::{api, Error};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq)]
pub struct Rel { pub version: String, pub path: String, pub sha512: String, pub size: Option<u64> }

/// วิธีที่ติดตั้งไว้บนเครื่องนี้ → เลือกไฟล์อัปเดตให้ตรง
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind { Exe, AppImage, Deb, Rpm }
impl Kind {
    pub fn ext(self) -> &'static str { match self { Kind::Exe => ".exe", Kind::AppImage => ".appimage", Kind::Deb => ".deb", Kind::Rpm => ".rpm" } }
    /// คีย์ใน latest-linux.yml (AppImage ใช้ path/sha512/size หลักเหมือน latest.yml)
    fn key(self) -> &'static str { match self { Kind::Deb => "deb", Kind::Rpm => "rpm", _ => "" } }
}
pub fn kind() -> Kind {
    if cfg!(windows) { return Kind::Exe; }
    if std::env::var_os("APPIMAGE").is_some() { return Kind::AppImage; }
    if std::path::Path::new("/usr/bin/dpkg").exists() { Kind::Deb } else if std::path::Path::new("/usr/bin/rpm").exists() { Kind::Rpm } else { Kind::AppImage }
}
fn yml_name() -> &'static str { if cfg!(windows) { "latest.yml" } else { "latest-linux.yml" } }

/// latest.yml แบบง่าย (electron-builder): version / path / sha512 / files[0].size
/// latest-linux.yml: เหมือนกัน (path = AppImage) + deb / debSha512 / debSize · rpm / rpmSha512 / rpmSize
pub fn parse_yml_for(t: &str, k: Kind) -> Option<Rel> {
    let get = |k: &str| t.lines().find_map(|l| l.trim_start_matches(['-', ' ']).strip_prefix(&format!("{k}:")).map(|v| v.trim().trim_matches(['\'', '"']).to_string()));
    let (path, sha512, size) = if k.key().is_empty() {
        (get("path").or_else(|| get("url"))?, get("sha512")?, get("size"))
    } else {
        (get(k.key())?, get(&format!("{}Sha512", k.key()))?, get(&format!("{}Size", k.key())))
    };
    if path.contains('/') || path.contains('\\') || path.contains("..") || !path.to_lowercase().ends_with(k.ext()) { return None; }
    Some(Rel { version: get("version")?, path, sha512, size: size.and_then(|s| s.parse().ok()) })
}
#[allow(dead_code)]
pub fn parse_yml(t: &str) -> Option<Rel> { parse_yml_for(t, Kind::Exe) }

fn ver(v: &str) -> [u64; 3] {
    let mut o = [0; 3];
    for (i, p) in v.trim_start_matches('v').split('-').next().unwrap_or("").split('.').take(3).enumerate() { o[i] = p.parse().unwrap_or(0); }
    o
}
pub fn newer(a: &str, b: &str) -> bool { ver(a) > ver(b) }

fn packaged() -> bool { !cfg!(debug_assertions) }
fn current(nx: &Nx) -> String { nx.app.package_info().version.to_string() }
fn set(nx: &Nx, patch: Value) {
    let u = { let mut u = nx.upd.lock().unwrap(); for (k, v) in patch.as_object().unwrap() { u[k] = v.clone(); } u.clone() };
    nx.send("updater", u);
}

async fn fetch_rel() -> Result<Rel, Error> {
    let b = api::base(false).await;
    let t = nexia_core::download::client().get(format!("{b}/dl/{}?t={}", yml_name(), crate::state::now_ms())).timeout(Duration::from_secs(15)).send().await?.text().await?;
    parse_yml_for(&t, kind()).ok_or_else(|| Error::msg(format!("{} ไม่ถูกต้อง (ยังไม่มีตัวอัปเดตสำหรับเครื่องนี้)", yml_name())))
}

async fn check(nx: &Arc<Nx>) -> Result<(), Error> {
    let st = nx.upd.lock().unwrap()["state"].as_str().unwrap_or("idle").to_string();
    if st == "downloading" || st == "ready" { return Ok(()); }
    let r = fetch_rel().await?;
    if newer(&r.version, &current(nx)) {
        if nx.upd.lock().unwrap()["version"] != json!(r.version) { nx.log(format!("พบเวอร์ชันใหม่ {}", r.version), "info", None); }
        set(nx, json!({ "state": "available", "version": r.version, "error": "" }));
    } else if st == "checking" { set(nx, json!({ "state": "idle" })); }
    Ok(())
}

pub fn start(nx: Arc<Nx>) {
    if !packaged() { return; }
    tauri::async_runtime::spawn(async move {
        loop {
            let _ = check(&nx).await;
            tokio::time::sleep(Duration::from_secs(30 * 60)).await;
        }
    });
}

pub async fn check_now(nx: &Arc<Nx>) -> R {
    let cur = current(nx);
    let (mut latest, mut date, mut error) = (Value::Null, Value::Null, String::new());
    let b = api::base(true).await;
    if cfg!(windows) {
        match async { nexia_core::download::client().get(format!("{b}/api/latest?t={}", crate::state::now_ms())).timeout(Duration::from_secs(15)).send().await?.error_for_status()?.json::<Value>().await }.await {
            Ok(j) => { latest = j["version"].clone(); date = j["date"].clone(); }
            Err(e) => error = format!("เช็กเวอร์ชันล่าสุดไม่ได้: {}", nexia_core::error::net_reason(&e)),
        }
    } else {
        match fetch_rel().await { Ok(r) => latest = json!(r.version), Err(e) => error = format!("เช็กเวอร์ชันล่าสุดไม่ได้: {}", e.message) }
    }
    if packaged() { if let Err(e) = check(nx).await { if error.is_empty() { error = e.message; } } }
    let nw = latest.as_str().map(|l| newer(l, &cur)).unwrap_or(false);
    Ok(json!({ "current": cur, "latest": latest, "date": date, "newer": nw, "packaged": packaged(), "error": error, "state": nx.upd.lock().unwrap().clone() }))
}

fn installer_path(r: &Rel) -> PathBuf { std::env::temp_dir().join("nexia-update").join(&r.path) }

pub async fn download(nx: &Arc<Nx>) -> R {
    if !packaged() { return err("อัปเดตได้เฉพาะตัวที่ติดตั้งแล้ว"); }
    let r = fetch_rel().await.map_err(|e| e.message)?;
    if !newer(&r.version, &current(nx)) { return err("ใช้เวอร์ชันล่าสุดอยู่แล้ว — อัปย้อนเวอร์ชันไม่ได้"); }
    set(nx, json!({ "state": "downloading", "percent": 0, "installNow": true, "error": "", "version": r.version }));
    let res: Result<(), String> = async {
        let b = api::base(false).await;
        let dest = installer_path(&r);
        let total = r.size;
        let n2 = nx.clone();
        let t0 = std::time::Instant::now();
        let on = move |n: u64| { let pct = total.map(|t| n as f64 / t as f64 * 100.0).unwrap_or(0.0); set(&n2, json!({ "state": "downloading", "percent": pct, "transferred": n, "total": total, "bps": n as f64 / t0.elapsed().as_secs_f64().max(0.1) })); };
        let n3 = nx.clone();
        let log = move |m: &str| n3.log(m, "warn", None);
        dl_file(&format!("{b}/dl/{}", url::form_urlencoded::byte_serialize(r.path.as_bytes()).collect::<String>().replace('+', "%20")), &dest,
            Opts { size: r.size, label: "ตัวอัปเดต".into(), retries: 5, cipher: Cipher::None, on_bytes: Some(&on), log: Some(&log), ..Default::default() }).await.map_err(|e| e.message)?;
        // ตรวจว่าไฟล์ตรงกับที่เซิร์ฟเวอร์ประกาศ (sha512 base64 แบบ electron-builder)
        let d2 = dest.clone();
        let got = tokio::task::spawn_blocking(move || -> std::io::Result<String> {
            use sha2::{Digest, Sha512};
            let mut h = Sha512::new();
            std::io::copy(&mut std::fs::File::open(d2)?, &mut h)?;
            Ok(base64::engine::general_purpose::STANDARD.encode(h.finalize()))
        }).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())?;
        if got != r.sha512 { let _ = std::fs::remove_file(&dest); return Err("ไฟล์อัปเดตไม่ตรงกับเซิร์ฟเวอร์ (sha512) — ลองใหม่อีกครั้ง".into()); }
        Ok(())
    }.await;
    match res {
        Ok(()) => {
            set(nx, json!({ "state": "ready", "percent": 100 }));
            if nx.games.lock().unwrap().is_empty() { let n = nx.clone(); tauri::async_runtime::spawn(async move { tokio::time::sleep(Duration::from_millis(900)).await; let _ = install(&n); }); }
            Ok(Value::Null)
        }
        Err(e) => { nx.log(format!("อัปเดตไม่สำเร็จ: {e}"), "warn", None); set(nx, json!({ "state": "error", "error": e })); err(e) }
    }
}

/// ติดตั้งเงียบ (/S) แล้วเปิดแอปใหม่ — เกมที่เปิดอยู่ไม่โดนปิด
/// Linux: AppImage = เขียนทับไฟล์เดิมแล้วเปิดใหม่ · deb/rpm = ขอสิทธิ์ (pkexec) ติดตั้ง ถ้าไม่ได้ก็เปิดด้วยตัวติดตั้งของระบบ
/// เปิดตัวใหม่หลังตัวเก่าปิดแล้ว (รอ 1.5 วิ กัน single-instance ส่งกลับไปตัวเก่า)
#[cfg(unix)]
fn relaunch(exe: &std::path::Path) -> Result<(), String> {
    std::process::Command::new("sh").args(["-c", "sleep 1.5; exec \"$0\" --force-run", &exe.to_string_lossy()])
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
        .spawn().map(|_| ()).map_err(|e| e.to_string())
}

pub fn install(nx: &Arc<Nx>) -> R {
    let v = nx.upd.lock().unwrap()["version"].as_str().unwrap_or("").to_string();
    let ext = kind().ext();
    let Some(f) = std::fs::read_dir(std::env::temp_dir().join("nexia-update")).ok().into_iter().flatten().flatten().map(|e| e.path()).find(|p| p.to_string_lossy().contains(&v) && p.to_string_lossy().to_lowercase().ends_with(ext)) else { return err("ยังไม่ได้โหลดตัวอัปเดต") };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // cmd /C "<...>" : cmd ตัดเครื่องหมายคำพูดตัวแรก/ตัวสุดท้ายออก จึงครอบอีกชั้น
        let cmd = format!("\"\"{}\" /S --force-run\"", f.display());
        std::process::Command::new("cmd").arg("/C").raw_arg(cmd).creation_flags(0x0800_0000).spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        match kind() {
            Kind::AppImage => {
                let target = std::env::var_os("APPIMAGE").map(PathBuf::from).ok_or("ไม่พบไฟล์ AppImage ที่เปิดอยู่")?;
                let tmp = target.with_extension("new");
                std::fs::copy(&f, &tmp).map_err(|e| format!("เขียนไฟล์อัปเดตไม่ได้ ({e}) — ย้าย AppImage ไปไว้โฟลเดอร์ที่เขียนได้ เช่น ~/Applications"))?;
                std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
                std::fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
                relaunch(&target)?;
            }
            k => {
                let (tool, args): (&str, Vec<&str>) = if k == Kind::Deb { ("dpkg", vec!["-i"]) } else { ("rpm", vec!["-U", "--force"]) };
                let ok = std::process::Command::new("pkexec").arg(tool).args(&args).arg(&f).status().map(|s| s.success()).unwrap_or(false);
                if !ok {
                    // ไม่มี pkexec / ผู้เล่นกดยกเลิก → เปิดไฟล์ด้วยตัวติดตั้งของระบบ (Software / Discover) ให้กดติดตั้งเอง
                    use tauri_plugin_opener::OpenerExt;
                    let _ = nx.app.opener().open_path(f.to_string_lossy(), None::<&str>);
                    set(nx, json!({ "state": "available", "error": "เปิดตัวติดตั้งของระบบแล้ว — กดติดตั้งในหน้าต่างนั้น แล้วเปิด launcher ใหม่" }));
                    return Ok(Value::Null);
                }
                if let Ok(me) = std::env::current_exe() { let _ = relaunch(&me); }
            }
        }
    }
    nx.app.exit(0);
    Ok(Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn yml() {
        let t = "version: 2.1.0\nfiles:\n  - url: Nexia-Launcher-Full-2.1.0.exe\n    sha512: abc==\n    size: 1234\npath: Nexia-Launcher-Full-2.1.0.exe\nsha512: abc==\nreleaseDate: '2026-12-08T00:00:00.000Z'\n";
        assert_eq!(parse_yml(t), Some(Rel { version: "2.1.0".into(), path: "Nexia-Launcher-Full-2.1.0.exe".into(), sha512: "abc==".into(), size: Some(1234) }));
        assert_eq!(parse_yml("version: 1\npath: ../evil.exe\nsha512: x"), None);
        assert!(newer("2.1.0", "2.0.9") && newer("2.10.0", "2.9.9") && !newer("2.0.1", "2.0.1") && !newer("2.0.0", "2.0.1-beta"));
    }
}

#[cfg(test)]
mod linux_yml {
    use super::*;
    #[test]
    fn linux_kinds() {
        let t = "version: 2.2.0\nfiles:\n  - url: Nexia-Launcher-2.2.0-x86_64.AppImage\n    sha512: AAA\n    size: 99\npath: Nexia-Launcher-2.2.0-x86_64.AppImage\nsha512: AAA\ndeb: Nexia-Launcher-2.2.0-amd64.deb\ndebSha512: BBB\ndebSize: 5\nrpm: Nexia-Launcher-2.2.0.x86_64.rpm\nrpmSha512: CCC\nrpmSize: 6\n";
        let a = parse_yml_for(t, Kind::AppImage).unwrap(); assert_eq!(a.path, "Nexia-Launcher-2.2.0-x86_64.AppImage"); assert_eq!(a.sha512, "AAA");
        let d = parse_yml_for(t, Kind::Deb).unwrap(); assert_eq!(d.sha512, "BBB"); assert_eq!(d.size, Some(5));
        assert_eq!(parse_yml_for(t, Kind::Rpm).unwrap().sha512, "CCC");
        assert!(parse_yml_for(t, Kind::Exe).is_none());
        assert!(parse_yml_for("version: 1\ndeb: ../x.deb\ndebSha512: x", Kind::Deb).is_none());
    }
}

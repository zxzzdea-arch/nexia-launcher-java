//! ทำงานเบื้องหลัง: กด X ตอนเกมเปิดอยู่ → ซ่อนไปอยู่ข้างนาฬิกา · เกมปิด → ปิดตัวเอง
//! + คุมชื่อ/ไอคอนหน้าต่างเกมให้เป็นของ instance (nexia_core::gamewin) — เฉพาะ Windows
use crate::state::Nx;
use nexia_core::settings;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::Manager;

/// หน้าต่างถูกซ่อนไว้เพราะกด X ตอนเกมเปิด (ไม่ใช่แค่ย่อ)
static HIDDEN: AtomicBool = AtomicBool::new(false);

/// ซ่อนอยู่ข้างนาฬิกา (อย่าสั่งย่อ — Windows จะเอากลับมาที่ taskbar)
pub fn is_hidden() -> bool { HIDDEN.load(Ordering::Relaxed) }

fn enabled() -> bool { cfg!(windows) && settings::get()["background"].as_bool().unwrap_or(true) }
fn game_on(nx: &Nx) -> bool { nx.any_active() || nx.p.lock().unwrap().playing.is_some() }

/// กด X · คืน true = ซ่อนแล้ว ไม่ต้องปิด
pub fn on_close(nx: &Arc<Nx>) -> bool {
    // ไม่มีไอคอนข้างนาฬิกา = ผู้เล่นเรียกกลับมาไม่ได้ → ปิดตามปกติดีกว่า
    if !enabled() || !game_on(nx) || !tray::ready(nx) { return false; }
    let Some(w) = nx.app.get_webview_window("main") else { return false };
    if w.hide().is_err() { return false; }
    HIDDEN.store(true, Ordering::Relaxed);
    nx.log("Nexia ทำงานอยู่เบื้องหลัง (ไอคอนข้างนาฬิกา) — จะปิดเองเมื่อเกมปิด", "info", None);
    true
}

pub fn show(app: &tauri::AppHandle) {
    HIDDEN.store(false, Ordering::Relaxed);
    if let Some(w) = app.get_webview_window("main") { let _ = w.show(); let _ = w.unminimize(); let _ = w.set_focus(); }
}

/// มีเรื่องที่ผู้เล่นต้องเห็น (เกมแครช / เปิดเกมไม่ได้) → เรียกหน้าต่างกลับมา
pub fn reveal(nx: &Arc<Nx>) { if HIDDEN.load(Ordering::Relaxed) { show(&nx.app); } }

/// เรียกหลังเกมปิด: ยังซ่อนอยู่และไม่มีอะไรทำแล้ว → ปิดตัวเอง (รอให้ลบมอดที่ถอดไว้เสร็จก่อน)
pub fn game_ended(nx: &Arc<Nx>) {
    if !HIDDEN.load(Ordering::Relaxed) { return; }
    let nx = nx.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        if HIDDEN.load(Ordering::Relaxed) && !game_on(&nx) { nx.app.exit(0); }
    });
}

// ---------------- ไอคอนข้างนาฬิกา ----------------
#[cfg(windows)]
pub mod tray {
    use super::*;
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    pub fn build(app: &tauri::AppHandle) -> tauri::Result<()> {
        let en = settings::get()["lang"] == "en";
        let open = MenuItem::with_id(app, "open", if en { "Open Nexia" } else { "เปิด Nexia" }, true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", if en { "Quit" } else { "ออกจากโปรแกรม" }, true, None::<&str>)?;
        let mut t = TrayIconBuilder::with_id("nexia").tooltip("Nexia Launcher").menu(&Menu::with_items(app, &[&open, &quit])?).show_menu_on_left_click(false)
            .on_menu_event(|app, e| match e.id.as_ref() { "open" => show(app), "quit" => app.exit(0), _ => {} })
            .on_tray_icon_event(|t, e| {
                if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e { show(t.app_handle()); }
            });
        if let Some(i) = app.default_window_icon() { t = t.icon(i.clone()); }
        t.build(app)?;
        Ok(())
    }
    pub fn ready(nx: &Nx) -> bool { nx.app.tray_by_id("nexia").is_some() }
    pub fn tip(nx: &Nx, playing: Option<&str>) {
        let s: String = match playing { Some(n) => format!("Nexia — {n}").chars().take(100).collect(), None => "Nexia Launcher".into() };
        if let Some(t) = nx.app.tray_by_id("nexia") { let _ = t.set_tooltip(Some(s)); }
    }
}
#[cfg(not(windows))]
pub mod tray {
    use super::Nx;
    pub fn ready(_: &Nx) -> bool { false }
}

// ---------------- ชื่อ + ไอคอนหน้าต่างเกม ----------------
#[cfg(windows)]
pub mod brand {
    use super::*;
    use nexia_core::{crypto, custom, download, gamewin::Brand, paths};
    use std::sync::atomic::AtomicU64;
    use std::sync::Mutex;

    static CUR: Mutex<Option<Brand>> = Mutex::new(None);
    static GEN: AtomicU64 = AtomicU64::new(0);
    const FALLBACK: &[u8] = include_bytes!("../icons/icon.png");

    /// โลโก้ของ instance: Custom = ไฟล์ในเครื่อง · เซิร์ฟ = โหลดครั้งเดียวแล้วเก็บ (ลิงก์มี ?v= เปลี่ยนรูปแล้วโหลดใหม่เอง)
    async fn icon_bytes(id: &str, url: Option<String>) -> Option<Vec<u8>> {
        if custom::is_custom(id) { return std::fs::read(paths::instance_dir(id).join("nexia-icon.webp")).ok(); }
        let url = url.filter(|u| u.starts_with("https://"))?;
        let f = paths::nexia_root().join("cache").join("icons").join(format!("{}.img", &crypto::sha1_hex(url.as_bytes())[..24]));
        if let Ok(b) = std::fs::read(&f) { if image::load_from_memory(&b).is_ok() { return Some(b); } }
        let r = download::client().get(&url).timeout(Duration::from_secs(15)).send().await.ok()?.error_for_status().ok()?;
        if r.content_length().unwrap_or(0) > 8 * 1048576 { return None; }
        let b = r.bytes().await.ok()?.to_vec();
        image::load_from_memory(&b).ok()?;
        let _ = std::fs::create_dir_all(f.parent()?);
        let _ = std::fs::write(&f, &b);
        Some(b)
    }

    /// ย่อให้พอดีสี่เหลี่ยมจัตุรัส (รูปไม่จัตุรัส = เว้นขอบใส ไม่ยืด)
    fn square(b: &[u8], n: u32) -> Option<Vec<u8>> {
        let i = image::load_from_memory(b).ok()?.resize(n, n, image::imageops::FilterType::Lanczos3).to_rgba8();
        let mut c = image::RgbaImage::new(n, n);
        image::imageops::overlay(&mut c, &i, ((n - i.width()) / 2) as i64, ((n - i.height()) / 2) as i64);
        Some(c.into_raw())
    }

    /// pid ของเกม + โปรเซสลูก (javaw บางตัวเป็นแค่ตัวเปิดต่อ)
    fn family(pid: u32) -> Vec<u32> {
        use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
        let mut s = System::new();
        s.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
        let mut v = vec![pid];
        let mut i = 0;
        while i < v.len() {
            for (p, x) in s.processes() { if x.parent().map(|q| q.as_u32()) == Some(v[i]) && !v.contains(&p.as_u32()) { v.push(p.as_u32()); } }
            i += 1;
        }
        v
    }

    /// เริ่มคุมหน้าต่างเกม (เรียกหลัง set_playing) — หยุดเองเมื่อเกมปิดหรือมีเกมใหม่มาแทน
    pub fn start(nx: &Arc<Nx>, id: &str, pid: u32) {
        let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let (name, url) = {
            let p = nx.p.lock().unwrap();
            let i = p.insts.get(id);
            (i.and_then(|i| i["name"].as_str()).unwrap_or("").to_string(), i.and_then(|i| i["icon_url"].as_str()).map(String::from))
        };
        super::tray::tip(nx, Some(if name.is_empty() { "Minecraft" } else { &name }));
        let (nx, id) = (nx.clone(), id.to_string());
        tauri::async_runtime::spawn(async move {
            let raw = icon_bytes(&id, url).await;
            let made = tokio::task::spawn_blocking(move || {
                let src = raw.as_deref().filter(|b| image::load_from_memory(b).is_ok()).unwrap_or(FALLBACK);
                let (b, s) = (square(src, 64), square(src, 32));
                Brand::new(&name, b.as_deref().map(|x| (x, 64)), s.as_deref().map(|x| (x, 32)))
            }).await;
            let Ok(b) = made else { return };
            if GEN.load(Ordering::SeqCst) != gen { return; }
            *CUR.lock().unwrap() = Some(b);
            let (mut pids, mut tick, mut told) = (vec![pid], 0u32, false);
            loop {
                let on = nx.p.lock().unwrap().playing.as_ref().map(|x| x.0 == id).unwrap_or(false);
                if GEN.load(Ordering::SeqCst) != gen { return; }
                if !on { stop(); super::tray::tip(&nx, None); return; }
                let list = pids.clone();
                let n = tokio::task::spawn_blocking(move || CUR.lock().unwrap().as_mut().map(|b| b.apply(&list)).unwrap_or(0)).await.unwrap_or(0);
                if n > 0 && !told { told = true; nx.log("เปลี่ยนชื่อและไอคอนหน้าต่างเกมแล้ว", "info", Some(&id)); }
                if n == 0 && tick % 8 == 7 { pids = tokio::task::spawn_blocking(move || family(pid)).await.unwrap_or(vec![pid]); }
                tick = tick.wrapping_add(1);
                tokio::time::sleep(Duration::from_millis(if tick < 600 { 300 } else { 1000 })).await;
            }
        });
    }

    /// คืนชื่อ/ไอคอนเดิมให้เกม (เกมปิด หรือ launcher กำลังปิด)
    pub fn stop() { GEN.fetch_add(1, Ordering::SeqCst); let old = CUR.lock().unwrap().take(); drop(old); }
}
#[cfg(not(windows))]
pub mod brand {
    use super::*;
    pub fn start(_: &Arc<Nx>, _: &str, _: u32) {}
    pub fn stop() {}
}

//! สถานะของแอป: log, เกมที่เปิดอยู่, งานที่กำลังเตรียม, Discord, เฝ้าโฟลเดอร์, อ่าน log เกม
use nexia_core::report::{Level, Progress, Reporter};
use nexia_core::{custom, discord, paths, settings, vault};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

pub type R = Result<Value, String>;
pub fn err<T>(m: impl Into<String>) -> Result<T, String> { Err(m.into()) }
pub fn now_ms() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) }

pub const LOGO: &str = "https://zxzzdea-arch.github.io/nexia-launcher-java/discord.png";

#[derive(Default)]
pub struct PState {
    pub view: String,
    pub id: Option<String>,
    pub prep: Option<(String, Option<u32>)>,
    pub playing: Option<(String, u64)>,
    pub insts: HashMap<String, Value>,
}

#[allow(dead_code)] // since: ไว้ดูตอน debug
pub struct Game { pub pid: u32, pub since: u64 }

pub struct Nx {
    pub app: AppHandle,
    pub busy: Mutex<HashSet<String>>,
    pub games: Mutex<HashMap<String, Game>>,
    pub preps: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub launcher_log: Mutex<VecDeque<Value>>,
    pub presence: discord::Presence,
    pub p: Mutex<PState>,
    pub pending_packs: Mutex<Vec<String>>,
    pub pack_busy: AtomicBool,
    pub maximized: AtomicBool,
    pub upd: Mutex<Value>,
    pub app_start: u64,
    tail: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    watcher: Mutex<Option<notify::RecommendedWatcher>>,
}

impl Nx {
    pub fn new(app: AppHandle, client_id: &str) -> Arc<Self> {
        let weak: Arc<Mutex<Option<std::sync::Weak<Nx>>>> = Arc::new(Mutex::new(None));
        let w2 = weak.clone();
        let presence = discord::Presence::start(client_id, move |l| { if let Some(nx) = w2.lock().unwrap().as_ref().and_then(|w| w.upgrade()) { nx.log(l, "info", None); } });
        let version = app.package_info().version.to_string();
        let nx = Arc::new(Self {
            app, presence, busy: Default::default(), games: Default::default(), preps: Default::default(), launcher_log: Default::default(),
            p: Mutex::new(PState { view: "home".into(), ..Default::default() }), pending_packs: Default::default(), pack_busy: AtomicBool::new(false),
            maximized: AtomicBool::new(false), upd: Mutex::new(json!({ "state": "idle", "current": version })), app_start: now_ms(),
            tail: Default::default(), watcher: Default::default(),
        });
        *weak.lock().unwrap() = Some(Arc::downgrade(&nx));
        nx
    }

    /// ส่งไปหน้าจอ (หน้าต่างปิดอยู่ก็ไม่ error)
    pub fn send(&self, ch: &str, p: Value) { let _ = self.app.emit("nx", json!({ "ch": ch, "p": p })); }

    pub fn log(&self, line: impl AsRef<str>, level: &str, id: Option<&str>) {
        let e = json!({ "t": now_ms(), "level": level, "id": id, "line": line.as_ref() });
        { let mut l = self.launcher_log.lock().unwrap(); l.push_back(e.clone()); while l.len() > 3000 { l.pop_front(); } }
        self.send("log", e);
    }

    pub fn is_active(&self, id: &str) -> bool { self.games.lock().unwrap().contains_key(id) || self.busy.lock().unwrap().contains(id) }
    pub fn any_active(&self) -> bool { !self.games.lock().unwrap().is_empty() || !self.busy.lock().unwrap().is_empty() }

    pub fn kill(&self, id: &str) -> bool {
        if let Some(c) = self.preps.lock().unwrap().get(id) { c.store(true, Ordering::Relaxed); self.log("กำลังยกเลิก...", "warn", Some(id)); return true; }
        let Some(pid) = self.games.lock().unwrap().get(id).map(|g| g.pid) else { return false };
        kill_tree(pid);
        self.log("สั่งปิดเกม", "warn", Some(id));
        true
    }

    // ---------------- Discord ----------------
    pub fn update_presence(&self) {
        let p = self.p.lock().unwrap();
        let cap = |x: &str| { let mut c = x.chars(); c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default() };
        let art = |i: Option<&Value>| -> (Option<String>, Option<String>, Option<String>, Option<String>) {
            match i.and_then(|i| i["icon_url"].as_str().filter(|u| u.starts_with("https://")).map(|u| (u, i))) {
                Some((u, i)) => (Some(u.into()), i["name"].as_str().map(String::from), Some(LOGO.into()), Some("Nexia Launcher".into())),
                None => (Some(LOGO.into()), Some(i.and_then(|i| i["name"].as_str()).unwrap_or("Nexia Launcher").into()), None, None),
            }
        };
        let mk = |details: String, state: String, start: u64, i: Option<&Value>| { let (li, lt, si, st) = art(i); discord::Activity { details, state, start: Some(start / 1000), large_image: li, large_text: lt, small_image: si, small_text: st } };
        let inst = |id: &str| p.insts.get(id);
        let a = if let Some((id, since)) = p.playing.as_ref().filter(|x| inst(&x.0).is_some()) {
            let i = inst(id).unwrap();
            let (n, mcv, l) = (i["name"].as_str().unwrap_or(""), i["mc_version"].as_str().unwrap_or(""), cap(i["loader"].as_str().unwrap_or("")));
            mk(format!("กำลังเล่น {n}"), if i["custom"] == true { format!("Custom instance · Minecraft {mcv} {l}") } else { format!("เซิร์ฟเวอร์ · Minecraft {mcv} · {l}") }, *since, Some(i))
        } else if let Some((id, pct)) = p.prep.as_ref().filter(|x| inst(&x.0).is_some()) {
            let i = inst(id).unwrap();
            mk(format!("กำลังเตรียม {}", i["name"].as_str().unwrap_or("")), pct.map(|x| format!("อัปเดต {x}%")).unwrap_or_else(|| "กำลังติดตั้ง...".into()), self.app_start, Some(i))
        } else if let Some(i) = p.id.as_deref().filter(|_| p.view == "instance").and_then(inst) {
            mk(format!("กำลังดู {}", i["name"].as_str().unwrap_or("")), if i["custom"] == true { "Custom instance · Nexia Launcher" } else { "อยู่ใน Nexia Launcher" }.into(), self.app_start, Some(i))
        } else {
            let l = match p.view.as_str() { "library" => "กำลังเลือก instance", "custom" => "กำลังจัดการ instance ของตัวเอง", "settings" => "อยู่ในหน้าตั้งค่า", "logs" => "อยู่ในหน้า Log", _ => "อยู่ในหน้าหลัก" };
            mk(l.into(), "Nexia Launcher".into(), self.app_start, None)
        };
        drop(p);
        self.presence.set(a);
    }
    pub fn set_playing(&self, id: Option<&str>) {
        self.p.lock().unwrap().playing = id.map(|i| (i.to_string(), now_ms()));
        self.send("game:running", json!(id));
        self.update_presence();
    }

    // ---------------- Custom ----------------
    pub fn refresh_custom(&self) -> Vec<Value> {
        let st = settings::get();
        let mut l = custom::list();
        let mut p = self.p.lock().unwrap();
        p.insts.retain(|_, v| v["custom"] != true);
        for i in l.iter_mut() {
            let id = i["id"].as_str().unwrap_or("").to_string();
            i["ram"] = json!(settings::ram_for(&st, &id, i["ram_mb"].as_u64().unwrap_or(4096) as u32));
            i["installed"] = json!(true);
            i["version"] = json!(0);
            for k in ["banner_url", "icon_url"] { if let Some(u) = i[k].as_str() { i[k] = json!(asset_url(u)); } }
            p.insts.insert(id, i.clone());
        }
        l
    }

    // ---------------- เปิดไฟล์ .nxpack (ดับเบิลคลิก) ----------------
    pub fn offer_packs(&self, argv: &[String]) {
        let files: Vec<String> = argv.iter().filter(|a| a.to_lowercase().ends_with(".nxpack") && Path::new(a).is_file()).cloned().collect();
        if files.is_empty() { return; }
        self.pending_packs.lock().unwrap().extend(files.iter().cloned());
        for f in files { self.send("custom:openPack", json!(f)); }
    }

    // ---------------- เฝ้าโฟลเดอร์ของเสริม ----------------
    pub fn watch_content(self: &Arc<Self>, id: Option<String>) -> bool {
        use notify::Watcher;
        *self.watcher.lock().unwrap() = None;
        let Some(id) = id else { return false };
        let dir = paths::instance_dir(&id);
        let subs: &[&str] = if custom::is_custom(&id) { &["mods", "resourcepacks", "shaderpacks"] } else { &["resourcepacks", "shaderpacks"] };
        let (nx, id2) = (Arc::downgrade(self), id.clone());
        let pending = Arc::new(AtomicBool::new(false));
        let w = notify::recommended_watcher(move |r: notify::Result<notify::Event>| {
            if r.is_err() || pending.swap(true, Ordering::Relaxed) { return; }
            let (nx, id, pending) = (nx.clone(), id2.clone(), pending.clone());
            tauri::async_runtime::spawn(async move { tokio::time::sleep(Duration::from_millis(700)).await; pending.store(false, Ordering::Relaxed); if let Some(nx) = nx.upgrade() { nx.send("content:changed", json!(id)); } });
        });
        let Ok(mut w) = w else { return false };
        let mut n = 0;
        for s in subs { let d = dir.join(s); let _ = std::fs::create_dir_all(&d); if w.watch(&d, notify::RecursiveMode::NonRecursive).is_ok() { n += 1; } }
        *self.watcher.lock().unwrap() = Some(w);
        n > 0
    }

    // ---------------- อ่าน logs/latest.log ของเกมแบบสด ----------------
    pub fn tail_start(self: &Arc<Self>, id: String) {
        self.tail_stop();
        let nx = self.clone();
        let file = paths::instance_dir(&id).join("logs").join("latest.log");
        let h = tauri::async_runtime::spawn(async move {
            let (mut pos, mut mtime, mut first) = (0u64, 0u128, true);
            loop {
                match std::fs::metadata(&file) {
                    Err(_) => { if first { nx.send("gamelog", json!({ "id": id, "reset": true, "text": "" })); } }
                    Ok(m) => {
                        let (size, mt) = (m.len(), m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis()).unwrap_or(0));
                        if size < pos || mt < mtime { pos = 0; }
                        if first { pos = size.saturating_sub(200_000); }
                        if size != pos || first {
                            let reset = first || pos == 0;
                            let text = read_range(&file, pos, size).unwrap_or_default();
                            pos = size; mtime = mt;
                            nx.send("gamelog", json!({ "id": id, "reset": reset, "text": text }));
                        }
                    }
                }
                first = false;
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        });
        *self.tail.lock().unwrap() = Some(h);
    }
    pub fn tail_stop(&self) { if let Some(h) = self.tail.lock().unwrap().take() { h.abort(); } }
}

fn read_range(f: &Path, from: u64, to: u64) -> std::io::Result<String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut h = std::fs::File::open(f)?;
    h.seek(SeekFrom::Start(from))?;
    let mut b = vec![];
    h.take(to.saturating_sub(from)).read_to_end(&mut b)?;
    Ok(String::from_utf8_lossy(&b).into_owned())
}

/// file:// (รูป/วิดีโอในเครื่อง) → ลิงก์ที่หน้าจอ Tauri เปิดได้ (asset protocol)
pub fn asset_url(u: &str) -> String {
    if !u.starts_with("file://") { return u.to_string(); }
    let Ok(url) = url::Url::parse(u) else { return u.to_string() };
    let Ok(p) = url.to_file_path() else { return u.to_string() };
    let q = url.query().map(|q| format!("?{q}")).unwrap_or_default();
    asset_of(&p) + &q
}
pub fn asset_of(p: &Path) -> String {
    let enc: String = url::form_urlencoded::byte_serialize(p.to_string_lossy().as_bytes()).collect::<String>().replace('+', "%20");
    if cfg!(windows) { format!("http://asset.localhost/{enc}") } else { format!("asset://localhost/{enc}") }
}

pub fn kill_tree(pid: u32) {
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; let _ = std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).creation_flags(0x0800_0000).spawn(); }
    #[cfg(not(windows))]
    { let _ = std::process::Command::new("kill").args(["-9", &pid.to_string()]).spawn(); }
}

/// command line ของ java ทุกตัวที่เปิดอยู่ (ไว้ดูว่าเกมของ instance ไหนเปิด)
pub fn java_cmdlines() -> Vec<(u32, String)> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut s = System::new();
    s.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always));
    s.processes().iter()
        .filter(|(_, p)| { let n = p.name().to_string_lossy().to_lowercase(); n == "javaw.exe" || n == "java.exe" || n == "java" })
        .map(|(id, p)| (id.as_u32(), p.cmd().iter().map(|x| x.to_string_lossy()).collect::<Vec<_>>().join(" ").to_lowercase().replace('/', "\\")))
        .collect()
}

/// งานเบื้องหลัง: ล้างมอดที่ถอดค้างตอนเปิดแอป + ดูทุก 8 วิ ว่าเกม instance ไหนเปิดอยู่ (เปิดจากที่อื่นก็รู้)
pub fn start_background(nx: Arc<Nx>) {
    let n2 = nx.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        let running = tokio::task::spawn_blocking(java_cmdlines).await.unwrap_or_default();
        if running.iter().any(|(_, l)| l.contains(".nexia")) { return; }
        for e in std::fs::read_dir(paths::instances_dir()).into_iter().flatten().flatten() { vault::wipe(&e.path()); }
        let _ = n2;
    });
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(8)).await;
            if !nx.games.lock().unwrap().is_empty() { continue; }
            let lines = tokio::task::spawn_blocking(java_cmdlines).await.unwrap_or_default();
            let ids: Vec<String> = nx.p.lock().unwrap().insts.keys().cloned().collect();
            let hit = ids.into_iter().find_map(|id| { let d = norm(&paths::instance_dir(&id)); lines.iter().find(|(_, l)| l.contains(&d)).map(|(pid, _)| (id, *pid)) });
            let (found, pid) = match hit { Some((i, p)) => (Some(i), p), None => (None, 0) };
            let cur = nx.p.lock().unwrap().playing.as_ref().map(|x| x.0.clone());
            if found != cur {
                let name = found.as_ref().and_then(|f| nx.p.lock().unwrap().insts.get(f).and_then(|i| i["name"].as_str().map(String::from)));
                if let Some(f) = &found { nx.log(format!("เกมเปิดแล้ว: {}", name.unwrap_or_default()), "ok", Some(f)); } else if let Some(c) = &cur { nx.log("เกมปิดแล้ว", "info", Some(c)); }
                nx.set_playing(found.as_deref());
                // เกมเปิดค้างไว้ก่อนเปิด launcher (หรือเพิ่งปิด) → คุมชื่อ/ไอคอนต่อให้ด้วย
                match &found { Some(f) => crate::background::brand::start(&nx, f, pid), None => crate::background::game_ended(&nx) }
            }
        }
    });
}
fn norm(p: &PathBuf) -> String { p.to_string_lossy().to_lowercase().replace('/', "\\") }

// ---------------- ส่ง progress/log ของงานไปหน้าจอ ----------------
pub struct UiReporter { pub nx: Arc<Nx>, pub id: Option<String>, pub ch: &'static str }
impl Reporter for UiReporter {
    fn progress(&self, p: Progress) {
        let id = self.id.as_deref();
        let mut v = json!({ "stage": p.stage, "text": p.text });
        if let Some(x) = p.percent { v["percent"] = json!(x); }
        if self.ch == "progress" {
            v["id"] = json!(id);
            let pct = p.percent.map(|x| ((x * 10.0).floor() * 10.0) as u32);
            let changed = { let mut s = self.nx.p.lock().unwrap(); let n = Some((id.unwrap_or("").to_string(), pct)); let c = s.prep != n; if c { s.prep = n; } c };
            if changed { self.nx.update_presence(); }
            if !p.text.is_empty() && p.stage != "download" && p.stage != "loader" && p.stage != "pack" { self.nx.log(&p.text, "info", id); }
        } else if self.ch == "repair:progress" { v["id"] = json!(id); }
        self.nx.send(self.ch, v);
    }
    fn log(&self, line: &str, level: Level) {
        let l = match level { Level::Info => "info", Level::Ok => "ok", Level::Warn => "warn", Level::Error => "error" };
        self.nx.log(line, l, self.id.as_deref());
    }
}

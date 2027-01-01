//! Instance ที่ผู้เล่นสร้างเอง (Custom) — เก็บในเครื่องผู้เล่น มอดเป็นไฟล์ปกติ (ไม่เข้ารหัส)
//! ส่งออก/นำเข้า .nxpack (zip: nxpack.json + overrides/) · ลงมอดแพค Modrinth (.mrpack) เป็น instance ใหม่
use crate::extras::{self, InstallOpts, InstRef};
use crate::fetch::{read_json, write_json};
use crate::report::Ctx;
use crate::{paths, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const META: &str = "nexia-custom.json";
const LOADERS: [&str; 4] = ["vanilla", "fabric", "forge", "neoforge"];
const KIND_DIRS: [&str; 3] = ["mods", "resourcepacks", "shaderpacks"];
const MAX_PACK: u64 = 1024 * 1048576;
const IMG_BANNER: &str = "nexia-banner.webp";
const IMG_ICON: &str = "nexia-icon.webp";
const VID: [&str; 2] = ["nexia-banner.mp4", "nexia-banner.webm"];
const VID_MAX: usize = 30 * 1048576;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Modpack { pub project: String, pub version: String, pub number: String }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Custom {
    pub id: String,
    pub name: String,
    pub mc_version: String,
    pub loader: String,
    #[serde(default)]
    pub loader_version: String,
    #[serde(default = "ram_default")]
    pub ram_mb: u32,
    #[serde(default)]
    pub description: String,
    #[serde(default = "yes")]
    pub custom: bool,
    #[serde(default)]
    pub created: u64,
    #[serde(default, rename = "lastPlayed")]
    pub last_played: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modpack: Option<Modpack>,
    /// ฟิลด์ที่ตัวอื่นเขียนไว้ — เก็บไว้ไม่ทิ้ง
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}
fn ram_default() -> u32 { 4096 }
fn yes() -> bool { true }
impl Custom { pub fn inst_ref(&self) -> InstRef { InstRef { mc_version: self.mc_version.clone(), loader: Some(self.loader.clone()) } } }

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Input {
    #[serde(default)] pub name: Option<String>,
    #[serde(default)] pub mc_version: Option<String>,
    #[serde(default)] pub loader: Option<String>,
    #[serde(default)] pub loader_version: Option<String>,
    #[serde(default)] pub ram_mb: Option<f64>,
    #[serde(default)] pub description: Option<String>,
    #[serde(default)] pub modpack: Option<Modpack>,
}

fn now_ms() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) }
fn new_id() -> String { format!("c_{}", hex::encode(rand::random::<[u8; 6]>())) }
/// เหมือน isCustom ของตัวเดิม: c_ + a-z0-9 6–20 ตัว
pub fn is_custom(id: &str) -> bool { id.strip_prefix("c_").map(|r| (6..=20).contains(&r.len()) && r.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())).unwrap_or(false) }
fn clean_name(n: &str) -> String { n.chars().filter(|c| (*c as u32) >= 0x20 && *c != '<' && *c != '>').collect::<String>().trim().chars().take(48).collect() }
fn ok_ver(v: &str) -> bool { (1..=40).contains(&v.len()) && v.chars().all(|c| c.is_ascii_alphanumeric() || "._+-".contains(c)) }
fn meta_file(id: &str) -> PathBuf { paths::instance_dir(id).join(META) }

fn validate(base: &Custom, o: &Input) -> Result<Custom> {
    let name = clean_name(o.name.as_deref().unwrap_or(&base.name));
    if name.is_empty() { return Err(Error::msg("ใส่ชื่อ instance ก่อน")); }
    let mcv = o.mc_version.clone().unwrap_or_else(|| base.mc_version.clone());
    if !ok_ver(&mcv) { return Err(Error::msg("เลือกเวอร์ชัน Minecraft ก่อน")); }
    let l = o.loader.clone().unwrap_or_else(|| base.loader.clone());
    let loader = if LOADERS.contains(&l.as_str()) { l } else { "vanilla".into() };
    let lv = o.loader_version.clone().unwrap_or_else(|| base.loader_version.clone());
    if loader != "vanilla" && !ok_ver(&lv) { return Err(Error::msg("เลือกเวอร์ชัน loader ก่อน")); }
    let ram = o.ram_mb.map(|r| r.round()).filter(|r| r.is_finite() && *r > 0.0).map(|r| r as u32).unwrap_or(base.ram_mb).clamp(1024, 65536);
    Ok(Custom { name, mc_version: mcv, loader_version: if loader == "vanilla" { String::new() } else { lv }, loader, ram_mb: ram,
        description: o.description.clone().unwrap_or_else(|| base.description.clone()).chars().take(300).collect(), ..base.clone() })
}
fn blank() -> Custom { Custom { id: String::new(), name: String::new(), mc_version: String::new(), loader: "vanilla".into(), loader_version: String::new(), ram_mb: 4096, description: String::new(), custom: true, created: 0, last_played: 0, modpack: None, extra: Default::default() } }
fn save(m: &Custom) -> Result<()> { let mut v = serde_json::to_value(m)?; if let Some(o) = v.as_object_mut() { o.remove("banner_url"); o.remove("icon_url"); } write_json(&meta_file(&m.id), &v) }

pub fn get(id: &str) -> Result<Custom> {
    if !is_custom(id) { return Err(Error::msg("ไม่พบ instance")); }
    read_json(&meta_file(id)).and_then(|v| serde_json::from_value::<Custom>(v).ok()).filter(|m| m.id == id).ok_or_else(|| Error::msg("ไม่พบ instance"))
}

/// รายการ (ล่าสุดที่เล่นอยู่บน) + ลิงก์รูป
pub fn list() -> Vec<Value> {
    let mut out: Vec<Custom> = std::fs::read_dir(paths::custom_dir()).into_iter().flatten().flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter_map(|e| get(&e.file_name().to_string_lossy()).ok()).collect();
    out.sort_by_key(|m| std::cmp::Reverse(if m.last_played > 0 { m.last_played } else { m.created }));
    out.into_iter().map(|m| { let mut v = serde_json::to_value(&m).unwrap(); v["banner_url"] = json!(img_url(&m.id, true)); v["icon_url"] = json!(img_url(&m.id, false)); v }).collect()
}

pub fn create(o: &Input) -> Result<Custom> {
    let mut m = validate(&blank(), o)?;
    m.id = new_id(); m.created = now_ms(); m.last_played = 0; m.custom = true;
    let dir = paths::instance_dir(&m.id);
    for d in KIND_DIRS { std::fs::create_dir_all(dir.join(d))?; }
    save(&m)?;
    Ok(m)
}
pub fn update(id: &str, o: &Input) -> Result<Custom> {
    let m = get(id)?;
    let mut next = validate(&m, o)?;
    if let Some(p) = &o.modpack { next.modpack = Some(Modpack { project: p.project.clone(), version: p.version.clone(), number: p.number.chars().take(64).collect() }); }
    save(&next)?;
    Ok(next)
}
pub fn touch(id: &str) { if let Ok(mut m) = get(id) { m.last_played = now_ms(); let _ = save(&m); } }
pub fn remove(id: &str) -> Result<()> {
    get(id)?;
    let dir = paths::instance_dir(id);
    if dir.parent() != Some(paths::custom_dir().as_path()) { return Err(Error::msg("path ไม่ถูกต้อง")); }
    for i in 0..4 { match std::fs::remove_dir_all(&dir) { Ok(()) => return Ok(()), Err(e) if i == 3 => return Err(Error::msg(format!("ลบไม่ได้ — ปิดเกมก่อน ({e})"))), Err(_) => std::thread::sleep(Duration::from_millis(300)) } }
    Ok(())
}

// ---------------- รูป / วิดีโอ ----------------
/// แบนเนอร์: วิดีโอ (file:// ?t=video) หรือรูป webp (data URL) · ไอคอน: data URL
pub fn img_url(id: &str, banner: bool) -> String {
    let dir = paths::instance_dir(id);
    if banner {
        for v in VID {
            let f = dir.join(v);
            if let Ok(m) = std::fs::metadata(&f) {
                let t = m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis()).unwrap_or(0);
                return format!("{}?t=video&v={t}", url::Url::from_file_path(&f).map(|u| u.to_string()).unwrap_or_default());
            }
        }
    }
    use base64::Engine;
    std::fs::read(dir.join(if banner { IMG_BANNER } else { IMG_ICON })).map(|b| format!("data:image/webp;base64,{}", base64::engine::general_purpose::STANDARD.encode(b))).unwrap_or_default()
}
pub fn set_image(id: &str, banner: bool, data_url: &str) -> Result<String> {
    use base64::Engine;
    get(id)?;
    let dir = paths::instance_dir(id);
    let f = dir.join(if banner { IMG_BANNER } else { IMG_ICON });
    if banner { for v in VID { let _ = std::fs::remove_file(dir.join(v)); } }
    if data_url.is_empty() { let _ = std::fs::remove_file(&f); return Ok(String::new()); }
    let b64 = data_url.strip_prefix("data:image/webp;base64,").ok_or_else(|| Error::msg("ไฟล์รูปไม่ถูกต้อง"))?;
    let buf = base64::engine::general_purpose::STANDARD.decode(b64).map_err(|_| Error::msg("ไฟล์รูปไม่ถูกต้อง"))?;
    if buf.len() > 5 * 1048576 { return Err(Error::msg("รูปใหญ่เกิน 5 MB")); }
    if buf.len() < 12 || &buf[..4] != b"RIFF" || &buf[8..12] != b"WEBP" { return Err(Error::msg("ไฟล์รูปไม่ถูกต้อง")); }
    std::fs::write(f.with_extension("tmp"), &buf)?;
    std::fs::rename(f.with_extension("tmp"), &f)?;
    Ok(data_url.into())
}
pub fn set_video(id: &str, b: &[u8], mime: &str) -> Result<String> {
    get(id)?;
    if b.is_empty() { return Err(Error::msg("ไฟล์วิดีโอว่าง")); }
    if b.len() > VID_MAX { return Err(Error::msg("วิดีโอใหญ่เกิน 30 MB")); }
    let mp4 = b.len() > 8 && &b[4..8] == b"ftyp";
    let webm = b.len() > 4 && b[..4] == [0x1a, 0x45, 0xdf, 0xa3];
    if !(mp4 && mime.contains("mp4")) && !(webm && mime.contains("webm")) { return Err(Error::msg("ไฟล์วิดีโอไม่ถูกต้อง (รองรับ MP4 / WebM)")); }
    let dir = paths::instance_dir(id);
    for v in VID { let _ = std::fs::remove_file(dir.join(v)); }
    let _ = std::fs::remove_file(dir.join(IMG_BANNER));
    let name = if mp4 { VID[0] } else { VID[1] };
    std::fs::write(dir.join(format!("{name}.tmp")), b)?;
    std::fs::rename(dir.join(format!("{name}.tmp")), dir.join(name))?;
    Ok(img_url(id, true))
}

// ---------------- ไฟล์ในเครื่อง ----------------
#[derive(Debug, Serialize)]
pub struct LocalFile { pub path: String, pub size: u64 }
pub fn files(id: &str) -> Result<(Custom, Vec<LocalFile>, Vec<String>)> {
    let m = get(id)?;
    let dir = paths::instance_dir(id);
    let (mut out, mut dis) = (vec![], vec![]);
    fn walk(base: &Path, rel: &str, depth: u32, d: &str, out: &mut Vec<LocalFile>, dis: &mut Vec<String>) {
        for e in std::fs::read_dir(base.join(rel)).into_iter().flatten().flatten() {
            let n = e.file_name().to_string_lossy().to_string();
            let r = if rel.is_empty() { n.clone() } else { format!("{rel}/{n}") };
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) { if d != "mods" && depth < 4 { walk(base, &r, depth + 1, d, out, dis); } continue; }
            if d == "mods" && !rel.is_empty() { continue; }
            if n.ends_with(".part") || n.ends_with(".tmp") || n.contains(".part-") { continue; }
            let Ok(meta) = e.metadata() else { continue };
            let mut p = format!("{d}/{r}");
            if let Some(s) = p.strip_suffix(".disabled") { p = s.to_string(); dis.push(p.clone()); }
            out.push(LocalFile { path: p, size: meta.len() });
        }
    }
    for d in KIND_DIRS { walk(&dir.join(d), "", 0, d, &mut out, &mut dis); }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok((m, out, dis))
}
fn inside(id: &str, rel: &str) -> Result<PathBuf> { paths::inside(&paths::instance_dir(id), rel) }
fn dis(p: &Path) -> PathBuf { PathBuf::from(format!("{}.disabled", p.display())) }
pub fn toggle(id: &str, rel: &str, on: bool) -> Result<()> {
    let f = inside(id, rel)?;
    let r = if on { std::fs::rename(dis(&f), &f) } else { std::fs::rename(&f, dis(&f)) };
    if let Err(e) = r { if e.kind() != std::io::ErrorKind::NotFound { return Err(Error::msg(format!("เปลี่ยนไฟล์ไม่ได้ — ปิดเกมก่อน ({e})"))); } }
    sync_extras(id)
}
pub fn del(id: &str, rel: &str) -> Result<()> {
    let f = inside(id, rel)?;
    let _ = std::fs::remove_file(&f);
    let _ = std::fs::remove_file(dis(&f));
    sync_extras(id)
}
/// ให้รายการคลังเสริมตรงกับไฟล์จริง (ผู้เล่นลบ/ปิดมอดเองในโฟลเดอร์)
pub fn sync_extras(id: &str) -> Result<()> {
    let dir = paths::instance_dir(id);
    let mut l = extras::read_list(&dir);
    let mut changed = false;
    l.retain_mut(|x| {
        let f = dir.join(extras::kind_dir(&x.kind).unwrap_or("mods")).join(&x.file);
        let (on, off) = (f.exists(), dis(&f).exists());
        if !on && !off { changed = true; return false; }
        if x.enabled != on { x.enabled = on; changed = true; }
        true
    });
    if changed { extras::write_list(&dir, &l)?; }
    Ok(())
}
pub fn add_files(id: &str, srcs: &[PathBuf]) -> Result<usize> {
    get(id)?;
    let mut n = 0;
    for s in srcs {
        let Some(name) = s.file_name().map(|x| x.to_string_lossy().to_string()) else { continue };
        if !extras::safe_name(&name) { continue; }
        let sub = match name.to_lowercase().rsplit('.').next() { Some("jar") => "mods", Some("zip") => "resourcepacks", _ => continue };
        let d = paths::instance_dir(id).join(sub);
        std::fs::create_dir_all(&d)?;
        std::fs::copy(s, d.join(&name))?;
        n += 1;
    }
    Ok(n)
}

// ---------------- เวอร์ชัน ----------------
static JCACHE: Mutex<Vec<(String, Instant, Value)>> = Mutex::new(Vec::new());
async fn get_j(url: &str) -> Result<Value> {
    if let Some(v) = JCACHE.lock().unwrap().iter().find(|(u, t, _)| u == url && t.elapsed() < Duration::from_secs(600)).map(|x| x.2.clone()) { return Ok(v); }
    let r = crate::download::client().get(url).header("User-Agent", "NexiaStudio/NexiaLauncher").timeout(Duration::from_secs(15)).send().await?;
    if !r.status().is_success() { return Err(Error::msg(format!("โหลดรายการเวอร์ชันไม่ได้ ({})", r.status().as_u16()))); }
    let j: Value = r.json().await?;
    let mut c = JCACHE.lock().unwrap();
    c.retain(|(u, _, _)| u != url);
    c.push((url.into(), Instant::now(), j.clone()));
    Ok(j)
}
pub async fn mc_versions(snap: bool) -> Result<Vec<Value>> {
    let j = get_j("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json").await?;
    Ok(j["versions"].as_array().into_iter().flatten().filter(|v| v["type"] == "release" || (snap && v["type"] == "snapshot")).map(|v| json!({ "id": v["id"], "type": v["type"] })).collect())
}

/// เรียงเลขเวอร์ชันมาก → น้อย
fn ver_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let num = |v: &str| v.trim_start_matches("1.20.1-").split(['.', '-']).map(|x| x.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let (x, y) = (num(a), num(b));
    for i in 0..x.len().max(y.len()) { let (p, q) = (x.get(i).copied().unwrap_or(0), y.get(i).copied().unwrap_or(0)); if p != q { return q.cmp(&p); } }
    std::cmp::Ordering::Equal
}
/// คำนำหน้าเวอร์ชัน NeoForge ของ Minecraft นั้น ๆ
pub fn neoforge_prefix(mcv: &str) -> Option<String> {
    if mcv == "1.20.1" { return Some("1.20.1-".into()); }
    if let Some(r) = mcv.strip_prefix("1.") {
        let p: Vec<&str> = r.split('.').collect();
        if p.len() <= 2 && p.iter().all(|x| !x.is_empty() && x.bytes().all(|c| c.is_ascii_digit())) { return Some(format!("{}.{}.", p[0], p.get(1).unwrap_or(&"0"))); }
        return None;
    }
    let p: Vec<&str> = mcv.split('.').collect();
    if !(2..=3).contains(&p.len()) || !p.iter().all(|x| !x.is_empty() && x.bytes().all(|c| c.is_ascii_digit())) { return None; }
    Some(if p.len() == 2 { format!("{mcv}.0.") } else { format!("{mcv}.") })
}
pub async fn loader_versions(loader: &str, mcv: &str) -> Result<Vec<Value>> {
    if !ok_ver(mcv) { return Ok(vec![]); }
    match loader {
        "fabric" => {
            let j = get_j(&format!("https://meta.fabricmc.net/v2/versions/loader/{mcv}")).await?;
            Ok(j.as_array().into_iter().flatten().take(40).map(|x| json!({ "id": x["loader"]["version"], "rec": x["loader"]["stable"].as_bool().unwrap_or(false) })).collect())
        }
        "forge" => {
            let p = get_j("https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json").await?;
            let (rec, lat) = (p["promos"][format!("{mcv}-recommended")].as_str(), p["promos"][format!("{mcv}-latest")].as_str());
            let mut out = vec![];
            if let Some(r) = rec { out.push(json!({ "id": r, "rec": true })); }
            if let Some(l) = lat.filter(|l| Some(*l) != rec) { out.push(json!({ "id": l, "rec": rec.is_none() })); }
            Ok(out)
        }
        "neoforge" => {
            let Some(pre) = neoforge_prefix(mcv) else { return Ok(vec![]) };
            let art = if mcv == "1.20.1" { "forge" } else { "neoforge" };
            let j = get_j(&format!("https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/{art}")).await?;
            let mut vs: Vec<String> = j["versions"].as_array().into_iter().flatten().filter_map(|v| v.as_str()).filter(|v| v.starts_with(&pre) && ok_ver(v)).map(String::from).collect();
            vs.sort_by(|a, b| ver_cmp(a, b));
            let unstable = |v: &str| { let l = v.to_lowercase(); l.contains("alpha") || l.contains("beta") || l.contains("rc") };
            let stable = vs.iter().find(|v| !unstable(v)).or(vs.first()).cloned();
            Ok(vs.iter().take(40).map(|id| json!({ "id": id, "rec": Some(id) == stable.as_ref() })).collect())
        }
        _ => Ok(vec![]),
    }
}

// ---------------- .nxpack ----------------
fn bad_rel(rel: &str) -> bool {
    rel.is_empty() || rel.starts_with('/') || rel.contains('\\') || rel.contains(':') || rel.split('/').any(|p| p == "..")
}
fn exe_like(rel: &str) -> bool { let l = rel.to_lowercase(); [".exe", ".bat", ".cmd", ".ps1", ".vbs", ".msi", ".dll", ".scr", ".lnk", ".sh", ".desktop", ".appimage", ".so", ".dylib", ".command"].iter().any(|e| l.ends_with(e)) }
fn nxpack_allowed(rel: &str) -> bool {
    ["mods/", "config/", "resourcepacks/", "shaderpacks/", "kubejs/", "defaultconfigs/", "saves/"].iter().any(|p| rel.starts_with(p))
        || ["options.txt", IMG_BANNER, IMG_ICON, VID[0], VID[1]].contains(&rel)
}

fn is_local(x: &extras::Item) -> bool { x.version == "local" || x.project.starts_with("local-") }

pub struct ExportOpts { pub options: bool, pub saves: bool }
pub fn export_pack(id: &str, dest: &Path, o: &ExportOpts) -> Result<(usize, u64)> {
    let m = get(id)?;
    let dir = paths::instance_dir(id);
    let mut via_link = std::collections::HashSet::new();
    let (mut modrinth, mut local) = (vec![], vec![]);
    for x in extras::read_list(&dir).into_iter().filter(|x| x.enabled) {
        let sub = extras::kind_dir(&x.kind).unwrap_or("mods");
        if !dir.join(sub).join(&x.file).exists() { continue; }
        // ไฟล์ที่ผู้เล่นลงเอง ไม่มีลิงก์ให้โหลด → ใส่ตัวไฟล์ไปในแพคเลย (ก่อน 2.3.1 ถูกส่งเป็นลิงก์ ฝั่งเพื่อนเลยไม่ได้มอด)
        if is_local(&x) { local.push(serde_json::to_value(&x)?); continue; }
        via_link.insert(format!("{sub}/{}", x.file));
        modrinth.push(json!({ "project": x.project, "version": x.version, "kind": x.kind, "file": x.file, "title": x.title, "sha1": x.sha1 }));
    }
    let tmp = dest.with_extension("nxpack.tmp");
    let mut z = zip::ZipWriter::new(std::fs::File::create(&tmp)?);
    let opt = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated).large_file(true);
    let add = |z: &mut zip::ZipWriter<std::fs::File>, rel: &str| -> Result<()> {
        z.start_file(format!("overrides/{rel}"), opt).map_err(|e| Error::msg(e.to_string()))?;
        std::io::copy(&mut std::fs::File::open(dir.join(rel))?, z)?;
        Ok(())
    };
    fn walk(base: &Path, rel: &str, out: &mut Vec<String>) {
        for e in std::fs::read_dir(base.join(rel)).into_iter().flatten().flatten() {
            let r = format!("{rel}/{}", e.file_name().to_string_lossy());
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) { walk(base, &r, out); } else { out.push(r); }
        }
    }
    let mut dirs = vec!["mods", "config", "resourcepacks", "shaderpacks", "kubejs", "defaultconfigs"];
    if o.saves { dirs.push("saves"); }
    for d in dirs {
        let mut l = vec![];
        walk(&dir, d, &mut l);
        for r in l {
            let n = r.rsplit('/').next().unwrap_or("");
            if via_link.contains(&r) || n.ends_with(".disabled") || n.ends_with(".part") || n.ends_with(".tmp") || n.contains(".part-") { continue; }
            add(&mut z, &r)?;
        }
    }
    if o.options && dir.join("options.txt").exists() { add(&mut z, "options.txt")?; }
    for f in [IMG_BANNER, IMG_ICON, VID[0], VID[1]] { if dir.join(f).exists() { add(&mut z, f)?; } }
    let man = json!({ "format": 1, "generator": "Nexia Launcher", "name": m.name, "description": m.description, "mc_version": m.mc_version, "loader": m.loader, "loader_version": m.loader_version, "ram_mb": m.ram_mb, "modrinth": modrinth, "local": local, "exported": now_ms() });
    z.start_file("nxpack.json", opt).map_err(|e| Error::msg(e.to_string()))?;
    z.write_all(&serde_json::to_vec_pretty(&man)?)?;
    z.finish().map_err(|e| Error::msg(e.to_string()))?;
    std::fs::rename(&tmp, dest)?;
    Ok((modrinth.len() + local.len(), std::fs::metadata(dest)?.len()))
}

fn open_zip(file: &Path) -> Result<zip::ZipArchive<std::fs::File>> {
    if std::fs::metadata(file)?.len() > MAX_PACK { return Err(Error::msg("ไฟล์ใหญ่เกินไป")); }
    zip::ZipArchive::new(std::fs::File::open(file)?).map_err(|_| Error::msg("ไฟล์ zip เสีย"))
}
fn read_entry(z: &mut zip::ZipArchive<std::fs::File>, name: &str) -> Option<Vec<u8>> {
    let mut e = z.by_name(name).ok()?;
    if e.size() > 64 * 1048576 { return None; }
    let mut b = vec![];
    e.read_to_end(&mut b).ok()?;
    Some(b)
}
/// แตก <prefix>... ลงโฟลเดอร์ instance (กัน zip-slip, ข้ามไฟล์ที่ไม่ควรมี)
fn extract(ctx: &Ctx, z: &mut zip::ZipArchive<std::fs::File>, dir: &Path, prefix: &str, allow: &dyn Fn(&str) -> bool) -> Result<()> {
    let names: Vec<String> = z.file_names().filter(|n| n.starts_with(prefix) && !n.ends_with('/')).map(String::from).collect();
    let mut total = 0u64;
    for (k, n) in names.iter().enumerate() {
        ctx.check()?;
        let rel = &n[prefix.len()..];
        if bad_rel(rel) || exe_like(rel) || !allow(rel) { continue; }
        let Ok(out) = paths::inside(dir, rel) else { continue };
        let mut e = z.by_name(n).map_err(|_| Error::msg("ไฟล์ zip เสีย"))?;
        total += e.size();
        if total > 4 * MAX_PACK { return Err(Error::msg("ไฟล์ข้างในใหญ่ผิดปกติ")); }
        if let Some(d) = out.parent() { std::fs::create_dir_all(d)?; }
        let mut w = std::fs::File::create(&out)?;
        std::io::copy(&mut (&mut e).take(4 * MAX_PACK), &mut w)?;
        if (k + 1) % 40 == 0 { ctx.progress("pack", format!("กำลังแตกไฟล์ {}/{}", k + 1, names.len()), None); }
    }
    Ok(())
}

pub async fn import_pack(ctx: &Ctx, file: &Path) -> Result<Custom> {
    let mut z = open_zip(file)?;
    let man: Value = read_entry(&mut z, "nxpack.json").ok_or_else(|| Error::msg("ไม่ใช่ไฟล์ .nxpack ของ Nexia")).and_then(|b| serde_json::from_slice(&b).map_err(|_| Error::msg("ไฟล์ .nxpack เสีย")))?;
    if man["format"] != 1 { return Err(Error::msg("ไฟล์ .nxpack เวอร์ชันนี้ยังไม่รองรับ — อัปเดต Nexia ก่อน")); }
    let s = |k: &str| man[k].as_str().map(String::from);
    let m = create(&Input { name: s("name"), mc_version: s("mc_version"), loader: s("loader"), loader_version: s("loader_version"), ram_mb: man["ram_mb"].as_f64(), description: s("description"), modpack: None })?;
    let dir = paths::instance_dir(&m.id);
    let r: Result<()> = async {
        extract(ctx, &mut z, &dir, "overrides/", &nxpack_allowed)?;
        drop(z);
        // มอดที่เจ้าของลงเอง: ไฟล์มากับแพคแล้ว → ขึ้นรายการให้เหมือนเครื่องต้นทาง
        let own: Vec<extras::Item> = man["local"].as_array().into_iter().flatten().take(1000).filter_map(|v| serde_json::from_value(v.clone()).ok())
            .filter(|x: &extras::Item| is_local(x) && extras::safe_name(&x.file) && extras::kind_dir(&x.kind).map(|d| dir.join(d).join(&x.file).is_file()).unwrap_or(false)).collect();
        if !own.is_empty() { extras::write_list(&dir, &own)?; }
        let list: Vec<Value> = man["modrinth"].as_array().cloned().unwrap_or_default().into_iter().take(1000).collect();
        // แพคที่ส่งออกก่อน 2.3.1: มอดลงเองถูกใส่มาเป็นลิงก์ที่โหลดไม่ได้ → บอกชื่อให้ไปขอไฟล์
        let (lost, list): (Vec<Value>, Vec<Value>) = list.into_iter().partition(|x| x["version"] == "local");
        for x in &lost { ctx.warn(format!("⚠ แพคนี้ไม่มีไฟล์มอด {} (ส่งออกจาก Nexia รุ่นเก่า) — ให้เจ้าของอัปเดตแล้วส่งออกใหม่", x["file"].as_str().unwrap_or(""))); }
        let log = |l: &str| ctx.warn(l);
        let ir = m.inst_ref();
        let o = InstallOpts { game_dir: &dir, inst: &ir, have_ids: &[], no_mods: false, no_deps: true, log: &log };
        for (i, x) in list.iter().enumerate() {
            ctx.check()?;
            let t = x["title"].as_str().or(x["file"].as_str()).unwrap_or("").chars().take(40).collect::<String>();
            ctx.progress("pack", format!("กำลังโหลดจาก Modrinth {}/{}: {t}", i + 1, list.len()), Some((i + 1) as f64 / list.len().max(1) as f64));
            let v = x["version"].as_str().map(String::from).unwrap_or_else(|| x["version"].to_string());
            if let Err(e) = extras::install(&o, &v, 0).await { ctx.warn(format!("⚠ โหลด {t} ไม่สำเร็จ: {}", e.message)); }
        }
        Ok(())
    }.await;
    if let Err(e) = r { let _ = remove(&m.id); return Err(e); }
    Ok(m)
}

const MR_HOSTS: [&str; 6] = ["https://cdn.modrinth.com/", "https://github.com/", "https://raw.githubusercontent.com/", "https://objects.githubusercontent.com/", "https://release-assets.githubusercontent.com/", "https://gitlab.com/"];

#[derive(Default)]
pub struct PackMeta { pub title: String, pub project: String, pub version: String, pub number: String }

/// ลงมอดแพค Modrinth (.mrpack) เป็น instance ใหม่ · คืน instance + ไฟล์ที่โหลดไม่ได้
pub async fn import_mrpack(ctx: &Ctx, file: &Path, meta: &PackMeta) -> Result<(Custom, Vec<String>)> {
    let mut z = open_zip(file)?;
    let idx: Value = read_entry(&mut z, "modrinth.index.json").ok_or_else(|| Error::msg("ไม่ใช่ไฟล์มอดแพคของ Modrinth (.mrpack)")).and_then(|b| serde_json::from_slice(&b).map_err(|_| Error::msg("ไฟล์มอดแพคเสีย")))?;
    if idx["formatVersion"] != 1 || idx["game"] != "minecraft" { return Err(Error::msg("มอดแพคนี้ยังไม่รองรับ")); }
    let deps = &idx["dependencies"];
    let mcv = deps["minecraft"].as_str().ok_or_else(|| Error::msg("มอดแพคไม่ได้ระบุเวอร์ชัน Minecraft"))?;
    if !deps["quilt-loader"].is_null() { return Err(Error::msg("มอดแพคนี้ใช้ Quilt — Nexia ยังไม่รองรับ Quilt")); }
    let lk = [("fabric-loader", "fabric"), ("forge", "forge"), ("neoforge", "neoforge")].into_iter().find(|(k, _)| deps[*k].is_string());
    let title = if meta.title.is_empty() { idx["name"].as_str().unwrap_or("Modpack").to_string() } else { meta.title.clone() };
    let desc = idx["summary"].as_str().map(String::from).unwrap_or_else(|| if meta.number.is_empty() { String::new() } else { format!("มอดแพค {}", meta.number) });
    let m = create(&Input { name: Some(title.chars().take(48).collect()), mc_version: Some(mcv.into()), loader: Some(lk.map(|x| x.1).unwrap_or("vanilla").into()),
        loader_version: lk.and_then(|(k, _)| deps[k].as_str().map(String::from)), ram_mb: Some(6144.0), description: Some(desc), modpack: None })?;
    let dir = paths::instance_dir(&m.id);
    let failed = Mutex::new(vec![]);
    let r: Result<()> = async {
        let files: Vec<Value> = idx["files"].as_array().cloned().unwrap_or_default().into_iter()
            .filter(|f| f["env"]["client"] != "unsupported")
            .filter(|f| f["path"].as_str().map(|p| { let p = p.replace('\\', "/"); !bad_rel(&p) && !exe_like(&p) }).unwrap_or(false)).collect();
        if files.len() > 3000 { return Err(Error::msg("มอดแพคนี้มีไฟล์เยอะผิดปกติ")); }
        let done = std::sync::atomic::AtomicUsize::new(0);
        let n = files.len();
        let log = |l: &str| ctx.warn(l);
        use futures_util::stream::{self, StreamExt};
        stream::iter(files.iter()).for_each_concurrent(6, |f| { let (dir, failed, done, log) = (&dir, &failed, &done, &log); async move {
            if ctx.cancelled() { return; }
            let rel = f["path"].as_str().unwrap_or_default().replace('\\', "/");
            let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
            let Ok(out) = paths::inside(dir, &rel) else { return };
            let urls: Vec<&str> = f["downloads"].as_array().into_iter().flatten().filter_map(|u| u.as_str()).filter(|u| MR_HOSTS.iter().any(|h| u.starts_with(h))).collect();
            let (mut ok, mut last) = (false, String::from("ไม่มีลิงก์ที่เชื่อถือได้"));
            for u in urls {
                match extras::dl(u, &out, f["fileSize"].as_u64(), f["hashes"]["sha1"].as_str().map(String::from), &name, log, Some(ctx.cancel.clone())).await {
                    Ok(()) => { ok = true; break; }
                    Err(e) if e.cancelled => return,
                    Err(e) => last = e.message,
                }
            }
            if !ok { failed.lock().unwrap().push(rel.clone()); ctx.warn(format!("⚠ โหลด {name} ไม่สำเร็จ: {last}")); }
            let d = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            ctx.progress("pack", format!("กำลังลงมอดแพค {d}/{n}: {}", name.chars().take(40).collect::<String>()), Some(d as f64 / n.max(1) as f64));
        } }).await;
        ctx.check()?;
        for pre in ["overrides/", "client-overrides/"] { extract(ctx, &mut z, &dir, pre, &|_| true)?; }
        Ok(())
    }.await;
    if let Err(e) = r { let _ = remove(&m.id); return Err(e); }
    let mut m = m;
    if !meta.project.is_empty() { if let Ok(u) = update(&m.id, &Input { modpack: Some(Modpack { project: meta.project.clone(), version: meta.version.clone(), number: meta.number.clone() }), ..Default::default() }) { m = u; } }
    Ok((m, failed.into_inner().unwrap()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ids_and_versions() {
        assert!(is_custom("c_0123456789ab") && !is_custom("c_../../x") && !is_custom("srv1"));
        assert_eq!(neoforge_prefix("1.21.1").as_deref(), Some("21.1."));
        assert_eq!(neoforge_prefix("1.21").as_deref(), Some("21.0."));
        assert_eq!(neoforge_prefix("1.20.1").as_deref(), Some("1.20.1-"));
        assert_eq!(neoforge_prefix("26.3").as_deref(), Some("26.3.0."));
        assert_eq!(neoforge_prefix("26.3.1").as_deref(), Some("26.3.1."));
        let mut v = vec!["21.1.9", "21.1.77", "21.1.100-beta"];
        v.sort_by(|a, b| ver_cmp(a, b));
        assert_eq!(v, vec!["21.1.100-beta", "21.1.77", "21.1.9"]);
        assert!(bad_rel("../x") && bad_rel("a/../../b") && bad_rel("C:/x") && !bad_rel("mods/a.jar"));
        assert!(nxpack_allowed("config/a.toml") && !nxpack_allowed("evil.txt"));
    }
}

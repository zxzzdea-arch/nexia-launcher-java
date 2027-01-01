//! คลังของเสริมจาก Modrinth — ผู้เล่นลงมอด / shader / resource pack เพิ่มเองได้ต่อ instance
//! instance เซิร์ฟ: มอดเสริมเก็บใน .nexia-extras/mods แล้วก๊อปลง mods/ (ชื่อจริง) ตอนกดเล่น · instance Custom: ลง mods/ ตรง ๆ
use crate::download::{client, download, Cipher, Opts};
use crate::fetch::{read_json, write_json};
use crate::{api, crypto, vault, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const API: &str = "https://api.modrinth.com/v2";
pub const UA: &str = "NexiaStudio/NexiaLauncher (nexiateam.site)";
const BIG: u64 = 300 * 1048576;

pub fn kind_dir(kind: &str) -> Option<&'static str> { match kind { "mod" => Some("mods"), "shader" => Some("shaderpacks"), "resourcepack" => Some("resourcepacks"), _ => None } }

static RELAY_AT: Mutex<Option<Instant>> = Mutex::new(None);
fn relay_on() -> bool { RELAY_AT.lock().unwrap().map(|t| t.elapsed() < Duration::from_secs(600)).unwrap_or(false) }
fn mark_relay() { *RELAY_AT.lock().unwrap() = Some(Instant::now()); }

/// GET Modrinth · เน็ตบางเจ้าเข้าไม่ได้ → ผ่านเซิร์ฟ Nexia (/mr/api)
pub async fn get(p: &str) -> Result<Value> {
    let relay = || async { let b = api::base(false).await; client().get(format!("{b}/mr/api{p}")).header("User-Agent", UA).timeout(Duration::from_secs(20)).send().await };
    let mut r = if relay_on() { relay().await.ok() } else { None };
    let bad = |r: &Option<reqwest::Response>| r.as_ref().map(|x| !x.status().is_success() && x.status() != 404 && x.status() != 429).unwrap_or(true);
    if bad(&r) {
        r = match client().get(format!("{API}{p}")).header("User-Agent", UA).timeout(Duration::from_secs(15)).send().await {
            Ok(x) => Some(x),
            Err(_) => match relay().await { Ok(x) => { mark_relay(); Some(x) } Err(_) => return Err(Error::msg("เชื่อมต่อ Modrinth ไม่ได้ — เช็กเน็ต หรือลองปิด VPN/DNS ที่บล็อก")) },
        };
    }
    let r = r.unwrap();
    match r.status().as_u16() {
        404 => Err(Error::msg("ไม่พบใน Modrinth")),
        429 => Err(Error::msg("Modrinth ให้รอสักครู่ (ค้นหาถี่เกินไป)")),
        s if !(200..300).contains(&s) => Err(Error::msg(format!("เชื่อมต่อ Modrinth ไม่ได้ ({s})"))),
        _ => Ok(r.json().await?),
    }
}

fn q(pairs: &[(&str, Option<String>)]) -> String {
    pairs.iter().filter_map(|(k, v)| v.as_ref().filter(|v| !v.is_empty()).map(|v| format!("{k}={}", url::form_urlencoded::byte_serialize(v.as_bytes()).collect::<String>()))).collect::<Vec<_>>().join("&")
}

/// modrinth.com/mod/<slug> → slug
pub fn parse_link(s: &str) -> Option<String> {
    let s = s.trim();
    let s = s.strip_prefix("https://").or_else(|| s.strip_prefix("http://")).unwrap_or(s);
    let s = s.strip_prefix("www.").unwrap_or(s);
    let rest = s.strip_prefix("modrinth.com/")?;
    let mut it = rest.split('/');
    let t = it.next()?.to_lowercase();
    if !["mod", "shader", "resourcepack", "plugin", "datapack", "modpack"].contains(&t.as_str()) { return None; }
    let slug: String = it.next()?.chars().take_while(|c| c.is_ascii_alphanumeric() || "_.-".contains(*c)).collect();
    (2..=64).contains(&slug.len()).then_some(slug)
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct InstRef { pub mc_version: String, #[serde(default)] pub loader: Option<String> }
impl InstRef { fn loader(&self) -> String { self.loader.clone().unwrap_or_default().to_lowercase() } }

fn slim(p: &Value) -> Value {
    serde_json::json!({ "id": p["project_id"].as_str().or(p["id"].as_str()), "slug": p["slug"], "title": p["title"], "desc": p["description"], "icon": p["icon_url"].as_str().unwrap_or(""),
        "downloads": p["downloads"].as_u64().unwrap_or(0), "kind": p["project_type"], "author": p["author"].as_str().unwrap_or(""), "categories": if p["categories"].is_array() { p["categories"].clone() } else { p["display_categories"].clone() } })
}

pub async fn search(kind: &str, query: &str, inst: &InstRef, offset: u32) -> Result<Value> {
    kind_dir(kind).ok_or_else(|| Error::msg("ประเภทไม่ถูกต้อง"))?;
    if let Some(slug) = parse_link(query) {
        let p = get(&format!("/project/{slug}")).await?;
        return Ok(serde_json::json!({ "hits": [slim(&p)], "total": 1 }));
    }
    let mut facets = vec![vec![format!("project_type:{kind}")]];
    if !inst.mc_version.is_empty() { facets.push(vec![format!("versions:{}", inst.mc_version)]); }
    if kind == "mod" && !inst.loader().is_empty() && inst.loader() != "vanilla" { facets.push(vec![format!("categories:{}", inst.loader())]); }
    let r = get(&format!("/search?{}", q(&[("query", Some(query.into())), ("facets", Some(serde_json::to_string(&facets)?)), ("limit", Some("20".into())), ("offset", Some(offset.to_string())), ("index", Some(if query.is_empty() { "downloads" } else { "relevance" }.into()))]))).await?;
    Ok(serde_json::json!({ "hits": r["hits"].as_array().into_iter().flatten().map(slim).collect::<Vec<_>>(), "total": r["total_hits"].as_u64().unwrap_or(0) }))
}

fn primary(v: &Value) -> Option<&Value> { let fs = v["files"].as_array()?; fs.iter().find(|f| f["primary"] == true).or(fs.first()) }

/// รุ่นที่ใช้กับ instance นี้ได้ (+ รุ่นแนะนำ)
pub async fn versions(id: &str, kind: &str, inst: &InstRef) -> Result<Value> {
    let gv = (!inst.mc_version.is_empty()).then(|| serde_json::to_string(&[&inst.mc_version]).unwrap());
    let ld = (kind == "mod" && !inst.loader().is_empty() && inst.loader() != "vanilla").then(|| serde_json::to_string(&[inst.loader()]).unwrap());
    let mut list = get(&format!("/project/{}/version?{}", enc(id), q(&[("game_versions", gv), ("loaders", ld)]))).await?.as_array().cloned().unwrap_or_default();
    let ok = !list.is_empty();
    if !ok { list = get(&format!("/project/{}/version", enc(id))).await?.as_array().cloned().unwrap_or_default().into_iter().take(15).collect(); }
    let rel = |v: &&Value| v["version_type"] == "release";
    let rec = if ok { list.iter().find(|v| v["featured"] == true && rel(v)).or_else(|| list.iter().find(rel)).or(list.first()).and_then(|v| v["id"].as_str()) } else { None };
    Ok(serde_json::json!({ "compatible": ok, "recommended": rec, "list": list.iter().take(30).map(|v| serde_json::json!({
        "id": v["id"], "name": v["name"], "number": v["version_number"], "type": v["version_type"], "games": v["game_versions"], "loaders": v["loaders"], "date": v["date_published"],
        "size": primary(v).and_then(|f| f["size"].as_u64()).unwrap_or(0) })).collect::<Vec<_>>() }))
}
fn enc(s: &str) -> String { url::form_urlencoded::byte_serialize(s.as_bytes()).collect() }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Item {
    pub project: String, #[serde(default)] pub slug: String, #[serde(default)] pub title: String, #[serde(default)] pub icon: String,
    pub kind: String, pub version: String, #[serde(default)] pub number: String, pub file: String, #[serde(default)] pub size: u64,
    #[serde(default)] pub sha1: String, #[serde(default = "yes")] pub enabled: bool, #[serde(default)] pub added: u64, #[serde(default)] pub ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub missing: Option<bool>,
}
fn yes() -> bool { true }

fn extras_dir(g: &Path) -> PathBuf { g.join(".nexia-extras") }
pub fn read_list(g: &Path) -> Vec<Item> { read_json(&extras_dir(g).join("extras.json")).and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default() }
pub fn write_list(g: &Path, l: &[Item]) -> Result<()> { write_json(&extras_dir(g).join("extras.json"), &serde_json::to_value(l)?) }
pub fn is_custom_dir(g: &Path) -> bool { g.join("nexia-custom.json").exists() }
pub fn file_of(g: &Path, x: &Item) -> PathBuf {
    if x.kind == "mod" && !is_custom_dir(g) { extras_dir(g).join("mods").join(&x.file) } else { g.join(kind_dir(&x.kind).unwrap_or("mods")).join(&x.file) }
}
pub fn safe_name(n: &str) -> bool {
    !n.is_empty() && n.chars().count() <= 180 && !n.chars().all(|c| c == '.') && !n.chars().any(|c| "\\/:*?\"<>|".contains(c) || (c as u32) < 0x20)
}
fn disabled(p: &Path) -> PathBuf { PathBuf::from(format!("{}.disabled", p.display())) }
fn now_ms() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) }

/// โหลดจาก cdn.modrinth.com — ไม่ได้ก็ผ่านเซิร์ฟ Nexia (ตรวจ hash เหมือนเดิม)
pub async fn dl(url: &str, dest: &Path, size: Option<u64>, sha1: Option<String>, label: &str, log: &(dyn Fn(&str) + Send + Sync), cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>) -> Result<()> {
    let is_cdn = url.starts_with("https://cdn.modrinth.com/data/");
    let relay = || async { format!("{}/mr/cdn/{}", api::base(false).await, url.trim_start_matches("https://cdn.modrinth.com/")) };
    let o = |retries: u32| Opts { size, sha1: sha1.clone(), label: label.into(), retries, cipher: if sha1.is_some() { Cipher::Shield } else { Cipher::None }, headers: vec![("User-Agent".into(), UA.into())], cancel: cancel.clone(), on_bytes: None, log: Some(log) };
    if is_cdn && relay_on() { match download(&relay().await, dest, o(3)).await { Ok(()) => return Ok(()), Err(e) if e.cancelled => return Err(e), Err(_) => {} } }
    match download(url, dest, o(if is_cdn { 3 } else { 5 })).await {
        Ok(()) => Ok(()),
        Err(e) if e.cancelled || !is_cdn => Err(e),
        Err(_) => {
            log(&format!("⚠ {label}: โหลดตรงจาก Modrinth ไม่ได้ — ลองผ่านเซิร์ฟเวอร์ Nexia"));
            download(&relay().await, dest, o(4)).await?;
            mark_relay();
            Ok(())
        }
    }
}

fn sha512_file(p: &Path) -> Result<String> {
    use sha2::{Digest, Sha512};
    let mut h = Sha512::new();
    std::io::copy(&mut std::fs::File::open(p)?, &mut h)?;
    Ok(hex::encode(h.finalize()))
}

pub struct InstallOpts<'a> { pub game_dir: &'a Path, pub inst: &'a InstRef, pub have_ids: &'a [String], pub no_mods: bool, pub no_deps: bool, pub log: &'a (dyn Fn(&str) + Send + Sync) }

/// ลงรุ่นที่เลือก (+ มอดที่ต้องใช้ร่วม) · คืนชื่อที่ลงทั้งหมด
pub fn install<'a>(o: &'a InstallOpts<'a>, version_id: &'a str, depth: u32) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(Item, Vec<String>)>> + Send + 'a>> {
    Box::pin(async move {
        let v = get(&format!("/version/{}", enc(version_id))).await?;
        let p = get(&format!("/project/{}", enc(v["project_id"].as_str().unwrap_or_default()))).await?;
        let kind = p["project_type"].as_str().unwrap_or_default().to_string();
        if kind_dir(&kind).is_none() { return Err(Error::msg("ลงได้เฉพาะ มอด / shader / resource pack")); }
        if kind == "mod" && o.no_mods { return Err(Error::msg("ปิดเกมก่อนแล้วค่อยลงมอด (shader / resource pack ลงตอนเปิดเกมได้)")); }
        let f = primary(&v).ok_or_else(|| Error::msg("รุ่นนี้ไม่มีไฟล์"))?;
        let url = f["url"].as_str().unwrap_or_default();
        let fname = f["filename"].as_str().unwrap_or_default().to_string();
        let size = f["size"].as_u64().unwrap_or(0);
        if !url.starts_with("https://cdn.modrinth.com/") { return Err(Error::msg("ลิงก์ไฟล์ไม่ใช่ของ Modrinth")); }
        let ext_ok = if kind == "mod" { fname.to_lowercase().ends_with(".jar") } else { fname.to_lowercase().ends_with(".zip") };
        if !safe_name(&fname) || !ext_ok { return Err(Error::msg(format!("ชื่อไฟล์ไม่ถูกต้อง: {fname}"))); }
        if size > BIG { return Err(Error::msg("ไฟล์ใหญ่เกินไป")); }
        let pid = p["id"].as_str().unwrap_or_default().to_string();
        let old = read_list(o.game_dir).into_iter().find(|x| x.project == pid);
        let mut item = Item { project: pid.clone(), slug: p["slug"].as_str().unwrap_or_default().into(), title: p["title"].as_str().unwrap_or_default().into(), icon: p["icon_url"].as_str().unwrap_or_default().into(),
            kind: kind.clone(), version: v["id"].as_str().unwrap_or_default().into(), number: v["version_number"].as_str().unwrap_or_default().into(), file: fname.clone(), size,
            sha1: f["hashes"]["sha1"].as_str().unwrap_or_default().into(), enabled: true, added: now_ms(), ids: vec![], missing: None };
        let dest = file_of(o.game_dir, &item);
        std::fs::create_dir_all(dest.parent().unwrap())?;
        let tmp = PathBuf::from(format!("{}.part-{}", dest.display(), hex::encode(rand::random::<[u8; 4]>())));
        let r: Result<()> = async {
            dl(url, &tmp, Some(size), f["hashes"]["sha1"].as_str().map(String::from), &fname, o.log, None).await?;
            if let Some(want) = f["hashes"]["sha512"].as_str() { if sha512_file(&tmp)? != want { return Err(Error::msg("ไฟล์ที่โหลดมาไม่ตรงกับ Modrinth")); } }
            if let Some(old) = &old { let of = file_of(o.game_dir, old); for x in [disabled(&of), of] { if x != dest { let _ = std::fs::remove_file(x); } } }
            std::fs::rename(&tmp, &dest)?;
            Ok(())
        }.await;
        if let Err(e) = r { let _ = std::fs::remove_file(&tmp); return Err(e); }
        if kind == "mod" { if let Ok(b) = std::fs::read(&dest) { item.ids = vault::mod_info(&b).ids; } }
        let mut next: Vec<Item> = read_list(o.game_dir).into_iter().filter(|x| x.project != pid).collect();
        next.push(item.clone());
        write_list(o.game_dir, &next)?;
        (o.log)(&format!("✓ ลง{} {} {}", match kind.as_str() { "mod" => "มอด", "shader" => " shader", _ => " resource pack" }, item.title, item.number));
        let mut added = vec![item.title.clone()];
        if kind == "mod" && depth < 2 && !o.no_deps {
            let have: std::collections::HashSet<String> = o.have_ids.iter().cloned().chain(next.iter().flat_map(|x| std::iter::once(x.slug.clone()).chain(x.ids.clone()))).map(|s| s.to_lowercase()).collect();
            for d in v["dependencies"].as_array().into_iter().flatten() {
                let Some(dpid) = d["project_id"].as_str() else { continue };
                if d["dependency_type"] != "required" || next.iter().any(|x| x.project == dpid) { continue; }
                let r: Result<()> = async {
                    let dp = get(&format!("/project/{}", enc(dpid))).await?;
                    let slug = dp["slug"].as_str().unwrap_or_default().to_lowercase();
                    if have.contains(&slug) || have.contains(&slug.replace('-', "_")) { return Ok(()); }
                    let rec = match d["version_id"].as_str() { Some(v) => Some(v.to_string()), None => versions(dpid, "mod", o.inst).await?["recommended"].as_str().map(String::from) };
                    let Some(rec) = rec else { (o.log)(&format!("⚠ {} ต้องใช้ {} แต่หารุ่นที่ตรงไม่เจอ", item.title, dp["title"].as_str().unwrap_or(""))); return Ok(()) };
                    let (_, a) = install(o, &rec, depth + 1).await?;
                    added.extend(a);
                    Ok(())
                }.await;
                if let Err(e) = r { (o.log)(&format!("⚠ ลงมอดที่ต้องใช้ร่วมไม่สำเร็จ: {}", e.message)); }
            }
        }
        Ok((item, added))
    })
}

fn busy(e: &std::io::Error) -> bool { matches!(e.kind(), std::io::ErrorKind::PermissionDenied) || e.raw_os_error() == Some(32) }

pub fn set_enabled(g: &Path, project: &str, on: bool) -> Result<()> {
    let mut list = read_list(g);
    let x = list.iter_mut().find(|i| i.project == project).ok_or_else(|| Error::msg("ไม่พบรายการนี้"))?;
    if x.kind != "mod" || is_custom_dir(g) {
        let a = file_of(g, x);
        let b = disabled(&a);
        let r = if on { std::fs::rename(&b, &a) } else { std::fs::rename(&a, &b) };
        if let Err(e) = r { if busy(&e) { return Err(Error::msg("ไฟล์นี้เกมใช้อยู่ — ปิดใช้งานในเกมก่อน (ตั้งค่า → Shader/Resource Packs) แล้วลองใหม่")); } }
    }
    x.enabled = on;
    if !on { let x = x.clone(); unplace(g, &x); }
    write_list(g, &list)
}

pub fn remove(g: &Path, project: &str) -> Result<()> {
    let list = read_list(g);
    let Some(x) = list.iter().find(|i| i.project == project) else { return Ok(()) };
    let f = file_of(g, x);
    for p in [f.clone(), disabled(&f)] {
        if let Err(e) = std::fs::remove_file(&p) { if busy(&e) { return Err(Error::msg("ไฟล์นี้เกมใช้อยู่ — ปิดใช้งานในเกมก่อนแล้วค่อยลบ")); } }
    }
    unplace(g, x);
    let project = project.to_string();
    write_list(g, &list.into_iter().filter(|i| i.project != project).collect::<Vec<_>>())
}

/// ประเภทไฟล์ที่ผู้เล่นลากมาวาง: .jar = มอด · .zip ที่มีโฟลเดอร์ shaders/ = shader · .zip อื่น = resource pack
pub fn local_kind(name: &str, bytes: &[u8]) -> Option<&'static str> {
    let l = name.to_lowercase();
    if l.ends_with(".jar") { return Some("mod"); }
    if !l.ends_with(".zip") { return None; }
    let Ok(mut z) = zip::ZipArchive::new(std::io::Cursor::new(bytes)) else { return None };
    let names: Vec<String> = (0..z.len().min(4000)).filter_map(|i| z.by_index_raw(i).ok().map(|f| f.name().to_lowercase())).collect();
    if names.iter().any(|n| n.starts_with("shaders/") || n.contains("/shaders/")) { return Some("shader"); }
    if names.iter().any(|n| n == "pack.mcmeta" || n.ends_with("/pack.mcmeta")) { return Some("resourcepack"); }
    None
}

/// ลงไฟล์ของผู้เล่นเอง (ลากมาวาง / เลือกไฟล์) — เก็บเป็นของเสริม จึงอยู่ครบหลังแอดมินอัปเดต instance
/// `have_ids` = modId ที่มีอยู่แล้ว (มอดของแอดมิน / ตัวที่ลงไว้) กันลงซ้ำ
pub fn add_local(g: &Path, name: &str, bytes: &[u8], have_ids: &[String]) -> Result<Item> {
    let name = name.trim().to_string();
    if !safe_name(&name) { return Err(Error::msg("ชื่อไฟล์ใช้ไม่ได้")); }
    if bytes.len() < 22 || bytes.len() > 400 * 1048576 { return Err(Error::msg(format!("{name}: ไฟล์เสียหรือใหญ่เกินไป"))); }
    let Some(kind) = local_kind(&name, bytes) else { return Err(Error::msg(format!("{name}: ใส่ได้เฉพาะมอด (.jar), shader หรือ resource pack (.zip)"))) };
    let info = if kind == "mod" { vault::mod_info(bytes) } else { Default::default() };
    if kind == "mod" && info.ids.is_empty() && zip::ZipArchive::new(std::io::Cursor::new(bytes)).is_err() { return Err(Error::msg(format!("{name}: ไม่ใช่ไฟล์มอดที่ถูกต้อง"))); }
    if let Some(dup) = info.ids.iter().find(|i| i.as_str() != "minecraft" && have_ids.iter().any(|h| h.eq_ignore_ascii_case(i))) {
        return Err(Error::msg(format!("{name}: มีมอด {dup} อยู่แล้ว ไม่ต้องลงซ้ำ")));
    }
    let sha1 = crypto::sha1_hex(bytes);
    let mut list = read_list(g);
    if let Some(x) = list.iter().find(|x| x.sha1 == sha1) { return Err(Error::msg(format!("{name}: ลงไว้แล้ว ({})", x.title))); }
    // ชื่อไฟล์ซ้ำกับของเดิม → ต่อท้ายเลข
    let dir = |f: &str| file_of(g, &Item { project: String::new(), slug: String::new(), title: String::new(), icon: String::new(), kind: kind.into(), version: String::new(), number: String::new(), file: f.into(), size: 0, sha1: String::new(), enabled: true, added: 0, ids: vec![], missing: None });
    let (stem, ext) = match name.rfind('.') { Some(i) => (name[..i].to_string(), name[i..].to_string()), None => (name.clone(), String::new()) };
    let mut file = name.clone();
    let mut n = 2;
    while dir(&file).exists() || disabled(&dir(&file)).exists() || list.iter().any(|x| x.kind == kind && x.file.eq_ignore_ascii_case(&file)) { file = format!("{stem} ({n}){ext}"); n += 1; }
    let dest = dir(&file);
    if let Some(p) = dest.parent() { std::fs::create_dir_all(p)?; }
    let tmp = PathBuf::from(format!("{}.part", dest.display()));
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, &dest)?;
    let item = Item {
        project: format!("local-{}", &sha1[..16]), slug: String::new(),
        title: info.name.clone().filter(|t| !t.trim().is_empty()).unwrap_or_else(|| stem.clone()), icon: String::new(),
        kind: kind.into(), version: "local".into(), number: "ไฟล์ของคุณ".into(), file, size: bytes.len() as u64, sha1,
        enabled: true, added: now_ms(), ids: info.ids, missing: None,
    };
    list.push(item.clone());
    write_list(g, &list)?;
    Ok(item)
}

/// รายการของเสริม + ไฟล์ shader/resource pack ที่ไม่ได้มาจากแอดมินหรือคลัง
pub fn state(g: &Path, admin_paths: &[String]) -> (Vec<Item>, Vec<String>) {
    let mut list = read_list(g);
    let cust = is_custom_dir(g);
    for x in list.iter_mut() {
        let f = file_of(g, x);
        let p = if (x.kind != "mod" || cust) && !x.enabled { disabled(&f) } else { f };
        x.missing = Some(!p.exists());
    }
    let known: std::collections::HashSet<String> = admin_paths.iter().cloned().chain(list.iter().filter(|x| x.kind != "mod").map(|x| format!("{}/{}", kind_dir(&x.kind).unwrap(), x.file))).map(|s| s.to_lowercase()).collect();
    let mut loose = vec![];
    for d in ["shaderpacks", "resourcepacks"] {
        for e in std::fs::read_dir(g.join(d)).into_iter().flatten().flatten() {
            let n = e.file_name().to_string_lossy().to_string();
            let rel = format!("{d}/{n}");
            let l = n.to_lowercase();
            if l.ends_with(".disabled") || l.ends_with(".part") || l.contains(".part-") || known.contains(&rel.to_lowercase()) { continue; }
            loose.push(rel);
        }
    }
    (list, loose)
}

// มอดเสริมที่ก๊อปลง mods/ ไว้: { ชื่อไฟล์: sha1 } — รู้ว่าไฟล์ไหนเป็นของเรา จะได้ไม่ลบมอดของแอดมิน/ที่ผู้เล่นวางเอง
type Placed = std::collections::BTreeMap<String, String>;
fn placed_file(g: &Path) -> PathBuf { extras_dir(g).join("placed.json") }
fn read_placed(g: &Path) -> Placed { read_json(&placed_file(g)).and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default() }
fn sha1_of(p: &Path) -> Option<String> { std::fs::read(p).ok().map(|b| crypto::sha1_hex(&b)) }
fn take_back(g: &Path, name: &str, sha1: &str) { let p = g.join("mods").join(name); if safe_name(name) && sha1_of(&p).as_deref() == Some(sha1) { let _ = std::fs::remove_file(p); } }

/// เอามอดเสริมตัวนี้ออกจาก mods/ (ตอนลบ/ปิดในคลังเสริม)
fn unplace(g: &Path, x: &Item) {
    if x.kind != "mod" || is_custom_dir(g) { return; }
    let mut pl = read_placed(g);
    let names: Vec<String> = pl.iter().filter(|(n, s)| **s == x.sha1 || **n == x.file).map(|(n, _)| n.clone()).collect();
    for n in &names { if let Some(s) = pl.remove(n) { take_back(g, n, &s); } }
    if !names.is_empty() { let _ = write_json(&placed_file(g), &serde_json::to_value(pl).unwrap_or_default()); }
}

/// ตอนกดเล่น (instance เซิร์ฟ): มอดเสริมที่เปิดอยู่ไปอยู่ใน mods/ ด้วยชื่อจริง · ตัวที่เลิกใช้เอาออก
pub fn materialize(g: &Path, log: &dyn Fn(&str)) -> Result<Vec<String>> {
    let dir = g.join("mods");
    std::fs::create_dir_all(&dir)?;
    let old = read_placed(g);
    let mut now = Placed::new();
    let mut want = vec![];
    for x in read_list(g).into_iter().filter(|x| x.kind == "mod" && x.enabled) {
        match sha1_of(&file_of(g, &x)) { Some(s) => want.push((x, s)), None => log(&format!("⚠ ไม่พบไฟล์มอดเสริม {} — ลองลงใหม่ในคลังเสริม", x.title)) }
    }
    for (n, s) in &old { if !want.iter().any(|(_, w)| w == s) { take_back(g, n, s); } }
    let mut names = vec![];
    for (x, s) in want {
        // วางไว้แล้วตั้งแต่รอบก่อน
        if let Some((n, _)) = old.iter().find(|(n, o)| **o == s && sha1_of(&dir.join(n)).as_deref() == Some(s.as_str())) { now.insert(n.clone(), s); names.push(n.clone()); continue; }
        let mut name = x.file.clone();
        if dir.join(&name).exists() {
            if sha1_of(&dir.join(&name)).as_deref() == Some(s.as_str()) { names.push(name); continue; } // มีไฟล์เดียวกันอยู่แล้ว (ไม่ใช่ของเรา)
            name = format!("extra-{}", x.file);
        }
        std::fs::copy(file_of(g, &x), dir.join(&name))?;
        now.insert(name.clone(), s);
        names.push(name);
    }
    if now != old { write_json(&placed_file(g), &serde_json::to_value(&now)?)?; }
    Ok(names)
}

// ---------------- มอดแพค (.mrpack) ----------------
pub async fn search_packs(query: &str, offset: u32) -> Result<Value> {
    let facets = serde_json::to_string(&[["project_type:modpack"]])?;
    let r = get(&format!("/search?{}", q(&[("query", Some(query.into())), ("facets", Some(facets)), ("limit", Some("20".into())), ("offset", Some(offset.to_string())), ("index", Some(if query.is_empty() { "downloads" } else { "relevance" }.into()))]))).await?;
    let ld = ["fabric", "forge", "neoforge", "quilt"];
    Ok(serde_json::json!({ "total": r["total_hits"].as_u64().unwrap_or(0), "hits": r["hits"].as_array().into_iter().flatten().map(|p| serde_json::json!({
        "id": p["project_id"], "slug": p["slug"], "title": p["title"], "desc": p["description"].as_str().unwrap_or(""), "icon": p["icon_url"].as_str().unwrap_or(""), "downloads": p["downloads"].as_u64().unwrap_or(0),
        "loaders": p["categories"].as_array().into_iter().flatten().filter(|c| ld.contains(&c.as_str().unwrap_or(""))).collect::<Vec<_>>(),
        "mc": p["versions"].as_array().and_then(|v| v.last()).and_then(|v| v.as_str()).unwrap_or("") })).collect::<Vec<_>>() }))
}
fn mrpack_file(v: &Value) -> Option<&Value> {
    let fs = v["files"].as_array()?;
    let is = |f: &&Value| f["filename"].as_str().map(|n| n.to_lowercase().ends_with(".mrpack")).unwrap_or(false);
    fs.iter().find(|f| f["primary"] == true && is(f)).or_else(|| fs.iter().find(is))
}
pub async fn pack_versions(id: &str) -> Result<Value> {
    let vs = get(&format!("/project/{}/version", enc(id))).await?;
    let list: Vec<Value> = vs.as_array().into_iter().flatten().filter_map(|v| mrpack_file(v).map(|f| serde_json::json!({
        "id": v["id"], "number": v["version_number"], "name": v["name"], "type": v["version_type"], "games": v["game_versions"], "loaders": v["loaders"], "size": f["size"], "date": v["date_published"] }))).take(60).collect();
    let not_quilt = |v: &&Value| !v["loaders"].as_array().map(|l| !l.is_empty() && l.iter().all(|x| x == "quilt")).unwrap_or(false);
    let ok: Vec<&Value> = list.iter().filter(not_quilt).collect();
    let rec = ok.iter().find(|v| v["type"] == "release").or(ok.first()).map(|v| v["id"].clone()).or_else(|| list.first().map(|v| v["id"].clone()));
    Ok(serde_json::json!({ "list": list, "recommended": rec }))
}
pub struct Fetched { pub file: PathBuf, pub title: String, pub project: String, pub version: String, pub number: String }
pub async fn fetch_pack(version_id: &str, cache_dir: &Path, log: &(dyn Fn(&str) + Send + Sync)) -> Result<Fetched> {
    let v = get(&format!("/version/{}", enc(version_id))).await?;
    let f = mrpack_file(&v).ok_or_else(|| Error::msg("รุ่นนี้ไม่มีไฟล์มอดแพค (.mrpack)"))?;
    let project = v["project_id"].as_str().unwrap_or_default().to_string();
    let title = get(&format!("/project/{}", enc(&project))).await.ok().and_then(|p| p["title"].as_str().map(String::from)).unwrap_or_default();
    std::fs::create_dir_all(cache_dir)?;
    let vid = v["id"].as_str().unwrap_or(version_id).to_string();
    let dest = cache_dir.join(format!("pack-{}.mrpack", crypto::mac(&vid, 12)));
    dl(f["url"].as_str().unwrap_or_default(), &dest, f["size"].as_u64(), f["hashes"]["sha1"].as_str().map(String::from), f["filename"].as_str().unwrap_or("modpack"), log, None).await?;
    Ok(Fetched { file: dest, title, project, version: vid, number: v["version_number"].as_str().unwrap_or_default().into() })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn links() {
        assert_eq!(parse_link("https://modrinth.com/mod/sodium").as_deref(), Some("sodium"));
        assert_eq!(parse_link("modrinth.com/shader/complementary-reimagined/versions").as_deref(), Some("complementary-reimagined"));
        assert_eq!(parse_link("sodium"), None);
        assert_eq!(parse_link("https://modrinth.com/user/abc"), None);
        assert!(safe_name("sodium-0.5.jar") && !safe_name("../x.jar") && !safe_name("a:b.jar") && !safe_name(".."));
    }
}

#[cfg(test)]
mod local_tests {
    use super::*;
    fn zip_of(files: &[(&str, &str)]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (n, c) in files { w.start_file(*n, zip::write::SimpleFileOptions::default()).unwrap(); std::io::Write::write_all(&mut w, c.as_bytes()).unwrap(); }
        w.finish().unwrap().into_inner()
    }
    #[test]
    fn add_local_keeps_in_extras() {
        let g = std::env::temp_dir().join(format!("nx-local-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&g).unwrap();
        let jar = zip_of(&[("META-INF/mods.toml", "[[mods]]\nmodId=\"coolmod\"\ndisplayName=\"Cool Mod\"\n")]);
        let x = add_local(&g, "cool-1.0.jar", &jar, &[]).unwrap();
        assert_eq!(x.kind, "mod");
        assert!(g.join(".nexia-extras/mods/cool-1.0.jar").exists());
        assert!(add_local(&g, "cool-1.0.jar", &jar, &[]).is_err(), "same file twice");
        assert!(add_local(&g, "other.jar", &zip_of(&[("META-INF/mods.toml", "[[mods]]\nmodId=\"sv\"\n")]), &["sv".into()]).is_err(), "dup id with admin");
        let sh = add_local(&g, "BSL.zip", &zip_of(&[("shaders/final.fsh", "x")]), &[]).unwrap();
        assert_eq!(sh.kind, "shader"); assert!(g.join("shaderpacks/BSL.zip").exists());
        let rp = add_local(&g, "pack.zip", &zip_of(&[("pack.mcmeta", "{}")]), &[]).unwrap();
        assert_eq!(rp.kind, "resourcepack");
        assert!(add_local(&g, "junk.zip", &zip_of(&[("a.txt", "x")]), &[]).is_err());
        assert_eq!(read_list(&g).len(), 3);
        // instance เซิร์ฟ: ไปอยู่ใน mods/ ด้วยชื่อจริง · ไฟล์ชื่อชนกับของแอดมิน/ผู้เล่น = ไม่ทับ
        std::fs::create_dir_all(g.join("mods")).unwrap();
        std::fs::write(g.join("mods/mine.jar"), b"own").unwrap();
        assert_eq!(materialize(&g, &|_| {}).unwrap(), vec!["cool-1.0.jar"]);
        assert_eq!(materialize(&g, &|_| {}).unwrap(), vec!["cool-1.0.jar"], "รอบสองใช้ไฟล์เดิม");
        set_enabled(&g, &x.project, false).unwrap();
        assert!(!g.join("mods/cool-1.0.jar").exists(), "ปิดแล้วต้องออกจาก mods");
        set_enabled(&g, &x.project, true).unwrap();
        std::fs::write(g.join("mods/cool-1.0.jar"), b"admin file").unwrap();
        assert_eq!(materialize(&g, &|_| {}).unwrap(), vec!["extra-cool-1.0.jar"]);
        remove(&g, &x.project).unwrap();
        assert!(!g.join("mods/extra-cool-1.0.jar").exists());
        assert_eq!(std::fs::read(g.join("mods/cool-1.0.jar")).unwrap(), b"admin file");
        assert!(g.join("mods/mine.jar").exists());
        assert!(!g.join(".nexia-extras/mods/cool-1.0.jar").exists());
        let _ = std::fs::remove_dir_all(&g);
    }
}

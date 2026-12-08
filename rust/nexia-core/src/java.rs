//! Java: หาในเครื่อง, ทดสอบว่ารันได้จริง, โหลดจาก Mojang และแหล่งสำรอง (Adoptium → Azul → Microsoft)
use crate::download::{download, Cipher, Opts};
use crate::fetch::{fetch_all, get_json, Job};
use crate::report::Ctx;
use crate::{paths, Error, Result};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

const JAVA_ALL: &str = "https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn runtime_dir() -> PathBuf { paths::nexia_root().join("runtime") }
fn cache_dir() -> PathBuf { paths::nexia_root().join("cache") }
fn exe(name: &str) -> String { if cfg!(windows) { format!("{name}.exe") } else { name.to_string() } }

#[derive(Debug, Clone, serde::Serialize)]
pub struct JavaInfo {
    pub path: String,
    pub home: String,
    pub src: String,
    pub version: Option<String>,
    pub major: Option<u32>,
    pub arch: Option<String>,
    pub vendor: Option<String>,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Probe { pub ok: bool, pub version: Option<String>, pub major: Option<u32>, pub arch: Option<String>, pub error: Option<String> }

pub fn major_of(v: &str) -> u32 {
    let v = v.strip_prefix("1.").unwrap_or(v);
    v.split(|c: char| !c.is_ascii_digit()).next().and_then(|s| s.parse().ok()).unwrap_or(0)
}

/// java.exe → javaw.exe (ไม่มีหน้าต่าง console) ถ้ามี
pub fn to_javaw(p: &Path) -> PathBuf {
    let w = p.with_file_name(exe("javaw"));
    if p.file_name().map(|n| n.to_string_lossy().to_lowercase() == exe("java")).unwrap_or(false) && w.exists() { w } else { p.to_path_buf() }
}
pub fn to_java(p: &Path) -> PathBuf { let j = p.with_file_name(exe("java")); if j.exists() { j } else { p.to_path_buf() } }

fn hidden(cmd: &mut tokio::process::Command) -> &mut tokio::process::Command {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let _ = CREATE_NO_WINDOW;
    cmd
}

/// รัน java -version จริง (ตรวจว่าไม่พัง)
pub async fn probe(exe_path: &Path, timeout: Duration) -> Probe {
    let java = to_java(exe_path);
    if !java.exists() { return Probe { ok: false, version: None, major: None, arch: None, error: Some(format!("ไม่พบไฟล์ {}", java.display())) }; }
    let mut cmd = tokio::process::Command::new(&java);
    hidden(cmd.arg("-version"));
    let out = match tokio::time::timeout(timeout, cmd.output()).await {
        Err(_) => return Probe { ok: false, version: None, major: None, arch: None, error: Some("Java ไม่ตอบสนอง (timeout)".into()) },
        Ok(Err(e)) => return Probe { ok: false, version: None, major: None, arch: None, error: Some(e.to_string()) },
        Ok(Ok(o)) => o,
    };
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let v = text.split("version \"").nth(1).and_then(|s| s.split('"').next()).map(String::from);
    match v {
        Some(v) if out.status.success() => Probe { ok: true, major: Some(major_of(&v)), arch: Some(if text.contains("64-Bit") { "x64" } else { "x86" }.into()), version: Some(v), error: None },
        _ => Probe { ok: false, version: None, major: None, arch: None, error: Some(text.trim().lines().last().unwrap_or("Java เปิดไม่ได้").chars().take(200).collect()) },
    }
}

fn read_release(home: &Path) -> Option<(String, Option<String>, Option<String>)> {
    let t = std::fs::read_to_string(home.join("release")).ok()?;
    let get = |k: &str| t.lines().find_map(|l| l.strip_prefix(&format!("{k}=")).map(|v| v.trim_matches('"').to_string()));
    Some((get("JAVA_VERSION")?, get("OS_ARCH"), get("IMPLEMENTOR")))
}

fn subdirs(p: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(p).map(|r| r.flatten().filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false)).map(|e| e.path()).collect()).unwrap_or_default()
}

fn candidate_homes() -> Vec<(PathBuf, String)> {
    let mut out: Vec<(PathBuf, String)> = vec![];
    let mut seen = HashSet::new();
    let mut add = |h: PathBuf, src: &str| {
        if h.join("bin").join(exe("javaw")).exists() || (!cfg!(windows) && h.join("bin").join("java").exists()) {
            let k = h.to_string_lossy().to_lowercase();
            if seen.insert(k) { out.push((h, src.to_string())); }
        }
    };
    for d in subdirs(&runtime_dir()) { add(d, "Nexia"); }
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    let appdata = paths::appdata();
    let local = env("LOCALAPPDATA").unwrap_or_else(|| appdata.join("..").join("Local"));
    let pf: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"].iter().filter_map(|k| env(k)).collect();
    let mut mc = vec![appdata.join(".minecraft").join("runtime"), local.join("Packages").join("Microsoft.4297127D64EC6_8wekyb3d8bbwe").join("LocalCache").join("Local").join("runtime")];
    mc.extend(pf.iter().map(|p| p.join("Minecraft Launcher").join("runtime")));
    for r in mc { for comp in subdirs(&r) { for plat in subdirs(&comp) { for inner in subdirs(&plat) { add(inner, "Minecraft Launcher"); } } } }
    if let Some(h) = env("JAVA_HOME") { add(h, "JAVA_HOME"); }
    for p in &pf {
        for v in ["Java", "Eclipse Adoptium", "Eclipse Foundation", "AdoptOpenJDK", "Zulu", "Microsoft", "BellSoft", "Amazon Corretto", "Semeru", "Temurin", "OpenJDK", "GraalVM"] {
            for d in subdirs(&p.join(v)) { add(d.clone(), v); for d2 in subdirs(&d) { add(d2, v); } }
        }
    }
    if let Some(h) = env("USERPROFILE").or_else(|| env("HOME")) { for d in subdirs(&h.join(".jdks")) { add(d, ".jdks"); } }
    out
}

/// รายการ Java ทั้งหมดในเครื่อง (เรียงเวอร์ชันมาก → น้อย)
pub async fn detect(test: bool) -> Vec<JavaInfo> {
    let mut list: Vec<JavaInfo> = vec![];
    for (home, src) in candidate_homes() {
        let path = home.join("bin").join(exe("javaw"));
        let mut info = JavaInfo { path: path.to_string_lossy().into(), home: home.to_string_lossy().into(), src, version: None, major: None, arch: None, vendor: None, ok: true, error: None };
        if let Some((v, arch, vendor)) = read_release(&home) {
            info.major = Some(major_of(&v)); info.version = Some(v); info.arch = Some(if arch.unwrap_or_default().contains("64") { "x64" } else { "x86" }.into()); info.vendor = vendor;
        }
        if info.version.is_none() || test {
            let p = probe(&path, Duration::from_secs(8)).await;
            info.ok = p.ok; info.error = p.error;
            if p.ok { info.version = p.version; info.major = p.major; info.arch = p.arch; }
        }
        list.push(info);
    }
    list.sort_by(|a, b| b.major.cmp(&a.major));
    list
}

/// Java ในเครื่องที่ตรง/ใกล้เวอร์ชันที่ต้องการที่สุด (ทดสอบรันแล้ว)
pub async fn best_for(major: u32) -> Option<JavaInfo> {
    let all: Vec<JavaInfo> = detect(false).await.into_iter().filter(|j| j.ok && j.arch.as_deref() != Some("x86")).collect();
    let pick = all.iter().find(|j| j.major == Some(major)).or_else(|| {
        let mut higher: Vec<&JavaInfo> = all.iter().filter(|j| j.major.unwrap_or(0) > major).collect();
        higher.sort_by_key(|j| j.major); higher.first().copied()
    })?.clone();
    let p = probe(Path::new(&pick.path), Duration::from_secs(15)).await;
    p.ok.then(|| JavaInfo { version: p.version, major: p.major, ..pick })
}

#[derive(Debug, Clone)]
pub struct JavaPaths { pub javaw: PathBuf, pub java: PathBuf }
fn pair(home: &Path) -> JavaPaths { JavaPaths { javaw: home.join("bin").join(exe("javaw")), java: home.join("bin").join(exe("java")) } }

fn os_arch() -> &'static str { if cfg!(target_arch = "x86") { "x86" } else { "x64" } }

/// Java ของ Mojang (ไฟล์ละตัว ตรวจ sha1)
async fn ensure_mojang(ctx: &Ctx, component: &str) -> Result<JavaPaths> {
    let base = runtime_dir().join(component);
    let jp = pair(&base);
    let mark = base.join(".nexia-ok");
    ctx.progress("java", format!("กำลังตรวจ Java ({component})..."), None);
    let all = match get_json(ctx, JAVA_ALL, Some(&cache_dir().join("java-all.json"))).await {
        Ok(a) => a,
        Err(e) => return if jp.javaw.exists() { Ok(jp) } else { Err(e) },
    };
    let plat = if os_arch() == "x86" { "windows-x86" } else { "windows-x64" };
    let entry = &all[plat][component][0];
    if entry.is_null() { return if jp.javaw.exists() { Ok(jp) } else { Err(Error::msg(format!("ไม่พบ Java {component} สำหรับ Windows"))) }; }
    let msha = entry["manifest"]["sha1"].as_str().unwrap_or_default();
    if jp.javaw.exists() && std::fs::read_to_string(&mark).unwrap_or_default() == msha { return Ok(jp); }
    let man = get_json(ctx, entry["manifest"]["url"].as_str().unwrap_or_default(), Some(&cache_dir().join(format!("java-{component}.json")))).await?;
    let mut jobs = vec![];
    if let Some(files) = man["files"].as_object() {
        for (p, f) in files {
            if f["type"] != "file" { continue; }
            let Ok(dest) = paths::inside(&base, p) else { continue };
            let raw = &f["downloads"]["raw"];
            jobs.push(Job { url: raw["url"].as_str().unwrap_or_default().into(), dest, sha1: raw["sha1"].as_str().map(Into::into), size: raw["size"].as_u64() });
        }
    }
    let name = entry["version"]["name"].as_str().unwrap_or(component);
    fetch_all(ctx, &format!("Java {name}"), jobs, 8, Some(Duration::from_secs(60))).await?;
    std::fs::write(&mark, msha)?;
    Ok(jp)
}

#[derive(Clone, Copy)]
enum Src { Adoptium, Zulu, MsJdk }
impl Src {
    fn id(self) -> &'static str { match self { Src::Adoptium => "adoptium", Src::Zulu => "zulu", Src::MsJdk => "msjdk" } }
    fn name(self) -> &'static str { match self { Src::Adoptium => "Adoptium (Temurin)", Src::Zulu => "Azul Zulu", Src::MsJdk => "Microsoft OpenJDK" } }
    fn dir(self, major: u32) -> PathBuf { runtime_dir().join(format!("{}-{major}", self.id())) }
}
const SOURCES: [Src; 3] = [Src::Adoptium, Src::Zulu, Src::MsJdk];

struct ZipInfo { url: String, sha256: Option<String>, size: Option<u64> }

async fn resolve_src(src: Src, major: u32) -> Result<ZipInfo> {
    let c = crate::download::client();
    let arch = if os_arch() == "x86" { "x32" } else { "x64" };
    match src {
        Src::Adoptium => {
            let u = format!("https://api.adoptium.net/v3/assets/latest/{major}/hotspot?architecture={arch}&image_type=jre&os=windows&vendor=eclipse");
            if let Ok(r) = c.get(&u).timeout(Duration::from_secs(15)).send().await {
                if let Ok(j) = r.json::<serde_json::Value>().await {
                    if let Some(a) = j.as_array().and_then(|a| a.iter().find(|x| x["binary"]["package"]["link"].as_str().map(|l| l.ends_with(".zip")).unwrap_or(false))) {
                        let p = &a["binary"]["package"];
                        return Ok(ZipInfo { url: p["link"].as_str().unwrap().into(), sha256: p["checksum"].as_str().map(Into::into), size: p["size"].as_u64() });
                    }
                }
            }
            Ok(ZipInfo { url: format!("https://api.adoptium.net/v3/binary/latest/{major}/ga/windows/{arch}/jre/hotspot/normal/eclipse?project=jdk"), sha256: None, size: None })
        }
        Src::Zulu => {
            let a = if arch == "x32" { "i686" } else { "x64" };
            let u = format!("https://api.azul.com/metadata/v1/zulu/packages/?java_version={major}&os=windows&arch={a}&archive_type=zip&java_package_type=jre&javafx_bundled=false&latest=true&release_status=ga&availability_types=CA&page_size=1");
            let j: serde_json::Value = c.get(&u).timeout(Duration::from_secs(15)).send().await?.json().await?;
            let p = &j[0];
            let url = p["download_url"].as_str().ok_or_else(|| Error::msg(format!("Azul ไม่มี Java {major}")))?.to_string();
            let mut sha256 = None;
            if let Some(id) = p["package_uuid"].as_str() {
                if let Ok(r) = c.get(format!("https://api.azul.com/metadata/v1/zulu/packages/{id}")).timeout(Duration::from_secs(15)).send().await {
                    sha256 = r.json::<serde_json::Value>().await.ok().and_then(|d| d["sha256_hash"].as_str().map(Into::into));
                }
            }
            Ok(ZipInfo { url, sha256, size: None })
        }
        Src::MsJdk => {
            if ![11, 17, 21, 25].contains(&major) || arch != "x64" { return Err(Error::msg(format!("Microsoft ไม่มี Java {major}"))); }
            Ok(ZipInfo { url: format!("https://aka.ms/download-jdk/microsoft-jdk-{major}-windows-x64.zip"), sha256: None, size: None })
        }
    }
}

fn sha256_file(p: &Path) -> Result<String> {
    use sha2::{Digest, Sha256};
    let mut f = std::fs::File::open(p)?;
    let mut h = Sha256::new();
    std::io::copy(&mut f, &mut h)?;
    Ok(hex::encode(h.finalize()))
}

/// แตก zip ของ Java ลงโฟลเดอร์ชั่วคราวก่อน เสร็จแล้วค่อยย้าย (กันโฟลเดอร์ครึ่ง ๆ ถ้าไฟดับ/แอนตี้ไวรัส)
fn unpack_java(zip: &Path, base: &Path, ctx: &Ctx) -> Result<()> {
    let f = std::fs::File::open(zip)?;
    let mut z = zip::ZipArchive::new(f).map_err(|_| Error::msg("ไฟล์ zip Java เสีย"))?;
    let mut root: Option<String> = None;
    for i in 0..z.len() {
        let n = z.by_index(i).map(|e| e.name().to_string()).unwrap_or_default();
        let l = n.to_lowercase();
        if l.ends_with("bin/javaw.exe") { root = Some(n[..n.len() - "bin/javaw.exe".len()].to_string()); break; }
    }
    let root = root.ok_or_else(|| Error::msg("ไฟล์ Java ไม่สมบูรณ์"))?;
    let tmp = base.with_extension("partial");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp)?;
    let total = z.len();
    for i in 0..total {
        ctx.check()?;
        let mut e = z.by_index(i).map_err(|_| Error::msg("ไฟล์ zip Java เสีย"))?;
        if e.is_dir() { continue; }
        let Some(rel) = e.name().strip_prefix(&root).map(String::from) else { continue };
        let Ok(out) = paths::inside(&tmp, &rel) else { continue };
        if let Some(d) = out.parent() { std::fs::create_dir_all(d)?; }
        let mut w = std::fs::File::create(&out)?;
        std::io::copy(&mut e, &mut w)?;
        if i % 40 == 0 { ctx.progress("java", format!("กำลังแตกไฟล์ Java {i}/{total}"), Some(i as f64 / total as f64)); }
    }
    let _ = std::fs::remove_dir_all(base);
    std::fs::rename(&tmp, base)?;
    Ok(())
}

async fn ensure_zip(ctx: &Ctx, src: Src, major: u32) -> Result<JavaPaths> {
    let base = src.dir(major);
    let jp = pair(&base);
    if jp.javaw.exists() && !base.with_extension("partial").exists() { return Ok(jp); }
    ctx.progress("java", format!("กำลังหา Java {major} จาก {}...", src.name()), None);
    ctx.warn(format!("ลองโหลด Java {major} จาก {}", src.name()));
    let info = resolve_src(src, major).await?;
    let zip = cache_dir().join(format!("{}-{major}-{}.zip", src.id(), os_arch()));
    for attempt in 1..=2 {
        let on = { let ctx = ctx.clone(); let sz = info.size; move |n: u64| ctx.progress("download", format!("Java {major} ({}) {:.0}{} MB", src.name(), n as f64 / 1048576.0, sz.map(|s| format!(" / {:.0}", s as f64 / 1048576.0)).unwrap_or_default()), sz.map(|s| n as f64 / s as f64)) };
        let log = { let ctx = ctx.clone(); move |m: &str| ctx.warn(m) };
        download(&info.url, &zip, Opts { size: info.size, label: format!("{} Java {major}", src.name()), retries: 4, cipher: Cipher::None, cancel: Some(ctx.cancel.clone()), on_bytes: Some(&on), log: Some(&log), ..Default::default() }).await?;
        if let Some(want) = &info.sha256 {
            if !sha256_file(&zip)?.eq_ignore_ascii_case(want) {
                let _ = std::fs::remove_file(&zip);
                if attempt == 2 { return Err(Error::msg(format!("ไฟล์ Java จาก {} เสีย (hash ไม่ตรง)", src.name()))); }
                ctx.warn("⚠ ไฟล์ Java เสีย — โหลดใหม่"); continue;
            }
        }
        ctx.progress("java", "กำลังแตกไฟล์ Java...", None);
        let (zp, bp, c2) = (zip.clone(), base.clone(), ctx.clone());
        let r = tokio::task::spawn_blocking(move || unpack_java(&zp, &bp, &c2)).await.map_err(|e| Error::msg(e.to_string()))?;
        if let Err(e) = r {
            let _ = std::fs::remove_file(&zip);
            if attempt == 2 || e.cancelled { return Err(e); }
            ctx.warn(format!("⚠ {} — โหลดใหม่", e.message)); continue;
        }
        let _ = std::fs::remove_file(&zip);
        if !jp.javaw.exists() { return Err(Error::msg("แตกไฟล์ Java แล้วไม่พบ javaw.exe — แอนตี้ไวรัสอาจลบไฟล์ [AV]")); }
        return Ok(jp);
    }
    Err(Error::msg(format!("โหลด Java จาก {} ไม่สำเร็จ", src.name())))
}

static VERIFIED: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);
async fn verify(p: &Path) -> Probe {
    if VERIFIED.lock().unwrap().as_ref().map(|s| s.contains(p)).unwrap_or(false) { return Probe { ok: true, version: None, major: None, arch: None, error: None }; }
    let r = probe(p, Duration::from_secs(15)).await;
    if r.ok { VERIFIED.lock().unwrap().get_or_insert_with(HashSet::new).insert(p.to_path_buf()); }
    r
}

/// เลือก Java: ตัวที่ผู้เล่นเลือก → ของ Nexia (Mojang) → ในเครื่องที่ตรงเวอร์ชัน → Adoptium → Azul → Microsoft
pub async fn resolve(ctx: &Ctx, component: Option<&str>, required: Option<u32>, prefer: Option<&str>) -> Result<JavaPaths> {
    let component = component.unwrap_or("jre-legacy");
    let required = required.unwrap_or(8);
    if let Some(p) = prefer.filter(|s| !s.is_empty()) {
        let exe = to_javaw(Path::new(p));
        let r = verify(&exe).await;
        if r.ok && r.major.map(|m| m >= required).unwrap_or(true) {
            if let Some(m) = r.major.filter(|m| *m != required) { ctx.warn(format!("⚠ ใช้ Java {m} ที่เลือกไว้ (เกมนี้แนะนำ Java {required})")); }
            return Ok(JavaPaths { java: exe.with_file_name(self::exe("java")), javaw: exe });
        }
        ctx.warn(if r.ok { format!("⚠ Java {} ที่เลือกไว้ใช้กับเกมนี้ไม่ได้ (ต้อง Java {required} ขึ้นไป) — สลับเป็นอัตโนมัติ", r.major.unwrap_or(0)) } else { format!("⚠ Java ที่เลือกไว้เปิดไม่ได้ ({}) — สลับเป็นอัตโนมัติ", r.error.unwrap_or_default()) });
    }
    let nexia_j = runtime_dir().join(component).join("bin").join(exe("javaw"));
    let zip_j = SOURCES.iter().map(|s| pair(&s.dir(required))).find(|p| p.javaw.exists() && !p.javaw.parent().unwrap().parent().unwrap().with_extension("partial").exists());
    if !nexia_j.exists() && zip_j.is_none() {
        ctx.progress("java", format!("กำลังหา Java {required} ในเครื่อง..."), None);
        if let Some(b) = best_for(required).await.filter(|b| b.major == Some(required)) {
            ctx.ok(format!("ใช้ Java {} ที่มีในเครื่องอยู่แล้ว ({}) — ไม่ต้องโหลด", b.version.clone().unwrap_or_default(), b.src));
            let p = PathBuf::from(&b.path);
            return Ok(JavaPaths { java: p.with_file_name(exe("java")), javaw: p });
        }
    } else if !nexia_j.exists() {
        let j = zip_j.unwrap();
        if verify(&j.java).await.ok { return Ok(j); }
    }
    let mut errs: Vec<String> = vec![];
    for attempt in 1..=2 {
        match ensure_mojang(ctx, component).await {
            Ok(j) => {
                let r = verify(&j.java).await;
                if r.ok { return Ok(j); }
                let e = r.error.unwrap_or_default();
                ctx.warn(format!("⚠ Java ที่โหลดไว้เปิดไม่ได้ ({e}) — {}", if attempt == 1 { "ลบแล้วโหลดใหม่" } else { "เปลี่ยนไปใช้แหล่งอื่น" }));
                let _ = std::fs::remove_dir_all(runtime_dir().join(component));
                if attempt == 2 { errs.push(format!("Mojang: {e}")); }
            }
            Err(e) if e.cancelled => return Err(e),
            Err(e) => { ctx.warn(format!("⚠ {}", e.message)); errs.push(format!("Mojang: {}", e.message)); break; }
        }
    }
    ctx.progress("java", format!("กำลังหา Java {required} ในเครื่อง..."), None);
    if let Some(b) = best_for(required).await {
        ctx.warn(format!("ใช้ Java {} จากเครื่อง ({})", b.version.clone().unwrap_or_default(), b.src));
        let p = PathBuf::from(&b.path);
        return Ok(JavaPaths { java: p.with_file_name(exe("java")), javaw: p });
    }
    for src in SOURCES {
        match ensure_zip(ctx, src, required).await {
            Ok(j) => {
                let r = verify(&j.java).await;
                if r.ok { ctx.ok(format!("ใช้ Java จาก {} สำเร็จ", src.name())); return Ok(j); }
                let _ = std::fs::remove_dir_all(src.dir(required));
                let e = r.error.unwrap_or_default();
                ctx.warn(format!("⚠ Java จาก {} เปิดไม่ได้ ({e})", src.name()));
                errs.push(format!("{}: เปิดไม่ได้ ({e})", src.name()));
            }
            Err(e) if e.cancelled => return Err(e),
            Err(e) => { ctx.warn(format!("⚠ โหลดจาก {} ไม่ได้: {}", src.name(), e.message)); errs.push(format!("{}: {}", src.name(), e.message)); }
        }
    }
    let joined: String = errs.join(" · ").chars().take(400).collect();
    let av = errs.iter().any(|x| x.contains("[AV]") || x.to_lowercase().contains("denied") || x.to_lowercase().contains("virus"));
    Err(Error::msg(format!("โหลด Java {required} ไม่สำเร็จจากทุกแหล่ง ({joined}) — ลองปิดแอนตี้ไวรัสชั่วคราว, เปลี่ยนเน็ต/ปิด VPN, หรือเลือก Java {required} เองในตั้งค่า{}", if av { " [AV]" } else { "" })))
}

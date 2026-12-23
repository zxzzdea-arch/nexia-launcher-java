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
/// ตัวเปิดเกมแบบไม่มีหน้าต่าง console: Windows = javaw.exe · Linux/macOS = java (ไม่มี javaw)
fn gui() -> String { if cfg!(windows) { "javaw.exe".into() } else { "java".into() } }
/// ชื่อระบบใน API ของ Adoptium / Azul / Microsoft
fn api_os() -> &'static str { if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "mac" } else { "linux" } }
/// ไฟล์ Java ที่โหลดมา: Windows = zip · ระบบอื่น = tar.gz (เก็บสิทธิ์รันไฟล์ไว้)
fn archive_ext() -> &'static str { if cfg!(windows) { "zip" } else { "tar.gz" } }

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
    let w = p.with_file_name(gui());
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
        if h.join("bin").join(gui()).exists() || (!cfg!(windows) && h.join("bin").join("java").exists()) {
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
    if cfg!(unix) {
        // Linux: Java ที่ลงผ่านตัวจัดการแพ็กเกจ / SDKMAN / Minecraft Launcher ตัวทางการ
        for d in subdirs(Path::new("/usr/lib/jvm")) { add(d, "ระบบ"); }
        for d in subdirs(Path::new("/usr/java")) { add(d, "ระบบ"); }
        for d in subdirs(Path::new("/opt")) { if d.file_name().map(|n| n.to_string_lossy().to_lowercase().contains("j")).unwrap_or(false) { add(d, "/opt"); } }
        if let Some(h) = env("HOME") {
            for d in subdirs(&h.join(".sdkman/candidates/java")) { add(d, "SDKMAN"); }
            for comp in subdirs(&h.join(".minecraft/runtime")) { for plat in subdirs(&comp) { for inner in subdirs(&plat) { add(inner, "Minecraft Launcher"); } } }
        }
    }
    out
}

/// รายการ Java ทั้งหมดในเครื่อง (เรียงเวอร์ชันมาก → น้อย)
pub async fn detect(test: bool) -> Vec<JavaInfo> {
    let mut list: Vec<JavaInfo> = vec![];
    for (home, src) in candidate_homes() {
        let path = home.join("bin").join(gui());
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
fn pair(home: &Path) -> JavaPaths { JavaPaths { javaw: home.join("bin").join(gui()), java: home.join("bin").join(exe("java")) } }

fn os_arch() -> &'static str { if cfg!(target_arch = "x86") { "x86" } else { "x64" } }
/// ชื่อแพลตฟอร์มใน all.json ของ Mojang
fn mojang_plat() -> &'static str {
    if cfg!(windows) { if os_arch() == "x86" { "windows-x86" } else { "windows-x64" } }
    else if cfg!(target_os = "macos") { if cfg!(target_arch = "aarch64") { "mac-os-arm64" } else { "mac-os" } }
    else if cfg!(target_arch = "x86") { "linux-i386" } else { "linux" }
}

/// Linux: ไฟล์ของ Mojang ที่ต้องรันได้ (bin/java ฯลฯ) ต้องตั้งสิทธิ์ +x · ลิงก์ใน manifest สร้างเป็น symlink
#[cfg(unix)]
fn unix_fixup(base: &Path, man: &serde_json::Value) {
    use std::os::unix::fs::PermissionsExt;
    let Some(files) = man["files"].as_object() else { return };
    for (p, f) in files {
        let Ok(dest) = paths::inside(base, p) else { continue };
        if f["type"] == "file" && f["executable"] == true {
            let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755));
        } else if f["type"] == "link" {
            if let Some(t) = f["target"].as_str().filter(|t| !t.starts_with('/')) {
                if let Some(d) = dest.parent() { let _ = std::fs::create_dir_all(d); }
                let _ = std::fs::remove_file(&dest);
                let _ = std::os::unix::fs::symlink(t, &dest);
            }
        }
    }
    // กันพลาด: ทุกไฟล์ใน bin/ ต้องรันได้
    for e in std::fs::read_dir(base.join("bin")).into_iter().flatten().flatten() {
        let _ = std::fs::set_permissions(e.path(), std::fs::Permissions::from_mode(0o755));
    }
}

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
    let plat = mojang_plat();
    let entry = &all[plat][component][0];
    if entry.is_null() { return if jp.javaw.exists() { Ok(jp) } else { Err(Error::msg(format!("ไม่พบ Java {component} ของ Mojang สำหรับ {plat}"))) }; }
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
    #[cfg(unix)]
    unix_fixup(&base, &man);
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
            let u = format!("https://api.adoptium.net/v3/assets/latest/{major}/hotspot?architecture={arch}&image_type=jre&os={}&vendor=eclipse", api_os());
            if let Ok(r) = c.get(&u).timeout(Duration::from_secs(15)).send().await {
                if let Ok(j) = r.json::<serde_json::Value>().await {
                    if let Some(a) = j.as_array().and_then(|a| a.iter().find(|x| x["binary"]["package"]["link"].as_str().map(|l| l.ends_with(&format!(".{}", archive_ext()))).unwrap_or(false))) {
                        let p = &a["binary"]["package"];
                        return Ok(ZipInfo { url: p["link"].as_str().unwrap().into(), sha256: p["checksum"].as_str().map(Into::into), size: p["size"].as_u64() });
                    }
                }
            }
            Ok(ZipInfo { url: format!("https://api.adoptium.net/v3/binary/latest/{major}/ga/{}/{arch}/jre/hotspot/normal/eclipse?project=jdk", api_os()), sha256: None, size: None })
        }
        Src::Zulu => {
            let a = if arch == "x32" { "i686" } else { "x64" };
            let u = format!("https://api.azul.com/metadata/v1/zulu/packages/?java_version={major}&os={}&arch={a}&archive_type={}&java_package_type=jre&javafx_bundled=false&latest=true&release_status=ga&availability_types=CA&page_size=1", if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux_glibc" }, archive_ext());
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
            Ok(ZipInfo { url: format!("https://aka.ms/download-jdk/microsoft-jdk-{major}-{}-x64.{}", api_os() .replace("mac", "macOS"), archive_ext()), sha256: None, size: None })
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

/// แตกไฟล์ Java ลงโฟลเดอร์ชั่วคราวก่อน เสร็จแล้วค่อยย้าย (กันโฟลเดอร์ครึ่ง ๆ ถ้าไฟดับ/แอนตี้ไวรัส)
fn unpack_java(file: &Path, base: &Path, ctx: &Ctx) -> Result<()> {
    if archive_ext() == "zip" { unpack_zip(file, base, ctx) } else { unpack_tgz(file, base, ctx) }
}

/// หา root ของ Java ในไฟล์: โฟลเดอร์ที่มี bin/javaw.exe (Windows) / bin/java (Linux)
fn java_root(names: impl Iterator<Item = String>) -> Option<String> {
    let want = format!("bin/{}", gui());
    names.filter(|n| n.to_lowercase().ends_with(&want) && !n.contains("/legal/"))
        .map(|n| n[..n.len() - want.len()].to_string())
        .min_by_key(|r| r.len())
}

/// symlink ใน tar ต้องชี้อยู่ในโฟลเดอร์ Java เท่านั้น
fn link_ok(base: &Path, link: &Path, target: &str) -> bool {
    if target.starts_with('/') { return false; }
    let mut cur: Vec<std::ffi::OsString> = link.parent().unwrap_or(base).strip_prefix(base).map(|r| r.components().map(|c| c.as_os_str().to_owned()).collect()).unwrap_or_default();
    for part in target.split('/') {
        match part { "" | "." => {}, ".." => { if cur.pop().is_none() { return false; } }, p => cur.push(p.into()) }
    }
    true
}

fn unpack_zip(zip: &Path, base: &Path, ctx: &Ctx) -> Result<()> {
    let f = std::fs::File::open(zip)?;
    let mut z = zip::ZipArchive::new(f).map_err(|_| Error::msg("ไฟล์ zip Java เสีย"))?;
    let names: Vec<String> = (0..z.len()).map(|i| z.by_index(i).map(|e| e.name().to_string()).unwrap_or_default()).collect();
    let root = java_root(names.into_iter()).ok_or_else(|| Error::msg("ไฟล์ Java ไม่สมบูรณ์"))?;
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
        #[cfg(unix)]
        if let Some(m) = e.unix_mode() { use std::os::unix::fs::PermissionsExt; let _ = std::fs::set_permissions(&out, std::fs::Permissions::from_mode(m & 0o777)); }
        if i % 40 == 0 { ctx.progress("java", format!("กำลังแตกไฟล์ Java {i}/{total}"), Some(i as f64 / total as f64)); }
    }
    let _ = std::fs::remove_dir_all(base);
    std::fs::rename(&tmp, base)?;
    Ok(())
}

/// tar.gz (Linux / macOS) — เก็บสิทธิ์ไฟล์และ symlink ตามต้นฉบับ
fn unpack_tgz(tgz: &Path, base: &Path, ctx: &Ctx) -> Result<()> {
    let open = || -> Result<tar::Archive<flate2::read::GzDecoder<std::fs::File>>> { Ok(tar::Archive::new(flate2::read::GzDecoder::new(std::fs::File::open(tgz)?))) };
    let bad = |_| Error::msg("ไฟล์ tar.gz Java เสีย");
    let names: Vec<String> = open()?.entries().map_err(bad)?.filter_map(|e| e.ok().and_then(|e| e.path().ok().map(|p| p.to_string_lossy().to_string()))).collect();
    let root = java_root(names.iter().cloned()).ok_or_else(|| Error::msg("ไฟล์ Java ไม่สมบูรณ์"))?;
    let total = names.len().max(1);
    let tmp = base.with_extension("partial");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp)?;
    let mut ar = open()?;
    ar.set_preserve_permissions(true);
    for (i, e) in ar.entries().map_err(bad)?.enumerate() {
        ctx.check()?;
        let mut e = e.map_err(bad)?;
        let name = e.path().map_err(bad)?.to_string_lossy().to_string();
        let Some(rel) = name.strip_prefix(&root).map(|r| r.trim_end_matches('/').to_string()).filter(|r| !r.is_empty()) else { continue };
        let Ok(out) = paths::inside(&tmp, &rel) else { continue };
        if let Some(d) = out.parent() { std::fs::create_dir_all(d)?; }
        let kind = e.header().entry_type();
        if kind.is_symlink() {
            // symlink ต้องชี้ภายในโฟลเดอร์ Java เท่านั้น
            let Some(t) = e.link_name().ok().flatten().map(|t| t.to_string_lossy().to_string()) else { continue };
            if !link_ok(&tmp, &out, &t) { continue; }
            #[cfg(unix)]
            { let _ = std::fs::remove_file(&out); let _ = std::os::unix::fs::symlink(&t, &out); }
            continue;
        }
        if kind.is_dir() { std::fs::create_dir_all(&out)?; continue; }
        if !kind.is_file() { continue; }
        e.unpack(&out).map_err(|x| Error::msg(format!("แตกไฟล์ Java ไม่ได้: {x}")))?;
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
    let zip = cache_dir().join(format!("{}-{major}-{}.{}", src.id(), os_arch(), archive_ext()));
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
        if !jp.javaw.exists() { return Err(Error::msg(if cfg!(windows) { "แตกไฟล์ Java แล้วไม่พบ javaw.exe — แอนตี้ไวรัสอาจลบไฟล์ [AV]" } else { "แตกไฟล์ Java แล้วไม่พบ bin/java" })); }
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
    let nexia_j = runtime_dir().join(component).join("bin").join(gui());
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

#[cfg(test)]
mod linux_tests {
    use super::*;
    #[test]
    fn root_and_links() {
        let g = gui();
        let r = java_root(vec![format!("jdk-17.0.9+9-jre/legal/x"), format!("jdk-17.0.9+9-jre/bin/{g}"), format!("jdk-17.0.9+9-jre/jre/bin/{g}")].into_iter());
        assert_eq!(r.as_deref(), Some("jdk-17.0.9+9-jre/"));
        let b = Path::new("/t/base");
        assert!(link_ok(b, &b.join("lib/a.so"), "../lib/server/libjvm.so"));
        assert!(!link_ok(b, &b.join("lib/a.so"), "../../../etc/passwd"));
        assert!(!link_ok(b, &b.join("a"), "/etc/passwd"));
    }
    #[cfg(unix)]
    #[test]
    fn tgz_keeps_exec_bit() {
        use std::os::unix::fs::PermissionsExt;
        let d = std::env::temp_dir().join(format!("nx-tgz-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("j.tar.gz");
        {
            let gz = flate2::write::GzEncoder::new(std::fs::File::create(&f).unwrap(), flate2::Compression::fast());
            let mut t = tar::Builder::new(gz);
            let mut h = tar::Header::new_gnu(); h.set_size(4); h.set_mode(0o755); h.set_cksum();
            t.append_data(&mut h, "jdk-21-jre/bin/java", &b"#!sh"[..]).unwrap();
            let mut h = tar::Header::new_gnu(); h.set_size(2); h.set_mode(0o644); h.set_cksum();
            t.append_data(&mut h, "jdk-21-jre/lib/x.so", &b"so"[..]).unwrap();
            let mut h = tar::Header::new_gnu(); h.set_entry_type(tar::EntryType::Symlink); h.set_size(0); h.set_mode(0o777); h.set_cksum();
            t.append_link(&mut h, "jdk-21-jre/lib/evil", "../../../../etc/passwd").unwrap();
            t.into_inner().unwrap().finish().unwrap();
        }
        let base = d.join("out");
        struct Q; impl crate::report::Reporter for Q { fn progress(&self, _: crate::report::Progress) {} fn log(&self, _: &str, _: crate::report::Level) {} }
        let ctx = crate::report::Ctx::new(std::sync::Arc::new(Q));
        unpack_tgz(&f, &base, &ctx).unwrap();
        let m = std::fs::metadata(base.join("bin/java")).unwrap().permissions().mode();
        assert!(m & 0o111 != 0, "exec bit lost: {m:o}");
        assert!(base.join("lib/x.so").exists());
        assert!(std::fs::symlink_metadata(base.join("lib/evil")).is_err(), "unsafe symlink created");
        let _ = std::fs::remove_dir_all(&d);
    }
}

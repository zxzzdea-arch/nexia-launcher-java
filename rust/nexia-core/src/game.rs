//! ติดตั้งและเปิด Minecraft เอง (Vanilla / Fabric / Forge / NeoForge) — ทำงานแบบเดียวกับ launcher ตัวจริง
use crate::download::{download, Cipher, Opts};
use crate::fetch::{fetch_all, get_json, read_json, write_json, Job};
use crate::java::{self, JavaPaths};
use crate::report::Ctx;
use crate::{paths, Error, Result};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

const MANIFEST: &str = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const LIB_URL: &str = "https://libraries.minecraft.net/";
const ASSET_URL: &str = "https://resources.download.minecraft.net/";

/// versions / libraries / assets ของ Nexia (แยกจาก .minecraft)
pub fn root() -> PathBuf { paths::nexia_root().join("minecraft") }
fn cache() -> PathBuf { paths::nexia_root().join("cache") }
fn version_json(id: &str) -> PathBuf { root().join("versions").join(id).join(format!("{id}.json")) }
fn os_arch() -> &'static str { if cfg!(target_arch = "x86") { "x86" } else { "x64" } }

#[derive(Debug, Clone, serde::Deserialize)]
pub struct InstanceSpec {
    pub mc_version: String,
    #[serde(default)]
    pub loader: Option<String>,
    #[serde(default)]
    pub loader_version: Option<String>,
}

// ---------------- rules ----------------
/// ชื่อระบบตามที่ไฟล์เวอร์ชันของ Mojang ใช้ (rules.os.name / natives)
pub fn os_name() -> &'static str { if cfg!(windows) { "windows" } else if cfg!(target_os = "macos") { "osx" } else { "linux" } }
fn os_release() -> String {
    #[cfg(windows)]
    { std::process::Command::new("cmd").args(["/C", "ver"]).output().ok().map(|o| String::from_utf8_lossy(&o.stdout).split("Version ").nth(1).unwrap_or("10.0").trim_end_matches(|c: char| !c.is_ascii_digit()).to_string()).unwrap_or_else(|| "10.0".into()) }
    #[cfg(not(windows))]
    { std::fs::read_to_string("/proc/sys/kernel/osrelease").map(|s| s.trim().to_string()).unwrap_or_else(|_| "5.0".into()) }
}

pub fn allowed(rules: &Value) -> bool {
    let Some(rules) = rules.as_array().filter(|r| !r.is_empty()) else { return true };
    let mut ok = false;
    for r in rules {
        let mut m = true;
        if r.get("features").is_some() { m = false; } // ไม่ใช้ demo / quick play / custom resolution
        if let Some(o) = r.get("os") {
            if o["name"].as_str().map(|n| n != os_name()).unwrap_or(false) { m = false; }
            if o["arch"].as_str().map(|a| a != os_arch()).unwrap_or(false) { m = false; }
            if let Some(v) = o["version"].as_str() { if !simple_regex_prefix(v, &os_release()) { m = false; } }
        }
        if m { ok = r["action"] == "allow"; }
    }
    ok
}

/// rules.os.version ของ Mojang เป็น regex แบบง่าย เช่น "^10\\." — รองรับ ^prefix ที่ใช้จริง
fn simple_regex_prefix(re: &str, s: &str) -> bool {
    let p = re.trim_start_matches('^').replace("\\.", ".");
    let p = p.trim_end_matches(".*");
    s.starts_with(p)
}

/// maven "g:a:v[:classifier][@ext]" → path
pub fn maven_path(name: &str) -> String {
    let (coords, ext) = name.split_once('@').unwrap_or((name, "jar"));
    let p: Vec<&str> = coords.split(':').collect();
    let (g, a, v) = (p[0], p.get(1).copied().unwrap_or(""), p.get(2).copied().unwrap_or(""));
    let c = p.get(3).map(|c| format!("-{c}")).unwrap_or_default();
    format!("{}/{a}/{v}/{a}-{v}{c}.{ext}", g.replace('.', "/"))
}
fn lib_key(name: &str) -> String {
    let p: Vec<&str> = name.split('@').next().unwrap().split(':').collect();
    format!("{}:{}:{}", p[0], p.get(1).unwrap_or(&""), p.get(3).unwrap_or(&""))
}

// ---------------- versions ----------------
async fn ensure_vanilla(ctx: &Ctx, mc: &str) -> Result<Value> {
    let file = version_json(mc);
    if let Some(v) = read_json(&file) { return Ok(v); }
    let m = get_json(ctx, MANIFEST, Some(&cache().join("version_manifest_v2.json"))).await?;
    let url = m["versions"].as_array().and_then(|a| a.iter().find(|x| x["id"] == mc)).and_then(|v| v["url"].as_str()).ok_or_else(|| Error::msg(format!("ไม่พบ Minecraft {mc}")))?;
    let j = get_json(ctx, url, None).await?;
    write_json(&file, &j)?;
    Ok(j)
}

/// อ่านไฟล์เวอร์ชัน + รวม inheritsFrom (Forge/Fabric ต่อยอดจาก vanilla)
pub fn read_version(id: &str) -> Result<Value> {
    let mut v = read_json(&version_json(id)).ok_or_else(|| Error::msg(format!("ไม่พบไฟล์เวอร์ชัน {id}")))?;
    let Some(parent) = v["inheritsFrom"].as_str().map(String::from) else { v["jarFrom"] = json!(v["id"].clone()); return Ok(v) };
    let p = read_version(&parent)?;
    Ok(merge_version(&p, &v))
}

pub fn merge_version(p: &Value, v: &Value) -> Value {
    let mut out = p.clone();
    for (k, val) in v.as_object().unwrap() { out[k] = val.clone(); }
    let libs: Vec<Value> = v["libraries"].as_array().into_iter().flatten().chain(p["libraries"].as_array().into_iter().flatten()).cloned().collect();
    out["libraries"] = json!(libs);
    if !v["arguments"].is_null() || !p["arguments"].is_null() {
        let cat = |k: &str| -> Vec<Value> { p["arguments"][k].as_array().into_iter().flatten().chain(v["arguments"][k].as_array().into_iter().flatten()).cloned().collect() };
        out["arguments"] = json!({ "game": cat("game"), "jvm": cat("jvm") });
    }
    let pick = |k: &str| if v[k].is_null() { p[k].clone() } else { v[k].clone() };
    out["minecraftArguments"] = pick("minecraftArguments");
    out["assetIndex"] = pick("assetIndex");
    out["assets"] = pick("assets");
    out["logging"] = pick("logging");
    out["javaVersion"] = pick("javaVersion");
    out["downloads"] = if p["downloads"].is_null() { v["downloads"].clone() } else { p["downloads"].clone() };
    out["jarFrom"] = p["jarFrom"].clone();
    out
}

async fn client_jar(ctx: &Ctx, mc: &str, vjson: &Value) -> Result<PathBuf> {
    let jar = root().join("versions").join(mc).join(format!("{mc}.jar"));
    let c = &vjson["downloads"]["client"];
    if let Some(url) = c["url"].as_str() {
        fetch_all(ctx, &format!("Minecraft {mc}"), vec![Job { url: url.into(), dest: jar.clone(), sha1: c["sha1"].as_str().map(Into::into), size: c["size"].as_u64() }], 1, None).await?;
    }
    Ok(jar)
}

/// ติดตั้ง loader แล้วคืน id ของเวอร์ชันที่จะเปิด
pub async fn ensure_loader(ctx: &Ctx, inst: &InstanceSpec, prefer_java: Option<&str>) -> Result<String> {
    let mc = &inst.mc_version;
    let vanilla = ensure_vanilla(ctx, mc).await?;
    let jar = client_jar(ctx, mc, &vanilla).await?;
    let loader = inst.loader.as_deref().unwrap_or("vanilla");
    if loader == "vanilla" || loader.is_empty() { return Ok(mc.clone()); }
    let lv = inst.loader_version.as_deref().filter(|s| !s.is_empty()).ok_or_else(|| Error::msg(format!("instance นี้ยังไม่ได้ตั้งเวอร์ชันของ {loader}")))?;
    match loader {
        "fabric" => {
            let id = format!("fabric-loader-{lv}-{mc}");
            if version_json(&id).exists() { return Ok(id); }
            ctx.progress("loader", format!("กำลังติดตั้ง Fabric {lv}..."), None);
            let j = get_json(ctx, &format!("https://meta.fabricmc.net/v2/versions/loader/{mc}/{lv}/profile/json"), None).await?;
            let jid = j["id"].as_str().unwrap_or(&id).to_string();
            write_json(&version_json(&jid), &j)?;
            Ok(jid)
        }
        "forge" => {
            let id = format!("{mc}-forge-{lv}");
            if version_json(&id).exists() { return Ok(id); }
            let full = format!("{mc}-{lv}");
            forge_like(ctx, "Forge", Some(id), &format!("https://maven.minecraftforge.net/net/minecraftforge/forge/{full}/forge-{full}-installer.jar"), &format!("forge-{full}-installer.jar"), mc, &vanilla, &jar, prefer_java).await
        }
        "neoforge" => {
            // 1.20.1 = net.neoforged:forge (1.20.1-47.1.x) · ที่เหลือ = net.neoforged:neoforge
            let legacy = lv.starts_with("1.20.1-");
            let art = if legacy { "forge" } else { "neoforge" };
            let guess = if legacy { format!("1.20.1-forge-{}", &lv[7..]) } else { format!("neoforge-{lv}") };
            if version_json(&guess).exists() { return Ok(guess); }
            forge_like(ctx, "NeoForge", None, &format!("https://maven.neoforged.net/releases/net/neoforged/{art}/{lv}/{art}-{lv}-installer.jar"), &format!("neoforge-{lv}-installer.jar"), mc, &vanilla, &jar, prefer_java).await
        }
        l => Err(Error::msg(format!("ไม่รู้จัก loader: {l}"))),
    }
}

/// รันโปรแกรม (ตัวติดตั้ง Forge) แล้วส่งทุกบรรทัดออกไป · ยกเลิกได้
async fn run(ctx: &Ctx, cmd: &Path, args: &[&str], cwd: &Path, on_line: impl Fn(&str) + Send + Sync + 'static) -> Result<()> {
    use tokio::io::AsyncBufReadExt;
    let mut c = tokio::process::Command::new(cmd);
    c.args(args).current_dir(cwd).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    c.creation_flags(0x0800_0000);
    let mut child = c.spawn().map_err(|e| Error::msg(format!("เปิด Java ไม่ได้: {e}")))?;
    let on = std::sync::Arc::new(on_line);
    let mut tasks = vec![];
    if let Some(o) = child.stdout.take() { let on = on.clone(); tasks.push(tokio::spawn(async move { let mut l = tokio::io::BufReader::new(o).lines(); while let Ok(Some(x)) = l.next_line().await { if !x.is_empty() { on(&x); } } })); }
    if let Some(o) = child.stderr.take() { let on = on.clone(); tasks.push(tokio::spawn(async move { let mut l = tokio::io::BufReader::new(o).lines(); while let Ok(Some(x)) = l.next_line().await { if !x.is_empty() { on(&x); } } })); }
    let status = loop {
        if ctx.cancelled() { let _ = child.kill().await; return Err(Error::cancelled()); }
        if let Some(s) = child.try_wait()? { break s; }
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    for t in tasks { let _ = t.await; }
    if status.success() { Ok(()) } else { Err(Error::msg(format!("ตัวติดตั้งจบด้วย code {}", status.code().unwrap_or(-1)))) }
}

#[allow(clippy::too_many_arguments)]
async fn forge_like(ctx: &Ctx, name: &str, id: Option<String>, url: &str, jar_name: &str, mc: &str, vanilla: &Value, jar: &Path, prefer_java: Option<&str>) -> Result<String> {
    let jp = java::resolve(ctx, vanilla["javaVersion"]["component"].as_str(), vanilla["javaVersion"]["majorVersion"].as_u64().map(|v| v as u32), prefer_java).await?;
    let inst_jar = cache().join(jar_name);
    ctx.progress("loader", format!("กำลังโหลด {name}..."), None);
    if !inst_jar.exists() {
        let log = { let c = ctx.clone(); move |m: &str| c.warn(m) };
        download(url, &inst_jar, Opts { label: format!("{name} installer"), cipher: Cipher::None, cancel: Some(ctx.cancel.clone()), log: Some(&log), ..Default::default() }).await?;
    }
    // id จริงอยู่ใน install_profile.json ของตัวติดตั้ง
    let id = install_profile_id(&inst_jar).or(id).ok_or_else(|| { let _ = std::fs::remove_file(&inst_jar); Error::msg(format!("ไฟล์ติดตั้ง {name} เสีย — กดอีกครั้งเพื่อโหลดใหม่")) })?;
    if version_json(&id).exists() { return Ok(id); }
    let lp = root().join("launcher_profiles.json");
    if !lp.exists() { write_json(&lp, &json!({ "profiles": {}, "version": 3 }))?; }
    if !jar.exists() { return Err(Error::msg(format!("ไม่พบไฟล์ Minecraft {mc}"))); }
    ctx.progress("loader", format!("กำลังติดตั้ง {name} (ครั้งแรก 1-3 นาที)..."), None);
    let tag = format!("[{}] ", name.to_lowercase());
    let root_s = root().to_string_lossy().to_string();
    let args = ["-jar", inst_jar.to_str().unwrap(), "--installClient", &root_s];
    let mk = || { let (c, tag, name) = (ctx.clone(), tag.clone(), name.to_string()); move |l: &str| { c.progress("loader", format!("{name}: {}", l.chars().take(90).collect::<String>()), None); c.log(format!("{tag}{l}")); } };
    if let Err(e) = run(ctx, &jp.java, &args, &cache(), mk()).await {
        if e.cancelled { return Err(e); }
        ctx.warn(format!("⚠ ติดตั้ง {name} ไม่สำเร็จ ลองใหม่อีกครั้ง... ({})", e.message));
        if let Err(e2) = run(ctx, &jp.java, &args, &cache(), mk()).await {
            let _ = std::fs::remove_file(&inst_jar);
            return Err(Error::msg(format!("ติดตั้ง {name} ไม่สำเร็จ — เช็กเน็ตแล้วกดอีกครั้ง ({})", e2.message)));
        }
    }
    if !version_json(&id).exists() { return Err(Error::msg(format!("ติดตั้ง {name} แล้วไม่พบเวอร์ชัน {id}"))); }
    Ok(id)
}

fn install_profile_id(jar: &Path) -> Option<String> {
    let mut z = zip::ZipArchive::new(std::fs::File::open(jar).ok()?).ok()?;
    let mut s = String::new();
    std::io::Read::read_to_string(&mut z.by_name("install_profile.json").ok()?, &mut s).ok()?;
    let j: Value = serde_json::from_str(&s).ok()?;
    j["version"].as_str().or_else(|| j["install"]["target"].as_str()).map(String::from)
}

// ---------------- libraries / natives / assets ----------------
pub struct Libs { pub cp: Vec<PathBuf>, pub natives: Vec<(PathBuf, Vec<String>)>, pub lib_dir: PathBuf }

pub fn plan_libraries(v: &Value) -> (Libs, Vec<Job>) {
    let lib_dir = root().join("libraries");
    let mut seen = HashSet::new();
    let (mut cp, mut jobs, mut natives) = (vec![], vec![], vec![]);
    for lib in v["libraries"].as_array().into_iter().flatten() {
        if !allowed(&lib["rules"]) { continue; }
        let name = lib["name"].as_str().unwrap_or_default();
        // natives แบบเก่า (ก่อน 1.19)
        if let Some(cls) = lib["natives"][os_name()].as_str() {
            let cls = cls.replace("${arch}", if os_arch() == "x64" { "64" } else { "32" });
            let a = &lib["downloads"]["classifiers"][&cls];
            if let Some(p) = a["path"].as_str() {
                let dest = lib_dir.join(p);
                jobs.push(Job { url: a["url"].as_str().unwrap_or_default().into(), dest: dest.clone(), sha1: a["sha1"].as_str().map(Into::into), size: a["size"].as_u64() });
                let ex = lib["extract"]["exclude"].as_array().into_iter().flatten().filter_map(|x| x.as_str().map(String::from)).collect();
                natives.push((dest, ex));
            }
            if lib["downloads"]["artifact"].is_null() { continue; }
        }
        if !seen.insert(lib_key(name)) { continue; }
        let art = &lib["downloads"]["artifact"];
        let rel = art["path"].as_str().map(String::from).unwrap_or_else(|| maven_path(name));
        let dest = lib_dir.join(&rel);
        let url = art["url"].as_str().map(String::from).unwrap_or_else(|| format!("{}/{rel}", lib["url"].as_str().unwrap_or(LIB_URL).trim_end_matches('/')));
        if !url.is_empty() {
            jobs.push(Job { url, dest: dest.clone(), sha1: art["sha1"].as_str().or(lib["sha1"].as_str()).map(Into::into), size: art["size"].as_u64().or(lib["size"].as_u64()) });
        }
        cp.push(dest);
    }
    (Libs { cp, natives, lib_dir }, jobs)
}

fn extract_natives(list: &[(PathBuf, Vec<String>)], dir: &Path) -> Result<()> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir)?;
    for (file, exclude) in list {
        let mut z = zip::ZipArchive::new(std::fs::File::open(file)?).map_err(|_| Error::msg(format!("ไฟล์ natives เสีย: {}", file.display())))?;
        for i in 0..z.len() {
            let mut e = z.by_index(i).map_err(|_| Error::msg("ไฟล์ natives เสีย"))?;
            if e.is_dir() || exclude.iter().any(|x| e.name().starts_with(x.as_str())) { continue; }
            let Ok(out) = paths::inside(dir, e.name()) else { continue };
            if let Some(d) = out.parent() { std::fs::create_dir_all(d)?; }
            std::io::copy(&mut e, &mut std::fs::File::create(out)?)?;
        }
    }
    Ok(())
}

async fn assets(ctx: &Ctx, v: &Value) -> Result<Option<PathBuf>> {
    let ai = &v["assetIndex"];
    let Some(id) = ai["id"].as_str() else { return Ok(None) };
    let idx_file = root().join("assets").join("indexes").join(format!("{id}.json"));
    fetch_all(ctx, "Asset index", vec![Job { url: ai["url"].as_str().unwrap_or_default().into(), dest: idx_file.clone(), sha1: ai["sha1"].as_str().map(Into::into), size: ai["size"].as_u64() }], 1, None).await?;
    let idx = read_json(&idx_file).unwrap_or(json!({ "objects": {} }));
    let legacy = idx["map_to_resources"].as_bool().unwrap_or(false) || idx["virtual"].as_bool().unwrap_or(false);
    let mut jobs = vec![];
    let mut names = vec![];
    for (name, o) in idx["objects"].as_object().into_iter().flatten() {
        let Some(h) = o["hash"].as_str() else { continue };
        let dest = root().join("assets").join("objects").join(&h[..2]).join(h);
        jobs.push(Job { url: format!("{ASSET_URL}{}/{h}", &h[..2]), dest: dest.clone(), sha1: Some(h.into()), size: o["size"].as_u64() });
        names.push((name.clone(), dest));
    }
    fetch_all(ctx, "Assets", jobs, 24, None).await?;
    if legacy {
        let vdir = if idx["map_to_resources"].as_bool().unwrap_or(false) { root().join("resources") } else { root().join("assets").join("virtual").join(id) };
        for (name, src) in names {
            let Ok(out) = paths::inside(&vdir, &name) else { continue };
            if !out.exists() { if let Some(d) = out.parent() { std::fs::create_dir_all(d)?; } std::fs::copy(&src, &out)?; }
        }
        return Ok(Some(vdir));
    }
    Ok(None)
}

// ---------------- เปิดเกม ----------------
pub struct Auth { pub name: String, pub uuid: String, pub access_token: String, pub xuid: Option<String>, pub client_token: Option<String> }

pub struct LaunchOpts<'a> {
    pub inst: &'a InstanceSpec,
    pub game_dir: PathBuf,
    pub auth: Auth,
    pub ram_mb: u32,
    pub java_path: Option<String>,
    pub extra_args: Option<String>,
    pub app_version: String,
}

/// เตรียมทุกอย่างให้พร้อมเปิดเกม (ยังไม่เปิด) — คืนคำสั่งที่จะรัน
pub struct Prepared { pub java: PathBuf, pub args: Vec<String>, pub version_id: String, pub cwd: PathBuf, pub libs: usize }

pub async fn prepare(ctx: &Ctx, o: &LaunchOpts<'_>) -> Result<Prepared> {
    std::fs::create_dir_all(&o.game_dir)?;
    let version_id = ensure_loader(ctx, o.inst, o.java_path.as_deref()).await?;
    let v = read_version(&version_id)?;
    ctx.log(format!("เวอร์ชันที่ใช้: {version_id}"));
    let jp: JavaPaths = java::resolve(ctx, v["javaVersion"]["component"].as_str(), v["javaVersion"]["majorVersion"].as_u64().map(|x| x as u32), o.java_path.as_deref()).await?;
    ctx.log(format!("Java: {}", jp.javaw.display()));
    // jar ของเวอร์ชัน (Forge ต้องเป็นชื่อ <id>.jar เพื่อให้ ignoreList ทำงาน)
    let jar_from = v["jarFrom"].as_str().unwrap_or(&version_id).to_string();
    let parent_jar = root().join("versions").join(&jar_from).join(format!("{jar_from}.jar"));
    let jar = root().join("versions").join(&version_id).join(format!("{version_id}.jar"));
    if jar != parent_jar && std::fs::metadata(&jar).map(|m| m.len()).ok() != std::fs::metadata(&parent_jar).map(|m| m.len()).ok() {
        std::fs::create_dir_all(jar.parent().unwrap())?;
        std::fs::copy(&parent_jar, &jar)?;
    }
    ctx.progress("check", "กำลังตรวจไฟล์เกม...", None);
    let (libs, jobs) = plan_libraries(&v);
    fetch_all(ctx, "Libraries", jobs, 16, None).await?;
    let missing: Vec<&PathBuf> = libs.cp.iter().filter(|f| !f.exists()).collect();
    if let Some(m) = missing.first() { return Err(Error::msg(format!("ไฟล์ library หาย {} ไฟล์ (เช่น {}) — ลองลบ Forge แล้วติดตั้งใหม่", missing.len(), m.file_name().unwrap_or_default().to_string_lossy()))); }
    let natives_dir = root().join("natives").join(&version_id);
    if libs.natives.is_empty() { std::fs::create_dir_all(&natives_dir)?; } else { extract_natives(&libs.natives, &natives_dir)?; }
    let legacy_assets = assets(ctx, &v).await?;
    let mut log_arg = None;
    let lg = &v["logging"]["client"];
    if let Some(fid) = lg["file"]["id"].as_str() {
        let f = root().join("assets").join("log_configs").join(fid);
        fetch_all(ctx, "Log config", vec![Job { url: lg["file"]["url"].as_str().unwrap_or_default().into(), dest: f.clone(), sha1: lg["file"]["sha1"].as_str().map(Into::into), size: lg["file"]["size"].as_u64() }], 1, None).await?;
        log_arg = lg["argument"].as_str().map(|a| a.replace("${path}", &f.to_string_lossy()));
    }
    ctx.check()?;
    let args = build_args(&v, o, &version_id, &libs, &jar, &natives_dir, legacy_assets.as_deref(), log_arg)?;
    Ok(Prepared { java: jp.javaw, args, version_id, cwd: o.game_dir.clone(), libs: libs.cp.len() })
}

#[allow(clippy::too_many_arguments)]
pub fn build_args(v: &Value, o: &LaunchOpts, version_id: &str, libs: &Libs, jar: &Path, natives_dir: &Path, legacy_assets: Option<&Path>, log_arg: Option<String>) -> Result<Vec<String>> {
    let sep = if cfg!(windows) { ";" } else { ":" };
    let classpath = libs.cp.iter().chain(std::iter::once(&jar.to_path_buf())).map(|p| p.to_string_lossy().to_string()).collect::<Vec<_>>().join(sep);
    let assets_root = root().join("assets");
    let s = |p: &Path| p.to_string_lossy().to_string();
    let fields: HashMap<&str, String> = HashMap::from([
        ("natives_directory", s(natives_dir)), ("launcher_name", "nexia-launcher".into()), ("launcher_version", o.app_version.clone()),
        ("classpath", classpath.clone()), ("classpath_separator", sep.into()), ("library_directory", s(&libs.lib_dir)), ("version_name", version_id.into()),
        ("auth_player_name", o.auth.name.clone()), ("auth_uuid", o.auth.uuid.clone()), ("auth_access_token", o.auth.access_token.clone()), ("auth_session", o.auth.access_token.clone()),
        ("auth_xuid", o.auth.xuid.clone().unwrap_or_else(|| "0".into())), ("clientid", o.auth.client_token.clone().unwrap_or_else(|| "0".into())), ("user_type", "msa".into()), ("user_properties", "{}".into()),
        ("version_type", v["type"].as_str().unwrap_or("release").into()), ("game_directory", s(&o.game_dir)),
        ("assets_root", s(&assets_root)), ("game_assets", legacy_assets.map(s).unwrap_or_else(|| s(&assets_root))),
        ("assets_index_name", v["assetIndex"]["id"].as_str().or(v["assets"].as_str()).unwrap_or(&o.inst.mc_version).into()),
    ]);
    let sub = |x: &str| -> String {
        let mut out = String::new();
        let mut rest = x;
        while let Some(i) = rest.find("${") {
            out.push_str(&rest[..i]);
            let after = &rest[i + 2..];
            match after.find('}') {
                Some(j) => { let k = &after[..j]; match fields.get(k) { Some(v) => out.push_str(v), None => { out.push_str("${"); out.push_str(k); out.push('}'); } } rest = &after[j + 1..]; }
                None => { out.push_str(&rest[i..]); rest = ""; }
            }
        }
        out.push_str(rest);
        out
    };
    let flat = |list: &Value| -> Vec<String> {
        let mut out = vec![];
        for a in list.as_array().into_iter().flatten() {
            if let Some(s) = a.as_str() { out.push(sub(s)); }
            else if allowed(&a["rules"]) {
                match &a["value"] { Value::Array(xs) => out.extend(xs.iter().filter_map(|x| x.as_str()).map(sub)), Value::String(x) => out.push(sub(x)), _ => {} }
            }
        }
        out
    };
    let ram = o.ram_mb.max(1024);
    let mut jvm: Vec<String> = vec![format!("-Xmx{ram}M"), format!("-Xms{}M", ram.min(1024)), "-XX:+UseG1GC".into(), "-XX:+UnlockExperimentalVMOptions".into(), "-XX:G1NewSizePercent=20".into(), "-XX:G1ReservePercent=20".into(), "-XX:MaxGCPauseMillis=50".into(), "-XX:G1HeapRegionSize=32M".into()];
    if let Some(e) = &o.extra_args { jvm.extend(e.split_whitespace().map(String::from)); }
    if let Some(l) = log_arg { jvm.push(l); }
    if !v["arguments"]["jvm"].is_null() { jvm.extend(flat(&v["arguments"]["jvm"])); } else { jvm.push(format!("-Djava.library.path={}", s(natives_dir))); jvm.push("-cp".into()); jvm.push(classpath); }
    let game: Vec<String> = if !v["arguments"]["game"].is_null() { flat(&v["arguments"]["game"]) } else { sub(v["minecraftArguments"].as_str().unwrap_or("")).split(' ').filter(|x| !x.is_empty()).map(String::from).collect() };
    // คำสั่งยาวเกิน Windows (32k) → ย้าย jvm args ไปไว้ในไฟล์ @argfile (ไม่มี token ในนั้น)
    let total: usize = jvm.iter().chain(game.iter()).map(|a| a.len() + 1).sum();
    let major = v["javaVersion"]["majorVersion"].as_u64().unwrap_or(8);
    let jvm_final = if total > 30000 && major >= 9 {
        let af = root().join("natives").join(format!("{version_id}.args"));
        std::fs::create_dir_all(af.parent().unwrap())?;
        std::fs::write(&af, jvm.iter().map(|a| format!("\"{}\"", a.replace('\\', "\\\\").replace('"', "\\\""))).collect::<Vec<_>>().join("\n"))?;
        vec![format!("@{}", s(&af))]
    } else { jvm };
    let main = v["mainClass"].as_str().ok_or_else(|| Error::msg("ไฟล์เวอร์ชันไม่มี mainClass"))?;
    Ok(jvm_final.into_iter().chain(std::iter::once(main.to_string())).chain(game).collect())
}

/// เปิดเกมจริง — คืน process (ผู้เรียกอ่าน stdout/stderr เอง)
pub fn spawn(p: &Prepared) -> Result<tokio::process::Child> {
    let mut c = tokio::process::Command::new(&p.java);
    c.args(&p.args).current_dir(&p.cwd).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    c.creation_flags(0x0000_0200); // CREATE_NEW_PROCESS_GROUP — ปิด launcher แล้วเกมไม่ปิดตาม
    c.spawn().map_err(|e| Error::msg(format!("เปิด Java ไม่ได้: {e}")))
}

// ---------------- หลังเกมปิด ----------------
#[derive(Debug, Default, serde::Serialize)]
pub struct CrashInfo { pub report: Option<String>, pub hs: Option<String>, pub description: Option<String>, pub cause: Option<String> }

pub fn crash_info(game_dir: &Path, since_ms: u64) -> CrashInfo {
    let pick = |dir: &Path, f: &dyn Fn(&str) -> bool| -> Option<PathBuf> {
        let mut v: Vec<(PathBuf, u64)> = std::fs::read_dir(dir).ok()?.flatten().filter(|e| f(&e.file_name().to_string_lossy()))
            .filter_map(|e| { let t = e.metadata().ok()?.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64; Some((e.path(), t)) })
            .filter(|(_, t)| *t + 2000 >= since_ms).collect();
        v.sort_by(|a, b| b.1.cmp(&a.1));
        v.first().map(|x| x.0.clone())
    };
    let report = pick(&game_dir.join("crash-reports"), &|n| n.ends_with(".txt"));
    let hs = pick(game_dir, &|n| n.starts_with("hs_err_pid") && n.ends_with(".log"));
    let mut out = CrashInfo { report: report.as_ref().map(|p| p.to_string_lossy().into()), hs: hs.map(|p| p.to_string_lossy().into()), ..Default::default() };
    if let Some(t) = report.and_then(|r| std::fs::read_to_string(r).ok()) {
        out.description = t.lines().find_map(|l| l.strip_prefix("Description:").map(|x| x.trim().to_string()));
        out.cause = t.lines().map(|l| l.trim().trim_start_matches("Caused by: ")).find(|l| { let w = l.split(|c: char| c.is_whitespace() || c == ':').next().unwrap_or(""); w.ends_with("Exception") || w.ends_with("Error") }).map(String::from);
    }
    out
}

/// ตรวจมอดก่อนเปิด (ไม่บล็อก แค่เตือน): มอดผิดเวอร์ชันเกม / มอดซ้ำ
pub fn scan_mods(game_dir: &Path, mc: &str) -> Vec<String> {
    let dir = game_dir.join("mods");
    let mut warn = vec![];
    let Ok(rd) = std::fs::read_dir(&dir) else { return warn };
    let mut ids: HashMap<String, Vec<String>> = HashMap::new();
    for e in rd.flatten() {
        let f = e.file_name().to_string_lossy().to_string();
        if !f.to_lowercase().ends_with(".jar") { continue; }
        if let Some(m) = mc_in_name(&f) { if m != mc && !mc.starts_with(&format!("{m}.")) && m != mc.trim_end_matches(".0") { warn.push(format!("มอด {f} น่าจะเป็นของ Minecraft {m} (instance นี้ {mc})")); } }
        if let Ok(b) = std::fs::read(e.path()) { for id in crate::vault::mod_info(&b).ids { ids.entry(id).or_default().push(f.clone()); } }
    }
    for (id, fl) in ids { if fl.len() > 1 { warn.push(format!("มอดซ้ำ \"{id}\": {} — เกมจะแครช ต้องลบอันใดอันหนึ่ง", fl.join(" , "))); } }
    warn
}

/// หาเวอร์ชันเกมในชื่อไฟล์ เช่น +1.20.4 / -mc1.19.2
fn mc_in_name(f: &str) -> Option<String> {
    let l = f.to_lowercase();
    for pre in ["+", "-mc", "_mc", "mc"] {
        let mut from = 0;
        while let Some(i) = l[from..].find(pre) {
            let s = &l[from + i + pre.len()..];
            if let Some(rest) = s.strip_prefix("1.") {
                let v: String = rest.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
                let v = v.trim_end_matches('.');
                let parts: Vec<&str> = v.split('.').collect();
                if !v.is_empty() && parts.len() <= 2 && parts.iter().all(|p| !p.is_empty() && p.len() <= 2) { return Some(format!("1.{v}")); }
            }
            from += i + pre.len();
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn maven() {
        assert_eq!(maven_path("net.minecraftforge:forge:1.20.1-47.2.0:universal"), "net/minecraftforge/forge/1.20.1-47.2.0/forge-1.20.1-47.2.0-universal.jar");
        assert_eq!(maven_path("de.oceanlabs.mcp:mcp_config:1.20.1@zip"), "de/oceanlabs/mcp/mcp_config/1.20.1/mcp_config-1.20.1.zip");
    }
    #[test]
    fn rules() {
        assert!(allowed(&json!(null)));
        assert!(allowed(&json!([{ "action": "allow" }, { "action": "disallow", "os": { "name": "osx" } }])));
        let other = if os_name() == "windows" { "linux" } else { "windows" };
        assert!(!allowed(&json!([{ "action": "allow", "os": { "name": other } }])));
        assert!(allowed(&json!([{ "action": "allow", "os": { "name": os_name() } }])));
        assert!(!allowed(&json!([{ "action": "allow", "features": { "is_demo_user": true } }])));
    }
    #[test]
    fn mods_version_in_name() {
        assert_eq!(mc_in_name("sodium-fabric-0.5.8+mc1.20.4.jar").as_deref(), Some("1.20.4"));
        assert_eq!(mc_in_name("create-1.20.1-0.5.1.jar"), None);
        assert_eq!(mc_in_name("jei-1.20.1-forge-15.2.0.27.jar"), None);
    }
}

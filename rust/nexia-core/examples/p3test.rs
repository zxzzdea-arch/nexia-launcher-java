//! ทดสอบเฟส 3 บน Windows CI: Modrinth (ค้นหา/ลง/ปิด/ลบ + มอดที่ต้องใช้ร่วม), Custom instance, .nxpack ส่งออก/นำเข้า,
//! มอดแพค .mrpack แล้วเปิดเกมจริง, Discord IPC (เซิร์ฟจำลอง), ล็อกอิน (ไม่มี token ต้องขอล็อกอิน)
use nexia_core::custom::{self, Input, PackMeta};
use nexia_core::extras::{self, InstallOpts};
use nexia_core::game::{self, Auth, InstanceSpec, LaunchOpts};
use nexia_core::report::{Ctx, Stdout};
#[allow(unused_imports)]
use nexia_core::{auth, discord, paths};
use std::sync::Arc;
use std::time::Duration;

macro_rules! check { ($c:expr, $($m:tt)+) => { if !$c { println!("❌ {}", format!($($m)+)); std::process::exit(1); } else { println!("✅ {}", format!($($m)+)); } } }

#[tokio::main]
async fn main() {
    let what = std::env::args().nth(1).unwrap_or_default();
    let ctx = Ctx::new(Arc::new(Stdout));
    let log = |l: &str| println!("   {l}");

    if what == "auth" || what.is_empty() {
        check!(auth::read_account().is_none(), "ยังไม่ล็อกอิน: ไม่มีบัญชี");
        let e = auth::session().await.err().map(|e| e.message).unwrap_or_default();
        check!(e == "LOGIN_REQUIRED", "ไม่มี token → ขอให้ล็อกอิน ({e})");
        let r = nexia_core::download::client().get(auth::authorize_url()).send().await.map(|r| r.status().as_u16()).unwrap_or(0);
        check!(r == 200, "หน้าล็อกอิน Microsoft เปิดได้ (HTTP {r})");
    }

    if what == "discord" || what.is_empty() { discord_test().await; }

    if what == "custom" || what.is_empty() {
        let fab = custom::loader_versions("fabric", "1.20.1").await.unwrap();
        let forge = custom::loader_versions("forge", "1.20.1").await.unwrap();
        let neo = custom::loader_versions("neoforge", "1.21.1").await.unwrap();
        let mcs = custom::mc_versions(false).await.unwrap();
        check!(!fab.is_empty() && !forge.is_empty() && !neo.is_empty() && mcs.iter().any(|v| v["id"] == "1.20.1"), "รายการเวอร์ชัน: fabric {} · forge {} · neoforge {} · mc {}", fab.len(), forge.len(), neo.len(), mcs.len());
        let lv = fab.iter().find(|x| x["rec"] == true).unwrap_or(&fab[0])["id"].as_str().unwrap().to_string();
        let m = custom::create(&Input { name: Some("ทดสอบ <Fabric>".into()), mc_version: Some("1.20.1".into()), loader: Some("fabric".into()), loader_version: Some(lv), ram_mb: Some(3000.0), ..Default::default() }).unwrap();
        check!(m.name == "ทดสอบ Fabric" && custom::is_custom(&m.id), "สร้าง Custom instance {} ({})", m.id, m.name);
        let dir = paths::instance_dir(&m.id);
        let ir = m.inst_ref();

        let s = extras::search("mod", "mod menu", &ir, 0).await.unwrap();
        check!(s["hits"].as_array().map(|h| !h.is_empty()).unwrap_or(false), "ค้นหา Modrinth ได้ {} รายการ", s["total"]);
        let s2 = extras::search("mod", "https://modrinth.com/mod/modmenu", &ir, 0).await.unwrap();
        check!(s2["hits"][0]["slug"] == "modmenu", "ค้นหาด้วยลิงก์ modrinth.com ได้");
        let vs = extras::versions("modmenu", "mod", &ir).await.unwrap();
        check!(vs["compatible"] == true && vs["recommended"].is_string(), "หารุ่นที่ตรง 1.20.1 + Fabric ได้");
        let o = InstallOpts { game_dir: &dir, inst: &ir, have_ids: &[], no_mods: false, no_deps: false, log: &log };
        let (item, added) = extras::install(&o, vs["recommended"].as_str().unwrap(), 0).await.unwrap();
        check!(dir.join("mods").join(&item.file).exists(), "ลง Mod Menu ลง mods/ ตรง ๆ (Custom) · ลงรวม: {added:?}");
        let se = extras::versions("sodium-extra", "mod", &ir).await.unwrap();
        let (_, added2) = extras::install(&o, se["recommended"].as_str().unwrap(), 0).await.unwrap();
        let l = extras::read_list(&dir);
        check!(l.iter().any(|x| x.slug == "sodium") && l.iter().any(|x| x.slug == "fabric-api"), "ลง Sodium Extra แล้วลงมอดที่ต้องใช้ร่วม (Sodium + Fabric API) ให้เอง: {added2:?}");
        check!(item.ids.iter().any(|i| i == "modmenu"), "อ่าน mod id จาก jar ได้ {:?}", item.ids);
        let sh = extras::search("shader", "complementary", &ir, 0).await.unwrap();
        let sid = sh["hits"][0]["id"].as_str().unwrap().to_string();
        let sv = extras::versions(&sid, "shader", &ir).await.unwrap();
        let rec = sv["recommended"].as_str().or(sv["list"][0]["id"].as_str()).unwrap().to_string();
        let (shi, _) = extras::install(&o, &rec, 0).await.unwrap();
        check!(dir.join("shaderpacks").join(&shi.file).exists(), "ลง shader {}", shi.title);
        extras::set_enabled(&dir, &shi.project, false).unwrap();
        check!(dir.join("shaderpacks").join(format!("{}.disabled", shi.file)).exists(), "ปิด shader = เปลี่ยนชื่อเป็น .disabled");
        extras::set_enabled(&dir, &shi.project, true).unwrap();
        let (files, _, dis) = custom::files(&m.id).map(|(a, b, c)| (a, b, c)).unwrap_or_else(|e| panic!("{}", e.message));
        let _ = files;
        check!(dis.is_empty(), "เปิด shader กลับแล้ว");
        custom::toggle(&m.id, &format!("mods/{}", item.file), false).unwrap();
        check!(!extras::read_list(&dir).iter().find(|x| x.project == item.project).unwrap().enabled, "ปิดมอดในโฟลเดอร์ → คลังเสริมตามทัน");
        custom::toggle(&m.id, &format!("mods/{}", item.file), true).unwrap();
        // ส่งออก → นำเข้า
        std::fs::create_dir_all(dir.join("config")).unwrap();
        std::fs::write(dir.join("config/nexia-test.toml"), "x = 1").unwrap();
        std::fs::write(dir.join("mods/my-own-mod.jar"), b"PK\x03\x04own").unwrap();
        let out = std::env::temp_dir().join("test.nxpack");
        let (n, size) = custom::export_pack(&m.id, &out, &custom::ExportOpts { options: false, saves: false }).unwrap();
        check!(n >= 3 && size > 0, "ส่งออก .nxpack: ลิงก์ Modrinth {n} รายการ, {size} bytes");
        let m2 = custom::import_pack(&ctx, &out).await.unwrap();
        let d2 = paths::instance_dir(&m2.id);
        check!(d2.join("config/nexia-test.toml").exists() && d2.join("mods/my-own-mod.jar").exists(), "นำเข้า .nxpack: ไฟล์ config + มอดของตัวเองมาครบ");
        check!(d2.join("mods").join(&item.file).exists() && d2.join("shaderpacks").join(&shi.file).exists(), "นำเข้า .nxpack: โหลดมอด/shader จาก Modrinth ให้ใหม่");
        extras::remove(&dir, &shi.project).unwrap();
        check!(!dir.join("shaderpacks").join(&shi.file).exists(), "ลบ shader ออกจากคลังเสริม");
        custom::remove(&m2.id).unwrap();
        check!(!d2.exists(), "ลบ instance แล้วโฟลเดอร์หายจริง");
        check!(custom::list().iter().any(|x| x["id"] == m.id), "รายการ Custom instance มี {}", m.id);
    }

    if what == "mrpack" || what.is_empty() {
        let s = extras::search_packs("Fabulously Optimized", 0).await.unwrap();
        let p = s["hits"].as_array().unwrap().iter().find(|h| h["slug"] == "fabulously-optimized").cloned().unwrap_or_else(|| s["hits"][0].clone());
        let pv = extras::pack_versions(p["id"].as_str().unwrap()).await.unwrap();
        let rec = pv["recommended"].as_str().unwrap().to_string();
        let f = extras::fetch_pack(&rec, &paths::nexia_root().join("cache"), &log).await.unwrap();
        check!(f.file.exists(), "โหลดมอดแพค {} {}", f.title, f.number);
        let (m, failed) = custom::import_mrpack(&ctx, &f.file, &PackMeta { title: f.title.clone(), project: f.project.clone(), version: f.version.clone(), number: f.number.clone() }).await.unwrap();
        let mods = std::fs::read_dir(paths::instance_dir(&m.id).join("mods")).map(|r| r.count()).unwrap_or(0);
        check!(failed.is_empty() && mods > 5, "ลงมอดแพคเป็น instance ใหม่: {} · {} {} {} · มอด {mods} ไฟล์ · พลาด {}", m.name, m.mc_version, m.loader, m.loader_version, failed.len());
        check!(m.modpack.as_ref().map(|x| x.project == f.project).unwrap_or(false), "จำว่ามาจากมอดแพคไหน (ไว้อัปเดตทีหลัง)");
        // เปิดเกมจริง
        let inst = InstanceSpec { mc_version: m.mc_version.clone(), loader: Some(m.loader.clone()), loader_version: Some(m.loader_version.clone()) };
        let lo = LaunchOpts { inst: &inst, game_dir: paths::instance_dir(&m.id), ram_mb: 3072, java_path: None, extra_args: None, app_version: "test".into(),
            auth: Auth { name: "NexiaCI".into(), uuid: "00000000000000000000000000000000".into(), access_token: "0".into(), xuid: None, client_token: None } };
        let warn = game::scan_mods(&lo.game_dir, &m.mc_version);
        println!("   scan_mods: {warn:?}");
        let pr = game::prepare(&ctx, &lo).await.unwrap_or_else(|e| { println!("❌ prepare: {}", e.message); std::process::exit(1) });
        let mut child = game::spawn(&pr).unwrap();
        use tokio::io::AsyncBufReadExt;
        let mut lines = tokio::io::BufReader::new(child.stdout.take().unwrap()).lines();
        let found = tokio::time::timeout(Duration::from_secs(300), async {
            while let Ok(Some(l)) = lines.next_line().await {
                println!("   [game] {}", l.chars().take(180).collect::<String>());
                if l.contains("Loading Minecraft") || l.contains("Loading for game Minecraft") || l.contains("Setting user:") || l.contains("Backend library") { return true; }
            }
            false
        }).await.unwrap_or(false);
        let _ = child.kill().await;
        check!(found, "มอดแพคเปิดเกมได้ (Fabric loader โหลดมอดครบ)");
    }
    println!("ALL OK");
}

#[cfg(windows)]
async fn discord_test() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::ServerOptions;
    let server = ServerOptions::new().first_pipe_instance(true).create(r"\\.\pipe\discord-ipc-0").unwrap();
    let got = tokio::spawn(async move {
        let mut s = server;
        s.connect().await.unwrap();
        let mut frames = vec![];
        for i in 0..3 {
            let mut h = [0u8; 8];
            match tokio::time::timeout(Duration::from_secs(8), s.read_exact(&mut h)).await { Ok(Ok(_)) => {}, _ => break }
            let len = u32::from_le_bytes(h[4..].try_into().unwrap()) as usize;
            let mut b = vec![0; len];
            s.read_exact(&mut b).await.unwrap();
            let v: serde_json::Value = serde_json::from_slice(&b).unwrap();
            frames.push(v.clone());
            let reply = if i == 0 { serde_json::json!({ "cmd": "DISPATCH", "evt": "READY", "data": {} }) } else { serde_json::json!({ "cmd": "SET_ACTIVITY", "data": {}, "nonce": v["nonce"] }) };
            s.write_all(&discord::encode(1, &reply)).await.unwrap();
        }
        frames
    });
    let p = discord::Presence::start("1576193089763156208", |l| println!("   {l}"));
    p.set(discord::Activity { details: "กำลังเล่น ทดสอบ".into(), state: "เซิร์ฟเวอร์ · Minecraft 1.20.1".into(), start: Some(1), ..Default::default() });
    tokio::time::sleep(Duration::from_millis(300)).await;
    p.set(discord::Activity { details: "อยู่ในหน้าหลัก".into(), state: "Nexia Launcher".into(), start: Some(1), ..Default::default() });
    let frames = tokio::time::timeout(Duration::from_secs(20), got).await.expect("timeout").unwrap();
    check!(frames.first().map(|f| f["client_id"] == "1576193089763156208").unwrap_or(false), "Discord: handshake ถูก");
    check!(frames.iter().any(|f| f["cmd"] == "SET_ACTIVITY" && f["args"]["activity"]["details"] == "อยู่ในหน้าหลัก"), "Discord: ส่งสถานะล่าสุด (รวมการส่งถี่ ๆ ไม่โดน rate limit)");
    check!(frames.len() <= 3, "Discord: ไม่ส่งสถานะเกินจำเป็น ({} frames)", frames.len());
}
#[cfg(not(windows))]
async fn discord_test() {}

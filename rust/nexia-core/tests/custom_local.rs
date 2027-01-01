//! Custom instance แบบออฟไลน์: สร้าง/แก้/รูป/ไฟล์/ส่งออก/นำเข้า/mrpack (ไฟล์ overrides) + กัน zip-slip
use nexia_core::custom::{self, ExportOpts, Input, PackMeta};
use nexia_core::report::{Ctx, Silent};
use nexia_core::{paths, settings};
use std::io::Write;
use std::sync::Arc;

#[tokio::test]
async fn custom_offline() {
    let tmp = tempfile::tempdir().unwrap();
    std::env::set_var("APPDATA", tmp.path());
    let ctx = Ctx::new(Arc::new(Silent));

    let m = custom::create(&Input { name: Some("  My <Pack>  ".into()), mc_version: Some("1.20.1".into()), loader: Some("forge".into()), loader_version: Some("47.3.0".into()), ram_mb: Some(99999.0), ..Default::default() }).unwrap();
    assert_eq!(m.name, "My Pack");
    assert_eq!(m.ram_mb, 65536);
    assert!(custom::create(&Input { name: Some("x".into()), mc_version: Some("1.20.1".into()), loader: Some("fabric".into()), ..Default::default() }).is_err(), "fabric ต้องมี loader_version");
    let u = custom::update(&m.id, &Input { name: Some("Renamed".into()), ..Default::default() }).unwrap();
    assert_eq!((u.name.as_str(), u.loader.as_str(), u.loader_version.as_str()), ("Renamed", "forge", "47.3.0"));
    assert!(custom::get("../../etc").is_err());

    // รูป: webp จริงเท่านั้น
    assert!(custom::set_image(&m.id, true, "data:image/webp;base64,AAAA").is_err());
    let webp = b"RIFF\x10\0\0\0WEBPVP8 abcd";
    use base64::Engine;
    let durl = format!("data:image/webp;base64,{}", base64::engine::general_purpose::STANDARD.encode(webp));
    custom::set_image(&m.id, false, &durl).unwrap();
    assert_eq!(custom::img_url(&m.id, false), durl);
    assert!(custom::set_video(&m.id, b"not a video", "video/mp4").is_err());
    let v = custom::set_video(&m.id, b"\0\0\0\x18ftypmp42xxxx", "video/mp4").unwrap();
    assert!(v.starts_with("file://") && v.contains("?t=video"));

    // ไฟล์ + เปิด/ปิด
    let dir = paths::instance_dir(&m.id);
    std::fs::write(dir.join("mods/a.jar"), b"PK").unwrap();
    std::fs::create_dir_all(dir.join("config")).unwrap();
    std::fs::write(dir.join("config/c.toml"), b"k=1").unwrap();
    custom::toggle(&m.id, "mods/a.jar", false).unwrap();
    let (_, files, dis) = custom::files(&m.id).unwrap();
    assert_eq!(dis, vec!["mods/a.jar".to_string()]);
    assert!(files.iter().any(|f| f.path == "mods/a.jar"));
    assert!(custom::toggle(&m.id, "../../x", true).is_err());
    custom::toggle(&m.id, "mods/a.jar", true).unwrap();

    // มอดที่ผู้เล่นลากมาลงเอง (ไม่มีใน Modrinth) ต้องติดไปกับไฟล์ที่ส่งออก
    let jar = { let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new())); w.start_file("META-INF/mods.toml", zip::write::SimpleFileOptions::default()).unwrap(); w.write_all(b"[[mods]]\nmodId=\"mine\"\ndisplayName=\"My Mod\"\n").unwrap(); w.finish().unwrap().into_inner() };
    nexia_core::extras::add_local(&dir, "my mod.jar", &jar, &[]).unwrap();

    // ส่งออก → นำเข้า
    let out = tmp.path().join("p.nxpack");
    custom::export_pack(&m.id, &out, &ExportOpts { options: false, saves: false }).unwrap();
    let m2 = custom::import_pack(&ctx, &out).await.unwrap();
    let d2 = paths::instance_dir(&m2.id);
    assert!(d2.join("mods/a.jar").exists() && d2.join("config/c.toml").exists() && d2.join("nexia-banner.mp4").exists() && d2.join("nexia-icon.webp").exists());
    assert_eq!((m2.loader.as_str(), m2.loader_version.as_str()), ("forge", "47.3.0"));
    assert_eq!(std::fs::read(d2.join("mods/my mod.jar")).unwrap(), jar, "มอดที่ลงเองไม่ติดไปกับแพค");
    let l = nexia_core::extras::read_list(&d2);
    assert_eq!((l.len(), l[0].title.as_str(), l[0].enabled), (1, "My Mod", true));

    // .nxpack ที่มีไฟล์อันตราย / zip-slip → ข้าม
    let evil = tmp.path().join("evil.nxpack");
    {
        let mut z = zip::ZipWriter::new(std::fs::File::create(&evil).unwrap());
        let o = zip::write::SimpleFileOptions::default();
        z.start_file("nxpack.json", o).unwrap();
        z.write_all(br#"{"format":1,"name":"Evil","mc_version":"1.20.1","loader":"vanilla"}"#).unwrap();
        for n in ["overrides/../../escape.txt", "overrides/mods/run.exe", "overrides/evil.txt", "overrides/config/ok.txt"] { z.start_file(n, o).unwrap(); z.write_all(b"x").unwrap(); }
        z.finish().unwrap();
    }
    let m3 = custom::import_pack(&ctx, &evil).await.unwrap();
    let d3 = paths::instance_dir(&m3.id);
    assert!(d3.join("config/ok.txt").exists());
    assert!(!d3.join("mods/run.exe").exists() && !d3.join("evil.txt").exists() && !tmp.path().join("escape.txt").exists() && !paths::custom_dir().join("escape.txt").exists());

    // .mrpack (ไม่มีไฟล์ให้โหลด มีแต่ overrides)
    let mr = tmp.path().join("x.mrpack");
    {
        let mut z = zip::ZipWriter::new(std::fs::File::create(&mr).unwrap());
        let o = zip::write::SimpleFileOptions::default();
        z.start_file("modrinth.index.json", o).unwrap();
        z.write_all(br#"{"formatVersion":1,"game":"minecraft","name":"Tiny","versionId":"1","files":[{"path":"../x.jar","downloads":["https://cdn.modrinth.com/x"],"fileSize":1}],"dependencies":{"minecraft":"1.20.1","fabric-loader":"0.16.9"}}"#).unwrap();
        z.start_file("overrides/config/a.txt", o).unwrap(); z.write_all(b"1").unwrap();
        z.start_file("client-overrides/config/a.txt", o).unwrap(); z.write_all(b"2").unwrap();
        z.finish().unwrap();
    }
    let (m4, failed) = custom::import_mrpack(&ctx, &mr, &PackMeta { project: "P".into(), version: "V".into(), number: "1.0".into(), ..Default::default() }).await.unwrap();
    assert!(failed.is_empty());
    assert_eq!((m4.name.as_str(), m4.loader.as_str(), m4.loader_version.as_str(), m4.ram_mb), ("Tiny", "fabric", "0.16.9", 6144));
    assert_eq!(std::fs::read_to_string(paths::instance_dir(&m4.id).join("config/a.txt")).unwrap(), "2");
    assert_eq!(m4.modpack.unwrap().number, "1.0");

    // Quilt ไม่รองรับ
    let q = tmp.path().join("q.mrpack");
    { let mut z = zip::ZipWriter::new(std::fs::File::create(&q).unwrap()); z.start_file("modrinth.index.json", zip::write::SimpleFileOptions::default()).unwrap(); z.write_all(br#"{"formatVersion":1,"game":"minecraft","dependencies":{"minecraft":"1.20.1","quilt-loader":"1"}}"#).unwrap(); z.finish().unwrap(); }
    assert!(custom::import_mrpack(&ctx, &q, &PackMeta::default()).await.unwrap_err().message.contains("Quilt"));

    assert_eq!(custom::list().len(), 4);
    custom::remove(&m3.id).unwrap();
    assert_eq!(custom::list().len(), 3);

    // ตั้งค่า: ย้ายจากไฟล์ Electron + กรองค่าเสีย
    std::fs::create_dir_all(paths::electron_user_data()).unwrap();
    std::fs::write(paths::electron_user_data().join("settings.json"), br#"{"defaultRam":6144,"accent":"javascript:alert(1)","discordRpc":false,"junk":1}"#).unwrap();
    let s = settings::get();
    assert_eq!((s["defaultRam"].as_u64(), s["accent"].as_str(), s["discordRpc"].as_bool(), s.get("junk").is_none()), (Some(6144), Some("#ffffff"), Some(false), true));
    let s = settings::set(serde_json::json!({ "tone": "light", "lang": "xx" }).as_object().unwrap()).unwrap();
    assert_eq!((s["tone"].as_str(), s["lang"].as_str()), (Some("light"), Some("th")));
}

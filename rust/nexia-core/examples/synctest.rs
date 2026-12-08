//! ทดสอบ sync กับเซิร์ฟจำลอง: มอดเข้าห้องนิรภัย, รอบ 2 ใช้รายการไฟล์ใหม่, มอดผู้เล่นไม่ถูกลบ, รันซ้ำไม่โหลดใหม่
use nexia_core::report::{Ctx, Stdout};
use nexia_core::sync::{sync_files, Account, RemoteFile, SyncOpts, TokenFn};
use nexia_core::{paths, vault};
use std::sync::Arc;

#[tokio::main]
async fn main() {
    let ctx = Ctx::new(Arc::new(Stdout));
    let acc = Account { name: "Gg ทดสอบ".into(), uuid: "u-1".into() };
    let tok: TokenFn = Arc::new(|| Box::pin(async { Some("TOK".to_string()) }));
    let id = "srv1";
    let dir = paths::instance_dir(id);
    std::fs::create_dir_all(dir.join("mods")).unwrap();
    std::fs::write(dir.join("mods/player-own.jar"), b"PK player").unwrap();
    std::fs::write(dir.join("mods/0123456789abcdef0123456789ab.jar"), b"PK leftover").unwrap();
    let base = std::env::var("NEXIA_API_TEST").unwrap();
    let man: serde_json::Value = reqwest::get(format!("{base}/api/instances/{id}/manifest")).await.unwrap().json().await.unwrap_or_default();
    let _ = man;
    // รายการไฟล์ "เก่า" (b.jar sha เดิม) → รอบแรก b.jar ต้องพัง (SHA1 ไม่ตรง) แล้วรอบ 2 ใช้รายการใหม่จากเซิร์ฟ
    let old: Vec<RemoteFile> = serde_json::from_str(&std::env::var("OLD_FILES").unwrap()).unwrap();
    let n = sync_files(&ctx, &acc, tok.clone(), id, &old, SyncOpts { skip: Default::default(), game_running: false, version: Some(3) }).await.expect("sync 1");
    println!("RESULT1 downloaded={n}");
    assert!(dir.join("mods/player-own.jar").exists(), "player mod deleted!");
    assert!(!dir.join("mods/0123456789abcdef0123456789ab.jar").exists(), "leftover not cleaned");
    assert!(!dir.join("mods/a.jar").exists() && !dir.join("mods/b.jar").exists(), "plain jar on disk!");
    assert_eq!(std::fs::read(dir.join("config/x.toml")).unwrap(), b"key=1\n");
    assert!(vault::vault_file(id, "mods/a.jar").exists() && vault::vault_file(id, "mods/b.jar").exists());
    let st = nexia_core::state::read(id);
    assert_eq!(st.version, 3);
    println!("STATE files={:?}", st.files.keys().collect::<Vec<_>>());
    // รอบสอง: ใช้รายการใหม่ ต้องไม่โหลดอะไร
    let fresh: Vec<RemoteFile> = serde_json::from_str(&std::env::var("NEW_FILES").unwrap()).unwrap();
    let n2 = sync_files(&ctx, &acc, tok.clone(), id, &fresh, SyncOpts { skip: Default::default(), game_running: false, version: Some(3) }).await.expect("sync 2");
    assert_eq!(n2, 0, "re-download on second run");
    // ถอดใช้เล่น → ไฟล์ตรงกับต้นฉบับ
    let gd = tempfile::tempdir().unwrap();
    let rels: Vec<String> = fresh.iter().filter(|f| f.path.starts_with("mods/")).map(|f| f.path.clone()).collect();
    let m = vault::materialize(id, gd.path(), &rels, None, |_, _| {}).unwrap();
    println!("MATERIALIZED wrote={} bad={:?}", m.wrote.len(), m.bad);
    assert_eq!(m.wrote.len(), 2);
    // แอดมินเอา a.jar ออก → ห้องนิรภัยลบ
    let less: Vec<RemoteFile> = fresh.into_iter().filter(|f| f.path != "mods/a.jar").collect();
    sync_files(&ctx, &acc, tok, id, &less, SyncOpts { skip: Default::default(), game_running: false, version: Some(4) }).await.expect("sync 3");
    assert!(!vault::vault_file(id, "mods/a.jar").exists());
    println!("ALL OK");
}

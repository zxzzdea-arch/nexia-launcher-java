//! ทดสอบติดตั้ง + เปิดเกมจริง (รันบน Windows CI): Vanilla / Fabric / Forge / NeoForge
//! ผ่าน = เกมเริ่มทำงานจนพิมพ์บรรทัด log ที่บอกว่าโหลดเกมแล้ว (เครื่อง CI ไม่มีจอ เลยไม่รอถึงหน้าเมนู)
use nexia_core::game::{self, Auth, InstanceSpec, LaunchOpts};
use nexia_core::report::{Ctx, Stdout};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncBufReadExt;

const MARKS: [&str; 6] = ["Setting user:", "Backend library: LWJGL", "ModLauncher running", "Loading Minecraft", "Loading for game Minecraft", "Starting minecraft client"];

async fn one(name: &str, mc: &str, loader: &str, lv: &str) -> Result<String, String> {
    let ctx = Ctx::new(Arc::new(Stdout));
    let inst = InstanceSpec { mc_version: mc.into(), loader: Some(loader.into()), loader_version: Some(lv.into()) };
    let gd = nexia_core::paths::custom_dir().join(format!("c_test_{name}"));
    let o = LaunchOpts {
        inst: &inst, game_dir: gd.clone(), ram_mb: 2048, java_path: None, extra_args: None, app_version: "test".into(),
        auth: Auth { name: "NexiaCI".into(), uuid: "00000000000000000000000000000000".into(), access_token: "0".into(), xuid: None, client_token: None },
    };
    let t = Instant::now();
    let p = game::prepare(&ctx, &o).await.map_err(|e| format!("prepare: {}", e.message))?;
    println!("== {name}: พร้อมเปิด ({}) ใน {:.0}s · libraries {} · java {}", p.version_id, t.elapsed().as_secs_f64(), p.libs, p.java.display());
    let mut child = game::spawn(&p).map_err(|e| e.message)?;
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    for s in [child.stdout.take().map(|x| Box::new(x) as Box<dyn tokio::io::AsyncRead + Unpin + Send>), child.stderr.take().map(|x| Box::new(x) as _)].into_iter().flatten() {
        let tx = tx.clone();
        tokio::spawn(async move { let mut l = tokio::io::BufReader::new(s).lines(); while let Ok(Some(x)) = l.next_line().await { let _ = tx.send(x); } });
    }
    drop(tx);
    let deadline = tokio::time::sleep(Duration::from_secs(240));
    tokio::pin!(deadline);
    let mut tail: Vec<String> = vec![];
    let res = loop {
        tokio::select! {
            _ = &mut deadline => break Err("timeout 240s".to_string()),
            line = rx.recv() => match line {
                Some(l) => {
                    println!("   [{name}] {}", l.chars().take(200).collect::<String>());
                    if let Some(m) = MARKS.iter().find(|m| l.contains(**m)) { break Ok(format!("เจอ \"{m}\"")); }
                    tail.push(l); if tail.len() > 30 { tail.remove(0); }
                }
                None => {
                    let st = child.wait().await.ok();
                    break Err(format!("เกมปิดก่อนถึงจุดตรวจ ({st:?}) · {:?}", game::crash_info(&gd, 0)));
                }
            }
        }
    };
    let _ = child.kill().await;
    res
}

#[tokio::main]
async fn main() {
    let cases = [
        ("vanilla", "1.20.1", "vanilla", ""),
        ("fabric", "1.20.1", "fabric", "0.16.9"),
        ("forge", "1.20.1", "forge", "47.3.0"),
        ("neoforge", "1.21.1", "neoforge", "21.1.77"),
    ];
    let only = std::env::args().nth(1);
    let mut fail = 0;
    for (name, mc, loader, lv) in cases {
        if only.as_deref().map(|o| o != name).unwrap_or(false) { continue; }
        match one(name, mc, loader, lv).await {
            Ok(m) => println!("✅ {name} {mc}: {m}"),
            Err(e) => { println!("❌ {name} {mc}: {e}"); fail += 1; }
        }
    }
    if fail > 0 { std::process::exit(1); }
}

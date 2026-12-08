//! เรียก API ของ Nexia — เลือกเซิร์ฟที่ตอบไวสุด (nexiateam.site / workers.dev) และสลับเองถ้าตัวหนึ่งล่ม
use crate::download::client;
use crate::error::net_reason;
use crate::{Error, Result};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const BASES: [&str; 2] = ["https://nexia-launcher-api.zxzzdea.workers.dev", "https://nexiateam.site"];

/// เซิร์ฟเวอร์ที่ใช้ — ตัวทดสอบ (debug build เท่านั้น) ชี้ไปเซิร์ฟจำลองได้ด้วย NEXIA_API_TEST
fn bases() -> [String; 2] {
    #[cfg(debug_assertions)]
    if let Ok(u) = std::env::var("NEXIA_API_TEST") { return [u.clone(), u]; }
    [BASES[0].to_string(), BASES[1].to_string()]
}

static BASE: Mutex<Option<(String, Instant)>> = Mutex::new(None);

async fn ping(u: &str) -> Result<String> {
    let r = client().get(format!("{u}/api/latest?ping={}", now_ms())).timeout(Duration::from_secs(8)).send().await?;
    if !r.status().is_success() { return Err(Error::msg(format!("HTTP {}", r.status()))); }
    Ok(u.to_string())
}

/// เซิร์ฟที่ใช้อยู่ (จำไว้ 10 นาที) · ทางหลักได้ก่อน ทางสำรองเริ่มช้ากว่า 0.7 วิ
pub async fn base(force: bool) -> String {
    if !force {
        if let Some((b, t)) = BASE.lock().unwrap().as_ref() { if t.elapsed() < Duration::from_secs(600) { return b.clone(); } }
    }
    let bs = bases();
    let a = ping(&bs[0]);
    let b = async { tokio::time::sleep(Duration::from_millis(700)).await; ping(&bs[1]).await };
    tokio::pin!(a, b);
    let mut fails = 0;
    let chosen = loop {
        tokio::select! {
            r = &mut a, if fails & 1 == 0 => match r { Ok(u) => break u, Err(_) => fails |= 1 },
            r = &mut b, if fails & 2 == 0 => match r { Ok(u) => break u, Err(_) => fails |= 2 },
        }
        if fails == 3 { break bs[0].clone(); }
    };
    *BASE.lock().unwrap() = Some((chosen.clone(), Instant::now()));
    chosen
}

pub fn other_base(b: &str) -> String { let bs = bases(); bs.iter().find(|x| *x != b).unwrap_or(&bs[0]).clone() }

fn now_ms() -> u128 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0) }

/// GET /api<path> พร้อม token ผู้เล่น (Minecraft access token) + ชื่อ/uuid ที่เซิร์ฟใช้เทียบกับ token
pub async fn get(name: &str, uuid: &str, token: &str, path: &str) -> Result<serde_json::Value> {
    let tries = 3;
    for i in 1..=tries {
        let b = base(i > 1).await;
        let res = client().get(format!("{b}/api{path}")).bearer_auth(token).header("X-Nexia-Name", url::form_urlencoded::byte_serialize(name.as_bytes()).collect::<String>().replace('+', "%20")).header("X-Nexia-Uuid", uuid).timeout(Duration::from_secs(20)).send().await;
        let res = match res {
            Ok(r) => r,
            Err(e) => {
                if i >= tries { return Err(Error::msg(format!("เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ ({}) — เช็กเน็ต หรือกด \"ทดสอบการเชื่อมต่อ\" ในตั้งค่า", net_reason(&e)))); }
                tokio::time::sleep(Duration::from_secs(i as u64)).await;
                continue;
            }
        };
        let status = res.status();
        let data: serde_json::Value = res.json().await.unwrap_or(serde_json::json!({}));
        if status.is_success() { return Ok(data); }
        if status.as_u16() >= 500 && i < tries { tokio::time::sleep(Duration::from_secs(i as u64)).await; continue; }
        return Err(Error::msg(data["error"].as_str().map(String::from).unwrap_or_else(|| format!("HTTP {status}"))));
    }
    unreachable!()
}

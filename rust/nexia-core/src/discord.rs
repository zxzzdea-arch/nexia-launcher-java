//! Discord Rich Presence — คุยกับแอป Discord ผ่าน IPC (named pipe) โดยตรง ไม่ใช้ library ภายนอก
//! Discord ไม่ได้เปิด → ลองต่อใหม่ทุก 30 วิ · ส่งสถานะห่างกันอย่างน้อย 4.5 วิ (Discord จำกัด ~5 ครั้ง/20 วิ)
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::watch;

const MIN_GAP: Duration = Duration::from_millis(4500);

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Activity {
    pub details: String,
    pub state: String,
    /// วินาที (unix)
    pub start: Option<u64>,
    pub large_image: Option<String>,
    pub large_text: Option<String>,
    pub small_image: Option<String>,
    pub small_text: Option<String>,
}

impl Activity {
    pub fn to_json(&self) -> Value {
        let mut assets = serde_json::Map::new();
        for (k, v) in [("large_image", &self.large_image), ("large_text", &self.large_text), ("small_image", &self.small_image), ("small_text", &self.small_text)] {
            if let Some(v) = v.as_ref().filter(|s| !s.is_empty()) { assets.insert(k.into(), json!(cut(v, 128))); }
        }
        let mut a = json!({ "details": cut(&self.details, 128), "state": cut(&self.state, 128), "instance": false });
        if let Some(s) = self.start { a["timestamps"] = json!({ "start": s }); }
        if !assets.is_empty() { a["assets"] = Value::Object(assets); }
        a
    }
}
/// Discord ยอมรับ 2–128 ตัวอักษร
fn cut(s: &str, n: usize) -> String { let mut t: String = s.chars().take(n).collect(); while t.chars().count() < 2 { t.push(' '); } t }

/// frame: op (u32 LE) + ความยาว (u32 LE) + JSON
pub fn encode(op: u32, v: &Value) -> Vec<u8> {
    let body = serde_json::to_vec(v).unwrap();
    let mut out = Vec::with_capacity(8 + body.len());
    out.extend_from_slice(&op.to_le_bytes());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);
    out
}
async fn read_frame<R: AsyncRead + Unpin>(r: &mut R) -> std::io::Result<(u32, Value)> {
    let mut h = [0u8; 8];
    r.read_exact(&mut h).await?;
    let op = u32::from_le_bytes(h[..4].try_into().unwrap());
    let len = u32::from_le_bytes(h[4..].try_into().unwrap()) as usize;
    if len > 1 << 20 { return Err(std::io::Error::other("frame ใหญ่ผิดปกติ")); }
    let mut b = vec![0; len];
    r.read_exact(&mut b).await?;
    Ok((op, serde_json::from_slice(&b).unwrap_or(Value::Null)))
}

trait Pipe: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Pipe for T {}

async fn connect() -> Option<Box<dyn Pipe>> {
    for i in 0..10 {
        #[cfg(windows)]
        if let Ok(p) = tokio::net::windows::named_pipe::ClientOptions::new().open(format!(r"\\.\pipe\discord-ipc-{i}")) { return Some(Box::new(p)); }
        #[cfg(unix)]
        for base in ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"].iter().filter_map(|k| std::env::var(k).ok()).chain(std::iter::once("/tmp".to_string())) {
            // ปกติ / Flatpak / Snap
            for sub in ["", "app/com.discordapp.Discord/", "snap.discord/"] {
                if let Ok(s) = tokio::net::UnixStream::connect(format!("{base}/{sub}discord-ipc-{i}")).await { return Some(Box::new(s)); }
            }
        }
    }
    None
}

/// ตัวจัดการสถานะ — set() เมื่อไหร่ก็ได้ งานเบื้องหลังส่งให้เองเมื่อ Discord พร้อม
pub struct Presence { tx: watch::Sender<(bool, Option<Activity>)>, pub configured: bool }

impl Presence {
    pub fn start(client_id: &str, log: impl Fn(&str) + Send + Sync + 'static) -> Self {
        let configured = (15..=25).contains(&client_id.len()) && client_id.bytes().all(|c| c.is_ascii_digit());
        let (tx, rx) = watch::channel((true, None));
        if configured { tokio::spawn(run(client_id.to_string(), rx, log)); }
        Self { tx, configured }
    }
    pub fn set(&self, a: Activity) { self.tx.send_modify(|s| s.1 = Some(a)); }
    pub fn set_enabled(&self, on: bool) { self.tx.send_modify(|s| s.0 = on); }
}

async fn run(id: String, mut rx: watch::Receiver<(bool, Option<Activity>)>, log: impl Fn(&str) + Send + Sync) {
    let pid = std::process::id();
    let mut nonce = 0u64;
    loop {
        while !rx.borrow().0 { if rx.changed().await.is_err() { return; } }
        let Some(mut p) = connect().await else { if wait(&mut rx, Duration::from_secs(30)).await { return; } continue };
        let ok = async {
            p.write_all(&encode(0, &json!({ "v": 1, "client_id": id }))).await.ok()?;
            let (_, ready) = tokio::time::timeout(Duration::from_secs(10), read_frame(&mut p)).await.ok()?.ok()?;
            (ready["evt"] == "READY").then_some(())
        }.await;
        if ok.is_none() { if wait(&mut rx, Duration::from_secs(30)).await { return; } continue; }
        log("เชื่อม Discord แล้ว — แสดงสถานะบนโปรไฟล์");
        let mut sent: Option<(bool, Option<Activity>)> = None;
        let mut last = tokio::time::Instant::now() - MIN_GAP;
        let alive = loop {
            let cur = rx.borrow_and_update().clone();
            if sent.as_ref() != Some(&cur) {
                tokio::time::sleep_until(last + MIN_GAP).await;
                let cur = rx.borrow_and_update().clone();
                nonce += 1;
                let activity = if cur.0 { cur.1.as_ref().map(|a| a.to_json()).unwrap_or(Value::Null) } else { Value::Null };
                let f = encode(1, &json!({ "cmd": "SET_ACTIVITY", "args": { "pid": pid, "activity": activity }, "nonce": nonce.to_string() }));
                if p.write_all(&f).await.is_err() { break true; }
                match tokio::time::timeout(Duration::from_secs(10), read_frame(&mut p)).await {
                    Ok(Ok((_, r))) if r["evt"] == "ERROR" => log(&format!("ตั้งสถานะ Discord ไม่สำเร็จ: {}", r["data"]["message"].as_str().unwrap_or("?"))),
                    Ok(Ok(_)) => {}
                    _ => break true,
                }
                last = tokio::time::Instant::now();
                sent = Some(cur.clone());
                if !cur.0 { break false; } // ปิดแล้ว: ล้างสถานะแล้วตัดการเชื่อมต่อ
            }
            if rx.changed().await.is_err() { return; }
        };
        drop(p);
        if alive && wait(&mut rx, Duration::from_secs(30)).await { return; }
    }
}
/// รอ (คืน true ถ้าแอปปิด)
async fn wait(rx: &mut watch::Receiver<(bool, Option<Activity>)>, d: Duration) -> bool {
    let end = tokio::time::Instant::now() + d;
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(end) => return false,
            r = rx.changed() => if r.is_err() { return true; },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn frame() {
        let f = encode(1, &json!({"a":1}));
        assert_eq!(&f[..4], &1u32.to_le_bytes());
        assert_eq!(u32::from_le_bytes(f[4..8].try_into().unwrap()) as usize, f.len() - 8);
        let a = Activity { details: "x".into(), state: "กำลังเล่น".into(), start: Some(5), large_image: Some("https://a/b.png".into()), ..Default::default() };
        let j = a.to_json();
        assert_eq!(j["details"], "x ");
        assert_eq!(j["timestamps"]["start"], 5);
        assert!(j["assets"]["small_image"].is_null());
    }
}

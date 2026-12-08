//! เข้าสู่ระบบ Microsoft → Xbox → Minecraft (แบบเดียวกับ msmc ในตัว Electron)
//! เก็บเฉพาะ refresh token แบบเข้ารหัส (กุญแจของ launcher ที่ล็อกด้วย Windows DPAPI) — ไม่เคยเห็นหรือเก็บรหัสผ่าน
//! ผู้เล่นที่ล็อกอินไว้ในตัว Electron ย้ายมาได้เลย ไม่ต้องล็อกอินใหม่
use crate::download::client;
use crate::{crypto, keys, paths, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const CLIENT_ID: &str = "00000000402b5328";
pub const REDIRECT: &str = "https://login.live.com/oauth20_desktop.srf";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Account { pub name: String, pub uuid: String }

#[derive(Debug, Clone)]
pub struct Session { pub name: String, pub uuid: String, pub access_token: String, pub xuid: Option<String>, exp: u64 }

static CACHE: Mutex<Option<Session>> = Mutex::new(None);

fn dir() -> std::path::PathBuf { paths::nexia_root().join(".sys") }
fn acc_file() -> std::path::PathBuf { dir().join("account.json") }
fn tok_file() -> std::path::PathBuf { dir().join("ms-auth.bin") }
fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }

/// ลิงก์หน้าเข้าสู่ระบบ (เปิดในหน้าต่างของแอป แล้วรอจนไปที่ REDIRECT?code=...)
pub fn authorize_url() -> String {
    format!("https://login.live.com/oauth20_authorize.srf?client_id={CLIENT_ID}&response_type=code&redirect_uri={}&scope=XboxLive.signin%20offline_access&prompt=select_account", enc(REDIRECT))
}
/// ดึง code จาก URL ที่หน้าต่างล็อกอินเด้งไป · Err ถ้าผู้ใช้กดยกเลิก
pub fn code_from_redirect(url: &str) -> Option<std::result::Result<String, String>> {
    if !url.starts_with(REDIRECT) { return None; }
    let q = url::Url::parse(url).ok()?;
    let get = |k: &str| q.query_pairs().find(|(a, _)| a == k).map(|(_, v)| v.to_string());
    Some(match get("code") { Some(c) => Ok(c), None => Err(get("error_description").or_else(|| get("error")).unwrap_or_else(|| "ปิดหน้าต่างเข้าสู่ระบบก่อนเสร็จ".into())) })
}
fn enc(s: &str) -> String { url::form_urlencoded::byte_serialize(s.as_bytes()).collect() }

// ---------------- เก็บ token ----------------
pub fn read_account() -> Option<Account> {
    let read = |p: std::path::PathBuf| std::fs::read(p).ok().and_then(|b| serde_json::from_slice::<Account>(&b).ok()).filter(|a| !a.name.is_empty() && !a.uuid.is_empty());
    read(acc_file()).or_else(|| { let a = read(paths::electron_user_data().join("account.json"))?; let _ = write_account(&a); Some(a) })
}
fn write_account(a: &Account) -> Result<()> {
    std::fs::create_dir_all(dir())?;
    let f = acc_file();
    std::fs::write(f.with_extension("tmp"), serde_json::to_vec(a)?)?;
    std::fs::rename(f.with_extension("tmp"), &f)?;
    Ok(())
}
fn save_token(t: &str) -> Result<()> {
    let _ = keys::key();
    std::fs::create_dir_all(dir())?;
    let f = tok_file();
    std::fs::write(f.with_extension("tmp"), crypto::gcm_seal(b"NXA1", t.as_bytes().to_vec()))?;
    std::fs::rename(f.with_extension("tmp"), &f)?;
    Ok(())
}
fn load_token() -> Option<String> {
    if let Ok(b) = std::fs::read(tok_file()) { if let Ok(p) = crypto::gcm_open(b"NXA1", &b) { return String::from_utf8(p).ok(); } }
    // token จาก Electron (safeStorage) → ย้ายมาเก็บแบบใหม่
    let b = std::fs::read(paths::electron_user_data().join("ms-auth.bin")).ok()?;
    let t = String::from_utf8(keys::electron_safe_storage_decrypt(&b).ok()?).ok()?;
    let _ = save_token(&t);
    Some(t)
}
pub fn logout() {
    *CACHE.lock().unwrap() = None;
    for f in [tok_file(), acc_file(), paths::electron_user_data().join("ms-auth.bin"), paths::electron_user_data().join("account.json")] { let _ = std::fs::remove_file(f); }
}

// ---------------- ขั้นตอนยืนยันตัว ----------------
fn thai(m: &str) -> String {
    let l = m.to_lowercase();
    if l.contains("2148916238") || l.contains("2148916236") || l.contains("2148916237") { return "บัญชีนี้เป็นบัญชีเด็ก ต้องให้ผู้ปกครองเพิ่มเข้า Family ก่อน".into(); }
    if l.contains("2148916233") { return "บัญชีนี้ยังไม่มีโปรไฟล์ Xbox — เข้า xbox.com สร้างโปรไฟล์ก่อน".into(); }
    if l.contains("2148916235") { return "Xbox Live ไม่เปิดให้บริการในประเทศของบัญชีนี้".into(); }
    if l.contains("error sending request") || l.contains("dns") || l.contains("connect") || l.contains("timed out") { return "เชื่อมต่อ Microsoft ไม่ได้ เช็กอินเทอร์เน็ต".into(); }
    if m.is_empty() { "เข้าสู่ระบบไม่สำเร็จ".into() } else { m.into() }
}

async fn post_json(url: &str, body: Value, bearer: Option<&str>) -> Result<Value> {
    let mut r = client().post(url).timeout(Duration::from_secs(20)).header("Accept", "application/json").json(&body);
    if let Some(b) = bearer { r = r.bearer_auth(b); }
    let res = r.send().await.map_err(|e| Error::msg(thai(&e.to_string())))?;
    let st = res.status();
    let j: Value = res.json().await.unwrap_or(json!({}));
    if !st.is_success() { return Err(Error::msg(thai(&format!("{} {}", j["XErr"].as_u64().map(|x| x.to_string()).unwrap_or_default(), j["errorMessage"].as_str().or(j["error"].as_str()).unwrap_or(&format!("HTTP {st}")))))); }
    Ok(j)
}

/// ขั้นแรก: code หรือ refresh token → MS token
async fn ms_token(form: &[(&str, &str)]) -> Result<Value> {
    let res = client().post("https://login.live.com/oauth20_token.srf").timeout(Duration::from_secs(20)).form(form).send().await.map_err(|e| Error::msg(thai(&e.to_string())))?;
    let st = res.status();
    let j: Value = res.json().await.unwrap_or(json!({}));
    if !st.is_success() || j["access_token"].is_null() { return Err(Error::msg(j["error_description"].as_str().unwrap_or("เข้าสู่ระบบ Microsoft ไม่สำเร็จ").to_string())); }
    Ok(j)
}

async fn finish(ms: &Value) -> Result<Session> {
    let at = ms["access_token"].as_str().unwrap_or_default();
    let xbl = post_json("https://user.auth.xboxlive.com/user/authenticate", json!({ "Properties": { "AuthMethod": "RPS", "SiteName": "user.auth.xboxlive.com", "RpsTicket": format!("d={at}") }, "RelyingParty": "http://auth.xboxlive.com", "TokenType": "JWT" }), None).await?;
    let xsts = post_json("https://xsts.auth.xboxlive.com/xsts/authorize", json!({ "Properties": { "SandboxId": "RETAIL", "UserTokens": [xbl["Token"]] }, "RelyingParty": "rp://api.minecraftservices.com/", "TokenType": "JWT" }), None).await?;
    let uhs = xsts["DisplayClaims"]["xui"][0]["uhs"].as_str().ok_or_else(|| Error::msg("Xbox ตอบกลับไม่ถูกต้อง"))?;
    let mc = post_json("https://api.minecraftservices.com/authentication/login_with_xbox", json!({ "identityToken": format!("XBL3.0 x={uhs};{}", xsts["Token"].as_str().unwrap_or_default()) }), None).await?;
    let token = mc["access_token"].as_str().ok_or_else(|| Error::msg("Minecraft ตอบกลับไม่ถูกต้อง"))?.to_string();
    let res = client().get("https://api.minecraftservices.com/minecraft/profile").bearer_auth(&token).timeout(Duration::from_secs(20)).send().await.map_err(|e| Error::msg(thai(&e.to_string())))?;
    let prof: Value = res.json().await.unwrap_or(json!({}));
    let (Some(id), Some(name)) = (prof["id"].as_str(), prof["name"].as_str()) else {
        return Err(Error::msg("บัญชีนี้ยังไม่มี Minecraft: Java Edition (หรือยังไม่ได้ตั้งชื่อในเกม)"));
    };
    let s = Session { name: name.into(), uuid: id.replace('-', "").to_lowercase(), access_token: token, xuid: jwt_xuid(mc["access_token"].as_str().unwrap_or_default()), exp: now() + 20 * 3600 };
    write_account(&Account { name: s.name.clone(), uuid: s.uuid.clone() })?;
    if let Some(r) = ms["refresh_token"].as_str() { save_token(r)?; }
    *CACHE.lock().unwrap() = Some(s.clone());
    Ok(s)
}

fn jwt_xuid(t: &str) -> Option<String> {
    use base64::Engine;
    let p = t.split('.').nth(1)?;
    let b = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(p.trim_end_matches('=')).ok()?;
    let j: Value = serde_json::from_slice(&b).ok()?;
    j["xuid"].as_str().map(String::from)
}

/// หลังผู้เล่นล็อกอินในหน้าต่างเสร็จ
pub async fn login_with_code(code: &str) -> Result<Account> {
    let ms = ms_token(&[("client_id", CLIENT_ID), ("code", code), ("grant_type", "authorization_code"), ("redirect_uri", REDIRECT)]).await?;
    let s = finish(&ms).await?;
    Ok(Account { name: s.name, uuid: s.uuid })
}

/// token สดสำหรับเปิดเกม — ไม่ต้องล็อกอินซ้ำ · Err("LOGIN_REQUIRED") ถ้าต้องล็อกอินใหม่
pub async fn session() -> Result<Session> {
    if let Some(s) = CACHE.lock().unwrap().clone().filter(|s| s.exp > now()) { return Ok(s); }
    let t = load_token().ok_or_else(|| Error::msg("LOGIN_REQUIRED"))?;
    let ms = match ms_token(&[("client_id", CLIENT_ID), ("refresh_token", &t), ("grant_type", "refresh_token")]).await {
        Ok(m) => m,
        Err(e) if e.message.contains("อินเทอร์เน็ต") => return Err(e),
        Err(_) => return Err(Error::msg("LOGIN_REQUIRED")),
    };
    finish(&ms).await.map_err(|e| if e.message.contains("อินเทอร์เน็ต") { e } else { Error::msg("LOGIN_REQUIRED") })
}

/// Minecraft access token สำหรับยืนยันตัวกับเซิร์ฟ Nexia
pub async fn token() -> Option<String> { session().await.ok().map(|s| s.access_token) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn redirect_parse() {
        assert_eq!(code_from_redirect("https://example.com/x"), None);
        assert_eq!(code_from_redirect("https://login.live.com/oauth20_desktop.srf?code=M.C1_abc&lc=1054"), Some(Ok("M.C1_abc".into())));
        assert!(matches!(code_from_redirect("https://login.live.com/oauth20_desktop.srf?error=access_denied"), Some(Err(_))));
        assert!(authorize_url().contains("redirect_uri=https%3A%2F%2Flogin.live.com%2Foauth20_desktop.srf"));
    }
    #[test]
    fn xuid_from_jwt() {
        use base64::Engine;
        let p = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"xuid":"2535412345","pfd":[]}"#);
        assert_eq!(jwt_xuid(&format!("h.{p}.s")).as_deref(), Some("2535412345"));
    }
}

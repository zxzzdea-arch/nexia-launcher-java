//! ตั้งค่าของผู้เล่น — อ่านไฟล์ settings.json เดิมของตัว Electron ได้เลย (ค่าเดิมไม่หาย)
use crate::fetch::{read_json, write_json};
use crate::{paths, Result};
use serde_json::{json, Map, Value};
use std::path::PathBuf;

pub fn defaults() -> Value {
    json!({ "defaultRam": 0, "ramOverrides": {}, "javaPath": "", "minimizeOnPlay": true, "background": true, "javaArgs": "", "discordRpc": true,
            "disabledMods": {}, "javaOverrides": {}, "lang": "th", "accent": "#ffffff", "tone": "dark",
            "layout": "rail", "motion": "auto" })
}

fn file() -> PathBuf { paths::nexia_root().join(".sys").join("settings.json") }
fn old_file() -> PathBuf { paths::electron_user_data().join("settings.json") }

/// ตรวจชนิดค่าให้ตรงกับค่าเริ่มต้น (กันไฟล์เสีย/ค่าแปลก ๆ ทำแอปพัง)
fn clean(k: &str, v: &Value) -> Option<Value> {
    let d = defaults();
    let want = d.get(k)?;
    let ok = match want { Value::Bool(_) => v.is_boolean(), Value::Number(_) => v.as_f64().map(|x| x.is_finite() && x >= 0.0).unwrap_or(false), Value::String(_) => v.as_str().map(|s| s.len() <= 4096).unwrap_or(false), Value::Object(_) => v.is_object(), _ => false };
    if !ok { return None; }
    Some(match k {
        "defaultRam" => json!(v.as_f64().unwrap().round().min(65536.0) as u64),
        "accent" => { let s = v.as_str().unwrap(); if s.len() == 7 && s.starts_with('#') && s[1..].bytes().all(|c| c.is_ascii_hexdigit()) { v.clone() } else { return None } }
        // ต้องตรงกับปุ่มในหน้าตั้งค่า (เดิมรับแค่ dark/light → โทนอื่นถูกรีเซ็ต)
        "tone" => { if ["dark", "black", "slate", "warm", "light"].contains(&v.as_str().unwrap()) { v.clone() } else { return None } }
        "layout" => { if ["rail", "dock", "top"].contains(&v.as_str().unwrap()) { v.clone() } else { return None } }
        "motion" => { if ["auto", "full", "calm", "off"].contains(&v.as_str().unwrap()) { v.clone() } else { return None } }
        "lang" => { if ["th", "en"].contains(&v.as_str().unwrap()) { v.clone() } else { return None } }
        _ => v.clone(),
    })
}

pub fn get() -> Value {
    let raw = read_json(&file()).or_else(|| { let v = read_json(&old_file())?; let _ = write_json(&file(), &v); Some(v) }).unwrap_or(json!({}));
    let mut out = defaults();
    if let Some(o) = raw.as_object() { for (k, v) in o { if let Some(c) = clean(k, v) { out[k] = c; } } }
    out
}

/// แก้เฉพาะคีย์ที่รู้จัก · คืนค่าใหม่ทั้งหมด
pub fn set(patch: &Map<String, Value>) -> Result<Value> {
    let mut s = get();
    for (k, v) in patch { if let Some(c) = clean(k, v) { s[k] = c; } }
    write_json(&file(), &s)?;
    Ok(s)
}

/// RAM ที่จะใช้กับ instance นี้ (MB) · Custom: ค่าของ instance มาก่อนค่ากลาง · เซิร์ฟ: ค่ากลางมาก่อนค่าที่แอดมินตั้ง
pub fn ram_for(s: &Value, inst_id: &str, inst_ram: u32) -> u32 {
    let ov = s["ramOverrides"][inst_id].as_u64().filter(|x| *x > 0);
    let def = s["defaultRam"].as_u64().filter(|x| *x > 0);
    let inst = Some(inst_ram as u64).filter(|x| *x > 0);
    let v = if crate::custom::is_custom(inst_id) { ov.or(inst).or(def) } else { ov.or(def).or(inst) }.unwrap_or(4096);
    (v as u32).clamp(1024, 65536)
}
/// Java ที่เลือกไว้: ของ instance นี้ก่อน แล้วค่อยค่ากลาง
pub fn java_for(s: &Value, inst_id: &str) -> Option<String> {
    s["javaOverrides"][inst_id].as_str().or(s["javaPath"].as_str()).filter(|p| !p.is_empty()).map(String::from)
}
pub fn disabled_mods(s: &Value, inst_id: &str) -> std::collections::HashSet<String> {
    s["disabledMods"][inst_id].as_array().into_iter().flatten().filter_map(|x| x.as_str().map(String::from)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cleaning() {
        assert_eq!(clean("accent", &json!("#ff00aa")), Some(json!("#ff00aa")));
        assert_eq!(clean("accent", &json!("red;x")), None);
        assert_eq!(clean("discordRpc", &json!("yes")), None);
        assert_eq!(clean("defaultRam", &json!(999999)), Some(json!(65536)));
        assert_eq!(clean("unknown", &json!(1)), None);
        for t in ["dark", "black", "slate", "warm"] { assert_eq!(clean("tone", &json!(t)), Some(json!(t)), "tone {t}"); }
        assert_eq!(clean("tone", &json!("neon")), None);
        assert_eq!(clean("layout", &json!("dock")), Some(json!("dock")));
        assert_eq!(clean("layout", &json!("x")), None);
        assert_eq!(clean("motion", &json!("calm")), Some(json!("calm")));
        let s = json!({ "defaultRam": 0, "ramOverrides": { "a": 8192 }, "javaOverrides": { "a": "C:/j/javaw.exe" }, "javaPath": "" });
        assert_eq!(ram_for(&s, "a", 4096), 8192);
        assert_eq!(ram_for(&s, "b", 4096), 4096);
        assert_eq!(java_for(&s, "a").as_deref(), Some("C:/j/javaw.exe"));
        assert_eq!(java_for(&s, "b"), None);
    }
}

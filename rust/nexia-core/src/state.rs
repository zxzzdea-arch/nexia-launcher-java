//! สถานะของ instance เซิร์ฟเวอร์ (เวอร์ชันที่ลงแล้ว, ไฟล์ที่มี, เล่นล่าสุด) — เข้ารหัส ".nexia-state"
//! ย้ายจากไฟล์เก่า .nexia-state.json (ข้อความธรรมดา) ให้อัตโนมัติ
use crate::{crypto, paths, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const STATE: &str = ".nexia-state";
const OLD_STATE: &str = ".nexia-state.json";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FileEntry {
    #[serde(default)]
    pub v: u32,
    pub sha1: String,
    pub size: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// ฟิลด์อื่นที่ตัวเดิมเก็บไว้ — เก็บไว้ครบไม่ทิ้ง
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct State {
    #[serde(default)]
    pub version: i64,
    #[serde(default)]
    pub files: BTreeMap<String, FileEntry>,
    #[serde(default, rename = "lastPlayed", skip_serializing_if = "Option::is_none")]
    pub last_played: Option<u64>,
    #[serde(flatten)]
    pub extra: BTreeMap<String, serde_json::Value>,
}

pub fn read(id: &str) -> State {
    let dir = paths::instance_dir(id);
    if let Ok(b) = std::fs::read(dir.join(STATE)) {
        if let Ok(s) = crypto::open_json(&b) { return s; }
    }
    if let Ok(t) = std::fs::read_to_string(dir.join(OLD_STATE)) {
        if let Ok(s) = serde_json::from_str::<State>(&t) {
            if write(id, &s).is_ok() { let _ = std::fs::remove_file(dir.join(OLD_STATE)); }
            return s;
        }
    }
    State::default()
}

pub fn write(id: &str, st: &State) -> Result<()> {
    let dir = paths::instance_dir(id);
    std::fs::create_dir_all(&dir)?;
    let f = dir.join(STATE);
    let tmp = dir.join(".nexia-state.tmp");
    std::fs::write(&tmp, crypto::seal_json(st)?)?;
    std::fs::rename(&tmp, &f)?;
    let _ = std::fs::remove_file(dir.join(OLD_STATE));
    Ok(())
}

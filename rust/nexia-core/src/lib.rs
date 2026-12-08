//! แกนของ Nexia Launcher (Rust) — ส่วนที่ต้องปลอดภัย: กุญแจ, ห้องนิรภัยมอด, การโหลดไฟล์, API
//! คอมไพล์เป็นโค้ดเครื่อง ไม่มีซอสโค้ดให้แกะเหมือน app.asar ของ Electron

pub mod api;
pub mod crypto;
pub mod download;
pub mod error;
pub mod fetch;
pub mod game;
pub mod java;
pub mod keys;
pub mod paths;
pub mod report;
pub mod state;
pub mod sync;
pub mod vault;
pub mod zipmark;

pub use error::{Error, Result};

//! ส่งความคืบหน้า/บันทึกไปหน้าจอ + ปุ่มยกเลิก
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Debug, Clone, serde::Serialize)]
pub struct Progress {
    pub stage: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level { Info, Ok, Warn, Error }

pub trait Reporter: Send + Sync {
    fn progress(&self, p: Progress);
    fn log(&self, line: &str, level: Level);
}

/// ตัวรวม: reporter + ปุ่มยกเลิก ส่งต่อให้ทุกขั้นตอน
#[derive(Clone)]
pub struct Ctx {
    pub rep: Arc<dyn Reporter>,
    pub cancel: Arc<AtomicBool>,
}

impl Ctx {
    pub fn new(rep: Arc<dyn Reporter>) -> Self { Self { rep, cancel: Arc::new(AtomicBool::new(false)) } }
    pub fn progress(&self, stage: &str, text: impl Into<String>, percent: Option<f64>) {
        self.rep.progress(Progress { stage: stage.into(), text: text.into(), percent });
    }
    pub fn log(&self, line: impl AsRef<str>) { self.rep.log(line.as_ref(), Level::Info); }
    pub fn ok(&self, line: impl AsRef<str>) { self.rep.log(line.as_ref(), Level::Ok); }
    pub fn warn(&self, line: impl AsRef<str>) { self.rep.log(line.as_ref(), Level::Warn); }
    pub fn error(&self, line: impl AsRef<str>) { self.rep.log(line.as_ref(), Level::Error); }
    pub fn cancelled(&self) -> bool { self.cancel.load(Ordering::Relaxed) }
    pub fn check(&self) -> crate::Result<()> { if self.cancelled() { Err(crate::Error::cancelled()) } else { Ok(()) } }
}

/// reporter เงียบ (ใช้ทดสอบ)
pub struct Silent;
impl Reporter for Silent {
    fn progress(&self, _: Progress) {}
    fn log(&self, _: &str, _: Level) {}
}

/// พิมพ์ออกจอ (ใช้ทดสอบ / CI)
pub struct Stdout;
impl Reporter for Stdout {
    fn progress(&self, _: Progress) {}
    fn log(&self, line: &str, level: Level) { println!("[{level:?}] {line}"); }
}

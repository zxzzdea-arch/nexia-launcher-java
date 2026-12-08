use std::fmt;

/// error ของ launcher — ข้อความภาษาไทยพร้อมแสดงผู้เล่น
/// `fatal` = ลองใหม่ไปก็ไม่หาย (ไม่มีสิทธิ์ / ไม่มีไฟล์ / ไฟล์ถูกสลับ) · `av` = เกี่ยวกับโปรแกรมกันไวรัส
#[derive(Debug, Clone)]
pub struct Error {
    pub message: String,
    pub fatal: bool,
    pub cancelled: bool,
}

impl Error {
    pub fn msg(m: impl Into<String>) -> Self { Self { message: m.into(), fatal: false, cancelled: false } }
    pub fn fatal(m: impl Into<String>) -> Self { Self { message: m.into(), fatal: true, cancelled: false } }
    pub fn cancelled() -> Self { Self { message: "CANCELLED".into(), fatal: true, cancelled: true } }
    /// ข้อความนี้เกี่ยวกับโปรแกรมกันไวรัส (ให้หน้าจอเด้งวิธีแก้)
    pub fn is_av(&self) -> bool { self.message.contains("[AV]") }
    pub fn prefixed_if(self, p: &str) -> Self { if self.cancelled || self.message.contains(p) { self } else { self.prefixed(p) } }
    pub fn prefixed(self, p: &str) -> Self { Self { message: format!("{p}: {}", self.message), ..self } }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str(&self.message) }
}
impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        use std::io::ErrorKind::*;
        let av = matches!(e.kind(), PermissionDenied) || e.raw_os_error() == Some(32) /* ERROR_SHARING_VIOLATION */ || e.raw_os_error() == Some(225) /* virus */;
        Self::msg(if av { format!("{e} [AV]") } else { e.to_string() })
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self { Self::msg(format!("ข้อมูลเสีย: {e}")) }
}
impl From<reqwest::Error> for Error {
    fn from(e: reqwest::Error) -> Self { Self::msg(net_reason(&e)) }
}

/// แปลง error เน็ตเป็นข้อความที่ผู้เล่นเข้าใจ
pub fn net_reason(e: &reqwest::Error) -> String {
    let s = format!("{e:?}").to_lowercase();
    if e.is_timeout() || s.contains("timed out") || s.contains("stall") { return "หมดเวลา/เน็ตค้าง".into(); }
    if s.contains("dns") || s.contains("failed to lookup") || s.contains("no such host") { return "ไม่มีอินเทอร์เน็ต".into(); }
    if e.is_connect() || s.contains("reset") || s.contains("broken pipe") || s.contains("closed") { return "การเชื่อมต่อหลุด".into(); }
    e.to_string()
}

pub type Result<T> = std::result::Result<T, Error>;

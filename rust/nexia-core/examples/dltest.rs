//! ทดสอบตัวโหลดไฟล์กับเซิร์ฟจำลอง (ปกติ / หลุดกลางทาง / Web Shield / ห้องนิรภัย / 404)
use nexia_core::download::{download, Cipher, Opts};
use nexia_core::{crypto, vault};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

fn serve(jar: Arc<Vec<u8>>, mode: Arc<AtomicUsize>) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let cut_once = Arc::new(AtomicUsize::new(0));
    std::thread::spawn(move || for s in l.incoming() {
        let (jar, mode, cut_once) = (jar.clone(), mode.clone(), cut_once.clone());
        std::thread::spawn(move || {
            let mut s = s.unwrap();
            let mut buf = [0u8; 4096]; let n = s.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let m = mode.load(Ordering::SeqCst);
            if m == 4 { let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); return; }
            let body: Vec<u8> = if m == 2 { let mut h = b"<html>blocked by web shield</html>".to_vec(); h.resize(jar.len(), b' '); h } else { jar.to_vec() };
            let start = req.lines().find_map(|l| l.to_lowercase().strip_prefix("range: bytes=").map(|r| r.trim_end_matches('-').trim_end_matches(|c: char| !c.is_ascii_digit()).split('-').next().unwrap().parse::<usize>().unwrap_or(0)));
            if let Some(o) = start {
                let _ = write!(s, "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {}-{}/{}\r\nConnection: close\r\n\r\n", body.len() - o, o, body.len() - 1, body.len());
                let _ = s.write_all(&body[o..]); return;
            }
            let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            if m == 1 && cut_once.fetch_add(1, Ordering::SeqCst) == 0 { let _ = s.write_all(&body[..body.len() / 3]); let _ = s.flush(); return; }
            let _ = s.write_all(&body);
        });
    });
    port
}

#[tokio::main]
async fn main() {
    let dir = std::env::args().nth(1).unwrap();
    let mut jar = b"PK\x03\x04".to_vec(); jar.extend((0..400_000).map(|i| (i * 7 % 251) as u8));
    let sha = crypto::sha1_hex(&jar);
    let jar = Arc::new(jar); let mode = Arc::new(AtomicUsize::new(0));
    let url = format!("http://127.0.0.1:{}/f", serve(jar.clone(), mode.clone()));
    let left = |d: &str| std::fs::read_dir(d).unwrap().flatten().filter(|e| { let n = e.file_name().to_string_lossy().to_string(); n.ends_with(".part") || n.ends_with(".nx") }).count();
    let opts = || Opts { size: Some(jar.len() as u64), sha1: Some(sha.clone()), retries: 3, ..Default::default() };
    for (m, name, file) in [(0, "โหลดปกติ", "a.jar"), (1, "เน็ตหลุดกลางทาง แล้วโหลดต่อ", "b.jar"), (2, "โดน Web Shield สลับเป็นหน้าเว็บ", "c.jar"), (4, "ไฟล์ไม่มีบนเซิร์ฟ (404)", "d.jar")] {
        mode.store(m, Ordering::SeqCst);
        let dest = Path::new(&dir).join(file);
        let r = download(&url, &dest, opts()).await;
        match r {
            Ok(()) => println!("{name} → OK, hash ถูก: {}, ไฟล์ค้าง: {}", crypto::sha1_hex(&std::fs::read(&dest).unwrap()) == sha, left(&dir)),
            Err(e) => println!("{name} → ERROR: {} (แจ้งแอนตี้ไวรัส: {})", e.message, e.is_av()),
        }
    }
    // มอดของเซิร์ฟ: โหลดเป็น CTR แล้วเข้าห้องนิรภัย ไม่มี jar จริงลงดิสก์
    mode.store(1, Ordering::SeqCst);
    let tmp = vault::ctr_tmp("srvD", "mods/e.jar");
    let o = Opts { size: Some(jar.len() as u64), sha1: Some(sha.clone()), retries: 3, cipher: Cipher::Vault { id: "srvD".into(), rel: "mods/e.jar".into() }, ..Default::default() };
    download(&url, &tmp, o).await.unwrap();
    let raw = std::fs::read(&tmp).unwrap();
    println!("ห้องนิรภัย: ไฟล์ระหว่างโหลดเป็น jar จริงไหม: {}", raw.starts_with(b"PK"));
    vault::seal_ctr("srvD", "mods/e.jar", &tmp).unwrap();
    println!("ห้องนิรภัย: sha1 หลังเข้ารหัส ถูก: {}", vault::sha1_of("srvD", "mods/e.jar").unwrap() == sha);
}

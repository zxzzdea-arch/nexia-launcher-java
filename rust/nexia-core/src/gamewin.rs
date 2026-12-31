//! หน้าต่างเกม: เปลี่ยนชื่อ "Minecraft 1.20.1" กับไอคอนก้อนหญ้า → ชื่อ + โลโก้ของ instance
//! ทำจากข้างนอกด้วย Win32 (ไม่ต้องลงมอด) · Minecraft ตั้งชื่อใหม่เองทุกครั้งที่เข้า/ออกโลก จึงต้องคอยตั้งซ้ำ
//! ทุกข้อความที่ส่งไปหน้าต่างเกมมี timeout — เกมค้างตอนโหลดมอดแล้ว launcher ต้องไม่ค้างตาม

/// ชื่อที่ใช้ได้จริงบนแถบหน้าต่าง (ตัดอักขระควบคุม / ยาวเกิน)
pub fn clean_title(name: &str) -> String {
    let s: String = name.chars().filter(|c| !c.is_control()).take(120).collect();
    s.trim().to_string()
}

/// รูป RGBA → ข้อมูลไอคอนแบบ BMP 32 บิต (รูปแบบที่ CreateIconFromResourceEx รับได้ทุกขนาด)
pub fn icon_resource(rgba: &[u8], size: u32) -> Option<Vec<u8>> {
    let n = size as usize;
    if n == 0 || n > 256 || rgba.len() != n * n * 4 { return None; }
    let mask_row = n.div_ceil(32) * 4;
    let mut v = Vec::with_capacity(40 + rgba.len() + mask_row * n);
    v.extend(40u32.to_le_bytes());
    v.extend((size as i32).to_le_bytes());
    v.extend((size as i32 * 2).to_le_bytes()); // สูง 2 เท่า = รูป + mask
    v.extend(1u16.to_le_bytes());
    v.extend(32u16.to_le_bytes());
    v.extend([0u8; 24]);
    for y in (0..n).rev() {
        for p in rgba[y * n * 4..(y + 1) * n * 4].chunks_exact(4) { v.extend([p[2], p[1], p[0], p[3]]); }
    }
    v.resize(v.len() + mask_row * n, 0);
    Some(v)
}

#[cfg(windows)]
pub use win::Brand;

#[cfg(windows)]
mod win {
    use std::collections::HashMap;
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() }

    /// ส่งข้อความแบบไม่รอเกมที่ค้าง · None = เกมยังไม่ตอบ
    fn send(h: HWND, msg: u32, w: WPARAM, l: LPARAM) -> Option<LRESULT> {
        let mut r = 0usize;
        let ok = unsafe { SendMessageTimeoutW(h, msg, w, l, SMTO_ABORTIFHUNG | SMTO_BLOCK, 400, &mut r) };
        if ok == 0 { None } else { Some(r as LRESULT) }
    }

    fn title(h: HWND) -> String {
        let mut b = [0u16; 512];
        let n = unsafe { InternalGetWindowText(h, b.as_mut_ptr(), b.len() as i32) }.max(0) as usize;
        String::from_utf16_lossy(&b[..n])
    }

    struct Find<'a> { pids: &'a [u32], out: Vec<HWND> }
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        let f = &mut *(l as *mut Find);
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, &mut pid);
        if f.pids.contains(&pid) && IsWindowVisible(h) != 0 {
            let mut c = [0u16; 64];
            let n = GetClassNameW(h, c.as_mut_ptr(), 64).max(0) as usize;
            let c = String::from_utf16_lossy(&c[..n]);
            // GLFW = 1.13+ (และหน้าต่างโหลดของ Forge) · LWJGL = 1.12 ลงไป — ไม่ยุ่งกับกล่อง error / หน้าต่างอื่นของ Java
            if c.starts_with("GLFW") || c == "LWJGL" { f.out.push(h); }
        }
        1
    }
    fn windows_of(pids: &[u32]) -> Vec<HWND> {
        let mut f = Find { pids, out: vec![] };
        unsafe { EnumWindows(Some(each), &mut f as *mut Find as LPARAM); }
        f.out
    }

    struct Old { title: String, big: LRESULT, small: LRESULT }

    /// ถืออยู่ตลอดที่เกมเปิด · drop = คืนชื่อ/ไอคอนเดิมให้เกม (ไอคอนเป็นของ launcher ปิด launcher แล้วใช้ต่อไม่ได้)
    pub struct Brand { title: String, titlew: Vec<u16>, big: HICON, small: HICON, seen: HashMap<isize, Old> }
    // HICON / HWND เป็นแค่เลขอ้างอิงของระบบ ใช้ข้าม thread ได้
    unsafe impl Send for Brand {}

    fn icon(res: &[u8], size: i32) -> HICON {
        unsafe { CreateIconFromResourceEx(res.as_ptr(), res.len() as u32, 1, 0x0003_0000, size, size, LR_DEFAULTCOLOR) }
    }

    impl Brand {
        /// big / small = (RGBA, ขนาด)
        pub fn new(name: &str, big: Option<(&[u8], u32)>, small: Option<(&[u8], u32)>) -> Self {
            let mk = |x: Option<(&[u8], u32)>| x.and_then(|(b, s)| super::icon_resource(b, s).map(|r| icon(&r, s as i32))).unwrap_or(std::ptr::null_mut());
            let title = super::clean_title(name);
            Self { titlew: wide(&title), title, big: mk(big), small: mk(small), seen: HashMap::new() }
        }
        pub fn has_icon(&self) -> bool { !self.big.is_null() && !self.small.is_null() }

        /// ตั้งชื่อ/ไอคอนให้หน้าต่างเกมที่ยังไม่ใช่ของเรา · คืนจำนวนหน้าต่างเกมที่เจอ
        pub fn apply(&mut self, pids: &[u32]) -> usize {
            let list = windows_of(pids);
            self.seen.retain(|h, _| list.contains(&(*h as HWND)));
            for &h in &list {
                let now = title(h);
                let old = self.seen.entry(h as isize).or_insert_with(|| Old { title: now.clone(), big: 0, small: 0 });
                if !self.title.is_empty() && now != self.title {
                    old.title = now;
                    if send(h, WM_SETTEXT, 0, self.titlew.as_ptr() as LPARAM).is_none() { continue; }
                }
                for (kind, want, keep) in [(ICON_BIG, self.big, &mut old.big), (ICON_SMALL, self.small, &mut old.small)] {
                    if want.is_null() { continue; }
                    let Some(cur) = send(h, WM_GETICON, kind as WPARAM, 0) else { break };
                    if cur != want as LRESULT { *keep = cur; if send(h, WM_SETICON, kind as WPARAM, want as LPARAM).is_none() { break; } }
                }
            }
            list.len()
        }
    }

    impl Drop for Brand {
        fn drop(&mut self) {
            for (h, o) in &self.seen {
                let h = *h as HWND;
                if unsafe { IsWindow(h) } == 0 { continue; }
                if !self.title.is_empty() { let t = wide(&o.title); send(h, WM_SETTEXT, 0, t.as_ptr() as LPARAM); }
                if !self.big.is_null() { send(h, WM_SETICON, ICON_BIG as WPARAM, o.big); }
                if !self.small.is_null() { send(h, WM_SETICON, ICON_SMALL as WPARAM, o.small); }
            }
            unsafe {
                if !self.big.is_null() { DestroyIcon(self.big); }
                if !self.small.is_null() { DestroyIcon(self.small); }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::mpsc;

        /// หน้าต่างปลอมชื่อคลาสเดียวกับเกม เปิดใน thread อื่น (มี message loop เหมือนเกมจริง)
        fn fake_game(class: &'static str, visible: bool) -> (isize, impl FnOnce()) {
            let (tx, rx) = mpsc::channel();
            let t = std::thread::spawn(move || unsafe {
                let c = wide(class);
                let mut wc: WNDCLASSW = std::mem::zeroed();
                wc.lpfnWndProc = Some(DefWindowProcW);
                wc.lpszClassName = c.as_ptr();
                RegisterClassW(&wc);
                let n = wide("Minecraft* 1.20.1");
                let style = WS_OVERLAPPEDWINDOW | if visible { WS_VISIBLE } else { 0 };
                let h = CreateWindowExW(0, c.as_ptr(), n.as_ptr(), style, 0, 0, 300, 200, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null());
                tx.send(h as isize).unwrap();
                let mut m: MSG = std::mem::zeroed();
                while GetMessageW(&mut m, std::ptr::null_mut(), 0, 0) > 0 {
                    if m.message == WM_APP { DestroyWindow(h); break; }
                    DispatchMessageW(&m);
                }
            });
            let h = rx.recv().unwrap();
            assert!(h != 0, "สร้างหน้าต่างทดสอบไม่ได้");
            (h, move || { unsafe { PostMessageW(h as HWND, WM_APP, 0, 0); } t.join().unwrap(); })
        }

        /// ตัวลูกของ brand_other_process: เปิดหน้าต่างปลอมแล้วรอจนถูกสั่งปิด
        #[test]
        #[ignore]
        fn child_game() {
            let (h, _close) = fake_game("GLFW30", true);
            println!("HWND={h}");
            std::thread::sleep(std::time::Duration::from_secs(60));
        }

        /// เหมือนของจริง: launcher กับเกมคนละโปรเซส (ไอคอนต้องใช้ข้ามโปรเซสได้)
        #[test]
        fn brand_other_process() {
            use std::io::BufRead;
            let mut c = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["gamewin::win::tests::child_game", "--exact", "--ignored", "--nocapture"])
                .stdout(std::process::Stdio::piped()).spawn().unwrap();
            let out = std::io::BufReader::new(c.stdout.take().unwrap());
            let h = out.lines().map_while(Result::ok).find_map(|l| l.split("HWND=").nth(1).and_then(|x| x.trim().parse::<isize>().ok())).expect("หน้าต่างลูกไม่เปิด") as HWND;
            let px = vec![200u8; 32 * 32 * 4];
            let mut br = Brand::new("Artitect", Some((&px, 32)), Some((&px, 32)));
            let n = br.apply(&[c.id()]);
            let (t, big) = (title(h), send(h, WM_GETICON, ICON_BIG as WPARAM, 0));
            let want = br.big as LRESULT;
            drop(br);
            let _ = c.kill();
            let _ = c.wait();
            assert_eq!((n, t.as_str()), (1, "Artitect"));
            // Wine ไม่รองรับ HICON ข้ามโปรเซส (Windows จริงได้) → ข้ามเฉพาะข้อนี้
            if std::env::var("NEXIA_WINE").is_err() { assert_eq!(big, Some(want), "ไอคอนข้ามโปรเซสไม่ติด"); }
        }

        #[test]
        fn brand_window() {
            let pid = [std::process::id()];
            let (h, close) = fake_game("GLFW30", true);
            let (other, close2) = fake_game("SomethingElse", true);
            let hw = h as HWND;
            let px = |s: u32| vec![200u8; (s * s * 4) as usize];
            let (b, s) = (px(64), px(16));
            let mut br = Brand::new("Artitect ทดสอบ", Some((&b, 64)), Some((&s, 16)));
            assert!(br.has_icon(), "สร้างไอคอนไม่ได้");
            assert_eq!(br.apply(&pid), 1, "ต้องเจอเฉพาะหน้าต่างเกม");
            assert_eq!(title(hw), "Artitect ทดสอบ");
            assert_eq!(send(hw, WM_GETICON, ICON_BIG as WPARAM, 0), Some(br.big as LRESULT));
            assert_eq!(send(hw, WM_GETICON, ICON_SMALL as WPARAM, 0), Some(br.small as LRESULT));
            assert_eq!(title(other as HWND), "Minecraft* 1.20.1", "ห้ามยุ่งกับหน้าต่างอื่นของ Java");
            // เกมตั้งชื่อใหม่เองตอนเข้าโลก
            let n = wide("Minecraft* 1.20.1 - Multiplayer");
            send(hw, WM_SETTEXT, 0, n.as_ptr() as LPARAM);
            br.apply(&pid);
            assert_eq!(title(hw), "Artitect ทดสอบ");
            // pid อื่นต้องไม่โดน
            assert_eq!(Brand::new("x", None, None).apply(&[1]), 0);
            // ปิด launcher → คืนของเดิม
            drop(br);
            assert_eq!(title(hw), "Minecraft* 1.20.1 - Multiplayer");
            assert_eq!(send(hw, WM_GETICON, ICON_BIG as WPARAM, 0), Some(0));
            close();
            close2();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn titles() {
        assert_eq!(clean_title("  Blackveil : Reqiem\n"), "Blackveil : Reqiem");
        assert_eq!(clean_title("a\u{0}b"), "ab");
        assert_eq!(clean_title(&"ก".repeat(300)).chars().count(), 120);
    }
    #[test]
    fn icon_bytes() {
        let mut px = vec![0u8; 16 * 16 * 4];
        px[..4].copy_from_slice(&[1, 2, 3, 4]); // จุดซ้ายบน
        let r = icon_resource(&px, 16).unwrap();
        assert_eq!(r.len(), 40 + 1024 + 16 * 4);
        assert_eq!(&r[40 + 15 * 64..40 + 15 * 64 + 4], &[3, 2, 1, 4]); // กลับหัว + BGRA
        assert!(icon_resource(&px, 32).is_none());
        assert!(icon_resource(&[], 0).is_none());
    }
}

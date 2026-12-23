//! ใช้หน้าจอเดิมของ Electron (src/renderer) ตรง ๆ:
//! ก๊อปไป dist/ + ใส่ nexia-shim.js (สร้างจาก preload.js อัตโนมัติ → window.nexia เหมือนเดิมทุกฟังก์ชัน) + แก้ CSP ให้ใช้กับ Tauri ได้
use std::fs;
use std::path::Path;

fn copy_dir(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for e in fs::read_dir(src).unwrap().flatten() {
        let (s, d) = (e.path(), dst.join(e.file_name()));
        if e.file_type().unwrap().is_dir() { copy_dir(&s, &d) } else { fs::copy(&s, &d).unwrap(); }
    }
}

const CSP: &str = "default-src 'self'; img-src 'self' https: data: blob: http://asset.localhost asset:; media-src 'self' https: blob: http://asset.localhost asset:; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self' ipc: http://ipc.localhost";

/// preload.js (Electron) → nexia-shim.js (Tauri)
fn shim(preload: &str) -> String {
    let start = preload.find("contextBridge.exposeInMainWorld('nexia', {").expect("preload: exposeInMainWorld");
    let body = &preload[start + "contextBridge.exposeInMainWorld('nexia', ".len()..];
    let end = body.rfind("});").expect("preload: end");
    let obj = body[..end + 1].replace("ipcRenderer.invoke(", "inv(").replace("ipcRenderer.send(", "inv(");
    assert!(!obj.contains("ipcRenderer"), "preload ใช้ ipcRenderer แบบที่ shim ยังไม่รู้จัก");
    format!(r#"// สร้างอัตโนมัติจาก src/preload.js ตอน build — อย่าแก้ไฟล์นี้
(function () {{
  'use strict';
  const T = window.__TAURI__;
  const b64 = (v) => {{ const u = v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return {{ __b64: btoa(s) }}; }};
  const enc = (a) => (a instanceof ArrayBuffer || ArrayBuffer.isView(a)) ? b64(a) : a;
  const inv = (ch, ...args) => T.core.invoke('call', {{ ch, args: args.map(enc) }}).catch((e) => {{ throw new Error(typeof e === 'string' ? e : (e && e.message) || String(e)); }});
  const subs = new Map();
  T.event.listen('nx', (ev) => {{ const l = subs.get(ev.payload.ch); if (l) for (const f of l) {{ try {{ f(ev.payload.p); }} catch (e) {{ console.error(e); }} }} }});
  const on = (ch) => (fn) => {{ if (!subs.has(ch)) subs.set(ch, []); subs.get(ch).push(fn); }};
  // ลากหน้าต่าง: ใช้ -webkit-app-region เดิมใน CSS (Electron) → เรียก startDragging ของ Tauri
  // Linux (WebKitGTK) ไม่รู้จัก -webkit-app-region → ใช้ --nx-region ที่ build.rs ใส่ไว้คู่กันแทน (สืบทอดลงลูกเหมือน Electron)
  const NATIVE = CSS.supports('-webkit-app-region', 'drag') || CSS.supports('app-region', 'drag');
  const region = (el) => {{
    if (!NATIVE) {{ const t = el; for (; el && el.nodeType === 1; el = el.parentElement) {{ if (/^(BUTTON|INPUT|SELECT|TEXTAREA|A|LABEL)$/.test(el.tagName)) return 'no-drag'; }} return t && t.nodeType === 1 ? getComputedStyle(t).getPropertyValue('--nx-region').trim() : ''; }}
    for (; el && el.nodeType === 1; el = el.parentElement) {{ const cs = getComputedStyle(el); const r = cs.getPropertyValue('app-region') || cs.getPropertyValue('-webkit-app-region') || cs.webkitAppRegion; if (r === 'drag' || r === 'no-drag') return r; if (/^(BUTTON|INPUT|SELECT|TEXTAREA|A)$/.test(el.tagName)) return 'no-drag'; }} return '';
  }};
  document.addEventListener('mousedown', (e) => {{ if (e.button !== 0 || region(e.target) !== 'drag') return; if (e.detail === 2) inv('win', 'max'); else T.window.getCurrentWindow().startDragging(); }});
  // F5 / Ctrl+R = รีเฟรชรายการ (ไม่รีโหลดทั้งหน้า) · ปิด devtools/print/ค้นหาในหน้า
  window.addEventListener('keydown', (e) => {{ const k = String(e.key).toLowerCase(); if (k === 'f5' || ((e.ctrlKey || e.metaKey) && k === 'r')) {{ e.preventDefault(); const l = subs.get('refresh-key'); if (l) l.forEach((f) => f()); }} else if ((e.ctrlKey || e.metaKey) && (k === 'p' || k === 'f' || k === 'u' || k === 'g')) e.preventDefault(); }}, true);
  // คลิกขวา: เมนูของเบราว์เซอร์เฉพาะช่องพิมพ์
  document.addEventListener('contextmenu', (e) => {{ const t = e.target; if (!(t && (t.isContentEditable || /^(INPUT|TEXTAREA)$/.test(t.tagName)))) e.preventDefault(); }});
  // ลิงก์ภายนอก → เปิดในเบราว์เซอร์
  document.addEventListener('click', (e) => {{ const a = e.target.closest && e.target.closest('a[href]'); if (a && /^https:\/\//.test(a.href)) {{ e.preventDefault(); inv('open:url', a.href); }} }}, true);
  window.open = (u) => {{ if (/^https:\/\//.test(String(u))) inv('open:url', String(u)); return null; }};
  window.nexia = {obj};
}})();
"#)
}

fn linux_css(css: &str) -> String {
    let mut out = String::with_capacity(css.len() + 4096);
    let mut rest = css;
    loop {
        let a = rest.find("-webkit-app-region");
        let b = rest.find("backdrop-filter").filter(|&i| i < 8 || &rest[i - 8..i] != "-webkit-");
        let Some(i) = [a, b].into_iter().flatten().min() else { out.push_str(rest); break };
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let end = tail.find(|c: char| c == ';' || c == '}').unwrap_or(tail.len());
        let decl = &tail[..end];
        let val = decl.splitn(2, ':').nth(1).unwrap_or("").trim();
        if decl.starts_with("-webkit-app-region") {
            let v = val.trim_end_matches("!important").trim();
            out.push_str(decl); out.push_str(";--nx-region:"); out.push_str(v);
        } else {
            out.push_str("-webkit-backdrop-filter:"); out.push_str(val); out.push(';'); out.push_str(decl);
        }
        rest = &tail[end..];
    }
    out
}

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let src = root.join("src/renderer");
    let preload = root.join("src/preload.js");
    println!("cargo:rerun-if-changed={}", src.display());
    println!("cargo:rerun-if-changed={}", preload.display());
    let dist = Path::new(env!("CARGO_MANIFEST_DIR")).join("dist");
    let _ = fs::remove_dir_all(&dist);
    copy_dir(&src, &dist);
    let mut html = fs::read_to_string(dist.join("index.html")).unwrap();
    let a = html.find("Content-Security-Policy\" content=\"").expect("index.html: CSP") + "Content-Security-Policy\" content=\"".len();
    let b = a + html[a..].find('"').unwrap();
    html.replace_range(a..b, CSP);
    html = html.replacen("<script src=\"boot.js\"></script>", "<script src=\"nexia-shim.js\"></script><script src=\"boot.js\"></script>", 1);
    assert!(html.contains("nexia-shim.js"), "index.html: ไม่เจอ boot.js");
    fs::write(dist.join("index.html"), html).unwrap();
    // CSS สำหรับ Linux (WebKitGTK): คู่ --nx-region กับ -webkit-app-region · -webkit-backdrop-filter ให้ WebKit รุ่นเก่า
    let css_p = dist.join("style.css");
    fs::write(&css_p, linux_css(&fs::read_to_string(&css_p).unwrap())).unwrap();
    fs::write(dist.join("nexia-shim.js"), shim(&fs::read_to_string(&preload).unwrap())).unwrap();
    tauri_build::build();
}

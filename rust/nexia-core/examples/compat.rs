//! ทดสอบความเข้ากันได้กับตัว Electron (เรียกจากสคริปต์ทดสอบ)
use nexia_core::{crypto, state, vault, zipmark};
use std::path::Path;

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    match a[0].as_str() {
        "mac" => println!("{}", crypto::mac(&a[1], a[2].parse().unwrap())),
        "vaultpath" => println!("{}", vault::vault_file(&a[1], &a[2]).display()),
        "open" => { vault::open(&a[1], &a[2], Path::new(&a[3])).unwrap(); println!("ok"); }
        "seal" => { vault::seal(&a[1], &a[2], Path::new(&a[3]), false).unwrap(); println!("ok"); }
        "ctrdec" => { let mut d = std::fs::read(&a[3]).unwrap(); crypto::Ctr::at(&a[1], &a[2], 0).apply(&mut d); std::fs::write(&a[4], d).unwrap(); println!("ok"); }
        "ctrsha1" => println!("{}", vault::ctr_sha1(&a[1], &a[2], Path::new(&a[3])).unwrap()),
        "sealctr" => println!("{:?}", vault::seal_ctr(&a[1], &a[2], Path::new(&a[3])).unwrap()),
        "state" => { let s = state::read(&a[1]); println!("{}", serde_json::to_string(&s).unwrap()); }
        "statew" => { let mut s = state::read(&a[1]); s.version = 99; state::write(&a[1], &s).unwrap(); println!("ok"); }
        "pad" => { zipmark::pad_zip(Path::new(&a[1]), a.get(2).map(|s| s.as_str())).unwrap(); println!("ok"); }
        "modinfo" => println!("{:?}", vault::mod_info(&std::fs::read(&a[1]).unwrap())),
        "materialize" => { let r = vault::materialize(&a[1], Path::new(&a[2]), &a[3..].to_vec(), None, |_, _| {}).unwrap(); println!("{:?}", r); }
        _ => panic!("?"),
    }
}

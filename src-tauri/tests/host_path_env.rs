//! PATH editing against a scratch key under HKCU. Never touches the real PATH.
#![cfg(windows)]

use winreg::enums::{HKEY_CURRENT_USER, KEY_ALL_ACCESS, REG_EXPAND_SZ, REG_SZ};
use winreg::{RegKey, RegValue};
use zeechat_lib::host::path_env::{add_to_path, remove_from_path};

struct Scratch {
    key: RegKey,
    path: String,
}

impl Scratch {
    fn new() -> Self {
        let path = format!("Software\\ZeeChatTest\\{}", uuid::Uuid::new_v4().simple());
        let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey_with_flags(&path, KEY_ALL_ACCESS).unwrap();
        Scratch { key, path }
    }
    fn seed(&self, value: &str, ty: winreg::enums::RegType) {
        let mut bytes: Vec<u8> = value.encode_utf16().chain(Some(0)).flat_map(u16::to_le_bytes).collect();
        if value.is_empty() {
            bytes = vec![0, 0];
        }
        self.key.set_raw_value("Path", &RegValue { bytes: bytes.into(), vtype: ty }).unwrap();
    }
    fn get(&self) -> (String, winreg::enums::RegType) {
        let v = self.key.get_raw_value("Path").unwrap();
        let u: Vec<u16> = v.bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        let s = String::from_utf16(&u).unwrap();
        (s.trim_end_matches('\0').to_string(), v.vtype)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let _ = hkcu.delete_subkey_all(&self.path);
        // Succeeds only once no other scratch key is left under it.
        let _ = hkcu.delete_subkey("Software\\ZeeChatTest");
    }
}

#[test]
fn adds_once() {
    let s = Scratch::new();
    s.seed("C:\\a;C:\\b", REG_EXPAND_SZ);
    assert!(add_to_path(&s.key, "C:\\X\\cli").unwrap());
    assert!(!add_to_path(&s.key, "C:\\X\\cli").unwrap());
    let (v, _) = s.get();
    assert_eq!(v, "C:\\a;C:\\b;C:\\X\\cli");
}

#[test]
fn case_insensitive_and_trailing_slash_match() {
    let s = Scratch::new();
    s.seed("C:\\a;C:\\X\\cli\\", REG_EXPAND_SZ);
    assert!(!add_to_path(&s.key, "c:\\x\\CLI").unwrap());
    assert_eq!(s.get().0, "C:\\a;C:\\X\\cli\\");
    assert!(remove_from_path(&s.key, "c:\\x\\CLI").unwrap());
    assert_eq!(s.get().0, "C:\\a");
}

#[test]
fn keeps_expand_sz() {
    let s = Scratch::new();
    s.seed("%SystemRoot%\\x;C:\\a", REG_EXPAND_SZ);
    assert!(add_to_path(&s.key, "C:\\X\\cli").unwrap());
    let (v, ty) = s.get();
    assert_eq!(ty, REG_EXPAND_SZ);
    assert_eq!(v, "%SystemRoot%\\x;C:\\a;C:\\X\\cli");
    assert!(remove_from_path(&s.key, "C:\\X\\cli").unwrap());
    let (v, ty) = s.get();
    assert_eq!(ty, REG_EXPAND_SZ);
    assert_eq!(v, "%SystemRoot%\\x;C:\\a");
}

#[test]
fn keeps_reg_sz() {
    let s = Scratch::new();
    s.seed("C:\\a", REG_SZ);
    assert!(add_to_path(&s.key, "C:\\X\\cli").unwrap());
    assert_eq!(s.get().1, REG_SZ);
}

#[test]
fn preserves_long_path() {
    let s = Scratch::new();
    let mut orig = String::new();
    let mut i = 0;
    while orig.len() < 8000 {
        if !orig.is_empty() {
            orig.push(';');
        }
        orig.push_str(&format!("C:\\Program Files\\Some Tool {i}\\bin"));
        i += 1;
    }
    s.seed(&orig, REG_EXPAND_SZ);
    assert!(add_to_path(&s.key, "C:\\X\\cli").unwrap());
    assert_eq!(s.get().0, format!("{orig};C:\\X\\cli"));
    assert!(remove_from_path(&s.key, "C:\\X\\cli").unwrap());
    assert_eq!(s.get().0, orig);
}

#[test]
fn remove_absent_is_noop() {
    let s = Scratch::new();
    s.seed("C:\\a;;C:\\b;", REG_EXPAND_SZ);
    assert!(!remove_from_path(&s.key, "C:\\X\\cli").unwrap());
    // Untouched, including the odd empty segments.
    assert_eq!(s.get().0, "C:\\a;;C:\\b;");
    let empty = Scratch::new();
    assert!(!remove_from_path(&empty.key, "C:\\X\\cli").unwrap());
    assert!(empty.key.get_raw_value("Path").is_err());
}

#[test]
fn no_empty_segments() {
    let s = Scratch::new();
    s.seed("C:\\a;C:\\X\\cli;C:\\b;c:\\x\\cli\\", REG_EXPAND_SZ);
    assert!(remove_from_path(&s.key, "C:\\X\\cli").unwrap());
    let (v, _) = s.get();
    assert_eq!(v, "C:\\a;C:\\b");
    assert!(!v.contains(";;"));
}

#[test]
fn add_handles_trailing_semicolon() {
    let s = Scratch::new();
    s.seed("C:\\a;", REG_EXPAND_SZ);
    assert!(add_to_path(&s.key, "C:\\X\\cli").unwrap());
    assert_eq!(s.get().0, "C:\\a;C:\\X\\cli;");
    assert!(remove_from_path(&s.key, "C:\\X\\cli").unwrap());
    assert_eq!(s.get().0, "C:\\a;");
}

/// Install then uninstall gives back the exact original value, odd separators included.
#[test]
fn add_then_remove_round_trips() {
    for orig in ["C:\\a;C:\\b", "C:\\a;C:\\b;", "C:\\a;;C:\\b", "C:\\a;;C:\\b;;", ";C:\\a", "%SystemRoot%;C:\\a;"] {
        let s = Scratch::new();
        s.seed(orig, REG_EXPAND_SZ);
        assert!(add_to_path(&s.key, "C:\\X\\cli").unwrap(), "add {orig:?}");
        assert!(!add_to_path(&s.key, "C:\\X\\cli").unwrap(), "re-add {orig:?}");
        assert!(remove_from_path(&s.key, "C:\\X\\cli").unwrap(), "remove {orig:?}");
        assert_eq!(s.get(), (orig.to_string(), REG_EXPAND_SZ), "round trip {orig:?}");
    }
}

#[test]
fn add_creates_missing_or_empty_as_expand_sz() {
    let s = Scratch::new();
    assert!(add_to_path(&s.key, "C:\\X\\cli").unwrap());
    assert_eq!(s.get(), ("C:\\X\\cli".to_string(), REG_EXPAND_SZ));
    let e = Scratch::new();
    e.seed("", REG_SZ);
    assert!(add_to_path(&e.key, "C:\\X\\cli").unwrap());
    assert_eq!(e.get().0, "C:\\X\\cli");
}

#[test]
fn rejects_invalid_dirs() {
    let s = Scratch::new();
    s.seed("C:\\a", REG_EXPAND_SZ);
    for bad in ["", "   ", "C:\\a;C:\\b", "\"C:\\a", "C:\\a\0b", "\\", "/"] {
        let e = add_to_path(&s.key, bad).unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::InvalidInput, "add {bad:?}");
        let e = remove_from_path(&s.key, bad).unwrap_err();
        assert_eq!(e.kind(), std::io::ErrorKind::InvalidInput, "remove {bad:?}");
    }
    assert_eq!(s.get().0, "C:\\a");
}

#[test]
fn matching_ignores_quotes_whitespace_and_forward_slash() {
    for variant in ["C:\\X\\cli/", "\"C:\\X\\cli\"", " C:\\X\\cli ", "\"C:\\X\\cli\\\""] {
        let s = Scratch::new();
        let seeded = format!("C:\\a;{variant};C:\\b");
        s.seed(&seeded, REG_EXPAND_SZ);
        assert!(!add_to_path(&s.key, "C:\\X\\cli").unwrap(), "add {variant:?}");
        assert_eq!(s.get().0, seeded);
        assert!(remove_from_path(&s.key, "C:\\X\\cli").unwrap(), "remove {variant:?}");
        assert_eq!(s.get().0, "C:\\a;C:\\b");
    }
}

#[test]
fn value_is_cut_at_first_nul() {
    let s = Scratch::new();
    let mut bytes: Vec<u8> = "C:\\a\0C:\\junk\0".encode_utf16().flat_map(u16::to_le_bytes).collect();
    bytes.extend([0, 0]);
    s.key.set_raw_value("Path", &RegValue { bytes: bytes.into(), vtype: REG_EXPAND_SZ }).unwrap();
    assert!(add_to_path(&s.key, "C:\\X\\cli").unwrap());
    assert_eq!(s.get().0, "C:\\a;C:\\X\\cli");
}

#[test]
fn only_separators_counts_as_empty() {
    let s = Scratch::new();
    s.seed(";", REG_SZ);
    assert!(add_to_path(&s.key, "C:\\X\\cli").unwrap());
    assert_eq!(s.get(), ("C:\\X\\cli".to_string(), REG_EXPAND_SZ));
}

/// The installer's command line, end to end, against a scratch key (debug builds only:
/// release builds of zeechat-host have no `--path-key`).
#[cfg(debug_assertions)]
#[test]
fn host_flags_with_path_key() {
    use std::process::Command;
    let host = env!("CARGO_BIN_EXE_zeechat-host");
    let run = |args: &[&str]| {
        let out = Command::new(host).args(args).output().unwrap();
        assert!(out.stdout.is_empty(), "stdout must stay empty: {:?}", String::from_utf8_lossy(&out.stdout));
        out.status.code().unwrap()
    };
    let s = Scratch::new();
    let orig = r"%SystemRoot%\system32;C:\a;";
    s.seed(orig, REG_EXPAND_SZ);
    let before = s.key.get_raw_value("Path").unwrap();
    let dir = r"C:\Program Files\ZeeChat\cli";
    assert_eq!(run(&["--add-to-path", dir, "--path-key", &s.path]), 0);
    assert_eq!(s.get().0, format!("{orig}{dir};"));
    assert_eq!(run(&["--add-to-path", dir, "--path-key", &s.path]), 0);
    assert_eq!(s.get().0.matches(dir).count(), 1);
    assert_eq!(run(&["--remove-from-path", dir, "--path-key", &s.path]), 0);
    let after = s.key.get_raw_value("Path").unwrap();
    assert_eq!((after.bytes, after.vtype), (before.bytes, before.vtype));
    // Only scratch keys under Software\ZeeChatTest\, and no other extra arguments.
    for bad in [r"Software\Other", r"Software\ZeeChatTest\", r"Software\ZeeChatTest\..\x"] {
        assert_eq!(run(&["--add-to-path", dir, "--path-key", bad]), 1, "{bad:?}");
    }
    assert_eq!(run(&["--add-to-path", dir, "--other", &s.path]), 1);
    assert_eq!(run(&["--add-to-path", r"relative\cli", "--path-key", &s.path]), 1);
    assert_eq!(s.get().0, orig);
}

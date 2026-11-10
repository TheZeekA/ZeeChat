//! `zeechat-host.exe`: ZeeChat's backend without a window, for the terminal program.
//! Speaks newline-delimited JSON on stdin/stdout (see `zeechat_lib::host`). Console subsystem
//! on purpose (no `windows_subsystem` attribute): it is always started with piped stdio.
//! stdout carries protocol lines only; nothing in here prints anything else to it.

use std::io::Write;

/// `--add-to-path <dir>` / `--remove-from-path <dir>`: the installer's safe machine-PATH edit.
/// Prints nothing to stdout; failures go to stderr with exit code 1.
#[cfg(windows)]
fn path_flag(args: &[String]) -> Option<i32> {
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ, KEY_SET_VALUE};
    use zeechat_lib::host::path_env::{add_to_path, remove_from_path};

    let flag = args.first()?.as_str();
    if flag != "--add-to-path" && flag != "--remove-from-path" {
        return None;
    }
    // Exactly the flag plus one directory: an unquoted path with spaces would otherwise be cut.
    // Debug builds also take `--path-key <HKCU subkey under Software\ZeeChatTest\>`, so the
    // installer hooks can be tested against a scratch value; release builds reject it.
    let (dir, test_key): (&String, Option<&String>) = match args {
        [_, dir] => (dir, None),
        #[cfg(debug_assertions)]
        [_, dir, opt, key] if opt == "--path-key" => (dir, Some(key)),
        _ => {
            eprintln!("zeechat-host: usage: {flag} <absolute directory> (quote paths containing spaces, no trailing backslash before the closing quote)");
            return Some(1);
        }
    };
    if !std::path::Path::new(dir.trim()).is_absolute() {
        eprintln!("zeechat-host: {flag}: '{dir}' is not an absolute path");
        return Some(1);
    }
    let env = match test_key {
        None => winreg::RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey_with_flags(
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            KEY_READ | KEY_SET_VALUE,
        ),
        Some(key) => scratch_key(key),
    };
    let result = env.and_then(|key| if flag == "--add-to-path" { add_to_path(&key, dir) } else { remove_from_path(&key, dir) });
    match result {
        Ok(changed) => {
            // A scratch key is nobody's environment: nothing to announce.
            if changed && test_key.is_none() {
                broadcast_environment_change();
            }
            Some(0)
        }
        Err(e) => {
            eprintln!("zeechat-host: {flag} failed: {e}");
            Some(1)
        }
    }
}

/// Debug builds only: the scratch `HKCU\Software\ZeeChatTest\...` key named by `--path-key`.
#[cfg(all(windows, debug_assertions))]
fn scratch_key(subkey: &str) -> std::io::Result<winreg::RegKey> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE};
    let rest = subkey.strip_prefix(r"Software\ZeeChatTest\").unwrap_or("");
    if rest.is_empty() || rest.contains(['/', '\0']) || rest.split('\\').any(|p| p.is_empty() || p == "..") {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, r"--path-key must name a subkey of Software\ZeeChatTest\"));
    }
    winreg::RegKey::predef(HKEY_CURRENT_USER).create_subkey_with_flags(subkey, KEY_READ | KEY_SET_VALUE).map(|(key, _)| key)
}

/// Release builds have no `--path-key`; `path_flag` never gets here.
#[cfg(all(windows, not(debug_assertions)))]
fn scratch_key(_: &str) -> std::io::Result<winreg::RegKey> {
    Err(std::io::Error::new(std::io::ErrorKind::Unsupported, "--path-key is not available in release builds"))
}

/// Tells running programs (Explorer, new shells) that the environment changed.
#[cfg(windows)]
fn broadcast_environment_change() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
    };
    let param: Vec<u16> = "Environment".encode_utf16().chain(Some(0)).collect();
    let mut result = 0usize;
    // SAFETY: `param` is a NUL-terminated UTF-16 string that outlives the call.
    unsafe {
        SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, 0, param.as_ptr() as isize, SMTO_ABORTIFHUNG, 5000, &mut result);
    }
}

#[tokio::main]
async fn main() {
    #[cfg(windows)]
    {
        let args: Vec<String> = std::env::args().skip(1).collect();
        if let Some(code) = path_flag(&args) {
            std::process::exit(code);
        }
    }
    let data_dir = zeechat_lib::default_data_dir();
    let input = tokio::io::BufReader::new(tokio::io::stdin());
    let output = tokio::io::stdout();
    let code = match zeechat_lib::host::serve(input, output, data_dir).await {
        Ok(()) => 0,
        Err(e) => {
            // Typically the database could not be opened; the terminal prints this and exits.
            let line = serde_json::json!({ "event": "fatal", "payload": { "message": e.to_string() } });
            let mut stdout = std::io::stdout().lock();
            let _ = writeln!(stdout, "{line}");
            let _ = stdout.flush();
            1
        }
    };
    // Exit directly: the runtime's blocking stdin reader must not hold the process open.
    std::process::exit(code);
}

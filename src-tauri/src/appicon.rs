//! User-selectable app icon (Settings → General → App icon).
//!
//! The webview renders the chosen icon to PNGs; this module packs them into an
//! `.ico`, swaps the running window's icon, and re-points ZeeChat's shortcuts at
//! the new file. Shortcuts in per-user folders (pinned taskbar, user Start menu,
//! user desktop) are edited directly; the all-users Start menu / Public Desktop
//! shortcuts that the perMachine installer creates need admin rights, so they are
//! edited by an elevated PowerShell (one UAC prompt), which also copies the
//! `.ico` to %ProgramData%\ZeeChat\icons so every Windows user can read it.
//!
//! Each apply writes the icon under a new file name, otherwise Explorer keeps
//! showing its cached copy of the old one.

use std::path::{Path, PathBuf};

use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::Manager;

use crate::error::{AppError, AppResult};

#[derive(Debug, Deserialize)]
pub struct IconPng {
    pub size: u32,
    /// Base64 PNG, no `data:` prefix.
    pub png: String,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppIconResult {
    pub shortcuts_updated: u32,
    pub elevation_declined: bool,
}

/// Packs PNG images into an ICO container (PNG-compressed entries, Vista+).
pub fn pack_ico(images: &[(u32, Vec<u8>)]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&[0, 0, 1, 0]);
    out.extend_from_slice(&(images.len() as u16).to_le_bytes());
    let mut offset = 6 + 16 * images.len() as u32;
    for (size, png) in images {
        // A 0 width/height byte means 256.
        let dim = if *size >= 256 { 0 } else { *size as u8 };
        out.extend_from_slice(&[dim, dim, 0, 0]);
        out.extend_from_slice(&1u16.to_le_bytes()); // colour planes
        out.extend_from_slice(&32u16.to_le_bytes()); // bits per pixel
        out.extend_from_slice(&(png.len() as u32).to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        offset += png.len() as u32;
    }
    for (_, png) in images {
        out.extend_from_slice(png);
    }
    out
}

/// PowerShell single-quoted string literal.
fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Script that sets `IconLocation` on every `.lnk` under `dirs` that targets `exe`.
/// With `check_only` it changes nothing and just prints how many would change.
/// `copy_from`, when given, is copied to `copy_to` first (old .ico files beside it removed).
fn shortcut_script(dirs: &str, exe: &str, icon_location: &str, check_only: bool, copy: Option<(&Path, &Path)>) -> String {
    let mut s = String::from("$ErrorActionPreference = 'Stop'\n");
    if let Some((from, to)) = copy {
        let dir = to.parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
        s += &format!(
            "New-Item -ItemType Directory -Force -Path {d} | Out-Null\n\
             Get-ChildItem -Path {d} -Filter *.ico | Remove-Item -Force -ErrorAction SilentlyContinue\n\
             Copy-Item -LiteralPath {f} -Destination {t} -Force\n",
            d = ps_quote(&dir),
            f = ps_quote(&from.to_string_lossy()),
            t = ps_quote(&to.to_string_lossy()),
        );
    }
    s += &format!(
        "$exe = {exe}; $ico = {ico}; $check = ${check}\n\
         $sh = New-Object -ComObject WScript.Shell\n\
         $n = 0\n\
         foreach ($d in @({dirs})) {{\n\
           if (-not $d -or -not (Test-Path -LiteralPath $d)) {{ continue }}\n\
           foreach ($f in Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -ErrorAction SilentlyContinue) {{\n\
             $l = $sh.CreateShortcut($f.FullName)\n\
             if ($l.TargetPath -ine $exe -or $l.IconLocation -ieq $ico) {{ continue }}\n\
             if (-not $check) {{ $l.IconLocation = $ico; $l.Save() }}\n\
             $n++\n\
           }}\n\
         }}\n\
         Write-Output $n\n",
        exe = ps_quote(exe),
        ico = ps_quote(icon_location),
        check = if check_only { "true" } else { "false" },
        dirs = dirs,
    );
    s
}

const USER_DIRS: &str = "(Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar'), \
     (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'), \
     [Environment]::GetFolderPath('Desktop')";
const ALL_USERS_DIRS: &str = "(Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'), \
     [Environment]::GetFolderPath('CommonDesktopDirectory')";

fn encode_ps(script: &str) -> String {
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(utf16)
}

#[cfg(windows)]
fn powershell(script: &str) -> AppResult<std::process::Output> {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &encode_ps(script)])
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output()
        .map_err(|e| AppError::io(format!("could not run PowerShell: {e}")))
}

#[cfg(not(windows))]
fn powershell(_script: &str) -> AppResult<std::process::Output> {
    Err(AppError::io("shortcut icons are only supported on Windows"))
}

/// Runs a shortcut script and returns the count it printed.
fn run_count(script: &str) -> AppResult<u32> {
    let out = powershell(script)?;
    if !out.status.success() {
        return Err(AppError::io(String::from_utf8_lossy(&out.stderr).trim().to_string()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or(0))
}

/// Runs `script` in an elevated, hidden PowerShell. Ok(false) when the UAC prompt is declined.
fn run_elevated(script: &str) -> AppResult<bool> {
    let launcher = format!(
        "try {{ $p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru \
         -ArgumentList '-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','{}'; exit $p.ExitCode }} \
         catch {{ exit 1223 }}",
        encode_ps(script)
    );
    let out = powershell(&launcher)?;
    match out.status.code() {
        Some(0) => Ok(true),
        Some(1223) => Ok(false),
        code => Err(AppError::io(format!("elevated shortcut update failed (exit {code:?})"))),
    }
}

/// Re-points ZeeChat's shortcuts. `ico` is None to restore the .exe's built-in icon.
fn update_shortcuts(exe: &Path, ico: Option<&Path>) -> AppResult<AppIconResult> {
    let exe_s = exe.to_string_lossy().to_string();
    let builtin = format!("{exe_s},0");
    let user_loc = ico.map(|p| format!("{},0", p.to_string_lossy())).unwrap_or_else(|| builtin.clone());
    let mut updated = run_count(&shortcut_script(USER_DIRS, &exe_s, &user_loc, false, None))?;

    // All-users shortcuts point at a copy under %ProgramData% that every account can read.
    let shared = ico.map(|p| {
        let program_data = std::env::var_os("ProgramData").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
        program_data.join("ZeeChat").join("icons").join(p.file_name().unwrap_or_default())
    });
    let shared_loc = shared.as_ref().map(|p| format!("{},0", p.to_string_lossy())).unwrap_or(builtin);
    let pending = run_count(&shortcut_script(ALL_USERS_DIRS, &exe_s, &shared_loc, true, None))?;
    let mut elevation_declined = false;
    if pending > 0 {
        let copy = ico.zip(shared.as_deref());
        if run_elevated(&shortcut_script(ALL_USERS_DIRS, &exe_s, &shared_loc, false, copy))? {
            updated += pending;
        } else {
            elevation_declined = true;
        }
    }

    // Ask Explorer to refresh its icon cache (best effort).
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("ie4uinit.exe").arg("-show").creation_flags(0x0800_0000).status();
    }
    Ok(AppIconResult { shortcuts_updated: updated, elevation_declined })
}

fn icon_dir(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    let dir = app.path().app_data_dir().map_err(|e| AppError::io(e.to_string()))?;
    Ok(dir.join("appicon"))
}

/// The .ico written by the last apply, if any (none means the built-in icon).
fn current_ico(dir: &Path) -> Option<PathBuf> {
    std::fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).find(|p| p.extension().is_some_and(|e| e == "ico"))
}

/// Sets both the small (title bar) and big (taskbar, Alt+Tab) icons of the main window
/// from an .ico or .exe. Tauri's `set_icon` only sets the small one.
#[cfg(windows)]
fn set_window_icon(app: &tauri::AppHandle, source: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ExtractIconExW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{SendMessageW, ICON_BIG, ICON_SMALL, WM_SETICON};

    let Some(window) = app.get_webview_window("main") else { return };
    let Ok(hwnd) = window.hwnd() else { return };
    let wide: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let (mut big, mut small) = (std::ptr::null_mut(), std::ptr::null_mut());
    // SAFETY: `wide` is NUL-terminated and outlives the call; the out-pointers are valid for one icon each.
    let n = unsafe { ExtractIconExW(wide.as_ptr(), 0, &mut big, &mut small, 1) };
    if n == 0 || n == u32::MAX {
        eprintln!("could not load icon from {}", source.display());
        return;
    }
    // The window keeps these HICONs for its lifetime; the few replaced ones are not worth tracking.
    // SAFETY: hwnd is the live main window; WM_SETICON takes an HICON in lParam.
    unsafe {
        let hwnd = hwnd.0 as _;
        SendMessageW(hwnd, WM_SETICON, ICON_SMALL as usize, small as isize);
        SendMessageW(hwnd, WM_SETICON, ICON_BIG as usize, big as isize);
    }
}

#[cfg(not(windows))]
fn set_window_icon(_app: &tauri::AppHandle, _source: &Path) {}

/// Applies a rendered icon (or, with no PNGs, the built-in one) to the window and shortcuts.
#[tauri::command]
pub async fn apply_app_icon(app: tauri::AppHandle, pngs: Vec<IconPng>) -> AppResult<AppIconResult> {
    let dir = icon_dir(&app)?;
    std::fs::create_dir_all(&dir)?;
    let exe = std::env::current_exe()?;

    let mut images = Vec::with_capacity(pngs.len());
    for p in &pngs {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&p.png)
            .map_err(|e| AppError::parse(format!("bad icon PNG: {e}")))?;
        images.push((p.size, bytes));
    }
    images.sort_by_key(|(size, _)| *size);

    // Fresh name per apply so Explorer's icon cache can't serve the previous one.
    while let Some(old) = current_ico(&dir) {
        std::fs::remove_file(old)?;
    }
    let ico = if images.is_empty() {
        None
    } else {
        let path = dir.join(format!("zeechat-{}.ico", chrono::Utc::now().timestamp_millis()));
        std::fs::write(&path, pack_ico(&images))?;
        Some(path)
    };
    set_window_icon(&app, ico.as_deref().unwrap_or(&exe));

    tauri::async_runtime::spawn_blocking(move || update_shortcuts(&exe, ico.as_deref()))
        .await
        .map_err(|e| AppError::io(e.to_string()))?
}

/// On startup, puts the last applied icon back on the main window.
pub fn restore_window_icon(app: &tauri::AppHandle) {
    if let Some(ico) = icon_dir(app).ok().and_then(|d| current_ico(&d)) {
        set_window_icon(app, &ico);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_ico_writes_header_directory_and_payloads() {
        let ico = pack_ico(&[(16, vec![1, 2, 3]), (256, vec![9; 5])]);
        assert_eq!(&ico[0..6], &[0, 0, 1, 0, 2, 0]);
        // entry 1: 16x16, 3 bytes at offset 6 + 32 = 38
        assert_eq!(&ico[6..10], &[16, 16, 0, 0]);
        assert_eq!(u32::from_le_bytes(ico[14..18].try_into().unwrap()), 3);
        assert_eq!(u32::from_le_bytes(ico[18..22].try_into().unwrap()), 38);
        // entry 2: 256 is stored as 0, payload follows the first
        assert_eq!(&ico[22..24], &[0, 0]);
        assert_eq!(u32::from_le_bytes(ico[34..38].try_into().unwrap()), 41);
        assert_eq!(&ico[38..41], &[1, 2, 3]);
        assert_eq!(&ico[41..], &[9; 5]);
    }

    #[test]
    fn ps_quote_escapes_single_quotes() {
        assert_eq!(ps_quote(r"C:\Users\O'Neil\x.ico"), r"'C:\Users\O''Neil\x.ico'");
    }

    #[test]
    fn shortcut_script_check_mode_and_copy() {
        let s = shortcut_script(ALL_USERS_DIRS, r"C:\App\zeechat.exe", r"C:\P\z.ico,0", true, None);
        assert!(s.contains("$check = $true"));
        assert!(!s.contains("Copy-Item"));
        let s = shortcut_script(ALL_USERS_DIRS, "x", "y", false, Some((Path::new(r"C:\a\z.ico"), Path::new(r"C:\P\icons\z.ico"))));
        assert!(s.contains("$check = $false"));
        assert!(s.contains(r"Copy-Item -LiteralPath 'C:\a\z.ico' -Destination 'C:\P\icons\z.ico'"));
    }

    /// Edits a real shortcut in a temp folder through the generated script.
    #[test]
    #[cfg(windows)]
    fn shortcut_script_repoints_matching_shortcuts_only() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().to_string_lossy().to_string();
        let make = format!(
            "$sh = New-Object -ComObject WScript.Shell\n\
             $a = $sh.CreateShortcut({a}); $a.TargetPath = 'C:\\Windows\\notepad.exe'; $a.Save()\n\
             $b = $sh.CreateShortcut({b}); $b.TargetPath = 'C:\\Windows\\regedit.exe'; $b.Save()\n",
            a = ps_quote(&format!(r"{d}\a.lnk")),
            b = ps_quote(&format!(r"{d}\b.lnk")),
        );
        assert!(powershell(&make).unwrap().status.success());
        let dirs = ps_quote(&d);
        let icon = r"C:\Windows\System32\shell32.dll,4";
        assert_eq!(run_count(&shortcut_script(&dirs, r"C:\Windows\notepad.exe", icon, true, None)).unwrap(), 1);
        assert_eq!(run_count(&shortcut_script(&dirs, r"C:\Windows\notepad.exe", icon, false, None)).unwrap(), 1);
        // Already pointing at the icon: nothing left to change.
        assert_eq!(run_count(&shortcut_script(&dirs, r"C:\Windows\notepad.exe", icon, true, None)).unwrap(), 0);
    }
}

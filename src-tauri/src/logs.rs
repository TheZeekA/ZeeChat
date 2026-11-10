//! Crash/error logging to %APPDATA%/com.zeechat.app/logs (spec §6).

use std::io::Write;
use std::path::{Path, PathBuf};

const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;

/// Appends one timestamped line to `<dir>/<file>`, creating the folder and rotating at 2 MB.
pub fn append(dir: &Path, file: &str, line: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(file);
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > MAX_LOG_BYTES {
            // Windows rename does not replace an existing target: remove the previous rotation first.
            let rotated = dir.join(format!("{file}.1"));
            let _ = std::fs::remove_file(&rotated);
            let _ = std::fs::rename(&path, rotated);
        }
    }
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
    let stamp = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%.3f%:z");
    writeln!(f, "{stamp} {}", line.replace('\n', "\n    "))
}

/// Routes Rust panics to `rust.log` (in addition to stderr). Safe to call more than once.
pub fn install_panic_hook(dir: PathBuf) {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic".into());
        let loc = info.location().map(|l| format!(" at {}:{}", l.file(), l.line())).unwrap_or_default();
        let _ = append(&dir, "rust.log", &format!("[panic] {msg}{loc}"));
        previous(info);
    }));
}

pub fn logs_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    crate::data_dir(app).ok().map(|d| d.join("logs"))
}

/// Front-end errors land in `frontend.log`.
#[tauri::command]
pub fn log_line(app: tauri::AppHandle, line: String) {
    if let Some(dir) = logs_dir(&app) {
        let _ = append(&dir, "frontend.log", &line);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_creates_the_folder_and_timestamps_lines() {
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("logs");
        append(&logs, "frontend.log", "hello").unwrap();
        append(&logs, "frontend.log", "world").unwrap();
        let text = std::fs::read_to_string(logs.join("frontend.log")).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].ends_with("hello"));
        assert!(lines[0].starts_with("20"), "line should start with an ISO timestamp: {}", lines[0]);
        assert!(lines[1].ends_with("world"));
    }

    #[test]
    fn rotates_at_the_size_limit_and_keeps_writing() {
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("logs");
        append(&logs, "frontend.log", &"x".repeat(MAX_LOG_BYTES as usize)).unwrap();
        append(&logs, "frontend.log", "after rotation").unwrap();
        assert!(logs.join("frontend.log.1").exists());
        let text = std::fs::read_to_string(logs.join("frontend.log")).unwrap();
        assert!(text.contains("after rotation"));
    }

    #[test]
    fn install_panic_hook_writes_panics_to_rust_log() {
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("logs");
        install_panic_hook(logs.clone());
        let _ = std::panic::catch_unwind(|| panic!("boom for the log"));
        let text = std::fs::read_to_string(logs.join("rust.log")).unwrap_or_default();
        assert!(text.contains("boom for the log"), "{text}");
    }
}

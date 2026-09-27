//! API keys live in the Windows Credential Manager (service "ZeeChat"), never on disk in plain text.

use crate::error::{AppError, AppResult};
use keyring::Entry;

const SERVICE: &str = "ZeeChat";

fn entry(key: &str) -> AppResult<Entry> {
    Entry::new(SERVICE, key).map_err(|e| AppError::io(e.to_string()))
}

pub fn set(key: &str, value: &str) -> AppResult<()> {
    entry(key)?
        .set_password(value)
        .map_err(|e| AppError::io(e.to_string()))
}

pub fn get(key: &str) -> AppResult<Option<String>> {
    match entry(key)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(AppError::io(e.to_string())),
    }
}

pub fn delete(key: &str) -> AppResult<()> {
    match entry(key)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(AppError::io(e.to_string())),
    }
}

#[tauri::command]
pub fn set_secret(key: String, value: String) -> AppResult<()> {
    set(&key, &value)
}

#[tauri::command]
pub fn get_secret(key: String) -> AppResult<Option<String>> {
    get(&key)
}

#[tauri::command]
pub fn delete_secret(key: String) -> AppResult<()> {
    delete(&key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore] // touches the real credential store; run with `cargo test -- --ignored`
    fn set_get_delete_roundtrip() {
        let k = "zeechat-test-key";
        set(k, "s3cret").unwrap();
        assert_eq!(get(k).unwrap(), Some("s3cret".into()));
        delete(k).unwrap();
        assert_eq!(get(k).unwrap(), None);
    }

    #[test]
    #[ignore]
    fn missing_key_reads_as_none_and_deletes_silently() {
        let k = "zeechat-test-missing";
        delete(k).unwrap();
        assert_eq!(get(k).unwrap(), None);
        delete(k).unwrap();
    }
}

//! Safe PATH editing for the installer: raw registry read/write so the value type is preserved
//! (`REG_EXPAND_SZ` stays `REG_EXPAND_SZ`, unexpanded `%SystemRoot%` stays literal) and no other
//! entry is trimmed or normalised.

use std::io;
use winreg::enums::{REG_EXPAND_SZ, REG_SZ};
use winreg::{RegKey, RegValue};

const NAME: &str = "Path";

/// Appends `dir` unless an equivalent entry exists. Returns whether the value was changed.
pub fn add_to_path(key: &RegKey, dir: &str) -> io::Result<bool> {
    let (current, vtype) = read(key)?;
    if current.split(';').any(|e| same_entry(e, dir)) {
        return Ok(false);
    }
    let new = if current.is_empty() {
        dir.to_string()
    } else if current.ends_with(';') {
        format!("{current}{dir}")
    } else {
        format!("{current};{dir}")
    };
    // An empty or missing value gets the type Windows itself uses for PATH.
    let vtype = if current.is_empty() { REG_EXPAND_SZ } else { vtype };
    write(key, &new, vtype)?;
    Ok(true)
}

/// Removes every entry equivalent to `dir` (and any empty segments, only when something matched).
/// Returns whether the value was changed.
pub fn remove_from_path(key: &RegKey, dir: &str) -> io::Result<bool> {
    let (current, vtype) = read(key)?;
    if !current.split(';').any(|e| same_entry(e, dir)) {
        return Ok(false);
    }
    let new: Vec<&str> = current.split(';').filter(|e| !e.is_empty() && !same_entry(e, dir)).collect();
    write(key, &new.join(";"), vtype)?;
    Ok(true)
}

/// Case-insensitive, ignoring trailing backslashes.
fn same_entry(a: &str, b: &str) -> bool {
    let norm = |s: &str| s.trim_end_matches('\\').to_lowercase();
    let (a, b) = (norm(a), norm(b));
    !a.is_empty() && a == b
}

/// Current PATH text and its registry type; a missing value reads as empty `REG_EXPAND_SZ`.
fn read(key: &RegKey) -> io::Result<(String, winreg::enums::RegType)> {
    let raw = match key.get_raw_value(NAME) {
        Ok(v) => v,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((String::new(), REG_EXPAND_SZ)),
        Err(e) => return Err(e),
    };
    if raw.vtype != REG_SZ && raw.vtype != REG_EXPAND_SZ {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "PATH is not a string value"));
    }
    let units: Vec<u16> = raw.bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    let text = String::from_utf16(&units).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "PATH is not valid UTF-16"))?;
    Ok((text.trim_end_matches('\0').to_string(), raw.vtype))
}

fn write(key: &RegKey, value: &str, vtype: winreg::enums::RegType) -> io::Result<()> {
    let bytes: Vec<u8> = value.encode_utf16().chain(Some(0)).flat_map(u16::to_le_bytes).collect();
    key.set_raw_value(NAME, &RegValue { bytes: bytes.into(), vtype })
}

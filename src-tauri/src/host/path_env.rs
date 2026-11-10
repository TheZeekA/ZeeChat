//! Safe PATH editing for the installer: raw registry read/write so the value type is preserved
//! (`REG_EXPAND_SZ` stays `REG_EXPAND_SZ`, unexpanded `%SystemRoot%` stays literal) and no other
//! entry is trimmed or normalised.
//!
//! Note: each call is a read-modify-write of the value and is not atomic against another program
//! editing PATH at the same moment (the installer is the only expected writer).

use std::io;
use winreg::enums::{REG_EXPAND_SZ, REG_SZ};
use winreg::{RegKey, RegValue};

const NAME: &str = "Path";

/// Appends `dir` unless an equivalent entry exists. Returns whether the value was changed.
/// `dir` must not be empty or contain `;`, `"` or NUL (`InvalidInput`).
///
/// A trailing `;` is kept after the new entry (`a;` becomes `a;dir;`), so that
/// [`remove_from_path`] gives back the original value byte for byte.
pub fn add_to_path(key: &RegKey, dir: &str) -> io::Result<bool> {
    validate(dir)?;
    let dir = dir.trim();
    let (current, vtype) = read(key)?;
    if current.split(';').any(|e| same_entry(e, dir)) {
        return Ok(false);
    }
    // No real entries (empty, missing, or just separators): start fresh with the type Windows uses.
    let blank = current.split(';').all(|e| e.trim().is_empty());
    let (new, vtype) = if blank {
        (dir.to_string(), REG_EXPAND_SZ)
    } else if current.ends_with(';') {
        (format!("{current}{dir};"), vtype)
    } else {
        (format!("{current};{dir}"), vtype)
    };
    write(key, &new, vtype)?;
    Ok(true)
}

/// Removes every entry equivalent to `dir`, each with its separator. Every other segment, empty
/// ones included, is kept as it is, so removing what [`add_to_path`] added restores the value
/// byte for byte. Returns whether the value was changed. Same `dir` rules as [`add_to_path`].
pub fn remove_from_path(key: &RegKey, dir: &str) -> io::Result<bool> {
    validate(dir)?;
    let (current, vtype) = read(key)?;
    if !current.split(';').any(|e| same_entry(e, dir)) {
        return Ok(false);
    }
    let new: Vec<&str> = current.split(';').filter(|e| !same_entry(e, dir)).collect();
    write(key, &new.join(";"), vtype)?;
    Ok(true)
}

fn validate(dir: &str) -> io::Result<()> {
    let bad = |m: &str| Err(io::Error::new(io::ErrorKind::InvalidInput, m.to_string()));
    if dir.contains([';', '"', '\0']) {
        return bad("directory must not contain ';', '\"' or NUL");
    }
    if normalise(dir).is_empty() {
        return bad("directory is empty");
    }
    Ok(())
}

/// Comparison form: surrounding whitespace and one pair of quotes dropped, trailing `\` and `/`
/// dropped, lower-cased. Only used for matching; stored text is never rewritten with it.
fn normalise(s: &str) -> String {
    let s = s.trim();
    let s = s.strip_prefix('"').and_then(|r| r.strip_suffix('"')).unwrap_or(s);
    s.trim().trim_end_matches(['\\', '/']).to_lowercase()
}

fn same_entry(a: &str, b: &str) -> bool {
    let a = normalise(a);
    !a.is_empty() && a == normalise(b)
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
    let units: Vec<u16> = raw.bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|&u| u != 0).collect();
    let text = String::from_utf16(&units).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "PATH is not valid UTF-16"))?;
    Ok((text, raw.vtype))
}

fn write(key: &RegKey, value: &str, vtype: winreg::enums::RegType) -> io::Result<()> {
    let bytes: Vec<u8> = value.encode_utf16().chain(Some(0)).flat_map(u16::to_le_bytes).collect();
    key.set_raw_value(NAME, &RegValue { bytes: bytes.into(), vtype })
}

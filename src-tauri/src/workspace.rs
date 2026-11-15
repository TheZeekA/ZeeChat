//! The Workspace: ordinary files on disk under `Documents\ZeeChat Workspace` that the agent creates
//! and edits. `workspace_files` is only an index; the disk is the truth. Every path the model or UI
//! hands us goes through `resolve`, which confines it to the Workspace root (and, for project chats,
//! to the project's folder).

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::files;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Scope {
    General,
    Project { id: String },
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Access {
    Read,
    Write,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum WriteMode {
    Create,
    Overwrite,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WsFile {
    pub id: String,
    pub project_id: Option<String>,
    pub rel_path: String,
    pub name: String,
    pub format: String,
    pub size: u64,
    pub mtime: i64,
    pub ext_modified: bool,
    pub has_source: bool,
    pub conversation_id: Option<String>,
    /// "agent" | "user"
    pub origin: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WsRead {
    pub file: WsFile,
    pub text: String,
    pub source: Option<String>,
}

// ---- root -----------------------------------------------------------------

/// `<base>\workspace` when a data-dir override is set (debug smoke tests), else
/// `<Documents>\ZeeChat Workspace`.
pub fn root_from(base: Option<PathBuf>, documents: PathBuf) -> PathBuf {
    match base {
        Some(base) => base.join("workspace"),
        None => documents.join("ZeeChat Workspace"),
    }
}

/// The Workspace root, created if missing (it may have been deleted while the app runs).
pub fn workspace_root(app: &tauri::AppHandle) -> AppResult<PathBuf> {
    use tauri::Manager;
    #[cfg(debug_assertions)]
    let base = std::env::var_os("ZEECHAT_DATA_DIR").filter(|d| !d.is_empty()).map(PathBuf::from);
    #[cfg(not(debug_assertions))]
    let base: Option<PathBuf> = None;
    let documents = match base {
        Some(_) => PathBuf::new(),
        None => app.path().document_dir().map_err(|e| AppError::io(e.to_string()))?,
    };
    let root = root_from(base, documents);
    std::fs::create_dir_all(&root)?;
    Ok(root)
}

// ---- names and paths ------------------------------------------------------

const RESERVED_STEMS: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2",
    "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

fn is_illegal_char(c: char) -> bool {
    matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control()
}

/// Windows treats `CON`, `con.txt`, `Nul .pdf`… as devices: the part before the first dot decides.
fn is_reserved(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ');
    RESERVED_STEMS.iter().any(|r| r.eq_ignore_ascii_case(stem))
}

/// Makes a model-supplied file name safe for Windows: illegal and control characters become `-`,
/// trailing dots and spaces go, device names get a `_` prefix. Unicode is kept.
pub fn sanitize_name(name: &str) -> AppResult<String> {
    let replaced: String = name.chars().map(|c| if is_illegal_char(c) { '-' } else { c }).collect();
    let trimmed = replaced.trim_end_matches(['.', ' ']);
    if trimmed.trim().is_empty() {
        return Err(AppError::io(format!("\"{name}\" is not a usable file name")));
    }
    Ok(if is_reserved(trimmed) { format!("_{trimmed}") } else { trimmed.to_string() })
}

/// Validates one path segment lexically. Rejects rather than repairs: a path that needs fixing
/// here is either hostile or ambiguous.
pub(crate) fn check_segment(seg: &str, whole: &str) -> AppResult<()> {
    let bad = |why: &str| Err(AppError::io(format!("invalid Workspace path \"{whole}\": {why}")));
    if seg.is_empty() {
        return bad("empty path segment");
    }
    if seg == "." || seg == ".." {
        return bad("'.' and '..' are not allowed");
    }
    if seg.chars().any(is_illegal_char) {
        return bad("contains a character Windows does not allow");
    }
    if seg.ends_with('.') || seg.ends_with(' ') {
        return bad("a name cannot end with a dot or space");
    }
    if is_reserved(seg) {
        return bad("uses a reserved Windows device name");
    }
    Ok(())
}

/// Splits a relative path (either slash) into validated segments.
fn split_rel(rel: &str) -> AppResult<Vec<String>> {
    let norm = rel.replace('\\', "/");
    if norm.is_empty() {
        return Err(AppError::io("a Workspace path is required"));
    }
    if norm.starts_with('/') {
        return Err(AppError::io(format!("invalid Workspace path \"{rel}\": absolute paths are not allowed")));
    }
    if norm.contains(':') {
        return Err(AppError::io(format!("invalid Workspace path \"{rel}\": ':' is not allowed")));
    }
    let segs: Vec<String> = norm.split('/').map(str::to_string).collect();
    for s in &segs {
        check_segment(s, rel)?;
    }
    Ok(segs)
}

fn project_folder(db: &Db, id: &str) -> AppResult<String> {
    use rusqlite::OptionalExtension;
    db.with(|c| Ok(c.query_row("SELECT folder FROM projects WHERE id = ?1", [id], |r| r.get::<_, String>(0)).optional()?))?
        .ok_or_else(|| AppError::io("project not found"))
}

/// Maps a scope-relative path to an absolute path under `root` and its `/`-separated Workspace
/// rel_path. Project scope is confined to the project's folder; General scope may read anywhere in
/// the Workspace but write only top-level files. Besides the lexical checks, the deepest existing
/// ancestor is canonicalized so a junction or symlink cannot lead outside the root.
pub fn resolve(root: &Path, db: &Db, scope: &Scope, rel: &str, access: Access) -> AppResult<(PathBuf, String)> {
    let mut segs = split_rel(rel)?;
    match scope {
        Scope::Project { id } => {
            let folder = project_folder(db, id)?;
            check_segment(&folder, &folder)?;
            if !root.join(&folder).is_dir() {
                return Err(AppError::io("project folder is missing"));
            }
            segs.insert(0, folder);
        }
        Scope::General => {
            if access == Access::Write && segs.len() != 1 {
                return Err(AppError::io(
                    "general chats can only create and edit files at the top level of the Workspace",
                ));
            }
        }
    }
    std::fs::create_dir_all(root)?;
    let full = segs.iter().fold(root.to_path_buf(), |p, s| p.join(s));
    let canon_root = root.canonicalize()?;
    let existing = full.ancestors().find(|p| p.symlink_metadata().is_ok()).unwrap_or(root);
    let canon = existing.canonicalize()?;
    if !full.starts_with(root) || !canon.starts_with(&canon_root) {
        return Err(AppError::io(format!("invalid Workspace path \"{rel}\": outside the Workspace")));
    }
    Ok((full, segs.join("/")))
}

/// `rel` if nothing is there yet, else `stem (2).ext`, `stem (3).ext`…
pub fn unique_rel(root: &Path, rel: &str) -> String {
    let (dir, name) = match rel.rsplit_once('/') {
        Some((d, n)) => (format!("{d}/"), n),
        None => (String::new(), rel),
    };
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
        _ => (name, String::new()),
    };
    let taken = |r: &str| root.join(r).symlink_metadata().is_ok();
    if !taken(rel) {
        return rel.to_string();
    }
    (2..)
        .map(|n| format!("{dir}{stem} ({n}){ext}"))
        .find(|r| !taken(r))
        .expect("unbounded range")
}

// ---- index rows -----------------------------------------------------------

const WS_COLS: &str = "id, project_id, rel_path, name, format, size, mtime, ext_modified, source IS NOT NULL, \
    conversation_id, origin, created_at, updated_at";

fn row_to_file(r: &rusqlite::Row) -> rusqlite::Result<WsFile> {
    Ok(WsFile {
        id: r.get(0)?,
        project_id: r.get(1)?,
        rel_path: r.get(2)?,
        name: r.get(3)?,
        format: r.get(4)?,
        size: r.get::<_, i64>(5)? as u64,
        mtime: r.get(6)?,
        ext_modified: r.get::<_, i64>(7)? != 0,
        has_source: r.get(8)?,
        conversation_id: r.get(9)?,
        origin: r.get(10)?,
        created_at: r.get(11)?,
        updated_at: r.get(12)?,
    })
}

fn get_row(db: &Db, rel: &str) -> AppResult<Option<WsFile>> {
    use rusqlite::OptionalExtension;
    db.with(|c| {
        Ok(c.query_row(&format!("SELECT {WS_COLS} FROM workspace_files WHERE rel_path = ?1"), [rel], row_to_file)
            .optional()?)
    })
}

pub(crate) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn file_name(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

fn format_of(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => e.to_lowercase(),
        _ => String::new(),
    }
}

fn disk_stats(path: &Path) -> AppResult<(u64, i64)> {
    let meta = std::fs::metadata(path)?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok((meta.len(), mtime))
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    format!("{:x}", sha2::Sha256::digest(bytes))
}

/// The project a Workspace rel_path belongs to: its first segment, when that is a project folder.
fn project_for_rel(db: &Db, scope: &Scope, rel: &str) -> AppResult<Option<String>> {
    if let Scope::Project { id } = scope {
        return Ok(Some(id.clone()));
    }
    let Some((first, _)) = rel.split_once('/') else { return Ok(None) };
    use rusqlite::OptionalExtension;
    db.with(|c| Ok(c.query_row("SELECT id FROM projects WHERE folder = ?1", [first], |r| r.get(0)).optional()?))
}

/// Returns the index row for an existing file, adding one (origin `user`) when the file was put
/// there by hand and the index has not caught up yet.
fn ensure_row(db: &Db, scope: &Scope, rel: &str, full: &Path) -> AppResult<WsFile> {
    if let Some(f) = get_row(db, rel)? {
        return Ok(f);
    }
    let (size, mtime) = disk_stats(full)?;
    let project_id = project_for_rel(db, scope, rel)?;
    let name = file_name(rel);
    let now = now_ms();
    db.with(|c| {
        c.execute(
            "INSERT INTO workspace_files (id, project_id, rel_path, name, format, size, mtime, rendered_hash, ext_modified, \
             conversation_id, origin, source, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, 0, NULL, 'user', NULL, ?8, ?8)",
            rusqlite::params![uuid::Uuid::new_v4().to_string(), project_id, rel, name, format_of(name), size as i64, mtime, now],
        )?;
        Ok(())
    })?;
    get_row(db, rel)?.ok_or_else(|| AppError::Db { message: "workspace row vanished".into() })
}

fn rendered_hash(db: &Db, id: &str) -> AppResult<Option<String>> {
    db.with(|c| Ok(c.query_row("SELECT rendered_hash FROM workspace_files WHERE id = ?1", [id], |r| r.get(0))?))
}

/// Re-checks an indexed file whose size or mtime changed on disk: re-hashes it, flags
/// `ext_modified` when it no longer matches what ZeeChat rendered (`hash`), and stores the new size
/// and mtime. Returns false, changing nothing, when the file cannot be read right now.
fn refresh_changed(db: &Db, id: &str, full: &Path, size: u64, mtime: i64, hash: Option<&str>, ext: i64) -> AppResult<bool> {
    let Ok(bytes) = std::fs::read(full) else { return Ok(false) };
    let ext_modified = match hash {
        Some(h) => (h != sha256_hex(&bytes)) as i64,
        None => ext,
    };
    db.with(|c| {
        c.execute(
            "UPDATE workspace_files SET size = ?2, mtime = ?3, ext_modified = ?4, updated_at = ?5 WHERE id = ?1",
            rusqlite::params![id, size as i64, mtime, ext_modified, now_ms()],
        )?;
        Ok(())
    })?;
    Ok(true)
}

/// Brings an index row up to date with the disk before it is trusted: a file edited by hand since
/// the last rescan is flagged `ext_modified` here rather than on the next rescan.
fn sync_row(db: &Db, file: WsFile, full: &Path) -> AppResult<WsFile> {
    let (size, mtime) = disk_stats(full)?;
    if file.size == size && file.mtime == mtime {
        return Ok(file);
    }
    let hash = rendered_hash(db, &file.id)?;
    refresh_changed(db, &file.id, full, size, mtime, hash.as_deref(), file.ext_modified as i64)?;
    get_row(db, &file.rel_path)?.ok_or_else(|| AppError::Db { message: "workspace row vanished".into() })
}

// ---- writes ---------------------------------------------------------------

/// Sharing violations (the file is open in Word/Excel) and permission errors get a message the
/// model and user can act on.
pub(crate) fn map_write_err(name: &str, e: std::io::Error) -> AppError {
    // 32 = ERROR_SHARING_VIOLATION, 33 = ERROR_LOCK_VIOLATION
    if e.kind() == std::io::ErrorKind::PermissionDenied || matches!(e.raw_os_error(), Some(32) | Some(33)) {
        AppError::io(format!("{name} is open in another app; close it and try again"))
    } else {
        AppError::from(e)
    }
}

/// Creates a new file at `rel` (resolved to `full`), or at `stem (2).ext`… when that name is taken,
/// and fills it with `fill`. `create_new` makes the never-overwrite rule hold even if another
/// writer races us. A failed fill removes the half-written file. Returns the rel_path and path used.
fn create_unique(
    root: &Path,
    full: &Path,
    rel: &str,
    mut fill: impl FnMut(&mut std::fs::File) -> std::io::Result<()>,
) -> AppResult<(String, PathBuf)> {
    if let Some(parent) = full.parent() {
        std::fs::create_dir_all(parent)?;
    }
    loop {
        let rel = unique_rel(root, rel);
        let full = root.join(&rel);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&full) {
            Ok(mut f) => {
                if let Err(e) = fill(&mut f).and_then(|_| f.sync_all()) {
                    drop(f);
                    let _ = std::fs::remove_file(&full);
                    return Err(map_write_err(file_name(&rel), e));
                }
                return Ok((rel, full));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(map_write_err(file_name(&rel), e)),
        }
    }
}

/// What a newly created file's index row records besides its path and disk stats.
struct NewRow {
    /// Hash of the bytes ZeeChat rendered (agent files); `None` for the user's own files.
    rendered_hash: Option<String>,
    conversation_id: Option<String>,
    /// "agent" | "user"
    origin: &'static str,
    source: Option<String>,
}

/// Indexes a file just created at `rel`. If the row cannot be written, the file is removed again.
fn insert_created(db: &Db, scope: &Scope, rel: &str, full: &Path, row: NewRow) -> AppResult<WsFile> {
    let inserted = (|| {
        let (size, mtime) = disk_stats(full)?;
        let project_id = project_for_rel(db, scope, rel)?;
        let name = file_name(rel).to_string();
        db.tx(|c| {
            // A row whose file is gone is stale (the disk is the truth); the new file replaces it.
            c.execute("DELETE FROM workspace_files WHERE rel_path = ?1", [rel])?;
            c.execute(
                "INSERT INTO workspace_files (id, project_id, rel_path, name, format, size, mtime, rendered_hash, \
                 ext_modified, conversation_id, origin, source, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0, ?9, ?10, ?11, ?12, ?12)",
                rusqlite::params![
                    uuid::Uuid::new_v4().to_string(),
                    project_id,
                    rel,
                    name,
                    format_of(&name),
                    size as i64,
                    mtime,
                    row.rendered_hash,
                    row.conversation_id,
                    row.origin,
                    row.source,
                    now_ms()
                ],
            )?;
            Ok(())
        })
    })();
    if let Err(e) = inserted {
        let _ = std::fs::remove_file(full);
        return Err(e);
    }
    get_row(db, rel)?.ok_or_else(|| AppError::Db { message: "workspace row vanished".into() })
}

/// Copies files from anywhere on disk into a project's folder (the user's "Add files"). Each copy
/// gets a unique name (never overwrites) and an index row with origin `user`. The originals are
/// left where they are. Every path is checked first (it exists, is a file, has a usable name): if any
/// fails, nothing is copied and the error lists them all. A copy that still fails midway (say, a disk
/// error) stops there; the ones before it stay.
pub fn import_files(root: &Path, db: &Db, project_id: &str, paths: &[String]) -> AppResult<Vec<WsFile>> {
    let scope = Scope::Project { id: project_id.to_string() };
    let mut checked = Vec::with_capacity(paths.len());
    let mut bad = Vec::new();
    for path in paths {
        let src = Path::new(path);
        let shown = src.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| path.clone());
        match std::fs::metadata(src) {
            Err(_) => bad.push(format!("{shown} (not found)")),
            Ok(m) if m.is_dir() => bad.push(format!("{shown} (a folder)")),
            Ok(m) if !m.is_file() => bad.push(format!("{shown} (not a file)")),
            Ok(_) => match sanitize_name(&shown) {
                Ok(name) => checked.push((src, name)),
                Err(_) => bad.push(format!("{shown} (unusable name)")),
            },
        }
    }
    if !bad.is_empty() {
        return Err(AppError::io(format!("only files can be added; nothing was added: {}", bad.join(", "))));
    }
    let mut out = Vec::with_capacity(checked.len());
    for (src, name) in checked {
        let (full, rel) = resolve(root, db, &scope, &name, Access::Write)?;
        let (rel, full) = create_unique(root, &full, &rel, |f| {
            let mut from = std::fs::File::open(src)?;
            std::io::copy(&mut from, f).map(|_| ())
        })?;
        let row = NewRow { rendered_hash: None, conversation_id: None, origin: "user", source: None };
        out.push(insert_created(db, &scope, &rel, &full, row)?);
    }
    Ok(out)
}

/// `Create` never overwrites (collisions get ` (2)`…); `Overwrite` replaces an existing file in
/// place. The disk is written first and the index row updated only after the write succeeded.
#[allow(clippy::too_many_arguments)]
pub fn write_file(
    root: &Path,
    db: &Db,
    scope: &Scope,
    path: &str,
    bytes: &[u8],
    mode: WriteMode,
    source: Option<String>,
    conversation_id: Option<String>,
) -> AppResult<WsFile> {
    use std::io::Write;
    std::fs::create_dir_all(root)?;
    // Repair the file name (the model's choice); leave any directory part to `resolve` to judge.
    let norm = path.replace('\\', "/");
    let cleaned = match norm.rsplit_once('/') {
        Some((dir, name)) => format!("{dir}/{}", sanitize_name(name)?),
        None => sanitize_name(&norm)?,
    };
    let (full, rel) = resolve(root, db, scope, &cleaned, Access::Write)?;
    let hash = sha256_hex(bytes);
    let now = now_ms();

    match mode {
        WriteMode::Create => {
            let (rel, full) = create_unique(root, &full, &rel, |f| f.write_all(bytes))?;
            let row = NewRow { rendered_hash: Some(hash), conversation_id, origin: "agent", source };
            insert_created(db, scope, &rel, &full, row)
        }
        WriteMode::Overwrite => {
            let name = file_name(&rel).to_string();
            if !full.is_file() {
                return Err(AppError::io(format!("{name} does not exist in the Workspace")));
            }
            let row = ensure_row(db, scope, &rel, &full)?;
            // Never overwrite hand edits: a file ZeeChat rendered must still be exactly what it wrote.
            if let Some(h) = rendered_hash(db, &row.id)? {
                let current = std::fs::read(&full).map_err(|e| map_write_err(&name, e))?;
                if sha256_hex(&current) != h {
                    return Err(AppError::io(format!("{name} was changed outside ZeeChat")));
                }
            }
            // Opening for write fails before truncating when the file is locked or read-only.
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&full)
                .map_err(|e| map_write_err(&name, e))?;
            f.write_all(bytes).and_then(|_| f.sync_all()).map_err(|e| map_write_err(&name, e))?;
            drop(f);
            let (size, mtime) = disk_stats(&full)?;
            db.with(|c| {
                c.execute(
                    "UPDATE workspace_files SET size = ?2, mtime = ?3, rendered_hash = ?4, ext_modified = 0, source = ?5, \
                     updated_at = ?6 WHERE rel_path = ?1",
                    rusqlite::params![rel, size as i64, mtime, hash, source, now],
                )?;
                Ok(())
            })?;
            get_row(db, &rel)?.ok_or_else(|| AppError::Db { message: "workspace row vanished".into() })
        }
    }
}

// ---- reads ----------------------------------------------------------------

/// A chat outside a project reads only top-level files: every Workspace folder is (or becomes, at the
/// next rescan) a project, and a project's files stay inside that project's chats. Only the chat-tool
/// reads use this; the Workspace screen's rename/delete resolve project files with General scope.
fn general_read_guard(scope: &Scope, path: &str) -> AppResult<()> {
    if !matches!(scope, Scope::General) {
        return Ok(());
    }
    let mut segs = path.split(['/', '\\']).filter(|s| !s.is_empty());
    let first = segs.next().unwrap_or_default();
    if segs.next().is_some() {
        return Err(AppError::io(format!("that file is in the project \"{first}\"; open it from that project's chats")));
    }
    Ok(())
}

fn existing_file(root: &Path, db: &Db, scope: &Scope, path: &str) -> AppResult<(PathBuf, String)> {
    let (full, rel) = resolve(root, db, scope, path, Access::Read)?;
    if !full.is_file() {
        return Err(AppError::io(format!("{path} was not found in the Workspace")));
    }
    Ok((full, rel))
}

/// A file's index row plus its text (documents, sheets and slides as plain text; images as "(image)").
/// When the file has a current stored source (generated and not edited since), that source is what
/// callers use, so the file is not extracted: `text` is the source too. This also keeps a generated
/// file readable when its rendered bytes cannot be extracted.
pub fn read_file(root: &Path, db: &Db, scope: &Scope, path: &str) -> AppResult<WsRead> {
    general_read_guard(scope, path)?;
    let (full, rel) = existing_file(root, db, scope, path)?;
    let file = sync_row(db, ensure_row(db, scope, &rel, &full)?, &full)?;
    // A hand-edited file's stored source is stale: the disk is the truth.
    let source = if file.ext_modified {
        None
    } else {
        db.with(|c| {
            Ok(c.query_row("SELECT source FROM workspace_files WHERE id = ?1", [&file.id], |r| r.get::<_, Option<String>>(0))?)
        })?
    };
    let text = match &source {
        Some(s) => s.clone(),
        None => match files::extract(&full.to_string_lossy())? {
            files::Extracted::Image { .. } => "(image)".to_string(),
            files::Extracted::File { text, .. } => text,
        },
    };
    Ok(WsRead { file, text, source })
}

/// A file's raw bytes, base64-encoded.
pub fn read_bytes(root: &Path, db: &Db, scope: &Scope, path: &str) -> AppResult<String> {
    use base64::Engine;
    general_read_guard(scope, path)?;
    let (full, _) = existing_file(root, db, scope, path)?;
    files::ensure_attachment_size(std::fs::metadata(&full)?.len())?;
    Ok(base64::engine::general_purpose::STANDARD.encode(std::fs::read(&full)?))
}

/// Index rows: all of them (`None`), the top-level files (General), or one project's files.
pub fn list_files(db: &Db, scope: Option<&Scope>) -> AppResult<Vec<WsFile>> {
    let (filter, arg) = match scope {
        None => ("", None),
        Some(Scope::General) => ("WHERE project_id IS NULL", None),
        Some(Scope::Project { id }) => ("WHERE project_id = ?1", Some(id.clone())),
    };
    db.with(|c| {
        let mut st = c.prepare(&format!("SELECT {WS_COLS} FROM workspace_files {filter} ORDER BY updated_at DESC"))?;
        let rows = match &arg {
            Some(id) => st.query_map([id], row_to_file)?.collect::<Result<Vec<_>, _>>()?,
            None => st.query_map([], row_to_file)?.collect::<Result<Vec<_>, _>>()?,
        };
        Ok(rows)
    })
}

// ---- commands -------------------------------------------------------------

/// Runs disk work off the async runtime with the Workspace root (recreated if deleted) and the DB.
pub(crate) async fn blocking<T: Send + 'static>(
    app: tauri::AppHandle,
    f: impl FnOnce(&Path, &Db) -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let root = workspace_root(&app)?;
        let db = app.state::<Db>();
        f(&root, &db)
    })
    .await
    .map_err(|e| AppError::io(e.to_string()))?
}

#[tauri::command]
pub fn workspace_root_path(app: tauri::AppHandle) -> AppResult<String> {
    Ok(workspace_root(&app)?.to_string_lossy().to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn workspace_write(
    app: tauri::AppHandle,
    scope: Scope,
    path: String,
    data_b64: String,
    mode: WriteMode,
    source: Option<String>,
    conversation_id: Option<String>,
) -> AppResult<WsFile> {
    blocking(app, move |root, db| {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data_b64.as_bytes())
            .map_err(|e| AppError::parse(format!("bad base64: {e}")))?;
        write_file(root, db, &scope, &path, &bytes, mode, source, conversation_id)
    })
    .await
}

/// Copies the user's files (absolute paths from the file dialog or a drop) into a project's folder.
#[tauri::command]
pub async fn workspace_import(app: tauri::AppHandle, project_id: String, paths: Vec<String>) -> AppResult<Vec<WsFile>> {
    blocking(app, move |root, db| import_files(root, db, &project_id, &paths)).await
}

#[tauri::command]
pub async fn workspace_read(app: tauri::AppHandle, scope: Scope, path: String) -> AppResult<WsRead> {
    blocking(app, move |root, db| read_file(root, db, &scope, &path)).await
}

#[tauri::command]
pub async fn workspace_read_bytes(app: tauri::AppHandle, scope: Scope, path: String) -> AppResult<String> {
    blocking(app, move |root, db| read_bytes(root, db, &scope, &path)).await
}

#[tauri::command]
pub fn workspace_list(db: tauri::State<'_, Db>, scope: Option<Scope>) -> AppResult<Vec<WsFile>> {
    list_files(&db, scope.as_ref())
}

// ---- rescan ---------------------------------------------------------------

/// Adds a `projects` row for a folder that exists on disk. Shared with the projects module.
pub(crate) fn insert_project_row(conn: &rusqlite::Connection, name: &str, folder: &str) -> AppResult<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    conn.execute(
        "INSERT INTO projects (id, name, folder, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
        rusqlite::params![id, name, folder, now],
    )?;
    Ok(id)
}

/// Office lock files, thumbnail caches, and anything the OS marks hidden or system are not user files.
fn is_ignored_entry(name: &str, meta: &std::fs::Metadata) -> bool {
    let lower = name.to_lowercase();
    if lower == "desktop.ini" || lower == "thumbs.db" || lower == ".ds_store" || lower.starts_with("~$") {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // 0x2 hidden, 0x4 system
        if meta.file_attributes() & 0x6 != 0 {
            return true;
        }
    }
    #[cfg(not(windows))]
    let _ = meta;
    false
}

/// Symlinks and junctions are never followed: they could point outside the Workspace. On Windows,
/// std reports `is_symlink` only for name-surrogate reparse points (symlinks, junctions), so other
/// reparse points such as OneDrive Files-On-Demand placeholders are walked like ordinary files;
/// `resolve` still canonicalizes every path it hands out.
fn is_link(meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

/// Every regular file under `dir`, as `/`-joined rel paths prefixed with `prefix`. Directories that
/// exist but cannot be listed go in `unreadable`: what is inside them is unknown, not gone.
fn walk_files(dir: &Path, prefix: &str, out: &mut Vec<String>, unreadable: &mut Vec<String>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        unreadable.push(prefix.to_string());
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(meta) = entry.path().symlink_metadata() else { continue };
        if is_link(&meta) || is_ignored_entry(&name, &meta) {
            continue;
        }
        let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
        if meta.is_dir() {
            walk_files(&entry.path(), &rel, out, unreadable);
        } else if meta.is_file() {
            out.push(rel);
        }
    }
}

/// True only when the disk positively says the file is not there (NotFound) and it is not inside a
/// folder we failed to list. Any other error (locked, access denied) means "unknown": keep the row.
fn is_gone(root: &Path, rel: &str, unreadable: &[String]) -> bool {
    let lower = rel.to_lowercase();
    if unreadable.iter().any(|u| lower.starts_with(&format!("{}/", u.to_lowercase()))) {
        return false;
    }
    let full = rel.split('/').fold(root.to_path_buf(), |p, s| p.join(s));
    matches!(full.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

/// Reconciles the index with the disk: new files are indexed (origin `user`), top-level folders
/// become projects, vanished files lose their row, and files whose size or mtime changed are
/// re-hashed so a hand-edited generated file is flagged `ext_modified`. `Some(General)` covers
/// root-level files only; `Some(Project)` only that project's folder.
pub fn rescan(root: &Path, db: &Db, scope: Option<&Scope>) -> AppResult<Vec<WsFile>> {
    use std::collections::{HashMap, HashSet};
    std::fs::create_dir_all(root)?;
    // (rel_path, project_id) for every file found in scope
    let mut found: Vec<(String, Option<String>)> = Vec::new();
    let mut unreadable: Vec<String> = Vec::new(); // folders whose contents could not be listed

    let mut top: Vec<(String, bool)> = Vec::new(); // (name, is_dir)
    for entry in std::fs::read_dir(root)?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Ok(meta) = entry.path().symlink_metadata() else { continue };
        if is_link(&meta) || is_ignored_entry(&name, &meta) {
            continue;
        }
        if meta.is_dir() || meta.is_file() {
            top.push((name, meta.is_dir()));
        }
    }
    for (name, is_dir) in top {
        if !is_dir {
            if !matches!(scope, Some(Scope::Project { .. })) {
                found.push((name, None));
            }
            continue;
        }
        if matches!(scope, Some(Scope::General)) {
            continue;
        }
        use rusqlite::OptionalExtension;
        let existing: Option<String> =
            db.with(|c| Ok(c.query_row("SELECT id FROM projects WHERE folder = ?1", [&name], |r| r.get(0)).optional()?))?;
        let project_id = match (existing, scope) {
            (Some(id), _) => id,
            (None, Some(_)) => continue, // a project-scoped rescan never invents projects
            (None, None) => db.with(|c| insert_project_row(c, &name, &name))?,
        };
        if let Some(Scope::Project { id }) = scope {
            if *id != project_id {
                continue;
            }
        }
        let mut files = Vec::new();
        walk_files(&root.join(&name), &name, &mut files, &mut unreadable);
        found.extend(files.into_iter().map(|rel| (rel, Some(project_id.clone()))));
    }

    let (filter, arg) = match scope {
        None => ("", None),
        Some(Scope::General) => ("WHERE project_id IS NULL", None),
        Some(Scope::Project { id }) => ("WHERE project_id = ?1", Some(id.clone())),
    };
    // id, rel, size, mtime, hash, ext_modified, project_id
    type Indexed = (String, String, i64, i64, Option<String>, i64, Option<String>);
    let indexed: Vec<Indexed> = db.with(|c| {
        let mut st = c.prepare(&format!(
            "SELECT id, rel_path, size, mtime, rendered_hash, ext_modified, project_id FROM workspace_files {filter}"
        ))?;
        let map =
            |r: &rusqlite::Row| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?));
        Ok(match &arg {
            Some(id) => st.query_map([id], map)?.collect::<Result<Vec<_>, _>>()?,
            None => st.query_map([], map)?.collect::<Result<Vec<_>, _>>()?,
        })
    })?;
    // rel_path is NOCASE-unique, so match case-insensitively
    let mut by_rel: HashMap<String, Indexed> = indexed.into_iter().map(|row| (row.1.to_lowercase(), row)).collect();
    let mut seen: HashSet<String> = HashSet::new();

    for (rel, project_id) in found {
        let full = rel.split('/').fold(root.to_path_buf(), |p, s| p.join(s));
        // seen first: a file that cannot be stat'd right now is unknown, not gone
        seen.insert(rel.to_lowercase());
        let Ok((size, mtime)) = disk_stats(&full) else { continue };
        match by_rel.remove(&rel.to_lowercase()) {
            None => {
                let name = file_name(&rel);
                let now = now_ms();
                db.with(|c| {
                    let added = c.execute(
                        "INSERT OR IGNORE INTO workspace_files (id, project_id, rel_path, name, format, size, mtime, \
                         rendered_hash, ext_modified, conversation_id, origin, source, created_at, updated_at) \
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, 0, NULL, 'user', NULL, ?8, ?8)",
                        rusqlite::params![uuid::Uuid::new_v4().to_string(), project_id, rel, name, format_of(name), size as i64, mtime, now],
                    )?;
                    // Already indexed outside this scan's filter: the folder it sits in decides its project.
                    if added == 0 {
                        c.execute(
                            "UPDATE workspace_files SET project_id = ?2, updated_at = ?3 WHERE rel_path = ?1 AND project_id IS NOT ?2",
                            rusqlite::params![rel, project_id, now],
                        )?;
                    }
                    Ok(())
                })?;
            }
            Some((id, _, old_size, old_mtime, hash, ext, old_project)) => {
                if old_project != project_id {
                    db.with(|c| {
                        c.execute(
                            "UPDATE workspace_files SET project_id = ?2, updated_at = ?3 WHERE id = ?1",
                            rusqlite::params![id, project_id, now_ms()],
                        )?;
                        Ok(())
                    })?;
                }
                if old_size != size as i64 || old_mtime != mtime {
                    // An unreadable file is left as it is until the next check.
                    refresh_changed(db, &id, &full, size, mtime, hash.as_deref(), ext)?;
                }
            }
        }
    }

    // Unmatched rows lose their row only if the disk confirms the file is gone. The walk and the
    // index read are not atomic (a concurrent write may land between them), so re-check each one.
    let gone: Vec<String> = by_rel
        .into_values()
        .filter(|row| !seen.contains(&row.1.to_lowercase()) && is_gone(root, &row.1, &unreadable))
        .map(|row| row.0)
        .collect();
    if !gone.is_empty() {
        db.tx(|c| {
            for id in &gone {
                c.execute("DELETE FROM workspace_files WHERE id = ?1", [id])?;
            }
            Ok(())
        })?;
    }
    list_files(db, scope)
}

// ---- by-id operations -----------------------------------------------------

fn file_by_id(db: &Db, id: &str) -> AppResult<WsFile> {
    use rusqlite::OptionalExtension;
    db.with(|c| Ok(c.query_row(&format!("SELECT {WS_COLS} FROM workspace_files WHERE id = ?1"), [id], row_to_file).optional()?))?
        .ok_or_else(|| AppError::io("that file is not in the Workspace index"))
}

/// The row and absolute path for an id; a clear error when the file has since disappeared.
fn existing_by_id(root: &Path, db: &Db, id: &str) -> AppResult<(WsFile, PathBuf)> {
    let file = file_by_id(db, id)?;
    let (full, _) = resolve(root, db, &Scope::General, &file.rel_path, Access::Read)?;
    if !full.is_file() {
        return Err(AppError::io(format!("{} no longer exists", file.name)));
    }
    Ok((file, full))
}

/// Renames a file in place: the name is sanitized and the extension kept. Never overwrites.
pub fn rename_file(root: &Path, db: &Db, id: &str, new_name: &str) -> AppResult<WsFile> {
    let (file, full) = existing_by_id(root, db, id)?;
    let mut name = sanitize_name(new_name.trim())?;
    if !file.format.is_empty() && !name.to_lowercase().ends_with(&format!(".{}", file.format)) {
        name = format!("{name}.{}", file.format);
    }
    let name = sanitize_name(&name)?;
    let rel = match file.rel_path.rsplit_once('/') {
        Some((dir, _)) => format!("{dir}/{name}"),
        None => name.clone(),
    };
    let (target, rel) = resolve(root, db, &Scope::General, &rel, Access::Read)?;
    // a case-only rename targets the same file, so only refuse a different existing one
    if target.symlink_metadata().is_ok() && !file.rel_path.eq_ignore_ascii_case(&rel) {
        return Err(AppError::io(format!("{name} already exists in this folder")));
    }
    std::fs::rename(&full, &target).map_err(|e| map_write_err(&file.name, e))?;
    db.with(|c| {
        c.execute(
            "UPDATE workspace_files SET rel_path = ?2, name = ?3, updated_at = ?4 WHERE id = ?1",
            rusqlite::params![id, rel, name, now_ms()],
        )?;
        Ok(())
    })?;
    file_by_id(db, id)
}

/// Sends the file to the Recycle Bin and drops its row. A file that is already gone just loses its row.
pub fn trash_file(root: &Path, db: &Db, id: &str) -> AppResult<()> {
    let file = file_by_id(db, id)?;
    let (full, _) = resolve(root, db, &Scope::General, &file.rel_path, Access::Read)?;
    if full.symlink_metadata().is_ok() {
        trash::delete(&full).map_err(|e| map_write_err(&file.name, std::io::Error::other(e.to_string())))?;
    }
    db.with(|c| {
        c.execute("DELETE FROM workspace_files WHERE id = ?1", [id])?;
        Ok(())
    })
}

#[tauri::command]
pub async fn workspace_rescan(app: tauri::AppHandle, scope: Option<Scope>) -> AppResult<Vec<WsFile>> {
    blocking(app, move |root, db| rescan(root, db, scope.as_ref())).await
}

/// Extensions Windows would run rather than show. Clicking one opens it in Notepad instead, whoever
/// made it: a script the model wrote must never execute from a click.
const RUNNABLE_EXTS: [&str; 22] = [
    "bat", "cmd", "com", "exe", "js", "jse", "vbs", "vbe", "wsf", "wsh", "ps1", "psm1", "py", "pyw", "sh", "pl", "rb",
    "hta", "msi", "lnk", "scr", "reg",
];

fn opens_as_text(name: &str) -> bool {
    let ext = format_of(name);
    RUNNABLE_EXTS.contains(&ext.as_str())
}

#[tauri::command]
pub async fn workspace_open(app: tauri::AppHandle, id: String) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let (file, full) = blocking(app.clone(), move |root, db| existing_by_id(root, db, &id)).await?;
    let opener = app.opener();
    if opens_as_text(&file.name) {
        // No shell: Notepad gets the path as its one argument. If it cannot start, show the file instead.
        if std::process::Command::new("notepad.exe").arg(&full).spawn().is_ok() {
            return Ok(());
        }
        return opener.reveal_item_in_dir(&full).map_err(|e| AppError::io(e.to_string()));
    }
    opener.open_path(full.to_string_lossy(), None::<&str>).map_err(|e| AppError::io(e.to_string()))
}

/// What to reveal: a file (selected in its folder), a project folder (which must exist), or the
/// Workspace root (recreated if deleted). The bool is true for a file.
fn reveal_target(root: &Path, db: &Db, id: Option<&str>, project_id: Option<&str>) -> AppResult<(PathBuf, bool)> {
    match (id, project_id) {
        (Some(id), _) => Ok((existing_by_id(root, db, id)?.1, true)),
        (None, Some(pid)) => {
            let folder = project_folder(db, pid)?;
            check_segment(&folder, &folder)?;
            let dir = root.join(folder);
            if !dir.is_dir() {
                return Err(AppError::io("project folder is missing"));
            }
            Ok((dir, false))
        }
        (None, None) => {
            std::fs::create_dir_all(root)?;
            Ok((root.to_path_buf(), false))
        }
    }
}

#[tauri::command]
pub async fn workspace_reveal(app: tauri::AppHandle, id: Option<String>, project_id: Option<String>) -> AppResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let (full, is_file) =
        blocking(app.clone(), move |root, db| reveal_target(root, db, id.as_deref(), project_id.as_deref())).await?;
    let opener = app.opener();
    if is_file {
        opener.reveal_item_in_dir(&full)
    } else {
        opener.open_path(full.to_string_lossy(), None::<&str>)
    }
    .map_err(|e| AppError::io(e.to_string()))
}

#[tauri::command]
pub async fn workspace_rename(app: tauri::AppHandle, id: String, new_name: String) -> AppResult<WsFile> {
    blocking(app, move |root, db| rename_file(root, db, &id, &new_name)).await
}

#[tauri::command]
pub async fn workspace_trash(app: tauri::AppHandle, id: String) -> AppResult<()> {
    blocking(app, move |root, db| trash_file(root, db, &id)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, PathBuf, Db) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ZeeChat Workspace");
        std::fs::create_dir_all(&root).unwrap();
        (dir, root, Db::open_in_memory().unwrap())
    }

    fn add_project(db: &Db, root: &Path, id: &str, folder: &str) {
        db.with(|c| {
            c.execute(
                "INSERT INTO projects (id, name, folder, created_at, updated_at) VALUES (?1, ?2, ?2, 1, 1)",
                rusqlite::params![id, folder],
            )?;
            Ok(())
        })
        .unwrap();
        std::fs::create_dir_all(root.join(folder)).unwrap();
    }

    fn row_hash(db: &Db, rel: &str) -> (Option<String>, i64, i64) {
        db.with(|c| {
            Ok(c.query_row(
                "SELECT rendered_hash, ext_modified, size FROM workspace_files WHERE rel_path = ?1",
                [rel],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?)
        })
        .unwrap()
    }

    #[test]
    fn root_from_honours_base_override() {
        let docs = PathBuf::from(r"C:\Users\x\Documents");
        assert_eq!(root_from(None, docs.clone()), docs.join("ZeeChat Workspace"));
        assert_eq!(root_from(Some(PathBuf::from(r"D:\tmp")), docs), PathBuf::from(r"D:\tmp").join("workspace"));
    }

    #[test]
    fn sanitize_rejects_and_fixes_names() {
        assert_eq!(sanitize_name("CON.pdf").unwrap(), "_CON.pdf");
        assert_eq!(sanitize_name("lpt9").unwrap(), "_lpt9");
        assert_eq!(sanitize_name("a<b>.docx").unwrap(), "a-b-.docx");
        assert_eq!(sanitize_name("x:y|z?.md").unwrap(), "x-y-z-.md");
        assert_eq!(sanitize_name("tab\there.txt").unwrap(), "tab-here.txt");
        assert_eq!(sanitize_name("notes. . ").unwrap(), "notes");
        assert!(sanitize_name("  ").is_err());
        assert!(sanitize_name("..").is_err());
        assert_eq!(sanitize_name("Māori report.pdf").unwrap(), "Māori report.pdf");
        assert_eq!(sanitize_name("報告.docx").unwrap(), "報告.docx");
        assert_eq!(sanitize_name("CONTRACT.pdf").unwrap(), "CONTRACT.pdf");
    }

    #[test]
    fn resolve_confines_scopes() {
        let (_d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        add_project(&db, &root, "p2", "Other");
        let proj = Scope::Project { id: "p1".into() };

        assert!(resolve(&root, &db, &Scope::General, "Proj/x.md", Access::Write).is_err());
        let (p, rel) = resolve(&root, &db, &Scope::General, "Proj/x.md", Access::Read).unwrap();
        assert_eq!(rel, "Proj/x.md");
        assert_eq!(p, root.join("Proj").join("x.md"));
        let (_, rel) = resolve(&root, &db, &Scope::General, r"Proj\x.md", Access::Read).unwrap();
        assert_eq!(rel, "Proj/x.md");
        assert!(resolve(&root, &db, &proj, "../Other/x.md", Access::Read).is_err());
        assert!(resolve(&root, &db, &proj, r"..\Other\x.md", Access::Read).is_err());
        assert!(resolve(&root, &db, &proj, "sub/../../Other/x.md", Access::Read).is_err());
        let (p, rel) = resolve(&root, &db, &proj, "sub/x.md", Access::Write).unwrap();
        assert_eq!(rel, "Proj/sub/x.md");
        assert_eq!(p, root.join("Proj").join("sub").join("x.md"));

        for bad in [r"C:\x", "C:x", "a:b", "x.md:stream", "/etc/x", r"\x", r"\\server\share\x", "", ".", "a//b", "CON", "nul.txt", "x. "] {
            assert!(resolve(&root, &db, &Scope::General, bad, Access::Read).is_err(), "{bad:?} must be rejected");
            assert!(resolve(&root, &db, &proj, bad, Access::Write).is_err(), "{bad:?} must be rejected");
        }

        assert!(resolve(&root, &db, &Scope::Project { id: "nope".into() }, "x.md", Access::Read).is_err());
        std::fs::remove_dir(root.join("Other")).unwrap();
        let err = resolve(&root, &db, &Scope::Project { id: "p2".into() }, "x.md", Access::Read).unwrap_err();
        assert_eq!(err.to_string(), "project folder is missing");
    }

    #[test]
    fn unique_rel_suffixes_before_extension() {
        let (_d, root, _db) = setup();
        assert_eq!(unique_rel(&root, "r.pdf"), "r.pdf");
        std::fs::write(root.join("r.pdf"), b"x").unwrap();
        assert_eq!(unique_rel(&root, "r.pdf"), "r (2).pdf");
        std::fs::write(root.join("r (2).pdf"), b"x").unwrap();
        assert_eq!(unique_rel(&root, "r.pdf"), "r (3).pdf");
        std::fs::write(root.join("README"), b"x").unwrap();
        assert_eq!(unique_rel(&root, "README"), "README (2)");
    }

    #[test]
    fn create_never_overwrites() {
        let (_d, root, db) = setup();
        let a = write_file(&root, &db, &Scope::General, "r.pdf", b"one", WriteMode::Create, None, None).unwrap();
        let b = write_file(&root, &db, &Scope::General, "r.pdf", b"two", WriteMode::Create, Some("# md".into()), None).unwrap();
        assert_eq!(a.rel_path, "r.pdf");
        assert_eq!(b.rel_path, "r (2).pdf");
        assert_eq!(b.name, "r (2).pdf");
        assert_eq!(b.format, "pdf");
        assert_eq!(b.origin, "agent");
        assert!(b.has_source && !a.has_source);
        assert_eq!(std::fs::read(root.join("r.pdf")).unwrap(), b"one");
        assert_eq!(std::fs::read(root.join("r (2).pdf")).unwrap(), b"two");
        // unsafe names are sanitized, project files land in the project folder
        let c = write_file(&root, &db, &Scope::General, "CON.pdf", b"x", WriteMode::Create, None, None).unwrap();
        assert_eq!(c.rel_path, "_CON.pdf");
        add_project(&db, &root, "p1", "Proj");
        let p = write_file(&root, &db, &Scope::Project { id: "p1".into() }, "notes.md", b"x", WriteMode::Create, None, None).unwrap();
        assert_eq!(p.rel_path, "Proj/notes.md");
        assert_eq!(p.project_id.as_deref(), Some("p1"));
        assert!(root.join("Proj").join("notes.md").is_file());
    }

    #[test]
    fn overwrite_updates_hash_and_clears_ext_modified() {
        let (_d, root, db) = setup();
        write_file(&root, &db, &Scope::General, "a.md", b"one", WriteMode::Create, None, None).unwrap();
        let (h1, _, _) = row_hash(&db, "a.md");
        db.with(|c| {
            c.execute("UPDATE workspace_files SET ext_modified = 1", [])?;
            Ok(())
        })
        .unwrap();
        let f = write_file(&root, &db, &Scope::General, "a.md", b"second", WriteMode::Overwrite, None, None).unwrap();
        let (h2, ext, size) = row_hash(&db, "a.md");
        assert_ne!(h1, h2);
        // sha256("second")
        assert_eq!(h2.as_deref(), Some("16367aacb67a4a017c8da8ab95682ccb390863780f7114dda0a0e0c55644c7c4"));
        assert_eq!(ext, 0);
        assert_eq!(size, 6);
        assert!(!f.ext_modified);
        assert_eq!(std::fs::read(root.join("a.md")).unwrap(), b"second");
        assert!(write_file(&root, &db, &Scope::General, "missing.md", b"x", WriteMode::Overwrite, None, None).is_err());
    }

    #[test]
    fn read_flags_a_hand_edited_file_without_rescan_and_hides_its_stale_source() {
        let (_d, root, db) = setup();
        write_file(&root, &db, &Scope::General, "a.md", b"one", WriteMode::Create, Some("# One".into()), None).unwrap();
        assert_eq!(read_file(&root, &db, &Scope::General, "a.md").unwrap().source.as_deref(), Some("# One"));
        std::fs::write(root.join("a.md"), b"edited by the user").unwrap();
        let r = read_file(&root, &db, &Scope::General, "a.md").unwrap();
        assert!(r.file.ext_modified);
        assert_eq!(r.file.size, 18);
        assert_eq!(r.source, None);
        assert_eq!(r.text, "edited by the user");
        assert_eq!(row_hash(&db, "a.md").1, 1);
    }

    #[test]
    fn read_leaves_unchanged_and_user_files_unflagged() {
        let (_d, root, db) = setup();
        write_file(&root, &db, &Scope::General, "a.md", b"one", WriteMode::Create, Some("src".into()), None).unwrap();
        assert!(!read_file(&root, &db, &Scope::General, "a.md").unwrap().file.ext_modified);
        // a user file (no rendered hash) that changes is just re-indexed
        std::fs::write(root.join("u.txt"), b"mine").unwrap();
        read_file(&root, &db, &Scope::General, "u.txt").unwrap();
        std::fs::write(root.join("u.txt"), b"mine, longer").unwrap();
        let r = read_file(&root, &db, &Scope::General, "u.txt").unwrap();
        assert!(!r.file.ext_modified);
        assert_eq!(r.file.size, 12);
    }

    #[test]
    fn overwrite_refuses_a_file_changed_outside_zeechat() {
        let (_d, root, db) = setup();
        write_file(&root, &db, &Scope::General, "a.md", b"one", WriteMode::Create, Some("src".into()), None).unwrap();
        std::fs::write(root.join("a.md"), b"edited by the user").unwrap();
        // no rescan or read in between
        let e = write_file(&root, &db, &Scope::General, "a.md", b"agent", WriteMode::Overwrite, None, None).unwrap_err();
        assert!(e.to_string().contains("a.md was changed outside ZeeChat"), "{e}");
        assert_eq!(std::fs::read(root.join("a.md")).unwrap(), b"edited by the user");
        // a user file has no rendered hash: overwriting it is the caller's decision
        std::fs::write(root.join("u.txt"), b"mine").unwrap();
        write_file(&root, &db, &Scope::General, "u.txt", b"new", WriteMode::Overwrite, None, None).unwrap();
        assert_eq!(std::fs::read(root.join("u.txt")).unwrap(), b"new");
    }

    #[test]
    fn write_to_readonly_file_reports_open_in_another_app() {
        let (_d, root, db) = setup();
        write_file(&root, &db, &Scope::General, "locked.docx", b"one", WriteMode::Create, None, None).unwrap();
        let before = row_hash(&db, "locked.docx");
        let path = root.join("locked.docx");
        let mut perms = std::fs::metadata(&path).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&path, perms.clone()).unwrap();
        let err = write_file(&root, &db, &Scope::General, "locked.docx", b"two", WriteMode::Overwrite, None, None).unwrap_err();
        assert_eq!(err.to_string(), "locked.docx is open in another app; close it and try again");
        assert_eq!(row_hash(&db, "locked.docx"), before);
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        std::fs::set_permissions(&path, perms).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn junction_out_of_the_root_is_rejected() {
        let (d, root, db) = setup();
        let outside = d.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), b"s").unwrap();
        let link = root.join("link");
        let ok = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "mklink /J failed");
        assert!(resolve(&root, &db, &Scope::General, "link/secret.txt", Access::Read).is_err());
        assert!(resolve(&root, &db, &Scope::General, "link/new.txt", Access::Read).is_err());
        assert!(read_file(&root, &db, &Scope::General, "link/secret.txt").is_err());
        std::fs::remove_dir(&link).unwrap();
    }

    #[test]
    fn scope_serialises_tagged() {
        assert_eq!(serde_json::to_string(&Scope::General).unwrap(), r#"{"kind":"general"}"#);
        let p: Scope = serde_json::from_str(r#"{"kind":"project","id":"p1"}"#).unwrap();
        assert_eq!(p, Scope::Project { id: "p1".into() });
        let m: WriteMode = serde_json::from_str(r#""overwrite""#).unwrap();
        assert_eq!(m, WriteMode::Overwrite);
    }

    #[test]
    fn read_returns_text_source_and_indexes_hand_added_files() {
        let (_d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        write_file(&root, &db, &Scope::General, "Māori notes.md", "kia ora".as_bytes(), WriteMode::Create, Some("src".into()), None).unwrap();
        let r = read_file(&root, &db, &Scope::General, "Māori notes.md").unwrap();
        assert_eq!(r.text, "src"); // a current source is not re-extracted: it is the text too
        assert_eq!(r.source.as_deref(), Some("src"));
        assert_eq!(r.file.name, "Māori notes.md");

        // a file dropped in the project folder by hand is readable from its project and gets indexed
        std::fs::write(root.join("Proj").join("hand.txt"), b"by hand").unwrap();
        let r = read_file(&root, &db, &Scope::Project { id: "p1".into() }, "hand.txt").unwrap();
        assert_eq!(r.text, "by hand");
        assert_eq!(r.file.origin, "user");
        assert_eq!(r.file.project_id.as_deref(), Some("p1"));
        assert_eq!(r.source, None);
        let again = read_file(&root, &db, &Scope::Project { id: "p1".into() }, "hand.txt").unwrap();
        assert_eq!(again.file.id, r.file.id);

        let png: [u8; 8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        std::fs::write(root.join("pic.png"), png).unwrap();
        assert_eq!(read_file(&root, &db, &Scope::General, "pic.png").unwrap().text, "(image)");
        assert_eq!(read_bytes(&root, &db, &Scope::General, "pic.png").unwrap(), "iVBORw0KGgo=");

        assert!(read_file(&root, &db, &Scope::General, "nope.md").is_err());
        assert!(read_bytes(&root, &db, &Scope::Project { id: "p1".into() }, "../Māori notes.md").is_err());
    }

    #[test]
    fn general_reads_are_top_level_only() {
        let (_d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        std::fs::write(root.join("top.txt"), b"top").unwrap();
        std::fs::write(root.join("Proj").join("in.txt"), b"in").unwrap();
        // a folder the next rescan has not registered as a project yet
        std::fs::create_dir_all(root.join("Loose")).unwrap();
        std::fs::write(root.join("Loose").join("x.txt"), b"x").unwrap();

        assert_eq!(read_file(&root, &db, &Scope::General, "top.txt").unwrap().text, "top");
        for (path, folder) in [("Proj/in.txt", "Proj"), (r"Proj\in.txt", "Proj"), ("Loose/x.txt", "Loose")] {
            let e = read_file(&root, &db, &Scope::General, path).unwrap_err().to_string();
            assert_eq!(e, format!("that file is in the project \"{folder}\"; open it from that project's chats"), "{path}");
            assert!(read_bytes(&root, &db, &Scope::General, path).is_err(), "{path}");
        }
        // project scope is unchanged
        assert_eq!(read_file(&root, &db, &Scope::Project { id: "p1".into() }, "in.txt").unwrap().text, "in");
        // the Workspace screen still renames project files (it resolves with General scope)
        let p = write_file(&root, &db, &Scope::Project { id: "p1".into() }, "r.md", b"x", WriteMode::Create, None, None).unwrap();
        assert_eq!(rename_file(&root, &db, &p.id, "s").unwrap().rel_path, "Proj/s.md");
    }

    #[test]
    fn list_filters_by_scope() {
        let (_d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        write_file(&root, &db, &Scope::General, "top.md", b"x", WriteMode::Create, None, None).unwrap();
        write_file(&root, &db, &Scope::Project { id: "p1".into() }, "in.md", b"x", WriteMode::Create, None, None).unwrap();
        let rels = |s: Option<&Scope>| list_files(&db, s).unwrap().into_iter().map(|f| f.rel_path).collect::<Vec<_>>();
        assert_eq!(rels(None).len(), 2);
        assert_eq!(rels(Some(&Scope::General)), vec!["top.md"]);
        assert_eq!(rels(Some(&Scope::Project { id: "p1".into() })), vec!["Proj/in.md"]);
    }

    #[test]
    fn create_replaces_stale_row_whose_file_is_gone() {
        let (_d, root, db) = setup();
        write_file(&root, &db, &Scope::General, "gone.md", b"one", WriteMode::Create, None, None).unwrap();
        std::fs::remove_file(root.join("gone.md")).unwrap();
        let f = write_file(&root, &db, &Scope::General, "gone.md", b"two", WriteMode::Create, None, None).unwrap();
        assert_eq!(f.rel_path, "gone.md");
        assert_eq!(list_files(&db, None).unwrap().len(), 1);
    }

    #[test]
    fn root_is_recreated_when_deleted() {
        let (_d, root, db) = setup();
        std::fs::remove_dir_all(&root).unwrap();
        let f = write_file(&root, &db, &Scope::General, "x.txt", b"hi", WriteMode::Create, None, None).unwrap();
        assert_eq!(f.rel_path, "x.txt");
        assert!(root.join("x.txt").is_file());
    }

    fn rels(db: &Db, s: Option<&Scope>) -> Vec<String> {
        let mut v: Vec<String> = list_files(db, s).unwrap().into_iter().map(|f| f.rel_path).collect();
        v.sort();
        v
    }

    #[test]
    fn rescan_adds_user_files_and_removes_missing() {
        let (_d, root, db) = setup();
        write_file(&root, &db, &Scope::General, "agent.md", b"x", WriteMode::Create, None, None).unwrap();
        write_file(&root, &db, &Scope::General, "gone.md", b"x", WriteMode::Create, None, None).unwrap();
        std::fs::remove_file(root.join("gone.md")).unwrap();
        std::fs::write(root.join("hand.txt"), b"by hand").unwrap();
        for junk in ["desktop.ini", "Thumbs.db", "~$report.docx"] {
            std::fs::write(root.join(junk), b"j").unwrap();
        }
        let out = rescan(&root, &db, None).unwrap();
        assert_eq!(rels(&db, None), vec!["agent.md", "hand.txt"]);
        assert_eq!(out.len(), 2);
        let hand = out.iter().find(|f| f.rel_path == "hand.txt").unwrap();
        assert_eq!((hand.origin.as_str(), hand.project_id.clone(), hand.format.as_str()), ("user", None, "txt"));
        assert_eq!(out.iter().find(|f| f.rel_path == "agent.md").unwrap().origin, "agent");
    }

    #[test]
    fn rescan_turns_new_top_level_folder_into_project() {
        let (_d, root, db) = setup();
        std::fs::create_dir_all(root.join("Tax 2026")).unwrap();
        std::fs::write(root.join("Tax 2026").join("a.md"), b"x").unwrap();
        rescan(&root, &db, None).unwrap();
        let (id, name, folder): (String, String, String) = db
            .with(|c| Ok(c.query_row("SELECT id, name, folder FROM projects", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?))
            .unwrap();
        assert_eq!((name.as_str(), folder.as_str()), ("Tax 2026", "Tax 2026"));
        let f = list_files(&db, Some(&Scope::Project { id })).unwrap();
        assert_eq!(f.len(), 1);
        assert_eq!(f[0].rel_path, "Tax 2026/a.md");
        // a second rescan does not duplicate the project
        rescan(&root, &db, None).unwrap();
        let n: i64 = db.with(|c| Ok(c.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))?)).unwrap();
        assert_eq!(n, 1);
    }

    #[test]
    fn rescan_lists_nested_project_files_with_relative_path() {
        let (_d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        std::fs::create_dir_all(root.join("Proj").join("drafts")).unwrap();
        std::fs::write(root.join("Proj").join("drafts").join("v2.docx"), b"x").unwrap();
        std::fs::write(root.join("top.md"), b"x").unwrap();
        rescan(&root, &db, None).unwrap();
        let f = list_files(&db, Some(&Scope::Project { id: "p1".into() })).unwrap();
        assert_eq!(f.len(), 1);
        assert_eq!((f[0].rel_path.as_str(), f[0].name.as_str()), ("Proj/drafts/v2.docx", "v2.docx"));
        assert_eq!(f[0].project_id.as_deref(), Some("p1"));
        // scoped rescans: General sees only root-level files, a project only its own
        assert_eq!(rescan(&root, &db, Some(&Scope::General)).unwrap().len(), 1);
        assert_eq!(rescan(&root, &db, Some(&Scope::Project { id: "p1".into() })).unwrap().len(), 1);
    }

    #[test]
    fn rescan_flags_hand_edited_generated_file() {
        let (_d, root, db) = setup();
        write_file(&root, &db, &Scope::General, "a.md", b"one", WriteMode::Create, Some("src".into()), None).unwrap();
        let (h1, _, _) = row_hash(&db, "a.md");
        std::fs::write(root.join("a.md"), b"edited by the user").unwrap();
        let out = rescan(&root, &db, None).unwrap();
        assert!(out[0].ext_modified);
        assert_eq!(out[0].size, 18);
        let (h2, ext, size) = row_hash(&db, "a.md");
        assert_eq!((h2, ext, size), (h1, 1, 18)); // rendered_hash stays the agent's hash
    }

    #[test]
    fn rescan_ignores_unchanged_files_without_rehash() {
        let (_d, root, db) = setup();
        write_file(&root, &db, &Scope::General, "a.md", b"one", WriteMode::Create, None, None).unwrap();
        // a bogus hash would flag the file if rescan re-hashed it; size and mtime are unchanged
        db.with(|c| {
            c.execute("UPDATE workspace_files SET rendered_hash = 'bogus'", [])?;
            Ok(())
        })
        .unwrap();
        let out = rescan(&root, &db, None).unwrap();
        assert!(!out[0].ext_modified);
        // a changed mtime does trigger a re-hash (and here, a flag)
        db.with(|c| {
            c.execute("UPDATE workspace_files SET mtime = 1", [])?;
            Ok(())
        })
        .unwrap();
        assert!(rescan(&root, &db, None).unwrap()[0].ext_modified);
    }

    #[test]
    fn rename_keeps_extension_and_sanitizes() {
        let (_d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        let f = write_file(&root, &db, &Scope::General, "a.docx", b"x", WriteMode::Create, None, None).unwrap();
        let r = rename_file(&root, &db, &f.id, "Q3 report").unwrap();
        assert_eq!((r.rel_path.as_str(), r.name.as_str(), r.format.as_str()), ("Q3 report.docx", "Q3 report.docx", "docx"));
        assert!(root.join("Q3 report.docx").is_file() && !root.join("a.docx").exists());
        let r = rename_file(&root, &db, &f.id, "a/b:c?.DOCX").unwrap();
        assert_eq!(r.rel_path, "a-b-c-.DOCX");
        let r = rename_file(&root, &db, &f.id, "CON").unwrap();
        assert_eq!(r.rel_path, "_CON.docx");
        // stays in its folder; collisions are refused
        let p = write_file(&root, &db, &Scope::Project { id: "p1".into() }, "x.md", b"x", WriteMode::Create, None, None).unwrap();
        write_file(&root, &db, &Scope::Project { id: "p1".into() }, "y.md", b"x", WriteMode::Create, None, None).unwrap();
        assert_eq!(rename_file(&root, &db, &p.id, "z").unwrap().rel_path, "Proj/z.md");
        assert!(rename_file(&root, &db, &p.id, "y").unwrap_err().to_string().contains("already exists"));
        assert!(rename_file(&root, &db, &p.id, "  ").is_err());
        assert!(root.join("Proj").join("z.md").is_file());
    }

    #[test]
    fn rescan_keeps_rows_whose_file_exists_but_was_not_walked() {
        // Simulates a write landing between the walk and the index read: the walk skips this name
        // (lock-file filter), yet the file is on disk, so its row must survive with its metadata.
        let (_d, root, db) = setup();
        let f = write_file(&root, &db, &Scope::General, "~$late.docx", b"x", WriteMode::Create, Some("src".into()), None)
            .unwrap();
        rescan(&root, &db, None).unwrap();
        let kept = list_files(&db, None).unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!((kept[0].id.as_str(), kept[0].origin.as_str(), kept[0].has_source), (f.id.as_str(), "agent", true));
        // once the file is really gone the row goes
        std::fs::remove_file(root.join("~$late.docx")).unwrap();
        rescan(&root, &db, None).unwrap();
        assert!(list_files(&db, None).unwrap().is_empty());
    }

    #[test]
    fn is_gone_treats_unknown_as_present() {
        let (_d, root, _db) = setup();
        std::fs::create_dir_all(root.join("Proj")).unwrap();
        std::fs::write(root.join("Proj").join("a.md"), b"x").unwrap();
        assert!(!is_gone(&root, "Proj/a.md", &[]));
        assert!(is_gone(&root, "Proj/b.md", &[]));
        // inside a folder that could not be listed, nothing is declared gone
        assert!(!is_gone(&root, "Proj/b.md", &["Proj".to_string()]));
        assert!(!is_gone(&root, "proj/deep/c.md", &["Proj".to_string()]));
        assert!(is_gone(&root, "Other/c.md", &["Proj".to_string()]));
    }

    #[test]
    fn rescan_keeps_rows_in_a_folder_it_cannot_list() {
        let (_d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        write_file(&root, &db, &Scope::Project { id: "p1".into() }, "a.md", b"x", WriteMode::Create, None, None).unwrap();
        // walk_files reports a directory it cannot list instead of treating it as empty
        let mut files = Vec::new();
        let mut unreadable = Vec::new();
        walk_files(&root.join("nope"), "nope", &mut files, &mut unreadable);
        assert_eq!((files.len(), unreadable), (0, vec!["nope".to_string()]));
        // ...and a disappeared folder still cleans its rows up
        std::fs::remove_dir_all(root.join("Proj")).unwrap();
        rescan(&root, &db, None).unwrap();
        assert!(list_files(&db, None).unwrap().is_empty());
    }

    #[test]
    fn reveal_target_reports_missing_project_folder_without_creating_it() {
        let (_d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        assert_eq!(reveal_target(&root, &db, None, Some("p1")).unwrap(), (root.join("Proj"), false));
        std::fs::remove_dir(root.join("Proj")).unwrap();
        let err = reveal_target(&root, &db, None, Some("p1")).unwrap_err();
        assert_eq!(err.to_string(), "project folder is missing");
        assert!(!root.join("Proj").exists());
        // a deleted root is recreated
        std::fs::remove_dir_all(&root).unwrap();
        assert_eq!(reveal_target(&root, &db, None, None).unwrap(), (root.clone(), false));
        assert!(root.is_dir());
    }

    #[test]
    fn missing_files_report_no_longer_exists() {
        let (_d, root, db) = setup();
        let f = write_file(&root, &db, &Scope::General, "a.md", b"x", WriteMode::Create, None, None).unwrap();
        std::fs::remove_file(root.join("a.md")).unwrap();
        let e = existing_by_id(&root, &db, &f.id).unwrap_err().to_string();
        assert!(e.contains("no longer exists"), "{e}");
        assert!(existing_by_id(&root, &db, "nope").is_err());
        assert!(rename_file(&root, &db, &f.id, "b").unwrap_err().to_string().contains("no longer exists"));
    }

    #[test]
    fn import_copies_with_unique_names() {
        let (d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        let outside = d.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let a = outside.join("brief.docx");
        let b = outside.join("data.csv");
        std::fs::write(&a, b"doc").unwrap();
        std::fs::write(&b, b"1,2").unwrap();
        std::fs::write(root.join("Proj").join("brief.docx"), b"already here").unwrap();
        let paths = [a.to_string_lossy().to_string(), b.to_string_lossy().to_string()];

        let got = import_files(&root, &db, "p1", &paths).unwrap();
        let rels: Vec<&str> = got.iter().map(|f| f.rel_path.as_str()).collect();
        assert_eq!(rels, ["Proj/brief (2).docx", "Proj/data.csv"]);
        assert!(got.iter().all(|f| f.origin == "user" && f.project_id.as_deref() == Some("p1")));
        assert_eq!(got[0].format, "docx");
        assert_eq!(std::fs::read(root.join("Proj").join("brief (2).docx")).unwrap(), b"doc");
        assert_eq!(std::fs::read(root.join("Proj").join("brief.docx")).unwrap(), b"already here");
        // the originals stay where they were
        assert!(a.is_file() && b.is_file());
        // a second import never overwrites
        let again = import_files(&root, &db, "p1", &paths[..1]).unwrap();
        assert_eq!(again[0].rel_path, "Proj/brief (3).docx");
        // an imported file is the user's: no rendered hash, so it is never flagged as hand-edited
        assert_eq!(row_hash(&db, "Proj/data.csv").0, None);

        // folders are refused; a missing project folder is reported
        let e = import_files(&root, &db, "p1", &[outside.to_string_lossy().to_string()]).unwrap_err();
        assert!(e.to_string().contains("folder"), "{e}");
        std::fs::remove_dir_all(root.join("Proj")).unwrap();
        let e = import_files(&root, &db, "p1", &paths[..1]).unwrap_err();
        assert_eq!(e.to_string(), "project folder is missing");
        assert!(import_files(&root, &db, "nope", &paths[..1]).is_err());
    }

    #[test]
    fn import_checks_every_path_before_copying_anything() {
        let (d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        let outside = d.path().join("outside");
        std::fs::create_dir_all(outside.join("sub")).unwrap();
        let good = outside.join("good.txt");
        std::fs::write(&good, b"g").unwrap();
        let paths = [
            good.to_string_lossy().to_string(),
            outside.join("sub").to_string_lossy().to_string(),
            outside.join("missing.txt").to_string_lossy().to_string(),
        ];
        let e = import_files(&root, &db, "p1", &paths).unwrap_err().to_string();
        assert!(e.contains("sub (a folder)") && e.contains("missing.txt (not found)"), "{e}");
        assert!(!e.contains("good.txt"), "{e}");
        // nothing was copied or indexed
        assert_eq!(std::fs::read_dir(root.join("Proj")).unwrap().count(), 0);
        assert!(list_files(&db, None).unwrap().is_empty());
    }

    #[test]
    fn rescan_moves_rows_into_a_folder_that_became_a_project() {
        let (_d, root, db) = setup();
        std::fs::create_dir_all(root.join("Folder")).unwrap();
        std::fs::write(root.join("Folder").join("x.md"), b"x").unwrap();
        // indexed before Folder is a project: the row is General
        let r = ensure_row(&db, &Scope::General, "Folder/x.md", &root.join("Folder").join("x.md")).unwrap();
        assert_eq!(r.project_id, None);
        add_project(&db, &root, "p1", "Folder");
        rescan(&root, &db, None).unwrap();
        let f = list_files(&db, Some(&Scope::Project { id: "p1".into() })).unwrap();
        assert_eq!((f.len(), f[0].id.as_str()), (1, r.id.as_str()));
        // a project-scoped rescan fixes a stale row too
        db.with(|c| {
            c.execute("UPDATE workspace_files SET project_id = NULL", [])?;
            Ok(())
        })
        .unwrap();
        rescan(&root, &db, Some(&Scope::Project { id: "p1".into() })).unwrap();
        assert_eq!(list_files(&db, Some(&Scope::Project { id: "p1".into() })).unwrap().len(), 1);
        // a root-level file wrongly tied to a project goes back to General
        std::fs::write(root.join("top.md"), b"t").unwrap();
        rescan(&root, &db, None).unwrap();
        db.with(|c| {
            c.execute("UPDATE workspace_files SET project_id = 'p1' WHERE rel_path = 'top.md'", [])?;
            Ok(())
        })
        .unwrap();
        rescan(&root, &db, None).unwrap();
        assert_eq!(rels(&db, Some(&Scope::General)), vec!["top.md"]);
        db.with(|c| {
            c.execute("UPDATE workspace_files SET project_id = 'p1' WHERE rel_path = 'top.md'", [])?;
            Ok(())
        })
        .unwrap();
        rescan(&root, &db, Some(&Scope::General)).unwrap();
        assert_eq!(rels(&db, Some(&Scope::General)), vec!["top.md"]);
    }

    #[test]
    fn read_uses_the_stored_source_without_extracting() {
        let (_d, root, db) = setup();
        // a broken PDF: extraction fails, but the current source makes it readable
        write_file(&root, &db, &Scope::General, "r.pdf", b"%PDF-1.4 broken", WriteMode::Create, Some("# Report".into()), None)
            .unwrap();
        let r = read_file(&root, &db, &Scope::General, "r.pdf").unwrap();
        assert_eq!((r.source.as_deref(), r.text.as_str()), (Some("# Report"), "# Report"));
        // without a current source the disk is read (and a broken file is an error)
        std::fs::write(root.join("r.pdf"), b"%PDF-1.4 still broken").unwrap();
        assert!(read_file(&root, &db, &Scope::General, "r.pdf").is_err());
    }

    #[test]
    fn script_extensions_open_in_notepad() {
        for name in ["run.bat", "x.CMD", "a.js", "b.PS1", "c.py", "d.sh", "e.vbs", "f.hta", "g.lnk", "h.reg", "i.msi", "j.exe"] {
            assert!(opens_as_text(name), "{name}");
        }
        for name in ["report.docx", "notes.md", "data.json", "page.html", "pic.png", "bat", "README"] {
            assert!(!opens_as_text(name), "{name}");
        }
    }

    #[test]
    fn rescan_walks_plain_files_and_skips_links() {
        let (d, root, db) = setup();
        add_project(&db, &root, "p1", "Proj");
        std::fs::write(root.join("Proj").join("plain.md"), b"x").unwrap();
        std::fs::write(root.join("top.txt"), b"x").unwrap();
        let meta = root.join("top.txt").symlink_metadata().unwrap();
        assert!(!is_link(&meta));
        #[cfg(windows)]
        {
            let outside = d.path().join("outside");
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::write(outside.join("secret.txt"), b"s").unwrap();
            let link = root.join("Proj").join("link");
            let top_link = root.join("toplink");
            for l in [&link, &top_link] {
                let ok = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(l).arg(&outside).output().unwrap();
                assert!(ok.status.success(), "mklink /J failed");
            }
            assert!(is_link(&link.symlink_metadata().unwrap()));
            rescan(&root, &db, None).unwrap();
            assert_eq!(rels(&db, None), vec!["Proj/plain.md", "top.txt"]);
            let n: i64 = db.with(|c| Ok(c.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))?)).unwrap();
            assert_eq!(n, 1, "a junction never becomes a project");
            std::fs::remove_dir(&link).unwrap();
            std::fs::remove_dir(&top_link).unwrap();
        }
        #[cfg(not(windows))]
        let _ = d;
    }
}

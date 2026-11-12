//! Projects: a top-level folder of the Workspace plus the chats that work in it. The folder name is
//! the sanitized project name; the display name keeps the user's text. Rows live in `projects`;
//! a project's files are `workspace_files` rows whose rel_path starts with its folder.

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::workspace::{blocking, check_segment, insert_project_row, map_write_err, now_ms, sanitize_name};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub folder: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// The folder is not on disk (deleted or moved by hand). Never auto-deleted: the UI offers
    /// to recreate it.
    pub folder_missing: bool,
}

const COLS: &str = "id, name, folder, created_at, updated_at";

fn row_to_project(root: &Path, r: &rusqlite::Row) -> rusqlite::Result<Project> {
    let folder: String = r.get(2)?;
    Ok(Project {
        id: r.get(0)?,
        name: r.get(1)?,
        folder_missing: !root.join(&folder).is_dir(),
        folder,
        created_at: r.get(3)?,
        updated_at: r.get(4)?,
    })
}

fn get(root: &Path, db: &Db, id: &str) -> AppResult<Project> {
    use rusqlite::OptionalExtension;
    db.with(|c| {
        Ok(c.query_row(&format!("SELECT {COLS} FROM projects WHERE id = ?1"), [id], |r| row_to_project(root, r))
            .optional()?)
    })?
    .ok_or_else(|| AppError::io("project not found"))
}

/// Every project, most recently used first, with `folder_missing` checked against the disk.
pub fn list(root: &Path, db: &Db) -> AppResult<Vec<Project>> {
    db.with(|c| {
        let mut st = c.prepare(&format!("SELECT {COLS} FROM projects ORDER BY updated_at DESC"))?;
        let rows = st.query_map([], |r| row_to_project(root, r))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })
}

/// The trimmed display name and its folder name. Refuses a name or folder another project already
/// uses (case-insensitive, Unicode-aware; `except` is the project being renamed).
fn checked_name(db: &Db, name: &str, except: Option<&str>) -> AppResult<(String, String)> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::io("a project name is required"));
    }
    let folder = sanitize_name(name)?;
    let (name_l, folder_l) = (name.to_lowercase(), folder.to_lowercase());
    for p in list_rows(db)? {
        if Some(p.0.as_str()) == except {
            continue;
        }
        if p.1.to_lowercase() == name_l {
            return Err(AppError::io(format!("A project named {name} already exists")));
        }
        if p.2.to_lowercase() == folder_l {
            return Err(AppError::io(format!("A project folder named {} already exists", p.2)));
        }
    }
    Ok((name.to_string(), folder))
}

/// (id, name, folder) of every project.
fn list_rows(db: &Db) -> AppResult<Vec<(String, String, String)>> {
    db.with(|c| {
        let mut st = c.prepare("SELECT id, name, folder FROM projects")?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })
}

fn folder_taken_err(folder: &str) -> AppError {
    AppError::io(format!("A folder named {folder} already exists in the Workspace"))
}

/// Makes the project's folder (sanitized from `name`) and its row.
pub fn create(root: &Path, db: &Db, name: &str) -> AppResult<Project> {
    let (name, folder) = checked_name(db, name, None)?;
    std::fs::create_dir_all(root)?;
    let dir = root.join(&folder);
    // `create_dir` fails if anything (a loose folder or a file, any case) is already there.
    std::fs::create_dir(&dir).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => folder_taken_err(&folder),
        _ => map_write_err(&folder, e),
    })?;
    match db.with(|c| insert_project_row(c, &name, &folder)) {
        Ok(id) => get(root, db, &id),
        Err(e) => {
            let _ = std::fs::remove_dir(&dir);
            Err(e)
        }
    }
}

/// Renames the project and its folder; the folder's file rows get the new rel_path prefix in the
/// same transaction. A case-only rename is allowed. The disk is renamed first and put back if the
/// database update fails.
pub fn rename(root: &Path, db: &Db, id: &str, name: &str) -> AppResult<Project> {
    let p = get(root, db, id)?;
    let (name, folder) = checked_name(db, name, Some(id))?;
    if folder != p.folder {
        check_segment(&p.folder, &p.folder)?;
        let (from, to) = (root.join(&p.folder), root.join(&folder));
        if !from.is_dir() {
            return Err(AppError::io("project folder is missing"));
        }
        // the same folder in another case is the folder itself, not a clash
        if to.symlink_metadata().is_ok() && p.folder.to_lowercase() != folder.to_lowercase() {
            return Err(folder_taken_err(&folder));
        }
        std::fs::rename(&from, &to).map_err(|e| map_write_err(&p.folder, e))?;
        let moved = db.tx(|c| {
            c.execute(
                "UPDATE projects SET name = ?2, folder = ?3, updated_at = ?4 WHERE id = ?1",
                rusqlite::params![id, name, folder, now_ms()],
            )?;
            // rel_path is `<folder>/…`: swap the first segment
            c.execute(
                "UPDATE workspace_files SET rel_path = ?2 || substr(rel_path, length(?3) + 1) \
                 WHERE project_id = ?1 AND substr(rel_path, 1, length(?3) + 1) = ?3 || '/' COLLATE NOCASE",
                rusqlite::params![id, folder, p.folder],
            )?;
            Ok(())
        });
        if let Err(e) = moved {
            let _ = std::fs::rename(&to, &from);
            return Err(e);
        }
    } else {
        db.with(|c| {
            c.execute(
                "UPDATE projects SET name = ?2, updated_at = ?3 WHERE id = ?1",
                rusqlite::params![id, name, now_ms()],
            )?;
            Ok(())
        })?;
    }
    get(root, db, id)
}

/// Deletes a project: its folder goes to the Recycle Bin (`remove`; tests delete it outright), its
/// chats are deleted like any chat, and its row goes (cascading its file rows). The folder goes
/// first so a folder that cannot be removed (a file in it is open) leaves everything as it was.
pub fn delete(root: &Path, db: &Db, id: &str, remove: impl FnOnce(&Path) -> AppResult<()>) -> AppResult<()> {
    let p = get(root, db, id)?;
    check_segment(&p.folder, &p.folder)?;
    let dir = root.join(&p.folder);
    if dir.symlink_metadata().is_ok() {
        remove(&dir)?;
    }
    let chats: Vec<String> = db.with(|c| {
        let mut st = c.prepare("SELECT id FROM conversations WHERE project_id = ?1")?;
        let rows = st.query_map([id], |r| r.get(0))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    })?;
    for chat in &chats {
        db.delete_conversation(chat)?;
    }
    db.with(|c| {
        c.execute("DELETE FROM projects WHERE id = ?1", [id])?;
        Ok(())
    })
}

/// Makes a missing project folder again (empty).
pub fn recreate_folder(root: &Path, db: &Db, id: &str) -> AppResult<Project> {
    let p = get(root, db, id)?;
    check_segment(&p.folder, &p.folder)?;
    std::fs::create_dir_all(root.join(&p.folder))?;
    get(root, db, id)
}

/// Marks the project as just used (it moves to the top of the list).
pub fn touch(db: &Db, id: &str) -> AppResult<()> {
    let n = db.with(|c| {
        Ok(c.execute("UPDATE projects SET updated_at = ?2 WHERE id = ?1", rusqlite::params![id, now_ms()])?)
    })?;
    if n == 0 {
        return Err(AppError::io("project not found"));
    }
    Ok(())
}

fn to_recycle_bin(dir: &Path) -> AppResult<()> {
    let name = dir.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    trash::delete(dir).map_err(|e| map_write_err(&name, std::io::Error::other(e.to_string())))
}

// ---- commands -------------------------------------------------------------

#[tauri::command]
pub async fn project_list(app: tauri::AppHandle) -> AppResult<Vec<Project>> {
    blocking(app, |root, db| list(root, db)).await
}

#[tauri::command]
pub async fn project_create(app: tauri::AppHandle, name: String) -> AppResult<Project> {
    blocking(app, move |root, db| create(root, db, &name)).await
}

#[tauri::command]
pub async fn project_rename(app: tauri::AppHandle, id: String, name: String) -> AppResult<Project> {
    blocking(app, move |root, db| rename(root, db, &id, &name)).await
}

#[tauri::command]
pub async fn project_delete(app: tauri::AppHandle, id: String) -> AppResult<()> {
    blocking(app, move |root, db| delete(root, db, &id, to_recycle_bin)).await
}

#[tauri::command]
pub async fn project_recreate_folder(app: tauri::AppHandle, id: String) -> AppResult<Project> {
    blocking(app, move |root, db| recreate_folder(root, db, &id)).await
}

#[tauri::command]
pub fn project_touch(db: tauri::State<'_, Db>, id: String) -> AppResult<()> {
    touch(&db, &id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Conversation, Message};
    use crate::workspace::{self, Scope, WriteMode};
    use std::path::PathBuf;

    fn setup() -> (tempfile::TempDir, PathBuf, Db) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("ZeeChat Workspace");
        std::fs::create_dir_all(&root).unwrap();
        (dir, root, Db::open_in_memory().unwrap())
    }

    fn remove_dir(p: &Path) -> AppResult<()> {
        Ok(std::fs::remove_dir_all(p)?)
    }

    fn conv(id: &str, project_id: Option<&str>) -> Conversation {
        Conversation {
            id: id.into(),
            title: "Chat".into(),
            created_at: 1,
            updated_at: 1,
            provider_id: "p".into(),
            model_id: "m".into(),
            system_prompt: None,
            pinned: false,
            archived: false,
            params: None,
            active_leaf_id: None,
            project_id: project_id.map(Into::into),
        }
    }

    fn msg(id: &str, conv: &str) -> Message {
        Message {
            id: id.into(),
            conversation_id: conv.into(),
            role: "user".into(),
            parts: serde_json::json!([{ "type": "text", "text": "hello there" }]),
            created_at: 1,
            parent_id: None,
            meta: None,
        }
    }

    fn count(db: &Db, sql: &str) -> i64 {
        db.with(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
    }

    fn rels(db: &Db) -> Vec<String> {
        let mut v: Vec<String> = workspace::list_files(db, None).unwrap().into_iter().map(|f| f.rel_path).collect();
        v.sort();
        v
    }

    #[test]
    fn create_makes_the_folder_and_the_row() {
        let (_d, root, db) = setup();
        let p = create(&root, &db, "  The Report: Q3?  ").unwrap();
        assert_eq!(p.name, "The Report: Q3?");
        assert_eq!(p.folder, "The Report- Q3-");
        assert!(!p.folder_missing);
        assert!(root.join("The Report- Q3-").is_dir());
        assert_eq!(list(&root, &db).unwrap(), vec![p.clone()]);
        // unicode is kept, device names are made safe
        assert_eq!(create(&root, &db, "Māori").unwrap().folder, "Māori");
        assert_eq!(create(&root, &db, "con").unwrap().folder, "_con");
        assert!(create(&root, &db, "   ").is_err());
    }

    #[test]
    fn duplicate_name_or_folder_is_rejected() {
        let (_d, root, db) = setup();
        create(&root, &db, "Report").unwrap();
        let e = create(&root, &db, "REPORT").unwrap_err();
        assert_eq!(e.to_string(), "A project named REPORT already exists");
        // a different name that sanitizes to an existing folder
        create(&root, &db, "a:b").unwrap();
        assert!(create(&root, &db, "a?b").unwrap_err().to_string().contains("already exists"));
        // a folder already on disk that is not a project yet
        std::fs::create_dir(root.join("Loose")).unwrap();
        assert!(create(&root, &db, "loose").unwrap_err().to_string().contains("already exists"));
        assert_eq!(list(&root, &db).unwrap().len(), 2);
    }

    #[test]
    fn list_is_newest_first_and_touch_moves_a_project_up() {
        let (_d, root, db) = setup();
        let a = create(&root, &db, "A").unwrap();
        let b = create(&root, &db, "B").unwrap();
        db.with(|c| {
            c.execute("UPDATE projects SET updated_at = 100 WHERE id = ?1", [&a.id])?;
            c.execute("UPDATE projects SET updated_at = 200 WHERE id = ?1", [&b.id])?;
            Ok(())
        })
        .unwrap();
        let names = |db: &Db| list(&root, db).unwrap().into_iter().map(|p| p.name).collect::<Vec<_>>();
        assert_eq!(names(&db), ["B", "A"]);
        touch(&db, &a.id).unwrap();
        assert_eq!(names(&db), ["A", "B"]);
        assert!(touch(&db, "nope").is_err());
    }

    #[test]
    fn rename_moves_the_folder_and_rewrites_file_paths() {
        let (_d, root, db) = setup();
        let p = create(&root, &db, "Report").unwrap();
        let scope = Scope::Project { id: p.id.clone() };
        workspace::write_file(&root, &db, &scope, "drafts/v2.md", b"x", WriteMode::Create, None, None).unwrap();
        workspace::write_file(&root, &db, &scope, "notes.md", b"y", WriteMode::Create, None, None).unwrap();
        workspace::write_file(&root, &db, &Scope::General, "Report.md", b"z", WriteMode::Create, None, None).unwrap();

        let r = rename(&root, &db, &p.id, "The Report").unwrap();
        assert_eq!((r.name.as_str(), r.folder.as_str()), ("The Report", "The Report"));
        assert!(!root.join("Report").exists());
        assert_eq!(std::fs::read(root.join("The Report").join("drafts").join("v2.md")).unwrap(), b"x");
        assert_eq!(rels(&db), ["Report.md", "The Report/drafts/v2.md", "The Report/notes.md"]);
        // the project's tools now resolve into the renamed folder
        assert_eq!(workspace::read_file(&root, &db, &scope, "notes.md").unwrap().text, "y");
    }

    #[test]
    fn rename_refuses_an_existing_folder_and_allows_a_case_only_change() {
        let (_d, root, db) = setup();
        let p = create(&root, &db, "Report").unwrap();
        create(&root, &db, "Other").unwrap();
        std::fs::create_dir(root.join("Loose")).unwrap();
        assert_eq!(rename(&root, &db, &p.id, "other").unwrap_err().to_string(), "A project named other already exists");
        assert!(rename(&root, &db, &p.id, "LOOSE").unwrap_err().to_string().contains("already exists"));
        assert!(root.join("Report").is_dir());

        let scope = Scope::Project { id: p.id.clone() };
        workspace::write_file(&root, &db, &scope, "a.md", b"x", WriteMode::Create, None, None).unwrap();
        let r = rename(&root, &db, &p.id, "REPORT").unwrap();
        assert_eq!(r.folder, "REPORT");
        let on_disk: Vec<String> =
            std::fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        assert!(on_disk.contains(&"REPORT".to_string()), "{on_disk:?}");
        assert!(rels(&db).contains(&"REPORT/a.md".to_string()));
        // the display name alone can change too
        assert_eq!(rename(&root, &db, &p.id, "REPORT").unwrap().name, "REPORT");
    }

    #[test]
    fn delete_removes_chats_rows_and_folder() {
        let (_d, root, db) = setup();
        let p = create(&root, &db, "Report").unwrap();
        let keep = create(&root, &db, "Keep").unwrap();
        let scope = Scope::Project { id: p.id.clone() };
        workspace::write_file(&root, &db, &scope, "a.md", b"x", WriteMode::Create, None, None).unwrap();
        workspace::write_file(&root, &db, &Scope::General, "top.md", b"x", WriteMode::Create, None, None).unwrap();
        db.create_conversation(conv("pc", Some(&p.id))).unwrap();
        db.append_message(msg("m1", "pc")).unwrap();
        db.create_conversation(conv("general", None)).unwrap();

        delete(&root, &db, &p.id, remove_dir).unwrap();
        assert!(!root.join("Report").exists());
        assert!(db.get_conversation("pc").is_err());
        assert!(db.list_messages("pc").unwrap().is_empty());
        assert!(db.search_conversations("hello").unwrap().is_empty());
        assert!(db.get_conversation("general").is_ok());
        assert_eq!(rels(&db), ["top.md"]);
        assert_eq!(list(&root, &db).unwrap(), vec![keep]);
    }

    #[test]
    fn delete_changes_nothing_when_the_folder_cannot_be_removed() {
        let (_d, root, db) = setup();
        let p = create(&root, &db, "Report").unwrap();
        db.create_conversation(conv("pc", Some(&p.id))).unwrap();
        let e = delete(&root, &db, &p.id, |_| Err(AppError::io("Report is open in another app; close it and try again")))
            .unwrap_err();
        assert!(e.to_string().contains("open in another app"));
        assert!(db.get_conversation("pc").is_ok());
        assert_eq!(list(&root, &db).unwrap().len(), 1);
    }

    #[test]
    fn delete_works_when_the_folder_is_already_gone() {
        let (_d, root, db) = setup();
        let p = create(&root, &db, "Report").unwrap();
        std::fs::remove_dir(root.join("Report")).unwrap();
        delete(&root, &db, &p.id, |_| panic!("nothing to remove")).unwrap();
        assert!(list(&root, &db).unwrap().is_empty());
    }

    #[test]
    fn missing_folder_is_flagged_and_recreate_fixes_it() {
        let (_d, root, db) = setup();
        let p = create(&root, &db, "Report").unwrap();
        db.create_conversation(conv("pc", Some(&p.id))).unwrap();
        std::fs::remove_dir(root.join("Report")).unwrap();

        let listed = list(&root, &db).unwrap();
        assert!(listed[0].folder_missing);
        // never auto-deleted: the row and its chats stay
        assert!(db.get_conversation("pc").is_ok());
        // a tool call in the project reports it
        let scope = Scope::Project { id: p.id.clone() };
        let e = workspace::write_file(&root, &db, &scope, "a.md", b"x", WriteMode::Create, None, None).unwrap_err();
        assert_eq!(e.to_string(), "project folder is missing");
        assert!(rename(&root, &db, &p.id, "New").unwrap_err().to_string().contains("project folder is missing"));

        let r = recreate_folder(&root, &db, &p.id).unwrap();
        assert!(!r.folder_missing);
        assert!(root.join("Report").is_dir());
        workspace::write_file(&root, &db, &scope, "a.md", b"x", WriteMode::Create, None, None).unwrap();
    }

    #[test]
    fn unknown_project_is_an_error() {
        let (_d, root, db) = setup();
        assert!(rename(&root, &db, "nope", "x").is_err());
        assert!(delete(&root, &db, "nope", remove_dir).is_err());
        assert!(recreate_folder(&root, &db, "nope").is_err());
        assert_eq!(count(&db, "SELECT COUNT(*) FROM projects"), 0);
    }
}

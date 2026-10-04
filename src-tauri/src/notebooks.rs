//! Notebooks (raw-completion mode): free-text documents the model continues. Stored in the
//! `notebooks` table (schema v5); generation runs in the frontend through `stream_request`.

use crate::db::Db;
use crate::error::{AppError, AppResult};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Notebook {
    pub id: String,
    pub title: String,
    pub content: String,
    pub provider_id: Option<String>,
    pub model_id: Option<String>,
    /// Generation params (GenParams JSON); absent = defaults.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    pub created_at: i64,
    pub updated_at: i64,
}

const COLS: &str = "id, title, content, provider_id, model_id, params, created_at, updated_at";

fn row_to_notebook(r: &rusqlite::Row) -> rusqlite::Result<Notebook> {
    let params: Option<String> = r.get(5)?;
    Ok(Notebook {
        id: r.get(0)?,
        title: r.get(1)?,
        content: r.get(2)?,
        provider_id: r.get(3)?,
        model_id: r.get(4)?,
        params: params.and_then(|s| serde_json::from_str(&s).ok()).filter(|v: &Value| !v.is_null()),
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
    })
}

fn params_text(v: &Option<Value>) -> Option<String> {
    v.as_ref().filter(|v| !v.is_null()).map(|v| v.to_string())
}

impl Db {
    /// Most recently edited first.
    pub fn list_notebooks(&self) -> AppResult<Vec<Notebook>> {
        self.with(|c| {
            let mut st = c.prepare(&format!("SELECT {COLS} FROM notebooks ORDER BY updated_at DESC, rowid DESC"))?;
            let rows = st.query_map([], row_to_notebook)?.collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    pub fn get_notebook(&self, id: &str) -> AppResult<Notebook> {
        self.with(|c| {
            c.query_row(&format!("SELECT {COLS} FROM notebooks WHERE id = ?1"), [id], row_to_notebook)
                .optional()?
                .ok_or_else(|| AppError::Db { message: format!("notebook {id} not found") })
        })
    }

    pub fn create_notebook(&self, n: Notebook) -> AppResult<()> {
        self.with(|c| {
            c.execute(
                &format!("INSERT INTO notebooks ({COLS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"),
                params![n.id, n.title, n.content, n.provider_id, n.model_id, params_text(&n.params), n.created_at, n.updated_at],
            )?;
            Ok(())
        })
    }

    /// Replaces every field except `created_at`.
    pub fn update_notebook(&self, n: Notebook) -> AppResult<()> {
        self.with(|c| {
            let changed = c.execute(
                "UPDATE notebooks SET title = ?2, content = ?3, provider_id = ?4, model_id = ?5, params = ?6, updated_at = ?7 WHERE id = ?1",
                params![n.id, n.title, n.content, n.provider_id, n.model_id, params_text(&n.params), n.updated_at],
            )?;
            if changed == 0 {
                return Err(AppError::Db { message: format!("notebook {} not found", n.id) });
            }
            Ok(())
        })
    }

    pub fn delete_notebook(&self, id: &str) -> AppResult<()> {
        self.with(|c| {
            c.execute("DELETE FROM notebooks WHERE id = ?1", [id])?;
            Ok(())
        })
    }
}

// ---- Tauri commands ----------------------------------------------------

#[tauri::command]
pub fn notebook_list(db: State<'_, Db>) -> AppResult<Vec<Notebook>> {
    db.list_notebooks()
}
#[tauri::command]
pub fn notebook_get(db: State<'_, Db>, id: String) -> AppResult<Notebook> {
    db.get_notebook(&id)
}
#[tauri::command]
pub fn notebook_create(db: State<'_, Db>, notebook: Notebook) -> AppResult<()> {
    db.create_notebook(notebook)
}
#[tauri::command]
pub fn notebook_update(db: State<'_, Db>, notebook: Notebook) -> AppResult<()> {
    db.update_notebook(notebook)
}
#[tauri::command]
pub fn notebook_delete(db: State<'_, Db>, id: String) -> AppResult<()> {
    db.delete_notebook(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nb(id: &str, at: i64) -> Notebook {
        Notebook {
            id: id.into(),
            title: format!("Notebook {id}"),
            content: "Once upon a time".into(),
            provider_id: Some("p1".into()),
            model_id: Some("llama3".into()),
            params: None,
            created_at: at,
            updated_at: at,
        }
    }

    #[test]
    fn create_get_and_list_most_recent_first() {
        let db = Db::open_in_memory().unwrap();
        db.create_notebook(nb("a", 1)).unwrap();
        db.create_notebook(nb("b", 5)).unwrap();
        db.create_notebook(nb("c", 3)).unwrap();
        let ids: Vec<String> = db.list_notebooks().unwrap().into_iter().map(|n| n.id).collect();
        assert_eq!(ids, vec!["b", "c", "a"]);
        assert_eq!(db.get_notebook("a").unwrap(), nb("a", 1));
    }

    #[test]
    fn update_replaces_content_model_and_params_but_keeps_created_at() {
        let db = Db::open_in_memory().unwrap();
        db.create_notebook(nb("a", 1)).unwrap();
        let mut n = nb("a", 1);
        n.title = "Story".into();
        n.content = "Once upon a time, there was".into();
        n.provider_id = None;
        n.model_id = None;
        n.params = Some(serde_json::json!({ "temperature": 0.7, "stop": ["\n\n"] }));
        n.created_at = 99;
        n.updated_at = 10;
        db.update_notebook(n).unwrap();
        let got = db.get_notebook("a").unwrap();
        assert_eq!(got.title, "Story");
        assert_eq!(got.content, "Once upon a time, there was");
        assert_eq!(got.provider_id, None);
        assert_eq!(got.params, Some(serde_json::json!({ "temperature": 0.7, "stop": ["\n\n"] })));
        assert_eq!(got.created_at, 1);
        assert_eq!(got.updated_at, 10);
    }

    #[test]
    fn update_missing_notebook_errors_and_delete_removes() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.update_notebook(nb("zz", 1)).is_err());
        assert!(db.get_notebook("zz").is_err());
        db.create_notebook(nb("a", 1)).unwrap();
        db.delete_notebook("a").unwrap();
        assert!(db.list_notebooks().unwrap().is_empty());
        db.delete_notebook("a").unwrap(); // idempotent
    }

    #[test]
    fn serializes_camel_case_and_omits_empty_params() {
        let v = serde_json::to_value(nb("a", 1)).unwrap();
        assert_eq!(v["providerId"], "p1");
        assert_eq!(v["createdAt"], 1);
        assert!(v.get("params").is_none());
        let back: Notebook = serde_json::from_value(serde_json::json!({
            "id": "x", "title": "t", "content": "", "providerId": null, "modelId": null, "createdAt": 1, "updatedAt": 2
        }))
        .unwrap();
        assert_eq!(back.params, None);
    }
}

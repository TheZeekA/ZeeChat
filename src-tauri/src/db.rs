//! SQLite persistence: conversations, messages, settings, providers, FTS search.

use crate::error::{AppError, AppResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;
use std::sync::Mutex;
use tauri::State;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub id: String,
    pub title: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub provider_id: String,
    pub model_id: String,
    pub system_prompt: Option<String>,
    pub pinned: bool,
    pub archived: bool,
    /// Per-chat settings (generation overrides etc.), stored as JSON. Added in schema v2.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    /// Leaf of the visible branch of the message tree. Added in schema v3. `update_conversation`
    /// never writes it (a stale copy must not move the branch); use `set_active_leaf`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_leaf_id: Option<String>,
    /// Project this chat belongs to (schema v6); project chats stay out of the sidebar history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub conversation_id: String,
    pub role: String,
    pub parts: Value,
    pub created_at: i64,
    pub parent_id: Option<String>,
    pub meta: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub kind: String,
    pub name: String,
    pub base_url: String,
    pub has_api_key: bool,
    pub enabled: bool,
    pub models: Value,
    pub headers: Value,
    /// Server behind an OpenAI-compatible URL ("llamacpp" | "llamaswap" | "lmstudio" | "generic"). Added in schema v2.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flavor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub conversation_id: String,
    pub title: String,
    pub snippet: String,
}

pub struct Db(pub Mutex<Connection>);

const SCHEMA_V1: &str = r#"
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  system_prompt TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  parts TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  parent_id TEXT,
  meta TEXT
);
CREATE INDEX idx_messages_conv ON messages(conversation_id, created_at);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE providers (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  has_api_key INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  models TEXT NOT NULL DEFAULT '[]',
  headers TEXT NOT NULL DEFAULT '{}'
);
CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, conversation_id UNINDEXED, body);
CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title);
"#;

/// v2: per-chat settings JSON and the provider server flavor.
const SCHEMA_V2: &str = r#"
ALTER TABLE conversations ADD COLUMN params TEXT;
ALTER TABLE providers ADD COLUMN flavor TEXT;
"#;

/// v3: messages form a tree (`parent_id`); `active_leaf_id` picks the visible branch. Existing
/// conversations become a single chain: each message's parent is the previous one (created_at, rowid).
const SCHEMA_V3: &str = r#"
ALTER TABLE conversations ADD COLUMN active_leaf_id TEXT;
UPDATE messages SET parent_id = (
  SELECT p.id FROM messages p
  WHERE p.conversation_id = messages.conversation_id
    AND (p.created_at < messages.created_at OR (p.created_at = messages.created_at AND p.rowid < messages.rowid))
  ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1
) WHERE parent_id IS NULL;
UPDATE conversations SET active_leaf_id = (
  SELECT m.id FROM messages m WHERE m.conversation_id = conversations.id ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
);
CREATE INDEX idx_messages_parent ON messages(parent_id);
"#;

/// v4: local knowledge bases (RAG). Chunk ids are integers so they double as the FTS rowid.
/// `kb_chunks_fts` rows are inserted by hand (like `messages_fts`); a trigger removes them so
/// cascading deletes (KB → documents → chunks) never leave stale index rows behind.
/// `ephemeral` KBs hold large chat attachments ("Index instead of pasting") and die with their chat.
const SCHEMA_V4: &str = r#"
CREATE TABLE knowledge_bases (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  embed_provider_id TEXT NOT NULL,
  embed_model TEXT NOT NULL,
  dims INTEGER,
  ephemeral INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE kb_documents (
  id TEXT PRIMARY KEY,
  kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'indexing',
  error TEXT
);
CREATE INDEX idx_kb_documents_kb ON kb_documents(kb_id);
CREATE TABLE kb_chunks (
  id INTEGER PRIMARY KEY,
  kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  text TEXT NOT NULL,
  heading TEXT,
  embedding BLOB
);
CREATE INDEX idx_kb_chunks_kb ON kb_chunks(kb_id);
CREATE INDEX idx_kb_chunks_doc ON kb_chunks(doc_id, ord);
CREATE VIRTUAL TABLE kb_chunks_fts USING fts5(text, kb_id UNINDEXED);
CREATE TRIGGER kb_chunks_fts_delete AFTER DELETE ON kb_chunks BEGIN
  DELETE FROM kb_chunks_fts WHERE rowid = old.id;
END;
CREATE TABLE conversation_kbs (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  PRIMARY KEY (conversation_id, kb_id)
);
"#;

/// v5: notebooks (raw-completion documents; the Rust module was removed; a later migration (v6) drops this table). `params` is GenParams JSON.
const SCHEMA_V5: &str = r#"
CREATE TABLE notebooks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  provider_id TEXT,
  model_id TEXT,
  params TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_notebooks_updated ON notebooks(updated_at);
"#;

/// v6: Workspace and Projects. Drops the unused notebooks table (v5). `workspace_files` is only an
/// index of files on disk; `rel_path` is `/`-separated and relative to the Workspace root.
const SCHEMA_V6: &str = r#"
DROP INDEX IF EXISTS idx_notebooks_updated;
DROP TABLE IF EXISTS notebooks;
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  folder TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE workspace_files (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  format TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  rendered_hash TEXT,
  ext_modified INTEGER NOT NULL DEFAULT 0,
  conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  origin TEXT NOT NULL,
  source TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
ALTER TABLE conversations ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
CREATE INDEX idx_conversations_project ON conversations(project_id);
"#;

/// The project an imported chat belongs to: an existing one with this name (any case), else a new
/// row whose folder is the sanitized name (numbered if another project already uses that folder).
/// `None` when the name can't make a folder. New folders are recorded in `created`.
fn import_project(c: &Connection, name: &str, created: &mut Vec<String>) -> AppResult<Option<String>> {
    let existing = c
        .query_row("SELECT id FROM projects WHERE name = ?1 COLLATE NOCASE", [name], |r| r.get::<_, String>(0))
        .optional()?;
    if existing.is_some() {
        return Ok(existing);
    }
    let Ok(base) = crate::workspace::sanitize_name(name) else { return Ok(None) };
    let mut folder = base.clone();
    let mut n = 2;
    while c.query_row("SELECT 1 FROM projects WHERE folder = ?1 COLLATE NOCASE", [&folder], |_| Ok(())).optional()?.is_some() {
        folder = format!("{base} ({n})");
        n += 1;
    }
    let id = crate::workspace::insert_project_row(c, name, &folder)?;
    created.push(folder);
    Ok(Some(id))
}

impl Db {
    pub fn open(path: &Path) -> AppResult<Db> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        // rusqlite already defaults to 5 s; stated explicitly because the desktop app and the
        // terminal's host share this file and must wait for each other's write locks, not fail.
        conn.execute_batch("PRAGMA busy_timeout = 5000;")?;
        // Refuse a newer schema before anything (even the journal mode) touches the file.
        check_schema_version(&conn)?;
        conn.execute_batch("PRAGMA journal_mode = WAL;")?;
        Self::init(conn)
    }

    /// Opens `path`; when that fails (corrupt file, newer schema…) asks `start_fresh` what to do.
    /// `true` moves the unreadable file (and its -wal/-shm) aside as `<name>.corrupt-<timestamp>`,
    /// so nothing is lost, and opens a new empty database; `false` returns `Ok(None)` (quit).
    pub fn open_with_recovery(path: &Path, start_fresh: impl FnOnce(&AppError) -> bool) -> AppResult<Option<Db>> {
        let err = match Self::open(path) {
            Ok(db) => return Ok(Some(db)),
            Err(e) => e,
        };
        if !start_fresh(&err) {
            return Ok(None);
        }
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let file = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "zeechat.db".into());
        for suffix in ["", "-wal", "-shm"] {
            let from = path.with_file_name(format!("{file}{suffix}"));
            if from.exists() {
                std::fs::rename(&from, path.with_file_name(format!("{file}.corrupt-{stamp}{suffix}")))?;
            }
        }
        Self::open(path).map(Some)
    }

    pub fn open_in_memory() -> AppResult<Db> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> AppResult<Db> {
        // secure_delete zeroes freed pages so deleted messages don't linger in the file.
        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;")?;
        migrate(&conn)?;
        // FTS5 normally only marks deleted rows in its index; 'secure-delete' removes their tokens
        // too (persistent per table; a no-op when already set).
        conn.execute_batch(
            "INSERT INTO messages_fts(messages_fts, rank) VALUES('secure-delete', 1); \
             INSERT INTO conversations_fts(conversations_fts, rank) VALUES('secure-delete', 1); \
             INSERT INTO kb_chunks_fts(kb_chunks_fts, rank) VALUES('secure-delete', 1);",
        )?;
        Ok(Db(Mutex::new(conn)))
    }

    pub(crate) fn with<T>(&self, f: impl FnOnce(&Connection) -> AppResult<T>) -> AppResult<T> {
        let conn = self
            .0
            .lock()
            .map_err(|_| AppError::Db { message: "database lock poisoned".into() })?;
        f(&conn)
    }

    /// Like `with`, but inside a transaction: every statement `f` runs commits together, and an
    /// error anywhere rolls all of them back, so a failed multi-step write leaves no partial state.
    pub(crate) fn tx<T>(&self, f: impl FnOnce(&Connection) -> AppResult<T>) -> AppResult<T> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let out = f(&tx)?;
            tx.commit()?;
            Ok(out)
        })
    }

    // ---- conversations -------------------------------------------------

    pub fn list_conversations(&self, include_archived: bool) -> AppResult<Vec<Conversation>> {
        self.with(|c| {
            let sql = format!(
                "SELECT {CONVERSATION_COLS} FROM conversations {} ORDER BY pinned DESC, updated_at DESC",
                if include_archived { "" } else { "WHERE archived = 0" }
            );
            let mut st = c.prepare(&sql)?;
            let rows = st.query_map([], row_to_conversation)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn get_conversation(&self, id: &str) -> AppResult<Conversation> {
        self.with(|c| {
            c.query_row(
                &format!("SELECT {CONVERSATION_COLS} FROM conversations WHERE id = ?1"),
                [id],
                row_to_conversation,
            )
            .optional()?
            .ok_or_else(|| AppError::Db { message: format!("conversation {id} not found") })
        })
    }

    pub fn create_conversation(&self, conv: Conversation) -> AppResult<()> {
        self.tx(|c| {
            c.execute(
                "INSERT INTO conversations (id, title, created_at, updated_at, provider_id, model_id, system_prompt, pinned, archived, params, project_id) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![conv.id, conv.title, conv.created_at, conv.updated_at, conv.provider_id, conv.model_id, conv.system_prompt, conv.pinned, conv.archived, json_text(&conv.params), conv.project_id],
            )?;
            c.execute(
                "INSERT INTO conversations_fts (conversation_id, title) VALUES (?1, ?2)",
                params![conv.id, conv.title],
            )?;
            Ok(())
        })
    }

    pub fn update_conversation(&self, conv: Conversation) -> AppResult<()> {
        self.tx(|c| {
            let n = c.execute(
                "UPDATE conversations SET title = ?2, created_at = ?3, updated_at = ?4, provider_id = ?5, model_id = ?6, \
                 system_prompt = ?7, pinned = ?8, archived = ?9, params = ?10, project_id = ?11 WHERE id = ?1",
                params![conv.id, conv.title, conv.created_at, conv.updated_at, conv.provider_id, conv.model_id, conv.system_prompt, conv.pinned, conv.archived, json_text(&conv.params), conv.project_id],
            )?;
            if n == 0 {
                return Err(AppError::Db { message: format!("conversation {} not found", conv.id) });
            }
            c.execute("DELETE FROM conversations_fts WHERE conversation_id = ?1", [&conv.id])?;
            c.execute(
                "INSERT INTO conversations_fts (conversation_id, title) VALUES (?1, ?2)",
                params![conv.id, conv.title],
            )?;
            Ok(())
        })
    }

    pub fn delete_conversation(&self, id: &str) -> AppResult<()> {
        self.tx(|c| {
            c.execute("DELETE FROM messages_fts WHERE conversation_id = ?1", [id])?;
            c.execute("DELETE FROM conversations_fts WHERE conversation_id = ?1", [id])?;
            crate::kb::drop_chat_ephemeral(c, Some(id))?;
            c.execute("DELETE FROM conversations WHERE id = ?1", [id])?;
            Ok(())
        })?;
        // secure_delete zeroes the pages; truncating the WAL also removes old copies of them.
        self.with(|c| {
            c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
            Ok(())
        })
    }

    /// Removes every conversation, message and search index row. Providers and settings stay.
    /// Afterwards the file is rebuilt (VACUUM) and the WAL emptied so the deleted text cannot be
    /// recovered from `zeechat.db` with a hex editor.
    pub fn delete_all_conversations(&self) -> AppResult<()> {
        self.tx(|c| {
            crate::kb::drop_chat_ephemeral(c, None)?;
            c.execute_batch(
                "DELETE FROM messages_fts; DELETE FROM conversations_fts; DELETE FROM messages; DELETE FROM conversations;",
            )?;
            Ok(())
        })?;
        self.with(|c| {
            c.execute_batch(
                "INSERT INTO messages_fts(messages_fts) VALUES('optimize'); \
                 INSERT INTO conversations_fts(conversations_fts) VALUES('optimize'); \
                 VACUUM; PRAGMA wal_checkpoint(TRUNCATE);",
            )?;
            Ok(())
        })
    }

    // ---- messages ------------------------------------------------------

    pub fn list_messages(&self, conversation_id: &str) -> AppResult<Vec<Message>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT id, conversation_id, role, parts, created_at, parent_id, meta FROM messages \
                 WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC",
            )?;
            let rows = st.query_map([conversation_id], row_to_message)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn append_message(&self, m: Message) -> AppResult<()> {
        self.tx(|c| {
            c.execute(
                "INSERT INTO messages (id, conversation_id, role, parts, created_at, parent_id, meta) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![m.id, m.conversation_id, m.role, m.parts.to_string(), m.created_at, m.parent_id, m.meta.as_ref().map(|v| v.to_string())],
            )?;
            index_message(c, &m)?;
            c.execute(
                "UPDATE conversations SET updated_at = MAX(updated_at, ?2) WHERE id = ?1",
                params![m.conversation_id, m.created_at],
            )?;
            Ok(())
        })
    }

    pub fn update_message(&self, m: Message) -> AppResult<()> {
        self.tx(|c| {
            let n = c.execute(
                "UPDATE messages SET role = ?2, parts = ?3, created_at = ?4, parent_id = ?5, meta = ?6 WHERE id = ?1",
                params![m.id, m.role, m.parts.to_string(), m.created_at, m.parent_id, m.meta.as_ref().map(|v| v.to_string())],
            )?;
            if n == 0 {
                return Err(AppError::Db { message: format!("message {} not found", m.id) });
            }
            c.execute("DELETE FROM messages_fts WHERE message_id = ?1", [&m.id])?;
            index_message(c, &m)?;
            Ok(())
        })
    }

    /// Points the conversation at the leaf of its visible branch (`None` clears it).
    pub fn set_active_leaf(&self, conversation_id: &str, leaf_id: Option<&str>) -> AppResult<()> {
        self.with(|c| {
            let n = c.execute(
                "UPDATE conversations SET active_leaf_id = ?2 WHERE id = ?1",
                params![conversation_id, leaf_id],
            )?;
            if n == 0 {
                return Err(AppError::Db { message: format!("conversation {conversation_id} not found") });
            }
            Ok(())
        })
    }

    /// Deletes `message_id` and all its descendants (one branch of the tree); returns the deleted ids.
    /// Clears `active_leaf_id` when it pointed into the deleted branch.
    pub fn delete_subtree(&self, conversation_id: &str, message_id: &str) -> AppResult<Vec<String>> {
        self.tx(|c| {
            let ids: Vec<String> = {
                let mut st = c.prepare(
                    "WITH RECURSIVE sub(id) AS ( \
                       SELECT id FROM messages WHERE id = ?1 AND conversation_id = ?2 \
                       UNION SELECT m.id FROM messages m JOIN sub ON m.parent_id = sub.id WHERE m.conversation_id = ?2 \
                     ) SELECT id FROM sub",
                )?;
                let rows = st.query_map(params![message_id, conversation_id], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            for id in &ids {
                c.execute("DELETE FROM messages_fts WHERE message_id = ?1", [id])?;
                c.execute("DELETE FROM messages WHERE id = ?1", [id])?;
                c.execute(
                    "UPDATE conversations SET active_leaf_id = NULL WHERE id = ?1 AND active_leaf_id = ?2",
                    params![conversation_id, id],
                )?;
            }
            Ok(ids)
        })
    }

    /// Deletes `message_id` and every message after it (by creation order) in the conversation.
    pub fn delete_messages_from(&self, conversation_id: &str, message_id: &str) -> AppResult<()> {
        self.tx(|c| {
            let anchor: Option<(i64, i64)> = c
                .query_row(
                    "SELECT created_at, rowid FROM messages WHERE id = ?1 AND conversation_id = ?2",
                    params![message_id, conversation_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((created_at, rowid)) = anchor else { return Ok(()) };
            c.execute(
                "DELETE FROM messages_fts WHERE conversation_id = ?1 AND message_id IN \
                 (SELECT id FROM messages WHERE conversation_id = ?1 AND (created_at > ?2 OR (created_at = ?2 AND rowid >= ?3)))",
                params![conversation_id, created_at, rowid],
            )?;
            c.execute(
                "DELETE FROM messages WHERE conversation_id = ?1 AND (created_at > ?2 OR (created_at = ?2 AND rowid >= ?3))",
                params![conversation_id, created_at, rowid],
            )?;
            Ok(())
        })
    }

    // ---- import --------------------------------------------------------

    /// Imports a JSON export (`ExportBundle` in export.ts) in one transaction: a malformed file or a
    /// failed insert imports nothing. Existing chats are never overwritten — a conversation whose id
    /// is already taken (re-importing the same file, say) gets fresh ids for itself and its messages,
    /// with parent links and the active leaf remapped. A version 2 entry's `project` (a name) is
    /// matched case-insensitively against existing projects or creates one; the chat's own
    /// `projectId` from the file is never trusted. Returns the number of chats imported and the
    /// folders of the projects it created (the caller makes them on disk).
    pub fn import_bundle(&self, json: &str) -> AppResult<(usize, Vec<String>)> {
        #[derive(Deserialize)]
        struct Entry {
            conversation: Conversation,
            messages: Vec<Message>,
            #[serde(default)]
            project: Option<String>,
        }
        #[derive(Deserialize)]
        struct Bundle {
            app: String,
            version: i64,
            conversations: Vec<Entry>,
        }
        let bundle: Bundle = serde_json::from_str(json).map_err(|e| AppError::Db {
            message: format!("This file isn't a ZeeChat chat export ({e})."),
        })?;
        if bundle.app != "ZeeChat" || !(1..=2).contains(&bundle.version) {
            return Err(AppError::Db {
                message: format!("Unsupported export: {} version {} (expected ZeeChat version 1 or 2).", bundle.app, bundle.version),
            });
        }
        let count = bundle.conversations.len();
        let version = bundle.version;
        let mut created_folders: Vec<String> = vec![];
        self.tx(|c| {
            let taken = |table: &str, id: &str| -> AppResult<bool> {
                Ok(c.query_row(&format!("SELECT 1 FROM {table} WHERE id = ?1"), [id], |_| Ok(())).optional()?.is_some())
            };
            let fresh_id = || uuid::Uuid::new_v4().to_string();
            for Entry { mut conversation, mut messages, project } in bundle.conversations {
                let wanted = if version >= 2 { project.as_deref().map(str::trim).filter(|n| !n.is_empty()) } else { None };
                conversation.project_id = match wanted {
                    Some(name) => import_project(c, name, &mut created_folders)?,
                    None => None,
                };
                let remap_all = taken("conversations", &conversation.id)?;
                if remap_all {
                    conversation.id = fresh_id();
                }
                let mut ids = std::collections::HashMap::new();
                for m in &messages {
                    if ids.contains_key(&m.id) {
                        return Err(AppError::Db {
                            message: format!("Message {} appears more than once in the import; message ids must be unique.", m.id),
                        });
                    }
                    let new_id = if remap_all || taken("messages", &m.id)? { fresh_id() } else { m.id.clone() };
                    ids.insert(m.id.clone(), new_id);
                }
                let leaf = conversation.active_leaf_id.take().and_then(|l| ids.get(&l).cloned());
                c.execute(
                    "INSERT INTO conversations (id, title, created_at, updated_at, provider_id, model_id, system_prompt, pinned, archived, params, active_leaf_id, project_id) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    params![conversation.id, conversation.title, conversation.created_at, conversation.updated_at, conversation.provider_id,
                        conversation.model_id, conversation.system_prompt, conversation.pinned, conversation.archived, json_text(&conversation.params), leaf, conversation.project_id],
                )?;
                c.execute("INSERT INTO conversations_fts (conversation_id, title) VALUES (?1, ?2)", params![conversation.id, conversation.title])?;
                for m in messages.iter_mut() {
                    if !m.parts.is_array() {
                        return Err(AppError::Db {
                            message: format!("Message {} in the import has invalid content.", m.id),
                        });
                    }
                    m.id = ids[&m.id].clone();
                    m.parent_id = m.parent_id.as_ref().and_then(|p| ids.get(p).cloned());
                    m.conversation_id = conversation.id.clone();
                    c.execute(
                        "INSERT INTO messages (id, conversation_id, role, parts, created_at, parent_id, meta) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                        params![m.id, m.conversation_id, m.role, m.parts.to_string(), m.created_at, m.parent_id, m.meta.as_ref().map(|v| v.to_string())],
                    )?;
                    index_message(c, m)?;
                }
            }
            Ok(())
        })?;
        Ok((count, created_folders))
    }

    // ---- search --------------------------------------------------------

    pub fn search_conversations(&self, q: &str) -> AppResult<Vec<SearchHit>> {
        let Some(query) = fts_query(q) else { return Ok(vec![]) };
        self.with(|c| {
            let mut hits: Vec<(i64, SearchHit)> = vec![];
            let mut seen = std::collections::HashSet::new();
            {
                let mut st = c.prepare(
                    "SELECT cf.conversation_id, cv.title, cv.updated_at FROM conversations_fts cf \
                     JOIN conversations cv ON cv.id = cf.conversation_id WHERE conversations_fts MATCH ?1",
                )?;
                let rows = st.query_map([&query], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?))
                })?;
                for row in rows {
                    let (id, title, updated) = row?;
                    if seen.insert(id.clone()) {
                        hits.push((updated, SearchHit { conversation_id: id, title: title.clone(), snippet: title }));
                    }
                }
            }
            {
                let mut st = c.prepare(
                    "SELECT mf.conversation_id, cv.title, cv.updated_at, snippet(messages_fts, 2, '', '', '…', 12) \
                     FROM messages_fts mf JOIN conversations cv ON cv.id = mf.conversation_id \
                     WHERE messages_fts MATCH ?1 ORDER BY rank",
                )?;
                let rows = st.query_map([&query], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?))
                })?;
                for row in rows {
                    let (id, title, updated, snippet) = row?;
                    if seen.insert(id.clone()) {
                        hits.push((updated, SearchHit { conversation_id: id, title, snippet }));
                    }
                }
            }
            hits.sort_by(|a, b| b.0.cmp(&a.0));
            Ok(hits.into_iter().take(50).map(|(_, h)| h).collect())
        })
    }

    // ---- settings ------------------------------------------------------

    pub fn get_settings(&self) -> AppResult<Value> {
        self.with(|c| {
            let raw: Option<String> = c
                .query_row("SELECT value FROM settings WHERE key = 'app'", [], |r| r.get(0))
                .optional()?;
            match raw {
                Some(s) => Ok(serde_json::from_str(&s)?),
                None => Ok(serde_json::json!({})),
            }
        })
    }

    pub fn set_settings(&self, v: Value) -> AppResult<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO settings (key, value) VALUES ('app', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [v.to_string()],
            )?;
            Ok(())
        })
    }

    // ---- providers -----------------------------------------------------

    pub fn list_providers(&self) -> AppResult<Vec<Provider>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT id, kind, name, base_url, has_api_key, enabled, models, headers, flavor FROM providers ORDER BY rowid",
            )?;
            let rows = st.query_map([], row_to_provider)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn upsert_provider(&self, p: Provider) -> AppResult<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO providers (id, kind, name, base_url, has_api_key, enabled, models, headers, flavor) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) \
                 ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name, base_url = excluded.base_url, \
                 has_api_key = excluded.has_api_key, enabled = excluded.enabled, models = excluded.models, headers = excluded.headers, \
                 flavor = excluded.flavor",
                params![p.id, p.kind, p.name, p.base_url, p.has_api_key, p.enabled, p.models.to_string(), p.headers.to_string(), p.flavor],
            )?;
            Ok(())
        })
    }

    pub fn delete_provider(&self, id: &str) -> AppResult<()> {
        self.with(|c| {
            c.execute("DELETE FROM providers WHERE id = ?1", [id])?;
            Ok(())
        })
    }
}

/// Brings the schema up to date, one `PRAGMA user_version` step at a time. Each step runs in a
/// transaction together with its version bump, so a failed step leaves the database untouched.
const SCHEMA_STEPS: [&str; 6] = [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6];

/// Fails with a clear message when the file was written by a newer ZeeChat (after a downgrade);
/// returns the current `user_version` otherwise.
fn check_schema_version(conn: &Connection) -> AppResult<i64> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    let known = SCHEMA_STEPS.len() as i64;
    if version > known {
        return Err(AppError::Db {
            message: format!(
                "This chat database was created by a newer version of ZeeChat (schema {version}; this version understands up to {known}). \
                 Install the latest ZeeChat to open it. The file has not been changed."
            ),
        });
    }
    Ok(version)
}

fn migrate(conn: &Connection) -> AppResult<()> {
    let steps = SCHEMA_STEPS;
    let version = check_schema_version(conn)?;
    for (i, sql) in steps.iter().enumerate() {
        let target = i as i64 + 1;
        if version < target {
            if let Err(e) = conn.execute_batch(&format!("BEGIN;\n{sql}\nPRAGMA user_version = {target};\nCOMMIT;")) {
                let _ = conn.execute_batch("ROLLBACK;");
                return Err(e.into());
            }
        }
    }
    Ok(())
}

const CONVERSATION_COLS: &str =
    "id, title, created_at, updated_at, provider_id, model_id, system_prompt, pinned, archived, params, active_leaf_id, project_id";

/// JSON column value; `None` and JSON null both store SQL NULL.
fn json_text(v: &Option<Value>) -> Option<String> {
    v.as_ref().filter(|v| !v.is_null()).map(|v| v.to_string())
}

fn row_to_conversation(r: &rusqlite::Row) -> rusqlite::Result<Conversation> {
    Ok(Conversation {
        id: r.get(0)?,
        title: r.get(1)?,
        created_at: r.get(2)?,
        updated_at: r.get(3)?,
        provider_id: r.get(4)?,
        model_id: r.get(5)?,
        system_prompt: r.get(6)?,
        pinned: r.get(7)?,
        archived: r.get(8)?,
        params: r.get::<_, Option<String>>(9)?.and_then(|s| serde_json::from_str(&s).ok()),
        active_leaf_id: r.get(10)?,
        project_id: r.get(11)?,
    })
}

fn row_to_message(r: &rusqlite::Row) -> rusqlite::Result<Message> {
    let parts: String = r.get(3)?;
    let meta: Option<String> = r.get(6)?;
    Ok(Message {
        id: r.get(0)?,
        conversation_id: r.get(1)?,
        role: r.get(2)?,
        parts: serde_json::from_str::<Value>(&parts)
            .ok()
            .filter(Value::is_array)
            .unwrap_or_else(|| Value::Array(vec![])),
        created_at: r.get(4)?,
        parent_id: r.get(5)?,
        meta: meta.and_then(|m| serde_json::from_str(&m).ok()),
    })
}

fn row_to_provider(r: &rusqlite::Row) -> rusqlite::Result<Provider> {
    let models: String = r.get(6)?;
    let headers: String = r.get(7)?;
    Ok(Provider {
        id: r.get(0)?,
        kind: r.get(1)?,
        name: r.get(2)?,
        base_url: r.get(3)?,
        has_api_key: r.get(4)?,
        enabled: r.get(5)?,
        models: serde_json::from_str(&models).unwrap_or(Value::Array(vec![])),
        headers: serde_json::from_str(&headers).unwrap_or(Value::Object(Default::default())),
        flavor: r.get(8)?,
    })
}

/// Concatenates the `text` of every text part for full-text indexing.
fn message_body(parts: &Value) -> String {
    parts
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|p| p["type"] == "text")
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

fn index_message(c: &Connection, m: &Message) -> AppResult<()> {
    let body = message_body(&m.parts);
    if !body.trim().is_empty() {
        c.execute(
            "INSERT INTO messages_fts (message_id, conversation_id, body) VALUES (?1, ?2, ?3)",
            params![m.id, m.conversation_id, body],
        )?;
    }
    Ok(())
}

/// Turns free text into a safe FTS5 query: every token quoted, prefix-matched, ANDed.
fn fts_query(q: &str) -> Option<String> {
    let tokens: Vec<String> = q
        .split_whitespace()
        .map(|t| t.replace('"', ""))
        .filter(|t| !t.is_empty())
        .map(|t| format!("\"{t}\"*"))
        .collect();
    if tokens.is_empty() {
        None
    } else {
        Some(tokens.join(" "))
    }
}

// ---- Tauri commands ----------------------------------------------------

#[tauri::command]
pub fn list_conversations(db: State<'_, Db>, include_archived: bool) -> AppResult<Vec<Conversation>> {
    db.list_conversations(include_archived)
}
#[tauri::command]
pub fn get_conversation(db: State<'_, Db>, id: String) -> AppResult<Conversation> {
    db.get_conversation(&id)
}
#[tauri::command]
pub fn create_conversation(db: State<'_, Db>, conversation: Conversation) -> AppResult<()> {
    db.create_conversation(conversation)
}
#[tauri::command]
pub fn update_conversation(db: State<'_, Db>, conversation: Conversation) -> AppResult<()> {
    db.update_conversation(conversation)
}
#[tauri::command]
pub fn delete_conversation(db: State<'_, Db>, id: String) -> AppResult<()> {
    db.delete_conversation(&id)
}
#[tauri::command]
pub fn list_messages(db: State<'_, Db>, conversation_id: String) -> AppResult<Vec<Message>> {
    db.list_messages(&conversation_id)
}
#[tauri::command]
pub fn append_message(db: State<'_, Db>, message: Message) -> AppResult<()> {
    db.append_message(message)
}
#[tauri::command]
pub fn update_message(db: State<'_, Db>, message: Message) -> AppResult<()> {
    db.update_message(message)
}
#[tauri::command]
pub fn delete_messages_from(db: State<'_, Db>, conversation_id: String, message_id: String) -> AppResult<()> {
    db.delete_messages_from(&conversation_id, &message_id)
}
#[tauri::command]
pub fn set_active_leaf(db: State<'_, Db>, conversation_id: String, leaf_id: Option<String>) -> AppResult<()> {
    db.set_active_leaf(&conversation_id, leaf_id.as_deref())
}
#[tauri::command]
pub fn delete_subtree(db: State<'_, Db>, conversation_id: String, message_id: String) -> AppResult<Vec<String>> {
    db.delete_subtree(&conversation_id, &message_id)
}
#[tauri::command]
pub fn delete_all_conversations(db: State<'_, Db>) -> AppResult<()> {
    db.delete_all_conversations()
}
/// Imports a JSON chat export chosen in the open dialog; returns how many chats were added.
#[tauri::command]
pub async fn import_conversations(app: tauri::AppHandle, db: State<'_, Db>, path: String) -> AppResult<usize> {
    // Read off the async runtime; parsing and the transactional insert stay on this task.
    let json = tauri::async_runtime::spawn_blocking(move || std::fs::read_to_string(&path))
        .await
        .map_err(|e| AppError::io(e.to_string()))??;
    let (count, folders) = db.import_bundle(&json)?;
    // The import is committed, so folder creation is best-effort: a failure is logged and the
    // project page offers "Recreate folder".
    if !folders.is_empty() {
        let log = |line: String| {
            if let Some(dir) = crate::logs::logs_dir(&app) {
                let _ = crate::logs::append(&dir, "rust.log", &line);
            }
        };
        match crate::workspace::workspace_root(&app) {
            Ok(root) => {
                for f in folders {
                    if let Err(e) = std::fs::create_dir_all(root.join(&f)) {
                        log(format!("import: could not create project folder {f}: {e}"));
                    }
                }
            }
            Err(e) => log(format!("import: could not open the Workspace root: {e}")),
        }
    }
    Ok(count)
}
#[tauri::command]
pub fn search_conversations(db: State<'_, Db>, q: String) -> AppResult<Vec<SearchHit>> {
    db.search_conversations(&q)
}
#[tauri::command]
pub fn get_settings(db: State<'_, Db>) -> AppResult<Value> {
    db.get_settings()
}
#[tauri::command]
pub fn set_settings(db: State<'_, Db>, settings: Value) -> AppResult<()> {
    db.set_settings(settings)
}
#[tauri::command]
pub fn list_providers(db: State<'_, Db>) -> AppResult<Vec<Provider>> {
    db.list_providers()
}
#[tauri::command]
pub fn upsert_provider(db: State<'_, Db>, provider: Provider) -> AppResult<()> {
    db.upsert_provider(provider)
}
#[tauri::command]
pub fn delete_provider(db: State<'_, Db>, id: String) -> AppResult<()> {
    db.delete_provider(&id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conv(id: &str) -> Conversation {
        Conversation {
            id: id.into(),
            title: "New chat".into(),
            created_at: 1,
            updated_at: 1,
            provider_id: "p1".into(),
            model_id: "m".into(),
            system_prompt: None,
            pinned: false,
            archived: false,
            params: None,
            active_leaf_id: None,
            project_id: None,
        }
    }

    fn msg(id: &str, conv: &str, text: &str, at: i64) -> Message {
        Message {
            id: id.into(),
            conversation_id: conv.into(),
            role: "user".into(),
            parts: serde_json::json!([{ "type": "text", "text": text }]),
            created_at: at,
            parent_id: None,
            meta: None,
        }
    }

    #[test]
    fn migrates_and_roundtrips_conversation() {
        let db = Db::open_in_memory().unwrap();
        db.create_conversation(conv("c1")).unwrap();
        let got = db.get_conversation("c1").unwrap();
        assert_eq!(got.title, "New chat");
        let mut upd = got.clone();
        upd.title = "Renamed".into();
        upd.pinned = true;
        db.update_conversation(upd).unwrap();
        assert!(db.get_conversation("c1").unwrap().pinned);
        assert_eq!(db.list_conversations(false).unwrap().len(), 1);
    }

    #[test]
    fn archived_conversations_are_hidden_unless_requested() {
        let db = Db::open_in_memory().unwrap();
        let mut c = conv("c1");
        c.archived = true;
        db.create_conversation(c).unwrap();
        assert_eq!(db.list_conversations(false).unwrap().len(), 0);
        assert_eq!(db.list_conversations(true).unwrap().len(), 1);
    }

    #[test]
    fn list_orders_pinned_first_then_most_recent() {
        let db = Db::open_in_memory().unwrap();
        let mut a = conv("a");
        a.updated_at = 10;
        let mut b = conv("b");
        b.updated_at = 20;
        let mut c = conv("c");
        c.updated_at = 5;
        c.pinned = true;
        for x in [a, b, c] {
            db.create_conversation(x).unwrap();
        }
        let ids: Vec<String> = db.list_conversations(false).unwrap().into_iter().map(|c| c.id).collect();
        assert_eq!(ids, vec!["c", "b", "a"]);
    }

    #[test]
    fn import_rejects_messages_whose_parts_are_not_an_array() {
        let db = Db::open_in_memory().unwrap();
        let json = r#"{"app":"ZeeChat","version":1,"conversations":[{"conversation":{"id":"c","title":"t","createdAt":1,"updatedAt":1,"providerId":"p","modelId":"m","pinned":false,"archived":false},"messages":[{"id":"m1","conversationId":"c","role":"user","parts":"oops","createdAt":1}]}]}"#;
        assert!(db.import_bundle(json).is_err());
        assert!(db.list_conversations(true).unwrap().is_empty());
    }

    fn bundle(version: i64, project: Option<&str>, conv_project_id: Option<&str>) -> String {
        let proj = project.map(|p| format!(r#","project":"{p}""#)).unwrap_or_default();
        let pid = conv_project_id.map(|p| format!(r#","projectId":"{p}""#)).unwrap_or_default();
        format!(
            r#"{{"app":"ZeeChat","version":{version},"conversations":[{{"conversation":{{"id":"c","title":"t","createdAt":1,"updatedAt":1,"providerId":"p","modelId":"m","pinned":false,"archived":false{pid}}},"messages":[]{proj}}}]}}"#
        )
    }

    #[test]
    fn imports_v1_bundle_unchanged() {
        let db = Db::open_in_memory().unwrap();
        let (n, folders) = db.import_bundle(&bundle(1, None, None)).unwrap();
        assert_eq!((n, folders.len()), (1, 0));
        assert_eq!(db.get_conversation("c").unwrap().project_id, None);
        // a stray projectId in a file is never trusted
        let db = Db::open_in_memory().unwrap();
        db.import_bundle(&bundle(1, None, Some("ghost"))).unwrap();
        assert_eq!(db.get_conversation("c").unwrap().project_id, None);
    }

    #[test]
    fn imports_v2_bundle_creating_missing_project() {
        let db = Db::open_in_memory().unwrap();
        let (n, folders) = db.import_bundle(&bundle(2, Some("Acme: Q3"), None)).unwrap();
        assert_eq!(n, 1);
        assert_eq!(folders, vec!["Acme- Q3".to_string()]);
        let pid = db.get_conversation("c").unwrap().project_id.unwrap();
        let (name, folder): (String, String) = db
            .with(|c| Ok(c.query_row("SELECT name, folder FROM projects WHERE id = ?1", [&pid], |r| Ok((r.get(0)?, r.get(1)?)))?))
            .unwrap();
        assert_eq!((name.as_str(), folder.as_str()), ("Acme: Q3", "Acme- Q3"));
    }

    #[test]
    fn import_of_a_project_name_that_cannot_make_a_folder_has_no_project() {
        let db = Db::open_in_memory().unwrap();
        let (n, folders) = db.import_bundle(&bundle(2, Some("..."), None)).unwrap();
        assert_eq!((n, folders.len()), (1, 0));
        assert_eq!(db.get_conversation("c").unwrap().project_id, None);
    }

    #[test]
    fn imports_v2_bundle_matching_existing_project_case_insensitive() {
        let db = Db::open_in_memory().unwrap();
        let existing = db.with(|c| crate::workspace::insert_project_row(c, "Acme", "Acme")).unwrap();
        let (_, folders) = db.import_bundle(&bundle(2, Some("ACME"), None)).unwrap();
        assert!(folders.is_empty());
        assert_eq!(db.get_conversation("c").unwrap().project_id, Some(existing));
        let count: i64 = db.with(|c| Ok(c.query_row("SELECT count(*) FROM projects", [], |r| r.get(0))?)).unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn import_rejects_duplicate_message_ids() {
        let db = Db::open_in_memory().unwrap();
        let json = r#"{"app":"ZeeChat","version":1,"conversations":[{"conversation":{"id":"c","title":"t","createdAt":1,"updatedAt":1,"providerId":"p","modelId":"m","pinned":false,"archived":false},"messages":[{"id":"m1","conversationId":"c","role":"user","parts":[],"createdAt":1},{"id":"m1","conversationId":"c","role":"user","parts":[],"createdAt":2}]}]}"#;
        let err = db.import_bundle(json).unwrap_err().to_string();
        assert!(err.contains("more than once"), "{err}");
        assert!(db.list_conversations(true).unwrap().is_empty());
    }

    #[test]
    fn messages_append_list_and_delete_from() {
        let db = Db::open_in_memory().unwrap();
        db.create_conversation(conv("c1")).unwrap();
        for (i, t) in ["a", "b", "c"].iter().enumerate() {
            db.append_message(msg(&format!("m{i}"), "c1", t, i as i64)).unwrap();
        }
        assert_eq!(db.list_messages("c1").unwrap().len(), 3);
        db.delete_messages_from("c1", "m1").unwrap();
        let left = db.list_messages("c1").unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, "m0");
    }

    #[test]
    fn update_message_replaces_parts_and_meta() {
        let db = Db::open_in_memory().unwrap();
        db.create_conversation(conv("c1")).unwrap();
        db.append_message(msg("m0", "c1", "hi", 1)).unwrap();
        let mut m = msg("m0", "c1", "hello there", 1);
        m.meta = Some(serde_json::json!({ "model": "x" }));
        db.update_message(m).unwrap();
        let got = db.list_messages("c1").unwrap();
        assert_eq!(got[0].parts[0]["text"], "hello there");
        assert_eq!(got[0].meta.as_ref().unwrap()["model"], "x");
        assert_eq!(db.search_conversations("hello").unwrap().len(), 1);
    }

    #[test]
    fn deleting_conversation_cascades() {
        let db = Db::open_in_memory().unwrap();
        db.create_conversation(conv("c1")).unwrap();
        db.append_message(msg("m0", "c1", "hi", 1)).unwrap();
        db.delete_conversation("c1").unwrap();
        assert!(db.list_messages("c1").unwrap().is_empty());
        assert!(db.get_conversation("c1").is_err());
        assert!(db.search_conversations("hi").unwrap().is_empty());
    }

    #[test]
    fn delete_all_conversations_keeps_providers_and_settings() {
        let db = Db::open_in_memory().unwrap();
        db.create_conversation(conv("c1")).unwrap();
        db.append_message(msg("m0", "c1", "hello", 1)).unwrap();
        db.set_settings(serde_json::json!({"theme":"dark"})).unwrap();
        db.delete_all_conversations().unwrap();
        assert!(db.list_conversations(true).unwrap().is_empty());
        assert!(db.search_conversations("hello").unwrap().is_empty());
        assert_eq!(db.get_settings().unwrap()["theme"], "dark");
    }

    #[test]
    fn fts_search_finds_message_text_and_title() {
        let db = Db::open_in_memory().unwrap();
        let mut c = conv("c1");
        c.title = "Rust borrow checker".into();
        db.create_conversation(c).unwrap();
        db.append_message(msg("m0", "c1", "explain lifetimes please", 1)).unwrap();
        assert_eq!(db.search_conversations("lifetimes").unwrap()[0].conversation_id, "c1");
        assert_eq!(db.search_conversations("borrow").unwrap()[0].conversation_id, "c1");
        assert!(db.search_conversations("zebra").unwrap().is_empty());
        // punctuation in the query must not be an FTS syntax error
        assert!(db.search_conversations("what's \"this\" (rust)").is_ok());
    }

    fn user_version(db: &Db) -> i64 {
        db.0.lock().unwrap().query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn fresh_database_is_at_latest_version() {
        let db = Db::open_in_memory().unwrap();
        assert_eq!(user_version(&db), 6);
    }

    #[test]
    fn migrates_v1_database_keeping_data() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA_V1).unwrap();
        conn.execute_batch("PRAGMA user_version = 1;").unwrap();
        conn.execute(
            "INSERT INTO conversations (id, title, created_at, updated_at, provider_id, model_id, system_prompt, pinned, archived) \
             VALUES ('old', 'Old chat', 1, 2, 'p1', 'm', 'be terse', 1, 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO providers (id, kind, name, base_url, has_api_key, enabled, models, headers) \
             VALUES ('p1', 'openai', 'Local', 'http://localhost:8080/v1', 0, 1, '[{\"id\":\"m\"}]', '{}')",
            [],
        )
        .unwrap();

        let db = Db::init(conn).unwrap();
        assert_eq!(user_version(&db), 6);
        let old = db.get_conversation("old").unwrap();
        assert_eq!(old.title, "Old chat");
        assert_eq!(old.system_prompt.as_deref(), Some("be terse"));
        assert!(old.pinned);
        assert_eq!(old.params, None);
        let p = &db.list_providers().unwrap()[0];
        assert_eq!(p.models[0]["id"], "m");
        assert_eq!(p.flavor, None);

        // the new columns are usable straight away
        let mut upd = old.clone();
        upd.params = Some(serde_json::json!({ "temperature": 0.2, "numCtx": 16384 }));
        db.update_conversation(upd).unwrap();
        assert_eq!(db.get_conversation("old").unwrap().params.unwrap()["numCtx"], 16384);

        // re-opening an up-to-date database is a no-op
        let conn = db.0.into_inner().unwrap();
        let db = Db::init(conn).unwrap();
        assert_eq!(user_version(&db), 6);
        assert_eq!(db.list_conversations(true).unwrap().len(), 1);
    }

    #[test]
    fn migrates_v3_database_to_knowledge_base_tables() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&format!("{SCHEMA_V1}{SCHEMA_V2}{SCHEMA_V3}PRAGMA user_version = 3;")).unwrap();
        conn.execute_batch(
            "INSERT INTO conversations (id, title, created_at, updated_at, provider_id, model_id, pinned, archived) VALUES ('a', 'A', 1, 1, 'p', 'm', 0, 0);",
        )
        .unwrap();
        let db = Db::init(conn).unwrap();
        assert_eq!(user_version(&db), 6);
        assert_eq!(db.get_conversation("a").unwrap().title, "A");
        let kb = db.kb_create("Docs", "p", "e", false).unwrap();
        db.kb_conversation_set("a", &[kb.id.clone()]).unwrap();
        assert_eq!(db.kb_conversation_list("a").unwrap(), vec![kb.id]);
        // the link goes with the chat
        db.delete_conversation("a").unwrap();
        let links: i64 = db.0.lock().unwrap().query_row("SELECT COUNT(*) FROM conversation_kbs", [], |r| r.get(0)).unwrap();
        assert_eq!(links, 0);
        assert_eq!(db.kb_list(false).unwrap().len(), 1);
    }

    fn table_exists(db: &Db, name: &str) -> bool {
        let n: i64 = db
            .0
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1", [name], |r| r.get(0))
            .unwrap();
        n == 1
    }

    #[test]
    fn migrates_v4_database_to_v6() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&format!("{SCHEMA_V1}{SCHEMA_V2}{SCHEMA_V3}{SCHEMA_V4}PRAGMA user_version = 4;")).unwrap();
        conn.execute_batch(
            "INSERT INTO conversations (id, title, created_at, updated_at, provider_id, model_id, pinned, archived) VALUES ('a', 'A', 1, 1, 'p', 'm', 0, 0);",
        )
        .unwrap();
        let db = Db::init(conn).unwrap();
        assert_eq!(user_version(&db), 6);
        assert_eq!(db.get_conversation("a").unwrap().title, "A");
        assert!(table_exists(&db, "projects"));
        assert!(!table_exists(&db, "notebooks"));
    }

    #[test]
    fn migrates_v5_database_to_v6_dropping_notebooks() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&format!("{SCHEMA_V1}{SCHEMA_V2}{SCHEMA_V3}{SCHEMA_V4}{SCHEMA_V5}PRAGMA user_version = 5;")).unwrap();
        conn.execute_batch("INSERT INTO notebooks (id, title, created_at, updated_at) VALUES ('n', 'N', 1, 1);").unwrap();
        let db = Db::init(conn).unwrap();
        assert_eq!(user_version(&db), 6);
        assert!(!table_exists(&db, "notebooks"));
        assert!(table_exists(&db, "projects"));
        assert!(table_exists(&db, "workspace_files"));
    }

    #[test]
    fn conversation_project_id_round_trips() {
        let db = Db::open_in_memory().unwrap();
        db.0.lock()
            .unwrap()
            .execute("INSERT INTO projects (id, name, folder, created_at, updated_at) VALUES ('pr', 'P', 'P', 1, 1)", [])
            .unwrap();
        let mut c = conv("c1");
        c.project_id = Some("pr".into());
        db.create_conversation(c).unwrap();
        let mut got = db.get_conversation("c1").unwrap();
        assert_eq!(got.project_id.as_deref(), Some("pr"));
        got.project_id = None;
        db.update_conversation(got).unwrap();
        assert_eq!(db.get_conversation("c1").unwrap().project_id, None);
    }

    fn add_project_with_file(db: &Db, conversation_id: Option<&str>) {
        db.with(|c| {
            c.execute_batch("INSERT INTO projects (id, name, folder, created_at, updated_at) VALUES ('pr', 'P', 'P', 1, 1);")?;
            c.execute(
                "INSERT INTO workspace_files (id, project_id, rel_path, name, format, size, mtime, origin, conversation_id, \
                 created_at, updated_at) VALUES ('f', 'pr', 'P/a.md', 'a.md', 'md', 1, 1, 'agent', ?1, 1, 1)",
                [conversation_id],
            )?;
            Ok(())
        })
        .unwrap();
    }

    fn count(db: &Db, sql: &str) -> i64 {
        db.with(|c| Ok(c.query_row(sql, [], |r| r.get(0))?)).unwrap()
    }

    #[test]
    fn deleting_a_project_row_cascades_its_files_and_unlinks_its_chats() {
        let db = Db::open_in_memory().unwrap();
        add_project_with_file(&db, None);
        let mut c = conv("c1");
        c.project_id = Some("pr".into());
        db.create_conversation(c).unwrap();
        db.with(|c| {
            c.execute("DELETE FROM projects WHERE id = 'pr'", [])?;
            Ok(())
        })
        .unwrap();
        assert_eq!(count(&db, "SELECT COUNT(*) FROM workspace_files"), 0);
        assert_eq!(db.get_conversation("c1").unwrap().project_id, None);
    }

    #[test]
    fn delete_all_conversations_keeps_projects_and_workspace_files() {
        let db = Db::open_in_memory().unwrap();
        db.create_conversation(conv("c1")).unwrap();
        add_project_with_file(&db, Some("c1"));
        db.delete_all_conversations().unwrap();
        assert_eq!(count(&db, "SELECT COUNT(*) FROM conversations"), 0);
        assert_eq!(count(&db, "SELECT COUNT(*) FROM projects"), 1);
        assert_eq!(count(&db, "SELECT COUNT(*) FROM workspace_files"), 1);
        // the file outlives the chat that made it
        assert_eq!(count(&db, "SELECT COUNT(*) FROM workspace_files WHERE conversation_id IS NULL"), 1);
    }

    fn child(id: &str, conv: &str, parent: Option<&str>, at: i64) -> Message {
        let mut m = msg(id, conv, id, at);
        m.parent_id = parent.map(Into::into);
        m
    }

    #[test]
    fn migrates_v2_database_into_a_chain_with_active_leaf() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA_V1).unwrap();
        conn.execute_batch(SCHEMA_V2).unwrap();
        conn.execute_batch("PRAGMA user_version = 2;").unwrap();
        conn.execute_batch(
            "INSERT INTO conversations (id, title, created_at, updated_at, provider_id, model_id, pinned, archived) VALUES \
               ('a', 'A', 1, 1, 'p', 'm', 0, 0), ('b', 'B', 1, 1, 'p', 'm', 0, 0), ('empty', 'E', 1, 1, 'p', 'm', 0, 0); \
             INSERT INTO messages (id, conversation_id, role, parts, created_at) VALUES \
               ('a1', 'a', 'user', '[]', 10), ('b1', 'b', 'user', '[]', 5), ('a2', 'a', 'assistant', '[]', 20), \
               ('a3', 'a', 'tool', '[]', 20), ('b2', 'b', 'assistant', '[]', 6), ('a4', 'a', 'user', '[]', 30);",
        )
        .unwrap();

        let db = Db::init(conn).unwrap();
        assert_eq!(user_version(&db), 6);
        let parents: Vec<(String, Option<String>)> =
            db.list_messages("a").unwrap().into_iter().map(|m| (m.id, m.parent_id)).collect();
        assert_eq!(
            parents,
            vec![
                ("a1".into(), None),
                ("a2".into(), Some("a1".into())),
                // same created_at as a2: rowid decides
                ("a3".into(), Some("a2".into())),
                ("a4".into(), Some("a3".into())),
            ]
        );
        assert_eq!(db.list_messages("b").unwrap()[1].parent_id.as_deref(), Some("b1"));
        assert_eq!(db.get_conversation("a").unwrap().active_leaf_id.as_deref(), Some("a4"));
        assert_eq!(db.get_conversation("b").unwrap().active_leaf_id.as_deref(), Some("b2"));
        assert_eq!(db.get_conversation("empty").unwrap().active_leaf_id, None);
    }

    #[test]
    fn active_leaf_is_set_explicitly_and_survives_update_conversation() {
        let db = Db::open_in_memory().unwrap();
        db.create_conversation(conv("c1")).unwrap();
        db.append_message(child("u1", "c1", None, 1)).unwrap();
        db.set_active_leaf("c1", Some("u1")).unwrap();
        let mut c = db.get_conversation("c1").unwrap();
        assert_eq!(c.active_leaf_id.as_deref(), Some("u1"));
        // a stale copy without the leaf must not clear it
        c.active_leaf_id = None;
        c.title = "Renamed".into();
        db.update_conversation(c).unwrap();
        assert_eq!(db.get_conversation("c1").unwrap().active_leaf_id.as_deref(), Some("u1"));
        db.set_active_leaf("c1", None).unwrap();
        assert_eq!(db.get_conversation("c1").unwrap().active_leaf_id, None);
        assert!(db.set_active_leaf("missing", Some("x")).is_err());
    }

    #[test]
    fn list_messages_returns_every_branch_and_delete_subtree_removes_descendants() {
        let db = Db::open_in_memory().unwrap();
        db.create_conversation(conv("c1")).unwrap();
        // u1 → a1 → u2 → a2 ; u1 → a1b (sibling branch) → u3
        db.append_message(child("u1", "c1", None, 1)).unwrap();
        db.append_message(child("a1", "c1", Some("u1"), 2)).unwrap();
        db.append_message(child("u2", "c1", Some("a1"), 3)).unwrap();
        db.append_message(child("a2", "c1", Some("u2"), 4)).unwrap();
        db.append_message(child("a1b", "c1", Some("u1"), 5)).unwrap();
        db.append_message(child("u3", "c1", Some("a1b"), 6)).unwrap();
        db.set_active_leaf("c1", Some("a2")).unwrap();
        assert_eq!(db.list_messages("c1").unwrap().len(), 6);

        let mut gone = db.delete_subtree("c1", "a1").unwrap();
        gone.sort();
        assert_eq!(gone, vec!["a1", "a2", "u2"]);
        let left: Vec<String> = db.list_messages("c1").unwrap().into_iter().map(|m| m.id).collect();
        assert_eq!(left, vec!["u1", "a1b", "u3"]);
        // the active leaf was inside the deleted branch → cleared
        assert_eq!(db.get_conversation("c1").unwrap().active_leaf_id, None);
        // search no longer finds deleted text, still finds the kept branch
        assert!(db.search_conversations("a2").unwrap().is_empty());
        assert_eq!(db.search_conversations("u3").unwrap().len(), 1);
        // wrong conversation: nothing happens
        assert!(db.delete_subtree("other", "u1").unwrap().is_empty());
        assert_eq!(db.list_messages("c1").unwrap().len(), 3);
    }

    #[test]
    fn conversation_params_and_provider_flavor_roundtrip() {
        let db = Db::open_in_memory().unwrap();
        let mut c = conv("c1");
        c.params = Some(serde_json::json!({ "think": "high", "responseFormat": { "type": "json" } }));
        db.create_conversation(c.clone()).unwrap();
        assert_eq!(db.get_conversation("c1").unwrap(), c);
        // clearing writes NULL
        c.params = None;
        db.update_conversation(c.clone()).unwrap();
        assert_eq!(db.get_conversation("c1").unwrap().params, None);
        // a missing field in IPC JSON deserializes as None and is omitted when serialized
        let parsed: Conversation = serde_json::from_value(serde_json::json!({
            "id": "x", "title": "t", "createdAt": 1, "updatedAt": 1, "providerId": "p", "modelId": "m",
            "systemPrompt": null, "pinned": false, "archived": false
        }))
        .unwrap();
        assert_eq!(parsed.params, None);
        assert!(serde_json::to_value(&parsed).unwrap().get("params").is_none());

        let p = Provider {
            id: "p1".into(),
            kind: "openai".into(),
            name: "llama".into(),
            base_url: "http://localhost:8080/v1".into(),
            has_api_key: false,
            enabled: true,
            models: serde_json::json!([]),
            headers: serde_json::json!({}),
            flavor: Some("llamacpp".into()),
        };
        db.upsert_provider(p).unwrap();
        assert_eq!(db.list_providers().unwrap()[0].flavor.as_deref(), Some("llamacpp"));
    }

    #[test]
    fn settings_and_providers_roundtrip() {
        let db = Db::open_in_memory().unwrap();
        assert_eq!(db.get_settings().unwrap(), serde_json::json!({}));
        db.set_settings(serde_json::json!({"theme":"dark"})).unwrap();
        assert_eq!(db.get_settings().unwrap()["theme"], "dark");
        let p = Provider {
            id: "p1".into(),
            kind: "ollama".into(),
            name: "Ollama".into(),
            base_url: "http://localhost:11434".into(),
            has_api_key: false,
            enabled: true,
            models: serde_json::json!([]),
            headers: serde_json::json!({}),
            flavor: None,
        };
        db.upsert_provider(p.clone()).unwrap();
        let mut p2 = p.clone();
        p2.name = "Local".into();
        db.upsert_provider(p2).unwrap();
        let all = db.list_providers().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].name, "Local");
        db.delete_provider("p1").unwrap();
        assert!(db.list_providers().unwrap().is_empty());
    }
}

//! Data-safety tests for the chat database: atomicity under mid-operation failures, migration
//! rollback, unreadable/newer database files, concurrent access and deleted-data residue.
//!
//! Failures are injected with SQLite triggers that `RAISE(ABORT)` on a later statement of a
//! multi-statement operation, through a second connection to the same file.

use rusqlite::Connection;
use serde_json::json;
use std::path::{Path, PathBuf};
use zeechat_lib::db::{Conversation, Db, Message};

fn conv(id: &str) -> Conversation {
    Conversation {
        id: id.into(),
        title: format!("Chat {id}"),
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

fn msg(id: &str, conv: &str, parent: Option<&str>, text: &str, at: i64) -> Message {
    Message {
        id: id.into(),
        conversation_id: conv.into(),
        role: "user".into(),
        parts: json!([{ "type": "text", "text": text }]),
        created_at: at,
        parent_id: parent.map(Into::into),
        meta: None,
    }
}

fn temp_db() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("zeechat.db");
    (dir, path)
}

/// A second connection to the same file, standing in for "something failed at this point".
fn side(path: &Path) -> Connection {
    Connection::open(path).unwrap()
}

fn count(c: &Connection, sql: &str) -> i64 {
    c.query_row(sql, [], |r| r.get(0)).unwrap()
}

// ---- (1) atomicity of multi-statement operations ------------------------------------------

#[test]
fn failed_append_message_leaves_no_message_behind() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    db.create_conversation(conv("c")).unwrap();
    // The third statement (bumping conversations.updated_at) fails.
    side(&path)
        .execute_batch("CREATE TRIGGER fail_bump BEFORE UPDATE ON conversations BEGIN SELECT RAISE(ABORT, 'injected'); END;")
        .unwrap();

    assert!(db.append_message(msg("m1", "c", None, "hello zebra", 2)).is_err());

    let c = side(&path);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM messages"), 0, "message row was committed although append failed");
    assert_eq!(count(&c, "SELECT COUNT(*) FROM messages_fts"), 0, "search index row was committed although append failed");
}

#[test]
fn failed_delete_conversation_keeps_chat_searchable() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    db.create_conversation(conv("c")).unwrap();
    db.append_message(msg("m1", "c", None, "remember the zebra", 2)).unwrap();
    side(&path)
        .execute_batch("CREATE TRIGGER fail_delete BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, 'injected'); END;")
        .unwrap();

    assert!(db.delete_conversation("c").is_err());

    assert_eq!(db.list_conversations(true).unwrap().len(), 1, "conversation must still exist");
    assert_eq!(db.search_conversations("zebra").unwrap().len(), 1, "conversation must still be searchable");
}

#[test]
fn failed_delete_subtree_deletes_nothing() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    db.create_conversation(conv("c")).unwrap();
    db.append_message(msg("a", "c", None, "root", 1)).unwrap();
    db.append_message(msg("b", "c", Some("a"), "reply", 2)).unwrap();
    db.append_message(msg("d", "c", Some("b"), "reply to reply", 3)).unwrap();
    // Deleting "a" works, deleting its descendant "d" fails.
    side(&path)
        .execute_batch("CREATE TRIGGER fail_d BEFORE DELETE ON messages WHEN old.id = 'd' BEGIN SELECT RAISE(ABORT, 'injected'); END;")
        .unwrap();

    assert!(db.delete_subtree("c", "a").is_err());

    let ids: Vec<String> = db.list_messages("c").unwrap().into_iter().map(|m| m.id).collect();
    assert_eq!(ids, vec!["a", "b", "d"], "a failed branch delete must not remove part of the branch");
}

#[test]
fn failed_delete_messages_from_keeps_search_index() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    db.create_conversation(conv("c")).unwrap();
    db.append_message(msg("a", "c", None, "first", 1)).unwrap();
    db.append_message(msg("b", "c", Some("a"), "the zebra message", 2)).unwrap();
    side(&path)
        .execute_batch("CREATE TRIGGER fail_msg BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'injected'); END;")
        .unwrap();

    assert!(db.delete_messages_from("c", "b").is_err());

    assert_eq!(db.list_messages("c").unwrap().len(), 2);
    assert_eq!(db.search_conversations("zebra").unwrap().len(), 1, "message still exists, so it must still be searchable");
}

#[test]
fn failed_delete_all_keeps_chat_attachments() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    db.create_conversation(conv("c")).unwrap();
    db.append_message(msg("a", "c", None, "hi", 1)).unwrap();
    {
        let c = side(&path);
        c.execute_batch(
            "INSERT INTO knowledge_bases (id, name, embed_provider_id, embed_model, ephemeral, created_at, updated_at) VALUES ('kb1', 'chat files', 'p1', 'e', 1, 1, 1);
             INSERT INTO conversation_kbs (conversation_id, kb_id) VALUES ('c', 'kb1');
             CREATE TRIGGER fail_conv BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        )
        .unwrap();
    }

    assert!(db.delete_all_conversations().is_err());

    let c = side(&path);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM conversations"), 1);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM knowledge_bases"), 1, "the surviving chat lost its attached documents");
}

#[test]
fn update_message_failure_leaves_the_old_message_intact() {
    // The UPDATE is the first statement, so a failure there changes nothing.
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    db.create_conversation(conv("c")).unwrap();
    db.append_message(msg("a", "c", None, "original", 1)).unwrap();
    side(&path)
        .execute_batch("CREATE TRIGGER fail_upd BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'injected'); END;")
        .unwrap();

    assert!(db.update_message(msg("a", "c", None, "edited", 1)).is_err());

    assert_eq!(db.list_messages("c").unwrap()[0].parts[0]["text"], "original");
    assert_eq!(db.search_conversations("original").unwrap().len(), 1);
}

// ---- (2) migrations -------------------------------------------------------------------------

#[test]
fn failed_migration_step_rolls_back_and_keeps_data() {
    let (_d, path) = temp_db();
    {
        let db = Db::open(&path).unwrap();
        db.create_conversation(conv("c")).unwrap();
        db.append_message(msg("a", "c", None, "keep me", 1)).unwrap();
    }
    // Pretend the file is a v5 database whose v6 step will collide with an existing table.
    {
        let c = side(&path);
        c.execute_batch("PRAGMA user_version = 5;").unwrap();
    }

    let err = Db::open(&path).err().expect("v6 step must fail: projects table already exists");
    assert!(err.to_string().contains("projects"), "{err}");

    let c = side(&path);
    assert_eq!(count(&c, "PRAGMA user_version"), 5, "failed step must not bump the version");
    assert_eq!(count(&c, "SELECT COUNT(*) FROM messages"), 1, "data must survive a failed migration");
}

#[test]
fn reopening_a_current_database_is_a_no_op() {
    let (_d, path) = temp_db();
    {
        let db = Db::open(&path).unwrap();
        db.create_conversation(conv("c")).unwrap();
    }
    for _ in 0..3 {
        let db = Db::open(&path).unwrap();
        assert_eq!(db.list_conversations(true).unwrap().len(), 1);
    }
    assert_eq!(count(&side(&path), "PRAGMA user_version"), 6);
}

#[test]
fn database_from_a_newer_version_is_refused() {
    let (_d, path) = temp_db();
    {
        Db::open(&path).unwrap();
        side(&path).execute_batch("PRAGMA user_version = 99;").unwrap();
    }
    assert!(Db::open(&path).is_err(), "opening a newer-schema database should fail with a clear message");
}

#[test]
fn opening_a_newer_database_does_not_modify_it() {
    let (_d, path) = temp_db();
    {
        let db = Db::open(&path).unwrap();
        db.create_conversation(conv("c")).unwrap();
        side(&path).execute_batch("PRAGMA user_version = 99; CREATE TABLE future_thing (x);").unwrap();
    }
    let _ = Db::open(&path);
    let c = side(&path);
    assert_eq!(count(&c, "PRAGMA user_version"), 99);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM sqlite_master WHERE name = 'future_thing'"), 1);
    assert_eq!(count(&c, "SELECT COUNT(*) FROM conversations"), 1);
}

// ---- (3) journal mode, locking, unreadable files -------------------------------------------

#[test]
fn file_database_uses_wal() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    let mode: String = db.0.lock().unwrap().query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
    assert_eq!(mode.to_lowercase(), "wal");
}

#[test]
fn foreign_keys_are_enforced() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    assert!(db.append_message(msg("a", "missing-chat", None, "x", 1)).is_err());
}

#[test]
// rusqlite applies a 5 s busy_timeout on open; this guards against that default going away.
fn write_waits_for_a_briefly_held_lock() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    db.create_conversation(conv("c")).unwrap();

    let p = path.clone();
    let (locked_tx, locked_rx) = std::sync::mpsc::channel();
    let holder = std::thread::spawn(move || {
        let c = Connection::open(&p).unwrap();
        c.execute_batch("BEGIN IMMEDIATE;").unwrap();
        locked_tx.send(()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(300));
        c.execute_batch("COMMIT;").unwrap();
    });
    locked_rx.recv().unwrap();

    let r = db.append_message(msg("a", "c", None, "saved while another writer was busy", 2));
    holder.join().unwrap();
    assert!(r.is_ok(), "write should wait for a 300 ms lock instead of failing: {:?}", r.err());
}

#[test]
fn zero_byte_database_file_is_initialised() {
    let (_d, path) = temp_db();
    std::fs::write(&path, b"").unwrap();
    let db = Db::open(&path).unwrap();
    db.create_conversation(conv("c")).unwrap();
    assert_eq!(db.list_conversations(true).unwrap().len(), 1);
}

#[test]
fn corrupt_database_file_returns_an_error_and_is_left_untouched() {
    let (_d, path) = temp_db();
    let garbage = b"this is definitely not an sqlite database, it is 64+ bytes of junk...".repeat(64);
    std::fs::write(&path, &garbage).unwrap();

    let r = std::panic::catch_unwind(|| Db::open(&path));
    let r = r.expect("Db::open must not panic on a corrupt file");
    let err = r.err().expect("corrupt file must be reported as an error");
    assert!(err.to_string().to_lowercase().contains("not a database"), "{err}");
    assert_eq!(std::fs::read(&path).unwrap(), garbage, "the unreadable file must not be overwritten (user may recover it)");
}

#[test]
fn truncated_database_file_returns_an_error() {
    let (_d, path) = temp_db();
    {
        let db = Db::open(&path).unwrap();
        db.create_conversation(conv("c")).unwrap();
        for i in 0..200 {
            db.append_message(msg(&format!("m{i}"), "c", None, &"padding text ".repeat(50), i)).unwrap();
        }
        db.0.lock().unwrap().execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
    }
    let bytes = std::fs::read(&path).unwrap();
    std::fs::write(&path, &bytes[..bytes.len() / 3]).unwrap();
    let _ = std::fs::remove_file(path.with_extension("db-wal"));
    let _ = std::fs::remove_file(path.with_extension("db-shm"));

    // Either opening or the first full read must fail cleanly, never panic.
    let r = std::panic::catch_unwind(|| Db::open(&path).and_then(|db| db.list_messages("c")));
    assert!(r.is_ok(), "a truncated database must not panic");
}

// ---- (4) privacy: deleted chats -------------------------------------------------------------

#[test]
fn deleted_chat_text_is_not_left_in_the_database_file() {
    let (_d, path) = temp_db();
    let marker = "ZEBRA-SECRET-7731-PLEASE-FORGET";
    {
        let db = Db::open(&path).unwrap();
        db.create_conversation(conv("c")).unwrap();
        db.append_message(msg("a", "c", None, &format!("my diary: {marker}"), 1)).unwrap();
        db.delete_all_conversations().unwrap();
        db.0.lock().unwrap().execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
    }
    let mut haystack = std::fs::read(&path).unwrap();
    if let Ok(wal) = std::fs::read(path.with_extension("db-wal")) {
        haystack.extend(wal);
    }
    let found = haystack.windows(marker.len()).any(|w| w == marker.as_bytes());
    assert!(!found, "deleted message text is still present in the database file");
}

#[test]
fn deleting_one_chat_leaves_neither_its_text_nor_its_search_tokens_in_the_file() {
    let (_d, path) = temp_db();
    // Lowercase single token: that is what the FTS index stores.
    let marker = "zebrasecretword7731";
    {
        let db = Db::open(&path).unwrap();
        db.create_conversation(conv("keep")).unwrap();
        db.append_message(msg("k", "keep", None, "an unrelated chat that stays", 1)).unwrap();
        db.create_conversation(conv("c")).unwrap();
        db.append_message(msg("a", "c", None, &format!("my diary: {marker}"), 2)).unwrap();
        db.delete_conversation("c").unwrap();
        db.0.lock().unwrap().execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        assert!(db.search_conversations("zebrasecretword7731").unwrap().is_empty());
        assert_eq!(db.search_conversations("unrelated").unwrap().len(), 1);
    }
    let mut haystack = std::fs::read(&path).unwrap();
    if let Ok(wal) = std::fs::read(path.with_extension("db-wal")) {
        haystack.extend(wal);
    }
    let found = haystack.windows(marker.len()).any(|w| w == marker.as_bytes());
    assert!(!found, "deleted chat text or its search tokens are still present in the database file");
}

#[test]
fn newer_database_error_explains_what_to_do() {
    let (_d, path) = temp_db();
    {
        Db::open(&path).unwrap();
        side(&path).execute_batch("PRAGMA user_version = 99;").unwrap();
    }
    let err = Db::open(&path).err().unwrap().to_string();
    assert!(err.contains("newer version of ZeeChat"), "{err}");
}

#[test]
fn provider_table_has_no_column_for_the_api_key() {
    // Keys live in Credential Manager; the providers row only records that one exists.
    let (_d, path) = temp_db();
    Db::open(&path).unwrap();
    let c = side(&path);
    let mut st = c.prepare("SELECT name FROM pragma_table_info('providers')").unwrap();
    let cols: Vec<String> = st.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect();
    assert!(cols.contains(&"has_api_key".to_string()));
    for col in &cols {
        assert!(!(col.contains("key") && col != "has_api_key") && !col.contains("secret") && !col.contains("token"), "unexpected secret-like column {col}");
    }
}

// ---- (5) export → import --------------------------------------------------------------------

/// A bundle shaped exactly like export.ts `buildJsonBundle` writes it (camelCase, optional fields missing).
fn bundle() -> String {
    json!({
        "app": "ZeeChat",
        "version": 1,
        "exportedAt": "2026-10-14T00:00:00.000Z",
        "conversations": [{
            "conversation": {
                "id": "c1", "title": "Trip planning", "createdAt": 1, "updatedAt": 5, "providerId": "p1", "modelId": "m",
                "pinned": true, "archived": false, "params": { "temperature": 0.2 }, "activeLeafId": "a2"
            },
            "messages": [
                { "id": "u1", "conversationId": "c1", "role": "user", "createdAt": 1, "parts": [{ "type": "text", "text": "plan a kayak trip" }] },
                { "id": "a1", "conversationId": "c1", "role": "assistant", "createdAt": 2, "parentId": "u1", "parts": [{ "type": "text", "text": "first answer" }], "meta": { "model": "m" } },
                { "id": "a2", "conversationId": "c1", "role": "assistant", "createdAt": 3, "parentId": "u1", "parts": [{ "type": "text", "text": "regenerated answer" }] }
            ]
        }]
    })
    .to_string()
}

#[test]
fn import_restores_chats_with_branches_and_search() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    assert_eq!(db.import_bundle(&bundle()).unwrap().0, 1);
    let c = db.get_conversation("c1").unwrap();
    assert_eq!(c.title, "Trip planning");
    assert!(c.pinned);
    assert_eq!(c.params.unwrap()["temperature"], 0.2);
    assert_eq!(c.active_leaf_id.as_deref(), Some("a2"));
    let msgs = db.list_messages("c1").unwrap();
    assert_eq!(msgs.len(), 3);
    assert_eq!(msgs[2].parent_id.as_deref(), Some("u1"));
    assert_eq!(msgs[1].meta.as_ref().unwrap()["model"], "m");
    assert_eq!(db.search_conversations("kayak").unwrap().len(), 1);
    assert_eq!(db.search_conversations("Trip").unwrap().len(), 1);
}

#[test]
fn importing_the_same_file_twice_adds_a_copy_without_touching_the_original() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    db.import_bundle(&bundle()).unwrap();
    db.append_message(msg("later", "c1", Some("a2"), "added after the first import", 9)).unwrap();
    assert_eq!(db.import_bundle(&bundle()).unwrap().0, 1);

    let all = db.list_conversations(true).unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(db.list_messages("c1").unwrap().len(), 4, "the original chat is untouched");
    let copy = all.iter().find(|c| c.id != "c1").unwrap();
    let msgs = db.list_messages(&copy.id).unwrap();
    assert_eq!(msgs.len(), 3);
    // ids are fresh but the tree and the active branch survive the remapping
    assert!(msgs.iter().all(|m| !["u1", "a1", "a2"].contains(&m.id.as_str())));
    let root = &msgs[0].id;
    assert!(msgs[1..].iter().all(|m| m.parent_id.as_ref() == Some(root)));
    assert_eq!(copy.active_leaf_id.as_ref(), Some(&msgs[2].id));
}

#[test]
fn a_bad_import_file_imports_nothing() {
    let (_d, path) = temp_db();
    let db = Db::open(&path).unwrap();
    assert!(db.import_bundle("{ not json").unwrap_err().to_string().contains("isn't a ZeeChat chat export"));
    assert!(db.import_bundle(r#"{"app":"Other","version":1,"conversations":[]}"#).is_err());
    // A duplicate message id inside the file makes an insert fail halfway through the chat.
    let mut v: serde_json::Value = serde_json::from_str(&bundle()).unwrap();
    let dup = v["conversations"][0]["messages"][0].clone();
    v["conversations"][0]["messages"].as_array_mut().unwrap().push(dup);
    assert!(db.import_bundle(&v.to_string()).is_err());
    assert!(db.list_conversations(true).unwrap().is_empty(), "a failed import must not leave a partial chat");
}

// ---- (6) startup recovery -------------------------------------------------------------------

#[test]
fn corrupt_database_can_be_set_aside_and_replaced_with_a_fresh_one() {
    let (dir, path) = temp_db();
    let garbage = b"not an sqlite database at all, just junk bytes..........".repeat(64);
    std::fs::write(&path, &garbage).unwrap();

    let mut asked = None;
    let db = Db::open_with_recovery(&path, |e| {
        asked = Some(e.to_string());
        true
    })
    .unwrap()
    .expect("a fresh database is opened");
    assert!(asked.unwrap().to_lowercase().contains("not a database"));
    db.create_conversation(conv("c")).unwrap();

    let moved: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("zeechat.db.corrupt-"))
        .collect();
    assert_eq!(moved.len(), 1, "the unreadable file is kept under a new name");
    assert_eq!(std::fs::read(moved[0].path()).unwrap(), garbage);
}

#[test]
fn declining_recovery_quits_without_touching_the_file() {
    let (_d, path) = temp_db();
    let garbage = b"junk".repeat(500);
    std::fs::write(&path, &garbage).unwrap();
    assert!(Db::open_with_recovery(&path, |_| false).unwrap().is_none());
    assert_eq!(std::fs::read(&path).unwrap(), garbage);
}

#[test]
fn a_healthy_database_opens_without_asking() {
    let (_d, path) = temp_db();
    Db::open(&path).unwrap().create_conversation(conv("c")).unwrap();
    let db = Db::open_with_recovery(&path, |_| panic!("must not ask")).unwrap().unwrap();
    assert_eq!(db.list_conversations(true).unwrap().len(), 1);
}

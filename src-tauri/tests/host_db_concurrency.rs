//! The desktop app may be open and writing the database while the terminal's host reads it:
//! the host's reads must not fail with "database is locked".

use serde_json::json;
use std::time::{Duration, Instant};
use zeechat_lib::db::{Db, Provider};

fn provider(id: &str, n: u64) -> Provider {
    Provider {
        id: id.into(),
        kind: "openai".into(),
        name: format!("Provider {id} rev {n}"),
        base_url: "http://example.invalid/v1".into(),
        has_api_key: false,
        enabled: true,
        models: json!([{ "id": format!("m{n}") }]),
        headers: json!({}),
        flavor: None,
    }
}

#[test]
fn reads_succeed_while_another_connection_writes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("zeechat.db");
    let writer_db = Db::open(&path).unwrap(); // the desktop app
    let reader_db = Db::open(&path).unwrap(); // the host
    writer_db.upsert_provider(provider("p0", 0)).unwrap();

    let writer = std::thread::spawn(move || -> u64 {
        let start = Instant::now();
        let mut n = 0u64;
        while start.elapsed() < Duration::from_secs(2) {
            {
                let conn = writer_db.0.lock().unwrap();
                conn.execute_batch("BEGIN IMMEDIATE;").unwrap();
                drop(conn);
                for i in 0..5 {
                    writer_db.upsert_provider(provider(&format!("p{i}"), n)).unwrap();
                }
                // Hold the write lock a moment, as a slow desktop transaction would.
                std::thread::sleep(Duration::from_millis(2));
                writer_db.0.lock().unwrap().execute_batch("COMMIT;").unwrap();
            }
            n += 1;
        }
        n
    });

    for i in 0..200 {
        let list = reader_db.list_providers().unwrap_or_else(|e| panic!("read {i} failed: {e}"));
        assert!(!list.is_empty());
        let _ = reader_db.get_settings().unwrap_or_else(|e| panic!("settings read {i} failed: {e}"));
        std::thread::sleep(Duration::from_millis(5));
    }
    let commits = writer.join().unwrap();
    assert!(commits > 10, "the writer kept writing ({commits} transactions)");
}

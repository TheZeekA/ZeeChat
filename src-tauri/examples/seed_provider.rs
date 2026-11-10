//! Dev-only: seeds a scratch ZeeChat database with an OpenAI-compatible provider pointing at the
//! mock server (`scripts/dev/mock-openai.mjs`, port 8089) and makes its model the default. Used by
//! `scripts/dev/cli-smoke.ps1`; the shipped host has no write commands on purpose.
//!
//!   cargo run --manifest-path src-tauri/Cargo.toml --example seed_provider -- [<data dir>]
//!
//! The data dir comes from the argument, else `ZEECHAT_DATA_DIR`. It refuses to touch the real
//! data folder (`%APPDATA%\com.zeechat.app`). No API key is stored (the mock needs none).

use std::path::{Path, PathBuf};

use serde_json::json;
use zeechat_lib::db::{Db, Provider};

const PROVIDER_ID: &str = "smoke-mock";
const MODEL_ID: &str = "mock-gpt-vision";

/// Lower-case, `\`-separated, without a trailing separator (for comparing Windows paths).
fn norm(p: &Path) -> String {
    let s = p.to_string_lossy().replace('/', "\\").to_lowercase();
    let s = s.strip_prefix("\\\\?\\").unwrap_or(&s).to_string();
    s.trim_end_matches('\\').to_string()
}

fn real_data_dir() -> Option<PathBuf> {
    std::env::var_os("APPDATA").filter(|a| !a.is_empty()).map(|a| PathBuf::from(a).join("com.zeechat.app"))
}

fn main() {
    let arg = std::env::args_os().nth(1).filter(|a| !a.is_empty());
    let env = std::env::var_os("ZEECHAT_DATA_DIR").filter(|d| !d.is_empty());
    let Some(dir) = arg.or(env).map(PathBuf::from) else {
        eprintln!("seed_provider: pass a scratch data dir or set ZEECHAT_DATA_DIR (refusing to guess)");
        std::process::exit(2);
    };
    if !dir.is_absolute() {
        eprintln!("seed_provider: the data dir must be an absolute path: {}", dir.display());
        std::process::exit(2);
    }
    let dir_n = norm(&dir);
    let resolved_n = std::fs::canonicalize(&dir).map(|p| norm(&p)).unwrap_or_else(|_| dir_n.clone());
    if let Some(real) = real_data_dir() {
        let real_n = norm(&real);
        let real_resolved_n = std::fs::canonicalize(&real).map(|p| norm(&p)).unwrap_or_else(|_| real_n.clone());
        for candidate in [&dir_n, &resolved_n] {
            for r in [&real_n, &real_resolved_n] {
                if candidate == r || candidate.starts_with(&format!("{r}\\")) || r.starts_with(&format!("{candidate}\\")) {
                    eprintln!("seed_provider: refusing to write to the real ZeeChat data folder ({})", real.display());
                    std::process::exit(2);
                }
            }
        }
    }

    let db = Db::open(&dir.join("zeechat.db")).unwrap_or_else(|e| {
        eprintln!("seed_provider: cannot open the database: {e:?}");
        std::process::exit(1);
    });
    db.upsert_provider(Provider {
        id: PROVIDER_ID.into(),
        kind: "openai".into(),
        name: "Mock (smoke)".into(),
        base_url: "http://127.0.0.1:8089/v1".into(),
        has_api_key: false,
        enabled: true,
        models: json!([{ "id": MODEL_ID, "tools": true, "contextLength": 32768 }]),
        headers: json!({}),
        flavor: Some("generic".into()),
    })
    .expect("upsert provider");

    let mut settings = db.get_settings().expect("read settings");
    if !settings.is_object() {
        settings = json!({});
    }
    settings["defaultProviderId"] = json!(PROVIDER_ID);
    settings["defaultModelId"] = json!(MODEL_ID);
    db.set_settings(settings).expect("write settings");

    println!("seeded provider '{PROVIDER_ID}' (model {MODEL_ID}) in {}", dir.join("zeechat.db").display());
}

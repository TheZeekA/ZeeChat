//! The host's command table: the read-only subset of the desktop's Tauri commands, with the same
//! names and camelCase arguments, calling the same functions the desktop commands call.
//!
//! Deliberately absent (the terminal is read-only towards desktop data): `upsert_provider`,
//! `delete_provider`, `set_settings`, `set_secret`, `delete_secret`, and every conversation,
//! message, knowledge-base and notebook command. Unknown names are a `parse` error.
//!
//! The one write: `set_cli_secret` / `delete_cli_secret`, the terminal's own MCP secrets, refused
//! for any key outside `zeechat-cli-mcp:` so the desktop's entries can't be touched.

use super::protocol;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::http::{HttpState, StreamRequest};
use crate::mcp::{ExitCallback, McpServerConfig, McpState};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc::UnboundedSender;

/// Everything a request handler needs; shared by all in-flight requests.
pub(crate) struct Ctx {
    pub db: Arc<Db>,
    pub http: HttpState,
    pub mcp: McpState,
    pub data_dir: PathBuf,
    /// Output lines, written in order by the single writer task.
    pub out: UnboundedSender<String>,
    /// Ids of `stream_request`s in flight, cancelled at shutdown.
    pub streams: Mutex<HashSet<String>>,
}

fn args<T: DeserializeOwned>(cmd: &str, args: Value) -> AppResult<T> {
    serde_json::from_value(args).map_err(|e| AppError::parse(format!("invalid args for {cmd}: {e}")))
}

fn to_value(v: impl serde::Serialize) -> AppResult<Value> {
    Ok(serde_json::to_value(v)?)
}

/// Runs blocking work (SQLite, Credential Manager) off the async workers.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> AppResult<T> + Send + 'static) -> AppResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| AppError::io(e.to_string()))?
}

#[derive(Deserialize)]
struct Key {
    key: String,
}
#[derive(Deserialize)]
struct KeyValue {
    key: String,
    value: String,
}

/// The only Credential Manager names the terminal may write or delete.
pub(crate) const CLI_SECRET_PREFIX: &str = "zeechat-cli-mcp:";
/// Largest value `set_cli_secret` stores, in UTF-16 code units: keyring stores UTF-16 and a
/// Windows credential blob is at most 2560 bytes.
pub(crate) const MAX_CLI_SECRET_CHARS: usize = 1280;

fn check_cli_secret_key(key: &str) -> AppResult<()> {
    match key.strip_prefix(CLI_SECRET_PREFIX) {
        Some(rest) if !rest.is_empty() => Ok(()),
        _ => Err(AppError::parse(format!(
            "only {CLI_SECRET_PREFIX}<server>:<VAR> secrets can be changed from the terminal"
        ))),
    }
}

fn check_cli_secret_value(value: &str) -> AppResult<()> {
    if value.encode_utf16().count() > MAX_CLI_SECRET_CHARS {
        return Err(AppError::parse("Too long to store in Windows Credential Manager (max 1280 characters)."));
    }
    Ok(())
}

#[derive(Deserialize)]
struct Id {
    id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StreamArgs {
    req: StreamRequest,
    on_event: Value,
}
#[derive(Deserialize)]
struct McpStartArgs {
    config: McpServerConfig,
}
#[derive(Deserialize)]
struct McpCallArgs {
    id: String,
    name: String,
    args: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WebSearchArgs {
    engine: String,
    query: String,
    max_results: usize,
    searxng_url: Option<String>,
}
#[derive(Deserialize)]
struct UrlArg {
    url: String,
}
#[derive(Deserialize)]
struct LineArg {
    line: String,
}

#[derive(Deserialize)]
struct FsGlobArgs {
    dir: String,
    pattern: String,
    limit: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FsGrepArgs {
    dir: String,
    pattern: String,
    include: Option<String>,
    #[serde(default)]
    case_insensitive: bool,
    limit: usize,
}

pub(crate) async fn dispatch(ctx: &Arc<Ctx>, cmd: &str, a: Value) -> AppResult<Value> {
    match cmd {
        "list_providers" => {
            let db = ctx.db.clone();
            to_value(blocking(move || db.list_providers()).await?)
        }
        "get_settings" => {
            let db = ctx.db.clone();
            blocking(move || db.get_settings()).await
        }
        "get_secret" => {
            let Key { key } = args(cmd, a)?;
            to_value(blocking(move || crate::secrets::get(&key)).await?)
        }
        "set_cli_secret" => {
            let KeyValue { key, value } = args(cmd, a)?;
            check_cli_secret_key(&key)?;
            check_cli_secret_value(&value)?;
            to_value(blocking(move || crate::secrets::set(&key, &value)).await?)
        }
        "delete_cli_secret" => {
            let Key { key } = args(cmd, a)?;
            check_cli_secret_key(&key)?;
            to_value(blocking(move || crate::secrets::delete(&key)).await?)
        }
        "stream_request" => {
            let StreamArgs { req, on_event } = args(cmd, a)?;
            let channel = protocol::channel_id(&on_event)?;
            let id = req.id.clone();
            if let Ok(mut s) = ctx.streams.lock() {
                s.insert(id.clone());
            }
            let out = ctx.out.clone();
            let r = crate::http::run_stream(&ctx.http, req, move |e| {
                let _ = out.send(protocol::channel_event(channel, &e));
            })
            .await;
            if let Ok(mut s) = ctx.streams.lock() {
                s.remove(&id);
            }
            to_value(r?)
        }
        "cancel_request" => {
            let Id { id } = args(cmd, a)?;
            ctx.http.cancel(&id);
            Ok(Value::Null)
        }
        "mcp_start" => {
            let McpStartArgs { config } = args(cmd, a)?;
            // Weak, so a server that outlives shutdown doesn't keep the output open.
            let out = ctx.out.downgrade();
            let on_exit: ExitCallback = Arc::new(move |id: &str, message: String| {
                if let Some(out) = out.upgrade() {
                    let _ = out.send(protocol::app_event("mcp-exited", &json!({ "id": id, "message": message })));
                }
            });
            to_value(ctx.mcp.start_with(config, Some(on_exit)).await?)
        }
        "mcp_list_tools" => {
            let Id { id } = args(cmd, a)?;
            to_value(ctx.mcp.list_tools(&id).await?)
        }
        "mcp_call_tool" => {
            let McpCallArgs { id, name, args: tool_args } = args(cmd, a)?;
            to_value(ctx.mcp.call_tool(&id, &name, tool_args).await?)
        }
        "mcp_stop" => {
            let Id { id } = args(cmd, a)?;
            to_value(ctx.mcp.stop(&id).await?)
        }
        "web_search" => {
            let WebSearchArgs { engine, query, max_results, searxng_url } = args(cmd, a)?;
            to_value(crate::search::search(&engine, &query, max_results, searxng_url.as_deref()).await?)
        }
        "fetch_readable" => {
            let UrlArg { url } = args(cmd, a)?;
            to_value(crate::fetch::fetch_page(&url).await?)
        }
        "log_line" => {
            let LineArg { line } = args(cmd, a)?;
            let dir = ctx.data_dir.join("logs");
            // Like the desktop's `log_line`: logging never fails the caller.
            let _ = blocking(move || Ok(crate::logs::append(&dir, "cli.log", &line)?)).await;
            Ok(Value::Null)
        }
        "fs_glob" => {
            let FsGlobArgs { dir, pattern, limit } = args(cmd, a)?;
            to_value(blocking(move || super::search_fs::glob(Path::new(&dir), &pattern, limit)).await?)
        }
        "fs_grep" => {
            let FsGrepArgs { dir, pattern, include, case_insensitive, limit } = args(cmd, a)?;
            to_value(
                blocking(move || {
                    super::search_fs::grep(Path::new(&dir), &pattern, include.as_deref(), case_insensitive, limit)
                })
                .await?,
            )
        }
        "app_data_dir" => Ok(Value::String(ctx.data_dir.to_string_lossy().to_string())),
        _ => Err(AppError::parse(format!("unknown command: {cmd}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_secret_keys_must_carry_the_terminal_prefix() {
        assert!(check_cli_secret_key("zeechat-cli-mcp:github:TOKEN").is_ok());
        for bad in ["mcp-env:abc", "provider:openai", "provider-headers:x", "", "zeechat-cli-mcp:", "ZEECHAT-CLI-MCP:x:Y", " zeechat-cli-mcp:x:Y"] {
            assert!(check_cli_secret_key(bad).is_err(), "{bad:?} should be refused");
        }
    }

    #[test]
    fn cli_secret_values_are_capped_at_1280_utf16_units() {
        assert!(check_cli_secret_value(&"a".repeat(1280)).is_ok());
        // An astral character is two UTF-16 units: 640 of them fit, 641 do not.
        assert!(check_cli_secret_value(&"\u{1F600}".repeat(640)).is_ok());
        assert!(check_cli_secret_value(&"\u{1F600}".repeat(641)).is_err());
        assert!(check_cli_secret_value(&"a".repeat(1281)).is_err());
    }
}

//! MCP (Model Context Protocol) client over stdio: spawns a server process and speaks
//! newline-delimited JSON-RPC 2.0 with it (initialize → tools/list → tools/call).

use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{oneshot, Mutex};

pub const PROTOCOL_VERSION: &str = "2025-06-18";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    #[serde(default)]
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpToolDef {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct McpToolResult {
    pub content: String,
    pub is_error: bool,
}

const REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

struct Server {
    child: tokio::process::Child,
    stdin: tokio::process::ChildStdin,
    pending: Pending,
    next_id: u64,
    tools: Vec<McpToolDef>,
}

#[derive(Default)]
pub struct McpState {
    servers: Mutex<HashMap<String, Server>>,
}

pub fn tools_from_list(result: &Value) -> Vec<McpToolDef> {
    result["tools"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|t| {
                    let name = t["name"].as_str()?.to_string();
                    let description = t["description"].as_str().unwrap_or("").to_string();
                    let parameters = if t["inputSchema"].is_object() {
                        t["inputSchema"].clone()
                    } else {
                        json!({ "type": "object", "properties": {} })
                    };
                    Some(McpToolDef { name, description, parameters })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub fn result_from_call(result: &Value) -> McpToolResult {
    let content = result["content"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|c| match c["type"].as_str() {
                    Some("text") => c["text"].as_str().unwrap_or("").to_string(),
                    Some("image") => "[image]".to_string(),
                    Some("audio") => "[audio]".to_string(),
                    Some("resource") => c["resource"]["text"].as_str().map(|s| s.to_string()).unwrap_or_else(|| "[resource]".into()),
                    _ => c.to_string(),
                })
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    McpToolResult { content, is_error: result["isError"].as_bool().unwrap_or(false) }
}

fn build_command(cfg: &McpServerConfig, via_shell: bool) -> tokio::process::Command {
    let mut cmd = if via_shell && cfg!(windows) {
        let mut c = tokio::process::Command::new("cmd");
        c.arg("/C").arg(&cfg.command).args(&cfg.args);
        c
    } else {
        let mut c = tokio::process::Command::new(&cfg.command);
        c.args(&cfg.args);
        c
    };
    cmd.envs(&cfg.env)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    if let Some(cwd) = cfg.cwd.as_deref().filter(|c| !c.trim().is_empty()) {
        cmd.current_dir(cwd);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn spawn(cfg: &McpServerConfig) -> AppResult<tokio::process::Child> {
    match build_command(cfg, false).spawn() {
        Ok(child) => Ok(child),
        // `npx`, `uvx` etc. are .cmd shims on Windows; retry through the shell.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && cfg!(windows) => build_command(cfg, true)
            .spawn()
            .map_err(|_| AppError::io(format!("Could not start `{}`: {e}", cfg.command))),
        Err(e) => Err(AppError::io(format!("Could not start `{}`: {e}", cfg.command))),
    }
}

impl Server {
    async fn request(&mut self, method: &str, params: Value) -> AppResult<Value> {
        use tokio::io::AsyncWriteExt;
        self.next_id += 1;
        let id = self.next_id;
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        let line = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string() + "\n";
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| AppError::io(format!("MCP server stdin closed: {e}")))?;
        let response = match tokio::time::timeout(REQUEST_TIMEOUT, rx).await {
            Ok(Ok(v)) => v,
            Ok(Err(_)) => return Err(AppError::network("MCP server exited before replying")),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                return Err(AppError::network(format!("MCP request `{method}` timed out")));
            }
        };
        if let Some(err) = response.get("error") {
            let msg = err["message"].as_str().unwrap_or("MCP error").to_string();
            return Err(AppError::network(msg));
        }
        Ok(response["result"].clone())
    }

    async fn notify(&mut self, method: &str, params: Value) -> AppResult<()> {
        use tokio::io::AsyncWriteExt;
        let line = json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string() + "\n";
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| AppError::io(format!("MCP server stdin closed: {e}")))?;
        Ok(())
    }
}

impl McpState {
    /// Spawns the server, performs the initialize handshake and returns its tools.
    /// A server with the same id is stopped first.
    pub async fn start(&self, cfg: McpServerConfig) -> AppResult<Vec<McpToolDef>> {
        let _ = self.stop(&cfg.id).await;

        let mut child = spawn(&cfg)?;
        let stdin = child.stdin.take().ok_or_else(|| AppError::io("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| AppError::io("no stdout"))?;
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));

        // Reader task: dispatch responses to their waiting requests.
        let pending_reader = pending.clone();
        tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                if let Some(id) = msg["id"].as_u64() {
                    if let Some(tx) = pending_reader.lock().await.remove(&id) {
                        let _ = tx.send(msg);
                    }
                }
                // Server-initiated requests/notifications are ignored in this client.
            }
            // stdout closed: fail everything still pending
            pending_reader.lock().await.clear();
        });

        let mut server = Server { child, stdin, pending, next_id: 0, tools: vec![] };
        // Any failure during the handshake means the server never came up: report it as a start failure.
        let startup = |e: AppError| AppError::io(format!("Could not start `{}`: {}", cfg.command, e));
        server
            .request(
                "initialize",
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": { "name": "ZeeChat", "version": env!("CARGO_PKG_VERSION") }
                }),
            )
            .await
            .map_err(startup)?;
        server.notify("notifications/initialized", json!({})).await.map_err(startup)?;
        let list = server.request("tools/list", json!({})).await.map_err(startup)?;
        server.tools = tools_from_list(&list);
        let tools = server.tools.clone();
        self.servers.lock().await.insert(cfg.id.clone(), server);
        Ok(tools)
    }

    pub async fn list_tools(&self, id: &str) -> AppResult<Vec<McpToolDef>> {
        let mut servers = self.servers.lock().await;
        let server = servers.get_mut(id).ok_or_else(|| AppError::io(format!("MCP server {id} is not running")))?;
        let list = server.request("tools/list", json!({})).await?;
        server.tools = tools_from_list(&list);
        Ok(server.tools.clone())
    }

    pub async fn call_tool(&self, id: &str, name: &str, args: Value) -> AppResult<McpToolResult> {
        let mut servers = self.servers.lock().await;
        let server = servers.get_mut(id).ok_or_else(|| AppError::io(format!("MCP server {id} is not running")))?;
        let result = server.request("tools/call", json!({ "name": name, "arguments": args })).await?;
        Ok(result_from_call(&result))
    }

    pub async fn stop(&self, id: &str) -> AppResult<()> {
        if let Some(mut server) = self.servers.lock().await.remove(id) {
            let _ = server.child.start_kill();
            let _ = server.child.wait().await;
        }
        Ok(())
    }

    pub async fn running_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.servers.lock().await.keys().cloned().collect();
        ids.sort();
        ids
    }
}

#[tauri::command]
pub async fn mcp_start(state: tauri::State<'_, McpState>, config: McpServerConfig) -> AppResult<Vec<McpToolDef>> {
    state.start(config).await
}

#[tauri::command]
pub async fn mcp_list_tools(state: tauri::State<'_, McpState>, id: String) -> AppResult<Vec<McpToolDef>> {
    state.list_tools(&id).await
}

#[tauri::command]
pub async fn mcp_call_tool(state: tauri::State<'_, McpState>, id: String, name: String, args: Value) -> AppResult<McpToolResult> {
    state.call_tool(&id, &name, args).await
}

#[tauri::command]
pub async fn mcp_stop(state: tauri::State<'_, McpState>, id: String) -> AppResult<()> {
    state.stop(&id).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn echo_config(id: &str) -> McpServerConfig {
        McpServerConfig {
            id: id.into(),
            name: "echo".into(),
            command: "node".into(),
            args: vec![format!("{}/tests/fixtures/mcp-echo.mjs", env!("CARGO_MANIFEST_DIR"))],
            env: HashMap::new(),
            cwd: None,
        }
    }

    #[test]
    fn parses_tools_list_result_into_definitions() {
        let v = json!({ "tools": [
            { "name": "echo", "description": "Echoes", "inputSchema": { "type": "object", "properties": {} } },
            { "name": "nodesc" }
        ]});
        let defs = tools_from_list(&v);
        assert_eq!(defs.len(), 2);
        assert_eq!(defs[0].name, "echo");
        assert_eq!(defs[0].description, "Echoes");
        assert_eq!(defs[0].parameters["type"], "object");
        assert_eq!(defs[1].description, "");
        assert_eq!(defs[1].parameters, json!({ "type": "object", "properties": {} }));
    }

    #[test]
    fn flattens_call_result_content() {
        let v = json!({ "content": [ { "type": "text", "text": "a" }, { "type": "image", "data": "..." }, { "type": "text", "text": "b" } ], "isError": true });
        let r = result_from_call(&v);
        assert_eq!(r.content, "a\n[image]\nb");
        assert!(r.is_error);
        let r2 = result_from_call(&json!({ "content": [] }));
        assert_eq!(r2.content, "");
        assert!(!r2.is_error);
    }

    #[tokio::test]
    async fn starts_lists_calls_and_stops_a_stdio_server() {
        let state = McpState::default();
        let tools = state.start(echo_config("s1")).await.unwrap();
        assert_eq!(tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["echo", "fail"]);

        let ok = state.call_tool("s1", "echo", json!({ "text": "hi" })).await.unwrap();
        assert_eq!(ok, McpToolResult { content: "echo: hi".into(), is_error: false });

        let failed = state.call_tool("s1", "fail", json!({})).await.unwrap();
        assert!(failed.is_error);
        assert_eq!(failed.content, "it broke");

        let unknown = state.call_tool("s1", "nope", json!({})).await;
        assert!(matches!(unknown, Err(AppError::Network { .. })));

        assert_eq!(state.list_tools("s1").await.unwrap().len(), 2);
        state.stop("s1").await.unwrap();
        assert!(matches!(state.call_tool("s1", "echo", json!({})).await, Err(AppError::Io { .. })));
    }

    #[tokio::test]
    async fn bad_command_is_an_io_error() {
        let state = McpState::default();
        let mut cfg = echo_config("s2");
        cfg.command = "definitely-not-a-real-binary-xyz".into();
        assert!(matches!(state.start(cfg).await, Err(AppError::Io { .. })));
    }

    #[tokio::test]
    async fn restarting_replaces_the_old_process() {
        let state = McpState::default();
        state.start(echo_config("s3")).await.unwrap();
        state.start(echo_config("s3")).await.unwrap();
        assert_eq!(state.running_ids().await, vec!["s3".to_string()]);
        state.stop("s3").await.unwrap();
        assert!(state.running_ids().await.is_empty());
    }
}

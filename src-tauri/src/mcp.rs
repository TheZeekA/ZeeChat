//! MCP (Model Context Protocol) client over stdio: spawns a server process and speaks
//! newline-delimited JSON-RPC 2.0 with it (initialize → tools/list → tools/call).
//!
//! Locking: the registry lock is only held to look a server up; each server has its own
//! stdin lock, so one slow `tools/call` never blocks other servers or other requests.
//!
//! Failure handling: the server's stderr is kept (last few KB) and quoted in errors; when its
//! stdout closes the server is marked dead, pending and later requests fail at once, and the
//! optional exit callback tells the UI (unless we stopped it ourselves).

use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, watch, Mutex};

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

/// How long a single request may take before it is abandoned.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
/// During the handshake, a server that has printed only non-JSON lines for this long is
/// treated as not speaking MCP on stdout (log lines followed by real JSON are fine).
const GARBAGE_GRACE: Duration = Duration::from_secs(5);
/// ...or that has printed this many non-JSON lines without a single JSON one.
const GARBAGE_MAX_LINES: u64 = 500;
/// Bytes of stderr kept for error messages.
const STDERR_KEEP: usize = 8 * 1024;
/// How long to wait for the rest of stderr after stdout closes.
const STDERR_SETTLE: Duration = Duration::from_millis(500);

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

/// Called with `(server id, message)` when a server exits on its own.
pub type ExitCallback = Arc<dyn Fn(&str, String) + Send + Sync>;

/// The last few KB of a server's stderr.
struct StderrTail {
    buf: std::sync::Mutex<String>,
    done: watch::Receiver<bool>,
}

impl StderrTail {
    /// The last few lines, waiting briefly for the stream to close so a dying server's
    /// final message is included.
    async fn tail(&self, settle: Duration) -> String {
        let mut done = self.done.clone();
        if !*done.borrow() {
            let _ = tokio::time::timeout(settle, done.wait_for(|d| *d)).await;
        }
        let buf = self.buf.lock().unwrap().clone();
        let lines: Vec<&str> = buf.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
        let last = &lines[lines.len().saturating_sub(6)..];
        let mut out = last.join(" | ");
        if out.chars().count() > 600 {
            out = out.chars().rev().take(600).collect::<Vec<_>>().into_iter().rev().collect();
            out.insert(0, '…');
        }
        out
    }
}

/// What came out of stdout so far (to tell a noisy server from one that never speaks JSON).
#[derive(Default)]
struct StdoutStats {
    json_seen: AtomicBool,
    garbage_lines: AtomicU64,
    first_garbage: std::sync::Mutex<Option<(Instant, String)>>,
}

impl StdoutStats {
    /// A sample line when the server has printed only non-JSON for too long.
    fn stalled_on_garbage(&self) -> Option<String> {
        if self.json_seen.load(Ordering::SeqCst) {
            return None;
        }
        let first = self.first_garbage.lock().unwrap();
        let (at, sample) = first.as_ref()?;
        (at.elapsed() >= GARBAGE_GRACE || self.garbage_lines.load(Ordering::SeqCst) >= GARBAGE_MAX_LINES).then(|| sample.clone())
    }
}

/// How a server is named in error messages: the name the user gave it, else its command.
fn display_name(cfg: &McpServerConfig) -> String {
    if cfg.name.trim().is_empty() { cfg.command.clone() } else { cfg.name.trim().to_string() }
}

/// One running server. Cheap to clone (all shared handles).
#[derive(Clone)]
struct Server {
    /// Display name for messages (see `display_name`).
    command: String,
    child: Arc<Mutex<tokio::process::Child>>,
    pid: Option<u32>,
    stdin: Arc<Mutex<tokio::process::ChildStdin>>,
    pending: Pending,
    next_id: Arc<AtomicU64>,
    tools: Arc<Mutex<Vec<McpToolDef>>>,
    /// Set (with a detail like " (exit code 3): fatal: …") once stdout has closed.
    dead: Arc<std::sync::Mutex<Option<String>>>,
    /// Set by `kill_tree` so our own stop isn't reported as a crash.
    stopping: Arc<AtomicBool>,
    stderr: Arc<StderrTail>,
    stdout_stats: Arc<StdoutStats>,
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
        // `/S` keeps cmd from stripping quotes; the whole line is passed as one raw argument.
        let mut c = tokio::process::Command::new("cmd");
        let mut line = String::from("/S /C \"");
        line.push_str(&quote_win(&cfg.command));
        for a in &cfg.args {
            line.push(' ');
            line.push_str(&quote_win(a));
        }
        line.push('"');
        #[cfg(windows)]
        c.raw_arg(line);
        #[cfg(not(windows))]
        c.arg(line);
        c
    } else {
        let mut c = tokio::process::Command::new(&cfg.command);
        c.args(&cfg.args);
        c
    };
    cmd.envs(&cfg.env)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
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

fn quote_win(s: &str) -> String {
    // cmd.exe treats these as syntax unless they are inside quotes.
    if s.is_empty() || s.chars().any(|c| c.is_whitespace() || matches!(c, '"' | '&' | '|' | '<' | '>' | '^' | '(' | ')')) {
        format!("\"{}\"", s.replace('"', "\\\""))
    } else {
        s.to_string()
    }
}

/// The first command/argument containing a double quote, if any. The shell path runs the server
/// through `cmd /S /C`, and cmd.exe cannot carry a literal `"` through its own parsing: the quote
/// closes the quoted region early, so a later `&` or `|` would act as a command separator (the
/// BatBadBut parsing trap). No encoding preserves both the quotes and the metacharacters, so such
/// arguments are refused with an explanation instead of running the wrong line.
#[cfg_attr(not(windows), allow(dead_code))]
fn quoted_element(cfg: &McpServerConfig) -> Option<String> {
    std::iter::once(&cfg.command)
        .chain(cfg.args.iter())
        .find(|s| s.contains('"'))
        .cloned()
}

fn not_found(command: &str) -> AppError {
    AppError::io(format!(
        "Command `{command}` was not found. Check that it is installed and on your PATH, or enter its full path."
    ))
}

/// Whether `command` resolves the way `cmd.exe` would find it: an existing path, or a file in
/// the working directory or on PATH, with or without a PATHEXT extension.
#[cfg(windows)]
fn command_exists(cfg: &McpServerConfig) -> bool {
    use std::path::{Path, PathBuf};
    let exts: Vec<String> = std::iter::once(String::new())
        .chain(
            std::env::var("PATHEXT")
                .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
                .split(';')
                .filter(|e| !e.is_empty())
                .map(|e| e.to_string()),
        )
        .collect();
    let hit = |base: &Path| exts.iter().any(|e| PathBuf::from(format!("{}{e}", base.display())).is_file());
    let cmd = Path::new(&cfg.command);
    if cmd.is_absolute() || cfg.command.contains(['/', '\\']) {
        let base = match cfg.cwd.as_deref().filter(|c| !c.trim().is_empty()) {
            Some(cwd) if !cmd.is_absolute() => Path::new(cwd).join(cmd),
            _ => cmd.to_path_buf(),
        };
        return hit(&base);
    }
    let path_var = cfg.env.get("PATH").or_else(|| cfg.env.get("Path")).cloned().or_else(|| std::env::var("PATH").ok()).unwrap_or_default();
    let mut dirs: Vec<PathBuf> = cfg.cwd.as_deref().filter(|c| !c.trim().is_empty()).map(PathBuf::from).into_iter().collect();
    dirs.extend(std::env::split_paths(&path_var));
    dirs.iter().any(|d| hit(&d.join(cmd)))
}

fn spawn(cfg: &McpServerConfig) -> AppResult<tokio::process::Child> {
    match build_command(cfg, false).spawn() {
        Ok(child) => Ok(child),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // `npx`, `uvx` etc. are .cmd shims on Windows: retry through the shell if the name resolves.
            #[cfg(windows)]
            if command_exists(cfg) {
                // cmd.exe re-parses the line we hand it, and a `"` in it would expose any `&`/`|`
                // that follows (see `quoted_element`): refuse rather than run something else.
                if let Some(bad) = quoted_element(cfg) {
                    return Err(AppError::io(format!(
                        "The command or argument \"{bad}\" contains a double quote, which cannot be passed safely through cmd.exe \
                         (the shell is needed to run `{}`). Put the value in the server's environment variables, or wrap it in a script.",
                        cfg.command
                    )));
                }
                return build_command(cfg, true)
                    .spawn()
                    .map_err(|e| AppError::io(format!("Could not start `{}`: {e}", cfg.command)));
            }
            let _ = e;
            Err(not_found(&cfg.command))
        }
        Err(e) => Err(AppError::io(format!("Could not start `{}`: {e}", cfg.command))),
    }
}

/// Kills the process and everything it spawned (the `cmd /C` shim case in particular).
async fn kill_tree(server: &Server) {
    server.stopping.store(true, Ordering::SeqCst);
    #[cfg(windows)]
    if let Some(pid) = server.pid {
        let _ = tokio::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(0x0800_0000)
            .status()
            .await;
    }
    let mut child = server.child.lock().await;
    let _ = child.start_kill();
    let _ = child.wait().await;
}

/// Keeps the last `STDERR_KEEP` bytes of the server's stderr.
fn spawn_stderr_reader(stderr: tokio::process::ChildStderr) -> Arc<StderrTail> {
    let (done_tx, done_rx) = watch::channel(false);
    let tail = Arc::new(StderrTail { buf: std::sync::Mutex::new(String::new()), done: done_rx });
    let writer = tail.clone();
    tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut stderr = stderr;
        let mut chunk = [0u8; 4096];
        while let Ok(n) = stderr.read(&mut chunk).await {
            if n == 0 {
                break;
            }
            let mut buf = writer.buf.lock().unwrap();
            buf.push_str(&String::from_utf8_lossy(&chunk[..n]));
            if buf.len() > STDERR_KEEP {
                let mut cut = buf.len() - STDERR_KEEP;
                while !buf.is_char_boundary(cut) {
                    cut += 1;
                }
                buf.drain(..cut);
            }
        }
        let _ = done_tx.send(true);
    });
    tail
}

/// " (exit code N): <stderr tail>" for error messages; parts that are unknown are left out.
async fn exit_detail(child: &Weak<Mutex<tokio::process::Child>>, stderr: &StderrTail) -> String {
    let tail = stderr.tail(STDERR_SETTLE).await;
    let code = match child.upgrade() {
        Some(child) => match tokio::time::timeout(Duration::from_millis(200), child.lock()).await {
            Ok(mut c) => c.try_wait().ok().flatten().and_then(|s| s.code()),
            Err(_) => None,
        },
        None => None,
    };
    let mut out = String::new();
    if let Some(code) = code {
        out.push_str(&format!(" (exit code {code})"));
    }
    if !tail.is_empty() {
        out.push_str(": ");
        out.push_str(&tail);
    }
    out
}

impl Server {
    fn dead_detail(&self) -> Option<String> {
        self.dead.lock().unwrap().clone()
    }

    fn is_dead(&self) -> bool {
        self.dead.lock().unwrap().is_some()
    }

    fn exited_error(&self, detail: &str) -> AppError {
        AppError::network(format!("MCP server `{}` exited before replying{detail}", self.command))
    }

    /// Waits up to `limit` for the reader to notice the process is gone.
    async fn wait_dead(&self, limit: Duration) -> Option<String> {
        let until = Instant::now() + limit;
        loop {
            if let Some(d) = self.dead_detail() {
                return Some(d);
            }
            if Instant::now() >= until {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    /// `handshake` turns on the fast failure for servers that print only non-JSON.
    async fn request_inner(&self, method: &str, params: Value, handshake: bool) -> AppResult<Value> {
        use tokio::io::AsyncWriteExt;
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = oneshot::channel();
        {
            // The reader marks the server dead under this same lock, so a request either sees
            // the dead flag here or is registered before the reader drops every sender.
            let mut pending = self.pending.lock().await;
            if let Some(detail) = self.dead_detail() {
                return Err(AppError::network(format!(
                    "MCP server `{}` is no longer running; it exited{detail}",
                    self.command
                )));
            }
            pending.insert(id, tx);
        }
        let line = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string() + "\n";
        let written = {
            let mut stdin = self.stdin.lock().await;
            match stdin.write_all(line.as_bytes()).await {
                Ok(()) => stdin.flush().await,
                Err(e) => Err(e),
            }
        };
        if let Err(e) = written {
            self.pending.lock().await.remove(&id);
            return Err(match self.wait_dead(Duration::from_secs(2)).await {
                Some(detail) => self.exited_error(&detail),
                None => AppError::io(format!("MCP server `{}` stdin closed: {e}", self.command)),
            });
        }

        let deadline = tokio::time::Instant::now() + REQUEST_TIMEOUT;
        let mut rx = rx;
        let response = loop {
            tokio::select! {
                r = &mut rx => match r {
                    Ok(v) => break v,
                    Err(_) => return Err(self.exited_error(&self.dead_detail().unwrap_or_default())),
                },
                _ = tokio::time::sleep(Duration::from_millis(250)), if handshake => {
                    if let Some(sample) = self.stdout_stats.stalled_on_garbage() {
                        self.pending.lock().await.remove(&id);
                        let sample: String = sample.chars().take(200).collect();
                        return Err(AppError::parse(format!(
                            "MCP server `{}` is not speaking the MCP protocol: its output is not JSON-RPC (invalid JSON line: \"{sample}\")",
                            self.command
                        )));
                    }
                }
                _ = tokio::time::sleep_until(deadline) => {
                    self.pending.lock().await.remove(&id);
                    let tail = self.stderr.tail(Duration::ZERO).await;
                    let mut msg = format!("MCP request `{method}` timed out after {} s", REQUEST_TIMEOUT.as_secs());
                    if !tail.is_empty() {
                        msg.push_str(&format!(" (server stderr: {tail})"));
                    }
                    return Err(AppError::network(msg));
                }
            }
        };
        if let Some(err) = response.get("error") {
            let msg = err["message"].as_str().unwrap_or("MCP error").to_string();
            return Err(AppError::network(msg));
        }
        Ok(response["result"].clone())
    }

    async fn request(&self, method: &str, params: Value) -> AppResult<Value> {
        self.request_inner(method, params, false).await
    }

    async fn notify(&self, method: &str, params: Value) -> AppResult<()> {
        use tokio::io::AsyncWriteExt;
        let line = json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string() + "\n";
        let mut stdin = self.stdin.lock().await;
        let r = match stdin.write_all(line.as_bytes()).await {
            Ok(()) => stdin.flush().await,
            Err(e) => Err(e),
        };
        r.map_err(|e| AppError::io(format!("MCP server stdin closed: {e}")))
    }
}

impl McpState {
    async fn get(&self, id: &str) -> AppResult<Server> {
        self.servers
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or_else(|| AppError::io(format!("MCP server {id} is not running")))
    }

    /// Spawns the server, performs the initialize handshake and returns its tools.
    /// A server with the same id is stopped first.
    pub async fn start(&self, cfg: McpServerConfig) -> AppResult<Vec<McpToolDef>> {
        self.start_with(cfg, None).await
    }

    /// Like `start`; `on_exit` is called if the server later exits without being stopped.
    pub async fn start_with(&self, cfg: McpServerConfig, on_exit: Option<ExitCallback>) -> AppResult<Vec<McpToolDef>> {
        let _ = self.stop(&cfg.id).await;

        let mut child = spawn(&cfg)?;
        let pid = child.id();
        let stdin = child.stdin.take().ok_or_else(|| AppError::io("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| AppError::io("no stdout"))?;
        let stderr = spawn_stderr_reader(child.stderr.take().ok_or_else(|| AppError::io("no stderr"))?);
        let child = Arc::new(Mutex::new(child));

        let server = Server {
            command: display_name(&cfg),
            child: child.clone(),
            pid,
            stdin: Arc::new(Mutex::new(stdin)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next_id: Arc::new(AtomicU64::new(0)),
            tools: Arc::new(Mutex::new(vec![])),
            dead: Arc::new(std::sync::Mutex::new(None)),
            stopping: Arc::new(AtomicBool::new(false)),
            stderr,
            stdout_stats: Arc::new(StdoutStats::default()),
        };

        // Reader task: dispatch responses to their waiting requests; when stdout closes, mark
        // the server dead and fail every waiter. It holds the child only weakly so dropping the
        // server (e.g. an abandoned start) still kills the process.
        {
            let pending = server.pending.clone();
            let dead = server.dead.clone();
            let stopping = server.stopping.clone();
            let stderr = server.stderr.clone();
            let stats = server.stdout_stats.clone();
            let weak_child = Arc::downgrade(&child);
            let id = cfg.id.clone();
            let command = display_name(&cfg);
            tokio::spawn(async move {
                use tokio::io::{AsyncBufReadExt, BufReader};
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let msg = match serde_json::from_str::<Value>(&line) {
                        Ok(msg) if msg.is_object() => msg,
                        _ => {
                            if !line.trim().is_empty() {
                                stats.garbage_lines.fetch_add(1, Ordering::SeqCst);
                                let mut first = stats.first_garbage.lock().unwrap();
                                if first.is_none() {
                                    *first = Some((Instant::now(), line.trim().to_string()));
                                }
                            }
                            continue;
                        }
                    };
                    stats.json_seen.store(true, Ordering::SeqCst);
                    if let Some(id) = msg["id"].as_u64() {
                        if let Some(tx) = pending.lock().await.remove(&id) {
                            let _ = tx.send(msg);
                        }
                    }
                    // Server-initiated requests/notifications are ignored in this client.
                }
                let detail = exit_detail(&weak_child, &stderr).await;
                {
                    let mut p = pending.lock().await;
                    *dead.lock().unwrap() = Some(detail.clone());
                    p.clear(); // drops senders → waiters see "exited"
                }
                if !stopping.load(Ordering::SeqCst) {
                    if let Some(cb) = on_exit {
                        cb(&id, format!("MCP server `{command}` stopped unexpectedly{detail}"));
                    }
                }
            });
        }

        // Any failure during the handshake means the server never came up: report it as a start failure.
        let handshake = async {
            server
                .request_inner(
                    "initialize",
                    json!({
                        "protocolVersion": PROTOCOL_VERSION,
                        "capabilities": {},
                        "clientInfo": { "name": "ZeeChat", "version": env!("CARGO_PKG_VERSION") }
                    }),
                    true,
                )
                .await?;
            server.notify("notifications/initialized", json!({})).await?;
            server.request_inner("tools/list", json!({}), true).await
        };
        let list = match handshake.await {
            Ok(v) => v,
            Err(e) => {
                let tail = server.stderr.tail(Duration::ZERO).await.to_lowercase();
                kill_tree(&server).await;
                // `cmd /C` for a name that doesn't resolve after all.
                if tail.contains("is not recognized as an internal or external command") {
                    return Err(not_found(&cfg.command));
                }
                return Err(AppError::io(format!("Could not start `{}`: {e}", cfg.command)));
            }
        };
        let tools = tools_from_list(&list);
        *server.tools.lock().await = tools.clone();
        self.servers.lock().await.insert(cfg.id.clone(), server);
        Ok(tools)
    }

    pub async fn list_tools(&self, id: &str) -> AppResult<Vec<McpToolDef>> {
        let server = self.get(id).await?;
        let list = server.request("tools/list", json!({})).await?;
        let tools = tools_from_list(&list);
        *server.tools.lock().await = tools.clone();
        Ok(tools)
    }

    pub async fn call_tool(&self, id: &str, name: &str, args: Value) -> AppResult<McpToolResult> {
        let server = self.get(id).await?;
        let result = server.request("tools/call", json!({ "name": name, "arguments": args })).await?;
        Ok(result_from_call(&result))
    }

    pub async fn stop(&self, id: &str) -> AppResult<()> {
        let removed = self.servers.lock().await.remove(id);
        if let Some(server) = removed {
            kill_tree(&server).await;
        }
        Ok(())
    }

    /// Stops every server (called when the app exits so no child processes are orphaned).
    pub async fn stop_all(&self) {
        let all: Vec<Server> = self.servers.lock().await.drain().map(|(_, s)| s).collect();
        for s in all {
            kill_tree(&s).await;
        }
    }

    /// Ids of servers that are up (a server that exited on its own is not listed).
    pub async fn running_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.servers.lock().await.iter().filter(|(_, s)| !s.is_dead()).map(|(k, _)| k.clone()).collect();
        ids.sort();
        ids
    }
}

#[tauri::command]
pub async fn mcp_start(app: tauri::AppHandle, state: tauri::State<'_, McpState>, config: McpServerConfig) -> AppResult<Vec<McpToolDef>> {
    use tauri::Emitter;
    let on_exit: ExitCallback = Arc::new(move |id: &str, message: String| {
        let _ = app.emit("mcp-exited", json!({ "id": id, "message": message }));
    });
    state.start_with(config, Some(on_exit)).await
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
    fn quotes_cmd_metacharacters() {
        assert_eq!(quote_win("a&b"), "\"a&b\"");
        assert_eq!(quote_win("a|b"), "\"a|b\"");
        assert_eq!(quote_win("plain"), "plain");
    }

    #[test]
    fn embedded_quotes_are_detected_in_command_and_args() {
        assert_eq!(quoted_element(&echo_config("q0")), None);
        let mut args = echo_config("q0");
        args.args.push("a\"b&calc".into());
        assert_eq!(quoted_element(&args).as_deref(), Some("a\"b&calc"));
        let mut cmd = echo_config("q0b");
        cmd.command = "we\"ird".into();
        assert_eq!(quoted_element(&cmd).as_deref(), Some("we\"ird"));
    }

    /// The npx-style shell path must refuse quotes instead of letting cmd.exe parse a later `&` as
    /// a command separator. `fake-mcp` has no `.exe`, so the direct spawn fails and `command_exists`
    /// resolves it to the `.cmd` file (which stands in for an npx-style shim).
    #[tokio::test]
    #[cfg(windows)]
    async fn shell_path_refuses_embedded_quotes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("fake-mcp.cmd"), "@echo off\r\n").unwrap();
        let mut cfg = echo_config("q1");
        cfg.command = "fake-mcp".into();
        cfg.cwd = Some(dir.path().to_string_lossy().to_string());
        cfg.args = vec!["a\"b&calc".into()];
        let err = McpState::default().start(cfg).await.unwrap_err();
        assert!(matches!(err, AppError::Io { .. }), "{err:?}");
        assert!(err.to_string().contains("double quote"), "{err}");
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
        assert_eq!(tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["echo", "fail", "sleep"]);

        let ok = state.call_tool("s1", "echo", json!({ "text": "hi" })).await.unwrap();
        assert_eq!(ok, McpToolResult { content: "echo: hi".into(), is_error: false });

        let failed = state.call_tool("s1", "fail", json!({})).await.unwrap();
        assert!(failed.is_error);
        assert_eq!(failed.content, "it broke");

        let unknown = state.call_tool("s1", "nope", json!({})).await;
        assert!(matches!(unknown, Err(AppError::Network { .. })));

        assert_eq!(state.list_tools("s1").await.unwrap().len(), 3);
        state.stop("s1").await.unwrap();
        assert!(matches!(state.call_tool("s1", "echo", json!({})).await, Err(AppError::Io { .. })));
    }

    #[tokio::test]
    async fn a_slow_tool_call_does_not_block_other_requests() {
        let state = Arc::new(McpState::default());
        state.start(echo_config("s4")).await.unwrap();
        let s2 = state.clone();
        let slow = tokio::spawn(async move { s2.call_tool("s4", "sleep", json!({ "ms": 1500 })).await });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let started = std::time::Instant::now();
        let quick = tokio::time::timeout(std::time::Duration::from_millis(700), state.call_tool("s4", "echo", json!({ "text": "fast" })))
            .await
            .expect("echo should not wait behind the sleeping call")
            .unwrap();
        assert_eq!(quick.content, "echo: fast");
        assert!(started.elapsed() < std::time::Duration::from_millis(700));
        let slow = slow.await.unwrap().unwrap();
        assert_eq!(slow.content, "slept");
        state.stop("s4").await.unwrap();
    }

    #[tokio::test]
    async fn stop_all_kills_every_server() {
        let state = McpState::default();
        state.start(echo_config("a")).await.unwrap();
        state.start(echo_config("b")).await.unwrap();
        state.stop_all().await;
        assert!(state.running_ids().await.is_empty());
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

    #[tokio::test]
    async fn exit_callback_fires_on_crash_but_not_on_stop() {
        let fired: Arc<std::sync::Mutex<Vec<(String, String)>>> = Default::default();
        let sink = fired.clone();
        let cb: ExitCallback = Arc::new(move |id: &str, msg: String| sink.lock().unwrap().push((id.to_string(), msg)));
        let state = McpState::default();
        state.start_with(echo_config("e1"), Some(cb.clone())).await.unwrap();
        state.stop("e1").await.unwrap();

        let mut crash = echo_config("e2");
        crash.args = vec![format!("{}/tests/fixtures/mcp-faulty.mjs", env!("CARGO_MANIFEST_DIR")), "crash-on-call".into()];
        state.start_with(crash, Some(cb)).await.unwrap();
        let _ = state.call_tool("e2", "go", json!({})).await;
        for _ in 0..40 {
            if !fired.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let fired = fired.lock().unwrap().clone();
        assert_eq!(fired.len(), 1, "{fired:?}");
        assert_eq!(fired[0].0, "e2");
        assert!(fired[0].1.contains("database connection lost"), "{}", fired[0].1);
        state.stop_all().await;
    }
}

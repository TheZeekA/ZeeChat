//! Robustness of the MCP stdio client against misbehaving servers
//! (fixture: tests/fixtures/mcp-faulty.mjs, needs `node` on PATH).

use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use zeechat_lib::mcp::{McpServerConfig, McpState};

fn fixture(name: &str) -> String {
    format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))
}

fn faulty(id: &str, mode: &str, pid_file: Option<&Path>) -> McpServerConfig {
    let mut env = HashMap::new();
    if let Some(p) = pid_file {
        env.insert("PID_FILE".to_string(), p.to_string_lossy().into_owned());
    }
    McpServerConfig {
        id: id.into(),
        name: format!("faulty-{mode}"),
        command: "node".into(),
        args: vec![fixture("mcp-faulty.mjs"), mode.into()],
        env,
        cwd: None,
    }
}

fn echo(id: &str) -> McpServerConfig {
    McpServerConfig {
        id: id.into(),
        name: "echo".into(),
        command: "node".into(),
        args: vec![fixture("mcp-echo.mjs")],
        env: HashMap::new(),
        cwd: None,
    }
}

fn pid_path(dir: &tempfile::TempDir) -> PathBuf {
    dir.path().join("pid")
}

fn read_pid(path: &Path) -> u32 {
    std::fs::read_to_string(path).expect("fixture wrote its pid").trim().parse().unwrap()
}

#[cfg(windows)]
fn is_alive(pid: u32) -> bool {
    let out = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout).contains(&format!("\"{pid}\""))
}

#[cfg(not(windows))]
fn is_alive(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

/// Polls for up to 5 s (real time) because process teardown is asynchronous.
fn assert_dead(pid: u32) {
    for _ in 0..50 {
        if !is_alive(pid) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("server process {pid} is still running (leaked)");
}

/// Real-time guard so a regression shows up as a failure, not a hung test run.
async fn within<T>(secs: u64, fut: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(secs), fut).await.expect("operation hung")
}

// --- server exits immediately -------------------------------------------------

#[tokio::test]
async fn server_that_exits_immediately_fails_fast() {
    let state = McpState::default();
    let err = within(15, state.start(faulty("x1", "exit", None))).await.unwrap_err().to_string();
    assert!(err.contains("Could not start `node`"), "{err}");
    assert!(err.contains("exited"), "{err}");
    assert!(state.running_ids().await.is_empty());
}

#[tokio::test]
async fn server_that_exits_immediately_reports_its_stderr() {
    let state = McpState::default();
    let err = within(15, state.start(faulty("x2", "exit", None))).await.unwrap_err().to_string();
    assert!(err.contains("Cannot find module"), "error should include the server's stderr, got: {err}");
}

// --- command not found --------------------------------------------------------

#[tokio::test]
async fn missing_command_fails_fast() {
    let state = McpState::default();
    let mut cfg = echo("nf1");
    cfg.command = "zeechat-no-such-mcp-server".into();
    let err = within(15, state.start(cfg)).await.unwrap_err().to_string();
    assert!(err.contains("zeechat-no-such-mcp-server"), "{err}");
    assert!(state.running_ids().await.is_empty());
}

#[tokio::test]
async fn missing_command_says_it_was_not_found() {
    let state = McpState::default();
    let mut cfg = echo("nf2");
    cfg.command = "zeechat-no-such-mcp-server".into();
    let err = within(15, state.start(cfg)).await.unwrap_err().to_string().to_lowercase();
    assert!(
        err.contains("not found") || err.contains("not recognized") || err.contains("cannot find"),
        "error should say the command doesn't exist, got: {err}"
    );
}

// --- server never answers initialize -----------------------------------------

// Real time on purpose: tokio's paused clock can't be used here because Windows child pipes
// read on blocking threads, which inhibit auto-advance.
#[tokio::test]
#[ignore = "slow: waits the full 120 s REQUEST_TIMEOUT; run with --ignored"]
async fn server_that_never_answers_times_out_and_is_killed() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = pid_path(&dir);
    let state = McpState::default();
    let started = std::time::Instant::now();
    let err = within(150, state.start(faulty("h1", "hang", Some(&pid_file)))).await.unwrap_err().to_string();
    assert!(err.contains("timed out"), "{err}");
    assert!(started.elapsed() >= Duration::from_secs(120));
    assert!(state.running_ids().await.is_empty());
    assert_dead(read_pid(&pid_file));
}

#[tokio::test]
async fn a_hanging_server_does_not_block_starting_others() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = pid_path(&dir);
    let state = Arc::new(McpState::default());
    let s2 = state.clone();
    let cfg = faulty("h2", "hang", Some(&pid_file));
    let hanging = tokio::spawn(async move { s2.start(cfg).await });

    let tools = within(15, state.start(echo("ok1"))).await.unwrap();
    assert!(!tools.is_empty());
    let r = within(15, state.call_tool("ok1", "echo", json!({ "text": "still fine" }))).await.unwrap();
    assert_eq!(r.content, "echo: still fine");

    // Cancelling the pending start (e.g. app shutdown) must not leave the process behind.
    for _ in 0..50 {
        if pid_file.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    hanging.abort();
    let _ = hanging.await;
    assert_dead(read_pid(&pid_file));
    state.stop_all().await;
}

// --- server answers with invalid JSON ----------------------------------------

#[tokio::test]
async fn invalid_json_replies_fail_fast_with_a_protocol_error() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = pid_path(&dir);
    let state = McpState::default();
    let err = within(15, state.start(faulty("g2", "garbage", Some(&pid_file)))).await.unwrap_err().to_string().to_lowercase();
    assert!(err.contains("json") || err.contains("invalid") || err.contains("protocol"), "{err}");
    assert!(err.contains("this is {not json"), "error should quote the bad output: {err}");
    assert!(state.running_ids().await.is_empty());
    assert_dead(read_pid(&pid_file));
}

// --- non-JSON log lines before the JSON (common with npm/python servers) -----

#[tokio::test]
async fn log_lines_on_stdout_are_tolerated() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = pid_path(&dir);
    let state = McpState::default();
    let tools = within(15, state.start(faulty("n1", "noisy", Some(&pid_file)))).await.unwrap();
    assert_eq!(tools.len(), 1);
    let r = within(15, state.call_tool("n1", "go", json!({}))).await.unwrap();
    assert_eq!(r.content, "done");
    state.stop("n1").await.unwrap();
    assert_dead(read_pid(&pid_file));
}

// --- server crashes during tools/call ----------------------------------------

#[tokio::test]
async fn crash_during_a_call_is_an_error_and_other_servers_keep_working() {
    let dir = tempfile::tempdir().unwrap();
    let pid_file = pid_path(&dir);
    let state = McpState::default();
    within(15, state.start(faulty("c1", "crash-on-call", Some(&pid_file)))).await.unwrap();
    within(15, state.start(echo("ok2"))).await.unwrap();

    let err = within(15, state.call_tool("c1", "go", json!({}))).await.unwrap_err().to_string();
    assert!(err.contains("exited before replying"), "{err}");
    assert_dead(read_pid(&pid_file));

    let r = within(15, state.call_tool("ok2", "echo", json!({ "text": "alive" }))).await.unwrap();
    assert_eq!(r.content, "echo: alive");

    // Stopping a dead server is harmless.
    state.stop("c1").await.unwrap();
    state.stop_all().await;
}

#[tokio::test]
async fn calling_a_crashed_server_again_fails_promptly() {
    let state = McpState::default();
    within(15, state.start(faulty("c4", "crash-on-call", None))).await.unwrap();
    let _ = within(15, state.call_tool("c4", "go", json!({}))).await;
    let again = within(15, state.call_tool("c4", "go", json!({}))).await;
    assert!(again.is_err());
    state.stop_all().await;
}

#[tokio::test]
async fn crash_during_a_call_reports_its_stderr() {
    let state = McpState::default();
    within(15, state.start(faulty("c2", "crash-on-call", None))).await.unwrap();
    let err = within(15, state.call_tool("c2", "go", json!({}))).await.unwrap_err().to_string();
    assert!(err.contains("database connection lost"), "{err}");
    state.stop_all().await;
}

#[tokio::test]
async fn crashed_server_is_no_longer_reported_running() {
    let state = McpState::default();
    within(15, state.start(faulty("c3", "crash-on-call", None))).await.unwrap();
    let _ = within(15, state.call_tool("c3", "go", json!({}))).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(state.running_ids().await.is_empty(), "dead server still listed: {:?}", state.running_ids().await);
}

// --- huge response ------------------------------------------------------------

#[tokio::test]
async fn a_ten_megabyte_result_is_received_intact() {
    let state = McpState::default();
    within(15, state.start(faulty("b1", "huge", None))).await.unwrap();
    let r = within(30, state.call_tool("b1", "go", json!({}))).await.unwrap();
    assert_eq!(r.content.len(), 10 * 1024 * 1024);
    // The server is still usable afterwards.
    let r2 = within(30, state.call_tool("b1", "go", json!({}))).await.unwrap();
    assert_eq!(r2.content.len(), 10 * 1024 * 1024);
    state.stop_all().await;
}

// --- shutdown -----------------------------------------------------------------

#[tokio::test]
async fn stop_all_leaves_no_processes_behind() {
    let dirs: Vec<_> = (0..3).map(|_| tempfile::tempdir().unwrap()).collect();
    let state = McpState::default();
    for (i, d) in dirs.iter().enumerate() {
        within(15, state.start(faulty(&format!("s{i}"), "noisy", Some(&pid_path(d))))).await.unwrap();
    }
    let pids: Vec<u32> = dirs.iter().map(|d| read_pid(&pid_path(d))).collect();
    state.stop_all().await;
    for pid in pids {
        assert_dead(pid);
    }
}

//! The windowless host (`zeechat-host.exe`): newline-delimited JSON over stdin/stdout, driven
//! here through in-memory pipes against a temp data dir.

use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream, Lines};
use zeechat_lib::db::{Db, Provider};
use zeechat_lib::error::AppResult;

struct Host {
    input: Option<DuplexStream>,
    output: Lines<BufReader<DuplexStream>>,
    done: tokio::task::JoinHandle<AppResult<()>>,
    _dir: tempfile::TempDir,
}

impl Host {
    fn start() -> Host {
        Self::start_in(tempfile::tempdir().unwrap())
    }

    fn start_in(dir: tempfile::TempDir) -> Host {
        let (client_in, host_in) = tokio::io::duplex(1 << 16);
        let (host_out, client_out) = tokio::io::duplex(1 << 16);
        let data_dir = dir.path().to_path_buf();
        let done = tokio::spawn(zeechat_lib::host::serve(BufReader::new(host_in), host_out, data_dir));
        Host { input: Some(client_in), output: BufReader::new(client_out).lines(), done, _dir: dir }
    }

    async fn send(&mut self, msg: Value) {
        let input = self.input.as_mut().expect("input open");
        input.write_all(format!("{msg}\n").as_bytes()).await.unwrap();
        input.flush().await.unwrap();
    }

    async fn next(&mut self) -> Value {
        let line = tokio::time::timeout(Duration::from_secs(15), self.output.next_line())
            .await
            .expect("host replied in time")
            .unwrap()
            .expect("host output open");
        serde_json::from_str(&line).unwrap_or_else(|e| panic!("not JSON ({e}): {line}"))
    }

    /// Next line that is the reply to request `id` (skipping events).
    async fn reply(&mut self, id: u64) -> Value {
        loop {
            let v = self.next().await;
            if v.get("id") == Some(&json!(id)) {
                return v;
            }
        }
    }

    async fn call(&mut self, id: u64, cmd: &str, args: Value) -> Value {
        self.send(json!({ "id": id, "cmd": cmd, "args": args })).await;
        self.reply(id).await
    }
}

#[tokio::test]
async fn unknown_command_errors() {
    let mut host = Host::start();
    let r = host.call(1, "nope", json!({})).await;
    assert_eq!(r, json!({ "id": 1, "error": { "kind": "parse", "message": "unknown command: nope" } }));
}

#[tokio::test]
async fn write_commands_are_not_exposed() {
    let mut host = Host::start();
    let cmds = ["upsert_provider", "set_settings", "set_secret", "delete_secret", "create_conversation", "append_message"];
    for (i, cmd) in cmds.iter().enumerate() {
        let id = i as u64 + 1;
        let r = host.call(id, cmd, json!({})).await;
        assert_eq!(
            r,
            json!({ "id": id, "error": { "kind": "parse", "message": format!("unknown command: {cmd}") } }),
            "{cmd}"
        );
    }
}

fn provider(id: &str) -> Provider {
    Provider {
        id: id.into(),
        kind: "openai".into(),
        name: format!("Provider {id}"),
        base_url: "http://example.invalid/v1".into(),
        has_api_key: false,
        enabled: true,
        models: json!([{ "id": "m1" }]),
        headers: json!({}),
        flavor: None,
    }
}

#[tokio::test]
async fn list_providers_reads_db() {
    let dir = tempfile::tempdir().unwrap();
    Db::open(&dir.path().join("zeechat.db")).unwrap().upsert_provider(provider("p1")).unwrap();
    let mut host = Host::start_in(dir);
    let r = host.call(1, "list_providers", json!({})).await;
    let list = r["ok"].as_array().unwrap_or_else(|| panic!("{r}"));
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["id"], "p1");
    assert_eq!(list[0]["baseUrl"], "http://example.invalid/v1");
}

#[tokio::test]
async fn get_settings_and_app_data_dir() {
    let dir = tempfile::tempdir().unwrap();
    let expected = dir.path().to_string_lossy().to_string();
    let mut host = Host::start_in(dir);
    assert_eq!(host.call(1, "get_settings", json!({})).await, json!({ "id": 1, "ok": {} }));
    assert_eq!(host.call(2, "app_data_dir", json!({})).await, json!({ "id": 2, "ok": expected }));
}

#[tokio::test]
async fn log_line_appends_to_cli_log() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("logs").join("cli.log");
    let mut host = Host::start_in(dir);
    assert_eq!(host.call(1, "log_line", json!({ "line": "hello from the terminal" })).await, json!({ "id": 1, "ok": null }));
    let text = std::fs::read_to_string(&log).unwrap();
    assert!(text.trim_end().ends_with("hello from the terminal"), "{text}");
}

#[tokio::test]
async fn bad_args_are_a_parse_error() {
    let mut host = Host::start();
    let r = host.call(1, "cancel_request", json!({})).await;
    assert_eq!(r["error"]["kind"], "parse", "{r}");
}

/// One-connection HTTP server; `respond` gets the socket after the request has been read.
async fn http_server<F, Fut>(respond: F) -> String
where
    F: FnOnce(tokio::net::TcpStream) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send,
{
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut s, _) = l.accept().await.unwrap();
        let mut buf = [0u8; 4096];
        let _ = s.read(&mut buf).await;
        respond(s).await;
    });
    format!("http://{addr}/")
}

fn stream_req(id: &str, url: &str) -> Value {
    json!({ "id": id, "url": url, "method": "GET", "headers": {}, "body": null, "timeoutMs": null })
}

#[tokio::test]
async fn stream_request_emits_channel_events() {
    let url = http_server(|mut s| async move {
        s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabc").await.unwrap();
        s.flush().await.unwrap();
    })
    .await;
    let mut host = Host::start();
    host.send(json!({ "id": 5, "cmd": "stream_request", "args": { "req": stream_req("r1", &url), "onEvent": { "__channel": 7 } } }))
        .await;

    let mut lines = vec![];
    loop {
        let v = host.next().await;
        let is_reply = v.get("id").is_some();
        lines.push(v);
        if is_reply {
            break;
        }
    }
    let first = &lines[0];
    assert_eq!(first["channel"], 7, "{first}");
    assert_eq!(first["event"]["type"], "status");
    assert_eq!(first["event"]["code"], 200);
    let body: Vec<u8> = lines
        .iter()
        .filter(|v| v["event"]["type"] == "chunk")
        .flat_map(|v| v["event"]["data"].as_array().unwrap().iter().map(|b| b.as_u64().unwrap() as u8).collect::<Vec<_>>())
        .collect();
    assert_eq!(body, b"abc");
    let n = lines.len();
    assert_eq!(lines[n - 2], json!({ "channel": 7, "event": { "type": "done" } }));
    assert_eq!(lines[n - 1], json!({ "id": 5, "ok": null }));
}

#[tokio::test]
async fn cancel_request_stops_stream() {
    let url = http_server(|mut s| async move {
        s.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n").await.unwrap();
        s.flush().await.unwrap();
        tokio::time::sleep(Duration::from_secs(60)).await;
    })
    .await;
    let mut host = Host::start();
    host.send(json!({ "id": 1, "cmd": "stream_request", "args": { "req": stream_req("r1", &url), "onEvent": { "__channel": 3 } } }))
        .await;
    let status = host.next().await;
    assert_eq!(status["event"]["type"], "status", "{status}");

    host.send(json!({ "id": 2, "cmd": "cancel_request", "args": { "id": "r1" } })).await;
    let mut got_cancel_reply = false;
    let mut got_error = false;
    let mut got_stream_reply = false;
    while !(got_cancel_reply && got_error && got_stream_reply) {
        let v = host.next().await;
        if v["id"] == 2 {
            assert_eq!(v, json!({ "id": 2, "ok": null }));
            got_cancel_reply = true;
        } else if v["id"] == 1 {
            assert!(got_error, "the error event comes before the reply");
            assert_eq!(v, json!({ "id": 1, "ok": null }));
            got_stream_reply = true;
        } else if v["event"]["type"] == "error" {
            assert_eq!(v, json!({ "channel": 3, "event": { "type": "error", "message": "cancelled" } }));
            got_error = true;
        } else {
            assert_eq!(v["event"]["type"], "chunk", "{v}");
        }
    }
}

#[tokio::test]
async fn requests_are_handled_concurrently() {
    // A stream that never finishes must not hold up a later request.
    let url = http_server(|mut s| async move {
        s.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
        s.flush().await.unwrap();
        tokio::time::sleep(Duration::from_secs(60)).await;
    })
    .await;
    let mut host = Host::start();
    host.send(json!({ "id": 1, "cmd": "stream_request", "args": { "req": stream_req("slow", &url), "onEvent": { "__channel": 1 } } }))
        .await;
    let r = host.call(2, "get_settings", json!({})).await;
    assert_eq!(r, json!({ "id": 2, "ok": {} }));
}

#[tokio::test]
async fn eof_shuts_down() {
    let mut host = Host::start();
    assert_eq!(host.call(1, "get_settings", json!({})).await["ok"], json!({}));
    host.input = None; // close the host's stdin
    let r = tokio::time::timeout(Duration::from_secs(15), host.done).await.expect("serve returned").unwrap();
    assert!(r.is_ok(), "{r:?}");
    assert!(host.output.next_line().await.unwrap().is_none(), "output closed after shutdown");
}

#[tokio::test]
async fn eof_with_a_stream_in_flight_still_shuts_down() {
    let url = http_server(|mut s| async move {
        s.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
        s.flush().await.unwrap();
        tokio::time::sleep(Duration::from_secs(60)).await;
    })
    .await;
    let mut host = Host::start();
    host.send(json!({ "id": 1, "cmd": "stream_request", "args": { "req": stream_req("r", &url), "onEvent": { "__channel": 1 } } }))
        .await;
    assert_eq!(host.next().await["event"]["type"], "status");
    host.input = None;
    let r = tokio::time::timeout(Duration::from_secs(15), host.done).await.expect("serve returned").unwrap();
    assert!(r.is_ok(), "{r:?}");
}

#[tokio::test]
async fn a_reply_to_input_that_ends_without_waiting_is_still_written() {
    // `echo {...} | zeechat-host`: stdin closes right after the request.
    let dir = tempfile::tempdir().unwrap();
    let expected = dir.path().to_string_lossy().to_string();
    let mut host = Host::start_in(dir);
    host.send(json!({ "id": 9, "cmd": "app_data_dir", "args": {} })).await;
    host.input = None;
    assert_eq!(host.next().await, json!({ "id": 9, "ok": expected }));
}

#[tokio::test]
async fn mcp_server_exit_is_an_app_event() {
    let fixture = format!("{}/tests/fixtures/mcp-faulty.mjs", env!("CARGO_MANIFEST_DIR"));
    let config = json!({ "id": "f1", "name": "faulty", "command": "node", "args": [fixture, "crash-on-call"], "env": {} });
    let mut host = Host::start();
    let r = host.call(1, "mcp_start", json!({ "config": config })).await;
    assert!(r.get("ok").is_some(), "{r}");
    host.send(json!({ "id": 2, "cmd": "mcp_call_tool", "args": { "id": "f1", "name": "echo", "args": {} } })).await;
    let mut event = None;
    let mut reply = None;
    while event.is_none() || reply.is_none() {
        let v = host.next().await;
        if v["event"] == "mcp-exited" {
            event = Some(v);
        } else if v["id"] == 2 {
            reply = Some(v);
        }
    }
    let event = event.unwrap();
    assert_eq!(event["payload"]["id"], "f1", "{event}");
    assert!(event["payload"]["message"].is_string(), "{event}");
    assert!(reply.unwrap().get("error").is_some());
}

#[test]
fn default_data_dir_honours_the_debug_override() {
    // Only this test touches ZEECHAT_DATA_DIR in this test binary.
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("ZEECHAT_DATA_DIR", dir.path());
    assert_eq!(zeechat_lib::default_data_dir(), dir.path());
    std::env::set_var("ZEECHAT_DATA_DIR", "");
    let fallback = zeechat_lib::default_data_dir();
    std::env::remove_var("ZEECHAT_DATA_DIR");
    assert!(fallback.ends_with(Path::new("com.zeechat.app")), "{}", fallback.display());
}

#[tokio::test]
async fn fs_glob_is_registered() {
    let tree = tempfile::tempdir().unwrap();
    std::fs::write(tree.path().join("a.ts"), "x").unwrap();
    let mut host = Host::start();
    let r = host.call(1, "fs_glob", json!({ "dir": tree.path().to_string_lossy(), "pattern": "*.ts", "limit": 10 })).await;
    assert_eq!(r, json!({ "id": 1, "ok": { "files": ["a.ts"], "truncated": false } }));
    let r = host.call(2, "fs_grep", json!({ "dir": tree.path().to_string_lossy(), "pattern": "(", "limit": 10 })).await;
    assert_eq!(r["error"]["kind"], "parse");
}

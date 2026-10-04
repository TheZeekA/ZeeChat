//! Generic streaming HTTP command. The webview never talks to a provider directly:
//! every request goes through here, which sidesteps CORS and lets us set any header.

use crate::error::AppResult;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamRequest {
    pub id: String,
    pub url: String,
    pub method: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub body: Option<String>,
    /// Binary body (multipart audio uploads), base64-encoded; takes precedence over `body`.
    #[serde(default)]
    pub body_base64: Option<String>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum HttpEvent {
    Status { code: u16, headers: HashMap<String, String> },
    Chunk { data: Vec<u8> },
    Done,
    Error { message: String },
}

pub struct HttpState {
    client: reqwest::Client,
    inflight: Mutex<HashMap<String, CancellationToken>>,
}

impl Default for HttpState {
    fn default() -> Self {
        Self::new()
    }
}

impl HttpState {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(30))
            .user_agent("ZeeChat/0.1")
            .build()
            .expect("reqwest client");
        Self { client, inflight: Mutex::new(HashMap::new()) }
    }

    pub fn cancel(&self, id: &str) {
        if let Some(tok) = self.inflight.lock().ok().and_then(|mut m| m.remove(id)) {
            tok.cancel();
        }
    }

    fn register(&self, id: &str) -> CancellationToken {
        let tok = CancellationToken::new();
        if let Ok(mut m) = self.inflight.lock() {
            m.insert(id.to_string(), tok.clone());
        }
        tok
    }

    fn unregister(&self, id: &str) {
        if let Ok(mut m) = self.inflight.lock() {
            m.remove(id);
        }
    }
}

/// Streams the response for `req` to `emit`, in order: `Status`, `Chunk`*, then `Done` or `Error`.
/// Never fails at the transport level; transport problems are reported as `Error` events.
pub async fn run_stream(state: &HttpState, req: StreamRequest, emit: impl Fn(HttpEvent)) -> AppResult<()> {
    let token = state.register(&req.id);
    let result = stream_inner(state, &req, &token, &emit).await;
    state.unregister(&req.id);
    match result {
        Ok(()) => emit(HttpEvent::Done),
        Err(message) => emit(HttpEvent::Error { message }),
    }
    Ok(())
}

async fn stream_inner(
    state: &HttpState,
    req: &StreamRequest,
    token: &CancellationToken,
    emit: &impl Fn(HttpEvent),
) -> Result<(), String> {
    use futures_util::StreamExt;

    let method = reqwest::Method::from_bytes(req.method.as_bytes()).map_err(|e| e.to_string())?;
    let mut builder = state.client.request(method, &req.url);
    for (k, v) in &req.headers {
        builder = builder.header(k, v);
    }
    if let Some(b64) = &req.body_base64 {
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("invalid base64 request body: {e}"))?;
        builder = builder.body(bytes);
    } else if let Some(body) = &req.body {
        builder = builder.body(body.clone());
    }
    if let Some(ms) = req.timeout_ms {
        builder = builder.timeout(std::time::Duration::from_millis(ms));
    }

    let response = tokio::select! {
        r = builder.send() => r.map_err(|e| describe(&e))?,
        _ = token.cancelled() => return Err("cancelled".into()),
    };

    let headers = response
        .headers()
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
        .collect();
    emit(HttpEvent::Status { code: response.status().as_u16(), headers });

    let mut stream = response.bytes_stream();
    loop {
        tokio::select! {
            next = stream.next() => match next {
                Some(Ok(bytes)) => emit(HttpEvent::Chunk { data: bytes.to_vec() }),
                Some(Err(e)) => return Err(describe(&e)),
                None => return Ok(()),
            },
            _ = token.cancelled() => return Err("cancelled".into()),
        }
    }
}

/// Human-readable transport error (reqwest's Display nests the source, which we surface).
fn describe(e: &reqwest::Error) -> String {
    use std::error::Error;
    let mut msg = e.to_string();
    let mut src = e.source();
    while let Some(s) = src {
        let t = s.to_string();
        if !msg.contains(&t) {
            msg = format!("{msg}: {t}");
        }
        src = s.source();
    }
    msg
}

#[tauri::command]
pub async fn stream_request(
    state: tauri::State<'_, HttpState>,
    req: StreamRequest,
    on_event: tauri::ipc::Channel<HttpEvent>,
) -> AppResult<()> {
    run_stream(&state, req, move |e| {
        let _ = on_event.send(e);
    })
    .await
}

#[tauri::command]
pub fn cancel_request(state: tauri::State<'_, HttpState>, id: String) {
    state.cancel(&id);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn serve_chunked(chunks: Vec<&'static str>, status: &'static str) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = s.read(&mut buf).await;
            s.write_all(
                format!("HTTP/1.1 {status}\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
            for c in chunks {
                s.write_all(format!("{:x}\r\n{}\r\n", c.len(), c).as_bytes()).await.unwrap();
                s.flush().await.unwrap();
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            s.write_all(b"0\r\n\r\n").await.unwrap();
        });
        format!("http://{addr}/")
    }

    fn req(id: &str, url: String, method: &str, body: Option<&str>, timeout_ms: Option<u64>) -> StreamRequest {
        StreamRequest {
            id: id.into(),
            url,
            method: method.into(),
            headers: Default::default(),
            body: body.map(|b| b.to_string()),
            body_base64: None,
            timeout_ms,
        }
    }

    #[tokio::test]
    async fn streams_chunks_in_order_then_done() {
        let url = serve_chunked(vec!["data: a\n\n", "data: b\n\n"], "200 OK").await;
        let state = HttpState::new();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        run_stream(&state, req("r1", url, "POST", Some("{}"), None), move |e| {
            tx.send(e).unwrap();
        })
        .await
        .unwrap();
        let mut got = vec![];
        while let Ok(e) = rx.try_recv() {
            got.push(e);
        }
        assert!(matches!(got[0], HttpEvent::Status { code: 200, .. }));
        let text: String = got
            .iter()
            .filter_map(|e| match e {
                HttpEvent::Chunk { data } => Some(String::from_utf8_lossy(data).to_string()),
                _ => None,
            })
            .collect();
        assert_eq!(text, "data: a\n\ndata: b\n\n");
        assert!(matches!(got.last().unwrap(), HttpEvent::Done));
    }

    #[tokio::test]
    async fn sends_base64_body_as_raw_bytes() {
        const SEP: &[u8] = b"\r\n\r\n";
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut got = Vec::new();
            let mut buf = [0u8; 4096];
            // read until the 4-byte body after the headers has arrived
            loop {
                let n = s.read(&mut buf).await.unwrap();
                got.extend_from_slice(&buf[..n]);
                if let Some(i) = got.windows(4).position(|w| w == SEP) {
                    if got.len() >= i + 4 + 4 {
                        break;
                    }
                }
            }
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok").await.unwrap();
            got
        });
        let state = HttpState::new();
        let mut r = req("r5", format!("http://{addr}/"), "POST", Some("ignored"), None);
        r.body_base64 = Some("AAH/fw==".into()); // [0, 1, 255, 127]
        run_stream(&state, r, |_| {}).await.unwrap();
        let got = server.await.unwrap();
        let i = got.windows(4).position(|w| w == SEP).unwrap();
        assert_eq!(&got[i + 4..], &[0u8, 1, 255, 127]);
        assert!(String::from_utf8_lossy(&got[..i]).to_ascii_lowercase().contains("content-length: 4"));
    }

    #[tokio::test]
async fn reports_non_2xx_status_and_body() {
        let url = serve_chunked(vec![r#"{"error":"model not found"}"#], "404 Not Found").await;
        let state = HttpState::new();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        run_stream(&state, req("r2", url, "GET", None, None), move |e| {
            tx.send(e).unwrap();
        })
        .await
        .unwrap();
        let first = rx.recv().await.unwrap();
        assert!(matches!(first, HttpEvent::Status { code: 404, .. }));
        let second = rx.recv().await.unwrap();
        assert!(matches!(second, HttpEvent::Chunk { .. }));
    }

    #[tokio::test]
    async fn connection_refused_yields_error_event() {
        let state = HttpState::new();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        run_stream(&state, req("r3", "http://127.0.0.1:1/".into(), "GET", None, Some(2000)), move |e| {
            tx.send(e).unwrap();
        })
        .await
        .unwrap();
        assert!(matches!(rx.recv().await.unwrap(), HttpEvent::Error { .. }));
        assert!(state.inflight.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn cancel_stops_stream() {
        let url = serve_chunked(vec!["1", "2", "3", "4", "5", "6", "7", "8"], "200 OK").await;
        let state = std::sync::Arc::new(HttpState::new());
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let s2 = state.clone();
        let h = tokio::spawn(async move {
            run_stream(&s2, req("r4", url, "GET", None, None), move |e| {
                tx.send(e).unwrap();
            })
            .await
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        state.cancel("r4");
        h.await.unwrap().unwrap();
        let mut got = vec![];
        while let Some(e) = rx.recv().await {
            got.push(e);
        }
        assert!(matches!(got.last().unwrap(), HttpEvent::Error { message } if message == "cancelled"));
        assert!(got.len() < 10);
    }
}

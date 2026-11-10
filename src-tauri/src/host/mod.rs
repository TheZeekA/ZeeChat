//! `zeechat-host`: the desktop's backend without a window, served over newline-delimited JSON on
//! stdin/stdout for the terminal program (see `protocol` for the wire format).
//!
//! Requests run concurrently (one task each); every output line goes through one channel to a
//! single writer, so lines never interleave. Nothing else may write to stdout.

mod dispatch;
#[cfg(windows)]
pub mod path_env;
pub mod protocol;
pub mod search_fs;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use dispatch::Ctx;
use futures_util::FutureExt;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};
use tokio::task::JoinSet;

/// How long in-flight requests get to finish after input ends (streams are cancelled and MCP
/// servers stopped first, so this only bounds slow searches/fetches).
const SHUTDOWN_GRACE: Duration = Duration::from_secs(10);

/// Serves requests from `input` until it ends, writing replies and events to `output`.
/// Opens `<data_dir>/zeechat.db` first (a failure is returned before anything is written).
/// At end of input: cancels in-flight streams, stops every MCP server, lets the remaining
/// requests finish (bounded), flushes their replies and returns.
pub async fn serve<R, W>(input: R, output: W, data_dir: PathBuf) -> AppResult<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send,
{
    let db = Db::open(&data_dir.join("zeechat.db"))?;
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let ctx = Arc::new(Ctx {
        db: Arc::new(db),
        http: crate::http::HttpState::new(),
        mcp: crate::mcp::McpState::default(),
        data_dir,
        out: tx,
        streams: Default::default(),
    });
    let (read_result, ()) = tokio::join!(read_loop(input, ctx), write_loop(rx, output));
    read_result
}

async fn read_loop<R: AsyncBufRead + Unpin>(mut input: R, ctx: Arc<Ctx>) -> AppResult<()> {
    let mut tasks = JoinSet::new();
    let mut buf = Vec::new();
    let result = loop {
        buf.clear();
        match input.read_until(b'\n', &mut buf).await {
            Ok(0) => break Ok(()),
            Ok(_) => {}
            Err(e) => break Err(AppError::from(e)),
        }
        while tasks.try_join_next().is_some() {}
        if buf.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let req = match protocol::parse_request(&buf) {
            Ok(req) => req,
            Err((id, e)) => {
                let _ = ctx.out.send(protocol::reply(id, &Err(e)));
                continue;
            }
        };
        let ctx = ctx.clone();
        tasks.spawn(async move {
            let run = std::panic::AssertUnwindSafe(dispatch::dispatch(&ctx, &req.cmd, req.args));
            let result = run
                .catch_unwind()
                .await
                .unwrap_or_else(|_| Err(AppError::io(format!("internal error in {}", req.cmd))));
            let _ = ctx.out.send(protocol::reply(Some(req.id), &result));
        });
    };
    shutdown(&ctx, tasks).await;
    result
    // `ctx` (and with it the last output sender) drops here, which ends the writer.
}

async fn shutdown(ctx: &Ctx, mut tasks: JoinSet<()>) {
    let streams: Vec<String> = ctx.streams.lock().map(|s| s.iter().cloned().collect()).unwrap_or_default();
    for id in streams {
        ctx.http.cancel(&id);
    }
    ctx.mcp.stop_all().await;
    let drained = tokio::time::timeout(SHUTDOWN_GRACE, async { while tasks.join_next().await.is_some() {} }).await;
    if drained.is_err() {
        tasks.shutdown().await;
    }
    // A server whose start was still in progress above has registered by now.
    ctx.mcp.stop_all().await;
}

async fn write_loop<W: AsyncWrite + Unpin>(mut rx: tokio::sync::mpsc::UnboundedReceiver<String>, mut output: W) {
    while let Some(mut line) = rx.recv().await {
        line.push('\n');
        if output.write_all(line.as_bytes()).await.is_err() || output.flush().await.is_err() {
            // The reader is gone; keep draining so senders never block on a dead pipe.
            while rx.recv().await.is_some() {}
            return;
        }
    }
    let _ = output.shutdown().await;
}

//! Wire format of `zeechat-host`: one JSON object per line, UTF-8.
//!
//! - client → host: `{"id": <u64>, "cmd": "<name>", "args": {…}}`
//! - reply: `{"id": <u64>, "ok": <value>}` or `{"id": <u64>, "error": {"kind", "message"}}`
//! - channel event: `{"channel": <u64>, "event": <HttpEvent>}` (a channel arg is `{"__channel": <u64>}`)
//! - app event: `{"event": "<name>", "payload": <value>}`

use crate::error::{AppError, AppResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Deserialize)]
pub struct Request {
    pub id: u64,
    pub cmd: String,
    #[serde(default = "empty_args")]
    pub args: Value,
}

fn empty_args() -> Value {
    json!({})
}

/// Parses one input line. On failure returns the request id when one could be read (so the
/// error can still be matched to its request) together with the error.
pub fn parse_request(line: &[u8]) -> Result<Request, (Option<u64>, AppError)> {
    let value: Value = serde_json::from_slice(line).map_err(|e| (None, AppError::parse(format!("invalid request: {e}"))))?;
    let id = value.get("id").and_then(Value::as_u64);
    serde_json::from_value(value).map_err(|e| (id, AppError::parse(format!("invalid request: {e}"))))
}

// Lines are built field by field so the key order on the wire is the documented one (`id` first).
#[derive(Serialize)]
struct OkLine<'a> {
    id: Option<u64>,
    ok: &'a Value,
}
#[derive(Serialize)]
struct ErrorLine<'a> {
    id: Option<u64>,
    error: &'a AppError,
}
#[derive(Serialize)]
struct ChannelLine<'a, E: Serialize> {
    channel: u64,
    event: &'a E,
}
#[derive(Serialize)]
struct EventLine<'a> {
    event: &'a str,
    payload: &'a Value,
}

fn line(v: &impl Serialize) -> String {
    serde_json::to_string(v).unwrap_or_else(|e| {
        let msg = Value::String(format!("could not serialise output: {e}"));
        format!(r#"{{"event":"fatal","payload":{{"message":{msg}}}}}"#)
    })
}

pub fn reply(id: Option<u64>, result: &AppResult<Value>) -> String {
    match result {
        Ok(ok) => line(&OkLine { id, ok }),
        Err(error) => line(&ErrorLine { id, error }),
    }
}

pub fn channel_event<E: Serialize>(channel: u64, event: &E) -> String {
    line(&ChannelLine { channel, event })
}

pub fn app_event(name: &str, payload: &Value) -> String {
    line(&EventLine { event: name, payload })
}

/// The channel number of a `{"__channel": <u64>}` argument.
pub fn channel_id(arg: &Value) -> AppResult<u64> {
    arg.get("__channel")
        .and_then(Value::as_u64)
        .ok_or_else(|| AppError::parse("expected a channel argument {\"__channel\": <number>}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_requests_and_defaults_args() {
        let r = parse_request(br#"{"id":3,"cmd":"get_settings"}"#).unwrap();
        assert_eq!((r.id, r.cmd.as_str(), r.args), (3, "get_settings", json!({})));
    }

    #[test]
    fn bad_requests_keep_their_id_when_possible() {
        let (id, e) = parse_request(br#"{"id":4}"#).unwrap_err();
        assert_eq!(id, Some(4));
        assert!(matches!(e, AppError::Parse { .. }));
        let (id, _) = parse_request(b"not json").unwrap_err();
        assert_eq!(id, None);
    }

    #[test]
    fn formats_lines() {
        assert_eq!(reply(Some(1), &Ok(Value::Null)), r#"{"id":1,"ok":null}"#);
        assert_eq!(
            reply(Some(2), &Err(AppError::parse("x"))),
            r#"{"id":2,"error":{"kind":"parse","message":"x"}}"#
        );
        assert_eq!(app_event("mcp-exited", &json!({"id": "a"})), r#"{"event":"mcp-exited","payload":{"id":"a"}}"#);
        assert_eq!(channel_id(&json!({"__channel": 7})).unwrap(), 7);
        assert!(channel_id(&json!(7)).is_err());
    }
}

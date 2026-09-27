//! Application error type shared by every Tauri command.
//! Serialises as `{ "kind": "...", "message": "..." }` so the UI can branch on `kind`.

#[derive(Debug, Clone, thiserror::Error, serde::Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum AppError {
    #[error("{message}")]
    Network { message: String },
    #[error("{message}")]
    Auth { message: String },
    #[error("{message}")]
    Db { message: String },
    #[error("{message}")]
    Io { message: String },
    #[error("{message}")]
    Parse { message: String },
    #[error("cancelled")]
    Cancelled { message: String },
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn io(msg: impl Into<String>) -> Self {
        AppError::Io { message: msg.into() }
    }
    pub fn parse(msg: impl Into<String>) -> Self {
        AppError::Parse { message: msg.into() }
    }
    pub fn network(msg: impl Into<String>) -> Self {
        AppError::Network { message: msg.into() }
    }
    pub fn auth(msg: impl Into<String>) -> Self {
        AppError::Auth { message: msg.into() }
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(e: rusqlite::Error) -> Self {
        AppError::Db { message: e.to_string() }
    }
}
impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError::Io { message: e.to_string() }
    }
}
impl From<reqwest::Error> for AppError {
    fn from(e: reqwest::Error) -> Self {
        AppError::Network { message: e.to_string() }
    }
}
impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::Parse { message: e.to_string() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serialises_tagged() {
        let e = AppError::Auth { message: "bad key".into() };
        assert_eq!(
            serde_json::to_string(&e).unwrap(),
            r#"{"kind":"auth","message":"bad key"}"#
        );
    }
}

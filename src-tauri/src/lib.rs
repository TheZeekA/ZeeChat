pub mod appicon;
pub mod db;
pub mod error;
pub mod fetch;
pub mod files;
pub mod gpu;
pub mod host;
pub mod http;
pub mod kb;
pub mod logs;
pub mod mcp;
pub mod projects;
pub mod search;
pub mod secrets;
pub mod workspace;

use error::AppResult;
use tauri::Manager;

/// The only pages the main webview may navigate to: the bundled app, or the Vite dev server.
fn is_app_url(url: &tauri::Url) -> bool {
    url.scheme() == "tauri"
        || url.host_str() == Some("tauri.localhost")
        || (cfg!(debug_assertions)
            && matches!(url.host_str(), Some("localhost") | Some("127.0.0.1"))
            && url.port() == Some(1420))
        || url.as_str() == "about:blank"
}

/// Cancel top-level navigation to anything that is not the app itself (model output is untrusted).
fn navigation_guard<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|_webview, url| is_app_url(url))
        .build()
}

/// Writes UTF-8 text to `path` (used for chat exports chosen through the save dialog).
#[tauri::command]
async fn write_text_file(path: String, contents: String) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || -> AppResult<()> {
        std::fs::write(&path, contents)?;
        Ok(())
    })
    .await
    .map_err(|e| error::AppError::io(e.to_string()))?
}

/// The app's data folder (database, logs, app icon). Debug builds honour `ZEECHAT_DATA_DIR` so smoke
/// tests can run against a throwaway folder instead of the user's data.
pub fn data_dir(app: &tauri::AppHandle) -> tauri::Result<std::path::PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("ZEECHAT_DATA_DIR").filter(|d| !d.is_empty()) {
        return Ok(std::path::PathBuf::from(dir));
    }
    app.path().app_data_dir()
}

/// The data folder without a Tauri app (the terminal's `zeechat-host`): the same `ZEECHAT_DATA_DIR`
/// override as `data_dir` (debug builds only, non-empty), else `%APPDATA%\com.zeechat.app`, the
/// folder Tauri resolves for the desktop app's identifier.
pub fn default_data_dir() -> std::path::PathBuf {
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("ZEECHAT_DATA_DIR").filter(|d| !d.is_empty()) {
        return std::path::PathBuf::from(dir);
    }
    let base = std::env::var_os("APPDATA").map(std::path::PathBuf::from).unwrap_or_default();
    base.join("com.zeechat.app")
}

/// The folder holding the database (for "Open data folder").
#[tauri::command]
fn app_data_dir(app: tauri::AppHandle) -> AppResult<String> {
    let dir = data_dir(&app).map_err(|e| error::AppError::io(e.to_string()))?;
    Ok(dir.to_string_lossy().to_string())
}

/// Startup prompt when the chat database can't be opened. Runs before the event loop, so it uses a
/// plain Win32 message box (the dialog plugin's blocking calls need a running loop).
fn ask_start_fresh(path: &std::path::Path, err: &error::AppError) -> bool {
    let text = format!(
        "ZeeChat couldn't open its chat database:\n\n{err}\n\n{}\n\n\
         Choose Yes to set this file aside (it is renamed, not deleted, so it can still be recovered) and start with an empty chat history.\n\
         Choose No to quit without changing anything.",
        path.display()
    );
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_ICONERROR, MB_YESNO};
        let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let (text, title) = (wide(&text), wide("ZeeChat - chat history can't be opened"));
        unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_YESNO | MB_ICONERROR) == IDYES }
    }
    #[cfg(not(windows))]
    {
        eprintln!("{text}");
        false
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(navigation_guard())
        // Voice input: WebView2 would otherwise show its own permission prompt for getUserMedia. The
        // webview only ever hosts our own UI, so the microphone is granted (Windows' privacy setting
        // "Let desktop apps access your microphone" still applies); everything else keeps the default.
        .on_permission_request(|webview, kind| match kind {
            tauri::webview::PermissionKind::Microphone
                if webview.url().map(|url| is_app_url(&url)).unwrap_or(false) =>
            {
                tauri::webview::PermissionResponse::Allow
            }
            _ => tauri::webview::PermissionResponse::Default,
        })
        .setup(|app| {
            let dir = data_dir(app.handle())?;
            logs::install_panic_hook(dir.join("logs"));
            let db_path = dir.join("zeechat.db");
            // An unreadable database must not make the app vanish: explain, and offer a fresh start
            // that keeps the old file next to the new one.
            let Some(db) = db::Db::open_with_recovery(&db_path, |e| ask_start_fresh(&db_path, e))? else {
                std::process::exit(1);
            };
            let _ = db.kb_cleanup_ephemeral();
            app.manage(db);
            app.manage(http::HttpState::new());
            app.manage(mcp::McpState::default());
            appicon::restore_window_icon(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            db::list_conversations,
            db::get_conversation,
            db::create_conversation,
            db::update_conversation,
            db::delete_conversation,
            db::delete_all_conversations,
            db::import_conversations,
            db::list_messages,
            db::append_message,
            db::update_message,
            db::delete_messages_from,
            db::set_active_leaf,
            db::delete_subtree,
            db::search_conversations,
            db::get_settings,
            db::set_settings,
            db::list_providers,
            db::upsert_provider,
            db::delete_provider,
            secrets::set_secret,
            secrets::get_secret,
            secrets::delete_secret,
            http::stream_request,
            http::cancel_request,
            files::extract_file,
            files::extract_bytes,
            search::web_search,
            fetch::fetch_readable,
            mcp::mcp_start,
            mcp::mcp_list_tools,
            mcp::mcp_call_tool,
            mcp::mcp_stop,
            logs::log_line,
            write_text_file,
            app_data_dir,
            appicon::apply_app_icon,
            kb::kb_list,
            kb::kb_create,
            kb::kb_update,
            kb::kb_reset_embeddings,
            kb::kb_delete,
            kb::kb_list_documents,
            kb::kb_delete_document,
            kb::kb_set_document_status,
            kb::kb_prepare_document,
            kb::kb_prepare_text,
            kb::kb_pending_chunks,
            kb::kb_store_embeddings,
            kb::kb_search,
            kb::kb_get_chunks,
            kb::kb_conversation_list,
            kb::kb_conversation_set,
            gpu::gpu_info,
            workspace::workspace_root_path,
            workspace::workspace_write,
            workspace::workspace_read,
            workspace::workspace_read_bytes,
            workspace::workspace_list,
            workspace::workspace_rescan,
            workspace::workspace_open,
            workspace::workspace_reveal,
            workspace::workspace_rename,
            workspace::workspace_trash,
            workspace::workspace_import,
            projects::project_list,
            projects::project_create,
            projects::project_rename,
            projects::project_delete,
            projects::project_recreate_folder,
            projects::project_touch,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Shutdown work: kill MCP child processes so none are orphaned.
            if let tauri::RunEvent::ExitRequested { .. } = event {
                if let Some(state) = app.try_state::<mcp::McpState>() {
                    tauri::async_runtime::block_on(state.stop_all());
                }
            }
        });
}

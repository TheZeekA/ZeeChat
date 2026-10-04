pub mod appicon;
pub mod db;
pub mod error;
pub mod fetch;
pub mod files;
pub mod gpu;
pub mod http;
pub mod kb;
pub mod logs;
pub mod mcp;
pub mod notebooks;
pub mod search;
pub mod secrets;

use error::AppResult;
use tauri::Manager;

/// Writes UTF-8 text to `path` (used for chat exports chosen through the save dialog).
#[tauri::command(async)]
fn write_text_file(path: String, contents: String) -> AppResult<()> {
    std::fs::write(&path, contents)?;
    Ok(())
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

/// The folder holding the database (for "Open data folder").
#[tauri::command]
fn app_data_dir(app: tauri::AppHandle) -> AppResult<String> {
    let dir = data_dir(&app).map_err(|e| error::AppError::io(e.to_string()))?;
    Ok(dir.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Voice input: WebView2 would otherwise show its own permission prompt for getUserMedia. The
        // webview only ever hosts our own UI, so the microphone is granted (Windows' privacy setting
        // "Let desktop apps access your microphone" still applies); everything else keeps the default.
        .on_permission_request(|_, kind| match kind {
            tauri::webview::PermissionKind::Microphone => tauri::webview::PermissionResponse::Allow,
            _ => tauri::webview::PermissionResponse::Default,
        })
        .setup(|app| {
            let dir = data_dir(app.handle())?;
            logs::install_panic_hook(dir.join("logs"));
            let db = db::Db::open(&dir.join("zeechat.db"))?;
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
            notebooks::notebook_list,
            notebooks::notebook_get,
            notebooks::notebook_create,
            notebooks::notebook_update,
            notebooks::notebook_delete,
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

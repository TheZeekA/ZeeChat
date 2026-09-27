pub mod db;
pub mod error;
pub mod fetch;
pub mod files;
pub mod http;
pub mod search;
pub mod secrets;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            let db = db::Db::open(&dir.join("zeechat.db"))?;
            app.manage(db);
            app.manage(http::HttpState::new());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            db::list_conversations,
            db::get_conversation,
            db::create_conversation,
            db::update_conversation,
            db::delete_conversation,
            db::list_messages,
            db::append_message,
            db::update_message,
            db::delete_messages_from,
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
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

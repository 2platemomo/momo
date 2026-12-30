mod commands;
mod downloader;
mod engine;
mod models;
mod storage;

use downloader::DownloadManager;
use storage::Storage;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let storage = Storage::new(Storage::default_root()).expect("failed to initialize MOMO storage");
    let manager = DownloadManager::new(storage);

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(manager)
        .invoke_handler(tauri::generate_handler![
            commands::inspect_url,
            commands::start_download,
            commands::cancel_download,
            commands::retry_download,
            commands::remove_task,
            commands::clear_finished,
            commands::get_queue,
            commands::get_history,
            commands::remove_history_item,
            commands::clear_history,
            commands::get_settings,
            commands::save_settings,
            commands::engine_status,
            commands::upgrade_yt_dlp,
            commands::open_path,
            commands::reveal_in_folder,
            commands::get_subscriptions,
            commands::add_subscription,
            commands::refresh_subscription,
            commands::remove_subscription,
        ])
        .run(tauri::generate_context!())
        .expect("error while running MOMO");
}

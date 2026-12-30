use crate::downloader::DownloadManager;
use crate::engine::{fetch_subscription, get_engine_status, update_yt_dlp};
use crate::models::{AppSettings, DownloadRequest, DownloadTask, EngineStatus, MediaInfo, Subscription};
use std::process::Command;
use tauri::{AppHandle, State};

#[tauri::command]
pub async fn inspect_url(
    state: State<'_, DownloadManager>,
    url: String,
) -> Result<MediaInfo, String> {
    state.inspect_url(&url).await
}

#[tauri::command]
pub async fn start_download(
    app: AppHandle,
    state: State<'_, DownloadManager>,
    request: DownloadRequest,
) -> Result<DownloadTask, String> {
    state.enqueue(app, request).await
}

#[tauri::command]
pub async fn cancel_download(
    app: AppHandle,
    state: State<'_, DownloadManager>,
    id: String,
) -> Result<(), String> {
    state.cancel(&app, &id).await
}

#[tauri::command]
pub async fn retry_download(
    app: AppHandle,
    state: State<'_, DownloadManager>,
    id: String,
) -> Result<DownloadTask, String> {
    state.retry(app, &id).await
}

#[tauri::command]
pub async fn remove_task(
    state: State<'_, DownloadManager>,
    id: String,
) -> Result<(), String> {
    state.tasks.lock().await.remove(&id);
    Ok(())
}

#[tauri::command]
pub async fn clear_finished(state: State<'_, DownloadManager>) -> Result<(), String> {
    let mut tasks = state.tasks.lock().await;
    tasks.retain(|_, t| {
        matches!(
            t.status,
            crate::models::DownloadStatus::Queued
                | crate::models::DownloadStatus::Downloading
                | crate::models::DownloadStatus::Merging
        )
    });
    Ok(())
}

#[tauri::command]
pub async fn get_queue(state: State<'_, DownloadManager>) -> Result<Vec<DownloadTask>, String> {
    Ok(state.list_queue().await)
}

#[tauri::command]
pub async fn get_history(state: State<'_, DownloadManager>) -> Result<Vec<DownloadTask>, String> {
    Ok(state.history.lock().await.clone())
}

#[tauri::command]
pub async fn remove_history_item(
    state: State<'_, DownloadManager>,
    id: String,
) -> Result<(), String> {
    let mut hist = state.history.lock().await;
    hist.retain(|item| item.id != id);
    state
        .storage
        .save_history(&hist)
        .map_err(|e| format!("Failed to update history: {e}"))
}

#[tauri::command]
pub async fn clear_history(state: State<'_, DownloadManager>) -> Result<(), String> {
    let mut hist = state.history.lock().await;
    hist.clear();
    state
        .storage
        .save_history(&hist)
        .map_err(|e| format!("Failed to clear history: {e}"))
}

#[tauri::command]
pub async fn get_settings(state: State<'_, DownloadManager>) -> Result<AppSettings, String> {
    Ok(state.settings.lock().await.clone())
}

#[tauri::command]
pub async fn save_settings(
    state: State<'_, DownloadManager>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    state.update_settings(settings).await
}

#[tauri::command]
pub async fn engine_status() -> Result<EngineStatus, String> {
    Ok(get_engine_status().await)
}

#[tauri::command]
pub async fn upgrade_yt_dlp() -> Result<String, String> {
    update_yt_dlp().await
}

fn validate_local_path(raw: &str) -> Result<String, String> {
    if raw.trim().is_empty()
        || raw.starts_with('-')
        || raw.chars().any(|c| (c as u32) < 0x20 || c as u32 == 0x7F)
    {
        return Err("Invalid local path.".to_string());
    }
    let path = std::path::Path::new(raw);
    if !path.exists() {
        return Err("File or folder no longer exists.".to_string());
    }
    Ok(raw.to_string())
}

#[tauri::command]
pub async fn open_path(path: String) -> Result<(), String> {
    let safe_path = validate_local_path(&path)?;
    #[cfg(windows)]
    {
        Command::new("explorer")
            .arg(&safe_path)
            .spawn()
            .map_err(|e| format!("Could not open path: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&safe_path)
            .spawn()
            .map_err(|e| format!("Could not open path: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(&safe_path)
            .spawn()
            .map_err(|e| format!("Could not open path: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn reveal_in_folder(path: String) -> Result<(), String> {
    let safe_path = validate_local_path(&path)?;
    #[cfg(windows)]
    {
        Command::new("explorer")
            .args(["/select,", &safe_path])
            .spawn()
            .map_err(|e| format!("Could not reveal file: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-R", &safe_path])
            .spawn()
            .map_err(|e| format!("Could not reveal file: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parent = std::path::Path::new(&safe_path)
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or(safe_path);
        Command::new("xdg-open")
            .arg(parent)
            .spawn()
            .map_err(|e| format!("Could not reveal file: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub async fn get_subscriptions(
    state: State<'_, DownloadManager>,
) -> Result<Vec<Subscription>, String> {
    Ok(state.storage.load_subscriptions())
}

#[tauri::command]
pub async fn add_subscription(
    state: State<'_, DownloadManager>,
    feed_url: String,
) -> Result<Subscription, String> {
    let sub = fetch_subscription(&feed_url, None).await?;
    let mut subs = state.storage.load_subscriptions();
    subs.retain(|s| s.feed_url != sub.feed_url);
    subs.insert(0, sub.clone());
    state
        .storage
        .save_subscriptions(&subs)
        .map_err(|e| format!("Failed to save subscription: {e}"))?;
    Ok(sub)
}

#[tauri::command]
pub async fn refresh_subscription(
    state: State<'_, DownloadManager>,
    id: String,
) -> Result<Subscription, String> {
    let mut subs = state.storage.load_subscriptions();
    let idx = subs
        .iter()
        .position(|s| s.id == id)
        .ok_or_else(|| "Subscription not found.".to_string())?;
    let feed_url = subs[idx].feed_url.clone();
    match fetch_subscription(&feed_url, Some(id)).await {
        Ok(updated) => {
            subs[idx] = updated.clone();
            let _ = state.storage.save_subscriptions(&subs);
            Ok(updated)
        }
        Err(err) => {
            subs[idx].last_error = Some(err.clone());
            let _ = state.storage.save_subscriptions(&subs);
            Err(err)
        }
    }
}

#[tauri::command]
pub async fn remove_subscription(
    state: State<'_, DownloadManager>,
    id: String,
) -> Result<(), String> {
    let mut subs = state.storage.load_subscriptions();
    subs.retain(|s| s.id != id);
    state
        .storage
        .save_subscriptions(&subs)
        .map_err(|e| format!("Failed to remove subscription: {e}"))
}

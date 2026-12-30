use crate::engine::{find_binary, validate_http_url};
use crate::models::{
    AppSettings, DownloadRequest, DownloadStatus, DownloadTask, FormatOption, MediaInfo, MediaKind,
    PlaylistEntry,
};
use crate::storage::Storage;
use chrono::Utc;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Mutex, Semaphore};
use uuid::Uuid;

pub struct ProgressUpdate {
    pub progress: f64,
    pub speed: Option<String>,
    pub eta: Option<String>,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
}

#[derive(Clone)]
pub struct DownloadManager {
    pub storage: Storage,
    pub tasks: Arc<Mutex<HashMap<String, DownloadTask>>>,
    pub history: Arc<Mutex<Vec<DownloadTask>>>,
    pub active_pids: Arc<Mutex<HashMap<String, u32>>>,
    pub settings: Arc<Mutex<AppSettings>>,
    pub semaphore: Arc<Mutex<Arc<Semaphore>>>,
}

impl DownloadManager {
    pub fn new(storage: Storage) -> Self {
        let settings = storage.load_settings();
        let max_dl = settings.max_concurrent_downloads.clamp(1, 6) as usize;
        let history = storage.load_history();
        Self {
            storage,
            tasks: Arc::new(Mutex::new(HashMap::new())),
            history: Arc::new(Mutex::new(history)),
            active_pids: Arc::new(Mutex::new(HashMap::new())),
            settings: Arc::new(Mutex::new(settings)),
            semaphore: Arc::new(Mutex::new(Arc::new(Semaphore::new(max_dl)))),
        }
    }

    pub async fn update_settings(&self, next: AppSettings) -> Result<AppSettings, String> {
        let mut sanitized = next;
        sanitized.concurrent_fragments = sanitized.concurrent_fragments.clamp(1, 16);
        sanitized.max_concurrent_downloads = sanitized.max_concurrent_downloads.clamp(1, 6);
        self.storage
            .save_settings(&sanitized)
            .map_err(|e| format!("Failed to save settings: {e}"))?;
        let mut cur = self.settings.lock().await;
        let old_max = cur.max_concurrent_downloads;
        *cur = sanitized.clone();
        drop(cur);
        if old_max != sanitized.max_concurrent_downloads {
            let mut sem = self.semaphore.lock().await;
            *sem = Arc::new(Semaphore::new(sanitized.max_concurrent_downloads as usize));
        }
        Ok(sanitized)
    }

    pub async fn inspect_url(&self, raw_url: &str) -> Result<MediaInfo, String> {
        let parsed = validate_http_url(raw_url)?;
        let Some(yt_dlp) = find_binary("yt-dlp") else {
            return Err("yt-dlp is not installed yet. Install yt-dlp (or run winget install yt-dlp.yt-dlp) and try again.".to_string());
        };
        let settings = self.settings.lock().await.clone();
        let is_playlist_url = parsed.query_pairs().any(|(k, _)| k == "list")
            || parsed.path().contains("/playlist")
            || parsed.path().contains("/channel/")
            || parsed.path().contains("/@");

        let mut cmd = Command::new(&yt_dlp);
        cmd.arg("--dump-single-json")
            .arg("--no-warnings")
            .arg("--no-check-formats")
            .arg("--force-ipv4")
            .arg("--geo-bypass")
            .arg("--socket-timeout")
            .arg("10")
            .arg("--extractor-retries")
            .arg("2")
            .arg("--skip-download");

        if is_playlist_url {
            cmd.arg("--flat-playlist");
        } else {
            cmd.arg("--no-playlist");
        }

        if settings.cookies_from_browser != "none" && !settings.cookies_from_browser.is_empty() {
            cmd.arg("--cookies-from-browser")
                .arg(&settings.cookies_from_browser);
        }
        cmd.arg("--").arg(parsed.as_str());
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);

        let mut out = cmd
            .output()
            .await
            .map_err(|e| format!("Failed to run yt-dlp: {e}"))?;

        // Retry once with browser impersonation for Cloudflare/bot-gated sites.
        if !out.status.success() {
            let mut retry = Command::new(&yt_dlp);
            retry
                .arg("--dump-single-json")
                .arg("--no-warnings")
                .arg("--no-check-formats")
                .arg("--geo-bypass")
                .arg("--impersonate")
                .arg("chrome")
                .arg("--socket-timeout")
                .arg("15")
                .arg("--skip-download")
                .arg(if is_playlist_url { "--flat-playlist" } else { "--no-playlist" });
            if settings.cookies_from_browser != "none" && !settings.cookies_from_browser.is_empty() {
                retry
                    .arg("--cookies-from-browser")
                    .arg(&settings.cookies_from_browser);
            }
            retry.arg("--").arg(parsed.as_str());
            #[cfg(windows)]
            retry.creation_flags(0x0800_0000);
            if let Ok(r_out) = retry.output().await {
                if r_out.status.success() {
                    out = r_out;
                }
            }
        }

        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() {
                "yt-dlp could not inspect this URL.".to_string()
            } else {
                err.lines().last().unwrap_or(&err).to_string()
            });
        }

        let json: Value = serde_json::from_slice(&out.stdout)
            .map_err(|e| format!("Could not parse media metadata: {e}"))?;
        Ok(parse_media_info(parsed.as_str(), &json))
    }

    pub async fn enqueue(&self, app: AppHandle, req: DownloadRequest) -> Result<DownloadTask, String> {
        validate_http_url(&req.url)?;
        let settings = self.settings.lock().await.clone();
        let output_dir = req
            .output_dir
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| settings.download_dir.clone());
        std::fs::create_dir_all(&output_dir)
            .map_err(|e| format!("Cannot create download directory: {e}"))?;

        let format_label = if req.kind == MediaKind::Audio {
            format!("Audio · {}", req.container.to_uppercase())
        } else if req.format_id == "best" {
            format!("Best · {}", req.container.to_uppercase())
        } else if let Some(h) = req.format_id.strip_prefix("height:") {
            format!("{h}p · {}", req.container.to_uppercase())
        } else {
            format!("{} · {}", req.format_id, req.container.to_uppercase())
        };

        let task = DownloadTask {
            id: Uuid::new_v4().to_string(),
            url: req.url.clone(),
            title: if req.title.trim().is_empty() {
                req.url.clone()
            } else {
                req.title.clone()
            },
            uploader: req.uploader.clone(),
            platform: req.platform.clone(),
            thumbnail: req.thumbnail.clone(),
            duration: req.duration,
            kind: req.kind.clone(),
            format_label,
            container: req.container.clone(),
            output_dir,
            output_path: None,
            status: DownloadStatus::Queued,
            progress: 0.0,
            speed: None,
            eta: None,
            downloaded_bytes: None,
            total_bytes: None,
            error: None,
            created_at: Utc::now().to_rfc3339(),
            completed_at: None,
            request: req,
        };

        {
            let mut tasks = self.tasks.lock().await;
            tasks.insert(task.id.clone(), task.clone());
        }
        let _ = app.emit("download-updated", &task);

        let manager = self.clone();
        let task_id = task.id.clone();
        tokio::spawn(async move {
            manager.run_task(app, task_id).await;
        });

        Ok(task)
    }

    async fn run_task(&self, app: AppHandle, task_id: String) {
        let sem = self.semaphore.lock().await.clone();
        let Ok(_permit) = sem.acquire_owned().await else {
            return;
        };

        let task = {
            let mut tasks = self.tasks.lock().await;
            let Some(t) = tasks.get_mut(&task_id) else {
                return;
            };
            if t.status == DownloadStatus::Cancelled {
                return;
            }
            t.status = DownloadStatus::Downloading;
            t.error = None;
            t.clone()
        };
        let _ = app.emit("download-updated", &task);

        let Some(yt_dlp) = find_binary("yt-dlp") else {
            self.fail_task(&app, &task_id, "yt-dlp binary not found. Install yt-dlp and retry.")
                .await;
            return;
        };
        let settings = self.settings.lock().await.clone();
        let ffmpeg_path = find_binary("ffmpeg");
        let aria2c_path = find_binary("aria2c");

        let mut cmd = Command::new(yt_dlp);
        let output_template = PathBuf::from(&task.output_dir)
            .join("%(title).140s [%(id)s].%(ext)s")
            .to_string_lossy()
            .to_string();

        cmd.arg("--newline")
            .arg("--progress")
            .arg("--no-warnings")
            .arg("--no-playlist")
            .arg("--geo-bypass")
            .arg("--force-ipv4")
            .arg("--throttled-rate")
            .arg("256K")
            .arg("--socket-timeout")
            .arg("15")
            .arg("--windows-filenames")
            .arg("--concurrent-fragments")
            .arg(settings.concurrent_fragments.clamp(1, 16).to_string())
            .arg("--buffer-size")
            .arg("16M")
            .arg("--http-chunk-size")
            .arg("10M")
            .arg("--retries")
            .arg("10")
            .arg("--fragment-retries")
            .arg("10")
            .arg("--file-access-retries")
            .arg("5")
            .arg("--progress-template")
            .arg("download:MOMO|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s")
            .arg("--print")
            .arg("after_move:MOMO_FILE|%(filepath)s")
            .arg("-o")
            .arg(output_template);

        if let Some(ff) = ffmpeg_path {
            if let Some(parent) = ff.parent() {
                cmd.arg("--ffmpeg-location").arg(parent);
            }
        }

        if settings.use_aria2c_if_available {
            if let Some(aria) = aria2c_path {
                cmd.arg("--downloader")
                    .arg(aria)
                    .arg("--downloader-args")
                    .arg("aria2c:-x 8 -s 8 -k 1M --summary-interval=1");
            }
        }

        if settings.cookies_from_browser != "none" && !settings.cookies_from_browser.is_empty() {
            cmd.arg("--cookies-from-browser")
                .arg(&settings.cookies_from_browser);
        }

        match task.request.kind {
            MediaKind::Audio => {
                cmd.arg("-f")
                    .arg(if task.request.format_id.starts_with("id:") {
                        task.request.format_id.trim_start_matches("id:").to_string()
                    } else {
                        "bestaudio/best".to_string()
                    })
                    .arg("-x")
                    .arg("--audio-format")
                    .arg(&task.request.container)
                    .arg("--audio-quality")
                    .arg("0");
            }
            MediaKind::Video => {
                let selector = build_video_selector(&task.request.format_id);
                cmd.arg("-f")
                    .arg(selector)
                    .arg("--merge-output-format")
                    .arg(&task.request.container);
            }
        }

        if task.request.embed_metadata {
            cmd.arg("--embed-metadata");
        }
        if task.request.embed_thumbnail && matches!(task.request.container.as_str(), "mp4" | "mkv" | "mp3" | "m4a" | "flac" | "opus") {
            cmd.arg("--embed-thumbnail");
        }
        if task.request.embed_subtitles && task.request.kind == MediaKind::Video {
            let lang = task.request.subtitle_lang.as_deref().unwrap_or("en");
            cmd.arg("--write-auto-subs")
                .arg("--write-subs")
                .arg("--sub-langs")
                .arg(lang)
                .arg("--embed-subs");
        }

        cmd.arg("--")
            .arg(&task.request.url)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.fail_task(&app, &task_id, &format!("Could not spawn yt-dlp: {e}"))
                    .await;
                return;
            }
        };

        if let Some(pid) = child.id() {
            self.active_pids.lock().await.insert(task_id.clone(), pid);
        }

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let mut final_file: Option<String> = None;
        let last_err = Arc::new(Mutex::new(String::new()));

        let err_buf = last_err.clone();
        let stderr_handle = tokio::spawn(async move {
            if let Some(err) = stderr {
                let mut lines = BufReader::new(err).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        *err_buf.lock().await = trimmed.to_string();
                    }
                }
            }
        });

        if let Some(out) = stdout {
            let mut lines = BufReader::new(out).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if let Some(path) = line.strip_prefix("MOMO_FILE|") {
                    final_file = Some(path.trim().to_string());
                    continue;
                }
                if let Some(update) = parse_progress_line(&line) {
                    let mut tasks = self.tasks.lock().await;
                    if let Some(t) = tasks.get_mut(&task_id) {
                        if t.status == DownloadStatus::Cancelled {
                            break;
                        }
                        t.progress = update.progress;
                        t.speed = update.speed;
                        t.eta = update.eta;
                        t.downloaded_bytes = update.downloaded_bytes;
                        t.total_bytes = update.total_bytes;
                        if update.progress >= 99.5 {
                            t.status = DownloadStatus::Merging;
                        }
                        let _ = app.emit("download-updated", t.clone());
                    }
                } else if line.contains("[Merger]") || line.contains("[ExtractAudio]") || line.contains("[EmbedThumbnail]") {
                    let mut tasks = self.tasks.lock().await;
                    if let Some(t) = tasks.get_mut(&task_id) {
                        if t.status != DownloadStatus::Cancelled {
                            t.status = DownloadStatus::Merging;
                            let _ = app.emit("download-updated", t.clone());
                        }
                    }
                }
            }
        }

        let status = child.wait().await;
        let _ = stderr_handle.await;
        self.active_pids.lock().await.remove(&task_id);

        let was_cancelled = {
            let tasks = self.tasks.lock().await;
            tasks
                .get(&task_id)
                .map(|t| t.status == DownloadStatus::Cancelled)
                .unwrap_or(true)
        };
        if was_cancelled {
            return;
        }

        match status {
            Ok(code) if code.success() => {
                let completed = {
                    let mut tasks = self.tasks.lock().await;
                    let Some(t) = tasks.get_mut(&task_id) else {
                        return;
                    };
                    t.status = DownloadStatus::Completed;
                    t.progress = 100.0;
                    t.speed = None;
                    t.eta = None;
                    t.output_path = final_file;
                    t.completed_at = Some(Utc::now().to_rfc3339());
                    t.clone()
                };
                let _ = app.emit("download-updated", &completed);
                self.push_history(completed).await;
            }
            _ => {
                let err = last_err.lock().await.clone();
                self.fail_task(
                    &app,
                    &task_id,
                    if err.is_empty() {
                        "Download failed. Check the URL or try updating yt-dlp."
                    } else {
                        &err
                    },
                )
                .await;
            }
        }
    }

    async fn fail_task(&self, app: &AppHandle, task_id: &str, message: &str) {
        let updated = {
            let mut tasks = self.tasks.lock().await;
            let Some(t) = tasks.get_mut(task_id) else {
                return;
            };
            t.status = DownloadStatus::Failed;
            t.speed = None;
            t.eta = None;
            t.error = Some(message.to_string());
            t.clone()
        };
        let _ = app.emit("download-updated", &updated);
    }

    async fn push_history(&self, task: DownloadTask) {
        let mut hist = self.history.lock().await;
        hist.retain(|item| item.id != task.id);
        hist.insert(0, task);
        hist.truncate(250);
        let _ = self.storage.save_history(&hist);
    }

    pub async fn cancel(&self, app: &AppHandle, task_id: &str) -> Result<(), String> {
        let pid = self.active_pids.lock().await.remove(task_id);
        if let Some(pid) = pid {
            kill_pid_tree(pid).await;
        }
        let updated = {
            let mut tasks = self.tasks.lock().await;
            let t = tasks
                .get_mut(task_id)
                .ok_or_else(|| "Task not found.".to_string())?;
            t.status = DownloadStatus::Cancelled;
            t.speed = None;
            t.eta = None;
            t.clone()
        };
        let _ = app.emit("download-updated", &updated);
        Ok(())
    }

    pub async fn retry(&self, app: AppHandle, task_id: &str) -> Result<DownloadTask, String> {
        let req = {
            let tasks = self.tasks.lock().await;
            tasks
                .get(task_id)
                .map(|t| t.request.clone())
                .ok_or_else(|| "Task not found.".to_string())?
        };
        self.tasks.lock().await.remove(task_id);
        let _ = app.emit("download-removed", task_id);
        self.enqueue(app, req).await
    }

    pub async fn list_queue(&self) -> Vec<DownloadTask> {
        let tasks = self.tasks.lock().await;
        let mut list: Vec<DownloadTask> = tasks.values().cloned().collect();
        list.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        list
    }
}

async fn kill_pid_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(0x0800_0000)
            .output()
            .await;
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .output()
            .await;
    }
}

pub fn build_video_selector(format_id: &str) -> String {
    if format_id == "best" {
        "bestvideo*+bestaudio/best".to_string()
    } else if let Some(height) = format_id.strip_prefix("height:") {
        format!("bestvideo*[height<={height}]+bestaudio/best[height<={height}]/bestvideo*+bestaudio/best")
    } else if let Some(id) = format_id.strip_prefix("id:") {
        format!("{id}+bestaudio/{id}/best")
    } else {
        "bestvideo*+bestaudio/best".to_string()
    }
}

pub fn parse_progress_line(line: &str) -> Option<ProgressUpdate> {
    let rest = line.trim().strip_prefix("MOMO|")?;
    let parts: Vec<&str> = rest.split('|').collect();
    if parts.len() < 6 {
        return None;
    }
    let pct = parts[0]
        .trim()
        .trim_end_matches('%')
        .parse::<f64>()
        .ok()
        .map(|p| p.clamp(0.0, 100.0))?;
    let speed = clean_metric(parts[1]);
    let eta = clean_metric(parts[2]);
    let downloaded_bytes = parts[3].trim().parse::<u64>().ok();
    let total_bytes = parts[4]
        .trim()
        .parse::<u64>()
        .ok()
        .or_else(|| parts[5].trim().parse::<u64>().ok());

    Some(ProgressUpdate {
        progress: pct,
        speed,
        eta,
        downloaded_bytes,
        total_bytes,
    })
}

fn clean_metric(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed == "NA" || trimmed == "Unknown" || trimmed == "None" {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub fn parse_media_info(original_url: &str, json: &Value) -> MediaInfo {
    let is_playlist = json.get("_type").and_then(Value::as_str) == Some("playlist");
    let platform = json
        .get("extractor_key")
        .or_else(|| json.get("extractor"))
        .and_then(Value::as_str)
        .unwrap_or("Web")
        .to_string();

    let entries = json
        .get("entries")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .take(100)
                .enumerate()
                .filter_map(|(idx, item)| {
                    let id = item
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("{idx}"));
                    let title = item.get("title").and_then(Value::as_str)?.to_string();
                    let url = item
                        .get("url")
                        .or_else(|| item.get("webpage_url"))
                        .and_then(Value::as_str)
                        .map(str::to_string)?;
                    let duration = item.get("duration").and_then(Value::as_f64);
                    Some(PlaylistEntry {
                        id,
                        title,
                        url,
                        duration,
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let mut heights: Vec<(u32, Option<u64>, Option<f64>, Option<String>)> = Vec::new();
    let mut audio_formats: Vec<FormatOption> = Vec::new();

    if let Some(formats) = json.get("formats").and_then(Value::as_array) {
        for f in formats {
            let raw_vcodec = f.get("vcodec").and_then(Value::as_str);
            let raw_acodec = f.get("acodec").and_then(Value::as_str);
            let filesize = f
                .get("filesize")
                .or_else(|| f.get("filesize_approx"))
                .and_then(Value::as_u64);
            let ext = f
                .get("ext")
                .and_then(Value::as_str)
                .unwrap_or("mp4")
                .to_lowercase();
            let height = f.get("height").and_then(Value::as_u64).map(|v| v as u32);
            let is_video_ext = matches!(ext.as_str(), "mp4" | "webm" | "mkv" | "mov" | "flv" | "ts" | "m3u8");
            // Many non-YouTube / generic / adult sites omit vcodec or leave it null.
            let is_video = matches!(raw_vcodec, Some(v) if v != "none")
                || height.map(|h| h >= 144).unwrap_or(false)
                || (matches!(raw_vcodec, None | Some("unknown"))
                    && matches!(raw_acodec, None | Some("none"))
                    && is_video_ext);
            let is_audio_only = !is_video && matches!(raw_acodec, Some(a) if a != "none");

            if is_video {
                if let Some(h) = height.filter(|&h| h >= 144) {
                    let fps = f.get("fps").and_then(Value::as_f64);
                    let vcodec_opt = raw_vcodec.filter(|&v| v != "none").map(str::to_string);
                    if let Some(existing) = heights.iter_mut().find(|entry| entry.0 == h) {
                        if filesize.unwrap_or(0) > existing.1.unwrap_or(0) {
                            *existing = (h, filesize, fps, vcodec_opt);
                        }
                    } else {
                        heights.push((h, filesize, fps, vcodec_opt));
                    }
                }
            } else if is_audio_only {
                let abr = f.get("abr").and_then(Value::as_f64);
                let id = f
                    .get("format_id")
                    .and_then(Value::as_str)
                    .unwrap_or("bestaudio")
                    .to_string();
                let label = match abr {
                    Some(rate) => format!("{:.0} kbps {}", rate, ext.to_uppercase()),
                    None => format!("Audio {}", ext.to_uppercase()),
                };
                audio_formats.push(FormatOption {
                    format_id: format!("id:{id}"),
                    label,
                    ext,
                    kind: MediaKind::Audio,
                    height: None,
                    fps: None,
                    abr,
                    filesize,
                    vcodec: None,
                    acodec: raw_acodec.map(str::to_string),
                    note: f.get("format_note").and_then(Value::as_str).map(str::to_string),
                });
            }
        }
    }

    heights.sort_by(|a, b| b.0.cmp(&a.0));
    let mut video_formats: Vec<FormatOption> = vec![FormatOption {
        format_id: "best".to_string(),
        label: "Best available".to_string(),
        ext: "mp4".to_string(),
        kind: MediaKind::Video,
        height: heights.first().map(|h| h.0),
        fps: heights.first().and_then(|h| h.2),
        abr: None,
        filesize: heights.first().and_then(|h| h.1),
        vcodec: heights.first().and_then(|h| h.3.clone()),
        acodec: None,
        note: Some("Highest quality + best audio".to_string()),
    }];

    for (h, size, fps, vcodec) in heights {
        let label = match h {
            2160.. => format!("{h}p 4K"),
            1440..=2159 => format!("{h}p QHD"),
            1080..=1439 => format!("{h}p HD"),
            _ => format!("{h}p"),
        };
        video_formats.push(FormatOption {
            format_id: format!("height:{h}"),
            label,
            ext: "mp4".to_string(),
            kind: MediaKind::Video,
            height: Some(h),
            fps,
            abr: None,
            filesize: size,
            vcodec,
            acodec: None,
            note: None,
        });
    }

    audio_formats.sort_by(|a, b| {
        b.abr
            .unwrap_or(0.0)
            .partial_cmp(&a.abr.unwrap_or(0.0))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    audio_formats.truncate(6);
    if audio_formats.is_empty() {
        audio_formats.push(FormatOption {
            format_id: "bestaudio".to_string(),
            label: "Best audio".to_string(),
            ext: "mp3".to_string(),
            kind: MediaKind::Audio,
            height: None,
            fps: None,
            abr: None,
            filesize: None,
            vcodec: None,
            acodec: None,
            note: Some("Extracted via FFmpeg".to_string()),
        });
    }

    let subtitles = json
        .get("subtitles")
        .and_then(Value::as_object)
        .map(|map| map.keys().take(12).cloned().collect())
        .unwrap_or_default();

    MediaInfo {
        url: json
            .get("webpage_url")
            .and_then(Value::as_str)
            .unwrap_or(original_url)
            .to_string(),
        id: json
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("media")
            .to_string(),
        title: json
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("Untitled media")
            .to_string(),
        uploader: json
            .get("uploader")
            .or_else(|| json.get("channel"))
            .and_then(Value::as_str)
            .map(str::to_string),
        platform,
        duration: json.get("duration").and_then(Value::as_f64),
        thumbnail: json
            .get("thumbnail")
            .and_then(Value::as_str)
            .map(str::to_string),
        view_count: json.get("view_count").and_then(Value::as_u64),
        is_playlist,
        entries,
        video_formats,
        audio_formats,
        subtitles,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_structured_progress_line() {
        let line = "MOMO| 47.3%| 18.42MiB/s|00:08|12582912|26600000|NA";
        let update = parse_progress_line(line).expect("should parse");
        assert!((update.progress - 47.3).abs() < 0.01);
        assert_eq!(update.speed.as_deref(), Some("18.42MiB/s"));
        assert_eq!(update.eta.as_deref(), Some("00:08"));
        assert_eq!(update.downloaded_bytes, Some(12_582_912));
        assert_eq!(update.total_bytes, Some(26_600_000));
    }

    #[test]
    fn falls_back_to_estimated_total_bytes() {
        let line = "MOMO| 12.0%| NA|NA|1024|NA|8192";
        let update = parse_progress_line(line).expect("should parse");
        assert_eq!(update.speed, None);
        assert_eq!(update.eta, None);
        assert_eq!(update.total_bytes, Some(8192));
    }

    #[test]
    fn builds_video_selectors() {
        assert_eq!(build_video_selector("best"), "bestvideo*+bestaudio/best");
        assert_eq!(
            build_video_selector("height:1080"),
            "bestvideo*[height<=1080]+bestaudio/best[height<=1080]/bestvideo*+bestaudio/best"
        );
        assert_eq!(build_video_selector("id:137"), "137+bestaudio/137/best");
    }

    #[test]
    fn handles_generic_sites_without_vcodec_field() {
        let sample = serde_json::json!({
            "id": "clip9",
            "title": "Generic HLS Clip",
            "extractor_key": "Generic",
            "formats": [
                {"format_id": "hls-1080", "ext": "mp4", "height": 1080},
                {"format_id": "hls-720", "ext": "mp4", "height": 720, "vcodec": null}
            ]
        });
        let info = parse_media_info("https://example.com/watch/clip9", &sample);
        assert_eq!(info.video_formats.len(), 3);
        assert_eq!(info.video_formats[1].label, "1080p HD");
        assert_eq!(info.video_formats[2].label, "720p");
    }

    #[test]
    fn normalizes_media_info_formats() {
        let sample = serde_json::json!({
            "id": "vid1",
            "title": "Sample Track",
            "uploader": "2platemomo",
            "extractor_key": "Youtube",
            "duration": 185,
            "formats": [
                {"format_id": "137", "ext": "mp4", "height": 1080, "fps": 60, "vcodec": "avc1", "acodec": "none", "filesize": 50000000},
                {"format_id": "313", "ext": "webm", "height": 2160, "fps": 60, "vcodec": "vp9", "acodec": "none", "filesize": 190000000},
                {"format_id": "251", "ext": "webm", "vcodec": "none", "acodec": "opus", "abr": 160.0, "filesize": 3200000}
            ]
        });
        let info = parse_media_info("https://youtu.be/vid1", &sample);
        assert_eq!(info.video_formats[0].format_id, "best");
        assert_eq!(info.video_formats[1].label, "2160p 4K");
        assert_eq!(info.video_formats[2].label, "1080p HD");
        assert_eq!(info.audio_formats[0].format_id, "id:251");
    }
}

use crate::engine::{find_binary, validate_http_url};
use crate::models::{
    AppSettings, DownloadRequest, DownloadStatus, DownloadTask, FormatOption, MediaInfo, MediaKind,
    PlaylistEntry,
};
use crate::storage::Storage;
use chrono::Utc;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Mutex, Semaphore};
use uuid::Uuid;

const INFO_CACHE_TTL: Duration = Duration::from_secs(300);
const INFO_CACHE_MAX: usize = 50;

const ALLOWED_VIDEO_CONTAINERS: &[&str] = &["mp4", "mkv", "webm"];
const ALLOWED_AUDIO_CONTAINERS: &[&str] = &["mp3", "m4a", "flac", "opus", "wav"];
const ALLOWED_BROWSERS: &[&str] = &[
    "chrome", "firefox", "edge", "brave", "safari", "chromium", "opera", "vivaldi",
];

struct TempInfoGuard(PathBuf);

impl Drop for TempInfoGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

pub fn sanitize_container(kind: &MediaKind, raw: &str) -> String {
    let normalized = raw.trim().to_ascii_lowercase();
    match kind {
        MediaKind::Audio => {
            if ALLOWED_AUDIO_CONTAINERS.contains(&normalized.as_str()) {
                normalized
            } else {
                "mp3".to_string()
            }
        }
        MediaKind::Video => {
            if ALLOWED_VIDEO_CONTAINERS.contains(&normalized.as_str()) {
                normalized
            } else {
                "mp4".to_string()
            }
        }
    }
}

pub fn sanitize_format_id(kind: &MediaKind, raw: &str) -> String {
    let trimmed = raw.trim();
    let valid = trimmed == "best"
        || trimmed == "bestaudio"
        || trimmed
            .strip_prefix("height:")
            .map(|h| (3..=4).contains(&h.len()) && h.bytes().all(|b| b.is_ascii_digit()))
            .unwrap_or(false)
        || trimmed
            .strip_prefix("id:")
            .map(|id| {
                !id.is_empty()
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            })
            .unwrap_or(false);
    if valid {
        trimmed.to_string()
    } else if *kind == MediaKind::Audio {
        "bestaudio".to_string()
    } else {
        "best".to_string()
    }
}

pub fn sanitize_subtitle_lang(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or("en").trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return "en".to_string();
    }
    let valid = trimmed.split(',').all(|part| {
        let mut segs = part.splitn(2, '-');
        let lang = segs.next().unwrap_or("");
        let lang_ok = (2..=3).contains(&lang.len()) && lang.bytes().all(|b| b.is_ascii_alphabetic());
        let region_ok = match segs.next() {
            None => true,
            Some(r) => (2..=8).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_alphanumeric()),
        };
        lang_ok && region_ok
    });
    if valid {
        trimmed.to_string()
    } else {
        "en".to_string()
    }
}

fn sanitize_browser_cookies(raw: &str) -> Option<&str> {
    let lowered = raw.trim();
    ALLOWED_BROWSERS
        .iter()
        .copied()
        .find(|b| b.eq_ignore_ascii_case(lowered))
}

pub fn is_youtube_host(url: &url::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let h = host.to_ascii_lowercase();
    h == "youtu.be" || h == "youtube.com" || h.ends_with(".youtube.com")
}

pub fn youtube_fast_usable(json: &Value) -> bool {
    if json.get("is_live").and_then(Value::as_bool).unwrap_or(false) {
        return false;
    }
    let Some(formats) = json.get("formats").and_then(Value::as_array) else {
        return false;
    };
    let mut has_hd_video = false;
    let mut has_audio = false;
    for f in formats {
        if f.get("has_drm").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let Some(url) = f.get("url").and_then(Value::as_str) else {
            continue;
        };
        if !url.starts_with("https://") {
            continue;
        }
        let vcodec = f.get("vcodec").and_then(Value::as_str).unwrap_or("none");
        let acodec = f.get("acodec").and_then(Value::as_str).unwrap_or("none");
        let height = f.get("height").and_then(Value::as_u64).unwrap_or(0);
        if vcodec != "none" && height >= 720 {
            has_hd_video = true;
        }
        if acodec != "none" {
            has_audio = true;
        }
    }
    has_hd_video && has_audio
}

pub fn friendly_inspect_error(stderr: &str) -> String {
    let trimmed = stderr.trim();
    if trimmed.is_empty() {
        return "yt-dlp could not inspect this URL.".to_string();
    }
    if trimmed.contains("403 Forbidden") || trimmed.contains("HTTP Error 403") {
        return "The site denied access (403). Check whether the link opens in your browser.".to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("logged-in")
        || lower.contains("login required")
        || lower.contains("--cookies-from-browser")
    {
        return "The site requires access or login. Only public videos can be inspected.".to_string();
    }
    if trimmed.contains("Failed to parse JSON") && trimmed.contains('<') {
        return "The site returned a web page instead of video details. Check the link or try again later.".to_string();
    }
    trimmed.lines().last().unwrap_or(trimmed).chars().take(240).collect()
}

pub fn resolve_output_dir(requested: Option<&str>, fallback: &str) -> String {
    let raw = requested
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let f = fallback.trim();
            (!f.is_empty()).then_some(f)
        });
    let default_dir = || {
        dirs::download_dir()
            .or_else(dirs::home_dir)
            .map(|p| p.join("MOMO"))
            .unwrap_or_else(|| PathBuf::from("Downloads").join("MOMO"))
    };
    let Some(candidate) = raw else {
        return default_dir().to_string_lossy().to_string();
    };
    let path = PathBuf::from(candidate);
    if path.is_absolute() {
        return path.to_string_lossy().to_string();
    }
    let normalized = candidate.replace('\\', "/");
    if normalized.eq_ignore_ascii_case("Downloads/MOMO") {
        return default_dir().to_string_lossy().to_string();
    }
    if let Some(home) = dirs::home_dir() {
        return home.join(path).to_string_lossy().to_string();
    }
    default_dir().to_string_lossy().to_string()
}

fn is_temp_media_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".part") || lower.ends_with(".ytdl") || lower.ends_with(".temp") {
        return true;
    }
    for ext in [
        ".temp.mp4",
        ".temp.mkv",
        ".temp.webm",
        ".temp.mov",
        ".temp.flv",
        ".temp.ts",
        ".temp.mp3",
        ".temp.m4a",
        ".temp.flac",
        ".temp.opus",
        ".temp.wav",
    ] {
        if lower.ends_with(ext) {
            return true;
        }
    }
    false
}

pub fn find_saved_media_file(
    output_dir: &str,
    reported: Option<&str>,
    expected_media_id: Option<&str>,
    since: SystemTime,
) -> Option<(String, u64)> {
    if let Some(raw) = reported.map(str::trim).filter(|s| !s.is_empty() && *s != "NA") {
        let p = Path::new(raw);
        if let Ok(meta) = std::fs::metadata(p) {
            if meta.is_file() && meta.len() > 0 {
                return Some((raw.to_string(), meta.len()));
            }
        }
    }

    // Fallback scan only matches files tagged with this task's media ID so concurrent jobs never collide.
    let marker = expected_media_id
        .map(str::trim)
        .filter(|id| !id.is_empty() && *id != "NA")
        .map(|id| format!("[{id}]."))?;

    let cutoff = since.checked_sub(Duration::from_secs(2)).unwrap_or(SystemTime::UNIX_EPOCH);
    let mut best: Option<(SystemTime, u64, String)> = None;
    let entries = std::fs::read_dir(output_dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if is_temp_media_file(name) || !name.contains(&marker) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let len = meta.len();
        if len == 0 {
            continue;
        }
        let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        if modified < cutoff {
            continue;
        }
        let replace = match &best {
            None => true,
            Some((best_mod, best_len, _)) => modified > *best_mod || (modified == *best_mod && len > *best_len),
        };
        if replace {
            best = Some((modified, len, path.to_string_lossy().to_string()));
        }
    }
    best.map(|(_, len, path)| (path, len))
}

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
    pub info_cache: Arc<Mutex<HashMap<String, (Instant, String)>>>,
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
            info_cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn update_settings(&self, next: AppSettings) -> Result<AppSettings, String> {
        let mut sanitized = next;
        sanitized.concurrent_fragments = sanitized.concurrent_fragments.clamp(1, 16);
        sanitized.max_concurrent_downloads = sanitized.max_concurrent_downloads.clamp(1, 6);
        sanitized.subtitle_lang = sanitize_subtitle_lang(Some(&sanitized.subtitle_lang));
        self.storage
            .save_settings(&sanitized)
            .map_err(|e| format!("Failed to save settings: {e}"))?;
        let mut cur = self.settings.lock().await;
        let old_max = cur.max_concurrent_downloads;
        *cur = sanitized.clone();
        drop(cur);
        self.info_cache.lock().await.clear();
        if old_max != sanitized.max_concurrent_downloads {
            let mut sem = self.semaphore.lock().await;
            *sem = Arc::new(Semaphore::new(sanitized.max_concurrent_downloads as usize));
        }
        Ok(sanitized)
    }

    async fn remember_info(&self, url: &str, raw_json: &str, parsed: &Value) {
        let has_formats = parsed
            .get("formats")
            .and_then(Value::as_array)
            .map(|f| !f.is_empty())
            .unwrap_or(false);
        let is_live = parsed.get("is_live").and_then(Value::as_bool).unwrap_or(false);
        let is_video = parsed.get("_type").and_then(Value::as_str).unwrap_or("video") == "video";
        if !has_formats || is_live || !is_video {
            return;
        }
        let mut cache = self.info_cache.lock().await;
        let now = Instant::now();
        cache.retain(|_, (at, _)| now.duration_since(*at) <= INFO_CACHE_TTL);
        while cache.len() >= INFO_CACHE_MAX {
            if let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, (at, _))| *at)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest);
            } else {
                break;
            }
        }
        cache.insert(url.to_string(), (now, raw_json.to_string()));
        if let Some(canonical) = parsed.get("webpage_url").and_then(Value::as_str) {
            if canonical != url && validate_http_url(canonical).is_ok() {
                cache.insert(canonical.to_string(), (now, raw_json.to_string()));
            }
        }
    }

    async fn take_cached_info_file(&self, url: &str) -> Option<TempInfoGuard> {
        let raw = {
            let mut cache = self.info_cache.lock().await;
            match cache.get(url) {
                Some((at, _)) if at.elapsed() > INFO_CACHE_TTL => {
                    cache.remove(url);
                    return None;
                }
                Some((_, json)) => json.clone(),
                None => return None,
            }
        };
        let path = std::env::temp_dir().join(format!("momo-info-{}.info.json", Uuid::new_v4()));
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
                .ok()?;
            if file.write_all(raw.as_bytes()).is_err() {
                let _ = std::fs::remove_file(&path);
                return None;
            }
        }
        #[cfg(not(unix))]
        {
            if std::fs::write(&path, raw.as_bytes()).is_err() {
                return None;
            }
        }
        Some(TempInfoGuard(path))
    }

    async fn run_inspect_cmd(
        yt_dlp: &std::path::Path,
        url: &str,
        is_playlist_url: bool,
        browser_cookies: Option<&str>,
        extra_args: &[&str],
        timeout_secs: u64,
    ) -> Result<std::process::Output, String> {
        let mut cmd = Command::new(yt_dlp);
        cmd.arg("--dump-single-json")
            .arg("--no-warnings")
            .arg("--no-check-formats")
            .arg("--geo-bypass")
            .arg("--socket-timeout")
            .arg("12")
            .arg("--extractor-retries")
            .arg("2")
            .arg("--skip-download")
            .arg(if is_playlist_url {
                "--flat-playlist"
            } else {
                "--no-playlist"
            });
        for arg in extra_args {
            cmd.arg(arg);
        }
        if let Some(browser) = browser_cookies {
            cmd.arg("--cookies-from-browser").arg(browser);
        }
        cmd.arg("--")
            .arg(url)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);

        tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
            .await
            .map_err(|_| "Metadata inspection timed out.".to_string())?
            .map_err(|e| format!("Failed to run yt-dlp: {e}"))
    }

    pub async fn inspect_url(&self, raw_url: &str) -> Result<MediaInfo, String> {
        let parsed = validate_http_url(raw_url)?;
        let Some(yt_dlp) = find_binary("yt-dlp") else {
            return Err("yt-dlp is not installed yet. Install yt-dlp (or run winget install yt-dlp.yt-dlp) and try again.".to_string());
        };
        let settings = self.settings.lock().await.clone();
        let browser_cookies = sanitize_browser_cookies(&settings.cookies_from_browser);
        let is_playlist_url = parsed.query_pairs().any(|(k, _)| k == "list")
            || parsed.path().contains("/playlist")
            || parsed.path().contains("/channel/")
            || parsed.path().contains("/@");

        // Fast YouTube single-video path matching Android Test 2 (falls back when HD+audio missing).
        if !is_playlist_url && is_youtube_host(&parsed) {
            if let Ok(fast_out) = Self::run_inspect_cmd(
                &yt_dlp,
                parsed.as_str(),
                false,
                browser_cookies,
                &["--extractor-args", "youtube:player_skip=initial_data,js"],
                20,
            )
            .await
            {
                if fast_out.status.success() {
                    if let Ok(raw_str) = std::str::from_utf8(&fast_out.stdout) {
                        if let Ok(json) = serde_json::from_str::<Value>(raw_str) {
                            if youtube_fast_usable(&json) {
                                self.remember_info(parsed.as_str(), raw_str, &json).await;
                                return Ok(parse_media_info(parsed.as_str(), &json));
                            }
                        }
                    }
                }
            }
        }

        let mut out =
            Self::run_inspect_cmd(&yt_dlp, parsed.as_str(), is_playlist_url, browser_cookies, &[], 30)
                .await?;

        // Retry once with browser impersonation for Cloudflare/bot-gated sites.
        if !out.status.success() {
            if let Ok(r_out) = Self::run_inspect_cmd(
                &yt_dlp,
                parsed.as_str(),
                is_playlist_url,
                browser_cookies,
                &["--impersonate", "chrome"],
                35,
            )
            .await
            {
                if r_out.status.success() {
                    out = r_out;
                }
            }
        }

        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(friendly_inspect_error(&err));
        }

        let raw_str = String::from_utf8_lossy(&out.stdout);
        let json: Value = serde_json::from_str(&raw_str)
            .map_err(|e| format!("Could not parse media metadata: {e}"))?;
        if !is_playlist_url {
            self.remember_info(parsed.as_str(), &raw_str, &json).await;
        }
        Ok(parse_media_info(parsed.as_str(), &json))
    }

    pub async fn enqueue(&self, app: AppHandle, mut req: DownloadRequest) -> Result<DownloadTask, String> {
        let safe_url = validate_http_url(&req.url)?;
        req.url = safe_url.as_str().to_string();
        req.container = sanitize_container(&req.kind, &req.container);
        req.format_id = sanitize_format_id(&req.kind, &req.format_id);
        req.subtitle_lang = Some(sanitize_subtitle_lang(req.subtitle_lang.as_deref()));

        let settings = self.settings.lock().await.clone();
        let output_dir = resolve_output_dir(req.output_dir.as_deref(), &settings.download_dir);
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

        let info_guard = self.take_cached_info_file(&task.request.url).await;
        let used_cache = info_guard.is_some();

        let mut attempt_started = SystemTime::now();
        let (mut ok, mut final_file, mut media_id, mut err_msg) = self
            .exec_download_attempt(
                &app,
                &task_id,
                &task,
                &yt_dlp,
                &settings,
                ffmpeg_path.as_ref(),
                aria2c_path.as_ref(),
                info_guard.as_ref().map(|g| g.0.as_path()),
            )
            .await;
        drop(info_guard);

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

        let mut verified_file = if ok {
            find_saved_media_file(
                &task.output_dir,
                final_file.as_deref(),
                media_id.as_deref(),
                attempt_started,
            )
        } else {
            None
        };

        // Expired CDN URL or silent no-output run from cached metadata: clear entry and retry once directly.
        if (!ok || verified_file.is_none()) && used_cache {
            let can_retry = {
                let mut tasks = self.tasks.lock().await;
                if let Some(t) = tasks.get_mut(&task_id) {
                    if t.status == DownloadStatus::Cancelled {
                        false
                    } else {
                        t.status = DownloadStatus::Downloading;
                        t.progress = 0.0;
                        t.speed = None;
                        t.eta = None;
                        t.downloaded_bytes = None;
                        t.total_bytes = None;
                        t.error = None;
                        let _ = app.emit("download-updated", t.clone());
                        true
                    }
                } else {
                    false
                }
            };
            if !can_retry {
                return;
            }
            self.info_cache.lock().await.remove(&task.request.url);
            attempt_started = SystemTime::now();
            (ok, final_file, media_id, err_msg) = self
                .exec_download_attempt(
                    &app,
                    &task_id,
                    &task,
                    &yt_dlp,
                    &settings,
                    ffmpeg_path.as_ref(),
                    aria2c_path.as_ref(),
                    None,
                )
                .await;
            if ok {
                verified_file = find_saved_media_file(
                    &task.output_dir,
                    final_file.as_deref(),
                    media_id.as_deref(),
                    attempt_started,
                );
            }
        }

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

        if ok {
            if let Some((saved_path, saved_size)) = verified_file {
                let completed = {
                    let mut tasks = self.tasks.lock().await;
                    let Some(t) = tasks.get_mut(&task_id) else {
                        return;
                    };
                    t.status = DownloadStatus::Completed;
                    t.progress = 100.0;
                    t.speed = None;
                    t.eta = None;
                    t.output_path = Some(saved_path);
                    t.downloaded_bytes = Some(saved_size);
                    t.total_bytes = Some(saved_size);
                    t.completed_at = Some(Utc::now().to_rfc3339());
                    t.clone()
                };
                let _ = app.emit("download-updated", &completed);
                self.push_history(completed).await;
            } else {
                self.fail_task(
                    &app,
                    &task_id,
                    &format!(
                        "Download finished, but no file was saved in {}. Check yt-dlp/FFmpeg and retry.",
                        task.output_dir
                    ),
                )
                .await;
            }
        } else {
            self.fail_task(
                &app,
                &task_id,
                if err_msg.is_empty() {
                    "Download failed. Check the URL or try updating yt-dlp."
                } else {
                    &err_msg
                },
            )
            .await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn exec_download_attempt(
        &self,
        app: &AppHandle,
        task_id: &str,
        task: &DownloadTask,
        yt_dlp: &std::path::Path,
        settings: &AppSettings,
        ffmpeg_path: Option<&PathBuf>,
        aria2c_path: Option<&PathBuf>,
        info_json_path: Option<&std::path::Path>,
    ) -> (bool, Option<String>, Option<String>, String) {
        let mut cmd = Command::new(yt_dlp);
        let output_template = PathBuf::from(&task.output_dir)
            .join("%(title).140s [%(id)s].%(ext)s")
            .to_string_lossy()
            .to_string();

        if let Some(info_path) = info_json_path {
            cmd.arg("--load-info-json").arg(info_path);
        }

        cmd.arg("--newline")
            .arg("--progress")
            .arg("--no-warnings")
            .arg("--no-playlist")
            .arg("--geo-bypass")
            .arg("--continue")
            .arg("--socket-timeout")
            .arg("20")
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
            .arg("before_dl:MOMO_ID|%(id)s")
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

        if let Some(browser) = sanitize_browser_cookies(&settings.cookies_from_browser) {
            cmd.arg("--cookies-from-browser").arg(browser);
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
            let lang = sanitize_subtitle_lang(task.request.subtitle_lang.as_deref());
            cmd.arg("--write-auto-subs")
                .arg("--write-subs")
                .arg("--sub-langs")
                .arg(lang)
                .arg("--embed-subs");
        }

        if info_json_path.is_none() {
            cmd.arg("--").arg(&task.request.url);
        }
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);

        {
            let tasks = self.tasks.lock().await;
            if tasks
                .get(task_id)
                .map(|t| t.status == DownloadStatus::Cancelled)
                .unwrap_or(true)
            {
                return (false, None, None, String::new());
            }
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => return (false, None, None, format!("Could not spawn yt-dlp: {e}")),
        };

        if let Some(pid) = child.id() {
            self.active_pids.lock().await.insert(task_id.to_string(), pid);
            let cancelled_during_spawn = {
                let tasks = self.tasks.lock().await;
                tasks
                    .get(task_id)
                    .map(|t| t.status == DownloadStatus::Cancelled)
                    .unwrap_or(true)
            };
            if cancelled_during_spawn {
                self.active_pids.lock().await.remove(task_id);
                kill_pid_tree(pid).await;
                let _ = child.wait().await;
                return (false, None, None, String::new());
            }
        }

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let mut final_file: Option<String> = None;
        let mut media_id: Option<String> = None;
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
                if let Some(id) = line.strip_prefix("MOMO_ID|") {
                    let trimmed = id.trim();
                    if !trimmed.is_empty() && trimmed != "NA" {
                        media_id = Some(trimmed.to_string());
                    }
                    continue;
                }
                if let Some(path) = line.strip_prefix("MOMO_FILE|") {
                    final_file = Some(path.trim().to_string());
                    continue;
                }
                if let Some(update) = parse_progress_line(&line) {
                    let mut tasks = self.tasks.lock().await;
                    if let Some(t) = tasks.get_mut(task_id) {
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
                    if let Some(t) = tasks.get_mut(task_id) {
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
        self.active_pids.lock().await.remove(task_id);
        let ok = matches!(status, Ok(code) if code.success());
        let err = last_err.lock().await.clone();
        (ok, final_file, media_id, err)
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
        // Keep original task intact if starting the replacement fails.
        let started = self.enqueue(app.clone(), req).await?;
        self.tasks.lock().await.remove(task_id);
        let _ = app.emit("download-removed", task_id);
        Ok(started)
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
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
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

    #[test]
    fn sanitizes_ipc_inputs_and_filters_unsafe_thumbnails() {
        assert_eq!(sanitize_container(&MediaKind::Video, "exe"), "mp4");
        assert_eq!(sanitize_container(&MediaKind::Audio, "FLAC"), "flac");
        assert_eq!(sanitize_format_id(&MediaKind::Video, "--exec id"), "best");
        assert_eq!(sanitize_format_id(&MediaKind::Video, "height:1080"), "height:1080");
        assert_eq!(sanitize_format_id(&MediaKind::Audio, "id:251"), "id:251");
        assert_eq!(sanitize_subtitle_lang(Some("en,hi")), "en,hi");
        assert_eq!(sanitize_subtitle_lang(Some(";rm -rf /")), "en");
        assert_eq!(sanitize_browser_cookies("Chrome"), Some("chrome"));
        assert_eq!(sanitize_browser_cookies("--exec"), None);

        let info = parse_media_info(
            "https://youtu.be/x",
            &serde_json::json!({"id":"x","title":"T","thumbnail":"javascript:alert(1)","formats":[]}),
        );
        assert_eq!(info.thumbnail, None);
    }

    #[test]
    fn youtube_fast_requires_hd_and_audio() {
        assert!(is_youtube_host(&url::Url::parse("https://youtu.be/test").unwrap()));
        assert!(!is_youtube_host(&url::Url::parse("https://youtube.com.example.org/test").unwrap()));
        let good = serde_json::json!({
            "formats": [
                {"url":"https://example.org/v","height":1080,"vcodec":"avc1"},
                {"url":"https://example.org/a","acodec":"aac"}
            ]
        });
        assert!(youtube_fast_usable(&good));
        let low_res = serde_json::json!({
            "formats": [
                {"url":"https://example.org/v","height":360,"vcodec":"avc1"},
                {"url":"https://example.org/a","acodec":"aac"}
            ]
        });
        assert!(!youtube_fast_usable(&low_res));
        let no_audio = serde_json::json!({
            "formats": [{"url":"https://example.org/v","height":1080,"vcodec":"avc1","acodec":"none"}]
        });
        assert!(!youtube_fast_usable(&no_audio));
    }

    #[test]
    fn maps_friendly_inspect_errors() {
        assert!(friendly_inspect_error("ERROR: HTTP Error 403: Forbidden").contains("403"));
        assert!(friendly_inspect_error("ERROR: Sign in; login required").contains("login"));
        assert!(friendly_inspect_error("ERROR: Failed to parse JSON <html>").contains("web page"));
    }

    #[test]
    fn resolves_relative_output_dir_to_absolute_downloads_folder() {
        let resolved = resolve_output_dir(Some("Downloads/MOMO"), "");
        assert!(Path::new(&resolved).is_absolute());
        assert!(resolved.ends_with("MOMO"));

        let explicit = std::env::temp_dir().join("momo-explicit-dir");
        let explicit_str = explicit.to_string_lossy().to_string();
        assert_eq!(resolve_output_dir(Some(&explicit_str), ""), explicit_str);
    }

    #[test]
    fn verifies_saved_media_file_and_ignores_temp_artifacts() {
        let dir = std::env::temp_dir().join(format!("momo-save-check-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let dir_str = dir.to_string_lossy().to_string();
        let start = SystemTime::now();

        // Temp artifacts alone and unrelated concurrent files must not match this task.
        std::fs::write(dir.join("video [abc].mp4.part"), b"partial").unwrap();
        std::fs::write(dir.join("video [abc].temp.mp4"), b"merging").unwrap();
        std::fs::write(dir.join("other [xyz].mp4"), b"other-download").unwrap();
        assert!(find_saved_media_file(&dir_str, Some("NA"), Some("abc"), start).is_none());
        assert!(find_saved_media_file(&dir_str, None, None, start).is_none());

        // Real saved file matching this task's media ID is discovered even when MOMO_FILE wasn't printed.
        let final_mp4 = dir.join("clip [abc].mp4");
        std::fs::write(&final_mp4, b"0123456789").unwrap();
        let found = find_saved_media_file(&dir_str, None, Some("abc"), start)
            .expect("should find saved file matching media id");
        assert_eq!(found.0, final_mp4.to_string_lossy().to_string());
        assert_eq!(found.1, 10);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

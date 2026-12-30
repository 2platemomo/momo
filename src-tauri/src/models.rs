use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MediaKind {
    Video,
    Audio,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DownloadStatus {
    Queued,
    Downloading,
    Merging,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatOption {
    pub format_id: String,
    pub label: String,
    pub ext: String,
    pub kind: MediaKind,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    pub abr: Option<f64>,
    pub filesize: Option<u64>,
    pub vcodec: Option<String>,
    pub acodec: Option<String>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistEntry {
    pub id: String,
    pub title: String,
    pub url: String,
    pub duration: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub url: String,
    pub id: String,
    pub title: String,
    pub uploader: Option<String>,
    pub platform: String,
    pub duration: Option<f64>,
    pub thumbnail: Option<String>,
    pub view_count: Option<u64>,
    pub is_playlist: bool,
    pub entries: Vec<PlaylistEntry>,
    pub video_formats: Vec<FormatOption>,
    pub audio_formats: Vec<FormatOption>,
    pub subtitles: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequest {
    pub url: String,
    pub title: String,
    pub uploader: Option<String>,
    pub platform: String,
    pub thumbnail: Option<String>,
    pub duration: Option<f64>,
    pub kind: MediaKind,
    pub format_id: String,
    pub container: String,
    pub output_dir: Option<String>,
    pub embed_thumbnail: bool,
    pub embed_metadata: bool,
    pub embed_subtitles: bool,
    pub subtitle_lang: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTask {
    pub id: String,
    pub url: String,
    pub title: String,
    pub uploader: Option<String>,
    pub platform: String,
    pub thumbnail: Option<String>,
    pub duration: Option<f64>,
    pub kind: MediaKind,
    pub format_label: String,
    pub container: String,
    pub output_dir: String,
    pub output_path: Option<String>,
    pub status: DownloadStatus,
    pub progress: f64,
    pub speed: Option<String>,
    pub eta: Option<String>,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub error: Option<String>,
    pub created_at: String,
    pub completed_at: Option<String>,
    pub request: DownloadRequest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionItem {
    pub id: String,
    pub title: String,
    pub url: String,
    pub published_at: Option<String>,
    pub thumbnail: Option<String>,
    pub downloaded: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subscription {
    pub id: String,
    pub title: String,
    pub feed_url: String,
    pub site_url: Option<String>,
    pub last_checked: Option<String>,
    pub last_error: Option<String>,
    pub items: Vec<SubscriptionItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub download_dir: String,
    pub default_video_quality: String,
    pub default_video_container: String,
    pub default_audio_format: String,
    pub concurrent_fragments: u8,
    pub max_concurrent_downloads: u8,
    pub use_aria2c_if_available: bool,
    pub embed_thumbnail: bool,
    pub embed_metadata: bool,
    pub embed_subtitles: bool,
    pub subtitle_lang: String,
    pub cookies_from_browser: String,
    pub theme: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        let default_dir = dirs::download_dir()
            .or_else(dirs::home_dir)
            .map(|p| p.join("MOMO").to_string_lossy().to_string())
            .unwrap_or_else(|| "Downloads/MOMO".to_string());

        Self {
            download_dir: default_dir,
            default_video_quality: "1080".to_string(),
            default_video_container: "mp4".to_string(),
            default_audio_format: "mp3".to_string(),
            concurrent_fragments: 8,
            max_concurrent_downloads: 3,
            use_aria2c_if_available: true,
            embed_thumbnail: true,
            embed_metadata: true,
            embed_subtitles: false,
            subtitle_lang: "en".to_string(),
            cookies_from_browser: "none".to_string(),
            theme: "paper".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryInfo {
    pub name: String,
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub yt_dlp: BinaryInfo,
    pub ffmpeg: BinaryInfo,
    pub aria2c: BinaryInfo,
    pub app_version: String,
    pub platform: String,
}

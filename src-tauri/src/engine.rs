use crate::models::{BinaryInfo, EngineStatus, Subscription, SubscriptionItem};
use chrono::Utc;
use quick_xml::events::Event;
use quick_xml::Reader;
use std::path::{Path, PathBuf};
use tokio::process::Command;
use url::Url;
use uuid::Uuid;

const MAX_URL_LEN: usize = 2048;
const MAX_FEED_BYTES: usize = 2 * 1024 * 1024;

pub fn validate_http_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter a video, audio, or feed URL.".to_string());
    }
    if trimmed.len() > MAX_URL_LEN {
        return Err("URL is too long.".to_string());
    }
    if trimmed.starts_with('-') || trimmed.chars().any(|c| (c as u32) < 0x20 || c as u32 == 0x7F) {
        return Err("URL contains invalid characters.".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "Enter a valid URL starting with https:// or http://.".to_string())?;
    match parsed.scheme() {
        "http" | "https" => {}
        _ => return Err("Only http:// and https:// URLs are supported.".to_string()),
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URLs with embedded credentials are not allowed.".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("URL must include a valid hostname.".to_string());
    }
    Ok(parsed)
}

pub fn find_binary(name: &str) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };

    // 1. Check alongside running executable (`bin/<name>` or `<name>`).
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(dir) = current_exe.parent() {
            for candidate in [dir.join("bin").join(&exe_name), dir.join(&exe_name)] {
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    // 2. Check PATH.
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join(&exe_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    // 3. Common Windows WinGet / Python Scripts install roots.
    #[cfg(windows)]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let winget_links = PathBuf::from(&local_app)
                .join("Microsoft")
                .join("WinGet")
                .join("Links")
                .join(&exe_name);
            if winget_links.is_file() {
                return Some(winget_links);
            }
            let winget_pkgs = PathBuf::from(&local_app)
                .join("Microsoft")
                .join("WinGet")
                .join("Packages");
            if let Some(found) = find_in_dir_shallow(&winget_pkgs, &exe_name, 4) {
                return Some(found);
            }
        }
    }

    None
}

#[cfg(windows)]
fn find_in_dir_shallow(root: &Path, target: &str, depth: u8) -> Option<PathBuf> {
    if depth == 0 || !root.is_dir() {
        return None;
    }
    let entries = std::fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file() {
            if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if name.eq_ignore_ascii_case(target) {
                    return Some(path);
                }
            }
        } else if path.is_dir() {
            if let Some(found) = find_in_dir_shallow(&path, target, depth - 1) {
                return Some(found);
            }
        }
    }
    None
}

async fn probe_binary(name: &str, version_arg: &str) -> BinaryInfo {
    let Some(path) = find_binary(name) else {
        return BinaryInfo {
            name: name.to_string(),
            available: false,
            path: None,
            version: None,
        };
    };

    let mut cmd = Command::new(&path);
    cmd.arg(version_arg);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    let version = match cmd.output().await {
        Ok(out) => {
            let text = String::from_utf8_lossy(&out.stdout);
            let fallback = String::from_utf8_lossy(&out.stderr);
            let line = text
                .lines()
                .chain(fallback.lines())
                .find(|l| !l.trim().is_empty())
                .map(|l| l.trim().chars().take(64).collect::<String>());
            line
        }
        Err(_) => None,
    };

    BinaryInfo {
        name: name.to_string(),
        available: true,
        path: Some(path.to_string_lossy().to_string()),
        version,
    }
}

pub async fn get_engine_status() -> EngineStatus {
    let (yt_dlp, ffmpeg, aria2c) = tokio::join!(
        probe_binary("yt-dlp", "--version"),
        probe_binary("ffmpeg", "-version"),
        probe_binary("aria2c", "--version")
    );

    EngineStatus {
        yt_dlp,
        ffmpeg,
        aria2c,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
    }
}

pub async fn update_yt_dlp() -> Result<String, String> {
    let Some(yt_dlp) = find_binary("yt-dlp") else {
        return Err("yt-dlp is not installed on this system.".to_string());
    };
    let mut cmd = Command::new(yt_dlp);
    cmd.arg("-U");
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);

    let out = cmd
        .output()
        .await
        .map_err(|e| format!("Could not start yt-dlp updater: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();

    if out.status.success() {
        Ok(if stdout.is_empty() {
            "yt-dlp is up to date.".to_string()
        } else {
            stdout
        })
    } else {
        Err(if stderr.is_empty() { stdout } else { stderr })
    }
}

pub async fn fetch_subscription(feed_url: &str, existing_id: Option<String>) -> Result<Subscription, String> {
    let parsed = validate_http_url(feed_url)?;
    let client = reqwest::Client::builder()
        .user_agent("MOMO/1.3.1 (+https://github.com/2platemomo/momo)")
        .timeout(std::time::Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::limited(4))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let resp = client
        .get(parsed.clone())
        .send()
        .await
        .map_err(|e| format!("Could not fetch feed: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Feed returned an error: {e}"))?;

    validate_http_url(resp.url().as_str())?;
    if resp.content_length().map(|len| len as usize > MAX_FEED_BYTES).unwrap_or(false) {
        return Err("Feed exceeded 2 MB limit.".to_string());
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Could not read feed body: {e}"))?;
    if bytes.len() > MAX_FEED_BYTES {
        return Err("Feed exceeded 2 MB limit.".to_string());
    }
    let xml = String::from_utf8_lossy(&bytes);

    parse_feed_xml(&xml, parsed.as_str(), existing_id)
}

pub fn parse_feed_xml(xml: &str, feed_url: &str, existing_id: Option<String>) -> Result<Subscription, String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let mut feed_title = String::new();
    let mut feed_site: Option<String> = None;
    let mut items: Vec<SubscriptionItem> = Vec::new();

    let mut in_entry = false;
    let mut current_tag = String::new();
    let mut item_id = String::new();
    let mut item_title = String::new();
    let mut item_url = String::new();
    let mut item_date: Option<String> = None;
    let mut item_thumb: Option<String> = None;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                if name == "item" || name == "entry" {
                    in_entry = true;
                    item_id.clear();
                    item_title.clear();
                    item_url.clear();
                    item_date = None;
                    item_thumb = None;
                } else if name == "link" {
                    let href = e
                        .attributes()
                        .flatten()
                        .find(|a| a.key.as_ref() == b"href")
                        .map(|a| String::from_utf8_lossy(&a.value).to_string());
                    if let Some(h) = href {
                        if in_entry {
                            if item_url.is_empty() {
                                item_url = h;
                            }
                        } else if feed_site.is_none() {
                            feed_site = Some(h);
                        }
                    }
                }
                current_tag = name;
            }
            Ok(Event::Empty(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                if name == "link" {
                    let href = e
                        .attributes()
                        .flatten()
                        .find(|a| a.key.as_ref() == b"href")
                        .map(|a| String::from_utf8_lossy(&a.value).to_string());
                    if let Some(h) = href {
                        if in_entry && item_url.is_empty() {
                            item_url = h;
                        } else if !in_entry && feed_site.is_none() {
                            feed_site = Some(h);
                        }
                    }
                } else if in_entry && (name == "media:thumbnail" || name == "enclosure") {
                    let url_attr = e
                        .attributes()
                        .flatten()
                        .find(|a| a.key.as_ref() == b"url")
                        .map(|a| String::from_utf8_lossy(&a.value).to_string());
                    if item_thumb.is_none() && name == "media:thumbnail" {
                        item_thumb = url_attr;
                    }
                }
            }
            Ok(Event::Text(t)) => {
                let text = t.unescape().unwrap_or_default().trim().to_string();
                if text.is_empty() {
                    continue;
                }
                if in_entry {
                    match current_tag.as_str() {
                        "title" if item_title.is_empty() => item_title = text,
                        "link" if item_url.is_empty() => item_url = text,
                        "id" | "guid" | "yt:videoId" if item_id.is_empty() => item_id = text,
                        "published" | "pubDate" | "updated" if item_date.is_none() => {
                            item_date = Some(text)
                        }
                        _ => {}
                    }
                } else {
                    match current_tag.as_str() {
                        "title" if feed_title.is_empty() => feed_title = text,
                        "link" if feed_site.is_none() => feed_site = Some(text),
                        _ => {}
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                if name == "item" || name == "entry" {
                    if !item_title.is_empty() && !item_url.is_empty() {
                        let id = if item_id.is_empty() {
                            item_url.clone()
                        } else {
                            item_id.clone()
                        };
                        items.push(SubscriptionItem {
                            id,
                            title: item_title.clone(),
                            url: item_url.clone(),
                            published_at: item_date.clone(),
                            thumbnail: item_thumb.clone(),
                            downloaded: false,
                        });
                    }
                    in_entry = false;
                }
                current_tag.clear();
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("Could not parse RSS/Atom feed: {e}")),
            _ => {}
        }
    }

    if feed_title.is_empty() && items.is_empty() {
        return Err("No valid RSS or Atom entries found at that URL.".to_string());
    }

    Ok(Subscription {
        id: existing_id.unwrap_or_else(|| Uuid::new_v4().to_string()),
        title: if feed_title.is_empty() {
            feed_url.to_string()
        } else {
            feed_title
        },
        feed_url: feed_url.to_string(),
        site_url: feed_site,
        last_checked: Some(Utc::now().to_rfc3339()),
        last_error: None,
        items: items.into_iter().take(25).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_http_urls_only() {
        assert!(validate_http_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ").is_ok());
        assert!(validate_http_url("http://example.com/video").is_ok());
        assert!(validate_http_url("").is_err());
        assert!(validate_http_url("file:///etc/passwd").is_err());
        assert!(validate_http_url("https://user:pass@example.com/video").is_err());
        assert!(validate_http_url("--exec=whoami").is_err());
        assert!(validate_http_url("https://example.com/\nline").is_err());
        assert!(validate_http_url(&format!("https://example.com/{}", "a".repeat(2100))).is_err());
        assert!(validate_http_url("not-a-url").is_err());
    }

    #[test]
    fn parses_youtube_atom_feed() {
        let sample = r#"<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
          <title>2platemomo Studio</title>
          <link rel="alternate" href="https://www.youtube.com/@2platemomo"/>
          <entry>
            <yt:videoId>abc123</yt:videoId>
            <title>Behind the Sound</title>
            <link rel="alternate" href="https://www.youtube.com/watch?v=abc123"/>
            <published>2026-12-01T10:00:00+00:00</published>
            <media:thumbnail url="https://i.ytimg.com/vi/abc123/hqdefault.jpg"/>
          </entry>
        </feed>"#;

        let sub = parse_feed_xml(sample, "https://www.youtube.com/feeds/videos.xml?channel_id=1", None)
            .expect("parse atom");
        assert_eq!(sub.title, "2platemomo Studio");
        assert_eq!(sub.items.len(), 1);
        assert_eq!(sub.items[0].title, "Behind the Sound");
        assert_eq!(sub.items[0].thumbnail.as_deref(), Some("https://i.ytimg.com/vi/abc123/hqdefault.jpg"));
    }
}

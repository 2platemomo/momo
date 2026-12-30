use crate::models::{AppSettings, DownloadTask, Subscription};
use serde::{de::DeserializeOwned, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

#[derive(Clone)]
pub struct Storage {
    root: PathBuf,
}

impl Storage {
    pub fn new(root: PathBuf) -> io::Result<Self> {
        fs::create_dir_all(&root)?;
        Ok(Self { root })
    }

    pub fn default_root() -> PathBuf {
        dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("2platemomo")
            .join("MOMO")
    }

    pub fn settings_path(&self) -> PathBuf {
        self.root.join("settings.json")
    }

    pub fn history_path(&self) -> PathBuf {
        self.root.join("history.json")
    }

    pub fn subscriptions_path(&self) -> PathBuf {
        self.root.join("subscriptions.json")
    }

    pub fn load_settings(&self) -> AppSettings {
        read_json(&self.settings_path()).unwrap_or_default()
    }

    pub fn save_settings(&self, settings: &AppSettings) -> io::Result<()> {
        write_json_atomic(&self.settings_path(), settings)
    }

    pub fn load_history(&self) -> Vec<DownloadTask> {
        read_json(&self.history_path()).unwrap_or_default()
    }

    pub fn save_history(&self, items: &[DownloadTask]) -> io::Result<()> {
        write_json_atomic(&self.history_path(), items)
    }

    pub fn load_subscriptions(&self) -> Vec<Subscription> {
        read_json(&self.subscriptions_path()).unwrap_or_default()
    }

    pub fn save_subscriptions(&self, items: &[Subscription]) -> io::Result<()> {
        write_json_atomic(&self.subscriptions_path(), items)
    }
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_json_atomic<T: Serialize + ?Sized>(path: &Path, value: &T) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(value)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    fs::write(&tmp, data)?;
    // On Windows rename fails if destination exists; remove first cleanly.
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_settings_atomically() {
        let dir = std::env::temp_dir().join(format!("momo-storage-test-{}", uuid::Uuid::new_v4()));
        let storage = Storage::new(dir.clone()).expect("storage init");
        let mut settings = AppSettings::default();
        settings.concurrent_fragments = 12;
        settings.theme = "obsidian".to_string();
        storage.save_settings(&settings).expect("save settings");

        let loaded = storage.load_settings();
        assert_eq!(loaded.concurrent_fragments, 12);
        assert_eq!(loaded.theme, "obsidian");
        let _ = fs::remove_dir_all(&dir);
    }
}

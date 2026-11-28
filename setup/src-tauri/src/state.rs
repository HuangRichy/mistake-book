use isideload::auth::apple_account::TwoFactorCallbackResponse;
use isideload::sideload::sideloader::Sideloader;
use isideload::util::callbacks::{ExtensionsBehaviorCallbackBox, MaxCertsCallbackBox};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, oneshot};

pub const GITHUB_REPO: &str = "HuangRichy/mistake-book";
pub const BUNDLE_ID: &str = "com.local.mistakebook";
pub const KEYRING_SERVICE: &str = "com.huangrichy.mistakebook.setup";

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn data_dir() -> PathBuf {
    directories::ProjectDirs::from("com.huangrichy", "MistakeBook", "MistakeBook Setup")
        .map(|d| d.data_dir().to_path_buf())
        .unwrap_or_else(|| std::env::temp_dir().join("mistakebook-setup"))
}

pub fn ensure_dir(sub: &str) -> PathBuf {
    let dir = data_dir().join(sub);
    let _ = std::fs::create_dir_all(&dir);
    dir
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    #[serde(default)]
    pub github_mirror: String,
    #[serde(default = "default_anisette")]
    pub anisette_url: String,
}

fn default_anisette() -> String {
    isideload::anisette::remote_v3::DEFAULT_ANISETTE_V3_URL.to_string()
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            github_mirror: String::new(),
            anisette_url: default_anisette(),
        }
    }
}

pub fn load_settings() -> AppSettings {
    let path = ensure_dir("state").join("settings.json");
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save_settings(settings: &AppSettings) -> Result<(), String> {
    let path = ensure_dir("state").join("settings.json");
    let data = serde_json::to_vec_pretty(settings).map_err(|e| e.to_string())?;
    std::fs::write(path, data).map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceRecord {
    pub udid: String,
    pub phone_name: String,
    pub ios: String,
    pub apple_id: String,
    pub release_tag: String,
    pub signed_at: i64,
    pub expires_at: i64,
}

pub fn load_records() -> Vec<DeviceRecord> {
    let path = ensure_dir("state").join("devices.json");
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn put_record(rec: DeviceRecord) -> Result<(), String> {
    let mut list = load_records();
    list.retain(|r| r.udid != rec.udid);
    list.push(rec);
    list.sort_by(|a, b| a.phone_name.cmp(&b.phone_name));
    let path = ensure_dir("state").join("devices.json");
    let data = serde_json::to_vec_pretty(&list).map_err(|e| e.to_string())?;
    std::fs::write(path, data).map_err(|e| e.to_string())
}

pub fn remove_record(udid: &str) -> Result<(), String> {
    let mut list = load_records();
    list.retain(|r| r.udid != udid);
    let path = ensure_dir("state").join("devices.json");
    let data = serde_json::to_vec_pretty(&list).map_err(|e| e.to_string())?;
    std::fs::write(path, data).map_err(|e| e.to_string())
}

pub struct AuthSession {
    pub apple_id: String,
    pub sideloader: Sideloader<MaxCertsCallbackBox, ExtensionsBehaviorCallbackBox>,
}

pub struct AppState {
    pub auth: Mutex<Option<AuthSession>>,
    pub twofa_tx: Mutex<Option<oneshot::Sender<TwoFactorCallbackResponse>>>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            auth: Mutex::new(None),
            twofa_tx: Mutex::new(None),
        }
    }
}

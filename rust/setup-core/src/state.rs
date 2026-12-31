use isideload::auth::apple_account::TwoFactorCallbackResponse;
use isideload::sideload::sideloader::Sideloader;
use isideload::util::callbacks::{ExtensionsBehaviorCallbackBox, MaxCertsCallbackBox};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, RwLock, oneshot};
use zeroize::Zeroizing;

pub const GITHUB_REPO: &str = "HuangRichy/mistake-book";
pub const BUNDLE_ID: &str = "com.local.mistakebook";
pub const KEYRING_SERVICE: &str = "com.huangrichy.mistakebook.setup";
pub const EXPIRY_REMINDER_WINDOW_SECS: i64 = 24 * 60 * 60;
pub const FREE_CERT_VALID_DAYS: i64 = 7;
pub const PAID_CERT_VALID_DAYS: i64 = 365;

pub const DEFAULT_ANISETTE_V3_URL: &str = isideload::anisette::remote_v3::DEFAULT_ANISETTE_V3_URL;
pub const DEFAULT_ANISETTE_NODES: &[&str] = &[
    isideload::anisette::remote_v3::DEFAULT_ANISETTE_V3_URL,
    "https://ani.sidestore.io",
    "https://anisette.nabzclan.vip",
];

static STATE_FILE_LOCK: LazyLock<StdMutex<()>> = LazyLock::new(|| StdMutex::new(()));

pub type EventEmitterFn = Arc<dyn Fn(&str, &str) + Send + Sync>;

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Case-insensitive check for desktop installer release tags (`setup-v*` / `SETUP-V*`).
pub fn is_setup_tag(tag: &str) -> bool {
    let trimmed = tag.trim();
    trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("setup-v")
}

#[cfg(unix)]
pub fn apply_dir_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
pub fn apply_dir_permissions(_path: &Path) {}

#[cfg(unix)]
pub fn apply_file_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
pub fn apply_file_permissions(_path: &Path) {}

pub fn data_dir() -> PathBuf {
    let dir = directories::ProjectDirs::from("com.huangrichy", "MistakeBook", "Setup")
        .map(|d| d.data_dir().to_path_buf())
        .or_else(|| {
            directories::BaseDirs::new().map(|b| b.data_local_dir().join("MistakeBookSetup"))
        })
        .or_else(|| directories::UserDirs::new().map(|u| u.home_dir().join(".mistakebook-setup")))
        .unwrap_or_else(|| {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(".mistakebook-setup-data")
        });
    let _ = std::fs::create_dir_all(&dir);
    apply_dir_permissions(&dir);
    dir
}

pub fn ensure_dir(sub: &str) -> PathBuf {
    let dir = data_dir().join(sub);
    let _ = std::fs::create_dir_all(&dir);
    apply_dir_permissions(&dir);
    dir
}

pub(crate) fn desktop_updates_cache_dir() -> PathBuf {
    let dir = ensure_dir("cache").join("desktop-updates");
    let _ = std::fs::create_dir_all(&dir);
    apply_dir_permissions(&dir);
    dir
}

#[cfg(target_os = "windows")]
fn win32_replace_file(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let from_wide: Vec<u16> = from
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let to_wide: Vec<u16> = to
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let ok = unsafe {
        MoveFileExW(
            from_wide.as_ptr(),
            to_wide.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

pub fn rename_with_retry(from: &Path, to: &Path) -> Result<(), String> {
    let delays = [100u64, 300, 900];
    for (idx, delay_ms) in delays.iter().enumerate() {
        #[cfg(target_os = "windows")]
        let res = win32_replace_file(from, to);
        #[cfg(not(target_os = "windows"))]
        let res = std::fs::rename(from, to);

        match res {
            Ok(()) => return Ok(()),
            Err(e) if idx + 1 < delays.len() => {
                log::warn!("rename {:?} -> {:?} retry {}: {e}", from, to, idx + 1);
                std::thread::sleep(Duration::from_millis(*delay_ms));
            }
            Err(e) => return Err(format!("写入文件失败：{e}")),
        }
    }
    Err("写入文件失败".into())
}

pub fn atomic_write_private(path: &Path, data: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "无法定位本地数据目录".to_string())?;
    let _ = std::fs::create_dir_all(parent);
    apply_dir_permissions(parent);

    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("state.json");
    let tmp = parent.join(format!(".{file_name}.{}.tmp", uuid::Uuid::new_v4()));

    #[cfg(unix)]
    let write_res: std::io::Result<()> = (|| {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(data)
    })();
    #[cfg(not(unix))]
    let write_res: std::io::Result<()> = std::fs::write(&tmp, data);

    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("写入临时文件失败：{e}"));
    }
    apply_file_permissions(&tmp);

    if let Err(e) = rename_with_retry(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    apply_file_permissions(path);
    Ok(())
}

pub(crate) fn is_disallowed_ipv4(v4: std::net::Ipv4Addr) -> bool {
    let oct = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_unspecified()
        || oct[0] == 0 // "This network" 0.0.0.0/8
        || (oct[0] == 100 && (oct[1] & 0b1100_0000) == 64) // CGNAT 100.64.0.0/10
        || (oct[0] == 192 && oct[1] == 0 && oct[2] == 0) // IETF protocol 192.0.0.0/24
        || (oct[0] == 198 && (oct[1] == 18 || oct[1] == 19)) // Benchmarking 198.18.0.0/15
        || oct[0] >= 240 // Reserved 240.0.0.0/4
}

pub(crate) fn is_disallowed_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => is_disallowed_ipv4(v4),
        std::net::IpAddr::V6(v6) => {
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (seg0 & 0xfe00) == 0xfc00 // Unique local fc00::/7
                || (seg0 & 0xffc0) == 0xfe80 // Link-local fe80::/10
                || v6.to_ipv4_mapped().is_some_and(is_disallowed_ipv4)
                || v6.to_ipv4().is_some_and(is_disallowed_ipv4)
        }
    }
}

pub(crate) fn is_disallowed_mirror_host(host: &str) -> bool {
    let trimmed = host.trim().trim_end_matches('.');
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower.ends_with(".home.arpa")
    {
        return true;
    }
    let ip_str = lower
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&lower);
    if let Ok(ip) = ip_str.parse::<std::net::IpAddr>() {
        return is_disallowed_ip(ip);
    }
    false
}

/// Checks a host string and (when DNS resolves) ensures none of its resolved IPs are private/loopback.
pub(crate) fn is_disallowed_mirror_host_with_dns(host: &str, port: u16) -> bool {
    if is_disallowed_mirror_host(host) {
        return true;
    }
    let clean = host
        .trim()
        .trim_end_matches('.')
        .trim_start_matches('[')
        .trim_end_matches(']');
    if clean.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    use std::net::ToSocketAddrs;
    if let Ok(addrs) = (clean, port).to_socket_addrs() {
        for addr in addrs {
            if is_disallowed_ip(addr.ip()) {
                return true;
            }
        }
    }
    false
}

pub fn validate_https_mirror(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| {
        "GitHub 镜像地址格式无效，请填写完整的 https:// 网址（或留空）。".to_string()
    })?;
    if parsed.scheme() != "https" {
        return Err("为防止中间人篡改安装包，GitHub 镜像仅支持 https:// 地址。".into());
    }
    if let Some(port) = parsed.port()
        && port != 443
    {
        return Err("GitHub 镜像地址仅支持默认 HTTPS 端口（443）。".into());
    }
    let Some(host) = parsed.host_str() else {
        return Err("GitHub 镜像地址缺少有效域名。".into());
    };
    if is_disallowed_mirror_host(host) {
        return Err("GitHub 镜像地址不允许指向本机或内网地址。".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("GitHub 镜像地址不允许包含账号或密码。".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("GitHub 镜像地址不允许携带查询参数（?）或锚点（#）。".into());
    }
    Ok(trimmed.to_string())
}

pub fn validate_anisette_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_ANISETTE_V3_URL.to_string());
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| "Anisette 服务器地址格式无效，请填写完整的 https:// 网址。".to_string())?;
    if parsed.host_str().is_none() {
        return Err("Anisette 服务器地址缺少有效主机名。".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Anisette 服务器地址不允许包含账号或密码。".into());
    }
    let is_local = matches!(
        parsed.host_str(),
        Some("localhost") | Some("127.0.0.1") | Some("[::1]") | Some("::1")
    );
    match parsed.scheme() {
        "https" => Ok(trimmed.trim_end_matches('/').to_string()),
        "http" if is_local => Ok(trimmed.trim_end_matches('/').to_string()),
        _ => Err(
            "Anisette 服务器地址必须使用 https://（仅本地 localhost / 127.0.0.1 允许 http://）。"
                .into(),
        ),
    }
}

pub fn default_update_channel() -> String {
    if env!("CARGO_PKG_VERSION").contains('-') {
        "snapshot".to_string()
    } else {
        "stable".to_string()
    }
}

pub fn validate_update_channel(raw: &str) -> String {
    if raw.trim().eq_ignore_ascii_case("snapshot") {
        "snapshot".to_string()
    } else {
        "stable".to_string()
    }
}

fn default_true() -> bool {
    true
}

fn default_anisette() -> String {
    DEFAULT_ANISETTE_V3_URL.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    #[serde(default)]
    pub github_mirror: String,
    #[serde(default = "default_anisette")]
    pub anisette_url: String,
    #[serde(default = "default_update_channel")]
    pub update_channel: String,
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub ignored_setup_version: Option<String>,
    #[serde(default = "default_true")]
    pub auto_backup_enabled: bool,
    #[serde(default = "default_true")]
    pub expiry_reminders_enabled: bool,
    #[serde(default)]
    pub backdrop_mode: Option<String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            github_mirror: String::new(),
            anisette_url: default_anisette(),
            update_channel: default_update_channel(),
            auto_check_updates: true,
            ignored_setup_version: None,
            auto_backup_enabled: true,
            expiry_reminders_enabled: true,
            backdrop_mode: None,
        }
    }
}

pub fn load_settings() -> AppSettings {
    let _guard = STATE_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = ensure_dir("state").join("settings.json");
    let mut settings: AppSettings = std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if validate_https_mirror(&settings.github_mirror).is_err() {
        settings.github_mirror.clear();
    }
    if validate_anisette_url(&settings.anisette_url).is_err() {
        settings.anisette_url = default_anisette();
    }
    settings.update_channel = validate_update_channel(&settings.update_channel);
    settings.ignored_setup_version = settings
        .ignored_setup_version
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    settings.backdrop_mode = settings
        .backdrop_mode
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    settings
}

pub fn save_settings(settings: &AppSettings) -> Result<(), String> {
    let validated = AppSettings {
        github_mirror: validate_https_mirror(&settings.github_mirror)?,
        anisette_url: validate_anisette_url(&settings.anisette_url)?,
        update_channel: validate_update_channel(&settings.update_channel),
        auto_check_updates: settings.auto_check_updates,
        ignored_setup_version: settings
            .ignored_setup_version
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
        auto_backup_enabled: settings.auto_backup_enabled,
        expiry_reminders_enabled: settings.expiry_reminders_enabled,
        backdrop_mode: settings
            .backdrop_mode
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string),
    };
    let _guard = STATE_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = ensure_dir("state").join("settings.json");
    let data = serde_json::to_vec_pretty(&validated).map_err(|e| e.to_string())?;
    atomic_write_private(&path, &data)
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
    #[serde(default)]
    pub paid_team: bool,
    #[serde(default)]
    pub pairing_injected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_bundle_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pairing_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_connection: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_backup_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_backup_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_backup_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExpiryReminder {
    pub udid: String,
    pub phone_name: String,
    pub signed_at: i64,
    pub expires_at: i64,
    pub seconds_remaining: i64,
    pub hours_remaining: i64,
    pub expired: bool,
    pub due_soon: bool,
    pub paid_team: bool,
}

/// Computes expiry reminder metadata for all device records at the supplied Unix timestamp.
pub fn compute_expiry_reminders(records: &[DeviceRecord], now: i64) -> Vec<ExpiryReminder> {
    let mut reminders: Vec<ExpiryReminder> = records
        .iter()
        .map(|rec| {
            let seconds_remaining = rec.expires_at.saturating_sub(now);
            let expired = seconds_remaining <= 0;
            let due_soon = seconds_remaining <= EXPIRY_REMINDER_WINDOW_SECS;
            let hours_remaining = if seconds_remaining > 0 {
                (seconds_remaining + 3599) / 3600
            } else {
                0
            };
            ExpiryReminder {
                udid: rec.udid.clone(),
                phone_name: rec.phone_name.clone(),
                signed_at: rec.signed_at,
                expires_at: rec.expires_at,
                seconds_remaining,
                hours_remaining,
                expired,
                due_soon,
                paid_team: rec.paid_team,
            }
        })
        .collect();
    reminders.sort_by_key(|r| r.seconds_remaining);
    reminders
}

fn read_records_unlocked() -> Vec<DeviceRecord> {
    let path = ensure_dir("state").join("devices.json");
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn load_records() -> Vec<DeviceRecord> {
    let _guard = STATE_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    read_records_unlocked()
}

pub fn put_record(rec: DeviceRecord) -> Result<(), String> {
    let _guard = STATE_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = read_records_unlocked();
    list.retain(|r| r.udid != rec.udid);
    list.push(rec);
    list.sort_by(|a, b| a.phone_name.cmp(&b.phone_name));
    let path = ensure_dir("state").join("devices.json");
    let data = serde_json::to_vec_pretty(&list).map_err(|e| e.to_string())?;
    atomic_write_private(&path, &data)
}

pub fn remove_record(udid: &str) -> Result<(), String> {
    let _guard = STATE_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = read_records_unlocked();
    list.retain(|r| r.udid != udid);
    let path = ensure_dir("state").join("devices.json");
    let data = serde_json::to_vec_pretty(&list).map_err(|e| e.to_string())?;
    atomic_write_private(&path, &data)
}

/// Atomically updates pairing metadata for a device under `STATE_FILE_LOCK`.
pub fn update_record_pairing(udid: &str, bundle_id: &str) -> Result<(), String> {
    let _guard = STATE_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = read_records_unlocked();
    let Some(rec) = list.iter_mut().find(|r| r.udid == udid) else {
        return Ok(());
    };
    rec.pairing_injected = true;
    rec.installed_bundle_id = Some(bundle_id.to_string());
    rec.pairing_error = None;
    let path = ensure_dir("state").join("devices.json");
    let data = serde_json::to_vec_pretty(&list).map_err(|e| e.to_string())?;
    atomic_write_private(&path, &data)
}

/// Atomically updates the last verified auto-backup timestamp, path, and SHA-256 for a device.
pub fn update_record_backup(
    udid: &str,
    created_at: i64,
    backup_path: &str,
    sha256: &str,
) -> Result<(), String> {
    let _guard = STATE_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = read_records_unlocked();
    let Some(rec) = list.iter_mut().find(|r| r.udid == udid) else {
        return Ok(());
    };
    rec.last_backup_at = Some(created_at);
    rec.last_backup_path = Some(backup_path.to_string());
    rec.last_backup_sha256 = Some(sha256.to_string());
    let path = ensure_dir("state").join("devices.json");
    let data = serde_json::to_vec_pretty(&list).map_err(|e| e.to_string())?;
    atomic_write_private(&path, &data)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActiveOperation {
    SigningIn,
    SigningOut,
    Installing,
    Pairing,
}

pub struct AuthSession {
    pub apple_id: String,
    pub team_id: Option<String>,
    pub paid_team: bool,
    pub sideloader: Sideloader<MaxCertsCallbackBox, ExtensionsBehaviorCallbackBox>,
}

type CertRevokePending = (u64, oneshot::Sender<Option<Vec<String>>>);

pub struct AppState {
    pub auth: Arc<Mutex<Option<AuthSession>>>,
    pub signed_in_apple_id: RwLock<Option<String>>,
    pub team_id: RwLock<Option<String>>,
    pub active_op: StdMutex<Option<ActiveOperation>>,
    pub twofa_tx: Mutex<Option<(u64, oneshot::Sender<TwoFactorCallbackResponse>)>>,
    pub twofa_nonce: AtomicU64,
    pub cert_revoke_tx: Mutex<Option<CertRevokePending>>,
    pub cert_revoke_nonce: AtomicU64,
    pub clipboard_op_lock: Mutex<()>,
    pub clipboard_sync_lock: StdMutex<()>,
    pub clipboard_clear_gen: AtomicU64,
    pub pending_clipboard: StdMutex<Option<(u64, Zeroizing<String>)>>,
    pub backup_poll_lock: Mutex<()>,
    pub desktop_update_cancel: Arc<AtomicBool>,
    event_emitter: StdMutex<Option<EventEmitterFn>>,
    #[cfg(target_os = "linux")]
    pub linux_clipboard: StdMutex<Option<arboard::Clipboard>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

impl AppState {
    pub fn new() -> Self {
        Self {
            auth: Arc::new(Mutex::new(None)),
            signed_in_apple_id: RwLock::new(None),
            team_id: RwLock::new(None),
            active_op: StdMutex::new(None),
            twofa_tx: Mutex::new(None),
            twofa_nonce: AtomicU64::new(1),
            cert_revoke_tx: Mutex::new(None),
            cert_revoke_nonce: AtomicU64::new(1),
            clipboard_op_lock: Mutex::new(()),
            clipboard_sync_lock: StdMutex::new(()),
            clipboard_clear_gen: AtomicU64::new(0),
            pending_clipboard: StdMutex::new(None),
            backup_poll_lock: Mutex::new(()),
            desktop_update_cancel: Arc::new(AtomicBool::new(false)),
            event_emitter: StdMutex::new(None),
            #[cfg(target_os = "linux")]
            linux_clipboard: StdMutex::new(None),
        }
    }

    pub fn set_event_emitter(&self, emitter: Option<EventEmitterFn>) {
        let mut guard = self.event_emitter.lock().unwrap_or_else(|e| e.into_inner());
        *guard = emitter;
    }

    pub fn emit_event(&self, event: &str, payload: serde_json::Value) {
        let emitter = {
            let guard = self.event_emitter.lock().unwrap_or_else(|e| e.into_inner());
            guard.clone()
        };
        if let Some(cb) = emitter {
            let json = payload.to_string();
            cb(event, &json);
        }
    }

    pub fn emit_progress(&self, source: &str, text: impl Into<String>, pct: u32) {
        self.emit_event(
            "progress",
            serde_json::json!({
                "source": source,
                "text": text.into(),
                "pct": pct.min(100),
            }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mirror_rejects_ssrf_hosts_and_allows_public_https() {
        assert!(validate_https_mirror("").unwrap().is_empty());
        assert!(validate_https_mirror("https://gh-proxy.com").is_ok());
        assert!(validate_https_mirror("https://mirror.example.org/prefix").is_ok());
        assert!(validate_https_mirror("http://gh-proxy.com").is_err());
        assert!(validate_https_mirror("https://localhost").is_err());
        assert!(validate_https_mirror("https://127.0.0.1").is_err());
        assert!(validate_https_mirror("https://[::1]").is_err());
        assert!(validate_https_mirror("https://10.0.0.1").is_err());
        assert!(validate_https_mirror("https://172.16.0.1").is_err());
        assert!(validate_https_mirror("https://192.168.1.10").is_err());
        assert!(validate_https_mirror("https://169.254.169.254").is_err());
        assert!(validate_https_mirror("https://100.64.0.1").is_err());
        assert!(validate_https_mirror("https://foo.local").is_err());
        assert!(validate_https_mirror("https://bar.internal").is_err());
        assert!(validate_https_mirror("https://box.home.arpa").is_err());
        assert!(validate_https_mirror("https://[fc00::1]").is_err());
        assert!(validate_https_mirror("https://[fe80::1]").is_err());
        assert!(validate_https_mirror("https://[::ffff:127.0.0.1]").is_err());
        assert!(validate_https_mirror("https://[::ffff:192.0.0.1]").is_err());
        assert!(validate_https_mirror("https://[::ffff:198.18.0.1]").is_err());
        assert!(validate_https_mirror("https://[::ffff:0.0.0.1]").is_err());
        assert!(validate_https_mirror("https://[::ffff:240.0.0.1]").is_err());
        assert!(validate_https_mirror("https://[::127.0.0.1]").is_err());
        assert!(validate_https_mirror("https://0.0.0.1").is_err());
        assert!(validate_https_mirror("https://240.0.0.1").is_err());
        assert!(validate_https_mirror("https://gh-proxy.com:443").is_ok());
        assert!(validate_https_mirror("https://gh-proxy.com:8443").is_err());
        assert!(validate_https_mirror("https://mirror.example.org:8080/prefix").is_err());
    }

    #[test]
    fn is_setup_tag_is_case_insensitive() {
        assert!(is_setup_tag("setup-v0.4.2-beta.1"));
        assert!(is_setup_tag("SETUP-V0.4.2"));
        assert!(is_setup_tag("Setup-v1.0.0"));
        assert!(is_setup_tag("  setup-V2.1.0  "));
        assert!(!is_setup_tag("v0.4.2-beta.1"));
        assert!(!is_setup_tag("setup-"));
        assert!(!is_setup_tag(""));
    }

    #[test]
    fn expiry_reminders_flag_24h_window_and_expired_records() {
        let now = 1_700_000_000i64;
        let records = vec![
            DeviceRecord {
                udid: "u-fresh".into(),
                phone_name: "Fresh".into(),
                ios: "18.2".into(),
                apple_id: "a@example.com".into(),
                release_tag: "v0.4.2-beta.1".into(),
                signed_at: now - 86_400,
                expires_at: now + 6 * 86_400,
                paid_team: false,
                pairing_injected: true,
                installed_bundle_id: Some("com.local.mistakebook.TEAM".into()),
                pairing_error: None,
                last_connection: Some("USB".into()),
                last_backup_at: None,
                last_backup_path: None,
                last_backup_sha256: None,
            },
            DeviceRecord {
                udid: "u-soon".into(),
                phone_name: "Soon".into(),
                ios: "18.2".into(),
                apple_id: "a@example.com".into(),
                release_tag: "v0.4.2-beta.1".into(),
                signed_at: now - 6 * 86_400 - 3600,
                expires_at: now + 23 * 3600,
                paid_team: false,
                pairing_injected: true,
                installed_bundle_id: None,
                pairing_error: None,
                last_connection: Some("Wi-Fi".into()),
                last_backup_at: None,
                last_backup_path: None,
                last_backup_sha256: None,
            },
            DeviceRecord {
                udid: "u-expired".into(),
                phone_name: "Expired".into(),
                ios: "18.0".into(),
                apple_id: "a@example.com".into(),
                release_tag: "v0.4.1".into(),
                signed_at: now - 8 * 86_400,
                expires_at: now - 3600,
                paid_team: false,
                pairing_injected: false,
                installed_bundle_id: None,
                pairing_error: None,
                last_connection: None,
                last_backup_at: None,
                last_backup_path: None,
                last_backup_sha256: None,
            },
        ];

        let reminders = compute_expiry_reminders(&records, now);
        assert_eq!(reminders[0].udid, "u-expired");
        assert!(reminders[0].expired);
        assert!(reminders[0].due_soon);
        assert_eq!(reminders[0].hours_remaining, 0);

        assert_eq!(reminders[1].udid, "u-soon");
        assert!(!reminders[1].expired);
        assert!(reminders[1].due_soon);
        assert_eq!(reminders[1].hours_remaining, 23);

        assert_eq!(reminders[2].udid, "u-fresh");
        assert!(!reminders[2].expired);
        assert!(!reminders[2].due_soon);
        assert_eq!(reminders[2].hours_remaining, 144);
    }
}

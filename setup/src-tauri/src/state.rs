use isideload::auth::apple_account::TwoFactorCallbackResponse;
use isideload::sideload::sideloader::Sideloader;
use isideload::util::callbacks::{ExtensionsBehaviorCallbackBox, MaxCertsCallbackBox};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, RwLock, oneshot};
use zeroize::Zeroizing;

pub const GITHUB_REPO: &str = "HuangRichy/mistake-book";
pub const BUNDLE_ID: &str = "com.local.mistakebook";
pub const KEYRING_SERVICE: &str = "com.huangrichy.mistakebook.setup";

pub const DEFAULT_ANISETTE_V3_URL: &str = isideload::anisette::remote_v3::DEFAULT_ANISETTE_V3_URL;
pub const DEFAULT_ANISETTE_NODES: &[&str] = &[
    isideload::anisette::remote_v3::DEFAULT_ANISETTE_V3_URL,
    "https://ani.sidestore.io",
    "https://anisette.nabzclan.vip",
];

static STATE_FILE_LOCK: LazyLock<StdMutex<()>> = LazyLock::new(|| StdMutex::new(()));

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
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

/// 导出用户选择的配对文件：严禁创建或修改父目录权限，仅校验绝对路径、扩展名与符号链接，并对目标文件设 0o600。
pub fn atomic_write_exported_file(path: &Path, data: &[u8]) -> Result<(), String> {
    if !path.is_absolute() {
        return Err("导出路径必须是绝对路径。".into());
    }
    let ext_ok = path
        .extension()
        .and_then(|s| s.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("plist") || ext.eq_ignore_ascii_case("mobiledevicepairing")
        });
    if !ext_ok {
        return Err("配对文件仅允许导出为 .plist 或 .mobiledevicepairing 格式。".into());
    }
    let parent = path
        .parent()
        .ok_or_else(|| "无法定位导出目录。".to_string())?;
    let parent_meta =
        std::fs::symlink_metadata(parent).map_err(|e| format!("无法访问导出目录：{e}"))?;
    if parent_meta.file_type().is_symlink() || !parent_meta.file_type().is_dir() {
        return Err("导出目录不存在或为不安全的符号链接。".into());
    }
    if let Ok(dest_meta) = std::fs::symlink_metadata(path)
        && dest_meta.file_type().is_symlink()
    {
        return Err("导出目标路径不允许为符号链接。".into());
    }

    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("pairingFile.plist");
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

fn is_disallowed_ipv4(v4: std::net::Ipv4Addr) -> bool {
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
        return match ip {
            std::net::IpAddr::V4(v4) => is_disallowed_ipv4(v4),
            std::net::IpAddr::V6(v6) => {
                let segs = v6.segments();
                let seg0 = segs[0];
                let is_nat64 = segs[0] == 0x0064
                    && segs[1] == 0xff9b
                    && segs[2] == 0
                    && segs[3] == 0
                    && segs[4] == 0
                    && segs[5] == 0;
                v6.is_loopback()
                    || v6.is_unspecified()
                    || v6.is_multicast()
                    || (seg0 & 0xfe00) == 0xfc00 // Unique local fc00::/7
                    || (seg0 & 0xffc0) == 0xfe80 // Link-local fe80::/10
                    || (seg0 & 0xffc0) == 0xfec0 // Site-local fec0::/10
                    || is_nat64 // NAT64 well-known prefix 64:ff9b::/96
                    || v6.to_ipv4_mapped().is_some_and(is_disallowed_ipv4)
                    || v6.to_ipv4().is_some_and(is_disallowed_ipv4)
            }
        };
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
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Anisette 服务器地址不允许携带查询参数（?）或锚点（#）。".into());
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
}

fn default_anisette() -> String {
    DEFAULT_ANISETTE_V3_URL.to_string()
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            github_mirror: String::new(),
            anisette_url: default_anisette(),
            update_channel: default_update_channel(),
            auto_check_updates: true,
            ignored_setup_version: None,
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

/// 在单一持久化互斥锁下原子更新指定设备的配对凭证写入状态，消除跨锁读改写丢更新 TOCTOU。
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
    #[cfg(target_os = "linux")]
    pub linux_clipboard: StdMutex<Option<arboard::Clipboard>>,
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
            #[cfg(target_os = "linux")]
            linux_clipboard: StdMutex::new(None),
        }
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
        assert!(validate_https_mirror("https://[64:ff9b::1.2.3.4]").is_err());
        assert!(validate_https_mirror("https://[fec0::1]").is_err());
    }

    #[test]
    fn anisette_url_rejects_query_fragment_and_userinfo() {
        assert!(validate_anisette_url("https://ani.example.com").is_ok());
        assert!(validate_anisette_url("http://127.0.0.1:6969").is_ok());
        assert!(validate_anisette_url("https://ani.example.com/?k=v").is_err());
        assert!(validate_anisette_url("https://ani.example.com/#x").is_err());
        assert!(validate_anisette_url("https://a:b@ani.example.com").is_err());
    }

    #[test]
    fn atomic_write_exported_file_validates_path_and_preserves_parent_mode() {
        let base = std::env::temp_dir().join(format!("mb-export-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        #[cfg(unix)]
        let parent_mode_before = {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::metadata(&base).unwrap().permissions().mode() & 0o777
        };

        assert!(atomic_write_exported_file(Path::new("relative.plist"), b"x").is_err());
        assert!(atomic_write_exported_file(&base.join("bad.txt"), b"x").is_err());
        assert!(atomic_write_exported_file(&base.join("missing/a.plist"), b"x").is_err());

        let dest = base.join("pairingFile.plist");
        atomic_write_exported_file(&dest, b"<plist/>").unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"<plist/>");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = std::fs::metadata(&dest).unwrap().permissions().mode() & 0o777;
            assert_eq!(file_mode, 0o600);
            let parent_mode_after = std::fs::metadata(&base).unwrap().permissions().mode() & 0o777;
            assert_eq!(parent_mode_after, parent_mode_before);

            let link = base.join("sym.plist");
            std::os::unix::fs::symlink(&dest, &link).unwrap();
            assert!(atomic_write_exported_file(&link, b"y").is_err());
        }

        let _ = std::fs::remove_dir_all(&base);
    }
}

use isideload::auth::apple_account::TwoFactorCallbackResponse;
use isideload::sideload::sideloader::Sideloader;
use isideload::util::callbacks::{ExtensionsBehaviorCallbackBox, MaxCertsCallbackBox};
use isideload::util::keyring_storage::KeyringStorage;
use isideload::util::storage::SideloadingStorage;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, LazyLock, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, RwLock, oneshot};
use zeroize::Zeroizing;

pub const GITHUB_REPO: &str = "HuangRichy/mistake-book";
pub const BUNDLE_ID: &str = "com.local.mistakebook";
pub const KEYRING_SERVICE: &str = "com.huangrichy.mistakebook.setup";
pub const CURRENT_ANISETTE_CACHE_SCHEMA: u32 = 2;

pub const ANISETTE_CACHE_KEYS: &[&str] = &[
    "anisette_state", // isideload 0.5.x
    "ani_state",      // isideload 0.6.x
    "ani_state_2",    // isideload 1.0.0-1.0.1
    "ani_state_3",    // isideload 1.0.2+
    isideload::anisette::remote_v3::ANISETTE_STATE_KEY,
];

pub const ANISETTE_CACHE_FILES: &[&str] = &[
    "adi.pb",
    "anisette_state",
    "ani_state",
    "ani_state_2",
    "ani_state_3",
    isideload::anisette::remote_v3::ANISETTE_STATE_KEY,
];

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
    pub minimize_to_tray: bool,
    #[serde(default)]
    pub ignored_setup_version: Option<String>,
    #[serde(default)]
    pub anisette_cache_schema: u32,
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
            minimize_to_tray: false,
            ignored_setup_version: None,
            anisette_cache_schema: CURRENT_ANISETTE_CACHE_SCHEMA,
        }
    }
}

pub fn load_settings_from_path(path: &Path) -> AppSettings {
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

pub fn load_settings() -> AppSettings {
    let _guard = STATE_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = ensure_dir("state").join("settings.json");
    load_settings_from_path(&path)
}

pub fn save_settings_to_path(path: &Path, settings: &AppSettings) -> Result<(), String> {
    let validated_mirror = validate_https_mirror(&settings.github_mirror)?;
    let validated_anisette = validate_anisette_url(&settings.anisette_url)?;
    let validated_channel = validate_update_channel(&settings.update_channel);
    let validated_ignored = settings
        .ignored_setup_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let existing_schema = std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<AppSettings>(&s).ok())
        .map(|s| s.anisette_cache_schema)
        .unwrap_or(0);
    let validated = AppSettings {
        github_mirror: validated_mirror,
        anisette_url: validated_anisette,
        update_channel: validated_channel,
        auto_check_updates: settings.auto_check_updates,
        minimize_to_tray: settings.minimize_to_tray,
        ignored_setup_version: validated_ignored,
        anisette_cache_schema: settings
            .anisette_cache_schema
            .max(existing_schema)
            .max(CURRENT_ANISETTE_CACHE_SCHEMA),
    };
    let data = serde_json::to_vec_pretty(&validated).map_err(|e| e.to_string())?;
    atomic_write_private(path, &data)
}

pub fn save_settings(settings: &AppSettings) -> Result<(), String> {
    let _guard = STATE_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let path = ensure_dir("state").join("settings.json");
    save_settings_to_path(&path, settings)
}

fn unique_static_strs(items: &[&'static str]) -> Vec<&'static str> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for &item in items {
        if seen.insert(item) {
            out.push(item);
        }
    }
    out
}

fn is_regular_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path)
        .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.file_type().is_file())
}

pub fn has_anisette_cache_with_storage(
    storage: &dyn SideloadingStorage,
    cache_roots: &[&Path],
) -> bool {
    for key in unique_static_strs(ANISETTE_CACHE_KEYS) {
        if storage.retrieve_data(key).ok().flatten().is_some()
            || storage.retrieve(key).ok().flatten().is_some()
        {
            return true;
        }
    }
    for root in cache_roots {
        for name in unique_static_strs(ANISETTE_CACHE_FILES) {
            if is_regular_file(&root.join(name)) {
                return true;
            }
        }
    }
    false
}

pub fn has_anisette_cache() -> bool {
    let storage = KeyringStorage::new(KEYRING_SERVICE.to_string());
    let base = data_dir();
    let sub = base.join("anisette");
    has_anisette_cache_with_storage(&storage, &[base.as_path(), sub.as_path()])
}

pub fn reset_anisette_cache_with_storage(
    storage: &dyn SideloadingStorage,
    cache_roots: &[&Path],
) -> Result<usize, String> {
    let mut removed = 0usize;
    let mut first_err: Option<String> = None;

    for key in unique_static_strs(ANISETTE_CACHE_KEYS) {
        match storage.delete(key) {
            Ok(true) => removed += 1,
            Ok(false) => {}
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(format!("清理钥匙串缓存键 {key} 失败：{e}"));
                }
            }
        }
    }

    for root in cache_roots {
        for name in unique_static_strs(ANISETTE_CACHE_FILES) {
            let candidate = root.join(name);
            if is_regular_file(&candidate) {
                match std::fs::remove_file(&candidate) {
                    Ok(()) => removed += 1,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => {
                        if first_err.is_none() {
                            first_err = Some(format!("清理缓存文件 {name} 失败：{e}"));
                        }
                    }
                }
            }
        }
    }

    if let Some(err) = first_err {
        Err(err)
    } else {
        Ok(removed)
    }
}

pub fn reset_anisette_cache() -> Result<usize, String> {
    let storage = KeyringStorage::new(KEYRING_SERVICE.to_string());
    let base = data_dir();
    let sub = base.join("anisette");
    reset_anisette_cache_with_storage(&storage, &[base.as_path(), sub.as_path()])
}

pub fn migrate_anisette_cache_schema_in_dir(
    state_dir: &Path,
    storage: &dyn SideloadingStorage,
    cache_roots: &[&Path],
) -> Result<bool, String> {
    let _guard = STATE_FILE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let settings_path = state_dir.join("settings.json");
    let devices_path = state_dir.join("devices.json");
    let has_local_data = settings_path.exists()
        || devices_path.exists()
        || has_anisette_cache_with_storage(storage, cache_roots);
    if !has_local_data {
        return Ok(false);
    }

    let mut settings: AppSettings = if settings_path.exists() {
        std::fs::read_to_string(&settings_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(AppSettings {
                anisette_cache_schema: 0,
                ..AppSettings::default()
            })
    } else {
        AppSettings {
            anisette_cache_schema: 0,
            ..AppSettings::default()
        }
    };

    if settings.anisette_cache_schema >= CURRENT_ANISETTE_CACHE_SCHEMA {
        return Ok(false);
    }

    let _ = reset_anisette_cache_with_storage(storage, cache_roots)?;
    settings.anisette_cache_schema = CURRENT_ANISETTE_CACHE_SCHEMA;
    let data = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
    atomic_write_private(&settings_path, &data)?;
    Ok(true)
}

pub fn run_anisette_schema_migration_if_needed() -> bool {
    let state_dir = ensure_dir("state");
    let base = data_dir();
    let sub = base.join("anisette");
    let storage = KeyringStorage::new(KEYRING_SERVICE.to_string());
    match migrate_anisette_cache_schema_in_dir(
        &state_dir,
        &storage,
        &[base.as_path(), sub.as_path()],
    ) {
        Ok(migrated) => {
            if migrated {
                log::info!(
                    "Migrated Anisette cache schema to v{CURRENT_ANISETTE_CACHE_SCHEMA} and cleared stale cache."
                );
            }
            migrated
        }
        Err(e) => {
            log::warn!("Anisette cache schema migration warning: {e}");
            false
        }
    }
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
    Clearing,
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
    pub minimize_to_tray: AtomicBool,
    pub is_exiting: AtomicBool,
    #[cfg(target_os = "linux")]
    pub linux_clipboard: StdMutex<Option<arboard::Clipboard>>,
}

impl AppState {
    pub fn with_minimize_to_tray(minimize_to_tray: bool) -> Self {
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
            minimize_to_tray: AtomicBool::new(minimize_to_tray),
            is_exiting: AtomicBool::new(false),
            #[cfg(target_os = "linux")]
            linux_clipboard: StdMutex::new(None),
        }
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub fn new() -> Self {
        Self::with_minimize_to_tray(false)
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

    #[test]
    fn reset_anisette_cache_clears_legacy_and_current_only() {
        use isideload::util::storage::InMemoryStorage;

        let base = std::env::temp_dir().join(format!("mb-ani-reset-{}", uuid::Uuid::new_v4()));
        let ani_sub = base.join("anisette");
        let state_dir = base.join("state");
        let pairing_dir = base.join("pairing");
        std::fs::create_dir_all(&ani_sub).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&pairing_dir).unwrap();

        let storage = InMemoryStorage::new();
        for key in ["anisette_state", "ani_state", "ani_state_2", "ani_state_3"] {
            storage.store_data(key, b"stale").unwrap();
        }
        storage.store("abc123/key", "keep-cert-key").unwrap();

        std::fs::write(base.join("adi.pb"), b"old-adi").unwrap();
        std::fs::write(ani_sub.join("adi.pb"), b"old-adi-sub").unwrap();
        let settings_path = state_dir.join("settings.json");
        let devices_path = state_dir.join("devices.json");
        let pairing_path = pairing_dir.join("pairingFile.plist");
        std::fs::write(&settings_path, b"{}").unwrap();
        std::fs::write(&devices_path, b"[]").unwrap();
        std::fs::write(&pairing_path, b"<plist/>").unwrap();

        assert!(has_anisette_cache_with_storage(
            &storage,
            &[base.as_path(), ani_sub.as_path()]
        ));
        let removed =
            reset_anisette_cache_with_storage(&storage, &[base.as_path(), ani_sub.as_path()])
                .unwrap();
        assert!(removed >= 6);
        assert!(!has_anisette_cache_with_storage(
            &storage,
            &[base.as_path(), ani_sub.as_path()]
        ));
        assert_eq!(
            storage.retrieve("abc123/key").unwrap().as_deref(),
            Some("keep-cert-key")
        );
        assert!(settings_path.exists());
        assert!(devices_path.exists());
        assert!(pairing_path.exists());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn anisette_cache_schema_migration_runs_once() {
        use isideload::util::storage::InMemoryStorage;

        let base = std::env::temp_dir().join(format!("mb-ani-mig-{}", uuid::Uuid::new_v4()));
        let state_dir = base.join("state");
        std::fs::create_dir_all(&state_dir).unwrap();
        // Legacy settings without anisette_cache_schema
        std::fs::write(
            state_dir.join("settings.json"),
            r#"{"github_mirror":"","anisette_url":"https://ani.iloader.app"}"#,
        )
        .unwrap();
        let storage = InMemoryStorage::new();
        storage.store_data("anisette_state", b"legacy").unwrap();
        std::fs::write(base.join("adi.pb"), b"legacy-adi").unwrap();

        let first =
            migrate_anisette_cache_schema_in_dir(&state_dir, &storage, &[base.as_path()]).unwrap();
        assert!(first, "first migration from schema 0 must clear cache");
        assert!(!has_anisette_cache_with_storage(
            &storage,
            &[base.as_path()]
        ));
        let saved: AppSettings = serde_json::from_str(
            &std::fs::read_to_string(state_dir.join("settings.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(saved.anisette_cache_schema, CURRENT_ANISETTE_CACHE_SCHEMA);

        // New cache written after migration must NOT be wiped on subsequent runs
        storage.store_data("ani_state_3", b"fresh").unwrap();
        let second =
            migrate_anisette_cache_schema_in_dir(&state_dir, &storage, &[base.as_path()]).unwrap();
        assert!(!second, "second run must be a no-op");
        assert!(
            storage.retrieve_data("ani_state_3").unwrap().as_deref() == Some(b"fresh".as_slice())
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn capabilities_allowlist_permits_official_links_and_blocks_others() {
        let raw = include_str!("../capabilities/default.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();
        let perms = parsed["permissions"].as_array().unwrap();
        let opener = perms
            .iter()
            .find(|p| p.get("identifier").and_then(|v| v.as_str()) == Some("opener:allow-open-url"))
            .expect("opener:allow-open-url permission must exist");
        let urls: Vec<&str> = opener["allow"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|e| e.get("url").and_then(|v| v.as_str()))
            .collect();

        let is_allowed = |candidate: &str| {
            urls.iter().any(|pat| {
                if let Some(prefix) = pat.strip_suffix("/**") {
                    candidate
                        .strip_prefix(prefix)
                        .is_some_and(|rest| rest.starts_with('/'))
                } else if let Some(prefix) = pat.strip_suffix("/*") {
                    candidate
                        .strip_prefix(prefix)
                        .and_then(|rest| rest.strip_prefix('/'))
                        .is_some_and(|seg| !seg.is_empty() && !seg.contains('/'))
                } else {
                    candidate == *pat
                }
            })
        };

        assert!(is_allowed("https://apps.microsoft.com/detail/9np83lwlpz9k"));
        assert!(is_allowed("https://www.apple.com/itunes/download/win64"));
        assert!(is_allowed(
            "https://github.com/HuangRichy/mistake-book/releases"
        ));
        assert!(is_allowed(
            "https://github.com/HuangRichy/mistake-book/releases/latest"
        ));
        assert!(is_allowed(
            "https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.3"
        ));
        assert!(is_allowed(
            "https://github.com/HuangRichy/mistake-book/releases/tag/setup-v0.4.3"
        ));
        assert!(is_allowed(
            "https://github.com/HuangRichy/mistake-book/releases/download/v0.4.3/MistakeBook-Setup-v0.4.3-Windows-x64-setup.exe"
        ));
        assert!(is_allowed(
            "https://github.com/HuangRichy/mistake-book/releases/download/setup-v0.4.3/MistakeBook-Setup-v0.4.3-macOS-universal.dmg"
        ));
        assert!(is_allowed(
            "https://github.com/HuangRichy/mistake-book/releases/expanded_assets/v0.4.3"
        ));

        assert!(!is_allowed("https://evil.example.com/"));
        assert!(!is_allowed("file:///etc/passwd"));
        assert!(!is_allowed("javascript:alert(1)"));
        assert!(!is_allowed(
            "https://github.com/other/repo/releases/tag/v1.0.0"
        ));
        assert!(!is_allowed(
            "https://github.com/HuangRichy/mistake-book/releases-evil/foo"
        ));
        assert!(!is_allowed(
            "http://github.com/HuangRichy/mistake-book/releases/latest"
        ));
    }

    #[test]
    fn legacy_settings_without_minimize_to_tray_defaults_to_false() {
        assert!(!AppSettings::default().minimize_to_tray);

        let legacy_json = r#"{"github_mirror":"","anisette_url":"https://ani.iloader.app","update_channel":"stable","auto_check_updates":true}"#;
        let parsed: AppSettings = serde_json::from_str(legacy_json).unwrap();
        assert!(!parsed.minimize_to_tray);

        let base = std::env::temp_dir().join(format!("mb-tray-legacy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let settings_path = base.join("settings.json");
        std::fs::write(&settings_path, legacy_json).unwrap();
        let loaded = load_settings_from_path(&settings_path);
        assert!(!loaded.minimize_to_tray);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn minimize_to_tray_persists_round_trip() {
        let base = std::env::temp_dir().join(format!("mb-tray-rw-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let settings_path = base.join("settings.json");

        let enabled = AppSettings {
            minimize_to_tray: true,
            ..AppSettings::default()
        };
        save_settings_to_path(&settings_path, &enabled).unwrap();
        assert!(load_settings_from_path(&settings_path).minimize_to_tray);

        let disabled = AppSettings {
            minimize_to_tray: false,
            ..enabled
        };
        save_settings_to_path(&settings_path, &disabled).unwrap();
        assert!(!load_settings_from_path(&settings_path).minimize_to_tray);

        let _ = std::fs::remove_dir_all(&base);
    }
}

use crate::pairing::{
    AFC_IO_TIMEOUT, RPC_TIMEOUT, is_lookup_failed, open_sandbox_afc,
    resolve_installed_mistakebook_bundle_id,
};
use crate::state::{atomic_write_private, data_dir, update_record_backup};
use idevice::afc::opcode::AfcFopenMode;
use idevice::provider::IdeviceProvider;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const SANDBOX_AUTOBACKUP_DIR: &str = "/Documents/AutoBackup";
pub const SANDBOX_BACKUP_META_PATH: &str = "/Documents/AutoBackup/backup-meta.json";
pub const SANDBOX_LATEST_BACKUP_PATH: &str = "/Documents/AutoBackup/latest-backup.zip";
pub const SANDBOX_PENDING_RESTORE_PATH: &str = "/Documents/AutoBackup/pending-restore.zip";
const SANDBOX_PENDING_RESTORE_TMP_PATH: &str = "/Documents/AutoBackup/pending-restore.zip.tmp";

pub const MAX_RETAINED_BACKUPS: usize = 10;
pub const MAX_BACKUP_ZIP_BYTES: u64 = 512 * 1024 * 1024;
const MAX_BACKUP_META_BYTES: usize = 256 * 1024;
const BACKUP_TRANSFER_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupMeta {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(alias = "createdAt")]
    pub created_at: i64,
    pub sha256: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default, alias = "questionCount")]
    pub question_count: Option<u64>,
    #[serde(default, alias = "appVersion")]
    pub app_version: Option<String>,
    #[serde(default, alias = "deviceName")]
    pub device_name: Option<String>,
}

fn default_schema_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalBackupEntry {
    pub id: String,
    pub device_name: String,
    pub file_name: String,
    pub path: String,
    pub created_at: i64,
    pub size: u64,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub question_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutoBackupPullResult {
    /// `"skipped_missing"` | `"up_to_date"` | `"pulled"`
    pub status: String,
    pub udid: String,
    pub device_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup: Option<LocalBackupEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushRestoreResult {
    pub udid: String,
    pub bundle_id: String,
    pub sandbox_path: String,
    pub size: u64,
    pub sha256: String,
}

/// Sanitizes an iPhone display name into a safe cross-platform directory name.
pub fn sanitize_device_dir_name(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ', '_']);
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return "iPhone".to_string();
    }
    let truncated: String = trimmed.chars().take(64).collect();
    let upper = truncated.to_ascii_uppercase();
    let reserved = matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if reserved {
        format!("_{truncated}")
    } else {
        truncated
    }
}

/// Returns `Documents/MistakeBook Backups` (with fallback into the setup data directory).
pub fn backup_root_dir() -> PathBuf {
    directories::UserDirs::new()
        .and_then(|u| u.document_dir().map(Path::to_path_buf))
        .map(|d| d.join("MistakeBook Backups"))
        .unwrap_or_else(|| data_dir().join("Backups"))
}

fn is_valid_sha256_hex(s: &str) -> bool {
    let t = s.trim();
    t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit())
}

fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn verify_backup_zip_bytes(
    bytes: &[u8],
    expected_sha256: &str,
    expected_size: u64,
) -> Result<String, String> {
    if bytes.is_empty() || bytes.len() as u64 > MAX_BACKUP_ZIP_BYTES {
        return Err("备份文件体积异常，已中止归档。".into());
    }
    if bytes.len() < 4 || &bytes[..4] != b"PK\x03\x04" {
        return Err("备份文件不是有效的 ZIP 归档，已中止。".into());
    }
    if expected_size > 0 && bytes.len() as u64 != expected_size {
        return Err(format!(
            "备份文件体积不匹配（预期 {expected_size} 字节，实际 {} 字节）。",
            bytes.len()
        ));
    }
    let clean_expected = expected_sha256.trim();
    if !is_valid_sha256_hex(clean_expected) {
        return Err("备份元数据缺少合法的 SHA-256 校验值，已拒绝归档。".into());
    }
    let actual = compute_sha256_hex(bytes);
    if !actual.eq_ignore_ascii_case(clean_expected) {
        return Err("备份文件 SHA-256 校验失败，已丢弃。".into());
    }
    Ok(actual)
}

fn sidecar_path_for_zip(zip_path: &Path) -> PathBuf {
    let stem = zip_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("backup");
    zip_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!("{stem}.meta.json"))
}

fn read_backup_entries_in_device_dir(dir: &Path, device_name: &str) -> Vec<LocalBackupEntry> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    for item in rd.flatten() {
        let path = item.path();
        if !path.is_file() {
            continue;
        }
        let ext_ok = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("zip"));
        if !ext_ok {
            continue;
        }
        let file_name = match path.file_name().and_then(|s| s.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        let sidecar = sidecar_path_for_zip(&path);
        if let Ok(text) = std::fs::read_to_string(&sidecar)
            && let Ok(entry) = serde_json::from_str::<LocalBackupEntry>(&text)
        {
            entries.push(entry);
            continue;
        }
        let meta = std::fs::metadata(&path).ok();
        let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let created_at = meta
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        entries.push(LocalBackupEntry {
            id: format!("{device_name}/{file_name}"),
            device_name: device_name.to_string(),
            file_name,
            path: path.to_string_lossy().to_string(),
            created_at,
            size,
            sha256: String::new(),
            question_count: None,
            app_version: None,
        });
    }
    entries.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.file_name.cmp(&a.file_name))
    });
    entries
}

/// Retains only the newest `keep` backups in `dir`, deleting older `.zip` and `.meta.json` files.
pub fn prune_backups_in_dir(dir: &Path, keep: usize) -> Result<usize, String> {
    let dir_name = dir.file_name().and_then(|s| s.to_str()).unwrap_or("iPhone");
    let entries = read_backup_entries_in_device_dir(dir, dir_name);
    if entries.len() <= keep {
        return Ok(0);
    }
    let mut removed = 0usize;
    for entry in entries.into_iter().skip(keep) {
        let zip_path = PathBuf::from(&entry.path);
        let sidecar = sidecar_path_for_zip(&zip_path);
        if zip_path.exists() {
            std::fs::remove_file(&zip_path).map_err(|e| format!("清理旧备份失败：{e}"))?;
            removed += 1;
        }
        if sidecar.exists() {
            let _ = std::fs::remove_file(&sidecar);
        }
    }
    Ok(removed)
}

/// Verifies backup bytes against `meta`, archives them under `root/<SanitizedDeviceName>/`,
/// writes the `.meta.json` sidecar atomically, and enforces rolling retention of 10 backups.
pub fn archive_verified_backup(
    root: &Path,
    device_name: &str,
    zip_bytes: &[u8],
    meta: &BackupMeta,
) -> Result<LocalBackupEntry, String> {
    let verified_sha = verify_backup_zip_bytes(zip_bytes, &meta.sha256, meta.size)?;
    let safe_dir = sanitize_device_dir_name(device_name);
    let device_dir = root.join(&safe_dir);
    std::fs::create_dir_all(&device_dir).map_err(|e| format!("创建备份目录失败：{e}"))?;

    let short_sha = &verified_sha[..8];
    let file_name = format!("backup-{}-{short_sha}.zip", meta.created_at.max(0));
    let zip_path = device_dir.join(&file_name);
    let sidecar_path = sidecar_path_for_zip(&zip_path);

    atomic_write_private(&zip_path, zip_bytes)?;

    let entry = LocalBackupEntry {
        id: format!("{safe_dir}/{file_name}"),
        device_name: safe_dir,
        file_name,
        path: zip_path.to_string_lossy().to_string(),
        created_at: meta.created_at,
        size: zip_bytes.len() as u64,
        sha256: verified_sha,
        question_count: meta.question_count,
        app_version: meta.app_version.clone(),
    };
    let meta_json = serde_json::to_vec_pretty(&entry).map_err(|e| e.to_string())?;
    atomic_write_private(&sidecar_path, &meta_json)?;

    prune_backups_in_dir(&device_dir, MAX_RETAINED_BACKUPS)?;
    Ok(entry)
}

/// Lists locally archived backups across all devices (or filtered by device name).
pub fn list_local_backups(
    root: Option<&Path>,
    device_filter: Option<&str>,
) -> Vec<LocalBackupEntry> {
    let base = root.map(Path::to_path_buf).unwrap_or_else(backup_root_dir);
    let Ok(rd) = std::fs::read_dir(&base) else {
        return Vec::new();
    };
    let normalized_filter = device_filter
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_device_dir_name);

    let mut all = Vec::new();
    for item in rd.flatten() {
        let dir = item.path();
        if !dir.is_dir() {
            continue;
        }
        let dir_name = match dir.file_name().and_then(|s| s.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        if let Some(ref filter) = normalized_filter
            && !dir_name.eq_ignore_ascii_case(filter)
        {
            continue;
        }
        all.extend(read_backup_entries_in_device_dir(&dir, &dir_name));
    }
    all.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| b.file_name.cmp(&a.file_name))
    });
    all
}

fn is_silent_missing_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    is_lookup_failed(err)
        || lower.contains("not found")
        || lower.contains("no such file")
        || lower.contains("objectnotfound")
        || lower.contains("livecontainer")
        || lower.contains("invalidservice")
        || lower.contains("missingcontainer")
        || lower.contains("container")
}

/// Silently attempts to pull `/Documents/AutoBackup/backup-meta.json` and `latest-backup.zip`
/// from `com.local.mistakebook*`. If the app or container (or LiveContainer) is absent or has
/// no auto-backup yet, returns `Ok(status: "skipped_missing")` with zero errors.
pub async fn try_pull_auto_backup(
    provider: &dyn IdeviceProvider,
    udid: &str,
    device_name: &str,
    bundle_id_hint: Option<&str>,
    preferred_team_id: Option<&str>,
    root_override: Option<&Path>,
) -> Result<AutoBackupPullResult, String> {
    let skipped = || AutoBackupPullResult {
        status: "skipped_missing".to_string(),
        udid: udid.to_string(),
        device_name: device_name.to_string(),
        backup: None,
    };

    let bundle_id = match bundle_id_hint.map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => b.to_string(),
        None => match resolve_installed_mistakebook_bundle_id(provider, preferred_team_id).await {
            Ok(b) => b,
            Err(e) => {
                log::debug!("Auto-backup silent skip for {udid} (bundle lookup): {e}");
                return Ok(skipped());
            }
        },
    };

    let mut afc = match open_sandbox_afc(provider, &bundle_id).await {
        Ok(c) => c,
        Err(e) => {
            if is_silent_missing_error(&e) {
                log::debug!("Auto-backup silent skip for {udid} (container missing): {e}");
                return Ok(skipped());
            }
            log::debug!("Auto-backup silent skip for {udid} (house arrest unavailable): {e}");
            return Ok(skipped());
        }
    };

    let meta_bytes = match tokio::time::timeout(
        RPC_TIMEOUT,
        afc.open(SANDBOX_BACKUP_META_PATH, AfcFopenMode::RdOnly),
    )
    .await
    {
        Ok(Ok(mut file)) => {
            let res = tokio::time::timeout(AFC_IO_TIMEOUT, file.read_entire()).await;
            let _ = tokio::time::timeout(RPC_TIMEOUT, file.close()).await;
            match res {
                Ok(Ok(bytes)) if bytes.len() <= MAX_BACKUP_META_BYTES => bytes,
                _ => return Ok(skipped()),
            }
        }
        _ => return Ok(skipped()),
    };

    let Ok(meta) = serde_json::from_slice::<BackupMeta>(&meta_bytes) else {
        log::debug!("Auto-backup silent skip for {udid}: malformed backup-meta.json");
        return Ok(skipped());
    };
    if !is_valid_sha256_hex(&meta.sha256) {
        log::debug!("Auto-backup silent skip for {udid}: invalid sha256 in backup-meta.json");
        return Ok(skipped());
    }

    let root = root_override
        .map(Path::to_path_buf)
        .unwrap_or_else(backup_root_dir);
    let safe_dir = sanitize_device_dir_name(device_name);
    let existing = list_local_backups(Some(&root), Some(&safe_dir));
    if let Some(latest) = existing.first()
        && (latest.sha256.eq_ignore_ascii_case(meta.sha256.trim())
            || (latest.created_at >= meta.created_at && !latest.sha256.is_empty()))
    {
        return Ok(AutoBackupPullResult {
            status: "up_to_date".to_string(),
            udid: udid.to_string(),
            device_name: safe_dir,
            backup: Some(latest.clone()),
        });
    }

    let zip_bytes = match tokio::time::timeout(
        RPC_TIMEOUT,
        afc.open(SANDBOX_LATEST_BACKUP_PATH, AfcFopenMode::RdOnly),
    )
    .await
    {
        Ok(Ok(mut file)) => {
            let res = tokio::time::timeout(BACKUP_TRANSFER_TIMEOUT, file.read_entire()).await;
            let _ = tokio::time::timeout(RPC_TIMEOUT, file.close()).await;
            match res {
                Ok(Ok(bytes)) => bytes,
                Ok(Err(e)) => return Err(format!("拉取自动备份失败：{e}")),
                Err(_) => return Err("拉取自动备份超时，请检查设备连接后重试。".into()),
            }
        }
        _ => return Ok(skipped()),
    };

    let entry = archive_verified_backup(&root, device_name, &zip_bytes, &meta)?;
    let _ = update_record_backup(udid, entry.created_at, &entry.path, &entry.sha256);

    Ok(AutoBackupPullResult {
        status: "pulled".to_string(),
        udid: udid.to_string(),
        device_name: entry.device_name.clone(),
        backup: Some(entry),
    })
}

fn read_and_validate_local_backup_zip(path: &Path) -> Result<(Vec<u8>, String), String> {
    let meta =
        std::fs::metadata(path).map_err(|_| format!("找不到本地备份文件：{}", path.display()))?;
    if !meta.is_file() {
        return Err("所选备份路径不是普通文件。".into());
    }
    let len = meta.len();
    if !(4..=MAX_BACKUP_ZIP_BYTES).contains(&len) {
        return Err("本地备份文件体积异常（空文件或超过 512 MB）。".into());
    }
    let mut file = std::fs::File::open(path).map_err(|e| format!("无法打开本地备份文件：{e}"))?;
    let mut bytes = Vec::with_capacity(len.min(64 * 1024 * 1024) as usize);
    file.read_to_end(&mut bytes)
        .map_err(|e| format!("读取本地备份文件失败：{e}"))?;
    if bytes.len() < 4 || &bytes[..4] != b"PK\x03\x04" {
        return Err("所选文件不是有效的 MistakeBook ZIP 备份包。".into());
    }
    let sha = compute_sha256_hex(&bytes);
    Ok((bytes, sha))
}

/// Atomically pushes a local backup ZIP into the device's `/Documents/AutoBackup/pending-restore.zip`.
pub async fn push_backup_to_device(
    provider: &dyn IdeviceProvider,
    udid: &str,
    bundle_id_hint: Option<&str>,
    preferred_team_id: Option<&str>,
    backup_path: &Path,
) -> Result<PushRestoreResult, String> {
    let backup_path_buf = backup_path.to_path_buf();
    let (zip_bytes, sha256) =
        tokio::task::spawn_blocking(move || read_and_validate_local_backup_zip(&backup_path_buf))
            .await
            .map_err(|e| e.to_string())??;

    let bundle_id = match bundle_id_hint.map(str::trim).filter(|s| !s.is_empty()) {
        Some(b) => b.to_string(),
        None => resolve_installed_mistakebook_bundle_id(provider, preferred_team_id).await?,
    };

    let mut afc = open_sandbox_afc(provider, &bundle_id).await?;
    let _ = tokio::time::timeout(RPC_TIMEOUT, afc.mk_dir(SANDBOX_AUTOBACKUP_DIR)).await;

    let mut remote_file = tokio::time::timeout(
        RPC_TIMEOUT,
        afc.open(SANDBOX_PENDING_RESTORE_TMP_PATH, AfcFopenMode::Wr),
    )
    .await
    .map_err(|_| "在沙盒内创建临时恢复文件超时。".to_string())?
    .map_err(|e| format!("在沙盒内创建临时恢复文件失败：{e}"))?;

    if let Err(e) = tokio::time::timeout(
        BACKUP_TRANSFER_TIMEOUT,
        remote_file.write_entire(&zip_bytes),
    )
    .await
    .map_err(|_| "上传备份包到 iPhone 超时。".to_string())
    .and_then(|r| r.map_err(|e| format!("上传备份包到 iPhone 失败：{e}")))
    {
        let _ = tokio::time::timeout(RPC_TIMEOUT, remote_file.close()).await;
        let _ =
            tokio::time::timeout(RPC_TIMEOUT, afc.remove(SANDBOX_PENDING_RESTORE_TMP_PATH)).await;
        return Err(e);
    }

    tokio::time::timeout(RPC_TIMEOUT, remote_file.close())
        .await
        .map_err(|_| "关闭沙盒恢复文件句柄超时。".to_string())?
        .map_err(|e| format!("关闭沙盒恢复文件句柄失败：{e}"))?;

    if let Err(e) = tokio::time::timeout(
        RPC_TIMEOUT,
        afc.rename(
            SANDBOX_PENDING_RESTORE_TMP_PATH,
            SANDBOX_PENDING_RESTORE_PATH,
        ),
    )
    .await
    .map_err(|_| "原子替换 pending-restore.zip 超时。".to_string())
    .and_then(|r| r.map_err(|e| format!("原子替换 pending-restore.zip 失败：{e}")))
    {
        let _ =
            tokio::time::timeout(RPC_TIMEOUT, afc.remove(SANDBOX_PENDING_RESTORE_TMP_PATH)).await;
        return Err(e);
    }

    Ok(PushRestoreResult {
        udid: udid.to_string(),
        bundle_id,
        sandbox_path: SANDBOX_PENDING_RESTORE_PATH.to_string(),
        size: zip_bytes.len() as u64,
        sha256,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_zip(payload: u8) -> Vec<u8> {
        let mut bytes = vec![0x50u8, 0x4B, 0x03, 0x04];
        bytes.resize(128, payload);
        bytes
    }

    #[test]
    fn sanitize_device_dir_name_handles_traversal_and_reserved_names() {
        assert_eq!(sanitize_device_dir_name("Richy's iPhone"), "Richy's iPhone");
        assert_eq!(
            sanitize_device_dir_name("../../evil"),
            ".._.._evil".trim_matches(['.', ' ', '_'])
        );
        assert_eq!(sanitize_device_dir_name("   "), "iPhone");
        assert_eq!(sanitize_device_dir_name("CON"), "_CON");
        assert_eq!(sanitize_device_dir_name("a:b/c\\d*e?f"), "a_b_c_d_e_f");
    }

    #[test]
    fn archive_verified_backup_enforces_sha256_and_rolling_retention_of_10() {
        let root = std::env::temp_dir().join(format!("mb_backup_test_{}", uuid::Uuid::new_v4()));
        let _ = std::fs::remove_dir_all(&root);

        // Wrong SHA-256 fails closed
        let bad_zip = fake_zip(1);
        let bad_meta = BackupMeta {
            schema_version: 1,
            created_at: 1000,
            sha256: "0".repeat(64),
            size: bad_zip.len() as u64,
            question_count: Some(5),
            app_version: Some("0.4.2-beta.1".into()),
            device_name: Some("Test iPhone".into()),
        };
        assert!(archive_verified_backup(&root, "Test iPhone", &bad_zip, &bad_meta).is_err());

        // Archive 13 valid backups; only the latest 10 should remain
        for i in 1..=13u8 {
            let zip = fake_zip(i);
            let sha = compute_sha256_hex(&zip);
            let meta = BackupMeta {
                schema_version: 1,
                created_at: 1_700_000_000 + i64::from(i) * 60,
                sha256: sha,
                size: zip.len() as u64,
                question_count: Some(u64::from(i) * 10),
                app_version: Some("0.4.2-beta.1".into()),
                device_name: Some("Test iPhone".into()),
            };
            archive_verified_backup(&root, "Test iPhone", &zip, &meta).unwrap();
        }

        let listed = list_local_backups(Some(&root), Some("Test iPhone"));
        assert_eq!(listed.len(), MAX_RETAINED_BACKUPS);
        assert_eq!(listed[0].created_at, 1_700_000_000 + 13 * 60);
        assert_eq!(listed[9].created_at, 1_700_000_000 + 4 * 60);

        let device_dir = root.join("Test iPhone");
        let zip_count = std::fs::read_dir(&device_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x == "zip"))
            .count();
        let meta_count = std::fs::read_dir(&device_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().to_string_lossy().ends_with(".meta.json"))
            .count();
        assert_eq!(zip_count, 10);
        assert_eq!(meta_count, 10);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_and_validate_local_backup_zip_rejects_non_zip() {
        let tmp = std::env::temp_dir().join(format!("mb_bad_backup_{}.zip", uuid::Uuid::new_v4()));
        std::fs::write(&tmp, b"not a zip archive").unwrap();
        assert!(read_and_validate_local_backup_zip(&tmp).is_err());

        let good = fake_zip(7);
        std::fs::write(&tmp, &good).unwrap();
        let (bytes, sha) = read_and_validate_local_backup_zip(&tmp).unwrap();
        assert_eq!(bytes.len(), good.len());
        assert_eq!(sha.len(), 64);

        let _ = std::fs::remove_file(&tmp);
    }
}

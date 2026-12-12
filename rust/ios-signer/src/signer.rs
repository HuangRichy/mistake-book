use crate::auth::{APPLE_API_TIMEOUT, ActiveAuthOp, OpGuard, SIGNER_STATE, humanize_apple_error};
use crate::ipa::{
    IpaInspectionInfo, MAX_LOCAL_IPA_BYTES, extract_ipa_streaming, inspect_ipa,
    strip_team_id_suffix, validate_single_normal_component,
};
use crate::loopback::{install_signed_bundle_over_loopback, resolve_device_identity};
use isideload::dev::devices::DevicesApi;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_IPA_BYTES: u64 = 512 * 1024 * 1024;
const SIGN_TIMEOUT_SECS: u64 = 300;
const PREPARED_SUBDIR: &str = "prepared";
const MANIFEST_FILENAME: &str = "manifest.json";

fn cleanup_stale_work_dirs(cache_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with("work-")
            || name_str.starts_with("staging-")
            || name_str.starts_with("local-ipa-")
        {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if self.0.exists() {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedPackageInfo {
    pub version: String,
    pub bundle_id: String,
    pub team_id: String,
    pub team_name: String,
    pub prepared_at: i64,
    pub expires_at: Option<i64>,
    pub source_sha256: String,
    pub app_dir_name: String,
    pub bundle_digest: String,
    #[serde(default)]
    pub removed_extensions: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum LocalIpaInstallOutcome {
    #[serde(rename_all = "camelCase")]
    SelfPrepared {
        prepared_info: PreparedPackageInfo,
        inspection: IpaInspectionInfo,
    },
    #[serde(rename_all = "camelCase")]
    ThirdPartyInstalled {
        app_name: String,
        original_bundle_id: String,
        signed_bundle_id: String,
        version: String,
        build_number: String,
        team_id: String,
        team_name: String,
        removed_extensions: bool,
        installed_at: i64,
        expires_at: Option<i64>,
    },
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn normalize_sha256_hex(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let hex_part = trimmed
        .strip_prefix("sha256:")
        .or_else(|| trimmed.strip_prefix("SHA256:"))
        .unwrap_or(trimmed)
        .trim();
    if hex_part.len() == 64 && hex_part.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(hex_part.to_ascii_lowercase())
    } else {
        None
    }
}

fn validate_and_hash_ipa(
    path: &Path,
    expected_sha256: Option<&str>,
    max_bytes: u64,
) -> Result<String, String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("无法访问待签名安装包 {}：{e}", path.display()))?;
    if !meta.is_file() {
        return Err("待签名安装包路径不是有效文件。".into());
    }
    let len = meta.len();
    if len == 0 {
        return Err("待签名安装包为空，请重新下载。".into());
    }
    if len > max_bytes {
        let limit_mb = max_bytes / (1024 * 1024);
        return Err(format!("待签名安装包体积超过 {limit_mb} MB 安全上限，已拒绝处理。"));
    }

    let mut file = std::fs::File::open(path).map_err(|e| format!("打开安装包失败：{e}"))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .map_err(|_| "安装包文件过小或已损坏（无法读取 ZIP 文件头）。".to_string())?;
    if magic != [0x50, 0x4B, 0x03, 0x04] {
        return Err("安装包不是有效的 IPA/ZIP 压缩包（文件头魔数校验失败）。".into());
    }

    let mut hasher = Sha256::new();
    hasher.update(magic);
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取安装包失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let actual = hex::encode(hasher.finalize());

    if let Some(expected_raw) = expected_sha256.filter(|s| !s.trim().is_empty()) {
        let expected = normalize_sha256_hex(Some(expected_raw))
            .ok_or_else(|| "传入的官方 SHA-256 格式无效，已中止签名。".to_string())?;
        if !actual.eq_ignore_ascii_case(&expected) {
            return Err("安装包 SHA-256 与官方校验值不匹配，可能被篡改或下载损坏，已中止签名。".into());
        }
    }

    Ok(actual)
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst)
        .map_err(|e| format!("创建目标目录 {} 失败：{e}", dst.display()))?;
    let entries = std::fs::read_dir(src)
        .map_err(|e| format!("读取目录 {} 失败：{e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("遍历目录项失败：{e}"))?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        let file_type = entry
            .file_type()
            .map_err(|e| format!("读取文件类型失败：{e}"))?;
        if file_type.is_symlink() {
            #[cfg(unix)]
            {
                let link_target = std::fs::read_link(&src_path)
                    .map_err(|e| format!("读取符号链接失败：{e}"))?;
                std::os::unix::fs::symlink(&link_target, &dst_path)
                    .map_err(|e| format!("创建符号链接失败：{e}"))?;
            }
            #[cfg(not(unix))]
            {
                std::fs::copy(&src_path, &dst_path)
                    .map_err(|e| format!("复制链接目标失败：{e}"))?;
            }
        } else if file_type.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            std::fs::copy(&src_path, &dst_path)
                .map_err(|e| format!("复制文件 {} 失败：{e}", src_path.display()))?;
        }
    }
    Ok(())
}

fn remove_extension_dirs(app_dir: &Path) -> Result<(), String> {
    for subdir in ["PlugIns", "Extensions", "Watch"] {
        let dir = app_dir.join(subdir);
        if dir.exists() {
            std::fs::remove_dir_all(&dir)
                .map_err(|e| format!("移除应用扩展目录 {} 失败：{e}", dir.display()))?;
        }
    }
    Ok(())
}

/// 统一将输入 `.ipa` 全量通过 `extract_ipa_streaming` 受控流式解压至临时目录（彻底杜绝 ZIP 扫描提前截断绕过），
/// 支持按需移除 `PlugIns`/`Extensions`/`Watch` 扩展（应对免费 Apple ID 10 个 App ID 限额降级），
/// 并递归剥离主包及剩余扩展的 `.{team_id}` 后缀，
/// 确保 `isideload::Sideloader::sign_app` 不会重复追加 `.{team_id}`，严格保留原应用与扩展的 Bundle ID 与沙盒数据。
fn normalize_input_for_signing(
    ipa_path: &Path,
    team_id: &str,
    work_dir: &Path,
    remove_extensions: bool,
) -> Result<(PathBuf, Option<PathBuf>), String> {
    if ipa_path.is_dir() {
        let app_name = ipa_path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| "无效的 .app 目录名".to_string())?;
        let safe_app_name = validate_single_normal_component(app_name, "app_dir_name")?;
        let copied_app = work_dir.join(safe_app_name);
        copy_dir_recursive(ipa_path, &copied_app)?;
        if remove_extensions {
            remove_extension_dirs(&copied_app)?;
        }
        strip_team_suffix_in_app(&copied_app, team_id)?;
        return Ok((copied_app, Some(work_dir.to_path_buf())));
    }

    let app_dir = extract_ipa_streaming(ipa_path, work_dir, remove_extensions)?;
    strip_team_suffix_in_app(&app_dir, team_id)?;
    Ok((app_dir, Some(work_dir.to_path_buf())))
}

fn rewrite_bundle_id_value(
    bid: &str,
    suffix: &str,
    orig_main_bid: Option<&str>,
    base_main_bid: Option<&str>,
) -> String {
    let trimmed = bid.trim();
    let prefix_fixed = match (orig_main_bid, base_main_bid) {
        (Some(orig), Some(base)) if orig != base => {
            if trimmed == orig {
                base.to_string()
            } else if let Some(rest) = trimmed.strip_prefix(&format!("{orig}.")) {
                format!("{base}.{rest}")
            } else {
                trimmed.to_string()
            }
        }
        _ => trimmed.to_string(),
    };
    prefix_fixed
        .strip_suffix(suffix)
        .unwrap_or_else(|| strip_team_id_suffix(&prefix_fixed))
        .to_string()
}

fn rewrite_sub_bundle_plist(
    bundle_dir: &Path,
    suffix: &str,
    orig_main_bid: Option<&str>,
    base_main_bid: Option<&str>,
) -> Result<(), String> {
    let info_plist_path = bundle_dir.join("Info.plist");
    if !info_plist_path.is_file() {
        return Ok(());
    }
    let bytes = std::fs::read(&info_plist_path)
        .map_err(|e| format!("读取子包 Info.plist 失败（{}）：{e}", info_plist_path.display()))?;
    let mut val: plist::Value = plist::from_bytes(&bytes)
        .map_err(|e| format!("解析子包 Info.plist 失败（{}）：{e}", info_plist_path.display()))?;

    let mut changed = false;
    if let Some(dict) = val.as_dictionary_mut() {
        for key in ["CFBundleIdentifier", "WKCompanionAppBundleIdentifier"] {
            if let Some(cur) = dict.get(key).and_then(|v| v.as_string()).map(str::to_string) {
                let updated = rewrite_bundle_id_value(&cur, suffix, orig_main_bid, base_main_bid);
                if updated != cur {
                    dict.insert(key.to_string(), plist::Value::String(updated));
                    changed = true;
                }
            }
        }
        if let Some(ext_dict) = dict.get_mut("NSExtension").and_then(|v| v.as_dictionary_mut()) {
            if let Some(attrs) = ext_dict
                .get_mut("NSExtensionAttributes")
                .and_then(|v| v.as_dictionary_mut())
            {
                if let Some(cur) = attrs
                    .get("WKAppBundleIdentifier")
                    .and_then(|v| v.as_string())
                    .map(str::to_string)
                {
                    let updated =
                        rewrite_bundle_id_value(&cur, suffix, orig_main_bid, base_main_bid);
                    if updated != cur {
                        attrs.insert(
                            "WKAppBundleIdentifier".to_string(),
                            plist::Value::String(updated),
                        );
                        changed = true;
                    }
                }
            }
        }
    }

    if changed {
        let mut out = Vec::new();
        plist::to_writer_xml(&mut out, &val)
            .map_err(|e| format!("写回子包 Info.plist 失败（{}）：{e}", info_plist_path.display()))?;
        std::fs::write(&info_plist_path, out)
            .map_err(|e| format!("保存子包 Info.plist 失败（{}）：{e}", info_plist_path.display()))?;
    }

    Ok(())
}

fn strip_team_suffix_in_sub_bundles(
    parent_bundle_dir: &Path,
    suffix: &str,
    orig_main_bid: Option<&str>,
    base_main_bid: Option<&str>,
) -> Result<(), String> {
    for subdir in ["PlugIns", "Extensions"] {
        let dir = parent_bundle_dir.join(subdir);
        if !dir.is_dir() {
            continue;
        }
        let entries = std::fs::read_dir(&dir)
            .map_err(|e| format!("读取扩展目录 {} 失败：{e}", dir.display()))?;
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if path.is_dir() && path.extension().is_some_and(|ext| ext == "appex") {
                rewrite_sub_bundle_plist(&path, suffix, orig_main_bid, base_main_bid)?;
            }
        }
    }

    let watch_dir = parent_bundle_dir.join("Watch");
    if watch_dir.is_dir() {
        let entries = std::fs::read_dir(&watch_dir)
            .map_err(|e| format!("读取 Watch 目录 {} 失败：{e}", watch_dir.display()))?;
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if path.is_dir() && path.extension().is_some_and(|ext| ext == "app") {
                rewrite_sub_bundle_plist(&path, suffix, orig_main_bid, base_main_bid)?;
                // 递归修正 Watch/*.app/PlugIns/*.appex 与 Extensions/*.appex
                strip_team_suffix_in_sub_bundles(&path, suffix, orig_main_bid, base_main_bid)?;
            }
        }
    }

    Ok(())
}

pub(crate) fn strip_team_suffix_in_app(app_dir: &Path, team_id: &str) -> Result<(), String> {
    let suffix = format!(".{team_id}");
    let info_plist_path = app_dir.join("Info.plist");
    if !info_plist_path.is_file() {
        return Ok(());
    }
    let bytes = std::fs::read(&info_plist_path)
        .map_err(|e| format!("读取 Info.plist 失败：{e}"))?;
    let mut val: plist::Value =
        plist::from_bytes(&bytes).map_err(|e| format!("解析 Info.plist 失败：{e}"))?;

    let mut orig_main_bid: Option<String> = None;
    let mut base_main_bid: Option<String> = None;

    if let Some(dict) = val.as_dictionary_mut() {
        if let Some(bid) = dict
            .get("CFBundleIdentifier")
            .and_then(|v| v.as_string())
            .map(str::to_string)
        {
            let stripped = bid
                .strip_suffix(&suffix)
                .unwrap_or_else(|| strip_team_id_suffix(&bid))
                .to_string();
            orig_main_bid = Some(bid.clone());
            base_main_bid = Some(stripped.clone());
            if stripped != bid {
                dict.insert(
                    "CFBundleIdentifier".to_string(),
                    plist::Value::String(stripped),
                );
                let mut out = Vec::new();
                plist::to_writer_xml(&mut out, &val)
                    .map_err(|e| format!("写回 Info.plist 失败：{e}"))?;
                std::fs::write(&info_plist_path, out)
                    .map_err(|e| format!("保存 Info.plist 失败：{e}"))?;
            }
        }
    }

    strip_team_suffix_in_sub_bundles(
        app_dir,
        &suffix,
        orig_main_bid.as_deref(),
        base_main_bid.as_deref(),
    )?;
    Ok(())
}

/// 从 CMS/PKCS#7 包裹的 `embedded.mobileprovision` 字节中提取 XML plist 片段并解析到期时间与 TeamName。
fn parse_mobileprovision_summary(bytes: &[u8]) -> (Option<i64>, Option<String>) {
    let start_marker = b"<?xml";
    let end_marker = b"</plist>";
    let Some(start) = bytes
        .windows(start_marker.len())
        .position(|w| w == start_marker)
    else {
        return (None, None);
    };
    let tail = &bytes[start..];
    let Some(rel_end) = tail
        .windows(end_marker.len())
        .position(|w| w == end_marker)
    else {
        return (None, None);
    };
    let xml_slice = &tail[..rel_end + end_marker.len()];
    let Ok(plist::Value::Dictionary(dict)) = plist::from_bytes(xml_slice) else {
        return (None, None);
    };
    let expires_at = dict
        .get("ExpirationDate")
        .and_then(|v| v.as_date())
        .and_then(|d| {
            let st: SystemTime = d.into();
            st.duration_since(UNIX_EPOCH).ok().map(|dur| dur.as_secs() as i64)
        });
    let team_name = dict
        .get("TeamName")
        .and_then(|v| v.as_string())
        .map(str::to_string);
    (expires_at, team_name)
}

fn hash_file_streaming(
    hasher: &mut Sha256,
    path: &Path,
    buf: &mut [u8],
    label: &str,
) -> Result<(), String> {
    if !path.is_file() {
        return Err(format!("已签名包缺少 {label}，签名完整性校验失败。"));
    }
    let mut f = std::fs::File::open(path).map_err(|e| format!("读取 {label} 失败：{e}"))?;
    loop {
        let n = f.read(buf).map_err(|e| format!("哈希 {label} 失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(())
}

/// 计算已签名 `.app` 包关键文件（主包与 `PlugIns/*.appex` 的 Info.plist / embedded.mobileprovision / CodeResources 及主二进制）的完整性摘要。
fn compute_bundle_digest(app_dir: &Path) -> Result<(String, String), String> {
    let info_path = app_dir.join("Info.plist");
    let info_bytes =
        std::fs::read(&info_path).map_err(|e| format!("读取已签名 Info.plist 失败：{e}"))?;
    let info_val: plist::Value =
        plist::from_bytes(&info_bytes).map_err(|e| format!("解析已签名 Info.plist 失败：{e}"))?;
    let dict = info_val
        .as_dictionary()
        .ok_or_else(|| "已签名 Info.plist 结构无效。".to_string())?;
    let bundle_id = dict
        .get("CFBundleIdentifier")
        .and_then(|v| v.as_string())
        .ok_or_else(|| "已签名 Info.plist 缺少 CFBundleIdentifier。".to_string())?
        .to_string();
    let executable_raw = dict
        .get("CFBundleExecutable")
        .and_then(|v| v.as_string())
        .ok_or_else(|| "已签名 Info.plist 缺少 CFBundleExecutable。".to_string())?;
    let executable = validate_single_normal_component(executable_raw, "CFBundleExecutable")?;

    let mut hasher = Sha256::new();
    hasher.update(&info_bytes);

    let prov_path = app_dir.join("embedded.mobileprovision");
    let prov_bytes = std::fs::read(&prov_path)
        .map_err(|e| format!("已签名包缺少 embedded.mobileprovision：{e}"))?;
    hasher.update(&prov_bytes);

    let mut buf = [0u8; 64 * 1024];
    let code_res_path = app_dir.join("_CodeSignature").join("CodeResources");
    hash_file_streaming(
        &mut hasher,
        &code_res_path,
        &mut buf,
        "_CodeSignature/CodeResources",
    )?;

    let exec_path = app_dir.join(&executable);
    hash_file_streaming(
        &mut hasher,
        &exec_path,
        &mut buf,
        &format!("主二进制文件 {executable}"),
    )?;

    // 将 PlugIns/*.appex 扩展的签名描述文件与资源摘要纳入整体校验，防止扩展变更或篡改漏检
    let plugins_dir = app_dir.join("PlugIns");
    if plugins_dir.is_dir() {
        let mut appex_entries: Vec<(String, PathBuf)> = Vec::new();
        let entries = std::fs::read_dir(&plugins_dir)
            .map_err(|e| format!("读取已签名 PlugIns 目录失败：{e}"))?;
        for entry in entries {
            let entry = entry.map_err(|e| format!("遍历已签名 PlugIns 目录失败：{e}"))?;
            let path = entry.path();
            if path.is_dir() && path.extension().is_some_and(|ext| ext == "appex") {
                let name = entry.file_name().to_string_lossy().to_string();
                appex_entries.push((name, path));
            }
        }
        appex_entries.sort_by(|a, b| a.0.cmp(&b.0));

        for (ext_name, ext_dir) in appex_entries {
            hasher.update(b"\0appex:");
            hasher.update(ext_name.as_bytes());
            hasher.update(b"\0");

            let ext_prov = ext_dir.join("embedded.mobileprovision");
            hash_file_streaming(
                &mut hasher,
                &ext_prov,
                &mut buf,
                &format!("PlugIns/{ext_name}/embedded.mobileprovision"),
            )?;

            let ext_code_res = ext_dir.join("_CodeSignature").join("CodeResources");
            hash_file_streaming(
                &mut hasher,
                &ext_code_res,
                &mut buf,
                &format!("PlugIns/{ext_name}/_CodeSignature/CodeResources"),
            )?;
        }
    }

    Ok((bundle_id, hex::encode(hasher.finalize())))
}

/// 离线准备已签名安装包（校验 SHA-256 与 ZIP 魔数 -> 注册设备/申请描述文件 -> 离线重签名 -> 暂存至 cache_dir/prepared/）。
/// 绝不自动强杀或覆盖安装运行中的应用。
#[allow(clippy::too_many_arguments)]
pub async fn prepare_signed_ipa<F>(
    ipa_path: &Path,
    expected_sha256: Option<&str>,
    target_version: &str,
    remove_extensions: bool,
    cache_dir: &Path,
    pairing_path: &Path,
    loopback_ip: Option<&str>,
    progress_cb: F,
) -> Result<PreparedPackageInfo, String>
where
    F: Fn(&str, &str, u32) + Send + Sync + 'static,
{
    prepare_signed_ipa_with_limit(
        ipa_path,
        expected_sha256,
        target_version,
        remove_extensions,
        cache_dir,
        pairing_path,
        loopback_ip,
        MAX_IPA_BYTES,
        progress_cb,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn prepare_signed_ipa_with_limit<F>(
    ipa_path: &Path,
    expected_sha256: Option<&str>,
    target_version: &str,
    remove_extensions: bool,
    cache_dir: &Path,
    pairing_path: &Path,
    loopback_ip: Option<&str>,
    max_ipa_bytes: u64,
    progress_cb: F,
) -> Result<PreparedPackageInfo, String>
where
    F: Fn(&str, &str, u32) + Send + Sync + 'static,
{
    let _guard = OpGuard::try_acquire(ActiveAuthOp::Preparing)?;
    cleanup_stale_work_dirs(cache_dir);
    let progress_cb = Arc::new(progress_cb);

    progress_cb("verify", "正在校验安装包完整性…", 5);
    let source_sha256 = if ipa_path.is_file() {
        let path_owned = ipa_path.to_path_buf();
        let expected_owned = expected_sha256.map(str::to_string);
        tokio::task::spawn_blocking(move || {
            validate_and_hash_ipa(&path_owned, expected_owned.as_deref(), max_ipa_bytes)
        })
        .await
        .map_err(|e| format!("校验任务异常中断：{e}"))??
    } else if ipa_path.is_dir() {
        "local-bundle".to_string()
    } else {
        return Err("待签名安装包路径不存在。".into());
    };

    progress_cb("device", "正在读取本机配对凭证与设备标识…", 12);
    let (udid, device_name) = resolve_device_identity(pairing_path, loopback_ip).await?;

    let mut auth_guard = SIGNER_STATE.auth.clone().lock_owned().await;
    let session = auth_guard
        .as_mut()
        .ok_or_else(|| "请先登录你的 Apple 账号，再准备续签或更新。".to_string())?;

    progress_cb("apple", "正在验证 Apple 开发者团队与设备注册状态…", 18);
    let team = tokio::time::timeout(APPLE_API_TIMEOUT, session.sideloader.get_team())
        .await
        .map_err(|_| "获取 Apple 开发者团队超时，请检查网络连接后重试。".to_string())?
        .map_err(|e| humanize_apple_error(&format!("获取 Apple 开发者团队失败：{e}")))?;

    tokio::time::timeout(
        APPLE_API_TIMEOUT,
        session
            .sideloader
            .get_dev_session()
            .ensure_device_registered(&team, &device_name, &udid, None),
    )
    .await
    .map_err(|_| "注册当前 iPhone 到开发者账号超时，请检查网络连接后重试。".to_string())?
    .map_err(|e| humanize_apple_error(&format!("注册当前 iPhone 到开发者账号失败：{e}")))?;

    let work_dir = cache_dir.join(format!("work-{}", uuid::Uuid::new_v4()));
    let _work_guard = TempDirGuard(work_dir.clone());
    let ipa_for_norm = ipa_path.to_path_buf();
    let team_id_for_norm = team.team_id.clone();
    let work_for_norm = work_dir.clone();
    let (normalized_input, _cleanup_work_dir) = tokio::task::spawn_blocking(move || {
        normalize_input_for_signing(
            &ipa_for_norm,
            &team_id_for_norm,
            &work_for_norm,
            remove_extensions,
        )
    })
    .await
    .map_err(|e| format!("预处理安装包异常中断：{e}"))??;

    progress_cb("sign", "正在申请个人证书并执行离线重签名…", 25);
    let cb_for_sign = progress_cb.clone();
    let sign_progress = move |p: f32| {
        let clamped = p.clamp(0.0, 1.0);
        let pct = 25 + (clamped * 60.0) as u32;
        let msg = if clamped < 0.2 {
            format!("正在刷新个人开发证书与描述文件… ({pct}%)")
        } else if clamped < 0.5 {
            format!("正在写入权限与描述文件… ({pct}%)")
        } else {
            format!("正在离线重签名应用二进制… ({pct}%)")
        };
        cb_for_sign("sign", &msg, pct);
        std::future::ready(())
    };

    let sign_res = tokio::time::timeout(
        Duration::from_secs(SIGN_TIMEOUT_SECS),
        session.sideloader.sign_app(
            normalized_input,
            Some(team.clone()),
            false,
            Some(sign_progress),
            None,
            Some(&udid),
        ),
    )
    .await;

    drop(auth_guard);
    // 签名完成立即释放解压临时目录，避免与已签名输出及暂存目录同时占用双倍磁盘空间
    drop(_work_guard);

    let (signed_app_path, _special) = match sign_res {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => {
            return Err(humanize_apple_error(&format!("离线重签名失败：{e}")));
        }
        Err(_) => {
            return Err("离线重签名超时（超过 5 分钟），请检查网络连接后重试。".into());
        }
    };
    let signed_guard = TempDirGuard(signed_app_path.clone());

    progress_cb("stage", "正在校验并暂存就绪安装包…", 90);

    let raw_app_dir_name = signed_app_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("App.app");
    let app_dir_name = validate_single_normal_component(raw_app_dir_name, "app_dir_name")?;

    let cache_dir_owned = cache_dir.to_path_buf();
    let app_dir_name_owned = app_dir_name.clone();
    let target_version_owned = target_version.trim().to_string();
    let team_id_owned = team.team_id.clone();
    let team_name_fallback = team.name.clone();
    let info = tokio::task::spawn_blocking(move || -> Result<PreparedPackageInfo, String> {
        let _signed_guard = signed_guard;
        let staging_dir = cache_dir_owned.join(format!("staging-{}", uuid::Uuid::new_v4()));
        let staged_app_dir = staging_dir.join(&app_dir_name_owned);
        let res = (|| -> Result<PreparedPackageInfo, String> {
            std::fs::create_dir_all(&staging_dir)
                .map_err(|e| format!("创建暂存目录失败：{e}"))?;
            // 同卷优先零拷贝原子移动，跨卷再回退递归拷贝
            if std::fs::rename(&signed_app_path, &staged_app_dir).is_err() {
                copy_dir_recursive(&signed_app_path, &staged_app_dir)?;
                let _ = std::fs::remove_dir_all(&signed_app_path);
            }

            let (bundle_id, bundle_digest) = compute_bundle_digest(&staged_app_dir)?;
            let prov_bytes = std::fs::read(staged_app_dir.join("embedded.mobileprovision"))
                .unwrap_or_default();
            let (expires_at, parsed_team_name) = parse_mobileprovision_summary(&prov_bytes);

            let info = PreparedPackageInfo {
                version: target_version_owned,
                bundle_id,
                team_id: team_id_owned.clone(),
                team_name: parsed_team_name
                    .or(team_name_fallback)
                    .unwrap_or(team_id_owned),
                prepared_at: now_unix(),
                expires_at,
                source_sha256,
                app_dir_name: app_dir_name_owned,
                bundle_digest,
                removed_extensions: remove_extensions,
            };

            let manifest_bytes = serde_json::to_vec_pretty(&info)
                .map_err(|e| format!("序列化就绪包清单失败：{e}"))?;
            std::fs::write(staging_dir.join(MANIFEST_FILENAME), manifest_bytes)
                .map_err(|e| format!("写入就绪包清单失败：{e}"))?;

            let final_prepared_dir = cache_dir_owned.join(PREPARED_SUBDIR);
            if final_prepared_dir.exists() {
                let _ = std::fs::remove_dir_all(&final_prepared_dir);
            }
            if let Some(parent) = final_prepared_dir.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            std::fs::rename(&staging_dir, &final_prepared_dir)
                .map_err(|e| format!("切换就绪包缓存目录失败：{e}"))?;
            Ok(info)
        })();

        if res.is_err() && staging_dir.exists() {
            let _ = std::fs::remove_dir_all(&staging_dir);
        }
        res
    })
    .await
    .map_err(|e| format!("暂存就绪安装包异常中断：{e}"))??;

    progress_cb("ready", "离线重签名已完成，随时可点按「安装」生效。", 100);
    Ok(info)
}

pub fn get_prepared_info(cache_dir: &Path) -> Result<Option<PreparedPackageInfo>, String> {
    let prepared_dir = cache_dir.join(PREPARED_SUBDIR);
    let manifest_path = prepared_dir.join(MANIFEST_FILENAME);
    if !manifest_path.is_file() {
        return Ok(None);
    }
    let raw = std::fs::read_to_string(&manifest_path)
        .map_err(|e| format!("读取就绪包清单失败：{e}"))?;
    let info: PreparedPackageInfo =
        serde_json::from_str(&raw).map_err(|e| format!("解析就绪包清单失败：{e}"))?;
    let safe_app_dir = validate_single_normal_component(&info.app_dir_name, "app_dir_name")?;
    let app_dir = prepared_dir.join(safe_app_dir);
    if !app_dir.is_dir() {
        return Ok(None);
    }
    Ok(Some(info))
}

pub fn clear_prepared(cache_dir: &Path) -> Result<(), String> {
    let _guard = OpGuard::try_acquire(ActiveAuthOp::Clearing)?;
    let prepared_dir = cache_dir.join(PREPARED_SUBDIR);
    if prepared_dir.exists() {
        std::fs::remove_dir_all(&prepared_dir)
            .map_err(|e| format!("清理就绪包缓存失败：{e}"))?;
    }
    Ok(())
}

/// 仅在用户主动点按「安装」时调用：校验暂存包完整性后，通过 10.7.0.1 回环通道覆盖安装。
pub async fn install_prepared_ipa<F>(
    cache_dir: &Path,
    pairing_path: &Path,
    loopback_ip: Option<&str>,
    progress_cb: F,
) -> Result<PreparedPackageInfo, String>
where
    F: Fn(&str, &str, u32) + Send + Sync + 'static,
{
    let _guard = OpGuard::try_acquire(ActiveAuthOp::Installing)?;

    let info = get_prepared_info(cache_dir)?
        .ok_or_else(|| "当前没有已准备好的续签或更新包，请先点击「立即准备续期」或下载更新。".to_string())?;

    let safe_app_dir = validate_single_normal_component(&info.app_dir_name, "app_dir_name")?;
    let app_dir = cache_dir.join(PREPARED_SUBDIR).join(safe_app_dir);
    if !app_dir.is_dir() {
        return Err("暂存的已签名安装包已丢失，请重新准备。".into());
    }

    progress_cb("verify", "正在复核已签名安装包的完整性…", 2);
    let app_dir_for_digest = app_dir.clone();
    let (actual_bundle_id, actual_digest) = tokio::task::spawn_blocking(move || {
        compute_bundle_digest(&app_dir_for_digest)
    })
    .await
    .map_err(|e| format!("复核安装包完整性异常中断：{e}"))??;
    if actual_bundle_id != info.bundle_id || actual_digest != info.bundle_digest {
        return Err("暂存的已签名安装包完整性校验未通过，为安全起见已中止安装，请重新准备。".into());
    }

    if let Some(exp) = info.expires_at {
        if exp <= now_unix() + 60 {
            return Err("暂存的续签包描述文件已临近或超过有效期，请重新准备一份新的续签包。".into());
        }
    }

    install_signed_bundle_over_loopback(pairing_path, loopback_ip, &app_dir, progress_cb).await?;
    Ok(info)
}

/// 本地用户选择的 IPA 双模式处理入口（跳过 GitHub 官方 SHA-256，保留 ZIP 魔数、路径穿越与签名完整性校验）：
/// 1. 若判定为本应用更新（`isSelfUpdate == true`）：离线重签名暂存到 `<cache_dir>/prepared/`，等待用户确认安装；
/// 2. 若判定为安装其他应用（`isSelfUpdate == false`）：支持 `remove_extensions` 剔除 `PlugIns/` 省 App ID，
///    完成重签名后直接通过 `10.7.0.1` 回环推送安装至本机并返回最终 `signedBundleId` 与 `expiresAt`。
#[allow(clippy::too_many_arguments)]
pub async fn sign_and_install_local_ipa<F>(
    ipa_path: &Path,
    current_bundle_id: Option<&str>,
    remove_extensions: bool,
    cache_dir: &Path,
    pairing_path: &Path,
    loopback_ip: Option<&str>,
    progress_cb: F,
) -> Result<LocalIpaInstallOutcome, String>
where
    F: Fn(&str, &str, u32) + Send + Sync + 'static,
{
    let progress_cb = Arc::new(progress_cb);
    progress_cb("inspect", "正在解析本地 IPA 安装包信息…", 2);

    let ipa_owned = ipa_path.to_path_buf();
    let cur_bid_owned = current_bundle_id.map(str::to_string);
    let inspection = tokio::task::spawn_blocking(move || {
        inspect_ipa(&ipa_owned, cur_bid_owned.as_deref())
    })
    .await
    .map_err(|e| format!("解析本地 IPA 异常中断：{e}"))??;

    // 模式 1：更新错题本自身 -> 仅离线重签名并暂存，绝不强杀自身
    if inspection.is_self_update {
        let cb_clone = progress_cb.clone();
        let prepared_info = prepare_signed_ipa_with_limit(
            ipa_path,
            None,
            &inspection.version,
            remove_extensions,
            cache_dir,
            pairing_path,
            loopback_ip,
            MAX_LOCAL_IPA_BYTES,
            move |stage, msg, pct| cb_clone(stage, msg, pct),
        )
        .await?;
        return Ok(LocalIpaInstallOutcome::SelfPrepared {
            prepared_info,
            inspection,
        });
    }

    // 模式 2：安装其他 App -> 流式解压（可选移除扩展）-> 签名 -> 直接 10.7.0.1 回环安装
    let _guard = OpGuard::try_acquire(ActiveAuthOp::Installing)?;
    cleanup_stale_work_dirs(cache_dir);

    progress_cb("device", "正在读取本机配对凭证与设备标识…", 6);
    let (udid, device_name) = resolve_device_identity(pairing_path, loopback_ip).await?;

    let work_dir = cache_dir.join(format!("local-ipa-{}", uuid::Uuid::new_v4()));
    let _work_guard = TempDirGuard(work_dir.clone());

    progress_cb(
        "extract",
        if remove_extensions {
            "正在流式解压 IPA 并移除应用扩展…"
        } else {
            "正在流式解压本地 IPA…"
        },
        10,
    );
    let ipa_for_extract = ipa_path.to_path_buf();
    let work_for_extract = work_dir.clone();
    let app_dir = tokio::task::spawn_blocking(move || {
        extract_ipa_streaming(&ipa_for_extract, &work_for_extract, remove_extensions)
    })
    .await
    .map_err(|e| format!("解压任务异常中断：{e}"))??;

    let mut auth_guard = SIGNER_STATE.auth.clone().lock_owned().await;
    let session = auth_guard
        .as_mut()
        .ok_or_else(|| "请先登录你的 Apple 账号，再签名安装本地 IPA。".to_string())?;

    progress_cb("apple", "正在验证 Apple 开发者团队与设备注册状态…", 16);
    let team = tokio::time::timeout(APPLE_API_TIMEOUT, session.sideloader.get_team())
        .await
        .map_err(|_| "获取 Apple 开发者团队超时，请检查网络连接后重试。".to_string())?
        .map_err(|e| humanize_apple_error(&format!("获取 Apple 开发者团队失败：{e}")))?;

    tokio::time::timeout(
        APPLE_API_TIMEOUT,
        session
            .sideloader
            .get_dev_session()
            .ensure_device_registered(&team, &device_name, &udid, None),
    )
    .await
    .map_err(|_| "注册当前 iPhone 到开发者账号超时，请检查网络连接后重试。".to_string())?
    .map_err(|e| humanize_apple_error(&format!("注册当前 iPhone 到开发者账号失败：{e}")))?;

    // 若本地 IPA 已含 team_id 后缀则先剥离，确保 isideload 追加一次 `.team_id` 避免重复后缀
    let app_dir_for_strip = app_dir.clone();
    let team_id_for_strip = team.team_id.clone();
    tokio::task::spawn_blocking(move || {
        strip_team_suffix_in_app(&app_dir_for_strip, &team_id_for_strip)
    })
    .await
    .map_err(|e| format!("预处理 Info.plist 异常中断：{e}"))??;

    progress_cb("sign", "正在申请个人证书并重签名应用…", 20);
    let cb_for_sign = progress_cb.clone();
    let sign_progress = move |p: f32| {
        let clamped = p.clamp(0.0, 1.0);
        let pct = 20 + (clamped * 35.0) as u32;
        let msg = if clamped < 0.25 {
            format!("正在申请 App ID 与描述文件… ({pct}%)")
        } else if clamped < 0.55 {
            format!("正在写入权限与签名配置… ({pct}%)")
        } else {
            format!("正在重签名应用二进制… ({pct}%)")
        };
        cb_for_sign("sign", &msg, pct);
        std::future::ready(())
    };

    let sign_res = tokio::time::timeout(
        Duration::from_secs(SIGN_TIMEOUT_SECS),
        session.sideloader.sign_app(
            app_dir,
            Some(team.clone()),
            false,
            Some(sign_progress),
            None,
            Some(&udid),
        ),
    )
    .await;

    drop(auth_guard);
    drop(_work_guard);

    let (signed_app_path, _special) = match sign_res {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => {
            return Err(humanize_apple_error(&format!("签名失败：{e}")));
        }
        Err(_) => {
            return Err("签名超时（超过 5 分钟），请检查网络连接后重试。".into());
        }
    };
    let _signed_guard = TempDirGuard(signed_app_path.clone());

    let signed_app_for_digest = signed_app_path.clone();
    let (signed_bundle_id, expires_at, parsed_team_name) = tokio::task::spawn_blocking(
        move || -> Result<(String, Option<i64>, Option<String>), String> {
            let (bid, _digest) = compute_bundle_digest(&signed_app_for_digest)?;
            let prov_bytes =
                std::fs::read(signed_app_for_digest.join("embedded.mobileprovision"))
                    .unwrap_or_default();
            let (exp, tname) = parse_mobileprovision_summary(&prov_bytes);
            Ok((bid, exp, tname))
        },
    )
    .await
    .map_err(|e| format!("校验已签名包异常中断：{e}"))??;

    let cb_for_install = progress_cb.clone();
    install_signed_bundle_over_loopback(
        pairing_path,
        loopback_ip,
        &signed_app_path,
        move |stage, msg, pct| {
            let mapped = 56 + (pct.min(100) * 44 / 100);
            cb_for_install(stage, msg, mapped);
        },
    )
    .await?;

    progress_cb("done", "安装完成！", 100);
    Ok(LocalIpaInstallOutcome::ThirdPartyInstalled {
        app_name: inspection.app_name,
        original_bundle_id: inspection.bundle_id,
        signed_bundle_id,
        version: inspection.version,
        build_number: inspection.build_number,
        team_id: team.team_id.clone(),
        team_name: parsed_team_name
            .or_else(|| team.name.clone())
            .unwrap_or_else(|| team.team_id.clone()),
        removed_extensions: remove_extensions,
        installed_at: now_unix(),
        expires_at,
    })
}

#[cfg(test)]
mod tests {
    use super::{compute_bundle_digest, normalize_input_for_signing};
    use std::path::Path;

    fn write_minimal_signed_bundle(app_dir: &Path, with_ext: bool) {
        std::fs::create_dir_all(app_dir.join("_CodeSignature")).unwrap();
        let info_plist = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.local.mistakebook.TEAM123456</string>
  <key>CFBundleExecutable</key><string>App</string>
</dict></plist>"#;
        std::fs::write(app_dir.join("Info.plist"), info_plist).unwrap();
        std::fs::write(app_dir.join("embedded.mobileprovision"), b"main-prov-v1").unwrap();
        std::fs::write(
            app_dir.join("_CodeSignature").join("CodeResources"),
            b"main-cr-v1",
        )
        .unwrap();
        std::fs::write(app_dir.join("App"), b"main-binary").unwrap();

        if with_ext {
            let ext_dir = app_dir.join("PlugIns").join("LiveActivity.appex");
            std::fs::create_dir_all(ext_dir.join("_CodeSignature")).unwrap();
            let ext_plist = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.local.mistakebook.TEAM123456.LiveActivity</string>
</dict></plist>"#;
            std::fs::write(ext_dir.join("Info.plist"), ext_plist).unwrap();
            std::fs::write(ext_dir.join("embedded.mobileprovision"), b"ext-prov-v1").unwrap();
            std::fs::write(
                ext_dir.join("_CodeSignature").join("CodeResources"),
                b"ext-cr-v1",
            )
            .unwrap();
        }
    }

    #[test]
    fn bundle_digest_covers_plugins_appex_signature_and_provisioning() {
        let base = std::env::temp_dir().join(format!("mb-digest-test-{}", uuid::Uuid::new_v4()));
        let app_dir = base.join("App.app");
        write_minimal_signed_bundle(&app_dir, true);

        let (bid1, digest1) = compute_bundle_digest(&app_dir).expect("initial digest");
        assert_eq!(bid1, "com.local.mistakebook.TEAM123456");

        // 修改扩展的 CodeResources 必须改变整体摘要
        let ext_dir = app_dir.join("PlugIns").join("LiveActivity.appex");
        std::fs::write(
            ext_dir.join("_CodeSignature").join("CodeResources"),
            b"ext-cr-v2",
        )
        .unwrap();
        let (_, digest2) = compute_bundle_digest(&app_dir).expect("after cr change");
        assert_ne!(digest1, digest2);

        // 修改扩展的 embedded.mobileprovision 必须改变整体摘要
        std::fs::write(ext_dir.join("embedded.mobileprovision"), b"ext-prov-v2").unwrap();
        let (_, digest3) = compute_bundle_digest(&app_dir).expect("after prov change");
        assert_ne!(digest2, digest3);

        // 移除扩展目录后仍可计算摘要且摘要变化
        std::fs::remove_dir_all(app_dir.join("PlugIns")).unwrap();
        let (_, digest4) = compute_bundle_digest(&app_dir).expect("without plugins");
        assert_ne!(digest3, digest4);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn normalize_input_strips_extensions_only_when_requested() {
        let base = std::env::temp_dir().join(format!("mb-norm-test-{}", uuid::Uuid::new_v4()));
        let src_app = base.join("App.app");
        write_minimal_signed_bundle(&src_app, true);

        let work_keep = base.join("work-keep");
        let (kept_app, _) =
            normalize_input_for_signing(&src_app, "TEAM123456", &work_keep, false).unwrap();
        assert!(kept_app.join("PlugIns").join("LiveActivity.appex").is_dir());

        let work_drop = base.join("work-drop");
        let (dropped_app, _) =
            normalize_input_for_signing(&src_app, "TEAM123456", &work_drop, true).unwrap();
        assert!(!dropped_app.join("PlugIns").exists());

        let _ = std::fs::remove_dir_all(&base);
    }
}


use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use zip::ZipArchive;

/// 本地手动选择的 IPA 体积上限：1.5 GB
pub const MAX_LOCAL_IPA_BYTES: u64 = 1536 * 1024 * 1024;
pub const MAX_INFO_PLIST_BYTES: u64 = 4 * 1024 * 1024;
const MAX_SYMLINK_TARGET_BYTES: u64 = 4 * 1024;
const MAX_EXTRACTED_BYTES: u64 = 3 * 1024 * 1024 * 1024;
const MAX_ZIP_ENTRIES: usize = 50_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IpaInspectionInfo {
    pub app_name: String,
    pub bundle_id: String,
    pub version: String,
    pub build_number: String,
    pub min_os_version: String,
    pub extensions: Vec<String>,
    pub file_size_bytes: u64,
    pub is_self_update: bool,
}

/// 校验单个路径段是否为合法普通文件名（不含路径分隔符、`..`、盘符或 NUL）。
pub fn validate_single_normal_component(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
    {
        return Err(format!("检测到非法的 {label} 路径段：{raw}"));
    }
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(trimmed.to_string()),
        _ => Err(format!("检测到非法的 {label} 路径段：{raw}")),
    }
}

/// 校验 ZIP 条目相对路径，严格拦截绝对路径、盘符前缀、反斜杠与 `..` 路径穿越。
pub fn validate_zip_entry_path(raw_name: &str) -> Result<PathBuf, String> {
    if raw_name.is_empty() || raw_name.contains('\0') {
        return Err("IPA 压缩包包含空路径或非法空字符条目，已拒绝处理。".into());
    }
    if raw_name.starts_with('/') || raw_name.starts_with('\\') || raw_name.contains('\\') {
        return Err(format!(
            "IPA 压缩包包含非法路径条目（{raw_name}），疑似路径穿越攻击。"
        ));
    }
    let path = Path::new(raw_name);
    let mut normalized = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.contains(':') {
                    return Err(format!(
                        "IPA 压缩包包含非法路径条目（{raw_name}），已拒绝处理。"
                    ));
                }
                normalized.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "IPA 压缩包检测到路径穿越条目（{raw_name}），已拒绝解析。"
                ));
            }
        }
    }
    Ok(normalized)
}

/// 若 Bundle ID 末尾带有 10 位大写字母数字的 Apple Team ID 后缀（如 `.A1B2C3D4E5`），剥离之以获取基础 Bundle ID。
pub fn strip_team_id_suffix(bundle_id: &str) -> &str {
    let trimmed = bundle_id.trim();
    if let Some((base, suffix)) = trimmed.rsplit_once('.') {
        let is_team_id = suffix.len() == 10
            && suffix
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit());
        if is_team_id && !base.is_empty() {
            return base;
        }
    }
    trimmed
}

/// 判断给定 IPA 的 Bundle ID（去掉可能的 `.team_id` 后缀后）是否与当前运行应用匹配。
pub fn is_same_base_bundle_id(ipa_bundle_id: &str, current_bundle_id: Option<&str>) -> bool {
    let Some(cur) = current_bundle_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let ipa_base = strip_team_id_suffix(ipa_bundle_id);
    let cur_base = strip_team_id_suffix(cur);
    !ipa_base.is_empty() && ipa_base.eq_ignore_ascii_case(cur_base)
}

pub fn read_bounded_zip_entry(entry: &mut impl Read, max_bytes: u64) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let mut limited = entry.take(max_bytes + 1);
    limited
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取 IPA 内部元数据失败：{e}"))?;
    if (buf.len() as u64) > max_bytes {
        return Err("IPA 内部条目体积超过安全上限，已拒绝解析。".into());
    }
    Ok(buf)
}

/// 逐级检查目标路径（含其所有相对父目录）在工作目录下均不是符号链接，防止通过符号链接覆盖任意路径。
fn ensure_no_symlink_components(dest_dir: &Path, rel_path: &Path) -> Result<(), String> {
    let mut cursor = dest_dir.to_path_buf();
    for comp in rel_path.components() {
        if let Component::Normal(seg) = comp {
            cursor.push(seg);
            match std::fs::symlink_metadata(&cursor) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(format!(
                            "检测到解压路径中包含符号链接（{}），已中止以防目录逃逸。",
                            rel_path.display()
                        ));
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                Err(e) => return Err(format!("检查解压路径元数据失败：{e}")),
            }
        }
    }
    Ok(())
}

/// 流式检视磁盘上的 `.ipa` 文件（绝不将整包读入内存）：
/// - 校验文件体积（<= 1.5 GB）、ZIP 文件头魔数与全量条目路径穿越；
/// - 解析主 `Payload/*.app/Info.plist` 与 `PlugIns/*.appex` 扩展列表；
/// - 对比基础 Bundle ID 判定 `isSelfUpdate`。
pub fn inspect_ipa(
    ipa_path: &Path,
    current_bundle_id: Option<&str>,
) -> Result<IpaInspectionInfo, String> {
    let meta = std::fs::metadata(ipa_path)
        .map_err(|e| format!("无法访问 IPA 文件 {}：{e}", ipa_path.display()))?;
    if !meta.is_file() {
        return Err("所选 IPA 路径不是普通文件。".into());
    }
    let file_size_bytes = meta.len();
    if file_size_bytes < 4 {
        return Err("所选 IPA 文件为空或已损坏。".into());
    }
    if file_size_bytes > MAX_LOCAL_IPA_BYTES {
        return Err("所选 IPA 体积超过 1.5 GB 安全上限，暂不支持端内直接重签。".into());
    }

    let mut file = File::open(ipa_path).map_err(|e| format!("打开 IPA 文件失败：{e}"))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .map_err(|_| "无法读取 IPA 文件头，文件可能已损坏。".to_string())?;
    if magic != [0x50, 0x4B, 0x03, 0x04] {
        return Err("所选文件不是有效的 IPA/ZIP 压缩包（文件头魔数校验失败）。".into());
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("重置 IPA 文件指针失败：{e}"))?;

    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("解析 IPA ZIP 目录结构失败：{e}"))?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(format!(
            "IPA 压缩包条目数量（{}）超过安全上限（{}），已拒绝解析。",
            archive.len(),
            MAX_ZIP_ENTRIES
        ));
    }

    let mut main_app_dir_name: Option<String> = None;
    let mut main_info_index: Option<usize> = None;
    let mut extension_names: BTreeSet<String> = BTreeSet::new();
    let mut extension_plist_indices: Vec<(String, usize)> = Vec::new();

    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| format!("读取 IPA 压缩包条目失败：{e}"))?;
        let raw_name = entry
            .name()
            .map_err(|e| format!("IPA 压缩包包含无效文件名编码：{e}"))?
            .to_string();
        let rel_path = validate_zip_entry_path(&raw_name)?;

        let parts: Vec<String> = rel_path
            .components()
            .filter_map(|c| match c {
                Component::Normal(s) => Some(s.to_string_lossy().to_string()),
                _ => None,
            })
            .collect();

        if parts.len() >= 2 && parts[0] == "Payload" && parts[1].ends_with(".app") {
            let app_dir = &parts[1];
            match &main_app_dir_name {
                None => main_app_dir_name = Some(app_dir.clone()),
                Some(existing) if existing != app_dir => {
                    return Err("IPA 压缩包内包含多个 .app 应用目录，格式不规范。".into());
                }
                _ => {}
            }

            // 主包 Info.plist：严格深度 3（Payload/<App>.app/Info.plist）
            if parts.len() == 3 && parts[2] == "Info.plist" {
                main_info_index = Some(i);
            }

            // 应用扩展：Payload/<App>.app/{PlugIns,Extensions}/<Ext>.appex/...
            if parts.len() >= 4
                && (parts[2] == "PlugIns" || parts[2] == "Extensions")
                && parts[3].ends_with(".appex")
            {
                let ext_key = format!("{}/{}", parts[2], parts[3]);
                extension_names.insert(ext_key.clone());
                if parts.len() == 5 && parts[4] == "Info.plist" {
                    extension_plist_indices.push((ext_key, i));
                }
            }

            // Watch 应用及其内嵌扩展：Payload/<App>.app/Watch/<WatchApp>.app/...
            if parts.len() >= 4 && parts[2] == "Watch" && parts[3].ends_with(".app") {
                let watch_key = format!("Watch/{}", parts[3]);
                extension_names.insert(watch_key.clone());
                if parts.len() == 5 && parts[4] == "Info.plist" {
                    extension_plist_indices.push((watch_key, i));
                }
                if parts.len() >= 6
                    && (parts[4] == "PlugIns" || parts[4] == "Extensions")
                    && parts[5].ends_with(".appex")
                {
                    let nested_key = format!("Watch/{}/{}/{}", parts[3], parts[4], parts[5]);
                    extension_names.insert(nested_key.clone());
                    if parts.len() == 7 && parts[6] == "Info.plist" {
                        extension_plist_indices.push((nested_key, i));
                    }
                }
            }
        }
    }

    let app_dir_name = main_app_dir_name
        .ok_or_else(|| "IPA 压缩包内未找到 Payload/*.app 应用目录。".to_string())?;
    let info_idx =
        main_info_index.ok_or_else(|| "IPA 应用包内缺少主 Info.plist 文件。".to_string())?;

    let info_bytes = {
        let mut entry = archive
            .by_index(info_idx)
            .map_err(|e| format!("读取主 Info.plist 失败：{e}"))?;
        read_bounded_zip_entry(&mut entry, MAX_INFO_PLIST_BYTES)?
    };

    let info_val: plist::Value =
        plist::from_bytes(&info_bytes).map_err(|e| format!("解析主 Info.plist 失败：{e}"))?;
    let dict = info_val
        .as_dictionary()
        .ok_or_else(|| "主 Info.plist 根节点不是有效的字典结构。".to_string())?;

    let bundle_id = dict
        .get("CFBundleIdentifier")
        .and_then(|v| v.as_string())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "主 Info.plist 缺少 CFBundleIdentifier。".to_string())?
        .to_string();

    let fallback_name = app_dir_name
        .strip_suffix(".app")
        .unwrap_or(&app_dir_name)
        .to_string();
    let app_name = dict
        .get("CFBundleDisplayName")
        .and_then(|v| v.as_string())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            dict.get("CFBundleName")
                .and_then(|v| v.as_string())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(&fallback_name)
        .to_string();

    let build_number = dict
        .get("CFBundleVersion")
        .and_then(|v| v.as_string())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("0")
        .to_string();

    let version = dict
        .get("CFBundleShortVersionString")
        .and_then(|v| v.as_string())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&build_number)
        .to_string();

    let min_os_version = dict
        .get("MinimumOSVersion")
        .and_then(|v| v.as_string())
        .map(str::trim)
        .unwrap_or("")
        .to_string();

    // 为每个发现的扩展优先提取可读名称或 Bundle ID（限制数量与总字节防止 ZIP 膨胀）
    const MAX_EXT_PLISTS: usize = 128;
    const MAX_EXT_PLIST_TOTAL_BYTES: u64 = 16 * 1024 * 1024;
    let mut resolved_extensions: BTreeSet<String> = BTreeSet::new();
    let mut handled_ext_dirs: BTreeSet<String> = BTreeSet::new();
    let mut total_ext_plist_bytes: u64 = 0;
    for (ext_dir, idx) in extension_plist_indices.into_iter().take(MAX_EXT_PLISTS) {
        if total_ext_plist_bytes >= MAX_EXT_PLIST_TOTAL_BYTES {
            break;
        }
        let remaining_budget = MAX_EXT_PLIST_TOTAL_BYTES.saturating_sub(total_ext_plist_bytes);
        let entry_cap = MAX_INFO_PLIST_BYTES.min(remaining_budget);
        if let Ok(mut entry) = archive.by_index(idx)
            && let Ok(bytes) = read_bounded_zip_entry(&mut entry, entry_cap)
        {
            total_ext_plist_bytes = total_ext_plist_bytes.saturating_add(bytes.len() as u64);
            if let Ok(plist::Value::Dictionary(ed)) = plist::from_bytes(&bytes) {
                let ext_id = ed
                    .get("CFBundleIdentifier")
                    .and_then(|v| v.as_string())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let ext_name = ed
                    .get("CFBundleDisplayName")
                    .or_else(|| ed.get("CFBundleName"))
                    .and_then(|v| v.as_string())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let label = match (ext_name, ext_id) {
                    (Some(n), Some(id)) => format!("{n} ({id})"),
                    (None, Some(id)) => id.to_string(),
                    (Some(n), None) => format!("{n} ({ext_dir})"),
                    (None, None) => ext_dir.clone(),
                };
                resolved_extensions.insert(label);
                handled_ext_dirs.insert(ext_dir);
            }
        }
    }
    for ext_dir in extension_names {
        if !handled_ext_dirs.contains(&ext_dir) {
            resolved_extensions.insert(ext_dir);
        }
    }

    let is_self_update = is_same_base_bundle_id(&bundle_id, current_bundle_id);

    Ok(IpaInspectionInfo {
        app_name,
        bundle_id,
        version,
        build_number,
        min_os_version,
        extensions: resolved_extensions.into_iter().collect(),
        file_size_bytes,
        is_self_update,
    })
}

/// 以流式拷贝安全解压 IPA 至指定工作目录（校验路径穿越，可选跳过 `PlugIns/` 与旧签名目录），返回解压出的 `.app` 路径。
pub fn extract_ipa_streaming(
    ipa_path: &Path,
    dest_dir: &Path,
    skip_extensions: bool,
) -> Result<PathBuf, String> {
    let file = File::open(ipa_path).map_err(|e| format!("打开 IPA 压缩包失败：{e}"))?;
    extract_ipa_streaming_from_reader(file, dest_dir, skip_extensions)
}

/// 从已校验打开的文件句柄流式解压 IPA，消除校验与打开之间的 TOCTOU 竞态。
pub fn extract_ipa_streaming_from_reader<R: Read + std::io::Seek>(
    reader: R,
    dest_dir: &Path,
    skip_extensions: bool,
) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dest_dir).map_err(|e| format!("创建解压工作目录失败：{e}"))?;

    let mut archive = ZipArchive::new(reader).map_err(|e| format!("解析 IPA ZIP 失败：{e}"))?;
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(format!(
            "IPA 压缩包条目数量（{}）超过安全上限（{}），已中止解压。",
            archive.len(),
            MAX_ZIP_ENTRIES
        ));
    }

    let mut total_extracted: u64 = 0;
    let mut copy_buf = [0u8; 64 * 1024];

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("读取 IPA 条目失败：{e}"))?;
        let raw_name = entry
            .name()
            .map_err(|e| format!("IPA 包含无效文件名编码：{e}"))?
            .to_string();
        let rel_path = validate_zip_entry_path(&raw_name)?;
        if rel_path.as_os_str().is_empty() {
            continue;
        }

        let parts: Vec<String> = rel_path
            .components()
            .filter_map(|c| match c {
                Component::Normal(s) => Some(s.to_string_lossy().to_string()),
                _ => None,
            })
            .collect();

        // 若启用了移除扩展，直接在解压阶段跳过 PlugIns/ 与 Watch/，同时省磁盘 I/O 与内存
        if skip_extensions
            && parts.len() >= 3
            && parts[0] == "Payload"
            && parts[1].ends_with(".app")
            && (parts[2] == "PlugIns" || parts[2] == "Watch" || parts[2] == "Extensions")
        {
            continue;
        }

        let out_path = dest_dir.join(&rel_path);
        if !out_path.starts_with(dest_dir) {
            return Err(format!("检测到非法解压路径（{raw_name}），已中止。"));
        }
        ensure_no_symlink_components(dest_dir, &rel_path)?;

        if entry.is_dir() {
            std::fs::create_dir_all(&out_path)
                .map_err(|e| format!("创建目录 {} 失败：{e}", out_path.display()))?;
        } else if entry.is_symlink() {
            // 仅允许 <= 4 KB、合法 UTF-8 且仅由 Component::Normal 组成的相对符号链接目标
            let target_buf = read_bounded_zip_entry(&mut entry, MAX_SYMLINK_TARGET_BYTES)?;
            let Ok(target_str) = std::str::from_utf8(&target_buf) else {
                continue;
            };
            if target_str.is_empty()
                || target_str.starts_with('/')
                || target_str.contains("..")
                || target_str.contains('\\')
                || target_str.contains('\0')
            {
                continue;
            }
            let target_path = Path::new(target_str);
            let only_normal = !target_path.is_absolute()
                && target_path.components().next().is_some()
                && target_path
                    .components()
                    .all(|c| matches!(c, Component::Normal(_)));
            if !only_normal {
                continue;
            }
            if let Some(parent) = out_path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败：{e}"))?;
            }
            #[cfg(unix)]
            {
                if std::fs::symlink_metadata(&out_path).is_ok() {
                    let _ = std::fs::remove_file(&out_path);
                }
                std::os::unix::fs::symlink(target_str, &out_path)
                    .map_err(|e| format!("创建符号链接失败：{e}"))?;
            }
        } else {
            if let Some(parent) = out_path.parent() {
                std::fs::create_dir_all(parent).map_err(|e| format!("创建父目录失败：{e}"))?;
            }
            let mut out_file = File::create(&out_path)
                .map_err(|e| format!("创建文件 {} 失败：{e}", out_path.display()))?;
            loop {
                let n = entry
                    .read(&mut copy_buf)
                    .map_err(|e| format!("流式解压文件 {} 失败：{e}", out_path.display()))?;
                if n == 0 {
                    break;
                }
                total_extracted = total_extracted.saturating_add(n as u64);
                if total_extracted > MAX_EXTRACTED_BYTES {
                    return Err(
                        "IPA 解压后总体积超过 3 GB 安全上限（疑似压缩炸弹），已中止解压。".into(),
                    );
                }
                std::io::Write::write_all(&mut out_file, &copy_buf[..n])
                    .map_err(|e| format!("写入解压文件 {} 失败：{e}", out_path.display()))?;
            }
            #[cfg(unix)]
            if let Some(mode) = entry.unix_mode() {
                use std::os::unix::fs::PermissionsExt;
                let sanitized = (mode & 0o755) | 0o600;
                let _ =
                    std::fs::set_permissions(&out_path, std::fs::Permissions::from_mode(sanitized));
            }
        }
    }

    let payload_dir = dest_dir.join("Payload");
    let app_dir = std::fs::read_dir(&payload_dir)
        .map_err(|e| format!("读取解压后的 Payload 目录失败：{e}"))?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .find(|p| {
            std::fs::symlink_metadata(p)
                .is_ok_and(|m| !m.file_type().is_symlink() && m.file_type().is_dir())
                && p.extension().is_some_and(|ext| ext == "app")
        })
        .ok_or_else(|| "解压 IPA 后未找到 .app 应用目录。".to_string())?;

    if skip_extensions {
        remove_extensions_from_app_bundle(&app_dir)?;
    }

    Ok(app_dir)
}

/// 安全移除 `.app` 目录下的 `PlugIns/`、`Extensions/`、`Watch/` 及其扩展目录，减少免费 Apple ID App ID 占用。
pub fn remove_extensions_from_app_bundle(app_dir: &Path) -> Result<usize, String> {
    let mut removed = 0usize;
    for subdir in ["PlugIns", "Extensions", "Watch"] {
        let target = app_dir.join(subdir);
        if target.exists() {
            if let Ok(entries) = std::fs::read_dir(&target) {
                removed += entries.count();
            }
            std::fs::remove_dir_all(&target)
                .map_err(|e| format!("移除应用扩展目录 {subdir} 失败：{e}"))?;
        }
    }
    // 清理旧的 _CodeSignature 与 SC_Info，避免剔除扩展后遗留失效签名清单
    for stale in ["_CodeSignature", "SC_Info"] {
        let p = app_dir.join(stale);
        if p.exists() {
            let _ = std::fs::remove_dir_all(&p);
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    #[test]
    fn extract_ipa_filters_bad_symlinks_and_sanitizes_modes() {
        let base = std::env::temp_dir().join(format!("mb-ipa-sec-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let ipa_path = base.join("test.ipa");
        let out_dir = base.join("out");

        {
            let f = File::create(&ipa_path).unwrap();
            let mut zw = zip::ZipWriter::new(f);

            zw.start_file(
                "Payload/Test.app/Info.plist",
                SimpleFileOptions::default().unix_permissions(0o777),
            )
            .unwrap();
            zw.write_all(b"plist").unwrap();

            zw.add_symlink(
                "Payload/Test.app/BadDotDot",
                "../escape",
                SimpleFileOptions::default(),
            )
            .unwrap();

            let mut bad_bytes = vec![0xffu8, 0xfeu8, b'a'];
            zw.start_file(
                "Payload/Test.app/BadUtf8Link",
                SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Stored)
                    .unix_permissions(0o777),
            )
            .unwrap();
            zw.write_all(&bad_bytes).unwrap();
            bad_bytes.clear();

            zw.finish().unwrap();
        }

        // zip 9.x 的 start_file 会剥离 S_IFLNK；在中央目录条目中置回 0o120777（不改变内容与 CRC32）
        let mut raw_zip = std::fs::read(&ipa_path).unwrap();
        let needle = b"Payload/Test.app/BadUtf8Link";
        let cd_name_pos = raw_zip
            .windows(needle.len())
            .rposition(|w| w == needle)
            .expect("BadUtf8Link central directory entry must exist");
        assert_eq!(
            &raw_zip[cd_name_pos - 46..cd_name_pos - 42],
            b"PK\x01\x02",
            "expected central directory header before filename"
        );
        raw_zip[cd_name_pos - 8..cd_name_pos - 4]
            .copy_from_slice(&(0o120777u32 << 16).to_le_bytes());
        std::fs::write(&ipa_path, raw_zip).unwrap();

        let app_dir = extract_ipa_streaming(&ipa_path, &out_dir, false).unwrap();
        assert!(std::fs::symlink_metadata(app_dir.join("BadDotDot")).is_err());
        assert!(std::fs::symlink_metadata(app_dir.join("BadUtf8Link")).is_err());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(app_dir.join("Info.plist"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o755, "world-writable bits must be masked off");
        }

        let _ = std::fs::remove_dir_all(&base);
    }
}

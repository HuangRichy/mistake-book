use crate::state::{
    GITHUB_REPO, apply_file_permissions, ensure_dir, load_settings, rename_with_retry,
    validate_https_mirror,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;

const RELEASE_CACHE_TTL: Duration = Duration::from_secs(300);
const MAX_IPA_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReleaseInfo {
    pub tag: String,
    pub name: String,
    pub asset_name: String,
    pub download_url: String,
    pub size: u64,
    pub published_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256sums_url: Option<String>,
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    name: Option<String>,
    published_at: Option<String>,
    draft: Option<bool>,
    assets: Vec<GhAsset>,
}

#[derive(Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    size: u64,
    #[serde(default)]
    digest: Option<String>,
}

struct CachedRelease {
    mirror_key: String,
    fetched_at: Instant,
    info: ReleaseInfo,
}

static RELEASE_CACHE: LazyLock<Mutex<Option<CachedRelease>>> = LazyLock::new(|| Mutex::new(None));

struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

pub async fn invalidate_cache() {
    *RELEASE_CACHE.lock().await = None;
}

fn metadata_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSetup/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())
}

fn download_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSetup/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())
}

fn apply_mirror(url: &str, mirror: &str) -> Result<String, String> {
    let valid_mirror = validate_https_mirror(mirror)?;
    if valid_mirror.is_empty() {
        return Ok(url.to_string());
    }
    if valid_mirror.ends_with('/') {
        Ok(format!("{valid_mirror}{url}"))
    } else {
        Ok(format!("{valid_mirror}/{url}"))
    }
}

fn sanitize_filename_segment(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." || cleaned.contains("..") {
        return Err("发布包文件名包含非法路径字符，已拒绝下载。".into());
    }
    Ok(cleaned)
}

fn parse_sha256_hex(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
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

fn parse_sha256sums(body: &str, target_asset: &str) -> Option<String> {
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash_raw) = parts.next() else {
            continue;
        };
        let Some(file_raw) = parts.next() else {
            continue;
        };
        let file_name = file_raw
            .trim_start_matches('*')
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(file_raw);
        if file_name.eq_ignore_ascii_case(target_asset) {
            if let Some(valid) = parse_sha256_hex(hash_raw) {
                return Some(valid);
            }
        }
    }
    None
}

async fn fetch_sha256_from_sums(
    client: &reqwest::Client,
    sums_url: &str,
    mirror: &str,
    asset_name: &str,
) -> Option<String> {
    let mut candidates = Vec::new();
    if let Ok(mirrored) = apply_mirror(sums_url, mirror) {
        if mirrored != sums_url {
            candidates.push(mirrored);
        }
    }
    candidates.push(sums_url.to_string());

    for url in candidates {
        if let Ok(resp) = client.get(&url).send().await {
            if resp.status().is_success() {
                if let Ok(text) = resp.text().await {
                    if let Some(hex) = parse_sha256sums(&text, asset_name) {
                        return Some(hex);
                    }
                }
            }
        }
    }
    None
}

fn verify_file_integrity(path: &Path, expected_size: u64, expected_sha256: Option<&str>) -> Result<(), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("读取安装包失败：{e}"))?;
    let len = meta.len();
    if len == 0 || len > MAX_IPA_BYTES {
        return Err("安装包大小异常，请重新下载。".into());
    }
    if expected_size > 0 && len != expected_size {
        return Err(format!(
            "安装包体积校验失败（预期 {expected_size} 字节，实际 {len} 字节）。"
        ));
    }

    let mut file = std::fs::File::open(path).map_err(|e| format!("打开安装包失败：{e}"))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .map_err(|_| "安装包文件不完整（无法读取文件头）。".to_string())?;
    if magic != [0x50, 0x4B, 0x03, 0x04] {
        return Err("安装包不是有效的 ZIP/IPA 格式，可能下载被劫持或损坏。".into());
    }

    if let Some(expected) = expected_sha256 {
        let mut hasher = Sha256::new();
        hasher.update(magic);
        let mut buf = [0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buf).map_err(|e| format!("校验安装包失败：{e}"))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        let actual = hex::encode(hasher.finalize());
        if !actual.eq_ignore_ascii_case(expected) {
            return Err("安装包 SHA-256 校验不匹配，已自动删除以防篡改，请重试或改用直连下载。".into());
        }
    }
    Ok(())
}

pub async fn latest() -> Result<ReleaseInfo, String> {
    let settings = load_settings();
    let mirror_key = settings.github_mirror.trim().to_string();

    {
        let cache = RELEASE_CACHE.lock().await;
        if let Some(entry) = cache.as_ref() {
            if entry.mirror_key == mirror_key && entry.fetched_at.elapsed() < RELEASE_CACHE_TTL {
                return Ok(entry.info.clone());
            }
        }
    }

    let client = metadata_client()?;
    let api_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=30");
    let mut candidate_urls = Vec::new();
    if !mirror_key.is_empty() {
        if let Ok(mirrored) = apply_mirror(&api_url, &mirror_key) {
            candidate_urls.push(mirrored);
        }
    }
    candidate_urls.push(api_url);

    let mut last_err = String::new();
    let mut releases_opt: Option<Vec<GhRelease>> = None;

    for url in candidate_urls {
        match client
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if status == 403 || status == 429 {
                    last_err = "GitHub 匿名请求暂时达到上限，请稍后再试或直接选择本地 .ipa 文件。".into();
                    continue;
                }
                if !resp.status().is_success() {
                    last_err = format!("获取 GitHub Releases 失败（HTTP {status}）。");
                    continue;
                }
                match resp.json::<Vec<GhRelease>>().await {
                    Ok(list) => {
                        releases_opt = Some(list);
                        break;
                    }
                    Err(e) => {
                        last_err = format!("解析 GitHub Releases 响应失败：{e}");
                    }
                }
            }
            Err(e) => {
                last_err = format!(
                    "无法连接 GitHub 获取最新版本（国内网络可在「设置」配置 https:// 镜像，或直接选择本地 IPA）：{e}"
                );
            }
        }
    }

    let releases = releases_opt.ok_or_else(|| {
        if last_err.is_empty() {
            "获取最新版本失败，请稍后重试或选择本地 .ipa 文件。".into()
        } else {
            last_err
        }
    })?;

    for rel in releases {
        if rel.draft.unwrap_or(false) {
            continue;
        }
        let sums_url = rel
            .assets
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
            .map(|a| a.browser_download_url.clone());

        if let Some(asset) = rel
            .assets
            .into_iter()
            .find(|a| a.name.to_lowercase().ends_with(".ipa"))
        {
            let mut sha256 = asset.digest.as_deref().and_then(parse_sha256_hex);
            if sha256.is_none() {
                if let Some(ref s_url) = sums_url {
                    sha256 = fetch_sha256_from_sums(&client, s_url, &mirror_key, &asset.name).await;
                }
            }
            let info = ReleaseInfo {
                tag: rel.tag_name.clone(),
                name: rel.name.unwrap_or(rel.tag_name),
                asset_name: asset.name,
                download_url: asset.browser_download_url,
                size: asset.size,
                published_at: rel.published_at.unwrap_or_default(),
                sha256,
                sha256sums_url: sums_url,
            };
            *RELEASE_CACHE.lock().await = Some(CachedRelease {
                mirror_key,
                fetched_at: Instant::now(),
                info: info.clone(),
            });
            return Ok(info);
        }
    }
    Err("仓库 Releases 中暂未找到 .ipa 文件，请点击「选择本地 .ipa 文件」。".into())
}

pub async fn download(app: &AppHandle, info: &ReleaseInfo) -> Result<PathBuf, String> {
    let cache = ensure_dir("cache");
    let safe_tag = sanitize_filename_segment(&info.tag)?;
    let safe_asset = sanitize_filename_segment(&info.asset_name)?;
    let safe_name = format!("{safe_tag}-{safe_asset}");
    let dest = cache.join(&safe_name);
    if dest.parent() != Some(cache.as_path()) {
        return Err("检测到异常缓存路径，已拒绝写入。".into());
    }

    let settings = load_settings();
    let expected_sha256 = match info.sha256.as_deref().and_then(parse_sha256_hex) {
        Some(h) => Some(h),
        None => {
            if let Some(ref sums_url) = info.sha256sums_url {
                let meta_cli = metadata_client()?;
                fetch_sha256_from_sums(&meta_cli, sums_url, &settings.github_mirror, &info.asset_name)
                    .await
            } else {
                None
            }
        }
    };

    // 复用本地缓存前强制校验体积、ZIP 文件头与 SHA-256，校验不通过立即删除并重下
    if dest.is_file() {
        let dest_clone = dest.clone();
        let expected_size = info.size;
        let expected_sha_clone = expected_sha256.clone();
        let valid = tokio::task::spawn_blocking(move || {
            verify_file_integrity(&dest_clone, expected_size, expected_sha_clone.as_deref())
        })
        .await
        .map_err(|e| e.to_string())?;
        if valid.is_ok() {
            let _ = app.emit(
                "progress",
                serde_json::json!({ "text": format!("已校验并复用本地缓存 {}", info.asset_name), "pct": 35 }),
            );
            return Ok(dest);
        } else {
            let _ = std::fs::remove_file(&dest);
        }
    }

    let url = apply_mirror(&info.download_url, &settings.github_mirror)?;
    let _ = app.emit(
        "progress",
        serde_json::json!({ "text": format!("正在下载 {}…", info.asset_name), "pct": 10 }),
    );

    let client = download_client()?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("下载 IPA 失败（建议在「设置」填写 https:// GitHub 镜像加速地址，或选择本地 IPA）：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载 IPA 失败（HTTP {}）。", resp.status()));
    }

    let total = resp.content_length().unwrap_or(info.size);
    if total > MAX_IPA_BYTES {
        return Err("远端安装包体积超过安全上限（512 MB），已中止下载。".into());
    }

    let tmp = cache.join(format!("{safe_name}.{}.part", uuid::Uuid::new_v4()));
    let mut guard = TempFileGuard::new(tmp.clone());

    let mut file = tokio::fs::File::create(&tmp).await.map_err(|e| e.to_string())?;
    let mut stream = resp.bytes_stream();
    let mut written: u64 = 0;
    let mut hasher = Sha256::new();
    let mut header = Vec::with_capacity(4);

    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| format!("下载中断：{e}"))?;
        written = written.saturating_add(bytes.len() as u64);
        if written > MAX_IPA_BYTES {
            return Err("下载文件超过安全上限（512 MB），已中止。".into());
        }
        if header.len() < 4 {
            let need = 4 - header.len();
            header.extend_from_slice(&bytes[..bytes.len().min(need)]);
        }
        hasher.update(&bytes);
        tokio::io::AsyncWriteExt::write_all(&mut file, &bytes)
            .await
            .map_err(|e| e.to_string())?;
        if total > 0 {
            let pct = 10 + ((written as f64 / total as f64) * 30.0).min(30.0) as u32;
            let _ = app.emit(
                "progress",
                serde_json::json!({ "text": format!("正在下载 {}…", info.asset_name), "pct": pct }),
            );
        }
    }
    tokio::io::AsyncWriteExt::flush(&mut file)
        .await
        .map_err(|e| e.to_string())?;
    drop(file);

    if header.as_slice() != [0x50, 0x4B, 0x03, 0x04] {
        return Err("下载内容不是有效的 IPA/ZIP 文件（可能镜像返回了错误页），已删除临时文件。".into());
    }
    if info.size > 0 && written != info.size {
        return Err(format!(
            "下载体积校验失败（预期 {} 字节，实际 {} 字节），已删除损坏文件。",
            info.size, written
        ));
    }
    if let Some(ref expected) = expected_sha256 {
        let actual = hex::encode(hasher.finalize());
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(
                "安装包 SHA-256 完整性校验失败，可能镜像文件损坏或被篡改，已立即删除。".into(),
            );
        }
    }

    apply_file_permissions(&tmp);
    rename_with_retry(&tmp, &dest)?;
    guard.disarm();
    Ok(dest)
}

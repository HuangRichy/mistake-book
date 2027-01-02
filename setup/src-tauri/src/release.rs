use crate::state::{
    GITHUB_REPO, apply_file_permissions, ensure_dir, load_settings, rename_with_retry,
    validate_https_mirror, validate_update_channel,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;

const RELEASE_CACHE_TTL: Duration = Duration::from_secs(300);
const DUAL_UPDATE_CACHE_TTL: Duration = Duration::from_secs(300);
const RATE_LIMIT_DEFAULT_BACKOFF_SECS: u64 = 600;
const RATE_LIMIT_MIN_BACKOFF_SECS: u64 = 60;
const RATE_LIMIT_MAX_BACKOFF_SECS: u64 = 3600;
const MAX_IPA_BYTES: u64 = 512 * 1024 * 1024;
const MIN_IPA_BYTES_WHEN_UNKNOWN_SIZE: u64 = 1024;
const MAX_METADATA_BODY_BYTES: usize = 2 * 1024 * 1024;
const DEFAULT_IPA_ASSET_NAME: &str = "MistakeBook-unsigned.ipa";
const MISSING_OFFICIAL_SHA_MSG: &str = "无法从官方 GitHub 获取该版本的 SHA-256 校验值，已中止在线安装。请稍后重试，或手动选择本地 .ipa 安装。";

const OFFICIAL_GITHUB_REDIRECT_HOSTS: &[&str] = &[
    "github.com",
    "api.github.com",
    "objects.githubusercontent.com",
    "objects-origin.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
    "raw.githubusercontent.com",
];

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
    #[serde(default)]
    pub sha256_official: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256sums_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DualUpdateTarget {
    pub tag: String,
    pub is_prerelease: bool,
    pub asset_name: String,
    pub download_url: String,
    pub release_url: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DualUpdateCheckResult {
    pub channel: String,
    pub setup: Option<DualUpdateTarget>,
    pub mobile: Option<DualUpdateTarget>,
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    name: Option<String>,
    published_at: Option<String>,
    draft: Option<bool>,
    #[serde(default)]
    prerelease: Option<bool>,
    #[serde(default)]
    html_url: Option<String>,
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

#[derive(Default)]
struct DualUpdateCacheEntry {
    etag: Option<String>,
    fetched_at: Option<Instant>,
    result: Option<DualUpdateCheckResult>,
    backoff_until: Option<Instant>,
}

static RELEASE_CACHE: LazyLock<Mutex<Option<CachedRelease>>> = LazyLock::new(|| Mutex::new(None));
static DUAL_UPDATE_CACHE: LazyLock<Mutex<HashMap<String, DualUpdateCacheEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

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
    DUAL_UPDATE_CACHE.lock().await.clear();
}

fn is_allowed_official_redirect_url(url: &url::Url) -> bool {
    if url.scheme() != "https" || url.port().is_some() {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    url.host_str().is_some_and(|h| {
        OFFICIAL_GITHUB_REDIRECT_HOSTS
            .iter()
            .any(|allowed| h.eq_ignore_ascii_case(allowed))
    })
}

fn is_allowed_safe_https_redirect_url(url: &url::Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    url.host_str()
        .is_some_and(|h| !crate::state::is_disallowed_mirror_host(h))
}

fn safe_https_redirect_policy(max_hops: usize) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= max_hops {
            return attempt.error("重定向次数过多");
        }
        if is_allowed_safe_https_redirect_url(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error("已拦截跳转到不安全或内网地址的重定向")
        }
    })
}

fn metadata_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSetup/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .redirect(safe_https_redirect_policy(5))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())
}

fn official_github_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.error("重定向次数过多");
        }
        if is_allowed_official_redirect_url(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error("已拦截跳转到非官方 GitHub 域名的重定向")
        }
    });
    reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSetup/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .redirect(policy)
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| e.to_string())
}

async fn read_response_text_limited(
    resp: reqwest::Response,
    max_bytes: usize,
) -> Result<String, String> {
    if let Some(len) = resp.content_length()
        && len > max_bytes as u64
    {
        return Err("远端响应体积超过安全上限，已中止读取。".into());
    }
    let mut buf = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| format!("读取远端响应失败：{e}"))?;
        if buf.len().saturating_add(bytes.len()) > max_bytes {
            return Err("远端响应体积超过安全上限，已中止读取。".into());
        }
        buf.extend_from_slice(&bytes);
    }
    String::from_utf8(buf).map_err(|_| "远端响应不是有效的 UTF-8 文本。".to_string())
}

fn parse_retry_after_duration(resp: &reqwest::Response) -> Duration {
    let secs = resp
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(RATE_LIMIT_DEFAULT_BACKOFF_SECS)
        .clamp(RATE_LIMIT_MIN_BACKOFF_SECS, RATE_LIMIT_MAX_BACKOFF_SECS);
    Duration::from_secs(secs)
}

fn no_redirect_metadata_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSetup/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())
}

fn download_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSetup/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .redirect(safe_https_redirect_policy(5))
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

fn is_official_github_url(raw: &str) -> bool {
    let lower_raw = raw.to_ascii_lowercase();
    if raw.contains("..")
        || raw.contains('\\')
        || lower_raw.contains("%2e")
        || lower_raw.contains("%2f")
        || lower_raw.contains("%5c")
    {
        return false;
    }
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https" || parsed.port().is_some() {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    if parsed.host_str() != Some("github.com") {
        return false;
    }
    let path = parsed.path();
    let expected_prefix = format!("/{GITHUB_REPO}/releases/download/");
    path.starts_with(&expected_prefix)
}

pub fn is_official_github_release_page_url(raw: &str) -> bool {
    let lower_raw = raw.to_ascii_lowercase();
    if raw.contains("..")
        || raw.contains('\\')
        || lower_raw.contains("%2e")
        || lower_raw.contains("%2f")
        || lower_raw.contains("%5c")
    {
        return false;
    }
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https" || parsed.port().is_some() {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    if parsed.host_str() != Some("github.com") {
        return false;
    }
    let path = parsed.path();
    let expected_prefix = format!("/{GITHUB_REPO}/releases/");
    path.starts_with(&expected_prefix)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSemver {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Vec<String>,
}

fn prerelease_stage_rank(id: &str) -> Option<u8> {
    match id.to_ascii_lowercase().as_str() {
        "snapshot" => Some(0),
        "dev" => Some(1),
        "nightly" => Some(2),
        "canary" => Some(3),
        "alpha" => Some(4),
        "beta" => Some(5),
        "rc" => Some(6),
        _ => None,
    }
}

fn parse_semver_tag(raw: &str) -> Option<ParsedSemver> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("setup-v")
        .or_else(|| trimmed.strip_prefix("setup-V"))
        .unwrap_or(trimmed);
    let normalized = stripped.trim_start_matches(['v', 'V']);
    if normalized.is_empty() {
        return None;
    }
    let without_build = normalized.split('+').next()?;
    let (core, pre_opt) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let prerelease = match pre_opt {
        Some(p) => {
            if p.is_empty() {
                return None;
            }
            let segs: Vec<String> = p.split('.').map(ToString::to_string).collect();
            if segs
                .iter()
                .any(|s| s.is_empty() || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
            {
                return None;
            }
            segs
        }
        None => Vec::new(),
    };
    Some(ParsedSemver {
        major,
        minor,
        patch,
        prerelease,
    })
}

fn compare_semver_tags(a: &str, b: &str) -> Ordering {
    match (parse_semver_tag(a), parse_semver_tag(b)) {
        (None, None) => Ordering::Equal,
        (Some(_), None) => Ordering::Greater,
        (None, Some(_)) => Ordering::Less,
        (Some(pa), Some(pb)) => {
            let core_ord = pa
                .major
                .cmp(&pb.major)
                .then_with(|| pa.minor.cmp(&pb.minor))
                .then_with(|| pa.patch.cmp(&pb.patch));
            if core_ord != Ordering::Equal {
                return core_ord;
            }
            match (pa.prerelease.is_empty(), pb.prerelease.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => {
                    let max_len = pa.prerelease.len().max(pb.prerelease.len());
                    for i in 0..max_len {
                        let Some(sa) = pa.prerelease.get(i) else {
                            return Ordering::Less;
                        };
                        let Some(sb) = pb.prerelease.get(i) else {
                            return Ordering::Greater;
                        };
                        if sa == sb {
                            continue;
                        }
                        let na = sa.parse::<u64>().ok();
                        let nb = sb.parse::<u64>().ok();
                        match (na, nb) {
                            (Some(xa), Some(xb)) => {
                                let o = xa.cmp(&xb);
                                if o != Ordering::Equal {
                                    return o;
                                }
                            }
                            (Some(_), None) => return Ordering::Less,
                            (None, Some(_)) => return Ordering::Greater,
                            (None, None) => {
                                if let (Some(ra), Some(rb)) =
                                    (prerelease_stage_rank(sa), prerelease_stage_rank(sb))
                                    && ra != rb
                                {
                                    return ra.cmp(&rb);
                                }
                                let o = sa.cmp(sb);
                                if o != Ordering::Equal {
                                    return o;
                                }
                            }
                        }
                    }
                    Ordering::Equal
                }
            }
        }
    }
}

fn is_valid_sha256_hex(s: &str) -> bool {
    let trimmed = s.trim();
    trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_prerelease_release(rel: &GhRelease) -> bool {
    rel.prerelease.unwrap_or(false)
        || parse_semver_tag(&rel.tag_name).is_some_and(|p| !p.prerelease.is_empty())
        || (!rel.tag_name.starts_with("setup-v") && rel.tag_name.contains('-'))
}

fn release_matches_channel(rel: &GhRelease, channel: &str) -> bool {
    if rel.draft.unwrap_or(false) {
        return false;
    }
    if channel == "stable" && is_prerelease_release(rel) {
        return false;
    }
    true
}

fn is_setup_asset_for_current_os(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if cfg!(target_os = "macos") {
        lower.ends_with(".dmg")
    } else if cfg!(target_os = "windows") {
        lower.ends_with("-setup.exe") || lower.ends_with(".exe")
    } else {
        lower.ends_with(".dmg") || lower.ends_with(".exe")
    }
}

fn is_safe_url_path_segment(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed == "." || trimmed == ".." {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('?')
        || trimmed.contains('#')
        || lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
    {
        return false;
    }
    trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '+'))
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

fn is_stable_semver_tag(tag: &str) -> bool {
    parse_semver_tag(tag).is_some_and(|p| p.prerelease.is_empty())
}

fn normalize_checksum_filename(raw: &str) -> &str {
    let trimmed = raw.trim().trim_start_matches('*').trim();
    trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed).trim()
}

fn parse_sha256sums(body: &str, target_asset: &str) -> Option<String> {
    let target_name = normalize_checksum_filename(target_asset);
    let target_is_ipa = target_name.to_ascii_lowercase().ends_with(".ipa");
    let mut ipa_hashes: Vec<String> = Vec::new();

    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((hash_raw, file_rest)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        let Some(valid_hash) = parse_sha256_hex(hash_raw) else {
            continue;
        };
        let file_name = normalize_checksum_filename(file_rest);
        if file_name.is_empty() {
            continue;
        }
        if file_name.eq_ignore_ascii_case(target_name) {
            return Some(valid_hash);
        }
        if target_is_ipa
            && file_name.to_ascii_lowercase().ends_with(".ipa")
            && !ipa_hashes.contains(&valid_hash)
        {
            ipa_hashes.push(valid_hash);
        }
    }

    if target_is_ipa && ipa_hashes.len() == 1 {
        return ipa_hashes.into_iter().next();
    }
    None
}

fn extract_official_sha256_from_release_assets(
    assets: &[GhAsset],
    target_asset: &str,
) -> Option<String> {
    let target_name = normalize_checksum_filename(target_asset);
    if let Some(exact) = assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case(target_name))
    {
        return exact.digest.as_deref().and_then(parse_sha256_hex);
    }

    if !target_name.to_ascii_lowercase().ends_with(".ipa") {
        return None;
    }

    let mut ipa_hashes: Vec<String> = Vec::new();
    for asset in assets {
        if asset.name.to_ascii_lowercase().ends_with(".ipa")
            && let Some(valid_hash) = asset.digest.as_deref().and_then(parse_sha256_hex)
            && !ipa_hashes.contains(&valid_hash)
        {
            ipa_hashes.push(valid_hash);
        }
    }

    if ipa_hashes.len() == 1 {
        ipa_hashes.into_iter().next()
    } else {
        None
    }
}

/// 严格仅从 GitHub 官方 REST API 读取 release asset.digest（Fail-Closed：仅在官方源返回唯一有效 SHA-256 时采用）
async fn fetch_official_sha256_from_release_api(tag: &str, asset_name: &str) -> Option<String> {
    let clean_tag = tag.trim();
    if !is_safe_url_path_segment(clean_tag) {
        return None;
    }
    let api_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/tags/{clean_tag}");
    let client = official_github_client(15).ok()?;
    let resp = client
        .get(&api_url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = read_response_text_limited(resp, MAX_METADATA_BODY_BYTES)
        .await
        .ok()?;
    let rel: GhRelease = serde_json::from_str(&text).ok()?;
    extract_official_sha256_from_release_assets(&rel.assets, asset_name)
}

/// 严格仅从 GitHub 官方源拉取 SHA256SUMS.txt（绝不信任第三方镜像提供的哈希值，防止镜像同时篡改安装包与校验值）
async fn fetch_official_sha256_from_sums(sums_url: &str, asset_name: &str) -> Option<String> {
    if !is_official_github_url(sums_url) {
        return None;
    }
    let client = official_github_client(15).ok()?;
    if let Ok(resp) = client.get(sums_url).send().await
        && resp.status().is_success()
        && let Ok(text) = read_response_text_limited(resp, MAX_METADATA_BODY_BYTES).await
        && let Some(hex) = parse_sha256sums(&text, asset_name)
    {
        return Some(hex);
    }
    None
}

fn is_xml_or_atom_content_type(resp: &reqwest::Response) -> bool {
    resp.headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| {
            let lower = ct.to_ascii_lowercase();
            lower.contains("xml") || lower.contains("atom")
        })
}

fn extract_raw_tag_from_release_url(url_str: &str) -> Option<String> {
    let marker = "/releases/tag/";
    let idx = url_str.find(marker)?;
    let tail = &url_str[idx + marker.len()..];
    let tag = tail
        .split(['?', '#', '/', '"', '\'', '<', '>'])
        .next()?
        .trim();
    if tag.is_empty() || tag.len() > 64 || !is_safe_url_path_segment(tag) {
        return None;
    }
    Some(tag.to_string())
}

fn extract_tag_from_release_url(url_str: &str) -> Option<String> {
    let tag = extract_raw_tag_from_release_url(url_str)?;
    // 跳过 setup-v* 桌面端安装器标签，仅匹配 iOS App 发布标签
    if tag.starts_with("setup-v") {
        return None;
    }
    Some(tag)
}

fn extract_app_tag_from_atom(xml: &str, channel: &str) -> Option<String> {
    let mut search_from = 0usize;
    let marker = "/releases/tag/";
    while let Some(pos) = xml[search_from..].find(marker) {
        let abs = search_from + pos;
        if let Some(tag) = extract_tag_from_release_url(&xml[abs..])
            && (channel != "stable" || is_stable_semver_tag(&tag))
        {
            return Some(tag);
        }
        search_from = abs + marker.len();
    }
    None
}

fn extract_ipa_asset_from_expanded_assets(html: &str, tag: &str) -> Option<String> {
    if !is_safe_url_path_segment(tag) {
        return None;
    }
    let prefix = format!("/releases/download/{tag}/");
    let mut search_from = 0usize;
    while let Some(pos) = html[search_from..].find(&prefix) {
        let start = search_from + pos + prefix.len();
        let tail = &html[start..];
        let raw_name = tail
            .split(['"', '\'', '?', '#', '<', '>', ' ', '\t', '\r', '\n'])
            .next()
            .unwrap_or("")
            .trim();
        if !raw_name.is_empty()
            && is_safe_url_path_segment(raw_name)
            && raw_name.to_ascii_lowercase().ends_with(".ipa")
            && sanitize_filename_segment(raw_name).is_ok()
        {
            return Some(raw_name.to_string());
        }
        search_from = start;
    }
    None
}

/// 当 api.github.com 直连不通且配置了常规 gh-proxy 镜像（通常拒绝代理 api.github.com）时，
/// 降级通过镜像访问 github.com/{repo}/releases/latest 重定向或 releases.atom 解析最新 App 标签，
/// 并从 expanded_assets 提取真实 .ipa 文件名。
async fn discover_release_via_mirror_fallback(
    client: &reqwest::Client,
    mirror_key: &str,
    channel: &str,
) -> Option<ReleaseInfo> {
    let mut discovered_tag: Option<String> = None;
    let mut landed_on_setup_tag = false;

    // 1) 优先尝试经镜像请求 releases/latest 的重定向目标；若落到 setup-v* 则直接跳转 releases.atom，不扫描整页 HTML
    let latest_web_url = format!("https://github.com/{GITHUB_REPO}/releases/latest");
    if let Ok(mirrored_latest) = apply_mirror(&latest_web_url, mirror_key) {
        if let Ok(no_redir) = no_redirect_metadata_client()
            && let Ok(resp) = no_redir.get(&mirrored_latest).send().await
            && let Some(loc) = resp.headers().get(reqwest::header::LOCATION)
            && let Ok(loc_str) = loc.to_str()
            && let Some(raw_tag) = extract_raw_tag_from_release_url(loc_str)
        {
            if raw_tag.starts_with("setup-v") {
                landed_on_setup_tag = true;
            } else if is_safe_url_path_segment(&raw_tag)
                && (channel != "stable" || is_stable_semver_tag(&raw_tag))
            {
                discovered_tag = Some(raw_tag);
            }
        }
        if discovered_tag.is_none()
            && !landed_on_setup_tag
            && let Ok(resp) = client.get(&mirrored_latest).send().await
        {
            let final_url = resp.url().as_str().to_string();
            if let Some(raw_tag) = extract_raw_tag_from_release_url(&final_url) {
                if !raw_tag.starts_with("setup-v")
                    && is_safe_url_path_segment(&raw_tag)
                    && (channel != "stable" || is_stable_semver_tag(&raw_tag))
                {
                    discovered_tag = Some(raw_tag);
                }
            } else if resp.status().is_success()
                && is_xml_or_atom_content_type(&resp)
                && let Ok(xml) = read_response_text_limited(resp, MAX_METADATA_BODY_BYTES).await
            {
                discovered_tag = extract_app_tag_from_atom(&xml, channel);
            }
        }
    }

    // 2) 回退经镜像解析 releases.atom 订阅源（仅当 Content-Type 为 XML/Atom 时解析）
    if discovered_tag.is_none() {
        let atom_url = format!("https://github.com/{GITHUB_REPO}/releases.atom");
        if let Ok(mirrored_atom) = apply_mirror(&atom_url, mirror_key)
            && let Ok(resp) = client.get(&mirrored_atom).send().await
            && resp.status().is_success()
            && is_xml_or_atom_content_type(&resp)
            && let Ok(xml) = read_response_text_limited(resp, MAX_METADATA_BODY_BYTES).await
        {
            discovered_tag = extract_app_tag_from_atom(&xml, channel);
        }
    }

    let tag = discovered_tag.filter(|t| is_safe_url_path_segment(t))?;

    // 3) 从 expanded_assets 提取真实 .ipa 资产文件名，避免硬编码文件名失配
    let mut asset_name: Option<String> = None;
    let expanded_url = format!("https://github.com/{GITHUB_REPO}/releases/expanded_assets/{tag}");
    if let Ok(mirrored_expanded) = apply_mirror(&expanded_url, mirror_key)
        && let Ok(resp) = client.get(&mirrored_expanded).send().await
        && resp.status().is_success()
        && let Ok(html) = read_response_text_limited(resp, MAX_METADATA_BODY_BYTES).await
    {
        asset_name = extract_ipa_asset_from_expanded_assets(&html, &tag);
    }
    let asset_name = asset_name.unwrap_or_else(|| DEFAULT_IPA_ASSET_NAME.to_string());
    if !is_safe_url_path_segment(&asset_name) {
        return None;
    }

    let download_url =
        format!("https://github.com/{GITHUB_REPO}/releases/download/{tag}/{asset_name}");
    let sums_url =
        format!("https://github.com/{GITHUB_REPO}/releases/download/{tag}/SHA256SUMS.txt");

    // 即使版本标签来自镜像发现，SHA-256 仍严格只从 GitHub 官方源直连获取
    let mut official_sha256 = fetch_official_sha256_from_sums(&sums_url, &asset_name).await;
    if official_sha256.is_none() {
        official_sha256 = fetch_official_sha256_from_release_api(&tag, &asset_name).await;
    }

    Some(ReleaseInfo {
        name: format!("MistakeBook {tag}"),
        tag,
        asset_name,
        download_url,
        size: 0,
        published_at: String::new(),
        sha256_official: official_sha256.is_some(),
        sha256: official_sha256,
        sha256sums_url: Some(sums_url),
    })
}

fn verify_file_integrity(
    path: &Path,
    expected_size: u64,
    expected_sha256: Option<&str>,
) -> Result<(), String> {
    let expected_hex = expected_sha256
        .map(str::trim)
        .filter(|s| is_valid_sha256_hex(s))
        .ok_or_else(|| MISSING_OFFICIAL_SHA_MSG.to_string())?;

    let meta = std::fs::metadata(path).map_err(|e| format!("读取安装包失败：{e}"))?;
    let len = meta.len();
    if len == 0 || len > MAX_IPA_BYTES {
        return Err("安装包大小异常，请重新下载。".into());
    }
    if expected_size > 0 {
        if len != expected_size {
            return Err(format!(
                "安装包体积校验失败（预期 {expected_size} 字节，实际 {len} 字节）。"
            ));
        }
    } else if len < MIN_IPA_BYTES_WHEN_UNKNOWN_SIZE {
        return Err("安装包体积异常过小，已中止安装。".into());
    }

    let mut file = std::fs::File::open(path).map_err(|e| format!("打开安装包失败：{e}"))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .map_err(|_| "安装包文件不完整（无法读取文件头）。".to_string())?;
    if magic != [0x50, 0x4B, 0x03, 0x04] {
        return Err("安装包不是有效的 ZIP/IPA 格式，可能下载被劫持或损坏。".into());
    }

    let mut hasher = Sha256::new();
    hasher.update(magic);
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("校验安装包失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let actual = hex::encode(hasher.finalize());
    if !actual.eq_ignore_ascii_case(expected_hex) {
        return Err("安装包 SHA-256 校验不匹配，已自动删除以防篡改，请重试或改用直连下载。".into());
    }
    Ok(())
}

async fn build_release_info_from_gh(
    rel: GhRelease,
    from_official_api: bool,
) -> Option<ReleaseInfo> {
    let raw_sums_url = rel
        .assets
        .iter()
        .find(|a| a.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
        .map(|a| a.browser_download_url.clone());

    let asset = rel
        .assets
        .into_iter()
        .find(|a| a.name.to_lowercase().ends_with(".ipa"))?;

    if !is_safe_url_path_segment(&rel.tag_name) || !is_safe_url_path_segment(&asset.name) {
        return None;
    }

    // 非官方 API 响应时，绝不信任响应内的 browser_download_url / sums_url，仅提取校验过的 tag 与 asset_name 按官方模板重构
    let (download_url, sums_url) = if from_official_api {
        let dl = if is_official_github_url(&asset.browser_download_url) {
            asset.browser_download_url
        } else {
            format!(
                "https://github.com/{GITHUB_REPO}/releases/download/{}/{}",
                rel.tag_name, asset.name
            )
        };
        let sums = raw_sums_url
            .filter(|u| is_official_github_url(u))
            .or_else(|| {
                Some(format!(
                    "https://github.com/{GITHUB_REPO}/releases/download/{}/SHA256SUMS.txt",
                    rel.tag_name
                ))
            });
        (dl, sums)
    } else {
        (
            format!(
                "https://github.com/{GITHUB_REPO}/releases/download/{}/{}",
                rel.tag_name, asset.name
            ),
            Some(format!(
                "https://github.com/{GITHUB_REPO}/releases/download/{}/SHA256SUMS.txt",
                rel.tag_name
            )),
        )
    };

    // 官方 API 的 asset.digest 可信；非官方源绝不信任其 digest，改由直连 GitHub 官方 SHA256SUMS.txt 获取
    let mut sha256 = if from_official_api {
        asset.digest.as_deref().and_then(parse_sha256_hex)
    } else {
        None
    };
    if sha256.is_none()
        && let Some(ref s_url) = sums_url
    {
        sha256 = fetch_official_sha256_from_sums(s_url, &asset.name).await;
    }
    if sha256.is_none() && !from_official_api {
        sha256 = fetch_official_sha256_from_release_api(&rel.tag_name, &asset.name).await;
    }

    Some(ReleaseInfo {
        tag: rel.tag_name.clone(),
        name: rel.name.unwrap_or(rel.tag_name),
        asset_name: asset.name,
        download_url,
        size: asset.size,
        published_at: rel.published_at.unwrap_or_default(),
        sha256_official: sha256.is_some(),
        sha256,
        sha256sums_url: sums_url,
    })
}

fn select_best_mobile_release(releases: Vec<GhRelease>, channel: &str) -> Option<GhRelease> {
    releases
        .into_iter()
        .filter(|rel| {
            !rel.tag_name.starts_with("setup-v")
                && release_matches_channel(rel, channel)
                && is_safe_url_path_segment(&rel.tag_name)
                && rel.assets.iter().any(|a| {
                    a.name.to_lowercase().ends_with(".ipa") && is_safe_url_path_segment(&a.name)
                })
        })
        .max_by(|a, b| compare_semver_tags(&a.tag_name, &b.tag_name))
}

pub async fn latest() -> Result<ReleaseInfo, String> {
    let settings = load_settings();
    let mirror_key = settings.github_mirror.trim().to_string();
    let channel = validate_update_channel(&settings.update_channel);
    let cache_key = format!("{channel}|{mirror_key}");

    {
        let cache = RELEASE_CACHE.lock().await;
        if let Some(entry) = cache.as_ref()
            && entry.mirror_key == cache_key
            && entry.fetched_at.elapsed() < RELEASE_CACHE_TTL
        {
            return Ok(entry.info.clone());
        }
    }

    let client = metadata_client()?;
    let official_client = official_github_client(15).ok();
    let api_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=30");

    // 优先直连官方 api.github.com 以获得可信的官方 digest；不可用时再尝试镜像代理 API
    let mut candidate_urls: Vec<(String, bool)> = vec![(api_url.clone(), true)];
    if !mirror_key.is_empty()
        && let Ok(mirrored) = apply_mirror(&api_url, &mirror_key)
        && mirrored != api_url
    {
        candidate_urls.push((mirrored, false));
    }

    let mut last_err = String::new();
    let mut releases_opt: Option<(Vec<GhRelease>, bool)> = None;

    for (url, is_official_source) in candidate_urls {
        let active_client = if is_official_source {
            match official_client.as_ref() {
                Some(c) => c,
                None => &client,
            }
        } else {
            &client
        };
        match active_client
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if status == 403 || status == 429 {
                    last_err =
                        "GitHub 匿名请求暂时达到上限，请稍后再试或直接选择本地 .ipa 文件。".into();
                    continue;
                }
                if !resp.status().is_success() {
                    last_err = format!("获取 GitHub Releases 失败（HTTP {status}）。");
                    continue;
                }
                match read_response_text_limited(resp, MAX_METADATA_BODY_BYTES).await {
                    Ok(body) => match serde_json::from_str::<Vec<GhRelease>>(&body) {
                        Ok(list) => {
                            releases_opt = Some((list, is_official_source));
                            break;
                        }
                        Err(e) => {
                            last_err = format!("解析 GitHub Releases 响应失败：{e}");
                        }
                    },
                    Err(e) => {
                        last_err = e;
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

    // 若 api.github.com 均不可达且开启了镜像，降级通过镜像解析 releases/latest 或 releases.atom
    if releases_opt.is_none()
        && !mirror_key.is_empty()
        && let Some(fallback_info) =
            discover_release_via_mirror_fallback(&client, &mirror_key, &channel).await
        && (channel != "stable" || is_stable_semver_tag(&fallback_info.tag))
    {
        *RELEASE_CACHE.lock().await = Some(CachedRelease {
            mirror_key: cache_key,
            fetched_at: Instant::now(),
            info: fallback_info.clone(),
        });
        return Ok(fallback_info);
    }

    let (releases, from_official_api) = releases_opt.ok_or_else(|| {
        if last_err.is_empty() {
            "获取最新版本失败，请稍后重试或选择本地 .ipa 文件。".into()
        } else {
            last_err
        }
    })?;

    let best = select_best_mobile_release(releases, &channel).ok_or_else(|| {
        "仓库 Releases 中暂未找到 .ipa 文件，请点击「选择本地 .ipa 文件」。".to_string()
    })?;
    let info = build_release_info_from_gh(best, from_official_api)
        .await
        .ok_or_else(|| "仓库 Releases 中暂未找到合法的 .ipa 文件。".to_string())?;

    *RELEASE_CACHE.lock().await = Some(CachedRelease {
        mirror_key: cache_key,
        fetched_at: Instant::now(),
        info: info.clone(),
    });
    Ok(info)
}

pub async fn by_tag(tag: &str) -> Result<ReleaseInfo, String> {
    let clean_tag = tag.trim();
    if !is_safe_url_path_segment(clean_tag) {
        return Err("版本号标签无效，无法拉取指定版本。".into());
    }
    let settings = load_settings();
    let mirror_key = settings.github_mirror.trim().to_string();
    let client = metadata_client()?;
    let official_client = official_github_client(15).ok();
    let api_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases/tags/{clean_tag}");

    let mut candidate_urls: Vec<(String, bool)> = vec![(api_url.clone(), true)];
    if !mirror_key.is_empty()
        && let Ok(mirrored) = apply_mirror(&api_url, &mirror_key)
        && mirrored != api_url
    {
        candidate_urls.push((mirrored, false));
    }

    let mut last_err = String::new();
    for (url, is_official_source) in candidate_urls {
        let active_client = if is_official_source {
            match official_client.as_ref() {
                Some(c) => c,
                None => &client,
            }
        } else {
            &client
        };
        match active_client
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if !resp.status().is_success() {
                    last_err = format!("获取指定版本失败（HTTP {status}）。");
                    continue;
                }
                match read_response_text_limited(resp, MAX_METADATA_BODY_BYTES).await {
                    Ok(body) => match serde_json::from_str::<GhRelease>(&body) {
                        Ok(rel) => {
                            if let Some(info) =
                                build_release_info_from_gh(rel, is_official_source).await
                            {
                                return Ok(info);
                            }
                            last_err = format!("版本 {clean_tag} 中未找到可用的 .ipa 文件。");
                        }
                        Err(e) => {
                            last_err = format!("解析版本信息失败：{e}");
                        }
                    },
                    Err(e) => last_err = e,
                }
            }
            Err(e) => {
                last_err = format!("无法连接 GitHub 获取版本 {clean_tag}：{e}");
            }
        }
    }

    // 若 API 不可用，优先从 expanded_assets 提取真实 .ipa 文件名，再按官方 URL 模板拉取校验值
    let mut discovered_asset: Option<String> = None;
    let expanded_url =
        format!("https://github.com/{GITHUB_REPO}/releases/expanded_assets/{clean_tag}");
    let mut expanded_candidates: Vec<String> = Vec::new();
    if !mirror_key.is_empty()
        && let Ok(mirrored) = apply_mirror(&expanded_url, &mirror_key)
        && mirrored != expanded_url
    {
        expanded_candidates.push(mirrored);
    }
    expanded_candidates.push(expanded_url);
    for exp_url in expanded_candidates {
        if let Ok(resp) = client.get(&exp_url).send().await
            && resp.status().is_success()
            && let Ok(html) = read_response_text_limited(resp, MAX_METADATA_BODY_BYTES).await
            && let Some(found) = extract_ipa_asset_from_expanded_assets(&html, clean_tag)
        {
            discovered_asset = Some(found);
            break;
        }
    }
    let asset_name = discovered_asset.unwrap_or_else(|| DEFAULT_IPA_ASSET_NAME.to_string());
    let sums_url =
        format!("https://github.com/{GITHUB_REPO}/releases/download/{clean_tag}/SHA256SUMS.txt");
    let mut official_sha256 = fetch_official_sha256_from_sums(&sums_url, &asset_name).await;
    if official_sha256.is_none() {
        official_sha256 = fetch_official_sha256_from_release_api(clean_tag, &asset_name).await;
    }
    if official_sha256.is_some() {
        return Ok(ReleaseInfo {
            tag: clean_tag.to_string(),
            name: format!("MistakeBook {clean_tag}"),
            asset_name: asset_name.clone(),
            download_url: format!(
                "https://github.com/{GITHUB_REPO}/releases/download/{clean_tag}/{asset_name}"
            ),
            size: 0,
            published_at: String::new(),
            sha256_official: true,
            sha256: official_sha256,
            sha256sums_url: Some(sums_url),
        });
    }

    Err(if last_err.is_empty() {
        format!("未找到版本 {clean_tag}，请改用最新正式版或选择本地 .ipa 文件。")
    } else {
        last_err
    })
}

#[allow(clippy::too_many_arguments)]
async fn download_single_attempt(
    app: &AppHandle,
    client: &reqwest::Client,
    url: &str,
    info: &ReleaseInfo,
    expected_sha256: &str,
    cache: &Path,
    safe_name: &str,
    dest: &Path,
    source: &str,
) -> Result<(), String> {
    if !is_valid_sha256_hex(expected_sha256) {
        return Err(MISSING_OFFICIAL_SHA_MSG.into());
    }

    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载 IPA 请求失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载 IPA 失败（HTTP {}）。", resp.status()));
    }

    let total = resp.content_length().unwrap_or(info.size);
    if total > MAX_IPA_BYTES {
        return Err("远端安装包体积超过安全上限（512 MB），已中止下载。".into());
    }

    let tmp = cache.join(format!("{safe_name}.{}.part", uuid::Uuid::new_v4()));
    let mut guard = TempFileGuard::new(tmp.clone());

    let mut file = tokio::fs::File::create(&tmp)
        .await
        .map_err(|e| e.to_string())?;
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
                serde_json::json!({
                    "source": source,
                    "text": format!("正在下载 {}…", info.asset_name),
                    "pct": pct
                }),
            );
        }
    }
    tokio::io::AsyncWriteExt::flush(&mut file)
        .await
        .map_err(|e| e.to_string())?;
    drop(file);

    if header.as_slice() != [0x50, 0x4B, 0x03, 0x04] {
        return Err(
            "下载内容不是有效的 IPA/ZIP 文件（可能镜像返回了错误页），已删除临时文件。".into(),
        );
    }
    if info.size > 0 {
        if written != info.size {
            return Err(format!(
                "下载体积校验失败（预期 {} 字节，实际 {} 字节），已删除损坏文件。",
                info.size, written
            ));
        }
    } else if written < MIN_IPA_BYTES_WHEN_UNKNOWN_SIZE {
        return Err("下载安装包体积异常过小，已删除损坏文件。".into());
    }
    let actual = hex::encode(hasher.finalize());
    if !actual.eq_ignore_ascii_case(expected_sha256.trim()) {
        return Err("安装包 SHA-256 完整性校验失败，可能镜像文件损坏或被篡改，已立即删除。".into());
    }

    apply_file_permissions(&tmp);
    rename_with_retry(&tmp, dest)?;
    guard.disarm();
    Ok(())
}

pub async fn download(
    app: &AppHandle,
    info: &ReleaseInfo,
    source: &str,
) -> Result<PathBuf, String> {
    let cache = ensure_dir("cache");
    let safe_tag = sanitize_filename_segment(&info.tag)?;
    let safe_asset = sanitize_filename_segment(&info.asset_name)?;
    let safe_name = format!("{safe_tag}-{safe_asset}");
    let dest = cache.join(&safe_name);
    if dest.parent() != Some(cache.as_path()) {
        return Err("检测到异常缓存路径，已拒绝写入。".into());
    }

    let settings = load_settings();
    let mirror = validate_https_mirror(&settings.github_mirror)?;
    let mirror_enabled = !mirror.is_empty();

    // 严格从 GitHub 官方源获取 SHA-256 校验值（绝不从不可信镜像取哈希；缺失时 Fail-Closed 中止）
    let mut official_sha256 = if info.sha256_official {
        info.sha256
            .as_deref()
            .and_then(parse_sha256_hex)
            .filter(|s| is_valid_sha256_hex(s))
    } else {
        None
    };
    if official_sha256.is_none() {
        let canonical_sums = info
            .sha256sums_url
            .clone()
            .filter(|u| is_official_github_url(u))
            .unwrap_or_else(|| {
                format!(
                    "https://github.com/{GITHUB_REPO}/releases/download/{}/SHA256SUMS.txt",
                    info.tag
                )
            });
        official_sha256 = fetch_official_sha256_from_sums(&canonical_sums, &info.asset_name).await;
        if official_sha256.is_none() {
            official_sha256 =
                fetch_official_sha256_from_release_api(&info.tag, &info.asset_name).await;
        }
    }

    let expected_sha256 = official_sha256.ok_or_else(|| MISSING_OFFICIAL_SHA_MSG.to_string())?;

    // 复用本地缓存前强制校验体积、ZIP 文件头与官方 SHA-256，校验不通过立即删除并重下
    if dest.is_file() {
        let dest_clone = dest.clone();
        let expected_size = info.size;
        let expected_sha_clone = expected_sha256.clone();
        let valid = tokio::task::spawn_blocking(move || {
            verify_file_integrity(&dest_clone, expected_size, Some(&expected_sha_clone))
        })
        .await
        .map_err(|e| e.to_string())?;
        if valid.is_ok() {
            let _ = app.emit(
                "progress",
                serde_json::json!({
                    "source": source,
                    "text": format!("已校验并复用本地缓存 {}", info.asset_name),
                    "pct": 35
                }),
            );
            return Ok(dest);
        } else {
            let _ = std::fs::remove_file(&dest);
        }
    }

    let _ = app.emit(
        "progress",
        serde_json::json!({
            "source": source,
            "text": format!("正在下载 {}…", info.asset_name),
            "pct": 10
        }),
    );

    let client = download_client()?;
    let mut attempts: Vec<(String, bool)> = Vec::new();
    if mirror_enabled {
        let mirrored_url = apply_mirror(&info.download_url, &mirror)?;
        if mirrored_url != info.download_url {
            attempts.push((mirrored_url, true));
        }
    }
    attempts.push((info.download_url.clone(), false));

    let mut last_err = String::new();
    for (idx, (url, is_mirror_attempt)) in attempts.iter().enumerate() {
        match download_single_attempt(
            app,
            &client,
            url,
            info,
            &expected_sha256,
            &cache,
            &safe_name,
            &dest,
            source,
        )
        .await
        {
            Ok(()) => return Ok(dest),
            Err(e) => {
                log::warn!(
                    "IPA download attempt {} (mirror={}) failed: {}",
                    idx + 1,
                    is_mirror_attempt,
                    e
                );
                last_err = e;
                if *is_mirror_attempt && idx + 1 < attempts.len() {
                    let _ = app.emit(
                        "progress",
                        serde_json::json!({
                            "source": source,
                            "text": "镜像下载失败，正在自动回退直连 GitHub 重试…",
                            "pct": 10
                        }),
                    );
                }
            }
        }
    }

    Err(format!(
        "下载 IPA 失败（建议检查「设置」中的镜像配置或直接选择本地 IPA）：{last_err}"
    ))
}

fn build_dual_target(
    rel: &GhRelease,
    asset: &GhAsset,
    from_official_api: bool,
) -> Option<DualUpdateTarget> {
    if !is_safe_url_path_segment(&rel.tag_name) || !is_safe_url_path_segment(&asset.name) {
        return None;
    }
    let default_dl = format!(
        "https://github.com/{GITHUB_REPO}/releases/download/{}/{}",
        rel.tag_name, asset.name
    );
    let default_page = format!(
        "https://github.com/{GITHUB_REPO}/releases/tag/{}",
        rel.tag_name
    );
    let download_url = if from_official_api && is_official_github_url(&asset.browser_download_url) {
        asset.browser_download_url.clone()
    } else {
        default_dl
    };
    let release_url = if from_official_api {
        rel.html_url
            .as_deref()
            .filter(|u| is_official_github_release_page_url(u))
            .map(ToString::to_string)
            .unwrap_or(default_page)
    } else {
        default_page
    };
    Some(DualUpdateTarget {
        tag: rel.tag_name.clone(),
        is_prerelease: is_prerelease_release(rel),
        asset_name: asset.name.clone(),
        download_url,
        release_url,
        size: asset.size,
    })
}

fn extract_dual_update_targets(
    releases: &[GhRelease],
    channel: &str,
    from_official_api: bool,
) -> DualUpdateCheckResult {
    let mut setup_target: Option<DualUpdateTarget> = None;
    let mut mobile_target: Option<DualUpdateTarget> = None;

    for rel in releases {
        if !release_matches_channel(rel, channel) {
            continue;
        }
        if let Some(asset) = rel
            .assets
            .iter()
            .find(|a| is_setup_asset_for_current_os(&a.name))
            && let Some(candidate) = build_dual_target(rel, asset, from_official_api)
        {
            let replace = setup_target.as_ref().is_none_or(|cur| {
                compare_semver_tags(&candidate.tag, &cur.tag) == Ordering::Greater
            });
            if replace {
                setup_target = Some(candidate);
            }
        }
        if !rel.tag_name.starts_with("setup-v") {
            let preferred_ipa = rel
                .assets
                .iter()
                .find(|a| a.name.eq_ignore_ascii_case(DEFAULT_IPA_ASSET_NAME))
                .or_else(|| {
                    rel.assets
                        .iter()
                        .find(|a| a.name.to_ascii_lowercase().ends_with(".ipa"))
                });
            if let Some(asset) = preferred_ipa
                && let Some(candidate) = build_dual_target(rel, asset, from_official_api)
            {
                let replace = mobile_target.as_ref().is_none_or(|cur| {
                    compare_semver_tags(&candidate.tag, &cur.tag) == Ordering::Greater
                });
                if replace {
                    mobile_target = Some(candidate);
                }
            }
        }
    }

    DualUpdateCheckResult {
        channel: channel.to_string(),
        setup: setup_target,
        mobile: mobile_target,
    }
}

/// 一次轻量请求同时检测桌面安装助手（.dmg/.exe）与手机端 IPA（MistakeBook-unsigned.ipa）最新版本。
/// 内置 ETag 条件请求、5 分钟 TTL 缓存与 403/429（含 Retry-After）退避保护。
pub async fn check_dual_updates(
    channel_override: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<DualUpdateCheckResult, String> {
    let settings = load_settings();
    let mirror_key = settings.github_mirror.trim().to_string();
    let channel = match channel_override {
        Some(raw) => validate_update_channel(&raw),
        None => validate_update_channel(&settings.update_channel),
    };
    let cache_key = format!("{channel}|{mirror_key}");

    let cached_etag: Option<String>;
    let cached_result: Option<DualUpdateCheckResult>;
    {
        let cache = DUAL_UPDATE_CACHE.lock().await;
        if let Some(entry) = cache.get(&cache_key) {
            if let Some(until) = entry.backoff_until
                && Instant::now() < until
            {
                if let Some(ref res) = entry.result {
                    return Ok(res.clone());
                }
                return Err("检查更新请求过于频繁，请稍后再试。".into());
            }
            if let (Some(fetched_at), Some(res)) = (entry.fetched_at, entry.result.as_ref())
                && fetched_at.elapsed() < DUAL_UPDATE_CACHE_TTL
            {
                return Ok(res.clone());
            }
            cached_etag = entry.etag.clone();
            cached_result = entry.result.clone();
        } else {
            cached_etag = None;
            cached_result = None;
        }
    }

    let total_timeout = Duration::from_millis(timeout_ms.unwrap_or(8000).clamp(1000, 15000));
    let connect_timeout = total_timeout.min(Duration::from_secs(5));
    let client = reqwest::Client::builder()
        .user_agent(concat!("MistakeBookSetup/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .redirect(safe_https_redirect_policy(5))
        .connect_timeout(connect_timeout)
        .timeout(total_timeout)
        .build()
        .map_err(|e| e.to_string())?;

    let api_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=30");
    let mut candidate_urls: Vec<(String, bool)> = vec![(api_url.clone(), true)];
    if !mirror_key.is_empty()
        && let Ok(mirrored) = apply_mirror(&api_url, &mirror_key)
        && mirrored != api_url
    {
        candidate_urls.push((mirrored, false));
    }

    let mut last_err = String::new();
    for (url, is_official) in candidate_urls {
        let mut req = client
            .get(&url)
            .header("Accept", "application/vnd.github+json");
        if is_official && let Some(ref etag) = cached_etag {
            req = req.header(reqwest::header::IF_NONE_MATCH, etag);
        }

        match req.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if status == 304 {
                    if let Some(res) = cached_result.clone() {
                        let mut cache = DUAL_UPDATE_CACHE.lock().await;
                        let entry = cache.entry(cache_key).or_default();
                        entry.fetched_at = Some(Instant::now());
                        entry.backoff_until = None;
                        return Ok(res);
                    }
                    last_err = "HTTP 304（本地无缓存结果）".into();
                    continue;
                }
                if status == 403 || status == 429 {
                    let backoff = parse_retry_after_duration(&resp);
                    let mut cache = DUAL_UPDATE_CACHE.lock().await;
                    let entry = cache.entry(cache_key.clone()).or_default();
                    entry.backoff_until = Some(Instant::now() + backoff);
                    if let Some(res) = entry.result.clone() {
                        return Ok(res);
                    }
                    last_err = "GitHub 接口触发限流，已进入冷却退避".into();
                    continue;
                }
                if !resp.status().is_success() {
                    last_err = format!("HTTP {status}");
                    continue;
                }
                let next_etag = if is_official {
                    resp.headers()
                        .get(reqwest::header::ETAG)
                        .and_then(|v| v.to_str().ok())
                        .map(ToString::to_string)
                } else {
                    None
                };
                match read_response_text_limited(resp, MAX_METADATA_BODY_BYTES).await {
                    Ok(body) => match serde_json::from_str::<Vec<GhRelease>>(&body) {
                        Ok(list) => {
                            let parsed = extract_dual_update_targets(&list, &channel, is_official);
                            let mut cache = DUAL_UPDATE_CACHE.lock().await;
                            let entry = cache.entry(cache_key).or_default();
                            entry.fetched_at = Some(Instant::now());
                            entry.result = Some(parsed.clone());
                            entry.backoff_until = None;
                            if let Some(etag) = next_etag {
                                entry.etag = Some(etag);
                            }
                            return Ok(parsed);
                        }
                        Err(e) => {
                            last_err = e.to_string();
                        }
                    },
                    Err(e) => {
                        last_err = e;
                    }
                }
            }
            Err(e) => {
                last_err = e.to_string();
            }
        }
    }

    Err(format!("检查更新失败：{last_err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_page_url_guard_accepts_only_official_repo() {
        assert!(is_official_github_release_page_url(
            "https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.0-snapshot.6"
        ));
        assert!(!is_official_github_release_page_url(
            "https://github.com:8443/HuangRichy/mistake-book/releases/tag/v0.4.0"
        ));
        assert!(!is_official_github_url(
            "https://github.com:8443/HuangRichy/mistake-book/releases/download/v0.4.0/app.ipa"
        ));
        assert!(!is_official_github_release_page_url(
            "http://github.com/HuangRichy/mistake-book/releases/tag/v0.4.0"
        ));
        assert!(!is_official_github_release_page_url(
            "https://evil.example/HuangRichy/mistake-book/releases/tag/v0.4.0"
        ));
        assert!(!is_official_github_release_page_url(
            "https://github.com/HuangRichy/other-repo/releases/tag/v0.4.0"
        ));
        assert!(!is_official_github_release_page_url(
            "https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.0/../../evil"
        ));
    }

    #[test]
    fn semver_ordering_matches_shared_policy_and_excludes_setup_tags() {
        let ordered = [
            "v0.3.6",
            "v0.4.0-snapshot.2",
            "v0.4.0-snapshot.10",
            "v0.4.0-alpha.1",
            "v0.4.0-beta.1",
            "v0.4.0-rc.1",
            "v0.4.0",
        ];
        for i in 0..ordered.len() - 1 {
            assert_eq!(
                compare_semver_tags(ordered[i], ordered[i + 1]),
                Ordering::Less,
                "expected {} < {}",
                ordered[i],
                ordered[i + 1]
            );
        }
        assert_eq!(
            compare_semver_tags("setup-v0.4.0-snapshot.7", "setup-v0.4.0-snapshot.10"),
            Ordering::Less
        );

        let releases = vec![
            GhRelease {
                tag_name: "setup-v9.9.9".into(),
                name: None,
                published_at: None,
                draft: Some(false),
                prerelease: Some(false),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-unsigned.ipa".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/setup-v9.9.9/MistakeBook-unsigned.ipa".into(),
                    size: 5000,
                    digest: None,
                }],
            },
            GhRelease {
                tag_name: "v0.3.5".into(),
                name: None,
                published_at: None,
                draft: Some(false),
                prerelease: Some(false),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-unsigned.ipa".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/v0.3.5/MistakeBook-unsigned.ipa".into(),
                    size: 5000,
                    digest: None,
                }],
            },
            GhRelease {
                tag_name: "v0.3.6".into(),
                name: None,
                published_at: None,
                draft: Some(false),
                prerelease: Some(false),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-unsigned.ipa".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/v0.3.6/MistakeBook-unsigned.ipa".into(),
                    size: 5000,
                    digest: None,
                }],
            },
        ];
        let best = select_best_mobile_release(releases, "stable").unwrap();
        assert_eq!(best.tag_name, "v0.3.6");
    }

    #[test]
    fn verify_file_integrity_fails_closed_without_sha256() {
        let tmp = std::env::temp_dir().join(format!("mb_verify_test_{}.ipa", uuid::Uuid::new_v4()));
        let mut content = vec![0x50u8, 0x4B, 0x03, 0x04];
        content.resize(2048, 0x41);
        std::fs::write(&tmp, &content).unwrap();

        assert!(verify_file_integrity(&tmp, 2048, None).is_err());
        assert!(verify_file_integrity(&tmp, 2048, Some("not-a-sha256")).is_err());

        let mut hasher = Sha256::new();
        hasher.update(&content);
        let good_sha = hex::encode(hasher.finalize());
        assert!(verify_file_integrity(&tmp, 2048, Some(&good_sha)).is_ok());
        assert!(verify_file_integrity(&tmp, 0, Some(&good_sha)).is_ok());
        assert!(verify_file_integrity(&tmp, 9999, Some(&good_sha)).is_err());

        let _ = std::fs::remove_file(&tmp);
    }

    #[test]
    fn path_segment_guard_blocks_traversal_and_encoded_chars() {
        assert!(is_safe_url_path_segment("v0.4.0-snapshot.7"));
        assert!(is_safe_url_path_segment("MistakeBook-unsigned.ipa"));
        assert!(!is_safe_url_path_segment("../evil"));
        assert!(!is_safe_url_path_segment("a%2fb"));
        assert!(!is_safe_url_path_segment("tag?foo=bar"));
        assert!(!is_safe_url_path_segment(""));
    }

    #[test]
    fn dual_update_filters_prerelease_by_channel() {
        let releases = vec![
            GhRelease {
                tag_name: "v0.4.0-snapshot.6".into(),
                name: Some("Snapshot 6".into()),
                published_at: None,
                draft: Some(false),
                prerelease: Some(true),
                html_url: Some(
                    "https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.0-snapshot.6"
                        .into(),
                ),
                assets: vec![
                    GhAsset {
                        name: "MistakeBook-Setup-v0.4.0-snapshot.6-macOS-universal.dmg".into(),
                        browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/v0.4.0-snapshot.6/MistakeBook-Setup-v0.4.0-snapshot.6-macOS-universal.dmg".into(),
                        size: 100,
                        digest: None,
                    },
                    GhAsset {
                        name: "MistakeBook-unsigned.ipa".into(),
                        browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/v0.4.0-snapshot.6/MistakeBook-unsigned.ipa".into(),
                        size: 200,
                        digest: None,
                    },
                ],
            },
            GhRelease {
                tag_name: "v0.3.6".into(),
                name: Some("Stable 0.3.6".into()),
                published_at: None,
                draft: Some(false),
                prerelease: Some(false),
                html_url: Some("https://evil.example/hijack".into()),
                assets: vec![
                    GhAsset {
                        name: "MistakeBook-Setup-v0.3.6-macOS-universal.dmg".into(),
                        browser_download_url: "https://evil.example/fake.dmg".into(),
                        size: 100,
                        digest: None,
                    },
                    GhAsset {
                        name: "MistakeBook-unsigned.ipa".into(),
                        browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/v0.3.6/MistakeBook-unsigned.ipa".into(),
                        size: 200,
                        digest: None,
                    },
                ],
            },
        ];

        let stable = extract_dual_update_targets(&releases, "stable", true);
        assert_eq!(stable.channel, "stable");
        assert_eq!(stable.mobile.as_ref().unwrap().tag, "v0.3.6");
        assert!(
            stable.setup.as_ref().unwrap().download_url.starts_with(
                "https://github.com/HuangRichy/mistake-book/releases/download/v0.3.6/"
            )
        );
        assert!(
            stable
                .setup
                .as_ref()
                .unwrap()
                .release_url
                .starts_with("https://github.com/HuangRichy/mistake-book/releases/tag/v0.3.6")
        );

        let snap = extract_dual_update_targets(&releases, "snapshot", false);
        assert_eq!(snap.mobile.as_ref().unwrap().tag, "v0.4.0-snapshot.6");
        assert!(snap.mobile.as_ref().unwrap().is_prerelease);
    }

    #[test]
    fn dual_update_picks_highest_semver_regardless_of_array_order() {
        let releases = vec![
            GhRelease {
                tag_name: "v0.4.0-snapshot.2".into(),
                name: None,
                published_at: None,
                draft: Some(false),
                prerelease: Some(true),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-unsigned.ipa".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/v0.4.0-snapshot.2/MistakeBook-unsigned.ipa".into(),
                    size: 100,
                    digest: None,
                }],
            },
            GhRelease {
                tag_name: "v0.4.0-snapshot.10".into(),
                name: None,
                published_at: None,
                draft: Some(false),
                prerelease: Some(true),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-unsigned.ipa".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/v0.4.0-snapshot.10/MistakeBook-unsigned.ipa".into(),
                    size: 100,
                    digest: None,
                }],
            },
            GhRelease {
                tag_name: "v0.4.0-rc.1".into(),
                name: None,
                published_at: None,
                draft: Some(false),
                prerelease: Some(true),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-unsigned.ipa".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/v0.4.0-rc.1/MistakeBook-unsigned.ipa".into(),
                    size: 100,
                    digest: None,
                }],
            },
        ];

        let snap = extract_dual_update_targets(&releases, "snapshot", true);
        assert_eq!(snap.mobile.as_ref().unwrap().tag, "v0.4.0-rc.1");
    }

    #[test]
    fn parse_sha256sums_handles_formats_unique_ipa_fallback_and_rejects_ambiguous() {
        let h1 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let h2 = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

        // Binary mode marker (*), ./ and .\, CRLF, case-insensitive match
        let sums = format!(
            "# comment\r\n{h1} *./MistakeBook-Unsigned.IPA\r\n{h2}  .\\other-setup.dmg\r\n"
        );
        assert_eq!(
            parse_sha256sums(&sums, "MistakeBook-unsigned.ipa").as_deref(),
            Some(h1)
        );
        assert_eq!(
            parse_sha256sums(&sums, "other-setup.dmg").as_deref(),
            Some(h2)
        );

        // Filename with spaces after single space + *
        let spaced = format!("{h1} *My App Unsigned.ipa\r\n");
        assert_eq!(
            parse_sha256sums(&spaced, "My App Unsigned.ipa").as_deref(),
            Some(h1)
        );

        // Unique .ipa fallback: live v0.4.0 asset MistakeBook-v0.4.0-unsigned.ipa vs SHA256SUMS MistakeBook-unsigned.ipa
        let v040_sums = format!(
            "{h1}  MistakeBook-unsigned.ipa\r\n{h2}  MistakeBook-Setup-v0.4.0-macOS-universal.dmg\r\n"
        );
        assert_eq!(
            parse_sha256sums(&v040_sums, "MistakeBook-v0.4.0-unsigned.ipa").as_deref(),
            Some(h1)
        );
        // Non-.ipa target must not fall back to .ipa hash
        assert!(parse_sha256sums(&v040_sums, "missing.dmg").is_none());

        // Ambiguous (>1 distinct .ipa hashes) must Fail-Closed
        let ambiguous =
            format!("{h1}  MistakeBook-unsigned.ipa\r\n{h2}  MistakeBook-other.ipa\r\n");
        assert!(parse_sha256sums(&ambiguous, "MistakeBook-v0.4.0-unsigned.ipa").is_none());
        // Duplicate entries for the same unique .ipa hash remain accepted
        let same_hash_dup =
            format!("{h1}  MistakeBook-unsigned.ipa\n{h1}  MistakeBook-v0.4.0-unsigned.ipa\n");
        assert_eq!(
            parse_sha256sums(&same_hash_dup, "MistakeBook-v0.4.0-unsigned.ipa").as_deref(),
            Some(h1)
        );
    }

    #[test]
    fn extract_official_sha256_from_release_assets_is_fail_closed() {
        let h1 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let h2 = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

        let unique_assets = vec![GhAsset {
            name: "MistakeBook-v0.4.0-unsigned.ipa".into(),
            browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/v0.4.0/MistakeBook-v0.4.0-unsigned.ipa".into(),
            size: 123,
            digest: Some(format!("sha256:{h1}")),
        }];
        assert_eq!(
            extract_official_sha256_from_release_assets(&unique_assets, "MistakeBook-unsigned.ipa")
                .as_deref(),
            Some(h1)
        );

        let ambiguous_assets = vec![
            GhAsset {
                name: "a.ipa".into(),
                browser_download_url: "https://example.com/a.ipa".into(),
                size: 1,
                digest: Some(format!("sha256:{h1}")),
            },
            GhAsset {
                name: "b.ipa".into(),
                browser_download_url: "https://example.com/b.ipa".into(),
                size: 1,
                digest: Some(format!("sha256:{h2}")),
            },
        ];
        assert!(extract_official_sha256_from_release_assets(&ambiguous_assets, "c.ipa").is_none());

        let exact_without_digest = vec![
            GhAsset {
                name: "MistakeBook-unsigned.ipa".into(),
                browser_download_url: "https://example.com/a.ipa".into(),
                size: 1,
                digest: None,
            },
            GhAsset {
                name: "other.ipa".into(),
                browser_download_url: "https://example.com/b.ipa".into(),
                size: 1,
                digest: Some(format!("sha256:{h1}")),
            },
        ];
        assert!(
            extract_official_sha256_from_release_assets(
                &exact_without_digest,
                "MistakeBook-unsigned.ipa"
            )
            .is_none()
        );
    }

    #[test]
    fn official_redirect_hosts_include_github_release_cdns() {
        for url_str in [
            "https://github.com/HuangRichy/mistake-book/releases/download/v0.4.0/app.ipa",
            "https://api.github.com/repos/HuangRichy/mistake-book/releases/tags/v0.4.0",
            "https://objects.githubusercontent.com/github-production-release-asset/123",
            "https://objects-origin.githubusercontent.com/github-production-release-asset/123",
            "https://release-assets.githubusercontent.com/github-production-release-asset/123",
            "https://github-releases.githubusercontent.com/123/asset",
            "https://raw.githubusercontent.com/HuangRichy/mistake-book/main/README.md",
        ] {
            let parsed = url::Url::parse(url_str).unwrap();
            assert!(
                is_allowed_official_redirect_url(&parsed),
                "expected allowed official redirect: {url_str}"
            );
        }

        let evil = url::Url::parse("https://evil.example.com/payload").unwrap();
        assert!(!is_allowed_official_redirect_url(&evil));
    }

    #[test]
    fn safe_https_redirect_url_blocks_ssrf_and_insecure_hops() {
        assert!(is_allowed_safe_https_redirect_url(
            &url::Url::parse("https://gh-proxy.com/https://github.com/a").unwrap()
        ));
        assert!(!is_allowed_safe_https_redirect_url(
            &url::Url::parse("http://gh-proxy.com/a").unwrap()
        ));
        assert!(!is_allowed_safe_https_redirect_url(
            &url::Url::parse("https://user:pass@gh-proxy.com/a").unwrap()
        ));
        assert!(!is_allowed_safe_https_redirect_url(
            &url::Url::parse("https://127.0.0.1/a").unwrap()
        ));
        assert!(!is_allowed_safe_https_redirect_url(
            &url::Url::parse("https://169.254.169.254/latest/meta-data/").unwrap()
        ));
        assert!(!is_allowed_safe_https_redirect_url(
            &url::Url::parse("https://[::ffff:192.0.0.1]/a").unwrap()
        ));
        assert!(!is_allowed_safe_https_redirect_url(
            &url::Url::parse("https://[::ffff:198.18.0.1]/a").unwrap()
        ));
    }

    #[test]
    fn atom_and_stable_channel_exclude_prerelease_and_non_semver_tags() {
        let atom = r#"
<feed>
  <entry><link href="https://github.com/HuangRichy/mistake-book/releases/tag/setup-v0.4.1"/></entry>
  <entry><link href="https://github.com/HuangRichy/mistake-book/releases/tag/nightly"/></entry>
  <entry><link href="https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.1-rc.1"/></entry>
  <entry><link href="https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.0"/></entry>
</feed>"#;
        assert!(!is_stable_semver_tag("nightly"));
        assert!(!is_stable_semver_tag("v0.4.1-rc.1"));
        assert!(is_stable_semver_tag("v0.4.0"));
        assert_eq!(
            extract_app_tag_from_atom(atom, "stable").as_deref(),
            Some("v0.4.0")
        );
        assert_eq!(
            extract_app_tag_from_atom(atom, "snapshot").as_deref(),
            Some("nightly")
        );
    }
}

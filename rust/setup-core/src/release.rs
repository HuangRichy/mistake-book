use crate::state::{
    AppState, GITHUB_REPO, apply_file_permissions, desktop_updates_cache_dir, ensure_dir,
    is_disallowed_ip, is_disallowed_mirror_host, is_disallowed_mirror_host_with_dns, is_setup_tag,
    load_settings, rename_with_retry, validate_https_mirror, validate_update_channel,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering as AtomicOrdering;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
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
const RATE_LIMIT_BACKOFF_MSG: &str = "GitHub 接口触发限流，已进入冷却退避，请稍后再试。";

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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopSelfUpdateInfo {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: String,
    pub tag: String,
    pub channel: String,
    pub asset_name: String,
    pub download_url: String,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    pub sha256_official: bool,
    pub release_notes: String,
    pub release_url: String,
    pub is_prerelease: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopUpdateDownloadResult {
    pub file_path: String,
    pub file_name: String,
    pub sha256: String,
    pub size_bytes: u64,
}

#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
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

#[derive(Clone)]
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
}

/// Unified release cache state storing a single shared `backoff_until` across
/// `latest()`, `by_tag()`, and `check_dual_updates()` (P2-04).
#[derive(Default)]
struct ReleaseCacheState {
    latest: Option<CachedRelease>,
    by_tag: HashMap<String, CachedRelease>,
    dual: HashMap<String, DualUpdateCacheEntry>,
    backoff_until: Option<Instant>,
}

static RELEASE_CACHE: LazyLock<Mutex<ReleaseCacheState>> =
    LazyLock::new(|| Mutex::new(ReleaseCacheState::default()));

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
    let mut cache = RELEASE_CACHE.lock().await;
    cache.latest = None;
    cache.by_tag.clear();
    cache.dual.clear();
    cache.backoff_until = None;
}

/// Returns the remaining backoff duration if `RELEASE_CACHE.backoff_until` is in the future.
pub async fn active_backoff_remaining() -> Option<Duration> {
    let cache = RELEASE_CACHE.lock().await;
    let until = cache.backoff_until?;
    let now = Instant::now();
    if now < until {
        Some(until.duration_since(now))
    } else {
        None
    }
}

async fn record_backoff(duration: Duration) {
    let mut cache = RELEASE_CACHE.lock().await;
    let candidate = Instant::now() + duration;
    cache.backoff_until = Some(match cache.backoff_until {
        Some(existing) if existing > candidate => existing,
        _ => candidate,
    });
}

async fn clear_backoff() {
    let mut cache = RELEASE_CACHE.lock().await;
    cache.backoff_until = None;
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
    if let Some(port) = url.port()
        && port != 443
    {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let port = url.port_or_known_default().unwrap_or(443);
    url.host_str()
        .is_some_and(|h| !is_disallowed_mirror_host_with_dns(h, port))
}

fn validate_resolved_socket_addrs(
    addrs: Vec<std::net::SocketAddr>,
) -> std::io::Result<Vec<std::net::SocketAddr>> {
    if addrs.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "DNS 未返回任何可用的公网地址，已拦截连接。",
        ));
    }
    for addr in &addrs {
        if is_disallowed_ip(addr.ip()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "目标域名解析到本机或内网保留地址，已拦截连接。",
            ));
        }
    }
    Ok(addrs)
}

struct SafePublicDnsResolver;

impl reqwest::dns::Resolve for SafePublicDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            if is_disallowed_mirror_host(&host) {
                return Err(Box::new(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "目标主机属于本机或内网保留域名，已拦截连接。",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            let clean = host
                .trim()
                .trim_end_matches('.')
                .trim_start_matches('[')
                .trim_end_matches(']')
                .to_string();
            let addrs = tokio::task::spawn_blocking(
                move || -> std::io::Result<Vec<std::net::SocketAddr>> {
                    use std::net::ToSocketAddrs;
                    let resolved: Vec<std::net::SocketAddr> =
                        (clean.as_str(), 0u16).to_socket_addrs()?.collect();
                    validate_resolved_socket_addrs(resolved)
                },
            )
            .await
            .map_err(|e| {
                Box::new(std::io::Error::other(format!("DNS 解析任务异常中断：{e}")))
                    as Box<dyn std::error::Error + Send + Sync>
            })?
            .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?;

            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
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
        .dns_resolver(Arc::new(SafePublicDnsResolver))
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
        .dns_resolver(Arc::new(SafePublicDnsResolver))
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
        .dns_resolver(Arc::new(SafePublicDnsResolver))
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
    let expected_prefix = format!("/{GITHUB_REPO}/releases/download/");
    parsed.path().starts_with(&expected_prefix)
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
    let expected_prefix = format!("/{GITHUB_REPO}/releases/");
    parsed.path().starts_with(&expected_prefix)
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
    let stripped = if is_setup_tag(trimmed) {
        &trimmed[7..]
    } else {
        trimmed
    };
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
        || (!is_setup_tag(&rel.tag_name) && rel.tag_name.contains('-'))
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
    if resp.status().as_u16() == 403 || resp.status().as_u16() == 429 {
        record_backoff(parse_retry_after_duration(&resp)).await;
        return None;
    }
    if !resp.status().is_success() {
        return None;
    }
    let text = read_response_text_limited(resp, MAX_METADATA_BODY_BYTES)
        .await
        .ok()?;
    let rel: GhRelease = serde_json::from_str(&text).ok()?;
    extract_official_sha256_from_release_assets(&rel.assets, asset_name)
}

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
    if is_setup_tag(&tag) {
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

async fn discover_release_via_mirror_fallback(
    client: &reqwest::Client,
    mirror_key: &str,
    channel: &str,
) -> Option<ReleaseInfo> {
    let mut discovered_tag: Option<String> = None;
    let mut landed_on_setup_tag = false;

    let latest_web_url = format!("https://github.com/{GITHUB_REPO}/releases/latest");
    if let Ok(mirrored_latest) = apply_mirror(&latest_web_url, mirror_key) {
        if let Ok(no_redir) = no_redirect_metadata_client()
            && let Ok(resp) = no_redir.get(&mirrored_latest).send().await
            && let Some(loc) = resp.headers().get(reqwest::header::LOCATION)
            && let Ok(loc_str) = loc.to_str()
            && let Some(raw_tag) = extract_raw_tag_from_release_url(loc_str)
        {
            if is_setup_tag(&raw_tag) {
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
                if !is_setup_tag(&raw_tag)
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
            !is_setup_tag(&rel.tag_name)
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
        if let Some(until) = cache.backoff_until
            && Instant::now() < until
        {
            if let Some(entry) = cache.latest.as_ref()
                && entry.mirror_key == cache_key
            {
                return Ok(entry.info.clone());
            }
            return Err(RATE_LIMIT_BACKOFF_MSG.into());
        }
        if let Some(entry) = cache.latest.as_ref()
            && entry.mirror_key == cache_key
            && entry.fetched_at.elapsed() < RELEASE_CACHE_TTL
        {
            return Ok(entry.info.clone());
        }
    }

    let client = metadata_client()?;
    let api_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=30");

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
        match client
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if status == 403 || status == 429 {
                    let backoff = parse_retry_after_duration(&resp);
                    record_backoff(backoff).await;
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

    if releases_opt.is_none()
        && !mirror_key.is_empty()
        && let Some(fallback_info) =
            discover_release_via_mirror_fallback(&client, &mirror_key, &channel).await
        && (channel != "stable" || is_stable_semver_tag(&fallback_info.tag))
    {
        let mut cache = RELEASE_CACHE.lock().await;
        cache.latest = Some(CachedRelease {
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

    let mut cache = RELEASE_CACHE.lock().await;
    cache.backoff_until = None;
    cache.latest = Some(CachedRelease {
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
    let cache_key = format!("{clean_tag}|{mirror_key}");

    {
        let cache = RELEASE_CACHE.lock().await;
        if let Some(until) = cache.backoff_until
            && Instant::now() < until
        {
            if let Some(entry) = cache.by_tag.get(&cache_key) {
                return Ok(entry.info.clone());
            }
            return Err(RATE_LIMIT_BACKOFF_MSG.into());
        }
        if let Some(entry) = cache.by_tag.get(&cache_key)
            && entry.fetched_at.elapsed() < RELEASE_CACHE_TTL
        {
            return Ok(entry.info.clone());
        }
    }

    let client = metadata_client()?;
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
        match client
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if status == 403 || status == 429 {
                    let backoff = parse_retry_after_duration(&resp);
                    record_backoff(backoff).await;
                    last_err = RATE_LIMIT_BACKOFF_MSG.into();
                    continue;
                }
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
                                clear_backoff().await;
                                let mut cache = RELEASE_CACHE.lock().await;
                                cache.by_tag.insert(
                                    cache_key,
                                    CachedRelease {
                                        mirror_key,
                                        fetched_at: Instant::now(),
                                        info: info.clone(),
                                    },
                                );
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
        let info = ReleaseInfo {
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
        };
        let mut cache = RELEASE_CACHE.lock().await;
        cache.by_tag.insert(
            cache_key,
            CachedRelease {
                mirror_key,
                fetched_at: Instant::now(),
                info: info.clone(),
            },
        );
        return Ok(info);
    }

    Err(if last_err.is_empty() {
        format!("未找到版本 {clean_tag}，请改用最新正式版或选择本地 .ipa 文件。")
    } else {
        last_err
    })
}

#[allow(clippy::too_many_arguments)]
async fn download_single_attempt(
    state: &AppState,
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
            state.emit_progress(source, format!("正在下载 {}…", info.asset_name), pct);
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
    state: &AppState,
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
            state.emit_progress(
                source,
                format!("已校验并复用本地缓存 {}", info.asset_name),
                35,
            );
            return Ok(dest);
        } else {
            let _ = std::fs::remove_file(&dest);
        }
    }

    state.emit_progress(source, format!("正在下载 {}…", info.asset_name), 10);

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
            state,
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
                    state.emit_progress(source, "镜像下载失败，正在自动回退直连 GitHub 重试…", 10);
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
        if !is_setup_tag(&rel.tag_name) {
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
        let cache = RELEASE_CACHE.lock().await;
        if let Some(until) = cache.backoff_until
            && Instant::now() < until
        {
            if let Some(entry) = cache.dual.get(&cache_key)
                && let Some(ref res) = entry.result
            {
                return Ok(res.clone());
            }
            return Err(RATE_LIMIT_BACKOFF_MSG.into());
        }
        if let Some(entry) = cache.dual.get(&cache_key) {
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
        .dns_resolver(Arc::new(SafePublicDnsResolver))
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
                        let mut cache = RELEASE_CACHE.lock().await;
                        cache.backoff_until = None;
                        let entry = cache.dual.entry(cache_key).or_default();
                        entry.fetched_at = Some(Instant::now());
                        return Ok(res);
                    }
                    last_err = "HTTP 304（本地无缓存结果）".into();
                    continue;
                }
                if status == 403 || status == 429 {
                    let backoff = parse_retry_after_duration(&resp);
                    record_backoff(backoff).await;
                    let cache = RELEASE_CACHE.lock().await;
                    if let Some(entry) = cache.dual.get(&cache_key)
                        && let Some(res) = entry.result.clone()
                    {
                        return Ok(res);
                    }
                    last_err = RATE_LIMIT_BACKOFF_MSG.into();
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
                            let mut cache = RELEASE_CACHE.lock().await;
                            cache.backoff_until = None;
                            let entry = cache.dual.entry(cache_key).or_default();
                            entry.fetched_at = Some(Instant::now());
                            entry.result = Some(parsed.clone());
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

const MAX_DESKTOP_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;
const MIN_DESKTOP_INSTALLER_BYTES: u64 = 1024;
const MAX_RELEASE_NOTES_CHARS: usize = 2000;
const DESKTOP_UPDATE_CANCELLED_MSG: &str = "已取消下载桌面端更新。";
const DESKTOP_MISSING_OFFICIAL_SHA_MSG: &str =
    "无法从官方 GitHub 获取该桌面端版本的 SHA-256 校验值，已拒绝下载。";

fn desktop_target_os() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        std::env::consts::OS
    }
}

fn normalize_version_str(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = if is_setup_tag(trimmed) {
        &trimmed[7..]
    } else {
        trimmed
    };
    stripped.trim_start_matches(['v', 'V']).trim().to_string()
}

fn trim_release_notes(raw: Option<&str>) -> String {
    let trimmed = raw.unwrap_or("").trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut chars = trimmed.chars();
    let collected: String = chars.by_ref().take(MAX_RELEASE_NOTES_CHARS).collect();
    if chars.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

/// Matches canonical desktop installer filenames for the requested OS (case-insensitive).
/// - Windows (`"windows"`): `MistakeBook-Setup-v*-Windows-x64-setup.exe`
/// - macOS (`"macos"`): `MistakeBook-Setup-v*-macOS-universal.dmg`
pub fn match_desktop_asset_name(name: &str, target_os: &str) -> bool {
    let trimmed = name.trim();
    if !is_safe_url_path_segment(trimmed) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    let os_lower = target_os.trim().to_ascii_lowercase();
    let prefix = "mistakebook-setup-v";
    let suffix = match os_lower.as_str() {
        "windows" => "-windows-x64-setup.exe",
        "macos" => "-macos-universal.dmg",
        _ => return false,
    };
    if let Some(rest) = lower.strip_prefix(prefix)
        && let Some(ver) = rest.strip_suffix(suffix)
    {
        return !ver.is_empty();
    }
    false
}

fn is_valid_desktop_installer_filename(raw: &str) -> bool {
    let trimmed = raw.trim();
    if !is_safe_url_path_segment(trimmed) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    lower.ends_with(".exe") || lower.ends_with(".dmg")
}

fn resolve_desktop_destination(
    url: &str,
    dest_path: Option<&str>,
) -> Result<(String, PathBuf), String> {
    let candidate = if let Some(custom) = dest_path.map(str::trim).filter(|s| !s.is_empty()) {
        custom.to_string()
    } else {
        let parsed = url::Url::parse(url).map_err(|_| "更新包下载地址格式无效。".to_string())?;
        parsed
            .path_segments()
            .and_then(|mut segs| segs.next_back())
            .map(ToString::to_string)
            .unwrap_or_default()
    };
    if !is_valid_desktop_installer_filename(&candidate) {
        return Err("目标文件名不合法（仅允许单个安全的 .exe 或 .dmg 文件名）。".into());
    }
    let cache_dir = desktop_updates_cache_dir();
    let dest = cache_dir.join(&candidate);
    if dest.parent() != Some(cache_dir.as_path()) {
        return Err("检测到异常下载路径，已拒绝写入。".into());
    }
    Ok((candidate, dest))
}

fn select_best_desktop_release<'a>(
    releases: &'a [GhRelease],
    channel: &str,
    target_os: &str,
) -> Option<(&'a GhRelease, &'a GhAsset)> {
    let mut best: Option<(&'a GhRelease, &'a GhAsset)> = None;
    for rel in releases {
        if !release_matches_channel(rel, channel) || !is_safe_url_path_segment(&rel.tag_name) {
            continue;
        }
        let Some(asset) = rel
            .assets
            .iter()
            .find(|a| match_desktop_asset_name(&a.name, target_os))
        else {
            continue;
        };
        let replace = best.is_none_or(|(cur, _)| {
            compare_semver_tags(&rel.tag_name, &cur.tag_name) == Ordering::Greater
        });
        if replace {
            best = Some((rel, asset));
        }
    }
    best
}

fn extract_setup_tag_from_atom(xml: &str, channel: &str) -> Option<String> {
    let mut search_from = 0usize;
    let marker = "/releases/tag/";
    while let Some(pos) = xml[search_from..].find(marker) {
        let abs = search_from + pos;
        if let Some(tag) = extract_raw_tag_from_release_url(&xml[abs..])
            && is_setup_tag(&tag)
            && (channel != "stable" || is_stable_semver_tag(&tag))
        {
            return Some(tag);
        }
        search_from = abs + marker.len();
    }
    None
}

fn extract_desktop_asset_from_expanded_assets(
    html: &str,
    tag: &str,
    target_os: &str,
) -> Option<String> {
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
        if match_desktop_asset_name(raw_name, target_os) {
            return Some(raw_name.to_string());
        }
        search_from = start;
    }
    None
}

async fn discover_desktop_release_via_mirror(
    client: &reqwest::Client,
    mirror_key: &str,
    channel: &str,
    target_os: &str,
    current_version: &str,
) -> Option<DesktopSelfUpdateInfo> {
    let atom_url = format!("https://github.com/{GITHUB_REPO}/releases.atom");
    let mirrored_atom = apply_mirror(&atom_url, mirror_key).ok()?;
    let resp = client.get(&mirrored_atom).send().await.ok()?;
    if !resp.status().is_success() || !is_xml_or_atom_content_type(&resp) {
        return None;
    }
    let xml = read_response_text_limited(resp, MAX_METADATA_BODY_BYTES)
        .await
        .ok()?;
    let tag = extract_setup_tag_from_atom(&xml, channel)?;
    if !is_safe_url_path_segment(&tag) {
        return None;
    }

    let expanded_url = format!("https://github.com/{GITHUB_REPO}/releases/expanded_assets/{tag}");
    let mirrored_expanded = apply_mirror(&expanded_url, mirror_key).ok()?;
    let exp_resp = client.get(&mirrored_expanded).send().await.ok()?;
    if !exp_resp.status().is_success() {
        return None;
    }
    let html = read_response_text_limited(exp_resp, MAX_METADATA_BODY_BYTES)
        .await
        .ok()?;
    let asset_name = extract_desktop_asset_from_expanded_assets(&html, &tag, target_os)?;

    let download_url =
        format!("https://github.com/{GITHUB_REPO}/releases/download/{tag}/{asset_name}");
    let release_url = format!("https://github.com/{GITHUB_REPO}/releases/tag/{tag}");
    let sums_url =
        format!("https://github.com/{GITHUB_REPO}/releases/download/{tag}/SHA256SUMS.txt");
    // Fail-Closed: SHA-256 is ALWAYS fetched directly from official GitHub, never via mirror.
    let official_sha256 = fetch_official_sha256_from_sums(&sums_url, &asset_name).await;
    let has_update = compare_semver_tags(&tag, current_version) == Ordering::Greater;
    let is_prerelease = parse_semver_tag(&tag).is_some_and(|p| !p.prerelease.is_empty());

    Some(DesktopSelfUpdateInfo {
        has_update,
        current_version: normalize_version_str(current_version),
        latest_version: normalize_version_str(&tag),
        tag,
        channel: channel.to_string(),
        asset_name,
        download_url,
        size_bytes: 0,
        sha256_official: official_sha256.is_some(),
        sha256: official_sha256,
        release_notes: String::new(),
        release_url,
        is_prerelease,
    })
}

fn no_desktop_update_info(current_version: &str, channel: &str) -> DesktopSelfUpdateInfo {
    let norm = normalize_version_str(current_version);
    DesktopSelfUpdateInfo {
        has_update: false,
        current_version: norm.clone(),
        latest_version: norm,
        tag: String::new(),
        channel: channel.to_string(),
        asset_name: String::new(),
        download_url: String::new(),
        size_bytes: 0,
        sha256: None,
        sha256_official: false,
        release_notes: String::new(),
        release_url: String::new(),
        is_prerelease: false,
    }
}

pub async fn check_desktop_self_update(
    current_version: &str,
    channel_override: Option<String>,
) -> Result<DesktopSelfUpdateInfo, String> {
    if active_backoff_remaining().await.is_some() {
        return Err(RATE_LIMIT_BACKOFF_MSG.into());
    }

    let settings = load_settings();
    let mirror_key = settings.github_mirror.trim().to_string();
    let channel = match channel_override {
        Some(raw) => validate_update_channel(&raw),
        None => validate_update_channel(&settings.update_channel),
    };
    let target_os = desktop_target_os();

    let client = metadata_client()?;
    let api_url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=30");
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
        match client
            .get(&url)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if status == 403 || status == 429 {
                    record_backoff(parse_retry_after_duration(&resp)).await;
                    last_err = RATE_LIMIT_BACKOFF_MSG.into();
                    continue;
                }
                if !resp.status().is_success() {
                    last_err = format!("HTTP {status}");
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
                last_err = e.to_string();
            }
        }
    }

    if releases_opt.is_none()
        && !mirror_key.is_empty()
        && let Some(fallback) = discover_desktop_release_via_mirror(
            &client,
            &mirror_key,
            &channel,
            target_os,
            current_version,
        )
        .await
    {
        return Ok(fallback);
    }

    let (releases, from_official_api) =
        releases_opt.ok_or_else(|| format!("检查桌面端更新失败：{last_err}"))?;

    clear_backoff().await;

    let Some((best_rel, best_asset)) = select_best_desktop_release(&releases, &channel, target_os)
    else {
        return Ok(no_desktop_update_info(current_version, &channel));
    };

    if !is_safe_url_path_segment(&best_rel.tag_name) || !is_safe_url_path_segment(&best_asset.name)
    {
        return Ok(no_desktop_update_info(current_version, &channel));
    }

    let canonical_dl = format!(
        "https://github.com/{GITHUB_REPO}/releases/download/{}/{}",
        best_rel.tag_name, best_asset.name
    );
    let download_url =
        if from_official_api && is_official_github_url(&best_asset.browser_download_url) {
            best_asset.browser_download_url.clone()
        } else {
            canonical_dl
        };

    let canonical_page = format!(
        "https://github.com/{GITHUB_REPO}/releases/tag/{}",
        best_rel.tag_name
    );
    let release_url = if from_official_api {
        best_rel
            .html_url
            .as_deref()
            .filter(|u| is_official_github_release_page_url(u))
            .map(ToString::to_string)
            .unwrap_or(canonical_page)
    } else {
        canonical_page
    };

    // Fail-Closed SHA-256: ONLY accept official GitHub API asset digest or direct official SHA256SUMS.txt.
    let mut official_sha256 = if from_official_api {
        best_asset.digest.as_deref().and_then(parse_sha256_hex)
    } else {
        None
    };
    if official_sha256.is_none() {
        let sums_url = format!(
            "https://github.com/{GITHUB_REPO}/releases/download/{}/SHA256SUMS.txt",
            best_rel.tag_name
        );
        official_sha256 = fetch_official_sha256_from_sums(&sums_url, &best_asset.name).await;
    }

    let has_update = compare_semver_tags(&best_rel.tag_name, current_version) == Ordering::Greater;
    let is_prerelease = is_prerelease_release(best_rel);

    Ok(DesktopSelfUpdateInfo {
        has_update,
        current_version: normalize_version_str(current_version),
        latest_version: normalize_version_str(&best_rel.tag_name),
        tag: best_rel.tag_name.clone(),
        channel,
        asset_name: best_asset.name.clone(),
        download_url,
        size_bytes: best_asset.size,
        sha256_official: official_sha256.is_some(),
        sha256: official_sha256,
        release_notes: trim_release_notes(best_rel.body.as_deref()),
        release_url,
        is_prerelease,
    })
}

fn emit_desktop_update_progress(
    state: &AppState,
    percent: u32,
    downloaded_bytes: u64,
    total_bytes: u64,
    stage: &str,
    message: impl Into<String>,
) {
    state.emit_event(
        "desktop-update-progress",
        serde_json::json!({
            "percent": percent.min(100),
            "downloaded_bytes": downloaded_bytes,
            "total_bytes": total_bytes,
            "stage": stage,
            "message": message.into(),
        }),
    );
}

async fn download_desktop_update_stream(
    state: &AppState,
    client: &reqwest::Client,
    request_url: &str,
    expected_sha256_lower: &str,
    dest: &Path,
    file_name: &str,
) -> Result<DesktopUpdateDownloadResult, String> {
    if state.desktop_update_cancel.load(AtomicOrdering::SeqCst) {
        emit_desktop_update_progress(state, 0, 0, 0, "cancelled", DESKTOP_UPDATE_CANCELLED_MSG);
        return Err(DESKTOP_UPDATE_CANCELLED_MSG.into());
    }

    let part_path = dest.with_file_name(format!("{file_name}.part"));
    let _ = std::fs::remove_file(&part_path);
    let mut guard = TempFileGuard::new(part_path.clone());

    let resp = client.get(request_url).send().await.map_err(|e| {
        let msg = format!("下载桌面端更新失败：{e}");
        emit_desktop_update_progress(state, 0, 0, 0, "error", &msg);
        msg
    })?;
    if !resp.status().is_success() {
        let msg = format!("下载桌面端更新失败（HTTP {}）。", resp.status());
        emit_desktop_update_progress(state, 0, 0, 0, "error", &msg);
        return Err(msg);
    }

    let total_bytes = resp.content_length().unwrap_or(0);
    if total_bytes > MAX_DESKTOP_INSTALLER_BYTES {
        let msg = "桌面端安装包体积超过安全上限（512 MB），已中止下载。".to_string();
        emit_desktop_update_progress(state, 0, 0, total_bytes, "error", &msg);
        return Err(msg);
    }

    emit_desktop_update_progress(state, 0, 0, total_bytes, "downloading", "正在下载更新包…");

    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| format!("创建临时更新文件失败：{e}"))?;
    let mut stream = resp.bytes_stream();
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_pct: u32 = 0;
    let mut last_emit = Instant::now();

    while let Some(chunk) = stream.next().await {
        if state.desktop_update_cancel.load(AtomicOrdering::SeqCst) {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            emit_desktop_update_progress(
                state,
                last_pct,
                downloaded,
                total_bytes,
                "cancelled",
                DESKTOP_UPDATE_CANCELLED_MSG,
            );
            return Err(DESKTOP_UPDATE_CANCELLED_MSG.into());
        }
        let bytes = match chunk {
            Ok(b) => b,
            Err(e) => {
                drop(file);
                let _ = std::fs::remove_file(&part_path);
                let msg = format!("下载中断：{e}");
                emit_desktop_update_progress(
                    state,
                    last_pct,
                    downloaded,
                    total_bytes,
                    "error",
                    &msg,
                );
                return Err(msg);
            }
        };
        downloaded = downloaded.saturating_add(bytes.len() as u64);
        if downloaded > MAX_DESKTOP_INSTALLER_BYTES {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            let msg = "下载文件超过安全上限（512 MB），已中止并删除临时文件。".to_string();
            emit_desktop_update_progress(state, last_pct, downloaded, total_bytes, "error", &msg);
            return Err(msg);
        }
        hasher.update(&bytes);
        if let Err(e) = tokio::io::AsyncWriteExt::write_all(&mut file, &bytes).await {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            let msg = format!("写入临时更新文件失败：{e}");
            emit_desktop_update_progress(state, last_pct, downloaded, total_bytes, "error", &msg);
            return Err(msg);
        }

        let pct = if total_bytes > 0 {
            ((downloaded as f64 / total_bytes as f64) * 100.0).min(99.0) as u32
        } else {
            0
        };
        if pct != last_pct || last_emit.elapsed() >= Duration::from_millis(150) {
            last_pct = pct;
            last_emit = Instant::now();
            emit_desktop_update_progress(
                state,
                pct,
                downloaded,
                total_bytes,
                "downloading",
                format!("正在下载 {file_name}…"),
            );
        }
    }

    if let Err(e) = tokio::io::AsyncWriteExt::flush(&mut file).await {
        drop(file);
        let _ = std::fs::remove_file(&part_path);
        let msg = format!("刷新临时更新文件失败：{e}");
        emit_desktop_update_progress(state, last_pct, downloaded, total_bytes, "error", &msg);
        return Err(msg);
    }
    drop(file);

    if state.desktop_update_cancel.load(AtomicOrdering::SeqCst) {
        let _ = std::fs::remove_file(&part_path);
        emit_desktop_update_progress(
            state,
            last_pct,
            downloaded,
            total_bytes,
            "cancelled",
            DESKTOP_UPDATE_CANCELLED_MSG,
        );
        return Err(DESKTOP_UPDATE_CANCELLED_MSG.into());
    }

    if downloaded < MIN_DESKTOP_INSTALLER_BYTES && total_bytes == 0 {
        let _ = std::fs::remove_file(&part_path);
        let msg = "下载的更新包体积异常过小，已自动删除。".to_string();
        emit_desktop_update_progress(state, 0, downloaded, total_bytes, "error", &msg);
        return Err(msg);
    }

    let final_total = if total_bytes > 0 {
        total_bytes
    } else {
        downloaded
    };
    emit_desktop_update_progress(
        state,
        100,
        downloaded,
        final_total,
        "verifying",
        "正在校验官方 SHA-256…",
    );

    let actual_sha = hex::encode(hasher.finalize());
    if !actual_sha.eq_ignore_ascii_case(expected_sha256_lower) {
        let _ = std::fs::remove_file(&part_path);
        let msg = "安装包 SHA-256 校验不匹配，已立即删除临时文件以防篡改。".to_string();
        emit_desktop_update_progress(state, 0, downloaded, final_total, "error", &msg);
        return Err(msg);
    }

    apply_file_permissions(&part_path);
    rename_with_retry(&part_path, dest)?;
    guard.disarm();

    emit_desktop_update_progress(
        state,
        100,
        downloaded,
        final_total,
        "done",
        "更新包下载并校验完成。",
    );

    Ok(DesktopUpdateDownloadResult {
        file_path: dest.to_string_lossy().to_string(),
        file_name: file_name.to_string(),
        sha256: actual_sha.to_ascii_lowercase(),
        size_bytes: downloaded,
    })
}

pub async fn download_and_verify_desktop_update(
    state: Arc<AppState>,
    url: &str,
    expected_sha256: &str,
    dest_path: Option<&str>,
    mirror_override: Option<&str>,
) -> Result<DesktopUpdateDownloadResult, String> {
    state
        .desktop_update_cancel
        .store(false, AtomicOrdering::SeqCst);

    // Fail-Closed: validate 64-char hex SHA-256 and official GitHub HTTPS URL BEFORE starting.
    let expected_trimmed = expected_sha256.trim();
    if !is_valid_sha256_hex(expected_trimmed) {
        emit_desktop_update_progress(&state, 0, 0, 0, "error", DESKTOP_MISSING_OFFICIAL_SHA_MSG);
        return Err(DESKTOP_MISSING_OFFICIAL_SHA_MSG.into());
    }
    let expected_lower = expected_trimmed.to_ascii_lowercase();

    let clean_url = url.trim();
    if !is_official_github_url(clean_url) {
        let msg = "更新包下载地址必须来自官方 GitHub Releases（HTTPS）。".to_string();
        emit_desktop_update_progress(&state, 0, 0, 0, "error", &msg);
        return Err(msg);
    }

    let (file_name, dest) = resolve_desktop_destination(clean_url, dest_path)?;

    let mirror = match mirror_override {
        Some(raw) => validate_https_mirror(raw)?,
        None => {
            let s = load_settings();
            validate_https_mirror(&s.github_mirror)?
        }
    };

    let client = download_client()?;
    let mut attempts: Vec<(String, bool)> = Vec::new();
    if !mirror.is_empty()
        && let Ok(mirrored_url) = apply_mirror(clean_url, &mirror)
        && mirrored_url != clean_url
    {
        attempts.push((mirrored_url, true));
    }
    attempts.push((clean_url.to_string(), false));

    let mut last_err = String::new();
    for (idx, (attempt_url, is_mirror_attempt)) in attempts.iter().enumerate() {
        match download_desktop_update_stream(
            &state,
            &client,
            attempt_url,
            &expected_lower,
            &dest,
            &file_name,
        )
        .await
        {
            Ok(res) => return Ok(res),
            Err(e) => {
                if state.desktop_update_cancel.load(AtomicOrdering::SeqCst)
                    || e == DESKTOP_UPDATE_CANCELLED_MSG
                {
                    return Err(DESKTOP_UPDATE_CANCELLED_MSG.into());
                }
                log::warn!(
                    "Desktop update attempt {} (mirror={}) failed: {}",
                    idx + 1,
                    is_mirror_attempt,
                    e
                );
                last_err = e;
                if *is_mirror_attempt && idx + 1 < attempts.len() {
                    emit_desktop_update_progress(
                        &state,
                        0,
                        0,
                        0,
                        "downloading",
                        "镜像下载或校验失败，正在自动回退官方直连…",
                    );
                }
            }
        }
    }

    Err(last_err)
}

/// Removes stale `.exe`, `.dmg`, and `.part` files inside `desktop_updates_cache_dir()`.
pub fn cleanup_desktop_update_cache() -> usize {
    let dir = desktop_updates_cache_dir();
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return 0;
    };
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let lower = path
            .file_name()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        if (lower.ends_with(".exe") || lower.ends_with(".dmg") || lower.ends_with(".part"))
            && std::fs::remove_file(&path).is_ok()
        {
            removed += 1;
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn release_page_url_guard_accepts_only_official_repo() {
        assert!(is_official_github_release_page_url(
            "https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.2-beta.1"
        ));
        assert!(!is_official_github_release_page_url(
            "https://github.com:8443/HuangRichy/mistake-book/releases/tag/v0.4.2"
        ));
        assert!(!is_official_github_url(
            "https://github.com:8443/HuangRichy/mistake-book/releases/download/v0.4.2/app.ipa"
        ));
        assert!(!is_official_github_release_page_url(
            "http://github.com/HuangRichy/mistake-book/releases/tag/v0.4.2"
        ));
        assert!(!is_official_github_release_page_url(
            "https://evil.example/HuangRichy/mistake-book/releases/tag/v0.4.2"
        ));
        assert!(!is_official_github_release_page_url(
            "https://github.com/HuangRichy/other-repo/releases/tag/v0.4.2"
        ));
        assert!(!is_official_github_release_page_url(
            "https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.2/../../evil"
        ));
    }

    #[test]
    fn semver_ordering_and_case_insensitive_setup_tag_exclusion() {
        let ordered = [
            "v0.3.6",
            "v0.4.0-snapshot.2",
            "v0.4.0-snapshot.10",
            "v0.4.0-alpha.1",
            "v0.4.0-beta.1",
            "v0.4.0-rc.1",
            "v0.4.0",
            "v0.4.2-beta.1",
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
            compare_semver_tags("SETUP-V0.4.2-beta.1", "setup-v0.4.2-rc.1"),
            Ordering::Less
        );

        let releases = vec![
            GhRelease {
                tag_name: "SETUP-V9.9.9".into(),
                name: None,
                body: None,
                published_at: None,
                draft: Some(false),
                prerelease: Some(false),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-unsigned.ipa".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/SETUP-V9.9.9/MistakeBook-unsigned.ipa".into(),
                    size: 5000,
                    digest: None,
                }],
            },
            GhRelease {
                tag_name: "v0.4.1".into(),
                name: None,
                body: None,
                published_at: None,
                draft: Some(false),
                prerelease: Some(false),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-unsigned.ipa".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/v0.4.1/MistakeBook-unsigned.ipa".into(),
                    size: 5000,
                    digest: None,
                }],
            },
        ];
        let best = select_best_mobile_release(releases, "stable").unwrap();
        assert_eq!(best.tag_name, "v0.4.1");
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
    fn official_redirect_hosts_include_github_release_cdns() {
        for url_str in [
            "https://github.com/HuangRichy/mistake-book/releases/download/v0.4.2-beta.1/app.ipa",
            "https://api.github.com/repos/HuangRichy/mistake-book/releases/tags/v0.4.2-beta.1",
            "https://objects.githubusercontent.com/github-production-release-asset/123",
            "https://objects-origin.githubusercontent.com/github-production-release-asset/123",
            "https://release-assets.githubusercontent.com/github-production-release-asset/123",
            "https://github-releases.githubusercontent.com/123/asset",
            "https://raw.githubusercontent.com/HuangRichy/mistake-book/main/README.md",
        ] {
            let parsed = url::Url::parse(url_str).unwrap();
            assert!(is_allowed_official_redirect_url(&parsed));
        }

        let evil = url::Url::parse("https://evil.example.com/payload").unwrap();
        assert!(!is_allowed_official_redirect_url(&evil));
    }

    #[test]
    fn safe_https_redirect_url_blocks_ssrf_and_insecure_hops() {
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
            &url::Url::parse("https://10.0.0.5/a").unwrap()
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
        assert!(!is_allowed_safe_https_redirect_url(
            &url::Url::parse("https://printer.local/a").unwrap()
        ));
        assert!(!is_allowed_safe_https_redirect_url(
            &url::Url::parse("https://gh-proxy.com:8443/a").unwrap()
        ));
        assert!(!is_allowed_safe_https_redirect_url(
            &url::Url::parse("https://gh-proxy.com:8080/a").unwrap()
        ));
    }

    #[test]
    fn dns_resolver_validation_rejects_empty_or_any_disallowed_ip() {
        use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

        let public = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 0);
        let loopback_v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), 0);
        let private_v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)), 0);
        let link_local_v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)), 0);
        let cgnat_v4 = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)), 0);
        let ula_v6 = SocketAddr::new(IpAddr::V6(Ipv6Addr::new(0xfc00, 0, 0, 0, 0, 0, 0, 1)), 0);
        let mapped_v4 = SocketAddr::new(
            IpAddr::V6(Ipv4Addr::new(192, 168, 1, 1).to_ipv6_mapped()),
            0,
        );

        assert_eq!(
            validate_resolved_socket_addrs(vec![public]).unwrap(),
            vec![public]
        );
        assert_eq!(
            validate_resolved_socket_addrs(vec![]).unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
        for bad in [
            loopback_v4,
            private_v4,
            link_local_v4,
            cgnat_v4,
            ula_v6,
            mapped_v4,
        ] {
            let err = validate_resolved_socket_addrs(vec![public, bad]).unwrap_err();
            assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        }
    }

    #[tokio::test]
    async fn safe_public_dns_resolver_blocks_disallowed_hosts_before_connect() {
        use reqwest::dns::Resolve;
        use std::str::FromStr;

        let resolver = SafePublicDnsResolver;
        for host in [
            "localhost",
            "sub.localhost",
            "printer.local",
            "internal.home.arpa",
            "127.0.0.1",
            "10.0.0.1",
            "169.254.169.254",
            "::1",
            "::ffff:127.0.0.1",
        ] {
            let name = reqwest::dns::Name::from_str(host).unwrap();
            let err = resolver.resolve(name).await.err().expect("expected error");
            let io_err = err
                .downcast_ref::<std::io::Error>()
                .expect("expected io::Error");
            assert_eq!(
                io_err.kind(),
                std::io::ErrorKind::PermissionDenied,
                "host={host}"
            );
        }
    }

    #[test]
    fn atom_and_stable_channel_exclude_setup_and_prerelease_tags() {
        let atom = r#"
<feed>
  <entry><link href="https://github.com/HuangRichy/mistake-book/releases/tag/SETUP-V0.4.2"/></entry>
  <entry><link href="https://github.com/HuangRichy/mistake-book/releases/tag/nightly"/></entry>
  <entry><link href="https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.2-beta.1"/></entry>
  <entry><link href="https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.1"/></entry>
</feed>"#;
        assert_eq!(
            extract_app_tag_from_atom(atom, "stable").as_deref(),
            Some("v0.4.1")
        );
        assert_eq!(
            extract_app_tag_from_atom(atom, "snapshot").as_deref(),
            Some("nightly")
        );
    }

    #[tokio::test]
    async fn unified_release_cache_backoff_blocks_latest_by_tag_and_dual_updates() {
        invalidate_cache().await;
        record_backoff(Duration::from_secs(120)).await;
        assert!(active_backoff_remaining().await.is_some());

        let r_latest = latest().await;
        assert!(r_latest.unwrap_err().contains("冷却退避"));

        let r_tag = by_tag("v0.4.2-beta.1").await;
        assert!(r_tag.unwrap_err().contains("冷却退避"));

        let r_dual = check_dual_updates(Some("stable".into()), Some(1000)).await;
        assert!(r_dual.unwrap_err().contains("冷却退避"));

        invalidate_cache().await;
        assert!(active_backoff_remaining().await.is_none());
    }

    #[test]
    fn desktop_asset_matching_handles_windows_and_macos_case_insensitively() {
        assert!(match_desktop_asset_name(
            "MistakeBook-Setup-v0.4.2-beta.2-Windows-x64-setup.exe",
            "windows"
        ));
        assert!(match_desktop_asset_name(
            "mistakebook-setup-v0.4.3-windows-x64-setup.exe",
            "WINDOWS"
        ));
        assert!(!match_desktop_asset_name(
            "MistakeBook-Setup-v0.4.2-macOS-universal.dmg",
            "windows"
        ));
        assert!(!match_desktop_asset_name(
            "MistakeBook-Setup-v-Windows-x64-setup.exe",
            "windows"
        ));
        assert!(!match_desktop_asset_name(
            "../MistakeBook-Setup-v0.4.2-Windows-x64-setup.exe",
            "windows"
        ));

        assert!(match_desktop_asset_name(
            "MistakeBook-Setup-v0.4.2-beta.2-macOS-universal.dmg",
            "macos"
        ));
        assert!(match_desktop_asset_name(
            "MISTAKEBOOK-SETUP-V1.0.0-MACOS-UNIVERSAL.DMG",
            "macOS"
        ));
        assert!(!match_desktop_asset_name(
            "MistakeBook-Setup-v0.4.2-Windows-x64-setup.exe",
            "macos"
        ));
        assert!(!match_desktop_asset_name(
            "MistakeBook-v0.4.2-android.apk",
            "macos"
        ));
        assert!(!match_desktop_asset_name(
            "MistakeBook-Setup-v0.4.2-macOS-universal.dmg",
            "linux"
        ));
    }

    #[test]
    fn desktop_destination_validation_rejects_traversal_and_bad_extensions() {
        let valid_url = "https://github.com/HuangRichy/mistake-book/releases/download/setup-v0.4.2/MistakeBook-Setup-v0.4.2-Windows-x64-setup.exe";
        assert!(resolve_desktop_destination(valid_url, None).is_ok());
        assert!(resolve_desktop_destination(valid_url, Some("update.dmg")).is_ok());
        assert!(resolve_desktop_destination(valid_url, Some("../evil.exe")).is_err());
        assert!(resolve_desktop_destination(valid_url, Some("sub/dir.exe")).is_err());
        assert!(resolve_desktop_destination(valid_url, Some("dir\\file.exe")).is_err());
        assert!(resolve_desktop_destination(valid_url, Some("script.sh")).is_err());
        assert!(resolve_desktop_destination(valid_url, Some("archive.zip")).is_err());
    }

    #[test]
    fn desktop_channel_filtering_distinguishes_stable_and_snapshot() {
        let releases = vec![
            GhRelease {
                tag_name: "setup-v0.4.2-beta.2".into(),
                name: Some("Setup Beta".into()),
                body: Some("Beta notes".into()),
                published_at: None,
                draft: Some(false),
                prerelease: Some(true),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-Setup-v0.4.2-beta.2-Windows-x64-setup.exe".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/setup-v0.4.2-beta.2/MistakeBook-Setup-v0.4.2-beta.2-Windows-x64-setup.exe".into(),
                    size: 1000,
                    digest: None,
                }],
            },
            GhRelease {
                tag_name: "setup-v0.4.1".into(),
                name: Some("Setup Stable".into()),
                body: Some("Stable notes".into()),
                published_at: None,
                draft: Some(false),
                prerelease: Some(false),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-Setup-v0.4.1-Windows-x64-setup.exe".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/setup-v0.4.1/MistakeBook-Setup-v0.4.1-Windows-x64-setup.exe".into(),
                    size: 1000,
                    digest: None,
                }],
            },
            GhRelease {
                tag_name: "setup-v0.5.0-alpha.1".into(),
                name: Some("Setup Draft".into()),
                body: Some("Draft notes".into()),
                published_at: None,
                draft: Some(true),
                prerelease: Some(true),
                html_url: None,
                assets: vec![GhAsset {
                    name: "MistakeBook-Setup-v0.5.0-alpha.1-Windows-x64-setup.exe".into(),
                    browser_download_url: "https://github.com/HuangRichy/mistake-book/releases/download/setup-v0.5.0-alpha.1/MistakeBook-Setup-v0.5.0-alpha.1-Windows-x64-setup.exe".into(),
                    size: 1000,
                    digest: None,
                }],
            },
        ];

        let (stable_rel, _) = select_best_desktop_release(&releases, "stable", "windows").unwrap();
        assert_eq!(stable_rel.tag_name, "setup-v0.4.1");

        let (snapshot_rel, _) =
            select_best_desktop_release(&releases, "snapshot", "windows").unwrap();
        assert_eq!(snapshot_rel.tag_name, "setup-v0.4.2-beta.2");

        assert!(compare_semver_tags("setup-v0.4.2-beta.2", "0.4.2-beta.1") == Ordering::Greater);
        assert!(compare_semver_tags("setup-v0.4.1", "0.4.2-beta.2") == Ordering::Less);
    }

    #[tokio::test]
    async fn download_and_verify_desktop_update_fails_closed_on_bad_hash_or_url() {
        let state = Arc::new(AppState::new());
        let good_url = "https://github.com/HuangRichy/mistake-book/releases/download/setup-v0.4.2/MistakeBook-Setup-v0.4.2-Windows-x64-setup.exe";
        let good_sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

        assert!(
            download_and_verify_desktop_update(state.clone(), good_url, "", None, None)
                .await
                .is_err()
        );
        assert!(
            download_and_verify_desktop_update(state.clone(), good_url, "not-hex", None, None)
                .await
                .is_err()
        );
        assert!(
            download_and_verify_desktop_update(
                state.clone(),
                good_url,
                &format!("sha256:{good_sha}"),
                None,
                None
            )
            .await
            .is_err()
        );
        assert!(
            download_and_verify_desktop_update(
                state,
                "https://evil.example/MistakeBook-Setup-v0.4.2-Windows-x64-setup.exe",
                good_sha,
                None,
                None
            )
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn desktop_stream_sha256_mismatch_deletes_part_file_and_succeeds_on_match() {
        use tokio::io::AsyncWriteExt;

        let payload = vec![0x4Du8; 2048];
        let mut hasher = Sha256::new();
        hasher.update(&payload);
        let actual_sha = hex::encode(hasher.finalize());
        let wrong_sha = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload_srv = payload.clone();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    payload_srv.len()
                );
                sock.write_all(header.as_bytes()).await.unwrap();
                sock.write_all(&payload_srv).await.unwrap();
                let _ = sock.shutdown().await;
            }
        });

        let temp_dir = std::env::temp_dir().join(format!("mb_desk_upd_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let file_name = "MistakeBook-Setup-v0.4.2-Windows-x64-setup.exe";
        let dest = temp_dir.join(file_name);
        let part = temp_dir.join(format!("{file_name}.part"));
        let state = Arc::new(AppState::new());
        let client = reqwest::Client::new();
        let url = format!("http://{addr}/{file_name}");

        let err =
            download_desktop_update_stream(&state, &client, &url, wrong_sha, &dest, file_name)
                .await
                .unwrap_err();
        assert!(err.contains("SHA-256"));
        assert!(!part.exists(), ".part file must be deleted on mismatch");
        assert!(!dest.exists(), "dest file must not exist on mismatch");

        let ok =
            download_desktop_update_stream(&state, &client, &url, &actual_sha, &dest, file_name)
                .await
                .unwrap();
        assert_eq!(ok.sha256, actual_sha);
        assert_eq!(ok.size_bytes, payload.len() as u64);
        assert!(dest.exists());
        assert!(!part.exists());

        server.await.unwrap();
        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}

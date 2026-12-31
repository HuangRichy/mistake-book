use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::IpAddr;
use std::time::Duration;

use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::header::{
    AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, ETAG, HeaderMap, HeaderValue, IF_MATCH,
    IF_NONE_MATCH,
};
use reqwest::{Client, Method, StatusCode};
use roxmltree::Document;
use serde::{Deserialize, Serialize};
use url::Url;

use crate::backup::{SyncManifest, validate_backup_folder, validate_backup_question};
use crate::db::{MistakeCoreStore, collect_question_blob_refs};
use crate::types::{
    ConnectionTestResult, CoreError, FolderItem, MistakeQuestion, SupabaseSyncSettings,
    SyncProviderKind, SyncReport, SyncSettings, WebDavSyncSettings, is_valid_blob_key_str,
    is_valid_sha256_hex_str, now_epoch_ms, sha256_hex, validate_raster_image_bytes,
};

pub const SUPABASE_LIST_PAGE_SIZE: usize = 1000;
pub const SUPABASE_MAX_LIST_PAGES: usize = 200;
pub const DEFAULT_HTTP_CONNECT_TIMEOUT_SECS: u64 = 20;
pub const DEFAULT_HTTP_REQUEST_TIMEOUT_SECS: u64 = 60;
pub const DEFAULT_MAX_CONFLICT_RETRIES: usize = 3;
pub const DEFAULT_MAX_BLOB_RETRIES: usize = 2;
pub const MAX_SYNC_MANIFEST_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_SYNC_LISTING_BYTES: usize = 10 * 1024 * 1024;

const PROPFIND_XML_BODY: &str = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"#;

fn unwrap_ipv4_mapped(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(v6),
        },
        other => other,
    }
}

/// Rejects unspecified (`0.0.0.0`/`::`), multicast, broadcast, and cloud instance metadata IPs
/// (`169.254.169.254`, `169.254.170.2`) across both IPv4 and IPv4-mapped IPv6 forms.
pub fn is_cloud_metadata_or_reserved_ip(raw_ip: IpAddr) -> bool {
    match unwrap_ipv4_mapped(raw_ip) {
        IpAddr::V4(v4) => {
            let oct = v4.octets();
            v4.is_unspecified()
                || v4.is_multicast()
                || v4.is_broadcast()
                || oct == [169, 254, 169, 254]
                || oct == [169, 254, 170, 2]
        }
        IpAddr::V6(v6) => v6.is_unspecified() || v6.is_multicast(),
    }
}

/// Returns true if the resolved IP is non-public (loopback, private RFC1918, link-local,
/// CGNAT `100.64.0.0/10`, unspecified, multicast, broadcast, reserved, ULA, or metadata).
pub fn is_non_public_ip(raw_ip: IpAddr) -> bool {
    if is_cloud_metadata_or_reserved_ip(raw_ip) {
        return true;
    }
    match unwrap_ipv4_mapped(raw_ip) {
        IpAddr::V4(v4) => {
            let oct = v4.octets();
            let is_cgnat = oct[0] == 100 && (64..=127).contains(&oct[1]);
            let is_reserved = oct[0] >= 240;
            v4.is_loopback() || v4.is_private() || v4.is_link_local() || is_cgnat || is_reserved
        }
        IpAddr::V6(v6) => {
            v6.is_loopback()
                || (v6.segments()[0] & 0xfe00) == 0xfc00 // fc00::/7 ULA
                || (v6.segments()[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
        }
    }
}

/// Shared URL security policy:
/// - Rejects embedded URL credentials (`user:pass@host`) and metadata/unspecified/multicast IPs.
/// - Always permits `https://` URLs with a valid non-empty host.
/// - Permits `http://` ONLY for loopback (`localhost`, `127.0.0.1`, `::1`) or RFC1918/non-metadata LAN IPs.
/// - Rejects all other schemes and non-local plaintext `http://`.
pub fn is_allowed_sync_url_str(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Ok(parsed) = Url::parse(trimmed) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    let Some(host_str) = parsed.host_str() else {
        return false;
    };
    let clean_host = host_str.trim_matches(|c| c == '[' || c == ']');
    if let Ok(ip) = clean_host.parse::<IpAddr>()
        && is_cloud_metadata_or_reserved_ip(ip)
    {
        return false;
    }
    match parsed.scheme() {
        "https" => !host_str.is_empty(),
        "http" => is_local_or_lan_host(host_str),
        _ => false,
    }
}

pub fn is_local_or_lan_host(host_raw: &str) -> bool {
    let host = host_raw
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_cloud_metadata_or_reserved_ip(ip) {
            return false;
        }
        return match unwrap_ipv4_mapped(ip) {
            IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local(),
            IpAddr::V6(v6) => {
                v6.is_loopback()
                    || (v6.segments()[0] & 0xfe00) == 0xfc00 // fc00::/7 ULA
                    || (v6.segments()[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
            }
        };
    }
    false
}

/// Validates URL scheme/policy and checks resolved DNS addresses for external domain names
/// against private/loopback/link-local/metadata ranges (anti DNS-rebinding SSRF guard).
/// Explicit loopback/LAN hosts (e.g., user self-hosted WebDAV or local proxy) remain permitted.
pub async fn validate_outbound_url_dns(raw: &str) -> Result<(), CoreError> {
    if !is_allowed_sync_url_str(raw) {
        return Err(CoreError::Security {
            message: "Endpoint URL rejected by security policy (use https://, or http:// on localhost/LAN only)".to_string(),
        });
    }
    let parsed = Url::parse(raw.trim()).map_err(|_| CoreError::Security {
        message: "Invalid endpoint URL".to_string(),
    })?;
    let Some(host_raw) = parsed.host_str() else {
        return Err(CoreError::Security {
            message: "Endpoint URL is missing host".to_string(),
        });
    };
    if is_local_or_lan_host(host_raw) {
        return Ok(());
    }
    let clean_host = host_raw.trim_matches(|c| c == '[' || c == ']');
    if let Ok(ip) = clean_host.parse::<IpAddr>() {
        if is_cloud_metadata_or_reserved_ip(ip) {
            return Err(CoreError::Security {
                message: "Blocked metadata or reserved IP address".to_string(),
            });
        }
        return Ok(());
    }
    let port = parsed.port_or_known_default().unwrap_or(443);
    let addrs = tokio::net::lookup_host((clean_host, port))
        .await
        .map_err(|e| CoreError::Network {
            message: format!("DNS resolution failed for {clean_host}: {e}"),
        })?;
    let mut resolved_any = false;
    for sock in addrs {
        resolved_any = true;
        if is_non_public_ip(sock.ip()) {
            return Err(CoreError::Security {
                message: format!("External host {clean_host} resolved to disallowed non-public IP"),
            });
        }
    }
    if !resolved_any {
        return Err(CoreError::Network {
            message: format!("DNS resolution returned no addresses for {clean_host}"),
        });
    }
    Ok(())
}

/// Streams an HTTP response body while enforcing a hard byte cap (`max_bytes`).
pub async fn read_response_bytes_bounded(
    mut resp: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<Vec<u8>, CoreError> {
    if let Some(len) = resp.content_length()
        && len > max_bytes as u64
    {
        return Err(CoreError::Validation {
            message: format!("{label} exceeds size limit ({max_bytes} bytes)"),
        });
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(map_net_err)? {
        let next_len = buf
            .len()
            .checked_add(chunk.len())
            .ok_or_else(|| CoreError::Validation {
                message: format!("{label} size overflow"),
            })?;
        if next_len > max_bytes {
            return Err(CoreError::Validation {
                message: format!("{label} stream exceeded size limit ({max_bytes} bytes)"),
            });
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// Computes a stable FNV-1a manifest hash matching `src/services/sync/syncErrors.ts`.
pub fn compute_manifest_hash(raw_json: &str) -> String {
    let mut hash: u32 = 0x811c_9dc5;
    for unit in raw_json.encode_utf16() {
        hash ^= unit as u32;
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("fnv1a-{hash:08x}")
}

#[derive(Serialize)]
struct CanonicalFigure<'a> {
    bbox: [i32; 4],
    #[serde(rename = "blobKey")]
    blob_key: &'a str,
    #[serde(rename = "cleanMode")]
    clean_mode: &'static str,
    id: &'a str,
    #[serde(rename = "renderMode")]
    render_mode: &'static str,
    smiles: &'a str,
}

#[derive(Serialize)]
struct CanonicalQuestion<'a> {
    #[serde(rename = "aiAnalysis")]
    ai_analysis: &'a str,
    #[serde(rename = "answerSpaceMm")]
    answer_space_mm: f64,
    #[serde(rename = "createdAt")]
    created_at: i64,
    #[serde(rename = "cropCleanMode")]
    crop_clean_mode: &'static str,
    #[serde(rename = "croppedQuestionBlobKey")]
    cropped_question_blob_key: &'a str,
    figures: Vec<CanonicalFigure<'a>>,
    #[serde(rename = "folderId")]
    folder_id: &'a str,
    #[serde(rename = "markdownContent")]
    markdown_content: &'a str,
    #[serde(rename = "questionBBox")]
    question_bbox: [i32; 4],
    #[serde(rename = "renderMode")]
    render_mode: &'static str,
    #[serde(rename = "sourceBlobKey")]
    source_blob_key: &'a str,
    subject: &'a str,
    tags: Vec<&'a str>,
    #[serde(rename = "userNote")]
    user_note: &'a str,
}

#[derive(Serialize)]
struct CanonicalFolder<'a> {
    color: &'a str,
    #[serde(rename = "createdAt")]
    created_at: i64,
    name: &'a str,
}

/// Deterministic sorted fingerprint for cross-device manifest diffing & tie-breaking.
/// Field names are strictly sorted lexicographically and arrays (`figures`, `tags`) are sorted & deduped.
pub fn canonical_question_fingerprint_str(q: &MistakeQuestion) -> String {
    let mut figures: Vec<CanonicalFigure<'_>> = q
        .figures
        .iter()
        .map(|f| CanonicalFigure {
            bbox: f.bbox.to_array(),
            blob_key: f.blob_key.as_str(),
            clean_mode: f.clean_mode.as_str(),
            id: f.id.as_str(),
            render_mode: f.render_mode.map(|m| m.as_str()).unwrap_or("image"),
            smiles: f.smiles.as_deref().unwrap_or(""),
        })
        .collect();
    figures.sort_by(|a, b| a.id.cmp(b.id));

    let mut tag_set: Vec<&str> = q.tags.iter().map(String::as_str).collect();
    tag_set.sort_unstable();
    tag_set.dedup();

    let canonical = CanonicalQuestion {
        ai_analysis: q.ai_analysis.as_deref().unwrap_or(""),
        answer_space_mm: if q.answer_space_mm.is_finite() {
            q.answer_space_mm
        } else {
            0.0
        },
        created_at: q.created_at,
        crop_clean_mode: q.crop_clean_mode.map(|m| m.as_str()).unwrap_or(""),
        cropped_question_blob_key: q.cropped_question_blob_key.as_deref().unwrap_or(""),
        figures,
        folder_id: q.folder_id.as_deref().unwrap_or(""),
        markdown_content: q.markdown_content.as_str(),
        question_bbox: q.question_bbox.to_array(),
        render_mode: q.render_mode.as_str(),
        source_blob_key: q.source_blob_key.as_str(),
        subject: q.subject.as_str(),
        tags: tag_set,
        user_note: q.user_note.as_deref().unwrap_or(""),
    };

    serde_json::to_string(&canonical).unwrap_or_default()
}

pub fn canonical_folder_fingerprint_str(f: &FolderItem) -> String {
    let canonical = CanonicalFolder {
        color: f.color.as_deref().unwrap_or(""),
        created_at: f.created_at,
        name: f.name.as_str(),
    };
    serde_json::to_string(&canonical).unwrap_or_default()
}

#[derive(Debug, Clone)]
pub struct QuestionMergeResult {
    pub merged: Vec<MistakeQuestion>,
    pub to_update_local: Vec<MistakeQuestion>,
    pub added_from_remote: u32,
    pub updated_from_remote: u32,
    pub pushed_to_remote: u32,
    pub unchanged_count: u32,
}

#[derive(Debug, Clone)]
pub struct FolderMergeResult {
    pub merged: Vec<FolderItem>,
    pub to_update_local: Vec<FolderItem>,
    pub added_from_remote: u32,
    pub updated_from_remote: u32,
    pub pushed_to_remote: u32,
    pub unchanged_count: u32,
}

fn build_conflict_copy(
    original_id: &str,
    loser: &MistakeQuestion,
    loser_fingerprint: &str,
) -> MistakeQuestion {
    let hash = compute_manifest_hash(loser_fingerprint);
    let short_hash = hash.trim_start_matches("fnv1a-");
    let conflict_id = format!("{original_id}__conflict_{short_hash}");
    let conflict_tag = "同步冲突副本".to_string();
    let mut tags = loser.tags.clone();
    if !tags.contains(&conflict_tag) {
        tags.push(conflict_tag);
    }
    let user_note = match loser.user_note.as_deref().map(str::trim) {
        Some(n) if !n.is_empty() => Some(n.to_string()),
        _ => Some("与另一端同时修改，已自动保留为冲突副本".to_string()),
    };
    let mut copy = loser.clone();
    copy.id = conflict_id;
    copy.tags = tags;
    copy.user_note = user_note;
    copy.deleted = false;
    copy
}

/// Last-Write-Wins bidirectional question merge with equal-timestamp tombstone convergence
/// (zero ping-pong: timestamps are NEVER bumped when equal).
pub fn merge_question_lists(
    local_questions: &[MistakeQuestion],
    remote_questions: &[MistakeQuestion],
) -> QuestionMergeResult {
    let local_map: HashMap<&str, &MistakeQuestion> =
        local_questions.iter().map(|q| (q.id.as_str(), q)).collect();
    let remote_map: HashMap<&str, &MistakeQuestion> = remote_questions
        .iter()
        .map(|q| (q.id.as_str(), q))
        .collect();

    let mut all_ids: Vec<&str> = local_map.keys().chain(remote_map.keys()).copied().collect();
    all_ids.sort_unstable();
    all_ids.dedup();

    let mut merged: Vec<MistakeQuestion> = Vec::with_capacity(all_ids.len());
    let mut merged_ids: HashSet<String> = HashSet::new();
    let mut to_update_local: Vec<MistakeQuestion> = Vec::new();
    let mut added_from_remote = 0u32;
    let mut updated_from_remote = 0u32;
    let mut pushed_to_remote = 0u32;
    let mut unchanged_count = 0u32;

    let mut push_merged = |q: MistakeQuestion| {
        if merged_ids.insert(q.id.clone()) {
            merged.push(q);
        }
    };

    for id in all_ids {
        match (local_map.get(id), remote_map.get(id)) {
            (Some(local), None) => {
                push_merged((*local).clone());
                pushed_to_remote += 1;
            }
            (None, Some(remote)) => {
                push_merged((*remote).clone());
                to_update_local.push((*remote).clone());
                added_from_remote += 1;
            }
            (Some(local), Some(remote)) => {
                if remote.updated_at > local.updated_at {
                    push_merged((*remote).clone());
                    to_update_local.push((*remote).clone());
                    updated_from_remote += 1;
                } else if local.updated_at > remote.updated_at {
                    push_merged((*local).clone());
                    pushed_to_remote += 1;
                } else {
                    // Equal timestamp: tombstone strictly wins without bumping updated_at
                    if !local.deleted && remote.deleted {
                        push_merged((*remote).clone());
                        to_update_local.push((*remote).clone());
                        updated_from_remote += 1;
                    } else if local.deleted && !remote.deleted {
                        push_merged((*local).clone());
                        pushed_to_remote += 1;
                    } else if local.deleted && remote.deleted {
                        push_merged((*local).clone());
                        unchanged_count += 1;
                    } else {
                        let fp_local = canonical_question_fingerprint_str(local);
                        let fp_remote = canonical_question_fingerprint_str(remote);
                        if fp_local == fp_remote {
                            push_merged((*local).clone());
                            unchanged_count += 1;
                        } else {
                            let remote_wins = fp_remote > fp_local;
                            let (winner, loser, loser_fp) = if remote_wins {
                                (*remote, *local, fp_local)
                            } else {
                                (*local, *remote, fp_remote)
                            };
                            push_merged(winner.clone());
                            if remote_wins {
                                to_update_local.push(winner.clone());
                                updated_from_remote += 1;
                            } else {
                                pushed_to_remote += 1;
                            }
                            let conflict_copy = build_conflict_copy(id, loser, &loser_fp);
                            if !local_map.contains_key(conflict_copy.id.as_str())
                                && !remote_map.contains_key(conflict_copy.id.as_str())
                            {
                                push_merged(conflict_copy.clone());
                                to_update_local.push(conflict_copy);
                                added_from_remote += 1;
                                pushed_to_remote += 1;
                            }
                        }
                    }
                }
            }
            (None, None) => {}
        }
    }

    merged.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });

    QuestionMergeResult {
        merged,
        to_update_local,
        added_from_remote,
        updated_from_remote,
        pushed_to_remote,
        unchanged_count,
    }
}

pub fn merge_folder_lists(
    local_folders: &[FolderItem],
    remote_folders: &[FolderItem],
) -> FolderMergeResult {
    let local_map: HashMap<&str, &FolderItem> =
        local_folders.iter().map(|f| (f.id.as_str(), f)).collect();
    let remote_map: HashMap<&str, &FolderItem> =
        remote_folders.iter().map(|f| (f.id.as_str(), f)).collect();

    let mut all_ids: Vec<&str> = local_map.keys().chain(remote_map.keys()).copied().collect();
    all_ids.sort_unstable();
    all_ids.dedup();

    let mut merged: Vec<FolderItem> = Vec::with_capacity(all_ids.len());
    let mut to_update_local: Vec<FolderItem> = Vec::new();
    let mut added_from_remote = 0u32;
    let mut updated_from_remote = 0u32;
    let mut pushed_to_remote = 0u32;
    let mut unchanged_count = 0u32;

    for id in all_ids {
        match (local_map.get(id), remote_map.get(id)) {
            (Some(local), None) => {
                merged.push((*local).clone());
                pushed_to_remote += 1;
            }
            (None, Some(remote)) => {
                merged.push((*remote).clone());
                to_update_local.push((*remote).clone());
                added_from_remote += 1;
            }
            (Some(local), Some(remote)) => {
                if remote.updated_at > local.updated_at {
                    merged.push((*remote).clone());
                    to_update_local.push((*remote).clone());
                    updated_from_remote += 1;
                } else if local.updated_at > remote.updated_at {
                    merged.push((*local).clone());
                    pushed_to_remote += 1;
                } else if !local.deleted && remote.deleted {
                    merged.push((*remote).clone());
                    to_update_local.push((*remote).clone());
                    updated_from_remote += 1;
                } else if local.deleted && !remote.deleted {
                    merged.push((*local).clone());
                    pushed_to_remote += 1;
                } else if local.deleted && remote.deleted {
                    merged.push((*local).clone());
                    unchanged_count += 1;
                } else {
                    let fp_local = canonical_folder_fingerprint_str(local);
                    let fp_remote = canonical_folder_fingerprint_str(remote);
                    if fp_local == fp_remote {
                        merged.push((*local).clone());
                        unchanged_count += 1;
                    } else if fp_remote > fp_local {
                        merged.push((*remote).clone());
                        to_update_local.push((*remote).clone());
                        updated_from_remote += 1;
                    } else {
                        merged.push((*local).clone());
                        pushed_to_remote += 1;
                    }
                }
            }
            (None, None) => {}
        }
    }

    merged.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });

    FolderMergeResult {
        merged,
        to_update_local,
        added_from_remote,
        updated_from_remote,
        pushed_to_remote,
        unchanged_count,
    }
}

#[derive(Debug, Clone)]
pub struct ManifestWithMeta {
    pub manifest: SyncManifest,
    pub etag: Option<String>,
    pub revision: u64,
}

#[derive(Debug, Clone, Default)]
pub struct PushManifestOptions {
    pub expected_etag: Option<String>,
    pub expected_revision: Option<u64>,
    pub expected_manifest_hash: Option<String>,
    pub create_only: bool,
}

fn validate_remote_manifest_blob_hashes(manifest: &SyncManifest) -> Result<(), CoreError> {
    if let Some(map) = &manifest.blob_sha256 {
        for (key, hash) in map {
            if !is_valid_blob_key_str(key) {
                return Err(CoreError::Security {
                    message: format!("Remote manifest contains invalid blob key: {key}"),
                });
            }
            if !is_valid_sha256_hex_str(hash) {
                return Err(CoreError::Validation {
                    message: format!(
                        "Remote manifest blobSha256 for {key} failed 64-char lowercase hex check"
                    ),
                });
            }
        }
    }
    Ok(())
}

fn build_http_client() -> Result<Client, CoreError> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(DEFAULT_HTTP_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(DEFAULT_HTTP_REQUEST_TIMEOUT_SECS))
        .build()
        .map_err(|e| CoreError::Network {
            message: format!("Failed to initialize HTTP client: {e}"),
        })
}

const PATH_SEGMENT_ENCODE_SET: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

fn encode_segment(seg: &str) -> String {
    utf8_percent_encode(seg, PATH_SEGMENT_ENCODE_SET).to_string()
}

fn parse_dir_segments(remote_dir: &str) -> Vec<String> {
    remote_dir
        .trim()
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .map(str::to_string)
        .collect()
}

/// Parses a WebDAV PROPFIND XML multistatus response into valid blob keys inside `blobs/`.
pub fn parse_webdav_propfind_blob_keys(xml_text: &str) -> Result<HashSet<String>, CoreError> {
    let trimmed = xml_text.trim();
    if trimmed.is_empty() {
        return Ok(HashSet::new());
    }
    let doc = Document::parse(trimmed).map_err(|e| CoreError::Network {
        message: format!("Invalid WebDAV PROPFIND XML response: {e}"),
    })?;
    let mut keys = HashSet::new();
    for node in doc.descendants() {
        if node.tag_name().name() != "href" {
            continue;
        }
        let raw_href = node.text().unwrap_or("").trim();
        if raw_href.is_empty() || raw_href.ends_with('/') {
            continue;
        }
        let clean_path = raw_href.split('?').next().unwrap_or("");
        let encoded_name = clean_path.rsplit('/').next().unwrap_or("");
        if encoded_name.is_empty() || encoded_name == "blobs" {
            continue;
        }
        let decoded = percent_encoding::percent_decode_str(encoded_name)
            .decode_utf8()
            .map(|s| s.into_owned())
            .unwrap_or_else(|_| encoded_name.to_string());
        if is_valid_blob_key_str(&decoded) {
            keys.insert(decoded);
        }
    }
    Ok(keys)
}

pub struct WebDavClient {
    http: Client,
    base_url: String,
    dir_segments: Vec<String>,
    auth_header: HeaderValue,
}

impl WebDavClient {
    pub fn new(cfg: &WebDavSyncSettings) -> Result<Self, CoreError> {
        let base_url = cfg.url.trim().trim_end_matches('/').to_string();
        if !is_allowed_sync_url_str(&base_url) {
            return Err(CoreError::Security {
                message: "WebDAV URL must use https:// (http:// only allowed on localhost/LAN)"
                    .to_string(),
            });
        }
        let creds = format!("{}:{}", cfg.username, cfg.password);
        let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, creds);
        let auth_header = HeaderValue::from_str(&format!("Basic {encoded}")).map_err(|_| {
            CoreError::Validation {
                message: "Invalid WebDAV credential header encoding".to_string(),
            }
        })?;
        Ok(Self {
            http: build_http_client()?,
            base_url,
            dir_segments: parse_dir_segments(&cfg.remote_dir),
            auth_header,
        })
    }

    fn build_url(&self, extra_segments: &[&str], trailing_slash: bool) -> String {
        let mut segments: Vec<String> = self
            .dir_segments
            .iter()
            .map(|s| encode_segment(s))
            .collect();
        for seg in extra_segments {
            segments.push(encode_segment(seg));
        }
        let mut out = if segments.is_empty() {
            self.base_url.clone()
        } else {
            format!("{}/{}", self.base_url, segments.join("/"))
        };
        if trailing_slash {
            out.push('/');
        }
        out
    }

    async fn ensure_dirs(&self) -> Result<(), CoreError> {
        let mkcol = Method::from_bytes(b"MKCOL").map_err(|e| CoreError::Network {
            message: e.to_string(),
        })?;
        let mut prefix: Vec<&str> = Vec::new();
        for seg in &self.dir_segments {
            prefix.push(seg.as_str());
            let mut url = self.base_url.clone();
            for p in &prefix {
                url.push('/');
                url.push_str(&encode_segment(p));
            }
            url.push('/');
            let resp = self
                .http
                .request(mkcol.clone(), &url)
                .header(AUTHORIZATION, self.auth_header.clone())
                .send()
                .await
                .map_err(map_net_err)?;
            let code = resp.status();
            if code.is_success()
                || code == StatusCode::METHOD_NOT_ALLOWED
                || code == StatusCode::CONFLICT
            {
                continue;
            }
            if code.is_redirection() {
                return Err(CoreError::Security {
                    message: format!("WebDAV MKCOL redirect rejected (HTTP {})", code.as_u16()),
                });
            }
            if code == StatusCode::UNAUTHORIZED || code == StatusCode::FORBIDDEN {
                return Err(CoreError::Security {
                    message: format!("WebDAV MKCOL auth failed (HTTP {})", code.as_u16()),
                });
            }
        }
        let blobs_url = self.build_url(&["blobs"], true);
        let resp = self
            .http
            .request(mkcol, &blobs_url)
            .header(AUTHORIZATION, self.auth_header.clone())
            .send()
            .await
            .map_err(map_net_err)?;
        let code = resp.status();
        if code.is_redirection() {
            return Err(CoreError::Security {
                message: format!(
                    "WebDAV blobs MKCOL redirect rejected (HTTP {})",
                    code.as_u16()
                ),
            });
        }
        if code == StatusCode::UNAUTHORIZED || code == StatusCode::FORBIDDEN {
            return Err(CoreError::Security {
                message: format!("WebDAV blobs MKCOL auth failed (HTTP {})", code.as_u16()),
            });
        }
        Ok(())
    }

    pub async fn test_connection(&self) -> ConnectionTestResult {
        if let Err(e) = validate_outbound_url_dns(&self.base_url).await {
            return ConnectionTestResult {
                ok: false,
                message: e.to_string(),
            };
        }
        let Ok(propfind) = Method::from_bytes(b"PROPFIND") else {
            return ConnectionTestResult {
                ok: false,
                message: "Failed to build PROPFIND method".to_string(),
            };
        };
        let url = format!("{}/", self.base_url);
        let resp = match self
            .http
            .request(propfind, &url)
            .header(AUTHORIZATION, self.auth_header.clone())
            .header("Depth", "0")
            .header(CONTENT_TYPE, "application/xml; charset=utf-8")
            .body(PROPFIND_XML_BODY)
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                return ConnectionTestResult {
                    ok: false,
                    message: format!("WebDAV connection failed: {}", redact_url_error(&e)),
                };
            }
        };
        let status = resp.status();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return ConnectionTestResult {
                ok: false,
                message: format!("WebDAV authentication failed (HTTP {})", status.as_u16()),
            };
        }
        if status.is_redirection() {
            return ConnectionTestResult {
                ok: false,
                message: format!("WebDAV redirect rejected (HTTP {})", status.as_u16()),
            };
        }
        if !status.is_success() {
            return ConnectionTestResult {
                ok: false,
                message: format!("WebDAV server returned unexpected HTTP {}", status.as_u16()),
            };
        }
        drop(resp);
        if let Err(e) = self.ensure_dirs().await {
            return ConnectionTestResult {
                ok: false,
                message: e.to_string(),
            };
        }
        ConnectionTestResult {
            ok: true,
            message: "WebDAV connection verified".to_string(),
        }
    }

    /// PROPFIND Depth:1 listing of `blobs/`. **Fails immediately on any HTTP or XML error.**
    pub async fn list_remote_blobs(&self) -> Result<HashSet<String>, CoreError> {
        validate_outbound_url_dns(&self.base_url).await?;
        let propfind = Method::from_bytes(b"PROPFIND").map_err(|e| CoreError::Network {
            message: e.to_string(),
        })?;
        let url = self.build_url(&["blobs"], true);
        let resp = self
            .http
            .request(propfind, &url)
            .header(AUTHORIZATION, self.auth_header.clone())
            .header("Depth", "1")
            .header(CONTENT_TYPE, "application/xml; charset=utf-8")
            .body(PROPFIND_XML_BODY)
            .send()
            .await
            .map_err(map_net_err)?;

        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(HashSet::new());
        }
        if !status.is_success() {
            return Err(CoreError::Network {
                message: format!("WebDAV PROPFIND listing failed (HTTP {})", status.as_u16()),
            });
        }
        let body_bytes =
            read_response_bytes_bounded(resp, MAX_SYNC_LISTING_BYTES, "WebDAV listing").await?;
        let body = String::from_utf8_lossy(&body_bytes);
        parse_webdav_propfind_blob_keys(&body)
    }

    pub async fn pull_manifest(&self) -> Result<Option<ManifestWithMeta>, CoreError> {
        validate_outbound_url_dns(&self.base_url).await?;
        let url = self.build_url(&["manifest.json"], false);
        let resp = self
            .http
            .get(&url)
            .header(AUTHORIZATION, self.auth_header.clone())
            .header(CACHE_CONTROL, "no-cache")
            .send()
            .await
            .map_err(map_net_err)?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            return Err(CoreError::Security {
                message: format!("WebDAV manifest auth failed (HTTP {})", status.as_u16()),
            });
        }
        if !status.is_success() {
            return Err(CoreError::Network {
                message: format!("WebDAV pull manifest failed (HTTP {})", status.as_u16()),
            });
        }
        let header_etag = resp
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let raw_bytes =
            read_response_bytes_bounded(resp, MAX_SYNC_MANIFEST_BYTES, "WebDAV manifest").await?;
        let raw_text = String::from_utf8(raw_bytes).map_err(|e| CoreError::Validation {
            message: format!("WebDAV manifest is not valid UTF-8: {e}"),
        })?;
        if raw_text.trim().is_empty() {
            return Ok(None);
        }
        let manifest: SyncManifest =
            serde_json::from_str(&raw_text).map_err(|e| CoreError::Validation {
                message: format!("Invalid remote manifest.json: {e}"),
            })?;
        validate_remote_manifest_blob_hashes(&manifest)?;
        for (i, q) in manifest.questions.iter().enumerate() {
            validate_backup_question(q, i)?;
        }
        if let Some(folders) = &manifest.folders {
            for (i, f) in folders.iter().enumerate() {
                validate_backup_folder(f, i)?;
            }
        }
        let revision = manifest.revision.unwrap_or(0);
        let etag = header_etag.unwrap_or_else(|| compute_manifest_hash(&raw_text));
        Ok(Some(ManifestWithMeta {
            manifest,
            etag: Some(etag),
            revision,
        }))
    }

    pub async fn push_manifest(
        &self,
        manifest: &SyncManifest,
        options: &PushManifestOptions,
    ) -> Result<Option<String>, CoreError> {
        validate_outbound_url_dns(&self.base_url).await?;
        self.ensure_dirs().await?;
        let url = self.build_url(&["manifest.json"], false);
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, self.auth_header.clone());
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );

        if let Some(expected_etag) = options.expected_etag.as_deref() {
            let trimmed = expected_etag.trim();
            if !trimmed.is_empty()
                && !trimmed.starts_with("fnv1a-")
                && let Ok(val) = HeaderValue::from_str(trimmed)
            {
                headers.insert(IF_MATCH, val);
            }
        } else if options.create_only {
            headers.insert(IF_NONE_MATCH, HeaderValue::from_static("*"));
        }

        let body = serde_json::to_string(manifest).map_err(|e| CoreError::Validation {
            message: format!("Failed to serialize manifest: {e}"),
        })?;
        let resp = self
            .http
            .put(&url)
            .headers(headers)
            .body(body.clone())
            .send()
            .await
            .map_err(map_net_err)?;
        let status = resp.status();
        if status == StatusCode::PRECONDITION_FAILED {
            return Err(CoreError::Conflict {
                message: "WebDAV manifest write conflict (HTTP 412 Precondition Failed)"
                    .to_string(),
            });
        }
        if !status.is_success() {
            return Err(CoreError::Network {
                message: format!("WebDAV push manifest failed (HTTP {})", status.as_u16()),
            });
        }
        let etag = resp
            .headers()
            .get(ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| compute_manifest_hash(&body));
        Ok(Some(etag))
    }

    pub async fn upload_blob(
        &self,
        key: &str,
        bytes: Vec<u8>,
        mime_type: &str,
    ) -> Result<(), CoreError> {
        if !is_valid_blob_key_str(key) {
            return Err(CoreError::Security {
                message: format!("Invalid blob key: {key}"),
            });
        }
        validate_outbound_url_dns(&self.base_url).await?;
        let url = self.build_url(&["blobs", key], false);
        let resp = self
            .http
            .put(&url)
            .header(AUTHORIZATION, self.auth_header.clone())
            .header(CONTENT_TYPE, mime_type)
            .body(bytes)
            .send()
            .await
            .map_err(map_net_err)?;
        if !resp.status().is_success() {
            return Err(CoreError::Network {
                message: format!(
                    "WebDAV upload blob {key} failed (HTTP {})",
                    resp.status().as_u16()
                ),
            });
        }
        Ok(())
    }

    pub async fn download_blob(&self, key: &str) -> Result<Option<Vec<u8>>, CoreError> {
        if !is_valid_blob_key_str(key) {
            return Err(CoreError::Security {
                message: format!("Invalid blob key: {key}"),
            });
        }
        validate_outbound_url_dns(&self.base_url).await?;
        let url = self.build_url(&["blobs", key], false);
        let resp = self
            .http
            .get(&url)
            .header(AUTHORIZATION, self.auth_header.clone())
            .send()
            .await
            .map_err(map_net_err)?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(CoreError::Network {
                message: format!(
                    "WebDAV download blob {key} failed (HTTP {})",
                    resp.status().as_u16()
                ),
            });
        }
        let bytes = read_response_bytes_bounded(
            resp,
            crate::db::MAX_SINGLE_BLOB_BYTES,
            &format!("WebDAV blob {key}"),
        )
        .await?;
        if bytes.is_empty() {
            return Err(CoreError::Validation {
                message: format!("Downloaded blob {key} is empty"),
            });
        }
        Ok(Some(bytes))
    }
}

#[derive(Debug, Deserialize)]
struct SupabaseListEntry {
    name: Option<String>,
}

pub struct SupabaseClient {
    http: Client,
    base_url: String,
    bucket: String,
    anon_key: String,
}

impl SupabaseClient {
    pub fn new(cfg: &SupabaseSyncSettings) -> Result<Self, CoreError> {
        let base_url = cfg.url.trim().trim_end_matches('/').to_string();
        if !is_allowed_sync_url_str(&base_url) {
            return Err(CoreError::Security {
                message: "Supabase URL must use https:// (http:// only allowed on localhost/LAN)"
                    .to_string(),
            });
        }
        let anon_key = cfg.anon_key.trim().to_string();
        let bucket = cfg.bucket.trim().to_string();
        if anon_key.is_empty() {
            return Err(CoreError::Validation {
                message: "Supabase anonKey must not be empty".to_string(),
            });
        }
        if bucket.is_empty() {
            return Err(CoreError::Validation {
                message: "Supabase bucket must not be empty".to_string(),
            });
        }
        Ok(Self {
            http: build_http_client()?,
            base_url,
            bucket,
            anon_key,
        })
    }

    fn auth_headers(&self) -> Result<HeaderMap, CoreError> {
        let mut h = HeaderMap::new();
        let bearer = HeaderValue::from_str(&format!("Bearer {}", self.anon_key)).map_err(|_| {
            CoreError::Validation {
                message: "Invalid Supabase Authorization header".to_string(),
            }
        })?;
        let apikey = HeaderValue::from_str(&self.anon_key).map_err(|_| CoreError::Validation {
            message: "Invalid Supabase apikey header".to_string(),
        })?;
        h.insert(AUTHORIZATION, bearer);
        h.insert("apikey", apikey);
        Ok(h)
    }

    fn object_url(&self, path: &str) -> String {
        format!(
            "{}/storage/v1/object/{}/{}",
            self.base_url,
            encode_segment(&self.bucket),
            path
        )
    }

    fn list_url(&self) -> String {
        format!(
            "{}/storage/v1/object/list/{}",
            self.base_url,
            encode_segment(&self.bucket)
        )
    }

    pub async fn test_connection(&self) -> ConnectionTestResult {
        if let Err(e) = validate_outbound_url_dns(&self.base_url).await {
            return ConnectionTestResult {
                ok: false,
                message: e.to_string(),
            };
        }
        let headers = match self.auth_headers() {
            Ok(h) => h,
            Err(e) => {
                return ConnectionTestResult {
                    ok: false,
                    message: e.to_string(),
                };
            }
        };
        let payload = serde_json::json!({ "prefix": "", "limit": 1, "offset": 0 });
        match self
            .http
            .post(self.list_url())
            .headers(headers)
            .json(&payload)
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => ConnectionTestResult {
                ok: true,
                message: "Supabase Storage connection verified".to_string(),
            },
            Ok(r) => ConnectionTestResult {
                ok: false,
                message: format!("Supabase Storage returned HTTP {}", r.status().as_u16()),
            },
            Err(e) => ConnectionTestResult {
                ok: false,
                message: format!("Supabase connection failed: {}", redact_url_error(&e)),
            },
        }
    }

    /// Paginates `blobs/` with a hard cap of `SUPABASE_MAX_LIST_PAGES` (200) pages.
    /// Aborts immediately on any non-2xx/non-404 error or exceeding the page cap.
    pub async fn list_remote_blobs(&self) -> Result<HashSet<String>, CoreError> {
        validate_outbound_url_dns(&self.base_url).await?;
        let mut existing = HashSet::new();
        let headers = self.auth_headers()?;
        let mut offset = 0usize;

        for _page in 0..SUPABASE_MAX_LIST_PAGES {
            let payload = serde_json::json!({
                "prefix": "blobs",
                "limit": SUPABASE_LIST_PAGE_SIZE,
                "offset": offset,
            });
            let resp = self
                .http
                .post(self.list_url())
                .headers(headers.clone())
                .json(&payload)
                .send()
                .await
                .map_err(map_net_err)?;

            let status = resp.status();
            if status == StatusCode::NOT_FOUND {
                return Ok(existing);
            }
            if !status.is_success() {
                return Err(CoreError::Network {
                    message: format!("Supabase list blobs failed (HTTP {})", status.as_u16()),
                });
            }

            let raw_bytes =
                read_response_bytes_bounded(resp, MAX_SYNC_LISTING_BYTES, "Supabase listing")
                    .await?;
            let items: Vec<SupabaseListEntry> =
                serde_json::from_slice(&raw_bytes).map_err(|e| CoreError::Network {
                    message: format!("Supabase list response JSON error: {e}"),
                })?;
            let count = items.len();
            if count == 0 {
                return Ok(existing);
            }
            for item in items {
                if let Some(name) = item.name
                    && name != ".emptyFolderPlaceholder"
                    && is_valid_blob_key_str(&name)
                {
                    existing.insert(name);
                }
            }
            if count < SUPABASE_LIST_PAGE_SIZE {
                return Ok(existing);
            }
            offset += SUPABASE_LIST_PAGE_SIZE;
        }

        Err(CoreError::Network {
            message: format!(
                "Supabase blob listing exceeded hard pagination cap ({SUPABASE_MAX_LIST_PAGES} pages)"
            ),
        })
    }

    pub async fn pull_manifest(&self) -> Result<Option<ManifestWithMeta>, CoreError> {
        validate_outbound_url_dns(&self.base_url).await?;
        let headers = self.auth_headers()?;
        let resp = self
            .http
            .get(self.object_url("manifest.json"))
            .headers(headers)
            .header(CACHE_CONTROL, "no-cache")
            .send()
            .await
            .map_err(map_net_err)?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(CoreError::Network {
                message: format!("Supabase pull manifest failed (HTTP {})", status.as_u16()),
            });
        }
        let raw_bytes =
            read_response_bytes_bounded(resp, MAX_SYNC_MANIFEST_BYTES, "Supabase manifest").await?;
        let raw_text = String::from_utf8(raw_bytes).map_err(|e| CoreError::Validation {
            message: format!("Supabase manifest is not valid UTF-8: {e}"),
        })?;
        if raw_text.trim().is_empty() {
            return Ok(None);
        }
        let manifest: SyncManifest =
            serde_json::from_str(&raw_text).map_err(|e| CoreError::Validation {
                message: format!("Invalid Supabase manifest.json: {e}"),
            })?;
        validate_remote_manifest_blob_hashes(&manifest)?;
        for (i, q) in manifest.questions.iter().enumerate() {
            validate_backup_question(q, i)?;
        }
        if let Some(folders) = &manifest.folders {
            for (i, f) in folders.iter().enumerate() {
                validate_backup_folder(f, i)?;
            }
        }
        let revision = manifest.revision.unwrap_or(0);
        let etag = compute_manifest_hash(&raw_text);
        Ok(Some(ManifestWithMeta {
            manifest,
            etag: Some(etag),
            revision,
        }))
    }

    /// Pre-write revision and manifest hash verification before uploading `manifest.json`.
    pub async fn push_manifest(
        &self,
        manifest: &SyncManifest,
        options: &PushManifestOptions,
    ) -> Result<Option<String>, CoreError> {
        validate_outbound_url_dns(&self.base_url).await?;
        if options.create_only
            || options.expected_revision.is_some()
            || options.expected_etag.is_some()
            || options.expected_manifest_hash.is_some()
        {
            let latest = self.pull_manifest().await?;
            if options.create_only && latest.is_some() {
                return Err(CoreError::Conflict {
                    message: "Supabase manifest was concurrently created by another device"
                        .to_string(),
                });
            }
            if let Some(remote) = latest {
                if let Some(exp_rev) = options.expected_revision
                    && remote.revision != exp_rev
                {
                    return Err(CoreError::Conflict {
                        message: format!(
                            "Supabase manifest revision conflict (expected {exp_rev}, remote {})",
                            remote.revision
                        ),
                    });
                }
                if let Some(exp_etag) = options.expected_etag.as_deref()
                    && remote.etag.as_deref() != Some(exp_etag)
                {
                    return Err(CoreError::Conflict {
                        message: "Supabase manifest ETag/hash changed concurrently".to_string(),
                    });
                }
                if let Some(exp_hash) = options.expected_manifest_hash.as_deref()
                    && remote.etag.as_deref() != Some(exp_hash)
                {
                    return Err(CoreError::Conflict {
                        message: "Supabase manifest hash changed concurrently".to_string(),
                    });
                }
            }
        }

        let headers = self.auth_headers()?;
        let raw_json = serde_json::to_string(manifest).map_err(|e| CoreError::Validation {
            message: format!("Failed to serialize Supabase manifest: {e}"),
        })?;
        let resp = self
            .http
            .post(self.object_url("manifest.json"))
            .headers(headers)
            .header(CONTENT_TYPE, "application/json; charset=utf-8")
            .header("x-upsert", "true")
            .header(CACHE_CONTROL, "0")
            .body(raw_json.clone())
            .send()
            .await
            .map_err(map_net_err)?;
        if !resp.status().is_success() {
            return Err(CoreError::Network {
                message: format!(
                    "Supabase push manifest failed (HTTP {})",
                    resp.status().as_u16()
                ),
            });
        }
        Ok(Some(compute_manifest_hash(&raw_json)))
    }

    pub async fn upload_blob(
        &self,
        key: &str,
        bytes: Vec<u8>,
        mime_type: &str,
    ) -> Result<(), CoreError> {
        if !is_valid_blob_key_str(key) {
            return Err(CoreError::Security {
                message: format!("Invalid blob key: {key}"),
            });
        }
        validate_outbound_url_dns(&self.base_url).await?;
        let headers = self.auth_headers()?;
        let resp = self
            .http
            .post(self.object_url(&format!("blobs/{}", encode_segment(key))))
            .headers(headers)
            .header(CONTENT_TYPE, mime_type)
            .header("x-upsert", "true")
            .header(CACHE_CONTROL, "31536000")
            .body(bytes)
            .send()
            .await
            .map_err(map_net_err)?;
        if !resp.status().is_success() {
            return Err(CoreError::Network {
                message: format!(
                    "Supabase upload blob {key} failed (HTTP {})",
                    resp.status().as_u16()
                ),
            });
        }
        Ok(())
    }

    pub async fn download_blob(&self, key: &str) -> Result<Option<Vec<u8>>, CoreError> {
        if !is_valid_blob_key_str(key) {
            return Err(CoreError::Security {
                message: format!("Invalid blob key: {key}"),
            });
        }
        validate_outbound_url_dns(&self.base_url).await?;
        let headers = self.auth_headers()?;
        let resp = self
            .http
            .get(self.object_url(&format!("blobs/{}", encode_segment(key))))
            .headers(headers)
            .send()
            .await
            .map_err(map_net_err)?;
        if resp.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !resp.status().is_success() {
            return Err(CoreError::Network {
                message: format!(
                    "Supabase download blob {key} failed (HTTP {})",
                    resp.status().as_u16()
                ),
            });
        }
        let bytes = read_response_bytes_bounded(
            resp,
            crate::db::MAX_SINGLE_BLOB_BYTES,
            &format!("Supabase blob {key}"),
        )
        .await?;
        if bytes.is_empty() {
            return Err(CoreError::Validation {
                message: format!("Downloaded Supabase blob {key} is empty"),
            });
        }
        Ok(Some(bytes))
    }
}

enum RemoteProvider {
    WebDav(WebDavClient),
    Supabase(SupabaseClient),
}

impl RemoteProvider {
    fn from_settings(settings: &SyncSettings) -> Result<Self, CoreError> {
        match settings.active_provider {
            SyncProviderKind::None => Err(CoreError::Validation {
                message: "No cloud sync provider configured".to_string(),
            }),
            SyncProviderKind::WebDav => {
                let cfg = settings
                    .webdav
                    .as_ref()
                    .ok_or_else(|| CoreError::Validation {
                        message: "Missing WebDAV sync settings".to_string(),
                    })?;
                Ok(Self::WebDav(WebDavClient::new(cfg)?))
            }
            SyncProviderKind::Supabase => {
                let cfg = settings
                    .supabase
                    .as_ref()
                    .ok_or_else(|| CoreError::Validation {
                        message: "Missing Supabase sync settings".to_string(),
                    })?;
                Ok(Self::Supabase(SupabaseClient::new(cfg)?))
            }
        }
    }

    async fn test_connection(&self) -> ConnectionTestResult {
        match self {
            Self::WebDav(c) => c.test_connection().await,
            Self::Supabase(c) => c.test_connection().await,
        }
    }

    async fn pull_manifest(&self) -> Result<Option<ManifestWithMeta>, CoreError> {
        match self {
            Self::WebDav(c) => c.pull_manifest().await,
            Self::Supabase(c) => c.pull_manifest().await,
        }
    }

    async fn push_manifest(
        &self,
        manifest: &SyncManifest,
        options: &PushManifestOptions,
    ) -> Result<Option<String>, CoreError> {
        match self {
            Self::WebDav(c) => c.push_manifest(manifest, options).await,
            Self::Supabase(c) => c.push_manifest(manifest, options).await,
        }
    }

    async fn list_remote_blobs(&self) -> Result<HashSet<String>, CoreError> {
        match self {
            Self::WebDav(c) => c.list_remote_blobs().await,
            Self::Supabase(c) => c.list_remote_blobs().await,
        }
    }

    async fn upload_blob(
        &self,
        key: &str,
        bytes: Vec<u8>,
        mime_type: &str,
    ) -> Result<(), CoreError> {
        match self {
            Self::WebDav(c) => c.upload_blob(key, bytes, mime_type).await,
            Self::Supabase(c) => c.upload_blob(key, bytes, mime_type).await,
        }
    }

    async fn download_blob(&self, key: &str) -> Result<Option<Vec<u8>>, CoreError> {
        match self {
            Self::WebDav(c) => c.download_blob(key).await,
            Self::Supabase(c) => c.download_blob(key).await,
        }
    }
}

fn run_blocking<T>(
    fut: impl std::future::Future<Output = Result<T, CoreError>>,
) -> Result<T, CoreError> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(2)
        .build()
        .map_err(|e| CoreError::Network {
            message: format!("Failed to start async runtime: {e}"),
        })?;
    rt.block_on(fut)
}

pub fn test_sync_connection_blocking(
    settings: &SyncSettings,
) -> Result<ConnectionTestResult, CoreError> {
    let provider = RemoteProvider::from_settings(settings)?;
    run_blocking(async move { Ok(provider.test_connection().await) })
}

pub fn run_cloud_sync_blocking(
    store: &MistakeCoreStore,
    settings: &SyncSettings,
) -> Result<SyncReport, CoreError> {
    let _sync_guard = store.sync_mutex_guard()?;
    let provider = RemoteProvider::from_settings(settings)?;
    store.with_gc_suspended(|| run_blocking(run_cloud_sync_async(store, &provider)))
}

async fn run_cloud_sync_async(
    store: &MistakeCoreStore,
    provider: &RemoteProvider,
) -> Result<SyncReport, CoreError> {
    let mut remote_blobs = provider.list_remote_blobs().await?;
    let mut downloaded_blobs = 0u32;
    let mut uploaded_blobs = 0u32;
    let mut skipped_blobs = 0u32;
    let mut missing_remote_blobs = Vec::new();
    let mut failed_upload_blobs = Vec::new();
    let mut failed_download_blobs = Vec::new();

    for attempt in 0..=DEFAULT_MAX_CONFLICT_RETRIES {
        let remote_meta = provider.pull_manifest().await?;
        let local_questions = store.list_questions(true)?;
        let local_folders = store.list_folders(true)?;

        let remote_questions = remote_meta
            .as_ref()
            .map(|m| m.manifest.questions.clone())
            .unwrap_or_default();
        let remote_folders = remote_meta
            .as_ref()
            .and_then(|m| m.manifest.folders.clone())
            .unwrap_or_default();
        let remote_hashes = remote_meta
            .as_ref()
            .and_then(|m| m.manifest.blob_sha256.clone())
            .unwrap_or_default();

        let q_merge = merge_question_lists(&local_questions, &remote_questions);
        let f_merge = merge_folder_lists(&local_folders, &remote_folders);

        let mut referenced_keys = HashSet::new();
        for q in &q_merge.merged {
            collect_question_blob_refs(q, &mut referenced_keys);
        }
        let mut sorted_keys: Vec<String> = referenced_keys.into_iter().collect();
        sorted_keys.sort();

        let mut next_hashes: BTreeMap<String, String> = remote_hashes.into_iter().collect();
        let now = now_epoch_ms();

        // Sync blobs strictly validated for raster magic bytes & SHA-256
        for key in &sorted_keys {
            let local_bytes = store.read_blob_bytes(key)?;
            match local_bytes {
                Some(bytes) if !bytes.is_empty() => {
                    let check = validate_raster_image_bytes(&bytes);
                    if !check.valid {
                        failed_upload_blobs.push(key.clone());
                        continue;
                    }
                    let hash = sha256_hex(&bytes);
                    next_hashes.insert(key.clone(), hash);
                    if remote_blobs.contains(key) {
                        skipped_blobs += 1;
                    } else {
                        let mime = check
                            .mime_type
                            .as_deref()
                            .unwrap_or("application/octet-stream");
                        let mut ok = false;
                        for retry in 0..=DEFAULT_MAX_BLOB_RETRIES {
                            match provider.upload_blob(key, bytes.clone(), mime).await {
                                Ok(()) => {
                                    remote_blobs.insert(key.clone());
                                    uploaded_blobs += 1;
                                    ok = true;
                                    break;
                                }
                                Err(_) if retry < DEFAULT_MAX_BLOB_RETRIES => {
                                    tokio::time::sleep(Duration::from_millis(150 * (1 << retry)))
                                        .await;
                                }
                                Err(_) => break,
                            }
                        }
                        if !ok {
                            failed_upload_blobs.push(key.clone());
                        }
                    }
                }
                _ => {
                    if !remote_blobs.contains(key) {
                        missing_remote_blobs.push(key.clone());
                        continue;
                    }
                    let mut downloaded = None;
                    for retry in 0..=DEFAULT_MAX_BLOB_RETRIES {
                        match provider.download_blob(key).await {
                            Ok(opt) => {
                                downloaded = Some(opt);
                                break;
                            }
                            Err(_) if retry < DEFAULT_MAX_BLOB_RETRIES => {
                                tokio::time::sleep(Duration::from_millis(150 * (1 << retry))).await;
                            }
                            Err(_) => break,
                        }
                    }
                    match downloaded {
                        Some(Some(bytes)) => {
                            let check = validate_raster_image_bytes(&bytes);
                            if !check.valid {
                                failed_download_blobs.push(key.clone());
                                continue;
                            }
                            let actual_hash = sha256_hex(&bytes);
                            if let Some(expected_hash) = next_hashes.get(key)
                                && expected_hash != &actual_hash
                            {
                                failed_download_blobs.push(key.clone());
                                continue;
                            }
                            next_hashes.insert(key.clone(), actual_hash);
                            store.save_blob_internal(
                                key,
                                &bytes,
                                check.mime_type.as_deref(),
                                now,
                            )?;
                            downloaded_blobs += 1;
                        }
                        Some(None) => {
                            missing_remote_blobs.push(key.clone());
                        }
                        None => {
                            failed_download_blobs.push(key.clone());
                        }
                    }
                }
            }
        }

        let next_revision = remote_meta.as_ref().map(|m| m.revision + 1).unwrap_or(1);
        let manifest = SyncManifest {
            version: 1,
            updated_at: now,
            revision: Some(next_revision),
            questions: q_merge.merged.clone(),
            folders: Some(f_merge.merged.clone()),
            blob_sha256: if next_hashes.is_empty() {
                None
            } else {
                Some(next_hashes)
            },
        };
        let push_opts = match &remote_meta {
            None => PushManifestOptions {
                create_only: true,
                ..Default::default()
            },
            Some(meta) => PushManifestOptions {
                expected_etag: meta.etag.clone(),
                expected_revision: Some(meta.revision),
                expected_manifest_hash: meta.etag.clone(),
                create_only: false,
            },
        };

        match provider.push_manifest(&manifest, &push_opts).await {
            Ok(_) => {
                store.apply_sync_updates_atomic(
                    &q_merge.to_update_local,
                    &f_merge.to_update_local,
                    Some(now),
                )?;
                let active_questions = q_merge.merged.iter().filter(|q| !q.deleted).count() as u32;
                let status = if failed_upload_blobs.is_empty()
                    && failed_download_blobs.is_empty()
                    && missing_remote_blobs.is_empty()
                {
                    "success"
                } else {
                    "partial"
                };
                return Ok(SyncReport {
                    status: status.to_string(),
                    synced_at: now,
                    total_questions: q_merge.merged.len() as u32,
                    active_questions,
                    added_from_remote: q_merge.added_from_remote,
                    updated_from_remote: q_merge.updated_from_remote,
                    pushed_to_remote: q_merge.pushed_to_remote,
                    downloaded_blobs,
                    uploaded_blobs,
                    skipped_blobs,
                    missing_remote_blobs,
                    failed_upload_blobs,
                    failed_download_blobs,
                });
            }
            Err(CoreError::Conflict { .. }) if attempt < DEFAULT_MAX_CONFLICT_RETRIES => {
                tokio::time::sleep(Duration::from_millis(150 * (1 << attempt))).await;
                continue;
            }
            Err(e) => return Err(e),
        }
    }

    Err(CoreError::Conflict {
        message: "Cloud sync conflict retry limit exceeded".to_string(),
    })
}

fn map_net_err(err: reqwest::Error) -> CoreError {
    CoreError::Network {
        message: redact_url_error(&err),
    }
}

fn redact_url_error(err: &reqwest::Error) -> String {
    let raw = err.to_string();
    // Strip any query-string credentials/keys if present in error messages
    let stripped = if let Some(pos) = raw.find('?') {
        format!("{}?<redacted>", &raw[..pos])
    } else {
        raw
    };
    crate::vlm::redact_sensitive_detail(&stripped)
}

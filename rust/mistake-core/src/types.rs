use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Normalized bounding box [ymin, xmin, ymax, xmax] in 0..=1000 coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
pub struct BBox {
    pub ymin: i32,
    pub xmin: i32,
    pub ymax: i32,
    pub xmax: i32,
}

impl BBox {
    pub fn to_array(self) -> [i32; 4] {
        [self.ymin, self.xmin, self.ymax, self.xmax]
    }

    pub fn sanitized(self) -> Self {
        let mut y0 = self.ymin.clamp(0, 1000);
        let mut x0 = self.xmin.clamp(0, 1000);
        let mut y1 = self.ymax.clamp(0, 1000);
        let mut x1 = self.xmax.clamp(0, 1000);
        if y0 > y1 {
            std::mem::swap(&mut y0, &mut y1);
        }
        if x0 > x1 {
            std::mem::swap(&mut x0, &mut x1);
        }
        if y1 == y0 {
            if y1 < 1000 {
                y1 += 1;
            } else {
                y0 = 999;
            }
        }
        if x1 == x0 {
            if x1 < 1000 {
                x1 += 1;
            } else {
                x0 = 999;
            }
        }
        Self {
            ymin: y0,
            xmin: x0,
            ymax: y1,
            xmax: x1,
        }
    }

    pub fn width(self) -> i32 {
        (self.xmax - self.xmin).max(0)
    }

    pub fn height(self) -> i32 {
        (self.ymax - self.ymin).max(0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum CleanMode {
    Original,
    RemoveRedBlue,
    BwEnhance,
}

impl CleanMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Original => "original",
            Self::RemoveRedBlue => "remove_red_blue",
            Self::BwEnhance => "bw_enhance",
        }
    }

    pub fn parse_str(value: &str) -> Option<Self> {
        match value {
            "original" => Some(Self::Original),
            "remove_red_blue" => Some(Self::RemoveRedBlue),
            "bw_enhance" => Some(Self::BwEnhance),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum RenderMode {
    Hybrid,
    CropOnly,
}

impl RenderMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hybrid => "hybrid",
            Self::CropOnly => "crop_only",
        }
    }

    pub fn parse_str(value: &str) -> Option<Self> {
        match value {
            "hybrid" => Some(Self::Hybrid),
            "crop_only" => Some(Self::CropOnly),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum FigureRenderMode {
    Image,
    Vector,
}

impl FigureRenderMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Vector => "vector",
        }
    }

    pub fn parse_str(value: &str) -> Option<Self> {
        match value {
            "image" => Some(Self::Image),
            "vector" => Some(Self::Vector),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct FigureItem {
    pub id: String,
    #[serde(with = "bbox_array_serde")]
    pub bbox: BBox,
    pub clean_mode: CleanMode,
    pub blob_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smiles: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub render_mode: Option<FigureRenderMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct FolderItem {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct MistakeQuestion {
    pub id: String,
    pub source_blob_key: String,
    pub render_mode: RenderMode,
    #[serde(rename = "questionBBox", with = "bbox_array_serde")]
    pub question_bbox: BBox,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cropped_question_blob_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_clean_mode: Option<CleanMode>,
    pub markdown_content: String,
    pub figures: Vec<FigureItem>,
    pub subject: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_id: Option<String>,
    pub tags: Vec<String>,
    pub answer_space_mm: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai_analysis: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub deleted: bool,
}

/// Serde adapter keeping BBox serialized as `[ymin, xmin, ymax, xmax]` for 100% v0.4.x TS schema compatibility.
pub mod bbox_array_serde {
    use super::BBox;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S>(bbox: &BBox, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        bbox.to_array().serialize(serializer)
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<BBox, D::Error>
    where
        D: Deserializer<'de>,
    {
        let arr = <[f64; 4]>::deserialize(deserializer)?;
        for value in arr {
            if !value.is_finite() {
                return Err(serde::de::Error::custom("bbox coordinate must be finite"));
            }
        }
        Ok(BBox {
            ymin: arr[0].round() as i32,
            xmin: arr[1].round() as i32,
            ymax: arr[2].round() as i32,
            xmax: arr[3].round() as i32,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct BlobMeta {
    pub key: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct BlobValidationResult {
    pub valid: bool,
    pub mime_type: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, uniffi::Enum)]
#[serde(rename_all = "snake_case")]
pub enum SyncProviderKind {
    None,
    WebDav,
    Supabase,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct WebDavSyncSettings {
    pub url: String,
    pub username: String,
    pub password: String,
    pub remote_dir: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct SupabaseSyncSettings {
    pub url: String,
    pub anon_key: String,
    pub bucket: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, uniffi::Record)]
#[serde(rename_all = "camelCase")]
pub struct SyncSettings {
    pub active_provider: SyncProviderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webdav: Option<WebDavSyncSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supabase: Option<SupabaseSyncSettings>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sync_at: Option<i64>,
}

impl Default for SyncSettings {
    fn default() -> Self {
        Self {
            active_provider: SyncProviderKind::None,
            webdav: None,
            supabase: None,
            last_sync_at: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct GcReport {
    pub deleted_count: u32,
    pub freed_bytes: u64,
    pub kept_grace_count: u32,
    pub kept_referenced_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ExportBackupReport {
    pub file_name: String,
    pub output_path: String,
    pub size_bytes: u64,
    pub total_questions: u32,
    pub active_questions: u32,
    pub blob_count: u32,
    pub missing_local_blobs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ImportBackupReport {
    pub total_in_backup: u32,
    pub added_questions: u32,
    pub updated_questions: u32,
    pub skipped_questions: u32,
    pub imported_blobs: u32,
    pub skipped_blobs: u32,
    pub missing_referenced_blobs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct SyncReport {
    pub status: String,
    pub synced_at: i64,
    pub total_questions: u32,
    pub active_questions: u32,
    pub added_from_remote: u32,
    pub updated_from_remote: u32,
    pub pushed_to_remote: u32,
    pub downloaded_blobs: u32,
    pub uploaded_blobs: u32,
    pub skipped_blobs: u32,
    pub missing_remote_blobs: Vec<String>,
    pub failed_upload_blobs: Vec<String>,
    pub failed_download_blobs: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, thiserror::Error, uniffi::Error)]
#[uniffi(flat_error)]
pub enum CoreError {
    #[error("{message}")]
    Database { message: String },
    #[error("{message}")]
    Io { message: String },
    #[error("{message}")]
    Validation { message: String },
    #[error("{message}")]
    Security { message: String },
    #[error("{message}")]
    Network { message: String },
    #[error("{message}")]
    Conflict { message: String },
    #[error("{message}")]
    ZipBackup { message: String },
    #[error("{message}")]
    Vlm { message: String },
}

pub fn now_epoch_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Validates blob key matching `src/utils/id.ts` `isValidBlobKey`:
/// only ASCII letters, digits, `.`, `_`, `-`; forbids empty, `.`, `..`, or any `..` substring.
pub fn is_valid_blob_key_str(key: &str) -> bool {
    if key.is_empty() || key.len() > 256 {
        return false;
    }
    if key == "." || key == ".." || key.contains("..") {
        return false;
    }
    key.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Strict 64-character lowercase hexadecimal SHA-256 validator.
pub fn is_valid_sha256_hex_str(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Validates image blob magic bytes: **RASTER BITMAPS ONLY** (PNG, JPEG, GIF, WebP, BMP, HEIC/HEIF/AVIF).
/// Explicitly rejects HTML, XML, and SVG (`<svg`, `<?xml`) to prevent XSS / SVG injection.
pub fn validate_raster_image_bytes(bytes: &[u8]) -> BlobValidationResult {
    if bytes.is_empty() {
        return BlobValidationResult {
            valid: false,
            mime_type: None,
            reason: Some("empty".to_string()),
        };
    }

    let prefix_len = bytes.len().min(256);
    let head_lower = String::from_utf8_lossy(&bytes[..prefix_len])
        .trim_start()
        .to_ascii_lowercase();

    if head_lower.starts_with("<!doctype")
        || head_lower.starts_with("<html")
        || head_lower.starts_with("<head")
        || head_lower.starts_with("<script")
        || head_lower.starts_with("<body")
    {
        return BlobValidationResult {
            valid: false,
            mime_type: None,
            reason: Some("html_response".to_string()),
        };
    }

    if head_lower.starts_with("<svg")
        || head_lower.starts_with("<?xml")
        || head_lower.contains("<svg")
    {
        return BlobValidationResult {
            valid: false,
            mime_type: None,
            reason: Some("svg_not_allowed".to_string()),
        };
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if bytes.len() >= 8 && bytes[..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] {
        return BlobValidationResult {
            valid: true,
            mime_type: Some("image/png".to_string()),
            reason: None,
        };
    }

    // JPEG: FF D8 FF
    if bytes.len() >= 3 && bytes[..3] == [0xFF, 0xD8, 0xFF] {
        return BlobValidationResult {
            valid: true,
            mime_type: Some("image/jpeg".to_string()),
            reason: None,
        };
    }

    // WebP: RIFF....WEBP
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return BlobValidationResult {
            valid: true,
            mime_type: Some("image/webp".to_string()),
            reason: None,
        };
    }

    // GIF: GIF87a / GIF89a
    if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        return BlobValidationResult {
            valid: true,
            mime_type: Some("image/gif".to_string()),
            reason: None,
        };
    }

    // BMP: BM magic + valid DIB header size at offset 14..18
    if bytes.len() >= 18 && &bytes[0..2] == b"BM" {
        let dib_size = u32::from_le_bytes([bytes[14], bytes[15], bytes[16], bytes[17]]);
        if matches!(dib_size, 12 | 40 | 52 | 56 | 108 | 124) {
            return BlobValidationResult {
                valid: true,
                mime_type: Some("image/bmp".to_string()),
                reason: None,
            };
        }
    }

    // ISO-BMFF (HEIC / HEIF / AVIF): `ftyp` at offset 4 with image brand
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = String::from_utf8_lossy(&bytes[8..12]).to_ascii_lowercase();
        let is_avif = brand.starts_with("avif") || brand.starts_with("avis");
        let is_heic = [
            "heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1",
        ]
        .iter()
        .any(|p| brand.starts_with(p));
        if is_avif {
            return BlobValidationResult {
                valid: true,
                mime_type: Some("image/avif".to_string()),
                reason: None,
            };
        }
        if is_heic {
            return BlobValidationResult {
                valid: true,
                mime_type: Some("image/heic".to_string()),
                reason: None,
            };
        }
    }

    BlobValidationResult {
        valid: false,
        mime_type: None,
        reason: Some("invalid_image_magic".to_string()),
    }
}

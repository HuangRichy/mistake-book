pub mod backup;
pub mod db;
pub mod ink_crop;
pub mod question_merge;
pub mod sync;
pub mod types;
pub mod vlm;

use std::sync::Arc;

pub use db::MistakeCoreStore;
pub use ink_crop::{ExpandedEdges, InkCropOptions, InkCropResult, PixelRect};
pub use question_merge::{DraftFigure, DraftQuestion, LayoutQuestionBox, XyCutOptions};
pub use types::{
    BBox, BlobMeta, BlobValidationResult, CleanMode, ConnectionTestResult, CoreError,
    ExportBackupReport, FigureItem, FigureRenderMode, FolderItem, GcReport, ImportBackupReport,
    MistakeQuestion, RenderMode, SupabaseSyncSettings, SyncProviderKind, SyncReport, SyncSettings,
    WebDavSyncSettings,
};
pub use vlm::{
    FileSliceSpec, Gemma4Model, Gemma4ModelSpec, VlmBatchImageRequest, VlmBatchItemResult,
    VlmProtocol, VlmRequestConfig,
};

uniffi::setup_scaffolding!();

#[uniffi::export]
pub fn core_version() -> String {
    types::CORE_VERSION.to_string()
}

#[uniffi::export]
pub fn validate_image_blob_bytes(bytes: Vec<u8>) -> BlobValidationResult {
    types::validate_raster_image_bytes(&bytes)
}

#[uniffi::export]
pub fn is_valid_blob_key(key: String) -> bool {
    types::is_valid_blob_key_str(&key)
}

#[uniffi::export]
pub fn is_valid_sha256_hex(value: String) -> bool {
    types::is_valid_sha256_hex_str(&value)
}

#[uniffi::export]
pub fn is_allowed_sync_url(url: String) -> bool {
    sync::is_allowed_sync_url_str(&url)
}

#[uniffi::export]
pub fn canonical_question_fingerprint(question: MistakeQuestion) -> String {
    sync::canonical_question_fingerprint_str(&question)
}

#[uniffi::export]
pub fn default_gemini_model() -> String {
    vlm::DEFAULT_GEMINI_MODEL.to_string()
}

#[uniffi::export]
pub fn list_gemma4_models() -> Vec<Gemma4ModelSpec> {
    vlm::list_gemma4_model_specs()
}

#[uniffi::export]
pub fn get_gemma4_model_spec(model: Gemma4Model) -> Gemma4ModelSpec {
    vlm::gemma4_model_spec(model)
}

#[uniffi::export]
pub fn parse_retry_after_ms(header_value: String, now_epoch_ms: i64) -> Option<u64> {
    vlm::parse_retry_after_header_ms(&header_value, now_epoch_ms)
}

#[uniffi::export]
pub fn format_friendly_vlm_error(status_code: Option<u16>, raw_detail: String) -> String {
    vlm::format_friendly_vlm_error_message(status_code, &raw_detail)
}

#[uniffi::export]
pub fn run_vlm_batch(
    config: VlmRequestConfig,
    requests: Vec<VlmBatchImageRequest>,
) -> Result<Vec<VlmBatchItemResult>, CoreError> {
    vlm::run_vlm_batch_blocking(&config, requests)
}

#[uniffi::export]
pub fn compute_ink_aware_crop(
    rgba: Vec<u8>,
    width: u32,
    height: u32,
    initial_rect: PixelRect,
    options: InkCropOptions,
) -> InkCropResult {
    ink_crop::compute_ink_aware_expanded_crop_rect(&rgba, width, height, initial_rect, &options)
}

#[uniffi::export]
pub fn merge_selected_questions(
    questions: Vec<DraftQuestion>,
    selected_temp_ids: Vec<String>,
) -> Option<DraftQuestion> {
    question_merge::merge_selected_questions_on_page(&questions, &selected_temp_ids)
        .map(|r| r.merged_question)
}

#[uniffi::export]
pub fn merge_adjacent_questions(
    prev: DraftQuestion,
    next: DraftQuestion,
    is_cross_page: bool,
) -> DraftQuestion {
    question_merge::merge_adjacent_draft_questions(&prev, &next, is_cross_page)
}

#[uniffi::export]
pub fn detect_cross_page_continuation(prev: DraftQuestion, next: DraftQuestion) -> bool {
    question_merge::detect_cross_page_continuation_heuristic(&prev, &next)
}

#[uniffi::export]
pub fn post_process_layout_questions(items: Vec<LayoutQuestionBox>) -> Vec<LayoutQuestionBox> {
    question_merge::post_process_layout_boxes(&items)
}

#[uniffi::export]
pub fn sort_questions_by_xy_cut(
    items: Vec<LayoutQuestionBox>,
    options: XyCutOptions,
) -> Vec<LayoutQuestionBox> {
    question_merge::sort_layout_boxes_by_xy_cut(&items, &options)
}

/// Convenience helper wrapping `MistakeCoreStore::open` for callers that prefer a free function.
#[uniffi::export]
pub fn open_core_store(
    db_path: String,
    blob_dir: String,
) -> Result<Arc<MistakeCoreStore>, CoreError> {
    MistakeCoreStore::open(db_path, blob_dir)
}

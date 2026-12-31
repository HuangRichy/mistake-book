use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::db::{MAX_SINGLE_BLOB_BYTES, MistakeCoreStore, StagedBlob, collect_question_blob_refs};
use crate::sync::{merge_folder_lists, merge_question_lists};
use crate::types::{
    CoreError, ExportBackupReport, FolderItem, ImportBackupReport, MistakeQuestion,
    is_valid_blob_key_str, is_valid_sha256_hex_str, now_epoch_ms, sha256_hex,
    validate_raster_image_bytes,
};

pub const MAX_ZIP_ENTRIES: usize = 5000;
pub const MAX_ZIP_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_MANIFEST_BYTES: usize = 20 * 1024 * 1024;
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: usize = 512 * 1024 * 1024;

pub const MAX_ID_LEN: usize = 160;
pub const MAX_SUBJECT_LEN: usize = 64;
pub const MAX_FOLDER_NAME_LEN: usize = 128;
pub const MAX_TAG_COUNT: usize = 64;
pub const MAX_TAG_LEN: usize = 64;
pub const MAX_MARKDOWN_LEN: usize = 200_000;
pub const MAX_NOTE_LEN: usize = 100_000;
pub const MAX_ANALYSIS_LEN: usize = 200_000;
pub const MAX_SMILES_LEN: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncManifest {
    pub version: u32,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
    pub questions: Vec<MistakeQuestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folders: Option<Vec<FolderItem>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob_sha256: Option<BTreeMap<String, String>>,
}

/// Validates a question imported from backup ZIP or cloud sync manifest with strict field/length caps.
pub fn validate_backup_question(q: &MistakeQuestion, index: usize) -> Result<(), CoreError> {
    let id = q.id.trim();
    if id.is_empty() || id.len() > MAX_ID_LEN {
        return Err(CoreError::Validation {
            message: format!("Question #{index} has invalid id length"),
        });
    }
    let src = q.source_blob_key.trim();
    if !src.is_empty() && !is_valid_blob_key_str(src) {
        return Err(CoreError::Security {
            message: format!("Question {id} has invalid sourceBlobKey: {src}"),
        });
    }
    if let Some(crop) = &q.cropped_question_blob_key {
        let c = crop.trim();
        if !c.is_empty() && !is_valid_blob_key_str(c) {
            return Err(CoreError::Security {
                message: format!("Question {id} has invalid croppedQuestionBlobKey"),
            });
        }
    }
    if q.subject.len() > MAX_SUBJECT_LEN {
        return Err(CoreError::Validation {
            message: format!("Question {id} subject exceeds {MAX_SUBJECT_LEN} chars"),
        });
    }
    if let Some(fid) = &q.folder_id
        && fid.len() > MAX_ID_LEN
    {
        return Err(CoreError::Validation {
            message: format!("Question {id} folderId exceeds {MAX_ID_LEN} chars"),
        });
    }
    if q.tags.len() > MAX_TAG_COUNT {
        return Err(CoreError::Validation {
            message: format!("Question {id} has too many tags (>{MAX_TAG_COUNT})"),
        });
    }
    for tag in &q.tags {
        if tag.len() > MAX_TAG_LEN {
            return Err(CoreError::Validation {
                message: format!("Question {id} contains tag exceeding {MAX_TAG_LEN} chars"),
            });
        }
    }
    if q.markdown_content.len() > MAX_MARKDOWN_LEN {
        return Err(CoreError::Validation {
            message: format!("Question {id} markdownContent exceeds {MAX_MARKDOWN_LEN} bytes"),
        });
    }
    if let Some(note) = &q.user_note
        && note.len() > MAX_NOTE_LEN
    {
        return Err(CoreError::Validation {
            message: format!("Question {id} userNote exceeds {MAX_NOTE_LEN} bytes"),
        });
    }
    if let Some(analysis) = &q.ai_analysis
        && analysis.len() > MAX_ANALYSIS_LEN
    {
        return Err(CoreError::Validation {
            message: format!("Question {id} aiAnalysis exceeds {MAX_ANALYSIS_LEN} bytes"),
        });
    }
    if !q.answer_space_mm.is_finite() || q.answer_space_mm < 0.0 {
        return Err(CoreError::Validation {
            message: format!("Question {id} has invalid answerSpaceMm"),
        });
    }
    for fig in &q.figures {
        if fig.id.trim().is_empty() || fig.id.len() > MAX_ID_LEN {
            return Err(CoreError::Validation {
                message: format!("Question {id} contains figure with invalid id"),
            });
        }
        if !is_valid_blob_key_str(fig.blob_key.trim()) {
            return Err(CoreError::Security {
                message: format!("Question {id} figure {} has invalid blobKey", fig.id),
            });
        }
        if let Some(smiles) = &fig.smiles
            && smiles.len() > MAX_SMILES_LEN
        {
            return Err(CoreError::Validation {
                message: format!("Question {id} figure {} SMILES exceeds limit", fig.id),
            });
        }
    }
    Ok(())
}

pub fn validate_backup_folder(f: &FolderItem, index: usize) -> Result<(), CoreError> {
    if f.id.trim().is_empty() || f.id.len() > MAX_ID_LEN {
        return Err(CoreError::Validation {
            message: format!("Folder #{index} has invalid id"),
        });
    }
    if f.name.trim().is_empty() || f.name.len() > MAX_FOLDER_NAME_LEN {
        return Err(CoreError::Validation {
            message: format!("Folder {} has invalid name", f.id),
        });
    }
    Ok(())
}

fn is_safe_zip_entry_name(name: &str) -> bool {
    if name.is_empty() || name.starts_with('/') || name.starts_with('\\') || name.contains('\0') {
        return false;
    }
    if name.contains('\\') {
        return false;
    }
    // Reject Windows drive letters like "C:/..."
    let bytes = name.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    for segment in name.split('/') {
        if segment == ".." {
            return false;
        }
    }
    true
}

fn read_bounded<R: Read>(
    reader: &mut R,
    max_single: usize,
    total_read: &mut usize,
    max_total: usize,
    label: &str,
) -> Result<Vec<u8>, CoreError> {
    let mut out = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = reader.read(&mut buf).map_err(|e| CoreError::ZipBackup {
            message: format!("Failed reading ZIP entry {label}: {e}"),
        })?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > max_single {
            return Err(CoreError::ZipBackup {
                message: format!("ZIP entry {label} exceeds single-entry limit ({max_single} B)"),
            });
        }
        *total_read = total_read.saturating_add(n);
        if *total_read > max_total {
            return Err(CoreError::ZipBackup {
                message: format!("ZIP total uncompressed bytes exceeded limit ({max_total} B)"),
            });
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

/// Streaming export of a secret-free v0.4.x-compatible ZIP backup (`manifest.json` + `blobs/<key>`).
pub fn export_backup_zip(
    store: &MistakeCoreStore,
    output_path: &Path,
) -> Result<ExportBackupReport, CoreError> {
    let _sync_guard = store.sync_mutex_guard()?;
    store.with_gc_suspended(|| {
        if let Some(parent) = output_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent).map_err(|e| CoreError::Io {
                message: format!("Failed to create backup output directory: {e}"),
            })?;
        }

        let questions = store.list_questions(true)?;
        let folders = store.list_folders(true)?;
        let active_questions = questions.iter().filter(|q| !q.deleted).count() as u32;

        let mut referenced_keys = HashSet::new();
        for q in &questions {
            collect_question_blob_refs(q, &mut referenced_keys);
        }
        let mut sorted_keys: Vec<String> = referenced_keys.into_iter().collect();
        sorted_keys.sort();

        // Atomic write via temp sibling file
        let file_name = output_path
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "mistake-book-backup.zip".to_string());
        let tmp_path =
            output_path.with_extension(format!("zip.tmp.{}", uuid::Uuid::new_v4().simple()));

        let mut blob_sha256 = BTreeMap::new();
        let mut missing_local_blobs = Vec::new();
        let mut blob_count = 0u32;

        let write_result = (|| -> Result<u64, CoreError> {
            let file = File::create(&tmp_path).map_err(|e| CoreError::Io {
                message: format!("Failed to create backup file: {e}"),
            })?;
            let mut zip = ZipWriter::new(file);
            let stored_opts =
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            let deflate_opts =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

            for key in &sorted_keys {
                match store.read_blob_bytes(key)? {
                    Some(bytes) if !bytes.is_empty() => {
                        let hash = sha256_hex(&bytes);
                        blob_sha256.insert(key.clone(), hash);
                        zip.start_file(format!("blobs/{key}"), stored_opts)
                            .map_err(|e| CoreError::ZipBackup {
                                message: format!("Failed to start blob entry {key}: {e}"),
                            })?;
                        zip.write_all(&bytes).map_err(|e| CoreError::ZipBackup {
                            message: format!("Failed to write blob entry {key}: {e}"),
                        })?;
                        blob_count += 1;
                    }
                    _ => {
                        missing_local_blobs.push(key.clone());
                    }
                }
            }

            let manifest = SyncManifest {
                version: 1,
                updated_at: now_epoch_ms(),
                revision: None,
                questions: questions.clone(),
                folders: Some(folders),
                blob_sha256: if blob_sha256.is_empty() {
                    None
                } else {
                    Some(blob_sha256)
                },
            };
            let manifest_json =
                serde_json::to_vec_pretty(&manifest).map_err(|e| CoreError::ZipBackup {
                    message: format!("Failed to serialize manifest.json: {e}"),
                })?;

            zip.start_file("manifest.json", deflate_opts)
                .map_err(|e| CoreError::ZipBackup {
                    message: format!("Failed to start manifest.json entry: {e}"),
                })?;
            zip.write_all(&manifest_json)
                .map_err(|e| CoreError::ZipBackup {
                    message: format!("Failed to write manifest.json: {e}"),
                })?;

            let mut out_file = zip.finish().map_err(|e| CoreError::ZipBackup {
                message: format!("Failed to finalize backup ZIP: {e}"),
            })?;
            let _ = out_file.flush();
            let _ = out_file.sync_all();
            let len = out_file
                .metadata()
                .map_err(|e| CoreError::Io {
                    message: format!("Failed to stat backup ZIP: {e}"),
                })?
                .len();
            Ok(len)
        })();

        match write_result {
            Ok(size_bytes) => {
                if let Err(e) = fs::rename(&tmp_path, output_path) {
                    let _ = fs::remove_file(&tmp_path);
                    return Err(CoreError::Io {
                        message: format!("Failed to move backup ZIP to destination: {e}"),
                    });
                }
                Ok(ExportBackupReport {
                    file_name,
                    output_path: output_path.to_string_lossy().to_string(),
                    size_bytes,
                    total_questions: questions.len() as u32,
                    active_questions,
                    blob_count,
                    missing_local_blobs,
                })
            }
            Err(err) => {
                let _ = fs::remove_file(&tmp_path);
                Err(err)
            }
        }
    })
}

/// Streaming import of a v0.4.x-compatible ZIP backup with Zip Bomb defense, path traversal check,
/// length caps, SHA-256 verification, and raster-only magic-byte validation.
pub fn import_backup_zip(
    store: &MistakeCoreStore,
    input_path: &Path,
    allow_partial_missing_blobs: bool,
) -> Result<ImportBackupReport, CoreError> {
    let _sync_guard = store.sync_mutex_guard()?;
    store.with_gc_suspended(|| {
        let meta = fs::metadata(input_path).map_err(|e| CoreError::Io {
            message: format!("Failed to stat backup ZIP: {e}"),
        })?;
        if meta.len() > MAX_ZIP_ARCHIVE_BYTES {
            return Err(CoreError::ZipBackup {
                message: format!("Backup archive exceeds size limit ({MAX_ZIP_ARCHIVE_BYTES} B)"),
            });
        }

        let file = File::open(input_path).map_err(|e| CoreError::Io {
            message: format!("Failed to open backup ZIP: {e}"),
        })?;
        let mut archive = ZipArchive::new(file).map_err(|e| CoreError::ZipBackup {
            message: format!("Invalid ZIP archive: {e}"),
        })?;

        if archive.len() > MAX_ZIP_ENTRIES {
            return Err(CoreError::ZipBackup {
                message: format!(
                    "Backup archive entry count ({}) exceeds limit ({MAX_ZIP_ENTRIES})",
                    archive.len()
                ),
            });
        }

        let mut manifest_entry_name: Option<String> = None;
        let mut base_prefix = String::new();
        for i in 0..archive.len() {
            let entry = archive.by_index(i).map_err(|e| CoreError::ZipBackup {
                message: format!("Failed to inspect ZIP entry #{i}: {e}"),
            })?;
            let name = entry
                .name()
                .map_err(|e| CoreError::ZipBackup {
                    message: format!("Invalid UTF-8 ZIP entry name at #{i}: {e}"),
                })?
                .into_owned();
            if !is_safe_zip_entry_name(&name) {
                return Err(CoreError::Security {
                    message: format!("Unsafe ZIP entry path rejected: {name}"),
                });
            }
            if name == "manifest.json" {
                manifest_entry_name = Some(name);
                base_prefix.clear();
                break;
            }
            if manifest_entry_name.is_none()
                && name.ends_with("/manifest.json")
                && name.matches('/').count() == 1
            {
                let prefix = name.trim_end_matches("manifest.json").to_string();
                manifest_entry_name = Some(name);
                base_prefix = prefix;
            }
        }

        let manifest_name = manifest_entry_name.ok_or_else(|| CoreError::ZipBackup {
            message: "Backup ZIP is missing manifest.json".to_string(),
        })?;

        let mut total_uncompressed = 0usize;
        let manifest_bytes = {
            let mut entry = archive
                .by_name(&manifest_name)
                .map_err(|e| CoreError::ZipBackup {
                    message: format!("Failed to open manifest.json: {e}"),
                })?;
            read_bounded(
                &mut entry,
                MAX_MANIFEST_BYTES,
                &mut total_uncompressed,
                MAX_TOTAL_UNCOMPRESSED_BYTES,
                "manifest.json",
            )?
        };

        let manifest: SyncManifest =
            serde_json::from_slice(&manifest_bytes).map_err(|e| CoreError::ZipBackup {
                message: format!("Invalid manifest.json format: {e}"),
            })?;

        for (idx, q) in manifest.questions.iter().enumerate() {
            validate_backup_question(q, idx)?;
        }
        let remote_folders = manifest.folders.unwrap_or_default();
        for (idx, f) in remote_folders.iter().enumerate() {
            validate_backup_folder(f, idx)?;
        }

        if let Some(map) = &manifest.blob_sha256 {
            for (k, v) in map {
                if !is_valid_blob_key_str(k) {
                    return Err(CoreError::Security {
                        message: format!("manifest.json blobSha256 contains invalid key: {k}"),
                    });
                }
                if !is_valid_sha256_hex_str(v) {
                    return Err(CoreError::Validation {
                        message: format!(
                            "manifest.json blobSha256 for {k} is not 64-char lowercase hex"
                        ),
                    });
                }
            }
        }

        let local_questions = store.list_questions(true)?;
        let local_folders = store.list_folders(true)?;

        let q_merge = merge_question_lists(&local_questions, &manifest.questions);
        let f_merge = merge_folder_lists(&local_folders, &remote_folders);

        let mut needed_keys = HashSet::new();
        for q in &q_merge.to_update_local {
            collect_question_blob_refs(q, &mut needed_keys);
        }
        let mut sorted_needed: Vec<String> = needed_keys.into_iter().collect();
        sorted_needed.sort();

        struct ImportStagingDir {
            path: PathBuf,
        }

        impl ImportStagingDir {
            fn create(blob_dir: &Path) -> Result<Self, CoreError> {
                let path =
                    blob_dir.join(format!(".import-staging-{}", uuid::Uuid::new_v4().simple()));
                fs::create_dir_all(&path).map_err(|e| CoreError::Io {
                    message: format!("Failed to create backup staging directory: {e}"),
                })?;
                Ok(Self { path })
            }

            fn stage_blob(&self, key: &str, bytes: &[u8]) -> Result<PathBuf, CoreError> {
                let staged_path = self.path.join(key);
                let mut file = File::create(&staged_path).map_err(|e| CoreError::Io {
                    message: format!("Failed to create staged blob {key}: {e}"),
                })?;
                file.write_all(bytes).map_err(|e| CoreError::Io {
                    message: format!("Failed to write staged blob {key}: {e}"),
                })?;
                let _ = file.sync_all();
                Ok(staged_path)
            }
        }

        impl Drop for ImportStagingDir {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.path);
            }
        }

        let mut staging_dir: Option<ImportStagingDir> = None;
        let mut staged_blobs: Vec<StagedBlob> = Vec::new();
        let mut skipped_blobs = 0u32;
        let mut missing_referenced_blobs = Vec::new();
        let now = now_epoch_ms();

        // Extract, validate, and stage all referenced blobs before committing any file or DB row.
        for key in &sorted_needed {
            if let Ok(Some(existing)) = store.read_blob_bytes(key)
                && !existing.is_empty()
            {
                skipped_blobs += 1;
                continue;
            }

            let candidate_a = format!("{base_prefix}blobs/{key}");
            let candidate_b = format!("blobs/{key}");
            let blob_bytes = {
                if let Ok(mut entry) = archive.by_name(&candidate_a) {
                    Some(read_bounded(
                        &mut entry,
                        MAX_SINGLE_BLOB_BYTES,
                        &mut total_uncompressed,
                        MAX_TOTAL_UNCOMPRESSED_BYTES,
                        &candidate_a,
                    )?)
                } else if !base_prefix.is_empty() {
                    if let Ok(mut entry) = archive.by_name(&candidate_b) {
                        Some(read_bounded(
                            &mut entry,
                            MAX_SINGLE_BLOB_BYTES,
                            &mut total_uncompressed,
                            MAX_TOTAL_UNCOMPRESSED_BYTES,
                            &candidate_b,
                        )?)
                    } else {
                        None
                    }
                } else {
                    None
                }
            };

            match blob_bytes {
                Some(bytes) if !bytes.is_empty() => {
                    let validation = validate_raster_image_bytes(&bytes);
                    if !validation.valid {
                        return Err(CoreError::Security {
                            message: format!(
                                "Backup blob {key} failed raster magic check: {}",
                                validation.reason.as_deref().unwrap_or("invalid")
                            ),
                        });
                    }
                    let actual_hash = sha256_hex(&bytes);
                    if let Some(expected_hash) =
                        manifest.blob_sha256.as_ref().and_then(|m| m.get(key))
                        && &actual_hash != expected_hash
                    {
                        return Err(CoreError::Validation {
                            message: format!("Backup blob {key} SHA-256 mismatch"),
                        });
                    }
                    if staging_dir.is_none() {
                        staging_dir = Some(ImportStagingDir::create(store.blob_dir_canonical())?);
                    }
                    let staged_path = staging_dir.as_ref().unwrap().stage_blob(key, &bytes)?;
                    let mime_type = validation
                        .mime_type
                        .unwrap_or_else(|| "application/octet-stream".to_string());
                    staged_blobs.push(StagedBlob {
                        key: key.clone(),
                        staged_path,
                        mime_type,
                        size_bytes: bytes.len() as u64,
                        sha256: actual_hash,
                    });
                }
                _ => {
                    missing_referenced_blobs.push(key.clone());
                }
            }
        }

        if !missing_referenced_blobs.is_empty() && !allow_partial_missing_blobs {
            return Err(CoreError::ZipBackup {
                message: format!(
                    "Backup is missing {} referenced image blob(s); import aborted",
                    missing_referenced_blobs.len()
                ),
            });
        }

        let imported_blobs = staged_blobs.len() as u32;
        let total_in_backup = manifest.questions.len() as u32;
        store.apply_sync_updates_atomic_with_blobs(
            &q_merge.to_update_local,
            &f_merge.to_update_local,
            &staged_blobs,
            None,
            now,
        )?;
        drop(staging_dir);

        Ok(ImportBackupReport {
            total_in_backup,
            added_questions: q_merge.added_from_remote,
            updated_questions: q_merge.updated_from_remote,
            skipped_questions: q_merge.unchanged_count,
            imported_blobs,
            skipped_blobs,
            missing_referenced_blobs,
        })
    })
}

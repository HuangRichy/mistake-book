use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

use crate::types::{
    BBox, BlobMeta, CleanMode, ConnectionTestResult, CoreError, ExportBackupReport, FigureItem,
    FolderItem, GcReport, ImportBackupReport, MistakeQuestion, RenderMode, SyncReport,
    SyncSettings, is_valid_blob_key_str, now_epoch_ms, sha256_hex, validate_raster_image_bytes,
};

pub const DEFAULT_GC_GRACE_PERIOD_MS: i64 = 24 * 60 * 60 * 1000;
pub const DEFAULT_NEW_BLOB_GRACE_MS: i64 = 10 * 60 * 1000;
pub const META_KEY_SYNC_SETTINGS: &str = "sync_config";
pub const META_KEY_LAST_SYNC_AT: &str = "last_sync_at";
pub const MAX_SINGLE_BLOB_BYTES: usize = 25 * 1024 * 1024;

#[derive(uniffi::Object)]
pub struct MistakeCoreStore {
    conn: Mutex<Connection>,
    blob_dir: PathBuf,
    blob_dir_canonical: PathBuf,
    gc_suspend_depth: AtomicUsize,
    sync_lock: Mutex<()>,
}

pub struct StagedBlob {
    pub key: String,
    pub staged_path: PathBuf,
    pub mime_type: String,
    pub size_bytes: u64,
    pub sha256: String,
}

impl MistakeCoreStore {
    pub fn blob_dir(&self) -> &Path {
        &self.blob_dir
    }

    pub fn blob_dir_canonical(&self) -> &Path {
        &self.blob_dir_canonical
    }

    pub fn with_conn<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T, CoreError>,
    ) -> Result<T, CoreError> {
        let mut guard = self.conn.lock().map_err(|_| CoreError::Database {
            message: "Database lock poisoned".to_string(),
        })?;
        f(&mut guard)
    }

    pub fn sync_mutex_guard(&self) -> Result<std::sync::MutexGuard<'_, ()>, CoreError> {
        self.sync_lock.lock().map_err(|_| CoreError::Conflict {
            message: "Sync lock poisoned".to_string(),
        })
    }

    /// Runs `f` while orphan blob garbage collection is suspended via a re-entrant counter guard.
    pub fn with_gc_suspended<T>(
        &self,
        f: impl FnOnce() -> Result<T, CoreError>,
    ) -> Result<T, CoreError> {
        self.gc_suspend_depth.fetch_add(1, Ordering::SeqCst);
        let result = f();
        self.gc_suspend_depth.fetch_sub(1, Ordering::SeqCst);
        result
    }

    pub fn is_gc_suspended(&self) -> bool {
        self.gc_suspend_depth.load(Ordering::SeqCst) > 0
    }

    fn resolve_safe_blob_path(&self, key: &str) -> Result<PathBuf, CoreError> {
        if !is_valid_blob_key_str(key) {
            return Err(CoreError::Security {
                message: format!("Invalid blob key rejected: {key}"),
            });
        }
        let candidate = self.blob_dir_canonical.join(key);
        if candidate.parent() != Some(self.blob_dir_canonical.as_path()) {
            return Err(CoreError::Security {
                message: format!("Blob path escapes sandbox directory: {key}"),
            });
        }
        if candidate.exists() {
            let meta = fs::symlink_metadata(&candidate).map_err(|e| CoreError::Io {
                message: format!("Failed to stat blob {key}: {e}"),
            })?;
            if meta.file_type().is_symlink() {
                return Err(CoreError::Security {
                    message: format!("Symlink blob entry rejected: {key}"),
                });
            }
            let canon = fs::canonicalize(&candidate).map_err(|e| CoreError::Io {
                message: format!("Failed to canonicalize blob {key}: {e}"),
            })?;
            if !canon.starts_with(&self.blob_dir_canonical) {
                return Err(CoreError::Security {
                    message: format!("Canonical blob path escapes sandbox: {key}"),
                });
            }
        }
        Ok(candidate)
    }

    pub fn save_blob_internal(
        &self,
        key: &str,
        bytes: &[u8],
        declared_mime: Option<&str>,
        updated_at: i64,
    ) -> Result<BlobMeta, CoreError> {
        if bytes.is_empty() {
            return Err(CoreError::Validation {
                message: format!("Blob {key} is empty"),
            });
        }
        if bytes.len() > MAX_SINGLE_BLOB_BYTES {
            return Err(CoreError::Validation {
                message: format!(
                    "Blob {key} exceeds single file limit ({} bytes)",
                    MAX_SINGLE_BLOB_BYTES
                ),
            });
        }
        let validation = validate_raster_image_bytes(bytes);
        if !validation.valid {
            return Err(CoreError::Security {
                message: format!(
                    "Rejected non-raster blob {key}: {}",
                    validation
                        .reason
                        .as_deref()
                        .unwrap_or("invalid_image_magic")
                ),
            });
        }
        let path = self.resolve_safe_blob_path(key)?;
        let mime_type = validation
            .mime_type
            .or_else(|| declared_mime.map(str::to_string))
            .unwrap_or_else(|| "application/octet-stream".to_string());
        let sha256 = sha256_hex(bytes);
        let size_bytes = bytes.len() as u64;

        // Atomic write: temp file inside sandbox -> sync -> rename
        let tmp_name = format!(".tmp_{}_{}", key, uuid::Uuid::new_v4().simple());
        let tmp_path = self.blob_dir_canonical.join(&tmp_name);
        {
            let mut file = File::create(&tmp_path).map_err(|e| CoreError::Io {
                message: format!("Failed to create temp blob file: {e}"),
            })?;
            file.write_all(bytes).map_err(|e| CoreError::Io {
                message: format!("Failed to write temp blob file: {e}"),
            })?;
            let _ = file.sync_all();
        }
        if let Err(e) = fs::rename(&tmp_path, &path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(CoreError::Io {
                message: format!("Failed to finalize blob {key}: {e}"),
            });
        }

        self.with_conn(|conn| {
            conn.execute(
                "INSERT INTO blobs (key, mime_type, size_bytes, sha256, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(key) DO UPDATE SET
                   mime_type = excluded.mime_type,
                   size_bytes = excluded.size_bytes,
                   sha256 = excluded.sha256,
                   updated_at = excluded.updated_at",
                params![key, mime_type, size_bytes as i64, sha256, updated_at],
            )
            .map_err(map_db_err)?;
            Ok(())
        })?;

        Ok(BlobMeta {
            key: key.to_string(),
            mime_type,
            size_bytes,
            sha256,
            updated_at,
        })
    }

    pub fn read_blob_bytes(&self, key: &str) -> Result<Option<Vec<u8>>, CoreError> {
        let path = self.resolve_safe_blob_path(key)?;
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let mut file = match opts.open(&path) {
            Ok(file) => file,
            Err(err) => {
                #[cfg(unix)]
                if err.raw_os_error() == Some(libc::ELOOP) {
                    return Err(CoreError::Security {
                        message: format!("Symlink blob entry rejected: {key}"),
                    });
                }
                if err.kind() == std::io::ErrorKind::NotFound {
                    return Ok(None);
                }
                return Err(CoreError::Io {
                    message: format!("Failed to open blob {key}: {err}"),
                });
            }
        };
        let meta = file.metadata().map_err(|e| CoreError::Io {
            message: format!("Failed to stat blob {key}: {e}"),
        })?;
        if meta.len() as usize > MAX_SINGLE_BLOB_BYTES {
            return Err(CoreError::Security {
                message: format!("Stored blob {key} exceeds safety limit"),
            });
        }
        let mut buf = Vec::with_capacity(meta.len() as usize);
        file.read_to_end(&mut buf).map_err(|e| CoreError::Io {
            message: format!("Failed to read blob {key}: {e}"),
        })?;
        Ok(Some(buf))
    }

    pub fn gc_orphan_blobs_at(
        &self,
        now_ms: i64,
        grace_period_ms: Option<i64>,
        new_blob_grace_ms: Option<i64>,
    ) -> Result<GcReport, CoreError> {
        if self.is_gc_suspended() {
            return Ok(GcReport {
                deleted_count: 0,
                freed_bytes: 0,
                kept_grace_count: 0,
                kept_referenced_count: 0,
            });
        }

        // Independent new-blob grace window: passing grace_period_ms = Some(0) never disables
        // the default 10-minute protection for freshly created blobs unless explicitly overridden.
        let effective_grace_ms = grace_period_ms.unwrap_or(DEFAULT_GC_GRACE_PERIOD_MS).max(0);
        let effective_new_blob_grace_ms = new_blob_grace_ms
            .unwrap_or(DEFAULT_NEW_BLOB_GRACE_MS)
            .max(0);

        let (referenced, blob_rows, last_sync_at) = self.with_conn(|conn| {
            let questions = query_questions(conn, false)?;
            let mut refs = HashSet::new();
            for q in &questions {
                collect_question_blob_refs(q, &mut refs);
            }
            let last_sync: Option<i64> = conn
                .query_row(
                    "SELECT value FROM meta WHERE key = ?1",
                    params![META_KEY_LAST_SYNC_AT],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(map_db_err)?
                .and_then(|s| s.parse::<i64>().ok());

            let mut stmt = conn
                .prepare("SELECT key, size_bytes, updated_at FROM blobs")
                .map_err(map_db_err)?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?.max(0) as u64,
                        row.get::<_, i64>(2)?,
                    ))
                })
                .map_err(map_db_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok((refs, rows, last_sync))
        })?;

        let mut deleted_count = 0u32;
        let mut freed_bytes = 0u64;
        let mut kept_grace_count = 0u32;
        let mut kept_referenced_count = 0u32;
        let mut keys_to_delete = Vec::new();

        for (key, size_bytes, updated_at) in blob_rows {
            if referenced.contains(&key) {
                kept_referenced_count += 1;
                continue;
            }
            let age_ms = now_ms.saturating_sub(updated_at);
            let in_general_grace = age_ms < effective_grace_ms;
            let in_new_blob_grace = age_ms < effective_new_blob_grace_ms;
            let created_after_last_sync = match last_sync_at {
                Some(ts) => updated_at > ts,
                None => false,
            };
            if in_general_grace
                || in_new_blob_grace
                || (created_after_last_sync && effective_new_blob_grace_ms > 0)
            {
                kept_grace_count += 1;
                continue;
            }
            keys_to_delete.push((key, size_bytes));
        }

        if !keys_to_delete.is_empty() {
            self.with_conn(|conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(map_db_err)?;
                // Re-check references inside transaction to prevent races with concurrent writes
                let active_questions = query_questions(&tx, false)?;
                let mut current_refs = HashSet::new();
                for q in &active_questions {
                    collect_question_blob_refs(q, &mut current_refs);
                }

                for (key, size_bytes) in &keys_to_delete {
                    if current_refs.contains(key) {
                        kept_referenced_count += 1;
                        continue;
                    }
                    tx.execute("DELETE FROM blobs WHERE key = ?1", params![key])
                        .map_err(map_db_err)?;
                    if let Ok(path) = self.resolve_safe_blob_path(key)
                        && path.exists()
                    {
                        let _ = fs::remove_file(path);
                    }
                    deleted_count += 1;
                    freed_bytes = freed_bytes.saturating_add(*size_bytes);
                }
                tx.commit().map_err(map_db_err)?;
                Ok(())
            })?;
        }

        Ok(GcReport {
            deleted_count,
            freed_bytes,
            kept_grace_count,
            kept_referenced_count,
        })
    }

    /// Applies merged question & folder updates atomically inside a single `IMMEDIATE` transaction,
    /// optionally recording `last_sync_at` in the same transaction.
    /// Equal-timestamp tombstones NEVER bump `updated_at` (zero ping-pong convergence).
    pub fn apply_sync_updates_atomic(
        &self,
        question_candidates: &[MistakeQuestion],
        folder_candidates: &[FolderItem],
        last_sync_at: Option<i64>,
    ) -> Result<(u32, u32), CoreError> {
        self.apply_sync_updates_atomic_with_blobs(
            question_candidates,
            folder_candidates,
            &[],
            last_sync_at,
            0,
        )
    }

    /// Commits pre-validated staged blobs into `blob_dir` and applies blob metadata, question,
    /// and folder updates atomically inside a single `IMMEDIATE` transaction. If renaming or the
    /// transaction fails, any newly created blob files moved into `blob_dir` are removed.
    pub(crate) fn apply_sync_updates_atomic_with_blobs(
        &self,
        question_candidates: &[MistakeQuestion],
        folder_candidates: &[FolderItem],
        staged_blobs: &[StagedBlob],
        last_sync_at: Option<i64>,
        blob_updated_at: i64,
    ) -> Result<(u32, u32), CoreError> {
        let mut resolved_targets: Vec<(&StagedBlob, PathBuf)> =
            Vec::with_capacity(staged_blobs.len());
        for item in staged_blobs {
            let target = self.resolve_safe_blob_path(&item.key)?;
            resolved_targets.push((item, target));
        }

        let mut moved_new_paths: Vec<PathBuf> = Vec::with_capacity(staged_blobs.len());
        for (item, target) in &resolved_targets {
            let existed_before = fs::symlink_metadata(target).is_ok();
            if let Err(e) = fs::rename(&item.staged_path, target) {
                for p in moved_new_paths.drain(..) {
                    let _ = fs::remove_file(p);
                }
                return Err(CoreError::Io {
                    message: format!("Failed to commit staged blob {}: {e}", item.key),
                });
            }
            if !existed_before {
                moved_new_paths.push(target.clone());
            }
        }

        let db_res = self.with_conn(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(map_db_err)?;

            for item in staged_blobs {
                tx.execute(
                    "INSERT INTO blobs (key, mime_type, size_bytes, sha256, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(key) DO UPDATE SET
                       mime_type = excluded.mime_type,
                       size_bytes = excluded.size_bytes,
                       sha256 = excluded.sha256,
                       updated_at = excluded.updated_at",
                    params![
                        item.key,
                        item.mime_type,
                        item.size_bytes as i64,
                        item.sha256,
                        blob_updated_at
                    ],
                )
                .map_err(map_db_err)?;
            }

            let mut applied_q = 0u32;
            let mut applied_f = 0u32;

            for q in question_candidates {
                let existing = query_question_by_id(&tx, &q.id)?;
                let should_apply = match existing {
                    None => true,
                    Some(local) => {
                        if q.updated_at > local.updated_at {
                            true
                        } else if q.updated_at == local.updated_at {
                            // Equal timestamp: tombstone wins cleanly without bumping updated_at
                            if !local.deleted && q.deleted {
                                true
                            } else if local.deleted {
                                false
                            } else {
                                crate::sync::canonical_question_fingerprint_str(q)
                                    > crate::sync::canonical_question_fingerprint_str(&local)
                            }
                        } else {
                            false
                        }
                    }
                };
                if should_apply {
                    upsert_question_tx(&tx, q)?;
                    applied_q += 1;
                }
            }

            for f in folder_candidates {
                let existing = query_folder_by_id(&tx, &f.id)?;
                let should_apply = match existing {
                    None => true,
                    Some(local) => {
                        if f.updated_at > local.updated_at {
                            true
                        } else if f.updated_at == local.updated_at {
                            if !local.deleted && f.deleted {
                                true
                            } else if local.deleted {
                                false
                            } else {
                                crate::sync::canonical_folder_fingerprint_str(f)
                                    > crate::sync::canonical_folder_fingerprint_str(&local)
                            }
                        } else {
                            false
                        }
                    }
                };
                if should_apply {
                    upsert_folder_tx(&tx, f)?;
                    applied_f += 1;
                }
            }

            if let Some(ts) = last_sync_at {
                set_meta_tx(&tx, META_KEY_LAST_SYNC_AT, &ts.to_string(), ts)?;
            }

            tx.commit().map_err(map_db_err)?;
            Ok((applied_q, applied_f))
        });

        if db_res.is_err() {
            for p in moved_new_paths {
                let _ = fs::remove_file(p);
            }
        }
        db_res
    }
}

#[uniffi::export]
impl MistakeCoreStore {
    #[uniffi::constructor]
    pub fn open(db_path: String, blob_dir: String) -> Result<Arc<Self>, CoreError> {
        let db_path_buf = PathBuf::from(&db_path);
        if let Some(parent) = db_path_buf.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent).map_err(|e| CoreError::Io {
                message: format!("Failed to create DB parent dir: {e}"),
            })?;
        }
        let blob_dir_buf = PathBuf::from(&blob_dir);
        fs::create_dir_all(&blob_dir_buf).map_err(|e| CoreError::Io {
            message: format!("Failed to create blob dir: {e}"),
        })?;
        let blob_dir_canonical = fs::canonicalize(&blob_dir_buf).map_err(|e| CoreError::Io {
            message: format!("Failed to canonicalize blob dir: {e}"),
        })?;

        let conn = Connection::open(&db_path_buf).map_err(map_db_err)?;
        init_schema(&conn)?;

        Ok(Arc::new(Self {
            conn: Mutex::new(conn),
            blob_dir: blob_dir_buf,
            blob_dir_canonical,
            gc_suspend_depth: AtomicUsize::new(0),
            sync_lock: Mutex::new(()),
        }))
    }

    pub fn upsert_question(&self, question: MistakeQuestion) -> Result<(), CoreError> {
        if question.id.trim().is_empty() {
            return Err(CoreError::Validation {
                message: "Question id must not be empty".to_string(),
            });
        }
        self.with_conn(|conn| upsert_question_tx(conn, &question))
    }

    pub fn get_question(&self, id: String) -> Result<Option<MistakeQuestion>, CoreError> {
        self.with_conn(|conn| query_question_by_id(conn, &id))
    }

    pub fn list_questions(&self, include_deleted: bool) -> Result<Vec<MistakeQuestion>, CoreError> {
        self.with_conn(|conn| query_questions(conn, include_deleted))
    }

    pub fn soft_delete_question(&self, id: String, updated_at: i64) -> Result<bool, CoreError> {
        self.with_conn(|conn| {
            let changed = conn
                .execute(
                    "UPDATE questions SET deleted = 1, updated_at = ?1 WHERE id = ?2",
                    params![updated_at, id],
                )
                .map_err(map_db_err)?;
            Ok(changed > 0)
        })
    }

    pub fn upsert_folder(&self, folder: FolderItem) -> Result<(), CoreError> {
        if folder.id.trim().is_empty() || folder.name.trim().is_empty() {
            return Err(CoreError::Validation {
                message: "Folder id and name must not be empty".to_string(),
            });
        }
        self.with_conn(|conn| upsert_folder_tx(conn, &folder))
    }

    pub fn list_folders(&self, include_deleted: bool) -> Result<Vec<FolderItem>, CoreError> {
        self.with_conn(|conn| query_folders(conn, include_deleted))
    }

    pub fn soft_delete_folder(&self, id: String, updated_at: i64) -> Result<bool, CoreError> {
        self.with_conn(|conn| {
            let changed = conn
                .execute(
                    "UPDATE folders SET deleted = 1, updated_at = ?1 WHERE id = ?2",
                    params![updated_at, id],
                )
                .map_err(map_db_err)?;
            Ok(changed > 0)
        })
    }

    pub fn get_meta(&self, key: String) -> Result<Option<String>, CoreError> {
        self.with_conn(|conn| {
            conn.query_row(
                "SELECT value FROM meta WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_db_err)
        })
    }

    pub fn set_meta(&self, key: String, value: String) -> Result<(), CoreError> {
        let now = now_epoch_ms();
        self.with_conn(|conn| set_meta_tx(conn, &key, &value, now))
    }

    pub fn get_sync_settings(&self) -> Result<SyncSettings, CoreError> {
        let raw = self.get_meta(META_KEY_SYNC_SETTINGS.to_string())?;
        let mut settings = match raw {
            Some(json) => serde_json::from_str::<SyncSettings>(&json).unwrap_or_default(),
            None => SyncSettings::default(),
        };
        if let Some(wd) = settings.webdav.as_mut() {
            wd.password.clear();
        }
        if let Some(sb) = settings.supabase.as_mut() {
            sb.anon_key.clear();
        }
        if let Some(ts_str) = self.get_meta(META_KEY_LAST_SYNC_AT.to_string())?
            && let Ok(ts) = ts_str.parse::<i64>()
        {
            settings.last_sync_at = Some(ts);
        }
        Ok(settings)
    }

    pub fn save_sync_settings(&self, mut settings: SyncSettings) -> Result<(), CoreError> {
        if let Some(wd) = settings.webdav.as_mut() {
            wd.password.clear();
        }
        if let Some(sb) = settings.supabase.as_mut() {
            sb.anon_key.clear();
        }
        let json = serde_json::to_string(&settings).map_err(|e| CoreError::Validation {
            message: format!("Failed to serialize sync settings: {e}"),
        })?;
        self.set_meta(META_KEY_SYNC_SETTINGS.to_string(), json)?;
        if let Some(ts) = settings.last_sync_at {
            self.set_meta(META_KEY_LAST_SYNC_AT.to_string(), ts.to_string())?;
        }
        Ok(())
    }

    pub fn save_blob(
        &self,
        key: String,
        bytes: Vec<u8>,
        declared_mime: Option<String>,
    ) -> Result<BlobMeta, CoreError> {
        self.save_blob_internal(&key, &bytes, declared_mime.as_deref(), now_epoch_ms())
    }

    pub fn read_blob(&self, key: String) -> Result<Option<Vec<u8>>, CoreError> {
        self.read_blob_bytes(&key)
    }

    pub fn get_blob_meta(&self, key: String) -> Result<Option<BlobMeta>, CoreError> {
        self.with_conn(|conn| {
            conn.query_row(
                "SELECT key, mime_type, size_bytes, sha256, updated_at FROM blobs WHERE key = ?1",
                params![key],
                |row| {
                    Ok(BlobMeta {
                        key: row.get(0)?,
                        mime_type: row.get(1)?,
                        size_bytes: row.get::<_, i64>(2)?.max(0) as u64,
                        sha256: row.get(3)?,
                        updated_at: row.get(4)?,
                    })
                },
            )
            .optional()
            .map_err(map_db_err)
        })
    }

    pub fn list_blob_keys(&self) -> Result<Vec<String>, CoreError> {
        self.with_conn(|conn| {
            let mut stmt = conn
                .prepare("SELECT key FROM blobs ORDER BY key ASC")
                .map_err(map_db_err)?;
            let keys = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(map_db_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(map_db_err)?;
            Ok(keys)
        })
    }

    pub fn delete_blob(&self, key: String) -> Result<bool, CoreError> {
        let path = self.resolve_safe_blob_path(&key)?;
        let removed_db = self.with_conn(|conn| {
            let changed = conn
                .execute("DELETE FROM blobs WHERE key = ?1", params![key])
                .map_err(map_db_err)?;
            Ok(changed > 0)
        })?;
        let removed_fs = if path.exists() {
            fs::remove_file(path).is_ok()
        } else {
            false
        };
        Ok(removed_db || removed_fs)
    }

    pub fn gc_orphan_blobs(
        &self,
        grace_period_ms: Option<i64>,
        new_blob_grace_ms: Option<i64>,
    ) -> Result<GcReport, CoreError> {
        self.gc_orphan_blobs_at(now_epoch_ms(), grace_period_ms, new_blob_grace_ms)
    }

    pub fn export_backup_zip(&self, output_path: String) -> Result<ExportBackupReport, CoreError> {
        crate::backup::export_backup_zip(self, Path::new(&output_path))
    }

    pub fn import_backup_zip(
        &self,
        input_path: String,
        allow_partial_missing_blobs: bool,
    ) -> Result<ImportBackupReport, CoreError> {
        crate::backup::import_backup_zip(self, Path::new(&input_path), allow_partial_missing_blobs)
    }

    pub fn test_sync_connection(
        &self,
        settings: SyncSettings,
    ) -> Result<ConnectionTestResult, CoreError> {
        crate::sync::test_sync_connection_blocking(&settings)
    }

    pub fn run_cloud_sync(&self, settings: SyncSettings) -> Result<SyncReport, CoreError> {
        crate::sync::run_cloud_sync_blocking(self, &settings)
    }
}

pub fn collect_question_blob_refs(q: &MistakeQuestion, out: &mut HashSet<String>) {
    if q.deleted {
        return;
    }
    let src = q.source_blob_key.trim();
    if !src.is_empty() && is_valid_blob_key_str(src) {
        out.insert(src.to_string());
    }
    if let Some(crop) = &q.cropped_question_blob_key {
        let c = crop.trim();
        if !c.is_empty() && is_valid_blob_key_str(c) {
            out.insert(c.to_string());
        }
    }
    for fig in &q.figures {
        let fk = fig.blob_key.trim();
        if !fk.is_empty() && is_valid_blob_key_str(fk) {
            out.insert(fk.to_string());
        }
    }
}

pub fn init_schema(conn: &Connection) -> Result<(), CoreError> {
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA busy_timeout = 5000;
         PRAGMA foreign_keys = ON;

         CREATE TABLE IF NOT EXISTS questions (
           id TEXT PRIMARY KEY,
           source_blob_key TEXT NOT NULL,
           render_mode TEXT NOT NULL,
           bbox_ymin INTEGER NOT NULL,
           bbox_xmin INTEGER NOT NULL,
           bbox_ymax INTEGER NOT NULL,
           bbox_xmax INTEGER NOT NULL,
           cropped_question_blob_key TEXT,
           crop_clean_mode TEXT,
           markdown_content TEXT NOT NULL,
           figures_json TEXT NOT NULL,
           subject TEXT NOT NULL,
           folder_id TEXT,
           tags_json TEXT NOT NULL,
           answer_space_mm REAL NOT NULL,
           user_note TEXT,
           ai_analysis TEXT,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL,
           deleted INTEGER NOT NULL DEFAULT 0
         );
         CREATE INDEX IF NOT EXISTS idx_questions_updated_at ON questions(updated_at DESC);
         CREATE INDEX IF NOT EXISTS idx_questions_folder_id ON questions(folder_id);
         CREATE INDEX IF NOT EXISTS idx_questions_subject ON questions(subject);
         CREATE INDEX IF NOT EXISTS idx_questions_deleted ON questions(deleted);

         CREATE TABLE IF NOT EXISTS folders (
           id TEXT PRIMARY KEY,
           name TEXT NOT NULL,
           color TEXT,
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL,
           deleted INTEGER NOT NULL DEFAULT 0
         );
         CREATE INDEX IF NOT EXISTS idx_folders_updated_at ON folders(updated_at DESC);

         CREATE TABLE IF NOT EXISTS blobs (
           key TEXT PRIMARY KEY,
           mime_type TEXT NOT NULL,
           size_bytes INTEGER NOT NULL,
           sha256 TEXT NOT NULL,
           updated_at INTEGER NOT NULL
         );

         CREATE TABLE IF NOT EXISTS meta (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL,
           updated_at INTEGER NOT NULL
         );",
    )
    .map_err(map_db_err)
}

pub fn upsert_question_tx(conn: &Connection, q: &MistakeQuestion) -> Result<(), CoreError> {
    let figures_json = serde_json::to_string(&q.figures).map_err(|e| CoreError::Validation {
        message: format!("Failed to encode figures: {e}"),
    })?;
    let tags_json = serde_json::to_string(&q.tags).map_err(|e| CoreError::Validation {
        message: format!("Failed to encode tags: {e}"),
    })?;
    let crop_clean = q.crop_clean_mode.map(CleanMode::as_str);

    conn.execute(
        "INSERT INTO questions (
           id, source_blob_key, render_mode, bbox_ymin, bbox_xmin, bbox_ymax, bbox_xmax,
           cropped_question_blob_key, crop_clean_mode, markdown_content, figures_json,
           subject, folder_id, tags_json, answer_space_mm, user_note, ai_analysis,
           created_at, updated_at, deleted
         ) VALUES (
           ?1, ?2, ?3, ?4, ?5, ?6, ?7,
           ?8, ?9, ?10, ?11,
           ?12, ?13, ?14, ?15, ?16, ?17,
           ?18, ?19, ?20
         )
         ON CONFLICT(id) DO UPDATE SET
           source_blob_key = excluded.source_blob_key,
           render_mode = excluded.render_mode,
           bbox_ymin = excluded.bbox_ymin,
           bbox_xmin = excluded.bbox_xmin,
           bbox_ymax = excluded.bbox_ymax,
           bbox_xmax = excluded.bbox_xmax,
           cropped_question_blob_key = excluded.cropped_question_blob_key,
           crop_clean_mode = excluded.crop_clean_mode,
           markdown_content = excluded.markdown_content,
           figures_json = excluded.figures_json,
           subject = excluded.subject,
           folder_id = excluded.folder_id,
           tags_json = excluded.tags_json,
           answer_space_mm = excluded.answer_space_mm,
           user_note = excluded.user_note,
           ai_analysis = excluded.ai_analysis,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           deleted = excluded.deleted",
        params![
            q.id,
            q.source_blob_key,
            q.render_mode.as_str(),
            q.question_bbox.ymin,
            q.question_bbox.xmin,
            q.question_bbox.ymax,
            q.question_bbox.xmax,
            q.cropped_question_blob_key,
            crop_clean,
            q.markdown_content,
            figures_json,
            q.subject,
            q.folder_id,
            tags_json,
            q.answer_space_mm,
            q.user_note,
            q.ai_analysis,
            q.created_at,
            q.updated_at,
            if q.deleted { 1i32 } else { 0i32 }
        ],
    )
    .map_err(map_db_err)?;
    Ok(())
}

pub fn upsert_folder_tx(conn: &Connection, f: &FolderItem) -> Result<(), CoreError> {
    conn.execute(
        "INSERT INTO folders (id, name, color, created_at, updated_at, deleted)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           color = excluded.color,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           deleted = excluded.deleted",
        params![
            f.id,
            f.name,
            f.color,
            f.created_at,
            f.updated_at,
            if f.deleted { 1i32 } else { 0i32 }
        ],
    )
    .map_err(map_db_err)?;
    Ok(())
}

pub fn set_meta_tx(
    conn: &Connection,
    key: &str,
    value: &str,
    updated_at: i64,
) -> Result<(), CoreError> {
    conn.execute(
        "INSERT INTO meta (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at",
        params![key, value, updated_at],
    )
    .map_err(map_db_err)?;
    Ok(())
}

fn row_to_question(row: &rusqlite::Row<'_>) -> rusqlite::Result<MistakeQuestion> {
    let render_raw: String = row.get(2)?;
    let crop_clean_raw: Option<String> = row.get(8)?;
    let figures_json: String = row.get(10)?;
    let tags_json: String = row.get(13)?;

    let figures: Vec<FigureItem> = serde_json::from_str(&figures_json).unwrap_or_default();
    let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();

    Ok(MistakeQuestion {
        id: row.get(0)?,
        source_blob_key: row.get(1)?,
        render_mode: RenderMode::parse_str(&render_raw).unwrap_or(RenderMode::Hybrid),
        question_bbox: BBox {
            ymin: row.get(3)?,
            xmin: row.get(4)?,
            ymax: row.get(5)?,
            xmax: row.get(6)?,
        },
        cropped_question_blob_key: row.get(7)?,
        crop_clean_mode: crop_clean_raw.as_deref().and_then(CleanMode::parse_str),
        markdown_content: row.get(9)?,
        figures,
        subject: row.get(11)?,
        folder_id: row.get(12)?,
        tags,
        answer_space_mm: row.get(14)?,
        user_note: row.get(15)?,
        ai_analysis: row.get(16)?,
        created_at: row.get(17)?,
        updated_at: row.get(18)?,
        deleted: row.get::<_, i32>(19)? != 0,
    })
}

pub fn query_question_by_id(
    conn: &Connection,
    id: &str,
) -> Result<Option<MistakeQuestion>, CoreError> {
    conn.query_row(
        "SELECT id, source_blob_key, render_mode, bbox_ymin, bbox_xmin, bbox_ymax, bbox_xmax,
                cropped_question_blob_key, crop_clean_mode, markdown_content, figures_json,
                subject, folder_id, tags_json, answer_space_mm, user_note, ai_analysis,
                created_at, updated_at, deleted
         FROM questions WHERE id = ?1",
        params![id],
        row_to_question,
    )
    .optional()
    .map_err(map_db_err)
}

pub fn query_questions(
    conn: &Connection,
    include_deleted: bool,
) -> Result<Vec<MistakeQuestion>, CoreError> {
    let sql = if include_deleted {
        "SELECT id, source_blob_key, render_mode, bbox_ymin, bbox_xmin, bbox_ymax, bbox_xmax,
                cropped_question_blob_key, crop_clean_mode, markdown_content, figures_json,
                subject, folder_id, tags_json, answer_space_mm, user_note, ai_analysis,
                created_at, updated_at, deleted
         FROM questions ORDER BY updated_at DESC, id ASC"
    } else {
        "SELECT id, source_blob_key, render_mode, bbox_ymin, bbox_xmin, bbox_ymax, bbox_xmax,
                cropped_question_blob_key, crop_clean_mode, markdown_content, figures_json,
                subject, folder_id, tags_json, answer_space_mm, user_note, ai_analysis,
                created_at, updated_at, deleted
         FROM questions WHERE deleted = 0 ORDER BY updated_at DESC, id ASC"
    };
    let mut stmt = conn.prepare(sql).map_err(map_db_err)?;
    let rows = stmt
        .query_map([], row_to_question)
        .map_err(map_db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_db_err)?;
    Ok(rows)
}

pub fn query_folder_by_id(conn: &Connection, id: &str) -> Result<Option<FolderItem>, CoreError> {
    conn.query_row(
        "SELECT id, name, color, created_at, updated_at, deleted FROM folders WHERE id = ?1",
        params![id],
        |row| {
            Ok(FolderItem {
                id: row.get(0)?,
                name: row.get(1)?,
                color: row.get(2)?,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
                deleted: row.get::<_, i32>(5)? != 0,
            })
        },
    )
    .optional()
    .map_err(map_db_err)
}

pub fn query_folders(
    conn: &Connection,
    include_deleted: bool,
) -> Result<Vec<FolderItem>, CoreError> {
    let sql = if include_deleted {
        "SELECT id, name, color, created_at, updated_at, deleted FROM folders ORDER BY updated_at DESC, id ASC"
    } else {
        "SELECT id, name, color, created_at, updated_at, deleted FROM folders WHERE deleted = 0 ORDER BY updated_at DESC, id ASC"
    };
    let mut stmt = conn.prepare(sql).map_err(map_db_err)?;
    let rows = stmt
        .query_map([], |row| {
            Ok(FolderItem {
                id: row.get(0)?,
                name: row.get(1)?,
                color: row.get(2)?,
                created_at: row.get(3)?,
                updated_at: row.get(4)?,
                deleted: row.get::<_, i32>(5)? != 0,
            })
        })
        .map_err(map_db_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_db_err)?;
    Ok(rows)
}

pub fn map_db_err(err: rusqlite::Error) -> CoreError {
    CoreError::Database {
        message: err.to_string(),
    }
}

package com.local.mistakebook.nativeapp.core

import android.content.Context
import com.local.mistakebook.core.BlobMeta
import com.local.mistakebook.core.BlobValidationResult
import com.local.mistakebook.core.ConnectionTestResult
import com.local.mistakebook.core.ExportBackupReport
import com.local.mistakebook.core.FolderItem
import com.local.mistakebook.core.GcReport
import com.local.mistakebook.core.Gemma4Model
import com.local.mistakebook.core.Gemma4ModelSpec
import com.local.mistakebook.core.ImportBackupReport
import com.local.mistakebook.core.MistakeCoreStore
import com.local.mistakebook.core.MistakeQuestion
import com.local.mistakebook.core.SyncReport
import com.local.mistakebook.core.SyncSettings
import com.local.mistakebook.core.VlmBatchImageRequest
import com.local.mistakebook.core.VlmBatchItemResult
import com.local.mistakebook.core.VlmRequestConfig
import com.local.mistakebook.core.coreVersion
import com.local.mistakebook.core.defaultGeminiModel
import com.local.mistakebook.core.getGemma4ModelSpec
import com.local.mistakebook.core.isAllowedSyncUrl
import com.local.mistakebook.core.listGemma4Models
import com.local.mistakebook.core.runVlmBatch
import com.local.mistakebook.core.validateImageBlobBytes
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Kotlin coroutine repository wrapping the UniFFI-generated `com.local.mistakebook.core` library.
 */
class MistakeCoreRepository(context: Context) {

    private val appContext = context.applicationContext
    private val dbFile = File(appContext.filesDir, "mistake-book.sqlite3")
    private val blobDir = File(appContext.filesDir, "blobs")
    private val backupDir = File(appContext.filesDir, "backups")

    @Volatile
    private var storeInstance: MistakeCoreStore? = null

    private fun store(): MistakeCoreStore {
        storeInstance?.let { return it }
        synchronized(this) {
            storeInstance?.let { return it }
            dbFile.parentFile?.mkdirs()
            blobDir.mkdirs()
            backupDir.mkdirs()
            return MistakeCoreStore.open(dbFile.absolutePath, blobDir.absolutePath).also {
                storeInstance = it
            }
        }
    }

    fun getCoreVersion(): String = runCatching { coreVersion() }.getOrDefault("0.4.2-beta.2")

    fun getDefaultGeminiModel(): String = runCatching { defaultGeminiModel() }.getOrDefault("gemini-helium")

    fun getGemma4Catalog(): List<Gemma4ModelSpec> = runCatching { listGemma4Models() }.getOrDefault(emptyList())

    fun getGemma4Spec(model: Gemma4Model): Gemma4ModelSpec? = runCatching { getGemma4ModelSpec(model) }.getOrNull()

    fun checkSyncUrlAllowed(url: String): Boolean = isAllowedSyncUrl(url)

    fun validateRasterImage(bytes: ByteArray): BlobValidationResult = validateImageBlobBytes(bytes)

    suspend fun listQuestions(includeDeleted: Boolean = false): List<MistakeQuestion> =
        withContext(Dispatchers.IO) { store().listQuestions(includeDeleted) }

    suspend fun getQuestion(id: String): MistakeQuestion? =
        withContext(Dispatchers.IO) { store().getQuestion(id) }

    suspend fun upsertQuestion(question: MistakeQuestion) =
        withContext(Dispatchers.IO) { store().upsertQuestion(question) }

    suspend fun deleteQuestion(id: String, updatedAt: Long = System.currentTimeMillis()): Boolean =
        withContext(Dispatchers.IO) { store().softDeleteQuestion(id, updatedAt) }

    suspend fun listFolders(includeDeleted: Boolean = false): List<FolderItem> =
        withContext(Dispatchers.IO) { store().listFolders(includeDeleted) }

    suspend fun upsertFolder(folder: FolderItem) =
        withContext(Dispatchers.IO) { store().upsertFolder(folder) }

    suspend fun deleteFolder(id: String, updatedAt: Long = System.currentTimeMillis()): Boolean =
        withContext(Dispatchers.IO) { store().softDeleteFolder(id, updatedAt) }

    suspend fun saveBlob(key: String, bytes: ByteArray, declaredMime: String? = null): BlobMeta =
        withContext(Dispatchers.IO) { store().saveBlob(key, bytes, declaredMime) }

    suspend fun readBlob(key: String): ByteArray? =
        withContext(Dispatchers.IO) { store().readBlob(key) }

    suspend fun gcOrphanBlobs(gracePeriodMs: Long? = null, newBlobGraceMs: Long? = null): GcReport =
        withContext(Dispatchers.IO) { store().gcOrphanBlobs(gracePeriodMs, newBlobGraceMs) }

    suspend fun getSyncSettings(): SyncSettings =
        withContext(Dispatchers.IO) { store().getSyncSettings() }

    suspend fun saveSyncSettings(settings: SyncSettings) =
        withContext(Dispatchers.IO) { store().saveSyncSettings(settings) }

    suspend fun testSyncConnection(settings: SyncSettings): ConnectionTestResult =
        withContext(Dispatchers.IO) { store().testSyncConnection(settings) }

    suspend fun runCloudSync(settings: SyncSettings): SyncReport =
        withContext(Dispatchers.IO) { store().runCloudSync(settings) }

    suspend fun exportBackup(fileName: String = "mistake-book-backup.zip"): ExportBackupReport =
        withContext(Dispatchers.IO) {
            val trimmed = fileName.trim()
            require(
                trimmed.matches(Regex("^[A-Za-z0-9._-]{1,128}\\.zip$")) &&
                    !trimmed.contains("..") &&
                    !trimmed.contains('/') &&
                    !trimmed.contains('\\'),
            ) { "Invalid backup file name" }
            backupDir.mkdirs()
            val canonicalDir = backupDir.canonicalFile
            val canonicalOut = File(canonicalDir, trimmed).canonicalFile
            require(canonicalOut.parentFile == canonicalDir) {
                "Backup file path escapes backup directory"
            }
            store().exportBackupZip(canonicalOut.absolutePath)
        }

    suspend fun importBackup(inputPath: String, allowPartialMissingBlobs: Boolean = true): ImportBackupReport =
        withContext(Dispatchers.IO) {
            store().importBackupZip(inputPath, allowPartialMissingBlobs)
        }

    suspend fun getMeta(key: String): String? =
        withContext(Dispatchers.IO) { store().getMeta(key) }

    suspend fun setMeta(key: String, value: String) =
        withContext(Dispatchers.IO) { store().setMeta(key, value) }

    suspend fun recognizeWithVlm(
        config: VlmRequestConfig,
        requests: List<VlmBatchImageRequest>,
    ): List<VlmBatchItemResult> = withContext(Dispatchers.IO) {
        runVlmBatch(config, requests)
    }
}

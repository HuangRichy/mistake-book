package com.local.mistakebook.nativeapp.state

import android.app.Application
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.local.mistakebook.core.BBox
import com.local.mistakebook.core.CleanMode
import com.local.mistakebook.core.FolderItem
import com.local.mistakebook.core.Gemma4Model
import com.local.mistakebook.core.Gemma4ModelSpec
import com.local.mistakebook.core.MistakeQuestion
import com.local.mistakebook.core.RenderMode
import com.local.mistakebook.core.SupabaseSyncSettings
import com.local.mistakebook.core.SyncProviderKind
import com.local.mistakebook.core.SyncSettings
import com.local.mistakebook.core.WebDavSyncSettings
import com.local.mistakebook.nativeapp.BuildConfig
import com.local.mistakebook.nativeapp.R
import com.local.mistakebook.nativeapp.core.MistakeCoreRepository
import com.local.mistakebook.nativeapp.notify.CaptureNotificationHelper
import com.local.mistakebook.nativeapp.ocr.MlKitChineseOcr
import com.local.mistakebook.nativeapp.ocr.OcrPageResult
import com.local.mistakebook.nativeapp.onnx.OnnxDownloadSource
import com.local.mistakebook.nativeapp.onnx.OnnxLayoutBlock
import com.local.mistakebook.nativeapp.onnx.OnnxLayoutEngine
import com.local.mistakebook.nativeapp.onnx.OnnxLayoutTier
import com.local.mistakebook.nativeapp.security.AndroidKeyStoreVault
import com.local.mistakebook.nativeapp.update.AndroidAppUpdater
import com.local.mistakebook.nativeapp.update.NativeUpdateRelease
import com.local.mistakebook.nativeapp.update.UpdateCancelledException
import com.local.mistakebook.nativeapp.update.UpdateChannel
import com.local.mistakebook.nativeapp.update.UpdateCheckResult
import com.local.mistakebook.nativeapp.update.UpdateIntegrityException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

data class EditableBox(
    val id: String = UUID.randomUUID().toString(),
    val kind: BoxKind,
    val ymin: Float,
    val xmin: Float,
    val ymax: Float,
    val xmax: Float,
    val label: String = "",
)

enum class BoxKind { QUESTION, FIGURE }

data class VectorStroke(
    val points: List<Pair<Float, Float>>,
    val radiusFraction: Float = 0.025f,
)

data class CaptureQueueItem(
    val id: String = UUID.randomUUID().toString(),
    val uri: Uri,
    val displayName: String,
    val status: CaptureItemStatus = CaptureItemStatus.QUEUED,
    val ocrResult: OcrPageResult? = null,
    val layoutBlocks: List<OnnxLayoutBlock> = emptyList(),
    val boxes: List<EditableBox> = emptyList(),
    val eraserStrokes: List<VectorStroke> = emptyList(),
    val errorMessage: String? = null,
)

enum class CaptureItemStatus { QUEUED, PROCESSING, READY, ERROR }

data class MainUiState(
    val captureQueue: List<CaptureQueueItem> = emptyList(),
    val isRecognizing: Boolean = false,
    val recognizeCurrent: Int = 0,
    val recognizeTotal: Int = 0,
    val questions: List<MistakeQuestion> = emptyList(),
    val folders: List<FolderItem> = emptyList(),
    val libraryQuery: String = "",
    val selectedFolderId: String? = null,
    val selectedQuestionIds: Set<String> = emptySet(),
    val isMultiSelect: Boolean = false,
    val selectedOnnxTier: OnnxLayoutTier = OnnxLayoutTier.SMALL,
    val onnxSource: OnnxDownloadSource = OnnxDownloadSource.HUGGING_FACE,
    val downloadedOnnxTiers: Set<OnnxLayoutTier> = emptySet(),
    val onnxDownloadProgress: Map<OnnxLayoutTier, Float> = emptyMap(),
    val liquidGlassEnabled: Boolean = true,
    val selectedGemmaModel: Gemma4Model = Gemma4Model.E4B,
    val gemmaCatalog: List<Gemma4ModelSpec> = emptyList(),
    val defaultGeminiModel: String = "gemini-helium",
    val geminiKeySaved: Boolean = false,
    val openaiKeySaved: Boolean = false,
    val vaultAvailable: Boolean = false,
    val syncSettings: SyncSettings = SyncSettings(
        activeProvider = SyncProviderKind.NONE,
        webdav = null,
        supabase = null,
        lastSyncAt = null,
    ),
    val updateChannel: UpdateChannel = UpdateChannel.SNAPSHOT,
    val updateMirrorUrl: String = "",
    val isCheckingUpdate: Boolean = false,
    val availableUpdate: NativeUpdateRelease? = null,
    val isDownloadingUpdate: Boolean = false,
    val updateDownloadPercent: Int = 0,
    val updateDownloadedBytes: Long = 0L,
    val updateTotalBytes: Long = 0L,
    val readyUpdateApkPath: String? = null,
    val updateStatusMessage: String? = null,
    val updateErrorMessage: String? = null,
    val updateNeedsPermission: Boolean = false,
    val updateUpToDate: Boolean = false,
    val coreVersion: String = BuildConfig.VERSION_NAME,
    val lastMessage: String? = null,
)

class AppViewModel(application: Application) : AndroidViewModel(application) {

    private val repo = MistakeCoreRepository(application)
    private val vault = AndroidKeyStoreVault(application)
    private val ocr = MlKitChineseOcr(application)
    private val onnx = OnnxLayoutEngine(application)
    private val notifier = CaptureNotificationHelper(application)

    private var hasRunInitialUpdateCheck = false
    private var updateDownloadJob: Job? = null
    private val updateCancelFlag = AtomicBoolean(false)
    private var pendingInstallApk: File? = null

    private val _uiState = MutableStateFlow(MainUiState())
    val uiState: StateFlow<MainUiState> = _uiState.asStateFlow()

    init {
        refreshAll()
    }

    fun refreshAll() {
        viewModelScope.launch {
            val downloaded = OnnxLayoutTier.entries.filter { onnx.isModelDownloaded(it) }.toSet()
            val vaultOk = withContext(Dispatchers.IO) { vault.isAvailable() }
            val geminiSet = withContext(Dispatchers.IO) { !vault.getSecret(AndroidKeyStoreVault.KEY_GEMINI_API).isNullOrBlank() }
            val openaiSet = withContext(Dispatchers.IO) { !vault.getSecret(AndroidKeyStoreVault.KEY_OPENAI_API).isNullOrBlank() }
            val questions = runCatching { repo.listQuestions(false) }.getOrDefault(emptyList())
            val folders = runCatching { repo.listFolders(false) }.getOrDefault(emptyList())
            val sync = sanitizeSyncSettingsForState(
                runCatching { repo.getSyncSettings() }.getOrElse {
                    SyncSettings(SyncProviderKind.NONE, null, null, null)
                },
            )
            val savedTierId = runCatching { repo.getMeta(META_ONNX_TIER) }.getOrNull()
            val savedGlass = runCatching { repo.getMeta(META_LIQUID_GLASS) }.getOrNull()
            val savedGemma = runCatching { repo.getMeta(META_GEMMA_MODEL) }.getOrNull()
            val savedChannel = UpdateChannel.fromId(runCatching { repo.getMeta(META_UPDATE_CHANNEL) }.getOrNull())
            val savedMirror = runCatching { repo.getMeta(META_UPDATE_MIRROR) }.getOrNull().orEmpty()

            _uiState.update { state ->
                state.copy(
                    questions = questions,
                    folders = folders,
                    downloadedOnnxTiers = downloaded,
                    selectedOnnxTier = savedTierId?.let { OnnxLayoutTier.fromId(it) } ?: state.selectedOnnxTier,
                    liquidGlassEnabled = savedGlass?.toBooleanStrictOrNull() ?: true,
                    selectedGemmaModel = Gemma4Model.entries.firstOrNull { it.name == savedGemma } ?: state.selectedGemmaModel,
                    gemmaCatalog = repo.getGemma4Catalog(),
                    defaultGeminiModel = repo.getDefaultGeminiModel(),
                    geminiKeySaved = geminiSet,
                    openaiKeySaved = openaiSet,
                    vaultAvailable = vaultOk,
                    syncSettings = sync,
                    updateChannel = savedChannel,
                    updateMirrorUrl = savedMirror,
                    coreVersion = repo.getCoreVersion(),
                )
            }

            if (!hasRunInitialUpdateCheck) {
                hasRunInitialUpdateCheck = true
                checkForUpdate(manual = false)
            }
        }
    }

    fun enqueueUris(uris: List<Uri>) {
        if (uris.isEmpty()) return
        val added = uris.mapIndexed { idx, uri ->
            val label = uri.lastPathSegment?.substringAfterLast('/')?.take(32) ?: "Page ${idx + 1}"
            CaptureQueueItem(uri = uri, displayName = label)
        }
        _uiState.update { state ->
            state.copy(captureQueue = state.captureQueue + added)
        }
    }

    fun removeQueueItem(pageId: String) {
        _uiState.update { state ->
            state.copy(captureQueue = state.captureQueue.filterNot { it.id == pageId })
        }
    }

    fun clearCaptureQueue() {
        _uiState.update { it.copy(captureQueue = emptyList()) }
    }

    fun recognizeQueue(onMessage: (String) -> Unit) {
        val snapshot = _uiState.value.captureQueue.filter { it.status != CaptureItemStatus.READY }
        if (snapshot.isEmpty() || _uiState.value.isRecognizing) return
        val tier = _uiState.value.selectedOnnxTier
        val useOnnx = _uiState.value.downloadedOnnxTiers.contains(tier)

        viewModelScope.launch {
            _uiState.update {
                it.copy(isRecognizing = true, recognizeCurrent = 0, recognizeTotal = snapshot.size)
            }
            snapshot.forEachIndexed { index, item ->
                notifier.showProgress(index, snapshot.size, item.displayName)
                _uiState.update { state ->
                    state.copy(
                        recognizeCurrent = index,
                        captureQueue = state.captureQueue.map {
                            if (it.id == item.id) it.copy(status = CaptureItemStatus.PROCESSING, errorMessage = null) else it
                        },
                    )
                }
                val result = runCatching {
                    val bitmap = withContext(Dispatchers.IO) { ocr.decodeOrientedBitmap(item.uri) }
                    try {
                        val ocrResult = ocr.recognizeBitmap(bitmap)
                        val blocks = if (useOnnx) {
                            runCatching { onnx.detect(bitmap, tier).blocks }.getOrDefault(emptyList())
                        } else {
                            emptyList()
                        }
                        Pair(ocrResult, blocks)
                    } finally {
                        if (!bitmap.isRecycled) bitmap.recycle()
                    }
                }

                result.onSuccess { (ocrRes, blocks) ->
                    val defaultBoxes = buildInitialBoxes(ocrRes, blocks)
                    _uiState.update { state ->
                        state.copy(
                            recognizeCurrent = index + 1,
                            captureQueue = state.captureQueue.map {
                                if (it.id == item.id) {
                                    it.copy(
                                        status = CaptureItemStatus.READY,
                                        ocrResult = ocrRes,
                                        layoutBlocks = blocks,
                                        boxes = defaultBoxes,
                                    )
                                } else {
                                    it
                                }
                            },
                        )
                    }
                }.onFailure { err ->
                    _uiState.update { state ->
                        state.copy(
                            recognizeCurrent = index + 1,
                            captureQueue = state.captureQueue.map {
                                if (it.id == item.id) {
                                    it.copy(
                                        status = CaptureItemStatus.ERROR,
                                        errorMessage = err.message ?: "Recognition failed",
                                    )
                                } else {
                                    it
                                }
                            },
                        )
                    }
                }
            }
            notifier.showCompleted(snapshot.size)
            _uiState.update { it.copy(isRecognizing = false, recognizeCurrent = snapshot.size) }
            onMessage("已识别 ${snapshot.size} 页")
        }
    }

    fun saveBoxesForPage(pageId: String, boxes: List<EditableBox>) {
        _uiState.update { state ->
            state.copy(
                captureQueue = state.captureQueue.map {
                    if (it.id == pageId) it.copy(boxes = boxes) else it
                },
            )
        }
    }

    fun saveStrokesForPage(pageId: String, strokes: List<VectorStroke>) {
        _uiState.update { state ->
            state.copy(
                captureQueue = state.captureQueue.map {
                    if (it.id == pageId) it.copy(eraserStrokes = strokes) else it
                },
            )
        }
    }

    fun commitPageToLibrary(pageId: String, subject: String = "数学", onDone: (String) -> Unit) {
        val page = _uiState.value.captureQueue.firstOrNull { it.id == pageId } ?: return
        viewModelScope.launch {
            runCatching {
                val jpegBytes = withContext(Dispatchers.IO) { readUriBytes(page.uri) }
                val blobKey = "img_${UUID.randomUUID().toString().replace("-", "")}"
                repo.saveBlob(blobKey, jpegBytes, "image/jpeg")
                val qBox = page.boxes.firstOrNull { it.kind == BoxKind.QUESTION }
                val bbox = if (qBox != null) {
                    BBox(
                        ymin = (qBox.ymin * 1000f).toInt().coerceIn(0, 1000),
                        xmin = (qBox.xmin * 1000f).toInt().coerceIn(0, 1000),
                        ymax = (qBox.ymax * 1000f).toInt().coerceIn(0, 1000),
                        xmax = (qBox.xmax * 1000f).toInt().coerceIn(0, 1000),
                    )
                } else {
                    BBox(0, 0, 1000, 1000)
                }
                val now = System.currentTimeMillis()
                val question = MistakeQuestion(
                    id = UUID.randomUUID().toString(),
                    sourceBlobKey = blobKey,
                    renderMode = RenderMode.HYBRID,
                    questionBbox = bbox,
                    croppedQuestionBlobKey = null,
                    cropCleanMode = CleanMode.REMOVE_RED_BLUE,
                    markdownContent = page.ocrResult?.fullText.orEmpty(),
                    figures = emptyList(),
                    subject = subject,
                    folderId = _uiState.value.selectedFolderId,
                    tags = emptyList(),
                    answerSpaceMm = 35.0,
                    userNote = null,
                    aiAnalysis = null,
                    createdAt = now,
                    updatedAt = now,
                    deleted = false,
                )
                repo.upsertQuestion(question)
                val updated = repo.listQuestions(false)
                _uiState.update { state ->
                    state.copy(
                        questions = updated,
                        captureQueue = state.captureQueue.filterNot { it.id == pageId },
                    )
                }
            }.onSuccess {
                onDone("已保存到题库")
            }.onFailure { err ->
                onDone("保存失败：${err.message ?: "未知错误"}")
            }
        }
    }

    fun updateLibraryQuery(query: String) {
        _uiState.update { it.copy(libraryQuery = query) }
    }

    fun selectFolder(folderId: String?) {
        _uiState.update { it.copy(selectedFolderId = folderId) }
    }

    fun toggleMultiSelect() {
        _uiState.update { state ->
            state.copy(
                isMultiSelect = !state.isMultiSelect,
                selectedQuestionIds = if (state.isMultiSelect) emptySet() else state.selectedQuestionIds,
            )
        }
    }

    fun toggleQuestionSelection(id: String) {
        _uiState.update { state ->
            val next = if (id in state.selectedQuestionIds) {
                state.selectedQuestionIds - id
            } else {
                state.selectedQuestionIds + id
            }
            state.copy(selectedQuestionIds = next)
        }
    }

    fun createFolder(name: String, onMessage: (String) -> Unit) {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return
        viewModelScope.launch {
            val now = System.currentTimeMillis()
            val folder = FolderItem(
                id = UUID.randomUUID().toString(),
                name = trimmed,
                color = null,
                createdAt = now,
                updatedAt = now,
                deleted = false,
            )
            runCatching {
                repo.upsertFolder(folder)
                repo.listFolders(false)
            }.onSuccess { list ->
                _uiState.update { it.copy(folders = list) }
                onMessage("已创建文件夹「$trimmed」")
            }.onFailure { err ->
                onMessage(err.message ?: "创建失败")
            }
        }
    }

    fun updateQuestionNoteAndSubject(
        questionId: String,
        subject: String,
        note: String,
        tagsCsv: String,
        onMessage: (String) -> Unit,
    ) {
        viewModelScope.launch {
            val existing = runCatching { repo.getQuestion(questionId) }.getOrNull() ?: return@launch
            val tags = tagsCsv.split(',', '，').map { it.trim() }.filter { it.isNotEmpty() }.distinct()
            val updated = existing.copy(
                subject = subject.trim().ifEmpty { existing.subject },
                userNote = note.trim().ifEmpty { null },
                tags = tags,
                updatedAt = System.currentTimeMillis(),
            )
            runCatching {
                repo.upsertQuestion(updated)
                repo.listQuestions(false)
            }.onSuccess { list ->
                _uiState.update { it.copy(questions = list) }
                onMessage("已更新题目信息")
            }.onFailure { err ->
                onMessage(err.message ?: "更新失败")
            }
        }
    }

    fun deleteQuestion(id: String, onMessage: (String) -> Unit) {
        viewModelScope.launch {
            runCatching {
                repo.deleteQuestion(id)
                repo.listQuestions(false)
            }.onSuccess { list ->
                _uiState.update { it.copy(questions = list, selectedQuestionIds = it.selectedQuestionIds - id) }
                onMessage("已移出题库")
            }.onFailure { err ->
                onMessage(err.message ?: "删除失败")
            }
        }
    }

    fun setLiquidGlassEnabled(enabled: Boolean) {
        _uiState.update { it.copy(liquidGlassEnabled = enabled) }
        viewModelScope.launch { runCatching { repo.setMeta(META_LIQUID_GLASS, enabled.toString()) } }
    }

    fun setSelectedGemmaModel(model: Gemma4Model) {
        _uiState.update { it.copy(selectedGemmaModel = model) }
        viewModelScope.launch { runCatching { repo.setMeta(META_GEMMA_MODEL, model.name) } }
    }

    fun saveApiKey(vaultKey: String, value: String, onMessage: (String) -> Unit) {
        viewModelScope.launch {
            val ok = withContext(Dispatchers.IO) {
                if (value.isBlank()) vault.deleteSecret(vaultKey) else vault.setSecret(vaultKey, value.trim())
            }
            if (ok) {
                _uiState.update { state ->
                    state.copy(
                        geminiKeySaved = if (vaultKey == AndroidKeyStoreVault.KEY_GEMINI_API) value.isNotBlank() else state.geminiKeySaved,
                        openaiKeySaved = if (vaultKey == AndroidKeyStoreVault.KEY_OPENAI_API) value.isNotBlank() else state.openaiKeySaved,
                    )
                }
                onMessage("密钥已由系统安全加密保存")
            } else {
                onMessage("系统密钥库不可用，未能保存")
            }
        }
    }

    fun selectOnnxTier(tier: OnnxLayoutTier) {
        _uiState.update { it.copy(selectedOnnxTier = tier) }
        viewModelScope.launch { runCatching { repo.setMeta(META_ONNX_TIER, tier.id) } }
    }

    fun setOnnxSource(source: OnnxDownloadSource) {
        _uiState.update { it.copy(onnxSource = source) }
    }

    fun downloadOnnxTier(tier: OnnxLayoutTier, onMessage: (String) -> Unit) {
        val source = _uiState.value.onnxSource
        viewModelScope.launch {
            _uiState.update { state ->
                state.copy(onnxDownloadProgress = state.onnxDownloadProgress + (tier to 0f))
            }
            runCatching {
                onnx.downloadModel(tier, source) { progress ->
                    _uiState.update { state ->
                        state.copy(onnxDownloadProgress = state.onnxDownloadProgress + (tier to progress))
                    }
                }
            }.onSuccess {
                _uiState.update { state ->
                    state.copy(
                        downloadedOnnxTiers = state.downloadedOnnxTiers + tier,
                        onnxDownloadProgress = state.onnxDownloadProgress - tier,
                    )
                }
                onMessage("${tier.displayName} 下载完成")
            }.onFailure { err ->
                _uiState.update { state ->
                    state.copy(onnxDownloadProgress = state.onnxDownloadProgress - tier)
                }
                onMessage("下载失败：${err.message ?: "请检查网络"}")
            }
        }
    }

    fun deleteOnnxTier(tier: OnnxLayoutTier, onMessage: (String) -> Unit) {
        onnx.deleteModel(tier)
        _uiState.update { state ->
            state.copy(downloadedOnnxTiers = state.downloadedOnnxTiers - tier)
        }
        onMessage("已删除 ${tier.id}")
    }

    private fun sanitizeSyncSettingsForState(settings: SyncSettings): SyncSettings =
        settings.copy(
            webdav = settings.webdav?.copy(password = ""),
            supabase = settings.supabase?.copy(anonKey = ""),
        )

    private suspend fun hydrateSyncCredentials(base: SyncSettings): SyncSettings =
        withContext(Dispatchers.IO) {
            val webdavPassword = vault.getSecret(AndroidKeyStoreVault.KEY_WEBDAV_PASSWORD).orEmpty()
            val supabaseKey = vault.getSecret(AndroidKeyStoreVault.KEY_SUPABASE_ANON).orEmpty()
            base.copy(
                webdav = base.webdav?.copy(password = webdavPassword),
                supabase = base.supabase?.copy(anonKey = supabaseKey),
            )
        }

    fun saveWebDavSettings(url: String, username: String, password: String, remoteDir: String, onMessage: (String) -> Unit) {
        if (url.isNotBlank() && !repo.checkSyncUrlAllowed(url)) {
            onMessage("同步地址需使用 HTTPS（本地或局域网除外）")
            return
        }
        viewModelScope.launch {
            withContext(Dispatchers.IO) {
                if (url.isBlank()) {
                    vault.deleteSecret(AndroidKeyStoreVault.KEY_WEBDAV_PASSWORD)
                } else if (password.isNotBlank()) {
                    vault.setSecret(AndroidKeyStoreVault.KEY_WEBDAV_PASSWORD, password)
                }
            }
            val next = sanitizeSyncSettingsForState(
                _uiState.value.syncSettings.copy(
                    activeProvider = if (url.isBlank()) SyncProviderKind.NONE else SyncProviderKind.WEB_DAV,
                    webdav = if (url.isBlank()) null else WebDavSyncSettings(url.trim(), username.trim(), "", remoteDir.trim().ifEmpty { "/mistake-book" }),
                ),
            )
            runCatching { repo.saveSyncSettings(next) }
                .onSuccess {
                    _uiState.update { it.copy(syncSettings = next) }
                    onMessage("已保存 WebDAV 同步配置")
                }
                .onFailure { err -> onMessage(err.message ?: "保存失败") }
        }
    }

    fun saveSupabaseSettings(url: String, anonKey: String, bucket: String, onMessage: (String) -> Unit) {
        if (url.isNotBlank() && !repo.checkSyncUrlAllowed(url)) {
            onMessage("Supabase 地址需使用 HTTPS")
            return
        }
        viewModelScope.launch {
            withContext(Dispatchers.IO) {
                if (url.isBlank()) {
                    vault.deleteSecret(AndroidKeyStoreVault.KEY_SUPABASE_ANON)
                } else if (anonKey.isNotBlank()) {
                    vault.setSecret(AndroidKeyStoreVault.KEY_SUPABASE_ANON, anonKey)
                }
            }
            val next = sanitizeSyncSettingsForState(
                _uiState.value.syncSettings.copy(
                    activeProvider = if (url.isBlank()) SyncProviderKind.NONE else SyncProviderKind.SUPABASE,
                    supabase = if (url.isBlank()) null else SupabaseSyncSettings(url.trim(), "", bucket.trim().ifEmpty { "mistake-book" }),
                ),
            )
            runCatching { repo.saveSyncSettings(next) }
                .onSuccess {
                    _uiState.update { it.copy(syncSettings = next) }
                    onMessage("已保存 Supabase 同步配置")
                }
                .onFailure { err -> onMessage(err.message ?: "保存失败") }
        }
    }

    fun runCloudSync(onMessage: (String) -> Unit) {
        viewModelScope.launch {
            val baseSettings = _uiState.value.syncSettings
            if (baseSettings.activeProvider == SyncProviderKind.NONE) {
                onMessage("请先配置同步服务")
                return@launch
            }
            val settings = hydrateSyncCredentials(baseSettings)
            runCatching { repo.runCloudSync(settings) }
                .onSuccess { report ->
                    refreshAll()
                    onMessage("同步完成：新增 ${report.addedFromRemote}，上传 ${report.pushedToRemote}")
                }
                .onFailure { err ->
                    onMessage("同步失败：${err.message ?: "网络异常"}")
                }
        }
    }

    fun exportBackup(onExported: (File) -> Unit, onError: (String) -> Unit) {
        viewModelScope.launch {
            runCatching { repo.exportBackup() }
                .onSuccess { report -> onExported(File(report.outputPath)) }
                .onFailure { err -> onError(err.message ?: "导出备份失败") }
        }
    }

    fun importBackupUri(uri: Uri, onMessage: (String) -> Unit) {
        viewModelScope.launch {
            runCatching {
                val tmpZip = withContext(Dispatchers.IO) {
                    val dir = File(getApplication<Application>().cacheDir, "shared-incoming").apply { mkdirs() }
                    val dest = File(dir, "import-${System.currentTimeMillis()}.zip")
                    getApplication<Application>().contentResolver.openInputStream(uri)?.use { input ->
                        dest.outputStream().use { output -> input.copyTo(output) }
                    } ?: error("无法读取备份文件")
                    dest
                }
                try {
                    repo.importBackup(tmpZip.absolutePath, allowPartialMissingBlobs = true)
                } finally {
                    tmpZip.delete()
                }
            }.onSuccess { report ->
                refreshAll()
                onMessage("导入完成：新增 ${report.addedQuestions} 题，更新 ${report.updatedQuestions} 题")
            }.onFailure { err ->
                onMessage("导入失败：${err.message ?: "文件无效"}")
            }
        }
    }

    private fun buildInitialBoxes(ocrResult: OcrPageResult, blocks: List<OnnxLayoutBlock>): List<EditableBox> {
        val fromOnnx = blocks.mapIndexed { idx, block ->
            EditableBox(
                id = "onnx-$idx",
                kind = if (block.category == "figure" || block.category == "table") BoxKind.FIGURE else BoxKind.QUESTION,
                ymin = block.bbox.ymin / 1000f,
                xmin = block.bbox.xmin / 1000f,
                ymax = block.bbox.ymax / 1000f,
                xmax = block.bbox.xmax / 1000f,
                label = block.rawLabel,
            )
        }
        if (fromOnnx.isNotEmpty()) return fromOnnx
        if (ocrResult.lines.isEmpty()) {
            return listOf(EditableBox(kind = BoxKind.QUESTION, ymin = 0.08f, xmin = 0.06f, ymax = 0.92f, xmax = 0.94f, label = "Q1"))
        }
        val ymin = ocrResult.lines.minOf { it.bbox.ymin } / 1000f
        val xmin = ocrResult.lines.minOf { it.bbox.xmin } / 1000f
        val ymax = ocrResult.lines.maxOf { it.bbox.ymax } / 1000f
        val xmax = ocrResult.lines.maxOf { it.bbox.xmax } / 1000f
        return listOf(
            EditableBox(
                kind = BoxKind.QUESTION,
                ymin = ymin.coerceIn(0f, 0.95f),
                xmin = xmin.coerceIn(0f, 0.95f),
                ymax = ymax.coerceIn((ymin + 0.05f).coerceAtMost(1f), 1f),
                xmax = xmax.coerceIn((xmin + 0.05f).coerceAtMost(1f), 1f),
                label = "Q1",
            ),
        )
    }

    fun setUpdateChannel(channel: UpdateChannel) {
        if (_uiState.value.updateChannel == channel) return
        _uiState.update {
            it.copy(
                updateChannel = channel,
                availableUpdate = null,
                readyUpdateApkPath = null,
                updateStatusMessage = null,
                updateErrorMessage = null,
                updateNeedsPermission = false,
                updateUpToDate = false,
            )
        }
        viewModelScope.launch {
            runCatching { repo.setMeta(META_UPDATE_CHANNEL, channel.id) }
            checkForUpdate(manual = false)
        }
    }

    fun saveUpdateMirrorUrl(rawUrl: String, onMessage: (String) -> Unit) {
        val app = getApplication<Application>()
        viewModelScope.launch {
            val validated = withContext(Dispatchers.IO) {
                AndroidAppUpdater.validateMirrorBaseUrl(rawUrl)
            }
            if (validated == null) {
                val msg = app.getString(R.string.update_mirror_invalid)
                _uiState.update { it.copy(updateErrorMessage = msg) }
                onMessage(msg)
                return@launch
            }
            runCatching { repo.setMeta(META_UPDATE_MIRROR, validated) }
            _uiState.update {
                it.copy(
                    updateMirrorUrl = validated,
                    updateErrorMessage = null,
                )
            }
            onMessage(app.getString(R.string.update_mirror_saved))
        }
    }

    fun checkForUpdate(manual: Boolean, onMessage: ((String) -> Unit)? = null) {
        if (_uiState.value.isCheckingUpdate || _uiState.value.isDownloadingUpdate) return
        val app = getApplication<Application>()
        val channel = _uiState.value.updateChannel
        val mirror = _uiState.value.updateMirrorUrl

        viewModelScope.launch {
            _uiState.update {
                it.copy(
                    isCheckingUpdate = true,
                    updateErrorMessage = if (manual) null else it.updateErrorMessage,
                    updateStatusMessage = if (manual) app.getString(R.string.update_checking) else it.updateStatusMessage,
                    updateUpToDate = false,
                )
            }

            when (val result = AndroidAppUpdater.checkForUpdate(channel = channel, mirrorBaseUrl = mirror)) {
                is UpdateCheckResult.UpdateAvailable -> {
                    _uiState.update {
                        it.copy(
                            isCheckingUpdate = false,
                            availableUpdate = result.release,
                            updateUpToDate = false,
                            updateStatusMessage = null,
                            updateErrorMessage = null,
                        )
                    }
                    if (manual) {
                        onMessage?.invoke(app.getString(R.string.update_available_title, result.release.tag))
                    }
                }
                is UpdateCheckResult.UpToDate -> {
                    val msg = app.getString(R.string.update_up_to_date)
                    _uiState.update {
                        it.copy(
                            isCheckingUpdate = false,
                            availableUpdate = null,
                            readyUpdateApkPath = null,
                            updateUpToDate = true,
                            updateStatusMessage = null,
                            updateErrorMessage = null,
                        )
                    }
                    if (manual) {
                        onMessage?.invoke(msg)
                    }
                }
                is UpdateCheckResult.Failed -> {
                    if (manual) {
                        val msg = if (result.isHashError) {
                            app.getString(R.string.update_hash_missing)
                        } else {
                            result.message
                        }
                        _uiState.update {
                            it.copy(
                                isCheckingUpdate = false,
                                availableUpdate = null,
                                updateStatusMessage = null,
                                updateErrorMessage = msg,
                            )
                        }
                        onMessage?.invoke(msg)
                    } else {
                        // Silent check never interrupts the user with errors
                        _uiState.update { it.copy(isCheckingUpdate = false) }
                    }
                }
            }
        }
    }

    fun startUpdateDownload(
        onReadyToInstall: (File) -> Unit,
        onMessage: (String) -> Unit,
    ) {
        val release = _uiState.value.availableUpdate ?: return
        if (_uiState.value.isDownloadingUpdate) return

        val app = getApplication<Application>()
        val mirror = _uiState.value.updateMirrorUrl
        updateCancelFlag.set(false)

        updateDownloadJob?.cancel()
        updateDownloadJob = viewModelScope.launch {
            _uiState.update {
                it.copy(
                    isDownloadingUpdate = true,
                    updateDownloadPercent = 0,
                    updateDownloadedBytes = 0L,
                    updateTotalBytes = release.sizeBytes,
                    readyUpdateApkPath = null,
                    updateStatusMessage = null,
                    updateErrorMessage = null,
                    updateNeedsPermission = false,
                )
            }

            runCatching {
                AndroidAppUpdater.downloadAndVerify(
                    context = app,
                    release = release,
                    mirrorBaseUrl = mirror,
                    isCancelled = { updateCancelFlag.get() },
                    onProgress = { progress ->
                        _uiState.update {
                            it.copy(
                                updateDownloadPercent = progress.percent,
                                updateDownloadedBytes = progress.downloadedBytes,
                                updateTotalBytes = progress.totalBytes,
                            )
                        }
                    },
                )
            }.onSuccess { apkFile ->
                _uiState.update {
                    it.copy(
                        isDownloadingUpdate = false,
                        updateDownloadPercent = 100,
                        readyUpdateApkPath = apkFile.absolutePath,
                        updateStatusMessage = app.getString(R.string.update_verifying_done),
                        updateErrorMessage = null,
                    )
                }
                onReadyToInstall(apkFile)
            }.onFailure { err ->
                when (err) {
                    is UpdateCancelledException, is kotlinx.coroutines.CancellationException -> {
                        val msg = app.getString(R.string.update_cancelled)
                        _uiState.update {
                            it.copy(
                                isDownloadingUpdate = false,
                                updateDownloadPercent = 0,
                                updateDownloadedBytes = 0L,
                                updateStatusMessage = msg,
                                updateErrorMessage = null,
                            )
                        }
                        onMessage(msg)
                    }
                    is UpdateIntegrityException -> {
                        val msg = app.getString(R.string.update_hash_failed)
                        _uiState.update {
                            it.copy(
                                isDownloadingUpdate = false,
                                updateDownloadPercent = 0,
                                updateDownloadedBytes = 0L,
                                readyUpdateApkPath = null,
                                updateStatusMessage = null,
                                updateErrorMessage = msg,
                            )
                        }
                        onMessage(msg)
                    }
                    else -> {
                        val msg = app.getString(R.string.update_download_failed, err.message ?: "Network error")
                        _uiState.update {
                            it.copy(
                                isDownloadingUpdate = false,
                                readyUpdateApkPath = null,
                                updateStatusMessage = null,
                                updateErrorMessage = msg,
                            )
                        }
                        onMessage(msg)
                    }
                }
            }
        }
    }

    fun cancelUpdateDownload(onMessage: (String) -> Unit) {
        updateCancelFlag.set(true)
        updateDownloadJob?.cancel()
        updateDownloadJob = null
        val msg = getApplication<Application>().getString(R.string.update_cancelled)
        _uiState.update {
            it.copy(
                isDownloadingUpdate = false,
                updateDownloadPercent = 0,
                updateDownloadedBytes = 0L,
                updateStatusMessage = msg,
                updateErrorMessage = null,
            )
        }
        onMessage(msg)
    }

    fun setPendingInstallApk(file: File?) {
        pendingInstallApk = file
        _uiState.update {
            it.copy(
                readyUpdateApkPath = file?.absolutePath ?: it.readyUpdateApkPath,
                updateNeedsPermission = file != null,
                updateStatusMessage = if (file != null) {
                    getApplication<Application>().getString(R.string.update_permission_needed)
                } else {
                    it.updateStatusMessage
                },
            )
        }
    }

    fun consumePendingInstallApk(): File? {
        val file = pendingInstallApk
        pendingInstallApk = null
        return file
    }

    fun onInstallPermissionResult(granted: Boolean, apkFile: File?, launched: Boolean) {
        val app = getApplication<Application>()
        if (granted && launched) {
            _uiState.update {
                it.copy(
                    readyUpdateApkPath = apkFile?.absolutePath,
                    updateNeedsPermission = false,
                    updateStatusMessage = app.getString(R.string.update_verifying_done),
                    updateErrorMessage = null,
                )
            }
        } else if (!granted) {
            _uiState.update {
                it.copy(
                    readyUpdateApkPath = apkFile?.absolutePath,
                    updateNeedsPermission = true,
                    updateStatusMessage = null,
                    updateErrorMessage = app.getString(R.string.update_permission_denied),
                )
            }
        } else {
            _uiState.update {
                it.copy(
                    readyUpdateApkPath = apkFile?.absolutePath,
                    updateNeedsPermission = false,
                    updateErrorMessage = app.getString(R.string.update_download_failed, "Unable to open installer"),
                )
            }
        }
    }

    private fun readUriBytes(uri: Uri): ByteArray {
        val out = ByteArrayOutputStream()
        getApplication<Application>().contentResolver.openInputStream(uri)?.use { input ->
            input.copyTo(out)
        } ?: error("Cannot read image URI")
        return out.toByteArray()
    }

    override fun onCleared() {
        updateCancelFlag.set(true)
        updateDownloadJob?.cancel()
        ocr.close()
        onnx.close()
        super.onCleared()
    }

    companion object {
        private const val META_ONNX_TIER = "native.onnx.tier"
        private const val META_LIQUID_GLASS = "native.ui.liquidGlass"
        private const val META_GEMMA_MODEL = "native.ai.gemma4"
        private const val META_UPDATE_CHANNEL = "native.update.channel"
        private const val META_UPDATE_MIRROR = "native.update.mirror"
    }
}

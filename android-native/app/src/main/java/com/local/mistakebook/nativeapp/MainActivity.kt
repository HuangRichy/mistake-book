package com.local.mistakebook.nativeapp

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.local.mistakebook.nativeapp.fold.FoldCreaseObserver
import com.local.mistakebook.nativeapp.fold.FoldCreaseState
import com.local.mistakebook.nativeapp.fold.FoldPosture
import com.local.mistakebook.nativeapp.navigation.BBoxEditorRoute
import com.local.mistakebook.nativeapp.navigation.MaskEraserRoute
import com.local.mistakebook.nativeapp.navigation.OnnxModelsRoute
import com.local.mistakebook.nativeapp.navigation.QuestionDetailRoute
import com.local.mistakebook.nativeapp.navigation.RootTabsRoute
import com.local.mistakebook.nativeapp.navigation.SyncSettingsRoute
import com.local.mistakebook.nativeapp.state.AppViewModel
import com.local.mistakebook.nativeapp.ui.BBoxEditorScreen
import com.local.mistakebook.nativeapp.ui.CaptureScreen
import com.local.mistakebook.nativeapp.ui.LibraryScreen
import com.local.mistakebook.nativeapp.ui.MaskEraserScreen
import com.local.mistakebook.nativeapp.ui.OnnxModelsScreen
import com.local.mistakebook.nativeapp.ui.QuestionDetailScreen
import com.local.mistakebook.nativeapp.ui.SettingsScreen
import com.local.mistakebook.nativeapp.ui.SyncSettingsScreen
import com.local.mistakebook.nativeapp.update.AndroidAppUpdater
import kotlinx.collections.immutable.persistentListOf
import ui.feice.mochi.basic.MochiTabItem
import ui.feice.mochi.basic.MochiToastHost
import ui.feice.mochi.basic.rememberMochiToastState
import ui.feice.mochi.effect.overscroll.ProvideMochiOverscroll
import ui.feice.mochi.icons.MochiIconStyle
import ui.feice.mochi.icons.MochiLucideIcon
import ui.feice.mochi.navigation.MochiTabScaffold
import ui.feice.mochi.navigation.rememberMochiTabScaffoldState
import ui.feice.mochi.navigation.typed.MochiTypedNavHost
import ui.feice.mochi.navigation.typed.rememberMochiTypedNavigator
import ui.feice.mochi.theme.ColorSchemeMode
import ui.feice.mochi.theme.MochiMaterials
import ui.feice.mochi.theme.MochiTheme
import ui.feice.mochi.theme.ThemeController
import ui.feice.mochi.theme.mochiGlassMaterials
import ui.feice.mochi.utils.mochiEnableEdgeToEdge
import java.io.File

class MainActivity : ComponentActivity() {

    private val viewModel: AppViewModel by viewModels()

    private val unknownSourcesLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) {
        val pendingApk = viewModel.consumePendingInstallApk()
        if (pendingApk != null) {
            if (AndroidAppUpdater.canRequestPackageInstalls(this)) {
                val launched = AndroidAppUpdater.launchApkInstaller(this, pendingApk)
                viewModel.onInstallPermissionResult(granted = true, apkFile = pendingApk, launched = launched)
            } else {
                viewModel.onInstallPermissionResult(granted = false, apkFile = pendingApk, launched = false)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        mochiEnableEdgeToEdge()
        super.onCreate(savedInstanceState)
        handleIncomingShareIntent(intent)
        val foldFlow = FoldCreaseObserver.observe(this)

        setContent {
            val state by viewModel.uiState.collectAsStateWithLifecycle()
            val foldState by foldFlow.collectAsStateWithLifecycle(initialValue = FoldCreaseState())
            MistakeBookRootApp(
                state = state,
                foldState = foldState,
                viewModel = viewModel,
                onRequestInstallApk = { apkFile, showToast ->
                    requestInstallApk(apkFile, showToast)
                },
            )
        }
    }

    private fun requestInstallApk(apkFile: File, showToast: (String) -> Unit) {
        if (AndroidAppUpdater.canRequestPackageInstalls(this)) {
            val launched = AndroidAppUpdater.launchApkInstaller(this, apkFile)
            viewModel.onInstallPermissionResult(granted = true, apkFile = apkFile, launched = launched)
            if (launched) {
                showToast(getString(R.string.update_verifying_done))
            }
        } else {
            viewModel.setPendingInstallApk(apkFile)
            showToast(getString(R.string.update_permission_needed))
            runCatching {
                unknownSourcesLauncher.launch(AndroidAppUpdater.buildUnknownSourcesIntent(this))
            }.onFailure {
                viewModel.onInstallPermissionResult(granted = false, apkFile = apkFile, launched = false)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingShareIntent(intent)
    }

    private fun handleIncomingShareIntent(intent: Intent?) {
        if (intent == null) return
        val action = intent.action ?: return
        val type = intent.type ?: return
        if (!type.startsWith("image/")) return

        val uris = ArrayList<Uri>()
        when (action) {
            Intent.ACTION_SEND -> {
                val single = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_STREAM)
                }
                if (single != null) uris.add(single)
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val multiple = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
                }
                if (multiple != null) uris.addAll(multiple)
            }
        }
        if (uris.isNotEmpty()) {
            viewModel.enqueueUris(uris)
        }
    }
}

@Composable
private fun MistakeBookRootApp(
    state: com.local.mistakebook.nativeapp.state.MainUiState,
    foldState: FoldCreaseState,
    viewModel: AppViewModel,
    onRequestInstallApk: (File, (String) -> Unit) -> Unit,
) {
    val controller = remember { ThemeController(ColorSchemeMode.MonetSystem) }
    val materials = remember(state.liquidGlassEnabled) {
        if (state.liquidGlassEnabled) mochiGlassMaterials() else MochiMaterials()
    }

    MochiTheme(controller = controller, materials = materials) {
        val nav = rememberMochiTypedNavigator(RootTabsRoute)
        val tabState = rememberMochiTabScaffoldState()
        val toast = rememberMochiToastState()
        val tabs = remember {
            persistentListOf(
                MochiTabItem(
                    label = "拍题",
                    selectedIcon = { tint -> MochiLucideIcon("scan-text", tint = tint, style = MochiIconStyle.Filled) },
                ) { tint -> MochiLucideIcon("scan-text", tint = tint) },
                MochiTabItem(
                    label = "题库",
                    selectedIcon = { tint -> MochiLucideIcon("book-open", tint = tint, style = MochiIconStyle.Filled) },
                ) { tint -> MochiLucideIcon("book-open", tint = tint) },
                MochiTabItem(
                    label = "设置",
                    selectedIcon = { tint -> MochiLucideIcon("settings", tint = tint, style = MochiIconStyle.Filled) },
                ) { tint -> MochiLucideIcon("settings", tint = tint) },
            )
        }

        val density = LocalDensity.current
        val foldPaddingEnd = if (foldState.posture == FoldPosture.HALF_OPENED_BOOK && foldState.creaseBoundsPx != null) {
            with(density) { (foldState.creaseBoundsPx.width() / 2f).toDp() }
        } else {
            0.dp
        }

        ProvideMochiOverscroll {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(end = foldPaddingEnd),
            ) {
                // windowGlass = false avoids offscreen Vulkan glass capture crashes on screens hosting WebView.
                MochiTypedNavHost(
                    navigator = nav,
                    windowGlass = false,
                    modifier = Modifier.fillMaxSize(),
                ) {
                    entry<RootTabsRoute> {
                        MochiTabScaffold(
                            items = tabs,
                            state = tabState,
                            adaptiveNavigation = true,
                        ) { index ->
                            when (index) {
                                0 -> CaptureScreen(
                                    state = state,
                                    onEnqueueUris = viewModel::enqueueUris,
                                    onRecognize = { viewModel.recognizeQueue { toast.show(it) } },
                                    onOpenBBoxEditor = { pageId -> nav.push(BBoxEditorRoute(pageId)) },
                                    onOpenMaskEraser = { pageId -> nav.push(MaskEraserRoute(pageId)) },
                                    onCommitPage = { pageId ->
                                        viewModel.commitPageToLibrary(pageId) { toast.show(it) }
                                    },
                                    onRemovePage = viewModel::removeQueueItem,
                                    onClearQueue = viewModel::clearCaptureQueue,
                                )
                                1 -> LibraryScreen(
                                    state = state,
                                    onQueryChange = viewModel::updateLibraryQuery,
                                    onSelectFolder = viewModel::selectFolder,
                                    onToggleMultiSelect = viewModel::toggleMultiSelect,
                                    onToggleQuestionSelect = viewModel::toggleQuestionSelection,
                                    onCreateFolder = { name -> viewModel.createFolder(name) { toast.show(it) } },
                                    onOpenQuestion = { id -> nav.push(QuestionDetailRoute(id)) },
                                    onRefresh = { viewModel.refreshAll() },
                                )
                                else -> SettingsScreen(
                                    state = state,
                                    onToggleLiquidGlass = viewModel::setLiquidGlassEnabled,
                                    onSelectGemmaModel = viewModel::setSelectedGemmaModel,
                                    onSaveApiKey = { key, value ->
                                        viewModel.saveApiKey(key, value) { toast.show(it) }
                                    },
                                    onOpenOnnxModels = { nav.push(OnnxModelsRoute) },
                                    onOpenSyncSettings = { nav.push(SyncSettingsRoute) },
                                    onRunCloudSync = { viewModel.runCloudSync { toast.show(it) } },
                                    onExportBackup = { onReady ->
                                        viewModel.exportBackup(onExported = onReady, onError = { toast.show(it) })
                                    },
                                    onImportBackupUri = { uri ->
                                        viewModel.importBackupUri(uri) { toast.show(it) }
                                    },
                                    onSelectUpdateChannel = viewModel::setUpdateChannel,
                                    onSaveUpdateMirror = { url ->
                                        viewModel.saveUpdateMirrorUrl(url) { toast.show(it) }
                                    },
                                    onCheckForUpdate = {
                                        viewModel.checkForUpdate(manual = true) { toast.show(it) }
                                    },
                                    onStartUpdateDownload = {
                                        viewModel.startUpdateDownload(
                                            onReadyToInstall = { apkFile ->
                                                onRequestInstallApk(apkFile) { toast.show(it) }
                                            },
                                            onMessage = { toast.show(it) },
                                        )
                                    },
                                    onCancelUpdateDownload = {
                                        viewModel.cancelUpdateDownload { toast.show(it) }
                                    },
                                    onInstallReadyApk = { apkFile ->
                                        onRequestInstallApk(apkFile) { toast.show(it) }
                                    },
                                )
                            }
                        }
                    }

                    entry<BBoxEditorRoute> { route ->
                        val page = state.captureQueue.firstOrNull { it.id == route.pageId }
                        BBoxEditorScreen(
                            initialBoxes = page?.boxes.orEmpty(),
                            onSave = { updated ->
                                viewModel.saveBoxesForPage(route.pageId, updated)
                                toast.show("已保存选框")
                            },
                            onBack = { nav.pop() },
                        )
                    }

                    entry<MaskEraserRoute> { route ->
                        val page = state.captureQueue.firstOrNull { it.id == route.pageId }
                        MaskEraserScreen(
                            initialStrokes = page?.eraserStrokes.orEmpty(),
                            onSave = { updated ->
                                viewModel.saveStrokesForPage(route.pageId, updated)
                                toast.show("已保存擦除轨迹")
                            },
                            onBack = { nav.pop() },
                        )
                    }

                    entry<QuestionDetailRoute> { route ->
                        val question = state.questions.firstOrNull { it.id == route.questionId }
                        if (question != null) {
                            QuestionDetailScreen(
                                question = question,
                                onSaveMetadata = { subject, note, tags ->
                                    viewModel.updateQuestionNoteAndSubject(question.id, subject, note, tags) {
                                        toast.show(it)
                                    }
                                },
                                onDelete = {
                                    viewModel.deleteQuestion(question.id) { toast.show(it) }
                                },
                                onBack = { nav.pop() },
                            )
                        } else {
                            androidx.compose.runtime.LaunchedEffect(route.questionId) {
                                nav.pop()
                            }
                        }
                    }

                    entry<OnnxModelsRoute> {
                        OnnxModelsScreen(
                            state = state,
                            onSelectTier = viewModel::selectOnnxTier,
                            onSetSource = viewModel::setOnnxSource,
                            onDownloadTier = { tier -> viewModel.downloadOnnxTier(tier) { toast.show(it) } },
                            onDeleteTier = { tier -> viewModel.deleteOnnxTier(tier) { toast.show(it) } },
                            onBack = { nav.pop() },
                        )
                    }

                    entry<SyncSettingsRoute> {
                        SyncSettingsScreen(
                            state = state,
                            onSaveWebDav = { url, user, pass, dir ->
                                viewModel.saveWebDavSettings(url, user, pass, dir) { toast.show(it) }
                            },
                            onSaveSupabase = { url, key, bucket ->
                                viewModel.saveSupabaseSettings(url, key, bucket) { toast.show(it) }
                            },
                            onBack = { nav.pop() },
                        )
                    }
                }
            }
            MochiToastHost(toast)
        }
    }
}

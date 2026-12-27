package com.local.mistakebook.nativeapp.ui

import android.content.Intent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.local.mistakebook.core.Gemma4Model
import com.local.mistakebook.core.SyncProviderKind
import com.local.mistakebook.nativeapp.BuildConfig
import com.local.mistakebook.nativeapp.R
import com.local.mistakebook.nativeapp.onnx.OnnxDownloadSource
import com.local.mistakebook.nativeapp.onnx.OnnxLayoutTier
import com.local.mistakebook.nativeapp.security.AndroidKeyStoreVault
import com.local.mistakebook.nativeapp.state.MainUiState
import com.local.mistakebook.nativeapp.update.UpdateChannel
import kotlinx.collections.immutable.persistentListOf
import ui.feice.mochi.basic.MochiButton
import ui.feice.mochi.basic.MochiButtonStyle
import ui.feice.mochi.basic.MochiDialog
import ui.feice.mochi.basic.MochiDialogAction
import ui.feice.mochi.basic.MochiDialogActionRole
import ui.feice.mochi.basic.MochiListTextFieldRow
import ui.feice.mochi.basic.MochiProgressBar
import ui.feice.mochi.basic.MochiSegmentedControl
import ui.feice.mochi.basic.MochiSwitch
import ui.feice.mochi.basic.MochiTextField
import ui.feice.mochi.basic.Text
import ui.feice.mochi.icons.MochiLucideIcon
import ui.feice.mochi.list.MochiListButton
import ui.feice.mochi.list.MochiListIconTile
import ui.feice.mochi.list.MochiListLeadingStyle
import ui.feice.mochi.list.MochiListRow
import ui.feice.mochi.list.MochiListSection
import ui.feice.mochi.navigation.MochiBackButton
import ui.feice.mochi.navigation.MochiCompactTitleScaffold
import ui.feice.mochi.theme.MochiTheme
import java.io.File
import java.util.Locale

@Composable
fun SettingsScreen(
    state: MainUiState,
    onToggleLiquidGlass: (Boolean) -> Unit,
    onSelectGemmaModel: (Gemma4Model) -> Unit,
    onSaveApiKey: (vaultKey: String, value: String) -> Unit,
    onOpenOnnxModels: () -> Unit,
    onOpenSyncSettings: () -> Unit,
    onRunCloudSync: () -> Unit,
    onExportBackup: (onReady: (File) -> Unit) -> Unit,
    onImportBackupUri: (android.net.Uri) -> Unit,
    onSelectUpdateChannel: (UpdateChannel) -> Unit,
    onSaveUpdateMirror: (String) -> Unit,
    onCheckForUpdate: () -> Unit,
    onStartUpdateDownload: () -> Unit,
    onCancelUpdateDownload: () -> Unit,
    onInstallReadyApk: (File) -> Unit,
) {
    val context = LocalContext.current
    val cs = MochiTheme.colorScheme
    var editingVaultKey by remember { mutableStateOf<String?>(null) }
    var editingKeyLabel by remember { mutableStateOf("") }
    var keyDraft by remember { mutableStateOf("") }
    var mirrorDraft by remember(state.updateMirrorUrl) { mutableStateOf(state.updateMirrorUrl) }

    val importPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null) onImportBackupUri(uri)
    }

    val gemmaLabel = remember(state.selectedGemmaModel, state.gemmaCatalog) {
        state.gemmaCatalog.firstOrNull { it.model == state.selectedGemmaModel }?.displayName
            ?: defaultGemmaDisplayName(state.selectedGemmaModel)
    }

    MochiCompactTitleScaffold(title = "设置") {
        MochiListSection(
            header = "安全密钥库",
            footer = if (state.vaultAvailable) {
                "密钥已由系统安全加密保存（AndroidKeyStore AES-256-GCM），云同步与备份均不包含密钥。"
            } else {
                "当前设备暂未启用硬件密钥库，请检查系统锁屏设置。"
            },
        ) {
            MochiListRow(
                title = "Gemini API 密钥",
                subtitle = "默认模型：${state.defaultGeminiModel}",
                value = if (state.geminiKeySaved) "已加密保存" else "未配置",
                chevron = true,
                leadingStyle = MochiListLeadingStyle.Tile,
                leading = {
                    MochiListIconTile(containerColor = cs.primary, contentColor = cs.onPrimary) {
                        MochiLucideIcon("key-round", size = 16.dp)
                    }
                },
                onClick = {
                    editingVaultKey = AndroidKeyStoreVault.KEY_GEMINI_API
                    editingKeyLabel = "Gemini API 密钥"
                    keyDraft = ""
                },
            )
            MochiListRow(
                title = "OpenAI 兼容密钥",
                value = if (state.openaiKeySaved) "已加密保存" else "未配置",
                chevron = true,
                leadingStyle = MochiListLeadingStyle.Tile,
                leading = {
                    MochiListIconTile(containerColor = cs.secondary, contentColor = cs.onSecondary) {
                        MochiLucideIcon("shield-check", size = 16.dp)
                    }
                },
                onClick = {
                    editingVaultKey = AndroidKeyStoreVault.KEY_OPENAI_API
                    editingKeyLabel = "OpenAI 兼容密钥"
                    keyDraft = ""
                },
            )
        }

        MochiListSection(
            header = "端侧多模态模型（Gemma 4 规格）",
            footer = "选择适合本机内存的端侧推理规格，默认推荐 E4B（128K 上下文）。",
        ) {
            Gemma4Model.entries.forEach { model ->
                val spec = state.gemmaCatalog.firstOrNull { it.model == model }
                val title = spec?.displayName ?: defaultGemmaDisplayName(model)
                val subtitle = spec?.let { "${it.totalParams} · 建议内存 ${it.recommendedRamGb}GB · ${it.contextWindowTokens / 1024u}K" }
                    ?: defaultGemmaSubtitle(model)
                MochiListRow(
                    title = title,
                    subtitle = subtitle,
                    checked = state.selectedGemmaModel == model,
                    onClick = { onSelectGemmaModel(model) },
                )
            }
        }

        MochiListSection(header = "识别与版面引擎") {
            MochiListRow(
                title = "ONNX 端侧版面模型",
                subtitle = state.selectedOnnxTier.displayName,
                value = "${state.downloadedOnnxTiers.size}/4 已下载",
                chevron = true,
                leadingStyle = MochiListLeadingStyle.Tile,
                leading = {
                    MochiListIconTile(containerColor = cs.tertiary, contentColor = cs.onTertiary) {
                        MochiLucideIcon("cpu", size = 16.dp)
                    }
                },
                onClick = onOpenOnnxModels,
            )
        }

        MochiListSection(header = "云同步与备份") {
            MochiListRow(
                title = "WebDAV / Supabase 同步",
                value = when (state.syncSettings.activeProvider) {
                    SyncProviderKind.WEB_DAV -> "WebDAV"
                    SyncProviderKind.SUPABASE -> "Supabase"
                    SyncProviderKind.NONE -> "未开启"
                },
                chevron = true,
                onClick = onOpenSyncSettings,
            )
            MochiListButton(text = "立即同步", onClick = onRunCloudSync)
            MochiListButton(
                text = "导出无密钥 ZIP 备份",
                onClick = {
                    onExportBackup { file ->
                        val uri = FileProvider.getUriForFile(
                            context,
                            "${context.packageName}.fileprovider",
                            file,
                        )
                        val share = Intent(Intent.ACTION_SEND).apply {
                            type = "application/zip"
                            putExtra(Intent.EXTRA_STREAM, uri)
                            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        }
                        context.startActivity(Intent.createChooser(share, "分享错题本备份"))
                    }
                },
            )
            MochiListButton(
                text = "导入 ZIP 备份",
                onClick = { importPicker.launch(arrayOf("application/zip", "application/octet-stream")) },
            )
        }

        val stableLabel = stringResource(R.string.update_channel_stable)
        val snapshotLabel = stringResource(R.string.update_channel_snapshot)
        MochiListSection(
            header = stringResource(R.string.update_section_title),
            footer = stringResource(R.string.update_footer),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                MochiSegmentedControl(
                    selectedIndex = if (state.updateChannel == UpdateChannel.STABLE) 0 else 1,
                    onSelect = { idx ->
                        onSelectUpdateChannel(if (idx == 0) UpdateChannel.STABLE else UpdateChannel.SNAPSHOT)
                    },
                    items = persistentListOf(stableLabel, snapshotLabel),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            MochiListTextFieldRow(
                value = mirrorDraft,
                onValueChange = { mirrorDraft = it },
                label = stringResource(R.string.update_mirror_label),
                placeholder = stringResource(R.string.update_mirror_placeholder),
            )
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                MochiButton(
                    onClick = { onSaveUpdateMirror(mirrorDraft) },
                    style = MochiButtonStyle.Tonal,
                    enabled = !state.isDownloadingUpdate,
                    minHeight = 34.dp,
                ) {
                    Text(stringResource(R.string.update_mirror_save))
                }
                MochiButton(
                    onClick = onCheckForUpdate,
                    style = MochiButtonStyle.Filled,
                    enabled = !state.isCheckingUpdate && !state.isDownloadingUpdate,
                    minHeight = 34.dp,
                ) {
                    Text(
                        if (state.isCheckingUpdate) {
                            stringResource(R.string.update_checking)
                        } else {
                            stringResource(R.string.update_check_button)
                        },
                    )
                }
            }

            if (state.updateUpToDate && state.availableUpdate == null && state.updateErrorMessage == null) {
                Text(
                    text = stringResource(R.string.update_up_to_date),
                    style = MochiTheme.textStyles.footnote,
                    color = cs.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                )
            }

            val release = state.availableUpdate
            if (release != null) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val sizeLabel = if (release.sizeBytes > 0L) " · ${formatMb(release.sizeBytes)}" else ""
                    Text(
                        text = stringResource(R.string.update_available_title, release.tag) + sizeLabel,
                        style = MochiTheme.textStyles.subhead,
                        color = cs.onSurface,
                    )
                    val notesSummary = release.notes.trim().lineSequence().take(5).joinToString("\n").take(260)
                    if (notesSummary.isNotEmpty()) {
                        Text(
                            text = notesSummary,
                            style = MochiTheme.textStyles.footnote,
                            color = cs.onSurfaceVariant,
                        )
                    }

                    if (state.isDownloadingUpdate) {
                        MochiProgressBar(progress = (state.updateDownloadPercent / 100f).coerceIn(0f, 1f))
                        val totalText = if (state.updateTotalBytes > 0L) formatMb(state.updateTotalBytes) else "?"
                        Text(
                            text = stringResource(
                                R.string.update_downloading,
                                state.updateDownloadPercent,
                                formatMb(state.updateDownloadedBytes),
                                totalText,
                            ),
                            style = MochiTheme.textStyles.footnote,
                            color = cs.onSurfaceVariant,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.End,
                        ) {
                            MochiButton(
                                onClick = onCancelUpdateDownload,
                                style = MochiButtonStyle.Outlined,
                                minHeight = 34.dp,
                            ) {
                                Text(stringResource(R.string.update_cancel_button))
                            }
                        }
                    } else {
                        val readyApk = state.readyUpdateApkPath?.let { File(it) }?.takeIf { it.exists() }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            if (readyApk != null) {
                                MochiButton(
                                    onClick = { onInstallReadyApk(readyApk) },
                                    style = MochiButtonStyle.Filled,
                                    minHeight = 34.dp,
                                ) {
                                    Text(
                                        if (state.updateNeedsPermission) {
                                            stringResource(R.string.update_grant_permission)
                                        } else {
                                            stringResource(R.string.update_install_button)
                                        },
                                    )
                                }
                            } else {
                                MochiButton(
                                    onClick = onStartUpdateDownload,
                                    style = MochiButtonStyle.Filled,
                                    minHeight = 34.dp,
                                ) {
                                    Text(
                                        if (state.updateErrorMessage != null) {
                                            stringResource(R.string.update_retry_button)
                                        } else {
                                            stringResource(R.string.update_now_button)
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            if (!state.updateStatusMessage.isNullOrBlank()) {
                Text(
                    text = state.updateStatusMessage,
                    style = MochiTheme.textStyles.footnote,
                    color = cs.onSurfaceVariant,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                )
            }
            if (!state.updateErrorMessage.isNullOrBlank()) {
                Text(
                    text = state.updateErrorMessage,
                    style = MochiTheme.textStyles.footnote,
                    color = cs.error,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                )
            }
        }

        MochiListSection(header = "外观与关于") {
            MochiListRow(
                title = "液态玻璃材质",
                subtitle = "Android 13+ 启用 AGSL 实时折射，旧系统自动平滑降级",
                trailing = {
                    MochiSwitch(
                        checked = state.liquidGlassEnabled,
                        onCheckedChange = onToggleLiquidGlass,
                    )
                },
            )
            MochiListRow(title = "当前端侧规格", value = gemmaLabel)
            MochiListRow(title = "应用版本", value = BuildConfig.VERSION_NAME)
            MochiListRow(title = "Rust 核心引擎", value = state.coreVersion)
        }
    }

    MochiDialog(
        visible = editingVaultKey != null,
        onDismissRequest = {
            editingVaultKey = null
            keyDraft = ""
        },
        title = editingKeyLabel,
        message = "留空保存将清除已存储的密钥。",
        actions = persistentListOf(
            MochiDialogAction("取消", MochiDialogActionRole.Cancel),
            MochiDialogAction("加密保存", MochiDialogActionRole.Primary) {
                editingVaultKey?.let { onSaveApiKey(it, keyDraft) }
                keyDraft = ""
            },
        ),
    ) {
        MochiTextField(
            value = keyDraft,
            onValueChange = { keyDraft = it },
            placeholder = "输入 API 密钥",
            secure = true,
            modifier = Modifier.padding(top = 8.dp),
        )
    }
}

@Composable
fun OnnxModelsScreen(
    state: MainUiState,
    onSelectTier: (OnnxLayoutTier) -> Unit,
    onSetSource: (OnnxDownloadSource) -> Unit,
    onDownloadTier: (OnnxLayoutTier) -> Unit,
    onDeleteTier: (OnnxLayoutTier) -> Unit,
    onBack: () -> Unit,
) {
    val sourceIdx = if (state.onnxSource == OnnxDownloadSource.HUGGING_FACE) 0 else 1

    MochiCompactTitleScaffold(
        title = "ONNX 版面模型",
        navigationIcon = { MochiBackButton(onClick = onBack) },
    ) {
        MochiSegmentedControl(
            selectedIndex = sourceIdx,
            onSelect = { onSetSource(if (it == 0) OnnxDownloadSource.HUGGING_FACE else OnnxDownloadSource.HF_MIRROR) },
            items = persistentListOf("Hugging Face", "国内镜像"),
            modifier = Modifier.fillMaxWidth(),
        )

        MochiListSection(
            header = "四档 Apache-2.0 模型",
            footer = "所有模型均通过 HTTPS 按需下载并执行 SHA-256 完整性校验，不会随安装包内置。",
        ) {
            OnnxLayoutTier.entries.forEach { tier ->
                val downloaded = state.downloadedOnnxTiers.contains(tier)
                val progress = state.onnxDownloadProgress[tier]
                Column(modifier = Modifier.fillMaxWidth()) {
                    MochiListRow(
                        title = tier.displayName,
                        subtitle = "${tier.inputSize}×${tier.inputSize} · ${if (downloaded) "已就绪" else "未下载"}",
                        checked = state.selectedOnnxTier == tier,
                        onClick = { onSelectTier(tier) },
                        trailing = {
                            when {
                                progress != null -> Text(
                                    "${(progress * 100).toInt()}%",
                                    style = MochiTheme.textStyles.footnote,
                                )
                                downloaded -> MochiButton(
                                    onClick = { onDeleteTier(tier) },
                                    style = MochiButtonStyle.Text,
                                    colors = ui.feice.mochi.basic.MochiButtonDefaults.colors(MochiButtonStyle.Text).copy(
                                        content = MochiTheme.colorScheme.error,
                                        pressedContainer = MochiTheme.colorScheme.error.copy(alpha = 0.12f),
                                    ),
                                    minHeight = 34.dp,
                                ) { Text("删除") }
                                else -> MochiButton(
                                    onClick = { onDownloadTier(tier) },
                                    style = MochiButtonStyle.Tonal,
                                    minHeight = 34.dp,
                                ) { Text("下载") }
                            }
                        },
                    )
                    if (progress != null) {
                        Row(modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) {
                            MochiProgressBar(progress = progress)
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun SyncSettingsScreen(
    state: MainUiState,
    onSaveWebDav: (url: String, user: String, pass: String, dir: String) -> Unit,
    onSaveSupabase: (url: String, anonKey: String, bucket: String) -> Unit,
    onBack: () -> Unit,
) {
    var providerIdx by remember {
        mutableIntStateOf(if (state.syncSettings.activeProvider == SyncProviderKind.SUPABASE) 1 else 0)
    }
    var davUrl by remember { mutableStateOf(state.syncSettings.webdav?.url.orEmpty()) }
    var davUser by remember { mutableStateOf(state.syncSettings.webdav?.username.orEmpty()) }
    var davPass by remember { mutableStateOf("") }
    var davDir by remember { mutableStateOf(state.syncSettings.webdav?.remoteDir ?: "/mistake-book") }

    var sbUrl by remember { mutableStateOf(state.syncSettings.supabase?.url.orEmpty()) }
    var sbKey by remember { mutableStateOf("") }
    var sbBucket by remember { mutableStateOf(state.syncSettings.supabase?.bucket ?: "mistake-book") }

    MochiCompactTitleScaffold(
        title = "云同步配置",
        navigationIcon = { MochiBackButton(onClick = onBack) },
    ) {
        MochiSegmentedControl(
            selectedIndex = providerIdx,
            onSelect = { providerIdx = it },
            items = persistentListOf("WebDAV", "Supabase"),
            modifier = Modifier.fillMaxWidth(),
        )

        if (providerIdx == 0) {
            MochiListSection(
                header = "WebDAV 服务",
                footer = "非本地或局域网地址强制使用 HTTPS；密码将单独存入系统密钥库。",
            ) {
                MochiListTextFieldRow(value = davUrl, onValueChange = { davUrl = it }, label = "地址", placeholder = "https://dav.example.com")
                MochiListTextFieldRow(value = davUser, onValueChange = { davUser = it }, label = "用户名", placeholder = "账号")
                MochiListTextFieldRow(value = davPass, onValueChange = { davPass = it }, label = "密码", placeholder = "留空保留原密码", secure = true)
                MochiListTextFieldRow(value = davDir, onValueChange = { davDir = it }, label = "目录", placeholder = "/mistake-book")
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                MochiButton(onClick = { onSaveWebDav(davUrl, davUser, davPass, davDir) }) {
                    Text("保存 WebDAV 配置")
                }
            }
        } else {
            MochiListSection(
                header = "Supabase Storage",
                footer = "Anon Key 将加密保存至 AndroidKeyStore。",
            ) {
                MochiListTextFieldRow(value = sbUrl, onValueChange = { sbUrl = it }, label = "项目地址", placeholder = "https://xxx.supabase.co")
                MochiListTextFieldRow(value = sbKey, onValueChange = { sbKey = it }, label = "Anon Key", placeholder = "留空保留原密钥", secure = true)
                MochiListTextFieldRow(value = sbBucket, onValueChange = { sbBucket = it }, label = "存储桶", placeholder = "mistake-book")
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                MochiButton(onClick = { onSaveSupabase(sbUrl, sbKey, sbBucket) }) {
                    Text("保存 Supabase 配置")
                }
            }
        }
    }
}

private fun defaultGemmaDisplayName(model: Gemma4Model): String = when (model) {
    Gemma4Model.E2B -> "Gemma 4 E2B"
    Gemma4Model.E4B -> "Gemma 4 E4B"
    Gemma4Model.SIZE12B -> "Gemma 4 12B"
    Gemma4Model.SIZE26B_MOE -> "Gemma 4 26B A4B (MoE)"
    Gemma4Model.SIZE31B -> "Gemma 4 31B Dense"
}

private fun defaultGemmaSubtitle(model: Gemma4Model): String = when (model) {
    Gemma4Model.E2B -> "有效参数 2B · 128K 上下文 · 轻量手机"
    Gemma4Model.E4B -> "有效参数 4B · 128K 上下文 · 推荐手机"
    Gemma4Model.SIZE12B -> "12B 稠密 · 256K 上下文 · 平板推荐"
    Gemma4Model.SIZE26B_MOE -> "26B MoE / 4B 激活 · 256K 上下文"
    Gemma4Model.SIZE31B -> "31B 稠密 · 256K 上下文 · 旗舰设备"
}

private fun formatMb(bytes: Long): String =
    String.format(Locale.US, "%.1f MB", bytes.coerceAtLeast(0L) / (1024.0 * 1024.0))

package com.local.mistakebook.nativeapp.ui

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.local.mistakebook.nativeapp.state.CaptureItemStatus
import com.local.mistakebook.nativeapp.state.CaptureQueueItem
import com.local.mistakebook.nativeapp.state.MainUiState
import ui.feice.mochi.basic.MochiBarIconButton
import ui.feice.mochi.basic.MochiButton
import ui.feice.mochi.basic.MochiButtonStyle
import ui.feice.mochi.basic.MochiEmptyState
import ui.feice.mochi.basic.MochiProgressBar
import ui.feice.mochi.basic.Text
import ui.feice.mochi.icons.MochiLucideIcon
import ui.feice.mochi.list.MochiListButton
import ui.feice.mochi.list.MochiListCard
import ui.feice.mochi.list.MochiListIconTile
import ui.feice.mochi.list.MochiListLeadingStyle
import ui.feice.mochi.list.MochiListRow
import ui.feice.mochi.list.MochiListSection
import ui.feice.mochi.list.mochiListDivider
import ui.feice.mochi.list.mochiListSection
import ui.feice.mochi.list.rows
import ui.feice.mochi.navigation.MochiLazyLargeTitleScaffold
import ui.feice.mochi.theme.MochiTheme

@Composable
fun CaptureScreen(
    state: MainUiState,
    onEnqueueUris: (List<android.net.Uri>) -> Unit,
    onRecognize: () -> Unit,
    onOpenBBoxEditor: (String) -> Unit,
    onOpenMaskEraser: (String) -> Unit,
    onCommitPage: (String) -> Unit,
    onRemovePage: (String) -> Unit,
    onClearQueue: () -> Unit,
) {
    val photoPicker = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.PickMultipleVisualMedia(maxItems = 12),
    ) { uris ->
        if (uris.isNotEmpty()) onEnqueueUris(uris)
    }

    val cs = MochiTheme.colorScheme
    val launchPicker = {
        photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
    }

    MochiLazyLargeTitleScaffold(
        title = "拍题",
        actions = {
            MochiBarIconButton(
                onClick = launchPicker,
                navId = "capture.add",
                contentKey = "image-plus",
            ) {
                MochiLucideIcon("image-plus", contentDescription = "从相册选择")
            }
        },
    ) {
        item(key = "capture-actions") {
            MochiListCard {
                Column(
                    modifier = Modifier
                        .mochiListDivider(16.dp)
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        text = if (state.downloadedOnnxTiers.contains(state.selectedOnnxTier)) {
                            "端侧版面引擎已就绪：${state.selectedOnnxTier.displayName}"
                        } else {
                            "离线中文识题已就绪，可在设置中按需下载版面增强模型"
                        },
                        style = MochiTheme.textStyles.subhead,
                        color = cs.onSurfaceVariant,
                    )
                    if (state.isRecognizing) {
                        val progress = if (state.recognizeTotal > 0) {
                            state.recognizeCurrent.toFloat() / state.recognizeTotal.toFloat()
                        } else {
                            0f
                        }
                        MochiProgressBar(progress = progress)
                        Text(
                            text = "正在识别 ${state.recognizeCurrent} / ${state.recognizeTotal} 页",
                            style = MochiTheme.textStyles.footnote,
                            color = cs.onSurfaceVariant,
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        MochiButton(onClick = launchPicker) {
                            Text("从相册选择")
                        }
                        MochiButton(
                            onClick = onRecognize,
                            style = MochiButtonStyle.Tonal,
                            enabled = state.captureQueue.isNotEmpty() && !state.isRecognizing,
                        ) {
                            Text("开始识别")
                        }
                    }
                }
            }
        }

        if (state.captureQueue.isEmpty()) {
            item(key = "capture-empty") {
                MochiEmptyState(
                    title = "暂无待处理图片",
                    message = "点击「从相册选择」，或从其他应用分享题目图片至此。",
                    icon = { MochiLucideIcon("scan-text", size = 48.dp) },
                )
            }
        } else {
            mochiListSection(key = "capture-queue", header = "待处理页面（${state.captureQueue.size}）") {
                rows(state.captureQueue, key = { it.id }) { item ->
                    CaptureQueueRow(
                        item = item,
                        onOpenBBoxEditor = { onOpenBBoxEditor(item.id) },
                        onOpenMaskEraser = { onOpenMaskEraser(item.id) },
                        onCommit = { onCommitPage(item.id) },
                        onRemove = { onRemovePage(item.id) },
                    )
                }
            }

            item(key = "capture-clear") {
                MochiListSection {
                    MochiListButton(
                        text = "清空队列",
                        onClick = onClearQueue,
                        destructive = true,
                        centered = true,
                    )
                }
            }
        }
    }
}

@Composable
private fun CaptureQueueRow(
    item: CaptureQueueItem,
    onOpenBBoxEditor: () -> Unit,
    onOpenMaskEraser: () -> Unit,
    onCommit: () -> Unit,
    onRemove: () -> Unit,
) {
    val cs = MochiTheme.colorScheme
    val statusText = when (item.status) {
        CaptureItemStatus.QUEUED -> "待识别"
        CaptureItemStatus.PROCESSING -> "识别中"
        CaptureItemStatus.READY -> "${item.boxes.size} 个选框 · ${item.ocrResult?.durationMs ?: 0}ms"
        CaptureItemStatus.ERROR -> item.errorMessage ?: "识别失败"
    }
    Column {
        MochiListRow(
            title = item.displayName,
            subtitle = statusText,
            loading = item.status == CaptureItemStatus.PROCESSING,
            leadingStyle = MochiListLeadingStyle.Tile,
            leading = {
                MochiListIconTile(containerColor = cs.primaryContainer, contentColor = cs.onPrimaryContainer) {
                    MochiLucideIcon("file-image", size = 16.dp)
                }
            },
            trailing = {
                MochiButton(
                    onClick = if (item.status == CaptureItemStatus.READY) onCommit else onRemove,
                    style = if (item.status == CaptureItemStatus.READY) MochiButtonStyle.Filled else MochiButtonStyle.Text,
                    minHeight = 34.dp,
                ) {
                    Text(if (item.status == CaptureItemStatus.READY) "入库" else "移除")
                }
            },
            onClick = onOpenBBoxEditor,
        )
        if (item.status == CaptureItemStatus.READY) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                MochiButton(onClick = onOpenBBoxEditor, style = MochiButtonStyle.Tonal, minHeight = 34.dp) {
                    Text("框选裁剪")
                }
                MochiButton(onClick = onOpenMaskEraser, style = MochiButtonStyle.Outlined, minHeight = 34.dp) {
                    Text("笔迹擦除 (${item.eraserStrokes.size})")
                }
            }
        }
    }
}

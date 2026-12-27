package com.local.mistakebook.nativeapp.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.local.mistakebook.core.MistakeQuestion
import com.local.mistakebook.nativeapp.render.MathIslandView
import com.local.mistakebook.nativeapp.render.VectorPdfPrintAdapter
import kotlinx.collections.immutable.persistentListOf
import ui.feice.mochi.basic.MochiBarButton
import ui.feice.mochi.basic.MochiDialog
import ui.feice.mochi.basic.MochiDialogAction
import ui.feice.mochi.basic.MochiDialogActionRole
import ui.feice.mochi.basic.MochiListTextFieldRow
import ui.feice.mochi.basic.MochiSheet
import ui.feice.mochi.basic.MochiSheetContent
import ui.feice.mochi.basic.MochiSheetHeader
import ui.feice.mochi.basic.MochiTextField
import ui.feice.mochi.basic.Text
import ui.feice.mochi.basic.rememberMochiSheetState
import ui.feice.mochi.list.MochiListButton
import ui.feice.mochi.list.MochiListSection
import ui.feice.mochi.navigation.MochiBackButton
import ui.feice.mochi.navigation.MochiCompactTitleScaffold
import ui.feice.mochi.theme.MochiMaterials
import ui.feice.mochi.theme.MochiMaterialsScope
import ui.feice.mochi.theme.MochiTheme

@Composable
fun QuestionDetailScreen(
    question: MistakeQuestion,
    onSaveMetadata: (subject: String, note: String, tagsCsv: String) -> Unit,
    onDelete: () -> Unit,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val editSheet = rememberMochiSheetState()
    var showDeleteDialog by remember { mutableStateOf(false) }
    var subjectDraft by remember(question.id) { mutableStateOf(question.subject) }
    var tagsDraft by remember(question.id) { mutableStateOf(question.tags.joinToString(", ")) }
    var noteDraft by remember(question.id) { mutableStateOf(question.userNote.orEmpty()) }
    val dark = MochiTheme.colorScheme.isDark || isSystemInDarkTheme()
    val smilesList = remember(question.figures) {
        question.figures.mapNotNull { it.smiles?.takeIf { s -> s.isNotBlank() } }
    }

    // Wrap WebView screen in solid MochiMaterialsScope to prevent offscreen glass layer issues on Vulkan devices.
    MochiMaterialsScope(MochiMaterials()) {
        MochiCompactTitleScaffold(
            title = question.subject,
            navigationIcon = { MochiBackButton(onClick = onBack) },
            actions = {
                MochiBarButton(
                    text = "编辑",
                    onClick = { editSheet.show() },
                    navId = "detail.edit",
                )
            },
        ) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                MochiListSection(header = "题目内容（离线公式渲染）") {
                    Column(modifier = Modifier.padding(14.dp)) {
                        MathIslandView(
                            markdownContent = question.markdownContent.ifBlank { "暂无识别文本" },
                            smilesList = smilesList,
                            darkTheme = dark,
                        )
                    }
                }

                if (!question.userNote.isNullOrBlank()) {
                    MochiListSection(header = "个人笔记") {
                        Text(
                            text = question.userNote.orEmpty(),
                            style = MochiTheme.textStyles.body,
                            color = MochiTheme.colorScheme.onSurface,
                            modifier = Modifier.padding(16.dp),
                        )
                    }
                }

                MochiListSection(header = "操作") {
                    MochiListButton(
                        text = "导出单题 PDF 打印",
                        onClick = {
                            VectorPdfPrintAdapter.launchPrintJob(
                                context,
                                "错题_${question.subject}",
                                listOf(question),
                            )
                        },
                    )
                    MochiListButton(
                        text = "删除此题",
                        onClick = { showDeleteDialog = true },
                        destructive = true,
                    )
                }
            }
        }
    }

    MochiSheet(state = editSheet) {
        MochiSheetHeader(
            title = "编辑题目信息",
            actions = {
                MochiBarButton(
                    text = "保存",
                    onClick = {
                        onSaveMetadata(subjectDraft, noteDraft, tagsDraft)
                        editSheet.hide()
                    },
                )
            },
        )
        MochiSheetContent {
            MochiListSection {
                MochiListTextFieldRow(
                    value = subjectDraft,
                    onValueChange = { subjectDraft = it },
                    label = "学科",
                    placeholder = "例如：数学 / 化学",
                )
                MochiListTextFieldRow(
                    value = tagsDraft,
                    onValueChange = { tagsDraft = it },
                    label = "标签",
                    placeholder = "逗号分隔",
                )
            }
            MochiTextField(
                value = noteDraft,
                onValueChange = { noteDraft = it },
                placeholder = "填写错因或解题思路…",
                singleLine = false,
                maxLines = 6,
            )
        }
    }

    MochiDialog(
        visible = showDeleteDialog,
        onDismissRequest = { showDeleteDialog = false },
        title = "删除这道错题？",
        message = "删除后会移出当前题库列表。",
        actions = persistentListOf(
            MochiDialogAction("取消", MochiDialogActionRole.Cancel),
            MochiDialogAction("删除", MochiDialogActionRole.Destructive) {
                onDelete()
                onBack()
            },
        ),
    )
}

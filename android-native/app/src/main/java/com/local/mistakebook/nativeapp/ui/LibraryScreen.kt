package com.local.mistakebook.nativeapp.ui

import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.local.mistakebook.nativeapp.render.VectorPdfPrintAdapter
import com.local.mistakebook.nativeapp.state.MainUiState
import kotlinx.collections.immutable.persistentListOf
import ui.feice.mochi.basic.MochiBarButton
import ui.feice.mochi.basic.MochiBarIconDropdown
import ui.feice.mochi.basic.MochiDialog
import ui.feice.mochi.basic.MochiDialogAction
import ui.feice.mochi.basic.MochiDialogActionRole
import ui.feice.mochi.basic.MochiEmptyState
import ui.feice.mochi.basic.MochiItem
import ui.feice.mochi.basic.MochiPageMenuHost
import ui.feice.mochi.basic.MochiSearchBar
import ui.feice.mochi.basic.MochiTextField
import ui.feice.mochi.icons.MochiLucideIcon
import ui.feice.mochi.list.MochiListIconTile
import ui.feice.mochi.list.MochiListLeadingStyle
import ui.feice.mochi.list.MochiListRow
import ui.feice.mochi.list.mochiListSection
import ui.feice.mochi.list.rows
import ui.feice.mochi.navigation.MochiLazyLargeTitleScaffold
import ui.feice.mochi.theme.MochiTheme

@Composable
fun LibraryScreen(
    state: MainUiState,
    onQueryChange: (String) -> Unit,
    onSelectFolder: (String?) -> Unit,
    onToggleMultiSelect: () -> Unit,
    onToggleQuestionSelect: (String) -> Unit,
    onCreateFolder: (String) -> Unit,
    onOpenQuestion: (String) -> Unit,
    onRefresh: suspend () -> Unit,
) {
    val context = LocalContext.current
    val cs = MochiTheme.colorScheme
    var menuOpen by remember { mutableStateOf(false) }
    var showNewFolderDialog by remember { mutableStateOf(false) }
    var newFolderName by remember { mutableStateOf("") }

    val filtered = remember(state.questions, state.libraryQuery, state.selectedFolderId) {
        val q = state.libraryQuery.trim().lowercase()
        state.questions.filter { item ->
            val matchFolder = state.selectedFolderId == null || item.folderId == state.selectedFolderId
            val matchQuery = q.isEmpty() ||
                item.markdownContent.lowercase().contains(q) ||
                item.subject.lowercase().contains(q) ||
                item.tags.any { it.lowercase().contains(q) }
            matchFolder && matchQuery
        }
    }

    val folderNameMap = remember(state.folders) {
        state.folders.associate { it.id to it.name }
    }

    MochiPageMenuHost {
        MochiLazyLargeTitleScaffold(
            title = "题库",
            subtitle = "共 ${filtered.size} 题",
            searchBar = {
                MochiSearchBar(
                    query = state.libraryQuery,
                    onQueryChange = onQueryChange,
                    placeholder = "搜索题目、学科或标签",
                )
            },
            actions = {
                if (state.isMultiSelect) {
                    MochiBarButton(
                        text = if (state.selectedQuestionIds.isEmpty()) "完成" else "打印(${state.selectedQuestionIds.size})",
                        onClick = {
                            if (state.selectedQuestionIds.isNotEmpty()) {
                                val selected = state.questions.filter { it.id in state.selectedQuestionIds }
                                VectorPdfPrintAdapter.launchPrintJob(context, "错题本导出", selected)
                            }
                            onToggleMultiSelect()
                        },
                        navId = "library.primary",
                    )
                } else {
                    MochiBarIconDropdown(
                        expanded = menuOpen,
                        onExpandedChange = { menuOpen = it },
                        items = persistentListOf(
                            MochiItem(
                                label = "新建文件夹",
                                icon = { tint -> MochiLucideIcon("folder-plus", tint = tint) },
                            ),
                            MochiItem(
                                label = "多选并打印 PDF",
                                icon = { tint -> MochiLucideIcon("printer", tint = tint) },
                            ),
                        ),
                        onItemClick = { index ->
                            menuOpen = false
                            when (index) {
                                0 -> showNewFolderDialog = true
                                1 -> onToggleMultiSelect()
                            }
                        },
                        navId = "library.more",
                        contentKey = "ellipsis",
                    ) {
                        MochiLucideIcon("ellipsis", contentDescription = "更多操作")
                    }
                }
            },
            onRefresh = onRefresh,
        ) {
            if (state.folders.isNotEmpty()) {
                mochiListSection(key = "library-folders", header = "文件夹") {
                    row(key = "all") {
                        MochiListRow(
                            title = "全部题目",
                            value = "${state.questions.size}",
                            checked = state.selectedFolderId == null,
                            onClick = { onSelectFolder(null) },
                            leading = { MochiLucideIcon("layers") },
                        )
                    }
                    rows(state.folders, key = { it.id }) { folder ->
                        val count = state.questions.count { it.folderId == folder.id }
                        MochiListRow(
                            title = folder.name,
                            value = "$count",
                            checked = state.selectedFolderId == folder.id,
                            onClick = { onSelectFolder(folder.id) },
                            leading = { MochiLucideIcon("folder") },
                        )
                    }
                }
            }

            if (filtered.isEmpty()) {
                item(key = "library-empty") {
                    MochiEmptyState(
                        title = "还没有匹配的错题",
                        message = "去「拍题」页导入试卷照片，或清空搜索条件。",
                        icon = { MochiLucideIcon("book-open", size = 48.dp) },
                    )
                }
            } else {
                mochiListSection(key = "library-items", header = "错题列表") {
                    rows(filtered, key = { it.id }) { question ->
                        val preview = question.markdownContent.lineSequence().firstOrNull().orEmpty().ifBlank { "未命名题目" }
                        val folderLabel = question.folderId?.let { folderNameMap[it] } ?: question.subject
                        val isSelected = question.id in state.selectedQuestionIds
                        MochiListRow(
                            title = preview,
                            subtitle = buildString {
                                append(question.subject)
                                if (question.tags.isNotEmpty()) {
                                    append(" · ")
                                    append(question.tags.take(2).joinToString("、"))
                                }
                            },
                            value = folderLabel,
                            checked = state.isMultiSelect && isSelected,
                            chevron = !state.isMultiSelect,
                            leadingStyle = MochiListLeadingStyle.Tile,
                            leading = {
                                MochiListIconTile(
                                    containerColor = if (isSelected && state.isMultiSelect) cs.primary else cs.secondaryContainer,
                                    contentColor = if (isSelected && state.isMultiSelect) cs.onPrimary else cs.onSecondaryContainer,
                                ) {
                                    MochiLucideIcon("file-text", size = 16.dp)
                                }
                            },
                            onClick = {
                                if (state.isMultiSelect) {
                                    onToggleQuestionSelect(question.id)
                                } else {
                                    onOpenQuestion(question.id)
                                }
                            },
                        )
                    }
                }
            }
        }
    }

    MochiDialog(
        visible = showNewFolderDialog,
        onDismissRequest = {
            showNewFolderDialog = false
            newFolderName = ""
        },
        title = "新建文件夹",
        actions = persistentListOf(
            MochiDialogAction("取消", MochiDialogActionRole.Cancel),
            MochiDialogAction("创建", MochiDialogActionRole.Primary) {
                onCreateFolder(newFolderName)
                newFolderName = ""
            },
        ),
    ) {
        MochiTextField(
            value = newFolderName,
            onValueChange = { newFolderName = it },
            placeholder = "例如：高数期末错题",
            modifier = Modifier.padding(top = 8.dp),
        )
    }
}

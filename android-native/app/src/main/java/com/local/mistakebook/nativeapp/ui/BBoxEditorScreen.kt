package com.local.mistakebook.nativeapp.ui

import android.view.MotionEvent
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInteropFilter
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlinx.collections.immutable.persistentListOf
import ui.feice.mochi.basic.MochiBarButton
import ui.feice.mochi.basic.MochiButton
import ui.feice.mochi.basic.MochiButtonStyle
import ui.feice.mochi.basic.MochiSegmentedControl
import ui.feice.mochi.basic.Text
import ui.feice.mochi.navigation.MochiBackButton
import ui.feice.mochi.navigation.MochiCompactTitleScaffold
import ui.feice.mochi.theme.MochiTheme
import com.local.mistakebook.nativeapp.state.BoxKind
import com.local.mistakebook.nativeapp.state.EditableBox
import kotlin.math.hypot

/**
 * 120Hz Compose Canvas bounding-box editor with stylus palm rejection (MotionEvent.TOOL_TYPE_STYLUS).
 * Supports dragging box interiors and resizing corner handles in normalized 0..1 coordinates.
 */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun BBoxEditorScreen(
    initialBoxes: List<EditableBox>,
    onSave: (List<EditableBox>) -> Unit,
    onBack: () -> Unit,
) {
    val boxes = remember(initialBoxes) {
        mutableStateListOf<EditableBox>().apply { addAll(initialBoxes) }
    }
    var selectedMode by remember { mutableIntStateOf(0) } // 0 = Question, 1 = Figure
    var activeBoxIndex by remember { mutableStateOf<Int?>(null) }
    var activeHandle by remember { mutableStateOf<DragHandle>(DragHandle.MOVE) }
    var lastPointer by remember { mutableStateOf(Offset.Zero) }
    var canvasSize by remember { mutableStateOf(IntSize(1, 1)) }
    var stylusActive by remember { mutableStateOf(false) }

    val primaryColor = MochiTheme.colorScheme.primary
    val figureColor = MochiTheme.colorScheme.tertiary

    MochiCompactTitleScaffold(
        title = "框选裁剪",
        navigationIcon = { MochiBackButton(onClick = onBack) },
        actions = {
            MochiBarButton(
                text = "保存",
                onClick = {
                    onSave(boxes.toList())
                    onBack()
                },
                navId = "bbox.save",
            )
        },
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            MochiSegmentedControl(
                selectedIndex = selectedMode,
                onSelect = { selectedMode = it },
                items = persistentListOf("题目框", "插图框"),
                modifier = Modifier.fillMaxWidth(),
            )

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(380.dp)
                    .background(MochiTheme.colorScheme.surfaceContainerHigh)
                    .padding(4.dp),
            ) {
                Canvas(
                    modifier = Modifier
                        .fillMaxSize()
                        .onSizeChanged { canvasSize = it }
                        .pointerInteropFilter { event ->
                            val isStylus = event.getToolType(0) == MotionEvent.TOOL_TYPE_STYLUS
                            val w = canvasSize.width.toFloat().coerceAtLeast(1f)
                            val h = canvasSize.height.toFloat().coerceAtLeast(1f)
                            val nx = (event.x / w).coerceIn(0f, 1f)
                            val ny = (event.y / h).coerceIn(0f, 1f)

                            when (event.actionMasked) {
                                MotionEvent.ACTION_DOWN -> {
                                    // Palm rejection: ignore stray finger touches while stylus is actively editing.
                                    if (!isStylus && stylusActive) return@pointerInteropFilter false
                                    if (isStylus) stylusActive = true
                                    val hit = hitTestBox(boxes, nx, ny)
                                    activeBoxIndex = hit?.first
                                    activeHandle = hit?.second ?: DragHandle.MOVE
                                    lastPointer = Offset(nx, ny)
                                    hit != null
                                }
                                MotionEvent.ACTION_MOVE -> {
                                    val idx = activeBoxIndex ?: return@pointerInteropFilter false
                                    if (!isStylus && stylusActive) return@pointerInteropFilter false
                                    val dx = nx - lastPointer.x
                                    val dy = ny - lastPointer.y
                                    lastPointer = Offset(nx, ny)
                                    if (idx in boxes.indices) {
                                        boxes[idx] = applyDrag(boxes[idx], activeHandle, dx, dy)
                                    }
                                    true
                                }
                                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                                    if (isStylus) stylusActive = false
                                    activeBoxIndex = null
                                    true
                                }
                                else -> false
                            }
                        },
                ) {
                    val w = size.width
                    val h = size.height
                    for ((index, box) in boxes.withIndex()) {
                        val color = if (box.kind == BoxKind.QUESTION) primaryColor else figureColor
                        val left = box.xmin * w
                        val top = box.ymin * h
                        val right = box.xmax * w
                        val bottom = box.ymax * h
                        val isSelected = index == activeBoxIndex

                        drawRect(
                            color = color.copy(alpha = if (isSelected) 0.22f else 0.12f),
                            topLeft = Offset(left, top),
                            size = Size((right - left).coerceAtLeast(1f), (bottom - top).coerceAtLeast(1f)),
                        )
                        drawRect(
                            color = color,
                            topLeft = Offset(left, top),
                            size = Size((right - left).coerceAtLeast(1f), (bottom - top).coerceAtLeast(1f)),
                            style = Stroke(width = if (isSelected) 5f else 3f),
                        )
                        val handleRadius = if (isSelected) 12f else 9f
                        drawCircle(color, handleRadius, Offset(left, top))
                        drawCircle(color, handleRadius, Offset(right, top))
                        drawCircle(color, handleRadius, Offset(left, bottom))
                        drawCircle(color, handleRadius, Offset(right, bottom))
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                MochiButton(
                    onClick = {
                        val kind = if (selectedMode == 0) BoxKind.QUESTION else BoxKind.FIGURE
                        boxes.add(
                            EditableBox(
                                kind = kind,
                                ymin = 0.2f,
                                xmin = 0.15f,
                                ymax = 0.55f,
                                xmax = 0.85f,
                                label = if (kind == BoxKind.QUESTION) "Q${boxes.size + 1}" else "FIG",
                            ),
                        )
                    },
                    style = MochiButtonStyle.Tonal,
                ) {
                    Text("新增选框")
                }
                MochiButton(
                    onClick = {
                        if (boxes.isNotEmpty()) boxes.removeAt(boxes.lastIndex)
                    },
                    style = MochiButtonStyle.Outlined,
                    enabled = boxes.isNotEmpty(),
                ) {
                    Text("移除末尾")
                }
            }

            Text(
                text = "支持手写笔防误触：拖动角点缩放，拖动框内平移。",
                style = MochiTheme.textStyles.footnote,
                color = MochiTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

private enum class DragHandle { MOVE, TL, TR, BL, BR }

private fun hitTestBox(boxes: List<EditableBox>, x: Float, y: Float): Pair<Int, DragHandle>? {
    val handleTol = 0.06f
    for (i in boxes.lastIndex downTo 0) {
        val b = boxes[i]
        if (hypot(x - b.xmin, y - b.ymin) <= handleTol) return i to DragHandle.TL
        if (hypot(x - b.xmax, y - b.ymin) <= handleTol) return i to DragHandle.TR
        if (hypot(x - b.xmin, y - b.ymax) <= handleTol) return i to DragHandle.BL
        if (hypot(x - b.xmax, y - b.ymax) <= handleTol) return i to DragHandle.BR
        if (x in b.xmin..b.xmax && y in b.ymin..b.ymax) return i to DragHandle.MOVE
    }
    return null
}

private fun applyDrag(box: EditableBox, handle: DragHandle, dx: Float, dy: Float): EditableBox {
    val minSize = 0.06f
    return when (handle) {
        DragHandle.MOVE -> {
            val w = box.xmax - box.xmin
            val h = box.ymax - box.ymin
            val nx = (box.xmin + dx).coerceIn(0f, 1f - w)
            val ny = (box.ymin + dy).coerceIn(0f, 1f - h)
            box.copy(xmin = nx, ymin = ny, xmax = nx + w, ymax = ny + h)
        }
        DragHandle.TL -> box.copy(
            xmin = (box.xmin + dx).coerceIn(0f, box.xmax - minSize),
            ymin = (box.ymin + dy).coerceIn(0f, box.ymax - minSize),
        )
        DragHandle.TR -> box.copy(
            xmax = (box.xmax + dx).coerceIn(box.xmin + minSize, 1f),
            ymin = (box.ymin + dy).coerceIn(0f, box.ymax - minSize),
        )
        DragHandle.BL -> box.copy(
            xmin = (box.xmin + dx).coerceIn(0f, box.xmax - minSize),
            ymax = (box.ymax + dy).coerceIn(box.ymin + minSize, 1f),
        )
        DragHandle.BR -> box.copy(
            xmax = (box.xmax + dx).coerceIn(box.xmin + minSize, 1f),
            ymax = (box.ymax + dy).coerceIn(box.ymin + minSize, 1f),
        )
    }
}

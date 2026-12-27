package com.local.mistakebook.nativeapp.ui

import android.view.MotionEvent
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInteropFilter
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import com.local.mistakebook.nativeapp.state.VectorStroke
import ui.feice.mochi.basic.MochiBarButton
import ui.feice.mochi.basic.MochiButton
import ui.feice.mochi.basic.MochiButtonStyle
import ui.feice.mochi.basic.Text
import ui.feice.mochi.list.MochiListSection
import ui.feice.mochi.list.MochiListSliderRow
import ui.feice.mochi.navigation.MochiBackButton
import ui.feice.mochi.navigation.MochiCompactTitleScaffold
import ui.feice.mochi.theme.MochiTheme
import kotlin.math.roundToInt

/**
 * Vector mask eraser recording smooth handwriting-removal strokes with stylus palm rejection.
 */
@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun MaskEraserScreen(
    initialStrokes: List<VectorStroke>,
    onSave: (List<VectorStroke>) -> Unit,
    onBack: () -> Unit,
) {
    val strokes = remember(initialStrokes) {
        mutableStateListOf<VectorStroke>().apply { addAll(initialStrokes) }
    }
    var currentPoints by remember { mutableStateOf<List<Pair<Float, Float>>>(emptyList()) }
    var brushRadius by remember { mutableFloatStateOf(0.03f) }
    var canvasSize by remember { mutableStateOf(IntSize(1, 1)) }
    var stylusActive by remember { mutableStateOf(false) }

    MochiCompactTitleScaffold(
        title = "手写笔迹擦除",
        navigationIcon = { MochiBackButton(onClick = onBack) },
        actions = {
            MochiBarButton(
                text = "完成",
                onClick = {
                    onSave(strokes.toList())
                    onBack()
                },
                navId = "eraser.save",
            )
        },
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(360.dp)
                    .background(Color.White),
            ) {
                Canvas(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(360.dp)
                        .onSizeChanged { canvasSize = it }
                        .pointerInteropFilter { event ->
                            val isStylus = event.getToolType(0) == MotionEvent.TOOL_TYPE_STYLUS
                            val w = canvasSize.width.toFloat().coerceAtLeast(1f)
                            val h = canvasSize.height.toFloat().coerceAtLeast(1f)
                            val nx = (event.x / w).coerceIn(0f, 1f)
                            val ny = (event.y / h).coerceIn(0f, 1f)

                            when (event.actionMasked) {
                                MotionEvent.ACTION_DOWN -> {
                                    if (!isStylus && stylusActive) return@pointerInteropFilter false
                                    if (isStylus) stylusActive = true
                                    currentPoints = listOf(nx to ny)
                                    true
                                }
                                MotionEvent.ACTION_MOVE -> {
                                    if (!isStylus && stylusActive) return@pointerInteropFilter false
                                    currentPoints = currentPoints + (nx to ny)
                                    true
                                }
                                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                                    if (isStylus) stylusActive = false
                                    if (currentPoints.isNotEmpty()) {
                                        strokes.add(VectorStroke(points = currentPoints, radiusFraction = brushRadius))
                                        currentPoints = emptyList()
                                    }
                                    true
                                }
                                else -> false
                            }
                        },
                ) {
                    val w = size.width
                    val h = size.height
                    val minSide = minOf(w, h)
                    val guideColor = Color(0xFFE5E5EA)
                    for (step in 1..4) {
                        val y = h * step / 5f
                        drawLine(guideColor, Offset(0f, y), Offset(w, y), strokeWidth = 1f)
                    }
                    fun drawStroke(pts: List<Pair<Float, Float>>, radiusFrac: Float) {
                        if (pts.isEmpty()) return
                        val path = Path().apply {
                            moveTo(pts.first().first * w, pts.first().second * h)
                            for (i in 1 until pts.size) {
                                lineTo(pts[i].first * w, pts[i].second * h)
                            }
                        }
                        drawPath(
                            path = path,
                            color = Color(0x9934C759),
                            style = Stroke(
                                width = (radiusFrac * minSide * 2f).coerceAtLeast(6f),
                                cap = StrokeCap.Round,
                                join = StrokeJoin.Round,
                            ),
                        )
                    }
                    for (stroke in strokes) {
                        drawStroke(stroke.points, stroke.radiusFraction)
                    }
                    drawStroke(currentPoints, brushRadius)
                }
            }

            MochiListSection(header = "橡皮擦粗细") {
                MochiListSliderRow(
                    value = brushRadius,
                    onValueChange = { brushRadius = it },
                    valueRange = 0.01f..0.08f,
                    title = "笔刷半径",
                    valueText = "${(brushRadius * 1000).roundToInt()} ‰",
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                MochiButton(
                    onClick = { if (strokes.isNotEmpty()) strokes.removeAt(strokes.lastIndex) },
                    style = MochiButtonStyle.Tonal,
                    enabled = strokes.isNotEmpty(),
                ) {
                    Text("撤销上一笔")
                }
                MochiButton(
                    onClick = { strokes.clear() },
                    style = MochiButtonStyle.Outlined,
                    enabled = strokes.isNotEmpty(),
                ) {
                    Text("清空擦除轨迹")
                }
            }

            Text(
                text = "当前已记录 ${strokes.size} 条矢量擦除轨迹，导出裁剪时将自动覆盖手写笔迹。",
                style = MochiTheme.textStyles.footnote,
                color = MochiTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

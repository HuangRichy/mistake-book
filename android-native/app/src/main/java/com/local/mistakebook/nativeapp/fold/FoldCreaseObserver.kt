package com.local.mistakebook.nativeapp.fold

import android.app.Activity
import android.graphics.Rect
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

enum class FoldPosture {
    FLAT,
    HALF_OPENED_BOOK,
    HALF_OPENED_TABLETOP,
}

data class FoldCreaseState(
    val posture: FoldPosture = FoldPosture.FLAT,
    val isSeparating: Boolean = false,
    val creaseBoundsPx: Rect? = null,
    val isVerticalCrease: Boolean = false,
)

/**
 * Observes Jetpack WindowManager FoldingFeature updates for real hinge/crease avoidance
 * on foldables and dual-screen Android devices.
 */
object FoldCreaseObserver {

    fun observe(activity: Activity): Flow<FoldCreaseState> =
        WindowInfoTracker.getOrCreate(activity)
            .windowLayoutInfo(activity)
            .map { layoutInfo ->
                val feature = layoutInfo.displayFeatures
                    .filterIsInstance<FoldingFeature>()
                    .firstOrNull()
                if (feature == null) {
                    FoldCreaseState()
                } else {
                    val isVertical = feature.orientation == FoldingFeature.Orientation.VERTICAL
                    val posture = when {
                        feature.state == FoldingFeature.State.HALF_OPENED && isVertical ->
                            FoldPosture.HALF_OPENED_BOOK
                        feature.state == FoldingFeature.State.HALF_OPENED && !isVertical ->
                            FoldPosture.HALF_OPENED_TABLETOP
                        else -> FoldPosture.FLAT
                    }
                    FoldCreaseState(
                        posture = posture,
                        isSeparating = feature.isSeparating,
                        creaseBoundsPx = Rect(feature.bounds),
                        isVerticalCrease = isVertical,
                    )
                }
            }
            .distinctUntilChanged()
}

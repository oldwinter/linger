package dev.oldwinter.lingerx.ui.theme

import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf

/** Physical hinge rectangle expressed in window-local dp coordinates. */
@Immutable
data class HingeBoundsDp(
    val leftDp: Float,
    val topDp: Float,
    val rightDp: Float,
    val bottomDp: Float,
) {
    val widthDp: Float get() = (rightDp - leftDp).coerceAtLeast(0f)
    val heightDp: Float get() = (bottomDp - topDp).coerceAtLeast(0f)
}

/** High-level adaptive foldable and large-screen posture exposed via [LocalDisplayPosture]. */
@Immutable
sealed interface DisplayPostureState {
    /** Standard phone, compact cover display, or flat narrow split-screen window. */
    data object Normal : DisplayPostureState

    /** Half-opened or separating vertical hinge: side-by-side panes avoiding the center fold. */
    @Immutable
    data class BookPosture(val hingeBoundsDp: HingeBoundsDp) : DisplayPostureState

    /** Half-opened horizontal hinge: upper display for content/preview, lower deck for touch controls. */
    @Immutable
    data class TabletopPosture(val hingeBoundsDp: HingeBoundsDp) : DisplayPostureState

    /** Flat unfolded tablet / wide inner foldable display supporting dual-pane composition. */
    @Immutable
    data class ExpandedDualPane(
        val primaryRatio: Float = 0.44f,
        val dividerWidthDp: Float = 1f,
    ) : DisplayPostureState
}

/** Concrete pane split sizes guaranteeing zero text/control occlusion across a physical hinge. */
@Immutable
data class FoldableSplitMetrics(
    val leadingPaneDp: Float,
    val hingeGapDp: Float,
    val trailingPaneDp: Float,
    val avoidsHingeOcclusion: Boolean,
)

val LocalDisplayPosture = staticCompositionLocalOf<DisplayPostureState> { DisplayPostureState.Normal }

/**
 * Pure foldable & large-screen posture classifier and hinge-avoidance split calculator.
 * Integrates directly with Jetpack WindowManager [TownHingeSnapshot] / [TownAdaptiveLayout].
 */
object FoldablePosturePolicy {
    const val MIN_BOOK_PANE_DP: Float = 200f
    const val MIN_TABLETOP_TOP_DP: Float = 160f
    const val MIN_TABLETOP_BOTTOM_DP: Float = 150f
    const val EXPANDED_DUAL_PANE_MIN_WIDTH_DP: Float = 660f

    fun classify(
        windowWidthDp: Float,
        windowHeightDp: Float,
        hinge: TownHingeSnapshot? = null,
    ): DisplayPostureState {
        val safeW = windowWidthDp.coerceAtLeast(240f)
        val safeH = windowHeightDp.coerceAtLeast(240f)

        if (hinge != null) {
            val gap = hinge.sizeDp.coerceAtLeast(0f)
            val start = hinge.startDp.coerceAtLeast(0f)

            if (hinge.orientation == TownHingeOrientation.HORIZONTAL &&
                hinge.state == TownHingeState.HALF_OPENED
            ) {
                val bottomRemaining = safeH - (start + gap)
                if (start >= MIN_TABLETOP_TOP_DP && bottomRemaining >= MIN_TABLETOP_BOTTOM_DP) {
                    return DisplayPostureState.TabletopPosture(
                        hingeBoundsDp = HingeBoundsDp(
                            leftDp = 0f,
                            topDp = start,
                            rightDp = safeW,
                            bottomDp = start + gap,
                        ),
                    )
                }
            }

            if (hinge.orientation == TownHingeOrientation.VERTICAL &&
                (hinge.state == TownHingeState.HALF_OPENED || hinge.isSeparating)
            ) {
                val rightRemaining = safeW - (start + gap)
                if (start >= MIN_BOOK_PANE_DP && rightRemaining >= MIN_BOOK_PANE_DP) {
                    return DisplayPostureState.BookPosture(
                        hingeBoundsDp = HingeBoundsDp(
                            leftDp = start,
                            topDp = 0f,
                            rightDp = start + gap,
                            bottomDp = safeH,
                        ),
                    )
                }
            }
        }

        if (safeW >= EXPANDED_DUAL_PANE_MIN_WIDTH_DP) {
            val ratio = if (safeW >= 960f) 0.42f else 0.46f
            return DisplayPostureState.ExpandedDualPane(primaryRatio = ratio)
        }

        return DisplayPostureState.Normal
    }

    /** Derives [DisplayPostureState] directly from Jetpack WindowManager-backed [TownAdaptiveLayout]. */
    fun fromAdaptiveLayout(adaptive: TownAdaptiveLayout): DisplayPostureState {
        val w = adaptive.windowWidthDp.value
        val h = adaptive.windowHeightDp.value
        return when (adaptive.posture) {
            TownFoldPosture.TABLETOP -> {
                val top = adaptive.tabletopTopHeight?.value
                val gap = adaptive.tabletopHingeGap.value.coerceAtLeast(0f)
                if (top != null && top >= MIN_TABLETOP_TOP_DP && (h - (top + gap)) >= MIN_TABLETOP_BOTTOM_DP) {
                    DisplayPostureState.TabletopPosture(
                        hingeBoundsDp = HingeBoundsDp(
                            leftDp = 0f,
                            topDp = top,
                            rightDp = w,
                            bottomDp = top + gap,
                        ),
                    )
                } else {
                    classify(w, h, hinge = null)
                }
            }

            TownFoldPosture.BOOK -> {
                val start = adaptive.fullWindowSplitStart?.value
                val gap = adaptive.fullWindowHingeGap.value.coerceAtLeast(0f)
                if (start != null && start >= MIN_BOOK_PANE_DP && (w - (start + gap)) >= MIN_BOOK_PANE_DP) {
                    DisplayPostureState.BookPosture(
                        hingeBoundsDp = HingeBoundsDp(
                            leftDp = start,
                            topDp = 0f,
                            rightDp = start + gap,
                            bottomDp = h,
                        ),
                    )
                } else if (adaptive.supportsTwoPane) {
                    DisplayPostureState.ExpandedDualPane()
                } else {
                    DisplayPostureState.Normal
                }
            }

            TownFoldPosture.FLAT -> {
                if (adaptive.supportsTwoPane && w >= EXPANDED_DUAL_PANE_MIN_WIDTH_DP) {
                    val ratio = if (w >= 960f) 0.42f else 0.46f
                    DisplayPostureState.ExpandedDualPane(primaryRatio = ratio)
                } else {
                    DisplayPostureState.Normal
                }
            }
        }
    }

    /**
     * Computes left/right pane widths for a horizontal split inside [availableWidthDp] while
     * accounting for an optional [leadingInsetDp] (e.g., navigation rail width) so content never
     * renders across a physical vertical hinge.
     */
    fun computeDualPaneSplit(
        availableWidthDp: Float,
        posture: DisplayPostureState,
        leadingInsetDp: Float = 0f,
        minPaneDp: Float = MIN_BOOK_PANE_DP,
    ): FoldableSplitMetrics? {
        val safeAvail = availableWidthDp.coerceAtLeast(0f)
        val safeInset = leadingInsetDp.coerceAtLeast(0f)
        return when (posture) {
            is DisplayPostureState.BookPosture -> {
                val localLeft = posture.hingeBoundsDp.leftDp - safeInset
                val gap = posture.hingeBoundsDp.widthDp.coerceAtLeast(1f)
                val localRight = safeAvail - (localLeft + gap)
                if (localLeft >= minPaneDp && localRight >= minPaneDp) {
                    FoldableSplitMetrics(
                        leadingPaneDp = localLeft,
                        hingeGapDp = gap,
                        trailingPaneDp = localRight,
                        avoidsHingeOcclusion = true,
                    )
                } else if (safeAvail >= minPaneDp * 2f + 1f) {
                    val half = (safeAvail - 1f) * 0.46f
                    FoldableSplitMetrics(
                        leadingPaneDp = half,
                        hingeGapDp = 1f,
                        trailingPaneDp = safeAvail - half - 1f,
                        avoidsHingeOcclusion = false,
                    )
                } else {
                    null
                }
            }

            is DisplayPostureState.ExpandedDualPane -> {
                val divider = posture.dividerWidthDp.coerceAtLeast(0.5f)
                if (safeAvail < minPaneDp * 2f + divider) return null
                val ratio = posture.primaryRatio.coerceIn(0.32f, 0.55f)
                val leading = ((safeAvail - divider) * ratio).coerceIn(minPaneDp, safeAvail - minPaneDp - divider)
                val trailing = (safeAvail - leading - divider).coerceAtLeast(minPaneDp)
                FoldableSplitMetrics(
                    leadingPaneDp = leading,
                    hingeGapDp = divider,
                    trailingPaneDp = trailing,
                    avoidsHingeOcclusion = true,
                )
            }

            DisplayPostureState.Normal,
            is DisplayPostureState.TabletopPosture,
            -> null
        }
    }

    /**
     * Computes upper/lower pane heights for Tabletop posture so preview content sits strictly
     * above the horizontal hinge and touch controls sit ergonomically below the hinge.
     */
    fun computeTabletopSplit(
        availableHeightDp: Float,
        posture: DisplayPostureState,
        topInsetDp: Float = 0f,
    ): FoldableSplitMetrics? {
        if (posture !is DisplayPostureState.TabletopPosture) return null
        val safeAvail = availableHeightDp.coerceAtLeast(0f)
        val safeTopInset = topInsetDp.coerceAtLeast(0f)
        val localTop = posture.hingeBoundsDp.topDp - safeTopInset
        val gap = posture.hingeBoundsDp.heightDp.coerceAtLeast(1f)
        val localBottom = safeAvail - (localTop + gap)
        if (localTop < MIN_TABLETOP_TOP_DP || localBottom < MIN_TABLETOP_BOTTOM_DP) {
            return null
        }
        return FoldableSplitMetrics(
            leadingPaneDp = localTop,
            hingeGapDp = gap,
            trailingPaneDp = localBottom,
            avoidsHingeOcclusion = true,
        )
    }
}

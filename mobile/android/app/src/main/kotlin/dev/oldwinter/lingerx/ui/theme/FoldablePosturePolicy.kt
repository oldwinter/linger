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

/**
 * Single-pane placement strictly on the wider hinge-free side of a vertical fold when dual-pane
 * does not fit both sides of the hinge (P2-5: zero text/controls rendered across the crease).
 */
@Immutable
data class SinglePaneHingePlacement(
    val startPaddingDp: Float,
    val endPaddingDp: Float,
    val paneWidthDp: Float,
    val avoidsHingeOcclusion: Boolean,
)

val LocalDisplayPosture = staticCompositionLocalOf<DisplayPostureState> { DisplayPostureState.Normal }

/**
 * Pure foldable & large-screen posture classifier and hinge-avoidance split calculator.
 * Integrates directly with Jetpack WindowManager [TownHingeSnapshot] / [TownAdaptiveLayout].
 */
object FoldablePosturePolicy {
    const val MIN_BOOK_PANE_DP: Float = 200f
    const val MIN_SINGLE_PANE_SIDE_DP: Float = 180f
    const val MIN_TABLETOP_TOP_DP: Float = 160f
    const val MIN_TABLETOP_BOTTOM_DP: Float = 150f
    const val EXPANDED_DUAL_PANE_MIN_WIDTH_DP: Float = 660f
    const val SPLIT_MIN_CONTENT_WIDTH_DP: Float = 660f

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

            // D10: Always preserve physical vertical fold bounds whenever inside the window so
            // asymmetric/narrow Book postures NEVER fall through to crease-crossing ExpandedDualPane.
            if (hinge.orientation == TownHingeOrientation.VERTICAL &&
                (hinge.state == TownHingeState.HALF_OPENED || hinge.isSeparating) &&
                start > 0f &&
                (start + gap) < safeW
            ) {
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
                // D10: Preserve real physical Book hinge coordinates even below 220dp!
                if (start != null && start > 0f && (start + gap) < w) {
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
     * Computes left/right pane widths strictly in local content coordinates (`hingeLeftLocal =
     * hingeWindowLeft - leadingInsetDp`) so content NEVER renders across a physical vertical hinge.
     *
     * Invariants (P2-4 + P2-5):
     * - On [DisplayPostureState.BookPosture], returns a split ONLY when BOTH hinge-free sides meet
     *   [minPaneDp]; NEVER returns an unaligned split that straddles the crease! Callers use
     *   [computeSinglePaneHingePlacement] when dual-pane returns `null`.
     * - On [DisplayPostureState.ExpandedDualPane], requires BOTH `availableWidthDp >= minContentWidthDp`
     *   AND `availableWidthDp >= minPaneDp * 2 + divider`, evaluated uniformly on measured local content width.
     */
    fun computeDualPaneSplit(
        availableWidthDp: Float,
        posture: DisplayPostureState,
        leadingInsetDp: Float = 0f,
        minPaneDp: Float = MIN_BOOK_PANE_DP,
        minContentWidthDp: Float = SPLIT_MIN_CONTENT_WIDTH_DP,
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
                } else {
                    // P2-5: Never fall back to an arbitrary split that crosses the physical fold.
                    null
                }
            }

            is DisplayPostureState.ExpandedDualPane -> {
                val divider = posture.dividerWidthDp.coerceAtLeast(0.5f)
                if (safeAvail < minContentWidthDp || safeAvail < minPaneDp * 2f + divider) {
                    return null
                }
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
     * When [DisplayPostureState.BookPosture] cannot fit dual-pane on both sides of the vertical
     * hinge (e.g. a navigation rail narrows the left pane below `minPaneDp`), places single-pane
     * content strictly on the wider hinge-free side so text never straddles the physical crease (P2-5).
     */
    fun computeSinglePaneHingePlacement(
        availableWidthDp: Float,
        posture: DisplayPostureState,
        leadingInsetDp: Float = 0f,
        minSinglePaneDp: Float = MIN_SINGLE_PANE_SIDE_DP,
    ): SinglePaneHingePlacement? {
        if (posture !is DisplayPostureState.BookPosture) return null
        val safeAvail = availableWidthDp.coerceAtLeast(0f)
        val safeInset = leadingInsetDp.coerceAtLeast(0f)
        val rawLocalLeft = posture.hingeBoundsDp.leftDp - safeInset
        val rawLocalRight = maxOf(posture.hingeBoundsDp.rightDp - safeInset, rawLocalLeft + 1f)

        // Hinge lies completely outside our local content container: full width is hinge-free.
        if (rawLocalRight <= 0f || rawLocalLeft >= safeAvail) {
            return SinglePaneHingePlacement(
                startPaddingDp = 0f,
                endPaddingDp = 0f,
                paneWidthDp = safeAvail,
                avoidsHingeOcclusion = true,
            )
        }

        val localLeft = rawLocalLeft.coerceIn(0f, safeAvail)
        val localRightStart = rawLocalRight.coerceIn(0f, safeAvail)
        val localRight = (safeAvail - localRightStart).coerceAtLeast(0f)

        return when {
            localRight >= localLeft && localRight >= minSinglePaneDp -> SinglePaneHingePlacement(
                startPaddingDp = localRightStart,
                endPaddingDp = 0f,
                paneWidthDp = localRight,
                avoidsHingeOcclusion = true,
            )

            localLeft > localRight && localLeft >= minSinglePaneDp -> SinglePaneHingePlacement(
                startPaddingDp = 0f,
                endPaddingDp = (safeAvail - localLeft).coerceAtLeast(0f),
                paneWidthDp = localLeft,
                avoidsHingeOcclusion = true,
            )

            else -> null
        }
    }

    /**
     * Computes upper/lower pane heights for Tabletop posture using the measured container window
     * top coordinate [topInsetDp] (`boundsInWindow().top`) so headers/banners never misalign the
     * split, and verifies BOTH upper and lower partitions meet minimum usable heights (P2-6).
     */
    fun computeTabletopSplit(
        availableHeightDp: Float,
        posture: DisplayPostureState,
        topInsetDp: Float = 0f,
        minTopDp: Float = MIN_TABLETOP_TOP_DP,
        minBottomDp: Float = MIN_TABLETOP_BOTTOM_DP,
    ): FoldableSplitMetrics? {
        if (posture !is DisplayPostureState.TabletopPosture) return null
        val safeAvail = availableHeightDp.coerceAtLeast(0f)
        val safeTopInset = topInsetDp.coerceAtLeast(0f)
        val localTop = posture.hingeBoundsDp.topDp - safeTopInset
        val gap = posture.hingeBoundsDp.heightDp.coerceAtLeast(1f)
        val localBottom = safeAvail - (localTop + gap)
        if (localTop < minTopDp || localBottom < minBottomDp) {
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

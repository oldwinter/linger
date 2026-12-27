package dev.oldwinter.lingerx.ui.theme

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowLayoutInfo

/**
 * Width breakpoints tuned for real Android foldables:
 * - [NARROW]: slim cover screens (Galaxy Z Fold outer display, narrow split panes, < 360dp)
 * - [COMPACT]: standard phones and wider cover displays (360..599dp)
 * - [MEDIUM]: unfolded book-style inner displays (Pixel Fold, Z Fold, Magic V3, X Fold3, 600..839dp)
 * - [EXPANDED]: landscape foldables, tri-folds, and tablets (>= 840dp)
 */
enum class TownWidthClass {
    NARROW,
    COMPACT,
    MEDIUM,
    EXPANDED,
}

enum class TownHeightClass {
    COMPACT,
    MEDIUM,
    EXPANDED,
}

enum class TownFoldPosture {
    FLAT,
    BOOK,
    TABLETOP,
}

enum class TownHingeOrientation {
    VERTICAL,
    HORIZONTAL,
}

enum class TownHingeState {
    FLAT,
    HALF_OPENED,
}

@Immutable
data class TownHingeSnapshot(
    val orientation: TownHingeOrientation,
    val state: TownHingeState,
    val isSeparating: Boolean,
    val startDp: Float,
    val sizeDp: Float,
)

/**
 * Immutable foldable & large-screen layout metrics exposed via [TownTheme.adaptive].
 * Keeps all breakpoint, hinge-alignment, and readable-measure math deterministic and JVM-testable.
 */
@Immutable
data class TownAdaptiveLayout(
    val windowWidthDp: Dp,
    val windowHeightDp: Dp,
    val widthClass: TownWidthClass,
    val heightClass: TownHeightClass,
    val posture: TownFoldPosture,
    val useNavRail: Boolean,
    val navRailWidth: Dp,
    val supportsTwoPane: Boolean,
    val masterPaneWidth: Dp,
    val paneDividerWidth: Dp,
    val hingeAlignedSplit: Boolean,
    val fullWindowSplitStart: Dp?,
    val fullWindowHingeGap: Dp,
    val tabletopTopHeight: Dp?,
    val tabletopHingeGap: Dp,
    val pageHorizontalPadding: Dp,
    val readableMaxWidth: Dp,
    val wideReadableMaxWidth: Dp,
    val sheetMaxWidth: Dp,
    val toastMaxWidth: Dp,
    val gridColumns: Int,
) {
    val isNarrowCover: Boolean
        get() = widthClass == TownWidthClass.NARROW

    val isMediumOrExpanded: Boolean
        get() = widthClass == TownWidthClass.MEDIUM || widthClass == TownWidthClass.EXPANDED

    val isTabletop: Boolean
        get() = posture == TownFoldPosture.TABLETOP && tabletopTopHeight != null

    val isBookPosture: Boolean
        get() = posture == TownFoldPosture.BOOK

    val isShortHeight: Boolean
        get() = heightClass == TownHeightClass.COMPACT

    companion object {
        val CompactDefault: TownAdaptiveLayout = computeTownAdaptiveLayout(
            windowWidthDp = 390f,
            windowHeightDp = 844f,
        )

        /**
         * Scales chat bubbles proportionally with the active chat pane width so unfolded
         * panes breathe naturally without leaving a giant void or overlong prose lines.
         */
        fun chatBubbleMaxWidth(paneWidthDp: Dp): Dp {
            val raw = paneWidthDp.value * 0.72f
            return raw.coerceIn(260f, 520f).dp
        }
    }
}

fun computeTownAdaptiveLayout(
    windowWidthDp: Float,
    windowHeightDp: Float,
    hinge: TownHingeSnapshot? = null,
): TownAdaptiveLayout {
    val safeW = windowWidthDp.coerceAtLeast(240f)
    val safeH = windowHeightDp.coerceAtLeast(240f)

    val widthClass = when {
        safeW < 360f -> TownWidthClass.NARROW
        safeW < 600f -> TownWidthClass.COMPACT
        safeW < 840f -> TownWidthClass.MEDIUM
        else -> TownWidthClass.EXPANDED
    }

    val heightClass = when {
        safeH < 480f -> TownHeightClass.COMPACT
        safeH < 900f -> TownHeightClass.MEDIUM
        else -> TownHeightClass.EXPANDED
    }

    val isTabletopCandidate = hinge != null &&
        hinge.orientation == TownHingeOrientation.HORIZONTAL &&
        hinge.state == TownHingeState.HALF_OPENED &&
        hinge.startDp >= 160f &&
        (safeH - (hinge.startDp + hinge.sizeDp.coerceAtLeast(0f))) >= 150f

    val isBookCandidate = hinge != null &&
        hinge.orientation == TownHingeOrientation.VERTICAL &&
        (hinge.isSeparating || hinge.state == TownHingeState.HALF_OPENED)

    val posture = when {
        isTabletopCandidate -> TownFoldPosture.TABLETOP
        isBookCandidate -> TownFoldPosture.BOOK
        else -> TownFoldPosture.FLAT
    }

    val useNavRail = safeW >= 600f
    val navRailWidth = when {
        !useNavRail -> 0f
        widthClass == TownWidthClass.EXPANDED -> 76f
        else -> 68f
    }

    val contentWidth = (safeW - navRailWidth).coerceAtLeast(240f)
    val supportsTwoPane = safeW >= 660f || (posture == TownFoldPosture.BOOK && safeW >= 600f)

    var masterPaneWidth = (contentWidth * 0.40f).coerceIn(264f, 344f)
    var paneDividerWidth = 0.5f
    var hingeAlignedSplit = false

    if (supportsTwoPane && hinge != null && hinge.orientation == TownHingeOrientation.VERTICAL && posture == TownFoldPosture.BOOK) {
        val hingeGap = hinge.sizeDp.coerceAtLeast(0f)
        val localStart = hinge.startDp - navRailWidth
        val localEnd = localStart + hingeGap
        val rightRemaining = contentWidth - localEnd
        if (localStart >= 216f && rightRemaining >= 260f) {
            masterPaneWidth = localStart
            paneDividerWidth = hingeGap.coerceAtLeast(1f)
            hingeAlignedSplit = true
        }
    }

    val fullWindowHingeGap = if (posture == TownFoldPosture.BOOK && hinge != null) {
        hinge.sizeDp.coerceAtLeast(0f)
    } else {
        0f
    }
    // D10: Always preserve physical vertical hinge bounds inside the window (never discard below
    // an arbitrary 220dp threshold so asymmetric/narrow Book postures avoid hinge occlusion).
    val fullWindowSplitStart = if (
        posture == TownFoldPosture.BOOK &&
        hinge != null &&
        hinge.startDp > 0f &&
        (hinge.startDp + fullWindowHingeGap) < safeW
    ) {
        hinge.startDp.dp
    } else {
        null
    }

    val tabletopTopHeight = if (isTabletopCandidate) hinge.startDp.dp else null
    val tabletopHingeGap = if (isTabletopCandidate) hinge.sizeDp.coerceAtLeast(0f).dp else 0.dp

    val pageHorizontalPadding = when (widthClass) {
        TownWidthClass.NARROW -> 12.dp
        TownWidthClass.COMPACT -> 16.dp
        TownWidthClass.MEDIUM -> 20.dp
        TownWidthClass.EXPANDED -> 24.dp
    }

    return TownAdaptiveLayout(
        windowWidthDp = safeW.dp,
        windowHeightDp = safeH.dp,
        widthClass = widthClass,
        heightClass = heightClass,
        posture = posture,
        useNavRail = useNavRail,
        navRailWidth = navRailWidth.dp,
        supportsTwoPane = supportsTwoPane,
        masterPaneWidth = masterPaneWidth.dp,
        paneDividerWidth = paneDividerWidth.dp,
        hingeAlignedSplit = hingeAlignedSplit,
        fullWindowSplitStart = fullWindowSplitStart,
        fullWindowHingeGap = fullWindowHingeGap.dp,
        tabletopTopHeight = tabletopTopHeight,
        tabletopHingeGap = tabletopHingeGap,
        pageHorizontalPadding = pageHorizontalPadding,
        readableMaxWidth = 720.dp,
        wideReadableMaxWidth = 840.dp,
        sheetMaxWidth = 560.dp,
        toastMaxWidth = 480.dp,
        gridColumns = if (widthClass == TownWidthClass.MEDIUM || widthClass == TownWidthClass.EXPANDED) 2 else 1,
    )
}

@Composable
fun rememberTownAdaptiveLayout(): TownAdaptiveLayout {
    val context = LocalContext.current
    val density = LocalDensity.current
    val configuration = LocalConfiguration.current
    val containerSize = LocalWindowInfo.current.containerSize

    val activity = remember(context) { context.findAdaptiveHostActivity() }
    val layoutInfo by produceState<WindowLayoutInfo?>(initialValue = null, key1 = activity) {
        if (activity != null) {
            runCatching {
                WindowInfoTracker.getOrCreate(activity)
                    .windowLayoutInfo(activity)
                    .collect { info -> value = info }
            }
        }
    }

    val widthDp = if (containerSize.width > 0) {
        with(density) { containerSize.width.toDp().value }
    } else {
        configuration.screenWidthDp.toFloat().coerceAtLeast(240f)
    }
    val heightDp = if (containerSize.height > 0) {
        with(density) { containerSize.height.toDp().value }
    } else {
        configuration.screenHeightDp.toFloat().coerceAtLeast(240f)
    }

    val hinge = remember(layoutInfo, density) {
        val feature = layoutInfo?.displayFeatures
            ?.filterIsInstance<FoldingFeature>()
            ?.firstOrNull()
            ?: return@remember null
        val bounds = feature.bounds
        val orientation = when (feature.orientation) {
            FoldingFeature.Orientation.VERTICAL -> TownHingeOrientation.VERTICAL
            else -> TownHingeOrientation.HORIZONTAL
        }
        val state = when (feature.state) {
            FoldingFeature.State.HALF_OPENED -> TownHingeState.HALF_OPENED
            else -> TownHingeState.FLAT
        }
        val startPx = if (orientation == TownHingeOrientation.VERTICAL) bounds.left else bounds.top
        val sizePx = if (orientation == TownHingeOrientation.VERTICAL) bounds.width() else bounds.height()
        TownHingeSnapshot(
            orientation = orientation,
            state = state,
            isSeparating = feature.isSeparating,
            startDp = with(density) { startPx.toDp().value },
            sizeDp = with(density) { sizePx.toDp().value },
        )
    }

    return remember(widthDp, heightDp, hinge) {
        computeTownAdaptiveLayout(
            windowWidthDp = widthDp,
            windowHeightDp = heightDp,
            hinge = hinge,
        )
    }
}

private tailrec fun Context.findAdaptiveHostActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findAdaptiveHostActivity()
    else -> null
}

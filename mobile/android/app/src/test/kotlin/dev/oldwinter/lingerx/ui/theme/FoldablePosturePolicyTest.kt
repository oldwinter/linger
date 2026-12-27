package dev.oldwinter.lingerx.ui.theme

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FoldablePosturePolicyTest {

    @Test
    fun compactPhone_classifiesAsNormalWithNoDualPaneSplit() {
        val posture = FoldablePosturePolicy.classify(windowWidthDp = 390f, windowHeightDp = 844f)
        assertEquals(DisplayPostureState.Normal, posture)
        assertNull(FoldablePosturePolicy.computeDualPaneSplit(availableWidthDp = 390f, posture = posture))
        assertNull(FoldablePosturePolicy.computeTabletopSplit(availableHeightDp = 844f, posture = posture))
    }

    @Test
    fun bookPosture_classifiesHalfOpenedVerticalHingeAndAvoidsHingeOcclusion() {
        val hinge = TownHingeSnapshot(
            orientation = TownHingeOrientation.VERTICAL,
            state = TownHingeState.HALF_OPENED,
            isSeparating = true,
            startDp = 404f,
            sizeDp = 12f,
        )
        val posture = FoldablePosturePolicy.classify(windowWidthDp = 820f, windowHeightDp = 740f, hinge = hinge)
        assertTrue(posture is DisplayPostureState.BookPosture)
        val book = posture as DisplayPostureState.BookPosture
        assertEquals(404f, book.hingeBoundsDp.leftDp, 0.01f)
        assertEquals(416f, book.hingeBoundsDp.rightDp, 0.01f)
        assertEquals(12f, book.hingeBoundsDp.widthDp, 0.01f)

        // Subtracting a 68dp navigation rail snaps panes cleanly around the physical crease.
        val split = FoldablePosturePolicy.computeDualPaneSplit(
            availableWidthDp = 820f - 68f,
            posture = book,
            leadingInsetDp = 68f,
        )
        assertNotNull(split)
        assertTrue(split!!.avoidsHingeOcclusion)
        assertEquals(336f, split.leadingPaneDp, 0.01f)
        assertEquals(12f, split.hingeGapDp, 0.01f)
        assertEquals(404f, split.trailingPaneDp, 0.01f)
    }

    @Test
    fun tabletopPosture_classifiesHalfOpenedHorizontalHingeAndSplitsTopPreviewFromBottomDeck() {
        val hinge = TownHingeSnapshot(
            orientation = TownHingeOrientation.HORIZONTAL,
            state = TownHingeState.HALF_OPENED,
            isSeparating = true,
            startDp = 410f,
            sizeDp = 14f,
        )
        val posture = FoldablePosturePolicy.classify(windowWidthDp = 760f, windowHeightDp = 834f, hinge = hinge)
        assertTrue(posture is DisplayPostureState.TabletopPosture)
        val tabletop = posture as DisplayPostureState.TabletopPosture
        assertEquals(410f, tabletop.hingeBoundsDp.topDp, 0.01f)
        assertEquals(14f, tabletop.hingeBoundsDp.heightDp, 0.01f)

        val split = FoldablePosturePolicy.computeTabletopSplit(availableHeightDp = 834f, posture = tabletop)
        assertNotNull(split)
        assertTrue(split!!.avoidsHingeOcclusion)
        assertEquals(410f, split.leadingPaneDp, 0.01f)
        assertEquals(14f, split.hingeGapDp, 0.01f)
        assertEquals(410f, split.trailingPaneDp, 0.01f)
    }

    @Test
    fun unfoldedTabletFlat_classifiesAsExpandedDualPane() {
        val posture = FoldablePosturePolicy.classify(windowWidthDp = 1024f, windowHeightDp = 768f, hinge = null)
        assertTrue(posture is DisplayPostureState.ExpandedDualPane)

        val split = FoldablePosturePolicy.computeDualPaneSplit(availableWidthDp = 948f, posture = posture)
        assertNotNull(split)
        assertTrue(split!!.avoidsHingeOcclusion)
        assertTrue(split.leadingPaneDp >= FoldablePosturePolicy.MIN_BOOK_PANE_DP)
        assertTrue(split.trailingPaneDp >= FoldablePosturePolicy.MIN_BOOK_PANE_DP)
    }

    @Test
    fun fromAdaptiveLayout_mirrorsAllJetpackWindowManagerPostures() {
        val bookAdaptive = computeTownAdaptiveLayout(
            windowWidthDp = 820f,
            windowHeightDp = 740f,
            hinge = TownHingeSnapshot(
                orientation = TownHingeOrientation.VERTICAL,
                state = TownHingeState.HALF_OPENED,
                isSeparating = true,
                startDp = 404f,
                sizeDp = 12f,
            ),
        )
        assertTrue(FoldablePosturePolicy.fromAdaptiveLayout(bookAdaptive) is DisplayPostureState.BookPosture)

        val tabletopAdaptive = computeTownAdaptiveLayout(
            windowWidthDp = 760f,
            windowHeightDp = 834f,
            hinge = TownHingeSnapshot(
                orientation = TownHingeOrientation.HORIZONTAL,
                state = TownHingeState.HALF_OPENED,
                isSeparating = true,
                startDp = 410f,
                sizeDp = 14f,
            ),
        )
        assertTrue(FoldablePosturePolicy.fromAdaptiveLayout(tabletopAdaptive) is DisplayPostureState.TabletopPosture)

        val flatTablet = computeTownAdaptiveLayout(windowWidthDp = 960f, windowHeightDp = 720f)
        assertTrue(FoldablePosturePolicy.fromAdaptiveLayout(flatTablet) is DisplayPostureState.ExpandedDualPane)

        val flatHorizontalPhone = computeTownAdaptiveLayout(
            windowWidthDp = 390f,
            windowHeightDp = 844f,
            hinge = TownHingeSnapshot(
                orientation = TownHingeOrientation.HORIZONTAL,
                state = TownHingeState.FLAT,
                isSeparating = false,
                startDp = 410f,
                sizeDp = 0f,
            ),
        )
        assertEquals(DisplayPostureState.Normal, FoldablePosturePolicy.fromAdaptiveLayout(flatHorizontalPhone))
    }
}

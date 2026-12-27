package dev.oldwinter.lingerx.core

import androidx.activity.BackEventCompat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PredictiveBackPolicyTest {

    @Test
    fun clampProgress_boundsRangeAndHandlesNonFiniteInputs() {
        assertEquals(0f, PredictiveBackPolicy.clampProgress(-0.5f), 0.0001f)
        assertEquals(0f, PredictiveBackPolicy.clampProgress(0f), 0.0001f)
        assertEquals(0.42f, PredictiveBackPolicy.clampProgress(0.42f), 0.0001f)
        assertEquals(1f, PredictiveBackPolicy.clampProgress(1f), 0.0001f)
        assertEquals(1f, PredictiveBackPolicy.clampProgress(2.5f), 0.0001f)
        assertEquals(0f, PredictiveBackPolicy.clampProgress(Float.NaN), 0.0001f)
        assertEquals(0f, PredictiveBackPolicy.clampProgress(Float.POSITIVE_INFINITY), 0.0001f)
        assertEquals(0f, PredictiveBackPolicy.clampProgress(Float.NEGATIVE_INFINITY), 0.0001f)
    }

    @Test
    fun computeTransform_interpolatesScaleEdgeOffsetAndScrimSmoothly() {
        val start = PredictiveBackPolicy.computeTransform(progress = 0f)
        assertEquals(PredictiveBackTransform.Identity, start)
        assertFalse(start.active)

        val midLeft = PredictiveBackPolicy.computeTransform(
            progress = 0.5f,
            swipeEdge = PredictiveBackEdge.LEFT,
            reduceMotion = false,
            verticalDisplacementFraction = 0.4f,
        )
        assertTrue(midLeft.active)
        assertTrue(midLeft.scale in PredictiveBackPolicy.MIN_SCALE..1f)
        assertTrue(midLeft.translationXFraction > 0f)
        assertTrue(midLeft.translationYFraction > 0f)
        assertTrue(midLeft.scrimAlpha in 0f..PredictiveBackPolicy.MAX_SCRIM_ALPHA)
        assertTrue(midLeft.cornerRadiusDp > 0f)

        val fullRight = PredictiveBackPolicy.computeTransform(
            progress = 1f,
            swipeEdge = PredictiveBackEdge.RIGHT,
            reduceMotion = false,
            verticalDisplacementFraction = -2f,
        )
        assertTrue(fullRight.active)
        assertEquals(PredictiveBackPolicy.MIN_SCALE, fullRight.scale, 0.0001f)
        assertEquals(-PredictiveBackPolicy.MAX_HORIZONTAL_SHIFT_FRACTION, fullRight.translationXFraction, 0.0001f)
        assertEquals(-PredictiveBackPolicy.MAX_VERTICAL_SHIFT_FRACTION, fullRight.translationYFraction, 0.0001f)
        assertEquals(PredictiveBackPolicy.MAX_SCRIM_ALPHA, fullRight.scrimAlpha, 0.0001f)
        assertEquals(PredictiveBackPolicy.MAX_CORNER_RADIUS_DP, fullRight.cornerRadiusDp, 0.0001f)
    }

    @Test
    fun computeTransform_reduceMotionReturnsStrictIdentityZeroMotion() {
        listOf(0f, 0.25f, 0.5f, 1f, 3f).forEach { progress ->
            val result = PredictiveBackPolicy.computeTransform(
                progress = progress,
                swipeEdge = PredictiveBackEdge.LEFT,
                reduceMotion = true,
                verticalDisplacementFraction = 0.8f,
            )
            assertEquals(PredictiveBackTransform.Identity, result)
            assertFalse(result.active)
            assertEquals(1f, result.scale, 0.0001f)
            assertEquals(0f, result.translationXFraction, 0.0001f)
            assertEquals(0f, result.translationYFraction, 0.0001f)
            assertEquals(0f, result.scrimAlpha, 0.0001f)
            assertEquals(0f, result.cornerRadiusDp, 0.0001f)
        }
    }

    @Test
    fun resetTransform_clearsCancelledGestureStateCleanly() {
        val active = PredictiveBackPolicy.computeTransform(progress = 0.7f, swipeEdge = PredictiveBackEdge.LEFT)
        assertTrue(active.active)
        val reset = PredictiveBackPolicy.resetTransform()
        assertEquals(PredictiveBackTransform.Identity, reset)
        assertFalse(reset.active)
        assertEquals(1f, reset.scale, 0.0001f)
        assertEquals(0f, reset.translationXFraction, 0.0001f)
    }

    @Test
    fun edgeAndSurfaceEligibility_respectLockAndRestrictedStates() {
        assertEquals(PredictiveBackEdge.LEFT, PredictiveBackPolicy.fromBackEventEdge(BackEventCompat.EDGE_LEFT))
        assertEquals(PredictiveBackEdge.RIGHT, PredictiveBackPolicy.fromBackEventEdge(BackEventCompat.EDGE_RIGHT))
        assertEquals(PredictiveBackEdge.NONE, PredictiveBackPolicy.fromBackEventEdge(99))

        assertTrue(PredictiveBackPolicy.shouldEnableForSurface(canNavigateBack = true))
        assertFalse(PredictiveBackPolicy.shouldEnableForSurface(canNavigateBack = false))
        assertFalse(PredictiveBackPolicy.shouldEnableForSurface(canNavigateBack = true, isBiometricLocked = true))
        assertFalse(PredictiveBackPolicy.shouldEnableForSurface(canNavigateBack = true, isRestricted = true))
    }

    @Test
    fun instantRouteTransition_honorsReduceMotionFlag() {
        assertTrue(PredictiveBackPolicy.shouldUseInstantRouteTransition(reduceMotion = true))
        assertFalse(PredictiveBackPolicy.shouldUseInstantRouteTransition(reduceMotion = false))
    }
}

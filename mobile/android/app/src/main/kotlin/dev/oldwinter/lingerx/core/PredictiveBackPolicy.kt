package dev.oldwinter.lingerx.core

import androidx.activity.BackEventCompat
import androidx.compose.runtime.Immutable

/** Edge from which a system predictive back gesture originated. */
enum class PredictiveBackEdge {
    LEFT,
    RIGHT,
    NONE,
}

/**
 * Deterministic visual transform applied to a detail surface during an in-flight
 * Android predictive back gesture (API 34+ `enableOnBackInvokedCallback`).
 */
@Immutable
data class PredictiveBackTransform(
    val scale: Float = 1f,
    val translationXFraction: Float = 0f,
    val translationYFraction: Float = 0f,
    val scrimAlpha: Float = 0f,
    val cornerRadiusDp: Float = 0f,
    val active: Boolean = false,
) {
    companion object {
        val Identity: PredictiveBackTransform = PredictiveBackTransform()
    }
}

/**
 * Pure policy computing smooth, reduce-motion-safe predictive back preview transforms.
 *
 * Invariants:
 * - Progress is strictly clamped to `[0f, 1f]` (non-finite inputs coerce safely to `0f`).
 * - When [reduceMotion] is `true`, returns [PredictiveBackTransform.Identity] (zero scale,
 *   zero translation, zero scrim, zero corner-radius animation).
 * - Scale smoothly interpolates `1.0f -> 0.94f`, horizontal offset shifts cleanly away from
 *   the swipe edge, and gesture cancellation always resets back to [PredictiveBackTransform.Identity].
 */
object PredictiveBackPolicy {
    const val MIN_SCALE: Float = 0.94f
    const val MAX_HORIZONTAL_SHIFT_FRACTION: Float = 0.045f
    const val MAX_VERTICAL_SHIFT_FRACTION: Float = 0.025f
    const val MAX_SCRIM_ALPHA: Float = 0.16f
    const val MAX_CORNER_RADIUS_DP: Float = 24f

    fun clampProgress(rawProgress: Float): Float {
        if (!rawProgress.isFinite()) return 0f
        return rawProgress.coerceIn(0f, 1f)
    }

    fun fromBackEventEdge(edge: Int): PredictiveBackEdge = when (edge) {
        BackEventCompat.EDGE_LEFT -> PredictiveBackEdge.LEFT
        BackEventCompat.EDGE_RIGHT -> PredictiveBackEdge.RIGHT
        else -> PredictiveBackEdge.NONE
    }

    fun shouldEnableForSurface(
        canNavigateBack: Boolean,
        isBiometricLocked: Boolean = false,
        isRestricted: Boolean = false,
    ): Boolean = canNavigateBack && !isBiometricLocked && !isRestricted

    fun computeTransform(
        progress: Float,
        swipeEdge: PredictiveBackEdge = PredictiveBackEdge.LEFT,
        reduceMotion: Boolean = false,
        verticalDisplacementFraction: Float = 0f,
    ): PredictiveBackTransform {
        if (reduceMotion) return PredictiveBackTransform.Identity
        val clamped = clampProgress(progress)
        if (clamped <= 0f) return PredictiveBackTransform.Identity

        // Gentle cubic ease-out matches Android 14/15 system predictive back deceleration.
        val inv = 1f - clamped
        val eased = 1f - inv * inv * inv

        val scale = (1f - (1f - MIN_SCALE) * eased).coerceIn(MIN_SCALE, 1f)
        val xDirection = when (swipeEdge) {
            PredictiveBackEdge.LEFT -> 1f
            PredictiveBackEdge.RIGHT -> -1f
            PredictiveBackEdge.NONE -> 0f
        }
        val translationXFraction = xDirection * MAX_HORIZONTAL_SHIFT_FRACTION * eased
        val safeVertical = if (verticalDisplacementFraction.isFinite()) {
            verticalDisplacementFraction.coerceIn(-1f, 1f)
        } else {
            0f
        }
        val translationYFraction = safeVertical * MAX_VERTICAL_SHIFT_FRACTION * eased
        val scrimAlpha = (MAX_SCRIM_ALPHA * eased).coerceIn(0f, MAX_SCRIM_ALPHA)
        val cornerRadiusDp = (MAX_CORNER_RADIUS_DP * eased).coerceIn(0f, MAX_CORNER_RADIUS_DP)

        return PredictiveBackTransform(
            scale = scale,
            translationXFraction = translationXFraction,
            translationYFraction = translationYFraction,
            scrimAlpha = scrimAlpha,
            cornerRadiusDp = cornerRadiusDp,
            active = true,
        )
    }

    /** Always returns the clean rest transform after gesture cancellation or completion. */
    fun resetTransform(): PredictiveBackTransform = PredictiveBackTransform.Identity

    /** Returns `true` when router-level enter/exit animations must snap instantly (0ms). */
    fun shouldUseInstantRouteTransition(reduceMotion: Boolean): Boolean = reduceMotion
}

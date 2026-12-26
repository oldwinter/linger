package dev.oldwinter.lingerx.ui.components

import dev.oldwinter.lingerx.core.TownHapticEvent

/** Haptic signal emitted when a streaming/generation run transitions between idle and active. */
internal enum class StreamHapticSignal {
    NONE,
    START,
    COMPLETE,
}

/**
 * Tracks active-run / generation state transitions without firing on initial composition.
 */
internal class StreamTransitionTracker {
    private var lastActive: Boolean? = null

    fun update(isActive: Boolean): StreamHapticSignal {
        val prev = lastActive
        lastActive = isActive
        if (prev == null || prev == isActive) return StreamHapticSignal.NONE
        return if (isActive) StreamHapticSignal.START else StreamHapticSignal.COMPLETE
    }

    fun reset() {
        lastActive = null
    }
}

/** Output of one horizontal drag delta on a swipe-to-reply message bubble. */
data class SwipeToReplyStep(
    val visualOffsetPx: Float,
    val latched: Boolean,
    val shouldFireLatchHaptic: Boolean,
)

/**
 * Pure threshold + hysteresis state tracker for horizontal swipe-to-reply on chat bubbles.
 *
 * - Accumulates positive horizontal drag distance with soft damping past [latchThresholdPx].
 * - Latches at [latchThresholdPx], firing [shouldFireLatchHaptic] at most once per drag.
 * - Uses hysteresis ([releaseThresholdPx] < [latchThresholdPx]) so slight jitter near the
 *   threshold does not flicker the latched state.
 */
class SwipeToReplyGestureTracker(
    private val latchThresholdPx: Float,
    private val releaseThresholdPx: Float = latchThresholdPx * 0.72f,
    private val maxOffsetPx: Float = latchThresholdPx * 1.35f,
) {
    private var rawDragPx: Float = 0f
    private var latched: Boolean = false
    private var hapticFiredThisDrag: Boolean = false

    init {
        require(latchThresholdPx > 0f) { "latchThresholdPx must be positive" }
        require(releaseThresholdPx in 0f..latchThresholdPx) { "releaseThresholdPx must be in 0..latchThresholdPx" }
        require(maxOffsetPx >= latchThresholdPx) { "maxOffsetPx must be >= latchThresholdPx" }
    }

    val currentVisualOffsetPx: Float
        get() = dampedOffset(rawDragPx)

    val isLatched: Boolean
        get() = latched

    fun onDrag(deltaPx: Float): SwipeToReplyStep {
        val safeDelta = if (deltaPx.isFinite()) deltaPx else 0f
        rawDragPx = (rawDragPx + safeDelta).coerceAtLeast(0f)

        var fireHaptic = false
        if (!latched && rawDragPx >= latchThresholdPx) {
            latched = true
            if (!hapticFiredThisDrag) {
                hapticFiredThisDrag = true
                fireHaptic = true
            }
        } else if (latched && rawDragPx < releaseThresholdPx) {
            latched = false
        }

        return SwipeToReplyStep(
            visualOffsetPx = dampedOffset(rawDragPx),
            latched = latched,
            shouldFireLatchHaptic = fireHaptic,
        )
    }

    /** Completes the drag, resets internal state, and returns true when reply should trigger. */
    fun onDragEnd(): Boolean {
        val shouldTrigger = latched
        reset()
        return shouldTrigger
    }

    fun onDragCancel() {
        reset()
    }

    fun reset() {
        rawDragPx = 0f
        latched = false
        hapticFiredThisDrag = false
    }

    private fun dampedOffset(raw: Float): Float {
        if (raw <= latchThresholdPx) return raw.coerceAtLeast(0f)
        val excess = raw - latchThresholdPx
        val damped = latchThresholdPx + excess * 0.35f
        return damped.coerceAtMost(maxOffsetPx)
    }
}

/** Interaction mode for the QuickTalk intercom press-to-talk / tap-to-talk control. */
enum class QuickTalkPttState {
    IDLE,
    HOLDING,
    LOCKED,
    TAP_RECORDING,
}

/** Deterministic transition emitted by [QuickTalkPttStateMachine]. */
data class QuickTalkPttTransition(
    val state: QuickTalkPttState,
    val startCapture: Boolean = false,
    val stopAndSubmit: Boolean = false,
    val cancelCapture: Boolean = false,
    val haptic: TownHapticEvent? = null,
)

/**
 * Pure state machine supporting both tap-to-talk and press-hold-slide-up-to-lock PTT:
 *
 * - Press down -> `HOLDING` (`startCapture = true`, `PTT_PRESS`)
 * - Quick release (`< holdThresholdMs`) -> `TAP_RECORDING` (stays hands-free until manual send/cancel)
 * - Long hold release (`>= holdThresholdMs`) -> `IDLE` (`stopAndSubmit = true`, `PTT_RELEASE`)
 * - Drag up (`deltaYPx <= -lockDragThresholdPx`) while `HOLDING` -> `LOCKED` (`PTT_LOCK`)
 * - Release while `LOCKED` -> stays `LOCKED` until manual send (`PTT_RELEASE`) or cancel
 */
class QuickTalkPttStateMachine(
    private val holdThresholdMs: Long = DEFAULT_HOLD_THRESHOLD_MS,
    private val lockDragThresholdPx: Float = DEFAULT_LOCK_DRAG_THRESHOLD_PX,
) {
    var state: QuickTalkPttState = QuickTalkPttState.IDLE
        private set

    private var pressDownMs: Long = 0L

    fun onPressDown(nowMs: Long): QuickTalkPttTransition {
        if (state != QuickTalkPttState.IDLE) {
            return QuickTalkPttTransition(state = state)
        }
        pressDownMs = nowMs
        state = QuickTalkPttState.HOLDING
        return QuickTalkPttTransition(
            state = state,
            startCapture = true,
            haptic = TownHapticEvent.PTT_PRESS,
        )
    }

    /** Enters hands-free recording directly (for accessibility click or post-permission grant). */
    fun onStartHandsFree(): QuickTalkPttTransition {
        if (state != QuickTalkPttState.IDLE) {
            return QuickTalkPttTransition(state = state)
        }
        state = QuickTalkPttState.TAP_RECORDING
        return QuickTalkPttTransition(
            state = state,
            startCapture = true,
            haptic = TownHapticEvent.PTT_PRESS,
        )
    }

    /** Tracks cumulative vertical drag (`< 0` = upward toward lock). */
    fun onDragY(totalDeltaYPx: Float): QuickTalkPttTransition {
        if (state != QuickTalkPttState.HOLDING) {
            return QuickTalkPttTransition(state = state)
        }
        val safeDelta = if (totalDeltaYPx.isFinite()) totalDeltaYPx else 0f
        if (safeDelta <= -lockDragThresholdPx) {
            state = QuickTalkPttState.LOCKED
            return QuickTalkPttTransition(
                state = state,
                haptic = TownHapticEvent.PTT_LOCK,
            )
        }
        return QuickTalkPttTransition(state = state)
    }

    fun onRelease(nowMs: Long): QuickTalkPttTransition = when (state) {
        QuickTalkPttState.HOLDING -> {
            val heldMs = (nowMs - pressDownMs).coerceAtLeast(0L)
            if (heldMs < holdThresholdMs) {
                state = QuickTalkPttState.TAP_RECORDING
                QuickTalkPttTransition(state = state)
            } else {
                state = QuickTalkPttState.IDLE
                QuickTalkPttTransition(
                    state = state,
                    stopAndSubmit = true,
                    haptic = TownHapticEvent.PTT_RELEASE,
                )
            }
        }
        QuickTalkPttState.LOCKED,
        QuickTalkPttState.TAP_RECORDING,
        QuickTalkPttState.IDLE,
        -> QuickTalkPttTransition(state = state)
    }

    fun onFinishManual(): QuickTalkPttTransition {
        if (state == QuickTalkPttState.IDLE) {
            return QuickTalkPttTransition(state = state)
        }
        state = QuickTalkPttState.IDLE
        return QuickTalkPttTransition(
            state = state,
            stopAndSubmit = true,
            haptic = TownHapticEvent.PTT_RELEASE,
        )
    }

    fun onPointerCancel(): QuickTalkPttTransition = when (state) {
        QuickTalkPttState.HOLDING -> {
            state = QuickTalkPttState.IDLE
            QuickTalkPttTransition(
                state = state,
                cancelCapture = true,
                haptic = TownHapticEvent.PTT_RELEASE,
            )
        }
        else -> QuickTalkPttTransition(state = state)
    }

    fun onCancel(): QuickTalkPttTransition {
        if (state == QuickTalkPttState.IDLE) {
            return QuickTalkPttTransition(state = state)
        }
        state = QuickTalkPttState.IDLE
        return QuickTalkPttTransition(
            state = state,
            cancelCapture = true,
        )
    }

    fun reset() {
        state = QuickTalkPttState.IDLE
        pressDownMs = 0L
    }

    companion object {
        const val DEFAULT_HOLD_THRESHOLD_MS: Long = 280L
        const val DEFAULT_LOCK_DRAG_THRESHOLD_PX: Float = 140f
    }
}

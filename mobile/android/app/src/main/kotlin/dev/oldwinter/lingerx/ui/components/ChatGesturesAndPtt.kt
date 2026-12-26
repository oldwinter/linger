package dev.oldwinter.lingerx.ui.components

import dev.oldwinter.lingerx.core.TownHapticEvent

/** Haptic signal emitted when a streaming/generation run transitions between idle and active. */
internal enum class StreamHapticSignal {
    NONE,
    START,
    COMPLETE,
}

/**
 * Tracks active-run / generation state transitions without firing on initial composition
 * or on the first asynchronous arrival of an uncached room detail payload.
 */
internal class StreamTransitionTracker {
    private var lastActive: Boolean? = null

    fun update(isActive: Boolean, ready: Boolean = true): StreamHapticSignal {
        if (!ready) return StreamHapticSignal.NONE
        val prev = lastActive
        lastActive = isActive
        if (prev == null || prev == isActive) return StreamHapticSignal.NONE
        return if (isActive) StreamHapticSignal.START else StreamHapticSignal.COMPLETE
    }

    fun reset() {
        lastActive = null
    }
}

/**
 * Determines whether a room detail snapshot has settled enough to arm [StreamTransitionTracker].
 * On live native workspaces this waits until a real `room:<id>` payload has hydrated for the
 * active room, preventing uncached stubs (including `latestRoomSeq == 0` or unlisted threads)
 * from emitting a spurious `STREAM_START` haptic when a pre-existing active run loads.
 */
internal fun isRoomDetailSettledForStreamHaptics(
    nativeCoreActive: Boolean,
    detailHydrated: Boolean,
): Boolean = !nativeCoreActive || detailHydrated

/**
 * Returns whether a swipe-to-reply move/release event should proceed.
 * Pointer-down consumption from child `combinedClickable` is ignored on down, while any consumed
 * move/release event (e.g. from child `horizontalScroll` code blocks or Markdown tables) aborts.
 */
internal fun shouldContinueSwipeEvent(
    pointerPresent: Boolean,
    anyChangeConsumed: Boolean,
): Boolean = pointerPresent && !anyChangeConsumed

/**
 * Monotonic, non-reentrant generation guard for QuickTalk audio capture.
 *
 * - [nextToken] starts a new active capture generation and clears any prior stopping state.
 * - [tryBeginStop] atomically transitions an active capture into the stopping state once,
 *   returning a unique `stopToken` (or `null` if already stopping) so double-taps or re-entrant
 *   manual stops cannot invalidate an in-flight `recorder.stop()` call.
 * - [tryClaimAutoStop] atomically claims a 60s auto-stop strictly when [captureToken] is still
 *   the current active capture (never racing a manual stop or a cancelled/restarted capture).
 * - [completeStop] finishes an in-flight manual stop strictly when [stopToken] is still current,
 *   clearing [isStopping] and returning `true` so the caller may submit the recorded clip.
 * - [invalidate] unconditionally advances the generation and clears [isStopping], cancelling
 *   any queued progress, auto-stop, error, or in-flight manual stop continuation.
 */
internal class CaptureGenerationGuard {
    private var generation: Long = 0L
    private var stopping: Boolean = false
    private var activeStopToken: Long? = null

    @Synchronized
    fun isStopping(): Boolean = stopping

    @Synchronized
    fun nextToken(): Long {
        stopping = false
        activeStopToken = null
        generation += 1L
        return generation
    }

    @Synchronized
    fun isCurrent(token: Long): Boolean = !stopping && generation == token

    @Synchronized
    fun tryBeginStop(): Long? {
        if (stopping) return null
        stopping = true
        generation += 1L
        activeStopToken = generation
        return generation
    }

    @Synchronized
    fun tryClaimAutoStop(captureToken: Long): Long? {
        if (stopping || generation != captureToken) return null
        stopping = true
        generation += 1L
        activeStopToken = generation
        return generation
    }

    @Synchronized
    fun completeStop(stopToken: Long): Boolean {
        if (!stopping || activeStopToken != stopToken || generation != stopToken) return false
        stopping = false
        activeStopToken = null
        generation += 1L
        return true
    }

    @Synchronized
    fun invalidate(): Long {
        stopping = false
        activeStopToken = null
        generation += 1L
        return generation
    }
}

/** Converts horizontal pointer delta into logical swipe-to-reply progress (LTR right, RTL left). */
internal fun directionalSwipeDelta(rawDeltaX: Float, isRtl: Boolean): Float =
    if (isRtl) -rawDeltaX else rawDeltaX

/** Converts logical swipe-to-reply visual offset into screen-space X translation. */
internal fun directionalTranslationX(visualOffsetPx: Float, isRtl: Boolean): Float =
    if (isRtl) -visualOffsetPx else visualOffsetPx

/** Output of one horizontal drag delta on a swipe-to-reply message bubble. */
data class SwipeToReplyStep(
    val visualOffsetPx: Float,
    val latched: Boolean,
    val shouldFireLatchHaptic: Boolean,
)

/**
 * Pure threshold + hysteresis state tracker for horizontal swipe-to-reply on chat bubbles.
 *
 * - Accumulates positive logical horizontal drag distance with soft damping past [latchThresholdPx].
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

/** Disposition of a vertical drag sample during an active QuickTalk PTT hold. */
internal enum class PttDragDisposition {
    CANCEL,
    TRACK_UPWARD,
    IGNORE,
}

/**
 * Classifies window-space vertical movement while holding the QuickTalk PTT button:
 * - Any consumed event or downward drag past [touchSlopPx] cancels PTT so vertical sheet scroll
 *   never causes unintended recording or auto-submission.
 * - Upward drag past `-touchSlopPx` tracks toward slide-up lock.
 */
internal fun evaluatePttDragDelta(
    deltaYWindowPx: Float,
    touchSlopPx: Float,
    isConsumed: Boolean,
): PttDragDisposition {
    if (isConsumed) return PttDragDisposition.CANCEL
    if (!deltaYWindowPx.isFinite()) return PttDragDisposition.IGNORE
    val slop = touchSlopPx.coerceAtLeast(0f)
    return when {
        deltaYWindowPx > slop -> PttDragDisposition.CANCEL
        deltaYWindowPx < -slop -> PttDragDisposition.TRACK_UPWARD
        else -> PttDragDisposition.IGNORE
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

    /** Tracks cumulative window-space vertical drag (`< 0` = upward toward lock). */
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

    fun onFinishManual(forceWhenRecording: Boolean = false): QuickTalkPttTransition {
        if (state == QuickTalkPttState.IDLE && !forceWhenRecording) {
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

    fun onCancel(forceWhenRecording: Boolean = false): QuickTalkPttTransition {
        if (state == QuickTalkPttState.IDLE && !forceWhenRecording) {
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

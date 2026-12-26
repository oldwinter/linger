package dev.oldwinter.lingerx.ui.components

import dev.oldwinter.lingerx.core.TownHapticEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QuickTalkPttAndSwipeReplyTest {

    @Test
    fun `quick talk ptt quick tap enters hands-free tap recording until manual submit`() {
        val sm = QuickTalkPttStateMachine(holdThresholdMs = 280L, lockDragThresholdPx = 120f)

        val press = sm.onPressDown(nowMs = 1_000L)
        assertEquals(QuickTalkPttState.HOLDING, press.state)
        assertTrue(press.startCapture)
        assertEquals(TownHapticEvent.PTT_PRESS, press.haptic)

        // Quick release (< 280ms) switches to TAP_RECORDING without stopping capture
        val quickRelease = sm.onRelease(nowMs = 1_120L)
        assertEquals(QuickTalkPttState.TAP_RECORDING, quickRelease.state)
        assertFalse(quickRelease.stopAndSubmit)
        assertNull(quickRelease.haptic)

        // Manual send button submits with PTT_RELEASE haptic
        val finish = sm.onFinishManual()
        assertEquals(QuickTalkPttState.IDLE, finish.state)
        assertTrue(finish.stopAndSubmit)
        assertEquals(TownHapticEvent.PTT_RELEASE, finish.haptic)
    }

    @Test
    fun `quick talk ptt press-and-hold releases directly into submit`() {
        val sm = QuickTalkPttStateMachine(holdThresholdMs = 280L, lockDragThresholdPx = 120f)

        sm.onPressDown(nowMs = 5_000L)
        val release = sm.onRelease(nowMs = 5_450L)
        assertEquals(QuickTalkPttState.IDLE, release.state)
        assertTrue(release.stopAndSubmit)
        assertEquals(TownHapticEvent.PTT_RELEASE, release.haptic)
    }

    @Test
    fun `quick talk ptt slide-up locks recording so lifting finger keeps capturing`() {
        val sm = QuickTalkPttStateMachine(holdThresholdMs = 280L, lockDragThresholdPx = 120f)

        sm.onPressDown(nowMs = 2_000L)

        // Partial upward drag does not lock yet
        val partial = sm.onDragY(-60f)
        assertEquals(QuickTalkPttState.HOLDING, partial.state)
        assertNull(partial.haptic)

        // Crossing upward threshold locks and fires PTT_LOCK
        val locked = sm.onDragY(-130f)
        assertEquals(QuickTalkPttState.LOCKED, locked.state)
        assertEquals(TownHapticEvent.PTT_LOCK, locked.haptic)

        // Lifting finger after lock does NOT stop or submit
        val afterRelease = sm.onRelease(nowMs = 2_900L)
        assertEquals(QuickTalkPttState.LOCKED, afterRelease.state)
        assertFalse(afterRelease.stopAndSubmit)
        assertNull(afterRelease.haptic)

        // Pointer cancel while locked is also ignored
        val pointerCancel = sm.onPointerCancel()
        assertEquals(QuickTalkPttState.LOCKED, pointerCancel.state)
        assertFalse(pointerCancel.cancelCapture)

        // Explicit cancel aborts cleanly
        val cancelled = sm.onCancel()
        assertEquals(QuickTalkPttState.IDLE, cancelled.state)
        assertTrue(cancelled.cancelCapture)
    }

    @Test
    fun `quick talk ptt pointer cancel while holding aborts recording with release haptic`() {
        val sm = QuickTalkPttStateMachine()
        sm.onPressDown(nowMs = 100L)

        val cancelled = sm.onPointerCancel()
        assertEquals(QuickTalkPttState.IDLE, cancelled.state)
        assertTrue(cancelled.cancelCapture)
        assertEquals(TownHapticEvent.PTT_RELEASE, cancelled.haptic)
    }

    @Test
    fun `quick talk ptt evaluates downward scroll and consumed touch as cancel, upward drag as lock tracking`() {
        assertEquals(PttDragDisposition.CANCEL, evaluatePttDragDelta(deltaYWindowPx = 30f, touchSlopPx = 24f, isConsumed = false))
        assertEquals(PttDragDisposition.CANCEL, evaluatePttDragDelta(deltaYWindowPx = -40f, touchSlopPx = 24f, isConsumed = true))
        assertEquals(PttDragDisposition.IGNORE, evaluatePttDragDelta(deltaYWindowPx = 10f, touchSlopPx = 24f, isConsumed = false))
        assertEquals(PttDragDisposition.IGNORE, evaluatePttDragDelta(deltaYWindowPx = -10f, touchSlopPx = 24f, isConsumed = false))
        assertEquals(PttDragDisposition.TRACK_UPWARD, evaluatePttDragDelta(deltaYWindowPx = -30f, touchSlopPx = 24f, isConsumed = false))
        assertEquals(PttDragDisposition.IGNORE, evaluatePttDragDelta(deltaYWindowPx = Float.NaN, touchSlopPx = 24f, isConsumed = false))
    }

    @Test
    fun `quick talk ptt force recovery clears stale external recording when machine reset to idle`() {
        val sm = QuickTalkPttStateMachine()
        assertEquals(QuickTalkPttState.IDLE, sm.state)

        // Default no-op when not recording
        val noopCancel = sm.onCancel()
        assertFalse(noopCancel.cancelCapture)
        val noopFinish = sm.onFinishManual()
        assertFalse(noopFinish.stopAndSubmit)

        // Recreation recovery when controller.recording survived while machine reset to IDLE
        val recoveredCancel = sm.onCancel(forceWhenRecording = true)
        assertEquals(QuickTalkPttState.IDLE, recoveredCancel.state)
        assertTrue(recoveredCancel.cancelCapture)

        val recoveredFinish = sm.onFinishManual(forceWhenRecording = true)
        assertEquals(QuickTalkPttState.IDLE, recoveredFinish.state)
        assertTrue(recoveredFinish.stopAndSubmit)
        assertEquals(TownHapticEvent.PTT_RELEASE, recoveredFinish.haptic)
    }

    @Test
    fun `swipe to reply mirrors drag direction and translation cleanly in RTL layouts`() {
        // LTR: right swipe (+dx) advances logical swipe and translates right (+)
        assertEquals(42f, directionalSwipeDelta(42f, isRtl = false), 0.01f)
        assertEquals(42f, directionalTranslationX(42f, isRtl = false), 0.01f)

        // RTL: left swipe (-dx) advances logical swipe and translates left (-)
        assertEquals(42f, directionalSwipeDelta(-42f, isRtl = true), 0.01f)
        assertEquals(-42f, directionalTranslationX(42f, isRtl = true), 0.01f)

        val rtlTracker = SwipeToReplyGestureTracker(latchThresholdPx = 80f)
        val wrongDir = rtlTracker.onDrag(directionalSwipeDelta(50f, isRtl = true))
        assertEquals(0f, wrongDir.visualOffsetPx, 0.01f)
        assertFalse(wrongDir.latched)

        val leftSwipe = rtlTracker.onDrag(directionalSwipeDelta(-85f, isRtl = true))
        assertTrue(leftSwipe.latched)
        assertTrue(leftSwipe.shouldFireLatchHaptic)
        assertTrue(directionalTranslationX(leftSwipe.visualOffsetPx, isRtl = true) < -80f)
    }

    @Test
    fun `swipe to reply fires latch haptic once per drag with hysteresis and damping`() {
        val tracker = SwipeToReplyGestureTracker(
            latchThresholdPx = 100f,
            releaseThresholdPx = 70f,
            maxOffsetPx = 130f,
        )

        val s1 = tracker.onDrag(45f)
        assertEquals(45f, s1.visualOffsetPx, 0.01f)
        assertFalse(s1.latched)
        assertFalse(s1.shouldFireLatchHaptic)

        // Cross threshold -> latches and fires haptic once
        val s2 = tracker.onDrag(60f) // raw = 105
        assertTrue(s2.latched)
        assertTrue(s2.shouldFireLatchHaptic)
        assertTrue(s2.visualOffsetPx > 100f && s2.visualOffsetPx < 105f)

        // Over-drag caps smoothly at maxOffsetPx with no extra haptic
        val s3 = tracker.onDrag(500f)
        assertEquals(130f, s3.visualOffsetPx, 0.01f)
        assertTrue(s3.latched)
        assertFalse(s3.shouldFireLatchHaptic)

        // Pull back into hysteresis band [70, 100) stays latched
        val tracker2 = SwipeToReplyGestureTracker(latchThresholdPx = 100f, releaseThresholdPx = 70f, maxOffsetPx = 130f)
        assertTrue(tracker2.onDrag(105f).shouldFireLatchHaptic)
        val inHysteresis = tracker2.onDrag(-25f) // raw = 80
        assertTrue(inHysteresis.latched)
        assertFalse(inHysteresis.shouldFireLatchHaptic)

        // Pull below release threshold -> unlatches
        val unlatched = tracker2.onDrag(-20f) // raw = 60
        assertFalse(unlatched.latched)

        // Re-crossing in the SAME drag re-latches without double-firing latch haptic
        val relatch = tracker2.onDrag(50f) // raw = 110
        assertTrue(relatch.latched)
        assertFalse(relatch.shouldFireLatchHaptic)

        // Ending latched drag triggers reply and resets
        assertTrue(tracker2.onDragEnd())
        assertFalse(tracker2.isLatched)
        assertEquals(0f, tracker2.currentVisualOffsetPx, 0.01f)

        // Fresh drag can fire latch haptic again
        assertTrue(tracker2.onDrag(100f).shouldFireLatchHaptic)
        tracker2.onDragCancel()
        assertFalse(tracker2.onDragEnd())
    }

    @Test
    fun `pull to refresh threshold tracker fires once per crossing and re-arms on release`() {
        val tracker = PullToRefreshThresholdTracker(threshold = 1f, resetThreshold = 0.25f)

        assertFalse(tracker.update(0.4f))
        assertFalse(tracker.update(0.95f))
        assertTrue(tracker.update(1.0f))
        assertFalse(tracker.update(1.15f))
        // Slight retreat without releasing must not re-fire
        assertFalse(tracker.update(0.85f))
        assertFalse(tracker.update(1.05f))
        // Release back near zero re-arms for next pull
        assertFalse(tracker.update(0.20f))
        assertTrue(tracker.update(1.02f))
    }

    @Test
    fun `stream transition tracker suppresses initial state and emits only start and complete edges`() {
        val tracker = StreamTransitionTracker()

        assertEquals(StreamHapticSignal.NONE, tracker.update(false))
        assertEquals(StreamHapticSignal.NONE, tracker.update(false))
        assertEquals(StreamHapticSignal.START, tracker.update(true))
        assertEquals(StreamHapticSignal.NONE, tracker.update(true))
        assertEquals(StreamHapticSignal.COMPLETE, tracker.update(false))
        assertEquals(StreamHapticSignal.NONE, tracker.update(false))

        // Opening an already-streaming room must not emit a spurious START
        val alreadyRunning = StreamTransitionTracker()
        assertEquals(StreamHapticSignal.NONE, alreadyRunning.update(true))
        assertEquals(StreamHapticSignal.COMPLETE, alreadyRunning.update(false))

        // Uncached room placeholder (ready=false) followed by initial payload carrying an active run
        // must seed cleanly without emitting a spurious START, then fire COMPLETE and real START.
        val uncached = StreamTransitionTracker()
        assertEquals(StreamHapticSignal.NONE, uncached.update(isActive = false, ready = false))
        assertEquals(StreamHapticSignal.NONE, uncached.update(isActive = true, ready = true))
        assertEquals(StreamHapticSignal.COMPLETE, uncached.update(isActive = false, ready = true))
        assertEquals(StreamHapticSignal.START, uncached.update(isActive = true, ready = true))
    }

    @Test
    fun `room detail settlement waits for unlisted placeholders and uncached rooms with history`() {
        // Unlisted placeholder (no room metadata, no messages, no runStatuses) must NOT settle early
        assertFalse(
            isRoomDetailSettledForStreamHaptics(
                nativeCoreActive = true,
                hasRoomMetadata = false,
                latestRoomSeq = 0L,
                messageCount = 0,
                runStatusCount = 0,
            ),
        )
        // Listed uncached room with known message history waits until messages or runs hydrate
        assertFalse(
            isRoomDetailSettledForStreamHaptics(
                nativeCoreActive = true,
                hasRoomMetadata = true,
                latestRoomSeq = 12L,
                messageCount = 0,
                runStatusCount = 0,
            ),
        )
        // Hydrated messages or runStatuses settle immediately
        assertTrue(
            isRoomDetailSettledForStreamHaptics(
                nativeCoreActive = true,
                hasRoomMetadata = false,
                latestRoomSeq = 0L,
                messageCount = 0,
                runStatusCount = 1,
            ),
        )
        assertTrue(
            isRoomDetailSettledForStreamHaptics(
                nativeCoreActive = true,
                hasRoomMetadata = true,
                latestRoomSeq = 12L,
                messageCount = 3,
                runStatusCount = 0,
            ),
        )
        // Brand-new listed empty room and demo/offline preview settle immediately
        assertTrue(
            isRoomDetailSettledForStreamHaptics(
                nativeCoreActive = true,
                hasRoomMetadata = true,
                latestRoomSeq = 0L,
                messageCount = 0,
                runStatusCount = 0,
            ),
        )
        assertTrue(
            isRoomDetailSettledForStreamHaptics(
                nativeCoreActive = false,
                hasRoomMetadata = false,
                latestRoomSeq = 0L,
                messageCount = 0,
                runStatusCount = 0,
            ),
        )
    }
}

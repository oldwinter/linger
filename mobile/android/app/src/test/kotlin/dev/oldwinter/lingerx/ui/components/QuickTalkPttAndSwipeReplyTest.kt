package dev.oldwinter.lingerx.ui.components

import dev.oldwinter.lingerx.core.AccountRefDto
import dev.oldwinter.lingerx.core.ActorDto
import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.CoreBridgeJson
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.CurrentIdentityDto
import dev.oldwinter.lingerx.core.HostProfileDto
import dev.oldwinter.lingerx.core.LingerUiState
import dev.oldwinter.lingerx.core.RoomDetailScopeDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoomRunStatusDto
import dev.oldwinter.lingerx.core.RoomsScopeDto
import dev.oldwinter.lingerx.core.RunStatus
import dev.oldwinter.lingerx.core.SnapshotResponseDto
import dev.oldwinter.lingerx.core.TownHapticEvent
import dev.oldwinter.lingerx.core.WorkspaceSnapshot
import dev.oldwinter.lingerx.core.identityKey
import dev.oldwinter.lingerx.core.withWorkspaceCore
import kotlinx.serialization.json.encodeToJsonElement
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
    fun `swipe move consumption contract yields to consumed child scrolls and drops missing pointers`() {
        assertTrue(shouldContinueSwipeEvent(pointerPresent = true, anyChangeConsumed = false))
        assertFalse(shouldContinueSwipeEvent(pointerPresent = true, anyChangeConsumed = true))
        assertFalse(shouldContinueSwipeEvent(pointerPresent = false, anyChangeConsumed = false))
        assertFalse(shouldContinueSwipeEvent(pointerPresent = false, anyChangeConsumed = true))
    }

    @Test
    fun `capture generation guard keeps failed start token valid for queued onError delivery`() {
        val guard = CaptureGenerationGuard()
        val captureToken = guard.nextToken()

        // Synchronous recorder.start() failure does NOT invalidate captureToken, so the queued
        // Dispatchers.Main onError coroutine still sees isCurrent(captureToken) == true.
        assertTrue(guard.isCurrent(captureToken))
        assertFalse(guard.isStopping())

        // Once onError delivers, it invalidates the token so no duplicate error runs.
        guard.invalidate()
        assertFalse(guard.isCurrent(captureToken))
    }

    @Test
    fun `capture generation guard prevents re-entrant double-tap stop from discarding first clip`() {
        val guard = CaptureGenerationGuard()
        val captureToken = guard.nextToken()
        assertTrue(guard.isCurrent(captureToken))

        // First Stop tap claims the stop token and immediately rejects queued onProgress callbacks
        val firstStop = guard.tryBeginStop()
        assertTrue(firstStop != null)
        assertTrue(guard.isStopping())
        assertFalse(guard.isCurrent(captureToken))

        // Re-entrant second tap while IO stop is in flight returns null and preserves firstStop
        assertNull(guard.tryBeginStop())
        assertTrue(guard.isStopping())

        // Late 60s onAutoStopped racing an in-flight manual stop is rejected
        assertNull(guard.tryClaimAutoStop(captureToken))

        // First stop completes and commits exactly once
        assertTrue(guard.completeStop(firstStop!!))
        assertFalse(guard.isStopping())
        assertFalse(guard.completeStop(firstStop))
    }

    @Test
    fun `capture generation guard claims auto-stop once and lets cancel abort in-flight manual stop`() {
        val guard = CaptureGenerationGuard()
        val capture1 = guard.nextToken()

        // 60s auto-stop claims capture1 on audio thread, blocking concurrent manual stop and stale progress
        val autoToken = guard.tryClaimAutoStop(capture1)
        assertTrue(autoToken != null)
        assertTrue(guard.isStopping())
        assertFalse(guard.isCurrent(capture1))
        assertNull(guard.tryBeginStop())
        assertNull(guard.tryClaimAutoStop(capture1))
        assertTrue(guard.completeStop(autoToken!!))
        assertFalse(guard.isStopping())

        // New capture starts; manual stop begins, then user cancels/dismisses before IO finishes
        val capture2 = guard.nextToken()
        val inFlightStop = guard.tryBeginStop()
        assertTrue(inFlightStop != null)
        assertTrue(guard.isStopping())

        guard.invalidate()
        assertFalse(guard.isStopping())
        assertFalse(guard.isCurrent(capture2))
        assertFalse(guard.completeStop(inFlightStop!!))
    }

    @Test
    fun `room detail settlement waits until live room detail hydrates across uncached and switched rooms`() {
        // Offline/demo preview settles immediately
        val offlineState = LingerUiState(nativeCoreActive = false)
        assertTrue(offlineState.isRoomDetailHydrated("r1"))
        assertTrue(isRoomDetailSettledForStreamHaptics(nativeCoreActive = false, detailHydrated = false))

        // Uncached listed room (even with latestRoomSeq == 0) must NOT settle before room:<id> arrives
        val uncachedEmptySeq = LingerUiState(
            nativeCoreActive = true,
            activeRoomDetail = RoomDetailScopeDto(
                roomId = "r1",
                room = RoomListItemDto(id = "r1", name = "Fresh Room", latestRoomSeq = 0L),
            ),
            hydratedRoomIds = emptySet(),
        )
        assertFalse(uncachedEmptySeq.isRoomDetailHydrated("r1"))
        assertFalse(isRoomDetailSettledForStreamHaptics(nativeCoreActive = true, detailHydrated = false))

        // Unlisted placeholder (room == null) must NOT settle before room:<id> arrives
        val unlistedStub = LingerUiState(
            nativeCoreActive = true,
            activeRoomDetail = RoomDetailScopeDto(roomId = "thread-1", room = null),
            hydratedRoomIds = emptySet(),
        )
        assertFalse(unlistedStub.isRoomDetailHydrated("thread-1"))

        // Switching rooms while activeRoomDetail still holds the previous room must NOT settle for new room
        val staleOtherRoom = LingerUiState(
            nativeCoreActive = true,
            activeRoomDetail = RoomDetailScopeDto(roomId = "r1"),
            hydratedRoomIds = setOf("r1", "r2"),
        )
        assertFalse(staleOtherRoom.isRoomDetailHydrated("r2"))
        assertTrue(staleOtherRoom.isRoomDetailHydrated("r1"))

        // Once room:<id> arrives for the active room (even an empty room), it settles cleanly
        val hydratedEmpty = uncachedEmptySeq.copy(hydratedRoomIds = setOf("r1"))
        assertTrue(hydratedEmpty.isRoomDetailHydrated("r1"))
        assertTrue(isRoomDetailSettledForStreamHaptics(nativeCoreActive = true, detailHydrated = true))

        // Switching workspace/host clears hydratedRoomIds so stale hydration never leaks across hosts
        val switched = hydratedEmpty.copy(
            route = AppRoute.RoomChat("r1"),
            roomsScope = RoomsScopeDto(rooms = listOf(RoomListItemDto(id = "r1", name = "Fresh Room"))),
        ).withWorkspaceCore(CoreScopeDto(phase = "disconnected", activeHost = null, tenantId = null))
        assertTrue(switched.hydratedRoomIds.isEmpty())
        assertFalse(switched.isRoomDetailHydrated("r1"))
    }

    @Test
    fun `workspace snapshot room hydration suppresses spurious stream start on uncached active room`() {
        val host = HostProfileDto(id = "studio", accountId = "alex", tenantId = "team")
        val actor = ActorDto("me", "team", "human")
        val core = CoreScopeDto(
            activeHost = host,
            phase = "connected",
            tenantId = "team",
            identity = CurrentIdentityDto(listOf(actor), AccountRefDto("alex")),
        )
        val room = RoomListItemDto(id = "r-active", tenantId = "team", name = "Fresh Room", latestRoomSeq = 0L)
        val uncachedOpen = LingerUiState(
            nativeCoreActive = true,
            core = core,
            route = AppRoute.RoomChat(room.id),
            roomsScope = RoomsScopeDto(rooms = listOf(room)),
            activeRoomDetail = RoomDetailScopeDto(roomId = room.id, room = room),
            hydratedRoomIds = emptySet(),
        )

        val tracker = StreamTransitionTracker()
        // Before room:<id> arrives, even though latestRoomSeq == 0, room is NOT hydrated -> NONE
        assertFalse(uncachedOpen.isRoomDetailHydrated(room.id))
        assertEquals(
            StreamHapticSignal.NONE,
            tracker.update(
                isActive = uncachedOpen.activeRoomDetail?.runStatuses?.any { it.isActive } == true,
                ready = isRoomDetailSettledForStreamHaptics(true, uncachedOpen.isRoomDetailHydrated(room.id)),
            ),
        )

        // First room:<id> snapshot arrives with a pre-existing active run -> hydrates atomically, seeds active, NO START!
        val activeRun = RoomRunStatusDto(runId = "run-1", roomId = room.id, status = RunStatus.ACTIVE)
        assertTrue(activeRun.isActive)
        val activeSnap = SnapshotResponseDto(
            ok = true,
            rev = 10L,
            data = mapOf(
                "room:${room.id}" to CoreBridgeJson.encodeToJsonElement(
                    RoomDetailScopeDto(roomId = room.id, room = room, runStatuses = listOf(activeRun)),
                ),
            ),
        )
        val hydrated = checkNotNull(WorkspaceSnapshot(activeSnap, uncachedOpen.identityKey()).merge(uncachedOpen))
        assertTrue(hydrated.isRoomDetailHydrated(room.id))
        assertEquals(
            StreamHapticSignal.NONE,
            tracker.update(
                isActive = hydrated.activeRoomDetail?.runStatuses?.any { it.isActive } == true,
                ready = isRoomDetailSettledForStreamHaptics(true, hydrated.isRoomDetailHydrated(room.id)),
            ),
        )

        // When that run finishes -> emits COMPLETE; a subsequent new run -> emits START
        assertEquals(StreamHapticSignal.COMPLETE, tracker.update(isActive = false, ready = true))
        assertEquals(StreamHapticSignal.START, tracker.update(isActive = true, ready = true))
    }
}

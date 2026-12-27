package dev.oldwinter.lingerx.core

import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RunStopRetryStateTest {

    @Test
    fun beginStopDeduplicatesDoubleTapAndTransitionsToRetryAfterEightSecondTimeout() {
        val initial = RunStopRetryState()
        val stopping = initial.beginStop(
            roomId = "room_1",
            runId = "run_a",
            nowMs = 1_000L,
            requestId = "req_a1",
        )
        assertEquals(RunStopPhase.STOPPING, stopping.phase)
        assertEquals("req_a1", stopping.requestId)
        assertEquals(1, stopping.attemptCount)

        // Rapid double-tap while STOPPING is deduplicated.
        val dup = stopping.beginStop(
            roomId = "room_1",
            runId = "run_a",
            nowMs = 1_200L,
            requestId = "req_a2",
        )
        assertEquals(stopping, dup)

        // cancel_requested receipt keeps state STOPPING until terminal confirmation or timeout.
        val acked = stopping.onCancelAck("room_1", "run_a", "req_a1", status = "cancel_requested")
        assertEquals(RunStopPhase.STOPPING, acked.phase)

        // Before 8 seconds, timeout does not trigger.
        val beforeTimeout = acked.onTimeout("room_1", "run_a", "req_a1", nowMs = 8_999L)
        assertEquals(RunStopPhase.STOPPING, beforeTimeout.phase)

        // At 8 seconds, transitions to RETRY_REQUIRED with TIMEOUT reason.
        val timedOut = acked.onTimeout("room_1", "run_a", "req_a1", nowMs = 9_000L)
        assertEquals(RunStopPhase.RETRY_REQUIRED, timedOut.phase)
        assertEquals(RunStopFailureReason.TIMEOUT, timedOut.failureReason)

        // Retry reuses the same idempotent requestId and increments attemptCount.
        val retrying = timedOut.beginStop(
            roomId = "room_1",
            runId = "run_a",
            nowMs = 10_000L,
            requestId = "req_new_should_not_override",
        )
        assertEquals(RunStopPhase.STOPPING, retrying.phase)
        assertEquals("req_a1", retrying.requestId)
        assertEquals(2, retrying.attemptCount)
        assertNull(retrying.failureReason)

        // Server-confirmed canceled transitions cleanly to STOPPED.
        val stopped = retrying.onCancelAck("room_1", "run_a", "req_a1", status = "canceled")
        assertEquals(RunStopPhase.STOPPED, stopped.phase)
    }

    @Test
    fun lateReceiptsAndTimeoutsFromPreviousRunAreIgnoredAndSwitchingRunClearsState() {
        val stoppingA = RunStopRetryState().beginStop(
            roomId = "room_1",
            runId = "run_a",
            nowMs = 1_000L,
            requestId = "req_a1",
        )
        val failedA = stoppingA.onCancelFailure(
            roomId = "room_1",
            runId = "run_a",
            requestId = "req_a1",
            reason = RunStopFailureReason.SERVER_UNCONFIRMED,
            errorMessage = "503",
        )
        assertEquals(RunStopPhase.RETRY_REQUIRED, failedA.phase)

        // Switching to new active Run B immediately clears Run A's retry prompt.
        val afterSwitch = failedA.reconcileActiveRun(activeRoomId = "room_1", activeRunId = "run_b")
        assertEquals(RunStopPhase.IDLE, afterSwitch.phase)
        assertEquals("", afterSwitch.runId)

        // Start stopping Run B with its own triple.
        val stoppingB = afterSwitch.beginStop(
            roomId = "room_1",
            runId = "run_b",
            nowMs = 20_000L,
            requestId = "req_b1",
        )

        // Late ack, late failure, and late timeout for Run A must NOT mutate Run B.
        assertEquals(
            stoppingB,
            stoppingB.onCancelAck("room_1", "run_a", "req_a1", status = "canceled", confirmedTerminal = true),
        )
        assertEquals(
            stoppingB,
            stoppingB.onCancelFailure("room_1", "run_a", "req_a1", RunStopFailureReason.NETWORK_ERROR),
        )
        assertEquals(
            stoppingB,
            stoppingB.onTimeout("room_1", "run_a", "req_a1", nowMs = 30_000L),
        )
        // Wrong requestId for Run B must also be ignored.
        assertEquals(
            stoppingB,
            stoppingB.onCancelAck("room_1", "run_b", "wrong_req", status = "canceled", confirmedTerminal = true),
        )

        // Leaving room or Run B finishing clears state immediately.
        assertEquals(
            RunStopPhase.IDLE,
            stoppingB.reconcileActiveRun(activeRoomId = "room_2", activeRunId = "run_b").phase,
        )
        assertEquals(
            RunStopPhase.IDLE,
            stoppingB.reconcileActiveRun(activeRoomId = "room_1", activeRunId = "run_b", activeRunIsTerminal = true).phase,
        )
    }

    @Test
    fun selectActiveStopTargetRunComparesInstantsBeforeBreakingTies() {
        val older = RoomRunStatusDto(
            runId = "z",
            roomId = "room_1",
            status = RunStatus.ACTIVE,
            createdAt = "2026-12-24T10:00:00.123Z",
            updatedAt = "2026-12-24T10:00:00.123Z",
        )
        val newer = older.copy(runId = "a", createdAt = "2026-12-24T10:00:00.123456Z")
        val updated = newer.copy(
            createdAt = "2026-12-24T10:00:00.123000Z",
            updatedAt = "2026-12-24T10:00:00.123456Z",
        )
        assertEquals(newer, selectActiveStopTargetRun(listOf(older, newer), "room_1"))
        assertEquals(updated, selectActiveStopTargetRun(listOf(updated, older), "room_1"))
    }

    @Test
    fun selectActiveStopTargetRunKeepsStopVisibleAcrossCompactionAndFollowUpOverlap() {
        val repliedCompactionRun = RoomRunStatusDto(
            runId = "run_compact_1",
            roomId = "room_1",
            status = RunStatus.ACTIVE,
            replied = true,
            createdAt = "2026-12-24T10:00:00Z",
            updatedAt = "2026-12-24T10:00:05Z",
        )
        val followUpRun = RoomRunStatusDto(
            runId = "run_followup_2",
            roomId = "room_1",
            status = RunStatus.ACTIVE,
            replied = false,
            createdAt = "2026-12-24T10:00:06Z",
            updatedAt = "2026-12-24T10:00:06Z",
        )
        val otherRoomRun = RoomRunStatusDto(
            runId = "run_other_room",
            roomId = "room_2",
            status = RunStatus.ACTIVE,
            replied = false,
            createdAt = "2026-12-24T10:00:09Z",
        )

        val selected = selectActiveStopTargetRun(
            listOf(repliedCompactionRun, followUpRun, otherRoomRun),
            roomId = "room_1",
        )
        assertNotNull(selected)
        assertEquals("run_followup_2", selected?.runId)

        // Even when two unreplied active runs overlap, selection never returns null (unlike singleOrNull).
        val concurrentFollowUp = followUpRun.copy(
            runId = "run_followup_3",
            createdAt = "2026-12-24T10:00:10Z",
            updatedAt = "2026-12-24T10:00:10Z",
        )
        val newest = selectActiveStopTargetRun(
            listOf(followUpRun, concurrentFollowUp),
            roomId = "room_1",
        )
        assertEquals("run_followup_3", newest?.runId)

        // Completed/aborted runs are not stoppable.
        val doneOnly = selectActiveStopTargetRun(
            listOf(followUpRun.copy(status = RunStatus.COMPLETED)),
            roomId = "room_1",
        )
        assertNull(doneOnly)
    }

    @Test
    fun canStopRunAllowsStoppingTargetDuringMultiRunCompactionTransition() {
        val host = HostProfileDto(id = "host_1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val owner = ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")
        val core = CoreScopeDto(
            phase = "connected",
            online = true,
            activeHost = host,
            identity = CurrentIdentityDto(listOf(owner), AccountRefDto("acc_1")),
            tenantId = "ten_1",
        )
        val room = RoomListItemDto(id = "room_1", tenantId = "ten_1", name = "General")
        val compactionRun = RoomRunStatusDto(
            runId = "run_compact_1",
            roomId = "room_1",
            status = RunStatus.ACTIVE,
            replied = true,
        )
        val followUpRun = RoomRunStatusDto(
            runId = "run_followup_2",
            roomId = "room_1",
            status = RunStatus.ACTIVE,
            replied = false,
        )
        val state = LingerUiState(
            route = AppRoute.RoomChat("room_1"),
            nativeCoreActive = true,
            core = core,
            roomsScope = RoomsScopeDto(rooms = listOf(room)),
            activeRoomDetail = RoomDetailScopeDto(
                roomId = "room_1",
                room = room,
                runStatuses = listOf(compactionRun, followUpRun),
            ),
        )
        assertTrue(state.canStopRun(state, "room_1", "run_followup_2"))
        assertFalse(state.canStopRun(state, "room_1", "run_missing"))
    }

    @Test
    fun lateFailureFromAttemptOneNeverDowngradesAttemptTwoStoppingOrStopped() {
        val attempt1 = RunStopRetryState().beginStop(
            roomId = "room_1",
            runId = "run_a",
            nowMs = 1_000L,
            requestId = "req_k",
            attemptSeq = 1L,
        )
        val timedOut1 = attempt1.onTimeout(
            roomId = "room_1",
            runId = "run_a",
            requestId = "req_k",
            nowMs = 9_000L,
            attemptSeq = 1L,
        )
        assertEquals(RunStopPhase.RETRY_REQUIRED, timedOut1.phase)

        // Attempt 2 reuses wire requestId = req_k but advances attemptSeq to 2.
        val attempt2 = timedOut1.beginStop(
            roomId = "room_1",
            runId = "run_a",
            nowMs = 10_000L,
            attemptSeq = 2L,
        )
        assertEquals(RunStopPhase.STOPPING, attempt2.phase)
        assertEquals("req_k", attempt2.requestId)
        assertEquals(2L, attempt2.attemptSeq)

        // Case A: Attempt 1 fails late while Attempt 2 is still STOPPING -> Attempt 2 stays STOPPING.
        val afterLateFailDuringStopping = attempt2.onCancelFailure(
            roomId = "room_1",
            runId = "run_a",
            requestId = "req_k",
            reason = RunStopFailureReason.SERVER_UNCONFIRMED,
            attemptSeq = 1L,
        )
        assertEquals(attempt2, afterLateFailDuringStopping)

        // Late timeout from Attempt 1 must also be ignored during Attempt 2.
        val afterLateTimeoutDuringStopping = attempt2.onTimeout(
            roomId = "room_1",
            runId = "run_a",
            requestId = "req_k",
            nowMs = 18_500L,
            attemptSeq = 1L,
        )
        assertEquals(attempt2, afterLateTimeoutDuringStopping)

        // Case B: Attempt 2 confirms STOPPED -> late Attempt 1 failure must never downgrade STOPPED.
        val stopped2 = attempt2.onCancelAck(
            roomId = "room_1",
            runId = "run_a",
            requestId = "req_k",
            status = "canceled",
            confirmedTerminal = true,
            attemptSeq = 2L,
        )
        assertEquals(RunStopPhase.STOPPED, stopped2.phase)
        val afterLateFailAfterStopped = stopped2.onCancelFailure(
            roomId = "room_1",
            runId = "run_a",
            requestId = "req_k",
            reason = RunStopFailureReason.NETWORK_ERROR,
            attemptSeq = 1L,
        )
        assertEquals(RunStopPhase.STOPPED, afterLateFailAfterStopped.phase)
    }

    @Test
    fun canStopRunRejectsStaleRepliedRunAndCanViewRoomStopControlSurvivesGlobalBusy() {
        val host = HostProfileDto(id = "host_1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val owner = ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")
        val core = CoreScopeDto(
            phase = "connected",
            online = true,
            activeHost = host,
            identity = CurrentIdentityDto(listOf(owner), AccountRefDto("acc_1")),
            tenantId = "ten_1",
        )
        val room = RoomListItemDto(id = "room_1", tenantId = "ten_1", name = "General")
        val repliedOldRun = RoomRunStatusDto(
            runId = "run_compact_1",
            roomId = "room_1",
            status = RunStatus.ACTIVE,
            replied = true,
            createdAt = "2026-12-24T10:00:00Z",
        )
        val newFollowUpRun = RoomRunStatusDto(
            runId = "run_followup_2",
            roomId = "room_1",
            status = RunStatus.ACTIVE,
            replied = false,
            createdAt = "2026-12-24T10:00:05Z",
        )
        val state = LingerUiState(
            route = AppRoute.RoomChat("room_1"),
            nativeCoreActive = true,
            core = core,
            roomsScope = RoomsScopeDto(rooms = listOf(room)),
            activeRoomDetail = RoomDetailScopeDto(
                roomId = "room_1",
                room = room,
                runStatuses = listOf(repliedOldRun, newFollowUpRun),
            ),
        )
        // Only the active stop target (run_followup_2) is accepted; stale replied run_compact_1 is rejected.
        assertTrue(state.canStopRun(state, "room_1", "run_followup_2"))
        assertFalse(state.canStopRun(state, "room_1", "run_compact_1"))

        // Global busy must not hide the stop control (it stays viewable and disabled).
        val busyState = state.copy(busy = true)
        assertTrue(busyState.canViewRoomStopControl("room_1"))
        assertFalse(busyState.canWriteRoom("room_1"))
    }

    private fun activeChatState(roomId: String = "room_1", runId: String = "run_a"): LingerUiState {
        val host = HostProfileDto(id = "host_1", name = "Studio", accountId = "acc_1", tenantId = "ten_1")
        val owner = ActorDto(id = "act_1", tenantId = "ten_1", kind = "human")
        val core = CoreScopeDto(
            phase = "connected",
            online = true,
            activeHost = host,
            identity = CurrentIdentityDto(listOf(owner), AccountRefDto("acc_1")),
            tenantId = "ten_1",
        )
        val room = RoomListItemDto(id = roomId, tenantId = "ten_1", name = "General")
        val activeRun = RoomRunStatusDto(
            runId = runId,
            roomId = roomId,
            status = RunStatus.ACTIVE,
            replied = false,
            createdAt = "2026-12-24T10:00:00Z",
        )
        return LingerUiState(
            route = AppRoute.RoomChat(roomId),
            nativeCoreActive = true,
            core = core,
            roomsScope = RoomsScopeDto(rooms = listOf(room)),
            activeRoomDetail = RoomDetailScopeDto(
                roomId = roomId,
                room = room,
                runStatuses = listOf(activeRun),
            ),
        )
    }

    @Test
    fun matchesAttemptRequiresStoppingPhaseSoTimedOutAttemptsCannotDispatchLate() {
        val stopping = RunStopRetryState().beginStop(
            roomId = "room_1",
            runId = "run_a",
            nowMs = 1_000L,
            requestId = "req_1",
            attemptSeq = 1L,
        )
        assertTrue(stopping.matchesAttempt("room_1", "run_a", "req_1", 1L))

        val timedOut = stopping.onTimeout(
            roomId = "room_1",
            runId = "run_a",
            requestId = "req_1",
            nowMs = 9_000L,
            attemptSeq = 1L,
        )
        assertEquals(RunStopPhase.RETRY_REQUIRED, timedOut.phase)
        assertFalse(timedOut.matchesAttempt("room_1", "run_a", "req_1", 1L))

        val stopped = stopping.onCancelAck(
            roomId = "room_1",
            runId = "run_a",
            requestId = "req_1",
            status = "canceled",
            attemptSeq = 1L,
        )
        assertEquals(RunStopPhase.STOPPED, stopped.phase)
        assertFalse(stopped.matchesAttempt("room_1", "run_a", "req_1", 1L))
    }

    @Test
    fun retryDispatchesImmediatelyWhileFirstAttemptIsBlockedAndLateFailureDoesNotPollute() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            val scope = CoroutineScope(SupervisorJob() + main)
            val state = activeChatState()
            val clockMs = AtomicLong(1_000L)
            val attempt1Entered = CountDownLatch(1)
            val releaseAttempt1 = CountDownLatch(1)
            val attempt1Done = CountDownLatch(1)
            val attempt2Entered = CountDownLatch(1)
            val attempt2Done = CountDownLatch(1)
            val callCount = AtomicInteger(0)
            val dispatchedRequestIds = Collections.synchronizedList(mutableListOf<String>())
            val toasts = Collections.synchronizedList(mutableListOf<RoomRunStopToast>())

            val coordinator = RoomRunStopCoordinator(
                scope = scope,
                workspaceScope = scope,
                currentState = { state },
                currentTicket = { 1L },
                dispatchCancel = { _, runId, reqId ->
                    dispatchedRequestIds.add(reqId)
                    if (callCount.incrementAndGet() == 1) {
                        attempt1Entered.countDown()
                        assertTrue("timed out waiting to release attempt 1", releaseAttempt1.await(5, TimeUnit.SECONDS))
                        ActionResponseDto(ok = false, message = "late 503 from hung attempt 1")
                    } else {
                        attempt2Entered.countDown()
                        ActionResponseDto(
                            ok = true,
                            data = buildJsonObject {
                                put("run_id", runId)
                                put("status", "canceled")
                            },
                        )
                    }
                },
                onToast = { toasts.add(it) },
                ioDispatcher = Dispatchers.IO,
                nowMs = { clockMs.get() },
                timeoutMs = 80L,
            )

            try {
                // Attempt 1 starts and hangs indefinitely inside dispatchCancel.
                withContext(main) {
                    coordinator.stopRoomRun(state, "room_1", "run_a") { attempt1Done.countDown() }
                }
                assertTrue("attempt 1 did not enter dispatchCancel", attempt1Entered.await(3, TimeUnit.SECONDS))

                // Advance virtual clock across the 80ms test timeout window so onTimeout fires cleanly.
                clockMs.set(9_500L)
                val retryState = withTimeout(3_000L) {
                    coordinator.state.first { it.phase == RunStopPhase.RETRY_REQUIRED }
                }
                assertEquals(RunStopFailureReason.TIMEOUT, retryState.failureReason)
                val firstRequestId = retryState.requestId
                assertEquals(1L, attempt1Done.count)

                // User taps Retry while Attempt 1 is STILL blocked: Attempt 2 must dispatch
                // immediately and succeed before Attempt 1 ever unblocks.
                withContext(main) {
                    coordinator.stopRoomRun(
                        origin = state,
                        roomId = "room_1",
                        runId = "run_a",
                        expectedRequestId = firstRequestId,
                    ) { attempt2Done.countDown() }
                }
                assertTrue(
                    "attempt 2 was blocked behind hung attempt 1 instead of dispatching immediately",
                    attempt2Entered.await(2, TimeUnit.SECONDS),
                )
                assertTrue("attempt 2 did not finish while attempt 1 stayed hung", attempt2Done.await(2, TimeUnit.SECONDS))

                val stoppedState = withContext(main) { coordinator.state.value }
                assertEquals(RunStopPhase.STOPPED, stoppedState.phase)
                assertEquals(2L, stoppedState.attemptSeq)
                assertEquals(listOf(firstRequestId, firstRequestId), dispatchedRequestIds)

                val toastsBeforeLateReturn = toasts.toList()
                // Now unblock hung Attempt 1 with a late 503 failure; it must NOT downgrade STOPPED or emit an error toast.
                releaseAttempt1.countDown()
                assertTrue("attempt 1 did not settle after release", attempt1Done.await(3, TimeUnit.SECONDS))

                val finalState = withContext(main) { coordinator.state.value }
                assertEquals(RunStopPhase.STOPPED, finalState.phase)
                assertEquals(2L, finalState.attemptSeq)
                assertNull(finalState.failureReason)
                assertEquals(toastsBeforeLateReturn, toasts.toList())
            } finally {
                releaseAttempt1.countDown()
                scope.cancel()
            }
        }
    }

    @Test
    fun queuedAttemptTimedOutBeforeIoExecutionDoesNotDispatchLate() = runBlocking {
        Executors.newSingleThreadExecutor().asCoroutineDispatcher().use { main ->
            val ioExecutor = Executors.newSingleThreadExecutor()
            ioExecutor.asCoroutineDispatcher().use { singleIo ->
                val scope = CoroutineScope(SupervisorJob() + main)
                val state = activeChatState()
                val clockMs = AtomicLong(1_000L)
                val ioOccupied = CountDownLatch(1)
                val releaseIo = CountDownLatch(1)
                val attemptDone = CountDownLatch(1)
                val dispatches = AtomicInteger(0)
                val toasts = Collections.synchronizedList(mutableListOf<RoomRunStopToast>())

                // Occupy the single-threaded test IO executor so Attempt 1 stays queued past timeout.
                val blocker = ioExecutor.submit {
                    ioOccupied.countDown()
                    releaseIo.await(5, TimeUnit.SECONDS)
                }
                assertTrue(ioOccupied.await(2, TimeUnit.SECONDS))

                val coordinator = RoomRunStopCoordinator(
                    scope = scope,
                    workspaceScope = scope,
                    currentState = { state },
                    currentTicket = { 1L },
                    dispatchCancel = { _, _, _ ->
                        dispatches.incrementAndGet()
                        ActionResponseDto(ok = true)
                    },
                    onToast = { toasts.add(it) },
                    ioDispatcher = singleIo,
                    nowMs = { clockMs.get() },
                    timeoutMs = 80L,
                )

                try {
                    withContext(main) {
                        coordinator.stopRoomRun(state, "room_1", "run_a") { attemptDone.countDown() }
                    }
                    clockMs.set(9_500L)
                    val timedOut = withTimeout(3_000L) {
                        coordinator.state.first { it.phase == RunStopPhase.RETRY_REQUIRED }
                    }
                    assertEquals(RunStopFailureReason.TIMEOUT, timedOut.failureReason)

                    // Release the IO thread after timeout: queued Attempt 1 must see matchesAttempt == false
                    // and skip dispatchCancel without emitting a duplicate NOT_DELIVERED toast.
                    releaseIo.countDown()
                    blocker.get(3, TimeUnit.SECONDS)
                    assertTrue(attemptDone.await(3, TimeUnit.SECONDS))
                    assertEquals(0, dispatches.get())
                    assertEquals(listOf(RoomRunStopToast.TIMEOUT), toasts.toList())
                } finally {
                    releaseIo.countDown()
                    scope.cancel()
                }
            }
        }
    }
}

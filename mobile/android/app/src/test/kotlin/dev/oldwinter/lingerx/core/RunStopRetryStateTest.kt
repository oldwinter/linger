package dev.oldwinter.lingerx.core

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
}

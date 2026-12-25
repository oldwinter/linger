package dev.oldwinter.lingerx.core

import java.util.UUID

const val RUN_STOP_TIMEOUT_MS: Long = 8_000L

enum class RunStopPhase {
    IDLE,
    STOPPING,
    RETRY_REQUIRED,
    STOPPED,
}

enum class RunStopFailureReason {
    NETWORK_ERROR,
    SERVER_UNCONFIRMED,
    TIMEOUT,
    OFFLINE,
}

/**
 * Pure state machine for stopping an active Room Run.
 *
 * Anti-mis-stop & out-of-order invariants:
 * - Online idempotency keeps the same `requestId` across retries for `(roomId, runId)`.
 * - Every local attempt gets a monotonic `attemptSeq` so a late failure or timeout
 *   from Attempt 1 can never downgrade Attempt 2 (neither while `STOPPING` nor after
 *   reaching terminal `STOPPED`).
 * - Switching to a new `runId`, reaching a terminal state, leaving the foreground
 *   chat route, or switching workspace immediately clears the prior state.
 */
data class RunStopRetryState(
    val roomId: String = "",
    val runId: String = "",
    val requestId: String = "",
    val attemptSeq: Long = 0L,
    val phase: RunStopPhase = RunStopPhase.IDLE,
    val attemptCount: Int = 0,
    val startedAtMs: Long? = null,
    val failureReason: RunStopFailureReason? = null,
    val errorMessage: String? = null,
) {
    fun matchesRun(roomId: String, runId: String): Boolean =
        phase != RunStopPhase.IDLE &&
            roomId.isNotBlank() &&
            runId.isNotBlank() &&
            this.roomId == roomId &&
            this.runId == runId

    fun matchesRequest(roomId: String, runId: String, requestId: String): Boolean =
        matchesRun(roomId, runId) &&
            requestId.isNotBlank() &&
            this.requestId == requestId

    fun matchesAttempt(
        roomId: String,
        runId: String,
        requestId: String,
        attemptSeq: Long,
    ): Boolean =
        matchesRequest(roomId, runId, requestId) &&
            attemptSeq > 0L &&
            this.attemptSeq == attemptSeq

    fun beginStop(
        roomId: String,
        runId: String,
        nowMs: Long,
        requestId: String = newRunStopRequestId(runId),
        attemptSeq: Long = this.attemptSeq + 1L,
    ): RunStopRetryState {
        val cleanRoom = roomId.trim()
        val cleanRun = runId.trim()
        if (cleanRoom.isEmpty() || cleanRun.isEmpty()) return this

        // Deduplicate double-taps while a stop for this exact (room, run) is already in flight
        // or already confirmed stopped.
        if ((phase == RunStopPhase.STOPPING || phase == RunStopPhase.STOPPED) &&
            this.roomId == cleanRoom &&
            this.runId == cleanRun
        ) {
            return this
        }

        // Reuse the idempotent wire request_id when retrying the exact same (room, run).
        val effectiveRequestId = if (
            this.roomId == cleanRoom &&
            this.runId == cleanRun &&
            this.requestId.isNotBlank() &&
            phase == RunStopPhase.RETRY_REQUIRED
        ) {
            this.requestId
        } else {
            requestId.trim().ifEmpty { newRunStopRequestId(cleanRun) }
        }

        val nextAttempt = if (this.roomId == cleanRoom && this.runId == cleanRun) {
            attemptCount + 1
        } else {
            1
        }
        val nextSeq = maxOf(attemptSeq, this.attemptSeq + 1L)

        return RunStopRetryState(
            roomId = cleanRoom,
            runId = cleanRun,
            requestId = effectiveRequestId,
            attemptSeq = nextSeq,
            phase = RunStopPhase.STOPPING,
            attemptCount = nextAttempt,
            startedAtMs = nowMs,
            failureReason = null,
            errorMessage = null,
        )
    }

    fun onCancelAck(
        roomId: String,
        runId: String,
        requestId: String,
        status: String,
        confirmedTerminal: Boolean = false,
        attemptSeq: Long = this.attemptSeq,
    ): RunStopRetryState {
        if (!matchesRequest(roomId, runId, requestId)) return this
        if (phase == RunStopPhase.STOPPED) return this
        val normalized = status.trim().lowercase()
        val terminal = confirmedTerminal || normalized == "canceled" || normalized == "already_terminal"
        if (!terminal) {
            // cancel_requested is only a receipt; remain STOPPING until terminal confirmation or 8s timeout.
            // Ignore stale non-terminal receipts from earlier attempts.
            if (!matchesAttempt(roomId, runId, requestId, attemptSeq)) return this
            return this
        }
        return copy(
            phase = RunStopPhase.STOPPED,
            failureReason = null,
            errorMessage = null,
        )
    }

    fun onCancelFailure(
        roomId: String,
        runId: String,
        requestId: String,
        reason: RunStopFailureReason,
        errorMessage: String? = null,
        attemptSeq: Long = this.attemptSeq,
    ): RunStopRetryState {
        if (phase != RunStopPhase.STOPPING) return this
        if (!matchesAttempt(roomId, runId, requestId, attemptSeq)) return this
        return copy(
            phase = RunStopPhase.RETRY_REQUIRED,
            failureReason = reason,
            errorMessage = errorMessage?.takeIf { it.isNotBlank() },
        )
    }

    fun onTimeout(
        roomId: String,
        runId: String,
        requestId: String,
        nowMs: Long,
        timeoutMs: Long = RUN_STOP_TIMEOUT_MS,
        attemptSeq: Long = this.attemptSeq,
    ): RunStopRetryState {
        if (phase != RunStopPhase.STOPPING) return this
        if (!matchesAttempt(roomId, runId, requestId, attemptSeq)) return this
        val started = startedAtMs ?: return this
        if (nowMs - started < timeoutMs) return this
        return copy(
            phase = RunStopPhase.RETRY_REQUIRED,
            failureReason = RunStopFailureReason.TIMEOUT,
            errorMessage = null,
        )
    }

    fun reconcileActiveRun(
        activeRoomId: String?,
        activeRunId: String?,
        activeRunIsTerminal: Boolean = false,
    ): RunStopRetryState {
        if (phase == RunStopPhase.IDLE) return this
        val cleanRoom = activeRoomId?.trim().orEmpty()
        val cleanRun = activeRunId?.trim().orEmpty()
        if (cleanRoom.isEmpty() || cleanRun.isEmpty() || activeRunIsTerminal || cleanRoom != roomId || cleanRun != runId) {
            return RunStopRetryState()
        }
        return this
    }

    fun reset(): RunStopRetryState = RunStopRetryState()
}

fun newRunStopRequestId(runId: String): String =
    "stop_${runId.trim()}_${UUID.randomUUID().toString().replace("-", "").take(12)}"

/**
 * Picks the active Run to stop for [roomId].
 *
 * Unlike `singleOrNull`, this stays resilient when an older replied or
 * compaction-transition run briefly overlaps with a newly started follow-up run:
 * unreplied active runs always win over already-replied active runs, and ties
 * resolve deterministically to the newest run.
 */
fun selectActiveStopTargetRun(runs: List<RoomRunStatusDto>, roomId: String): RoomRunStatusDto? {
    val cleanRoom = roomId.trim()
    if (cleanRoom.isEmpty()) return null
    val active = runs.filter { it.isActive && it.roomId == cleanRoom && it.runId.isNotBlank() }
    if (active.isEmpty()) return null
    if (active.size == 1) return active[0]
    return active.maxWithOrNull(
        compareBy<RoomRunStatusDto>(
            { !it.replied },
            { parseDecisionInstant(it.createdAt)?.toEpochMilli() ?: Long.MIN_VALUE },
            { it.createdAt },
            { parseDecisionInstant(it.updatedAt)?.toEpochMilli() ?: Long.MIN_VALUE },
            { it.updatedAt },
            { it.eventOrdinal },
            { it.runId },
        ),
    )
}

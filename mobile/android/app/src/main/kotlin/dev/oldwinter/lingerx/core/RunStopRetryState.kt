package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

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
        phase == RunStopPhase.STOPPING &&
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

internal enum class RoomRunStopToast(val isError: Boolean) {
    OFFLINE(isError = true),
    TIMEOUT(isError = true),
    NOT_DELIVERED(isError = true),
    STOP_REQUESTED(isError = false),
}

/**
 * Coordinates foreground Room Chat `runs.cancel` dispatches and their 8-second
 * confirmation timers without serializing behind `VoiceClient`'s single Mutex.
 *
 * Each retry executes concurrently on [ioDispatcher] while still enforcing
 * workspace/route/ticket/attemptSeq guards so a hung first attempt never blocks
 * a user retry and a late response never pollutes a newer attempt.
 */
internal class RoomRunStopCoordinator(
    private val scope: CoroutineScope,
    private val workspaceScope: CoroutineScope,
    private val currentState: () -> LingerUiState,
    private val currentTicket: () -> Long,
    private val dispatchCancel: (roomId: String, runId: String, requestId: String) -> ActionResponseDto,
    private val onToast: (RoomRunStopToast) -> Unit,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val nowMs: () -> Long = System::currentTimeMillis,
    private val timeoutMs: Long = RUN_STOP_TIMEOUT_MS,
) {
    private val _state = MutableStateFlow(RunStopRetryState())
    val state: StateFlow<RunStopRetryState> = _state.asStateFlow()

    private var timeoutJob: Job? = null
    private var identityKey: WorkIdentityScopeKey? = null
    private var visitRoute: AppRoute.RoomChat? = null
    private val attemptCounter = AtomicLong(0L)

    fun clear() {
        timeoutJob?.cancel()
        timeoutJob = null
        identityKey = null
        visitRoute = null
        _state.value = RunStopRetryState()
    }

    fun reconcile(current: LingerUiState) {
        val currentStop = _state.value
        if (currentStop.phase == RunStopPhase.IDLE) return
        val identity = current.identityKey()
        val chatRoute = current.route as? AppRoute.RoomChat
        if (current.core.biometricLocked || current.workspaceBlocked ||
            chatRoute == null ||
            chatRoute !== visitRoute ||
            chatRoute.roomId != currentStop.roomId ||
            (identityKey != null && identityKey != identity)
        ) {
            clear()
            return
        }
        val detail = current.activeRoomDetail?.takeIf { it.roomId == currentStop.roomId }
        val activeTarget = detail?.let { selectActiveStopTargetRun(it.runStatuses, it.roomId) }
        val trackedRun = detail?.runStatuses?.firstOrNull { it.runId == currentStop.runId }
        val isTerminal = trackedRun != null && !trackedRun.isActive
        val reconciled = currentStop.reconcileActiveRun(
            activeRoomId = chatRoute.roomId,
            activeRunId = activeTarget?.runId,
            activeRunIsTerminal = isTerminal,
        )
        if (reconciled != currentStop) {
            if (reconciled.phase == RunStopPhase.IDLE) {
                clear()
            } else {
                _state.value = reconciled
            }
        }
    }

    fun stopRoomRun(
        origin: LingerUiState,
        roomId: String,
        runId: String,
        expectedRequestId: String? = null,
        done: () -> Unit = {},
    ) {
        val cleanRoom = roomId.trim()
        val cleanRun = runId.trim()
        val originChatRoute = origin.route as? AppRoute.RoomChat
        if (cleanRoom.isEmpty() || cleanRun.isEmpty() ||
            originChatRoute == null ||
            originChatRoute.roomId != cleanRoom ||
            currentState().route !== originChatRoute
        ) {
            done()
            return
        }
        val currentStop = _state.value
        if (expectedRequestId != null &&
            (!currentStop.matchesRequest(cleanRoom, cleanRun, expectedRequestId) ||
                currentStop.phase != RunStopPhase.RETRY_REQUIRED)
        ) {
            done()
            return
        }
        val startedAt = nowMs()
        val allocatedSeq = attemptCounter.incrementAndGet()
        val nextState = currentStop.beginStop(
            roomId = cleanRoom,
            runId = cleanRun,
            nowMs = startedAt,
            requestId = expectedRequestId ?: newRunStopRequestId(cleanRun),
            attemptSeq = allocatedSeq,
        )
        if (nextState == currentStop &&
            (nextState.phase == RunStopPhase.STOPPING || nextState.phase == RunStopPhase.STOPPED)
        ) {
            done()
            return
        }
        val requestId = nextState.requestId
        val attemptSeq = nextState.attemptSeq
        identityKey = origin.identityKey()
        visitRoute = originChatRoute
        _state.value = nextState

        val liveNow = currentState()
        if (!liveNow.core.online && !liveNow.core.demoMode) {
            timeoutJob?.cancel()
            timeoutJob = null
            _state.update {
                it.onCancelFailure(
                    roomId = cleanRoom,
                    runId = cleanRun,
                    requestId = requestId,
                    reason = RunStopFailureReason.OFFLINE,
                    attemptSeq = attemptSeq,
                )
            }
            if (currentState().route === originChatRoute) {
                onToast(RoomRunStopToast.OFFLINE)
            }
            done()
            return
        }

        timeoutJob?.cancel()
        timeoutJob = scope.launch {
            delay(timeoutMs)
            if (currentState().route !== originChatRoute) return@launch
            val timedOut = _state.value.onTimeout(
                roomId = cleanRoom,
                runId = cleanRun,
                requestId = requestId,
                nowMs = nowMs(),
                timeoutMs = timeoutMs,
                attemptSeq = attemptSeq,
            )
            if (timedOut != _state.value) {
                _state.value = timedOut
                onToast(RoomRunStopToast.TIMEOUT)
            }
        }

        val ticket = currentTicket()
        workspaceScope.launch {
            try {
                // Dispatch runs.cancel directly on IO without VoiceClient's serial mutex so a
                // hung first attempt never blocks an 8-second retry from leaving the device.
                val result = withContext(ioDispatcher) {
                    val live = currentState()
                    if (ticket != currentTicket() ||
                        live.route !== originChatRoute ||
                        !_state.value.matchesAttempt(cleanRoom, cleanRun, requestId, attemptSeq) ||
                        !live.canStopRun(origin, cleanRoom, cleanRun)
                    ) {
                        return@withContext null
                    }
                    dispatchCancel(cleanRoom, cleanRun, requestId)
                }
                if (result == null) {
                    if (ticket == currentTicket() &&
                        currentState().route === originChatRoute &&
                        _state.value.matchesAttempt(cleanRoom, cleanRun, requestId, attemptSeq)
                    ) {
                        timeoutJob?.cancel()
                        timeoutJob = null
                        val reason = if (!currentState().core.online) {
                            RunStopFailureReason.OFFLINE
                        } else {
                            RunStopFailureReason.SERVER_UNCONFIRMED
                        }
                        _state.update {
                            it.onCancelFailure(cleanRoom, cleanRun, requestId, reason, attemptSeq = attemptSeq)
                        }
                        onToast(RoomRunStopToast.NOT_DELIVERED)
                    }
                    return@launch
                }
                if (ticket != currentTicket() ||
                    currentState().route !== originChatRoute ||
                    !currentState().canActOn(origin)
                ) {
                    return@launch
                }
                val isCurrentAttempt = _state.value.matchesAttempt(cleanRoom, cleanRun, requestId, attemptSeq)
                val isSameRequest = _state.value.matchesRequest(cleanRoom, cleanRun, requestId)
                if (result.ok) {
                    val dataObj = result.data as? JsonObject
                    val receiptRunId = dataObj?.get("run_id")?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                    if (receiptRunId.isNotEmpty() && receiptRunId != cleanRun) {
                        if (isCurrentAttempt) {
                            timeoutJob?.cancel()
                            timeoutJob = null
                            _state.update {
                                it.onCancelFailure(
                                    roomId = cleanRoom,
                                    runId = cleanRun,
                                    requestId = requestId,
                                    reason = RunStopFailureReason.SERVER_UNCONFIRMED,
                                    attemptSeq = attemptSeq,
                                )
                            }
                            onToast(RoomRunStopToast.NOT_DELIVERED)
                        }
                        return@launch
                    }
                    if (!isSameRequest) return@launch
                    val status = dataObj?.get("status")?.jsonPrimitive?.contentOrNull.orEmpty()
                    val confirmedTerminal = dataObj?.get("confirmed_terminal")?.jsonPrimitive?.booleanOrNull == true
                    val prevState = _state.value
                    val updated = prevState.onCancelAck(
                        roomId = cleanRoom,
                        runId = cleanRun,
                        requestId = requestId,
                        status = status,
                        confirmedTerminal = confirmedTerminal,
                        attemptSeq = attemptSeq,
                    )
                    _state.value = updated
                    if (updated.phase == RunStopPhase.STOPPED && prevState.phase != RunStopPhase.STOPPED) {
                        timeoutJob?.cancel()
                        timeoutJob = null
                        onToast(RoomRunStopToast.STOP_REQUESTED)
                    } else if (updated.phase != RunStopPhase.STOPPED && isCurrentAttempt) {
                        onToast(RoomRunStopToast.STOP_REQUESTED)
                    }
                } else {
                    if (isCurrentAttempt) {
                        timeoutJob?.cancel()
                        timeoutJob = null
                        _state.update {
                            it.onCancelFailure(
                                roomId = cleanRoom,
                                runId = cleanRun,
                                requestId = requestId,
                                reason = RunStopFailureReason.SERVER_UNCONFIRMED,
                                errorMessage = result.message,
                                attemptSeq = attemptSeq,
                            )
                        }
                        onToast(RoomRunStopToast.NOT_DELIVERED)
                    }
                }
            } finally {
                done()
            }
        }
    }
}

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

package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import java.util.UUID

enum class RunTone { INFO, SUCCESS, WARNING, DANGER }

enum class RunRecoveryBadgeKind { NONE, AUTO_RESUMED, MANUAL_RESUMED }

enum class RunResumePromptKind { NONE, INTERRUPTED, PAUSED_ON_QUIT, CAP_EXHAUSTED }

enum class RunRecoveryCauseKind { NONE, PROCESS_INTERRUPTED, UPDATE_INSTALL, HOST_RESTART, MANUAL_QUIT }

/** Structured L2 restart-resume presentation summary derived strictly from Run metadata codes. */
data class RunRecoverySummary(
    val badgeKind: RunRecoveryBadgeKind = RunRecoveryBadgeKind.NONE,
    val attemptNumber: Int = 1,
    val maxAttempts: Int = 2,
    val causeKind: RunRecoveryCauseKind = RunRecoveryCauseKind.NONE,
    val resumedFromRunId: String = "",
    val resumePrompt: RunResumePromptKind = RunResumePromptKind.NONE,
) {
    val showAttemptFraction: Boolean get() = badgeKind == RunRecoveryBadgeKind.AUTO_RESUMED && attemptNumber > 1
    val canManualResume: Boolean get() = resumePrompt != RunResumePromptKind.NONE
    val isCapExhausted: Boolean get() = resumePrompt == RunResumePromptKind.CAP_EXHAUSTED
    val showRecoveryCallout: Boolean get() = badgeKind != RunRecoveryBadgeKind.NONE || canManualResume
    val shouldShowFailureCode: Boolean get() = !canManualResume || causeKind == RunRecoveryCauseKind.NONE
}

enum class RunResumeOutcomeKind {
    RESUMED,
    ALREADY_RESUMED,
    ALREADY_ACTIVE,
    NOT_RESUMABLE,
    FAILED,
}

data class RunResumeOutcome(
    val kind: RunResumeOutcomeKind,
    val resumedRunId: String? = null,
    val errorMessage: String? = null,
) {
    val isError: Boolean get() = kind == RunResumeOutcomeKind.NOT_RESUMABLE || kind == RunResumeOutcomeKind.FAILED
    val shouldSwitchRun: Boolean
        get() = !resumedRunId.isNullOrBlank() && (
            kind == RunResumeOutcomeKind.RESUMED ||
                kind == RunResumeOutcomeKind.ALREADY_RESUMED ||
                kind == RunResumeOutcomeKind.ALREADY_ACTIVE
            )
}

/** Classifies a `runs.resume` corebridge response across all 4 HTTP 200 states plus transport failure. */
fun parseManualResumeOutcome(resp: ActionResponseDto): RunResumeOutcome {
    if (!resp.ok) {
        return RunResumeOutcome(
            kind = RunResumeOutcomeKind.FAILED,
            errorMessage = resp.message?.takeIf { it.isNotBlank() },
        )
    }
    val dataObj = resp.data as? JsonObject
    val status = (dataObj?.get("status") as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
    val resumedRunId = (dataObj?.get("resumed_run_id") as? JsonPrimitive)?.contentOrNull?.trim()
        ?.takeIf { it.isNotEmpty() }
    return when (status) {
        "resumed", "" -> RunResumeOutcome(
            kind = RunResumeOutcomeKind.RESUMED,
            resumedRunId = resumedRunId,
        )
        "already_resumed" -> RunResumeOutcome(
            kind = RunResumeOutcomeKind.ALREADY_RESUMED,
            resumedRunId = resumedRunId,
        )
        "already_active" -> RunResumeOutcome(
            kind = RunResumeOutcomeKind.ALREADY_ACTIVE,
            resumedRunId = resumedRunId,
        )
        "not_resumable" -> RunResumeOutcome(
            kind = RunResumeOutcomeKind.NOT_RESUMABLE,
        )
        else -> RunResumeOutcome(
            kind = RunResumeOutcomeKind.NOT_RESUMABLE,
            errorMessage = resp.message?.takeIf { it.isNotBlank() },
        )
    }
}

data class RunActivity(
    val id: String,
    val kind: String,
    val title: String,
    val detail: String = "",
    val outcome: String = "",
    val blocks: List<AgentRuntimeActivityContentBlockDto> = emptyList(),
) {
    val isRunning: Boolean get() = outcome.isEmpty()
    val isSucceeded: Boolean get() = outcome == "succeeded" || outcome == "completed"
    val isFailed: Boolean get() = !isRunning && !isSucceeded
    val isCompactionMilestone: Boolean
        get() = kind == "compaction" || (kind == "recovery" && title == "context_compaction")
    val isKvDegradedNotice: Boolean
        get() = kind == "recovery" && title == "kv_cache_degraded"
}

enum class RunActivityFilter { ALL, RUNNING, FAILED }

enum class TurnPhaseKind {
    QUEUE_PREP,
    FIRST_OUTPUT,
    DECODE,
    TOOLS,
}

data class TurnPhaseBar(
    val kind: TurnPhaseKind,
    val granularity: String, // "delta" | "block" | "item" | ""
    val durationMs: Long,
    val fraction: Float,
)

data class TurnTelemetrySummary(
    val model: String? = null,
    val provider: String? = null,
    val granularity: String = "",
    val inputTokens: Long = 0L,
    val cacheReadTokens: Long = 0L,
    val cacheWriteTokens: Long = 0L,
    val outputTokens: Long = 0L,
    val reasoningTokens: Long = 0L,
    val totalTokens: Long = 0L,
    val cacheHitPct: Double? = null,
    val compactionCount: Long = 0L,
    val requestCount: Int = 0,
    val toolCount: Int = 0,
    val toolErrorCount: Int = 0,
    val toolTotalMs: Long = 0L,
    val totalDurationMs: Long? = null,
    val kvHitRatio: Double? = null,
    val kvDegradedReason: String? = null,
    val phases: List<TurnPhaseBar> = emptyList(),
    val tokenBar: NormalizedSegmentedBar = NormalizedSegmentedBar(0.0, emptyList(), emptyList()),
)

/** Folded view of a run's presentation events (mirrors the legacy run_watch.go fold). */
data class RunWatchModel(
    val statusKey: String = "working",
    val statusDetail: String = "",
    val tone: RunTone = RunTone.INFO,
    val failureCode: String = "",
    val planExplanation: String = "",
    val planSteps: List<AgentRuntimePlanStepDto> = emptyList(),
    val activities: List<RunActivity> = emptyList(),
    val outputText: String = "",
    val unconfirmedCount: Int = 0,
    val isLive: Boolean = true,
    val turnTelemetry: TurnTelemetrySummary? = null,
    val recovery: RunRecoverySummary = RunRecoverySummary(),
)

object RunPresentationFold {

    fun fold(events: List<ParsedPresentationEventDto>, meta: RoomRunStatusDto?): RunWatchModel {
        var statusKey = "working"
        var statusDetail = ""
        var tone = RunTone.INFO
        var failureCode = ""
        var planExplanation = ""
        var planSteps: List<AgentRuntimePlanStepDto> = emptyList()
        val activities = mutableListOf<RunActivity>()
        val indexById = mutableMapOf<String, Int>()
        val output = StringBuilder()
        var unconfirmed = 0
        var stopped = false
        var latestUsage: AgentRuntimeUsageUpdatedDto? = null

        events.sortedBy { it.ordinal }.forEach { ev ->
            when (ev.type) {
                "working_status_changed" -> {
                    statusKey = ev.stage.ifEmpty { ev.status }.ifEmpty { statusKey }
                    statusDetail = ev.title
                    tone = RunTone.INFO
                }
                "stopped_status_changed" -> {
                    stopped = true
                    statusKey = ev.outcome.ifEmpty { "stopped" }
                    statusDetail = ""
                    val code = ev.failure?.code.orEmpty()
                    tone = when {
                        code.isNotEmpty() -> RunTone.DANGER
                        statusKey == "completed" || statusKey == "succeeded" -> RunTone.SUCCESS
                        else -> RunTone.WARNING
                    }
                    if (code.isNotEmpty()) failureCode = code
                    unconfirmed = ev.unconfirmedInputIds.size
                }
                "status.changed" -> {
                    if (ev.status == "stopped" || ev.outcome.isNotEmpty()) {
                        stopped = true
                        statusKey = ev.outcome.ifEmpty { ev.status }.ifEmpty { "stopped" }
                        statusDetail = ""
                        val code = ev.failure?.code.orEmpty()
                        tone = when {
                            code.isNotEmpty() -> RunTone.DANGER
                            statusKey == "completed" || statusKey == "succeeded" -> RunTone.SUCCESS
                            else -> RunTone.WARNING
                        }
                        if (code.isNotEmpty()) failureCode = code
                        unconfirmed = ev.unconfirmedInputIds.size
                    } else {
                        statusKey = ev.stage.ifEmpty { ev.status }.ifEmpty { statusKey }
                        statusDetail = ev.title
                        tone = RunTone.INFO
                    }
                }
                "plan_updated", "plan.updated" -> {
                    planExplanation = ev.explanation
                    planSteps = ev.steps
                }
                "activity_started", "activity.started" -> {
                    val id = ev.activityId.ifEmpty { "ord_${ev.ordinal}" }
                    indexById[id] = activities.size
                    activities += RunActivity(
                        id = id,
                        kind = ev.kind,
                        title = ev.title,
                        blocks = ev.contentBlocks,
                    )
                }
                "activity_updated", "activity.updated" -> indexById[ev.activityId]?.let { idx ->
                    activities[idx] = activities[idx].copy(detail = ev.detail)
                }
                "activity_finished", "activity.finished" -> indexById[ev.activityId]?.let { idx ->
                    val act = activities[idx]
                    activities[idx] = act.copy(outcome = ev.outcome, blocks = act.blocks + ev.contentBlocks)
                }
                "presentation_output_created", "presentation.output_created" -> if (ev.outputText.isNotEmpty()) {
                    if (output.isNotEmpty()) output.append("\n\n")
                    output.append(ev.outputText)
                }
                "usage.updated", "usage_updated" -> {
                    if (ev.usage != null) latestUsage = ev.usage
                }
            }
        }

        if (meta?.status == RunStatus.ABORTED) {
            statusKey = RunStatus.ABORTED
            tone = RunTone.DANGER
        }
        val isLive = meta?.isActive ?: !stopped
        val turnTelemetry = buildTurnTelemetry(latestUsage, meta, activities)
        val recovery = recoverySummary(meta)

        return RunWatchModel(
            statusKey = statusKey,
            statusDetail = statusDetail,
            tone = tone,
            failureCode = failureCode,
            planExplanation = planExplanation,
            planSteps = planSteps,
            activities = activities.toList(),
            outputText = output.toString(),
            unconfirmedCount = unconfirmed,
            isLive = isLive,
            turnTelemetry = turnTelemetry,
            recovery = recovery,
        )
    }

    /** Classifies L2 restart-resume badge, interruption cause, and manual Resume prompt from structured fields. */
    fun recoverySummary(meta: RoomRunStatusDto?): RunRecoverySummary {
        if (meta == null) return RunRecoverySummary()
        val badgeKind = when (meta.recoveryOrigin) {
            RunRecoveryOrigin.AUTO_RESTART -> RunRecoveryBadgeKind.AUTO_RESUMED
            RunRecoveryOrigin.MANUAL_RESUME -> RunRecoveryBadgeKind.MANUAL_RESUMED
            else -> RunRecoveryBadgeKind.NONE
        }
        val attempt = (meta.recoveryAttemptNumber ?: 1).coerceAtLeast(1)
        val maxAttempts = maxOf(attempt, (meta.recoveryMaxAttempts ?: 2).coerceAtLeast(1))
        val causeKind = when (meta.recoveryInterruptedCause) {
            "update_install", "clean_restart_update", "force_switch_update" -> RunRecoveryCauseKind.UPDATE_INSTALL
            "host_restart", "computer_unavailable", "computer_disconnected" -> RunRecoveryCauseKind.HOST_RESTART
            "manual_quit" -> RunRecoveryCauseKind.MANUAL_QUIT
            "process_interrupted" -> RunRecoveryCauseKind.PROCESS_INTERRUPTED
            else -> if (badgeKind != RunRecoveryBadgeKind.NONE) RunRecoveryCauseKind.PROCESS_INTERRUPTED else RunRecoveryCauseKind.NONE
        }
        val resumePrompt = when {
            !meta.canManualResume -> RunResumePromptKind.NONE
            meta.isCapExhausted -> RunResumePromptKind.CAP_EXHAUSTED
            meta.recoverySuppressionReason == RunRecoverySuppression.MANUAL_QUIT ||
                meta.recoveryInterruptedCause == RunRecoverySuppression.MANUAL_QUIT -> RunResumePromptKind.PAUSED_ON_QUIT
            else -> RunResumePromptKind.INTERRUPTED
        }
        return RunRecoverySummary(
            badgeKind = badgeKind,
            attemptNumber = attempt,
            maxAttempts = maxAttempts,
            causeKind = causeKind,
            resumedFromRunId = meta.resumedFromRunId.orEmpty().trim(),
            resumePrompt = resumePrompt,
        )
    }

    private fun buildTurnTelemetry(
        usageEv: AgentRuntimeUsageUpdatedDto?,
        meta: RoomRunStatusDto?,
        activities: List<RunActivity>,
    ): TurnTelemetrySummary? {
        val metaUsage = meta?.usage
        if (usageEv == null && metaUsage == null) return null

        val counts = usageEv?.let { ev ->
            if (ev.cumulativeUsage.totalTokens > 0L) ev.cumulativeUsage else ev.lastUsage
        }
        val input = counts?.input ?: metaUsage?.input ?: 0L
        val cacheRead = counts?.cacheRead ?: metaUsage?.cacheRead ?: 0L
        val cacheWrite = counts?.cacheWrite ?: metaUsage?.cacheWrite ?: 0L
        val output = counts?.output ?: metaUsage?.output ?: 0L
        val reasoning = counts?.reasoning ?: metaUsage?.reasoning ?: 0L
        val totalTokens = (input + cacheRead + cacheWrite + output + reasoning)
            .takeIf { it > 0L }
            ?: (metaUsage?.totalTokens ?: 0L)

        val promptDenom = input + cacheRead
        val cacheHitPct = if (promptDenom > 0L) (cacheRead.toDouble() / promptDenom.toDouble()) * 100.0 else null
        val compactionFromActivities = activities.count { it.isCompactionMilestone }.toLong()
        val compactionCount = maxOf(metaUsage?.compactionCount ?: 0L, compactionFromActivities)

        val granularity = usageEv?.granularity?.takeIf { it.isNotBlank() }
            ?: usageEv?.steps?.lastOrNull { it.granularity.isNotBlank() }?.granularity
            ?: ""

        // Compute honest phase latency waterfall from structured unix timestamps (no fabricated spans).
        val firstStepStartMs = usageEv?.steps?.minOfOrNull { it.startedAtUnixMs }?.takeIf { it > 0L }
            ?: usageEv?.startedAtUnixMs?.takeIf { it > 0L }
        val lastStepEndMs = usageEv?.steps?.maxOfOrNull { it.respondedAtUnixMs }?.takeIf { it > 0L }
            ?: usageEv?.respondedAtUnixMs?.takeIf { it > 0L }
        val runCreatedMs = parseIsoEpochMs(meta?.createdAt)
        val runFinishedMs = parseIsoEpochMs(meta?.finishedAt) ?: parseIsoEpochMs(meta?.updatedAt)

        val queueMs = if (runCreatedMs != null && firstStepStartMs != null && firstStepStartMs > runCreatedMs) {
            firstStepStartMs - runCreatedMs
        } else {
            0L
        }
        var firstOutputTotalMs = 0L
        var decodeTotalMs = 0L
        val steps = usageEv?.steps.orEmpty()
        if (steps.isNotEmpty()) {
            steps.forEach { step ->
                val start = step.startedAtUnixMs
                val end = step.respondedAtUnixMs
                val first = step.firstItemAtUnixMs
                if (start > 0L && end >= start) {
                    if (first != null && first in start..end) {
                        firstOutputTotalMs += (first - start)
                        decodeTotalMs += (end - first)
                    } else {
                        decodeTotalMs += (end - start)
                    }
                }
            }
        } else if (usageEv != null) {
            val start = usageEv.startedAtUnixMs ?: 0L
            val end = usageEv.respondedAtUnixMs ?: 0L
            val first = usageEv.firstItemAtUnixMs
            if (start > 0L && end >= start) {
                if (first != null && first in start..end) {
                    firstOutputTotalMs = first - start
                    decodeTotalMs = end - first
                } else {
                    decodeTotalMs = end - start
                }
            }
        }

        val toolTotalMs = (usageEv?.toolTotalMs ?: 0L).coerceAtLeast(0L)
        val rawTotalMs = when {
            runCreatedMs != null && lastStepEndMs != null && lastStepEndMs >= runCreatedMs ->
                lastStepEndMs - runCreatedMs
            firstStepStartMs != null && lastStepEndMs != null && lastStepEndMs >= firstStepStartMs ->
                lastStepEndMs - firstStepStartMs
            runCreatedMs != null && runFinishedMs != null && runFinishedMs >= runCreatedMs && meta?.isActive == false ->
                runFinishedMs - runCreatedMs
            else -> {
                val sum = queueMs + firstOutputTotalMs + decodeTotalMs + toolTotalMs
                if (sum > 0L) sum else null
            }
        }

        val phaseDenom = maxOf(1L, queueMs + firstOutputTotalMs + decodeTotalMs + toolTotalMs)
        val phases = buildList {
            if (queueMs > 0L) {
                add(TurnPhaseBar(TurnPhaseKind.QUEUE_PREP, granularity, queueMs, (queueMs.toFloat() / phaseDenom).coerceIn(0f, 1f)))
            }
            if (firstOutputTotalMs > 0L) {
                add(TurnPhaseBar(TurnPhaseKind.FIRST_OUTPUT, granularity, firstOutputTotalMs, (firstOutputTotalMs.toFloat() / phaseDenom).coerceIn(0f, 1f)))
            }
            if (decodeTotalMs > 0L) {
                add(TurnPhaseBar(TurnPhaseKind.DECODE, granularity, decodeTotalMs, (decodeTotalMs.toFloat() / phaseDenom).coerceIn(0f, 1f)))
            }
            if (toolTotalMs > 0L) {
                add(TurnPhaseBar(TurnPhaseKind.TOOLS, granularity, toolTotalMs, (toolTotalMs.toFloat() / phaseDenom).coerceIn(0f, 1f)))
            }
        }

        val tokenBar = TelemetryBarBuilders.tokenUsageBar(
            cacheReadTokens = cacheRead,
            uncachedInputTokens = input,
            cacheWriteTokens = cacheWrite,
            outputAndReasoningTokens = output + reasoning,
            totalTokens = totalTokens,
        )

        val fallbackToolCount = activities.count { it.kind == "tool" || it.kind == "command" }
        val toolCount = maxOf(usageEv?.toolCount ?: 0, fallbackToolCount)
        val toolErrorCount = usageEv?.toolErrorCount ?: 0

        return TurnTelemetrySummary(
            model = usageEv?.model?.takeIf { it.isNotBlank() } ?: metaUsage?.model?.takeIf { it.isNotBlank() },
            provider = metaUsage?.provider?.takeIf { it.isNotBlank() },
            granularity = granularity,
            inputTokens = input,
            cacheReadTokens = cacheRead,
            cacheWriteTokens = cacheWrite,
            outputTokens = output,
            reasoningTokens = reasoning,
            totalTokens = totalTokens,
            cacheHitPct = cacheHitPct,
            compactionCount = compactionCount,
            requestCount = usageEv?.requestCount ?: 0,
            toolCount = toolCount,
            toolErrorCount = toolErrorCount,
            toolTotalMs = toolTotalMs,
            totalDurationMs = rawTotalMs,
            kvHitRatio = usageEv?.kvHitRatio ?: usageEv?.cumulativeKvHitRatio,
            kvDegradedReason = usageEv?.kvDegradedReason?.takeIf { it.isNotBlank() },
            phases = phases,
            tokenBar = tokenBar,
        )
    }

    private fun parseIsoEpochMs(raw: String?): Long? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val inst = runCatching { OffsetDateTime.parse(trimmed).toInstant() }
            .getOrElse { runCatching { Instant.parse(trimmed) }.getOrNull() }
            ?: return null
        return inst.toEpochMilli().takeIf { it > 0L }
    }

    fun filter(activities: List<RunActivity>, filter: RunActivityFilter): List<RunActivity> = when (filter) {
        RunActivityFilter.ALL -> activities
        RunActivityFilter.RUNNING -> activities.filter { it.isRunning }
        RunActivityFilter.FAILED -> activities.filter { it.isFailed }
    }

    /** Whether a snapshot.changed dirty list can carry new presentation events for [runId]. */
    fun shouldReload(dirty: List<String>, runId: String): Boolean =
        dirty.any { it == "run:$runId" || it == "rooms" || it == "live" }

    /** The run a Room Chat banner should surface: the newest active run, else the newest aborted one. */
    fun bannerRun(runs: List<RoomRunStatusDto>): RoomRunStatusDto? =
        runs.filter { it.isActive }.maxByOrNull { it.createdAt }
            ?: runs.filter { it.status == RunStatus.ABORTED }.maxByOrNull { it.createdAt }
}

/** Elapsed time since a run or task started, split for localized formatting. */
sealed interface ElapsedSpan {
    data class Seconds(val seconds: Long) : ElapsedSpan
    data class Minutes(val minutes: Long) : ElapsedSpan
    data class Hours(val hours: Long, val minutes: Long) : ElapsedSpan
}

object RunElapsed {
    fun since(startIso: String, now: Instant): ElapsedSpan? {
        val trimmed = startIso.trim()
        if (trimmed.isEmpty()) return null
        val start = runCatching { OffsetDateTime.parse(trimmed).toInstant() }
            .getOrElse { runCatching { Instant.parse(trimmed) }.getOrNull() }
            ?: return null
        if (start.epochSecond <= 0L) return null
        val secs = Duration.between(start, now).seconds.coerceAtLeast(0L)
        return when {
            secs < 60L -> ElapsedSpan.Seconds(secs)
            secs < 3_600L -> ElapsedSpan.Minutes(secs / 60L)
            else -> ElapsedSpan.Hours(secs / 3_600L, (secs % 3_600L) / 60L)
        }
    }
}

/** Seam over CoreBridge so the controller stays testable and preview-safe. */
interface RunCoreGateway {
    val isActive: Boolean
    fun dispatch(type: String, payload: JsonObject): ActionResponseDto
    fun snapshot(scopes: List<String>): SnapshotResponseDto
}

object NativeRunCoreGateway : RunCoreGateway {
    override val isActive: Boolean get() = CoreBridge.isNativeAvailable
    override fun dispatch(type: String, payload: JsonObject): ActionResponseDto = CoreBridge.dispatch(type, payload)
    override fun snapshot(scopes: List<String>): SnapshotResponseDto = CoreBridge.snapshot(scopes = scopes)
}

/** Offline preview mode: no native core, so every run operation is a quiet no-op. */
object PreviewRunCoreGateway : RunCoreGateway {
    override val isActive: Boolean get() = false
    override fun dispatch(type: String, payload: JsonObject): ActionResponseDto =
        ActionResponseDto(ok = false, code = "NATIVE_UNAVAILABLE")
    override fun snapshot(scopes: List<String>): SnapshotResponseDto =
        SnapshotResponseDto(ok = false, code = "NATIVE_UNAVAILABLE")
}

fun runCoreGateway(nativeCoreActive: Boolean): RunCoreGateway =
    if (nativeCoreActive) NativeRunCoreGateway else PreviewRunCoreGateway

data class RunWatchState(
    val events: List<ParsedPresentationEventDto> = emptyList(),
    val loaded: Boolean = false,
    val syncing: Boolean = false,
    val stopping: Boolean = false,
    val redelivering: Boolean = false,
    val resuming: Boolean = false,
    val lastRev: Long = 0L,
)

/** Dispatches an idempotent manual resume command to Go corebridge (`runs.resume`). */
fun dispatchManualResumeRun(
    gateway: RunCoreGateway,
    roomId: String,
    runId: String,
    requestId: String,
): ActionResponseDto {
    if (!gateway.isActive) {
        return ActionResponseDto(ok = false, code = "NATIVE_UNAVAILABLE")
    }
    val payload = buildJsonObject {
        put("room_id", roomId)
        put("run_id", runId)
        put("request_id", requestId)
    }
    return gateway.dispatch("runs.resume", payload)
}

/**
 * Screen-scoped state holder for Live Run Watch: syncs presentation events on
 * open, reloads the `run:<id>` snapshot scope when the core marks it dirty,
 * and dispatches Stop Run / Redeliver / Resume.
 */
class RunWatchController(
    scope: CoroutineScope,
    val roomId: String,
    val runId: String,
    private val gateway: RunCoreGateway = NativeRunCoreGateway,
    private val resumeRequestId: String = "android:${UUID.randomUUID()}",
) {
    private val scope = scope.captureWorkspaceOnLaunch()
    private val _state = MutableStateFlow(RunWatchState())
    val state: StateFlow<RunWatchState> = _state.asStateFlow()
    private val loadMutex = Mutex()

    private val runPayload: JsonObject
        get() = buildJsonObject {
            put("room_id", roomId)
            put("run_id", runId)
        }

    fun open() = sync()

    fun sync() {
        if (!gateway.isActive) {
            _state.update { it.copy(loaded = true) }
            return
        }
        _state.update { it.copy(syncing = true) }
        scope.launch(Dispatchers.IO) {
            gateway.dispatch("runs.syncPresentation", runPayload)
            reload()
            _state.update { it.copy(syncing = false) }
        }
    }

    fun onDirty(dirty: List<String>) {
        if (!gateway.isActive || !RunPresentationFold.shouldReload(dirty, runId)) return
        scope.launch(Dispatchers.IO) { reload() }
    }

    fun stopRun(onResult: (ActionResponseDto) -> Unit) = runAction(
        type = "runs.cancel",
        mark = { s, busy -> s.copy(stopping = busy) },
        onResult = onResult,
    )

    fun redeliver(onResult: (ActionResponseDto) -> Unit) = runAction(
        type = "runs.redeliver",
        mark = { s, busy -> s.copy(redelivering = busy) },
        onResult = onResult,
    )

    fun resumeRun(onResult: (ActionResponseDto) -> Unit) {
        if (!gateway.isActive || _state.value.resuming) return
        _state.update { it.copy(resuming = true) }
        scope.launch(Dispatchers.IO) {
            val resp = try {
                dispatchManualResumeRun(gateway, roomId, runId, resumeRequestId)
            } catch (ce: CancellationException) {
                throw ce
            } catch (t: Throwable) {
                ActionResponseDto(ok = false, message = t.message)
            } finally {
                _state.update { it.copy(resuming = false) }
            }
            withContext(Dispatchers.Main) { onResult(resp) }
        }
    }

    private fun runAction(
        type: String,
        mark: (RunWatchState, Boolean) -> RunWatchState,
        onResult: (ActionResponseDto) -> Unit,
    ) {
        if (!gateway.isActive) return
        _state.update { mark(it, true) }
        scope.launch(Dispatchers.IO) {
            val resp = gateway.dispatch(type, runPayload)
            _state.update { mark(it, false) }
            withContext(Dispatchers.Main) { onResult(resp) }
        }
    }

    private suspend fun reload() = loadMutex.withLock {
        val key = "run:$runId"
        val resp = gateway.snapshot(listOf(key))
        if (!resp.ok) return@withLock
        val el = resp.data[key] ?: return@withLock
        val decoded = runCatching { CoreBridgeJson.decodeFromJsonElement<RunScopeDto>(el) }.getOrNull()
            ?: return@withLock
        _state.update { prev ->
            if (resp.rev < prev.lastRev) prev else prev.copy(events = decoded.events, loaded = true, lastRev = resp.rev)
        }
    }
}

package dev.oldwinter.lingerx.core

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
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.put
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime

enum class RunTone { INFO, SUCCESS, WARNING, DANGER }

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
}

enum class RunActivityFilter { ALL, RUNNING, FAILED }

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
                "plan_updated" -> {
                    planExplanation = ev.explanation
                    planSteps = ev.steps
                }
                "activity_started" -> {
                    val id = ev.activityId.ifEmpty { "ord_${ev.ordinal}" }
                    indexById[id] = activities.size
                    activities += RunActivity(
                        id = id,
                        kind = ev.kind,
                        title = ev.title,
                        blocks = ev.contentBlocks,
                    )
                }
                "activity_updated" -> indexById[ev.activityId]?.let { idx ->
                    activities[idx] = activities[idx].copy(detail = ev.detail)
                }
                "activity_finished" -> indexById[ev.activityId]?.let { idx ->
                    val act = activities[idx]
                    activities[idx] = act.copy(outcome = ev.outcome, blocks = act.blocks + ev.contentBlocks)
                }
                "presentation_output_created" -> if (ev.outputText.isNotEmpty()) {
                    if (output.isNotEmpty()) output.append("\n\n")
                    output.append(ev.outputText)
                }
            }
        }

        if (meta?.status == RunStatus.ABORTED) {
            statusKey = RunStatus.ABORTED
            tone = RunTone.DANGER
        }
        val isLive = meta?.isActive ?: !stopped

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
        )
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
    val lastRev: Long = 0L,
)

/**
 * Screen-scoped state holder for Live Run Watch: syncs presentation events on
 * open, reloads the `run:<id>` snapshot scope when the core marks it dirty,
 * and dispatches Stop Run / Redeliver.
 */
class RunWatchController(
    private val scope: CoroutineScope,
    val roomId: String,
    val runId: String,
    private val gateway: RunCoreGateway = NativeRunCoreGateway,
) {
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

package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Wire DTO returned by `edge.streamOfflineEmergency`. */
@Serializable
data class EdgeStreamStartDto(
    @SerialName("stream_id") val streamId: String = "",
    val accepted: Boolean = false,
    @SerialName("workspace_scope") val workspaceScope: String = "",
    @SerialName("workspace_generation") val workspaceGeneration: ULong = 0uL,
    val demo: Boolean = false,
)

/** Wire DTO returned by `edge.cancelOfflineEmergencyStream`. */
@Serializable
data class EdgeStreamCancelDto(
    @SerialName("stream_id") val streamId: String = "",
    val canceled: Boolean = false,
    val demo: Boolean = false,
)

/** Wire DTO mirroring `edgemodel.GroundingItem` citations returned with offline emergency answers. */
@Serializable
data class GroundingItemDto(
    @SerialName("source_type") val sourceType: String = "",
    @SerialName("source_id") val sourceId: String = "",
    val title: String = "",
    val snippet: String = "",
    val score: Double = 0.0,
    @SerialName("updated_at") val updatedAt: String = "",
)

/** Wire DTO emitted via `edge.stream` CoreBridge EventEnvelope. */
@Serializable
data class EdgeStreamEventDto(
    @SerialName("stream_id") val streamId: String = "",
    @SerialName("workspace_scope") val workspaceScope: String = "",
    @SerialName("workspace_generation") val workspaceGeneration: ULong = 0uL,
    val seq: Long = 0L,
    val phase: String = "",
    val delta: String = "",
    @SerialName("accumulated_chars") val accumulatedChars: Int = 0,
    val done: Boolean = false,
    @SerialName("engine_kind") val engineKind: String = "",
    val provider: String = "",
    @SerialName("model_id") val modelId: String = "",
    @SerialName("fallback_used") val fallbackUsed: Boolean = false,
    val grounded: Boolean = false,
    val citations: List<GroundingItemDto> = emptyList(),
    @SerialName("handoff_markdown") val handoffMarkdown: String = "",
    @SerialName("latency_ms") val latencyMs: Long = 0L,
    @SerialName("error_code") val errorCode: String = "",
    @SerialName("error_message") val errorMessage: String = "",
)

enum class EdgeOfflineStreamStatus {
    IDLE,
    STARTING,
    STREAMING,
    COMPLETED,
    CANCELED,
    FAILED,
}

data class EdgeOfflineStreamState(
    val workspaceScope: String? = null,
    val workspaceGeneration: ULong? = null,
    val isDemoMode: Boolean = false,
    val question: String = "",
    val sourceHint: String = "",
    val streamId: String? = null,
    val lastSeq: Long = 0L,
    val status: EdgeOfflineStreamStatus = EdgeOfflineStreamStatus.IDLE,
    val text: String = "",
    val accumulatedChars: Int = 0,
    val engineKind: String = "",
    val provider: String = "",
    val modelId: String = "",
    val usedFallback: Boolean = false,
    val grounded: Boolean = false,
    val citations: List<GroundingItemDto> = emptyList(),
    val handoffMarkdown: String = "",
    val latencyMs: Long = 0L,
    val errorCode: String? = null,
    val errorMessage: String? = null,
    internal val pendingEventsByStreamId: Map<String, List<EdgeStreamEventDto>> = emptyMap(),
) {
    val isStreaming: Boolean
        get() = status == EdgeOfflineStreamStatus.STARTING || status == EdgeOfflineStreamStatus.STREAMING

    val wasCanceled: Boolean
        get() = status == EdgeOfflineStreamStatus.CANCELED

    val hasOutput: Boolean
        get() = text.isNotBlank()

    val isTerminal: Boolean
        get() = status == EdgeOfflineStreamStatus.COMPLETED ||
            status == EdgeOfflineStreamStatus.CANCELED ||
            status == EdgeOfflineStreamStatus.FAILED
}

data class EdgeStreamTransition(
    val state: EdgeOfflineStreamState,
    val streamIdToCancel: String? = null,
)

/**
 * Pure, deterministic state machine guarding on-device offline emergency live
 * streaming across workspace isolation, strict monotonic `seq` ordering,
 * superseded stream dropping, and partial-response preservation on Stop.
 */
object EdgeOfflineStreamGuard {
    private const val MAX_PENDING_PRE_ACK_EVENTS = 64

    fun matchesWorkspace(
        event: EdgeStreamEventDto,
        currentScope: String?,
        currentGeneration: ULong?,
        isDemoMode: Boolean,
    ): Boolean {
        val evScope = event.workspaceScope.trim()
        val curScope = currentScope?.trim().orEmpty()
        if (isDemoMode) {
            return evScope.isEmpty() || evScope == curScope
        }
        if (evScope != curScope) {
            return false
        }
        val curGen = currentGeneration ?: 0uL
        if (curGen > 0uL && event.workspaceGeneration != curGen) {
            return false
        }
        if (event.workspaceGeneration > 0uL && curGen == 0uL) {
            return false
        }
        return true
    }

    fun beginStart(
        current: EdgeOfflineStreamState,
        question: String,
        sourceHint: String,
        workspaceScope: String?,
        workspaceGeneration: ULong?,
        isDemoMode: Boolean,
    ): EdgeStreamTransition {
        val previousActive = current.streamId?.takeIf { current.isStreaming }
        val next = EdgeOfflineStreamState(
            workspaceScope = workspaceScope?.trim()?.takeIf { it.isNotEmpty() },
            workspaceGeneration = workspaceGeneration,
            isDemoMode = isDemoMode,
            question = question.trim(),
            sourceHint = sourceHint.trim().lowercase(),
            status = EdgeOfflineStreamStatus.STARTING,
        )
        return EdgeStreamTransition(state = next, streamIdToCancel = previousActive)
    }

    fun acceptStart(
        current: EdgeOfflineStreamState,
        start: EdgeStreamStartDto,
    ): EdgeStreamTransition {
        val id = start.streamId.trim()
        if (!start.accepted || id.isEmpty()) {
            return EdgeStreamTransition(
                state = current.copy(
                    status = EdgeOfflineStreamStatus.FAILED,
                    errorCode = "EDGE_UNAVAILABLE",
                    errorMessage = null,
                    pendingEventsByStreamId = emptyMap(),
                ),
            )
        }
        if (current.status != EdgeOfflineStreamStatus.STARTING || current.streamId != null) {
            // User already canceled or switched workspaces before start returned: cancel orphan stream.
            return EdgeStreamTransition(state = current, streamIdToCancel = id)
        }
        val queued = current.pendingEventsByStreamId[id].orEmpty().sortedBy { it.seq }
        var next = current.copy(
            streamId = id,
            status = EdgeOfflineStreamStatus.STREAMING,
            pendingEventsByStreamId = emptyMap(),
        )
        for (ev in queued) {
            next = applyEvent(
                current = next,
                event = ev,
                currentScope = next.workspaceScope,
                currentGeneration = next.workspaceGeneration,
                isDemoMode = next.isDemoMode,
            )
        }
        return EdgeStreamTransition(state = next)
    }

    fun failStart(
        current: EdgeOfflineStreamState,
        code: String?,
        message: String?,
    ): EdgeOfflineStreamState {
        if (current.status != EdgeOfflineStreamStatus.STARTING || current.streamId != null) {
            return current
        }
        return current.copy(
            status = EdgeOfflineStreamStatus.FAILED,
            errorCode = code?.trim()?.takeIf { it.isNotEmpty() } ?: "EDGE_STREAM_FAILED",
            errorMessage = message?.trim()?.takeIf { it.isNotEmpty() },
            pendingEventsByStreamId = emptyMap(),
        )
    }

    fun requestStop(current: EdgeOfflineStreamState): EdgeStreamTransition {
        if (!current.isStreaming) {
            return EdgeStreamTransition(state = current, streamIdToCancel = null)
        }
        val activeId = current.streamId
        val next = current.copy(
            status = EdgeOfflineStreamStatus.CANCELED,
            errorCode = null,
            errorMessage = null,
            pendingEventsByStreamId = emptyMap(),
        )
        return EdgeStreamTransition(state = next, streamIdToCancel = activeId)
    }

    fun resetForWorkspaceChange(
        current: EdgeOfflineStreamState,
        nextScope: String? = null,
        nextGeneration: ULong? = null,
        isDemoMode: Boolean = false,
    ): EdgeStreamTransition {
        val activeId = current.streamId?.takeIf { current.isStreaming }
        val next = EdgeOfflineStreamState(
            workspaceScope = nextScope?.trim()?.takeIf { it.isNotEmpty() },
            workspaceGeneration = nextGeneration,
            isDemoMode = isDemoMode,
        )
        return EdgeStreamTransition(state = next, streamIdToCancel = activeId)
    }

    fun applyEvent(
        current: EdgeOfflineStreamState,
        event: EdgeStreamEventDto,
        currentScope: String?,
        currentGeneration: ULong?,
        isDemoMode: Boolean,
    ): EdgeOfflineStreamState {
        val evStreamId = event.streamId.trim()
        if (evStreamId.isEmpty() || event.seq <= 0L) {
            return current
        }
        if (!matchesWorkspace(event, currentScope, currentGeneration, isDemoMode)) {
            return current
        }
        if (current.status == EdgeOfflineStreamStatus.STARTING && current.streamId == null) {
            val totalBuffered = current.pendingEventsByStreamId.values.sumOf { it.size }
            if (totalBuffered >= MAX_PENDING_PRE_ACK_EVENTS) {
                return current
            }
            val updatedList = current.pendingEventsByStreamId[evStreamId].orEmpty() + event
            return current.copy(
                pendingEventsByStreamId = current.pendingEventsByStreamId + (evStreamId to updatedList),
            )
        }
        if (current.streamId != evStreamId) {
            return current
        }
        if (current.isTerminal) {
            return current
        }
        if (event.seq <= current.lastSeq) {
            return current
        }

        val nextEngineKind = event.engineKind.ifBlank { current.engineKind }
        val nextProvider = event.provider.ifBlank { current.provider.ifBlank { nextEngineKind } }
        val nextModelId = event.modelId.ifBlank { current.modelId }
        val nextFallback = event.fallbackUsed || nextEngineKind.equals("builtin", ignoreCase = true)

        return when (event.phase.trim().lowercase()) {
            "delta" -> {
                val nextText = current.text + event.delta
                val nextChars = maxOf(event.accumulatedChars, nextText.length)
                current.copy(
                    status = EdgeOfflineStreamStatus.STREAMING,
                    lastSeq = event.seq,
                    text = nextText,
                    accumulatedChars = nextChars,
                    engineKind = nextEngineKind,
                    provider = nextProvider,
                    modelId = nextModelId,
                    usedFallback = nextFallback,
                    errorCode = null,
                    errorMessage = null,
                )
            }

            "completed" -> current.copy(
                status = EdgeOfflineStreamStatus.COMPLETED,
                lastSeq = event.seq,
                accumulatedChars = maxOf(event.accumulatedChars, current.text.length),
                engineKind = nextEngineKind,
                provider = nextProvider,
                modelId = nextModelId,
                usedFallback = nextFallback,
                grounded = event.grounded,
                citations = event.citations,
                handoffMarkdown = event.handoffMarkdown,
                latencyMs = event.latencyMs,
                errorCode = null,
                errorMessage = null,
                pendingEventsByStreamId = emptyMap(),
            )

            "canceled" -> current.copy(
                status = EdgeOfflineStreamStatus.CANCELED,
                lastSeq = event.seq,
                accumulatedChars = maxOf(event.accumulatedChars, current.text.length),
                engineKind = nextEngineKind,
                provider = nextProvider,
                modelId = nextModelId,
                usedFallback = nextFallback,
                latencyMs = event.latencyMs,
                errorCode = null,
                errorMessage = null,
                pendingEventsByStreamId = emptyMap(),
            )

            "failed" -> current.copy(
                status = EdgeOfflineStreamStatus.FAILED,
                lastSeq = event.seq,
                accumulatedChars = maxOf(event.accumulatedChars, current.text.length),
                engineKind = nextEngineKind,
                provider = nextProvider,
                modelId = nextModelId,
                usedFallback = nextFallback,
                latencyMs = event.latencyMs,
                errorCode = event.errorCode.trim().takeIf { it.isNotEmpty() } ?: "EDGE_STREAM_FAILED",
                errorMessage = event.errorMessage.trim().takeIf { it.isNotEmpty() },
                pendingEventsByStreamId = emptyMap(),
            )

            else -> current
        }
    }
}

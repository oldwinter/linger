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

/**
 * Immutable persistent chunk chain enabling O(1) delta append without quadratic
 * string copying during hot streaming, while materializing a cached [String] on demand.
 */
class EdgeStreamTextBuffer private constructor(
    private val prev: EdgeStreamTextBuffer?,
    private val chunk: String,
    val charLength: Int,
    val utf8Bytes: Int,
    val hasNonBlank: Boolean,
) {
    @Volatile
    private var cachedText: String? = if (prev == null) chunk else null

    internal fun append(delta: String, deltaUtf8Bytes: Int): EdgeStreamTextBuffer {
        if (delta.isEmpty()) return this
        return EdgeStreamTextBuffer(
            prev = if (charLength == 0) null else this,
            chunk = delta,
            charLength = charLength + delta.length,
            utf8Bytes = utf8Bytes + deltaUtf8Bytes,
            hasNonBlank = hasNonBlank || delta.isNotBlank(),
        )
    }

    fun materialize(): String {
        cachedText?.let { return it }
        val parts = ArrayList<String>()
        var cursor: EdgeStreamTextBuffer? = this
        while (cursor != null) {
            val cached = cursor.cachedText
            if (cached != null) {
                if (cached.isNotEmpty()) parts.add(cached)
                break
            }
            if (cursor.chunk.isNotEmpty()) {
                parts.add(cursor.chunk)
            }
            cursor = cursor.prev
        }
        val sb = StringBuilder(charLength)
        for (i in parts.lastIndex downTo 0) {
            sb.append(parts[i])
        }
        val built = sb.toString()
        cachedText = built
        return built
    }

    internal fun compact(): EdgeStreamTextBuffer {
        if (prev == null) return this
        val flat = materialize()
        if (flat.isEmpty()) return EMPTY
        return EdgeStreamTextBuffer(
            prev = null,
            chunk = flat,
            charLength = charLength,
            utf8Bytes = utf8Bytes,
            hasNonBlank = hasNonBlank,
        )
    }

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is EdgeStreamTextBuffer) return false
        if (charLength != other.charLength || utf8Bytes != other.utf8Bytes) return false
        return materialize() == other.materialize()
    }

    override fun hashCode(): Int = materialize().hashCode()

    override fun toString(): String = materialize()

    companion object {
        val EMPTY = EdgeStreamTextBuffer(
            prev = null,
            chunk = "",
            charLength = 0,
            utf8Bytes = 0,
            hasNonBlank = false,
        )
    }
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
    val accumulatedChars: Int = 0,
    val textTruncated: Boolean = false,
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
    internal val pendingEvents: List<EdgeStreamEventDto> = emptyList(),
    internal val textBuffer: EdgeStreamTextBuffer = EdgeStreamTextBuffer.EMPTY,
) {
    val text: String
        get() = textBuffer.materialize()

    val textUtf8Bytes: Int
        get() = textBuffer.utf8Bytes

    val isStreaming: Boolean
        get() = status == EdgeOfflineStreamStatus.STARTING || status == EdgeOfflineStreamStatus.STREAMING

    val wasCanceled: Boolean
        get() = status == EdgeOfflineStreamStatus.CANCELED

    val hasOutput: Boolean
        get() = textBuffer.hasNonBlank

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
    const val MAX_PENDING_EVENTS = 64
    const val MAX_PENDING_BYTES = 256 * 1024
    const val MAX_ACCUMULATED_TEXT_BYTES = 256 * 1024
    const val MAX_DELTA_BYTES = 16 * 1024
    const val MAX_ERROR_MESSAGE_BYTES = 1024
    const val MAX_CITATIONS = 16
    const val MAX_CITATION_FIELD_BYTES = 512
    const val MAX_HANDOFF_BYTES = 8 * 1024
    const val MAX_META_FIELD_BYTES = 256

    fun pendingBufferBytes(state: EdgeOfflineStreamState): Int =
        state.pendingEvents.sumOf { estimateEventUtf8Bytes(it) }

    fun pendingBufferCount(state: EdgeOfflineStreamState): Int =
        state.pendingEvents.size

    fun utf8ByteLength(input: String): Int {
        if (input.isEmpty()) return 0
        var total = 0
        var i = 0
        while (i < input.length) {
            val cp = input.codePointAt(i)
            total += utf8CodePointBytes(cp)
            i += Character.charCount(cp)
        }
        return total
    }

    fun truncateUtf8Bytes(input: String, maxBytes: Int): String {
        if (maxBytes <= 0 || input.isEmpty()) return ""
        var usedBytes = 0
        var i = 0
        while (i < input.length) {
            val cp = input.codePointAt(i)
            val charCount = Character.charCount(cp)
            val cpBytes = utf8CodePointBytes(cp)
            if (usedBytes + cpBytes > maxBytes) break
            usedBytes += cpBytes
            i += charCount
        }
        return if (i == input.length) input else input.substring(0, i)
    }

    private fun utf8CodePointBytes(cp: Int): Int = when {
        cp <= 0x7F -> 1
        cp <= 0x7FF -> 2
        cp <= 0xFFFF -> 3
        else -> 4
    }

    fun clampEvent(event: EdgeStreamEventDto): EdgeStreamEventDto {
        val clampedCitations = event.citations.take(MAX_CITATIONS).map { item ->
            item.copy(
                sourceType = truncateUtf8Bytes(item.sourceType, MAX_CITATION_FIELD_BYTES),
                sourceId = truncateUtf8Bytes(item.sourceId, MAX_CITATION_FIELD_BYTES),
                title = truncateUtf8Bytes(item.title, MAX_CITATION_FIELD_BYTES),
                snippet = truncateUtf8Bytes(item.snippet, MAX_CITATION_FIELD_BYTES),
                updatedAt = truncateUtf8Bytes(item.updatedAt, MAX_CITATION_FIELD_BYTES),
            )
        }
        return event.copy(
            streamId = truncateUtf8Bytes(event.streamId, MAX_META_FIELD_BYTES),
            workspaceScope = truncateUtf8Bytes(event.workspaceScope, MAX_META_FIELD_BYTES),
            phase = truncateUtf8Bytes(event.phase, MAX_META_FIELD_BYTES),
            delta = truncateUtf8Bytes(event.delta, MAX_DELTA_BYTES),
            engineKind = truncateUtf8Bytes(event.engineKind, MAX_META_FIELD_BYTES),
            provider = truncateUtf8Bytes(event.provider, MAX_META_FIELD_BYTES),
            modelId = truncateUtf8Bytes(event.modelId, MAX_META_FIELD_BYTES),
            citations = clampedCitations,
            handoffMarkdown = truncateUtf8Bytes(event.handoffMarkdown, MAX_HANDOFF_BYTES),
            errorCode = truncateUtf8Bytes(event.errorCode, MAX_META_FIELD_BYTES),
            errorMessage = truncateUtf8Bytes(event.errorMessage, MAX_ERROR_MESSAGE_BYTES),
        )
    }

    fun estimateEventUtf8Bytes(event: EdgeStreamEventDto): Int {
        var total = utf8Size(event.streamId) +
            utf8Size(event.workspaceScope) +
            utf8Size(event.phase) +
            utf8Size(event.delta) +
            utf8Size(event.engineKind) +
            utf8Size(event.provider) +
            utf8Size(event.modelId) +
            utf8Size(event.handoffMarkdown) +
            utf8Size(event.errorCode) +
            utf8Size(event.errorMessage)
        for (cite in event.citations) {
            total += utf8Size(cite.sourceType) +
                utf8Size(cite.sourceId) +
                utf8Size(cite.title) +
                utf8Size(cite.snippet) +
                utf8Size(cite.updatedAt)
        }
        return total
    }

    private fun utf8Size(s: String): Int = utf8ByteLength(s)

    private fun isTerminalPhase(phase: String): Boolean = when (phase.trim().lowercase()) {
        "completed", "canceled", "failed" -> true
        else -> false
    }

    private fun enqueuePendingEvent(
        pending: List<EdgeStreamEventDto>,
        event: EdgeStreamEventDto,
    ): List<EdgeStreamEventDto> {
        val incomingBytes = estimateEventUtf8Bytes(event)
        if (incomingBytes > MAX_PENDING_BYTES) {
            return pending
        }
        val queue = pending.toMutableList()
        var totalBytes = queue.sumOf { estimateEventUtf8Bytes(it) }
        val incomingTerminal = isTerminalPhase(event.phase)

        while (queue.size >= MAX_PENDING_EVENTS || totalBytes + incomingBytes > MAX_PENDING_BYTES) {
            val nonTermIdx = queue.indexOfFirst { !isTerminalPhase(it.phase) }
            if (nonTermIdx >= 0) {
                val removed = queue.removeAt(nonTermIdx)
                totalBytes -= estimateEventUtf8Bytes(removed)
            } else {
                if (!incomingTerminal || queue.isEmpty()) {
                    return pending
                }
                val removed = queue.removeAt(0)
                totalBytes -= estimateEventUtf8Bytes(removed)
            }
        }

        if (queue.size >= MAX_PENDING_EVENTS || totalBytes + incomingBytes > MAX_PENDING_BYTES) {
            return pending
        }
        queue.add(event)
        return queue.toList()
    }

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
                    pendingEvents = emptyList(),
                ),
            )
        }
        if (current.status != EdgeOfflineStreamStatus.STARTING || current.streamId != null) {
            // User already canceled or switched workspaces before start returned: cancel orphan stream.
            return EdgeStreamTransition(state = current, streamIdToCancel = id)
        }
        val queued = current.pendingEvents.filter { it.streamId.trim() == id }.sortedBy { it.seq }
        var next = current.copy(
            streamId = id,
            status = EdgeOfflineStreamStatus.STREAMING,
            pendingEvents = emptyList(),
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
            pendingEvents = emptyList(),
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
            pendingEvents = emptyList(),
            textBuffer = current.textBuffer.compact(),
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
        val rawStreamId = event.streamId.trim()
        if (rawStreamId.isEmpty() || event.seq <= 0L) {
            return current
        }
        if (!matchesWorkspace(event, currentScope, currentGeneration, isDemoMode)) {
            return current
        }
        val clamped = clampEvent(event)
        val evStreamId = clamped.streamId.trim()
        if (current.status == EdgeOfflineStreamStatus.STARTING && current.streamId == null) {
            return current.copy(
                pendingEvents = enqueuePendingEvent(
                    pending = current.pendingEvents,
                    event = clamped,
                ),
            )
        }
        if (current.streamId != evStreamId) {
            return current
        }
        if (current.isTerminal) {
            return current
        }
        if (clamped.seq <= current.lastSeq) {
            return current
        }

        val nextEngineKind = clamped.engineKind.ifBlank { current.engineKind }
        val nextProvider = clamped.provider.ifBlank { current.provider.ifBlank { nextEngineKind } }
        val nextModelId = clamped.modelId.ifBlank { current.modelId }
        val nextFallback = clamped.fallbackUsed || nextEngineKind.equals("builtin", ignoreCase = true)

        return when (clamped.phase.trim().lowercase()) {
            "delta" -> {
                val deltaBytes = utf8ByteLength(clamped.delta)
                val remainingBytes = (MAX_ACCUMULATED_TEXT_BYTES - current.textBuffer.utf8Bytes).coerceAtLeast(0)
                val acceptedDelta: String
                val acceptedBytes: Int
                val hitCap: Boolean
                if (deltaBytes <= remainingBytes) {
                    acceptedDelta = clamped.delta
                    acceptedBytes = deltaBytes
                    hitCap = false
                } else {
                    acceptedDelta = truncateUtf8Bytes(clamped.delta, remainingBytes)
                    acceptedBytes = utf8ByteLength(acceptedDelta)
                    hitCap = true
                }
                val nextBuffer = current.textBuffer.append(acceptedDelta, acceptedBytes)
                val nextChars = maxOf(clamped.accumulatedChars, nextBuffer.charLength)
                current.copy(
                    status = EdgeOfflineStreamStatus.STREAMING,
                    lastSeq = clamped.seq,
                    accumulatedChars = nextChars,
                    textTruncated = current.textTruncated || hitCap,
                    engineKind = nextEngineKind,
                    provider = nextProvider,
                    modelId = nextModelId,
                    usedFallback = nextFallback,
                    errorCode = null,
                    errorMessage = null,
                    textBuffer = nextBuffer,
                )
            }

            "completed" -> current.copy(
                status = EdgeOfflineStreamStatus.COMPLETED,
                lastSeq = clamped.seq,
                accumulatedChars = maxOf(clamped.accumulatedChars, current.textBuffer.charLength),
                engineKind = nextEngineKind,
                provider = nextProvider,
                modelId = nextModelId,
                usedFallback = nextFallback,
                grounded = clamped.grounded,
                citations = clamped.citations,
                handoffMarkdown = clamped.handoffMarkdown,
                latencyMs = clamped.latencyMs,
                errorCode = null,
                errorMessage = null,
                pendingEvents = emptyList(),
                textBuffer = current.textBuffer.compact(),
            )

            "canceled" -> current.copy(
                status = EdgeOfflineStreamStatus.CANCELED,
                lastSeq = clamped.seq,
                accumulatedChars = maxOf(clamped.accumulatedChars, current.textBuffer.charLength),
                engineKind = nextEngineKind,
                provider = nextProvider,
                modelId = nextModelId,
                usedFallback = nextFallback,
                latencyMs = clamped.latencyMs,
                errorCode = null,
                errorMessage = null,
                pendingEvents = emptyList(),
                textBuffer = current.textBuffer.compact(),
            )

            "failed" -> current.copy(
                status = EdgeOfflineStreamStatus.FAILED,
                lastSeq = clamped.seq,
                accumulatedChars = maxOf(clamped.accumulatedChars, current.textBuffer.charLength),
                engineKind = nextEngineKind,
                provider = nextProvider,
                modelId = nextModelId,
                usedFallback = nextFallback,
                latencyMs = clamped.latencyMs,
                errorCode = clamped.errorCode.trim().takeIf { it.isNotEmpty() } ?: "EDGE_STREAM_FAILED",
                errorMessage = clamped.errorMessage.trim().takeIf { it.isNotEmpty() },
                pendingEvents = emptyList(),
                textBuffer = current.textBuffer.compact(),
            )

            else -> current
        }
    }
}

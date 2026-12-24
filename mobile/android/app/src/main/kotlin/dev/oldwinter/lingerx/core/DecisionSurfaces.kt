package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.security.SecureRandom
import java.util.Locale

// --- Mail Canvas ---

@Serializable
data class MailCanvasStateDto(
    val to: String = "",
    val cc: String = "",
    val subject: String = "",
    val body: String = "",
    val status: String = "draft", // "draft" | "sending" | "sent" | "declined" | "failed"
    val target: String = "",
    @SerialName("source_digest") val sourceDigest: String = "",
    @SerialName("can_edit") val canEdit: Boolean = false,
    @SerialName("message_id") val messageId: String? = null,
    val error: String? = null,
) {
    val canSendOrDecline: Boolean
        get() = canEdit && !status.equals("declined", ignoreCase = true)

    val isSending: Boolean
        get() = status.equals("sending", ignoreCase = true)

    val isSentOrFailed: Boolean
        get() = status.equals("sent", ignoreCase = true) || status.equals("failed", ignoreCase = true)
}

@Serializable
data class MailCanvasResultDto(
    @SerialName("document_id") val documentId: String = "",
    val mail: MailCanvasStateDto = MailCanvasStateDto(),
)

/** Reference to a Mail Canvas draft extracted from a message attachment or segment. */
data class MailCanvasInlineRef(
    val documentId: String,
    val title: String,
    val subtitle: String = "",
)

object MailCanvasDetector {
    fun isMailCanvasAttachment(att: MessageAttachmentDto): Boolean {
        val media = att.mediaType.trim().lowercase(Locale.ROOT)
        val name = att.filename.trim().lowercase(Locale.ROOT)
        return att.documentId.isNotBlank() && (media.contains("mail") || name.endsWith(".mail.md"))
    }

    fun fromAttachment(att: MessageAttachmentDto): MailCanvasInlineRef? {
        if (!isMailCanvasAttachment(att)) return null
        return MailCanvasInlineRef(
            documentId = att.documentId.trim(),
            title = att.filename.trim().ifEmpty { att.documentId.trim() },
            subtitle = listOf(att.mediaType.trim(), formatAttachmentSize(att.sizeBytes))
                .filter { it.isNotEmpty() }
                .joinToString(" · "),
        )
    }

    fun fromSegment(segment: MessageSegmentDto): MailCanvasInlineRef? {
        if (!segment.type.trim().equals("mail_canvas", ignoreCase = true)) return null
        val content = segment.content.trim()
        if (content.startsWith("{")) {
            val obj = runCatching { CoreBridgeJson.parseToJsonElement(content) as? JsonObject }.getOrNull()
            if (obj != null) {
                val docId = (obj["document_id"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
                if (docId.isNotEmpty()) {
                    val subject = (obj["subject"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
                    val to = (obj["to"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
                    return MailCanvasInlineRef(
                        documentId = docId,
                        title = subject.ifEmpty { docId },
                        subtitle = to,
                    )
                }
            }
        }
        return null
    }
}

data class MailCanvasUiState(
    val documentId: String = "",
    val mail: MailCanvasStateDto? = null,
    val loading: Boolean = false,
    val busy: Boolean = false,
    val error: String? = null,
    val sendArmedKey: String? = null,
)

class MailCanvasController(
    scope: CoroutineScope,
    private val gateway: RunCoreGateway,
) {
    private val scope = scope.captureWorkspaceOnLaunch()
    private val _state = MutableStateFlow(MailCanvasUiState())
    val state: StateFlow<MailCanvasUiState> = _state.asStateFlow()

    private var pendingRequestId: String = ""
    private var pendingDigest: String = ""

    fun open(documentId: String) {
        val docId = documentId.trim()
        if (docId.isEmpty()) return
        pendingRequestId = ""
        pendingDigest = ""
        _state.value = MailCanvasUiState(documentId = docId, loading = true)
        if (!gateway.isActive) {
            _state.update { it.copy(loading = false, error = "Offline preview mode: connect to a host to review Mail Canvas.") }
            return
        }
        scope.launch(Dispatchers.IO) {
            val resp = gateway.dispatch("mail.get", buildJsonObject { put("document_id", docId) })
            withContext(Dispatchers.Main) {
                if (_state.value.documentId != docId) return@withContext
                val data = resp.data
                if (resp.ok && data != null) {
                    val decoded = runCatching {
                        CoreBridgeJson.decodeFromJsonElement(MailCanvasResultDto.serializer(), data)
                    }.getOrNull()
                    if (decoded != null) {
                        _state.update { it.copy(loading = false, mail = decoded.mail, error = null) }
                        return@withContext
                    }
                }
                _state.update {
                    it.copy(
                        loading = false,
                        error = resp.message?.takeIf { m -> m.isNotBlank() } ?: resp.code ?: "Failed to load Mail Canvas",
                    )
                }
            }
        }
    }

    fun armSend(confirmKey: String) {
        _state.update { it.copy(sendArmedKey = confirmKey) }
    }

    fun disarmSend() {
        _state.update { it.copy(sendArmedKey = null) }
    }

    fun send(onDone: (Boolean, String?) -> Unit = { _, _ -> }) {
        val cur = _state.value
        val mail = cur.mail ?: return
        if (cur.busy || cur.documentId.isBlank() || mail.sourceDigest.isBlank()) return
        if (!gateway.isActive) return

        val docId = cur.documentId
        val digest = mail.sourceDigest
        if (pendingDigest != digest || pendingRequestId.isBlank()) {
            pendingDigest = digest
            pendingRequestId = randomHexToken("mail_", 8)
        }
        val reqId = pendingRequestId
        _state.update { it.copy(busy = true, error = null, sendArmedKey = null) }
        scope.launch(Dispatchers.IO) {
            val resp = gateway.dispatch(
                "mail.send",
                buildJsonObject {
                    put("document_id", docId)
                    put("request_id", reqId)
                    put("source_digest", digest)
                },
            )
            withContext(Dispatchers.Main) {
                if (_state.value.documentId != docId) return@withContext
                val data = resp.data
                if (resp.ok && data != null) {
                    val decoded = runCatching {
                        CoreBridgeJson.decodeFromJsonElement(MailCanvasResultDto.serializer(), data)
                    }.getOrNull()
                    if (decoded != null) {
                        _state.update { it.copy(busy = false, mail = decoded.mail, error = null) }
                        onDone(true, null)
                        return@withContext
                    }
                }
                val err = resp.message?.takeIf { it.isNotBlank() } ?: resp.code ?: "Failed to send email"
                _state.update { it.copy(busy = false, error = err) }
                onDone(false, err)
            }
        }
    }

    fun decline(onDone: (Boolean, String?) -> Unit = { _, _ -> }) {
        val cur = _state.value
        if (cur.busy || cur.documentId.isBlank() || !gateway.isActive) return
        val docId = cur.documentId
        _state.update { it.copy(busy = true, error = null, sendArmedKey = null) }
        scope.launch(Dispatchers.IO) {
            val resp = gateway.dispatch("mail.decline", buildJsonObject { put("document_id", docId) })
            withContext(Dispatchers.Main) {
                if (_state.value.documentId != docId) return@withContext
                val data = resp.data
                if (resp.ok && data != null) {
                    val decoded = runCatching {
                        CoreBridgeJson.decodeFromJsonElement(MailCanvasResultDto.serializer(), data)
                    }.getOrNull()
                    if (decoded != null) {
                        _state.update { it.copy(busy = false, mail = decoded.mail, error = null) }
                        onDone(true, null)
                        return@withContext
                    }
                }
                val err = resp.message?.takeIf { it.isNotBlank() } ?: resp.code ?: "Failed to decline email"
                _state.update { it.copy(busy = false, error = err) }
                onDone(false, err)
            }
        }
    }

    fun close() {
        _state.value = MailCanvasUiState()
    }
}

// --- Sandboxed html_fragment WebView Policy ---

/**
 * Pure sandbox rules mirroring legacy `mobile/internal/screens/rooms/webview_policy_test.go`:
 * - Top-level navigation is allowed ONLY for empty or `about:blank` (blocks file://,
 *   content://, javascript:, data:, linger://, http://, https://).
 * - Subresource loads are allowed ONLY for `about:blank` and `data:` inline URIs; all
 *   network, file, and content URLs are intercepted and blocked.
 */
object HtmlFragmentSandboxPolicy {
    fun allowNavigation(url: String?): Boolean {
        val trimmed = url?.trim().orEmpty()
        return trimmed.isEmpty() || trimmed.equals("about:blank", ignoreCase = true)
    }

    fun allowSubresource(url: String?): Boolean {
        val trimmed = url?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed.equals("about:blank", ignoreCase = true)) return true
        return trimmed.lowercase(Locale.ROOT).startsWith("data:")
    }
}

// --- Jury Verdict ---

const val JURY_VERDICT_SCRIPT_MARKER: String =
    """<script type="application/json" data-linger-jury-verdict="1">"""
const val MAX_JURY_VERDICT_HTML_BYTES: Int = 96 * 1024
const val MIN_JURY_JURORS: Int = 2
const val MAX_JURY_JURORS: Int = 8
const val MAX_JURY_TOPIC_RUNES: Int = 500
const val DEFAULT_JURY_LOCAL_MODEL_ID: String = "local-default"
const val DEFAULT_JURY_CLOUD_MODEL_ID: String = "cloud-default"

@Serializable
data class JuryVerdictTalliesDto(
    val support: Int = 0,
    val caution: Int = 0,
    val oppose: Int = 0,
    val abstain: Int = 0,
)

@Serializable
data class JuryJurorVerdictDto(
    @SerialName("persona_id") val personaId: String = "",
    val name: String = "",
    @SerialName("role_label") val roleLabel: String = "",
    @SerialName("model_id") val modelId: String = "",
    val provider: String = "local",
    val stance: String = "abstain",
    val light: String = "neutral",
    val headline: String = "",
    @SerialName("latency_ms") val latencyMs: Int = 0,
)

@Serializable
data class JuryDivergencePositionDto(
    val personaId: String = "",
    val stance: String = "",
)

@Serializable
data class JuryDivergenceDto(
    val topic: String = "",
    val positions: List<JuryDivergencePositionDto> = emptyList(),
)

@Serializable
data class JuryVerdictMemoryGuardDto(
    @SerialName("constrained_24gb") val constrained24Gb: Boolean = false,
    @SerialName("max_active_debates") val maxActiveDebates: Int = 1,
    @SerialName("effective_concurrency") val effectiveConcurrency: Int = 1,
    @SerialName("active_local_model_id") val activeLocalModelId: String? = null,
    @SerialName("multi_local_blocked") val multiLocalBlocked: Boolean = false,
    @SerialName("shared_prefix_cache_enabled") val sharedPrefixCacheEnabled: Boolean = false,
    @SerialName("estimated_kv_delta_mib") val estimatedKvDeltaMib: Double = 0.0,
)

@Serializable
data class JuryVerdictCardDto(
    @SerialName("schema_version") val schemaVersion: Int = 0,
    @SerialName("debate_id") val debateId: String = "",
    val topic: String = "",
    @SerialName("jury_mode") val juryMode: String = "single_local_multi_persona",
    val summary: String = "",
    @SerialName("verdict_label") val verdictLabel: String = "caution",
    val tallies: JuryVerdictTalliesDto = JuryVerdictTalliesDto(),
    val jurors: List<JuryJurorVerdictDto> = emptyList(),
    val consensus: List<String> = emptyList(),
    val divergences: List<JuryDivergenceDto> = emptyList(),
    @SerialName("recommended_next_steps") val recommendedNextSteps: List<String> = emptyList(),
    @SerialName("rounds_completed") val roundsCompleted: Int = 0,
    @SerialName("total_tokens") val totalTokens: Int = 0,
    @SerialName("budget_exhausted") val budgetExhausted: Boolean = false,
    @SerialName("parse_mode") val parseMode: String = "",
    @SerialName("memory_guard") val memoryGuard: JuryVerdictMemoryGuardDto = JuryVerdictMemoryGuardDto(),
    @SerialName("details_collapsed_by_default") val detailsCollapsedByDefault: Boolean = true,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("airlock_redacted_count") val airlockRedactedCount: Int? = null,
)

@Serializable
data class JuryMemoryGuardStatusDto(
    @SerialName("host_total_memory_bytes") val hostTotalMemoryBytes: Long = 0L,
    @SerialName("constrained_16gb") val constrained16Gb: Boolean = false,
    @SerialName("constrained_24gb") val constrained24Gb: Boolean = false,
    @SerialName("max_active_debates") val maxActiveDebates: Int = 1,
    @SerialName("active_debates") val activeDebates: Int = 0,
    @SerialName("max_concurrency") val maxConcurrency: Int = 2,
    @SerialName("heavy_model_single_concurrency") val heavyModelSingleConcurrency: Boolean = false,
    @SerialName("default_max_tokens_per_turn") val defaultMaxTokensPerTurn: Int = 384,
    @SerialName("default_max_total_tokens") val defaultMaxTotalTokens: Int = 4096,
    @SerialName("estimated_kv_budget_ceiling_mib") val estimatedKvBudgetCeilingMib: Double = 0.0,
)

@Serializable
data class LocalArenaDebateResponseDto(
    val debateId: String = "",
    val topic: String = "",
    val completedRounds: Int = 0,
    val totalTokens: Int = 0,
    val budgetExhausted: Boolean = false,
    @SerialName("verdict_card") val verdictCard: JuryVerdictCardDto = JuryVerdictCardDto(),
)

/**
 * Safely extracts the server-embedded JSON JuryVerdictCard (schema_version = 1)
 * from a Room `html_fragment` segment without invoking any WebView or script execution.
 * Mirrors `api.ExtractJuryVerdictCardFromHTML` strictly.
 */
fun extractJuryVerdictCardFromHtml(htmlFragment: String): JuryVerdictCardDto? {
    val utf8BytesLen = htmlFragment.toByteArray(Charsets.UTF_8).size
    if (utf8BytesLen == 0 || utf8BytesLen > MAX_JURY_VERDICT_HTML_BYTES * 2) return null
    val start = htmlFragment.indexOf(JURY_VERDICT_SCRIPT_MARKER)
    if (start < 0) return null
    val payload = htmlFragment.substring(start + JURY_VERDICT_SCRIPT_MARKER.length)
    val end = payload.indexOf("</script>")
    if (end <= 0) return null
    val rawJson = payload.substring(0, end).trim()
    if (rawJson.toByteArray(Charsets.UTF_8).size > MAX_JURY_VERDICT_HTML_BYTES) return null
    val card = runCatching {
        CoreBridgeJson.decodeFromString(JuryVerdictCardDto.serializer(), rawJson)
    }.getOrNull() ?: return null
    if (card.schemaVersion != 1 ||
        card.debateId.isBlank() ||
        card.topic.isBlank() ||
        card.jurors.isEmpty() ||
        card.jurors.size > MAX_JURY_JURORS
    ) {
        return null
    }
    return card
}

/** Detects `/jury` or `/jury <topic>` slash commands in the chat composer. */
fun parseJurySlashTopic(text: String): Pair<Boolean, String> {
    val trimmed = text.trim()
    val lower = trimmed.lowercase(Locale.ROOT)
    if (lower == "/jury") return true to ""
    if (lower.startsWith("/jury ") || lower.startsWith("/jury\t") || lower.startsWith("/jury\n")) {
        return true to trimmed.substring("/jury".length).trim()
    }
    return false to ""
}

val BuiltInJuryPresetIds: List<String> = listOf(
    "pragmatic_architect",
    "sharp_pm",
    "paranoid_security",
    "cost_controller",
)

data class JuryRunnerUiState(
    val topic: String = "",
    val contextNote: String = "",
    val hybridMode: Boolean = false,
    val selectedPresets: Set<String> = setOf("pragmatic_architect", "sharp_pm", "paranoid_security"),
    val guard: JuryMemoryGuardStatusDto? = null,
    val guardLoading: Boolean = false,
    val running: Boolean = false,
    val posting: Boolean = false,
    val minJurorHint: Boolean = false,
    val error: String? = null,
    val previewCard: JuryVerdictCardDto? = null,
)

class JuryRunnerController(
    scope: CoroutineScope,
    private val gateway: RunCoreGateway,
) {
    private val scope = scope.captureWorkspaceOnLaunch()
    private val _state = MutableStateFlow(JuryRunnerUiState())
    val state: StateFlow<JuryRunnerUiState> = _state.asStateFlow()

    private var pendingIdempotencyKey: String = ""

    fun open(initialTopic: String = "") {
        _state.update { cur ->
            cur.copy(
                topic = initialTopic.trim().ifEmpty { cur.topic },
                error = null,
                minJurorHint = false,
            )
        }
        refreshGuard()
    }

    fun setTopic(value: String) {
        _state.update { it.copy(topic = value, error = null) }
    }

    fun setContextNote(value: String) {
        _state.update { it.copy(contextNote = value) }
    }

    fun setHybridMode(hybrid: Boolean) {
        _state.update { it.copy(hybridMode = hybrid) }
    }

    fun togglePreset(presetId: String): Boolean {
        var blockedMin = false
        _state.update { cur ->
            val next = cur.selectedPresets.toMutableSet()
            if (presetId in next) {
                if (next.size > MIN_JURY_JURORS) {
                    next.remove(presetId)
                    cur.copy(selectedPresets = next, minJurorHint = false)
                } else {
                    blockedMin = true
                    cur.copy(minJurorHint = true)
                }
            } else {
                next.add(presetId)
                cur.copy(selectedPresets = next, minJurorHint = false)
            }
        }
        return !blockedMin
    }

    fun clearError() {
        _state.update { it.copy(error = null) }
    }

    fun refreshGuard() {
        if (!gateway.isActive || _state.value.guardLoading) return
        _state.update { it.copy(guardLoading = true) }
        scope.launch(Dispatchers.IO) {
            val resp = gateway.dispatch("rooms.juryGuard", buildJsonObject {})
            withContext(Dispatchers.Main) {
                val guard = if (resp.ok && resp.data != null) {
                    runCatching {
                        CoreBridgeJson.decodeFromJsonElement(JuryMemoryGuardStatusDto.serializer(), resp.data)
                    }.getOrNull()
                } else {
                    null
                }
                _state.update { it.copy(guardLoading = false, guard = guard ?: it.guard) }
            }
        }
    }

    fun runDebate(topicRequiredErr: String, topicTooLongErr: String, minJurorsErr: String, receipt: ActionReceipt? = null) {
        val cur = _state.value
        if (cur.running || cur.posting) return
        val topic = cur.topic.trim()
        if (topic.isEmpty()) {
            _state.update { it.copy(error = topicRequiredErr) }
            return
        }
        if (topic.codePointCount(0, topic.length) > MAX_JURY_TOPIC_RUNES) {
            _state.update { it.copy(error = topicTooLongErr) }
            return
        }
        val chosen = BuiltInJuryPresetIds.filter { it in cur.selectedPresets }
        if (chosen.size < MIN_JURY_JURORS) {
            _state.update { it.copy(error = minJurorsErr, minJurorHint = true) }
            return
        }
        if (!gateway.isActive) {
            _state.update { it.copy(error = "Connect to a host to run /jury.") }
            return
        }

        val guard = cur.guard
        val maxConc = when {
            guard?.heavyModelSingleConcurrency == true -> 1
            guard != null && guard.maxConcurrency > 0 -> guard.maxConcurrency
            else -> 2
        }
        val maxPerTurn = guard?.defaultMaxTokensPerTurn?.takeIf { it > 0 } ?: 384
        val maxTotal = guard?.defaultMaxTotalTokens?.takeIf { it > 0 } ?: 4096

        val payload = buildJsonObject {
            put("topic", topic)
            cur.contextNote.trim().takeIf { it.isNotEmpty() }?.let { put("context", it) }
            put(
                "personas",
                buildJsonArray {
                    chosen.forEachIndexed { idx, presetId ->
                        val isCloud = cur.hybridMode && idx == 1
                        add(
                            buildJsonObject {
                                put("presetId", presetId)
                                put("modelId", if (isCloud) DEFAULT_JURY_CLOUD_MODEL_ID else DEFAULT_JURY_LOCAL_MODEL_ID)
                                put("provider", if (isCloud) "cloud" else "local")
                            },
                        )
                    }
                },
            )
            put("rounds", 2)
            put("maxConcurrency", maxConc)
            put("maxTokensPerTurn", maxPerTurn)
            put("maxTotalTokens", maxTotal)
        }

        _state.update { it.copy(running = true, error = null, previewCard = null) }
        pendingIdempotencyKey = ""

        scope.launch(Dispatchers.IO) {
            val resp = gateway.dispatch("rooms.juryDebate", payload)
            withContext(Dispatchers.Main) {
                val data = resp.data
                if (resp.ok && data != null) {
                    val decoded = runCatching {
                        CoreBridgeJson.decodeFromJsonElement(LocalArenaDebateResponseDto.serializer(), data)
                    }.getOrNull()
                    if (decoded != null && decoded.verdictCard.schemaVersion == 1) {
                        receipt?.success()
                        pendingIdempotencyKey = randomHexToken("mob-jury-", 12)
                        _state.update { it.copy(running = false, previewCard = decoded.verdictCard, error = null) }
                        return@withContext
                    }
                }
                _state.update {
                    it.copy(
                        running = false,
                        error = resp.message?.takeIf { m -> m.isNotBlank() } ?: resp.code ?: "Debate failed",
                    )
                }
            }
        }
    }

    fun postVerdict(roomId: String, onSuccess: () -> Unit) {
        val cur = _state.value
        val card = cur.previewCard ?: return
        if (cur.posting || roomId.isBlank() || !gateway.isActive) return
        if (pendingIdempotencyKey.isBlank()) {
            pendingIdempotencyKey = randomHexToken("mob-jury-", 12)
        }
        val idemKey = pendingIdempotencyKey
        _state.update { it.copy(posting = true, error = null) }

        val payload = buildJsonObject {
            put("room_id", roomId)
            put("verdict_card", CoreBridgeJson.encodeToJsonElement(card))
            put("format", "html_card")
            put("idempotency_key", idemKey)
        }
        scope.launch(Dispatchers.IO) {
            val resp = gateway.dispatch("rooms.juryVerdict", payload)
            withContext(Dispatchers.Main) {
                if (resp.ok) {
                    _state.update { it.copy(posting = false, previewCard = null, error = null) }
                    onSuccess()
                } else {
                    _state.update {
                        it.copy(
                            posting = false,
                            error = resp.message?.takeIf { m -> m.isNotBlank() } ?: resp.code ?: "Failed to post verdict",
                        )
                    }
                }
            }
        }
    }
}

private val TokenRandom = SecureRandom()

private fun randomHexToken(prefix: String, numBytes: Int): String {
    val bytes = ByteArray(numBytes)
    TokenRandom.nextBytes(bytes)
    val sb = StringBuilder(prefix.length + numBytes * 2)
    sb.append(prefix)
    for (b in bytes) {
        sb.append(String.format(Locale.ROOT, "%02x", b))
    }
    return sb.toString()
}

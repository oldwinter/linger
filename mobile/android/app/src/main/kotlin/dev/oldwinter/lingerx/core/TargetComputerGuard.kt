package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
data class TargetComputerOptionDto(
    @SerialName("computer_id") val computerId: String = "",
    @SerialName("display_name") val displayName: String = "",
    @SerialName("short_id") val shortId: String = "",
    @SerialName("disambiguated_label") val disambiguatedLabel: String = "",
    @SerialName("has_duplicate_name") val hasDuplicateName: Boolean = false,
    val status: String = "offline",
    @SerialName("upgrade_required") val upgradeRequired: Boolean = false,
    val available: Boolean = false,
    val platform: String = "",
)

@Serializable
data class TargetComputerListDto(
    val computers: List<TargetComputerOptionDto> = emptyList(),
    val loaded: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class TargetComputerRevalidateOutboxDto(
    @SerialName("room_id") val roomId: String = "",
    @SerialName("target_computer_id") val targetComputerId: String = "",
    @SerialName("revalidated_count") val revalidatedCount: Int = 0,
    @SerialName("drained_count") val drainedCount: Int = 0,
    val computers: List<TargetComputerOptionDto> = emptyList(),
    val loaded: Boolean = false,
    val demo: Boolean = false,
)

/**
 * Captures the initiating room and workspace scope for a pending
 * binding-review target-computer switch dialog so a stale dialog can never
 * mutate a newly selected room or workspace.
 */
data class PendingTargetComputerSwitch(
    val roomId: String,
    val nextComputerId: String?,
    val workspaceScopeKey: String,
) {
    fun matches(currentRoomId: String, currentWorkspaceScopeKey: String): Boolean =
        roomId == currentRoomId &&
            workspaceScopeKey.isNotBlank() &&
            workspaceScopeKey == currentWorkspaceScopeKey
}

@Serializable
data class RoomDraftMetaDto(
    @SerialName("room_id") val roomId: String = "",
    val text: String = "",
    @SerialName("reply_to_id") val replyToId: String = "",
    @SerialName("inline_quotes") val inlineQuotes: List<InlineQuoteProvenance> = emptyList(),
    @SerialName("target_computer_id") val targetComputerId: String = "",
)

enum class TargetComputerProblem {
    OFFLINE,
    UNAVAILABLE,
    CHECKING,
    MISMATCH,
}

enum class TargetComputerSwitchDecision {
    NO_OP,
    APPLY_IMMEDIATELY,
    CONFIRM_BINDINGS,
}

/**
 * Pure domain guard implementing B20 W6B (E23 + E22) paired-computer target
 * disambiguation, offline draft retention, and binding-review confirmation.
 */
object TargetComputerGuard {
    const val CODE_OFFLINE = "TARGET_COMPUTER_OFFLINE"
    const val CODE_UNAVAILABLE = "TARGET_COMPUTER_UNAVAILABLE"
    const val CODE_MISMATCH = "TARGET_COMPUTER_MISMATCH"

    private val localPathRegex = Regex(
        pattern = """(?:^|[\s`"'(])(?:file://|[a-z]:[\\/]|\\\\|~/|/[^/\s]+/)""",
        options = setOf(RegexOption.IGNORE_CASE),
    )

    fun isTargetComputerErrorCode(code: String?): Boolean {
        val norm = code?.trim()?.uppercase().orEmpty()
        return norm == CODE_OFFLINE || norm == CODE_UNAVAILABLE || norm == CODE_MISMATCH
    }

    fun isAvailable(computer: TargetComputerOptionDto): Boolean =
        computer.status.trim().equals("online", ignoreCase = true) && !computer.upgradeRequired

    fun shortId(id: String, computers: List<TargetComputerOptionDto>): String {
        val cleanId = id.trim()
        if (cleanId.isEmpty()) return ""
        var size = minOf(8, cleanId.length)
        while (size < cleanId.length) {
            val suffix = cleanId.takeLast(size)
            val collides = computers.any { other ->
                val otherId = other.computerId.trim()
                otherId.isNotEmpty() && otherId != cleanId && otherId.endsWith(suffix)
            }
            if (!collides) break
            size += 1
        }
        return cleanId.takeLast(size)
    }

    fun hasDuplicateDisplayName(
        computer: TargetComputerOptionDto,
        computers: List<TargetComputerOptionDto>,
    ): Boolean {
        val name = computer.displayName.trim()
        if (name.isEmpty()) return false
        var matches = 0
        for (item in computers) {
            if (item.displayName.trim().equals(name, ignoreCase = true)) {
                matches += 1
                if (matches >= 2) return true
            }
        }
        return false
    }

    fun disambiguatedLabel(
        computer: TargetComputerOptionDto,
        computers: List<TargetComputerOptionDto>,
    ): String {
        val name = computer.displayName.trim()
        val short = shortId(computer.computerId, computers)
        if (name.isEmpty()) return short
        return if (hasDuplicateDisplayName(computer, computers) && short.isNotEmpty()) {
            "$name \u00b7 $short"
        } else {
            name
        }
    }

    fun messageComputerLabel(
        id: String,
        displayName: String?,
        fallbackComputerWord: String,
        computers: List<TargetComputerOptionDto> = emptyList(),
    ): String {
        val cleanId = id.trim()
        val cleanName = displayName?.trim().orEmpty()
        if (cleanName.isNotEmpty()) {
            val short = shortId(cleanId, computers)
            return if (short.isNotEmpty()) "$cleanName \u00b7 $short" else cleanName
        }
        val word = fallbackComputerWord.trim().ifEmpty { "Computer" }
        return if (cleanId.isNotEmpty()) "$word \u00b7 $cleanId" else word
    }

    fun shouldShowSelector(
        room: RoomListItemDto?,
        mentionableMembers: List<ActorRefDto>,
        targetComputerId: String?,
        computers: List<TargetComputerOptionDto>,
    ): Boolean {
        val pinned = !targetComputerId.isNullOrBlank()
        if (pinned) return true
        if (computers.isEmpty()) return false
        if (room?.directPeer?.kind.equals("agent", ignoreCase = true)) return true
        if (room?.memberPreview.orEmpty().any { it.kind.equals("agent", ignoreCase = true) }) return true
        return mentionableMembers.any { it.kind.equals("agent", ignoreCase = true) }
    }

    /**
     * Literal syntax check matching Web `hasComputerBindings`: detects attached
     * files, staged quotes/replies, or local-path syntax without ever probing the
     * host or device filesystem.
     */
    fun hasComputerBindings(
        draftBody: String,
        hasFiles: Boolean,
        hasReplyOrQuotes: Boolean,
    ): Boolean {
        if (hasFiles || hasReplyOrQuotes) return true
        if (draftBody.isBlank()) return false
        return localPathRegex.containsMatchIn(draftBody)
    }

    fun evaluateTargetProblem(
        targetComputerId: String?,
        computers: List<TargetComputerOptionDto>,
        computersLoaded: Boolean,
        serverErrorCode: String? = null,
    ): TargetComputerProblem? {
        val cleanId = targetComputerId?.trim().orEmpty()
        if (cleanId.isEmpty()) return null
        val normErr = serverErrorCode?.trim()?.uppercase().orEmpty()
        if (normErr == CODE_MISMATCH) return TargetComputerProblem.MISMATCH
        if (!computersLoaded && computers.isEmpty()) {
            return when (normErr) {
                CODE_OFFLINE -> TargetComputerProblem.OFFLINE
                CODE_UNAVAILABLE -> TargetComputerProblem.UNAVAILABLE
                else -> TargetComputerProblem.CHECKING
            }
        }
        val selected = computers.firstOrNull { it.computerId.trim() == cleanId }
            ?: return TargetComputerProblem.UNAVAILABLE
        if (!isAvailable(selected)) {
            return TargetComputerProblem.OFFLINE
        }
        return when (normErr) {
            CODE_OFFLINE -> TargetComputerProblem.OFFLINE
            CODE_UNAVAILABLE -> TargetComputerProblem.UNAVAILABLE
            CODE_MISMATCH -> TargetComputerProblem.MISMATCH
            else -> null
        }
    }

    fun decideTargetSwitch(
        currentTargetId: String?,
        nextTargetId: String?,
        draftBody: String,
        hasFiles: Boolean,
        hasReplyOrQuotes: Boolean,
    ): TargetComputerSwitchDecision {
        val cur = currentTargetId?.trim().orEmpty()
        val next = nextTargetId?.trim().orEmpty()
        if (cur == next) return TargetComputerSwitchDecision.NO_OP
        if (cur.isNotEmpty() && hasComputerBindings(draftBody, hasFiles, hasReplyOrQuotes)) {
            return TargetComputerSwitchDecision.CONFIRM_BINDINGS
        }
        return TargetComputerSwitchDecision.APPLY_IMMEDIATELY
    }

    fun errorCodeForProblem(problem: TargetComputerProblem): String = when (problem) {
        TargetComputerProblem.OFFLINE -> CODE_OFFLINE
        TargetComputerProblem.UNAVAILABLE, TargetComputerProblem.CHECKING -> CODE_UNAVAILABLE
        TargetComputerProblem.MISMATCH -> CODE_MISMATCH
    }

    /**
     * Builds the canonical payload for `computers.revalidateOutbox`.
     * When [replacementComputerId] is null, the key is omitted so Go only
     * re-arms paused outbox rows for [targetComputerId] (zero silent
     * substitution). When non-null (including `""` for automatic routing), the
     * user-confirmed replacement is sent explicitly.
     */
    fun buildRevalidateOutboxPayload(
        roomId: String,
        targetComputerId: String? = null,
        replacementComputerId: String? = null,
    ): kotlinx.serialization.json.JsonObject = kotlinx.serialization.json.buildJsonObject {
        put("room_id", kotlinx.serialization.json.JsonPrimitive(roomId.trim()))
        val cleanTarget = targetComputerId?.trim().orEmpty()
        if (cleanTarget.isNotEmpty()) {
            put("target_computer_id", kotlinx.serialization.json.JsonPrimitive(cleanTarget))
        }
        if (replacementComputerId != null) {
            put("replacement_computer_id", kotlinx.serialization.json.JsonPrimitive(replacementComputerId.trim()))
        }
    }

    fun demoDefaultComputers(): List<TargetComputerOptionDto> {
        val raw = listOf(
            TargetComputerOptionDto(
                computerId = "comp_macbook_a1b2c3d4",
                displayName = "MacBook Pro",
                status = "online",
                upgradeRequired = false,
                available = true,
                platform = "darwin",
            ),
            TargetComputerOptionDto(
                computerId = "comp_macbook_e5f60718",
                displayName = "MacBook Pro",
                status = "offline",
                upgradeRequired = false,
                available = false,
                platform = "darwin",
            ),
        )
        return raw.map { item ->
            item.copy(
                shortId = shortId(item.computerId, raw),
                disambiguatedLabel = disambiguatedLabel(item, raw),
                hasDuplicateName = hasDuplicateDisplayName(item, raw),
            )
        }
    }
}

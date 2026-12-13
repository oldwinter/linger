package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Novice-facing helper purposes matching TeamHub OpenAPI HelperPurpose and
 * mobile/internal/helpers.Kind. Archived is a separate lifecycle state so
 * restoring a helper always preserves its original purpose.
 */
enum class HelperKind(val wireValue: String, val wirePurpose: String) {
    GOAL("goal", "one_time_goal"),
    ONGOING("ongoing", "ongoing_help"),
    REFERENCE("reference", "on_demand_qa");

    companion object {
        fun fromWire(raw: String?): HelperKind = when (raw?.trim()?.lowercase()) {
            "ongoing", "ongoing_help", "long_term", "routine" -> ONGOING
            "reference", "on_demand_qa", "ask_anytime", "knowledge" -> REFERENCE
            else -> GOAL
        }
    }
}

@Serializable
data class HelperCollaborationRoomDto(
    @SerialName("room_id") val roomId: String = "",
    @SerialName("room_name") val roomName: String = "",
    @SerialName("room_kind") val roomKind: String = "",
    @SerialName("can_remove") val canRemove: Boolean = false,
    @SerialName("is_primary_dm") val isPrimaryDm: Boolean = false,
)

@Serializable
data class HelperGoalDto(
    val id: String = "",
    @SerialName("work_item_id") val workItemId: String = "",
    val title: String = "",
    val description: String = "",
    @SerialName("done_criteria") val doneCriteria: String = "",
    val status: String = "idle", // "running" | "waiting_decision" | "completed" | "idle"
    @SerialName("parallel_running") val parallelRunning: Int = 0,
    @SerialName("parallel_total") val parallelTotal: Int = 1,
    @SerialName("pending_decision_id") val pendingDecisionId: String = "",
    val summary: String = "",
    @SerialName("result_items") val resultItems: List<String> = emptyList(),
    val lessons: List<String> = emptyList(),
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val isRunning: Boolean get() = status == "running" || parallelRunning > 0
    val isCompleted: Boolean get() = status == "completed"
    val isWaitingDecision: Boolean get() = status == "waiting_decision" || pendingDecisionId.isNotBlank()
}

@Serializable
data class HelperPendingDecisionDto(
    @SerialName("decision_id") val decisionId: String = "",
    @SerialName("room_id") val roomId: String = "",
    @SerialName("message_id") val messageId: String = "",
    val kind: String = "",
    val title: String = "",
    val summary: String = "",
    val version: Long = 1L,
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class HelperReminderDto(
    val id: String = "",
    @SerialName("routine_id") val routineId: String = "",
    @SerialName("room_id") val roomId: String = "",
    val name: String = "",
    @SerialName("schedule_summary") val scheduleSummary: String = "",
    val instruction: String = "",
    val enabled: Boolean = false,
    val revision: Long = 1L,
    @SerialName("next_run_at") val nextRunAt: String? = null,
    @SerialName("paused_by_archive") val pausedByArchive: Boolean = false,
)

@Serializable
data class HelperSourceNoteDto(
    val id: String = "",
    @SerialName("document_id") val documentId: String = "",
    val title: String = "",
    val content: String = "",
    val citation: String = "",
    @SerialName("origin_room_id") val originRoomId: String = "",
    @SerialName("origin_message_id") val originMessageId: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
)

@Serializable
data class HelperRecoveredDraftDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("helper_id") val helperId: String = "",
    @SerialName("room_id") val roomId: String = "",
    @SerialName("idempotency_key") val idempotencyKey: String = "",
    val text: String = "",
    @SerialName("reason_code") val reasonCode: String = "helper_archived",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class HelperDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("agent_id") val agentId: String = "",
    @SerialName("room_id") val roomId: String = "",
    val name: String = "",
    val kind: String = "goal",
    val description: String = "",
    val rule: String = "",
    @SerialName("avatar_key") val avatarKey: String = "",
    @SerialName("avatar_image_url") val avatarImageUrl: String = "",
    @SerialName("archived_at") val archivedAt: String? = null,
    @SerialName("read_only") val readOnly: Boolean = false,
    @SerialName("active_goal_count") val activeGoalCount: Int = 0,
    @SerialName("running_count") val runningCount: Int = 0,
    @SerialName("pending_decision_count") val pendingDecisionCount: Int = 0,
    @SerialName("active_reminder_count") val activeReminderCount: Int = 0,
    @SerialName("source_count") val sourceCount: Int = 0,
    @SerialName("latest_summary") val latestSummary: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
    val goals: List<HelperGoalDto> = emptyList(),
    @SerialName("pending_decisions") val pendingDecisions: List<HelperPendingDecisionDto> = emptyList(),
    val reminders: List<HelperReminderDto> = emptyList(),
    val sources: List<HelperSourceNoteDto> = emptyList(),
    @SerialName("confirmed_lessons") val confirmedLessons: List<String> = emptyList(),
    @SerialName("collaboration_rooms") val collaborationRooms: List<HelperCollaborationRoomDto> = emptyList(),
    @SerialName("recovered_drafts") val recoveredDrafts: List<HelperRecoveredDraftDto> = emptyList(),
    @SerialName("can_delete") val canDelete: Boolean = true,
) {
    val parsedKind: HelperKind get() = HelperKind.fromWire(kind)
    val isArchived: Boolean get() = !archivedAt.isNullOrBlank() || readOnly
    val removableCollaborations: List<HelperCollaborationRoomDto>
        get() = collaborationRooms.filter { !it.isPrimaryDm && it.canRemove }
}

@Serializable
data class HelpersScopeDto(
    val helpers: List<HelperDto> = emptyList(),
    @SerialName("recovered_drafts") val recoveredDrafts: List<HelperRecoveredDraftDto> = emptyList(),
    @SerialName("actor_avatars")
    val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    val offline: Boolean = false,
    @SerialName("host_id") val hostId: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
)

@Serializable
data class HelperDetailDto(
    val helper: HelperDto = HelperDto(),
    val messages: List<MessageDto> = emptyList(),
    @SerialName("recovered_drafts") val recoveredDrafts: List<HelperRecoveredDraftDto> = emptyList(),
    @SerialName("actor_avatars")
    val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    val offline: Boolean = false,
)

@Serializable
data class HelperMatchCandidateDto(
    @SerialName("helper_id") val helperId: String = "",
    val name: String = "",
    val kind: String = "goal",
    val score: Double = 0.0,
    val reason: String = "",
)

@Serializable
data class HelperRecommendationDto(
    @SerialName("recommended_kind") val recommendedKind: String = "goal",
    @SerialName("suggested_name") val suggestedName: String = "",
    @SerialName("follow_up_key") val followUpKey: String = "helpers.followup.goal",
    @SerialName("manual_override") val manualOverride: Boolean = false,
    val match: HelperMatchCandidateDto? = null,
) {
    val parsedKind: HelperKind get() = HelperKind.fromWire(recommendedKind)
}

@Serializable
data class HelperHandoffCandidateItemDto(
    val id: String = "",
    val title: String = "",
    val detail: String = "",
    @SerialName("source_kind") val sourceKind: String = "summary",
    @SerialName("source_ref") val sourceRef: String = "",
    val selected: Boolean = false,
)

@Serializable
data class HelperHandoffTargetDto(
    @SerialName("helper_id") val helperId: String = "",
    val name: String = "",
    val kind: String = "goal",
    val description: String = "",
    val rule: String = "",
    val summary: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
    val permitted: Boolean = true,
)

@Serializable
data class HelperCompletionPreviewDto(
    @SerialName("helper_id") val helperId: String = "",
    @SerialName("goal_id") val goalId: String = "",
    @SerialName("goal_title") val goalTitle: String = "",
    val recap: String = "",
    @SerialName("can_complete") val canComplete: Boolean = true,
    @SerialName("blocked_reason") val blockedReason: String = "",
    @SerialName("preview_source") val previewSource: String = "",
    @SerialName("preview_token") val previewToken: String = "",
    val items: List<HelperHandoffCandidateItemDto> = emptyList(),
    val targets: List<HelperHandoffTargetDto> = emptyList(),
    @SerialName("stays_active_note") val staysActiveNote: Boolean = true,
)

@Serializable
data class HelperArchiveDispositionDto(
    val id: String = "",
    @SerialName("label_key") val labelKey: String = "",
    val destructive: Boolean = false,
)

@Serializable
data class HelperArchiveImpactDto(
    @SerialName("helper_id") val helperId: String = "",
    @SerialName("helper_name") val helperName: String = "",
    val kind: String = "goal",
    @SerialName("running_count") val runningCount: Int = 0,
    @SerialName("running_items") val runningItems: List<String> = emptyList(),
    @SerialName("incomplete_goal_count") val incompleteGoalCount: Int = 0,
    @SerialName("incomplete_goals") val incompleteGoals: List<String> = emptyList(),
    @SerialName("pending_decision_count") val pendingDecisionCount: Int = 0,
    @SerialName("active_reminder_count") val activeReminderCount: Int = 0,
    @SerialName("active_reminders") val activeReminders: List<String> = emptyList(),
    @SerialName("collaboration_room_count") val collaborationRoomCount: Int = 0,
    @SerialName("can_archive_immediately") val canArchiveImmediately: Boolean = true,
    val dispositions: List<HelperArchiveDispositionDto> = emptyList(),
)

/**
 * Pure UI grouping and search projection helpers for My Helpers.
 */
data class HelperGroupedLists(
    val goal: List<HelperDto>,
    val ongoing: List<HelperDto>,
    val reference: List<HelperDto>,
    val archived: List<HelperDto>,
) {
    val activeCount: Int get() = goal.size + ongoing.size + reference.size
    val totalCount: Int get() = activeCount + archived.size
}

object HelpersOrganizer {
    fun partitionAndFilter(helpers: List<HelperDto>, query: String): HelperGroupedLists {
        val q = query.trim().lowercase()
        val matched = if (q.isEmpty()) {
            helpers
        } else {
            helpers.filter { h ->
                h.name.lowercase().contains(q) ||
                    h.description.lowercase().contains(q) ||
                    h.rule.lowercase().contains(q) ||
                    h.latestSummary.lowercase().contains(q) ||
                    h.goals.any { it.title.lowercase().contains(q) || it.summary.lowercase().contains(q) } ||
                    h.sources.any { it.title.lowercase().contains(q) || it.content.lowercase().contains(q) }
            }
        }
        val active = matched.filter { !it.isArchived }
        val archived = matched.filter { it.isArchived }
        return HelperGroupedLists(
            goal = active.filter { it.parsedKind == HelperKind.GOAL },
            ongoing = active.filter { it.parsedKind == HelperKind.ONGOING },
            reference = active.filter { it.parsedKind == HelperKind.REFERENCE },
            archived = archived,
        )
    }

    /**
     * Enforces the opt-in handoff default invariant in the UI layer as well:
     * candidate handoff items always start unselected.
     */
    fun sanitizeCompletionPreview(preview: HelperCompletionPreviewDto): HelperCompletionPreviewDto =
        preview.copy(
            items = preview.items.map { it.copy(selected = false) },
            targets = preview.targets.filter { it.permitted },
        )

    /**
     * Resolves an explicitly chosen handoff target only if it is still permitted and present.
     * Never silently falls back to the first target when null or when a target becomes unavailable.
     */
    fun resolveSelectedHandoffTarget(
        selectedTargetId: String?,
        targets: List<HelperHandoffTargetDto>,
    ): HelperHandoffTargetDto? {
        val id = selectedTargetId?.trim().orEmpty()
        if (id.isEmpty()) return null
        return targets.firstOrNull { it.permitted && it.helperId == id }
    }

    /**
     * Zero-selection goal completion is always allowed; once any candidate item is selected,
     * the user must explicitly choose an available permitted target helper that is visually
     * distinguishable from other same-named targets.
     */
    fun canConfirmGoalCompletion(
        selectedItemIds: Set<String>,
        selectedTargetId: String?,
        targets: List<HelperHandoffTargetDto>,
        hostName: String = "",
    ): Boolean {
        if (selectedItemIds.isEmpty()) return true
        val active = resolveSelectedHandoffTarget(selectedTargetId, targets) ?: return false
        return !isTargetIndistinguishableDuplicate(active, targets, hostName)
    }

    /**
     * Returns a friendly human-readable device name, or "" when the value looks like a raw
     * IP address, host:port, URL, DNS hostname, or internal identifier.
     */
    fun friendlyHostDisplayName(rawHostName: String): String {
        val trimmed = rawHostName.trim()
        if (trimmed.isEmpty()) return ""
        val lower = trimmed.lowercase()
        if (lower.contains("://") || lower == "localhost" || lower.startsWith("localhost:")) return ""
        if (lower.startsWith("actor_") || lower.startsWith("host_") || lower.startsWith("agent_")) return ""
        if (IPV4_OR_IPV6_PATTERN.matches(trimmed) || HOST_PORT_PATTERN.matches(trimmed)) return ""
        if (DNS_HOSTNAME_PATTERN.matches(lower)) return ""
        return trimmed
    }

    fun hasDuplicateTargetName(
        target: HelperHandoffTargetDto,
        allTargets: List<HelperHandoffTargetDto>,
    ): Boolean {
        val normName = target.name.trim().lowercase()
        return allTargets.count { it.name.trim().lowercase() == normName } > 1
    }

    /**
     * Produces a user-facing distinguishing subtitle for a handoff target without ever
     * exposing host IP/port/URLs or internal actor/helper IDs. Uses visible description,
     * summary, rule, friendly device name, and readable time context when duplicate names exist.
     */
    fun handoffTargetSubtitle(
        target: HelperHandoffTargetDto,
        allTargets: List<HelperHandoffTargetDto>,
        hostName: String = "",
    ): String {
        val detail = primaryTargetDetail(target)
        if (!hasDuplicateTargetName(target, allTargets)) return detail
        val friendlyHost = friendlyHostDisplayName(hostName)
        val timeLabel = formatReadableTimestamp(target.updatedAt)
        return listOf(detail, friendlyHost, timeLabel)
            .filter { it.isNotBlank() }
            .joinToString(" · ")
    }

    /**
     * Produces a short distinguishing label for the bottom confirmation summary when a
     * duplicate-named target is chosen, so users can still verify which duplicate they picked
     * after scrolling down. Returns "" for uniquely named targets.
     */
    fun handoffConfirmDetail(
        target: HelperHandoffTargetDto,
        allTargets: List<HelperHandoffTargetDto>,
        hostName: String = "",
    ): String {
        if (!hasDuplicateTargetName(target, allTargets)) return ""
        val detail = ellipsizeDetail(primaryTargetDetail(target), maxLen = 36)
        val friendlyHost = friendlyHostDisplayName(hostName)
        val normName = target.name.trim().lowercase()
        val sameNamePeers = allTargets.filter { it.helperId != target.helperId && it.name.trim().lowercase() == normName }
        val detailIsUnique = detail.isNotBlank() && sameNamePeers.none {
            ellipsizeDetail(primaryTargetDetail(it), maxLen = 36).equals(detail, ignoreCase = true)
        }
        val parts = buildList {
            if (detail.isNotBlank()) add(detail)
            if (friendlyHost.isNotBlank()) add(friendlyHost)
            if (!detailIsUnique) {
                val timeLabel = formatReadableTimestamp(target.updatedAt)
                if (timeLabel.isNotBlank()) add(timeLabel)
            }
        }
        return parts.joinToString(" · ")
    }

    /**
     * Returns true when another target shares both the same name and the exact same
     * user-visible distinguishing subtitle, making accidental mis-handoff possible unless
     * the user inspects or renames one of them first.
     */
    fun isTargetIndistinguishableDuplicate(
        target: HelperHandoffTargetDto,
        allTargets: List<HelperHandoffTargetDto>,
        hostName: String = "",
    ): Boolean {
        val normName = target.name.trim().lowercase()
        val peers = allTargets.filter {
            it.permitted && it.helperId != target.helperId && it.name.trim().lowercase() == normName
        }
        if (peers.isEmpty()) return false
        val mySub = handoffTargetSubtitle(target, allTargets, hostName).trim().lowercase()
        return peers.any { handoffTargetSubtitle(it, allTargets, hostName).trim().lowercase() == mySub }
    }

    private fun primaryTargetDetail(target: HelperHandoffTargetDto): String =
        target.description.trim()
            .ifBlank { target.summary.trim() }
            .ifBlank { target.rule.trim() }

    private fun ellipsizeDetail(text: String, maxLen: Int): String =
        if (text.length <= maxLen) text else text.take(maxLen - 1).trimEnd() + "…"

    private fun formatReadableTimestamp(iso: String): String {
        val raw = iso.trim()
        if (raw.length < 16) return ""
        val datePart = raw.substring(5, 10)
        val timePart = raw.substring(11, 16)
        return "$datePart $timePart"
    }

    private val IPV4_OR_IPV6_PATTERN = Regex("""^(\[?[0-9a-fA-F:]+\]?|\d{1,3}(\.\d{1,3}){3})(:\d+)?$""")
    private val HOST_PORT_PATTERN = Regex("""^[^\s/:]+:\d+$""")
    private val DNS_HOSTNAME_PATTERN = Regex("""^[a-z0-9-]+(\.[a-z0-9-]+)+$""")
}

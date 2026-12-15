package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

// --- Work Items DTOs ---

@Serializable
data class WorkItemAssignmentDetailDto(
    val actor: ActorRefDto = ActorRefDto(),
    @SerialName("assigned_by") val assignedBy: ActorRefDto? = null,
    @SerialName("assigned_at") val assignedAt: String = "",
)

@Serializable
data class WorkItemTaskExecutionSummaryDto(
    @SerialName("task_id") val taskId: String = "",
    val status: String = "",
)

@Serializable
data class WorkItemRecordDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    val number: Long = 0L,
    val kind: String = "issue",
    val title: String = "",
    val description: String = "",
    val state: String = "open",
    val priority: String = "medium",
    val resolution: String? = null,
    @SerialName("wait_reason") val waitReason: String? = null,
    @SerialName("wake_source") val wakeSource: String? = null,
    @SerialName("snoozed_until") val snoozedUntil: String? = null,
    val version: Long = 1L,
    @SerialName("origin_room_id") val originRoomId: String? = null,
    @SerialName("origin_message_id") val originMessageId: String? = null,
    @SerialName("work_room_id") val workRoomId: String? = null,
    val assignees: List<WorkItemAssignmentDetailDto> = emptyList(),
    @SerialName("created_by") val createdBy: ActorRefDto = ActorRefDto(),
    @SerialName("updated_by") val updatedBy: ActorRefDto = ActorRefDto(),
    @SerialName("task_execution") val taskExecution: WorkItemTaskExecutionSummaryDto? = null,
    @SerialName("archived_at") val archivedAt: String? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val isArchived: Boolean
        get() = !archivedAt.isNullOrBlank()

    val isTask: Boolean
        get() = kind.equals("task", ignoreCase = true)

    val isWaiting: Boolean
        get() = state == "waiting" ||
            taskExecution?.status?.trim().equals("waiting_for_approval", ignoreCase = true)

    val targetRoomId: String?
        get() = workRoomId?.takeIf { it.isNotBlank() } ?: originRoomId?.takeIf { it.isNotBlank() }

    /**
     * Returns the executing specialist agent when a Task was delegated by a
     * coordinator agent to a different agent assignee.
     */
    fun delegatedSpecialist(): ActorRefDto? {
        if (!isTask || !createdBy.kind.equals("agent", ignoreCase = true)) return null
        return assignees.firstOrNull { a ->
            a.actor.kind.equals("agent", ignoreCase = true) &&
                a.actor.id.isNotBlank() &&
                a.actor.id != createdBy.id
        }?.actor
    }
}

@Serializable
data class WorkItemListResultDto(
    val items: List<WorkItemRecordDto> = emptyList(),
    @SerialName("next_cursor") val nextCursor: String = "",
    @SerialName("has_more") val hasMore: Boolean = false,
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    val offline: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class WorkItemCommentDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("work_item_id") val workItemId: String = "",
    val author: ActorRefDto = ActorRefDto(),
    val body: String = "",
    val version: Long = 1L,
    @SerialName("deleted_at") val deletedAt: String? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val isDeleted: Boolean
        get() = !deletedAt.isNullOrBlank()
}

@Serializable
data class WorkItemActivityDto(
    val id: String = "",
    @SerialName("work_item_id") val workItemId: String = "",
    val kind: String = "",
    val actor: ActorRefDto = ActorRefDto(),
    @SerialName("from_state") val fromState: String? = null,
    @SerialName("to_state") val toState: String? = null,
    @SerialName("target_actor_id") val targetActorId: String? = null,
    @SerialName("comment_id") val commentId: String? = null,
    @SerialName("room_id") val roomId: String? = null,
    @SerialName("occurred_at") val occurredAt: String = "",
)

@Serializable
data class WorkItemTimelineEntryDto(
    val type: String = "",
    val comment: WorkItemCommentDto? = null,
    val activity: WorkItemActivityDto? = null,
)

@Serializable
data class TaskExecutionProjectionDto(
    @SerialName("task_id") val taskId: String = "",
    val status: String = "",
    @SerialName("desired_control") val desiredControl: String = "",
    val generation: Long = 0L,
    @SerialName("execution_revision") val executionRevision: Long = 0L,
    @SerialName("control_revision") val controlRevision: Long = 0L,
    @SerialName("control_settled_revision") val controlSettledRevision: Long = 0L,
    @SerialName("reason_code") val reasonCode: String? = null,
    @SerialName("execution_updated_at") val executionUpdatedAt: String = "",
)

@Serializable
data class TaskConversationInputDto(
    val id: String = "",
    val body: String = "",
    val source: String = "",
    val author: ActorRefDto = ActorRefDto(),
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class TaskConversationCardDto(
    @SerialName("decision_id") val decisionId: String = "",
    @SerialName("room_id") val roomId: String = "",
    @SerialName("message_id") val messageId: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class TaskConversationDto(
    val inputs: List<TaskConversationInputDto> = emptyList(),
    val cards: List<TaskConversationCardDto> = emptyList(),
)

@Serializable
data class TaskRuntimePresentationRunPageDto(
    @SerialName("work_room_id") val workRoomId: String? = null,
    @SerialName("active_items") val activeItems: List<RoomRunStatusDto> = emptyList(),
    @SerialName("history_items") val historyItems: List<RoomRunStatusDto> = emptyList(),
    @SerialName("next_cursor") val nextCursor: String? = null,
)

@Serializable
data class WorkItemDetailErrorsDto(
    val item: String = "",
    val comments: String = "",
    val timeline: String = "",
    @SerialName("task_execution") val taskExecution: String = "",
    @SerialName("task_conversation") val taskConversation: String = "",
    @SerialName("task_runs") val taskRuns: String = "",
) {
    val firstError: String?
        get() = listOf(item, comments, timeline, taskExecution, taskConversation, taskRuns)
            .firstOrNull { it.isNotBlank() }
}

@Serializable
data class WorkItemDetailDto(
    @SerialName("work_item_id") val workItemId: String = "",
    val item: WorkItemRecordDto? = null,
    val comments: List<WorkItemCommentDto> = emptyList(),
    val timeline: List<WorkItemTimelineEntryDto> = emptyList(),
    @SerialName("task_execution") val taskExecution: TaskExecutionProjectionDto? = null,
    @SerialName("task_conversation") val taskConversation: TaskConversationDto? = null,
    @SerialName("task_runs") val taskRuns: TaskRuntimePresentationRunPageDto? = null,
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    val errors: WorkItemDetailErrorsDto = WorkItemDetailErrorsDto(),
    val demo: Boolean = false,
)

@Serializable
data class WorkItemMutationResultDto(
    @SerialName("work_item") val workItem: WorkItemRecordDto? = null,
    val demo: Boolean = false,
)

@Serializable
data class WorkAssignResultDto(
    val assignment: WorkItemAssignmentDetailDto? = null,
    @SerialName("work_item") val workItem: WorkItemRecordDto? = null,
    val removed: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class WorkCommentMutationResultDto(
    val comment: WorkItemCommentDto? = null,
    val demo: Boolean = false,
)

// --- Issue Filter Engine ---

enum class WorkIssueFilter(val key: String) {
    ACTIVE("active"),
    MINE("mine"),
    OPEN("open"),
    IN_PROGRESS("in_progress"),
    WAITING("waiting"),
    RESOLVED("resolved"),
    ARCHIVED("archived"),
}

object WorkIssueFilterEngine {
    fun filter(
        items: List<WorkItemRecordDto>,
        filter: WorkIssueFilter,
        currentActorId: String?,
    ): List<WorkItemRecordDto> {
        val me = currentActorId?.trim().orEmpty()
        return items.filter { wi ->
            when (filter) {
                WorkIssueFilter.ACTIVE -> !wi.isArchived && wi.state != "resolved"
                WorkIssueFilter.MINE -> {
                    if (wi.isArchived) {
                        false
                    } else if (me.isEmpty()) {
                        true
                    } else {
                        wi.createdBy.id == me || wi.assignees.any { it.actor.id == me }
                    }
                }
                WorkIssueFilter.OPEN -> !wi.isArchived && wi.state == "open"
                WorkIssueFilter.IN_PROGRESS -> !wi.isArchived && wi.state == "in_progress"
                WorkIssueFilter.WAITING -> !wi.isArchived && wi.isWaiting
                WorkIssueFilter.RESOLVED -> !wi.isArchived && wi.state == "resolved"
                WorkIssueFilter.ARCHIVED -> wi.isArchived
            }
        }
    }

    fun activeBadgeCount(
        items: List<WorkItemRecordDto>,
        pocketOutboxPending: Int = 0,
    ): Int {
        val openWork = items.count { wi ->
            !wi.isArchived && (wi.state == "open" || wi.state == "in_progress" || wi.state == "waiting")
        }
        return openWork + pocketOutboxPending.coerceAtLeast(0)
    }
}

// --- Routines DTOs & Cadence Logic ---

enum class RoutineWaitEventSource(val apiValue: String) {
    GITHUB("github"),
    LINEAR("linear"),
    WEBHOOK("webhook"),
    CHANNEL("channel"),
    QUOTA_RESET("quota_reset"),
    ;

    companion object {
        val userCreatable: List<RoutineWaitEventSource> = listOf(GITHUB, LINEAR, WEBHOOK, CHANNEL)

        fun fromApi(raw: String?): RoutineWaitEventSource? =
            entries.firstOrNull { it.apiValue.equals(raw?.trim(), ignoreCase = true) }
    }
}

enum class RoutineReasoningEffort(val apiValue: String) {
    LOW("low"),
    MEDIUM("medium"),
    HIGH("high"),
    XHIGH("xhigh"),
    ;

    companion object {
        fun fromApi(raw: String?): RoutineReasoningEffort? =
            entries.firstOrNull { it.apiValue.equals(raw?.trim(), ignoreCase = true) }
    }
}

enum class RoutineRunsInMode(val apiValue: String) {
    ROOM("room"),
    NEW_THREAD("new_thread"),
    FRESH_SESSION("fresh_session"),
    ;

    companion object {
        fun fromApi(raw: String?): RoutineRunsInMode? =
            entries.firstOrNull { it.apiValue.equals(raw?.trim(), ignoreCase = true) }
    }
}

enum class RoutineResultsToMode(val apiValue: String) {
    ROOM("room"),
    THREAD("thread"),
    NONE("none"),
    ;

    companion object {
        fun fromApi(raw: String?): RoutineResultsToMode? =
            entries.firstOrNull { it.apiValue.equals(raw?.trim(), ignoreCase = true) }
    }
}

enum class RoutineFireStatus(val apiValue: String) {
    FIRED("fired"),
    SKIPPED_PRECHECK("skipped_precheck"),
    SKIPPED_OVERLAP("skipped_overlap"),
    SKIPPED_INACTIVE("skipped_inactive"),
    SKIPPED_MISSED_GRACE("skipped_missed_grace"),
    SKIPPED_CLOSED("skipped_closed"),
    SKIPPED_QUIET("skipped_quiet"),
    FAILED_MISSING_SOURCE("failed_missing_source"),
    EVENT_TRIGGERED("event_triggered"),
    DEADLINE_TRIGGERED("deadline_triggered"),
    ;

    companion object {
        fun fromApi(raw: String?): RoutineFireStatus? =
            entries.firstOrNull { it.apiValue.equals(raw?.trim(), ignoreCase = true) }
    }
}

enum class RoutineRunStatus(val apiValue: String) {
    RUNNING("running"),
    SUCCEEDED("succeeded"),
    FAILED("failed"),
    FAILED_MISSING_SOURCE("failed_missing_source"),
    SKIPPED_PRECHECK("skipped_precheck"),
    SKIPPED_OVERLAP("skipped_overlap"),
    SKIPPED_INACTIVE("skipped_inactive"),
    SKIPPED_MISSED_GRACE("skipped_missed_grace"),
    SKIPPED_CLOSED("skipped_closed"),
    SKIPPED_QUIET("skipped_quiet"),
    CANCELED("canceled"),
    UNKNOWN("unknown"),
    ;

    val isRunning: Boolean
        get() = this == RUNNING

    companion object {
        fun fromApi(raw: String?): RoutineRunStatus =
            entries.firstOrNull { it != UNKNOWN && it.apiValue.equals(raw?.trim(), ignoreCase = true) }
                ?: UNKNOWN
    }
}

enum class RoutineRunTriggerKind(val apiValue: String) {
    SCHEDULED("scheduled"),
    MANUAL("manual"),
    ONCE_WAIT("once_wait"),
    WATCH_PR("watch_pr"),
    WEBHOOK("webhook"),
    APP_LISTENER("app_listener"),
    UNKNOWN("unknown"),
    ;

    companion object {
        fun fromApi(raw: String?): RoutineRunTriggerKind =
            entries.firstOrNull { it != UNKNOWN && it.apiValue.equals(raw?.trim(), ignoreCase = true) }
                ?: UNKNOWN
    }
}

@Serializable
data class RoutineListenerDto(
    val app: String = "",
)

@Serializable
data class RoutineWatchPrStateDto(
    @SerialName("pr_subject") val prSubject: String = "",
    val attempt: Int = 0,
    @SerialName("max_attempts") val maxAttempts: Int = 2,
    @SerialName("last_head_sha") val lastHeadSha: String? = null,
    @SerialName("awaiting_push") val awaitingPush: Boolean = false,
    @SerialName("paused_reason") val pausedReason: String? = null,
    @SerialName("work_item_id") val workItemId: String? = null,
    @SerialName("task_id") val taskId: String? = null,
)

@Serializable
data class RoutineCadenceDto(
    val kind: String = "",
    val timezone: String = "UTC",
    val hour: Int? = null,
    val minute: Int? = null,
    val weekdays: List<String> = emptyList(),
    @SerialName("run_at") val runAt: String? = null,
    @SerialName("interval_hours") val intervalHours: Int? = null,
    @SerialName("interval_minutes") val intervalMinutes: Int? = null,
    @SerialName("cron_expression") val cronExpression: String? = null,
    @SerialName("wait_event_source") val waitEventSource: String? = null,
    @SerialName("wait_event_key") val waitEventKey: String? = null,
    @SerialName("wait_event_kinds") val waitEventKinds: List<String> = emptyList(),
)

@Serializable
data class RoutineEventUpgradeRuleDescriptorDto(
    val source: String = "",
    val event: String = "",
    val `in`: List<String> = emptyList(),
    val subject: String? = null,
    @SerialName("webhook_id") val webhookId: String? = null,
)

@Serializable
data class RoutineEventUpgradeSuggestionDto(
    @SerialName("reason_code") val reasonCode: String = "",
    @SerialName("source_kind") val sourceKind: String = "",
    @SerialName("source_label") val sourceLabel: String = "",
    @SerialName("matched_target") val matchedTarget: String = "",
    @SerialName("wait_event_source") val waitEventSource: String = "",
    @SerialName("wait_event_key") val waitEventKey: String = "",
    @SerialName("wait_event_kinds") val waitEventKinds: List<String> = emptyList(),
    @SerialName("estimated_daily_runs_saved") val estimatedDailyRunsSaved: Int = 1,
    @SerialName("recommended_event_rule") val recommendedEventRule: RoutineEventUpgradeRuleDescriptorDto = RoutineEventUpgradeRuleDescriptorDto(),
)

@Serializable
data class RoutineRecordDto(
    val id: String = "",
    @SerialName("room_id") val roomId: String = "",
    val name: String = "",
    val instruction: String = "",
    val enabled: Boolean = true,
    val revision: Long = 1L,
    @SerialName("mention_actor_id") val mentionActorId: String? = null,
    val cadence: JsonElement? = null,
    val listener: JsonElement? = null,
    @SerialName("model_override") val modelOverride: String? = null,
    @SerialName("reasoning_effort_override") val reasoningEffortOverride: String? = null,
    @SerialName("work_item_id") val workItemId: String? = null,
    @SerialName("missed_run_grace_minutes") val missedRunGraceMinutes: Int? = null,
    @SerialName("runs_in_mode") val runsInMode: String? = null,
    @SerialName("results_to_mode") val resultsToMode: String? = null,
    @SerialName("precheck_command") val precheckCommand: String? = null,
    @SerialName("quiet_when_unchanged") val quietWhenUnchanged: Boolean? = null,
    @SerialName("fail_loud_on_missing_source") val failLoudOnMissingSource: Boolean? = null,
    @SerialName("last_quiet_run_at") val lastQuietRunAt: String? = null,
    @SerialName("event_upgrade_dismissed_at") val eventUpgradeDismissedAt: String? = null,
    @SerialName("event_upgrade_rollback_available") val eventUpgradeRollbackAvailable: Boolean? = null,
    @SerialName("event_upgrade_previous_cadence") val eventUpgradePreviousCadence: JsonElement? = null,
    @SerialName("event_upgrade_suggestion") val eventUpgradeSuggestion: RoutineEventUpgradeSuggestionDto? = null,
    @SerialName("last_fire_status") val lastFireStatus: String? = null,
    @SerialName("last_fire_at") val lastFireAt: String? = null,
    @SerialName("last_fire_detail") val lastFireDetail: String? = null,
    @SerialName("last_fire_error") val lastFireError: String? = null,
    @SerialName("next_run_at") val nextRunAt: String? = null,
    @SerialName("watch_pr") val watchPr: RoutineWatchPrStateDto? = null,
    @SerialName("created_by_actor_id") val createdByActorId: String = "",
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val isAppListener: Boolean
        get() = listener != null && listener !is JsonNull

    val isWatchPr: Boolean
        get() = watchPr != null

    val isQuotaReset: Boolean
        get() = parsedCadence()?.waitEventSource?.trim().equals("quota_reset", ignoreCase = true)

    val effectiveWorkItemId: String?
        get() = workItemId?.trim()?.takeIf { it.isNotEmpty() }
            ?: watchPr?.workItemId?.trim()?.takeIf { it.isNotEmpty() }

    val effectiveLastFireDetail: String?
        get() = lastFireDetail?.trim()?.takeIf { it.isNotEmpty() }
            ?: lastFireError?.trim()?.takeIf { it.isNotEmpty() }

    val effectiveQuietWhenUnchanged: Boolean
        get() = quietWhenUnchanged ?: true

    val effectiveFailLoudOnMissingSource: Boolean
        get() = failLoudOnMissingSource ?: true

    val unknownRunsInModeRaw: String?
        get() = runsInMode?.trim()?.takeIf { it.isNotEmpty() && RoutineRunsInMode.fromApi(it) == null }

    val unknownResultsToModeRaw: String?
        get() = resultsToMode?.trim()?.takeIf { it.isNotEmpty() && RoutineResultsToMode.fromApi(it) == null }

    val unsupportedScheduleDetail: String?
        get() {
            val cad = parsedCadence() ?: return null
            return when (cadenceKind()) {
                RoutineCadenceKind.ONCE_WAIT -> {
                    val rawSrc = cad.waitEventSource?.trim().orEmpty()
                    val src = RoutineWaitEventSource.fromApi(rawSrc)
                    if (src == null || src !in RoutineWaitEventSource.userCreatable) {
                        rawSrc.ifBlank { "once_wait" }
                    } else {
                        null
                    }
                }
                RoutineCadenceKind.WEEKLY -> {
                    val normalized = cad.weekdays.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
                    val unknown = normalized.firstOrNull { it !in RoutineCadenceCodec.WEEKDAYS }
                    when {
                        unknown != null -> unknown
                        normalized.isEmpty() -> "weekly"
                        else -> null
                    }
                }
                RoutineCadenceKind.EVERY_N_MINUTES -> {
                    val mins = cad.intervalMinutes
                    if (mins == null || mins !in 10..10080) {
                        mins?.let { "${it}m" } ?: "every_n_minutes"
                    } else {
                        null
                    }
                }
                RoutineCadenceKind.EVERY_N_HOURS -> {
                    val hrs = cad.intervalHours
                    if (hrs == null || hrs !in 1..168) {
                        hrs?.let { "${it}h" } ?: "every_n_hours"
                    } else {
                        null
                    }
                }
                else -> null
            }
        }

    val hasUnsupportedScheduleParameters: Boolean
        get() = unsupportedScheduleDetail != null

    val isEditableSchedule: Boolean
        get() = !isAppListener &&
            !isWatchPr &&
            !isQuotaReset &&
            cadenceKind() !is RoutineCadenceKind.UNKNOWN &&
            !hasUnsupportedScheduleParameters

    fun parsedListener(): RoutineListenerDto? {
        val raw = listener ?: return null
        if (raw is JsonNull) return null
        return runCatching { CoreBridgeJson.decodeFromJsonElement<RoutineListenerDto>(raw) }.getOrNull()
    }

    fun parsedCadence(): RoutineCadenceDto? {
        val raw = cadence ?: return null
        if (raw is JsonNull) return null
        return runCatching { CoreBridgeJson.decodeFromJsonElement<RoutineCadenceDto>(raw) }.getOrNull()
    }

    fun cadenceKind(): RoutineCadenceKind {
        if (isAppListener) return RoutineCadenceKind.APP_LISTENER
        val cad = parsedCadence() ?: return RoutineCadenceKind.UNKNOWN("")
        return RoutineCadenceKind.fromApi(cad.kind)
    }

    fun parsedLastFireStatus(): RoutineFireStatus? = RoutineFireStatus.fromApi(lastFireStatus)

    fun parsedRunsInMode(): RoutineRunsInMode = RoutineRunsInMode.fromApi(runsInMode) ?: RoutineRunsInMode.ROOM

    fun parsedResultsToMode(): RoutineResultsToMode {
        val explicit = RoutineResultsToMode.fromApi(resultsToMode)
        if (explicit != null) return explicit
        return if (parsedRunsInMode() == RoutineRunsInMode.NEW_THREAD) {
            RoutineResultsToMode.THREAD
        } else {
            RoutineResultsToMode.ROOM
        }
    }
}

@Serializable
data class RoutineRunDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    @SerialName("room_id") val roomId: String = "",
    @SerialName("routine_id") val routineId: String = "",
    @SerialName("trigger_kind") val triggerKind: String = "",
    val status: String = "",
    @SerialName("started_at") val startedAt: String = "",
    @SerialName("finished_at") val finishedAt: String? = null,
    @SerialName("cancellation_requested_at") val cancellationRequestedAt: String? = null,
    val summary: String? = null,
    @SerialName("error_message") val errorMessage: String? = null,
    @SerialName("trigger_payload_summary") val triggerPayloadSummary: String? = null,
    @SerialName("run_session_id") val runSessionId: String? = null,
    @SerialName("message_id") val messageId: String? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val parsedStatus: RoutineRunStatus
        get() = RoutineRunStatus.fromApi(status)

    val parsedTriggerKind: RoutineRunTriggerKind
        get() = RoutineRunTriggerKind.fromApi(triggerKind)

    val isRunning: Boolean
        get() = parsedStatus.isRunning

    val isCancellationRequested: Boolean
        get() = isRunning && !cancellationRequestedAt.isNullOrBlank()
}

@Serializable
data class WorkRoutineListResultDto(
    val items: List<RoutineRecordDto> = emptyList(),
    val offline: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class WorkRoutineMutationResultDto(
    val routine: RoutineRecordDto? = null,
    val deleted: Boolean = false,
    @SerialName("routine_id") val routineId: String = "",
    val demo: Boolean = false,
)

@Serializable
data class WorkRoutineRunListResultDto(
    @SerialName("routine_id") val routineId: String = "",
    val items: List<RoutineRunDto> = emptyList(),
    @SerialName("next_cursor") val nextCursor: String = "",
    @SerialName("has_more") val hasMore: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class WorkRoutineRunCancelResultDto(
    val run: RoutineRunDto? = null,
    @SerialName("status_code") val statusCode: Int = 200,
    val accepted: Boolean = false,
    val demo: Boolean = false,
)

sealed class RoutineCadenceKind(val apiValue: String) {
    data object DAILY : RoutineCadenceKind("daily")
    data object WEEKLY : RoutineCadenceKind("weekly")
    data object EVERY_N_HOURS : RoutineCadenceKind("every_n_hours")
    data object EVERY_N_MINUTES : RoutineCadenceKind("every_n_minutes")
    data object CRON : RoutineCadenceKind("cron")
    data object ONCE : RoutineCadenceKind("once")
    data object ONCE_WAIT : RoutineCadenceKind("once_wait")
    data object APP_LISTENER : RoutineCadenceKind("app_listener")
    data class UNKNOWN(val raw: String) : RoutineCadenceKind(raw.trim())

    val isReadOnly: Boolean
        get() = this is APP_LISTENER || this is UNKNOWN

    companion object {
        val editableKinds: List<RoutineCadenceKind>
            get() = listOf(
                DAILY,
                WEEKLY,
                EVERY_N_HOURS,
                EVERY_N_MINUTES,
                CRON,
                ONCE,
                ONCE_WAIT,
            )

        fun fromApi(raw: String?): RoutineCadenceKind {
            val trimmed = raw?.trim().orEmpty()
            return when (trimmed.lowercase()) {
                "daily" -> DAILY
                "weekly" -> WEEKLY
                "every_n_hours" -> EVERY_N_HOURS
                "every_n_minutes" -> EVERY_N_MINUTES
                "cron" -> CRON
                "once" -> ONCE
                "once_wait" -> ONCE_WAIT
                "app_listener" -> APP_LISTENER
                else -> UNKNOWN(trimmed)
            }
        }
    }
}

enum class RoutineFormError {
    ROOM_REQUIRED,
    NAME_REQUIRED,
    INSTRUCTION_REQUIRED,
    CRON_INVALID,
    ONCE_DATE_INVALID,
    WAIT_SOURCE_INVALID,
    WAIT_KEY_REQUIRED,
    WAIT_KINDS_INVALID,
    MISSED_GRACE_INVALID,
    MODEL_OVERRIDE_INVALID,
    PRECHECK_COMMAND_INVALID,
    ORCHESTRATION_INVALID,
    MENTION_REQUIRED_FOR_MODE,
    UNSUPPORTED_KIND,
    READ_ONLY_AUTOMATION,
}

data class RoutineFormDraft(
    val editingId: String = "",
    val editingRevision: Long = 1L,
    val roomId: String = "",
    val name: String = "",
    val instruction: String = "",
    val kind: RoutineCadenceKind = RoutineCadenceKind.DAILY,
    val hour: Int = 9,
    val minute: Int = 0,
    val weekdays: Set<String> = setOf("monday"),
    val intervalHours: Int = 2,
    val intervalMinutes: Int = 30,
    val cronExpression: String = "0 9 * * 1-5",
    val onceDate: String = "", // YYYY-MM-DD (also deadline date for once_wait)
    val timezone: String = "UTC",
    val waitEventSource: String = RoutineWaitEventSource.GITHUB.apiValue,
    val waitEventKey: String = "",
    val waitEventKindsText: String = "",
    val mentionActorId: String = "",
    val modelOverride: String = "",
    val reasoningEffortOverride: String = "",
    val workItemId: String = "",
    val missedRunGraceMinutesText: String = "",
    val runsInMode: RoutineRunsInMode = RoutineRunsInMode.ROOM,
    val resultsToMode: RoutineResultsToMode = RoutineResultsToMode.ROOM,
    val precheckCommand: String = "",
    val quietWhenUnchanged: Boolean = true,
    val failLoudOnMissingSource: Boolean = true,
    val isWatchPr: Boolean = false,
    val isQuotaReset: Boolean = false,
    val hasUnsupportedScheduleParameters: Boolean = false,
    val unsupportedScheduleDetail: String = "",
    val watchPr: RoutineWatchPrStateDto? = null,
    val listenerApp: String? = null,
    val initialMentionActorId: String? = null,
    val initialModelOverride: String? = null,
    val initialReasoningEffortOverride: String? = null,
    val initialWorkItemId: String? = null,
    val initialMissedRunGraceMinutes: Int? = null,
    val initialPrecheckCommand: String? = null,
    val preservedUnknownRunsInMode: String? = null,
    val preservedUnknownResultsToMode: String? = null,
    val initialRunAt: String? = null,
    val initialRunAtDate: String = "",
    val initialRunAtHour: Int = -1,
    val initialRunAtMinute: Int = -1,
    val initialRunAtTimezone: String = "",
) {
    val isEditing: Boolean get() = editingId.isNotBlank()

    val isReadOnly: Boolean get() = kind.isReadOnly || isWatchPr || isQuotaReset || hasUnsupportedScheduleParameters

    val hasPreservedUnknownOrchestration: Boolean
        get() = preservedUnknownRunsInMode != null || preservedUnknownResultsToMode != null

    val effectiveRunsInModeApiValue: String
        get() = preservedUnknownRunsInMode ?: runsInMode.apiValue

    val effectiveResultsToModeApiValue: String
        get() = preservedUnknownResultsToMode ?: resultsToMode.apiValue

    fun isResultsToAllowed(mode: RoutineResultsToMode): Boolean = when (runsInMode) {
        RoutineRunsInMode.NEW_THREAD -> mode == RoutineResultsToMode.THREAD
        RoutineRunsInMode.FRESH_SESSION -> mode != RoutineResultsToMode.THREAD
        RoutineRunsInMode.ROOM -> true
    }

    fun withRunsInMode(next: RoutineRunsInMode): RoutineFormDraft {
        val adjustedResultsTo = when {
            next == RoutineRunsInMode.NEW_THREAD -> RoutineResultsToMode.THREAD
            next == RoutineRunsInMode.FRESH_SESSION && resultsToMode == RoutineResultsToMode.THREAD ->
                RoutineResultsToMode.ROOM
            else -> resultsToMode
        }
        return copy(runsInMode = next, resultsToMode = adjustedResultsTo)
    }

    fun withRelativeTime(minutesAhead: Long, now: ZonedDateTime = ZonedDateTime.now()): RoutineFormDraft {
        val zone = runCatching { ZoneId.of(timezone.trim().ifEmpty { "UTC" }) }.getOrElse { ZoneId.systemDefault() }
        val target = now.withZoneSameInstant(zone).plusMinutes(minutesAhead)
        return copy(
            onceDate = target.toLocalDate().toString(),
            hour = target.hour,
            minute = target.minute,
            initialRunAt = null,
        )
    }

    fun withTomorrowMorning(now: ZonedDateTime = ZonedDateTime.now()): RoutineFormDraft {
        val zone = runCatching { ZoneId.of(timezone.trim().ifEmpty { "UTC" }) }.getOrElse { ZoneId.systemDefault() }
        val tomorrow = now.withZoneSameInstant(zone).toLocalDate().plusDays(1)
        return copy(
            onceDate = tomorrow.toString(),
            hour = 9,
            minute = 0,
            initialRunAt = null,
        )
    }
}

data class RoutineSummaryLabels(
    val appListener: String,
    val custom: String,
    val scheduled: String,
    val hourly: String,
    val minutesInterval: String,
    val once: String,
    val formatDaily: (time: String, tz: String) -> String,
    val formatWeekly: (days: String, time: String) -> String,
    val formatEveryHours: (n: Int) -> String,
    val formatEveryMinutes: (n: Int) -> String,
    val formatOnceAt: (time: String) -> String,
    val formatCron: (expr: String, tz: String) -> String,
    val weekdayLabel: (apiDay: String) -> String,
    val formatAppListener: (app: String) -> String = { app -> if (app.isBlank()) appListener else "$appListener ($app)" },
    val formatOnceWait: (source: String, key: String, deadline: String?) -> String = { src, key, deadline ->
        val base = listOf(src, key).filter { it.isNotBlank() }.joinToString(": ")
        if (!deadline.isNullOrBlank()) "Wait $base (by $deadline)" else "Wait $base"
    },
    val formatWatchPr: (prSubject: String, attempt: Int, maxAttempts: Int) -> String = { pr, attempt, max ->
        "PR $pr ($attempt/$max)"
    },
    val formatUnknownKind: (raw: String) -> String = { raw ->
        if (raw.isBlank()) custom else "$custom ($raw)"
    },
    val waitSourceLabel: (source: String) -> String = { it },
)

object RoutineCadenceCodec {
    private val waitEventKindPattern = Regex("^[a-z0-9][a-z0-9._:-]{0,63}$")
    private val modelOverridePattern = Regex("^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,127}$")
    private const val MAX_PRECHECK_COMMAND_CHARS = 1000

    val WEEKDAYS: List<String> = listOf(
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
    )
    val HOUR_INTERVALS: List<Int> = listOf(1, 2, 4, 6, 12, 24)
    val MINUTE_INTERVALS: List<Int> = listOf(10, 20, 30, 40, 50)
    val DEFAULT_TIMEZONES: List<String> = listOf(
        "UTC",
        "America/Los_Angeles",
        "America/New_York",
        "Europe/London",
        "Asia/Shanghai",
    )
    val GITHUB_WAIT_EVENT_KIND_PRESETS: List<String> = listOf(
        "pull_request",
        "pull_request_review",
        "issue_comment",
        "check_run",
        "workflow_finished",
        "workflow_finished:failure",
        "workflow_finished:success",
    )
    val LINEAR_WAIT_EVENT_KIND_PRESETS: List<String> = listOf(
        "issue.create",
        "issue.update",
        "issue.remove",
        "comment.create",
        "comment.update",
        "comment.remove",
    )

    fun waitEventKindPresets(source: String): List<String> = when (source.trim().lowercase()) {
        RoutineWaitEventSource.GITHUB.apiValue -> GITHUB_WAIT_EVENT_KIND_PRESETS
        RoutineWaitEventSource.LINEAR.apiValue -> LINEAR_WAIT_EVENT_KIND_PRESETS
        else -> emptyList()
    }

    fun timezoneOptions(deviceTz: String, preferredTz: String? = null): List<String> {
        val out = LinkedHashSet<String>()
        DEFAULT_TIMEZONES.forEach { out.add(it) }
        deviceTz.trim().takeIf { it.isNotEmpty() }?.let { out.add(it) }
        preferredTz?.trim()?.takeIf { it.isNotEmpty() }?.let { out.add(it) }
        return out.toList()
    }

    fun parseWaitEventKinds(rawText: String): List<String> = rawText
        .split(',', '\n', ' ')
        .map { it.trim().lowercase() }
        .filter { it.isNotEmpty() }
        .distinct()

    fun defaultDraft(
        roomId: String,
        deviceTz: String = ZoneId.systemDefault().id,
        now: ZonedDateTime = ZonedDateTime.now(),
    ): RoutineFormDraft {
        val next = now.plusHours(1)
        val roundedMin = (next.minute / 10) * 10
        return RoutineFormDraft(
            roomId = roomId,
            kind = RoutineCadenceKind.DAILY,
            hour = next.hour,
            minute = roundedMin,
            weekdays = setOf("monday"),
            intervalHours = 2,
            intervalMinutes = 30,
            cronExpression = "0 9 * * 1-5",
            onceDate = next.toLocalDate().toString(),
            timezone = deviceTz.ifBlank { "UTC" },
        )
    }

    fun fromRoutine(
        rt: RoutineRecordDto,
        deviceTz: String = ZoneId.systemDefault().id,
        now: ZonedDateTime = ZonedDateTime.now(),
    ): RoutineFormDraft {
        val cad = rt.parsedCadence()
        val base = defaultDraft(roomId = rt.roomId, deviceTz = deviceTz, now = now)
        val kind = rt.cadenceKind()
        val mention = rt.mentionActorId?.trim().orEmpty()
        val model = rt.modelOverride?.trim().orEmpty()
        val effort = rt.reasoningEffortOverride?.trim()?.lowercase().orEmpty()
        val workItem = rt.effectiveWorkItemId.orEmpty()
        val grace = rt.missedRunGraceMinutes
        val precheck = rt.precheckCommand?.trim().orEmpty()
        val runsIn = rt.parsedRunsInMode()
        val resultsTo = rt.parsedResultsToMode()
        val unknownRunsIn = rt.unknownRunsInModeRaw
        val unknownResultsTo = rt.unknownResultsToModeRaw
        val listenerApp = rt.parsedListener()?.app?.trim()?.takeIf { it.isNotEmpty() }

        val baseWithMeta = base.copy(
            editingId = rt.id,
            editingRevision = rt.revision.coerceAtLeast(1L),
            roomId = rt.roomId,
            name = rt.name,
            instruction = rt.instruction,
            kind = kind,
            mentionActorId = mention,
            modelOverride = model,
            reasoningEffortOverride = effort,
            workItemId = workItem,
            missedRunGraceMinutesText = grace?.toString().orEmpty(),
            runsInMode = runsIn,
            resultsToMode = resultsTo,
            precheckCommand = precheck,
            quietWhenUnchanged = rt.effectiveQuietWhenUnchanged,
            failLoudOnMissingSource = rt.effectiveFailLoudOnMissingSource,
            isWatchPr = rt.isWatchPr,
            isQuotaReset = rt.isQuotaReset,
            hasUnsupportedScheduleParameters = rt.hasUnsupportedScheduleParameters,
            unsupportedScheduleDetail = rt.unsupportedScheduleDetail.orEmpty(),
            watchPr = rt.watchPr,
            listenerApp = listenerApp,
            initialMentionActorId = mention.ifEmpty { null },
            initialModelOverride = model.ifEmpty { null },
            initialReasoningEffortOverride = effort.ifEmpty { null },
            initialWorkItemId = rt.workItemId?.trim()?.takeIf { it.isNotEmpty() },
            initialMissedRunGraceMinutes = grace,
            initialPrecheckCommand = precheck.ifEmpty { null },
            preservedUnknownRunsInMode = unknownRunsIn,
            preservedUnknownResultsToMode = unknownResultsTo,
        )
        if (cad == null) {
            return baseWithMeta
        }

        val tz = cad.timezone.trim().ifEmpty { base.timezone }
        val zone = runCatching { ZoneId.of(tz) }.getOrElse { ZoneId.systemDefault() }
        var hour = cad.hour?.coerceIn(0, 23) ?: base.hour
        var minute = cad.minute?.coerceIn(0, 59) ?: base.minute
        var onceDate = base.onceDate
        var initialRunAt: String? = null
        var initialRunAtDate = ""
        var initialRunAtHour = -1
        var initialRunAtMinute = -1
        var initialRunAtTimezone = ""
        cad.runAt?.trim()?.takeIf { it.isNotEmpty() }?.let { rawRunAt ->
            parseIsoInstant(rawRunAt)?.atZone(zone)?.let { zdt ->
                onceDate = zdt.toLocalDate().toString()
                hour = zdt.hour
                minute = zdt.minute
                initialRunAt = rawRunAt
                initialRunAtDate = onceDate
                initialRunAtHour = hour
                initialRunAtMinute = minute
                initialRunAtTimezone = tz
            }
        }
        val rawDays = cad.weekdays
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
        val hasUnknownWeekday = rawDays.any { it !in WEEKDAYS }
        val days = when {
            hasUnknownWeekday -> rawDays.toSet()
            rawDays.isEmpty() -> if (kind == RoutineCadenceKind.WEEKLY) emptySet() else setOf("monday")
            else -> rawDays.toSet()
        }
        return baseWithMeta.copy(
            hour = hour,
            minute = minute,
            weekdays = days,
            intervalHours = cad.intervalHours ?: base.intervalHours,
            intervalMinutes = cad.intervalMinutes ?: base.intervalMinutes,
            cronExpression = cad.cronExpression?.trim().orEmpty().ifEmpty { base.cronExpression },
            onceDate = onceDate,
            timezone = tz,
            waitEventSource = cad.waitEventSource?.trim()?.lowercase().orEmpty()
                .ifEmpty { if (kind == RoutineCadenceKind.ONCE_WAIT) "" else RoutineWaitEventSource.GITHUB.apiValue },
            waitEventKey = cad.waitEventKey?.trim().orEmpty(),
            waitEventKindsText = cad.waitEventKinds.joinToString(", "),
            initialRunAt = initialRunAt,
            initialRunAtDate = initialRunAtDate,
            initialRunAtHour = initialRunAtHour,
            initialRunAtMinute = initialRunAtMinute,
            initialRunAtTimezone = initialRunAtTimezone,
        )
    }

    fun validateForm(draft: RoutineFormDraft): RoutineFormError? {
        if (draft.kind is RoutineCadenceKind.UNKNOWN) return RoutineFormError.UNSUPPORTED_KIND
        if (draft.kind is RoutineCadenceKind.APP_LISTENER ||
            draft.isWatchPr ||
            draft.isQuotaReset ||
            draft.hasUnsupportedScheduleParameters
        ) {
            return RoutineFormError.READ_ONLY_AUTOMATION
        }
        if (!draft.isEditing && draft.roomId.isBlank()) return RoutineFormError.ROOM_REQUIRED
        if (draft.name.trim().isEmpty()) return RoutineFormError.NAME_REQUIRED
        if (draft.instruction.trim().isEmpty()) return RoutineFormError.INSTRUCTION_REQUIRED
        when (draft.kind) {
            RoutineCadenceKind.CRON -> {
                val fields = draft.cronExpression.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
                if (fields.size != 5) return RoutineFormError.CRON_INVALID
            }
            RoutineCadenceKind.ONCE -> {
                val dateValid = runCatching { LocalDate.parse(draft.onceDate.trim()) }.isSuccess
                if (!dateValid) return RoutineFormError.ONCE_DATE_INVALID
            }
            RoutineCadenceKind.ONCE_WAIT -> {
                val src = RoutineWaitEventSource.fromApi(draft.waitEventSource)
                if (src == null || src == RoutineWaitEventSource.QUOTA_RESET) {
                    return RoutineFormError.WAIT_SOURCE_INVALID
                }
                val key = draft.waitEventKey.trim()
                if (key.isEmpty() || key.length > 512 || key.any { it.isWhitespace() || it.isISOControl() }) {
                    return RoutineFormError.WAIT_KEY_REQUIRED
                }
                val kinds = parseWaitEventKinds(draft.waitEventKindsText)
                if (kinds.size > 32 || kinds.any { !waitEventKindPattern.matches(it) }) {
                    return RoutineFormError.WAIT_KINDS_INVALID
                }
                val dateValid = runCatching { LocalDate.parse(draft.onceDate.trim()) }.isSuccess
                if (!dateValid) return RoutineFormError.ONCE_DATE_INVALID
            }
            else -> Unit
        }
        val graceText = draft.missedRunGraceMinutesText.trim()
        if (graceText.isNotEmpty()) {
            val parsed = graceText.toIntOrNull()
            if (parsed == null || parsed !in 1..10080) return RoutineFormError.MISSED_GRACE_INVALID
        }
        val model = draft.modelOverride.trim()
        if (model.isNotEmpty() && !modelOverridePattern.matches(model)) {
            return RoutineFormError.MODEL_OVERRIDE_INVALID
        }
        val precheck = draft.precheckCommand.trim()
        if (precheck.isNotEmpty() &&
            (precheck.codePointCount(0, precheck.length) > MAX_PRECHECK_COMMAND_CHARS ||
                precheck.any { it == '\r' || it == '\n' || it == '\u0000' })
        ) {
            return RoutineFormError.PRECHECK_COMMAND_INVALID
        }
        if (!draft.hasPreservedUnknownOrchestration && !draft.isResultsToAllowed(draft.resultsToMode)) {
            return RoutineFormError.ORCHESTRATION_INVALID
        }
        val hasMention = draft.mentionActorId.trim().isNotEmpty()
        val requiresMentionForRunsIn = draft.preservedUnknownRunsInMode == null &&
            draft.runsInMode == RoutineRunsInMode.FRESH_SESSION
        val requiresMentionForResultsTo = draft.preservedUnknownResultsToMode == null &&
            draft.resultsToMode == RoutineResultsToMode.NONE
        if ((requiresMentionForRunsIn || requiresMentionForResultsTo) && !hasMention) {
            return RoutineFormError.MENTION_REQUIRED_FOR_MODE
        }
        return null
    }

    fun buildCadence(draft: RoutineFormDraft): RoutineCadenceDto? {
        val tz = draft.timezone.trim().ifEmpty { "UTC" }
        val h = draft.hour.coerceIn(0, 23)
        val m = draft.minute.coerceIn(0, 59)
        return when (draft.kind) {
            RoutineCadenceKind.DAILY -> RoutineCadenceDto(
                kind = "daily",
                timezone = tz,
                hour = h,
                minute = m,
            )
            RoutineCadenceKind.WEEKLY -> {
                val ordered = WEEKDAYS.filter { it in draft.weekdays }.ifEmpty { listOf("monday") }
                RoutineCadenceDto(
                    kind = "weekly",
                    timezone = tz,
                    hour = h,
                    minute = m,
                    weekdays = ordered,
                )
            }
            RoutineCadenceKind.EVERY_N_HOURS -> RoutineCadenceDto(
                kind = "every_n_hours",
                timezone = tz,
                intervalHours = draft.intervalHours.coerceIn(1, 168),
            )
            RoutineCadenceKind.EVERY_N_MINUTES -> RoutineCadenceDto(
                kind = "every_n_minutes",
                timezone = tz,
                intervalMinutes = draft.intervalMinutes.coerceIn(10, 10080),
            )
            RoutineCadenceKind.CRON -> RoutineCadenceDto(
                kind = "cron",
                timezone = tz,
                cronExpression = draft.cronExpression.trim(),
            )
            RoutineCadenceKind.ONCE -> RoutineCadenceDto(
                kind = "once",
                timezone = tz,
                runAt = resolveRunAtIso(draft, tz, h, m),
            )
            RoutineCadenceKind.ONCE_WAIT -> {
                val kinds = parseWaitEventKinds(draft.waitEventKindsText)
                RoutineCadenceDto(
                    kind = "once_wait",
                    timezone = tz,
                    runAt = resolveRunAtIso(draft, tz, h, m),
                    waitEventSource = draft.waitEventSource.trim().lowercase(),
                    waitEventKey = draft.waitEventKey.trim(),
                    waitEventKinds = kinds,
                )
            }
            RoutineCadenceKind.APP_LISTENER, is RoutineCadenceKind.UNKNOWN -> null
        }
    }

    private fun resolveRunAtIso(draft: RoutineFormDraft, tz: String, h: Int, m: Int): String {
        val preserved = draft.initialRunAt?.trim()?.takeIf { it.isNotEmpty() }
        if (preserved != null &&
            draft.onceDate.trim() == draft.initialRunAtDate &&
            h == draft.initialRunAtHour &&
            m == draft.initialRunAtMinute &&
            tz == draft.initialRunAtTimezone
        ) {
            return preserved
        }
        val zone = runCatching { ZoneId.of(tz) }.getOrElse { ZoneId.of("UTC") }
        val date = runCatching { LocalDate.parse(draft.onceDate.trim()) }.getOrElse { LocalDate.now(zone) }
        return LocalDateTime.of(date.year, date.month, date.dayOfMonth, h, m)
            .atZone(zone)
            .toInstant()
            .toString()
    }

    private fun parseIsoInstant(rawIso: String): Instant? {
        val trimmed = rawIso.trim()
        if (trimmed.isEmpty()) return null
        return runCatching { OffsetDateTime.parse(trimmed).toInstant() }
            .getOrElse { runCatching { Instant.parse(trimmed) }.getOrNull() }
    }

    fun buildCreatePayload(draft: RoutineFormDraft): JsonObject? {
        if (validateForm(draft) != null) return null
        val cadence = buildCadence(draft) ?: return null
        val grace = draft.missedRunGraceMinutesText.trim().toIntOrNull()
        return buildJsonObject {
            put("room_id", draft.roomId.trim())
            put("name", draft.name.trim())
            put("instruction", draft.instruction.trim())
            put("cadence", CoreBridgeJson.encodeToJsonElement(cadence))
            draft.mentionActorId.trim().takeIf { it.isNotEmpty() }?.let { put("mention_actor_id", it) }
            draft.modelOverride.trim().takeIf { it.isNotEmpty() }?.let { put("model_override", it) }
            draft.reasoningEffortOverride.trim().lowercase().takeIf { it.isNotEmpty() }?.let {
                put("reasoning_effort_override", it)
            }
            draft.workItemId.trim().takeIf { it.isNotEmpty() }?.let { put("work_item_id", it) }
            if (grace != null) put("missed_run_grace_minutes", grace)
            put("runs_in_mode", draft.runsInMode.apiValue)
            put("results_to_mode", draft.resultsToMode.apiValue)
            draft.precheckCommand.trim().takeIf { it.isNotEmpty() }?.let { put("precheck_command", it) }
            put("quiet_when_unchanged", draft.quietWhenUnchanged)
            put("fail_loud_on_missing_source", draft.failLoudOnMissingSource)
        }
    }

    fun buildUpdatePayload(draft: RoutineFormDraft): JsonObject? {
        if (validateForm(draft) != null) return null
        val cadence = buildCadence(draft) ?: return null
        val mention = draft.mentionActorId.trim().takeIf { it.isNotEmpty() }
        val model = draft.modelOverride.trim().takeIf { it.isNotEmpty() }
        val effort = draft.reasoningEffortOverride.trim().lowercase().takeIf { it.isNotEmpty() }
        val workItem = draft.workItemId.trim().takeIf { it.isNotEmpty() }
        val grace = draft.missedRunGraceMinutesText.trim().toIntOrNull()
        val precheck = draft.precheckCommand.trim().takeIf { it.isNotEmpty() }
        return buildJsonObject {
            put("routine_id", draft.editingId)
            put("expected_revision", draft.editingRevision.coerceAtLeast(1L))
            put("name", draft.name.trim())
            put("instruction", draft.instruction.trim())
            put("cadence", CoreBridgeJson.encodeToJsonElement(cadence))
            when {
                mention != null -> put("mention_actor_id", mention)
                draft.initialMentionActorId != null -> put("mention_actor_id", JsonNull)
            }
            when {
                model != null -> put("model_override", model)
                draft.initialModelOverride != null -> put("model_override", JsonNull)
            }
            when {
                effort != null -> put("reasoning_effort_override", effort)
                draft.initialReasoningEffortOverride != null -> put("reasoning_effort_override", JsonNull)
            }
            when {
                workItem != null -> put("work_item_id", workItem)
                draft.initialWorkItemId != null -> put("work_item_id", JsonNull)
            }
            when {
                grace != null -> put("missed_run_grace_minutes", grace)
                draft.initialMissedRunGraceMinutes != null -> put("missed_run_grace_minutes", JsonNull)
            }
            put("runs_in_mode", draft.effectiveRunsInModeApiValue)
            put("results_to_mode", draft.effectiveResultsToModeApiValue)
            when {
                precheck != null -> put("precheck_command", precheck)
                draft.initialPrecheckCommand != null -> put("precheck_command", JsonNull)
            }
            put("quiet_when_unchanged", draft.quietWhenUnchanged)
            put("fail_loud_on_missing_source", draft.failLoudOnMissingSource)
        }
    }

    fun formatSummary(rt: RoutineRecordDto, labels: RoutineSummaryLabels): String {
        rt.watchPr?.let { wp ->
            return labels.formatWatchPr(wp.prSubject, wp.attempt, wp.maxAttempts)
        }
        if (rt.isAppListener) {
            val app = rt.parsedListener()?.app?.trim().orEmpty()
            return if (app.isNotEmpty()) labels.formatAppListener(app) else labels.appListener
        }
        val cad = rt.parsedCadence() ?: return labels.custom
        val hh = (cad.hour ?: 9).coerceIn(0, 23)
        val mm = (cad.minute ?: 0).coerceIn(0, 59)
        val hhmm = "%02d:%02d".format(hh, mm)
        val tz = cad.timezone.trim().ifEmpty { "UTC" }
        return when (val kind = RoutineCadenceKind.fromApi(cad.kind)) {
            RoutineCadenceKind.DAILY -> labels.formatDaily(hhmm, tz)
            RoutineCadenceKind.WEEKLY -> {
                val dayText = cad.weekdays.joinToString(", ") { labels.weekdayLabel(it) }
                labels.formatWeekly(dayText, hhmm)
            }
            RoutineCadenceKind.EVERY_N_HOURS -> cad.intervalHours?.let { labels.formatEveryHours(it) } ?: labels.hourly
            RoutineCadenceKind.EVERY_N_MINUTES -> cad.intervalMinutes?.let { labels.formatEveryMinutes(it) } ?: labels.minutesInterval
            RoutineCadenceKind.CRON -> {
                val expr = cad.cronExpression?.trim().orEmpty()
                if (expr.isNotEmpty()) labels.formatCron(expr, tz) else labels.custom
            }
            RoutineCadenceKind.ONCE -> {
                val formatted = cad.runAt?.let { formatIsoShortDateTime(it) }
                if (!formatted.isNullOrBlank()) labels.formatOnceAt(formatted) else labels.once
            }
            RoutineCadenceKind.ONCE_WAIT -> {
                val source = labels.waitSourceLabel(cad.waitEventSource?.trim().orEmpty())
                val key = cad.waitEventKey?.trim().orEmpty()
                val deadline = cad.runAt?.let { formatIsoShortDateTime(it) }?.takeIf { it.isNotBlank() }
                labels.formatOnceWait(source, key, deadline)
            }
            RoutineCadenceKind.APP_LISTENER -> labels.appListener
            is RoutineCadenceKind.UNKNOWN -> labels.formatUnknownKind(kind.raw)
        }
    }

    fun formatIsoShortDateTime(rawIso: String): String {
        val trimmed = rawIso.trim()
        if (trimmed.isEmpty()) return ""
        val instant = parseIsoInstant(trimmed) ?: return trimmed
        val local = instant.atZone(ZoneId.systemDefault())
        return DateTimeFormatter.ofPattern("MMM d, HH:mm").format(local)
    }
}

// --- Pocket Notes DTOs & Pure Logic ---

@Serializable
data class PocketNoteRecordDto(
    val date: String = "",
    val text: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
)

enum class PocketSaveStatus(val apiValue: String) {
    SAVED("saved"),
    SAVING("saving"),
    SAVED_OFFLINE("saved_offline"),
    CONFLICT("conflict"),
    ERROR("error"),
}

@Serializable
data class WorkPocketListResultDto(
    val today: String = "",
    val items: List<PocketNoteRecordDto> = emptyList(),
    @SerialName("today_text") val todayText: String = "",
    @SerialName("server_text") val serverText: String = "",
    @SerialName("expected_updated_at") val expectedUpdatedAt: String? = null,
    @SerialName("save_state") val saveState: String = "saved",
    @SerialName("outbox_pending") val outboxPending: Int = 0,
    val conflict: Boolean = false,
    val error: String = "",
    val offline: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class WorkPocketSaveResultDto(
    val note: PocketNoteRecordDto = PocketNoteRecordDto(),
    @SerialName("save_state") val saveState: String = "saved",
    @SerialName("expected_updated_at") val expectedUpdatedAt: String? = null,
    @SerialName("server_text") val serverText: String = "",
    @SerialName("server_updated_at") val serverUpdatedAt: String? = null,
    @SerialName("outbox_pending") val outboxPending: Int = 0,
    @SerialName("queued_offline") val queuedOffline: Boolean = false,
    val conflict: Boolean = false,
    val error: String = "",
    val demo: Boolean = false,
)

@Serializable
data class StructuredPocketNoteDto(
    val title: String = "",
    @SerialName("cleaned_text") val cleanedText: String = "",
    val tags: List<String> = emptyList(),
    val todos: List<String> = emptyList(),
    val markdown: String = "",
    @SerialName("removed_fillers") val removedFillers: Int = 0,
    val backend: String = "builtin",
    @SerialName("latency_ms") val latencyMs: Long = 0L,
)

@Serializable
data class PocketSendToAnotherMeResultDto(
    @SerialName("room_id") val roomId: String = "",
    val message: MessageDto? = null,
    val demo: Boolean = false,
)

object WorkPocketLogic {
    private val fillerRegex = Regex(
        """\b(?:you know|i mean|sort of|kind of|so yeah|actually|basically|literally|honestly|umm+|uhh+|um|uh|er|ah)\b[,\s]*""",
        RegexOption.IGNORE_CASE,
    )
    private val hashtagRegex = Regex("""(?:^|\s)#([a-zA-Z0-9][a-zA-Z0-9_-]{1,28})""")
    private val todoPrefixRegex = Regex(
        """^(?:-\s*\[\s*\]\s*|todo[:\s-]+|action(?:\s+item)?[:\s-]+|remember\s+to\s+|don't\s+forget\s+to\s+|need\s+to\s+|follow\s+up\s+(?:with|on)\s+)""",
        RegexOption.IGNORE_CASE,
    )

    fun parseSaveStatus(
        raw: String,
        conflict: Boolean = false,
        queuedOffline: Boolean = false,
    ): PocketSaveStatus {
        if (conflict) return PocketSaveStatus.CONFLICT
        return when (raw.trim().lowercase()) {
            "saving" -> PocketSaveStatus.SAVING
            "saved_offline" -> PocketSaveStatus.SAVED_OFFLINE
            "conflict" -> PocketSaveStatus.CONFLICT
            "error" -> PocketSaveStatus.ERROR
            "saved" -> if (queuedOffline) PocketSaveStatus.SAVED_OFFLINE else PocketSaveStatus.SAVED
            else -> if (queuedOffline) PocketSaveStatus.SAVED_OFFLINE else PocketSaveStatus.SAVED
        }
    }

    fun pastNotes(items: List<PocketNoteRecordDto>, todayDate: String): List<PocketNoteRecordDto> {
        val cleanToday = todayDate.trim()
        return items
            .filter { it.date.isNotBlank() && it.date != cleanToday && it.text.isNotBlank() }
            .sortedByDescending { it.date }
    }

    fun appendQuickLine(currentDraft: String, quickLine: String): String {
        val addition = quickLine.trim()
        if (addition.isEmpty()) return currentDraft
        val existing = currentDraft.trimEnd('\r', '\n')
        return if (existing.isBlank()) addition else "$existing\n$addition"
    }

    fun applyStructuredNote(note: StructuredPocketNoteDto): String {
        if (note.markdown.isNotBlank()) return note.markdown.trim()
        val sb = StringBuilder()
        if (note.title.isNotBlank()) {
            sb.append("# ").append(note.title.trim()).append("\n\n")
        }
        if (note.cleanedText.isNotBlank()) {
            sb.append(note.cleanedText.trim()).append("\n")
        }
        if (note.todos.isNotEmpty()) {
            if (sb.isNotEmpty()) sb.append("\n")
            note.todos.forEach { todo ->
                val clean = todo.trim()
                if (clean.isNotEmpty()) {
                    sb.append("- [ ] ").append(clean).append("\n")
                }
            }
        }
        if (note.tags.isNotEmpty()) {
            if (sb.isNotEmpty()) sb.append("\n")
            sb.append(note.tags.joinToString(" ") { "#${it.trimStart('#')}" })
        }
        return sb.toString().trim()
    }

    /**
     * Local fallback structuring used only when the native Go core library is
     * unavailable (offline preview APK). Production runs execute Go edgemodel
     * via `work.pocket.structure`.
     */
    fun localPreviewStructure(rawText: String): StructuredPocketNoteDto {
        val trimmed = rawText.trim()
        if (trimmed.isEmpty()) return StructuredPocketNoteDto()
        val tags = hashtagRegex.findAll(trimmed)
            .map { it.groupValues[1].lowercase() }
            .distinct()
            .toList()
        val fillers = fillerRegex.findAll(trimmed).count()
        val cleaned = fillerRegex.replace(trimmed, " ")
            .replace(Regex("[ \\t]{2,}"), " ")
            .trim()
        val clauses = cleaned.split(Regex("[\\n.;!?]+"))
            .map { it.trim() }
            .filter { it.isNotEmpty() }
        val todos = mutableListOf<String>()
        val prose = mutableListOf<String>()
        for (clause in clauses) {
            if (todoPrefixRegex.containsMatchIn(clause)) {
                val stripped = todoPrefixRegex.replace(clause, "").trim()
                if (stripped.length >= 3) {
                    todos.add(stripped.replaceFirstChar { it.uppercase() })
                }
            } else {
                prose.add(clause)
            }
        }
        val title = (prose.firstOrNull() ?: todos.firstOrNull() ?: "Pocket Note")
            .take(56)
            .replaceFirstChar { it.uppercase() }
        val cleanedBody = prose.joinToString(". ")
        val draft = StructuredPocketNoteDto(
            title = title,
            cleanedText = cleanedBody,
            tags = tags,
            todos = todos,
            removedFillers = fillers,
            backend = "preview",
        )
        return draft.copy(markdown = applyStructuredNote(draft))
    }
}

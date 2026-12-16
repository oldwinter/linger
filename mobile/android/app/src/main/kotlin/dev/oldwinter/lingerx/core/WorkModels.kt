package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import java.time.ZoneId
import java.time.ZonedDateTime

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
    EXTERNAL_CHANNEL("external_channel"),
    LINEAR_ISSUE("linear_issue"),
    ;

    val isExternal: Boolean
        get() = this == EXTERNAL_CHANNEL || this == LINEAR_ISSUE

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
    RRULE_COMPLETED("rrule_completed"),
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
    EVENT_LISTENER("event_listener"),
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
    val rrule: String? = null,
    @SerialName("wait_event_source") val waitEventSource: String? = null,
    @SerialName("wait_event_key") val waitEventKey: String? = null,
    @SerialName("wait_event_kinds") val waitEventKinds: List<String> = emptyList(),
    @SerialName("event_rules") val eventRules: List<JsonObject> = emptyList(),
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
    val nameRedactedLocked: Boolean = false,
    val instructionRedactedLocked: Boolean = false,
    val precheckCommandRedactedLocked: Boolean = false,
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
    @SerialName("results_to_target") val resultsToTarget: String? = null,
    @SerialName("precheck_command") val precheckCommand: String? = null,
    @SerialName("quiet_when_unchanged") val quietWhenUnchanged: Boolean? = null,
    @SerialName("fail_loud_on_missing_source") val failLoudOnMissingSource: Boolean? = null,
    @SerialName("last_quiet_run_at") val lastQuietRunAt: String? = null,
    @SerialName("event_upgrade_dismissed_at") val eventUpgradeDismissedAt: String? = null,
    @SerialName("event_upgrade_rollback_available") val eventUpgradeRollbackAvailable: Boolean? = null,
    @SerialName("event_upgrade_previous_cadence") val eventUpgradePreviousCadence: JsonElement? = null,
    @SerialName("event_upgrade_suggestion") val eventUpgradeSuggestion: RoutineEventUpgradeSuggestionDto? = null,
    @SerialName("webhook_provisioning") val webhookProvisioning: List<RoutineWebhookProvisioningSummaryDto> = emptyList(),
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
        get() = watchPr != null && cadenceKind() != RoutineCadenceKind.EVENT_LISTENER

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

    /**
     * Schedules or metadata fields whose cached SQLite projection masks sensitive
     * owner values (`event_listener`, `once_wait`, or any projected editable field
     * such as `name`, `instruction`, `precheck_command`, `results_to_target`, or
     * `cadence`) require a live owner read before opening for edits so masked
     * placeholders can never be written back as real content.
     */
    val requiresLiveOwnerFetchForEdit: Boolean
        get() {
            val kind = cadenceKind()
            if (kind == RoutineCadenceKind.EVENT_LISTENER || kind == RoutineCadenceKind.ONCE_WAIT) {
                return true
            }
            if (RoutineEventListenerCodec.containsRedactedMarker(name) ||
                RoutineEventListenerCodec.containsRedactedMarker(instruction) ||
                RoutineEventListenerCodec.containsRedactedMarker(precheckCommand) ||
                RoutineEventListenerCodec.containsRedactedMarker(resultsToTarget) ||
                RoutineEventListenerCodec.containsRedactedMarker(modelOverride)
            ) {
                return true
            }
            return RoutineEventListenerCodec.hasRedactedJsonElement(cadence)
        }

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
    @SerialName("folded_event_count") val foldedEventCount: Int = 0,
    @SerialName("external_delivery_status") val externalDeliveryStatus: String? = null,
    @SerialName("external_delivery_detail") val externalDeliveryDetail: String? = null,
    @SerialName("run_session_id") val runSessionId: String? = null,
    @SerialName("message_id") val messageId: String? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val parsedStatus: RoutineRunStatus
        get() = RoutineRunStatus.fromApi(status)

    val parsedTriggerKind: RoutineRunTriggerKind
        get() = RoutineRunTriggerKind.fromApi(triggerKind)

    val parsedExternalDeliveryStatus: RoutineExternalDeliveryStatus?
        get() = RoutineExternalDeliveryStatus.fromApi(externalDeliveryStatus)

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
    data object RRULE : RoutineCadenceKind("rrule")
    data object ONCE : RoutineCadenceKind("once")
    data object ONCE_WAIT : RoutineCadenceKind("once_wait")
    data object EVENT_LISTENER : RoutineCadenceKind("event_listener")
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
                RRULE,
                ONCE,
                ONCE_WAIT,
                EVENT_LISTENER,
            )

        fun fromApi(raw: String?): RoutineCadenceKind {
            val trimmed = raw?.trim().orEmpty()
            return when (trimmed.lowercase()) {
                "daily" -> DAILY
                "weekly" -> WEEKLY
                "every_n_hours" -> EVERY_N_HOURS
                "every_n_minutes" -> EVERY_N_MINUTES
                "cron" -> CRON
                "rrule" -> RRULE
                "once" -> ONCE
                "once_wait" -> ONCE_WAIT
                "event_listener" -> EVENT_LISTENER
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
    RRULE_INVALID,
    RRULE_UNTIL_INVALID,
    RRULE_TOO_FREQUENT,
    EVENT_RULES_INVALID,
    EVENT_RULES_REDACTED,
    EXTERNAL_TARGET_INVALID,
    ONCE_DATE_INVALID,
    WAIT_SOURCE_INVALID,
    WAIT_KEY_REQUIRED,
    WAIT_KEY_REDACTED,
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
    val nameRedactedLocked: Boolean = false,
    val instructionRedactedLocked: Boolean = false,
    val precheckCommandRedactedLocked: Boolean = false,
    val kind: RoutineCadenceKind = RoutineCadenceKind.DAILY,
    val hour: Int = 9,
    val minute: Int = 0,
    val weekdays: Set<String> = setOf("monday"),
    val intervalHours: Int = 2,
    val intervalMinutes: Int = 30,
    val cronExpression: String = "0 9 * * 1-5",
    val rruleExpression: String = RRulePreset.EVERY_WEEKDAY.expression,
    val rruleUntilDraftText: String? = null,
    val eventRules: List<RoutineEventRuleDraft> = listOf(RoutineEventListenerCodec.defaultRule("slack")),
    val eventRulesRedactedLocked: Boolean = false,
    val onceDate: String = "", // YYYY-MM-DD (also deadline date for once_wait)
    val timezone: String = "UTC",
    val waitEventSource: String = RoutineWaitEventSource.GITHUB.apiValue,
    val waitEventKey: String = "",
    val waitEventKeyRedactedLocked: Boolean = false,
    val waitEventKindsText: String = "",
    val mentionActorId: String = "",
    val modelOverride: String = "",
    val reasoningEffortOverride: String = "",
    val workItemId: String = "",
    val missedRunGraceMinutesText: String = "",
    val runsInMode: RoutineRunsInMode = RoutineRunsInMode.ROOM,
    val resultsToMode: RoutineResultsToMode = RoutineResultsToMode.ROOM,
    val resultsToTarget: String = "",
    val precheckCommand: String = "",
    val quietWhenUnchanged: Boolean = true,
    val failLoudOnMissingSource: Boolean = true,
    val isWatchPr: Boolean = false,
    val isQuotaReset: Boolean = false,
    val hasUnsupportedScheduleParameters: Boolean = false,
    val unsupportedScheduleDetail: String = "",
    val watchPr: RoutineWatchPrStateDto? = null,
    val listenerApp: String? = null,
    val webhookProvisioning: List<RoutineWebhookProvisioningSummaryDto> = emptyList(),
    val initialName: String? = null,
    val initialInstruction: String? = null,
    val initialKind: RoutineCadenceKind? = null,
    val initialTimezone: String? = null,
    val initialHour: Int? = null,
    val initialMinute: Int? = null,
    val initialWeekdays: Set<String>? = null,
    val initialIntervalHours: Int? = null,
    val initialIntervalMinutes: Int? = null,
    val initialCronExpression: String? = null,
    val initialOnceDate: String? = null,
    val initialWaitEventSource: String? = null,
    val initialWaitEventKey: String? = null,
    val initialWaitEventKinds: List<String>? = null,
    val initialMentionActorId: String? = null,
    val initialModelOverride: String? = null,
    val initialReasoningEffortOverride: String? = null,
    val initialWorkItemId: String? = null,
    val initialMissedRunGraceMinutes: Int? = null,
    val initialPrecheckCommand: String? = null,
    val initialRunsInModeApiValue: String? = null,
    val initialResultsToModeApiValue: String? = null,
    val initialResultsToTarget: String? = null,
    val initialQuietWhenUnchanged: Boolean? = null,
    val initialFailLoudOnMissingSource: Boolean? = null,
    val preservedUnknownRunsInMode: String? = null,
    val preservedUnknownResultsToMode: String? = null,
    val initialRunAt: String? = null,
    val initialRunAtDate: String = "",
    val initialRunAtHour: Int = -1,
    val initialRunAtMinute: Int = -1,
    val initialRunAtTimezone: String = "",
    val initialRRule: String? = null,
    val initialRRuleTimezone: String? = null,
    val initialEventRulesJson: List<JsonObject> = emptyList(),
) {
    val isEditing: Boolean get() = editingId.isNotBlank()

    val hasInitialBaseline: Boolean get() = isEditing && initialName != null

    val isReadOnly: Boolean get() = kind.isReadOnly || isWatchPr || isQuotaReset || hasUnsupportedScheduleParameters

    val isCadenceKindLocked: Boolean
        get() = isEditing && (
            kind == RoutineCadenceKind.EVENT_LISTENER ||
                kind == RoutineCadenceKind.RRULE ||
                waitEventKeyRedactedLocked
            )

    val hasRRuleCadenceChanged: Boolean
        get() {
            if (rruleUntilDraftText != null) return true
            val initExpr = initialRRule ?: return true
            val exprChanged = RoutineRRuleCodec.stripPrefix(rruleExpression).uppercase() !=
                RoutineRRuleCodec.stripPrefix(initExpr).uppercase()
            val tzChanged = initialRRuleTimezone != null && timezone.trim() != initialRRuleTimezone.trim()
            return exprChanged || tzChanged
        }

    val hasEventRulesChanged: Boolean
        get() {
            if (eventRulesRedactedLocked) return false
            if (initialEventRulesJson.isEmpty()) return true
            val currentJson = RoutineEventListenerCodec.toJsonList(eventRules)
            return currentJson != initialEventRulesJson
        }

    val shouldSendCadenceOnUpdate: Boolean
        get() {
            if (!isEditing) return true
            val initKind = initialKind ?: return when (kind) {
                RoutineCadenceKind.EVENT_LISTENER -> !eventRulesRedactedLocked && hasEventRulesChanged
                RoutineCadenceKind.RRULE -> hasRRuleCadenceChanged
                else -> true
            }
            if (kind != initKind) return true
            val tz = timezone.trim()
            val tzChanged = initialTimezone != null && tz != initialTimezone.trim()
            return when (kind) {
                RoutineCadenceKind.DAILY ->
                    tzChanged || hour != initialHour || minute != initialMinute
                RoutineCadenceKind.WEEKLY ->
                    tzChanged || hour != initialHour || minute != initialMinute || weekdays != initialWeekdays
                RoutineCadenceKind.EVERY_N_HOURS ->
                    tzChanged || intervalHours != initialIntervalHours
                RoutineCadenceKind.EVERY_N_MINUTES ->
                    tzChanged || intervalMinutes != initialIntervalMinutes
                RoutineCadenceKind.CRON ->
                    tzChanged || cronExpression.trim() != initialCronExpression?.trim()
                RoutineCadenceKind.RRULE -> hasRRuleCadenceChanged
                RoutineCadenceKind.EVENT_LISTENER ->
                    !eventRulesRedactedLocked && (hasEventRulesChanged || tzChanged)
                RoutineCadenceKind.ONCE ->
                    tzChanged ||
                        onceDate.trim() != initialOnceDate?.trim() ||
                        hour != initialHour ||
                        minute != initialMinute ||
                        (initialRunAt == null && initialRunAtDate.isNotEmpty())
                RoutineCadenceKind.ONCE_WAIT ->
                    !waitEventKeyRedactedLocked && (
                        tzChanged ||
                            onceDate.trim() != initialOnceDate?.trim() ||
                            hour != initialHour ||
                            minute != initialMinute ||
                            (initialRunAt == null && initialRunAtDate.isNotEmpty()) ||
                            waitEventSource.trim().lowercase() != initialWaitEventSource?.trim()?.lowercase() ||
                            waitEventKey.trim() != initialWaitEventKey?.trim() ||
                            RoutineCadenceCodec.parseWaitEventKinds(waitEventKindsText) != initialWaitEventKinds
                        )
                RoutineCadenceKind.APP_LISTENER, is RoutineCadenceKind.UNKNOWN -> false
            }
        }

    val hasOrchestrationChanged: Boolean
        get() {
            if (!hasInitialBaseline) return true
            val mention = mentionActorId.trim().ifEmpty { null }
            return mention != initialMentionActorId ||
                effectiveRunsInModeApiValue != initialRunsInModeApiValue ||
                effectiveResultsToModeApiValue != initialResultsToModeApiValue
        }

    val hasExternalTargetChanged: Boolean
        get() {
            if (!hasInitialBaseline) return true
            if (effectiveResultsToModeApiValue != initialResultsToModeApiValue) return true
            val trimmed = resultsToTarget.trim().ifEmpty { null }
            if (trimmed == initialResultsToTarget) return false
            if (resultsToMode.isExternal) {
                val initCanonical = initialResultsToTarget?.let {
                    RoutineExternalTargetCodec.canonicalOrNull(resultsToMode, it)
                }
                val curCanonical = canonicalExternalTarget
                if (initCanonical != null && curCanonical != null && curCanonical == initCanonical) {
                    return false
                }
            }
            return true
        }

    val hasAnyUpdateChange: Boolean
        get() {
            if (!isEditing) return true
            if (!hasInitialBaseline) return true
            val isEventListener = kind == RoutineCadenceKind.EVENT_LISTENER
            val mention = mentionActorId.trim().ifEmpty { null }
            val model = modelOverride.trim().ifEmpty { null }
            val effort = reasoningEffortOverride.trim().lowercase().ifEmpty { null }
            val workItem = workItemId.trim().ifEmpty { null }
            val grace = if (isEventListener) null else missedRunGraceMinutesText.trim().toIntOrNull()
            val precheck = if (isEventListener) null else precheckCommand.trim().ifEmpty { null }
            return (!nameRedactedLocked && name.trim() != initialName?.trim()) ||
                (!instructionRedactedLocked && instruction.trim() != initialInstruction?.trim()) ||
                shouldSendCadenceOnUpdate ||
                mention != initialMentionActorId ||
                model != initialModelOverride ||
                effort != initialReasoningEffortOverride ||
                workItem != initialWorkItemId ||
                (!isEventListener && grace != initialMissedRunGraceMinutes) ||
                effectiveRunsInModeApiValue != initialRunsInModeApiValue ||
                effectiveResultsToModeApiValue != initialResultsToModeApiValue ||
                (preservedUnknownResultsToMode == null && hasExternalTargetChanged) ||
                (!isEventListener && !precheckCommandRedactedLocked && precheck != initialPrecheckCommand) ||
                quietWhenUnchanged != initialQuietWhenUnchanged ||
                failLoudOnMissingSource != initialFailLoudOnMissingSource
        }

    val hasPreservedUnknownOrchestration: Boolean
        get() = preservedUnknownRunsInMode != null || preservedUnknownResultsToMode != null

    val effectiveRunsInModeApiValue: String
        get() = preservedUnknownRunsInMode ?: runsInMode.apiValue

    val effectiveResultsToModeApiValue: String
        get() = preservedUnknownResultsToMode ?: resultsToMode.apiValue

    val canonicalExternalTarget: String?
        get() = RoutineExternalTargetCodec.canonicalOrNull(resultsToMode, resultsToTarget)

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
        val nextTarget = if (adjustedResultsTo.isExternal) resultsToTarget else ""
        return copy(runsInMode = next, resultsToMode = adjustedResultsTo, resultsToTarget = nextTarget)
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
    val formatRRule: (expr: String, tz: String) -> String = { expr, tz ->
        if (tz.isBlank()) expr else "$expr ($tz)"
    },
    val formatEventListener: (chips: List<String>, count: Int) -> String = { chips, count ->
        when {
            chips.isEmpty() -> custom
            count <= 1 -> chips.first()
            else -> "${chips.first()} (+${count - 1})"
        }
    },
)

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

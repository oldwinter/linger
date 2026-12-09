package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.decodeFromJsonElement
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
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

@Serializable
data class RoutineCadenceDto(
    val kind: String = "daily",
    val timezone: String = "UTC",
    val hour: Int? = null,
    val minute: Int? = null,
    val weekdays: List<String> = emptyList(),
    @SerialName("run_at") val runAt: String? = null,
    @SerialName("interval_hours") val intervalHours: Int? = null,
    @SerialName("interval_minutes") val intervalMinutes: Int? = null,
    @SerialName("cron_expression") val cronExpression: String? = null,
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
    @SerialName("next_run_at") val nextRunAt: String? = null,
    @SerialName("created_by_actor_id") val createdByActorId: String = "",
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val isAppListener: Boolean
        get() = listener != null && listener !is JsonNull

    fun parsedCadence(): RoutineCadenceDto? {
        val raw = cadence ?: return null
        if (raw is JsonNull) return null
        return runCatching { CoreBridgeJson.decodeFromJsonElement<RoutineCadenceDto>(raw) }.getOrNull()
    }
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

enum class RoutineCadenceKind(val apiValue: String) {
    DAILY("daily"),
    WEEKLY("weekly"),
    EVERY_N_HOURS("every_n_hours"),
    EVERY_N_MINUTES("every_n_minutes"),
    CRON("cron"),
    ONCE("once"),
    ;

    companion object {
        fun fromApi(raw: String): RoutineCadenceKind = entries.firstOrNull {
            it.apiValue.equals(raw.trim(), ignoreCase = true)
        } ?: DAILY
    }
}

enum class RoutineFormError {
    ROOM_REQUIRED,
    NAME_REQUIRED,
    INSTRUCTION_REQUIRED,
    CRON_INVALID,
    ONCE_DATE_INVALID,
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
    val onceDate: String = "", // YYYY-MM-DD
    val timezone: String = "UTC",
) {
    val isEditing: Boolean get() = editingId.isNotBlank()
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
)

object RoutineCadenceCodec {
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

    fun timezoneOptions(deviceTz: String, preferredTz: String? = null): List<String> {
        val out = LinkedHashSet<String>()
        DEFAULT_TIMEZONES.forEach { out.add(it) }
        deviceTz.trim().takeIf { it.isNotEmpty() }?.let { out.add(it) }
        preferredTz?.trim()?.takeIf { it.isNotEmpty() }?.let { out.add(it) }
        return out.toList()
    }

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
        if (cad == null) {
            return base.copy(
                editingId = rt.id,
                editingRevision = rt.revision.coerceAtLeast(1L),
                name = rt.name,
                instruction = rt.instruction,
            )
        }
        val kind = RoutineCadenceKind.fromApi(cad.kind)
        val tz = cad.timezone.trim().ifEmpty { base.timezone }
        val zone = runCatching { ZoneId.of(tz) }.getOrElse { ZoneId.systemDefault() }
        var hour = cad.hour?.coerceIn(0, 23) ?: base.hour
        var minute = cad.minute?.coerceIn(0, 59) ?: base.minute
        var onceDate = base.onceDate
        cad.runAt?.trim()?.takeIf { it.isNotEmpty() }?.let { rawRunAt ->
            runCatching { Instant.parse(rawRunAt).atZone(zone) }.getOrNull()?.let { zdt ->
                onceDate = zdt.toLocalDate().toString()
                hour = zdt.hour
                minute = zdt.minute
            }
        }
        val days = cad.weekdays
            .map { it.trim().lowercase() }
            .filter { it in WEEKDAYS }
            .toSet()
            .ifEmpty { setOf("monday") }
        return base.copy(
            editingId = rt.id,
            editingRevision = rt.revision.coerceAtLeast(1L),
            roomId = rt.roomId,
            name = rt.name,
            instruction = rt.instruction,
            kind = kind,
            hour = hour,
            minute = minute,
            weekdays = days,
            intervalHours = cad.intervalHours?.coerceIn(1, 168) ?: base.intervalHours,
            intervalMinutes = cad.intervalMinutes?.coerceIn(10, 10080) ?: base.intervalMinutes,
            cronExpression = cad.cronExpression?.trim().orEmpty().ifEmpty { base.cronExpression },
            onceDate = onceDate,
            timezone = tz,
        )
    }

    fun validateForm(draft: RoutineFormDraft): RoutineFormError? {
        if (!draft.isEditing && draft.roomId.isBlank()) return RoutineFormError.ROOM_REQUIRED
        if (draft.name.trim().isEmpty()) return RoutineFormError.NAME_REQUIRED
        if (draft.instruction.trim().isEmpty()) return RoutineFormError.INSTRUCTION_REQUIRED
        if (draft.kind == RoutineCadenceKind.CRON) {
            val fields = draft.cronExpression.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
            if (fields.size != 5) return RoutineFormError.CRON_INVALID
        }
        if (draft.kind == RoutineCadenceKind.ONCE) {
            val dateValid = runCatching { LocalDate.parse(draft.onceDate.trim()) }.isSuccess
            if (!dateValid) return RoutineFormError.ONCE_DATE_INVALID
        }
        return null
    }

    fun buildCadence(draft: RoutineFormDraft): RoutineCadenceDto {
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
            RoutineCadenceKind.ONCE -> {
                val zone = runCatching { ZoneId.of(tz) }.getOrElse { ZoneId.of("UTC") }
                val date = runCatching { LocalDate.parse(draft.onceDate.trim()) }.getOrElse { LocalDate.now(zone) }
                val runAtIso = LocalDateTime.of(date.year, date.month, date.dayOfMonth, h, m)
                    .atZone(zone)
                    .toInstant()
                    .toString()
                RoutineCadenceDto(
                    kind = "once",
                    timezone = tz,
                    runAt = runAtIso,
                )
            }
        }
    }

    fun formatSummary(rt: RoutineRecordDto, labels: RoutineSummaryLabels): String {
        if (rt.isAppListener) return labels.appListener
        val cad = rt.parsedCadence() ?: return labels.custom
        val hh = (cad.hour ?: 9).coerceIn(0, 23)
        val mm = (cad.minute ?: 0).coerceIn(0, 59)
        val hhmm = "%02d:%02d".format(hh, mm)
        val tz = cad.timezone.trim().ifEmpty { "UTC" }
        return when (cad.kind.trim().lowercase()) {
            "daily" -> labels.formatDaily(hhmm, tz)
            "weekly" -> {
                val dayText = cad.weekdays.joinToString(", ") { labels.weekdayLabel(it) }
                labels.formatWeekly(dayText, hhmm)
            }
            "every_n_hours" -> cad.intervalHours?.let { labels.formatEveryHours(it) } ?: labels.hourly
            "every_n_minutes" -> cad.intervalMinutes?.let { labels.formatEveryMinutes(it) } ?: labels.minutesInterval
            "cron" -> {
                val expr = cad.cronExpression?.trim().orEmpty()
                if (expr.isNotEmpty()) labels.formatCron(expr, tz) else labels.custom
            }
            "once" -> {
                val formatted = cad.runAt?.let { formatIsoShortDateTime(it) }
                if (!formatted.isNullOrBlank()) labels.formatOnceAt(formatted) else labels.once
            }
            else -> labels.scheduled
        }
    }

    fun formatIsoShortDateTime(rawIso: String): String {
        val trimmed = rawIso.trim()
        if (trimmed.isEmpty()) return ""
        val instant = runCatching { Instant.parse(trimmed) }.getOrNull() ?: return trimmed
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

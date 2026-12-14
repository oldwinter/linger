package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Mirrors api.RoomRunStatusAgentRef. */
@Serializable
data class RoomRunStatusAgentRefDto(
    val id: String = "",
    @SerialName("display_name") val displayName: String = "",
)

/** Mirrors api.RoomRunUsageSummary attached to RoomRunStatus. */
@Serializable
data class RoomRunUsageSummaryDto(
    val input: Long = 0L,
    @SerialName("cache_read") val cacheRead: Long = 0L,
    @SerialName("cache_write") val cacheWrite: Long = 0L,
    val output: Long = 0L,
    val reasoning: Long = 0L,
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("compaction_count") val compactionCount: Long = 0L,
    val model: String? = null,
    val provider: String? = null,
)

/** Mirrors api.AgentRuntimeUsageTokenCounts. */
@Serializable
data class AgentRuntimeUsageTokenCountsDto(
    val input: Long = 0L,
    @SerialName("cache_read") val cacheRead: Long = 0L,
    @SerialName("cache_write") val cacheWrite: Long = 0L,
    val output: Long = 0L,
    val reasoning: Long = 0L,
) {
    val totalTokens: Long get() = input + cacheRead + cacheWrite + output + reasoning
}

/** Mirrors api.AgentRuntimeTurnMetricsStep. */
@Serializable
data class AgentRuntimeTurnMetricsStepDto(
    val sequence: Int = 0,
    val model: String? = null,
    val granularity: String = "",
    @SerialName("started_at_unix_ms") val startedAtUnixMs: Long = 0L,
    @SerialName("first_item_at_unix_ms") val firstItemAtUnixMs: Long? = null,
    @SerialName("responded_at_unix_ms") val respondedAtUnixMs: Long = 0L,
    val usage: AgentRuntimeUsageTokenCountsDto = AgentRuntimeUsageTokenCountsDto(),
    @SerialName("kv_hit_ratio") val kvHitRatio: Double? = null,
    @SerialName("cumulative_kv_hit_ratio")
    val cumulativeKvHitRatio: Double? = null,
    @SerialName("kv_degraded_reason") val kvDegradedReason: String? = null,
)

/** Mirrors api.AgentRuntimeUsageUpdated decoded from usage.updated events. */
@Serializable
data class AgentRuntimeUsageUpdatedDto(
    val model: String? = null,
    val granularity: String? = null,
    @SerialName("started_at_unix_ms") val startedAtUnixMs: Long? = null,
    @SerialName("first_item_at_unix_ms") val firstItemAtUnixMs: Long? = null,
    @SerialName("responded_at_unix_ms") val respondedAtUnixMs: Long? = null,
    @SerialName("last_usage") val lastUsage: AgentRuntimeUsageTokenCountsDto = AgentRuntimeUsageTokenCountsDto(),
    @SerialName("cumulative_usage") val cumulativeUsage: AgentRuntimeUsageTokenCountsDto = AgentRuntimeUsageTokenCountsDto(),
    @SerialName("request_count") val requestCount: Int = 0,
    @SerialName("tool_count") val toolCount: Int = 0,
    @SerialName("tool_error_count") val toolErrorCount: Int = 0,
    @SerialName("tool_total_ms") val toolTotalMs: Long = 0L,
    @SerialName("kv_hit_ratio") val kvHitRatio: Double? = null,
    @SerialName("cumulative_kv_hit_ratio")
    val cumulativeKvHitRatio: Double? = null,
    @SerialName("kv_degraded_reason") val kvDegradedReason: String? = null,
    val final: Boolean? = null,
    val steps: List<AgentRuntimeTurnMetricsStepDto> = emptyList(),
)

/** Mirrors api.RoomRunStatus (an active, completed, or aborted Agent Run in a Room). */
@Serializable
data class RoomRunStatusDto(
    @SerialName("run_id") val runId: String = "",
    @SerialName("room_id") val roomId: String = "",
    val agent: RoomRunStatusAgentRefDto = RoomRunStatusAgentRefDto(),
    val status: String = "",
    @SerialName("event_ordinal") val eventOrdinal: Long = 0L,
    val replied: Boolean = false,
    @SerialName("stop_reason") val stopReason: String? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
    @SerialName("finished_at") val finishedAt: String? = null,
    val failure: AgentRuntimeExecutionFailureDto? = null,
    val usage: RoomRunUsageSummaryDto? = null,
    @SerialName("recovery_origin") val recoveryOrigin: String? = null,
    @SerialName("resumed_from_run_id") val resumedFromRunId: String? = null,
    @SerialName("resume_available") val resumeAvailable: Boolean? = null,
    @SerialName("recovery_suppression_reason") val recoverySuppressionReason: String? = null,
    @SerialName("recovery_interrupted_cause") val recoveryInterruptedCause: String? = null,
    @SerialName("recovery_attempt_number") val recoveryAttemptNumber: Int? = null,
    @SerialName("recovery_max_attempts") val recoveryMaxAttempts: Int? = null,
) {
    val isActive: Boolean get() = status == RunStatus.ACTIVE
    val isAutoResumed: Boolean get() = recoveryOrigin == RunRecoveryOrigin.AUTO_RESTART
    val isManualResumed: Boolean get() = recoveryOrigin == RunRecoveryOrigin.MANUAL_RESUME
    val canManualResume: Boolean get() = resumeAvailable == true && !isActive
    val isCapExhausted: Boolean
        get() = recoverySuppressionReason == RunRecoverySuppression.ATTEMPT_CAP_REACHED ||
            recoverySuppressionReason == RunRecoverySuppression.FAST_CRASH
}

object RunStatus {
    const val ACTIVE: String = "active"
    const val COMPLETED: String = "completed"
    const val ABORTED: String = "aborted"
}

object RunRecoveryOrigin {
    const val AUTO_RESTART: String = "auto_restart"
    const val MANUAL_RESUME: String = "manual_resume"
}

object RunRecoverySuppression {
    const val MANUAL_QUIT: String = "manual_quit"
    const val STALE: String = "stale"
    const val DISABLED: String = "disabled"
    const val ATTEMPT_CAP_REACHED: String = "attempt_cap_reached"
    const val FAST_CRASH: String = "fast_crash"
}

/** Mirrors api.TenantRunningTask (a background Task running or waiting for approval). */
@Serializable
data class TenantRunningTaskDto(
    @SerialName("task_id") val taskId: String = "",
    val title: String = "",
    @SerialName("origin_room_id") val originRoomId: String = "",
    @SerialName("assignee_agent_id") val assigneeAgentId: String = "",
    @SerialName("assignee_name") val assigneeName: String = "",
    @SerialName("assignee_room_id") val assigneeRoomId: String = "",
    @SerialName("started_at") val startedAt: String = "",
    @SerialName("latest_summary") val latestSummary: String = "",
    @SerialName("work_item_id") val workItemId: String = "",
    val status: String = "",
) {
    val isWaitingForApproval: Boolean get() = status.trim() == "waiting_for_approval"
}

/** Mirrors api.AgentRuntimePlanStep. */
@Serializable
data class AgentRuntimePlanStepDto(
    val content: String = "",
    val status: String = "pending",
)

/** Mirrors api.AgentRuntimeActivityContentBlock. */
@Serializable
data class AgentRuntimeActivityContentBlockDto(
    val kind: String = "",
    val text: String = "",
    val content: String = "",
    val code: String = "",
    @SerialName("language") val lang: String = "",
) {
    val displayText: String get() = text.ifEmpty { code }.ifEmpty { content }
}

/** Mirrors api.AgentRuntimeExecutionFailure. */
@Serializable
data class AgentRuntimeExecutionFailureDto(
    val code: String = "",
    @SerialName("runtime_type") val runtimeType: String? = null,
    @SerialName("runtime_version") val runtimeVersion: String? = null,
)

/**
 * Mirrors api.ParsedPresentationEvent. The Go struct carries no JSON tags, so
 * encoding/json emits the exported Go field names verbatim.
 */
@Serializable
data class ParsedPresentationEventDto(
    @SerialName("Ordinal") val ordinal: Long = 0L,
    @SerialName("Type") val type: String = "",
    @SerialName("Status") val status: String = "",
    @SerialName("Stage") val stage: String = "",
    @SerialName("Outcome") val outcome: String = "",
    @SerialName("Title") val title: String = "",
    @SerialName("Kind") val kind: String = "",
    @SerialName("ActivityID") val activityId: String = "",
    @SerialName("Detail") val detail: String = "",
    @SerialName("Explanation") val explanation: String = "",
    @SerialName("Steps") val steps: List<AgentRuntimePlanStepDto> = emptyList(),
    @SerialName("ContentBlocks") val contentBlocks: List<AgentRuntimeActivityContentBlockDto> = emptyList(),
    @SerialName("OutputID") val outputId: String = "",
    @SerialName("OutputKind") val outputKind: String = "",
    @SerialName("OutputText") val outputText: String = "",
    @SerialName("Continues") val continues: Boolean = false,
    @SerialName("UnconfirmedInputIDs") val unconfirmedInputIds: List<String> = emptyList(),
    @SerialName("Failure") val failure: AgentRuntimeExecutionFailureDto? = null,
    @SerialName("Usage") val usage: AgentRuntimeUsageUpdatedDto? = null,
)

/** Snapshot scope "run:<id>". */
@Serializable
data class RunScopeDto(
    @SerialName("run_id") val runId: String = "",
    val events: List<ParsedPresentationEventDto> = emptyList(),
)

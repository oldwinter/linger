package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Mirrors api.RoomRunStatusAgentRef. */
@Serializable
data class RoomRunStatusAgentRefDto(
    val id: String = "",
    @SerialName("display_name") val displayName: String = "",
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
) {
    val isActive: Boolean get() = status == RunStatus.ACTIVE
}

object RunStatus {
    const val ACTIVE: String = "active"
    const val COMPLETED: String = "completed"
    const val ABORTED: String = "aborted"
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
)

/** Snapshot scope "run:<id>". */
@Serializable
data class RunScopeDto(
    @SerialName("run_id") val runId: String = "",
    val events: List<ParsedPresentationEventDto> = emptyList(),
)

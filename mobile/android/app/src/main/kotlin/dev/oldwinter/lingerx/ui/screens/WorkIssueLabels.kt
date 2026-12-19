package dev.oldwinter.lingerx.ui.screens

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.WorkIssueFilter
import dev.oldwinter.lingerx.ui.theme.TownTheme

@Composable
internal fun issueFilterLabel(filter: WorkIssueFilter): String = when (filter) {
    WorkIssueFilter.ACTIVE -> stringResource(R.string.work_filter_active)
    WorkIssueFilter.MINE -> stringResource(R.string.work_filter_mine)
    WorkIssueFilter.OPEN -> stringResource(R.string.work_filter_open)
    WorkIssueFilter.IN_PROGRESS -> stringResource(R.string.work_filter_in_progress)
    WorkIssueFilter.WAITING -> stringResource(R.string.work_filter_waiting)
    WorkIssueFilter.RESOLVED -> stringResource(R.string.work_filter_resolved)
    WorkIssueFilter.ARCHIVED -> stringResource(R.string.work_filter_archived)
}

@Composable
internal fun workKindLabel(kind: String): String =
    if (kind.equals("task", ignoreCase = true)) {
        stringResource(R.string.work_kind_task)
    } else {
        stringResource(R.string.work_kind_issue)
    }

@Composable
internal fun workPriorityLabel(priority: String): String = when (priority.lowercase()) {
    "low" -> stringResource(R.string.work_priority_low)
    "high" -> stringResource(R.string.work_priority_high)
    "urgent" -> stringResource(R.string.work_priority_urgent)
    else -> stringResource(R.string.work_priority_medium)
}

@Composable
internal fun workPriorityDotColor(priority: String, onPrimary: Boolean = false): Color {
    val colors = TownTheme.colors
    if (onPrimary) {
        return when (priority.lowercase()) {
            "urgent" -> colors.onPrimaryDangerDot
            "high" -> colors.onPrimaryWarnDot
            "medium" -> colors.onPrimaryInfoDot
            else -> colors.onPrimary.copy(alpha = 0.65f)
        }
    }
    return when (priority.lowercase()) {
        "urgent" -> colors.dangerDot
        "high" -> colors.warn
        "medium" -> colors.infoDot
        else -> colors.inkSubtle
    }
}

@Composable
internal fun workStateLabel(state: String, archived: Boolean): String {
    if (archived) return stringResource(R.string.work_state_archived)
    return when (state.lowercase()) {
        "in_progress" -> stringResource(R.string.work_state_in_progress)
        "waiting" -> stringResource(R.string.work_state_waiting)
        "resolved" -> stringResource(R.string.work_state_resolved)
        else -> stringResource(R.string.work_state_open)
    }
}

@Composable
internal fun workStateDotColor(state: String, archived: Boolean): Color {
    val colors = TownTheme.colors
    if (archived) return colors.inkSubtle
    return when (state.lowercase()) {
        "in_progress" -> colors.infoDot
        "waiting" -> colors.warn
        "resolved" -> colors.successDot
        else -> colors.inkMuted
    }
}

@Composable
internal fun workExecStatusLabel(raw: String): String = when (raw.trim().lowercase()) {
    "running", "working", "executing" -> stringResource(R.string.work_exec_status_running)
    "waiting_for_approval" -> stringResource(R.string.work_exec_status_waiting_approval)
    "waiting", "blocked" -> stringResource(R.string.work_exec_status_waiting)
    "pending", "queued" -> stringResource(R.string.work_exec_status_pending)
    "idle" -> stringResource(R.string.work_exec_status_idle)
    "paused" -> stringResource(R.string.work_exec_status_paused)
    "completed", "succeeded", "done", "reported" -> stringResource(R.string.work_exec_status_completed)
    "failed", "error" -> stringResource(R.string.work_exec_status_failed)
    "canceled", "cancelled", "aborted", "stopped" -> stringResource(R.string.work_exec_status_canceled)
    else -> raw.replace('_', ' ')
}

@Composable
internal fun workControlLabel(raw: String): String = when (raw.trim().lowercase()) {
    "run" -> stringResource(R.string.work_control_run)
    "pause" -> stringResource(R.string.work_control_pause)
    "stop" -> stringResource(R.string.work_control_stop)
    "cancel" -> stringResource(R.string.work_control_cancel)
    "resume" -> stringResource(R.string.work_control_resume)
    "none" -> stringResource(R.string.work_control_none)
    else -> raw.replace('_', ' ')
}

@Composable
internal fun workActivityKindLabel(kind: String): String = when (kind.trim().lowercase()) {
    "created" -> stringResource(R.string.work_activity_created)
    "metadata_updated" -> stringResource(R.string.work_activity_metadata_updated)
    "state_transitioned", "state_transition" -> stringResource(R.string.work_activity_state_transitioned)
    "archived" -> stringResource(R.string.work_activity_archived)
    "unarchived" -> stringResource(R.string.work_activity_unarchived)
    "assignment_added" -> stringResource(R.string.work_activity_assignment_added)
    "assignment_removed" -> stringResource(R.string.work_activity_assignment_removed)
    "access_grant_added" -> stringResource(R.string.work_activity_access_grant_added)
    "access_grant_removed" -> stringResource(R.string.work_activity_access_grant_removed)
    "comment_edited" -> stringResource(R.string.work_activity_comment_edited)
    "comment_deleted" -> stringResource(R.string.work_activity_comment_deleted)
    "work_room_created" -> stringResource(R.string.work_activity_work_room_created)
    "execution_control_requested" -> stringResource(R.string.work_activity_execution_control_requested)
    "task_recovery_decision" -> stringResource(R.string.work_activity_task_recovery_decision)
    "mandate_recorded" -> stringResource(R.string.work_activity_mandate_recorded)
    else -> kind.replace('_', ' ')
}

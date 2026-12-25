package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.*
import dev.oldwinter.lingerx.ui.components.RoomStopControlState
import dev.oldwinter.lingerx.ui.theme.TownTheme
import java.time.Duration

@Composable
internal fun BotRunSummary(runs: List<RoomRunStatusDto>, open: (String) -> Unit) {
    val last = runs.latestFinishedRun() ?: return
    val elapsed = runCatching {
        val created = parseDecisionInstant(last.createdAt) ?: return@runCatching null
        val finished = parseDecisionInstant(last.finishedAt) ?: return@runCatching null
        Duration.between(created, finished).seconds.takeIf { it >= 0 }
    }.getOrNull()
    val summary = listOfNotNull(
        last.agent.displayName.takeIf(String::isNotBlank),
        if (last.failure != null) stringResource(R.string.bot_failed) else null,
        last.usage?.model?.takeIf(String::isNotBlank),
        elapsed?.let { stringResource(R.string.bot_elapsed, it) },
    )
    if (summary.size > 1) {
        Box(Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable { open(last.runId) }
            .padding(horizontal = 16.dp, vertical = 12.dp)) {
            BotText(summary.joinToString(" · "), size = 13, color = TownTheme.colors.inkMuted)
        }
    }
}

@Composable
internal fun rememberRunStopControl(
    detail: RoomDetailScopeDto,
    state: LingerUiState,
    vm: LingerAppViewModel,
): RoomStopControlState? {
    val run = selectActiveStopTargetRun(detail.runStatuses, detail.roomId) ?: return null
    val canView = state.canViewRoomStopControl(detail.roomId) && !state.core.suspended
    if (!canView) return null

    val stopRetry by vm.runStopRetryState.collectAsState()
    val matchedRetry = stopRetry.takeIf { it.matchesRun(detail.roomId, run.runId) }
    val phase = matchedRetry?.phase ?: RunStopPhase.IDLE
    val enabled = !state.busy && state.pendingPairConfirmation == null

    var confirm by remember(state.identityKey(), detail.roomId, run.runId) { mutableStateOf<LingerUiState?>(null) }
    val origin = confirm
    if (origin != null && enabled && (state.canStopRun(origin, detail.roomId, run.runId) || !state.core.online)) {
        RunStopConfirmSheet(
            body = stringResource(R.string.runwatch_stop_body_named, run.agent.displayName, detail.room?.title().orEmpty()),
            onDismiss = { confirm = null },
            onConfirm = {
                if (confirm === origin && phase != RunStopPhase.STOPPING) {
                    confirm = null
                    vm.stopRoomRun(origin, detail.roomId, run.runId)
                }
            },
        )
    }

    val capturedRequestId = matchedRetry?.requestId
    return RoomStopControlState(
        runId = run.runId,
        phase = phase,
        failureReason = matchedRetry?.failureReason,
        enabled = enabled,
        onRequestStop = {
            if (enabled && phase == RunStopPhase.IDLE) {
                confirm = state
            }
        },
        onRetryStop = {
            if (enabled && phase == RunStopPhase.RETRY_REQUIRED && !capturedRequestId.isNullOrBlank()) {
                vm.stopRoomRun(state, detail.roomId, run.runId, expectedRequestId = capturedRequestId)
            }
        },
    )
}

@Composable
internal fun rememberRunStop(
    detail: RoomDetailScopeDto, state: LingerUiState, vm: LingerAppViewModel,
): (() -> Unit)? {
    val control = rememberRunStopControl(detail, state, vm) ?: return null
    return when (control.phase) {
        RunStopPhase.STOPPING, RunStopPhase.STOPPED -> null
        RunStopPhase.RETRY_REQUIRED -> control.onRetryStop
        RunStopPhase.IDLE -> control.onRequestStop
    }
}

package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.*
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
internal fun rememberRunStop(
    detail: RoomDetailScopeDto, state: LingerUiState, vm: LingerAppViewModel,
): (() -> Unit)? {
    val run = detail.runStatuses.singleOrNull { it.isActive && it.roomId == detail.roomId && it.runId.isNotBlank() }
        ?: return null
    if (!state.canStopRun(state, detail.roomId, run.runId)) return null
    var confirm by remember(state.identityKey(), detail.roomId, run.runId) { mutableStateOf<LingerUiState?>(null) }
    var busy by remember(state.identityKey(), detail.roomId, run.runId) { mutableStateOf(false) }
    val origin = confirm
    if (origin != null && state.canStopRun(origin, detail.roomId, run.runId)) RunStopConfirmSheet(
        body = stringResource(R.string.runwatch_stop_body_named, run.agent.displayName, detail.room?.title().orEmpty()),
        onDismiss = { confirm = null }, onConfirm = {
            if (!busy && confirm === origin) {
                confirm = null
                busy = true
                vm.stopRoomRun(origin, detail.roomId, run.runId) { busy = false }
            }
        },
    )
    return if (busy) null else ({ confirm = state })
}

package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.*
import dev.oldwinter.lingerx.ui.components.LocalModes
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
    detail: RoomDetailScopeDto, native: Boolean, toast: (String) -> Unit,
): (() -> Unit)? {
    val core = LocalModes.current?.core ?: return null
    val run = detail.runStatuses.singleOrNull { it.isActive && it.roomId == detail.roomId && it.runId.isNotBlank() }
        ?: return null
    if (!native || !core.online || !core.isConnected || core.biometricLocked) return null
    val scope = rememberCoroutineScope()
    val controller = remember(scope) { LiveOpsController(scope, runCoreGateway(native)) }
    var confirm by remember(run.runId) { mutableStateOf(false) }
    var busy by remember(run.runId) { mutableStateOf(false) }
    val success = stringResource(R.string.runwatch_stop_requested_toast)
    val failed = stringResource(R.string.bot_failed)
    if (confirm) RunStopConfirmSheet(
        body = stringResource(R.string.runwatch_stop_body_named, run.agent.displayName, detail.room?.title().orEmpty()),
        onDismiss = { confirm = false }, onConfirm = {
            confirm = false
            if (!busy) {
                busy = true
                controller.cancelRun(detail.roomId, run.runId) {
                    busy = false
                    toast(if (it.ok) success else failed)
                }
            }
        },
    )
    return if (busy) null else ({ confirm = true })
}

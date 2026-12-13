package dev.oldwinter.lingerx.ui.screens

import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.CoreBridge
import dev.oldwinter.lingerx.core.CoreBridgeJson
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.ReplayRecorder
import dev.oldwinter.lingerx.core.ReplayRun
import dev.oldwinter.lingerx.core.RoomDetailScopeDto
import dev.oldwinter.lingerx.core.canRecordReplay
import dev.oldwinter.lingerx.core.replayDigest
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.theme.TownTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement

@Composable
internal fun rememberReplay(
    core: CoreScopeDto?,
    detail: RoomDetailScopeDto,
    enabled: Boolean = true,
): ReplayRecorder? {
    if (!enabled || core == null || !canRecordReplay(core, detail.room) || detail.roomId != detail.room?.id) return null
    val recorder = remember(core.activeHost?.id, core.tenantId, core.currentActorId(), detail.roomId) {
        ReplayRecorder(SystemClock::elapsedRealtime)
    }
    DisposableEffect(recorder) { onDispose { recorder.clear() } }
    return recorder
}

@Composable
internal fun ReplayEntry(recorder: ReplayRecorder, detail: RoomDetailScopeDto, actor: String) = key(recorder) {
    val context = LocalContext.current
    var open by remember { mutableStateOf(false) }
    var unavailable by remember { mutableStateOf(false) }
    if (recorder.active) {
        DisposableEffect(recorder) {
            val manager = context.getSystemService(ConnectivityManager::class.java)
            var listening = true
            // activeNetwork can still refer to the lost network during a callback.
            // Track the default network identity so a late loss after handover
            // cannot make a healthy connection look offline.
            var currentNetwork: Network? = null
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (!listening) return
                    currentNetwork = network
                    recorder.network(true)
                }
                override fun onLost(network: Network) {
                    if (!listening || currentNetwork != network) return
                    currentNetwork = null
                    recorder.network(false)
                }
            }
            runCatching {
                requireNotNull(manager).registerDefaultNetworkCallback(callback, Handler(Looper.getMainLooper()))
                currentNetwork = manager.activeNetwork
                recorder.network(currentNetwork != null)
            }.onFailure {
                recorder.clear()
                unavailable = true
                open = true
            }
            onDispose {
                listening = false
                runCatching { manager?.unregisterNetworkCallback(callback) }
            }
        }
        LaunchedEffect(recorder) {
            while (recorder.current()) delay(1_000)
        }
        LaunchedEffect(detail.messages, recorder.offline) {
            detail.messages.filter {
                it.roomId == detail.roomId && it.tenantId == detail.room?.tenantId &&
                    it.author.id == actor && it.messageKind == "conversation"
            }.sortedBy { it.roomSeq }.forEach { msg ->
                msg.roomSeq?.let { recorder.visible(it, msg.id) }
            }
        }
    }
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        TownCompactButton(stringResource(R.string.replay_title), onClick = { open = true })
        if (recorder.active) {
            Text(
                stringResource(if (recorder.offline) R.string.replay_offline else R.string.replay_online, recorder.count),
                style = TownTheme.typography.meta, color = TownTheme.colors.inkMuted,
            )
            TownCompactButton(stringResource(R.string.replay_clear), onClick = { recorder.clear() })
        }
    }
    if (open) {
        TownModalSheet(title = stringResource(R.string.replay_title), scrollable = true, onDismissRequest = { open = false }) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(stringResource(R.string.replay_consent), style = TownTheme.typography.body)
                if (unavailable) Text(stringResource(R.string.replay_unavailable), color = TownTheme.colors.danger)
                if (!recorder.active) {
                    Text(stringResource(R.string.replay_empty), style = TownTheme.typography.meta)
                    TownCompactButton(stringResource(R.string.replay_start), onClick = {
                        unavailable = false
                        recorder.start()
                        open = false
                    }, primary = true, fillWidth = true)
                } else {
                    ReplayClips(recorder, detail, actor)
                    TownCompactButton(stringResource(R.string.replay_stop), onClick = { recorder.clear() }, fillWidth = true)
                }
            }
        }
    }
}

@Composable
private fun ReplayClips(recorder: ReplayRecorder, detail: RoomDetailScopeDto, actor: String) {
    val clips = recorder.clips()
    var failed by remember { mutableStateOf(false) }
    val own = detail.messages.filter {
        it.author.id == actor && it.roomId == detail.roomId && it.tenantId == detail.room?.tenantId &&
            it.messageKind == "conversation" && it.id.isNotBlank()
    }
    if (clips.isEmpty()) Text(stringResource(R.string.replay_insufficient))
    for (clip in clips.asReversed()) {
        val anchor = if (clip.aliases.isEmpty()) own.lastOrNull() else own.firstOrNull { recorder.alias(it.id) in clip.aliases }
        val binding = anchor?.let { replayDigest(recorder.alias(it.id), it.tenantId, it.roomId, actor) }.orEmpty()
        val events = clip.input.events
        val control = events.first().kind == "accepted"
        val label = if (control) R.string.replay_control else R.string.replay_window
        Text(stringResource(label, clip.start, events[1].ms, events[2].ms, clip.aliases.size),
            style = TownTheme.typography.meta)
        if (!control) Text(stringResource(when (events[1].kind) {
            "not_sent" -> R.string.replay_not_sent
            "rejected" -> R.string.replay_rejected
            "queue_requested" -> R.string.replay_queued
            "accepted" -> R.string.replay_accepted
            else -> R.string.replay_unknown
        }))
        TownCompactButton(stringResource(R.string.replay_expect), onClick = {
            failed = runCatching {
                recorder.project(clip, binding) { input ->
                    val result = CoreBridge.dispatch("replay.project", CoreBridgeJson.encodeToJsonElement(input))
                    check(result.ok)
                    CoreBridgeJson.decodeFromJsonElement<ReplayRun>(requireNotNull(result.data))
                }
            }.isFailure
        }, primary = true, fillWidth = true)
    }
    if (failed) Text(stringResource(R.string.replay_failed), color = TownTheme.colors.danger)
    recorder.evidence?.let { proof ->
        val baseline = proof.baseline
        Text(stringResource(when (baseline.counts.last()) {
            0 -> R.string.replay_missing
            1 -> R.string.replay_single
            else -> R.string.replay_multiple
        }))
        Text(stringResource(R.string.replay_result, baseline.version, baseline.counts.joinToString(" · ")),
            style = TownTheme.typography.meta)
        if (proof.anchor.isEmpty()) Text(stringResource(R.string.replay_unbound))
        key(proof) { ReplayExport(recorder) }
    }
}

@Composable
private fun ReplayExport(recorder: ReplayRecorder) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var confirm by remember { mutableStateOf(false) }
    var status by remember { mutableStateOf<Int?>(null) }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri ->
        if (uri != null && recorder.current()) {
            val proof = recorder.evidence ?: return@rememberLauncherForActivityResult
            scope.launch {
                val ok = withContext(Dispatchers.IO) {
                    runCatching {
                        requireNotNull(context.contentResolver.openOutputStream(uri)).use {
                            it.write(proof.finding().toByteArray())
                        }
                    }.isSuccess
                }
                status = if (ok) R.string.replay_saved else R.string.replay_failed
            }
        }
    }
    TownCompactButton(stringResource(R.string.replay_export), onClick = { confirm = true }, fillWidth = true)
    status?.let { Text(stringResource(it)) }
    if (confirm) TownConfirmSheet(
        title = stringResource(R.string.replay_export),
        body = stringResource(R.string.replay_confirm),
        confirmLabel = stringResource(R.string.replay_save),
        onDismiss = { confirm = false },
        onConfirm = {
            confirm = false
            if (recorder.current()) runCatching { save.launch("instant-replay.json") }
                .onFailure { status = R.string.replay_failed }
        },
    )
}

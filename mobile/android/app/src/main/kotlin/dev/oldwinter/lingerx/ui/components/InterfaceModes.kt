package dev.oldwinter.lingerx.ui.components

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActionReceipt
import dev.oldwinter.lingerx.core.AdvancedAction
import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.ContextAvailability
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.ExperimentalFeaturesSession
import dev.oldwinter.lingerx.core.InterfaceMode
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.LingerUiState
import dev.oldwinter.lingerx.core.ModeSession
import dev.oldwinter.lingerx.core.RoomAgentContextTelemetryDto
import dev.oldwinter.lingerx.core.RoomsScopeDto
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.core.canInvite
import dev.oldwinter.lingerx.core.pendingCount
import dev.oldwinter.lingerx.ui.theme.TownTheme
import kotlinx.coroutines.delay

internal class ModeControls(
    val session: ModeSession,
    val core: CoreScopeDto,
    val pending: Int,
    val canInvite: Boolean,
    val open: () -> Unit,
    val tool: (RootTab) -> Unit,
    val begin: (AdvancedAction) -> ActionReceipt?,
)

internal val LocalModes = compositionLocalOf<ModeControls?> { null }
internal val LocalExperimentalFeatures = compositionLocalOf<ExperimentalFeaturesSession?> { null }

@Composable
internal fun ModeHost(state: LingerUiState, viewModel: LingerAppViewModel, content: @Composable () -> Unit) {
    val core = state.core
    val session = remember(core.identity, core.activeHost?.id, core.activeHost?.accountId, core.activeHost?.tenantId, core.tenantId, core.demoMode) {
        viewModel.modes.bind(core)
    }
    val labsSession = remember(core.identity, core.activeHost?.id, core.activeHost?.accountId, core.activeHost?.tenantId, core.tenantId, core.demoMode) {
        viewModel.experimentalFeatures.bind(core)
    }
    key(session.target) {
        var picking by remember { mutableStateOf(false) }
        val quickTalk by viewModel.companion.quickTalk.collectAsState()
        val controls = ModeControls(
            session, core, state.pendingCount(), !quickTalk.open && !picking && state.canInvite(),
            { picking = true }, viewModel::openTool, viewModel::beginAction,
        )
        CompositionLocalProvider(
            LocalModes provides controls,
            LocalExperimentalFeatures provides labsSession,
        ) {
            val previewBar = session.preview && state.route !is AppRoute.Connect && state.route !is AppRoute.Voice
            Column {
                if (previewBar) {
                    FlowRow(
                        modifier = Modifier.fillMaxWidth().background(TownTheme.colors.muted)
                            .statusBarsPadding().padding(horizontal = 12.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        TownCompactButton(stringResource(R.string.mode_return), session::returnToSimple)
                        TownCompactButton(stringResource(R.string.mode_default), {
                            session.choose(InterfaceMode.EXPERT)
                        }, primary = true)
                    }
                }
                Box(if (previewBar) Modifier.consumeWindowInsets(WindowInsets.statusBars) else Modifier) {
                    content()
                }
            }
            BackHandler(enabled = previewBar && !picking) { session.returnToSimple() }
            if (picking && !core.biometricLocked) {
                TownModalSheet(
                    onDismissRequest = { picking = false },
                    title = stringResource(R.string.mode_title),
                    subtitle = stringResource(R.string.mode_local),
                    scrollable = true,
                ) {
                    InterfaceMode.entries.forEach { mode ->
                        val simple = mode == InterfaceMode.SIMPLE
                        TownSheetActionRow(
                            iconRes = if (simple) R.drawable.ic_town_rooms else R.drawable.ic_town_work,
                            label = stringResource(if (simple) R.string.mode_simple else R.string.mode_expert),
                            subtitle = stringResource(if (simple) R.string.mode_simple_hint else R.string.mode_expert_hint),
                            subtitleMaxLines = Int.MAX_VALUE,
                            trailingText = if (session.history.mode == mode) stringResource(R.string.mode_current) else null,
                            showChevron = false,
                            onClick = { session.choose(mode); picking = false },
                        )
                    }
                    if (session.simple) {
                        TownCompactButton(
                            stringResource(R.string.mode_preview),
                            { session.previewExpert(); picking = false },
                            fillWidth = true,
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun ModeMenuRow(onClose: () -> Unit = {}) {
    val controls = LocalModes.current ?: return
    TownSheetActionRow(
        iconRes = R.drawable.ic_town_settings,
        label = stringResource(R.string.mode_title),
        trailingText = stringResource(when {
            controls.session.preview -> R.string.mode_previewing
            controls.session.simple -> R.string.mode_simple
            else -> R.string.mode_expert
        }),
        onClick = { onClose(); controls.open() },
    )
}

@Composable
internal fun ExploreEntry() {
    val controls = LocalModes.current ?: return
    val session = controls.session
    var show by remember(session) { mutableStateOf(false) }
    LaunchedEffect(session.history.canExplore) {
        if (session.history.canExplore) show = true
    }
    if (show && session.simple && session.history.eligible && !controls.core.biometricLocked) {
        TownSheetActionRow(
            iconRes = R.drawable.ic_town_live,
            label = stringResource(R.string.mode_explore),
            onClick = session::previewExpert,
        )
        LaunchedEffect(session) { session.explored() }
    }
}

@Composable
internal fun ModeInvitation(idle: Boolean) {
    val controls = LocalModes.current ?: return
    val session = controls.session
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    if (!idle || !controls.canInvite || !session.simple || lifecycle != Lifecycle.State.RESUMED) return
    var displayed by remember(session) { mutableStateOf<AdvancedAction?>(null) }
    val reason = displayed ?: session.invitation() ?: return
    LaunchedEffect(session, reason) {
        delay(1200)
        if (session.invitation() == reason) displayed = reason
    }
    if (displayed == null) return
    LaunchedEffect(session) { session.shown() }
    Column(Modifier.fillMaxWidth().background(TownTheme.colors.muted).padding(horizontal = 16.dp, vertical = 8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                stringResource(when (reason) {
                    AdvancedAction.ROUTINE -> R.string.mode_why_routine
                    AdvancedAction.TERMINAL -> R.string.mode_why_terminal
                    AdvancedAction.JURY -> R.string.mode_why_jury
                }),
                modifier = Modifier.weight(1f),
                style = TownTheme.typography.rowTitle,
                color = TownTheme.colors.ink,
            )
            TownCompactIconButton(R.drawable.ic_town_close, stringResource(R.string.common_close), {
                displayed = null
            })
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TownCompactButton(stringResource(R.string.mode_stay), {
                session.choose(InterfaceMode.SIMPLE)
                displayed = null
            })
            TownCompactButton(stringResource(R.string.mode_preview), {
                session.previewExpert()
                displayed = null
            }, primary = true)
        }
    }
}

@Composable
internal fun ChatStatus(items: List<RoomAgentContextTelemetryDto>, onContext: () -> Unit) {
    val controls = LocalModes.current ?: return
    val core = controls.core
    val target = core.activeHost?.name?.takeIf { it.isNotBlank() } ?: stringResource(R.string.mode_target_unknown)
    val connection = stringResource(when {
        core.demoMode -> R.string.connect_demo_badge
        !core.online -> R.string.status_offline
        core.phase == "connecting" || core.phase == "reconnecting" -> R.string.status_reconnecting
        !core.isConnected -> R.string.status_disconnected
        core.activeRouteTier == "relay" -> R.string.settings_route_relay
        core.activeRouteTier == "tailscale" -> R.string.settings_route_tailscale
        core.activeRouteTier == "lan" && core.activeHost?.mode != "direct" -> R.string.settings_route_lan
        else -> R.string.mode_route_unknown
    })
    val inference = stringResource(when {
        !core.isConnected || core.demoMode || items.isEmpty() ||
            items.any { it.availability != ContextAvailability.EXACT } -> R.string.mode_inference_unknown
        items.all { it.isLocal } -> R.string.mode_inference_local
        items.none { it.isLocal } -> R.string.mode_inference_cloud
        else -> R.string.mode_inference_mixed
    })
    FlowRow(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        StatusAction("$target · $connection") { controls.tool(RootTab.MORE) }
        StatusAction(inference, onContext)
        if (controls.pending > 0) {
            StatusAction(stringResource(R.string.mode_pending, controls.pending)) { controls.tool(RootTab.LIVE) }
        }
    }
}

@Composable
internal fun SimpleActivityRow(pending: Int, rooms: RoomsScopeDto, onOpen: () -> Unit) {
    val busy = rooms.workingRoomIds.values.any { it } || rooms.runningTasksByRoom.values.any { it.isNotEmpty() }
    if (pending > 0 || busy) {
        Row(Modifier.padding(horizontal = 12.dp)) {
            StatusAction(
                if (pending > 0) stringResource(R.string.mode_pending, pending) else stringResource(R.string.mode_live),
                onOpen,
            )
        }
    }
}

@Composable
internal fun StatusAction(label: String, onClick: () -> Unit) {
    Row(
        modifier = Modifier.heightIn(min = TownTheme.spacing.touchTarget)
            .clickable(role = Role.Button, onClick = onClick).padding(horizontal = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, style = TownTheme.typography.meta, color = TownTheme.colors.inkSecondary)
    }
}

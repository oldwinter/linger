package dev.oldwinter.lingerx

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.LingerUiState
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.toActions
import dev.oldwinter.lingerx.ui.screens.BriefingScreen
import dev.oldwinter.lingerx.ui.screens.PinnedCardsScreen
import dev.oldwinter.lingerx.ui.screens.VoiceScreen
import dev.oldwinter.lingerx.ui.screens.WorldRadioScreen
import dev.oldwinter.lingerx.ui.theme.TownTheme

@Composable
internal fun RenderBriefingDestination(viewModel: LingerAppViewModel) {
    BriefingScreen(
        controller = viewModel.companion,
        onBack = { viewModel.navigateBack() },
        onOpenRoom = { roomId -> viewModel.openRoom(roomId) },
    )
}

@Composable
internal fun RenderWorldRadioDestination(
    viewModel: LingerAppViewModel,
    isDark: Boolean,
) {
    WorldRadioScreen(
        controller = viewModel.worldRadio,
        isSystemDark = isDark,
        onBack = { viewModel.navigateBack() },
        onShowToast = { msg -> viewModel.showToast(msg) },
    )
}

@Composable
internal fun RenderPinnedCardsDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
) {
    PinnedCardsScreen(
        controller = viewModel.companion,
        availableRooms = state.roomsScope.rooms,
        onBack = { viewModel.navigateBack() },
        onOpenRoom = { roomId -> viewModel.openRoom(roomId) },
    )
}

@Composable
internal fun RenderVoiceDestination(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    roomId: String,
    roomName: String,
    agentId: String,
) {
    val room = state.roomsScope.rooms.firstOrNull { it.id == roomId }
    val libraryAgent = state.libraryScope.agents.firstOrNull { it.actor.id == agentId }
    val agentDisplay = room?.directPeer?.takeIf { it.id == agentId || agentId.isBlank() }?.displayName
        ?: room?.memberPreview?.firstOrNull { it.id == agentId }?.displayName
        ?: libraryAgent?.actor?.displayName
        ?: room?.directPeer?.displayName
        ?: stringResource(R.string.common_default_agent)
    val voicePackState by viewModel.voicePack.state.collectAsState()
    val flipMutedHint by viewModel.flipMutedHintActive.collectAsState()
    VoiceScreen(
        roomName = roomName,
        agentId = agentId,
        agentName = agentDisplay,
        agentAvatar = state.roomsScope.actorAvatars[agentId]
            ?: state.libraryScope.actorAvatars[agentId],
        attempt = (state.route as? AppRoute.Voice)?.attempt ?: 0L,
        previewMode = state.core.demoMode,
        preparedSession = state.activeVoiceSession,
        mediaController = viewModel.voiceController,
        onMinimize = { viewModel.minimizeVoice(state) },
        onSwitchToKeyboard = { viewModel.minimizeVoice(state) },
        onEndCall = { viewModel.endVoice(state) },
        onRetry = { viewModel.retryVoice(state) },
        voicePackState = voicePackState,
        voicePackActions = viewModel.voicePack.toActions(
            pendingRoomId = roomId,
            onReady = { viewModel.handleVoicePackResume(roomId) },
        ),
        flipMutedHint = flipMutedHint,
    )
}

@Composable
internal fun SessionExpiredRecoveryBanner(
    applyStatusBarPadding: Boolean,
    onRePair: () -> Unit,
    onReconnect: () -> Unit,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.dangerSoft)
            .then(if (applyStatusBarPadding) Modifier.statusBarsPadding() else Modifier)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownIcon(
                resId = R.drawable.ic_town_alert,
                contentDescription = null,
                size = 16.dp,
                tint = colors.danger,
            )
            Text(
                text = stringResource(R.string.session_expired_banner),
                style = TownTheme.typography.meta,
                color = colors.danger,
                modifier = Modifier.weight(1f),
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownCompactButton(
                label = stringResource(R.string.session_expired_repair_action),
                primary = true,
                fillWidth = true,
                onClick = onRePair,
                modifier = Modifier.weight(1f),
            )
            TownCompactButton(
                label = stringResource(R.string.session_expired_reconnect_action),
                fillWidth = true,
                onClick = onReconnect,
                modifier = Modifier.weight(1f),
            )
        }
    }
    TownHairline(color = colors.danger.copy(alpha = 0.25f))
}

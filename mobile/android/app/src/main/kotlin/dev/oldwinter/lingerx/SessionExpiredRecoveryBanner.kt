package dev.oldwinter.lingerx

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.BannerToastContent
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.LingerUiState
import dev.oldwinter.lingerx.core.OfflineBannerDetailKind
import dev.oldwinter.lingerx.core.OfflineWorkspaceBannerMode
import dev.oldwinter.lingerx.core.OfflineWorkspaceBannerState
import dev.oldwinter.lingerx.core.resolveBannerToastContent
import dev.oldwinter.lingerx.core.sanitizeHostDisplayLabel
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

@StringRes
internal fun offlineBannerDetailStringRes(kind: OfflineBannerDetailKind): Int? = when (kind) {
    OfflineBannerDetailKind.NONE -> null
    OfflineBannerDetailKind.TIMEOUT -> R.string.offline_workspace_banner_detail_timeout
    OfflineBannerDetailKind.DNS_UNREACHABLE -> R.string.offline_workspace_banner_detail_dns_unreachable
    OfflineBannerDetailKind.TLS_ERROR -> R.string.offline_workspace_banner_detail_tls_error
    OfflineBannerDetailKind.AUTH_REQUIRED -> R.string.offline_workspace_banner_detail_auth_required
    OfflineBannerDetailKind.CONNECTION_REFUSED -> R.string.offline_workspace_banner_detail_connection_refused
    OfflineBannerDetailKind.NETWORK_OFFLINE -> R.string.offline_workspace_banner_detail_network_offline
    OfflineBannerDetailKind.RELAY_DISCONNECTED -> R.string.offline_workspace_banner_detail_relay_disconnected
}

/**
 * Single safe UI resolver for `LingerUiState.bannerError` shared across workspace toasts
 * (`MainActivity.rememberActiveToast`) and Connect error banners (`CompanionStatusHelpers`),
 * guaranteeing untrusted Core/network strings never leak raw text anywhere in the UI.
 */
@Composable
internal fun resolveSafeBannerErrorMessage(state: LingerUiState): String? =
    when (
        val safeContent = resolveBannerToastContent(
            rawBannerError = state.bannerError,
            origin = state.bannerErrorOrigin,
            preClassifiedDetailKind = state.bannerErrorDetailKind,
        )
    ) {
        is BannerToastContent.LocalizedDetail ->
            offlineBannerDetailStringRes(safeContent.kind)?.let { stringResource(it) }
                ?: stringResource(R.string.settings_action_failed)
        BannerToastContent.GenericFallback ->
            stringResource(R.string.settings_action_failed)
        is BannerToastContent.SafeText -> safeContent.text
        null -> null
    }

@Composable
internal fun OfflineWorkspaceBanner(
    state: OfflineWorkspaceBannerState,
    applyStatusBarPadding: Boolean,
    onReconnect: () -> Unit,
    onSwitchHost: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val isReconnecting = state.mode == OfflineWorkspaceBannerMode.RECONNECTING
    val accent = if (isReconnecting) colors.warnText else colors.danger
    val bg = if (isReconnecting) colors.warnSoft else colors.dangerSoft

    val hostLabel = sanitizeHostDisplayLabel(state.hostLabel)
    val titleText = when {
        isReconnecting && !hostLabel.isNullOrEmpty() ->
            stringResource(R.string.offline_workspace_banner_title_reconnecting, hostLabel)
        isReconnecting ->
            stringResource(R.string.offline_workspace_banner_title_reconnecting_generic)
        !hostLabel.isNullOrEmpty() ->
            stringResource(R.string.offline_workspace_banner_title_offline, hostLabel)
        else ->
            stringResource(R.string.offline_workspace_banner_title_offline_generic)
    }
    val bodyText = stringResource(
        if (isReconnecting) {
            R.string.offline_workspace_banner_body_reconnecting
        } else {
            R.string.offline_workspace_banner_body_offline
        },
    )
    val detailText = offlineBannerDetailStringRes(state.detailKind)?.let { stringResource(it) }
    val statusA11y = stringResource(
        if (isReconnecting) {
            R.string.offline_workspace_banner_a11y_reconnecting
        } else {
            R.string.offline_workspace_banner_a11y_offline
        },
    )
    val fontScale = LocalDensity.current.fontScale

    Column(modifier = modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(bg)
                .then(if (applyStatusBarPadding) Modifier.statusBarsPadding() else Modifier)
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .semantics(mergeDescendants = true) {
                        liveRegion = LiveRegionMode.Polite
                        contentDescription = buildString {
                            append(titleText)
                            append(". ")
                            append(statusA11y)
                            detailText?.let {
                                append(" ")
                                append(it)
                            }
                        }
                    },
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (isReconnecting) {
                    CircularProgressIndicator(
                        modifier = Modifier
                            .padding(top = 2.dp)
                            .size(14.dp),
                        strokeWidth = 1.8.dp,
                        color = accent,
                    )
                } else {
                    TownIcon(
                        resId = R.drawable.ic_town_wifi,
                        contentDescription = null,
                        size = 15.dp,
                        tint = accent,
                        modifier = Modifier.padding(top = 1.dp),
                    )
                }
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = titleText,
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = accent,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = bodyText,
                        style = TownTheme.typography.badge,
                        color = colors.inkSecondary,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                    )
                    detailText?.let { detail ->
                        Text(
                            text = detail,
                            style = TownTheme.typography.badge,
                            color = colors.inkMuted,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                val stackActions = maxWidth < 300.dp || fontScale >= 1.25f
                if (stackActions) {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        TownCompactButton(
                            label = stringResource(R.string.more_reconnect_action),
                            primary = true,
                            loading = state.reconnectLoading,
                            enabled = state.reconnectEnabled,
                            fillWidth = true,
                            onClick = onReconnect,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        TownCompactButton(
                            label = stringResource(R.string.offline_workspace_banner_switch_host_action),
                            fillWidth = true,
                            onClick = onSwitchHost,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownCompactButton(
                            label = stringResource(R.string.more_reconnect_action),
                            primary = true,
                            loading = state.reconnectLoading,
                            enabled = state.reconnectEnabled,
                            fillWidth = true,
                            onClick = onReconnect,
                            modifier = Modifier.weight(1f),
                        )
                        TownCompactButton(
                            label = stringResource(R.string.offline_workspace_banner_switch_host_action),
                            fillWidth = true,
                            onClick = onSwitchHost,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
        TownHairline(color = accent.copy(alpha = 0.25f))
    }
}

package dev.oldwinter.lingerx.ui.screens

import dev.oldwinter.lingerx.core.source
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.AppRoute
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.LingerUiState
import dev.oldwinter.lingerx.core.RoomOrganizationEngine
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.core.enablePushAlertsAfterPermission
import dev.oldwinter.lingerx.core.openArchivedHelpers
import dev.oldwinter.lingerx.core.openHelperDetail
import dev.oldwinter.lingerx.core.openHelpers
import dev.oldwinter.lingerx.core.openLocalChat
import dev.oldwinter.lingerx.core.openOnDeviceSettings
import dev.oldwinter.lingerx.ondevice.LocalExecutionSource
import dev.oldwinter.lingerx.ondevice.OnDeviceUiState
import dev.oldwinter.lingerx.ui.components.NotificationOnboardingBannerHost
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownEmptyDetailPane
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownTwoPaneLayout
import dev.oldwinter.lingerx.ui.theme.TownTheme

fun helpersRouteContentKey(route: AppRoute): String = when (route) {
    is AppRoute.HelperDetail -> "helper:${route.helperId}"
    is AppRoute.ArchivedHelpers -> "helpers_archived"
    else -> "helpers"
}

@Composable
fun RenderRoomsWithHelpers(
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    selectedRoomId: String?,
) {
    val helpersUi by viewModel.helpers.state.collectAsState()
    val onDeviceUi by viewModel.onDevice.state.collectAsState()
    val activeHelpersCount = remember(helpersUi.scope.helpers) { helpersUi.scope.helpers.count { !it.isArchived } }
    val archivedHelpersCount = remember(helpersUi.scope.helpers) { helpersUi.scope.helpers.count { it.isArchived } }
    RoomsScreen(
        hostName = state.core.activeHost?.name.orEmpty(),
        online = state.core.online,
        connectionPhase = state.core.phase,
        isDemo = state.core.demoMode,
        isRefreshing = state.isRefreshing,
        scope = state.roomsScope,
        onRefresh = { viewModel.refreshAll() },
        onOpenRoom = { viewModel.openRoom(it) },
        onTogglePin = { id, pinned -> viewModel.toggleRoomPin(id, pinned) },
        onToggleUnread = { viewModel.toggleRoomUnread(it) },
        onRestoreUnread = { id, prev -> viewModel.restoreRoomUnread(id, prev) },
        onMarkAllRead = { viewModel.markAllRoomsRead(state) },
        onRestoreAllUnread = { prevMap -> viewModel.restoreAllRoomsUnread(prevMap) },
        onCreateRoom = { name, desc -> viewModel.createRoom(name, desc) },
        onSetParticipation = { id, status -> viewModel.setRoomParticipation(id, status) },
        onOpenGlobalSearch = { q -> viewModel.openSearch(RootTab.ROOMS, q) },
        onReview = { viewModel.openSource(it.source(), state) },
        onOpenLiveApprovals = { viewModel.selectTab(RootTab.LIVE) },
        onOpenHostConnect = { viewModel.openConnect(returnTo = state.route) },
        onShowToast = { text, action, callback ->
            viewModel.showToast(text, actionLabel = action, onAction = callback)
        },
        currentActorId = RoomOrganizationEngine.currentActorIdForTenant(state.core),
        roomAdmin = viewModel.roomAdmin,
        onOpenQuickTalk = { viewModel.openQuickTalk() },
        selectedRoomId = selectedRoomId,
        onOpenHelpers = { viewModel.openHelpers() },
        activeHelpersCount = activeHelpersCount,
        archivedHelpersCount = archivedHelpersCount,
        topBanner = {
            NotificationOnboardingBannerHost(
                core = state.core,
                onPermissionGranted = { toast -> viewModel.enablePushAlertsAfterPermission(toast) },
                onShowDeniedHint = { hint -> viewModel.showToast(hint) },
            )
        },
        onDeviceEntry = {
            OnDeviceRoomsEntryCard(
                onDeviceState = onDeviceUi,
                onOpenChat = { viewModel.openLocalChat(returnTo = state.route) },
                onOpenSettings = { viewModel.openOnDeviceSettings(returnTo = state.route) },
            )
        },
    )
}

@Composable
private fun OnDeviceRoomsEntryCard(
    onDeviceState: OnDeviceUiState,
    onOpenChat: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = RoundedCornerShape(14.dp)

    val loadedModel = onDeviceState.loadedModelId?.let { id ->
        onDeviceState.allModels.firstOrNull { it.id == id }
    }
    val subtitle = when (onDeviceState.config.activeSource) {
        LocalExecutionSource.LOCAL_OPENAI_SERVER ->
            stringResource(R.string.ondevice_rooms_card_subtitle_server, onDeviceState.config.localServerUrl)
        LocalExecutionSource.PHONE_PI_AGENT ->
            stringResource(R.string.ondevice_rooms_card_subtitle_pi)
        LocalExecutionSource.ON_DEVICE_LITERT -> when {
            loadedModel != null -> stringResource(
                R.string.ondevice_rooms_card_subtitle_ready,
                loadedModel.displayName,
                onDeviceState.activeBackendLabel.ifBlank { "CPU" },
            )
            onDeviceState.downloadedModels.isNotEmpty() -> {
                val chosen = onDeviceState.selectedModel ?: onDeviceState.downloadedModels.first()
                stringResource(
                    R.string.ondevice_rooms_card_subtitle_ready,
                    chosen.displayName,
                    onDeviceState.config.accelerator.name,
                )
            }
            else -> stringResource(R.string.ondevice_rooms_card_subtitle_setup)
        }
    }
    val dotColor = when {
        loadedModel != null -> colors.successDot
        onDeviceState.downloadedModels.isNotEmpty() -> colors.infoDot
        onDeviceState.config.activeSource != LocalExecutionSource.ON_DEVICE_LITERT -> colors.infoDot
        else -> colors.inkSubtle
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Text(
            text = stringResource(R.string.ondevice_rooms_section_eyebrow),
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
            modifier = Modifier.padding(horizontal = 2.dp),
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(shape)
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, shape)
                .clickable(role = Role.Button) {
                    haptics?.tick()
                    onOpenChat()
                }
                .padding(start = 12.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(38.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.muted),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_cpu,
                    contentDescription = null,
                    size = 19.dp,
                    tint = colors.ink,
                )
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = stringResource(R.string.ondevice_rooms_card_title),
                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(dotColor),
                    )
                }
                Text(
                    text = subtitle,
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_settings,
                contentDescription = stringResource(R.string.ondevice_rooms_settings_a11y),
                tint = colors.inkMuted,
                iconSize = 17.dp,
                onClick = {
                    haptics?.tick()
                    onOpenSettings()
                },
            )
        }
    }
}

/**
 * Single-pane destination host for My Helpers routes (`Helpers`, `HelperDetail`,
 * and `ArchivedHelpers`), extracted from MainActivity to keep routing concise.
 */
@Composable
fun HelpersRouteHost(
    route: AppRoute,
    state: LingerUiState,
    viewModel: LingerAppViewModel,
    selectedHelperId: String? = null,
    showBackButton: Boolean = true,
) {
    when (route) {
        is AppRoute.Helpers -> HelpersScreen(
            hostName = state.core.activeHost?.name.orEmpty(),
            online = state.core.online,
            controller = viewModel.helpers,
            onBack = { viewModel.navigateBack() },
            onOpenHelper = { helperId -> viewModel.openHelperDetail(helperId, fromArchived = false) },
            onOpenArchived = { viewModel.openArchivedHelpers() },
            onOpenHostSwitcher = { viewModel.openConnect(returnTo = state.route) },
            selectedHelperId = selectedHelperId,
            showBackButton = showBackButton,
        )

        is AppRoute.HelperDetail -> HelperDetailScreen(
            helperId = route.helperId,
            controller = viewModel.helpers,
            hostName = state.core.activeHost?.name.orEmpty(),
            onBack = { viewModel.navigateBack() },
            onOpenRoom = { roomId, focusMsgId -> viewModel.openRoom(roomId, focusMessageId = focusMsgId) },
            onOpenHelper = { nextId -> viewModel.openHelperDetail(nextId, fromArchived = false) },
            onShowToast = { msg -> viewModel.showToast(msg) },
            showBackButton = showBackButton,
        )

        is AppRoute.ArchivedHelpers -> ArchivedHelpersScreen(
            controller = viewModel.helpers,
            onBack = { viewModel.navigateBack() },
            onOpenHelper = { helperId -> viewModel.openHelperDetail(helperId, fromArchived = true) },
        )

        else -> Unit
    }
}

/**
 * Foldable / tablet two-pane host showing the My Helpers list alongside the selected
 * helper's live detail surface.
 */
@Composable
fun HelpersTwoPaneHost(
    route: AppRoute,
    state: LingerUiState,
    viewModel: LingerAppViewModel,
) {
    val colors = TownTheme.colors
    val activeHelperId = (route as? AppRoute.HelperDetail)?.helperId
    TownTwoPaneLayout(
        masterPane = {
            HelpersRouteHost(
                route = AppRoute.Helpers,
                state = state,
                viewModel = viewModel,
                selectedHelperId = activeHelperId,
                showBackButton = true,
            )
        },
        detailPane = {
            if (activeHelperId != null) {
                HelpersRouteHost(
                    route = AppRoute.HelperDetail(activeHelperId),
                    state = state,
                    viewModel = viewModel,
                    showBackButton = false,
                )
            } else {
                TownEmptyDetailPane(
                    iconRes = R.drawable.ic_town_sparkles,
                    title = stringResource(R.string.helpers_title),
                    subtitle = stringResource(R.string.helpers_entry_subtitle),
                    backgroundColor = colors.canvas,
                )
            }
        },
    )
}

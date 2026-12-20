package dev.oldwinter.lingerx.ui.screens

import dev.oldwinter.lingerx.core.source
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.res.stringResource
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
import dev.oldwinter.lingerx.ui.components.NotificationOnboardingBannerHost
import dev.oldwinter.lingerx.ui.components.TownEmptyDetailPane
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
        onMarkAllRead = { viewModel.markAllRoomsRead() },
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
    )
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

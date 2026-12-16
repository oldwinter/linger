package dev.oldwinter.lingerx.ui.screens

import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.DecisionCardPayload
import dev.oldwinter.lingerx.core.DecisionKind
import dev.oldwinter.lingerx.core.DecodedDecisionCard
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.PendingDecisionDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomAdminController
import dev.oldwinter.lingerx.core.RoomCustomSectionDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoomOrganizationEngine
import dev.oldwinter.lingerx.core.RoomParticipation
import dev.oldwinter.lingerx.core.RoomSectionKind
import dev.oldwinter.lingerx.core.RoomSectionUi
import dev.oldwinter.lingerx.core.RoomsScopeDto
import dev.oldwinter.lingerx.core.stripMarkdownPreview
import dev.oldwinter.lingerx.core.decodeTyped
import dev.oldwinter.lingerx.ui.components.AvatarPresence
import dev.oldwinter.lingerx.ui.components.LocalModes
import dev.oldwinter.lingerx.ui.components.ModeInvitation
import dev.oldwinter.lingerx.ui.components.SimpleActivityRow
import dev.oldwinter.lingerx.ui.components.decisionCardDisplayTitle
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownRoomAvatar
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

private enum class RoomsFilter(@param:StringRes val labelRes: Int) {
    ALL(R.string.rooms_filter_all),
    UNREAD(R.string.rooms_filter_unread),
    WORKING(R.string.rooms_filter_working),
    DIRECT(R.string.rooms_filter_direct),
    GROUPS(R.string.rooms_filter_groups),
    ARCHIVED(R.string.room_admin_filter_archived),
}

/**
 * Locked Hybrid v2 Rooms screen (Arm A + Arm B):
 * Full-bleed warm-paper LazyColumn with PullToRefreshBox, 0.5dp text-edge inset hairlines,
 * tappable host status chip, auto-focused expandable search, TownUnderlineTabs, quiet catch-up
 * row with undoable Mark All Read, real .webp animal avatars, haptic SwipeToDismissBox pin/unread
 * actions with undo toast, TownModalSheet room creation, and a floating ambient pending-approval bar.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RoomsScreen(
    hostName: String,
    online: Boolean,
    isDemo: Boolean,
    isRefreshing: Boolean,
    scope: RoomsScopeDto,
    onRefresh: () -> Unit,
    onOpenRoom: (String) -> Unit,
    onTogglePin: (roomId: String, pinned: Boolean) -> Unit,
    onToggleUnread: (roomId: String) -> Unit,
    onRestoreUnread: (roomId: String, previousUnread: Long) -> Unit,
    onMarkAllRead: () -> Unit,
    onRestoreAllUnread: (Map<String, Long>) -> Unit,
    onCreateRoom: (name: String, description: String) -> Unit,
    onSetParticipation: (roomId: String, status: String) -> Unit,
    onOpenGlobalSearch: (query: String) -> Unit,
    onOpenLiveApprovals: () -> Unit,
    onOpenHostConnect: () -> Unit,
    onShowToast: (message: String, actionLabel: String?, onAction: (() -> Unit)?) -> Unit,
    modifier: Modifier = Modifier,
    connectionPhase: String = "connected",
    currentActorId: String? = null,
    roomAdmin: RoomAdminController? = null,
    onOpenQuickTalk: (() -> Unit)? = null,
    selectedRoomId: String? = null,
    onOpenHelpers: (() -> Unit)? = null,
    activeHelpersCount: Int = 0,
    archivedHelpersCount: Int = 0,
    topBanner: (@Composable () -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val adaptive = TownTheme.adaptive
    val focusManager = LocalFocusManager.current
    val modes = LocalModes.current
    val simple = modes?.session?.simple == true
    var selectedFilter by remember { mutableStateOf(RoomsFilter.ALL) }
    val filter = if (simple) RoomsFilter.ALL else selectedFilter
    var searchOpen by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }
    var showCreateSheet by remember { mutableStateOf(false) }
    var actionsTarget by remember { mutableStateOf<Pair<RoomListItemDto, RoomSectionUi?>?>(null) }
    var leaveTarget by remember { mutableStateOf<RoomListItemDto?>(null) }
    var showOrganizeSheet by remember { mutableStateOf(false) }
    var moveSectionTarget by remember { mutableStateOf<RoomListItemDto?>(null) }
    var sectionActionsTarget by remember { mutableStateOf<RoomCustomSectionDto?>(null) }
    var deleteSectionTarget by remember { mutableStateOf<RoomCustomSectionDto?>(null) }
    var sectionEditorState by remember { mutableStateOf<Triple<Boolean, String, String>?>(null) } // (isRename, sectionIdOrInitialRoomId, initialName)
    var archivedExpanded by remember { mutableStateOf(false) }

    val pendingRoomIds = remember(scope.pendingDecisions) {
        scope.pendingDecisions.map { it.roomId }.toSet()
    }
    val (activeRooms, allArchivedRooms) = remember(scope.rooms) {
        RoomOrganizationEngine.partitionArchivedRooms(scope.rooms)
    }
    val unreadCount = remember(activeRooms) { activeRooms.count { it.unreadMessageCount > 0L } }

    LaunchedEffect(filter, allArchivedRooms.isEmpty()) {
        if (filter == RoomsFilter.ARCHIVED && allArchivedRooms.isEmpty()) {
            selectedFilter = RoomsFilter.ALL
        }
    }

    val filteredActiveRooms = remember(activeRooms, scope.workingRoomIds, scope.runningTasksByRoom, pendingRoomIds, filter, searchQuery) {
        if (filter == RoomsFilter.ARCHIVED) {
            emptyList()
        } else {
            val q = searchQuery.trim().lowercase()
            activeRooms
                .filter { rm ->
                    when (filter) {
                        RoomsFilter.ALL -> true
                        RoomsFilter.UNREAD -> rm.unreadMessageCount > 0L
                        RoomsFilter.WORKING -> scope.workingRoomIds[rm.id] == true ||
                            scope.runningTasksByRoom[rm.id].orEmpty().isNotEmpty() ||
                            pendingRoomIds.contains(rm.id)
                        RoomsFilter.DIRECT -> rm.isDirect
                        RoomsFilter.GROUPS -> rm.isGroup
                        RoomsFilter.ARCHIVED -> false
                    }
                }
                .filter { rm ->
                    q.isEmpty() ||
                        rm.name.lowercase().contains(q) ||
                        (rm.description?.lowercase()?.contains(q) == true) ||
                        (rm.latestMessage?.rawMessage?.lowercase()?.contains(q) == true)
                }
        }
    }

    val visibleSections = remember(
        filteredActiveRooms,
        scope.organization,
        scope.workingRoomIds,
        scope.runningTasksByRoom,
        pendingRoomIds,
        filter,
        searchQuery,
    ) {
        RoomOrganizationEngine.buildRoomSections(
            rooms = filteredActiveRooms,
            organization = scope.organization,
            workingRoomIds = scope.workingRoomIds,
            runningTasksByRoom = scope.runningTasksByRoom,
            pendingRoomIds = pendingRoomIds,
            isFiltered = filter != RoomsFilter.ALL || searchQuery.isNotBlank(),
            filterRunningOnly = filter == RoomsFilter.WORKING,
        )
    }
    val visibleUnpinnedIds = remember(visibleSections) {
        RoomOrganizationEngine.visibleUnpinnedRoomIds(visibleSections)
    }
    val visibleArchivedRooms = remember(allArchivedRooms, filter, searchQuery) {
        val q = searchQuery.trim().lowercase()
        when {
            q.isNotEmpty() -> allArchivedRooms.filter { rm ->
                rm.name.lowercase().contains(q) ||
                    (rm.description?.lowercase()?.contains(q) == true) ||
                    (rm.latestMessage?.rawMessage?.lowercase()?.contains(q) == true)
            }
            filter == RoomsFilter.ALL || filter == RoomsFilter.ARCHIVED -> allArchivedRooms
            else -> emptyList()
        }
    }
    val totalVisibleActive = remember(visibleSections) { visibleSections.sumOf { it.rooms.size } }

    val topPending = scope.pendingDecisions.firstOrNull()
    val hostChipLabel = if (isDemo) {
        stringResource(R.string.rooms_host_demo)
    } else {
        hostName.ifBlank { stringResource(R.string.status_offline) }
    }
    val hostDotColor = when {
        isDemo -> colors.inkSubtle
        !online -> colors.dangerDot
        connectionPhase == "connected" -> colors.successDot
        connectionPhase == "connecting" || connectionPhase == "reconnecting" -> colors.warn
        else -> colors.dangerDot
    }

    val justNowLabel = stringResource(R.string.common_just_now)
    val undoLabel = stringResource(R.string.common_undo)
    val markedAllReadMsg = stringResource(R.string.rooms_marked_all_read_toast)
    val markedReadMsg = stringResource(R.string.rooms_marked_read_toast)
    val markedUnreadMsg = stringResource(R.string.rooms_marked_unread_toast)
    val pinnedMsg = stringResource(R.string.rooms_pinned_toast)
    val unpinnedMsg = stringResource(R.string.rooms_unpinned_toast)
    val leftToastFmt = stringResource(R.string.participation_left_toast)
    val rejoinedToastFmt = stringResource(R.string.participation_rejoined_toast)

    fun toggleUnreadWithToast(latestRoom: RoomListItemDto) {
        val prevUnread = latestRoom.unreadMessageCount
        onToggleUnread(latestRoom.id)
        if (prevUnread > 0L) {
            onShowToast(markedReadMsg, undoLabel) {
                onRestoreUnread(latestRoom.id, prevUnread)
            }
        } else {
            onShowToast(markedUnreadMsg, null, null)
        }
    }

    fun togglePinWithToast(latestRoom: RoomListItemDto) {
        val nextPinned = !latestRoom.isPinned
        onTogglePin(latestRoom.id, nextPinned)
        onShowToast(if (nextPinned) pinnedMsg else unpinnedMsg, null, null)
    }

    // Rejoin is immediate; leaving asks for confirmation first (legacy parity).
    fun requestParticipationChange(latestRoom: RoomListItemDto) {
        if (latestRoom.isLeft) {
            onSetParticipation(latestRoom.id, RoomParticipation.JOINED)
            onShowToast(rejoinedToastFmt.format(latestRoom.name), null, null)
        } else {
            leaveTarget = latestRoom
        }
    }

    val filterTabs = RoomsFilter.entries
        .filter { it != RoomsFilter.ARCHIVED || allArchivedRooms.isNotEmpty() }
        .map { tab ->
            TownTabItem(
                key = tab.name,
                label = stringResource(tab.labelRes),
                count = when (tab) {
                    RoomsFilter.UNREAD -> unreadCount.takeIf { it > 0 }
                    RoomsFilter.ARCHIVED -> allArchivedRooms.size.takeIf { it > 0 }
                    else -> null
                },
            )
        }

    val pullRefreshState = rememberPullToRefreshState()
    val roomList = rememberLazyListState()

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush),
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding(),
        ) {
            // Airy root header: title + clearly tappable host status chip + search & compose actions
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(
                        start = if (adaptive.isNarrowCover) 12.dp else 16.dp,
                        end = if (adaptive.isNarrowCover) 2.dp else 6.dp,
                        top = 6.dp,
                        bottom = 2.dp,
                    ),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(if (adaptive.isNarrowCover) 6.dp else 10.dp),
                ) {
                    Text(
                        text = stringResource(if (simple) R.string.mode_chats else R.string.rooms_title),
                        style = TownTheme.typography.rootHeader.copy(
                            fontSize = if (adaptive.isNarrowCover) 21.sp else TownTheme.typography.rootHeader.fontSize,
                        ),
                        color = colors.ink,
                        maxLines = 1,
                    )

                    // Quiet tappable host status chip inside a 44dp touch box
                    // (hidden when TownNavigationRail already displays the brand tile + host status dot)
                    if (!adaptive.useNavRail) {
                        Box(
                            modifier = Modifier
                                .weight(1f, fill = false)
                                .heightIn(min = TownTheme.spacing.touchTarget)
                                .clip(RoundedCornerShape(10.dp))
                                .clickable(role = Role.Button) {
                                    haptics?.tick()
                                    onOpenHostConnect()
                                },
                            contentAlignment = Alignment.CenterStart,
                        ) {
                            Row(
                                modifier = Modifier
                                    .defaultMinSize(minHeight = 32.dp)
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(colors.muted)
                                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                                    .padding(horizontal = if (adaptive.isNarrowCover) 7.dp else 9.dp, vertical = 5.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(hostDotColor),
                                )
                                Text(
                                    text = hostChipLabel,
                                    style = TownTheme.typography.badge.tabular(),
                                    color = colors.inkSecondary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                if (!adaptive.isNarrowCover) {
                                    TownIcon(
                                        resId = R.drawable.ic_town_chevron_right,
                                        contentDescription = null,
                                        size = 11.dp,
                                        tint = colors.inkSubtle,
                                    )
                                }
                            }
                        }
                    }
                }

                if (!simple && onOpenQuickTalk != null && !adaptive.useNavRail) {
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_mic,
                        contentDescription = stringResource(R.string.companion_quicktalk_open_a11y),
                        onClick = {
                            haptics?.tick()
                            onOpenQuickTalk()
                        },
                    )
                }
                TownCompactIconButton(
                    iconRes = if (searchOpen) R.drawable.ic_town_close else R.drawable.ic_town_search,
                    contentDescription = stringResource(
                        when {
                            searchOpen -> R.string.mode_close_search
                            simple -> R.string.rooms_search_a11y
                            else -> R.string.mode_search_filter
                        },
                    ),
                    onClick = {
                        haptics?.tick()
                        searchOpen = !searchOpen
                        if (!searchOpen) {
                            searchQuery = ""
                            focusManager.clearFocus()
                        }
                    },
                )
                if (!simple && roomAdmin != null) {
                    OrganizeTriggerIconButton(
                        sortMode = scope.organization.sortMode,
                        onClick = {
                            haptics?.tick()
                            showOrganizeSheet = true
                        },
                    )
                }
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_compose,
                    contentDescription = stringResource(R.string.rooms_compose_a11y),
                    onClick = {
                        haptics?.tick()
                        showCreateSheet = true
                    },
                )
            }

            // Inline expandable search field with auto-focus and trailing clear action
            AnimatedVisibility(visible = searchOpen) {
                val searchFocusRequester = remember { FocusRequester() }
                LaunchedEffect(Unit) {
                    runCatching { searchFocusRequester.requestFocus() }
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 6.dp)
                        .heightIn(min = TownTheme.spacing.touchTarget)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                        .padding(start = 12.dp, end = if (searchQuery.isNotEmpty()) 4.dp else 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_search,
                        contentDescription = null,
                        size = 16.dp,
                        tint = colors.inkMuted,
                    )
                    Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                        if (searchQuery.isEmpty()) {
                            Text(
                                text = stringResource(R.string.rooms_search_placeholder),
                                style = TownTheme.typography.meta,
                                color = colors.inkSubtle,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        BasicTextField(
                            value = searchQuery,
                            onValueChange = { searchQuery = it },
                            singleLine = true,
                            textStyle = TownTheme.typography.body.copy(color = colors.ink, fontSize = 14.sp),
                            cursorBrush = SolidColor(colors.focus),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                            keyboardActions = KeyboardActions(onSearch = { focusManager.clearFocus() }),
                            modifier = Modifier
                                .fillMaxWidth()
                                .focusRequester(searchFocusRequester),
                        )
                    }
                    if (searchQuery.isNotEmpty()) {
                        Box(
                            modifier = Modifier
                                .size(TownTheme.spacing.touchTarget)
                                .clip(CircleShape)
                                .clickable(role = Role.Button) {
                                    haptics?.tick()
                                    searchQuery = ""
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            TownIcon(
                                resId = R.drawable.ic_town_close,
                                contentDescription = stringResource(R.string.common_clear),
                                size = 15.dp,
                                tint = colors.inkMuted,
                            )
                        }
                    }
                }
            }

            ModeInvitation(
                !roomList.isScrollInProgress && !searchOpen && !showCreateSheet && actionsTarget == null && leaveTarget == null &&
                    !showOrganizeSheet && moveSectionTarget == null && sectionActionsTarget == null &&
                    deleteSectionTarget == null && sectionEditorState == null,
            )
            if (!searchOpen) topBanner?.invoke()
            if (onOpenHelpers != null && !searchOpen) {
                MyHelpersQuickEntryRow(activeHelpersCount, archivedHelpersCount) { haptics?.tick(); onOpenHelpers() }
            }
            if (simple) SimpleActivityRow(modes.pending, scope, onOpenLiveApprovals)
            if (!simple && (searchOpen || filter != RoomsFilter.ALL)) {
                TownUnderlineTabs(
                    tabs = filterTabs,
                    selectedKey = filter.name,
                    itemSpacing = if (adaptive.supportsTwoPane || adaptive.isNarrowCover) 14.dp else 20.dp,
                    onSelect = { key ->
                        selectedFilter = RoomsFilter.entries.firstOrNull { it.name == key } ?: RoomsFilter.ALL
                    },
                )
            }

            // Quiet single-line catch-up whisper row with explicit 44dp Mark All Read + Undo toast
            if (!simple && unreadCount > 0 && filter == RoomsFilter.ALL && searchQuery.isBlank()) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .clickable(role = Role.Button) {
                                haptics?.tick()
                                selectedFilter = RoomsFilter.UNREAD
                            }
                            .padding(start = 16.dp, end = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_sparkles,
                            contentDescription = null,
                            size = 15.dp,
                            tint = colors.inkMuted,
                        )
                        Text(
                            text = stringResource(R.string.rooms_catch_up_title, unreadCount),
                            style = TownTheme.typography.meta.tabular(),
                            color = colors.inkSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        TownIcon(
                            resId = R.drawable.ic_town_chevron_right,
                            contentDescription = null,
                            size = 13.dp,
                            tint = colors.inkSubtle,
                        )
                    }

                    Box(
                        modifier = Modifier
                            .height(TownTheme.spacing.touchTarget)
                            .clickable(role = Role.Button) {
                                val prevCounts = scope.rooms
                                    .filter { it.unreadMessageCount > 0L }
                                    .associate { it.id to it.unreadMessageCount }
                                onMarkAllRead()
                                haptics?.confirm()
                                onShowToast(markedAllReadMsg, undoLabel) {
                                    onRestoreAllUnread(prevCounts)
                                }
                            }
                            .padding(horizontal = 16.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.rooms_mark_all_read),
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                            color = colors.inkSecondary,
                            maxLines = 1,
                        )
                    }
                }
                TownHairline(color = colors.dividerInset)
            }

            if (roomAdmin != null && filter != RoomsFilter.ARCHIVED) {
                ActiveSortModeStrip(
                    sortMode = scope.organization.sortMode,
                    onReset = { roomAdmin.setSortMode(dev.oldwinter.lingerx.core.RoomSortMode.DEFAULT, emptyList()) },
                )
            }

            PullToRefreshBox(
                isRefreshing = isRefreshing,
                onRefresh = onRefresh,
                state = pullRefreshState,
                indicator = {
                    PullToRefreshDefaults.Indicator(
                        state = pullRefreshState,
                        isRefreshing = isRefreshing,
                        containerColor = colors.surface,
                        color = colors.ink,
                        modifier = Modifier.align(Alignment.TopCenter),
                    )
                },
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
            ) {
                LazyColumn(
                    state = roomList,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(bottom = if (topPending != null) 74.dp else 16.dp),
                ) {
                    val isEmpty = totalVisibleActive == 0 && visibleSections.isEmpty() && visibleArchivedRooms.isEmpty()
                    if (isEmpty) {
                        item(key = "rooms_empty_state") {
                            Box(
                                modifier = Modifier
                                    .fillParentMaxSize()
                                    .padding(16.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                when {
                                    searchQuery.isNotBlank() -> {
                                        Column(
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            TownEmptyState(
                                                iconRes = R.drawable.ic_town_search,
                                                title = stringResource(R.string.rooms_search_empty),
                                                actionLabel = stringResource(R.string.rooms_search_clear),
                                                onAction = { searchQuery = "" },
                                            )
                                            TownSecondaryButton(
                                                label = stringResource(R.string.search_everywhere),
                                                leadingIconRes = R.drawable.ic_town_search,
                                                onClick = { onOpenGlobalSearch(searchQuery) },
                                            )
                                        }
                                    }
                                    filter == RoomsFilter.UNREAD -> {
                                        TownEmptyState(
                                            iconRes = R.drawable.ic_town_check,
                                            title = stringResource(R.string.rooms_empty_unread_title),
                                            subtitle = stringResource(R.string.rooms_empty_unread_body),
                                            actionLabel = stringResource(R.string.rooms_empty_filter_show_all),
                                            onAction = { selectedFilter = RoomsFilter.ALL },
                                        )
                                    }
                                    filter == RoomsFilter.WORKING -> {
                                        TownEmptyState(
                                            iconRes = R.drawable.ic_town_sparkles,
                                            title = stringResource(R.string.rooms_empty_working_title),
                                            subtitle = stringResource(R.string.rooms_empty_working_body),
                                            actionLabel = stringResource(R.string.rooms_empty_filter_show_all),
                                            onAction = { selectedFilter = RoomsFilter.ALL },
                                        )
                                    }
                                    filter == RoomsFilter.DIRECT -> {
                                        TownEmptyState(
                                            iconRes = R.drawable.ic_town_rooms,
                                            title = stringResource(R.string.rooms_empty_direct_title),
                                            subtitle = stringResource(R.string.rooms_empty_direct_body),
                                            actionLabel = stringResource(R.string.rooms_empty_filter_show_all),
                                            onAction = { selectedFilter = RoomsFilter.ALL },
                                        )
                                    }
                                    filter == RoomsFilter.GROUPS -> {
                                        TownEmptyState(
                                            iconRes = R.drawable.ic_town_rooms,
                                            title = stringResource(R.string.rooms_empty_groups_title),
                                            subtitle = stringResource(R.string.rooms_empty_groups_body),
                                            actionLabel = stringResource(R.string.rooms_empty_filter_show_all),
                                            onAction = { selectedFilter = RoomsFilter.ALL },
                                        )
                                    }
                                    filter == RoomsFilter.ARCHIVED -> {
                                        TownEmptyState(
                                            iconRes = R.drawable.ic_town_archive,
                                            title = stringResource(R.string.rooms_empty_archived_title),
                                            actionLabel = stringResource(R.string.rooms_empty_filter_show_all),
                                            onAction = { selectedFilter = RoomsFilter.ALL },
                                        )
                                    }
                                    else -> {
                                        TownEmptyState(
                                            iconRes = R.drawable.ic_town_rooms,
                                            title = stringResource(R.string.rooms_empty),
                                            actionLabel = stringResource(R.string.rooms_create_title),
                                            onAction = { showCreateSheet = true },
                                            primaryAction = true,
                                        )
                                    }
                                }
                            }
                        }
                    } else {
                        if (filter != RoomsFilter.ARCHIVED) {
                            visibleSections.forEach { section ->
                                if (section.showHeader) {
                                    item(key = "sec_hdr_${section.id}") {
                                        val customObj = if (section.kind == RoomSectionKind.CUSTOM && roomAdmin != null) {
                                            scope.organization.customSections.firstOrNull { it.id == section.customSectionId }
                                        } else {
                                            null
                                        }
                                        RoomSectionHeaderRow(
                                            section = section,
                                            onToggleCollapse = {
                                                roomAdmin?.toggleSectionCollapse(section.id)
                                            },
                                            onOpenCustomActions = customObj?.let { sec ->
                                                { sectionActionsTarget = sec }
                                            },
                                        )
                                    }
                                }
                                if (!section.collapsed) {
                                    if (section.rooms.isEmpty()) {
                                        item(key = "sec_empty_${section.id}") {
                                            CustomSectionEmptyHintRow()
                                        }
                                    } else {
                                        itemsIndexed(
                                            items = section.rooms,
                                            key = { _, item -> "${section.id}:${item.id}" },
                                        ) { index, room ->
                                            val isWorking = scope.workingRoomIds[room.id] == true ||
                                                scope.runningTasksByRoom[room.id].orEmpty().isNotEmpty()
                                            val hasPending = pendingRoomIds.contains(room.id)
                                            val presence = when {
                                                hasPending -> AvatarPresence.WARNING
                                                isWorking -> AvatarPresence.WORKING
                                                else -> AvatarPresence.NONE
                                            }

                                            Column(modifier = Modifier.animateItem()) {
                                                SwipeableRoomRow(
                                                    room = room,
                                                    actorAvatars = scope.actorAvatars,
                                                    presence = presence,
                                                    isWorking = isWorking,
                                                    selected = selectedRoomId == room.id,
                                                    justNowLabel = justNowLabel,
                                                    onClick = { onOpenRoom(room.id) },
                                                    onLongClick = { latestRoom ->
                                                        haptics?.confirm()
                                                        actionsTarget = latestRoom to section
                                                    },
                                                    onTogglePin = { latestRoom -> togglePinWithToast(latestRoom) },
                                                    onToggleUnread = { latestRoom -> toggleUnreadWithToast(latestRoom) },
                                                    onParticipation = { latestRoom -> requestParticipationChange(latestRoom) },
                                                )

                                                if (index < section.rooms.lastIndex) {
                                                    TownHairline(startInset = TownTheme.spacing.roomDividerInset)
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        if (visibleArchivedRooms.isNotEmpty()) {
                            val showArchivedExpanded = filter == RoomsFilter.ARCHIVED ||
                                searchQuery.isNotBlank() ||
                                archivedExpanded
                            if (filter != RoomsFilter.ARCHIVED) {
                                item(key = "sec_archived_hdr") {
                                    ArchivedRoomsHeaderRow(
                                        count = visibleArchivedRooms.size,
                                        expanded = showArchivedExpanded,
                                        onToggle = { archivedExpanded = !archivedExpanded },
                                    )
                                }
                            }
                            if (showArchivedExpanded) {
                                itemsIndexed(
                                    items = visibleArchivedRooms,
                                    key = { _, item -> "archived:${item.id}" },
                                ) { index, room ->
                                    val canRestore = roomAdmin != null &&
                                        RoomOrganizationEngine.canManageRoomArchive(currentActorId, isDemo, room)
                                    Column(modifier = Modifier.animateItem()) {
                                        ArchivedRoomRow(
                                            room = room,
                                            actorAvatars = scope.actorAvatars,
                                            canRestore = canRestore,
                                            onClick = { onOpenRoom(room.id) },
                                            onLongClick = {
                                                haptics?.confirm()
                                                actionsTarget = room to null
                                            },
                                            onRestore = {
                                                roomAdmin?.setRoomArchive(room.id, room.name, archived = false)
                                            },
                                        )
                                        if (index < visibleArchivedRooms.lastIndex) {
                                            TownHairline(startInset = TownTheme.spacing.roomDividerInset)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // Subtle floating ambient pending-approval whisper bar (Arm B graft)
        if (topPending != null) {
            AmbientApprovalWhisperBar(
                decision = topPending,
                pendingCount = scope.pendingDecisions.size,
                actorAvatars = scope.actorAvatars,
                onClick = {
                    haptics?.tick()
                    onOpenLiveApprovals()
                },
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .then(if (adaptive.useNavRail) Modifier.navigationBarsPadding() else Modifier)
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            )
        }
    }

    if (showCreateSheet) {
        CreateRoomSheet(
            onDismiss = { showCreateSheet = false },
            onConfirm = { name, desc ->
                showCreateSheet = false
                onCreateRoom(name, desc)
            },
        )
    }

    actionsTarget?.let { (target, section) ->
        // Act on the freshest copy so the sheet reflects SSE updates while open.
        val latest = scope.rooms.firstOrNull { it.id == target.id } ?: target
        val currentSecId = RoomOrganizationEngine.findRoomCustomSectionId(scope.organization, latest.id)
        val (canMoveUp, canMoveDown) = if (roomAdmin != null && !latest.isArchived) {
            RoomOrganizationEngine.canMoveRoomInSection(latest.id, section, scope.organization.sortMode)
        } else {
            false to false
        }
        val canArchive = RoomOrganizationEngine.canManageRoomArchive(currentActorId, isDemo, latest)
        RoomRowActionsSheet(
            room = latest,
            onDismiss = { actionsTarget = null },
            onTogglePin = {
                actionsTarget = null
                togglePinWithToast(latest)
            },
            onToggleUnread = {
                actionsTarget = null
                toggleUnreadWithToast(latest)
            },
            onParticipation = {
                actionsTarget = null
                requestParticipationChange(latest)
            },
            onMoveUp = if (canMoveUp && section != null && roomAdmin != null) {
                {
                    actionsTarget = null
                    roomAdmin.moveRoomInSection(latest.id, section, visibleUnpinnedIds, "up")
                }
            } else {
                null
            },
            onMoveDown = if (canMoveDown && section != null && roomAdmin != null) {
                {
                    actionsTarget = null
                    roomAdmin.moveRoomInSection(latest.id, section, visibleUnpinnedIds, "down")
                }
            } else {
                null
            },
            onMoveToSection = if (roomAdmin != null && !latest.isArchived) {
                {
                    actionsTarget = null
                    moveSectionTarget = latest
                }
            } else {
                null
            },
            onRemoveFromSection = if (roomAdmin != null && !currentSecId.isNullOrBlank()) {
                {
                    actionsTarget = null
                    roomAdmin.assignRoomToSection(latest.id, "", null)
                }
            } else {
                null
            },
            onToggleArchive = if (canArchive && roomAdmin != null) {
                {
                    actionsTarget = null
                    roomAdmin.setRoomArchive(latest.id, latest.name, archived = !latest.isArchived)
                }
            } else {
                null
            },
        )
    }

    if (roomAdmin != null) {
        val organizeUi by roomAdmin.organize.collectAsState()

        if (showOrganizeSheet) {
            RoomOrganizeSheet(
                organization = scope.organization,
                organizeUi = organizeUi,
                onDismiss = { showOrganizeSheet = false },
                onSelectSortMode = { mode ->
                    roomAdmin.setSortMode(mode, visibleUnpinnedIds)
                },
                onCreateSection = {
                    showOrganizeSheet = false
                    roomAdmin.clearEditorError()
                    sectionEditorState = Triple(false, "", "")
                },
                onRenameSection = { sec ->
                    showOrganizeSheet = false
                    roomAdmin.clearEditorError()
                    sectionEditorState = Triple(true, sec.id, sec.name)
                },
                onDeleteSection = { sec ->
                    showOrganizeSheet = false
                    deleteSectionTarget = sec
                },
                onMoveSection = { secId, dir ->
                    roomAdmin.moveCustomSection(secId, dir)
                },
            )
        }

        moveSectionTarget?.let { target ->
            val currentSecId = RoomOrganizationEngine.findRoomCustomSectionId(scope.organization, target.id)
            MoveRoomToSectionSheet(
                room = target,
                organization = scope.organization,
                currentSectionId = currentSecId,
                onDismiss = { moveSectionTarget = null },
                onSelectSection = { secId, secName ->
                    moveSectionTarget = null
                    roomAdmin.assignRoomToSection(target.id, secId, secName)
                },
                onCreateSectionForRoom = {
                    moveSectionTarget = null
                    roomAdmin.clearEditorError()
                    sectionEditorState = Triple(false, target.id, "")
                },
            )
        }

        sectionActionsTarget?.let { sec ->
            val sections = scope.organization.customSections
            val idx = sections.indexOfFirst { it.id == sec.id }
            CustomSectionActionsSheet(
                section = sec,
                canMoveUp = idx > 0,
                canMoveDown = idx in 0 until sections.lastIndex,
                onDismiss = { sectionActionsTarget = null },
                onRename = {
                    sectionActionsTarget = null
                    roomAdmin.clearEditorError()
                    sectionEditorState = Triple(true, sec.id, sec.name)
                },
                onMoveUp = {
                    sectionActionsTarget = null
                    roomAdmin.moveCustomSection(sec.id, "up")
                },
                onMoveDown = {
                    sectionActionsTarget = null
                    roomAdmin.moveCustomSection(sec.id, "down")
                },
                onDelete = {
                    sectionActionsTarget = null
                    deleteSectionTarget = sec
                },
            )
        }

        sectionEditorState?.let { (isRename, targetId, initialName) ->
            SectionNameEditorSheet(
                isRename = isRename,
                initialName = initialName,
                organizeUi = organizeUi,
                onDismiss = {
                    roomAdmin.clearEditorError()
                    sectionEditorState = null
                },
                onClearError = { roomAdmin.clearEditorError() },
                onConfirm = { rawName ->
                    if (isRename) {
                        roomAdmin.renameSection(targetId, rawName) { sectionEditorState = null }
                    } else {
                        roomAdmin.createSection(rawName, initialRoomId = targetId) { sectionEditorState = null }
                    }
                },
            )
        }

        deleteSectionTarget?.let { sec ->
            DeleteSectionConfirmSheet(
                section = sec,
                onDismiss = { deleteSectionTarget = null },
                onConfirm = {
                    deleteSectionTarget = null
                    roomAdmin.deleteSection(sec.id, sec.name)
                },
            )
        }
    }

    leaveTarget?.let { target ->
        LeaveRoomConfirmSheet(
            room = target,
            onDismiss = { leaveTarget = null },
            onConfirm = {
                leaveTarget = null
                onSetParticipation(target.id, RoomParticipation.LEFT)
                onShowToast(leftToastFmt.format(target.name), undoLabel) {
                    onSetParticipation(target.id, RoomParticipation.JOINED)
                }
            },
        )
    }
}

@Composable
private fun SwipeableRoomRow(
    room: RoomListItemDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    presence: AvatarPresence,
    isWorking: Boolean,
    selected: Boolean,
    justNowLabel: String,
    onClick: () -> Unit,
    onLongClick: (RoomListItemDto) -> Unit,
    onTogglePin: (RoomListItemDto) -> Unit,
    onToggleUnread: (RoomListItemDto) -> Unit,
    onParticipation: (RoomListItemDto) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val currentRoom by rememberUpdatedState(room)
    val currentOnTogglePin by rememberUpdatedState(onTogglePin)
    val currentOnToggleUnread by rememberUpdatedState(onToggleUnread)
    val currentOnParticipation by rememberUpdatedState(onParticipation)
    var rowWidthPx by remember { mutableIntStateOf(0) }
    var endAction by remember { mutableStateOf(RoomEndSwipeAction.TOGGLE_READ) }

    val dismissState = rememberSwipeToDismissBoxState(
        confirmValueChange = { value ->
            when (value) {
                SwipeToDismissBoxValue.StartToEnd -> {
                    haptics?.tick()
                    currentOnTogglePin(currentRoom)
                    false
                }
                SwipeToDismissBoxValue.EndToStart -> {
                    haptics?.tick()
                    when (endAction) {
                        RoomEndSwipeAction.TOGGLE_READ -> currentOnToggleUnread(currentRoom)
                        RoomEndSwipeAction.PARTICIPATION -> currentOnParticipation(currentRoom)
                    }
                    false
                }
                SwipeToDismissBoxValue.Settled -> false
            }
        },
    )

    // Track whether the current drag is deep enough for Leave / Rejoin, ticking once on crossing.
    LaunchedEffect(dismissState, rowWidthPx) {
        snapshotFlow { runCatching { dismissState.requireOffset() }.getOrDefault(0f) }
            .collect { offset ->
                val next = roomEndSwipeAction(offset, rowWidthPx)
                if (next != endAction && next == RoomEndSwipeAction.PARTICIPATION) {
                    haptics?.tick()
                }
                endAction = next
            }
    }

    SwipeToDismissBox(
        state = dismissState,
        modifier = Modifier.onSizeChanged { rowWidthPx = it.width },
        backgroundContent = {
            val direction = dismissState.dismissDirection
            val isStart = direction == SwipeToDismissBoxValue.StartToEnd
            val deep = direction == SwipeToDismissBoxValue.EndToStart &&
                endAction == RoomEndSwipeAction.PARTICIPATION
            val bg = when {
                direction == SwipeToDismissBoxValue.StartToEnd -> colors.swipePin
                deep -> if (room.isLeft) colors.swipeOk else colors.swipeDanger
                direction == SwipeToDismissBoxValue.EndToStart -> colors.swipeRead
                else -> colors.muted
            }
            val isUnread = room.unreadMessageCount > 0L
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(bg)
                    .padding(horizontal = 20.dp),
                contentAlignment = if (isStart) Alignment.CenterStart else Alignment.CenterEnd,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    TownIcon(
                        resId = when {
                            isStart -> R.drawable.ic_town_pin
                            deep && room.isLeft -> R.drawable.ic_town_refresh
                            deep -> R.drawable.ic_town_leave
                            isUnread -> R.drawable.ic_town_check
                            else -> R.drawable.ic_town_rooms
                        },
                        contentDescription = null,
                        size = 16.dp,
                        tint = colors.onFill,
                    )
                    Text(
                        text = when {
                            isStart -> stringResource(if (room.isPinned) R.string.rooms_swipe_unpin else R.string.rooms_swipe_pin)
                            deep -> stringResource(
                                if (room.isLeft) R.string.participation_swipe_rejoin else R.string.participation_swipe_leave,
                            )
                            else -> stringResource(if (isUnread) R.string.rooms_swipe_read else R.string.rooms_swipe_unread)
                        },
                        style = TownTheme.typography.badge,
                        color = colors.onFill,
                    )
                }
            }
        },
    ) {
        FlushRoomRow(
            room = room,
            actorAvatars = actorAvatars,
            presence = presence,
            isWorking = isWorking,
            selected = selected,
            justNowLabel = justNowLabel,
            onClick = onClick,
            onLongClick = { onLongClick(currentRoom) },
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun FlushRoomRow(
    room: RoomListItemDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    presence: AvatarPresence,
    isWorking: Boolean,
    selected: Boolean,
    justNowLabel: String,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val rowBg = if (selected) colors.selectedRow else colors.canvasFlush
    val hasUnread = room.unreadMessageCount > 0L
    val previewText = when {
        isWorking && room.latestMessage == null -> stringResource(R.string.rooms_status_working)
        room.latestMessage != null -> {
            val author = room.latestMessage.author.displayName
            val body = stripMarkdownPreview(room.latestMessage.rawMessage)
            if (room.isGroup && author.isNotBlank()) "$author: $body" else body
        }
        else -> ""
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .background(rowBg),
    ) {
        if (selected) {
            Box(
                modifier = Modifier
                    .align(Alignment.CenterStart)
                    .padding(vertical = 8.dp)
                    .width(2.5.dp)
                    .height(34.dp)
                    .clip(RoundedCornerShape(topEnd = 2.dp, bottomEnd = 2.dp))
                    .background(colors.ink),
            )
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .combinedClickable(
                    role = Role.Button,
                    onClick = onClick,
                    onLongClickLabel = stringResource(R.string.participation_actions_title),
                    onLongClick = onLongClick,
                )
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TownRoomAvatar(
                room = room,
                actorAvatars = actorAvatars,
                size = 42.dp,
                presence = presence,
                cutoutColor = rowBg,
            )

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (room.isPinned) {
                    TownIcon(
                        resId = R.drawable.ic_town_pin,
                        contentDescription = null,
                        size = 11.dp,
                        tint = colors.inkSubtle,
                    )
                }
                Text(
                    text = room.name,
                    style = TownTheme.typography.rowTitle.copy(
                        fontWeight = if (hasUnread) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    text = formatCompactTimestamp(
                        raw = room.latestMessage?.createdAt ?: room.updatedAt,
                        justNowLabel = justNowLabel,
                    ),
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkSubtle,
                    maxLines = 1,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (isWorking) {
                    Box(
                        modifier = Modifier
                            .size(5.5.dp)
                            .clip(CircleShape)
                            .background(colors.successDot),
                    )
                }
                if (room.isLeft) {
                    Text(
                        text = stringResource(R.string.participation_left_label),
                        style = TownTheme.typography.badge,
                        color = colors.inkSubtle,
                        maxLines = 1,
                    )
                }
                Text(
                    text = previewText,
                    style = TownTheme.typography.meta,
                    color = if (hasUnread) colors.inkSecondary else colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (hasUnread) {
                    val urgent = presence == AvatarPresence.WARNING || presence == AvatarPresence.DANGER
                    Box(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(if (urgent) colors.unread else colors.ink)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = room.unreadMessageCount.coerceAtMost(99).toString(),
                            style = TownTheme.typography.navLabel.tabular().copy(
                                fontWeight = FontWeight.SemiBold,
                                fontSize = 10.5.sp,
                            ),
                            color = colors.onPrimary,
                        )
                    }
                }
            }
        }
    }
    }
}

internal data class WhisperBarPresentation(
    val primarySummary: String,
    val requesterName: String,
    val isDanger: Boolean,
)

internal fun resolveWhisperBarPresentation(
    decoded: DecodedDecisionCard,
    roomName: String,
    resolvedTitle: String,
): WhisperBarPresentation {
    val requesterName = decoded.safeRequesterDisplayName(fallback = roomName)
    val summary = decoded.safeNonCliSummary(preferCommand = true) ?: resolvedTitle
    val cliPayload = decoded.payload as? DecisionCardPayload.CliActionConfirmation
    val isDanger = decoded.kind == DecisionKind.CLI_ACTION_CONFIRMATION &&
        cliPayload != null &&
        (cliPayload.critical || cliPayload.securityDowngrade || cliPayload.irreversible)
    return WhisperBarPresentation(
        primarySummary = summary,
        requesterName = requesterName,
        isDanger = isDanger,
    )
}

@Composable
private fun AmbientApprovalWhisperBar(
    decision: PendingDecisionDto,
    pendingCount: Int,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val decoded = remember(decision.card) { decision.card.decodeTyped() }
    val resolvedTitle = decisionCardDisplayTitle(decoded)
    val presentation = remember(decoded, decision.roomName, resolvedTitle) {
        resolveWhisperBarPresentation(
            decoded = decoded,
            roomName = decision.roomName,
            resolvedTitle = resolvedTitle,
        )
    }
    val shape = RoundedCornerShape(14.dp)
    val borderColor = if (presentation.isDanger) {
        colors.danger.copy(alpha = 0.35f)
    } else {
        colors.borderHairline
    }

    Row(
        modifier = modifier
            .widthIn(max = 520.dp)
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .shadow(
                elevation = if (colors.isDark) 10.dp else 5.dp,
                shape = shape,
                ambientColor = colors.ink.copy(alpha = 0.08f),
                spotColor = colors.ink.copy(alpha = 0.08f),
            )
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, borderColor, shape)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(start = 8.dp, end = 10.dp, top = 7.dp, bottom = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        TownAgentAvatar(
            resolved = actorAvatars[decision.card.requester.id],
            fallbackSeed = decision.card.requester.id.ifBlank {
                presentation.requesterName.ifBlank { decision.roomId }
            },
            contentDescription = presentation.requesterName.ifBlank { presentation.primarySummary },
            size = 26.dp,
            cornerRadius = 7.dp,
            presence = if (presentation.isDanger) AvatarPresence.DANGER else AvatarPresence.WARNING,
            cutoutColor = colors.surface,
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(
                text = presentation.primarySummary,
                style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val secondaryText = if (presentation.requesterName.isNotBlank()) {
                stringResource(R.string.rooms_approval_requester_waiting, presentation.requesterName)
            } else {
                stringResource(R.string.rooms_approval_waiting_generic)
            }
            Text(
                text = secondaryText,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (pendingCount > 0) {
            TownBadge(
                label = pendingCount.toString(),
                dotColor = if (presentation.isDanger) colors.dangerDot else colors.warn,
            )
        }
        TownIcon(
            resId = R.drawable.ic_town_chevron_right,
            contentDescription = null,
            size = 15.dp,
            tint = colors.inkMuted,
        )
    }
}

@Composable
private fun CreateRoomSheet(
    onDismiss: () -> Unit,
    onConfirm: (name: String, description: String) -> Unit,
) {
    var name by remember { mutableStateOf("") }
    var description by remember { mutableStateOf("") }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.rooms_create_title),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            TownTextField(
                value = name,
                onValueChange = { name = it },
                label = stringResource(R.string.rooms_create_name_hint),
                placeholder = stringResource(R.string.rooms_create_name_hint),
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
            )
            TownTextField(
                value = description,
                onValueChange = { description = it },
                label = stringResource(R.string.rooms_create_topic_hint),
                placeholder = stringResource(R.string.rooms_create_topic_hint),
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(
                    onDone = {
                        if (name.isNotBlank()) {
                            onConfirm(name.trim(), description.trim())
                        }
                    },
                ),
            )
            Spacer(Modifier.height(2.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.common_create),
                    enabled = name.isNotBlank(),
                    onClick = { onConfirm(name.trim(), description.trim()) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

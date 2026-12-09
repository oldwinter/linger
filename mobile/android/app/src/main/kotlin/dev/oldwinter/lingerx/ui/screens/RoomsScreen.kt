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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.PendingDecisionDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoomParticipation
import dev.oldwinter.lingerx.core.RoomsScopeDto
import dev.oldwinter.lingerx.ui.components.AvatarPresence
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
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
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val focusManager = LocalFocusManager.current
    var filter by remember { mutableStateOf(RoomsFilter.ALL) }
    var searchOpen by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }
    var showCreateSheet by remember { mutableStateOf(false) }
    var actionsTarget by remember { mutableStateOf<RoomListItemDto?>(null) }
    var leaveTarget by remember { mutableStateOf<RoomListItemDto?>(null) }

    val pendingRoomIds = remember(scope.pendingDecisions) {
        scope.pendingDecisions.map { it.roomId }.toSet()
    }
    val unreadCount = remember(scope.rooms) { scope.rooms.count { it.unreadMessageCount > 0L } }

    // Preserve server/recency order within pinned & unpinned; never reorder on read/unread toggle.
    val visibleRooms = remember(scope.rooms, scope.workingRoomIds, pendingRoomIds, filter, searchQuery) {
        val q = searchQuery.trim().lowercase()
        scope.rooms
            .filter { rm ->
                when (filter) {
                    RoomsFilter.ALL -> true
                    RoomsFilter.UNREAD -> rm.unreadMessageCount > 0L
                    RoomsFilter.WORKING -> scope.workingRoomIds[rm.id] == true || pendingRoomIds.contains(rm.id)
                    RoomsFilter.DIRECT -> rm.isDirect
                    RoomsFilter.GROUPS -> rm.isGroup
                }
            }
            .filter { rm ->
                q.isEmpty() ||
                    rm.name.lowercase().contains(q) ||
                    (rm.latestMessage?.rawMessage?.lowercase()?.contains(q) == true)
            }
            .sortedWith(compareByDescending<RoomListItemDto> { it.isPinned })
    }

    val topPending = scope.pendingDecisions.firstOrNull()
    val hostChipLabel = if (isDemo) {
        stringResource(R.string.rooms_host_demo)
    } else {
        hostName.ifBlank { stringResource(R.string.status_offline) }
    }
    val hostDotColor = when {
        isDemo -> colors.inkSubtle
        online -> colors.successDot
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

    val filterTabs = RoomsFilter.entries.map { tab ->
        TownTabItem(
            key = tab.name,
            label = stringResource(tab.labelRes),
            count = if (tab == RoomsFilter.UNREAD && unreadCount > 0) unreadCount else null,
        )
    }

    val pullRefreshState = rememberPullToRefreshState()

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
                    .padding(start = 16.dp, end = 6.dp, top = 6.dp, bottom = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        text = stringResource(R.string.rooms_title),
                        style = TownTheme.typography.rootHeader,
                        color = colors.ink,
                        maxLines = 1,
                    )

                    // Quiet tappable host status chip inside a 44dp touch box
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
                                .padding(horizontal = 9.dp, vertical = 5.dp),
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
                            TownIcon(
                                resId = R.drawable.ic_town_chevron_right,
                                contentDescription = null,
                                size = 11.dp,
                                tint = colors.inkSubtle,
                            )
                        }
                    }
                }

                TownCompactIconButton(
                    iconRes = if (searchOpen) R.drawable.ic_town_close else R.drawable.ic_town_search,
                    contentDescription = stringResource(R.string.rooms_search_a11y),
                    onClick = {
                        haptics?.tick()
                        searchOpen = !searchOpen
                        if (!searchOpen) {
                            searchQuery = ""
                            focusManager.clearFocus()
                        }
                    },
                )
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
                        .height(40.dp)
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
                            cursorBrush = SolidColor(colors.ink),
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

            // Shared underline filter tabs (ALL / UNREAD / WORKING / DIRECT / GROUPS)
            TownUnderlineTabs(
                tabs = filterTabs,
                selectedKey = filter.name,
                onSelect = { key ->
                    filter = RoomsFilter.entries.firstOrNull { it.name == key } ?: RoomsFilter.ALL
                },
            )

            // Quiet single-line catch-up whisper row with explicit 44dp Mark All Read + Undo toast
            if (unreadCount > 0 && filter == RoomsFilter.ALL && searchQuery.isBlank()) {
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
                                filter = RoomsFilter.UNREAD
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
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(bottom = if (topPending != null) 74.dp else 16.dp),
                ) {
                    if (visibleRooms.isEmpty()) {
                        item(key = "rooms_empty_state") {
                            Box(
                                modifier = Modifier
                                    .fillParentMaxSize()
                                    .padding(32.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                if (searchQuery.isNotBlank()) {
                                    Column(
                                        horizontalAlignment = Alignment.CenterHorizontally,
                                        verticalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        Text(
                                            text = stringResource(R.string.rooms_search_empty),
                                            style = TownTheme.typography.meta,
                                            color = colors.inkMuted,
                                            textAlign = TextAlign.Center,
                                        )
                                        TownSecondaryButton(
                                            label = stringResource(R.string.rooms_search_clear),
                                            onClick = { searchQuery = "" },
                                        )
                                        TownSecondaryButton(
                                            label = stringResource(R.string.search_everywhere),
                                            leadingIconRes = R.drawable.ic_town_search,
                                            onClick = { onOpenGlobalSearch(searchQuery) },
                                        )
                                    }
                                } else {
                                    Text(
                                        text = stringResource(R.string.rooms_empty),
                                        style = TownTheme.typography.meta,
                                        color = colors.inkMuted,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }
                        }
                    } else {
                        itemsIndexed(
                            items = visibleRooms,
                            key = { _, item -> item.id },
                        ) { index, room ->
                            val isWorking = scope.workingRoomIds[room.id] == true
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
                                    justNowLabel = justNowLabel,
                                    onClick = { onOpenRoom(room.id) },
                                    onLongClick = { latestRoom ->
                                        haptics?.confirm()
                                        actionsTarget = latestRoom
                                    },
                                    onTogglePin = { latestRoom -> togglePinWithToast(latestRoom) },
                                    onToggleUnread = { latestRoom -> toggleUnreadWithToast(latestRoom) },
                                    onParticipation = { latestRoom -> requestParticipationChange(latestRoom) },
                                )

                                if (index < visibleRooms.lastIndex) {
                                    TownHairline(startInset = TownTheme.spacing.roomDividerInset)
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

    actionsTarget?.let { target ->
        // Act on the freshest copy so the sheet reflects SSE updates while open.
        val latest = scope.rooms.firstOrNull { it.id == target.id } ?: target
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
        )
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
                deep -> if (room.isLeft) colors.ok else colors.danger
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
                            deep -> R.drawable.ic_town_archive
                            isUnread -> R.drawable.ic_town_check
                            else -> R.drawable.ic_town_rooms
                        },
                        contentDescription = null,
                        size = 16.dp,
                        tint = Color.White,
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
                        color = Color.White,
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
    justNowLabel: String,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val hasUnread = room.unreadMessageCount > 0L
    val previewText = when {
        isWorking && room.latestMessage == null -> stringResource(R.string.rooms_status_working)
        room.latestMessage != null -> {
            val author = room.latestMessage.author.displayName
            val body = room.latestMessage.rawMessage
            if (room.isGroup && author.isNotBlank()) "$author: $body" else body
        }
        else -> ""
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(colors.canvasFlush)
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
            cutoutColor = colors.canvasFlush,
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
                    val urgent = presence == AvatarPresence.WARNING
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
                            color = if (urgent) Color.White else colors.onPrimary,
                        )
                    }
                }
            }
        }
    }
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
    val requesterName = decision.card.requester.displayName.ifBlank { decision.roomName }
    val summary = decision.card.extractedCommand() ?: decision.card.title
    val shape = RoundedCornerShape(14.dp)

    Row(
        modifier = modifier
            .fillMaxWidth()
            .shadow(
                elevation = if (colors.isDark) 10.dp else 5.dp,
                shape = shape,
                ambientColor = Color.Black.copy(alpha = 0.08f),
                spotColor = Color.Black.copy(alpha = 0.08f),
            )
            .clip(shape)
            .background(colors.surface)
            .border(0.5.dp, colors.borderHairline, shape)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(start = 8.dp, end = 10.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        TownAgentAvatar(
            resolved = actorAvatars[decision.card.requester.id],
            fallbackSeed = decision.card.requester.id.ifBlank { requesterName },
            contentDescription = requesterName,
            size = 26.dp,
            cornerRadius = 7.dp,
            presence = AvatarPresence.WARNING,
            cutoutColor = colors.surface,
        )
        Text(
            text = stringResource(R.string.rooms_approval_waiting, requesterName, summary),
            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (pendingCount > 0) {
            Box(
                modifier = Modifier
                    .clip(CircleShape)
                    .background(colors.warnSoft)
                    .padding(horizontal = 7.dp, vertical = 2.dp),
            ) {
                Text(
                    text = pendingCount.toString(),
                    style = TownTheme.typography.badge.tabular(),
                    color = colors.warnText,
                )
            }
        }
        TownIcon(
            resId = R.drawable.ic_town_chevron_right,
            contentDescription = null,
            size = 15.dp,
            tint = colors.inkSubtle,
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

@Preview(showBackground = true, widthDp = 390, heightDp = 844)
@Composable
private fun RoomsScreenPreview() {
    val seed = LingerAppViewModel.seedPreviewState(osDark = false)
    TownTheme(darkTheme = false) {
        RoomsScreen(
            hostName = "Studio Mac",
            online = true,
            isDemo = true,
            isRefreshing = false,
            scope = seed.roomsScope,
            onRefresh = {},
            onOpenRoom = {},
            onTogglePin = { _, _ -> },
            onToggleUnread = {},
            onRestoreUnread = { _, _ -> },
            onMarkAllRead = {},
            onRestoreAllUnread = {},
            onCreateRoom = { _, _ -> },
            onSetParticipation = { _, _ -> },
            onOpenGlobalSearch = {},
            onOpenLiveApprovals = {},
            onOpenHostConnect = {},
            onShowToast = { _, _, _ -> },
        )
    }
}

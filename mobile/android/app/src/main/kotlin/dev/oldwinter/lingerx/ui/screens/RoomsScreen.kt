package dev.oldwinter.lingerx.ui.screens

import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.PendingDecisionDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoomsScopeDto
import dev.oldwinter.lingerx.ui.components.AvatarPresence
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownRoomAvatar
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

private enum class RoomsFilter(@StringRes val labelRes: Int) {
    ALL(R.string.rooms_filter_all),
    UNREAD(R.string.rooms_filter_unread),
    WORKING(R.string.rooms_filter_working),
    DIRECT(R.string.rooms_filter_direct),
    GROUPS(R.string.rooms_filter_groups),
}

/**
 * Locked Hybrid v2 Rooms screen (Arm A + Arm B):
 * Full-bleed warm-paper LazyColumn with 0.5dp text-edge inset hairlines, inline expandable
 * search, underline text-only filter tabs, single quiet catch-up whisper row, real .webp
 * animal avatars, native SwipeToDismissBox pin/read actions, and a floating ambient
 * pending-approval whisper bar right above the bottom tab bar.
 */
@Composable
fun RoomsScreen(
    hostName: String,
    online: Boolean,
    scope: RoomsScopeDto,
    onOpenRoom: (String) -> Unit,
    onTogglePin: (roomId: String, pinned: Boolean) -> Unit,
    onMarkRead: (String) -> Unit,
    onMarkAllRead: () -> Unit,
    onCreateRoom: (name: String, description: String) -> Unit,
    onOpenLiveApprovals: () -> Unit,
    onOpenHostConnect: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var filter by remember { mutableStateOf(RoomsFilter.ALL) }
    var searchOpen by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }
    var showCreateDialog by remember { mutableStateOf(false) }

    val pendingRoomIds = remember(scope.pendingDecisions) {
        scope.pendingDecisions.map { it.roomId }.toSet()
    }
    val unreadCount = remember(scope.rooms) { scope.rooms.count { it.unreadMessageCount > 0L } }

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
            .sortedWith(
                compareByDescending<RoomListItemDto> { it.isPinned }
                    .thenByDescending { it.unreadMessageCount > 0L },
            )
    }

    val topPending = scope.pendingDecisions.firstOrNull()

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
            // Airy root header: title + quiet online dot + search & compose icons
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 16.dp, end = 6.dp, top = 8.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClick = onOpenHostConnect,
                        ),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = stringResource(R.string.rooms_title),
                        style = TownTheme.typography.rootHeader,
                        color = colors.ink,
                    )
                    if (hostName.isNotBlank()) {
                        Box(
                            modifier = Modifier
                                .size(6.5.dp)
                                .clip(CircleShape)
                                .background(if (online) colors.successDot else colors.inkSubtle),
                        )
                    }
                }

                TownCompactIconButton(
                    iconRes = if (searchOpen) R.drawable.ic_town_close else R.drawable.ic_town_search,
                    contentDescription = stringResource(R.string.rooms_search_a11y),
                    onClick = {
                        searchOpen = !searchOpen
                        if (!searchOpen) searchQuery = ""
                    },
                )
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_compose,
                    contentDescription = stringResource(R.string.rooms_compose_a11y),
                    onClick = { showCreateDialog = true },
                )
            }

            // Inline expandable search field (not permanently glued above the list)
            AnimatedVisibility(visible = searchOpen) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 6.dp)
                        .height(38.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.muted)
                        .padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_search,
                        contentDescription = null,
                        size = 16.dp,
                        tint = colors.inkMuted,
                    )
                    Box(modifier = Modifier.weight(1f)) {
                        if (searchQuery.isEmpty()) {
                            Text(
                                text = stringResource(R.string.rooms_search_a11y),
                                style = TownTheme.typography.meta,
                                color = colors.inkSubtle,
                            )
                        }
                        BasicTextField(
                            value = searchQuery,
                            onValueChange = { searchQuery = it },
                            singleLine = true,
                            textStyle = TownTheme.typography.body.copy(color = colors.ink, fontSize = 14.sp),
                            cursorBrush = SolidColor(colors.ink),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }

            // Underline text-only filter tabs (matches Web underline-tabs.tsx)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(18.dp),
            ) {
                RoomsFilter.entries.forEach { tab ->
                    val selected = tab == filter
                    val suffix = if (tab == RoomsFilter.UNREAD && unreadCount > 0) " $unreadCount" else ""
                    Column(
                        modifier = Modifier
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                                role = Role.Tab,
                                onClick = { filter = tab },
                            )
                            .padding(top = 6.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(
                            text = stringResource(tab.labelRes) + suffix,
                            style = TownTheme.typography.button.tabular().copy(
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                fontSize = 13.5.sp,
                            ),
                            color = if (selected) colors.ink else colors.inkMuted,
                            maxLines = 1,
                        )
                        Spacer(Modifier.height(7.dp))
                        Box(
                            modifier = Modifier
                                .width(22.dp)
                                .height(2.dp)
                                .clip(CircleShape)
                                .background(if (selected) colors.ink else Color.Transparent),
                        )
                    }
                }
            }
            TownHairline(color = colors.borderHairline)

            // Quiet single-line catch-up whisper (zero duplicated left/right label)
            if (unreadCount > 0 && filter == RoomsFilter.ALL && searchQuery.isBlank()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable(role = Role.Button) { filter = RoomsFilter.UNREAD }
                        .padding(horizontal = 16.dp, vertical = 10.dp),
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
                        text = "$unreadCount · ${stringResource(R.string.rooms_filter_unread)}",
                        style = TownTheme.typography.meta.tabular(),
                        color = colors.inkSecondary,
                        modifier = Modifier.weight(1f),
                    )
                    Text(
                        text = stringResource(R.string.rooms_catch_up_action),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                        modifier = Modifier.clickable(role = Role.Button, onClick = onMarkAllRead),
                    )
                    TownIcon(
                        resId = R.drawable.ic_town_chevron_right,
                        contentDescription = null,
                        size = 14.dp,
                        tint = colors.inkSubtle,
                    )
                }
                TownHairline(color = colors.dividerInset)
            }

            if (visibleRooms.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(32.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(R.string.rooms_empty),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(bottom = if (topPending != null) 74.dp else 16.dp),
                ) {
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

                        SwipeableRoomRow(
                            room = room,
                            actorAvatars = scope.actorAvatars,
                            presence = presence,
                            isWorking = isWorking,
                            onClick = { onOpenRoom(room.id) },
                            onTogglePin = { onTogglePin(room.id, !room.isPinned) },
                            onMarkRead = { onMarkRead(room.id) },
                        )

                        if (index < visibleRooms.lastIndex) {
                            TownHairline(startInset = TownTheme.spacing.roomDividerInset)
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
                onClick = onOpenLiveApprovals,
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            )
        }
    }

    if (showCreateDialog) {
        CreateRoomDialog(
            onDismiss = { showCreateDialog = false },
            onConfirm = { name, desc ->
                showCreateDialog = false
                onCreateRoom(name, desc)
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
    onClick: () -> Unit,
    onTogglePin: () -> Unit,
    onMarkRead: () -> Unit,
) {
    val colors = TownTheme.colors
    val dismissState = rememberSwipeToDismissBoxState(
        confirmValueChange = { value ->
            when (value) {
                SwipeToDismissBoxValue.StartToEnd -> {
                    onTogglePin()
                    false
                }
                SwipeToDismissBoxValue.EndToStart -> {
                    onMarkRead()
                    false
                }
                SwipeToDismissBoxValue.Settled -> false
            }
        },
    )

    SwipeToDismissBox(
        state = dismissState,
        backgroundContent = {
            val direction = dismissState.dismissDirection
            val isStart = direction == SwipeToDismissBoxValue.StartToEnd
            val bg = when (direction) {
                SwipeToDismissBoxValue.StartToEnd -> colors.swipePin
                SwipeToDismissBoxValue.EndToStart -> colors.swipeRead
                SwipeToDismissBoxValue.Settled -> colors.muted
            }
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
                        resId = if (isStart) R.drawable.ic_town_pin else R.drawable.ic_town_check,
                        contentDescription = null,
                        size = 16.dp,
                        tint = Color.White,
                    )
                    Text(
                        text = if (isStart) {
                            stringResource(if (room.isPinned) R.string.rooms_swipe_unpin else R.string.rooms_swipe_pin)
                        } else {
                            stringResource(R.string.rooms_swipe_read)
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
            onClick = onClick,
        )
    }
}

@Composable
private fun FlushRoomRow(
    room: RoomListItemDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    presence: AvatarPresence,
    isWorking: Boolean,
    onClick: () -> Unit,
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
            .clickable(role = Role.Button, onClick = onClick)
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
                    text = formatCompactTimestamp(room.latestMessage?.createdAt ?: room.updatedAt),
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
private fun CreateRoomDialog(
    onDismiss: () -> Unit,
    onConfirm: (name: String, description: String) -> Unit,
) {
    var name by remember { mutableStateOf("") }
    var description by remember { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.rooms_compose_a11y), style = TownTheme.typography.cardTitle) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("Room name") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = description,
                    onValueChange = { description = it },
                    label = { Text("Topic (optional)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        },
        confirmButton = {
            Button(
                onClick = { onConfirm(name, description) },
                enabled = name.isNotBlank(),
                colors = ButtonDefaults.buttonColors(
                    containerColor = TownTheme.colors.ink,
                    contentColor = TownTheme.colors.onPrimary,
                ),
            ) {
                Text("Create")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
    )
}

@Preview(showBackground = true, widthDp = 390, heightDp = 844)
@Composable
private fun RoomsScreenPreview() {
    val seed = LingerAppViewModel.seedPreviewState(osDark = false)
    TownTheme(darkTheme = false) {
        RoomsScreen(
            hostName = "Studio Mac",
            online = true,
            scope = seed.roomsScope,
            onOpenRoom = {},
            onTogglePin = { _, _ -> },
            onMarkRead = {},
            onMarkAllRead = {},
            onCreateRoom = { _, _ -> },
            onOpenLiveApprovals = {},
            onOpenHostConnect = {},
        )
    }
}

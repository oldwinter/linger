package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.*
import dev.oldwinter.lingerx.ui.components.*
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

private enum class SessionFilter(val label: Int) {
    ALL(R.string.bot_all), UNREAD(R.string.bot_unread), WAITING(R.string.bot_waiting), WORKING(R.string.bot_working),
}

@Composable
internal fun ColumnScope.SessionList(state: LingerUiState, vm: LingerAppViewModel, create: () -> Unit) {
    val colors = TownTheme.colors
    val index = LocalBotWorkspace.current
    var query by rememberSaveable { mutableStateOf("") }
    var segment by rememberSaveable { mutableIntStateOf(0) }
    var showFilter by remember { mutableStateOf(false) }
    var filter by rememberSaveable { mutableStateOf(SessionFilter.ALL) }
    val listState = rememberSaveable(segment, filter, query, saver = LazyListState.Saver) { LazyListState() }
    BotSegments(listOf(R.string.bot_sessions, R.string.bot_workspace), segment) { segment = it }
    val pending = index.requests.mapTo(mutableSetOf()) { it.roomId }
    val complete = state.workItems.filter { it.category == "task" && !it.roomId.isNullOrEmpty() }
        .groupBy { it.roomId }.filterValues { tasks -> tasks.all { it.isDone } }.keys
    val matches = index.rooms.filter { room ->
        (segment == 0 || room.isGroup && room.parentRoomId.isNullOrBlank() && room.sideChatOfRoomId.isNullOrBlank()) &&
            when (filter) {
                SessionFilter.ALL -> true
                SessionFilter.UNREAD -> room.unreadMessageCount > 0
                SessionFilter.WAITING -> room.id in pending
                SessionFilter.WORKING -> room.id in index.working
            } && (room.title().contains(query.trim(), true) || room.summary().contains(query.trim(), true) ||
                room.memberPreview.any { it.displayName.contains(query.trim(), true) })
    }.groupBy { room ->
        when (room.id) {
            in pending -> R.string.bot_waiting
            in index.working -> R.string.bot_working
            in complete -> R.string.bot_done
            else -> R.string.bot_other
        }
    }
    var collapsed by rememberSaveable(segment, filter, query) { mutableStateOf(emptyList<Int>()) }
    var expanded by rememberSaveable(segment, filter) { mutableStateOf(emptyList<Int>()) }
    LazyColumn(Modifier.weight(1f), state = listState) {
        if (matches.isEmpty()) item { BotEmpty(if (index.rooms.isEmpty()) R.string.bot_no_sessions else R.string.bot_no_results) }
        listOf(R.string.bot_waiting, R.string.bot_working, R.string.bot_done, R.string.bot_other).forEach { group ->
            val rooms = matches[group] ?: return@forEach
            val open = group !in collapsed
            val all = group in expanded || query.isNotBlank()
            item("section:$group") {
                BotSection(stringResource(group), rooms.size, open, total = group == R.string.bot_waiting) {
                    collapsed = if (open) collapsed + group else collapsed - group
                }
            }
            if (open) {
                val visibleRooms = if (all) rooms else rooms.take(3)
                itemsIndexed(visibleRooms, key = { _, it -> it.id }) { idx, room ->
                    SessionRow(room, group) { vm.openRoom(room.id) }
                    if (idx < visibleRooms.lastIndex) {
                        TownHairline(startInset = TownTheme.spacing.rowDividerWellInset)
                    }
                }
                if (query.isBlank()) item {
                    BotExpand(rooms.size, all) { expanded = if (all) expanded - group else expanded + group }
                }
            }
        }
    }
    TownHairline(color = colors.dividerInset)
    val filterBorderWidth = if (colors.isDark) 0.75.dp else TownTheme.spacing.hairline
    Row(
        Modifier
            .fillMaxWidth()
            .background(colors.canvasFlush)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val selection = stringResource(filter.label)
        val filterActive = filter != SessionFilter.ALL
        BotButton(
            icon = R.drawable.ic_town_filters,
            label = R.string.bot_filter,
            modifier = Modifier
                .clip(CircleShape)
                .background(if (filterActive) colors.needsYouBg else colors.composerSurface)
                .border(
                    width = filterBorderWidth,
                    color = if (filterActive) colors.needsYouBorder else colors.composerBorder,
                    shape = CircleShape,
                )
                .semantics { stateDescription = selection },
        ) { showFilter = true }
        BotSearch(query, R.string.bot_search_sessions) { query = it }
        BotButton(R.drawable.ic_town_plus, R.string.bot_new_session, true, action = create)
    }
    if (showFilter) TownModalSheet({ showFilter = false }, title = stringResource(R.string.bot_filter)) {
        SessionFilter.entries.forEach { option ->
            BotRow(stringResource(option.label), trailing = {
                if (filter == option) TownIcon(R.drawable.ic_town_check, null, tint = colors.ink)
            }) {
                filter = option
                showFilter = false
            }
        }
    }
}

@Composable
internal fun SessionRow(room: RoomListItemDto, group: Int, click: () -> Unit) {
    val colors = TownTheme.colors
    val index = LocalBotWorkspace.current
    val actor = index.byId[room.directPeer?.id] ?: index.byId[room.latestMessage?.author?.id]
    val status = stringResource(group)
    val unread = stringResource(R.string.bot_unread)
    val isWaiting = group == R.string.bot_waiting
    val isWorking = group == R.string.bot_working
    val hasUnread = room.unreadMessageCount > 0L
    BotRow(
        title = room.title(),
        subtitle = stripMarkdownPreview(room.summary()),
        time = room.timestamp(),
        boldTitle = hasUnread || isWaiting,
        modifier = Modifier.semantics { stateDescription = if (hasUnread) "$status · $unread" else status },
        leading = {
            Box(Modifier.size(TownTheme.spacing.rowIconWell), contentAlignment = Alignment.Center) {
                if (actor != null) {
                    BotFace(actor.id, 40.dp, ring = isWaiting || isWorking, progress = isWorking)
                } else {
                    TownRoomAvatar(room, index.avatars, 40.dp)
                }
                if (group == R.string.bot_done) {
                    Box(
                        Modifier
                            .align(Alignment.BottomEnd)
                            .size(15.dp)
                            .clip(CircleShape)
                            .background(colors.canvasFlush)
                            .padding(1.5.dp)
                            .clip(CircleShape)
                            .background(colors.successSoft),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownIcon(R.drawable.ic_town_check, null, 9.dp, colors.successText)
                    }
                }
            }
        },
        trailing = if (hasUnread) {
            {
                if (isWaiting) {
                    BotNeedsYouPill(count = room.unreadMessageCount.coerceAtMost(99).toInt())
                } else {
                    Box(
                        Modifier
                            .defaultMinSize(minWidth = 20.dp, minHeight = 19.dp)
                            .clip(CircleShape)
                            .background(colors.ink)
                            .padding(horizontal = 6.dp, vertical = 1.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        androidx.compose.material3.Text(
                            text = room.unreadMessageCount.coerceAtMost(99).toString(),
                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                            color = colors.onPrimary,
                            maxLines = 1,
                        )
                    }
                }
            }
        } else null,
        click = click,
    )
}

@Composable
internal fun ColumnScope.ActivityList(state: LingerUiState, vm: LingerAppViewModel) {
    val index = LocalBotWorkspace.current
    val colors = TownTheme.colors
    var unreadOnly by rememberSaveable { mutableStateOf(false) }
    val events = index.activity.filter { !unreadOnly || it.unread }
    Box(Modifier.weight(1f).fillMaxWidth()) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 85.dp)) {
            if (events.isEmpty()) item { BotEmpty(if (unreadOnly) R.string.bot_no_unread else R.string.bot_no_activity) }
            itemsIndexed(events, key = { _, it -> "${it.source.roomId}:${it.source.messageId}" }) { idx, event ->
                val label = stringResource(R.string.bot_unread)
                val rowInteraction = remember { MutableInteractionSource() }
                val rowPressedBg = rememberRowPressBackground(rowInteraction)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 56.dp)
                        .background(rowPressedBg)
                        .clickable(
                            interactionSource = rowInteraction,
                            indication = null,
                            role = Role.Button,
                        ) {
                            if (!state.core.demoMode && !state.canUseBotOperations()) {
                                vm.openRoom(event.room.id, focusMessageId = event.source.messageId, sourceTab = RootTab.ACTIVITY)
                            } else vm.openSource(event.source, state)
                        }
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    if (event.authorId in index.byId) BotFace(event.authorId, 40.dp, false)
                    else TownRoomAvatar(event.room, index.avatars, 40.dp)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            androidx.compose.material3.Text(
                                text = event.authorName.ifBlank { event.room.title() },
                                style = TownTheme.typography.rowTitle.copy(
                                    fontWeight = if (event.unread) FontWeight.SemiBold else FontWeight.Medium,
                                ),
                                color = colors.ink,
                                maxLines = 1,
                                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            if (event.unread) {
                                Box(
                                    Modifier
                                        .size(7.dp)
                                        .clip(CircleShape)
                                        .background(colors.needsYouInk)
                                        .semantics { contentDescription = label },
                                )
                            }
                            androidx.compose.material3.Text(
                                text = formatCompactTimestamp(event.timestamp),
                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                                maxLines = 1,
                            )
                        }
                        if (event.summary.isNotBlank()) {
                            androidx.compose.material3.Text(
                                text = stripMarkdownPreview(event.summary),
                                style = TownTheme.typography.meta.copy(lineHeight = 18.sp),
                                color = colors.inkSecondary,
                                maxLines = 2,
                                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                            )
                        }
                        androidx.compose.material3.Text(
                            text = event.room.title(),
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                            maxLines = 1,
                            overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                        )
                    }
                }
                if (idx < events.lastIndex) {
                    TownHairline(startInset = TownTheme.spacing.rowDividerWellInset)
                }
            }
        }
        Row(
            Modifier
                .align(Alignment.BottomEnd)
                .padding(16.dp)
                .heightIn(min = TownTheme.spacing.touchTarget)
                .clip(CircleShape)
                .background(if (unreadOnly) colors.ink else colors.surfaceElevated)
                .border(
                    width = if (colors.isDark) 0.75.dp else TownTheme.spacing.hairline,
                    color = if (unreadOnly) colors.ink else colors.borderStrong,
                    shape = CircleShape,
                )
                .semantics { selected = unreadOnly }
                .clickable(role = Role.Button) { unreadOnly = !unreadOnly }
                .padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            TownIcon(R.drawable.ic_town_filters, null, 17.dp, if (unreadOnly) colors.onPrimary else colors.ink)
            androidx.compose.material3.Text(
                text = stringResource(R.string.bot_unread),
                style = TownTheme.typography.button,
                color = if (unreadOnly) colors.onPrimary else colors.ink,
                maxLines = 1,
            )
        }
    }
}

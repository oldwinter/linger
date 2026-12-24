package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.*
import dev.oldwinter.lingerx.ui.components.*
import dev.oldwinter.lingerx.ui.theme.TownTheme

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
                BotSection(stringResource(group), rooms.size, open) {
                    collapsed = if (open) collapsed + group else collapsed - group
                }
            }
            if (open) {
                items(if (all) rooms else rooms.take(3), key = { it.id }) { room ->
                    SessionRow(room, group) { vm.openRoom(room.id) }
                }
                if (query.isBlank()) item {
                    BotExpand(rooms.size, all) { expanded = if (all) expanded - group else expanded + group }
                }
            }
        }
    }
    Row(Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
        horizontalArrangement = Arrangement.spacedBy(7.dp), verticalAlignment = Alignment.CenterVertically) {
        val selection = stringResource(filter.label)
        BotButton(R.drawable.ic_town_filters, R.string.bot_filter, modifier = Modifier
            .background(if (filter == SessionFilter.ALL) colors.muted else colors.info.copy(alpha = .25f), CircleShape)
            .semantics { stateDescription = selection }) { showFilter = true }
        BotSearch(query, R.string.bot_search_sessions) { query = it }
        BotButton(R.drawable.ic_town_plus, R.string.bot_new_session, true, action = create)
    }
    if (showFilter) TownModalSheet({ showFilter = false }, title = stringResource(R.string.bot_filter)) {
        SessionFilter.entries.forEach { option ->
            BotRow(stringResource(option.label), trailing = {
                if (filter == option) TownIcon(R.drawable.ic_town_check, null, tint = colors.info)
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
    BotRow(room.title(), room.summary(), room.timestamp(),
        modifier = Modifier.semantics { stateDescription = if (room.unreadMessageCount > 0) "$status · $unread" else status },
        leading = {
            Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) {
                when (group) {
                    R.string.bot_waiting -> BotText("?", size = 19, color = requestOrange, weight = FontWeight.Bold)
                    R.string.bot_working -> Canvas(Modifier.size(15.dp)) {
                        drawArc(colors.warnText, -90f, 290f, false, style = Stroke(2.dp.toPx()))
                    }
                    R.string.bot_done -> TownIcon(R.drawable.ic_town_check, null, 17.dp, colors.successText)
                    else -> Box(Modifier.size(10.dp).border(1.dp, colors.inkSubtle, CircleShape))
                }
            }
        },
        trailing = {
            if (room.unreadMessageCount > 0) BotText(room.unreadMessageCount.toString(), size = 13, color = requestOrange)
            if (actor != null) BotFace(actor.id, 26.dp, false) else TownRoomAvatar(room, index.avatars, 27.dp)
        }, click = click)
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
            items(events, key = { "${it.source.roomId}:${it.source.messageId}" }) { event ->
                val label = stringResource(R.string.bot_unread)
                Row(Modifier.fillMaxWidth().clickable {
                    if (!state.core.demoMode && !state.canUseBotOperations()) {
                        vm.openRoom(event.room.id, focusMessageId = event.source.messageId, sourceTab = RootTab.ACTIVITY)
                    } else vm.openSource(event.source, state)
                }
                    .padding(start = 14.dp, end = 16.dp, top = 13.dp, bottom = 13.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (event.authorId in index.byId) BotFace(event.authorId, 41.dp, false)
                    else TownRoomAvatar(event.room, index.avatars, 41.dp)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            BotText(event.authorName.ifBlank { event.room.title() }, Modifier.weight(1f),
                                16, weight = FontWeight.SemiBold)
                            if (event.unread) Box(Modifier.size(8.dp).background(requestOrange, CircleShape)
                                .semantics { contentDescription = label })
                            BotText(formatCompactTimestamp(event.timestamp), Modifier.widthIn(max = 78.dp), 12, colors.inkMuted)
                        }
                        if (event.summary.isNotBlank()) BotText(event.summary, size = 15, color = colors.inkSecondary, lines = 2)
                        BotText(event.room.title(), size = 13, color = colors.inkMuted)
                    }
                }
                TownHairline(startInset = 67.dp)
            }
        }
        Row(Modifier.align(Alignment.BottomEnd).padding(16.dp).heightIn(min = 48.dp)
            .clip(CircleShape).background(if (unreadOnly) actionBlue else colors.muted)
            .semantics { selected = unreadOnly }.clickable(role = Role.Button) { unreadOnly = !unreadOnly }
            .padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp)) {
            TownIcon(R.drawable.ic_town_filters, null, 18.dp, if (unreadOnly) Color.White else colors.ink)
            BotText(stringResource(R.string.bot_unread), size = 14, color = if (unreadOnly) Color.White else colors.ink)
        }
    }
}

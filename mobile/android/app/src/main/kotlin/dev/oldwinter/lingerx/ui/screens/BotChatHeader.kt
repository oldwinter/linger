package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.*
import dev.oldwinter.lingerx.ui.components.*
import dev.oldwinter.lingerx.ui.theme.TownTheme

// Closing a tab only changes this view's list. It never mutates a room, run, or draft.
internal val LocalClosedTabs = staticCompositionLocalOf<MutableMap<String, Set<String>>> { mutableStateMapOf() }

@Composable
internal fun BotChatHeader(
    state: LingerUiState, vm: LingerAppViewModel, detail: RoomDetailScopeDto,
    showBack: Boolean, options: () -> Unit,
) {
    val index = LocalBotWorkspace.current
    val route = (state.route as? AppRoute.RoomChat)?.takeIf { it.roomId == detail.roomId }
    val room = index.rooms.singleOrNull { it.id == detail.roomId }
    val who = index.byId[route?.botId]?.takeIf { candidate -> candidate.rooms.any { it.id == detail.roomId } }
        ?: index.botFor(detail.roomId, route?.focusMessageId)
    val peer = who?.takeIf { room != null }
    val rooms = peer?.rooms ?: listOfNotNull(room)
    val colors = TownTheme.colors
    val closed = LocalClosedTabs.current
    val key = peer?.id.orEmpty()
    val hidden = closed[key].orEmpty() - detail.roomId
    val tabs = rooms.filterNot { it.id in hidden }
    var drawer by remember { mutableStateOf(false) }
    var profile by remember { mutableStateOf(false) }
    var create by remember { mutableStateOf(false) }
    var restoreFocus by remember { mutableStateOf(false) }
    val focus = remember { FocusRequester() }
    val status = stringResource(when {
        state.core.demoMode -> R.string.bot_preview
        !state.core.online || !state.core.isConnected -> R.string.bot_offline
        detail.roomId in index.working -> R.string.bot_working
        else -> R.string.bot_online
    })
    val title = room?.title() ?: detail.room?.title() ?: stringResource(R.string.chat_actions_thread_title)
    val subtitle = listOfNotNull(title.takeIf { peer != null && title != peer.name }, status).joinToString(" · ")
    LaunchedEffect(key, detail.roomId) { if (detail.roomId in closed[key].orEmpty()) closed[key] = hidden }
    LaunchedEffect(drawer, profile, create) {
        if (restoreFocus && !drawer && !profile && !create) {
            withFrameNanos { }
            focus.requestFocus()
            restoreFocus = false
        }
    }
    Row(Modifier.fillMaxWidth().statusBarsPadding().heightIn(min = 58.dp).padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically) {
        if (showBack) BotButton(R.drawable.ic_town_back, R.string.chat_back_a11y) { vm.navigateBack() }
        BotButton(R.drawable.ic_town_more_horiz, R.string.chat_more_a11y, action = options)
        Column(Modifier.weight(1f).heightIn(min = 48.dp).clickable(role = Role.Button) {
            if (peer == null) vm.openRoomInspector(detail.roomId) else profile = true
        }.padding(horizontal = 3.dp), horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center) {
            BotText(peer?.name ?: title, size = 17, weight = FontWeight.SemiBold)
            BotText(subtitle, size = 13, color = colors.inkMuted)
        }
        if (showBack) Spacer(Modifier.width(48.dp))
        if (tabs.isNotEmpty()) {
            val label = stringResource(R.string.bot_open_sessions, tabs.size)
            Box(Modifier.size(48.dp).focusRequester(focus).clip(CircleShape)
                .clickable(role = Role.Button) { restoreFocus = true; drawer = true }
                .semantics { contentDescription = label },
                contentAlignment = Alignment.Center) {
                Box(Modifier.sizeIn(minWidth = 24.dp, minHeight = 24.dp)
                    .border(1.6.dp, colors.ink, RoundedCornerShape(7.dp)).padding(horizontal = 4.dp),
                    contentAlignment = Alignment.Center) { BotText(tabs.size.toString(), size = 13, weight = FontWeight.Bold) }
            }
        }
    }
    if (profile && peer != null) {
        BotDetail(peer, state, vm) { profile = false }
    } else if (drawer && tabs.isNotEmpty()) {
        fun switch(target: RoomListItemDto) {
            drawer = false
            if (target.id != detail.roomId) vm.openRoom(target.id, botId = peer?.id)
        }
        val hiddenCount = rooms.size - tabs.size
        SessionDrawer(peer, title, status, tabs, detail.roomId, hiddenCount, dismiss = { drawer = false },
            tasks = { drawer = false; profile = true }, switch = ::switch, restore = { closed.remove(key) },
            create = { drawer = false; create = true },
            close = { tab ->
                closed[key] = hidden + tab.id
                if (tab.id == detail.roomId) tabs.firstOrNull { it.id != tab.id }?.let { switch(it) }
            })
    }
    if (create) CreateRoomSheet({ create = false }) { name, description ->
        create = false
        vm.createRoom(name, description, peer, state)
    }
}

@Composable
private fun SessionDrawer(
    bot: BotProfile?, title: String, status: String, tabs: List<RoomListItemDto>, current: String,
    hiddenCount: Int, dismiss: () -> Unit, tasks: () -> Unit, switch: (RoomListItemDto) -> Unit,
    restore: () -> Unit, create: () -> Unit, close: (RoomListItemDto) -> Unit,
) {
    val colors = TownTheme.colors
    val index = LocalBotWorkspace.current
    val panelTitle = stringResource(R.string.bot_sessions)
    Dialog(onDismissRequest = dismiss, properties = DialogProperties(usePlatformDefaultWidth = false,
        decorFitsSystemWindows = false, dismissOnBackPress = true)) {
        Row(Modifier.fillMaxSize()) {
            Spacer(Modifier.fillMaxHeight().weight(.18f).clickable(onClick = dismiss))
            Column(Modifier.fillMaxHeight().weight(.82f).background(colors.canvasChat)
                .windowInsetsPadding(WindowInsets.safeDrawing).semantics { paneTitle = panelTitle }) {
                BotRow(bot?.name ?: title, status, leading = { if (bot != null) BotFace(bot.id, 44.dp) },
                    trailing = { BotButton(R.drawable.ic_town_close, R.string.chat_back_a11y, action = dismiss) })
                if (bot != null) BotRow(stringResource(R.string.bot_tasks), leading = { TownIcon(R.drawable.ic_town_work, null) },
                    trailing = { TownIcon(R.drawable.ic_town_chevron_right, null, 16.dp, colors.inkMuted) }, click = tasks)
                TownHairline(color = colors.dividerInset)
                LazyColumn(Modifier.weight(1f)) {
                    listOf(true, false).forEach { active ->
                        val group = tabs.filter { (it.id in index.working) == active }
                        if (group.isEmpty()) return@forEach
                        item { BotSection(stringResource(if (active) R.string.bot_working else R.string.bot_other), group.size) }
                        items(group, key = { it.id }) { room ->
                            val currentTab = room.id == current
                            Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 2.dp)
                                .clip(RoundedCornerShape(13.dp))
                                .background(if (currentTab) colors.muted else Color.Transparent),
                                verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f).heightIn(min = 54.dp).semantics { selected = currentTab }
                                    .clickable { switch(room) }.padding(horizontal = 11.dp, vertical = 9.dp)) {
                                    BotText(room.title(), size = 15, weight = FontWeight.Medium)
                                    BotText(if (currentTab) stringResource(R.string.bot_current) else room.summary(),
                                        size = 13, color = colors.inkMuted)
                                }
                                if (tabs.size > 1) Box(Modifier.size(48.dp).clip(CircleShape)
                                    .clickable(role = Role.Button) { close(room) }, contentAlignment = Alignment.Center) {
                                    TownIcon(R.drawable.ic_town_close, stringResource(R.string.bot_close_tab, room.title()),
                                        16.dp, colors.inkMuted)
                                }
                            }
                        }
                    }
                    if (hiddenCount > 0) item { BotRow(stringResource(R.string.bot_restore, hiddenCount), click = restore) }
                }
                BotRow(stringResource(R.string.bot_new_session), leading = { TownIcon(R.drawable.ic_town_plus, null) },
                    click = create)
            }
        }
    }
}
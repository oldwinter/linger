package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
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
import dev.oldwinter.lingerx.ui.theme.tabular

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
    val who = if (route?.botId != null) {
        index.byId[route.botId]?.takeIf { candidate ->
            candidate.rooms.any { it.id == detail.roomId } ||
                detail.messages.any { it.id == route.focusMessageId && it.roomId == detail.roomId &&
                    room != null && it.sourceBotId(room.tenantId) == candidate.id }
        }
    } else index.botFor(detail.roomId, route?.focusMessageId)
    val peer = who?.takeIf { room != null }
    val rooms = (listOfNotNull(room) + peer?.rooms.orEmpty()).distinctBy { it.id }
    val colors = TownTheme.colors
    val closed = LocalClosedTabs.current
    val key = peer?.id.orEmpty()
    val hidden = closed[key].orEmpty() - detail.roomId
    val tabs = rooms.filterNot { it.id in hidden }
    var drawer by remember { mutableStateOf(false) }
    var profileId by rememberSaveable { mutableStateOf<String?>(null) }
    val profile = profileId != null && peer?.id == profileId
    LaunchedEffect(route, peer?.id) {
        if (route != null && peer?.id != profileId) profileId = null
    }
    var create by remember(state.canUseBotOperations()) { mutableStateOf(false) }
    var restoreFocus by remember { mutableStateOf(false) }
    val focus = remember { FocusRequester() }
    val status = stringResource(when {
        state.core.demoMode -> R.string.bot_preview
        !state.canUseBotOperations() -> R.string.bot_offline
        detail.roomId in index.working -> R.string.bot_working
        else -> R.string.bot_online
    })
    val title = (room ?: detail.room)?.title()?.takeIf { it.isNotBlank() }
        ?: stringResource(R.string.chat_actions_thread_title)
    val subtitle = listOfNotNull(title.takeIf { peer != null && title != peer.name }, status).joinToString(" · ")
    LaunchedEffect(key, detail.roomId) { if (detail.roomId in closed[key].orEmpty()) closed[key] = hidden }
    LaunchedEffect(drawer, profile, create) {
        if (restoreFocus && !drawer && !profile && !create) {
            withFrameNanos { }
            focus.requestFocus()
            restoreFocus = false
        }
    }
    val canWrite = state.canWriteRoom(detail.roomId)
    val leadingSlots = if (showBack) 1 else 0
    val trailingSlots = (if (canWrite) 1 else 0) + (if (tabs.isNotEmpty()) 1 else 0)
    val symmetricClearance = TownTheme.spacing.touchTarget * maxOf(leadingSlots, trailingSlots)
    val titleStartClearance = if (TownTheme.adaptive.isNarrowCover) TownTheme.spacing.touchTarget * leadingSlots else symmetricClearance
    val titleEndClearance = if (TownTheme.adaptive.isNarrowCover) TownTheme.spacing.touchTarget * trailingSlots else symmetricClearance
    Box(
        Modifier
            .fillMaxWidth()
            .background(colors.canvasChat)
            .statusBarsPadding()
            .heightIn(min = 56.dp)
            .padding(horizontal = 4.dp),
    ) {
        if (showBack) {
            BotButton(
                icon = R.drawable.ic_town_back,
                label = R.string.chat_back_a11y,
                modifier = Modifier.align(Alignment.CenterStart),
            ) { vm.navigateBack() }
        }
        Column(
            Modifier
                .align(Alignment.Center)
                .fillMaxWidth()
                .padding(start = titleStartClearance, end = titleEndClearance)
                .heightIn(min = TownTheme.spacing.touchTarget)
                .clickable(role = Role.Button) {
                    if (peer == null) vm.openRoomInspector(detail.roomId) else profileId = peer.id
                }
                .padding(horizontal = 4.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            androidx.compose.material3.Text(
                text = peer?.name ?: title,
                style = TownTheme.typography.subScreenTitle,
                color = colors.ink,
                maxLines = 1,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
            )
            androidx.compose.material3.Text(
                text = subtitle,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = 1,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
            )
        }
        if (canWrite || tabs.isNotEmpty()) {
            Row(
                modifier = Modifier.align(Alignment.CenterEnd),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (canWrite) {
                    BotButton(R.drawable.ic_town_more_horiz, R.string.chat_more_a11y, action = options)
                }
                if (tabs.isNotEmpty()) {
                    val label = stringResource(R.string.bot_open_sessions, tabs.size)
                    val badgeShape = RoundedCornerShape(7.dp)
                    Box(
                        Modifier
                            .size(TownTheme.spacing.touchTarget)
                            .focusRequester(focus)
                            .clip(CircleShape)
                            .clickable(role = Role.Button) { restoreFocus = true; drawer = true }
                            .semantics { contentDescription = label },
                        contentAlignment = Alignment.Center,
                    ) {
                        Box(
                            Modifier
                                .sizeIn(minWidth = 24.dp, minHeight = 24.dp)
                                .clip(badgeShape)
                                .background(colors.muted)
                                .border(0.75.dp, colors.borderStrong, badgeShape)
                                .padding(horizontal = 5.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            androidx.compose.material3.Text(
                                text = tabs.size.toString(),
                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
                                color = colors.ink,
                                maxLines = 1,
                            )
                        }
                    }
                }
            }
        }
    }
    if (profile && peer != null) {
        BotDetail(peer, state, vm) { profileId = null }
    } else if (drawer && tabs.isNotEmpty()) {
        fun switch(target: RoomListItemDto) {
            drawer = false
            if (target.id != detail.roomId) vm.openRoom(target.id, botId = peer?.id)
        }
        val hiddenCount = rooms.size - tabs.size
        SessionDrawer(state, vm, peer, title, status, tabs, detail.roomId, hiddenCount, dismiss = { drawer = false },
            tasks = { drawer = false; profileId = peer?.id }, switch = ::switch, restore = { closed.remove(key) },
            create = {
                if (vm.canStartSession(state)) {
                    drawer = false
                    create = true
                }
            },
            close = { tab ->
                closed[key] = hidden + tab.id
                if (tab.id == detail.roomId) tabs.firstOrNull { it.id != tab.id }?.let { switch(it) }
            })
    }
    if (create && (state.core.demoMode || state.canUseBotOperations())) CreateRoomSheet({ create = false }) { name, description ->
        create = false
        vm.createRoom(name, description, peer, state)
    }
}

@Composable
private fun SessionDrawer(
    state: LingerUiState, vm: LingerAppViewModel,
    bot: BotProfile?, title: String, status: String, tabs: List<RoomListItemDto>, current: String,
    hiddenCount: Int, dismiss: () -> Unit, tasks: () -> Unit, switch: (RoomListItemDto) -> Unit,
    restore: () -> Unit, create: () -> Unit, close: (RoomListItemDto) -> Unit,
) {
    val colors = TownTheme.colors
    val index = LocalBotWorkspace.current
    val panelTitle = stringResource(R.string.bot_sessions)
    Dialog(onDismissRequest = dismiss, properties = DialogProperties(usePlatformDefaultWidth = false,
        decorFitsSystemWindows = false, dismissOnBackPress = true)) {
        BoxWithConstraints(Modifier.fillMaxSize()) {
            val width = (maxWidth * .82f).coerceAtMost(400.dp)
            Spacer(Modifier.fillMaxHeight().width(maxWidth - width).clickable(onClickLabel = stringResource(R.string.common_close),
                role = Role.Button, onClick = dismiss))
            Column(Modifier.align(Alignment.CenterEnd).width(width).fillMaxHeight().background(colors.canvasChat)
                .windowInsetsPadding(WindowInsets.safeDrawing).semantics { paneTitle = panelTitle }) {
                BotRow(bot?.name ?: title, status, leading = { if (bot != null) BotFace(bot.id, 44.dp) },
                    trailing = { BotButton(R.drawable.ic_town_close, R.string.common_close, action = dismiss) })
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
                Row(
                    Modifier
                        .align(Alignment.End)
                        .padding(horizontal = 14.dp, vertical = 10.dp)
                        .clip(RoundedCornerShape(50))
                        .background(colors.ink)
                        .heightIn(min = TownTheme.spacing.touchTarget)
                        .clickable(role = Role.Button, onClick = create)
                        .padding(horizontal = 18.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    TownIcon(R.drawable.ic_town_plus, null, 19.dp, colors.onPrimary)
                    BotText(
                        stringResource(R.string.bot_new_session),
                        color = colors.onPrimary,
                        size = 15,
                        weight = FontWeight.SemiBold,
                        lines = Int.MAX_VALUE,
                    )
                }
            }
            DialogFeedback(state, vm)
        }
    }
}

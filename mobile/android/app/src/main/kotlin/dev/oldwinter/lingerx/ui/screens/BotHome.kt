package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.*
import dev.oldwinter.lingerx.ui.components.*
import dev.oldwinter.lingerx.ui.theme.TownTheme

internal val LocalBotOperations = staticCompositionLocalOf<OpsController> { error("Missing bot operations") }

@Composable
internal fun AccountCheck(state: LingerUiState, onCancel: () -> Unit) {
    val colors = TownTheme.colors
    Box(Modifier.fillMaxSize().background(colors.canvas).safeDrawingPadding(), contentAlignment = Alignment.Center) {
        Column(Modifier.widthIn(max = 440.dp).verticalScroll(rememberScrollState()).padding(28.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp)) {
            if (!state.workspaceBlocked && state.core.relayPendingCode.isNotBlank()) {
                RelayPendingVerificationCard(state.core.relayPendingCode, onCancel)
            } else {
                TownIcon(R.drawable.ic_town_shield, null, 34.dp, colors.ink)
                BotText(stringResource(if (state.workspaceBlocked) R.string.bot_hidden_title else R.string.bot_verifying_title),
                    size = 24, weight = FontWeight.SemiBold, lines = 3)
                BotText(stringResource(when {
                    state.unverifiedStore -> R.string.bot_store_unverified
                    state.workspaceBlocked -> R.string.bot_account_unconfirmed
                    else -> R.string.bot_verifying_body
                }),
                    color = colors.ink.copy(alpha = .78f), lines = Int.MAX_VALUE)
                TownPrimaryButton(stringResource(when {
                    state.unverifiedStore -> R.string.bot_connection_options
                    state.workspaceBlocked -> R.string.bot_original_account
                    else -> R.string.common_cancel
                }),
                    onClick = onCancel, modifier = Modifier.fillMaxWidth().padding(top = 6.dp), maxLines = 3)
            }
        }
    }
}

@Composable
internal fun rememberBotOperations(state: LingerUiState, vm: LingerAppViewModel): OpsController {
    val owner = state.identityKey()
    val available = state.canUseBotOperations()
    return key(owner, available) {
        val scope = rememberCoroutineScope()
        val ops = remember {
            val gateway = object : OpsCoreGateway {
                override val isActive get() = vm.uiState.value.let { it.identityKey() == owner && it.canUseBotOperations() }
                override fun dispatch(type: String, payload: kotlinx.serialization.json.JsonElement?) =
                    if (isActive) CoreBridge.dispatch(type, payload) else ActionResponseDto(ok = false)
            }
            OpsController(scope, gateway, onToast = { if (gateway.isActive) vm.showToast(it) })
        }
        val tab = (state.route as? AppRoute.Main)?.tab
        LaunchedEffect(tab, available) {
            if (available && (tab == RootTab.BOTS || tab == RootTab.FEED && !ops.state.value.agentsLoaded)) {
                ops.refreshAgents(silent = tab == RootTab.FEED)
            }
        }
        ops
    }
}

@Composable
internal fun BotHome(
    tab: RootTab,
    state: LingerUiState,
    vm: LingerAppViewModel,
    suppressLocalReconnectHint: Boolean = false,
    hardRecoveryGateActive: Boolean = false,
    applyStatusBarPadding: Boolean = true,
) {
    val index = LocalBotWorkspace.current
    val selected = state.profile?.takeIf { it.first == tab }?.second
    var create by rememberSaveable { mutableStateOf(false) }
    var devices by remember { mutableStateOf(false) }
    val localChooserBlocked = hardRecoveryGateActive ||
        dev.oldwinter.lingerx.core.isHardRecoveryGateActive(
            sessionExpiredBannerVisible = false,
            hasPendingPairConfirmation = state.pendingPairConfirmation != null,
            biometricLocked = state.core.biometricLocked,
            restricted = state.restricted,
            phase = state.core.phase,
        )
    LaunchedEffect(localChooserBlocked) {
        if (localChooserBlocked) {
            devices = false
        }
    }
    val pages = rememberSaveableStateHolder()
    val bot = index.byId[selected]
    val ops = LocalBotOperations.current
    val opsUi by ops.state.collectAsState()
    val online = state.core.demoMode || state.canUseBotOperations()
    val offline = stringResource(when {
        state.core.activeHost == null && state.switchableHosts(includeOtherAccounts = true).isNotEmpty() ->
            R.string.bot_choose_saved_device
        state.core.identity == null && state.core.hasWorkspaceOwner() ->
            if (state.core.isConnected && state.core.online) R.string.bot_checking_account else R.string.bot_cached_history
        else -> R.string.graphite_offline
    })
    if (bot != null) {
        pages.SaveableStateProvider("profile:${bot.id}") {
            BotDetail(bot, state, vm) { vm.showBotProfile(tab, null) }
        }
    } else {
        TownReadableContainer(Modifier.fillMaxSize().background(TownTheme.colors.canvasFlush)) {
            pages.SaveableStateProvider("list") {
                BotListContent(
                    tab = tab,
                    state = state,
                    vm = vm,
                    online = online,
                    offline = offline,
                    suppressLocalReconnectHint = suppressLocalReconnectHint,
                    applyStatusBarPadding = applyStatusBarPadding,
                    ops = ops,
                    devices = { if (!localChooserBlocked) devices = true },
                    create = {
                        if (vm.canStartSession(state)) create = true
                    },
                    canPrompt = !create && !devices,
                )
            }
        }
    }
    if (create && online) CreateRoomSheet({ create = false }) { name, description ->
        create = false
        vm.createRoom(name, description, origin = state)
    }
    if (dev.oldwinter.lingerx.core.shouldShowLocalDeviceChooser(
            requested = devices,
            sessionExpiredBannerVisible = hardRecoveryGateActive,
            hasPendingPairConfirmation = state.pendingPairConfirmation != null,
            biometricLocked = state.core.biometricLocked,
            restricted = state.restricted,
            phase = state.core.phase,
        )
    ) {
        DeviceChooser(state, vm) { devices = false }
    }
    if (online && bot == null && tab == RootTab.BOTS) AgentSheets(opsUi, ops, vm::openDirectRoomWithAgent)
}

@Composable
private fun BotListContent(
    tab: RootTab, state: LingerUiState, vm: LingerAppViewModel, online: Boolean, offline: String,
    suppressLocalReconnectHint: Boolean, applyStatusBarPadding: Boolean, ops: OpsController,
    devices: () -> Unit, create: () -> Unit, canPrompt: Boolean,
) {
    Column(Modifier.fillMaxSize()
        .then(if (applyStatusBarPadding) Modifier.statusBarsPadding() else Modifier)
        .then(if (TownTheme.adaptive.useNavRail) Modifier.navigationBarsPadding() else Modifier)
        .imePadding()) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 16.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically) {
            val title = when (tab) {
                RootTab.BOTS -> R.string.bot_bots
                RootTab.SESSIONS -> R.string.bot_sessions
                RootTab.ACTIVITY -> R.string.bot_activity
                else -> R.string.bot_feed
            }
            androidx.compose.material3.Text(
                text = stringResource(title),
                style = TownTheme.typography.rootHeader,
                color = TownTheme.colors.ink,
                maxLines = 1,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).semantics { heading() },
            )
            when (tab) {
                RootTab.FEED -> {
                    InterfaceLayoutModePill()
                    BotButton(R.drawable.ic_town_settings, R.string.graphite_settings) {
                        vm.selectTab(RootTab.PREFERENCES)
                    }
                }
                RootTab.BOTS -> BotButton(R.drawable.ic_town_plus, R.string.bot_new_bot) {
                    if (online && state.nativeCoreActive) ops.openCreateAgent() else vm.showToast(offline)
                }
                RootTab.SESSIONS -> {
                    val deviceLabel = stringResource(R.string.bot_devices)
                    Row(Modifier.widthIn(max = 155.dp).heightIn(min = 48.dp)
                        .semantics { contentDescription = deviceLabel }
                        .clickable(role = Role.Button, onClick = devices),
                        verticalAlignment = Alignment.CenterVertically) {
                        BotText(state.core.activeHost?.name.orEmpty().ifBlank { stringResource(R.string.bot_devices) },
                            Modifier.weight(1f, fill = false), 14, TownTheme.colors.inkSecondary)
                        TownIcon(R.drawable.ic_town_chevron_down, null, 16.dp)
                    }
                    BotButton(R.drawable.ic_town_more_horiz, R.string.bot_manage) { vm.selectTab(RootTab.ROOMS) }
                }
                else -> Unit
            }
        }
        TownHairline(color = TownTheme.colors.dividerInset)
        if (!online && !suppressLocalReconnectHint) BotText(offline, Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            14, requestOrange, lines = 3)
        when (tab) {
            RootTab.FEED -> BotFeed(state, vm, canPrompt, { vm.showBotProfile(tab, it.id) }, create, devices)
            RootTab.BOTS -> BotDirectory(state, vm) { vm.showBotProfile(tab, it.id) }
            RootTab.SESSIONS -> SessionList(state, vm, create)
            RootTab.ACTIVITY -> ActivityList(state, vm)
            else -> Unit
        }
    }
}

@Composable
private fun ColumnScope.BotFeed(
    state: LingerUiState, vm: LingerAppViewModel, canPrompt: Boolean, showBot: (BotProfile) -> Unit,
    create: () -> Unit, devices: () -> Unit,
) {
    val index = LocalBotWorkspace.current
    val colors = TownTheme.colors
    val working = index.rooms.filter { it.id in index.working }
    var showRequests by rememberSaveable { mutableStateOf(false) }
    var showRuns by rememberSaveable { mutableStateOf(false) }
    var disconnected by rememberSaveable { mutableStateOf(false) }
    val others = state.switchableHosts()
    val list = rememberLazyListState()
    val showTerminals = LocalModes.current?.session?.policy?.showTerminals != false
    val visibleRequestsCount = index.requests.size + if (showTerminals) index.terminals.size else 0
    LazyColumn(Modifier.weight(1f), state = list, contentPadding = PaddingValues(bottom = 12.dp)) {
        item("avatars") {
            if (index.bots.isEmpty()) BotEmpty(R.string.bot_no_bots)
            else {
                LazyRow(
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    items(index.bots, key = { it.id }) { bot ->
                        val tileInteraction = remember { MutableInteractionSource() }
                        val tilePressedBg = rememberRowPressBackground(tileInteraction)
                        Column(
                            Modifier
                                .width(84.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .background(tilePressedBg)
                                .clickable(
                                    interactionSource = tileInteraction,
                                    indication = null,
                                    role = Role.Button,
                                ) { showBot(bot) }
                                .padding(vertical = 5.dp, horizontal = 4.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            BotFace(bot.id, 56.dp)
                            androidx.compose.material3.Text(
                                text = bot.name,
                                style = TownTheme.typography.badge.copy(
                                    fontWeight = if (bot.requests.isNotEmpty()) FontWeight.SemiBold else FontWeight.Medium,
                                ),
                                color = if (bot.requests.isNotEmpty()) colors.ink else colors.inkSecondary,
                                maxLines = 1,
                                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
                TownHairline(color = colors.dividerInset)
            }
        }
        item("requests") { BotSection(stringResource(R.string.bot_waiting), visibleRequestsCount, total = true) }
        if (visibleRequestsCount == 0) item { BotEmpty(R.string.bot_no_wait) }
        val limit = if (showRequests) visibleRequestsCount else 3
        val visibleRequests = index.requests.take(limit)
        val visibleTerminals = if (showTerminals) index.terminals.take((limit - visibleRequests.size).coerceAtLeast(0)) else emptyList()
        itemsIndexed(visibleRequests, key = { _, it -> "decision:${it.roomId}:${it.card.decisionId}" }) { idx, req ->
            RequestRow(req, state, vm)
            if (idx < visibleRequests.lastIndex || visibleTerminals.isNotEmpty()) {
                TownHairline(startInset = TownTheme.spacing.rowDividerWellInset)
            }
        }
        if (visibleTerminals.isNotEmpty()) {
            itemsIndexed(visibleTerminals, key = { _, item -> "term:${item.computerId}:${item.address}" }) { idx, item ->
                BotRow(
                    title = item.name.orEmpty().ifBlank { item.address },
                    subtitle = item.blockReason ?: stringResource(R.string.bot_waiting_input),
                    leading = {
                        BotIconWell(backgroundColor = colors.needsYouBg, borderColor = colors.needsYouBorder) {
                            TownIcon(R.drawable.ic_town_terminal, null, 19.dp, colors.needsYouInk)
                        }
                    },
                    trailing = { TownIcon(R.drawable.ic_town_chevron_right, null, 15.dp, colors.inkSubtle) },
                ) {
                    vm.openTerminalDetail(item.address, item.computerId, RootTab.FEED)
                }
                if (idx < visibleTerminals.lastIndex) {
                    TownHairline(startInset = TownTheme.spacing.rowDividerWellInset)
                }
            }
        }
        item { BotExpand(visibleRequestsCount, showRequests) { showRequests = !showRequests } }
        item("progress") {
            TownHairline(color = colors.dividerInset, modifier = Modifier.padding(top = 4.dp))
            BotSection(stringResource(R.string.bot_working), working.size)
        }
        if (working.isEmpty()) item { BotEmpty(R.string.bot_no_progress) }
        val visibleWorking = if (showRuns) working else working.take(3)
        itemsIndexed(visibleWorking, key = { _, it -> "run:${it.id}" }) { idx, room ->
            val bot = index.runningBot(room.id, state.liveScope.activeRuns)
            BotRow(
                title = room.title(),
                subtitle = room.summary(),
                time = room.timestamp(),
                leading = {
                    if (bot != null) BotFace(bot.id, 40.dp, progress = true)
                    else TownRoomAvatar(room, index.avatars, 40.dp)
                },
            ) {
                vm.openRoom(room.id, botId = bot?.id)
            }
            if (idx < visibleWorking.lastIndex) {
                TownHairline(startInset = TownTheme.spacing.rowDividerWellInset)
            }
        }
        item { BotExpand(working.size, showRuns) { showRuns = !showRuns } }
        item("devices") {
            TownHairline(color = colors.dividerInset, modifier = Modifier.padding(top = 4.dp))
            BotSection(stringResource(R.string.bot_devices), others.size + if (state.core.activeHost == null) 1 else 2)
            state.core.activeHost?.let { host ->
                val online = state.canUseBotOperations() && !state.core.demoMode
                BotRow(
                    title = host.name,
                    subtitle = stringResource(
                        when {
                            state.core.demoMode -> R.string.bot_preview
                            online -> R.string.bot_online
                            else -> R.string.bot_offline
                        },
                    ),
                    leading = {
                        BotIconWell {
                            TownIcon(R.drawable.ic_town_cpu, null, 19.dp, colors.inkSecondary)
                        }
                    },
                    trailing = {
                        Box(
                            Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(if (online) colors.successDot else colors.inkSubtle),
                        )
                    },
                    click = devices,
                )
                TownHairline(startInset = TownTheme.spacing.rowDividerWellInset)
            }
            BotRow(
                title = stringResource(R.string.bot_this_phone),
                subtitle = stringResource(R.string.bot_local),
                leading = {
                    BotIconWell {
                        TownIcon(R.drawable.ic_town_phone, null, 19.dp, colors.inkSecondary)
                    }
                },
            ) {
                vm.openLocalChat(state.route)
            }
            TownHairline(startInset = TownTheme.spacing.rowDividerWellInset)
            if (others.isNotEmpty()) BotSection(stringResource(R.string.bot_disconnected), others.size, disconnected) {
                disconnected = !disconnected
            }
        }
        if (disconnected) {
            itemsIndexed(others, key = { _, other -> "other:${other.id}" }) { idx, other ->
                BotRow(
                    title = other.name,
                    leading = {
                        BotIconWell {
                            TownIcon(R.drawable.ic_town_cpu, null, 18.dp, colors.inkMuted)
                        }
                    },
                    click = devices,
                )
                if (idx < others.lastIndex) {
                    TownHairline(startInset = TownTheme.spacing.rowDividerWellInset)
                }
            }
        }
        item {
            if (state.core.activeHost == null && state.switchableHosts(includeOtherAccounts = true).isNotEmpty()) {
                BotRow(
                    title = stringResource(R.string.bot_saved_devices),
                    leading = {
                        BotIconWell {
                            TownIcon(R.drawable.ic_town_cpu, null, 19.dp, colors.inkSecondary)
                        }
                    },
                    click = devices,
                )
                TownHairline(startInset = TownTheme.spacing.rowDividerWellInset)
            }
            BotRow(
                title = stringResource(R.string.bot_pair),
                leading = {
                    BotIconWell {
                        TownIcon(R.drawable.ic_town_plus, null, 19.dp, colors.ink)
                    }
                },
                trailing = { TownIcon(R.drawable.ic_town_chevron_right, null, 15.dp, colors.inkSubtle) },
            ) {
                vm.openConnect(state.route)
            }
        }
    }
    TownHairline(color = colors.dividerInset)
    val searchBorderWidth = if (colors.isDark) 0.75.dp else TownTheme.spacing.hairline
    Row(
        Modifier
            .fillMaxWidth()
            .background(colors.canvasFlush)
            .padding(horizontal = 14.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            Modifier
                .weight(1f)
                .heightIn(min = TownTheme.spacing.touchTarget)
                .clip(CircleShape)
                .background(colors.composerSurface)
                .border(searchBorderWidth, colors.composerBorder, CircleShape)
                .clickable(role = Role.Button) { vm.openSearch(RootTab.FEED) }
                .padding(horizontal = 14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            TownIcon(R.drawable.ic_town_search, null, 18.dp, colors.inkMuted)
            androidx.compose.material3.Text(
                text = stringResource(R.string.bot_search),
                style = TownTheme.typography.body,
                color = colors.inkSubtle,
                maxLines = 1,
                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
            )
        }
        BotButton(R.drawable.ic_town_plus, R.string.bot_new_session, primary = true, action = create)
    }
}

@Composable
internal fun DeviceChooser(state: LingerUiState, vm: LingerAppViewModel, close: () -> Unit) {
    val selected = state.settingsScope.activeHost
    var target by remember(state.identityKey(), selected?.id, selected?.tenantId, selected?.accountId, state.core.suspended) {
        mutableStateOf<HostProfileDto?>(null)
    }
    val host = target
    var leavingDemo by remember { mutableStateOf(false) }
    var showOtherAccounts by remember { mutableStateOf(false) }
    val saved = state.switchableHosts(includeOtherAccounts = true)
    val own = if (state.core.activeHost == null) saved else state.switchableHosts()
    if (leavingDemo) {
        TownConfirmSheet(stringResource(R.string.bot_leave_demo), stringResource(R.string.bot_leave_demo_hint),
            stringResource(R.string.bot_confirm), { leavingDemo = false }, {
                close()
                vm.leaveDemo(state)
            })
    } else if (host == null) {
        TownModalSheet(close, title = stringResource(R.string.bot_devices), scrollable = true) {
            state.core.activeHost?.let {
                BotRow(it.name, stringResource(R.string.bot_all_devices),
                    trailing = { TownIcon(R.drawable.ic_town_check, null) })
            }
            if (saved.size > own.size) {
                BotSection(stringResource(R.string.bot_other_accounts), saved.size - own.size, showOtherAccounts) {
                    showOtherAccounts = !showOtherAccounts
                }
                if (showOtherAccounts) (saved - own.toSet()).forEach { other ->
                    BotRow(other.name, stringResource(R.string.bot_other_accounts)) { target = other }
                }
            }
            own.forEach { other ->
                BotRow(other.name, stringResource(R.string.bot_disconnected)) { target = other }
            }
            if (state.core.demoMode) BotRow(stringResource(R.string.bot_leave_demo), click = { leavingDemo = true })
            BotRow(stringResource(R.string.bot_pair), leading = { TownIcon(R.drawable.ic_town_plus, null) }) {
                close()
                vm.openConnect(state.route)
            }
        }
    } else {
        TownConfirmSheet(stringResource(R.string.bot_switch, host.name), stringResource(R.string.bot_switch_body),
            stringResource(R.string.bot_confirm), { target = null }, {
                close()
                val current = vm.uiState.value
                if (state.identityKey() == current.identityKey() && state.route === current.route &&
                    (selected?.sameProfile(current.settingsScope.activeHost) ?: (current.settingsScope.activeHost == null))) {
                    vm.settings.confirmSwitch(host)
                }
            })
    }
}

@Composable
private fun ColumnScope.BotDirectory(state: LingerUiState, vm: LingerAppViewModel, show: (BotProfile) -> Unit) {
    val index = LocalBotWorkspace.current
    val colors = TownTheme.colors
    var query by rememberSaveable { mutableStateOf("") }
    var collapsed by rememberSaveable(query) { mutableStateOf(emptyList<String>()) }
    val bots = index.bots.filter { bot ->
        bot.name.contains(query.trim(), true) || bot.rooms.any { it.name.contains(query.trim(), true) }
    }
    val waiting = bots.filter { it.requests.isNotEmpty() }
    val remaining = bots.toMutableList()
    val groups = index.rooms.filter { it.isGroup }.mapNotNull { room ->
        val members = remaining.filter { bot -> bot.rooms.any { it.id == room.id } }
        if (members.size < 2) null else (room to members).also { remaining.removeAll(members.toSet()) }
    }
    LazyColumn(Modifier.weight(1f)) {
        if (bots.isEmpty()) item { BotEmpty(if (index.bots.isEmpty()) R.string.bot_no_bots else R.string.bot_no_results) }
        if (waiting.isNotEmpty()) {
            item { BotSection(stringResource(R.string.bot_waiting), waiting.size) }
            items(waiting, key = { "pending:${it.id}" }) { bot ->
                RequestRow(bot.requests.first(), state, vm, showBot = show)
            }
        }
        groups.forEach { (room, members) ->
            val open = room.id !in collapsed
            item("group:${room.id}") {
                val status = stringResource(if (open) R.string.bot_expanded else R.string.bot_collapsed)
                BotRow(room.title(), modifier = Modifier.semantics { stateDescription = status },
                    leading = {
                        Box(Modifier.width(58.dp).height(42.dp), contentAlignment = Alignment.CenterStart) {
                            members.take(3).forEachIndexed { i, bot ->
                                BotFace(bot.id, 32.dp, false, Modifier.offset(x = (i * 13).dp)
                                    .border(1.dp, colors.canvasFlush, CircleShape))
                            }
                        }
                    }, trailing = {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            BotText(members.size.toString(), size = 14, color = colors.inkMuted)
                            TownIcon(if (open) R.drawable.ic_town_chevron_down else R.drawable.ic_town_chevron_right,
                                null, 18.dp, colors.inkMuted)
                        }
                    }) { collapsed = if (open) collapsed + room.id else collapsed - room.id }
            }
            if (open) items(members, key = { "agent:${it.id}" }) { bot ->
                DirectoryRow(bot, Modifier.drawBehind {
                    val x = 27.dp.toPx()
                    drawLine(colors.borderHairline, Offset(x, 0f), Offset(x, size.height), 1.dp.toPx())
                }.padding(start = 31.dp), show)
            }
        }
        if (remaining.isNotEmpty()) {
            item { BotSection(stringResource(R.string.bot_personal), remaining.size) }
            items(remaining, key = { "agent:${it.id}" }) { DirectoryRow(it, Modifier, show) }
        }
    }
    Row(Modifier.padding(horizontal = 15.dp, vertical = 9.dp)) {
        BotSearch(query, R.string.bot_search_bots) { query = it }
    }
}

@Composable
private fun DirectoryRow(bot: BotProfile, modifier: Modifier, show: (BotProfile) -> Unit) {
    val recent = bot.rooms.firstOrNull { it.isDirect || it.latestMessage?.author?.id == bot.id }
    BotRow(bot.name, recent?.summary().orEmpty().ifBlank { bot.description }, recent?.timestamp().orEmpty(), modifier,
        leading = { BotFace(bot.id, 45.dp) }) { show(bot) }
}

internal fun RoomListItemDto.title() = name.ifBlank { directPeer?.displayName.orEmpty() }
internal fun RoomListItemDto.summary() = latestMessage?.rawMessage.orEmpty().ifBlank { description.orEmpty() }
internal fun RoomListItemDto.timestamp() = latestMessage?.createdAt ?: updatedAt

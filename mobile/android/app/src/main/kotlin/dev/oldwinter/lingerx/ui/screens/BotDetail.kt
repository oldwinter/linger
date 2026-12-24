package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.rememberActiveToast
import dev.oldwinter.lingerx.core.*
import dev.oldwinter.lingerx.ui.components.*
import dev.oldwinter.lingerx.ui.theme.TownTheme

@Composable
internal fun BotDetail(
    bot: BotProfile, state: LingerUiState, vm: LingerAppViewModel,
    onClose: () -> Unit,
) {
    val ops = LocalBotOperations.current
    val opsUi by ops.state.collectAsState()
    var settings by rememberSaveable(bot.id) { mutableStateOf(false) }
    val segmentState = rememberSaveable(bot.id) { mutableIntStateOf(0) }
    fun back() { if (settings) settings = false else onClose() }
    // A same-room navigation keeps the chat composition alive. Close its
    // overlay explicitly, while a profile opened from a list stays on its stack.
    fun leaveChatOverlay() { if (state.route is AppRoute.RoomChat) onClose() }
    Dialog(::back, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        TownReadableContainer(Modifier.fillMaxSize().background(TownTheme.colors.canvasChat)) {
            BotDetailContent(bot, state, vm, ops, opsUi, segmentState, settings, { settings = it }, ::back, ::leaveChatOverlay)
            DialogFeedback(state, vm)
        }
        if (state.core.demoMode || state.canUseBotOperations()) {
            AgentSheets(opsUi, ops) { id, name ->
                leaveChatOverlay()
                vm.openDirectRoomWithAgent(id, name)
            }
        }
    }
}

@Composable
internal fun BoxScope.DialogFeedback(state: LingerUiState, vm: LingerAppViewModel) {
    rememberActiveToast(state, vm)?.let { toast ->
        TownToastBar(toast.message, Modifier.align(Alignment.BottomCenter).safeDrawingPadding()
            .imePadding().padding(16.dp).semantics { liveRegion = LiveRegionMode.Polite },
            toast.isError, toast.actionLabel, toast.onAction, toast.onDismiss)
    }
}

@Composable
private fun BotDetailContent(
    bot: BotProfile, state: LingerUiState, vm: LingerAppViewModel,
    ops: OpsController, opsUi: OpsUiState, segmentState: MutableIntState, settings: Boolean,
    setSettings: (Boolean) -> Unit, back: () -> Unit, leaveChatOverlay: () -> Unit,
) {
    val colors = TownTheme.colors
    var segment by segmentState
    val scopeKey = state.identityKey()
    val modes = LocalModes.current
    val scope = rememberCoroutineScope()
    val context by rememberUpdatedState(LocalContext.current)
    val work = remember(scopeKey) {
        WorkController(
            scope = scope, routineScope = scope, gateway = workCoreGateway(state.nativeCoreActive),
            onToast = { message, error -> vm.showToast(message, isError = error) }, strings = { context.getString(it) },
            boundScopeKey = scopeKey, currentScopeKeyProvider = { vm.uiState.value.identityKey() },
            beginRoutine = { modes?.begin?.invoke(AdvancedAction.ROUTINE) },
        )
    }
    val workUi by work.state.collectAsState()
    val online = state.core.demoMode || state.canUseBotOperations()
    LaunchedEffect(online, bot.id) {
        if (online) {
            ops.refreshAgents()
            work.refreshIssues()
            work.refreshRoutines()
        }
    }
    val agent = opsUi.agents.singleOrNull { it.id == bot.id && it.actor.tenantId == scopeKey.tenantId }
    val helpers by vm.helpers.state.collectAsState()
    val helper = helpers.scope.takeIf { it.hostId == scopeKey.hostId && it.tenantId == scopeKey.tenantId }
        ?.helpers?.singleOrNull { it.agentId == bot.id && !it.isArchived && it.tenantId == scopeKey.tenantId }
    val rooms = LocalBotWorkspace.current.rooms.mapTo(hashSetOf()) { it.id }
    val routines = workUi.routines.filter { it.mentionActorId == bot.id && it.roomId in rooms }
    val host = state.core.activeHost?.name.orEmpty()
    val connection = when {
        state.core.demoMode -> stringResource(R.string.bot_preview)
        !online -> stringResource(R.string.bot_offline)
        bot.working -> stringResource(R.string.bot_working)
        else -> opsUi.agentAvailability[bot.id]?.availability?.label.orEmpty()
    }
    val location = listOf(host, connection).filter(String::isNotBlank).joinToString(" · ")
    Column(Modifier.fillMaxSize().background(colors.canvasChat).systemBarsPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().heightIn(min = 58.dp).padding(horizontal = 5.dp),
            verticalAlignment = Alignment.CenterVertically) {
            BotButton(R.drawable.ic_town_back, R.string.chat_back_a11y) { back() }
            if (settings) {
                BotText(stringResource(R.string.bot_settings), Modifier.weight(1f).semantics { heading() },
                    20, weight = FontWeight.SemiBold)
            } else {
                BotFace(bot.id, 44.dp)
                Column(Modifier.weight(1f).padding(horizontal = 10.dp)) {
                    BotText(bot.name, Modifier.semantics { heading() }, 18, weight = FontWeight.SemiBold)
                    BotText(location, size = 13, color = colors.inkMuted)
                }
                BotButton(R.drawable.ic_town_settings, R.string.bot_settings) { setSettings(true) }
            }
        }
        if (!online) BotEmpty(R.string.bot_cached_history)
        if (settings) {
            BotSettings(bot, location, agent, helper, routines.size, online, ops, vm) { segment = 0; setSettings(false) }
        } else {
            BotSegments(listOf(R.string.bot_tasks, R.string.bot_messages, R.string.bot_files), segment) { segment = it }
            when (segment) {
                0 -> BotTasks(bot, state, vm, work, workUi, routines, online, leaveChatOverlay)
                1 -> BotChats(bot, state, vm, leaveChatOverlay)
                else -> BotFiles(bot, state, vm, helper, leaveChatOverlay)
            }
        }
    }
}

@Composable
private fun BotChats(
    bot: BotProfile, state: LingerUiState, vm: LingerAppViewModel, leaveChatOverlay: () -> Unit,
) {
    var creating by remember(state.canUseBotOperations()) { mutableStateOf(false) }
    val index = LocalBotWorkspace.current
    LazyColumn {
        item {
            BotRow(stringResource(R.string.bot_direct, bot.name), leading = { BotFace(bot.id, 40.dp, false) },
                trailing = { TownIcon(R.drawable.ic_town_rooms, null, tint = TownTheme.colors.info) }) {
                leaveChatOverlay()
                vm.openDirectRoomWithAgent(bot.id, bot.name)
            }
            BotRow(stringResource(R.string.bot_new_session), leading = { TownIcon(R.drawable.ic_town_plus, null) }) {
                if (vm.canStartSession(state)) creating = true
            }
            BotSection(stringResource(R.string.bot_sessions), bot.rooms.size)
        }
        items(bot.rooms, key = { it.id }) { room ->
            SessionRow(room, when {
                bot.requests.any { it.roomId == room.id } -> R.string.bot_waiting
                room.id in index.working -> R.string.bot_working
                else -> R.string.bot_other
            }) {
                leaveChatOverlay()
                vm.openRoom(room.id, botId = bot.id)
            }
        }
    }
    if (creating && (state.core.demoMode || state.canUseBotOperations())) CreateRoomSheet({ creating = false }) { name, description ->
        creating = false
        vm.createRoom(name, description, bot, state, onOpened = leaveChatOverlay)
    }
}

@Composable
private fun BotFiles(
    bot: BotProfile, state: LingerUiState, vm: LingerAppViewModel, helper: HelperDto?, leaveChatOverlay: () -> Unit,
) {
    val documents = helper?.sources.orEmpty().filter { it.documentId.isNotBlank() }
    val messages = vm.loadedBotFiles(bot, state)
    LazyColumn {
        if (documents.isEmpty() && messages.isEmpty()) item { BotEmpty(R.string.bot_no_files) }
        items(documents) { item ->
            BotRow(item.title, time = item.updatedAt, leading = { TownIcon(R.drawable.ic_town_library, null) }) {
                vm.openDocument(item.documentId, item.title)
            }
        }
        items(messages) { message ->
            message.attachments.forEach { file ->
                BotRow(file.filename.ifBlank { stringResource(R.string.bot_file) }, time = message.createdAt,
                    leading = { TownIcon(R.drawable.ic_town_folder, null) }) {
                    vm.openSource(MessageSource(message.roomId, message.id, bot.actor.tenantId), state, leaveChatOverlay)
                }
            }
        }
    }
}

// Keep grouped lists lazy. Only the outside corners of the first and last
// rows are rounded, so long task lists do not compose off-screen items.
private val botPanel: Color
    @Composable get() = if (TownTheme.colors.isDark) Color(0xFF212121) else TownTheme.colors.surface

private fun <T> LazyListScope.taskGroup(
    rows: List<T>, id: (T) -> String, content: @Composable (T) -> Unit,
) {
    itemsIndexed(rows, key = { _, row -> id(row) }) { index, row ->
        val top = if (index == 0) 16.dp else 0.dp
        val bottom = if (index == rows.lastIndex) 16.dp else 0.dp
        Column(Modifier.padding(horizontal = 15.dp).fillMaxWidth()
            .clip(RoundedCornerShape(top, top, bottom, bottom)).background(botPanel)) {
            if (index > 0) TownHairline(startInset = 15.dp, color = TownTheme.colors.dividerInset)
            content(row)
        }
    }
}

@Composable
private fun BotTasks(
    bot: BotProfile, state: LingerUiState, vm: LingerAppViewModel, work: WorkController,
    ui: WorkUiState, routines: List<RoutineRecordDto>, online: Boolean, leaveChatOverlay: () -> Unit,
) {
    val colors = TownTheme.colors
    val issues = ui.issues.filter { item ->
        !item.isArchived && item.tenantId == bot.actor.tenantId &&
            item.assignees.any { it.actor.kind == "agent" && it.actor.id == bot.id }
    }
    val groups = issues.groupBy {
        when {
            it.isWaiting -> R.string.bot_waiting_approval
            it.state == "in_progress" -> R.string.bot_working
            it.state == "done" || it.state == "closed" -> R.string.bot_done
            else -> R.string.bot_open
        }
    }
    var collapsed by rememberSaveable { mutableStateOf(emptyList<Int>()) }
    var change by remember(online) { mutableStateOf<RoutineRecordDto?>(null) }
    fun toggle(id: Int) { collapsed = if (id in collapsed) collapsed - id else collapsed + id }
    LazyColumn(contentPadding = PaddingValues(bottom = 20.dp)) {
        if (bot.requests.isNotEmpty()) {
            item { BotSection(stringResource(R.string.bot_waiting), bot.requests.size, R.string.bot_waiting !in collapsed) {
                toggle(R.string.bot_waiting)
            } }
            if (R.string.bot_waiting !in collapsed) taskGroup(bot.requests, { "request:${it.roomId}:${it.messageId}" }) {
                RequestRow(it, state, vm, leaveChatOverlay, preferBot = false)
            }
        }
        if (issues.isEmpty() && bot.requests.isEmpty() && !ui.issuesLoading) item { BotEmpty(R.string.bot_no_task) }
        listOf(R.string.bot_waiting_approval, R.string.bot_working, R.string.bot_open, R.string.bot_done).forEach { id ->
            val items = groups[id] ?: return@forEach
            item { BotSection(stringResource(id), items.size, id !in collapsed) { toggle(id) } }
            if (id !in collapsed) taskGroup(items, { "task:${it.id}" }) { task ->
                BotRow(task.title, task.description, task.updatedAt, leading = {
                    TownIcon(if (id == R.string.bot_done) R.drawable.ic_town_check else R.drawable.ic_town_work,
                        null, tint = if (task.isWaiting) requestOrange else colors.inkMuted)
                }) { work.openIssueDetail(task) }
            }
        }
        item {
            BotSection(stringResource(R.string.bot_routines), routines.size, R.string.bot_routines !in collapsed) {
                toggle(R.string.bot_routines)
            }
        }
        if (R.string.bot_routines !in collapsed) taskGroup(routines, { "routine:${it.id}" }) { routine ->
            val enabled = online && !ui.routinesOffline && ui.routineBusyId == null && !routine.nameRedactedLocked
            val label = stringResource(if (routine.enabled) R.string.bot_enabled else R.string.bot_disabled)
            BotRow(routine.name, label, trailing = {
                Switch(routine.enabled, onCheckedChange = { change = routine }, enabled = enabled,
                    modifier = Modifier.semantics { contentDescription = routine.name })
            })
        }
        if (ui.issuesError != null || ui.routinesError != null) item {
            BotRow(stringResource(R.string.bot_retry), leading = { TownIcon(R.drawable.ic_town_refresh, null) }) {
                work.refreshIssues()
                work.refreshRoutines()
            }
        }
    }
    val target = change
    if (target != null && target in routines && online && !ui.routinesOffline) {
        TownConfirmSheet(stringResource(if (target.enabled) R.string.bot_toggle_off else R.string.bot_toggle_on, target.name),
            target.instruction.takeUnless { target.instructionRedactedLocked }.orEmpty(),
            stringResource(R.string.bot_confirm), { change = null }, {
                change = null
                work.toggleRoutineEnabled(target, !target.enabled)
            })
    }
    val detail = ui.detail
    if (detail != null && detail.item?.id == ui.selectedIssueId && issues.any { it.id == ui.selectedIssueId }) {
        WorkIssueDetailSheet(
            onSource = { work.closeIssueDetail(); vm.openSource(it, state, leaveChatOverlay) }, detail = detail, loading = ui.detailLoading,
            actionBusy = ui.detailActionBusy, commentBusy = ui.commentBusy, error = ui.detailError,
            pendingArchiveUndo = ui.pendingArchiveUndo, currentActorId = state.core.currentActorId(),
            availableActors = state.libraryScope.actors.filter { it.tenantId == bot.actor.tenantId },
            actorAvatars = LocalBotWorkspace.current.avatars, controller = work, onDismiss = work::closeIssueDetail,
            onOpenRoom = { work.closeIssueDetail(); leaveChatOverlay(); vm.openRoom(it, botId = bot.id) },
        )
    }
}

@Composable
private fun BotSettings(
    bot: BotProfile, location: String, agent: OpsAgentDto?, helper: HelperDto?, routineCount: Int,
    online: Boolean, ops: OpsController, vm: LingerAppViewModel, tasks: () -> Unit,
) {
    val edit: (() -> Unit)? = if (agent != null && online) ({ ops.openAgentDetail(agent) }) else null
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 15.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(20.dp)) {
        item {
            Column(Modifier.background(botPanel, RoundedCornerShape(17.dp))) {
                BotRow(agent?.displayName ?: bot.name, agent?.description ?: bot.description,
                    leading = { BotFace(bot.id, 51.dp, false) },
                    trailing = { if (edit != null) TownIcon(R.drawable.ic_town_compose, stringResource(R.string.bot_edit)) },
                    click = edit)
            }
        }
        if (agent != null) item {
            SettingsGroup(R.string.bot_model_access) {
                SettingsLine(R.string.bot_model, agent.runtime.model.ifBlank { stringResource(R.string.bot_default_model) }, edit)
                if (agent.visibilityScope.isNotBlank()) {
                    TownHairline(startInset = 15.dp)
                    SettingsLine(R.string.bot_permissions, agent.visibilityScope)
                }
            }
        } else item { BotEmpty(R.string.bot_settings_hint) }
        item {
            SettingsGroup(R.string.bot_devices) {
                SettingsLine(R.string.bot_connection, location)
                agent?.runtime?.placement?.runtimeType?.takeIf { it.isNotBlank() }?.let {
                    TownHairline(startInset = 15.dp)
                    SettingsLine(R.string.bot_runtime, it)
                }
            }
        }
        item {
            SettingsGroup(R.string.bot_schedule) {
                SettingsLine(R.string.bot_routines, routineCount.toString(), tasks)
            }
        }
        if (agent != null || helper != null) item {
            SettingsGroup(R.string.bot_memory) {
                if (agent != null) SettingsLine(R.string.bot_instructions,
                    stringResource(if (agent.instructions.isBlank()) R.string.bot_not_set else R.string.bot_configured), edit)
                if (helper != null) {
                    if (agent != null) TownHairline(startInset = 15.dp)
                    SettingsLine(R.string.bot_memory, helper.confirmedLessons.size.toString()) { vm.openHelperDetail(helper.id, returnRoute = vm.uiState.value.route) }
                }
            }
        }
        if (agent != null) item {
            SettingsGroup(R.string.bot_tools) { SettingsLine(R.string.bot_skills, agent.enabledSkillCount.toString(), edit) }
        }
    }
}

@Composable
private fun SettingsGroup(label: Int, content: @Composable ColumnScope.() -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
        BotText(stringResource(label), Modifier.padding(start = 5.dp).semantics { heading() }, 13, TownTheme.colors.inkMuted)
        Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(botPanel), content = content)
    }
}

@Composable
private fun SettingsLine(label: Int, value: String, click: (() -> Unit)? = null) {
    Row(Modifier.fillMaxWidth().then(if (click == null) Modifier else Modifier.clickable(onClick = click))
        .heightIn(min = 53.dp).padding(horizontal = 15.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(9.dp)) {
        BotText(stringResource(label), Modifier.weight(.44f), 15, lines = 2)
        Text(value, Modifier.weight(.56f), color = TownTheme.colors.inkMuted, fontSize = 14.sp,
            lineHeight = 19.sp, textAlign = androidx.compose.ui.text.style.TextAlign.End,
            maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (click != null) TownIcon(R.drawable.ic_town_chevron_right, null, 15.dp, TownTheme.colors.inkMuted)
    }
}
package dev.oldwinter.lingerx.ui.screens

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.TerminalComputerDto
import dev.oldwinter.lingerx.core.TerminalCoreStatusDto
import dev.oldwinter.lingerx.core.TerminalItemDto
import dev.oldwinter.lingerx.core.TerminalMachineOption
import dev.oldwinter.lingerx.core.TerminalStatusFilter
import dev.oldwinter.lingerx.core.TerminalsController
import dev.oldwinter.lingerx.core.TerminalsLogic
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TerminalsScreen(
    controller: TerminalsController,
    onBack: () -> Unit,
    onOpenDetail: (address: String, computerId: String) -> Unit,
    onOpenConnect: () -> Unit,
    modifier: Modifier = Modifier,
    selectedAddress: String? = null,
    showBackButton: Boolean = true,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val listState by controller.list.collectAsState()
    val launchState by controller.launch.collectAsState()
    var computerPickerOpen by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        if (!listState.loaded) {
            controller.loadList()
        }
    }

    val counts = listState.statusCounts
    val filtered = listState.filteredTerminals
    val machineOptions = listState.machineOptions
    val pullState = rememberPullToRefreshState()

    val statusTabs = listOf(
        TownTabItem(
            key = TerminalStatusFilter.ALL.key,
            label = stringResource(R.string.terminals_filter_all),
            count = counts.all.takeIf { it > 0 },
        ),
        TownTabItem(
            key = TerminalStatusFilter.BLOCKED.key,
            label = stringResource(R.string.terminals_filter_blocked),
            count = counts.blocked.takeIf { it > 0 },
        ),
        TownTabItem(
            key = TerminalStatusFilter.RUNNING.key,
            label = stringResource(R.string.terminals_filter_running),
            count = counts.running.takeIf { it > 0 },
        ),
        TownTabItem(
            key = TerminalStatusFilter.IDLE.key,
            label = stringResource(R.string.terminals_filter_idle),
            count = counts.idle.takeIf { it > 0 },
        ),
    )

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        // Top header bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(
                    start = if (showBackButton) 6.dp else 16.dp,
                    end = 12.dp,
                    top = 6.dp,
                    bottom = 4.dp,
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (showBackButton) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_back,
                    contentDescription = stringResource(R.string.common_close),
                    onClick = {
                        haptics?.tick()
                        onBack()
                    },
                )
            }
            Text(
                text = stringResource(R.string.terminals_title),
                style = TownTheme.typography.subScreenTitle.copy(fontSize = 19.sp),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (counts.blocked > 0) {
                Spacer(Modifier.width(4.dp))
                TownBadge(
                    label = counts.blocked.toString(),
                    dotColor = colors.warn,
                )
            }
            Spacer(Modifier.weight(1f))
            if (listState.available && !listState.notConnected) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_search,
                    contentDescription = stringResource(R.string.terminals_search_a11y),
                    tint = if (listState.searchOpen || listState.searchQuery.isNotBlank()) colors.ink else colors.inkMuted,
                    containerColor = if (listState.searchOpen || listState.searchQuery.isNotBlank()) colors.muted else Color.Transparent,
                    onClick = {
                        haptics?.tick()
                        controller.toggleSearch()
                    },
                )
            }
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_refresh,
                contentDescription = stringResource(R.string.common_refresh),
                tint = colors.inkMuted,
                onClick = {
                    haptics?.tick()
                    controller.loadList(pullToRefresh = true)
                },
            )
            if (listState.available && !listState.notConnected) {
                CompactLaunchButton(
                    label = stringResource(R.string.terminals_launch_short),
                    onClick = {
                        haptics?.tick()
                        controller.openLaunchSheet()
                    },
                )
            }
        }

        // Computer & Machine scope strip
        if (listState.computers.isNotEmpty() || listState.available) {
            ScopeSelectorRow(
                activeComputer = listState.activeComputer,
                canSwitchComputer = listState.computers.size > 1,
                available = listState.available && !listState.notConnected,
                machineOptions = machineOptions,
                selectedMachineId = listState.machineFilter,
                onOpenComputerPicker = {
                    haptics?.tick()
                    computerPickerOpen = true
                },
                onSelectMachine = { id ->
                    haptics?.tick()
                    controller.setMachineFilter(id)
                },
            )
        }

        // Inline collapsible search bar
        AnimatedVisibility(
            visible = listState.searchOpen && listState.available && !listState.notConnected,
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 6.dp),
            ) {
                TownTextField(
                    value = listState.searchQuery,
                    onValueChange = { controller.setSearchQuery(it) },
                    placeholder = stringResource(R.string.terminals_search_placeholder),
                    leadingIconRes = R.drawable.ic_town_search,
                )
            }
        }

        // Status filter underline tabs (All, Blocked, Running, Idle)
        if (listState.available && !listState.notConnected) {
            TownUnderlineTabs(
                tabs = statusTabs,
                selectedKey = listState.statusFilter.key,
                onSelect = { key -> controller.setStatusFilter(TerminalStatusFilter.fromKey(key)) },
            )
        } else {
            TownHairline(color = colors.borderHairline)
        }

        // Main list with pull-to-refresh
        PullToRefreshBox(
            isRefreshing = listState.refreshing,
            onRefresh = { controller.loadList(pullToRefresh = true) },
            state = pullState,
            indicator = {
                PullToRefreshDefaults.Indicator(
                    state = pullState,
                    isRefreshing = listState.refreshing,
                    modifier = Modifier.align(Alignment.TopCenter),
                    containerColor = colors.surface,
                    color = colors.ink,
                )
            },
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            when {
                listState.loading && !listState.loaded -> {
                    Box(
                        modifier = Modifier.fillMaxSize(),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(26.dp),
                            strokeWidth = 2.dp,
                            color = colors.ink,
                        )
                    }
                }

                listState.notConnected -> {
                    TerminalsEmptyState(
                        title = stringResource(R.string.terminals_empty_connect_title),
                        body = stringResource(R.string.terminals_empty_connect_body),
                        actionLabel = stringResource(R.string.more_pair_action),
                        onAction = onOpenConnect,
                    )
                }

                !listState.available -> {
                    val reason = when {
                        listState.computerOffline -> stringResource(R.string.terminals_empty_offline_body)
                        listState.unavailableReason.isNotBlank() -> listState.unavailableReason
                        else -> stringResource(R.string.terminals_empty_unavailable_body)
                    }
                    TerminalsEmptyState(
                        title = stringResource(R.string.terminals_empty_unavailable_title),
                        body = reason,
                        actionLabel = stringResource(R.string.common_retry),
                        onAction = { controller.loadList(pullToRefresh = true) },
                    )
                }

                listState.terminals.isEmpty() -> {
                    TerminalsEmptyState(
                        title = stringResource(R.string.terminals_empty_none_title),
                        body = stringResource(R.string.terminals_empty_none_body),
                        actionLabel = stringResource(R.string.terminals_launch_btn),
                        primaryAction = true,
                        onAction = { controller.openLaunchSheet() },
                    )
                }

                filtered.isEmpty() -> {
                    TerminalsEmptyState(
                        title = stringResource(R.string.terminals_empty_filtered_title),
                        body = stringResource(R.string.terminals_empty_filtered_body),
                        actionLabel = stringResource(R.string.terminals_empty_show_all),
                        onAction = { controller.resetFilters() },
                    )
                }

                else -> {
                    TownReadableContainer(modifier = Modifier.fillMaxSize()) {
                        LazyColumn(
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(top = 8.dp, bottom = 24.dp),
                        ) {
                        if (!listState.syncError.isNullOrBlank()) {
                            item(key = "terminals_sync_error") {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 16.dp, vertical = 6.dp)
                                        .clip(RoundedCornerShape(10.dp))
                                        .background(colors.dangerSoft)
                                        .padding(horizontal = 12.dp, vertical = 9.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = listState.syncError.orEmpty(),
                                        style = TownTheme.typography.meta,
                                        color = colors.danger,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Text(
                                        text = stringResource(R.string.common_retry),
                                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                                        color = colors.danger,
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(6.dp))
                                            .clickable(role = Role.Button) { controller.loadList(pullToRefresh = true) }
                                            .padding(horizontal = 6.dp, vertical = 4.dp),
                                    )
                                }
                            }
                        }

                        val coreStatus = listState.coreStatus
                        if (coreStatus != null && coreStatus.available) {
                            item(key = "terminals_core_summary") {
                                CoreSummaryStrip(
                                    status = coreStatus,
                                    terminals = listState.terminals,
                                )
                            }
                        }

                        itemsIndexed(
                            items = filtered,
                            key = { _, term -> "term_${term.address}" },
                        ) { index, term ->
                            TerminalCardRow(
                                terminal = term,
                                selected = selectedAddress == term.address,
                                onClick = {
                                    haptics?.tick()
                                    onOpenDetail(term.address, listState.selectedComputerId)
                                },
                            )
                            if (index < filtered.lastIndex) {
                                TownHairline(startInset = 16.dp, endInset = 16.dp)
                            }
                        }
                    }
                    }
                }
            }
        }
    }

    if (computerPickerOpen && listState.computers.size > 1) {
        TownModalSheet(
            onDismissRequest = { computerPickerOpen = false },
            title = stringResource(R.string.terminals_select_computer_title),
            contentPadding = PaddingValues(vertical = 6.dp),
        ) {
            listState.computers.forEach { comp ->
                val selected = comp.computerId == listState.selectedComputerId
                TownSheetActionRow(
                    iconRes = if (selected) R.drawable.ic_town_check else R.drawable.ic_town_cpu,
                    label = comp.label,
                    subtitle = listOfNotNull(
                        comp.platform.takeIf { it.isNotBlank() },
                        stringResource(if (comp.online) R.string.status_online else R.string.status_offline),
                    ).joinToString(" · "),
                    showChevron = false,
                    onClick = {
                        computerPickerOpen = false
                        controller.selectComputer(comp.computerId)
                    },
                )
            }
        }
    }

    TerminalLaunchSheet(
        state = launchState,
        machines = listState.machines,
        templates = listState.templates,
        onDismiss = { controller.closeLaunchSheet() },
        onModeChange = { controller.setLaunchMode(it) },
        onSelectTemplate = { controller.selectLaunchTemplate(it) },
        onSelectQuickPreset = { controller.selectLaunchQuickPreset(it) },
        onUpdateTask = { controller.updateLaunchFields(task = it) },
        onUpdateCommand = { controller.updateLaunchFields(command = it) },
        onSelectMachine = { controller.updateLaunchFields(machineId = it) },
        onUpdateCwd = { controller.updateLaunchFields(cwd = it) },
        onUpdateName = { controller.updateLaunchFields(name = it) },
        onSubmit = {
            controller.submitLaunch { addr, compId ->
                onOpenDetail(addr, compId)
            }
        },
    )
}

@Composable
private fun CompactLaunchButton(
    label: String,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Box(
        modifier = Modifier
            .height(TownTheme.spacing.touchTarget)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .height(32.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(colors.ink)
                .padding(horizontal = 11.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            TownIcon(
                resId = R.drawable.ic_town_plus,
                contentDescription = null,
                size = 13.dp,
                tint = colors.onPrimary,
            )
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(
                    fontWeight = FontWeight.SemiBold,
                    fontSize = 12.sp,
                ),
                color = colors.onPrimary,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun ScopeSelectorRow(
    activeComputer: TerminalComputerDto?,
    canSwitchComputer: Boolean,
    available: Boolean,
    machineOptions: List<TerminalMachineOption>,
    selectedMachineId: String,
    onOpenComputerPicker: () -> Unit,
    onSelectMachine: (String) -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (activeComputer != null) {
            val compA11y = stringResource(R.string.terminals_select_computer_a11y, activeComputer.label)
            Box(
                modifier = Modifier
                    .height(TownTheme.spacing.touchTarget)
                    .semantics { contentDescription = compA11y }
                    .then(
                        if (canSwitchComputer) {
                            Modifier.clickable(role = Role.Button, onClick = onOpenComputerPicker)
                        } else {
                            Modifier
                        },
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Row(
                    modifier = Modifier
                        .height(32.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(colors.ink)
                        .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(if (activeComputer.online) colors.successDot else colors.warn),
                    )
                    Text(
                        text = activeComputer.label,
                        style = TownTheme.typography.badge.copy(
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 12.sp,
                        ),
                        color = colors.onPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (canSwitchComputer) {
                        TownIcon(
                            resId = R.drawable.ic_town_chevron_down,
                            contentDescription = null,
                            size = 12.dp,
                            tint = colors.onPrimary.copy(alpha = 0.85f),
                        )
                    }
                }
            }
        }

        if (available) {
            if (activeComputer != null) {
                Box(
                    modifier = Modifier
                        .width(1.dp)
                        .height(18.dp)
                        .background(colors.borderHairline),
                )
            }
            Row(
                modifier = Modifier
                    .weight(1f)
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                machineOptions.forEach { opt ->
                    val active = selectedMachineId == opt.id
                    val label = when (opt.id) {
                        TerminalsLogic.MACHINE_ALL -> stringResource(R.string.terminals_machine_all)
                        TerminalsLogic.MACHINE_LOCAL -> stringResource(R.string.terminals_machine_local)
                        else -> opt.name
                    }
                    Box(
                        modifier = Modifier
                            .height(TownTheme.spacing.touchTarget)
                            .clickable(role = Role.RadioButton) { onSelectMachine(opt.id) },
                        contentAlignment = Alignment.Center,
                    ) {
                        Row(
                            modifier = Modifier
                                .height(30.dp)
                                .clip(RoundedCornerShape(7.dp))
                                .background(if (active) colors.muted else Color.Transparent)
                                .then(
                                    if (active) {
                                        Modifier.border(0.75.dp, colors.borderHairline, RoundedCornerShape(7.dp))
                                    } else {
                                        Modifier
                                    },
                                )
                                .padding(horizontal = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            if (opt.isRemote) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(if (opt.online) colors.successDot else colors.warn),
                                )
                            }
                            Text(
                                text = label,
                                style = TownTheme.typography.badge.copy(
                                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                ),
                                color = if (active) colors.ink else colors.inkMuted,
                                maxLines = 1,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CoreSummaryStrip(
    status: TerminalCoreStatusDto,
    terminals: List<TerminalItemDto>,
) {
    val colors = TownTheme.colors
    val liveCount = terminals.count { !it.isStatusFinished }.takeIf { terminals.isNotEmpty() } ?: status.liveCount
    val blockedCount = terminals.count { it.isStatusBlocked }.takeIf { terminals.isNotEmpty() } ?: status.blockedCount
    val workingCount = terminals.count { it.isStatusRunning }.takeIf { terminals.isNotEmpty() } ?: status.workingCount
    val summary = if (status.version.isNotBlank()) {
        stringResource(R.string.terminals_core_summary, status.version, liveCount, blockedCount, workingCount)
    } else {
        stringResource(R.string.terminals_core_summary_no_ver, liveCount, blockedCount, workingCount)
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(colors.muted)
            .padding(horizontal = 11.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box(
            modifier = Modifier
                .size(6.dp)
                .clip(CircleShape)
                .background(if (blockedCount > 0) colors.warn else colors.successDot),
        )
        Text(
            text = summary,
            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
            color = colors.inkMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TerminalCardRow(
    terminal: TerminalItemDto,
    selected: Boolean = false,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val localLabel = stringResource(R.string.terminals_machine_local)
    val machineText = terminal.resolvedMachine.ifBlank { localLabel }
    val (statusLabel, statusDot) = terminalStatusPresentation(terminal)

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .background(if (selected) colors.selectedRow else colors.canvasFlush),
    ) {
        if (selected) {
            Box(
                modifier = Modifier
                    .align(Alignment.CenterStart)
                    .padding(vertical = 8.dp)
                    .width(2.5.dp)
                    .height(36.dp)
                    .clip(RoundedCornerShape(topEnd = 2.dp, bottomEnd = 2.dp))
                    .background(colors.ink),
            )
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clickable(role = Role.Button, onClick = onClick)
                .padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
        ) {
        // Title + Status pill + Disclosure chevron
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = terminal.resolvedDisplayName,
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val metaParts = buildList {
                    if (terminal.name.isNotBlank() && terminal.name != terminal.address) {
                        add(terminal.address)
                    }
                    add(terminal.resolvedApp)
                    add(machineText)
                }
                Text(
                    text = metaParts.joinToString(" · "),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TownBadge(label = statusLabel, dotColor = statusDot)
            TownIcon(
                resId = R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 15.dp,
                tint = colors.inkSubtle,
            )
        }

        // Metadata badges (block kind, room, work item, sub-agent, exit code)
        val blockKindLabel = terminalBlockKindLabel(terminal.status?.kind)
        val hasBadges = !blockKindLabel.isNullOrBlank() ||
            terminal.roomLabel.isNotBlank() ||
            terminal.workItemLabel.isNotBlank() ||
            terminal.parent.isNotBlank() ||
            (terminal.isStatusFinished && terminal.exitCode != null)
        if (hasBadges) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (!blockKindLabel.isNullOrBlank()) {
                    TownBadge(label = blockKindLabel, dotColor = colors.warn)
                }
                if (terminal.roomLabel.isNotBlank()) {
                    TownBadge(label = stringResource(R.string.terminals_list_room_badge, terminal.roomLabel))
                }
                if (terminal.workItemLabel.isNotBlank()) {
                    TownBadge(label = stringResource(R.string.terminals_list_work_item_badge, terminal.workItemLabel))
                }
                if (terminal.parent.isNotBlank()) {
                    TownBadge(label = stringResource(R.string.terminals_list_subagent_of, terminal.parent))
                }
                val code = terminal.exitCode
                if (terminal.isStatusFinished && code != null) {
                    TownBadge(
                        label = stringResource(R.string.terminals_list_exit_code, code),
                        dotColor = if (code == 0) colors.inkSubtle else colors.dangerDot,
                    )
                }
            }
        }

        // Command & CWD monospace line
        val cmdLine = terminal.resolvedCommand
        val cwdLine = terminal.cwd
        if (cmdLine.isNotBlank() || cwdLine.isNotBlank()) {
            Text(
                text = listOfNotNull(
                    cmdLine.takeIf { it.isNotBlank() },
                    cwdLine.takeIf { it.isNotBlank() },
                ).joinToString(" · "),
                style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        // Last output / status preview
        val preview = terminal.resolvedPreview
        if (preview.isNotBlank()) {
            if (terminal.isStatusBlocked) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(9.dp))
                        .background(colors.codePlateBg)
                        .border(0.75.dp, colors.codePlateBorder, RoundedCornerShape(9.dp))
                        .padding(horizontal = 11.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = preview,
                        style = TownTheme.typography.code.copy(fontSize = 11.5.sp, lineHeight = 16.sp),
                        color = colors.codePlateInk,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val detail = terminal.status?.detail?.trim().orEmpty()
                    if (detail.isNotBlank()) {
                        Text(
                            text = detail,
                            style = TownTheme.typography.code.copy(fontSize = 10.5.sp, lineHeight = 15.sp),
                            color = colors.codePlateMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            } else {
                Text(
                    text = preview,
                    style = TownTheme.typography.meta,
                    color = colors.inkSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        // Live progress bar when OSC 7501 progress is present
        val pct = terminal.resolvedProgress
        if (pct != null) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                LinearProgressIndicator(
                    progress = { pct / 100f },
                    modifier = Modifier
                        .weight(1f)
                        .height(4.dp)
                        .clip(RoundedCornerShape(2.dp)),
                    color = colors.infoDot,
                    trackColor = colors.muted,
                    drawStopIndicator = {},
                )
                Text(
                    text = "$pct%",
                    style = TownTheme.typography.badge.tabular(),
                    color = colors.info,
                )
            }
        }
    }
    }
}

@Composable
internal fun terminalStatusPresentation(terminal: TerminalItemDto): Pair<String, Color> {
    val colors = TownTheme.colors
    return when {
        terminal.isStatusBlocked -> stringResource(R.string.terminals_status_blocked) to colors.warn
        terminal.isStatusRunning -> stringResource(R.string.terminals_status_running) to colors.infoDot
        terminal.isStatusIdle -> stringResource(R.string.terminals_status_idle) to colors.successDot
        terminal.resolvedEffectiveState in setOf("error", "failed") -> {
            stringResource(R.string.terminals_status_error) to colors.dangerDot
        }
        else -> stringResource(R.string.terminals_status_done) to colors.inkSubtle
    }
}

@Composable
internal fun terminalBlockKindLabel(kind: String?): String? = when (kind?.trim()?.lowercase()) {
    "permission" -> stringResource(R.string.terminals_block_kind_permission)
    "question" -> stringResource(R.string.terminals_block_kind_question)
    "auth" -> stringResource(R.string.terminals_block_kind_auth)
    else -> null
}

@Composable
private fun TerminalsEmptyState(
    title: String,
    body: String,
    actionLabel: String,
    onAction: () -> Unit,
    primaryAction: Boolean = false,
) {
    val colors = TownTheme.colors
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 32.dp, vertical = 40.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(52.dp)
                    .clip(RoundedCornerShape(14.dp))
                    .background(colors.muted),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_terminal,
                    contentDescription = null,
                    size = 24.dp,
                    tint = colors.inkMuted,
                )
            }
            Text(
                text = title,
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                textAlign = TextAlign.Center,
            )
            Text(
                text = body,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(4.dp))
            if (primaryAction) {
                TownPrimaryButton(
                    label = actionLabel,
                    onClick = onAction,
                )
            } else {
                TownSecondaryButton(
                    label = actionLabel,
                    onClick = onAction,
                )
            }
        }
    }
}

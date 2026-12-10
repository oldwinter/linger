package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActionResponseDto
import dev.oldwinter.lingerx.core.BlockedTerminalDto
import dev.oldwinter.lingerx.core.DecisionKind
import dev.oldwinter.lingerx.core.DecisionSubmission
import dev.oldwinter.lingerx.core.DecisionVerb
import dev.oldwinter.lingerx.core.DecodedDecisionCard
import dev.oldwinter.lingerx.core.LiveOpsController
import dev.oldwinter.lingerx.core.LiveRunsOrdering
import dev.oldwinter.lingerx.core.LiveScopeDto
import dev.oldwinter.lingerx.core.NeedsYouItemKind
import dev.oldwinter.lingerx.core.OpsController
import dev.oldwinter.lingerx.core.RoomRunStatusDto
import dev.oldwinter.lingerx.core.TenantRunningTaskDto
import dev.oldwinter.lingerx.core.decodeTyped
import dev.oldwinter.lingerx.core.opsCoreGateway
import dev.oldwinter.lingerx.core.runCoreGateway
import dev.oldwinter.lingerx.core.sanitizeCliActionSingleLine
import kotlinx.coroutines.flow.SharedFlow
import dev.oldwinter.lingerx.ui.components.DecisionCardView
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

internal data class ApprovalHeaderLabels(
    val requesterName: String,
    val roomLabel: String,
    val combinedText: String,
)

internal fun resolveApprovalHeaderLabels(
    decoded: DecodedDecisionCard,
    roomName: String,
): ApprovalHeaderLabels {
    val requester = decoded.safeRequesterDisplayName()
    val roomLabel = if (decoded.kind == DecisionKind.CLI_ACTION_CONFIRMATION) {
        sanitizeCliActionSingleLine(roomName, 80)
    } else {
        roomName.trim()
    }
    val combined = listOf(requester, roomLabel)
        .filter { it.isNotBlank() }
        .joinToString(" \u00B7 ")
    return ApprovalHeaderLabels(
        requesterName = requester,
        roomLabel = roomLabel,
        combinedText = combined,
    )
}

/**
 * Locked Hybrid v2 Screen 05: Live Approvals & Blocked Terminals.
 * Flush warm-paper list with 0.5dp hairlines, underline filter tabs, pull-to-refresh,
 * neutral TownBadge counters, collapsible decision diffs, and warm obsidian terminal
 * plates with tactile quick keycaps.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LiveApprovalsScreen(
    scope: LiveScopeDto,
    isRefreshing: Boolean,
    onOpenRoom: (String) -> Unit,
    onDecideCard: (roomId: String, decisionId: String, decision: String, expectedVersion: Long) -> Unit,
    onReplyTerminal: (BlockedTerminalDto, String) -> Unit,
    onRefresh: () -> Unit,
    onShowToast: (String) -> Unit,
    modifier: Modifier = Modifier,
    onWatchRun: (roomId: String, runId: String) -> Unit = { _, _ -> },
    roomNames: Map<String, String> = emptyMap(),
    nativeCoreActive: Boolean = false,
    onSubmitDecision: ((roomId: String, decisionId: String, submission: DecisionSubmission, onDone: (Boolean, String?) -> Unit) -> Unit)? = null,
    currentActorId: String = "",
    onOpenTerminals: () -> Unit = {},
    onOpenTerminalDetail: (address: String, computerId: String) -> Unit = { _, _ -> },
    onOpenDirectAgent: (agentId: String, agentName: String) -> Unit = { _, _ -> },
    dirtyScopes: SharedFlow<List<String>>? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var activeFilter by rememberSaveable { mutableStateOf("all") }
    val coroutineScope = rememberCoroutineScope()
    val ops = remember(nativeCoreActive) { LiveOpsController(coroutineScope, runCoreGateway(nativeCoreActive)) }
    val opsController = remember(nativeCoreActive) {
        OpsController(coroutineScope, opsCoreGateway(nativeCoreActive), onToast = onShowToast)
    }
    val opsUi by opsController.state.collectAsState()
    LaunchedEffect(activeFilter, opsController) {
        if (activeFilter == "agents" && !opsUi.agentsLoaded) {
            opsController.refreshAgents()
        } else if (activeFilter == "compute" && !opsUi.computeLoaded) {
            opsController.refreshCompute()
        }
    }
    LaunchedEffect(opsController, dirtyScopes, activeFilter) {
        dirtyScopes?.collect { dirty -> opsController.onDirty(dirty, activeFilter) }
    }
    var snoozeTarget by remember { mutableStateOf<Pair<String, String>?>(null) }
    var stopRunTarget by remember { mutableStateOf<RoomRunStatusDto?>(null) }
    var stopTaskTarget by remember { mutableStateOf<TenantRunningTaskDto?>(null) }
    var snoozedExpanded by rememberSaveable { mutableStateOf(false) }
    val snoozedToast = stringResource(R.string.runwatch_snoozed_toast)
    val unsnoozedToast = stringResource(R.string.runwatch_unsnoozed_toast)
    val stopRequestedToast = stringResource(R.string.runwatch_stop_requested_toast)
    val taskStoppedToast = stringResource(R.string.runwatch_live_task_stopped_toast)
    fun report(okMessage: String): (ActionResponseDto) -> Unit = { resp ->
        if (resp.ok) onShowToast(okMessage) else resp.message?.takeIf { it.isNotBlank() }?.let(onShowToast)
    }

    val totalPending = scope.pendingDecisions.size + scope.blockedTerminals.size
    val showApprovals = activeFilter == "all" || activeFilter == "approvals"
    val showTerminals = activeFilter == "all" || activeFilter == "terminals"
    val visibleDecisions = if (showApprovals) scope.pendingDecisions else emptyList()
    val visibleTerminals = if (showTerminals) scope.blockedTerminals else emptyList()
    val snoozedDecisions = if (showApprovals) scope.snoozedDecisions else emptyList()
    val snoozedTerminals = if (showTerminals) scope.snoozedTerminals else emptyList()
    val isEmpty = visibleDecisions.isEmpty() && visibleTerminals.isEmpty() &&
        snoozedDecisions.isEmpty() && snoozedTerminals.isEmpty()

    val justNowLabel = stringResource(R.string.common_just_now)
    val approvedToast = stringResource(R.string.chat_approval_approved_toast)
    val skippedToast = stringResource(R.string.chat_approval_skipped_toast)
    val sentTerminalToast = stringResource(R.string.live_terminal_sent_toast)

    val tabs = listOf(
        TownTabItem(
            key = "all",
            label = stringResource(R.string.live_tab_all),
            count = totalPending.takeIf { it > 0 },
        ),
        TownTabItem(
            key = "approvals",
            label = stringResource(R.string.live_tab_approvals),
            count = scope.pendingDecisions.size,
        ),
        TownTabItem(
            key = "terminals",
            label = stringResource(R.string.live_tab_terminals),
            count = scope.blockedTerminals.size,
        ),
        TownTabItem(
            key = "runs",
            label = stringResource(R.string.runwatch_live_tab_runs),
            count = LiveRunsOrdering.runningCount(scope),
        ),
        TownTabItem(
            key = "agents",
            label = stringResource(R.string.ops_tab_agents),
            count = opsUi.agents.size.takeIf { it > 0 },
        ),
        TownTabItem(
            key = "compute",
            label = stringResource(R.string.ops_tab_compute),
            count = opsUi.computers.size.takeIf { it > 0 },
        ),
    )

    val pullState = rememberPullToRefreshState()

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding()
            .then(if (TownTheme.adaptive.useNavRail) Modifier.navigationBarsPadding() else Modifier),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 6.dp, top = 8.dp, bottom = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = stringResource(R.string.live_title),
                style = TownTheme.typography.rootHeader,
                color = colors.ink,
            )
            if (totalPending > 0) {
                TownBadge(
                    label = totalPending.toString(),
                    dotColor = colors.warn,
                )
            }
            Spacer(Modifier.weight(1f))
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_terminal,
                contentDescription = stringResource(R.string.terminals_nav_a11y),
                onClick = {
                    haptics?.tick()
                    onOpenTerminals()
                },
            )
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_refresh,
                contentDescription = stringResource(R.string.common_refresh),
                onClick = {
                    haptics?.tick()
                    onRefresh()
                },
            )
        }

        TownUnderlineTabs(
            tabs = tabs,
            selectedKey = activeFilter,
            onSelect = { activeFilter = it },
        )

        val effectiveRefreshing = isRefreshing ||
            (activeFilter == "agents" && opsUi.agentsLoading) ||
            (activeFilter == "compute" && opsUi.computeLoading)
        PullToRefreshBox(
            isRefreshing = effectiveRefreshing,
            onRefresh = {
                when (activeFilter) {
                    "agents" -> opsController.refreshAgents()
                    "compute" -> opsController.refreshCompute()
                }
                onRefresh()
            },
            state = pullState,
            indicator = {
                PullToRefreshDefaults.Indicator(
                    state = pullState,
                    isRefreshing = effectiveRefreshing,
                    modifier = Modifier.align(Alignment.TopCenter),
                    containerColor = colors.surface,
                    color = colors.ink,
                )
            },
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            TownReadableContainer(
                maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
                modifier = Modifier.fillMaxSize(),
            ) {
            if (activeFilter == "runs") {
                LiveRunsList(
                    runs = LiveRunsOrdering.sorted(scope.activeRuns),
                    tasks = scope.runningTasks,
                    roomNames = roomNames,
                    actorAvatars = scope.actorAvatars,
                    onWatchRun = onWatchRun,
                    onOpenRoom = onOpenRoom,
                    onStopRun = { stopRunTarget = it },
                    onStopTask = { stopTaskTarget = it },
                )
            } else if (activeFilter == "agents") {
                LiveAgentsSection(
                    ui = opsUi,
                    controller = opsController,
                    onOpenDirectAgent = onOpenDirectAgent,
                )
            } else if (activeFilter == "compute") {
                LiveComputeSection(
                    ui = opsUi,
                    controller = opsController,
                )
            } else if (isEmpty) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                ) {
                    item(key = "live_empty") {
                        Box(
                            modifier = Modifier
                                .fillParentMaxSize()
                                .padding(horizontal = 32.dp, vertical = 48.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(52.dp)
                                        .clip(CircleShape)
                                        .background(colors.successSoft),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    TownIcon(
                                        resId = R.drawable.ic_town_check,
                                        contentDescription = null,
                                        size = 24.dp,
                                        tint = colors.successDot,
                                    )
                                }
                                Text(
                                    text = stringResource(R.string.live_empty_title),
                                    style = TownTheme.typography.cardTitle,
                                    color = colors.ink,
                                    textAlign = TextAlign.Center,
                                )
                                Text(
                                    text = stringResource(R.string.live_empty_body),
                                    style = TownTheme.typography.meta,
                                    color = colors.inkMuted,
                                    textAlign = TextAlign.Center,
                                )
                            }
                        }
                    }
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(vertical = 8.dp),
                ) {
                    if (visibleDecisions.isEmpty() && visibleTerminals.isEmpty()) {
                        item(key = "live_clear") {
                            Text(
                                text = stringResource(R.string.live_empty_title),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
                            )
                        }
                    }
                    itemsIndexed(
                        items = visibleDecisions,
                        key = { _, item -> "dec_${item.card.decisionId}" },
                    ) { index, item ->
                        val decoded = remember(item.card) { item.card.decodeTyped() }
                        val headerLabels = remember(decoded, item.roomName) {
                            resolveApprovalHeaderLabels(decoded, item.roomName)
                        }
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 10.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = TownTheme.spacing.touchTarget)
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable(role = Role.Button) {
                                        haptics?.tick()
                                        onOpenRoom(item.roomId)
                                    }
                                    .padding(vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                TownAgentAvatar(
                                    resolved = scope.actorAvatars[item.card.requester.id],
                                    fallbackSeed = item.card.requester.id.ifBlank {
                                        headerLabels.roomLabel.ifBlank { item.roomId }
                                    },
                                    contentDescription = headerLabels.requesterName.ifBlank { headerLabels.roomLabel },
                                    size = 24.dp,
                                    cornerRadius = 6.dp,
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = headerLabels.combinedText,
                                        style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                                        color = colors.inkSecondary,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                Text(
                                    text = formatCompactTimestamp(item.createdAt, justNowLabel = justNowLabel),
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkSubtle,
                                )
                                Row(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(6.dp))
                                        .background(colors.muted)
                                        .padding(horizontal = 7.dp, vertical = 3.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = stringResource(R.string.live_jump_room),
                                        style = TownTheme.typography.badge,
                                        color = colors.inkSecondary,
                                        maxLines = 1,
                                    )
                                    TownIcon(
                                        resId = R.drawable.ic_town_chevron_right,
                                        contentDescription = null,
                                        size = 12.dp,
                                        tint = colors.inkMuted,
                                    )
                                }
                            }

                            DecisionCardView(
                                card = item.card,
                                currentActorId = currentActorId,
                                defaultExpanded = index == 0,
                                onOpenConfigureHint = { onShowToast(it) },
                                onSubmit = { submission, onDone ->
                                    val submitHandler = onSubmitDecision
                                    if (submitHandler != null) {
                                        submitHandler(item.roomId, item.card.decisionId, submission) { ok, err ->
                                            onDone(ok, err)
                                            if (ok) {
                                                val isDeny = submission.decision == DecisionVerb.DENY ||
                                                    submission.decision == DecisionVerb.SKIPPED
                                                onShowToast(if (isDeny) skippedToast else approvedToast)
                                            }
                                        }
                                    } else {
                                        onDecideCard(item.roomId, item.card.decisionId, submission.decision, submission.expectedVersion)
                                        onDone(true, null)
                                        val isDeny = submission.decision == DecisionVerb.DENY ||
                                            submission.decision == DecisionVerb.SKIPPED
                                        onShowToast(if (isDeny) skippedToast else approvedToast)
                                    }
                                },
                            )
                            if (nativeCoreActive) {
                                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                                    LiveTextAction(
                                        label = stringResource(R.string.runwatch_snooze),
                                        onClick = { snoozeTarget = NeedsYouItemKind.DECISION to item.card.decisionId },
                                    )
                                }
                            }
                        }

                        if (index < visibleDecisions.lastIndex || visibleTerminals.isNotEmpty()) {
                            TownHairline(startInset = 16.dp, endInset = 16.dp)
                        }
                    }

                    if (visibleTerminals.isNotEmpty()) {
                        if (activeFilter == "all") {
                            item(key = "terminals_header") {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 16.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    TownIcon(
                                        resId = R.drawable.ic_town_terminal,
                                        contentDescription = null,
                                        size = 15.dp,
                                        tint = colors.inkMuted,
                                    )
                                    Text(
                                        text = stringResource(R.string.terminals_title),
                                        style = TownTheme.typography.eyebrow,
                                        color = colors.inkMuted,
                                    )
                                }
                            }
                        }

                        itemsIndexed(
                            items = visibleTerminals,
                            key = { _, term -> "term_${term.id}" },
                        ) { idx, term ->
                            BlockedTerminalRow(
                                terminal = term,
                                onOpenDetail = {
                                    haptics?.tick()
                                    onOpenTerminalDetail(term.address, term.computerId)
                                },
                                onSendKey = { keyText ->
                                    haptics?.confirm()
                                    onReplyTerminal(term, keyText)
                                    onShowToast(sentTerminalToast)
                                },
                                onSnooze = if (nativeCoreActive) {
                                    { snoozeTarget = NeedsYouItemKind.HERDR_TERMINAL to term.id }
                                } else {
                                    null
                                },
                            )
                            if (idx < visibleTerminals.lastIndex) {
                                TownHairline(startInset = 16.dp, endInset = 16.dp)
                            }
                        }
                    }

                    snoozedSection(
                        decisions = snoozedDecisions,
                        terminals = snoozedTerminals,
                        expanded = snoozedExpanded,
                        onToggle = { snoozedExpanded = !snoozedExpanded },
                        onUnsnoozeDecision = {
                            ops.unsnooze(NeedsYouItemKind.DECISION, it.card.decisionId, report(unsnoozedToast))
                        },
                        onUnsnoozeTerminal = {
                            ops.unsnooze(NeedsYouItemKind.HERDR_TERMINAL, it.id, report(unsnoozedToast))
                        },
                    )
                }
            }
            }
        }
    }

    snoozeTarget?.let { (kind, id) ->
        SnoozePresetSheet(
            onDismiss = { snoozeTarget = null },
            onPick = { preset ->
                snoozeTarget = null
                ops.snooze(kind, id, preset, report(snoozedToast))
            },
        )
    }
    stopRunTarget?.let { run ->
        RunStopConfirmSheet(
            body = stringResource(
                R.string.runwatch_stop_body_named,
                run.agent.displayName.ifBlank { stringResource(R.string.common_default_agent) },
                roomNames[run.roomId].orEmpty().ifBlank { run.roomId },
            ),
            onDismiss = { stopRunTarget = null },
            onConfirm = {
                stopRunTarget = null
                ops.cancelRun(run.roomId, run.runId, report(stopRequestedToast))
            },
        )
    }
    stopTaskTarget?.let { task ->
        RunStopConfirmSheet(
            title = stringResource(R.string.runwatch_live_task_stop_title),
            confirmLabel = stringResource(R.string.runwatch_live_task_stop_confirm),
            body = stringResource(
                R.string.runwatch_live_task_stop_body,
                task.title.ifBlank { task.taskId },
                roomNames[task.originRoomId].orEmpty().ifBlank { task.originRoomId },
            ),
            onDismiss = { stopTaskTarget = null },
            onConfirm = {
                stopTaskTarget = null
                ops.cancelTask(task.originRoomId, task.taskId, report(taskStoppedToast))
            },
        )
    }
}

@Composable
private fun BlockedTerminalRow(
    terminal: BlockedTerminalDto,
    onOpenDetail: () -> Unit,
    onSendKey: (String) -> Unit,
    onSnooze: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val label = terminal.name?.takeIf { it.isNotBlank() } ?: terminal.address

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button, onClick = onOpenDetail),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = label,
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = listOfNotNull(
                        terminal.computerName.takeIf { it.isNotBlank() },
                        terminal.cwd,
                    ).joinToString(" · "),
                    style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TownBadge(
                label = stringResource(R.string.live_terminal_waiting),
                dotColor = colors.warn,
            )
            TownIcon(
                resId = R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 15.dp,
                tint = colors.inkSubtle,
            )
        }

        // Warm obsidian monospace plate (zero cold blue-slate cast); tapping opens Terminal Detail
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.codePlateBg)
                .border(0.75.dp, colors.codePlateBorder, RoundedCornerShape(10.dp))
                .clickable(role = Role.Button, onClick = onOpenDetail)
                .padding(horizontal = 11.dp, vertical = 9.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            val content = terminal.tail?.takeIf { it.isNotBlank() }
                ?: terminal.title?.takeIf { it.isNotBlank() }
                ?: stringResource(R.string.live_terminal_waiting)
            Text(
                text = content,
                style = TownTheme.typography.code.copy(fontSize = 11.sp, lineHeight = 16.sp),
                color = colors.codePlateInk,
            )
        }

        // Low-profile tactile keycaps inside 44dp accessible hit height (neutral Enter per DESIGN.md 5.8)
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TerminalKeycap(label = "y", onClick = { onSendKey("y\n") })
            TerminalKeycap(label = "n", onClick = { onSendKey("n\n") })
            TerminalKeycap(label = "Enter", onClick = { onSendKey("\n") })
            TerminalKeycap(label = "Esc", onClick = { onSendKey("\u001b") })
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = stringResource(R.string.live_terminal_risk_hint),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkSubtle,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (onSnooze != null) {
                LiveTextAction(label = stringResource(R.string.runwatch_snooze), onClick = onSnooze)
            }
        }
    }
}

@Composable
private fun TerminalKeycap(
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
        Box(
            modifier = Modifier
                .height(34.dp)
                .clip(RoundedCornerShape(7.dp))
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, RoundedCornerShape(7.dp))
                .padding(horizontal = 14.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = TownTheme.typography.code.copy(fontWeight = FontWeight.Medium),
                color = colors.ink,
            )
        }
    }
}

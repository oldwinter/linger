package dev.oldwinter.lingerx.ui.screens

import dev.oldwinter.lingerx.core.PendingDecisionDto
import dev.oldwinter.lingerx.ui.components.WorkspaceHeader
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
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
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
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
import dev.oldwinter.lingerx.core.LiveApprovalFocusAction
import dev.oldwinter.lingerx.core.LiveApprovalFocusRequest
import dev.oldwinter.lingerx.core.LiveApprovalFocusResolver
import dev.oldwinter.lingerx.core.LiveOpsController
import dev.oldwinter.lingerx.core.LiveRunsOrdering
import dev.oldwinter.lingerx.core.LiveScopeDto
import dev.oldwinter.lingerx.core.NeedsYouItemKind
import dev.oldwinter.lingerx.core.OpsController
import dev.oldwinter.lingerx.core.RoomRunStatusDto
import dev.oldwinter.lingerx.core.TenantRunningTaskDto
import dev.oldwinter.lingerx.core.TerminalOscStatusDto
import dev.oldwinter.lingerx.core.TerminalsLogic
import dev.oldwinter.lingerx.core.decodeTyped
import dev.oldwinter.lingerx.core.opsCoreGateway
import dev.oldwinter.lingerx.core.runCoreGateway
import dev.oldwinter.lingerx.core.sanitizeCliActionSingleLine
import dev.oldwinter.lingerx.ui.components.DecisionCardView
import dev.oldwinter.lingerx.ui.components.PullToRefreshThresholdHaptic
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.launch

private data class PendingTerminalKeyConfirm(
    val terminal: BlockedTerminalDto,
    val keyLabel: String,
    val keyText: String,
)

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
 * Locked Hybrid v2 Screen 05: Live Ops Hub.
 * Flush warm-paper list with 0.5dp hairlines, 4 consolidated underline tabs
 * (Needs You, Runs, Agents, Compute), top-bar Terminals shortcut with blocked pip,
 * pull-to-refresh, neutral TownBadge counters, collapsed-by-default decision diffs,
 * and warm obsidian terminal plates with tactile quick keycaps.
 */
internal data class LiveApprovalsEmptyActions(
    val showEmptyOpenAllTerminalsAction: Boolean,
    val showSnoozedClearOpenAllTerminalsAction: Boolean,
)

internal fun resolveLiveApprovalsEmptyActions(
    showTerminals: Boolean,
    isEmpty: Boolean,
    visibleDecisionsCount: Int,
    visibleTerminalsCount: Int,
    snoozedCount: Int,
): LiveApprovalsEmptyActions = LiveApprovalsEmptyActions(
    showEmptyOpenAllTerminalsAction = showTerminals && isEmpty,
    showSnoozedClearOpenAllTerminalsAction =
        showTerminals && !isEmpty && visibleDecisionsCount == 0 && visibleTerminalsCount == 0 && snoozedCount > 0,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LiveApprovalsScreen(
    scope: LiveScopeDto,
    onHost: () -> Unit,
    onReview: (PendingDecisionDto) -> Unit,
    onTaskSource: (TenantRunningTaskDto) -> Unit,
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
    online: Boolean = true,
    errorMessage: String? = null,
    liveHydrated: Boolean = true,
    liveHydrationRevision: Long = Long.MAX_VALUE,
    focusRequest: LiveApprovalFocusRequest? = null,
    onFocusConsumed: (Long) -> Unit = {},
    onActiveFilterChanged: (String) -> Unit = {},
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var activeFilter by rememberSaveable { mutableStateOf("overview") }
    val resolvedFilter = when (activeFilter) {
        "overview", "runs", "agents", "compute" -> activeFilter
        else -> "needs_you"
    }
    val needsYouListState = rememberLazyListState()
    val reduceMotion = rememberUpdatedState(TownTheme.powerState.reduceMotion)
    var highlightedDecisionId by remember { mutableStateOf<String?>(null) }
    var highlightedRoomId by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(resolvedFilter) {
        onActiveFilterChanged(resolvedFilter)
    }
    val coroutineScope = rememberCoroutineScope()
    val ops = remember(nativeCoreActive) { LiveOpsController(coroutineScope, runCoreGateway(nativeCoreActive)) }
    val opsController = remember(nativeCoreActive) {
        OpsController(coroutineScope, opsCoreGateway(nativeCoreActive), onToast = onShowToast)
    }
    val opsUi by opsController.state.collectAsState()
    LaunchedEffect(resolvedFilter, opsController) {
        if (resolvedFilter == "agents" && !opsUi.agentsLoaded) {
            opsController.refreshAgents()
        } else if (resolvedFilter == "compute" && !opsUi.computeLoaded) {
            opsController.refreshCompute()
        }
    }
    LaunchedEffect(opsController, dirtyScopes, resolvedFilter) {
        dirtyScopes?.collect { dirty -> opsController.onDirty(dirty, resolvedFilter) }
    }
    var snoozeTarget by remember { mutableStateOf<Pair<String, String>?>(null) }
    var stopRunTarget by remember { mutableStateOf<RoomRunStatusDto?>(null) }
    var stopTaskTarget by remember { mutableStateOf<TenantRunningTaskDto?>(null) }
    var destructiveTerminalConfirm by remember { mutableStateOf<PendingTerminalKeyConfirm?>(null) }
    var sendingTerminals by remember { mutableStateOf<Map<String, Long>>(emptyMap()) }
    var resumingRunIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var snoozedExpanded by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(scope.blockedTerminals) {
        if (sendingTerminals.isEmpty()) return@LaunchedEffect
        val liveByKey = scope.blockedTerminals.associate {
            it.address.ifBlank { it.id } to it.statusMs
        }
        val remaining = sendingTerminals.filter { (key, sentStatusMs) ->
            val currentMs = liveByKey[key]
            currentMs != null && currentMs == sentStatusMs
        }
        if (remaining.size != sendingTerminals.size) {
            sendingTerminals = remaining
        }
    }

    val snoozedToast = stringResource(R.string.runwatch_snoozed_toast)
    val unsnoozedToast = stringResource(R.string.runwatch_unsnoozed_toast)
    val stopRequestedToast = stringResource(R.string.runwatch_stop_requested_toast)
    val taskStoppedToast = stringResource(R.string.runwatch_live_task_stopped_toast)
    val resumedRunToast = stringResource(R.string.runwatch_recovery_resumed_toast)
    val resumeRunFailedToast = stringResource(R.string.runwatch_recovery_resume_failed_toast)
    fun report(okMessage: String): (ActionResponseDto) -> Unit = { resp ->
        if (resp.ok) onShowToast(okMessage) else resp.message?.takeIf { it.isNotBlank() }?.let(onShowToast)
    }
    fun handleResumeRun(run: RoomRunStatusDto) {
        if (run.runId in resumingRunIds) return
        resumingRunIds = resumingRunIds + run.runId
        ops.resumeRun(run.roomId, run.runId) { resp ->
            resumingRunIds = resumingRunIds - run.runId
            if (resp.ok) {
                onShowToast(resumedRunToast)
            } else {
                onShowToast(resp.message?.takeIf { it.isNotBlank() } ?: resumeRunFailedToast)
            }
        }
    }

    val triggerRefresh: () -> Unit = {
        when (resolvedFilter) {
            "agents" -> opsController.refreshAgents()
            "compute" -> opsController.refreshCompute()
        }
        onRefresh()
    }

    val showTerminals = dev.oldwinter.lingerx.ui.components.LocalModes.current?.session?.policy?.showTerminals != false
    val visibleDecisions = scope.pendingDecisions
    val visibleTerminals = if (showTerminals) scope.blockedTerminals else emptyList()
    val snoozedDecisions = scope.snoozedDecisions
    val snoozedTerminals = if (showTerminals) scope.snoozedTerminals else emptyList()
    val totalPending = visibleDecisions.size + visibleTerminals.size
    val isEmpty = visibleDecisions.isEmpty() && visibleTerminals.isEmpty() &&
        snoozedDecisions.isEmpty() && snoozedTerminals.isEmpty()

    // P2-G & #11: Honor targeted approval notification / shortcut focus requests by switching
    // straight to Needs You, waiting until live approvals hydrate (never consuming on empty offline
    // state), matching BOTH roomId and decisionId, and keying by exact item IDs (never `.size`).
    val visibleDecisionKeys = remember(visibleDecisions) {
        visibleDecisions.map { "${it.roomId}:${it.card.decisionId}" }
    }
    LaunchedEffect(
        focusRequest?.requestToken,
        focusRequest?.roomId,
        focusRequest?.decisionId,
        focusRequest?.requestedAtLiveRev,
        liveHydrated,
        liveHydrationRevision,
        isRefreshing,
        visibleDecisionKeys,
    ) {
        val req = focusRequest ?: return@LaunchedEffect
        val resolved = LiveApprovalFocusResolver.resolve(
            request = req,
            visibleDecisions = visibleDecisions,
            liveHydrated = liveHydrated,
            isRefreshing = isRefreshing,
            liveHydrationRevision = liveHydrationRevision,
        )
        if (resolved.switchToNeedsYou) {
            activeFilter = "needs_you"
        }
        when (resolved.action) {
            LiveApprovalFocusAction.WAIT_FOR_HYDRATION -> Unit
            LiveApprovalFocusAction.FOCUS_ITEM -> {
                highlightedDecisionId = req.decisionId
                highlightedRoomId = req.roomId
                val hasHeader = visibleDecisions.isNotEmpty() && visibleTerminals.isNotEmpty()
                val scrollIdx = resolved.targetIndex + if (hasHeader) 1 else 0
                needsYouListState.scrollToDestination(reduceMotion, scrollIdx)
                onFocusConsumed(req.requestToken)
            }
            LiveApprovalFocusAction.CONSUME_NO_MATCH -> {
                onFocusConsumed(req.requestToken)
            }
        }
    }
    val emptyActions = resolveLiveApprovalsEmptyActions(
        showTerminals = showTerminals,
        isEmpty = isEmpty,
        visibleDecisionsCount = visibleDecisions.size,
        visibleTerminalsCount = visibleTerminals.size,
        snoozedCount = snoozedDecisions.size + snoozedTerminals.size,
    )

    val justNowLabel = stringResource(R.string.common_just_now)
    val draftUnavailable = stringResource(R.string.graphite_draft_stale)
    val approvedToast = stringResource(R.string.chat_approval_approved_toast)
    val skippedToast = stringResource(R.string.chat_approval_skipped_toast)
    val sentTerminalToast = stringResource(R.string.live_terminal_sent_toast)

    val hostError = errorMessage?.takeIf { it.isNotBlank() }
    val inboxUnavailable = resolvedFilter in setOf("overview", "needs_you") &&
        nativeCoreActive && !scope.needsYouAvailable && !isRefreshing
    val liveStatusBannerMessage = when {
        hostError != null -> hostError
        !online -> stringResource(R.string.ops_live_offline_banner)
        inboxUnavailable -> stringResource(R.string.ops_live_unavailable_banner)
        else -> null
    }
    val liveStatusBannerIsError = hostError != null

    fun sendTerminalKeyOnce(term: BlockedTerminalDto, keyText: String) {
        val termKey = term.address.ifBlank { term.id }
        if (sendingTerminals.containsKey(termKey)) return
        sendingTerminals = sendingTerminals + (termKey to term.statusMs)
        haptics?.confirm()
        onReplyTerminal(term, keyText)
        onShowToast(sentTerminalToast)
        coroutineScope.launch {
            delay(2_500L)
            sendingTerminals = sendingTerminals - termKey
        }
    }

    val runningCount = LiveRunsOrdering.runningCount(scope)
    val tabs = listOf(
        TownTabItem("overview", stringResource(R.string.graphite_overview)),
        TownTabItem(
            key = "needs_you",
            label = stringResource(R.string.ops_live_tab_needs_you),
            count = totalPending.takeIf { it > 0 },
            isAttention = true,
        ),
        TownTabItem(
            key = "runs",
            label = stringResource(R.string.runwatch_live_tab_runs),
            count = runningCount.takeIf { it > 0 },
        ),
        TownTabItem(
            key = "agents",
            label = stringResource(R.string.ops_tab_agents),
            count = opsUi.agents.size.takeIf { it > 0 },
        ),
        TownTabItem(
            key = "compute",
            label = stringResource(R.string.ops_tab_compute),
            count = null,
        ),
    )

    val pullState = rememberPullToRefreshState()
    PullToRefreshThresholdHaptic(pullState)

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding()
            .then(if (TownTheme.adaptive.useNavRail) Modifier.navigationBarsPadding() else Modifier),
    ) {
        WorkspaceHeader(stringResource(R.string.live_title), onHost, actions = {
            if (showTerminals) {
                Box(contentAlignment = Alignment.Center) {
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_terminal,
                        contentDescription = stringResource(R.string.terminals_nav_a11y),
                        onClick = {
                            haptics?.tick()
                            onOpenTerminals()
                        },
                    )
                    if (scope.blockedTerminals.isNotEmpty()) {
                        Box(
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .padding(top = 10.dp, end = 9.dp)
                                .size(9.5.dp)
                                .clip(CircleShape)
                                .background(colors.canvasFlush)
                                .padding(1.25.dp)
                                .clip(CircleShape)
                                .background(colors.dangerDot),
                        )
                    }
                }
            }
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_refresh,
                contentDescription = stringResource(R.string.common_refresh),
                onClick = {
                    haptics?.tick()
                    triggerRefresh()
                },
            )
        })

        TownUnderlineTabs(
            tabs = tabs,
            selectedKey = resolvedFilter,
            onSelect = { activeFilter = it },
        )

        val contentBackdrop = if (resolvedFilter == "compute") colors.canvas else colors.canvasFlush

        if (liveStatusBannerMessage != null) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(contentBackdrop),
            ) {
                TownReadableContainer(
                    maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    TownNoticeBanner(
                        message = liveStatusBannerMessage,
                        isError = liveStatusBannerIsError,
                        isWarning = !liveStatusBannerIsError,
                        actionLabel = stringResource(R.string.common_retry),
                        onAction = triggerRefresh,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    )
                }
            }
        }

        val effectiveRefreshing = isRefreshing ||
            (resolvedFilter == "agents" && opsUi.agentsLoading) ||
            (resolvedFilter == "compute" && opsUi.computeLoading)
        PullToRefreshBox(
            isRefreshing = effectiveRefreshing,
            onRefresh = triggerRefresh,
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
                .fillMaxWidth()
                .background(contentBackdrop),
        ) {
            TownReadableContainer(
                maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
                modifier = Modifier.fillMaxSize(),
            ) {
            if (resolvedFilter == "overview" && !(isEmpty && scope.activeRuns.isEmpty() &&
                    scope.runningTasks.isEmpty() && liveStatusBannerMessage != null)) {
                LiveOverview(
                    scope, roomNames, onReview = onReview, onTaskSource = onTaskSource,
                    onInbox = { activeFilter = "needs_you" }, onOpenRoom = onOpenRoom,
                    onWatchRun = onWatchRun, onStopRun = { stopRunTarget = it },
                    onResumeRun = ::handleResumeRun, resumingRunIds = resumingRunIds,
                    onStopTask = { stopTaskTarget = it },
                )
            } else if (resolvedFilter == "runs") {
                LiveRunsList(
                    runs = LiveRunsOrdering.sorted(scope.activeRuns),
                    onTaskSource = onTaskSource,
                    tasks = scope.runningTasks,
                    roomNames = roomNames,
                    actorAvatars = scope.actorAvatars,
                    onWatchRun = onWatchRun,
                    onOpenRoom = onOpenRoom,
                    onStopRun = { stopRunTarget = it },
                    onResumeRun = ::handleResumeRun,
                    resumingRunIds = resumingRunIds,
                    onStopTask = { stopTaskTarget = it },
                )
            } else if (resolvedFilter == "agents") {
                LiveAgentsSection(
                    ui = opsUi,
                    controller = opsController,
                    onOpenDirectAgent = onOpenDirectAgent,
                )
            } else if (resolvedFilter == "compute") {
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
                            modifier = Modifier.fillParentMaxSize(),
                            contentAlignment = Alignment.Center,
                        ) {
                            when {
                                liveStatusBannerMessage != null -> TownEmptyState(
                                    iconRes = R.drawable.ic_town_alert,
                                    title = stringResource(
                                        if (!online) R.string.ops_live_offline_title else R.string.ops_live_unavailable_title,
                                    ),
                                    subtitle = liveStatusBannerMessage,
                                    actionLabel = stringResource(R.string.common_retry),
                                    onAction = triggerRefresh,
                                )
                                else -> TownEmptyState(
                                    iconRes = R.drawable.ic_town_check,
                                    title = stringResource(R.string.live_empty_title),
                                    subtitle = stringResource(R.string.live_empty_body),
                                    actionLabel = if (emptyActions.showEmptyOpenAllTerminalsAction) {
                                        stringResource(R.string.ops_live_open_all_terminals)
                                    } else {
                                        null
                                    },
                                    onAction = if (emptyActions.showEmptyOpenAllTerminalsAction) {
                                        onOpenTerminals
                                    } else {
                                        null
                                    },
                                )
                            }
                        }
                    }
                }
            } else {
                val showSectionHeaders = visibleDecisions.isNotEmpty() && visibleTerminals.isNotEmpty()
                LazyColumn(
                    state = needsYouListState,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(vertical = 8.dp),
                ) {
                    if (visibleDecisions.isEmpty() && visibleTerminals.isEmpty()) {
                        item(key = "live_clear") {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(start = 16.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = stringResource(R.string.live_empty_title),
                                    style = TownTheme.typography.meta,
                                    color = colors.inkMuted,
                                    modifier = Modifier.weight(1f),
                                )
                                if (emptyActions.showSnoozedClearOpenAllTerminalsAction) {
                                    LiveTextAction(
                                        label = stringResource(R.string.ops_live_open_all_terminals),
                                        onClick = onOpenTerminals,
                                    )
                                }
                            }
                        }
                    }
                    if (showSectionHeaders) {
                        item(key = "approvals_header") {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = "${stringResource(R.string.ops_live_section_approvals)} \u00B7 ${visibleDecisions.size}",
                                    style = TownTheme.typography.eyebrow.tabular(),
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                    itemsIndexed(
                        items = visibleDecisions,
                        key = { _, item -> "dec_${item.roomId}:${item.card.decisionId}" },
                    ) { index, item ->
                        val decoded = remember(item.card) { item.card.decodeTyped() }
                        val headerLabels = remember(decoded, item.roomName) {
                            resolveApprovalHeaderLabels(decoded, item.roomName)
                        }
                        val headerInteraction = remember { MutableInteractionSource() }
                        val headerBg = rememberRowPressBackground(headerInteraction)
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
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(headerBg)
                                    .clickable(
                                        interactionSource = headerInteraction,
                                        indication = null,
                                        role = Role.Button,
                                    ) {
                                        haptics?.tick()
                                        onReview(item)
                                    }
                                    .padding(horizontal = 4.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                TownAgentAvatar(
                                    resolved = scope.actorAvatars[item.card.requester.id],
                                    fallbackSeed = item.card.requester.id.ifBlank {
                                        headerLabels.roomLabel.ifBlank { item.roomId }
                                    },
                                    contentDescription = headerLabels.requesterName.ifBlank { headerLabels.roomLabel },
                                    size = 28.dp,
                                    cornerRadius = 8.dp,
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
                                    color = colors.inkMuted,
                                )
                                Row(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(6.dp))
                                        .background(colors.muted)
                                        .border(TownTheme.spacing.hairline, colors.borderHairline, RoundedCornerShape(6.dp))
                                        .padding(horizontal = 8.dp, vertical = 4.dp),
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
                                roomId = item.roomId,
                                card = item.card,
                                currentActorId = currentActorId,
                                defaultExpanded = item.card.decisionId == highlightedDecisionId &&
                                    (highlightedRoomId == null || item.roomId == highlightedRoomId),
                                onOpenConfigureHint = { onShowToast(it) },
                                onSubmit = { submission, onDone ->
                                    val submitHandler = onSubmitDecision
                                    if (submitHandler != null) {
                                        submitHandler(item.roomId, item.card.decisionId, submission) { ok, err ->
                                            onDone(ok, err)
                                            if (ok && !submission.outbound) {
                                                val isDeny = submission.decision == DecisionVerb.DENY ||
                                                    submission.decision == DecisionVerb.SKIPPED
                                                onShowToast(if (isDeny) skippedToast else approvedToast)
                                            }
                                        }
                                    } else if (submission.outbound) {
                                        onDone(false, draftUnavailable)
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
                        if (showSectionHeaders) {
                            item(key = "terminals_header") {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(start = 16.dp, end = 6.dp, top = 4.dp, bottom = 2.dp),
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
                                        text = "${stringResource(R.string.ops_live_section_blocked_terminals)} \u00B7 ${visibleTerminals.size}",
                                        style = TownTheme.typography.eyebrow.tabular(),
                                        color = colors.inkMuted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    LiveTextAction(
                                        label = stringResource(R.string.ops_live_open_all_terminals),
                                        onClick = onOpenTerminals,
                                    )
                                }
                            }
                        }

                        itemsIndexed(
                            items = visibleTerminals,
                            key = { _, term -> "term_${term.id}" },
                        ) { idx, term ->
                            val termKey = term.address.ifBlank { term.id }
                            BlockedTerminalRow(
                                terminal = term,
                                sending = sendingTerminals.containsKey(termKey),
                                onOpenDetail = {
                                    haptics?.tick()
                                    onOpenTerminalDetail(term.address, term.computerId)
                                },
                                onSendKey = { keyText ->
                                    sendTerminalKeyOnce(term, keyText)
                                },
                                onRequestDestructiveConfirm = { keyLabel, keyText ->
                                    haptics?.confirm()
                                    destructiveTerminalConfirm = PendingTerminalKeyConfirm(
                                        terminal = term,
                                        keyLabel = keyLabel,
                                        keyText = keyText,
                                    )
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
                        onOpenDecision = onReview,
                        onOpenTerminal = { onOpenTerminalDetail(it.address, it.computerId) },
                    )
                }
            }
            }
        }
    }

    destructiveTerminalConfirm?.let { pending ->
        val term = pending.terminal
        val confirmBody = term.blockReason?.takeIf { it.isNotBlank() }
            ?: term.tail?.takeIf { it.isNotBlank() }
            ?: term.title?.takeIf { it.isNotBlank() }
            ?: stringResource(R.string.terminals_detail_blocked_fallback)
        TownConfirmSheet(
            title = stringResource(R.string.terminals_confirm_enter_title),
            body = confirmBody,
            confirmLabel = stringResource(R.string.terminals_confirm_key_cta, pending.keyLabel),
            destructive = true,
            onDismiss = { destructiveTerminalConfirm = null },
            onConfirm = {
                destructiveTerminalConfirm = null
                sendTerminalKeyOnce(term, pending.keyText)
            },
        )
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
        TownConfirmSheet(
            title = stringResource(R.string.runwatch_stop_title),
            body = stringResource(
                R.string.runwatch_stop_body_named,
                run.agent.displayName.ifBlank { stringResource(R.string.common_default_agent) },
                roomNames[run.roomId].orEmpty().ifBlank { run.roomId },
            ),
            confirmLabel = stringResource(R.string.runwatch_stop_now),
            cancelLabel = stringResource(R.string.runwatch_keep_running),
            destructive = true,
            onDismiss = { stopRunTarget = null },
            onConfirm = {
                stopRunTarget = null
                ops.cancelRun(run.roomId, run.runId, report(stopRequestedToast))
            },
        )
    }
    stopTaskTarget?.let { task ->
        TownConfirmSheet(
            title = stringResource(R.string.runwatch_live_task_stop_title),
            body = stringResource(
                R.string.runwatch_live_task_stop_body,
                task.title.ifBlank { task.taskId },
                roomNames[task.originRoomId].orEmpty().ifBlank { task.originRoomId },
            ),
            confirmLabel = stringResource(R.string.runwatch_live_task_stop_confirm),
            cancelLabel = stringResource(R.string.runwatch_keep_running),
            destructive = true,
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
    sending: Boolean,
    onOpenDetail: () -> Unit,
    onSendKey: (String) -> Unit,
    onRequestDestructiveConfirm: (keyLabel: String, keyText: String) -> Unit,
    onSnooze: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val label = terminal.name?.takeIf { it.isNotBlank() } ?: terminal.address
    val isDestructiveBlock = remember(terminal.blockKind) {
        TerminalsLogic.isDestructiveBlockKind(
            TerminalOscStatusDto(kind = terminal.blockKind.orEmpty()),
        )
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TownTheme.spacing.touchTarget)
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
                    ).joinToString(" \u00B7 "),
                    style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (sending) {
                CircularProgressIndicator(
                    modifier = Modifier.size(14.dp),
                    strokeWidth = 1.6.dp,
                    color = colors.inkMuted,
                )
            }
            TownBadge(
                label = stringResource(R.string.live_terminal_waiting),
                dotColor = colors.needsYouInk,
                backgroundColor = colors.needsYouBg,
                textColor = colors.needsYouInk,
                borderColor = colors.needsYouBorder,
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

        // Low-profile tactile keycaps inside 44x44dp accessible hit targets; safe Enter elevated
        // in primary ink, high-risk Enter & y styled neutrally and gated by confirmation (DESIGN.md 5.8)
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TerminalKeycap(
                label = "y",
                enabled = !sending,
                onClick = {
                    if (isDestructiveBlock) {
                        onRequestDestructiveConfirm("y", "y\n")
                    } else {
                        onSendKey("y\n")
                    }
                },
            )
            TerminalKeycap(
                label = "n",
                enabled = !sending,
                onClick = { onSendKey("n\n") },
            )
            TerminalKeycap(
                label = "Enter",
                primary = !isDestructiveBlock,
                enabled = !sending,
                onClick = {
                    if (isDestructiveBlock) {
                        onRequestDestructiveConfirm("Enter", "\n")
                    } else {
                        onSendKey("\n")
                    }
                },
            )
            TerminalKeycap(
                label = "Esc",
                enabled = !sending,
                onClick = { onSendKey("\u001b") },
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = stringResource(R.string.live_terminal_risk_hint),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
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
    primary: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(7.dp)
    val bg = when {
        !enabled -> colors.muted
        primary -> colors.ink
        else -> colors.surface
    }
    val fg = when {
        !enabled -> colors.inkSubtle
        primary -> colors.onPrimary
        else -> colors.ink
    }
    val borderColor = when {
        !enabled -> colors.borderHairline
        primary -> colors.ink
        else -> colors.borderHairline
    }
    Box(
        modifier = Modifier
            .defaultMinSize(
                minWidth = TownTheme.spacing.touchTarget,
                minHeight = TownTheme.spacing.touchTarget,
            )
            .clip(shape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .height(34.dp)
                .defaultMinSize(minWidth = 38.dp)
                .clip(shape)
                .background(bg)
                .border(0.75.dp, borderColor, shape)
                .padding(horizontal = 12.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = TownTheme.typography.code.copy(fontWeight = FontWeight.Medium),
                color = fg,
            )
        }
    }
}

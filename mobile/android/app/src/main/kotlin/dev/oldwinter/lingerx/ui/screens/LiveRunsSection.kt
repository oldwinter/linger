package dev.oldwinter.lingerx.ui.screens

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.BlockedTerminalDto
import dev.oldwinter.lingerx.core.DecisionKind
import dev.oldwinter.lingerx.core.LiveScopeDto
import dev.oldwinter.lingerx.core.PendingDecisionDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomRunStatusDto
import dev.oldwinter.lingerx.core.RunPresentationFold
import dev.oldwinter.lingerx.core.RunRecoveryBadgeKind
import dev.oldwinter.lingerx.core.RunStatus
import dev.oldwinter.lingerx.core.SnoozePreset
import dev.oldwinter.lingerx.core.TenantRunningTaskDto
import dev.oldwinter.lingerx.core.decodeTyped
import dev.oldwinter.lingerx.core.sanitizeCliActionSingleLine
import dev.oldwinter.lingerx.ui.components.ActivityHeading
import dev.oldwinter.lingerx.ui.components.LiveQueuePrimaryAction
import dev.oldwinter.lingerx.ui.components.LiveQueueVisualState
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.components.decisionCardDisplayTitle
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.components.resolveLiveRunQueuePresentation
import dev.oldwinter.lingerx.ui.components.resolveLiveTaskQueuePresentation
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

@StringRes
internal fun resolveLiveRunActionLabelRes(
    action: LiveQueuePrimaryAction,
    isCapExhausted: Boolean,
    isResuming: Boolean,
): Int = when (action) {
    LiveQueuePrimaryAction.STOP -> R.string.runwatch_live_stop
    LiveQueuePrimaryAction.RESUME -> when {
        isResuming -> R.string.runwatch_recovery_resuming
        isCapExhausted -> R.string.runwatch_recovery_resume_anyway
        else -> R.string.runwatch_recovery_resume
    }
    LiveQueuePrimaryAction.WATCH,
    LiveQueuePrimaryAction.OPEN_SOURCE,
    -> R.string.runwatch_live_watch
}

/** Live tab "Runs" filter: agent runs and background tasks across rooms. */
@Composable
fun LiveRunsList(
    runs: List<RoomRunStatusDto>,
    tasks: List<TenantRunningTaskDto>,
    roomNames: Map<String, String>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onWatchRun: (roomId: String, runId: String) -> Unit,
    onOpenRoom: (String) -> Unit,
    onStopRun: (RoomRunStatusDto) -> Unit,
    onStopTask: (TenantRunningTaskDto) -> Unit,
    onTaskSource: (TenantRunningTaskDto) -> Unit,
    onResumeRun: (RoomRunStatusDto) -> Unit = { onWatchRun(it.roomId, it.runId) },
    resumingRunIds: Set<String> = emptySet(),
) {
    if (runs.isEmpty() && tasks.isEmpty()) {
        LazyColumn(modifier = Modifier.fillMaxSize()) {
            item(key = "runs_empty") {
                Box(
                    modifier = Modifier.fillParentMaxSize(),
                    contentAlignment = Alignment.Center,
                ) {
                    TownEmptyState(
                        iconRes = R.drawable.ic_town_live,
                        title = stringResource(R.string.runwatch_live_runs_empty_title),
                        subtitle = stringResource(R.string.runwatch_live_runs_empty_body),
                    )
                }
            }
        }
        return
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(vertical = 8.dp),
    ) {
        if (runs.isNotEmpty()) {
            item(key = "runs_header") { LiveEyebrow(stringResource(R.string.runwatch_live_runs_section)) }
            itemsIndexed(items = runs, key = { _, run -> "run_${run.runId}" }) { _, run ->
                LiveRunRow(
                    run = run,
                    roomName = roomNames[run.roomId].orEmpty().ifBlank { run.roomId },
                    avatar = actorAvatars[run.agent.id],
                    resuming = run.runId in resumingRunIds,
                    onWatch = { onWatchRun(run.roomId, run.runId) },
                    onStop = { onStopRun(run) },
                    onResume = { onResumeRun(run) },
                )
            }
        }
        if (tasks.isNotEmpty()) {
            item(key = "tasks_header") { LiveEyebrow(stringResource(R.string.runwatch_live_tasks_section)) }
            itemsIndexed(items = tasks, key = { _, task -> "task_${task.taskId}" }) { _, task ->
                val targetRoom = task.originRoomId.ifBlank { task.assigneeRoomId }
                LiveTaskRow(
                    task = task,
                    roomName = roomNames[task.originRoomId].orEmpty().ifBlank { task.originRoomId },
                    avatar = actorAvatars[task.assigneeAgentId],
                    onOpenRoom = targetRoom.takeIf { it.isNotBlank() }?.let { id -> { onOpenRoom(id) } },
                    onStop = if (task.originRoomId.isNotBlank() && task.taskId.isNotBlank()) {
                        { onStopTask(task) }
                    } else {
                        null
                    },
                    onSource = if (task.workItemId.isNotBlank()) {
                        { onTaskSource(task) }
                    } else {
                        null
                    },
                )
            }
        }
    }
}

@Composable
private fun LiveEyebrow(text: String) {
    Text(
        text = text,
        style = TownTheme.typography.eyebrow,
        color = TownTheme.colors.inkMuted,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
    )
}

@Composable
private fun LiveRunRow(
    run: RoomRunStatusDto,
    roomName: String,
    avatar: ResolvedAvatarDto?,
    resuming: Boolean,
    onWatch: () -> Unit,
    onStop: () -> Unit,
    onResume: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val name = run.agent.displayName.ifBlank { stringResource(R.string.common_default_agent) }
    val recovery = remember(run) { RunPresentationFold.recoverySummary(run) }
    val presentation = remember(run.status, run.isActive, recovery.canManualResume) {
        resolveLiveRunQueuePresentation(
            status = run.status,
            isActive = run.isActive,
            canManualResume = recovery.canManualResume,
        )
    }
    val interactionSource = remember { MutableInteractionSource() }
    val cardBg = rememberRowPressBackground(interactionSource, baseColor = colors.surface)
    val shape = TownTheme.shapes.card
    val borderWidth = if (colors.isDark) 0.75.dp else TownTheme.spacing.hairline
    val elapsed = elapsedLabel(run.createdAt)
    val (dot, pillBg, pillFg, pillBorder) = when (presentation.state) {
        LiveQueueVisualState.ACTIVE -> arrayOf(colors.infoDot, colors.muted, colors.inkSecondary, colors.borderHairline)
        LiveQueueVisualState.WAITING -> arrayOf(colors.needsYouInk, colors.needsYouBg, colors.needsYouInk, colors.needsYouBorder)
        LiveQueueVisualState.COMPLETED -> arrayOf(colors.successDot, colors.muted, colors.inkSecondary, colors.borderHairline)
        LiveQueueVisualState.BLOCKED -> arrayOf(colors.dangerDot, colors.dangerSoft, colors.danger, colors.danger.copy(alpha = 0.28f))
    }

    Row(
        modifier = Modifier
            .padding(horizontal = 16.dp, vertical = 5.dp)
            .fillMaxWidth()
            .heightIn(min = 64.dp)
            .clip(shape)
            .background(cardBg)
            .border(borderWidth, colors.borderHairline, shape)
            .clickable(
                interactionSource = interactionSource,
                indication = null,
                role = Role.Button,
            ) {
                haptics?.tick()
                onWatch()
            }
            .padding(start = 14.dp, end = 10.dp, top = 12.dp, bottom = 12.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        TownAgentAvatar(
            resolved = avatar,
            fallbackSeed = run.agent.id.ifBlank { name },
            contentDescription = name,
            size = TownTheme.spacing.rowIconWell,
            cornerRadius = 11.dp,
            cutoutColor = cardBg,
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = name,
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (!elapsed.isNullOrBlank()) {
                    Text(
                        text = elapsed,
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                    )
                }
            }
            if (roomName.isNotBlank()) {
                Text(
                    text = roomName,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            val recoveryBadge = recoveryBadgeLabel(recovery)
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    modifier = Modifier.weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TownBadge(
                        label = runStatusLabel(run.status),
                        dotColor = dot,
                        backgroundColor = pillBg,
                        textColor = pillFg,
                        borderColor = pillBorder,
                    )
                    if (recoveryBadge != null) {
                        TownBadge(
                            label = recoveryBadge,
                            dotColor = if (recovery.badgeKind == RunRecoveryBadgeKind.AUTO_RESUMED) {
                                colors.infoDot
                            } else {
                                colors.inkMuted
                            },
                            borderColor = colors.borderHairline,
                        )
                    }
                }
                val actionLabel = stringResource(
                    resolveLiveRunActionLabelRes(
                        action = presentation.primaryAction,
                        isCapExhausted = recovery.isCapExhausted,
                        isResuming = resuming,
                    ),
                )
                when (presentation.primaryAction) {
                    LiveQueuePrimaryAction.STOP -> LiveTextAction(
                        label = actionLabel,
                        danger = true,
                        onClick = onStop,
                    )
                    LiveQueuePrimaryAction.RESUME -> LiveTextAction(
                        label = actionLabel,
                        onClick = { if (!resuming) onResume() },
                    )
                    LiveQueuePrimaryAction.WATCH,
                    LiveQueuePrimaryAction.OPEN_SOURCE,
                    -> LiveTextAction(
                        label = actionLabel,
                        onClick = onWatch,
                    )
                }
            }
        }
    }
}

@Composable
private fun LiveTaskRow(
    task: TenantRunningTaskDto,
    roomName: String,
    avatar: ResolvedAvatarDto?,
    onOpenRoom: (() -> Unit)?,
    onStop: (() -> Unit)?,
    onSource: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val agent = task.assigneeName.ifBlank { task.assigneeAgentId }.ifBlank { stringResource(R.string.common_default_agent) }
    val presentation = remember(task.isWaitingForApproval, onSource != null, onStop != null) {
        resolveLiveTaskQueuePresentation(
            isWaitingForApproval = task.isWaitingForApproval,
            hasSourceAnchor = onSource != null,
            canStop = onStop != null,
        )
    }
    val interactionSource = remember { MutableInteractionSource() }
    val cardBg = rememberRowPressBackground(interactionSource, baseColor = colors.surface)
    val shape = TownTheme.shapes.card
    val borderWidth = if (colors.isDark) 0.75.dp else TownTheme.spacing.hairline
    val elapsed = elapsedLabel(task.startedAt)
    val subtitle = listOfNotNull(agent, roomName.takeIf { it.isNotBlank() }).joinToString(" · ")

    Row(
        modifier = Modifier
            .padding(horizontal = 16.dp, vertical = 5.dp)
            .fillMaxWidth()
            .heightIn(min = 64.dp)
            .clip(shape)
            .background(cardBg)
            .border(borderWidth, colors.borderHairline, shape)
            .clickable(
                interactionSource = interactionSource,
                indication = null,
                enabled = onOpenRoom != null,
                role = Role.Button,
            ) {
                haptics?.tick()
                onOpenRoom?.invoke()
            }
            .padding(start = 14.dp, end = 10.dp, top = 12.dp, bottom = 12.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        TownAgentAvatar(
            resolved = avatar,
            fallbackSeed = task.assigneeAgentId.ifBlank { agent },
            contentDescription = agent,
            size = TownTheme.spacing.rowIconWell,
            cornerRadius = 11.dp,
            cutoutColor = cardBg,
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = task.title.ifBlank { task.taskId },
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (!elapsed.isNullOrBlank()) {
                    Text(
                        text = elapsed,
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                    )
                }
            }
            if (subtitle.isNotBlank()) {
                Text(
                    text = subtitle,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (task.latestSummary.isNotBlank()) {
                Text(
                    text = task.latestSummary,
                    style = TownTheme.typography.meta,
                    color = colors.inkSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                if (presentation.state == LiveQueueVisualState.WAITING) {
                    TownBadge(
                        label = stringResource(R.string.runwatch_live_task_waiting),
                        dotColor = colors.needsYouInk,
                        backgroundColor = colors.needsYouBg,
                        textColor = colors.needsYouInk,
                        borderColor = colors.needsYouBorder,
                    )
                } else {
                    TownBadge(
                        label = stringResource(R.string.runwatch_live_task_running),
                        dotColor = colors.successDot,
                        borderColor = colors.borderHairline,
                    )
                }
                when (presentation.primaryAction) {
                    LiveQueuePrimaryAction.STOP -> if (onStop != null) {
                        LiveTextAction(
                            label = stringResource(R.string.runwatch_live_stop),
                            danger = true,
                            onClick = onStop,
                        )
                    }
                    LiveQueuePrimaryAction.OPEN_SOURCE -> if (onSource != null) {
                        LiveTextAction(
                            label = stringResource(R.string.graphite_source),
                            onClick = onSource,
                        )
                    }
                    LiveQueuePrimaryAction.RESUME,
                    LiveQueuePrimaryAction.WATCH,
                    -> Unit
                }
            }
        }
    }
}

/** Quiet text action with a 44dp touch target (Watch, Stop, Snooze, Unsnooze). */
@Composable
fun LiveTextAction(
    label: String,
    onClick: () -> Unit,
    danger: Boolean = false,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Box(
        modifier = Modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(RoundedCornerShape(8.dp))
            .clickable(role = Role.Button) {
                haptics?.tick()
                onClick()
            }
            .padding(horizontal = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
            color = if (danger) colors.danger else colors.ink,
            maxLines = 1,
        )
    }
}

/** Bottom sheet with the three cross-device snooze presets. */
@Composable
fun SnoozePresetSheet(
    onDismiss: () -> Unit,
    onPick: (SnoozePreset) -> Unit,
) {
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.runwatch_snooze_title),
        subtitle = stringResource(R.string.runwatch_snooze_subtitle),
        centerHeader = true,
        contentPadding = PaddingValues(vertical = 6.dp),
    ) {
        listOf(
            SnoozePreset.ONE_HOUR to R.string.runwatch_snooze_1h,
            SnoozePreset.LATER_TODAY to R.string.runwatch_snooze_later,
            SnoozePreset.TOMORROW to R.string.runwatch_snooze_tomorrow,
        ).forEach { (preset, label) ->
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_pause,
                label = stringResource(label),
                onClick = { onPick(preset) },
                showChevron = false,
            )
        }
    }
}

/** Collapsed "Snoozed" section appended to the Live inbox list. */
fun LazyListScope.snoozedSection(
    decisions: List<PendingDecisionDto>,
    terminals: List<BlockedTerminalDto>,
    expanded: Boolean,
    onToggle: () -> Unit,
    onUnsnoozeDecision: (PendingDecisionDto) -> Unit,
    onUnsnoozeTerminal: (BlockedTerminalDto) -> Unit,
    onOpenDecision: ((PendingDecisionDto) -> Unit)? = null,
    onOpenTerminal: ((BlockedTerminalDto) -> Unit)? = null,
) {
    val total = decisions.size + terminals.size
    if (total == 0) return
    item(key = "snoozed_header") {
        val colors = TownTheme.colors
        val haptics = TownTheme.haptics
        TownHairline(startInset = 16.dp, endInset = 16.dp)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TownTheme.spacing.touchTarget)
                .clickable(role = Role.Button) {
                    haptics?.tick()
                    onToggle()
                }
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TownIcon(
                resId = if (expanded) R.drawable.ic_town_chevron_down else R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 13.dp,
                tint = colors.inkMuted,
            )
            Text(
                text = stringResource(R.string.runwatch_snoozed_section),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                modifier = Modifier.weight(1f),
            )
            TownBadge(label = total.toString())
        }
    }
    if (!expanded) return
    decisions.forEach { item ->
        item(key = "snoozed_dec_${item.card.decisionId}") {
            val decoded = remember(item.card) { item.card.decodeTyped() }
            val title = decoded.safeNonCliSummary(preferCommand = false) ?: decisionCardDisplayTitle(decoded)
            val requester = decoded.safeRequesterDisplayName()
            val roomLabel = if (decoded.kind == DecisionKind.CLI_ACTION_CONFIRMATION) {
                sanitizeCliActionSingleLine(item.roomName, 80)
            } else {
                item.roomName
            }
            SnoozedRow(
                title = title,
                subtitle = listOf(requester, roomLabel).filter { it.isNotBlank() }
                    .joinToString(" \u00B7 "),
                snoozedUntil = item.snoozedUntil,
                onClick = if (onOpenDecision != null && item.roomId.isNotBlank()) {
                    { onOpenDecision(item) }
                } else {
                    null
                },
                onUnsnooze = { onUnsnoozeDecision(item) },
            )
        }
    }
    terminals.forEach { term ->
        item(key = "snoozed_term_${term.id}") {
            SnoozedRow(
                title = term.name?.takeIf { it.isNotBlank() } ?: term.address,
                subtitle = listOfNotNull(term.computerName.takeIf { it.isNotBlank() }, term.cwd).joinToString(" \u00B7 "),
                snoozedUntil = term.snoozedUntil,
                onClick = if (onOpenTerminal != null && term.address.isNotBlank()) {
                    { onOpenTerminal(term) }
                } else {
                    null
                },
                onUnsnooze = { onUnsnoozeTerminal(term) },
            )
        }
    }
}

@Composable
private fun SnoozedRow(
    title: String,
    subtitle: String,
    snoozedUntil: String?,
    onClick: (() -> Unit)? = null,
    onUnsnooze: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .then(
                if (onClick != null) {
                    Modifier.clickable(role = Role.Button) {
                        haptics?.tick()
                        onClick()
                    }
                } else {
                    Modifier
                },
            )
            .padding(start = 35.dp, end = 8.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = title,
                style = TownTheme.typography.rowTitle,
                color = colors.inkSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val until = formatCompactTimestamp(snoozedUntil)
            Text(
                text = listOfNotNull(
                    subtitle.takeIf { it.isNotBlank() },
                    until.takeIf { it.isNotBlank() }?.let { stringResource(R.string.runwatch_snoozed_until, it) },
                ).joinToString(" \u00B7 "),
                style = TownTheme.typography.meta.tabular(),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        LiveTextAction(label = stringResource(R.string.runwatch_unsnooze), onClick = onUnsnooze)
    }
}

internal data class LiveOverviewProjection(
    val pending: List<PendingDecisionDto>,
    val waiting: List<TenantRunningTaskDto>,
    val terminals: List<BlockedTerminalDto>,
    val active: List<RoomRunStatusDto>,
    val working: List<TenantRunningTaskDto>,
    val completed: List<RoomRunStatusDto>,
    val others: List<RoomRunStatusDto>,
    val runsCount: Int,
    val tasksCount: Int,
) {
    val needs: Int get() = pending.size + terminals.size + waiting.size
    val isEmpty: Boolean get() = needs == 0 && runsCount == 0 && tasksCount == 0
}

internal fun projectLiveOverview(
    scope: LiveScopeDto,
    includeTerminals: Boolean = true,
): LiveOverviewProjection {
    val pending = scope.pendingDecisions.filter { it.card.isPending && !it.snoozed }
        .distinctBy { it.roomId to it.card.decisionId }
    val runs = scope.activeRuns.distinctBy { it.roomId to it.runId }
    val tasks = scope.runningTasks.distinctBy { it.originRoomId to it.taskId }
    val waiting = tasks.filter { it.isWaitingForApproval }
    val terminals = if (includeTerminals) scope.blockedTerminals.filterNot { it.snoozed } else emptyList()
    val active = runs.filter { it.isActive }
    val completed = runs.filter { it.status == RunStatus.COMPLETED }
    val others = runs.filter { !it.isActive && it.status != RunStatus.COMPLETED }
    val working = tasks.filterNot { it.isWaitingForApproval }
    return LiveOverviewProjection(
        pending = pending,
        waiting = waiting,
        terminals = terminals,
        active = active,
        working = working,
        completed = completed,
        others = others,
        runsCount = runs.size,
        tasksCount = tasks.size,
    )
}

@Composable
internal fun LiveOverview(
    scope: LiveScopeDto,
    names: Map<String, String>,
    onReview: (PendingDecisionDto) -> Unit,
    onInbox: () -> Unit,
    onOpenRoom: (String) -> Unit,
    onWatchRun: (String, String) -> Unit,
    onStopRun: (RoomRunStatusDto) -> Unit,
    onStopTask: (TenantRunningTaskDto) -> Unit,
    onTaskSource: (TenantRunningTaskDto) -> Unit,
    onResumeRun: (RoomRunStatusDto) -> Unit = { onWatchRun(it.roomId, it.runId) },
    resumingRunIds: Set<String> = emptySet(),
) {
    val colors = TownTheme.colors
    val showTerminals = dev.oldwinter.lingerx.ui.components.LocalModes.current?.session?.policy?.showTerminals != false
    val projection = projectLiveOverview(scope, includeTerminals = showTerminals)
    val pending = projection.pending
    val waiting = projection.waiting
    val terminals = projection.terminals
    val needs = projection.needs
    val active = projection.active
    val completed = projection.completed
    val others = projection.others
    val working = projection.working
    fun LazyListScope.runsSection(rows: List<RoomRunStatusDto>) {
        items(rows, key = { "run:${it.roomId}:${it.runId}" }) { run ->
            LiveRunRow(
                run = run,
                roomName = names[run.roomId].orEmpty(),
                avatar = scope.actorAvatars[run.agent.id],
                resuming = run.runId in resumingRunIds,
                onWatch = { onWatchRun(run.roomId, run.runId) },
                onStop = { onStopRun(run) },
                onResume = { onResumeRun(run) },
            )
        }
    }
    fun LazyListScope.tasksSection(rows: List<TenantRunningTaskDto>) {
        items(rows, key = { "task:${it.originRoomId}:${it.taskId}" }) { task ->
            val room = task.originRoomId.ifBlank { task.assigneeRoomId }
            LiveTaskRow(
                task = task,
                roomName = names[room].orEmpty(),
                avatar = scope.actorAvatars[task.assigneeAgentId],
                onOpenRoom = room.takeIf { it.isNotBlank() }?.let { { onOpenRoom(room) } },
                onStop = if (task.originRoomId.isBlank() || task.taskId.isBlank()) null else { { onStopTask(task) } },
                onSource = if (task.workItemId.isNotBlank()) { { onTaskSource(task) } } else null,
            )
        }
    }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 18.dp)) {
        if (needs > 0) {
            item { ActivityHeading(stringResource(R.string.graphite_needs), needs, colors.needsYouInk, attention = true) }
            items(pending, key = { "card:${it.roomId}:${it.card.decisionId}" }) { pending ->
                PendingRequestRow(pending, scope.actorAvatars, { onReview(pending) })
            }
            tasksSection(waiting)
            items(terminals, key = { "term:${it.id}" }) { term ->
                val interactionSource = remember { MutableInteractionSource() }
                val cardBg = rememberRowPressBackground(interactionSource, baseColor = colors.surface)
                val shape = TownTheme.shapes.card
                val borderWidth = if (colors.isDark) 0.75.dp else TownTheme.spacing.hairline
                Row(
                    modifier = Modifier
                        .padding(horizontal = 16.dp, vertical = 5.dp)
                        .fillMaxWidth()
                        .heightIn(min = 64.dp)
                        .clip(shape)
                        .background(cardBg)
                        .border(borderWidth, colors.borderHairline, shape)
                        .clickable(
                            interactionSource = interactionSource,
                            indication = null,
                            role = Role.Button,
                            onClick = onInbox,
                        )
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    BotIconWell(backgroundColor = colors.needsYouBg, borderColor = colors.needsYouBorder) {
                        TownIcon(R.drawable.ic_town_terminal, null, 19.dp, colors.needsYouInk)
                    }
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(
                            text = term.name?.takeIf { it.isNotBlank() } ?: stringResource(R.string.ops_live_section_blocked_terminals),
                            style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (term.computerName.isNotBlank()) {
                            Text(
                                text = term.computerName,
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    TownBadge(
                        label = stringResource(R.string.live_terminal_waiting),
                        dotColor = colors.needsYouInk,
                        backgroundColor = colors.needsYouBg,
                        textColor = colors.needsYouInk,
                        borderColor = colors.needsYouBorder,
                    )
                }
            }
        }
        if (active.isNotEmpty() || working.isNotEmpty()) {
            item { ActivityHeading(stringResource(R.string.runwatch_status_active), active.size + working.size, colors.successDot) }
            runsSection(active)
            tasksSection(working)
        }
        if (completed.isNotEmpty()) {
            item { ActivityHeading(stringResource(R.string.runwatch_status_completed), completed.size, colors.inkMuted) }
            runsSection(completed)
        }
        if (others.isNotEmpty()) {
            item { ActivityHeading(stringResource(R.string.graphite_other), others.size, colors.dangerDot) }
            runsSection(others)
        }
        if (projection.isEmpty) {
            item {
                Box(Modifier.fillParentMaxSize(), contentAlignment = Alignment.Center) {
                    TownEmptyState(R.drawable.ic_town_check, stringResource(R.string.live_empty_title),
                        subtitle = stringResource(R.string.live_empty_body))
                }
            }
        }
    }
}

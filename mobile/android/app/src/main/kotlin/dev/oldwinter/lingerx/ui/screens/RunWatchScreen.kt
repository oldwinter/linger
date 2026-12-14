package dev.oldwinter.lingerx.ui.screens

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActionResponseDto
import dev.oldwinter.lingerx.core.AgentRuntimePlanStepDto
import dev.oldwinter.lingerx.core.ElapsedSpan
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomRunStatusDto
import dev.oldwinter.lingerx.core.RunActivity
import dev.oldwinter.lingerx.core.RunActivityFilter
import dev.oldwinter.lingerx.core.RunCoreGateway
import dev.oldwinter.lingerx.core.RunElapsed
import dev.oldwinter.lingerx.core.RunPresentationFold
import dev.oldwinter.lingerx.core.RunRecoveryBadgeKind
import dev.oldwinter.lingerx.core.RunRecoveryCauseKind
import dev.oldwinter.lingerx.core.RunRecoverySummary
import dev.oldwinter.lingerx.core.RunResumeOutcomeKind
import dev.oldwinter.lingerx.core.RunResumePromptKind
import dev.oldwinter.lingerx.core.RunStatus
import dev.oldwinter.lingerx.core.RunTone
import dev.oldwinter.lingerx.core.RunWatchController
import dev.oldwinter.lingerx.core.dispatchManualResumeRun
import dev.oldwinter.lingerx.core.parseManualResumeOutcome
import dev.oldwinter.lingerx.core.runCoreGateway
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.components.TurnTelemetryStrip
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.Instant
import java.util.UUID

/**
 * Live Run Watch: streamed presentation output, Execution Plan checklist,
 * expandable Tool and Activity timeline, Stop Run with confirmation, and
 * Redeliver Unconfirmed Inputs. Flush Town Paper list grammar on canvasFlush.
 */
@Composable
fun RunWatchScreen(
    roomId: String,
    runId: String,
    runMeta: RoomRunStatusDto?,
    roomName: String,
    agentAvatar: ResolvedAvatarDto?,
    nativeCoreActive: Boolean,
    dirtyScopes: Flow<List<String>>,
    onBack: () -> Unit,
    onShowToast: (message: String, isError: Boolean) -> Unit,
    onSwitchRun: (newRunId: String) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val scope = rememberCoroutineScope()
    val controller = remember(roomId, runId, nativeCoreActive) {
        RunWatchController(scope, roomId, runId, runCoreGateway(nativeCoreActive))
    }
    val state by controller.state.collectAsState()

    LaunchedEffect(controller) {
        controller.open()
        dirtyScopes.collect { controller.onDirty(it) }
    }

    val model = remember(state.events, runMeta) { RunPresentationFold.fold(state.events, runMeta) }
    var showStopSheet by remember { mutableStateOf(false) }
    var activityFilter by rememberSaveable { mutableStateOf(RunActivityFilter.ALL) }
    val expanded = remember(runId) { mutableStateMapOf<String, Boolean>() }
    var now by remember(runId) { mutableStateOf(Instant.now()) }
    LaunchedEffect(model.isLive) {
        now = Instant.now()
        while (model.isLive) {
            delay(1_000L)
            now = Instant.now()
        }
    }

    val stopRequestedToast = stringResource(R.string.runwatch_stop_requested_toast)
    val redeliveredToast = stringResource(R.string.runwatch_redelivered_toast)
    val resumedToast = stringResource(R.string.runwatch_recovery_resumed_toast)
    val alreadyResumedToast = stringResource(R.string.runwatch_recovery_already_resumed_toast)
    val alreadyActiveToast = stringResource(R.string.runwatch_recovery_already_active_toast)
    val notResumableToast = stringResource(R.string.runwatch_recovery_not_resumable_toast)
    val resumeFailedToast = stringResource(R.string.runwatch_recovery_resume_failed_toast)
    fun report(resp: ActionResponseDto, okMessage: String, fallbackError: String? = null) {
        if (resp.ok) {
            onShowToast(okMessage, false)
        } else {
            val errMsg = resp.message?.takeIf { it.isNotBlank() } ?: fallbackError
            errMsg?.let { onShowToast(it, true) }
        }
    }
    fun reportManualResume(resp: ActionResponseDto) {
        val outcome = parseManualResumeOutcome(resp)
        val msg = when (outcome.kind) {
            RunResumeOutcomeKind.RESUMED -> resumedToast
            RunResumeOutcomeKind.ALREADY_RESUMED -> alreadyResumedToast
            RunResumeOutcomeKind.ALREADY_ACTIVE -> alreadyActiveToast
            RunResumeOutcomeKind.NOT_RESUMABLE -> notResumableToast
            RunResumeOutcomeKind.FAILED -> outcome.errorMessage ?: resumeFailedToast
        }
        onShowToast(msg, outcome.isError)
        if (outcome.shouldSwitchRun) {
            val nextRunId = outcome.resumedRunId
            if (!nextRunId.isNullOrBlank() && nextRunId != runId) {
                onSwitchRun(nextRunId)
            }
        }
    }

    val agentName = runMeta?.agent?.displayName?.takeIf { it.isNotBlank() }
        ?: stringResource(R.string.runwatch_title)
    val elapsed = runMeta?.let { elapsedLabel(it.createdAt, now) }
        ?: stringResource(R.string.runwatch_live)

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .statusBarsPadding()
                .padding(start = 4.dp, end = 6.dp, top = 4.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_back,
                contentDescription = stringResource(R.string.runwatch_back_a11y),
                onClick = {
                    haptics?.tick()
                    onBack()
                },
            )
            TownAgentAvatar(
                resolved = agentAvatar,
                fallbackSeed = runMeta?.agent?.id?.ifBlank { agentName } ?: agentName,
                contentDescription = agentName,
                size = 30.dp,
            )
            Spacer(Modifier.width(10.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = agentName,
                    style = TownTheme.typography.subScreenTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = listOfNotNull(
                        roomName.takeIf { it.isNotBlank() },
                        stringResource(R.string.runwatch_header_meta, runId.takeLast(8), elapsed),
                    ).joinToString(" \u00B7 "),
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TownBadge(
                label = runStatusLabel(model.statusKey),
                dotColor = runToneColor(model.tone),
            )
            if (state.syncing) {
                Box(
                    modifier = Modifier.size(TownTheme.spacing.touchTarget),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = colors.inkMuted,
                    )
                }
            } else {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.runwatch_sync_a11y),
                    onClick = {
                        haptics?.tick()
                        controller.sync()
                    },
                )
            }
        }
        TownHairline(color = colors.borderHairline)

        val visibleActivities = RunPresentationFold.filter(model.activities, activityFilter)
        TownReadableContainer(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(bottom = 28.dp),
            ) {
            item(key = "status") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (model.recovery.showRecoveryCallout) {
                        RunRecoveryCallout(recovery = model.recovery)
                    }
                    if (model.statusDetail.isNotBlank()) {
                        Text(
                            text = model.statusDetail,
                            style = TownTheme.typography.body,
                            color = colors.inkSecondary,
                        )
                    }
                    if (model.failureCode.isNotBlank() && model.recovery.shouldShowFailureCode) {
                        Text(
                            text = stringResource(R.string.runwatch_failure, model.failureCode),
                            style = TownTheme.typography.meta,
                            color = colors.danger,
                        )
                    }
                    if (model.isLive) {
                        TownDestructiveButton(
                            label = stringResource(R.string.runwatch_stop_run),
                            onClick = { showStopSheet = true },
                            loading = state.stopping,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    if (model.recovery.canManualResume) {
                        TownSecondaryButton(
                            label = stringResource(
                                if (model.recovery.isCapExhausted) {
                                    R.string.runwatch_recovery_resume_anyway
                                } else {
                                    R.string.runwatch_recovery_resume
                                },
                            ),
                            onClick = {
                                controller.resumeRun { reportManualResume(it) }
                            },
                            loading = state.resuming,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    if (model.unconfirmedCount > 0) {
                        TownSecondaryButton(
                            label = stringResource(R.string.runwatch_redeliver),
                            onClick = { controller.redeliver { report(it, redeliveredToast) } },
                            loading = state.redelivering,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
                TownHairline(startInset = 16.dp, endInset = 16.dp)
            }

            model.turnTelemetry?.let { turnTel ->
                item(key = "turn_telemetry") {
                    TurnTelemetryStrip(telemetry = turnTel)
                    TownHairline(startInset = 16.dp, endInset = 16.dp)
                }
            }

            if (model.planSteps.isNotEmpty()) {
                item(key = "plan") {
                    RunSection(title = stringResource(R.string.runwatch_plan_title)) {
                        if (model.planExplanation.isNotBlank()) {
                            Text(
                                text = model.planExplanation,
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                        model.planSteps.forEach { PlanStepRow(it) }
                    }
                    TownHairline(startInset = 16.dp, endInset = 16.dp)
                }
            }

            if (model.outputText.isNotBlank()) {
                item(key = "output") {
                    RunSection(title = stringResource(R.string.runwatch_output_title)) {
                        SelectionContainer {
                            Text(
                                text = model.outputText,
                                style = TownTheme.typography.body,
                                color = colors.ink,
                            )
                        }
                    }
                    TownHairline(startInset = 16.dp, endInset = 16.dp)
                }
            }

            item(key = "activities_header") {
                val allExpanded = model.activities.isNotEmpty() && model.activities.all { expanded[it.id] == true }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 16.dp, end = 4.dp, top = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.runwatch_activities_title),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                        modifier = Modifier.weight(1f),
                    )
                    if (model.activities.isNotEmpty()) {
                        Box(
                            modifier = Modifier
                                .heightIn(min = TownTheme.spacing.touchTarget)
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(role = Role.Button) {
                                    haptics?.tick()
                                    model.activities.forEach { expanded[it.id] = !allExpanded }
                                }
                                .padding(horizontal = 12.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = stringResource(
                                    if (allExpanded) R.string.runwatch_collapse_all else R.string.runwatch_expand_all,
                                ),
                                style = TownTheme.typography.badge,
                                color = colors.inkSecondary,
                            )
                        }
                    }
                }
                if (model.activities.isNotEmpty()) {
                    TownUnderlineTabs(
                        tabs = listOf(
                            TownTabItem(RunActivityFilter.ALL.name, stringResource(R.string.runwatch_filter_all), model.activities.size),
                            TownTabItem(
                                RunActivityFilter.RUNNING.name,
                                stringResource(R.string.runwatch_filter_running),
                                model.activities.count { it.isRunning },
                            ),
                            TownTabItem(
                                RunActivityFilter.FAILED.name,
                                stringResource(R.string.runwatch_filter_failed),
                                model.activities.count { it.isFailed },
                            ),
                        ),
                        selectedKey = activityFilter.name,
                        onSelect = { activityFilter = RunActivityFilter.valueOf(it) },
                    )
                }
            }

            when {
                model.activities.isEmpty() -> item(key = "activities_empty") {
                    RunEmptyLine(stringResource(R.string.runwatch_activities_empty))
                }
                visibleActivities.isEmpty() -> item(key = "activities_filter_empty") {
                    RunEmptyLine(stringResource(R.string.runwatch_filter_empty))
                }
                else -> items(items = visibleActivities, key = { "act_${it.id}" }) { act ->
                    if (act.isCompactionMilestone || act.isKvDegradedNotice) {
                        RunMilestoneRow(activity = act)
                    } else {
                        ActivityRow(
                            activity = act,
                            expanded = expanded[act.id] == true,
                            onToggle = {
                                haptics?.tick()
                                expanded[act.id] = expanded[act.id] != true
                            },
                        )
                    }
                    TownHairline(startInset = 16.dp, endInset = 16.dp)
                }
            }
            }
        }
    }

    if (showStopSheet) {
        RunStopConfirmSheet(
            body = stringResource(R.string.runwatch_stop_body),
            onDismiss = { showStopSheet = false },
            onConfirm = {
                showStopSheet = false
                controller.stopRun { report(it, stopRequestedToast) }
            },
        )
    }
}

/** Shared Stop Run / Cancel Task confirmation sheet: [Keep Running (Start)] [Stop (End)]. */
@Composable
fun RunStopConfirmSheet(
    body: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
    title: String = stringResource(R.string.runwatch_stop_title),
    confirmLabel: String = stringResource(R.string.runwatch_stop_now),
) {
    TownConfirmSheet(
        title = title,
        body = body,
        confirmLabel = confirmLabel,
        cancelLabel = stringResource(R.string.runwatch_keep_running),
        onDismiss = onDismiss,
        onConfirm = onConfirm,
        destructive = true,
    )
}

/**
 * Quiet one-line Room Chat banner for the room's active (or just aborted) run.
 * Surfaces L2 restart-resume pills for auto-resumed active runs and a quiet
 * one-click Resume CTA for interrupted runs excluded from auto-resume.
 */
@Composable
fun RunWatchChatBanner(
    runs: List<RoomRunStatusDto>,
    onOpenRunWatch: (runId: String) -> Unit,
    nativeCoreActive: Boolean = false,
    onShowToast: (String) -> Unit = {},
    gateway: RunCoreGateway = runCoreGateway(nativeCoreActive),
) {
    val run = RunPresentationFold.bannerRun(runs) ?: return
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val scope = rememberCoroutineScope()
    val name = run.agent.displayName.ifBlank { stringResource(R.string.common_default_agent) }
    val active = run.isActive
    val recovery = remember(run) { RunPresentationFold.recoverySummary(run) }
    var now by remember(run.runId) { mutableStateOf(Instant.now()) }
    var resuming by remember(run.runId) { mutableStateOf(false) }
    val resumeRequestId = remember(run.runId) { "android:${UUID.randomUUID()}" }
    val resumedToast = stringResource(R.string.runwatch_recovery_resumed_toast)
    val alreadyResumedToast = stringResource(R.string.runwatch_recovery_already_resumed_toast)
    val alreadyActiveToast = stringResource(R.string.runwatch_recovery_already_active_toast)
    val notResumableToast = stringResource(R.string.runwatch_recovery_not_resumable_toast)
    val resumeFailedToast = stringResource(R.string.runwatch_recovery_resume_failed_toast)

    LaunchedEffect(run.runId, active) {
        now = Instant.now()
        while (active) {
            delay(1_000L)
            now = Instant.now()
        }
    }
    val elapsed = elapsedLabel(run.createdAt, now)
    val message = when {
        active -> if (elapsed != null) {
            stringResource(R.string.runwatch_banner_working, name, elapsed)
        } else {
            "$name \u00B7 ${runStatusLabel("working")}"
        }
        recovery.resumePrompt == RunResumePromptKind.CAP_EXHAUSTED ->
            stringResource(R.string.runwatch_recovery_cap_exhausted, name)
        recovery.resumePrompt == RunResumePromptKind.PAUSED_ON_QUIT ->
            stringResource(R.string.runwatch_recovery_paused_on_quit, name)
        recovery.resumePrompt == RunResumePromptKind.INTERRUPTED ->
            stringResource(R.string.runwatch_recovery_interrupted, name)
        else -> stringResource(R.string.runwatch_banner_stopped, name)
    }
    val badgeLabel = recoveryBadgeLabel(recovery)

    Column(modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TownTheme.spacing.touchTarget)
                .clickable(role = Role.Button) {
                    haptics?.tick()
                    onOpenRunWatch(run.runId)
                }
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(if (active) colors.infoDot else colors.warn),
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = message,
                    style = TownTheme.typography.meta,
                    color = colors.inkSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (badgeLabel != null) {
                    TownBadge(
                        label = badgeLabel,
                        dotColor = if (recovery.badgeKind == RunRecoveryBadgeKind.AUTO_RESUMED) {
                            colors.infoDot
                        } else {
                            colors.inkMuted
                        },
                    )
                }
            }
            if (recovery.canManualResume && gateway.isActive && run.roomId.isNotBlank()) {
                val ctaLabel = when {
                    resuming -> stringResource(R.string.runwatch_recovery_resuming)
                    recovery.isCapExhausted -> stringResource(R.string.runwatch_recovery_resume_anyway)
                    else -> stringResource(R.string.runwatch_recovery_resume)
                }
                Box(
                    modifier = Modifier
                        .defaultMinSize(
                            minWidth = TownTheme.spacing.touchTarget,
                            minHeight = TownTheme.spacing.touchTarget,
                        )
                        .clip(RoundedCornerShape(999.dp))
                        .background(colors.surfaceElevated)
                        .border(0.75.dp, colors.borderHairline, RoundedCornerShape(999.dp))
                        .clickable(enabled = !resuming, role = Role.Button) {
                            if (resuming) return@clickable
                            haptics?.tick()
                            resuming = true
                            scope.launch(Dispatchers.IO) {
                                val resp = try {
                                    dispatchManualResumeRun(
                                        gateway = gateway,
                                        roomId = run.roomId,
                                        runId = run.runId,
                                        requestId = resumeRequestId,
                                    )
                                } catch (ce: CancellationException) {
                                    throw ce
                                } catch (t: Throwable) {
                                    ActionResponseDto(ok = false, message = t.message)
                                } finally {
                                    withContext(NonCancellable + Dispatchers.Main) {
                                        resuming = false
                                    }
                                }
                                val outcome = parseManualResumeOutcome(resp)
                                val toastMsg = when (outcome.kind) {
                                    RunResumeOutcomeKind.RESUMED -> resumedToast
                                    RunResumeOutcomeKind.ALREADY_RESUMED -> alreadyResumedToast
                                    RunResumeOutcomeKind.ALREADY_ACTIVE -> alreadyActiveToast
                                    RunResumeOutcomeKind.NOT_RESUMABLE -> notResumableToast
                                    RunResumeOutcomeKind.FAILED -> outcome.errorMessage ?: resumeFailedToast
                                }
                                withContext(Dispatchers.Main) {
                                    onShowToast(toastMsg)
                                }
                            }
                        }
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = ctaLabel,
                        style = TownTheme.typography.badge,
                        color = colors.ink,
                        maxLines = 1,
                    )
                }
            } else {
                Text(
                    text = stringResource(if (active) R.string.runwatch_banner_watch else R.string.runwatch_banner_view),
                    style = TownTheme.typography.badge,
                    color = colors.ink,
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
        TownHairline(color = colors.borderHairline)
    }
}

@Composable
private fun RunRecoveryCallout(recovery: RunRecoverySummary) {
    val colors = TownTheme.colors
    val badge = recoveryBadgeLabel(recovery) ?: recoveryPromptBadgeLabel(recovery) ?: return
    val causeText = when (recovery.causeKind) {
        RunRecoveryCauseKind.UPDATE_INSTALL -> stringResource(R.string.runwatch_recovery_cause_update_install)
        RunRecoveryCauseKind.HOST_RESTART -> stringResource(R.string.runwatch_recovery_cause_host_restart)
        RunRecoveryCauseKind.MANUAL_QUIT -> stringResource(R.string.runwatch_recovery_cause_manual_quit)
        RunRecoveryCauseKind.PROCESS_INTERRUPTED -> stringResource(R.string.runwatch_recovery_cause_process_interrupted)
        RunRecoveryCauseKind.NONE -> null
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.surfaceElevated)
            .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        TownBadge(
            label = badge,
            dotColor = when {
                recovery.badgeKind == RunRecoveryBadgeKind.AUTO_RESUMED -> colors.infoDot
                recovery.canManualResume -> colors.warn
                else -> colors.inkMuted
            },
        )
        if (causeText != null) {
            Text(
                text = causeText,
                style = TownTheme.typography.meta,
                color = colors.inkSecondary,
            )
        }
        if (recovery.resumedFromRunId.isNotBlank()) {
            Text(
                text = stringResource(
                    R.string.runwatch_recovery_prior_run,
                    recovery.resumedFromRunId.takeLast(10),
                ),
                style = TownTheme.typography.code.copy(fontSize = 11.sp),
                color = colors.inkMuted,
            )
        }
    }
}

@Composable
private fun recoveryPromptBadgeLabel(recovery: RunRecoverySummary): String? = when (recovery.resumePrompt) {
    RunResumePromptKind.PAUSED_ON_QUIT -> stringResource(R.string.runwatch_recovery_badge_paused_on_quit)
    RunResumePromptKind.CAP_EXHAUSTED -> stringResource(R.string.runwatch_recovery_badge_cap_exhausted)
    RunResumePromptKind.INTERRUPTED -> stringResource(R.string.runwatch_recovery_badge_interrupted)
    RunResumePromptKind.NONE -> null
}

@Composable
fun recoveryBadgeLabel(recovery: RunRecoverySummary): String? = when (recovery.badgeKind) {
    RunRecoveryBadgeKind.AUTO_RESUMED -> if (recovery.showAttemptFraction) {
        stringResource(
            R.string.runwatch_recovery_auto_resumed_attempt,
            recovery.attemptNumber,
            recovery.maxAttempts,
        )
    } else {
        stringResource(R.string.runwatch_recovery_auto_resumed)
    }
    RunRecoveryBadgeKind.MANUAL_RESUMED -> stringResource(R.string.runwatch_recovery_manual_resumed)
    RunRecoveryBadgeKind.NONE -> null
}

@Composable
private fun RunSection(title: String, content: @Composable () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = title,
            style = TownTheme.typography.eyebrow,
            color = TownTheme.colors.inkMuted,
        )
        content()
    }
}

@Composable
private fun RunEmptyLine(text: String) {
    Text(
        text = text,
        style = TownTheme.typography.meta,
        color = TownTheme.colors.inkMuted,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
    )
}

@Composable
private fun PlanStepRow(step: AgentRuntimePlanStepDto) {
    val colors = TownTheme.colors
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        when (step.status) {
            "completed" -> TownIcon(
                resId = R.drawable.ic_town_check,
                contentDescription = runStatusLabel(RunStatus.COMPLETED),
                size = 16.dp,
                tint = colors.successDot,
            )
            "in_progress" -> Box(
                modifier = Modifier.size(16.dp),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(colors.infoDot),
                )
            }
            else -> Box(
                modifier = Modifier
                    .size(14.dp)
                    .border(1.dp, colors.inkSubtle, CircleShape),
            )
        }
        Text(
            text = step.content,
            style = TownTheme.typography.body.copy(
                fontWeight = if (step.status == "in_progress") FontWeight.SemiBold else FontWeight.Normal,
            ),
            color = if (step.status == "completed") colors.inkMuted else colors.ink,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun RunMilestoneRow(activity: RunActivity) {
    val colors = TownTheme.colors
    val isCompaction = activity.isCompactionMilestone
    val label = stringResource(
        if (isCompaction) R.string.telemetry_turn_compaction_milestone else R.string.telemetry_turn_kv_milestone,
    )
    val dotColor = if (isCompaction) TownTheme.telemetry.weights else colors.warn

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownHairline(modifier = Modifier.weight(1f), color = colors.borderHairline)
            TownBadge(label = label, dotColor = dotColor)
            TownHairline(modifier = Modifier.weight(1f), color = colors.borderHairline)
        }
        if (activity.detail.isNotBlank()) {
            Text(
                text = activity.detail,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun ActivityRow(
    activity: RunActivity,
    expanded: Boolean,
    onToggle: () -> Unit,
) {
    val colors = TownTheme.colors
    val (label, dot) = when {
        activity.isRunning -> runStatusLabel("running") to colors.infoDot
        activity.isSucceeded -> runStatusLabel(activity.outcome) to colors.successDot
        else -> runStatusLabel(activity.outcome) to colors.dangerDot
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clickable(role = Role.Button, onClick = onToggle)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownIcon(
                resId = if (expanded) R.drawable.ic_town_chevron_down else R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 13.dp,
                tint = colors.inkMuted,
            )
            Text(
                text = activity.title.ifBlank { activity.kind },
                style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.Medium),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            TownBadge(label = label, dotColor = dot)
        }
        if (activity.detail.isNotBlank()) {
            Text(
                text = activity.detail,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = if (expanded) Int.MAX_VALUE else 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 21.dp),
            )
        }
        AnimatedVisibility(visible = expanded) {
            Column(
                modifier = Modifier.padding(start = 21.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                activity.blocks.map { it.displayText }.filter { it.isNotBlank() }.forEach { text ->
                    SelectionContainer {
                        Text(
                            text = text,
                            style = TownTheme.typography.code.copy(fontSize = 11.sp, lineHeight = 16.sp),
                            color = colors.codePlateInk,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.codePlateBg)
                                .border(0.75.dp, colors.codePlateBorder, RoundedCornerShape(10.dp))
                                .padding(horizontal = 11.dp, vertical = 9.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun runStatusLabel(key: String): String = when (key) {
    "working" -> stringResource(R.string.runwatch_status_working)
    RunStatus.ACTIVE -> stringResource(R.string.runwatch_status_active)
    "running" -> stringResource(R.string.runwatch_status_running)
    RunStatus.COMPLETED -> stringResource(R.string.runwatch_status_completed)
    "succeeded" -> stringResource(R.string.runwatch_status_succeeded)
    RunStatus.ABORTED -> stringResource(R.string.runwatch_status_aborted)
    "stopped" -> stringResource(R.string.runwatch_status_stopped)
    "failed", "error" -> stringResource(R.string.runwatch_status_failed)
    else -> key.replace('_', ' ').replaceFirstChar { it.uppercase() }
}

@Composable
fun runToneColor(tone: RunTone): Color = when (tone) {
    RunTone.INFO -> TownTheme.colors.infoDot
    RunTone.SUCCESS -> TownTheme.colors.successDot
    RunTone.WARNING -> TownTheme.colors.warn
    RunTone.DANGER -> TownTheme.colors.dangerDot
}

@Composable
fun elapsedLabel(startIso: String, now: Instant = Instant.now()): String? = when (val span = RunElapsed.since(startIso, now)) {
    is ElapsedSpan.Seconds -> stringResource(R.string.runwatch_elapsed_seconds, span.seconds.toInt())
    is ElapsedSpan.Minutes -> stringResource(R.string.runwatch_elapsed_minutes, span.minutes.toInt())
    is ElapsedSpan.Hours -> stringResource(R.string.runwatch_elapsed_hours, span.hours.toInt(), span.minutes.toInt())
    null -> null
}

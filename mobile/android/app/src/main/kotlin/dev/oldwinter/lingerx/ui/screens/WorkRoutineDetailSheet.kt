package dev.oldwinter.lingerx.ui.screens

import dev.oldwinter.lingerx.core.MessageSource
import dev.oldwinter.lingerx.core.source
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.RoutineCadenceCodec
import dev.oldwinter.lingerx.core.RoutineCadenceKind
import dev.oldwinter.lingerx.core.RoutineEventListenerCodec
import dev.oldwinter.lingerx.core.RoutineExternalTargetCodec
import dev.oldwinter.lingerx.core.RoutineFireStatus
import dev.oldwinter.lingerx.core.RoutineRRuleCodec
import dev.oldwinter.lingerx.core.RoutineRecordDto
import dev.oldwinter.lingerx.core.RoutineResultsToMode
import dev.oldwinter.lingerx.core.RoutineRunDto
import dev.oldwinter.lingerx.core.RoutineRunStatus
import dev.oldwinter.lingerx.core.RoutineRunTriggerKind
import dev.oldwinter.lingerx.core.RoutineRunsInMode
import dev.oldwinter.lingerx.core.RoutineSummaryLabels
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun WorkRoutineDetailSheet(
    onSource: (MessageSource) -> Unit,
    routine: RoutineRecordDto,
    roomName: String,
    actorNamesById: Map<String, String>,
    workItemLabel: String?,
    summaryLabels: RoutineSummaryLabels,
    runs: List<RoutineRunDto>,
    runsLoading: Boolean,
    runsHasMore: Boolean = false,
    runsLoadingMore: Boolean = false,
    runsError: String?,
    rowBusy: Boolean,
    runBusy: Boolean,
    cancelBusyRunId: String?,
    onDismiss: () -> Unit,
    onLoadRuns: () -> Unit,
    onLoadMoreRuns: () -> Unit = {},
    onToggleEnabled: (Boolean) -> Unit,
    onRequestRunNow: () -> Unit,
    onRequestEdit: () -> Unit,
    onRequestDelete: () -> Unit,
    onCancelRun: (runId: String, canceledToast: String, acceptedToast: String) -> Unit,
) {
    val colors = TownTheme.colors
    val justNowLabel = stringResource(R.string.common_just_now)
    val canceledToast = stringResource(R.string.work_routines_run_toast_canceled)
    val acceptedToast = stringResource(R.string.work_routines_run_toast_accepted)
    val cadence = routine.parsedCadence()
    val kind = routine.cadenceKind()

    LaunchedEffect(routine.id) {
        onLoadRuns()
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.work_routines_detail_title),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f, fill = false)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Header: title, room/schedule summary, enable switch
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = routine.name,
                        style = TownTheme.typography.subScreenTitle,
                        color = colors.ink,
                    )
                    Text(
                        text = "$roomName · ${RoutineCadenceCodec.formatSummary(routine, summaryLabels)}",
                        style = TownTheme.typography.meta.tabular(),
                        color = colors.inkMuted,
                    )
                }
                Switch(
                    checked = routine.enabled,
                    enabled = !rowBusy && !routine.isQuotaReset,
                    onCheckedChange = onToggleEnabled,
                    colors = SwitchDefaults.colors(
                        checkedThumbColor = colors.onPrimary,
                        checkedTrackColor = colors.ink,
                        uncheckedThumbColor = colors.surface,
                        uncheckedTrackColor = colors.borderHairline,
                        uncheckedBorderColor = colors.borderHairline,
                    ),
                )
            }

            // Read-only protection notice for unknown / watch_pr / app_listener / quota_reset
            val protectionMessage = when {
                kind is RoutineCadenceKind.UNKNOWN -> stringResource(
                    R.string.work_routines_readonly_unknown,
                    kind.raw.ifBlank { "unknown" },
                )
                routine.isWatchPr -> stringResource(R.string.work_routines_readonly_watch_pr)
                routine.isAppListener -> stringResource(R.string.work_routines_readonly_app_listener)
                routine.isQuotaReset -> stringResource(R.string.work_routines_readonly_quota_reset)
                else -> null
            }
            if (!protectionMessage.isNullOrBlank()) {
                TownNoticeBanner(
                    message = protectionMessage,
                    isError = false,
                    isWarning = kind is RoutineCadenceKind.UNKNOWN,
                )
            }

            // Primary badges
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                TownBadge(
                    label = routineTypeBadgeLabel(routine),
                    dotColor = routineTypeBadgeDotColor(routine),
                )
                TownBadge(
                    label = if (routine.enabled) {
                        stringResource(R.string.work_routines_enabled)
                    } else {
                        stringResource(R.string.work_routines_paused)
                    },
                    dotColor = if (routine.enabled) colors.successDot else colors.inkSubtle,
                )
                routine.nextRunAt?.takeIf { it.isNotBlank() }?.let { nextIso ->
                    val formatted = RoutineCadenceCodec.formatIsoShortDateTime(nextIso)
                    if (formatted.isNotBlank()) {
                        TownBadge(
                            label = stringResource(R.string.work_routines_next_run, formatted),
                            dotColor = colors.infoDot,
                        )
                    }
                }
                if (!workItemLabel.isNullOrBlank()) {
                    TownBadge(
                        label = stringResource(R.string.work_routines_badge_work_item, workItemLabel),
                    )
                }
            }

            // Watch PR state card
            routine.watchPr?.let { wp ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(TownTheme.shapes.card)
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = stringResource(R.string.work_routines_watch_pr_title),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Text(
                        text = stringResource(R.string.work_routines_watch_pr_target, wp.prSubject),
                        style = TownTheme.typography.body,
                        color = colors.ink,
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        TownBadge(
                            label = stringResource(
                                R.string.work_routines_watch_pr_attempts,
                                wp.attempt,
                                wp.maxAttempts,
                            ),
                            dotColor = colors.infoDot,
                        )
                        if (wp.awaitingPush) {
                            TownBadge(
                                label = stringResource(R.string.work_routines_badge_awaiting_push),
                                dotColor = colors.warn,
                            )
                        }
                        wp.pausedReason?.takeIf { it.isNotBlank() }?.let { reason ->
                            TownBadge(
                                label = watchPrPausedReasonLabel(reason),
                                dotColor = colors.inkSubtle,
                            )
                        }
                        wp.lastHeadSha?.takeIf { it.isNotBlank() }?.let { sha ->
                            TownBadge(
                                label = stringResource(R.string.work_routines_watch_pr_head, sha.take(8)),
                            )
                        }
                    }
                }
            }

            // Event listener rules & webhook provisioning details
            if (kind == RoutineCadenceKind.EVENT_LISTENER && cadence != null) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(TownTheme.shapes.card)
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = stringResource(R.string.work_routines_detail_event_rules_section),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        cadence.eventRules.forEach { rule ->
                            TownBadge(
                                label = RoutineEventListenerCodec.formatRedactedChip(rule),
                                backgroundColor = colors.surface,
                            )
                        }
                    }
                    if (routine.webhookProvisioning.isNotEmpty()) {
                        Text(
                            text = stringResource(R.string.work_routines_detail_webhook_section),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        RoutineProvisioningSummaryList(entries = routine.webhookProvisioning)
                    }
                }
            }

            // RRULE expression card
            if (kind == RoutineCadenceKind.RRULE && !cadence?.rrule.isNullOrBlank()) {
                val rawRrule = cadence?.rrule.orEmpty()
                val rruleLabels = rememberRRuleSummaryLabels()
                val readable = RoutineRRuleCodec.formatSummary(rawRrule, rruleLabels)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(TownTheme.shapes.card)
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = stringResource(R.string.work_routines_detail_rrule_section),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    if (!readable.isNullOrBlank()) {
                        Text(
                            text = readable,
                            style = TownTheme.typography.rowTitle,
                            color = colors.ink,
                        )
                    }
                    Text(
                        text = rawRrule,
                        style = TownTheme.typography.meta.copy(fontFamily = FontFamily.Monospace),
                        color = colors.inkSecondary,
                    )
                }
            }

            // Once-wait event filter details (non-watch-pr)
            if (kind == RoutineCadenceKind.ONCE_WAIT && !routine.isWatchPr && cadence != null) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(TownTheme.shapes.card)
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    val srcLabel = waitEventSourceLabel(cadence.waitEventSource.orEmpty())
                    val key = cadence.waitEventKey?.trim().orEmpty()
                    Text(
                        text = "$srcLabel · $key",
                        style = TownTheme.typography.rowTitle,
                        color = colors.ink,
                    )
                    if (cadence.waitEventKinds.isNotEmpty()) {
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            cadence.waitEventKinds.forEach { evKind ->
                                TownBadge(label = evKind)
                            }
                        }
                    }
                }
            }

            // Full instruction
            if (routine.instruction.isNotBlank()) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = stringResource(R.string.work_routines_prompt_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Text(
                        text = routine.instruction.trim(),
                        style = TownTheme.typography.body,
                        color = colors.ink,
                    )
                }
            }

            // Configuration / Orchestration metadata
            val hasConfigDetails = cadence?.timezone?.isNotBlank() == true ||
                !routine.mentionActorId.isNullOrBlank() ||
                !routine.modelOverride.isNullOrBlank() ||
                !routine.reasoningEffortOverride.isNullOrBlank() ||
                routine.missedRunGraceMinutes != null ||
                !routine.runsInMode.isNullOrBlank() ||
                !routine.resultsToMode.isNullOrBlank() ||
                !routine.precheckCommand.isNullOrBlank()

            if (hasConfigDetails) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.work_routines_detail_meta_section),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        cadence?.timezone?.takeIf { it.isNotBlank() }?.let { tz ->
                            TownBadge(label = tz)
                        }
                        routine.mentionActorId?.takeIf { it.isNotBlank() }?.let { actorId ->
                            val name = actorNamesById[actorId] ?: actorId
                            TownBadge(label = "@$name")
                        }
                        modelReasoningBadgeText(routine)?.let { modelLabel ->
                            TownBadge(label = modelLabel, dotColor = colors.infoDot)
                        }
                        routine.missedRunGraceMinutes?.let { grace ->
                            TownBadge(label = stringResource(R.string.work_routines_badge_grace, grace))
                        }
                        if (!routine.isAppListener) {
                            val runsInText = routine.unknownRunsInModeRaw ?: runsInModeLabel(routine.parsedRunsInMode())
                            val resultsMode = routine.parsedResultsToMode()
                            val sanitizedExtTarget = if (resultsMode.isExternal) {
                                RoutineExternalTargetCodec.sanitizeDisplay(routine.resultsToTarget, resultsMode)
                            } else {
                                null
                            }
                            val resultsToText = routine.unknownResultsToModeRaw ?: buildString {
                                append(resultsToModeLabel(resultsMode))
                                if (!sanitizedExtTarget.isNullOrBlank()) {
                                    append(" · ")
                                    append(sanitizedExtTarget)
                                }
                            }
                            TownBadge(
                                label = stringResource(
                                    R.string.work_routines_badge_runs_in,
                                    runsInText,
                                ),
                            )
                            TownBadge(
                                label = stringResource(
                                    R.string.work_routines_badge_results_to,
                                    resultsToText,
                                ),
                                dotColor = if (resultsMode.isExternal) colors.infoDot else null,
                            )
                            if (routine.effectiveQuietWhenUnchanged) {
                                TownBadge(label = stringResource(R.string.work_routines_badge_quiet_mode))
                            }
                            if (routine.effectiveFailLoudOnMissingSource) {
                                TownBadge(label = stringResource(R.string.work_routines_badge_fail_loud))
                            }
                        }
                    }
                    routine.precheckCommand?.takeIf { it.isNotBlank() }?.let { cmd ->
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .background(colors.muted)
                                .border(0.75.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = stringResource(R.string.work_routines_badge_precheck),
                                style = TownTheme.typography.badge,
                                color = colors.inkMuted,
                            )
                            Text(
                                text = cmd,
                                style = TownTheme.typography.meta.copy(fontFamily = FontFamily.Monospace),
                                color = colors.ink,
                            )
                        }
                    }
                }
            }

            // Last fire status summary
            routine.parsedLastFireStatus()?.let { fireStatus ->
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = stringResource(R.string.work_routines_detail_last_run),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    val statusText = fireStatusLabel(fireStatus)
                    val timeText = routine.lastFireAt?.let {
                        formatCompactTimestamp(it, justNowLabel = justNowLabel)
                    }.orEmpty()
                    TownBadge(
                        label = if (timeText.isNotBlank()) {
                            stringResource(R.string.work_routines_last_fire_with_time, statusText, timeText)
                        } else {
                            statusText
                        },
                        dotColor = fireStatusDotColor(fireStatus),
                    )
                    routine.effectiveLastFireDetail?.let { detail ->
                        Text(
                            text = detail,
                            style = TownTheme.typography.meta,
                            color = colors.inkSecondary,
                        )
                    }
                    routine.lastQuietRunAt?.takeIf { it.isNotBlank() }?.let { quietAt ->
                        val quietTime = formatCompactTimestamp(quietAt, justNowLabel = justNowLabel)
                        Text(
                            text = stringResource(R.string.work_routines_last_quiet_run_label, quietTime),
                            style = TownTheme.typography.meta,
                            color = colors.inkSecondary,
                        )
                    }
                }
            }

            // Action row
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (routine.isEditableSchedule) {
                    TownCompactButton(
                        label = stringResource(R.string.work_edit),
                        primary = true,
                        leadingIconRes = R.drawable.ic_town_compose,
                        enabled = !rowBusy,
                        onClick = onRequestEdit,
                    )
                }
                if (!routine.isAppListener && !routine.isQuotaReset) {
                    TownCompactButton(
                        label = if (runBusy) {
                            stringResource(R.string.work_routines_running)
                        } else {
                            stringResource(R.string.work_routines_run_now)
                        },
                        leadingIconRes = R.drawable.ic_town_play,
                        enabled = !runBusy && !rowBusy,
                        loading = runBusy,
                        onClick = onRequestRunNow,
                    )
                    TownCompactButton(
                        label = stringResource(R.string.work_delete),
                        destructive = true,
                        leadingIconRes = R.drawable.ic_town_trash,
                        enabled = !rowBusy,
                        onClick = onRequestDelete,
                    )
                }
            }

            TownHairline(color = colors.borderHairline)

            // Execution History section
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.work_routines_runs_section),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.work_routines_runs_refresh_a11y),
                    onClick = onLoadRuns,
                )
            }

            if (!runsError.isNullOrBlank()) {
                TownNoticeBanner(message = runsError, isError = true)
            }

            if (runsLoading && runs.isEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 2.dp,
                        color = colors.inkMuted,
                    )
                    Text(
                        text = stringResource(R.string.work_routines_runs_loading),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                }
            } else if (runs.isEmpty()) {
                Text(
                    text = stringResource(R.string.work_routines_runs_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    modifier = Modifier.padding(vertical = 6.dp),
                )
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    runs.forEach { run ->
                        RoutineRunHistoryRow(
                            run = run,
                            justNowLabel = justNowLabel,
                            canceling = cancelBusyRunId == run.id,
                            onCancel = {
                                onCancelRun(run.id, canceledToast, acceptedToast)
                            },
                        )
                        if (run.routineId == routine.id && !run.messageId.isNullOrBlank()) {
                            TownCompactButton(stringResource(R.string.graphite_source), { onSource(run.source()) })
                        }
                    }
                    if (runsHasMore) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(top = 4.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            TownCompactButton(
                                label = if (runsLoadingMore) {
                                    stringResource(R.string.work_routines_runs_loading_more)
                                } else {
                                    stringResource(R.string.work_routines_runs_load_more)
                                },
                                enabled = !runsLoading && !runsLoadingMore,
                                loading = runsLoadingMore,
                                onClick = onLoadMoreRuns,
                            )
                        }
                    }
                }
            }

            Spacer(Modifier.height(4.dp))
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RoutineRunHistoryRow(
    run: RoutineRunDto,
    justNowLabel: String,
    canceling: Boolean,
    onCancel: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.card
    val startedLabel = formatCompactTimestamp(run.startedAt, justNowLabel = justNowLabel)
    val finishedLabel = run.finishedAt?.takeIf { it.isNotBlank() }?.let {
        formatCompactTimestamp(it, justNowLabel = justNowLabel)
    }.orEmpty()

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.muted)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            FlowRow(
                modifier = Modifier.weight(1f),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                TownBadge(
                    label = routineRunStatusLabel(run.parsedStatus),
                    dotColor = routineRunStatusDotColor(run.parsedStatus),
                    backgroundColor = colors.surface,
                )
                TownBadge(
                    label = routineRunTriggerLabel(run.parsedTriggerKind),
                    backgroundColor = colors.surface,
                )
                resolveRoutineRunFoldedBadgeSpec(run)?.let { foldedSpec ->
                    val foldedLabel = if (foldedSpec.formatArg != null) {
                        stringResource(foldedSpec.resId, foldedSpec.formatArg)
                    } else {
                        stringResource(foldedSpec.resId)
                    }
                    TownBadge(
                        label = foldedLabel,
                        dotColor = colors.infoDot,
                        backgroundColor = colors.surface,
                    )
                }
                run.parsedExternalDeliveryStatus?.let { extStatus ->
                    TownBadge(
                        label = externalDeliveryStatusLabel(extStatus),
                        dotColor = externalDeliveryStatusDotColor(extStatus),
                        backgroundColor = colors.surface,
                    )
                }
                if (run.isCancellationRequested) {
                    TownBadge(
                        label = stringResource(R.string.work_routines_run_cancel_requested),
                        dotColor = colors.warn,
                        backgroundColor = colors.surface,
                    )
                }
            }
            if (run.isRunning && !run.isCancellationRequested) {
                TownCompactButton(
                    label = if (canceling) {
                        stringResource(R.string.work_routines_run_canceling)
                    } else {
                        stringResource(R.string.work_routines_run_cancel_btn)
                    },
                    destructive = true,
                    enabled = !canceling,
                    loading = canceling,
                    onClick = onCancel,
                )
            }
        }

        val timeText = buildString {
            if (startedLabel.isNotBlank()) append(startedLabel)
            if (finishedLabel.isNotBlank() && finishedLabel != startedLabel) {
                if (isNotEmpty()) append(" -> ")
                append(finishedLabel)
            }
        }
        if (timeText.isNotBlank()) {
            Text(
                text = timeText,
                style = TownTheme.typography.meta.tabular(),
                color = colors.inkSubtle,
            )
        }
        run.summary?.takeIf { it.isNotBlank() }?.let { summary ->
            Text(
                text = summary,
                style = TownTheme.typography.meta,
                color = colors.ink,
            )
        }
        run.triggerPayloadSummary?.takeIf { it.isNotBlank() }?.let { payloadSummary ->
            Text(
                text = payloadSummary,
                style = TownTheme.typography.meta,
                color = colors.inkSecondary,
            )
        }
        RoutineExternalTargetCodec.sanitizeDeliveryDetail(run.externalDeliveryDetail)
            .takeIf { it.isNotBlank() }
            ?.let { detail ->
                Text(
                    text = detail,
                    style = TownTheme.typography.meta,
                    color = colors.inkSecondary,
                )
            }
        run.errorMessage?.takeIf { it.isNotBlank() }?.let { err ->
            Text(
                text = err,
                style = TownTheme.typography.meta,
                color = colors.danger,
            )
        }
    }
}

@Composable
internal fun routineKindLabel(kind: RoutineCadenceKind): String = when (kind) {
    RoutineCadenceKind.DAILY -> stringResource(R.string.work_routines_cadence_daily)
    RoutineCadenceKind.WEEKLY -> stringResource(R.string.work_routines_cadence_weekly)
    RoutineCadenceKind.EVERY_N_HOURS -> stringResource(R.string.work_routines_cadence_hours)
    RoutineCadenceKind.EVERY_N_MINUTES -> stringResource(R.string.work_routines_cadence_minutes)
    RoutineCadenceKind.CRON -> stringResource(R.string.work_routines_cadence_cron)
    RoutineCadenceKind.RRULE -> stringResource(R.string.work_routines_cadence_rrule)
    RoutineCadenceKind.ONCE -> stringResource(R.string.work_routines_cadence_once)
    RoutineCadenceKind.ONCE_WAIT -> stringResource(R.string.work_routines_cadence_once_wait)
    RoutineCadenceKind.EVENT_LISTENER -> stringResource(R.string.work_routines_cadence_event_listener)
    RoutineCadenceKind.APP_LISTENER -> stringResource(R.string.work_routines_cadence_app_listener)
    is RoutineCadenceKind.UNKNOWN -> if (kind.raw.isNotBlank()) {
        stringResource(R.string.work_routines_cadence_unknown, kind.raw)
    } else {
        stringResource(R.string.work_routines_cadence_unknown_plain)
    }
}

@Composable
internal fun routineTypeBadgeLabel(routine: RoutineRecordDto): String {
    if (routine.isWatchPr) return stringResource(R.string.work_routines_cadence_watch_pr)
    return routineKindLabel(routine.cadenceKind())
}

@Composable
internal fun routineTypeBadgeDotColor(routine: RoutineRecordDto): Color {
    val colors = TownTheme.colors
    if (routine.isWatchPr) return colors.infoDot
    return when (routine.cadenceKind()) {
        RoutineCadenceKind.ONCE_WAIT,
        RoutineCadenceKind.EVENT_LISTENER,
        -> colors.infoDot
        RoutineCadenceKind.APP_LISTENER -> colors.successDot
        is RoutineCadenceKind.UNKNOWN -> colors.warn
        else -> colors.inkSubtle
    }
}

@Composable
internal fun modelReasoningBadgeText(routine: RoutineRecordDto): String? {
    val model = routine.modelOverride?.trim().orEmpty()
    val effortRaw = routine.reasoningEffortOverride?.trim()?.lowercase().orEmpty()
    val effort = when (effortRaw) {
        "low" -> stringResource(R.string.work_routines_reasoning_low)
        "medium" -> stringResource(R.string.work_routines_reasoning_medium)
        "high" -> stringResource(R.string.work_routines_reasoning_high)
        "xhigh" -> stringResource(R.string.work_routines_reasoning_xhigh)
        else -> effortRaw
    }
    return listOf(model, effort).filter { it.isNotBlank() }.joinToString(" · ").takeIf { it.isNotEmpty() }
}

@Composable
internal fun waitEventSourceLabel(raw: String): String = when (raw.trim().lowercase()) {
    "github" -> stringResource(R.string.work_routines_wait_source_github)
    "linear" -> stringResource(R.string.work_routines_wait_source_linear)
    "webhook" -> stringResource(R.string.work_routines_wait_source_webhook)
    "channel" -> stringResource(R.string.work_routines_wait_source_channel)
    "quota_reset" -> stringResource(R.string.work_routines_wait_source_quota_reset)
    else -> raw.trim()
}

@Composable
internal fun fireStatusLabel(status: RoutineFireStatus): String = when (status) {
    RoutineFireStatus.FIRED -> stringResource(R.string.work_routines_fire_fired)
    RoutineFireStatus.SKIPPED_PRECHECK -> stringResource(R.string.work_routines_fire_skipped_precheck)
    RoutineFireStatus.SKIPPED_OVERLAP -> stringResource(R.string.work_routines_fire_skipped_overlap)
    RoutineFireStatus.SKIPPED_INACTIVE -> stringResource(R.string.work_routines_fire_skipped_inactive)
    RoutineFireStatus.SKIPPED_MISSED_GRACE -> stringResource(R.string.work_routines_fire_skipped_missed_grace)
    RoutineFireStatus.SKIPPED_CLOSED -> stringResource(R.string.work_routines_fire_skipped_closed)
    RoutineFireStatus.SKIPPED_QUIET -> stringResource(R.string.work_routines_fire_skipped_quiet)
    RoutineFireStatus.FAILED_MISSING_SOURCE -> stringResource(R.string.work_routines_fire_failed_missing_source)
    RoutineFireStatus.EVENT_TRIGGERED -> stringResource(R.string.work_routines_fire_event_triggered)
    RoutineFireStatus.DEADLINE_TRIGGERED -> stringResource(R.string.work_routines_fire_deadline_triggered)
    RoutineFireStatus.RRULE_COMPLETED -> stringResource(R.string.work_routines_fire_rrule_completed)
}

@Composable
internal fun fireStatusDotColor(status: RoutineFireStatus): Color {
    val colors = TownTheme.colors
    return when (status) {
        RoutineFireStatus.FIRED,
        RoutineFireStatus.EVENT_TRIGGERED,
        RoutineFireStatus.RRULE_COMPLETED,
        -> colors.successDot
        RoutineFireStatus.DEADLINE_TRIGGERED -> colors.infoDot
        RoutineFireStatus.FAILED_MISSING_SOURCE -> colors.dangerDot
        RoutineFireStatus.SKIPPED_PRECHECK,
        RoutineFireStatus.SKIPPED_OVERLAP,
        RoutineFireStatus.SKIPPED_MISSED_GRACE,
        -> colors.warn
        RoutineFireStatus.SKIPPED_INACTIVE,
        RoutineFireStatus.SKIPPED_CLOSED,
        RoutineFireStatus.SKIPPED_QUIET,
        -> colors.inkSubtle
    }
}

@Composable
internal fun runsInModeLabel(mode: RoutineRunsInMode): String = when (mode) {
    RoutineRunsInMode.ROOM -> stringResource(R.string.work_routines_runs_in_room)
    RoutineRunsInMode.NEW_THREAD -> stringResource(R.string.work_routines_runs_in_new_thread)
    RoutineRunsInMode.FRESH_SESSION -> stringResource(R.string.work_routines_runs_in_fresh_session)
}

@Composable
internal fun resultsToModeLabel(mode: RoutineResultsToMode): String = when (mode) {
    RoutineResultsToMode.ROOM -> stringResource(R.string.work_routines_results_to_room)
    RoutineResultsToMode.THREAD -> stringResource(R.string.work_routines_results_to_thread)
    RoutineResultsToMode.NONE -> stringResource(R.string.work_routines_results_to_none)
    RoutineResultsToMode.EXTERNAL_CHANNEL -> stringResource(R.string.work_routines_results_to_external_channel)
    RoutineResultsToMode.LINEAR_ISSUE -> stringResource(R.string.work_routines_results_to_linear_issue)
}

@Composable
internal fun watchPrPausedReasonLabel(reason: String): String = when (reason.trim().lowercase()) {
    "merged" -> stringResource(R.string.work_routines_watch_pr_paused_merged)
    "closed" -> stringResource(R.string.work_routines_watch_pr_paused_closed)
    "ready_to_merge" -> stringResource(R.string.work_routines_watch_pr_paused_ready)
    "needs_owner" -> stringResource(R.string.work_routines_watch_pr_paused_needs_owner)
    "stopped" -> stringResource(R.string.work_routines_watch_pr_paused_stopped)
    "deadline_reached" -> stringResource(R.string.work_routines_watch_pr_paused_deadline)
    else -> reason
}

@Composable
internal fun routineRunStatusLabel(status: RoutineRunStatus): String = when (status) {
    RoutineRunStatus.RUNNING -> stringResource(R.string.work_routines_run_status_running)
    RoutineRunStatus.SUCCEEDED -> stringResource(R.string.work_routines_run_status_succeeded)
    RoutineRunStatus.FAILED -> stringResource(R.string.work_routines_run_status_failed)
    RoutineRunStatus.FAILED_MISSING_SOURCE -> stringResource(R.string.work_routines_run_status_failed_missing_source)
    RoutineRunStatus.SKIPPED_PRECHECK -> stringResource(R.string.work_routines_run_status_skipped_precheck)
    RoutineRunStatus.SKIPPED_OVERLAP -> stringResource(R.string.work_routines_run_status_skipped_overlap)
    RoutineRunStatus.SKIPPED_MISSED_GRACE -> stringResource(R.string.work_routines_run_status_skipped_missed_grace)
    RoutineRunStatus.SKIPPED_INACTIVE -> stringResource(R.string.work_routines_run_status_skipped_inactive)
    RoutineRunStatus.SKIPPED_CLOSED -> stringResource(R.string.work_routines_run_status_skipped_closed)
    RoutineRunStatus.SKIPPED_QUIET -> stringResource(R.string.work_routines_run_status_skipped_quiet)
    RoutineRunStatus.CANCELED -> stringResource(R.string.work_routines_run_status_canceled)
    RoutineRunStatus.UNKNOWN -> stringResource(R.string.work_routines_run_status_unknown)
}

@Composable
internal fun routineRunStatusDotColor(status: RoutineRunStatus): Color {
    val colors = TownTheme.colors
    return when (status) {
        RoutineRunStatus.RUNNING -> colors.infoDot
        RoutineRunStatus.SUCCEEDED -> colors.successDot
        RoutineRunStatus.FAILED,
        RoutineRunStatus.FAILED_MISSING_SOURCE,
        -> colors.dangerDot
        RoutineRunStatus.SKIPPED_PRECHECK,
        RoutineRunStatus.SKIPPED_OVERLAP,
        RoutineRunStatus.SKIPPED_MISSED_GRACE,
        -> colors.warn
        RoutineRunStatus.SKIPPED_INACTIVE,
        RoutineRunStatus.SKIPPED_CLOSED,
        RoutineRunStatus.SKIPPED_QUIET,
        RoutineRunStatus.CANCELED,
        RoutineRunStatus.UNKNOWN,
        -> colors.inkSubtle
    }
}

@Composable
internal fun routineRunTriggerLabel(kind: RoutineRunTriggerKind): String = when (kind) {
    RoutineRunTriggerKind.SCHEDULED -> stringResource(R.string.work_routines_trigger_scheduled)
    RoutineRunTriggerKind.MANUAL -> stringResource(R.string.work_routines_trigger_manual)
    RoutineRunTriggerKind.ONCE_WAIT -> stringResource(R.string.work_routines_trigger_once_wait)
    RoutineRunTriggerKind.WATCH_PR -> stringResource(R.string.work_routines_trigger_watch_pr)
    RoutineRunTriggerKind.WEBHOOK -> stringResource(R.string.work_routines_trigger_webhook)
    RoutineRunTriggerKind.APP_LISTENER -> stringResource(R.string.work_routines_trigger_app_listener)
    RoutineRunTriggerKind.EVENT_LISTENER -> stringResource(R.string.work_routines_trigger_event_listener)
    RoutineRunTriggerKind.UNKNOWN -> stringResource(R.string.work_routines_run_status_unknown)
}

internal data class RoutineFoldedBadgeSpec(
    val resId: Int,
    val formatArg: Int?,
)

/**
 * Resolves the exact Android string resource and optional count argument used by
 * [RoutineRunHistoryRow] to render the folded follow-up event badge:
 * absent at 0, singular resource at 1, and plural formatted resource at 2..20+.
 */
internal fun resolveRoutineRunFoldedBadgeSpec(run: RoutineRunDto): RoutineFoldedBadgeSpec? = when {
    run.foldedEventCount <= 0 -> null
    run.foldedEventCount == 1 -> RoutineFoldedBadgeSpec(
        resId = R.string.work_routines_run_folded_event_one,
        formatArg = null,
    )
    else -> RoutineFoldedBadgeSpec(
        resId = R.string.work_routines_run_folded_events,
        formatArg = run.foldedEventCount,
    )
}

internal fun renderRoutineRunFoldedBadgeLabel(
    run: RoutineRunDto,
    resolveString: (Int) -> String,
): String? {
    val spec = resolveRoutineRunFoldedBadgeSpec(run) ?: return null
    val template = resolveString(spec.resId)
    return if (spec.formatArg != null) String.format(template, spec.formatArg) else template
}

package dev.oldwinter.lingerx.ui.screens

import androidx.compose.runtime.saveable.rememberSaveable
import dev.oldwinter.lingerx.core.MessageSource
import dev.oldwinter.lingerx.core.source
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActorDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoutineCadenceCodec
import dev.oldwinter.lingerx.core.RoutineCadenceKind
import dev.oldwinter.lingerx.core.RoutineExternalTargetCodec
import dev.oldwinter.lingerx.core.RoutineFormDraft
import dev.oldwinter.lingerx.core.RoutineFormError
import dev.oldwinter.lingerx.core.RoutineRRuleCodec
import dev.oldwinter.lingerx.core.RoutineReasoningEffort
import dev.oldwinter.lingerx.core.RoutineRecordDto
import dev.oldwinter.lingerx.core.RoutineResultsToMode
import dev.oldwinter.lingerx.core.RoutineRunsInMode
import dev.oldwinter.lingerx.core.RoutineSummaryLabels
import dev.oldwinter.lingerx.core.RoutineWaitEventSource
import dev.oldwinter.lingerx.core.WorkController
import dev.oldwinter.lingerx.core.WorkItemRecordDto
import dev.oldwinter.lingerx.core.WorkUiState
import dev.oldwinter.lingerx.ui.components.PullToRefreshThresholdHaptic
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.time.ZoneId

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WorkRoutinesSegment(
    onSource: (MessageSource) -> Unit,
    ui: WorkUiState,
    controller: WorkController,
    availableRooms: List<RoomListItemDto>,
    availableActors: List<ActorDto> = emptyList(),
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    val nonThreadRooms = remember(availableRooms) {
        availableRooms.filter { !it.kind.equals("thread", ignoreCase = true) }
    }
    val roomNamesById = remember(availableRooms) {
        availableRooms.associate { it.id to it.name }
    }
    val actorNamesById = remember(availableActors) {
        availableActors.associate { it.id to it.displayName }
    }
    val agentActors = remember(availableActors) {
        availableActors.filter { it.kind.equals("agent", ignoreCase = true) }
    }
    val workItemLabelsById = remember(ui.issues) {
        ui.issues.associate { wi ->
            wi.id to if (wi.number > 0) "#${wi.number}" else wi.id
        }
    }
    val activeIssues = remember(ui.issues) {
        ui.issues.filter { !it.isArchived }.take(8)
    }
    val filtered = remember(ui.routines, ui.routineRoomFilter) {
        if (ui.routineRoomFilter.isBlank()) {
            ui.routines
        } else {
            ui.routines.filter { it.roomId == ui.routineRoomFilter }
        }
    }

    var detailRoutineId by rememberSaveable { mutableStateOf<String?>(null) }
    var formDraft by remember { mutableStateOf<RoutineFormDraft?>(null) }
    var editingRoutine by remember { mutableStateOf<RoutineRecordDto?>(null) }
    var runNowTarget by remember { mutableStateOf<RoutineRecordDto?>(null) }
    var deleteTarget by remember { mutableStateOf<RoutineRecordDto?>(null) }
    var showProvisioningDetailsSheet by remember { mutableStateOf(false) }

    val detailRoutine = remember(detailRoutineId, ui.routines) {
        detailRoutineId?.let { id -> ui.routines.firstOrNull { it.id == id } }
    }

    val summaryLabels = rememberRoutineSummaryLabels()
    val justNowLabel = stringResource(R.string.common_just_now)
    val savedToast = stringResource(R.string.work_routines_toast_saved)
    val enabledToast = stringResource(R.string.work_routines_toast_enabled)
    val pausedToast = stringResource(R.string.work_routines_toast_paused)
    val deletedToast = stringResource(R.string.work_routines_toast_deleted)

    fun openNewForm() {
        controller.clearRoutineError()
        controller.loadRoutineWebhooks()
        editingRoutine = null
        val defaultRoom = ui.routineRoomFilter.takeIf { it.isNotBlank() }
            ?: nonThreadRooms.firstOrNull()?.id.orEmpty()
        formDraft = RoutineCadenceCodec.defaultDraft(
            roomId = defaultRoom,
            deviceTz = ZoneId.systemDefault().id,
        )
    }

    fun openEditForm(rt: RoutineRecordDto) {
        if (!rt.isEditableSchedule) {
            detailRoutineId = rt.id
            return
        }
        controller.clearRoutineError()
        controller.loadRoutineWebhooks()
        controller.fetchRoutineForEdit(rt) { fresh ->
            editingRoutine = fresh
            formDraft = RoutineCadenceCodec.fromRoutine(
                rt = fresh,
                deviceTz = ZoneId.systemDefault().id,
            )
        }
    }

    Column(modifier = modifier.fillMaxSize()) {
        // Room filter bar + "+ New" CTA (all >= 44dp hit targets)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 12.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TownFilterChip(
                    label = stringResource(R.string.work_routines_all_rooms),
                    selected = ui.routineRoomFilter.isEmpty(),
                    onClick = { controller.setRoutineRoomFilter("") },
                )
                nonThreadRooms.forEach { rm ->
                    TownFilterChip(
                        label = rm.name,
                        selected = ui.routineRoomFilter == rm.id,
                        onClick = { controller.setRoutineRoomFilter(rm.id) },
                    )
                }
            }
            TownCompactButton(
                label = stringResource(R.string.work_routines_new_short),
                primary = true,
                leadingIconRes = R.drawable.ic_town_plus,
                onClick = { openNewForm() },
            )
        }

        if (!ui.routinesError.isNullOrBlank()) {
            TownNoticeBanner(
                message = ui.routinesError,
                isError = true,
                onDismiss = { controller.clearRoutineError() },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }

        val provisioningAlerts = ui.routineProvisioningAlerts
        val totalProvisioningItems = provisioningAlerts.sumOf { it.items.size }
        if (totalProvisioningItems > 0) {
            val summaryBanner = if (totalProvisioningItems == 1) {
                stringResource(R.string.work_routines_webhook_alert_summary_one)
            } else {
                stringResource(
                    R.string.work_routines_webhook_alert_summary,
                    totalProvisioningItems,
                )
            }
            TownNoticeBanner(
                message = summaryBanner,
                isError = true,
                actionLabel = stringResource(R.string.work_routines_webhook_alert_details_btn),
                onAction = { showProvisioningDetailsSheet = true },
                onDismiss = {
                    showProvisioningDetailsSheet = false
                    controller.dismissRoutineProvisioningAlert()
                },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }

        TownHairline(color = colors.borderHairline)

        val routinesPullState = rememberPullToRefreshState()
        PullToRefreshThresholdHaptic(routinesPullState)
        PullToRefreshBox(
            isRefreshing = ui.routinesLoading && ui.routinesLoaded,
            onRefresh = { controller.refreshRoutines(refresh = true) },
            state = routinesPullState,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            if (ui.routinesLoading && !ui.routinesLoaded) {
                Box(
                    modifier = Modifier.fillMaxSize(),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(22.dp),
                        strokeWidth = 2.dp,
                        color = colors.inkMuted,
                    )
                }
            } else if (filtered.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(rememberScrollState()),
                    contentAlignment = Alignment.Center,
                ) {
                    TownEmptyState(
                        iconRes = R.drawable.ic_town_flash,
                        title = stringResource(R.string.work_routines_empty_title),
                        subtitle = stringResource(R.string.work_routines_empty_body),
                        actionLabel = stringResource(R.string.work_routines_create_btn),
                        onAction = { openNewForm() },
                        primaryAction = true,
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(vertical = 4.dp),
                ) {
                    itemsIndexed(
                        items = filtered,
                        key = { _, rt -> rt.id },
                    ) { index, rt ->
                        val workItemLabel = rt.effectiveWorkItemId?.let { id ->
                            workItemLabelsById[id] ?: id
                        }
                        WorkRoutineRow(
                            routine = rt,
                            roomName = roomNamesById[rt.roomId] ?: rt.roomId,
                            cadenceSummary = RoutineCadenceCodec.formatSummary(rt, summaryLabels),
                            workItemLabel = workItemLabel,
                            justNowLabel = justNowLabel,
                            updatedLabel = formatCompactTimestamp(rt.updatedAt, justNowLabel = justNowLabel),
                            rowBusy = ui.routineBusyId == rt.id,
                            runBusy = ui.routineRunBusyId == rt.id,
                            onToggleEnabled = { enabled ->
                                haptics?.tick()
                                controller.toggleRoutineEnabled(
                                    rt = rt,
                                    enabled = enabled,
                                    successToast = if (enabled) enabledToast else pausedToast,
                                )
                            },
                            onRequestRunNow = {
                                haptics?.tick()
                                runNowTarget = rt
                            },
                            onOpenDetail = {
                                haptics?.tick()
                                detailRoutineId = rt.id
                            },
                        )
                        if (index < filtered.lastIndex) {
                            TownHairline(startInset = 16.dp)
                        }
                    }
                }
            }
        }
    }

    detailRoutine?.let { rt ->
        val workItemLabel = rt.effectiveWorkItemId?.let { id -> workItemLabelsById[id] ?: id }
        WorkRoutineDetailSheet(
            onSource = onSource,
            routine = rt,
            roomName = roomNamesById[rt.roomId] ?: rt.roomId,
            actorNamesById = actorNamesById,
            workItemLabel = workItemLabel,
            summaryLabels = summaryLabels,
            runs = ui.routineRunsById[rt.id].orEmpty(),
            runsLoading = ui.routineRunsLoadingId == rt.id,
            runsHasMore = ui.routineRunsHasMoreById[rt.id] == true,
            runsLoadingMore = ui.routineRunsLoadingMoreId == rt.id,
            runsError = ui.routineRunsErrorById[rt.id],
            rowBusy = ui.routineBusyId == rt.id,
            runBusy = ui.routineRunBusyId == rt.id,
            cancelBusyRunId = ui.routineRunCancelBusyId,
            onDismiss = { detailRoutineId = null },
            onLoadRuns = { controller.loadRoutineRuns(rt.id) },
            onLoadMoreRuns = { controller.loadMoreRoutineRuns(rt.id) },
            onToggleEnabled = { enabled ->
                haptics?.tick()
                controller.toggleRoutineEnabled(
                    rt = rt,
                    enabled = enabled,
                    successToast = if (enabled) enabledToast else pausedToast,
                )
            },
            onRequestRunNow = {
                haptics?.tick()
                runNowTarget = rt
            },
            onRequestEdit = {
                detailRoutineId = null
                openEditForm(rt)
            },
            onRequestDelete = {
                detailRoutineId = null
                deleteTarget = rt
            },
            onCancelRun = { runId, canceledToast, acceptedToast ->
                controller.cancelRoutineRun(
                    routineId = rt.id,
                    runId = runId,
                    canceledToast = canceledToast,
                    acceptedToast = acceptedToast,
                )
            },
        )
    }

    formDraft?.let { initialDraft ->
        val currentEditTarget = editingRoutine
        WorkRoutineFormSheet(
            initialDraft = initialDraft,
            availableRooms = nonThreadRooms,
            availableAgents = agentActors,
            availableWorkItems = activeIssues,
            availableWebhooks = ui.routineWebhooks,
            webhooksLoadState = ui.routineWebhooksState,
            webhooksError = ui.routineWebhooksError,
            onRetryWebhooks = { controller.loadRoutineWebhooks() },
            saving = ui.routineSaveBusy,
            serverError = ui.routineSaveError,
            onDismiss = {
                formDraft = null
                editingRoutine = null
            },
            onSave = { updatedDraft ->
                controller.saveRoutine(
                    draft = updatedDraft,
                    successToast = savedToast,
                    onSuccess = {
                        formDraft = null
                        editingRoutine = null
                    },
                )
            },
            onRequestDelete = currentEditTarget?.let { rt ->
                {
                    formDraft = null
                    editingRoutine = null
                    deleteTarget = rt
                }
            },
        )
    }

    runNowTarget?.let { rt ->
        val triggeredToast = stringResource(R.string.work_routines_toast_triggered, rt.name)
        TownConfirmSheet(
            title = stringResource(R.string.work_routines_run_confirm_title),
            body = stringResource(R.string.work_routines_run_confirm_body, rt.name),
            confirmLabel = stringResource(R.string.work_routines_run_now),
            destructive = false,
            loading = ui.routineRunBusyId == rt.id,
            onDismiss = { runNowTarget = null },
            onConfirm = {
                runNowTarget = null
                controller.runRoutineNow(rt, triggeredToast)
            },
        )
    }

    deleteTarget?.let { rt ->
        TownConfirmSheet(
            title = stringResource(R.string.work_routines_delete_title),
            body = stringResource(R.string.work_routines_delete_body, rt.name),
            confirmLabel = stringResource(R.string.work_routines_delete_confirm),
            destructive = true,
            loading = ui.routineBusyId == rt.id,
            onDismiss = { deleteTarget = null },
            onConfirm = {
                deleteTarget = null
                controller.deleteRoutine(rt, deletedToast)
            },
        )
    }

    if (showProvisioningDetailsSheet && ui.routineProvisioningAlerts.isNotEmpty()) {
        WorkRoutineProvisioningDetailsSheet(
            alerts = ui.routineProvisioningAlerts,
            onClose = { showProvisioningDetailsSheet = false },
            onDismissRoutine = { routineId ->
                controller.dismissRoutineProvisioningAlert(routineId)
                if (ui.routineProvisioningAlerts.size <= 1) {
                    showProvisioningDetailsSheet = false
                }
            },
            onDismissAlert = {
                showProvisioningDetailsSheet = false
                controller.dismissRoutineProvisioningAlert()
            },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun WorkRoutineRow(
    routine: RoutineRecordDto,
    roomName: String,
    cadenceSummary: String,
    workItemLabel: String?,
    justNowLabel: String,
    updatedLabel: String,
    rowBusy: Boolean,
    runBusy: Boolean,
    onToggleEnabled: (Boolean) -> Unit,
    onRequestRunNow: () -> Unit,
    onOpenDetail: () -> Unit,
) {
    val colors = TownTheme.colors
    val modelReasoningLabel = modelReasoningBadgeText(routine)
    val lastFireStatus = routine.parsedLastFireStatus()

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = !rowBusy, role = Role.Button, onClick = onOpenDetail)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    text = routine.name,
                    style = TownTheme.typography.rowTitle,
                    color = colors.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = "$roomName · $cadenceSummary",
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkMuted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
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

        if (routine.instruction.isNotBlank()) {
            Text(
                text = routine.instruction.trim(),
                style = TownTheme.typography.meta,
                color = colors.inkSecondary,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        }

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
                if (!routine.precheckCommand.isNullOrBlank()) {
                    TownBadge(
                        label = stringResource(R.string.work_routines_badge_precheck),
                        dotColor = colors.warn,
                    )
                }
                if (routine.parsedResultsToMode().isExternal) {
                    val mode = routine.parsedResultsToMode()
                    val display = RoutineExternalTargetCodec.sanitizeDisplay(routine.resultsToTarget, mode)
                    val modeLabel = resultsToModeLabel(mode)
                    TownBadge(
                        label = if (!display.isNullOrBlank()) "$modeLabel · $display" else modeLabel,
                        dotColor = colors.infoDot,
                    )
                }
                routine.webhookProvisioning.forEach { entry ->
                    TownBadge(
                        label = webhookProvisioningBadgeLabel(entry),
                        dotColor = webhookProvisioningDotColor(entry),
                    )
                }
                if (!modelReasoningLabel.isNullOrBlank()) {
                    TownBadge(label = modelReasoningLabel)
                }
                if (lastFireStatus != null) {
                    val statusLabel = fireStatusLabel(lastFireStatus)
                    val relTime = routine.lastFireAt?.let {
                        formatCompactTimestamp(it, justNowLabel = justNowLabel)
                    }.orEmpty()
                    TownBadge(
                        label = if (relTime.isNotBlank()) {
                            stringResource(R.string.work_routines_last_fire_with_time, statusLabel, relTime)
                        } else {
                            statusLabel
                        },
                        dotColor = fireStatusDotColor(lastFireStatus),
                    )
                }
                if (!workItemLabel.isNullOrBlank()) {
                    TownBadge(
                        label = stringResource(R.string.work_routines_badge_work_item, workItemLabel),
                    )
                }
                routine.watchPr?.let { wp ->
                    if (wp.awaitingPush) {
                        TownBadge(
                            label = stringResource(R.string.work_routines_badge_awaiting_push),
                            dotColor = colors.warn,
                        )
                    }
                }
                routine.nextRunAt?.takeIf { it.isNotBlank() }?.let { nextIso ->
                    val formatted = RoutineCadenceCodec.formatIsoShortDateTime(nextIso)
                    if (formatted.isNotBlank()) {
                        TownBadge(
                            label = stringResource(R.string.work_routines_next_run, formatted),
                            dotColor = colors.infoDot,
                        )
                    }
                }
                if (lastFireStatus == null && updatedLabel.isNotBlank()) {
                    TownBadge(label = updatedLabel)
                }
            }

            if (!routine.isAppListener && !routine.isQuotaReset) {
                TownCompactButton(
                    label = if (runBusy) {
                        stringResource(R.string.work_routines_running)
                    } else {
                        stringResource(R.string.work_routines_run_now)
                    },
                    primary = false,
                    leadingIconRes = R.drawable.ic_town_play,
                    enabled = !runBusy && !rowBusy,
                    loading = runBusy,
                    onClick = onRequestRunNow,
                )
            }
        }
    }
}

@Composable
internal fun rememberRoutineSummaryLabels(): RoutineSummaryLabels {
    val appListener = stringResource(R.string.work_routines_summary_app_listener)
    val appListenerAppFmt = stringResource(R.string.work_routines_summary_app_listener_app)
    val custom = stringResource(R.string.work_routines_summary_custom)
    val scheduled = stringResource(R.string.work_routines_summary_scheduled)
    val hourly = stringResource(R.string.work_routines_summary_hourly)
    val minutesInterval = stringResource(R.string.work_routines_summary_minutes_interval)
    val once = stringResource(R.string.work_routines_summary_once)
    val dailyFmt = stringResource(R.string.work_routines_summary_daily)
    val weeklyFmt = stringResource(R.string.work_routines_summary_weekly)
    val everyHoursFmt = stringResource(R.string.work_routines_summary_every_hours)
    val everyMinsFmt = stringResource(R.string.work_routines_summary_every_minutes)
    val onceAtFmt = stringResource(R.string.work_routines_summary_once_at)
    val cronFmt = stringResource(R.string.work_routines_summary_cron)
    val onceWaitFmt = stringResource(R.string.work_routines_summary_once_wait)
    val onceWaitDeadlineFmt = stringResource(R.string.work_routines_summary_once_wait_deadline)
    val watchPrFmt = stringResource(R.string.work_routines_summary_watch_pr)
    val unknownFmt = stringResource(R.string.work_routines_summary_unknown)
    val srcGithub = stringResource(R.string.work_routines_wait_source_github)
    val srcLinear = stringResource(R.string.work_routines_wait_source_linear)
    val srcWebhook = stringResource(R.string.work_routines_wait_source_webhook)
    val srcQuota = stringResource(R.string.work_routines_wait_source_quota_reset)
    val mon = stringResource(R.string.work_weekday_mon)
    val tue = stringResource(R.string.work_weekday_tue)
    val wed = stringResource(R.string.work_weekday_wed)
    val thu = stringResource(R.string.work_weekday_thu)
    val fri = stringResource(R.string.work_weekday_fri)
    val sat = stringResource(R.string.work_weekday_sat)
    val sun = stringResource(R.string.work_weekday_sun)
    val rruleSummaryLabels = rememberRRuleSummaryLabels()

    return remember(
        appListener,
        appListenerAppFmt,
        custom,
        scheduled,
        hourly,
        minutesInterval,
        once,
        dailyFmt,
        weeklyFmt,
        everyHoursFmt,
        everyMinsFmt,
        onceAtFmt,
        cronFmt,
        onceWaitFmt,
        onceWaitDeadlineFmt,
        watchPrFmt,
        unknownFmt,
        srcGithub,
        srcLinear,
        srcWebhook,
        srcQuota,
        mon,
        tue,
        wed,
        thu,
        fri,
        sat,
        sun,
        rruleSummaryLabels,
    ) {
        RoutineSummaryLabels(
            appListener = appListener,
            custom = custom,
            scheduled = scheduled,
            hourly = hourly,
            minutesInterval = minutesInterval,
            once = once,
            formatDaily = { time, tz -> dailyFmt.format(time, tz) },
            formatWeekly = { days, time -> weeklyFmt.format(days, time) },
            formatEveryHours = { n -> everyHoursFmt.format(n) },
            formatEveryMinutes = { n -> everyMinsFmt.format(n) },
            formatOnceAt = { time -> onceAtFmt.format(time) },
            formatCron = { expr, tz -> cronFmt.format(expr, tz) },
            weekdayLabel = { day ->
                when (day.lowercase()) {
                    "monday" -> mon
                    "tuesday" -> tue
                    "wednesday" -> wed
                    "thursday" -> thu
                    "friday" -> fri
                    "saturday" -> sat
                    else -> sun
                }
            },
            formatAppListener = { app -> appListenerAppFmt.format(app) },
            formatOnceWait = { source, key, deadline ->
                if (!deadline.isNullOrBlank()) {
                    onceWaitDeadlineFmt.format(source, key, deadline)
                } else {
                    onceWaitFmt.format(source, key)
                }
            },
            formatWatchPr = { pr, attempt, max -> watchPrFmt.format(pr, attempt, max) },
            formatUnknownKind = { raw -> if (raw.isNotBlank()) unknownFmt.format(raw) else custom },
            waitSourceLabel = { src ->
                when (src.trim().lowercase()) {
                    "github" -> srcGithub
                    "linear" -> srcLinear
                    "webhook" -> srcWebhook
                    "quota_reset" -> srcQuota
                    else -> src.trim()
                }
            },
            formatRRule = { expr, tz ->
                RoutineRRuleCodec.formatSummary(expr, rruleSummaryLabels)
                    ?: if (tz.isNotBlank()) "$expr ($tz)" else expr
            },
            formatEventListener = { chips, count ->
                when {
                    chips.isEmpty() -> custom
                    count <= 1 -> chips.first()
                    else -> "${chips.first()} (+${count - 1})"
                }
            },
        )
    }
}

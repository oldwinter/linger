package dev.oldwinter.lingerx.ui.screens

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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoutineCadenceCodec
import dev.oldwinter.lingerx.core.RoutineCadenceKind
import dev.oldwinter.lingerx.core.RoutineFormDraft
import dev.oldwinter.lingerx.core.RoutineFormError
import dev.oldwinter.lingerx.core.RoutineRecordDto
import dev.oldwinter.lingerx.core.RoutineSummaryLabels
import dev.oldwinter.lingerx.core.WorkController
import dev.oldwinter.lingerx.core.WorkUiState
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.time.ZoneId

@Composable
internal fun WorkRoutinesSegment(
    ui: WorkUiState,
    controller: WorkController,
    availableRooms: List<RoomListItemDto>,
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
    val filtered = remember(ui.routines, ui.routineRoomFilter) {
        if (ui.routineRoomFilter.isBlank()) {
            ui.routines
        } else {
            ui.routines.filter { it.roomId == ui.routineRoomFilter }
        }
    }

    var formDraft by remember { mutableStateOf<RoutineFormDraft?>(null) }
    var deleteTarget by remember { mutableStateOf<RoutineRecordDto?>(null) }

    val summaryLabels = rememberRoutineSummaryLabels()
    val justNowLabel = stringResource(R.string.common_just_now)
    val savedToast = stringResource(R.string.work_routines_toast_saved)
    val deletedToast = stringResource(R.string.work_routines_toast_deleted)

    fun openNewForm() {
        controller.clearRoutineError()
        val defaultRoom = ui.routineRoomFilter.takeIf { it.isNotBlank() }
            ?: nonThreadRooms.firstOrNull()?.id.orEmpty()
        formDraft = RoutineCadenceCodec.defaultDraft(
            roomId = defaultRoom,
            deviceTz = ZoneId.systemDefault().id,
        )
    }

    Column(modifier = modifier.fillMaxSize()) {
        // Room filter bar + "+ New" CTA
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 12.dp, top = 8.dp, bottom = 8.dp),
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
                WorkFilterChip(
                    label = stringResource(R.string.work_routines_all_rooms),
                    selected = ui.routineRoomFilter.isEmpty(),
                    onClick = {
                        haptics?.tick()
                        controller.setRoutineRoomFilter("")
                    },
                )
                nonThreadRooms.forEach { rm ->
                    WorkFilterChip(
                        label = rm.name,
                        selected = ui.routineRoomFilter == rm.id,
                        onClick = {
                            haptics?.tick()
                            controller.setRoutineRoomFilter(rm.id)
                        },
                    )
                }
            }
            WorkCompactPrimaryPill(
                label = stringResource(R.string.work_routines_new_short),
                iconRes = R.drawable.ic_town_plus,
                onClick = {
                    haptics?.tick()
                    openNewForm()
                },
            )
        }

        if (!ui.routinesError.isNullOrBlank()) {
            WorkInlineBanner(
                text = ui.routinesError,
                isError = true,
                actionLabel = stringResource(R.string.work_dismiss),
                onAction = { controller.clearRoutineError() },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }

        TownHairline(color = colors.borderHairline)

        if (ui.routinesLoading && !ui.routinesLoaded) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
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
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(32.dp),
                contentAlignment = Alignment.Center,
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(44.dp)
                            .clip(RoundedCornerShape(12.dp))
                            .background(colors.muted),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_flash,
                            contentDescription = null,
                            size = 20.dp,
                            tint = colors.inkMuted,
                        )
                    }
                    Text(
                        text = stringResource(R.string.work_routines_empty_title),
                        style = TownTheme.typography.rowTitle,
                        color = colors.ink,
                    )
                    Text(
                        text = stringResource(R.string.work_routines_empty_body),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                        textAlign = TextAlign.Center,
                    )
                    Spacer(Modifier.height(4.dp))
                    TownPrimaryButton(
                        label = stringResource(R.string.work_routines_create_btn),
                        leadingIconRes = R.drawable.ic_town_plus,
                        onClick = { openNewForm() },
                    )
                }
            }
        } else {
            LazyColumn(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentPadding = PaddingValues(vertical = 4.dp),
            ) {
                itemsIndexed(
                    items = filtered,
                    key = { _, rt -> rt.id },
                ) { index, rt ->
                    val triggeredToast = stringResource(R.string.work_routines_toast_triggered, rt.name)
                    WorkRoutineRow(
                        routine = rt,
                        roomName = roomNamesById[rt.roomId] ?: rt.roomId,
                        cadenceSummary = RoutineCadenceCodec.formatSummary(rt, summaryLabels),
                        updatedLabel = formatCompactTimestamp(rt.updatedAt, justNowLabel = justNowLabel),
                        rowBusy = ui.routineBusyId == rt.id,
                        runBusy = ui.routineRunBusyId == rt.id,
                        onToggleEnabled = { enabled ->
                            haptics?.tick()
                            controller.toggleRoutineEnabled(rt, enabled)
                        },
                        onRunNow = {
                            haptics?.confirm()
                            controller.runRoutineNow(rt, triggeredToast)
                        },
                        onEdit = {
                            haptics?.tick()
                            controller.clearRoutineError()
                            formDraft = RoutineCadenceCodec.fromRoutine(
                                rt = rt,
                                deviceTz = ZoneId.systemDefault().id,
                            )
                        },
                        onDelete = {
                            haptics?.tick()
                            deleteTarget = rt
                        },
                    )
                    if (index < filtered.lastIndex) {
                        TownHairline(startInset = 16.dp)
                    }
                }
            }
        }
    }

    formDraft?.let { initialDraft ->
        WorkRoutineFormSheet(
            initialDraft = initialDraft,
            availableRooms = nonThreadRooms,
            saving = ui.routineSaveBusy,
            serverError = ui.routineSaveError,
            onDismiss = { formDraft = null },
            onSave = { updatedDraft ->
                controller.saveRoutine(
                    draft = updatedDraft,
                    successToast = savedToast,
                    onSuccess = { formDraft = null },
                )
            },
        )
    }

    deleteTarget?.let { rt ->
        TownModalSheet(
            onDismissRequest = { deleteTarget = null },
            title = stringResource(R.string.work_routines_delete_title),
            subtitle = stringResource(R.string.work_routines_delete_body, rt.name),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                TownSecondaryButton(
                    label = stringResource(R.string.work_cancel),
                    modifier = Modifier.weight(1f),
                    onClick = { deleteTarget = null },
                )
                TownDestructiveButton(
                    label = stringResource(R.string.work_routines_delete_confirm),
                    modifier = Modifier.weight(1f),
                    onClick = {
                        deleteTarget = null
                        controller.deleteRoutine(rt, deletedToast)
                    },
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun WorkRoutineRow(
    routine: RoutineRecordDto,
    roomName: String,
    cadenceSummary: String,
    updatedLabel: String,
    rowBusy: Boolean,
    runBusy: Boolean,
    onToggleEnabled: (Boolean) -> Unit,
    onRunNow: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = TownTheme.colors

    Column(
        modifier = Modifier
            .fillMaxWidth()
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
                    text = "$roomName - $cadenceSummary",
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkMuted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Switch(
                checked = routine.enabled,
                enabled = !rowBusy,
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

        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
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
            if (updatedLabel.isNotBlank()) {
                TownBadge(label = updatedLabel)
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TownPrimaryButton(
                label = if (runBusy) {
                    stringResource(R.string.work_routines_running)
                } else {
                    stringResource(R.string.work_routines_run_now)
                },
                leadingIconRes = R.drawable.ic_town_play,
                enabled = !runBusy && !rowBusy,
                loading = runBusy,
                modifier = Modifier.weight(1f),
                onClick = onRunNow,
            )
            TownSecondaryButton(
                label = stringResource(R.string.work_edit),
                enabled = !rowBusy,
                modifier = Modifier.weight(1f),
                onClick = onEdit,
            )
            Box(
                modifier = Modifier
                    .size(TownTheme.spacing.touchTarget)
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.dangerSoft)
                    .clickable(enabled = !rowBusy, role = Role.Button, onClick = onDelete),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_trash,
                    contentDescription = stringResource(R.string.work_delete),
                    size = 17.dp,
                    tint = colors.danger,
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun WorkRoutineFormSheet(
    initialDraft: RoutineFormDraft,
    availableRooms: List<RoomListItemDto>,
    saving: Boolean,
    serverError: String?,
    onDismiss: () -> Unit,
    onSave: (RoutineFormDraft) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    var draft by remember(initialDraft.editingId, initialDraft.roomId) { mutableStateOf(initialDraft) }
    var localError by remember(initialDraft.editingId) { mutableStateOf<RoutineFormError?>(null) }

    val tzOptions = remember(draft.timezone) {
        RoutineCadenceCodec.timezoneOptions(
            deviceTz = ZoneId.systemDefault().id,
            preferredTz = draft.timezone,
        )
    }

    val errorMessage = when (localError) {
        RoutineFormError.ROOM_REQUIRED -> stringResource(R.string.work_routines_err_room)
        RoutineFormError.NAME_REQUIRED -> stringResource(R.string.work_routines_err_name)
        RoutineFormError.INSTRUCTION_REQUIRED -> stringResource(R.string.work_routines_err_prompt)
        RoutineFormError.CRON_INVALID -> stringResource(R.string.work_routines_err_cron)
        RoutineFormError.ONCE_DATE_INVALID -> stringResource(R.string.work_routines_err_date)
        null -> serverError
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = if (draft.isEditing) {
            stringResource(R.string.work_routines_edit_btn)
        } else {
            stringResource(R.string.work_routines_create_btn)
        },
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 580.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!errorMessage.isNullOrBlank()) {
                WorkInlineBanner(text = errorMessage, isError = true)
            }

            // Room selector when creating
            if (!draft.isEditing && availableRooms.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.work_routines_room_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        availableRooms.forEach { rm ->
                            WorkFilterChip(
                                label = rm.name,
                                selected = draft.roomId == rm.id,
                                onClick = {
                                    haptics?.tick()
                                    localError = null
                                    draft = draft.copy(roomId = rm.id)
                                },
                            )
                        }
                    }
                }
            }

            TownTextField(
                value = draft.name,
                onValueChange = {
                    localError = null
                    draft = draft.copy(name = it)
                },
                label = stringResource(R.string.work_routines_name_label),
                placeholder = stringResource(R.string.work_routines_name_placeholder),
                enabled = !saving,
            )

            TownTextField(
                value = draft.instruction,
                onValueChange = {
                    localError = null
                    draft = draft.copy(instruction = it)
                },
                label = stringResource(R.string.work_routines_prompt_label),
                placeholder = stringResource(R.string.work_routines_prompt_placeholder),
                singleLine = false,
                maxLines = 4,
                showClearButton = false,
                enabled = !saving,
            )

            // Schedule kind chips
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.work_routines_cadence_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    RoutineCadenceKind.entries.forEach { kind ->
                        WorkFilterChip(
                            label = routineKindLabel(kind),
                            selected = draft.kind == kind,
                            onClick = {
                                haptics?.tick()
                                localError = null
                                draft = draft.copy(kind = kind)
                            },
                        )
                    }
                }
            }

            // Kind-specific schedule controls
            when (draft.kind) {
                RoutineCadenceKind.DAILY, RoutineCadenceKind.WEEKLY -> {
                    if (draft.kind == RoutineCadenceKind.WEEKLY) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = stringResource(R.string.work_routines_weekdays_label),
                                style = TownTheme.typography.eyebrow,
                                color = colors.inkMuted,
                            )
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                RoutineCadenceCodec.WEEKDAYS.forEach { day ->
                                    val selected = day in draft.weekdays
                                    WorkFilterChip(
                                        label = weekdayShortLabel(day),
                                        selected = selected,
                                        onClick = {
                                            haptics?.tick()
                                            val next = if (selected) {
                                                (draft.weekdays - day).ifEmpty { setOf(day) }
                                            } else {
                                                draft.weekdays + day
                                            }
                                            draft = draft.copy(weekdays = next)
                                        },
                                    )
                                }
                            }
                        }
                    }
                    RoutineTimePickerRow(
                        hour = draft.hour,
                        minute = draft.minute,
                        enabled = !saving,
                        onHourChange = { draft = draft.copy(hour = it) },
                        onMinuteChange = { draft = draft.copy(minute = it) },
                    )
                }

                RoutineCadenceKind.EVERY_N_HOURS -> {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = stringResource(R.string.work_routines_interval_hours_label),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        Row(
                            modifier = Modifier.horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            RoutineCadenceCodec.HOUR_INTERVALS.forEach { h ->
                                WorkFilterChip(
                                    label = "${h}h",
                                    selected = draft.intervalHours == h,
                                    onClick = {
                                        haptics?.tick()
                                        draft = draft.copy(intervalHours = h)
                                    },
                                )
                            }
                        }
                    }
                }

                RoutineCadenceKind.EVERY_N_MINUTES -> {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = stringResource(R.string.work_routines_interval_minutes_label),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        Row(
                            modifier = Modifier.horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            RoutineCadenceCodec.MINUTE_INTERVALS.forEach { m ->
                                WorkFilterChip(
                                    label = "${m}m",
                                    selected = draft.intervalMinutes == m,
                                    onClick = {
                                        haptics?.tick()
                                        draft = draft.copy(intervalMinutes = m)
                                    },
                                )
                            }
                        }
                    }
                }

                RoutineCadenceKind.CRON -> {
                    TownTextField(
                        value = draft.cronExpression,
                        onValueChange = {
                            localError = null
                            draft = draft.copy(cronExpression = it)
                        },
                        label = stringResource(R.string.work_routines_cron_label),
                        placeholder = stringResource(R.string.work_routines_cron_placeholder),
                        enabled = !saving,
                    )
                }

                RoutineCadenceKind.ONCE -> {
                    TownTextField(
                        value = draft.onceDate,
                        onValueChange = {
                            localError = null
                            draft = draft.copy(onceDate = it)
                        },
                        label = stringResource(R.string.work_routines_once_date_label),
                        placeholder = stringResource(R.string.work_routines_once_date_placeholder),
                        enabled = !saving,
                    )
                    RoutineTimePickerRow(
                        hour = draft.hour,
                        minute = draft.minute,
                        enabled = !saving,
                        onHourChange = { draft = draft.copy(hour = it) },
                        onMinuteChange = { draft = draft.copy(minute = it) },
                    )
                }
            }

            // Timezone selector
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.work_routines_timezone_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    tzOptions.forEach { tz ->
                        WorkFilterChip(
                            label = tz,
                            selected = draft.timezone == tz,
                            onClick = {
                                haptics?.tick()
                                draft = draft.copy(timezone = tz)
                            },
                        )
                    }
                }
            }

            Spacer(Modifier.height(4.dp))
            TownPrimaryButton(
                label = if (saving) {
                    stringResource(R.string.work_saving)
                } else {
                    stringResource(R.string.work_routines_save_btn)
                },
                enabled = !saving,
                loading = saving,
                modifier = Modifier.fillMaxWidth(),
                onClick = {
                    val err = RoutineCadenceCodec.validateForm(draft)
                    if (err != null) {
                        localError = err
                        return@TownPrimaryButton
                    }
                    onSave(draft)
                },
            )
        }
    }
}

@Composable
private fun RoutineTimePickerRow(
    hour: Int,
    minute: Int,
    enabled: Boolean,
    onHourChange: (Int) -> Unit,
    onMinuteChange: (Int) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(
            text = stringResource(R.string.work_routines_time_label),
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            RoutineStepperBox(
                label = stringResource(R.string.work_routines_hour_label),
                display = "%02d".format(hour),
                enabled = enabled,
                onDecrement = {
                    haptics?.tick()
                    onHourChange((hour + 23) % 24)
                },
                onIncrement = {
                    haptics?.tick()
                    onHourChange((hour + 1) % 24)
                },
                modifier = Modifier.weight(1f),
            )
            RoutineStepperBox(
                label = stringResource(R.string.work_routines_minute_label),
                display = "%02d".format(minute),
                enabled = enabled,
                onDecrement = {
                    haptics?.tick()
                    onMinuteChange((minute + 55) % 60)
                },
                onIncrement = {
                    haptics?.tick()
                    onMinuteChange((minute + 5) % 60)
                },
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun RoutineStepperBox(
    label: String,
    display: String,
    enabled: Boolean,
    onDecrement: () -> Unit,
    onIncrement: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    Row(
        modifier = modifier
            .clip(shape)
            .background(colors.muted)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(horizontal = 6.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Box(
            modifier = Modifier
                .size(36.dp)
                .clip(RoundedCornerShape(7.dp))
                .clickable(enabled = enabled, role = Role.Button, onClick = onDecrement),
            contentAlignment = Alignment.Center,
        ) {
            Text(text = "-", style = TownTheme.typography.rowTitle, color = colors.ink)
        }
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                text = display,
                style = TownTheme.typography.rowTitle.tabular().copy(fontFamily = FontFamily.Monospace),
                color = colors.ink,
            )
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkSubtle,
            )
        }
        Box(
            modifier = Modifier
                .size(36.dp)
                .clip(RoundedCornerShape(7.dp))
                .clickable(enabled = enabled, role = Role.Button, onClick = onIncrement),
            contentAlignment = Alignment.Center,
        ) {
            Text(text = "+", style = TownTheme.typography.rowTitle, color = colors.ink)
        }
    }
}

@Composable
private fun routineKindLabel(kind: RoutineCadenceKind): String = when (kind) {
    RoutineCadenceKind.DAILY -> stringResource(R.string.work_routines_cadence_daily)
    RoutineCadenceKind.WEEKLY -> stringResource(R.string.work_routines_cadence_weekly)
    RoutineCadenceKind.EVERY_N_HOURS -> stringResource(R.string.work_routines_cadence_hours)
    RoutineCadenceKind.EVERY_N_MINUTES -> stringResource(R.string.work_routines_cadence_minutes)
    RoutineCadenceKind.CRON -> stringResource(R.string.work_routines_cadence_cron)
    RoutineCadenceKind.ONCE -> stringResource(R.string.work_routines_cadence_once)
}

@Composable
private fun weekdayShortLabel(day: String): String = when (day.lowercase()) {
    "monday" -> stringResource(R.string.work_weekday_mon)
    "tuesday" -> stringResource(R.string.work_weekday_tue)
    "wednesday" -> stringResource(R.string.work_weekday_wed)
    "thursday" -> stringResource(R.string.work_weekday_thu)
    "friday" -> stringResource(R.string.work_weekday_fri)
    "saturday" -> stringResource(R.string.work_weekday_sat)
    else -> stringResource(R.string.work_weekday_sun)
}

@Composable
private fun rememberRoutineSummaryLabels(): RoutineSummaryLabels {
    val appListener = stringResource(R.string.work_routines_summary_app_listener)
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
    val mon = stringResource(R.string.work_weekday_mon)
    val tue = stringResource(R.string.work_weekday_tue)
    val wed = stringResource(R.string.work_weekday_wed)
    val thu = stringResource(R.string.work_weekday_thu)
    val fri = stringResource(R.string.work_weekday_fri)
    val sat = stringResource(R.string.work_weekday_sat)
    val sun = stringResource(R.string.work_weekday_sun)

    return remember(
        appListener,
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
        mon,
        tue,
        wed,
        thu,
        fri,
        sat,
        sun,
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
        )
    }
}

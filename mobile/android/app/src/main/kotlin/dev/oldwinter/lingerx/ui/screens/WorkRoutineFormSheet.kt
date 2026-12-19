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
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActorDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoutineCadenceCodec
import dev.oldwinter.lingerx.core.RoutineCadenceKind
import dev.oldwinter.lingerx.core.RoutineFormDraft
import dev.oldwinter.lingerx.core.RoutineFormError
import dev.oldwinter.lingerx.core.RoutineReasoningEffort
import dev.oldwinter.lingerx.core.RoutineResultsToMode
import dev.oldwinter.lingerx.core.RoutineRunsInMode
import dev.oldwinter.lingerx.core.RoutineWaitEventSource
import dev.oldwinter.lingerx.core.RoutineWebhookOptionDto
import dev.oldwinter.lingerx.core.RoutineWebhooksLoadState
import dev.oldwinter.lingerx.core.WorkItemRecordDto
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.time.ZoneId

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun WorkRoutineFormSheet(
    initialDraft: RoutineFormDraft,
    availableRooms: List<RoomListItemDto>,
    availableAgents: List<ActorDto>,
    availableWorkItems: List<WorkItemRecordDto>,
    availableWebhooks: List<RoutineWebhookOptionDto> = emptyList(),
    webhooksLoadState: RoutineWebhooksLoadState = RoutineWebhooksLoadState.IDLE,
    webhooksError: String? = null,
    onRetryWebhooks: (() -> Unit)? = null,
    saving: Boolean,
    serverError: String?,
    onDismiss: () -> Unit,
    onSave: (RoutineFormDraft) -> Unit,
    onRequestDelete: (() -> Unit)? = null,
    fromChat: Boolean = false,
) {
    val colors = TownTheme.colors

    var draft by remember(initialDraft.editingId, initialDraft.editingRevision, initialDraft.roomId) {
        mutableStateOf(initialDraft)
    }
    var localError by remember(initialDraft.editingId, initialDraft.editingRevision) {
        mutableStateOf<RoutineFormError?>(null)
    }
    val hasInitialAdvanced = remember(initialDraft.editingId) {
        initialDraft.mentionActorId.isNotBlank() ||
            initialDraft.modelOverride.isNotBlank() ||
            initialDraft.reasoningEffortOverride.isNotBlank() ||
            initialDraft.missedRunGraceMinutesText.isNotBlank() ||
            initialDraft.precheckCommand.isNotBlank() ||
            initialDraft.workItemId.isNotBlank() ||
            initialDraft.runsInMode != RoutineRunsInMode.ROOM ||
            initialDraft.resultsToMode != RoutineResultsToMode.ROOM ||
            initialDraft.hasPreservedUnknownOrchestration
    }
    var showAdvanced by remember(initialDraft.editingId) { mutableStateOf(hasInitialAdvanced) }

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
        RoutineFormError.RRULE_INVALID -> stringResource(R.string.work_routines_err_rrule_invalid)
        RoutineFormError.RRULE_UNTIL_INVALID -> stringResource(R.string.work_routines_err_rrule_until_invalid)
        RoutineFormError.RRULE_TOO_FREQUENT -> stringResource(R.string.work_routines_err_rrule_too_frequent)
        RoutineFormError.EVENT_RULES_INVALID -> stringResource(R.string.work_routines_err_event_rules_invalid)
        RoutineFormError.EVENT_RULES_REDACTED -> stringResource(R.string.work_routines_err_event_rules_redacted)
        RoutineFormError.EXTERNAL_TARGET_INVALID -> stringResource(R.string.work_routines_err_external_target_invalid)
        RoutineFormError.ONCE_DATE_INVALID -> stringResource(R.string.work_routines_err_date)
        RoutineFormError.WAIT_SOURCE_INVALID -> stringResource(R.string.work_routines_err_wait_source)
        RoutineFormError.WAIT_KEY_REQUIRED -> stringResource(R.string.work_routines_err_wait_key)
        RoutineFormError.WAIT_KEY_REDACTED -> stringResource(R.string.work_routines_err_wait_key_redacted)
        RoutineFormError.WAIT_KINDS_INVALID -> stringResource(R.string.work_routines_err_wait_kinds)
        RoutineFormError.MISSED_GRACE_INVALID -> stringResource(R.string.work_routines_err_grace)
        RoutineFormError.MODEL_OVERRIDE_INVALID -> stringResource(R.string.work_routines_err_model_override)
        RoutineFormError.PRECHECK_COMMAND_INVALID -> stringResource(R.string.work_routines_err_precheck)
        RoutineFormError.ORCHESTRATION_INVALID -> stringResource(R.string.work_routines_err_orchestration)
        RoutineFormError.MENTION_REQUIRED_FOR_MODE -> stringResource(R.string.work_routines_err_mention_required)
        RoutineFormError.UNSUPPORTED_KIND -> stringResource(R.string.work_routines_err_unsupported)
        RoutineFormError.READ_ONLY_AUTOMATION -> stringResource(R.string.work_routines_err_readonly)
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
                .weight(1f, fill = false)
                .imePadding()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (fromChat) {
                Text(stringResource(R.string.graphite_routine_explain), color = colors.inkMuted, style = TownTheme.typography.meta)
            }
            if (draft.isReadOnly) {
                val readonlyCopy = when {
                    draft.kind is RoutineCadenceKind.UNKNOWN -> stringResource(
                        R.string.work_routines_readonly_unknown,
                        (draft.kind as RoutineCadenceKind.UNKNOWN).raw.ifBlank { "unknown" },
                    )
                    draft.isWatchPr -> stringResource(R.string.work_routines_readonly_watch_pr)
                    draft.isQuotaReset -> stringResource(R.string.work_routines_readonly_quota_reset)
                    draft.hasUnsupportedScheduleParameters -> stringResource(
                        R.string.work_routines_readonly_unknown,
                        draft.unsupportedScheduleDetail.ifBlank { draft.kind.apiValue.ifBlank { "unknown" } },
                    )
                    else -> stringResource(R.string.work_routines_readonly_app_listener)
                }
                TownNoticeBanner(message = readonlyCopy, isError = false, isWarning = true)
            }

            if (!errorMessage.isNullOrBlank()) {
                TownNoticeBanner(message = errorMessage, isError = true)
            }

            if (!draft.isEditing && availableRooms.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
                            TownFilterChip(
                                label = rm.name,
                                selected = draft.roomId == rm.id,
                                onClick = {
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
                enabled = !saving && !draft.isReadOnly && !draft.nameRedactedLocked,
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
                enabled = !saving && !draft.isReadOnly && !draft.instructionRedactedLocked,
            )

            if (!draft.isReadOnly && !draft.isCadenceKindLocked) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = stringResource(R.string.work_routines_cadence_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(0.dp),
                    ) {
                        val selectableKinds = if (draft.isEditing) {
                            RoutineCadenceKind.editableKinds.filter {
                                it != RoutineCadenceKind.EVENT_LISTENER && it != RoutineCadenceKind.RRULE
                            }
                        } else {
                            RoutineCadenceKind.editableKinds
                        }
                        selectableKinds.forEach { kind ->
                            TownFilterChip(
                                label = routineKindLabel(kind),
                                selected = draft.kind == kind,
                                onClick = {
                                    localError = null
                                    draft = draft.copy(
                                        kind = kind,
                                        rruleUntilDraftText = if (kind == RoutineCadenceKind.RRULE) {
                                            draft.rruleUntilDraftText
                                        } else {
                                            null
                                        },
                                    )
                                },
                            )
                        }
                    }
                }
            }

            when (draft.kind) {
                RoutineCadenceKind.DAILY, RoutineCadenceKind.WEEKLY -> {
                    if (draft.kind == RoutineCadenceKind.WEEKLY) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                text = stringResource(R.string.work_routines_weekdays_label),
                                style = TownTheme.typography.eyebrow,
                                color = colors.inkMuted,
                            )
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(0.dp),
                            ) {
                                RoutineCadenceCodec.WEEKDAYS.forEach { day ->
                                    val selected = day in draft.weekdays
                                    TownFilterChip(
                                        label = weekdayShortLabel(day),
                                        selected = selected,
                                        onClick = {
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
                        enabled = !saving && !draft.isReadOnly,
                        onHourChange = { draft = draft.copy(hour = it) },
                        onMinuteChange = { draft = draft.copy(minute = it) },
                    )
                }

                RoutineCadenceKind.EVERY_N_HOURS -> {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
                                TownFilterChip(
                                    label = stringResource(R.string.work_routines_interval_hours_chip, h),
                                    selected = draft.intervalHours == h,
                                    onClick = { draft = draft.copy(intervalHours = h) },
                                )
                            }
                        }
                    }
                }

                RoutineCadenceKind.EVERY_N_MINUTES -> {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
                                TownFilterChip(
                                    label = stringResource(R.string.work_routines_interval_minutes_chip, m),
                                    selected = draft.intervalMinutes == m,
                                    onClick = { draft = draft.copy(intervalMinutes = m) },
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
                        enabled = !saving && !draft.isReadOnly,
                    )
                }

                RoutineCadenceKind.RRULE -> {
                    RoutineRRuleEditorSection(
                        expression = draft.rruleExpression,
                        untilDraftText = draft.rruleUntilDraftText,
                        enabled = !saving && !draft.isReadOnly,
                        onExpressionChange = {
                            localError = null
                            draft = draft.copy(rruleExpression = it)
                        },
                        onUntilDraftTextChange = { text ->
                            localError = null
                            draft = draft.copy(rruleUntilDraftText = text)
                        },
                    )
                }

                RoutineCadenceKind.EVENT_LISTENER -> {
                    RoutineEventListenerEditorSection(
                        rules = draft.eventRules,
                        redactedLocked = draft.eventRulesRedactedLocked,
                        provisioning = draft.webhookProvisioning,
                        availableWebhooks = availableWebhooks,
                        webhooksLoadState = webhooksLoadState,
                        webhooksError = webhooksError,
                        onRetryWebhooks = onRetryWebhooks,
                        enabled = !saving && !draft.isReadOnly,
                        onRulesChange = { nextRules ->
                            localError = null
                            draft = draft.copy(eventRules = nextRules)
                        },
                    )
                }

                RoutineCadenceKind.ONCE -> {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = stringResource(R.string.work_routines_quick_time_label),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        Row(
                            modifier = Modifier.horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            TownFilterChip(
                                label = stringResource(R.string.work_routines_preset_15m),
                                selected = false,
                                onClick = {
                                    localError = null
                                    draft = draft.withRelativeTime(15)
                                },
                            )
                            TownFilterChip(
                                label = stringResource(R.string.work_routines_preset_1h),
                                selected = false,
                                onClick = {
                                    localError = null
                                    draft = draft.withRelativeTime(60)
                                },
                            )
                            TownFilterChip(
                                label = stringResource(R.string.work_routines_preset_3h),
                                selected = false,
                                onClick = {
                                    localError = null
                                    draft = draft.withRelativeTime(180)
                                },
                            )
                            TownFilterChip(
                                label = stringResource(R.string.work_routines_preset_tomorrow_9),
                                selected = false,
                                onClick = {
                                    localError = null
                                    draft = draft.withTomorrowMorning()
                                },
                            )
                        }
                    }
                    TownTextField(
                        value = draft.onceDate,
                        onValueChange = {
                            localError = null
                            draft = draft.copy(onceDate = it)
                        },
                        label = stringResource(R.string.work_routines_once_date_label),
                        placeholder = stringResource(R.string.work_routines_once_date_placeholder),
                        enabled = !saving && !draft.isReadOnly,
                    )
                    RoutineTimePickerRow(
                        hour = draft.hour,
                        minute = draft.minute,
                        enabled = !saving && !draft.isReadOnly,
                        onHourChange = { draft = draft.copy(hour = it) },
                        onMinuteChange = { draft = draft.copy(minute = it) },
                    )
                }

                RoutineCadenceKind.ONCE_WAIT -> {
                    if (!draft.isReadOnly && draft.waitEventKeyRedactedLocked) {
                        TownNoticeBanner(
                            message = stringResource(R.string.work_routines_wait_key_redacted_hint),
                            isError = false,
                            isWarning = true,
                        )
                    } else if (!draft.isReadOnly) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                text = stringResource(R.string.work_routines_wait_source_label),
                                style = TownTheme.typography.eyebrow,
                                color = colors.inkMuted,
                            )
                            Row(
                                modifier = Modifier.horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                RoutineWaitEventSource.userCreatable.forEach { source ->
                                    TownFilterChip(
                                        label = waitEventSourceLabel(source.apiValue),
                                        selected = draft.waitEventSource.equals(source.apiValue, ignoreCase = true),
                                        onClick = {
                                            localError = null
                                            draft = draft.copy(waitEventSource = source.apiValue)
                                        },
                                    )
                                }
                            }
                        }

                        TownTextField(
                            value = draft.waitEventKey,
                            onValueChange = {
                                localError = null
                                draft = draft.copy(waitEventKey = it)
                            },
                            label = stringResource(R.string.work_routines_wait_key_label),
                            placeholder = stringResource(R.string.work_routines_wait_key_placeholder),
                            enabled = !saving,
                        )

                        TownTextField(
                            value = draft.waitEventKindsText,
                            onValueChange = {
                                localError = null
                                draft = draft.copy(waitEventKindsText = it)
                            },
                            label = stringResource(R.string.work_routines_wait_kinds_label),
                            placeholder = stringResource(R.string.work_routines_wait_kinds_placeholder),
                            enabled = !saving,
                        )

                        val kindPresets = RoutineCadenceCodec.waitEventKindPresets(draft.waitEventSource)
                        if (kindPresets.isNotEmpty()) {
                            val selectedKinds = RoutineCadenceCodec.parseWaitEventKinds(draft.waitEventKindsText)
                            FlowRow(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalArrangement = Arrangement.spacedBy(0.dp),
                            ) {
                                kindPresets.forEach { preset ->
                                    val isSelected = preset in selectedKinds
                                    TownFilterChip(
                                        label = preset,
                                        selected = isSelected,
                                        onClick = {
                                            localError = null
                                            val updated = if (isSelected) {
                                                selectedKinds.filterNot { it == preset }
                                            } else {
                                                selectedKinds + preset
                                            }
                                            draft = draft.copy(waitEventKindsText = updated.joinToString(", "))
                                        },
                                    )
                                }
                            }
                        }

                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                text = stringResource(R.string.work_routines_quick_time_label),
                                style = TownTheme.typography.eyebrow,
                                color = colors.inkMuted,
                            )
                            Row(
                                modifier = Modifier.horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                TownFilterChip(
                                    label = stringResource(R.string.work_routines_preset_1h),
                                    selected = false,
                                    onClick = {
                                        localError = null
                                        draft = draft.withRelativeTime(60)
                                    },
                                )
                                TownFilterChip(
                                    label = stringResource(R.string.work_routines_preset_6h),
                                    selected = false,
                                    onClick = {
                                        localError = null
                                        draft = draft.withRelativeTime(360)
                                    },
                                )
                                TownFilterChip(
                                    label = stringResource(R.string.work_routines_preset_24h),
                                    selected = false,
                                    onClick = {
                                        localError = null
                                        draft = draft.withRelativeTime(1440)
                                    },
                                )
                                TownFilterChip(
                                    label = stringResource(R.string.work_routines_preset_7d),
                                    selected = false,
                                    onClick = {
                                        localError = null
                                        draft = draft.withRelativeTime(7L * 24L * 60L)
                                    },
                                )
                            }
                        }

                        TownTextField(
                            value = draft.onceDate,
                            onValueChange = {
                                localError = null
                                draft = draft.copy(onceDate = it)
                            },
                            label = stringResource(R.string.work_routines_deadline_date_label),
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

                RoutineCadenceKind.APP_LISTENER, is RoutineCadenceKind.UNKNOWN -> Unit
            }

            if (!draft.isReadOnly) {
                TownHairline(color = colors.borderHairline)
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.work_routines_quiet_contract_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownFilterChip(
                            label = stringResource(R.string.work_routines_quiet_when_unchanged_label),
                            selected = draft.quietWhenUnchanged,
                            onClick = {
                                if (!saving) {
                                    draft = draft.copy(quietWhenUnchanged = !draft.quietWhenUnchanged)
                                }
                            },
                        )
                        TownFilterChip(
                            label = stringResource(R.string.work_routines_fail_loud_label),
                            selected = draft.failLoudOnMissingSource,
                            onClick = {
                                if (!saving) {
                                    draft = draft.copy(failLoudOnMissingSource = !draft.failLoudOnMissingSource)
                                }
                            },
                        )
                    }
                }

                TownHairline(color = colors.borderHairline)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = TownTheme.spacing.touchTarget)
                        .clip(TownTheme.shapes.control)
                        .clickable(role = Role.Button) { showAdvanced = !showAdvanced }
                        .padding(vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = if (showAdvanced) {
                            stringResource(R.string.work_routines_advanced_hide)
                        } else {
                            stringResource(R.string.work_routines_advanced_show)
                        },
                        style = TownTheme.typography.rowTitle,
                        color = colors.ink,
                    )
                    TownIcon(
                        resId = if (showAdvanced) R.drawable.ic_town_chevron_up else R.drawable.ic_town_chevron_down,
                        contentDescription = null,
                        size = 18.dp,
                        tint = colors.inkMuted,
                    )
                }

                if (showAdvanced) {
                    val isEventListener = draft.kind == RoutineCadenceKind.EVENT_LISTENER
                    if (!isEventListener) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
                                    TownFilterChip(
                                        label = tz,
                                        selected = draft.timezone == tz,
                                        onClick = { draft = draft.copy(timezone = tz) },
                                    )
                                }
                            }
                        }
                    }

                    if (availableAgents.isNotEmpty() || draft.mentionActorId.isNotBlank()) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                text = stringResource(R.string.work_routines_mention_label),
                                style = TownTheme.typography.eyebrow,
                                color = colors.inkMuted,
                            )
                            Row(
                                modifier = Modifier.horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                TownFilterChip(
                                    label = stringResource(R.string.work_routines_mention_none),
                                    selected = draft.mentionActorId.isBlank(),
                                    onClick = {
                                        localError = null
                                        draft = draft.copy(mentionActorId = "")
                                    },
                                )
                                availableAgents.forEach { agent ->
                                    TownFilterChip(
                                        label = agent.displayName,
                                        selected = draft.mentionActorId == agent.id,
                                        onClick = {
                                            localError = null
                                            draft = draft.copy(mentionActorId = agent.id)
                                        },
                                    )
                                }
                            }
                        }
                    }

                    TownTextField(
                        value = draft.modelOverride,
                        onValueChange = {
                            localError = null
                            draft = draft.copy(modelOverride = it)
                        },
                        label = stringResource(R.string.work_routines_model_label),
                        placeholder = stringResource(R.string.work_routines_model_placeholder),
                        enabled = !saving,
                    )

                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = stringResource(R.string.work_routines_reasoning_label),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(0.dp),
                        ) {
                            TownFilterChip(
                                label = stringResource(R.string.work_routines_reasoning_default),
                                selected = draft.reasoningEffortOverride.isBlank(),
                                onClick = {
                                    localError = null
                                    draft = draft.copy(reasoningEffortOverride = "")
                                },
                            )
                            RoutineReasoningEffort.entries.forEach { effort ->
                                TownFilterChip(
                                    label = reasoningEffortLabel(effort),
                                    selected = draft.reasoningEffortOverride.equals(effort.apiValue, ignoreCase = true),
                                    onClick = {
                                        localError = null
                                        draft = draft.copy(reasoningEffortOverride = effort.apiValue)
                                    },
                                )
                            }
                        }
                    }

                    if (!isEventListener) {
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            TownTextField(
                                value = draft.missedRunGraceMinutesText,
                                onValueChange = {
                                    localError = null
                                    draft = draft.copy(missedRunGraceMinutesText = it.filter(Char::isDigit))
                                },
                                label = stringResource(R.string.work_routines_grace_label),
                                placeholder = stringResource(R.string.work_routines_grace_placeholder),
                                enabled = !saving,
                            )
                            Row(
                                modifier = Modifier.horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                listOf(15, 60, 1440).forEach { mins ->
                                    TownFilterChip(
                                        label = stringResource(R.string.work_routines_interval_minutes_chip, mins),
                                        selected = draft.missedRunGraceMinutesText == mins.toString(),
                                        onClick = {
                                            localError = null
                                            draft = draft.copy(missedRunGraceMinutesText = mins.toString())
                                        },
                                    )
                                }
                            }
                        }

                        TownTextField(
                            value = draft.precheckCommand,
                            onValueChange = {
                                localError = null
                                draft = draft.copy(precheckCommand = it)
                            },
                            label = stringResource(R.string.work_routines_precheck_label),
                            placeholder = stringResource(R.string.work_routines_precheck_placeholder),
                            enabled = !saving && !draft.isReadOnly && !draft.precheckCommandRedactedLocked,
                        )
                    }

                    val orchestrationLocked = draft.hasPreservedUnknownOrchestration
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = stringResource(R.string.work_routines_runs_in_label),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(0.dp),
                        ) {
                            draft.preservedUnknownRunsInMode?.let { unknownMode ->
                                TownFilterChip(
                                    label = unknownMode,
                                    selected = true,
                                    enabled = false,
                                    onClick = {},
                                )
                            }
                            RoutineRunsInMode.entries.forEach { mode ->
                                TownFilterChip(
                                    label = runsInModeLabel(mode),
                                    selected = draft.preservedUnknownRunsInMode == null && draft.runsInMode == mode,
                                    enabled = !orchestrationLocked,
                                    onClick = {
                                        if (!orchestrationLocked) {
                                            localError = null
                                            draft = draft.withRunsInMode(mode)
                                        }
                                    },
                                )
                            }
                        }
                    }

                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = stringResource(R.string.work_routines_results_to_label),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(0.dp),
                        ) {
                            draft.preservedUnknownResultsToMode?.let { unknownMode ->
                                TownFilterChip(
                                    label = unknownMode,
                                    selected = true,
                                    enabled = false,
                                    onClick = {},
                                )
                            }
                            RoutineResultsToMode.entries.forEach { mode ->
                                val allowed = !orchestrationLocked && draft.isResultsToAllowed(mode) && (!fromChat || !mode.isExternal)
                                TownFilterChip(
                                    label = resultsToModeLabel(mode),
                                    selected = draft.preservedUnknownResultsToMode == null && draft.resultsToMode == mode,
                                    enabled = allowed,
                                    onClick = {
                                        if (allowed) {
                                            localError = null
                                            draft = draft.copy(
                                                resultsToMode = mode,
                                                resultsToTarget = if (mode.isExternal) draft.resultsToTarget else "",
                                            )
                                        }
                                    },
                                )
                            }
                        }
                        if (!orchestrationLocked && draft.resultsToMode.isExternal) {
                            RoutineExternalDeliveryTargetSection(
                                mode = draft.resultsToMode,
                                target = draft.resultsToTarget,
                                enabled = !saving,
                                onTargetChange = { nextTarget ->
                                    localError = null
                                    draft = draft.copy(resultsToTarget = nextTarget)
                                },
                            )
                        }
                        if (orchestrationLocked) {
                            val preservedSummary = listOfNotNull(
                                draft.preservedUnknownRunsInMode,
                                draft.preservedUnknownResultsToMode,
                            ).joinToString(" / ")
                            Text(
                                text = stringResource(
                                    R.string.work_routines_orchestration_preserved_hint,
                                    preservedSummary,
                                ),
                                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                            )
                        } else if (draft.runsInMode == RoutineRunsInMode.NEW_THREAD) {
                            Text(
                                text = stringResource(R.string.work_routines_new_thread_hint),
                                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                            )
                        }
                    }

                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        TownTextField(
                            value = draft.workItemId,
                            onValueChange = {
                                localError = null
                                draft = draft.copy(workItemId = it)
                            },
                            label = stringResource(R.string.work_routines_work_item_label),
                            placeholder = stringResource(R.string.work_routines_work_item_placeholder),
                            enabled = !saving,
                        )
                        if (availableWorkItems.isNotEmpty()) {
                            Row(
                                modifier = Modifier.horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                TownFilterChip(
                                    label = stringResource(R.string.work_routines_mention_none),
                                    selected = draft.workItemId.isBlank(),
                                    onClick = {
                                        localError = null
                                        draft = draft.copy(workItemId = "")
                                    },
                                )
                                availableWorkItems.forEach { wi ->
                                    val chipLabel = if (wi.number > 0) "#${wi.number}" else wi.id
                                    TownFilterChip(
                                        label = chipLabel,
                                        selected = draft.workItemId == wi.id,
                                        onClick = {
                                            localError = null
                                            draft = draft.copy(workItemId = wi.id)
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.height(4.dp))
            TownPrimaryButton(
                label = if (saving) {
                    stringResource(R.string.work_saving)
                } else if (fromChat) {
                    stringResource(R.string.graphite_routine_review)
                } else {
                    stringResource(R.string.work_routines_save_btn)
                },
                enabled = !saving && !draft.isReadOnly,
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

            if (draft.isEditing && onRequestDelete != null && !draft.isQuotaReset && draft.kind !is RoutineCadenceKind.APP_LISTENER) {
                TownDestructiveButton(
                    label = stringResource(R.string.work_routines_delete_confirm),
                    leadingIconRes = R.drawable.ic_town_trash,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = onRequestDelete,
                )
            }
        }
    }
}

@Composable
internal fun RoutineTimePickerRow(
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
internal fun RoutineStepperBox(
    label: String,
    display: String,
    enabled: Boolean,
    onDecrement: () -> Unit,
    onIncrement: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(10.dp)
    val decA11y = stringResource(R.string.work_routines_decrement_a11y, label)
    val incA11y = stringResource(R.string.work_routines_increment_a11y, label)
    Row(
        modifier = modifier
            .clip(shape)
            .background(colors.muted)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(horizontal = 2.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Box(
            modifier = Modifier
                .size(TownTheme.spacing.touchTarget)
                .clip(RoundedCornerShape(8.dp))
                .semantics { contentDescription = decA11y }
                .clickable(enabled = enabled, role = Role.Button, onClick = onDecrement),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                modifier = Modifier
                    .size(32.dp)
                    .clip(RoundedCornerShape(7.dp))
                    .background(colors.surface),
                contentAlignment = Alignment.Center,
            ) {
                Text(text = "-", style = TownTheme.typography.rowTitle, color = colors.ink)
            }
        }
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                text = display,
                style = TownTheme.typography.rowTitle.tabular(),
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
                .size(TownTheme.spacing.touchTarget)
                .clip(RoundedCornerShape(8.dp))
                .semantics { contentDescription = incA11y }
                .clickable(enabled = enabled, role = Role.Button, onClick = onIncrement),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                modifier = Modifier
                    .size(32.dp)
                    .clip(RoundedCornerShape(7.dp))
                    .background(colors.surface),
                contentAlignment = Alignment.Center,
            ) {
                Text(text = "+", style = TownTheme.typography.rowTitle, color = colors.ink)
            }
        }
    }
}

@Composable
private fun reasoningEffortLabel(effort: RoutineReasoningEffort): String = when (effort) {
    RoutineReasoningEffort.LOW -> stringResource(R.string.work_routines_reasoning_low)
    RoutineReasoningEffort.MEDIUM -> stringResource(R.string.work_routines_reasoning_medium)
    RoutineReasoningEffort.HIGH -> stringResource(R.string.work_routines_reasoning_high)
    RoutineReasoningEffort.XHIGH -> stringResource(R.string.work_routines_reasoning_xhigh)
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

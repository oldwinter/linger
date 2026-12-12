package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.PocketDisplaySaveStatus
import dev.oldwinter.lingerx.core.PocketSaveStatus
import dev.oldwinter.lingerx.core.StructuredPocketNoteDto
import dev.oldwinter.lingerx.core.WorkController
import dev.oldwinter.lingerx.core.WorkPocketLogic
import dev.oldwinter.lingerx.core.WorkUiState
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.TownVerticalHairline
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
internal fun WorkPocketSegment(
    ui: WorkUiState,
    controller: WorkController,
    onOpenRoom: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    var quickLine by rememberSaveable { mutableStateOf("") }
    var expandedDate by rememberSaveable { mutableStateOf("") }
    var showServerPreview by rememberSaveable { mutableStateOf(false) }
    var conflictConfirmKind by remember { mutableStateOf<String?>(null) } // "reload" | "overwrite"
    var deleteDateTarget by remember { mutableStateOf<String?>(null) }

    val pastNotes = remember(ui.pocketNotes, ui.pocketToday) {
        WorkPocketLogic.pastNotes(ui.pocketNotes, ui.pocketToday)
    }

    val appliedToast = stringResource(R.string.work_pocket_toast_structured)
    val sentAnotherMeToast = stringResource(R.string.work_pocket_toast_sent_another_me)

    fun submitQuickLine() {
        val clean = quickLine.trim()
        if (clean.isEmpty()) return
        haptics?.confirm()
        controller.quickAddPocketNote(clean)
        quickLine = ""
    }

    val todayEditorContent: @Composable (Modifier) -> Unit = { paneMod ->
        // Today's editable scratchpad section
        Column(
            modifier = paneMod.padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // Header row: Today's title + proportional tabular date + durability status pills
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = stringResource(R.string.work_pocket_today_title),
                        style = TownTheme.typography.rowTitle,
                        color = colors.ink,
                    )
                    Text(
                        text = ui.pocketToday,
                        style = TownTheme.typography.badge.tabular(),
                        color = colors.inkSubtle,
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (ui.pocketOutboxPending > 0 && ui.pocketSaveStatus != PocketSaveStatus.SAVED_OFFLINE) {
                        TownBadge(
                            label = stringResource(
                                R.string.work_pocket_outbox_pending_badge,
                                ui.pocketOutboxPending,
                            ),
                            dotColor = colors.warn,
                        )
                    }
                    PocketStatusPill(status = ui.pocketDisplaySaveStatus)
                }
            }

            // Conflict / Offline outbox / Error banners
            if (ui.pocketSaveStatus == PocketSaveStatus.CONFLICT) {
                TownNoticeBanner(
                    message = stringResource(R.string.work_pocket_conflict_banner),
                    isError = false,
                    isWarning = true,
                )
                // Collapsible server preview (>= 44dp touch target)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = TownTheme.spacing.touchTarget)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.muted)
                        .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                        .clickable(role = Role.Button) {
                            haptics?.tick()
                            showServerPreview = !showServerPreview
                        }
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = if (showServerPreview) {
                            stringResource(R.string.work_pocket_conflict_preview_hide)
                        } else {
                            stringResource(R.string.work_pocket_conflict_preview_show)
                        },
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                    )
                    TownIcon(
                        resId = if (showServerPreview) {
                            R.drawable.ic_town_chevron_up
                        } else {
                            R.drawable.ic_town_chevron_down
                        },
                        contentDescription = null,
                        size = 15.dp,
                        tint = colors.inkMuted,
                    )
                }
                if (showServerPreview) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.surface)
                            .border(0.75.dp, colors.borderStrong, RoundedCornerShape(10.dp))
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.work_pocket_conflict_server_label),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                        )
                        Text(
                            text = ui.pocketServerText.trim().ifEmpty {
                                stringResource(R.string.work_pocket_conflict_server_empty)
                            },
                            style = TownTheme.typography.body,
                            color = colors.ink,
                        )
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TownSecondaryButton(
                        label = stringResource(R.string.work_pocket_reload_latest),
                        modifier = Modifier.weight(1f),
                        onClick = { conflictConfirmKind = "reload" },
                    )
                    TownDestructiveButton(
                        label = stringResource(R.string.work_pocket_keep_mine),
                        modifier = Modifier.weight(1f),
                        onClick = { conflictConfirmKind = "overwrite" },
                    )
                }
            } else {
                // Show pending outbox sync banner whenever any outbox edits are queued,
                // regardless of today's current save status.
                if (ui.pocketOutboxPending > 0 || ui.pocketSaveStatus == PocketSaveStatus.SAVED_OFFLINE) {
                    TownNoticeBanner(
                        message = stringResource(
                            R.string.work_pocket_offline_banner,
                            ui.pocketOutboxPending.coerceAtLeast(1),
                        ),
                        isError = false,
                        isWarning = true,
                        actionLabel = stringResource(R.string.work_pocket_retry_sync),
                        onAction = { controller.refreshPocketNotes(syncOutbox = true) },
                    )
                }
                if (ui.pocketSaveStatus == PocketSaveStatus.ERROR && !ui.pocketError.isNullOrBlank()) {
                    TownNoticeBanner(
                        message = ui.pocketError,
                        isError = true,
                        actionLabel = stringResource(R.string.work_pocket_retry_sync),
                        onAction = { controller.refreshPocketNotes(syncOutbox = true) },
                    )
                } else if (!ui.pocketError.isNullOrBlank()) {
                    TownNoticeBanner(
                        message = ui.pocketError,
                        isError = true,
                        onDismiss = { controller.clearPocketError() },
                    )
                }
            }

            // Today's multiline editable scratchpad
            TownTextField(
                value = ui.pocketDraft,
                onValueChange = { controller.onPocketDraftChanged(it) },
                placeholder = stringResource(R.string.work_pocket_placeholder),
                singleLine = false,
                maxLines = 12,
                showClearButton = false,
                modifier = Modifier.heightIn(min = 148.dp),
            )

            // Action row: Save now + Structure Note
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.work_pocket_save_now),
                    enabled = ui.pocketSaveStatus != PocketSaveStatus.SAVING,
                    modifier = Modifier.weight(1f),
                    onClick = { controller.savePocketNow() },
                )
                TownSecondaryButton(
                    label = if (ui.pocketStructureBusy) {
                        stringResource(R.string.work_pocket_structuring)
                    } else {
                        stringResource(R.string.work_pocket_structure_btn)
                    },
                    leadingIconRes = R.drawable.ic_town_sparkles,
                    enabled = ui.pocketDraft.isNotBlank() && !ui.pocketStructureBusy,
                    loading = ui.pocketStructureBusy,
                    modifier = Modifier.weight(1f),
                    onClick = { controller.structurePocketDraft() },
                )
            }

            // Send to Another Me CTA
            TownPrimaryButton(
                label = if (ui.pocketSendBusy) {
                    stringResource(R.string.work_pocket_sending)
                } else {
                    stringResource(R.string.work_pocket_send_another_me)
                },
                leadingIconRes = R.drawable.ic_town_send_up,
                enabled = ui.pocketDraft.isNotBlank() && !ui.pocketSendBusy,
                loading = ui.pocketSendBusy,
                modifier = Modifier.fillMaxWidth(),
                onClick = {
                    controller.sendPocketToAnotherMe(
                        sentToast = sentAnotherMeToast,
                        onOpenRoom = onOpenRoom,
                    )
                },
            )
        }
    }

    val pastHistoryContent: @Composable (Modifier) -> Unit = { paneMod ->
        // Past Days History
        Column(
            modifier = paneMod.padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = stringResource(R.string.work_pocket_history_title, pastNotes.size),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )

            if (pastNotes.isEmpty()) {
                Text(
                    text = stringResource(R.string.work_pocket_history_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                pastNotes.forEachIndexed { idx, note ->
                    val expanded = expandedDate == note.date
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.canvas)
                            .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                            .clickable(role = Role.Button) {
                                haptics?.tick()
                                expandedDate = if (expanded) "" else note.date
                            }
                            .padding(start = 12.dp, end = 6.dp, top = 4.dp, bottom = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = note.date,
                                style = TownTheme.typography.badge.tabular().copy(
                                    fontWeight = FontWeight.SemiBold,
                                ),
                                color = colors.ink,
                            )
                            WorkInlineActionText(
                                label = stringResource(R.string.work_delete),
                                color = colors.danger,
                                onClick = { deleteDateTarget = note.date },
                            )
                        }
                        Text(
                            text = note.text.trim(),
                            style = TownTheme.typography.meta,
                            color = colors.inkSecondary,
                            maxLines = if (expanded) Int.MAX_VALUE else 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(end = 6.dp),
                        )
                    }
                    if (idx < pastNotes.lastIndex) {
                        Spacer(Modifier.height(2.dp))
                    }
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .imePadding(),
    ) {
        // Quick-add bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownTextField(
                value = quickLine,
                onValueChange = { quickLine = it },
                placeholder = stringResource(R.string.work_pocket_quick_add_placeholder),
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { submitQuickLine() }),
                modifier = Modifier.weight(1f),
            )
            TownPrimaryButton(
                label = stringResource(R.string.work_pocket_quick_add_btn),
                enabled = quickLine.isNotBlank(),
                onClick = { submitQuickLine() },
            )
        }

        TownHairline(color = colors.borderHairline)

        BoxWithConstraints(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            if (maxWidth >= 620.dp) {
                Row(modifier = Modifier.fillMaxSize()) {
                    todayEditorContent(
                        Modifier
                            .weight(0.54f)
                            .fillMaxHeight()
                            .verticalScroll(rememberScrollState()),
                    )
                    TownVerticalHairline(color = colors.borderHairline)
                    pastHistoryContent(
                        Modifier
                            .weight(0.46f)
                            .fillMaxHeight()
                            .verticalScroll(rememberScrollState()),
                    )
                }
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(rememberScrollState()),
                ) {
                    todayEditorContent(Modifier.fillMaxWidth())
                    TownHairline(color = colors.borderHairline)
                    pastHistoryContent(Modifier.fillMaxWidth())
                }
            }
        }
    }

    // Structure Note Preview Sheet
    ui.pocketStructuredPreview?.let { structured ->
        WorkPocketStructuredPreviewSheet(
            note = structured,
            onDismiss = { controller.dismissStructuredPreview() },
            onApply = { controller.applyStructuredPreview(appliedToast) },
        )
    }

    // Conflict confirmation sheet
    conflictConfirmKind?.let { kind ->
        val isReload = kind == "reload"
        TownConfirmSheet(
            title = if (isReload) {
                stringResource(R.string.work_pocket_confirm_reload_title)
            } else {
                stringResource(R.string.work_pocket_confirm_keep_title)
            },
            body = if (isReload) {
                stringResource(R.string.work_pocket_confirm_reload_body)
            } else {
                stringResource(R.string.work_pocket_confirm_keep_body)
            },
            confirmLabel = if (isReload) {
                stringResource(R.string.work_pocket_reload_latest)
            } else {
                stringResource(R.string.work_pocket_keep_mine)
            },
            cancelLabel = stringResource(R.string.work_cancel),
            destructive = true,
            onDismiss = { conflictConfirmKind = null },
            onConfirm = {
                conflictConfirmKind = null
                showServerPreview = false
                if (isReload) {
                    controller.reloadLatestPocketNote()
                } else {
                    controller.forceOverwritePocketNote()
                }
            },
        )
    }

    // Delete past pocket note confirmation sheet
    deleteDateTarget?.let { dateStr ->
        val deletedToast = stringResource(R.string.work_pocket_toast_deleted, dateStr)
        TownConfirmSheet(
            title = stringResource(R.string.work_pocket_delete_title),
            body = stringResource(R.string.work_pocket_delete_body, dateStr),
            confirmLabel = stringResource(R.string.work_pocket_delete_confirm),
            cancelLabel = stringResource(R.string.work_cancel),
            destructive = true,
            onDismiss = { deleteDateTarget = null },
            onConfirm = {
                deleteDateTarget = null
                controller.deletePocketNote(dateStr, deletedToast)
            },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun WorkPocketStructuredPreviewSheet(
    note: StructuredPocketNoteDto,
    onDismiss: () -> Unit,
    onApply: () -> Unit,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.work_pocket_structure_sheet_title),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f, fill = false)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                TownBadge(
                    label = stringResource(R.string.work_pocket_structure_badge),
                    dotColor = colors.infoDot,
                )
                if (note.removedFillers > 0) {
                    TownBadge(
                        label = stringResource(R.string.work_pocket_structure_fillers, note.removedFillers),
                        dotColor = colors.successDot,
                    )
                }
            }

            if (note.title.isNotBlank()) {
                Text(
                    text = note.title,
                    style = TownTheme.typography.subScreenTitle,
                    color = colors.ink,
                )
            }

            if (note.cleanedText.isNotBlank()) {
                Text(
                    text = note.cleanedText,
                    style = TownTheme.typography.body,
                    color = colors.inkSecondary,
                )
            }

            if (note.todos.isNotEmpty()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.canvas)
                        .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = stringResource(R.string.work_pocket_structure_todos_label, note.todos.size),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    note.todos.forEach { todo ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .padding(top = 2.dp)
                                    .size(14.dp)
                                    .clip(RoundedCornerShape(4.dp))
                                    .border(1.2.dp, colors.inkSubtle, RoundedCornerShape(4.dp)),
                            )
                            Text(
                                text = todo,
                                style = TownTheme.typography.meta,
                                color = colors.ink,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }
            }

            if (note.tags.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.work_pocket_structure_tags_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        note.tags.forEach { tg ->
                            TownBadge(label = "#${tg.trimStart('#')}")
                        }
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.work_dismiss),
                    modifier = Modifier.weight(1f),
                    onClick = onDismiss,
                )
                TownPrimaryButton(
                    label = stringResource(R.string.work_pocket_structure_apply),
                    leadingIconRes = R.drawable.ic_town_check,
                    modifier = Modifier.weight(1f),
                    onClick = onApply,
                )
            }
        }
    }
}

@Composable
private fun PocketStatusPill(status: PocketDisplaySaveStatus) {
    val colors = TownTheme.colors
    val label = when (status) {
        PocketDisplaySaveStatus.SAVED -> stringResource(R.string.work_pocket_status_saved)
        PocketDisplaySaveStatus.DIRTY -> stringResource(R.string.work_pocket_status_unsaved)
        PocketDisplaySaveStatus.SAVING -> stringResource(R.string.work_pocket_status_saving)
        PocketDisplaySaveStatus.SAVED_OFFLINE -> stringResource(R.string.work_pocket_status_offline)
        PocketDisplaySaveStatus.CONFLICT -> stringResource(R.string.work_pocket_status_conflict)
        PocketDisplaySaveStatus.ERROR -> stringResource(R.string.work_pocket_status_error)
    }
    val dot: Color = when (status) {
        PocketDisplaySaveStatus.SAVED -> colors.successDot
        PocketDisplaySaveStatus.DIRTY -> colors.inkSubtle
        PocketDisplaySaveStatus.SAVING -> colors.infoDot
        PocketDisplaySaveStatus.SAVED_OFFLINE -> colors.warn
        PocketDisplaySaveStatus.CONFLICT -> colors.warn
        PocketDisplaySaveStatus.ERROR -> colors.dangerDot
    }
    TownBadge(label = label, dotColor = dot)
}

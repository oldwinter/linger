package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.HelperArchiveImpactDto
import dev.oldwinter.lingerx.core.HelperCollaborationRoomDto
import dev.oldwinter.lingerx.core.HelperCompletionPreviewDto
import dev.oldwinter.lingerx.core.HelperDto
import dev.oldwinter.lingerx.core.HelperKind
import dev.oldwinter.lingerx.core.HelperRecommendationDto
import dev.oldwinter.lingerx.core.HelpersOrganizer
import dev.oldwinter.lingerx.core.completionBlockedReasonRes
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSolidDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import java.util.UUID

@Composable
internal fun helperKindLabel(kind: HelperKind): String = when (kind) {
    HelperKind.GOAL -> stringResource(R.string.helpers_kind_goal)
    HelperKind.ONGOING -> stringResource(R.string.helpers_kind_ongoing)
    HelperKind.REFERENCE -> stringResource(R.string.helpers_kind_reference)
}

@Composable
internal fun helperKindHint(kind: HelperKind): String = when (kind) {
    HelperKind.GOAL -> stringResource(R.string.helpers_kind_goal_hint)
    HelperKind.ONGOING -> stringResource(R.string.helpers_kind_ongoing_hint)
    HelperKind.REFERENCE -> stringResource(R.string.helpers_kind_reference_hint)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HelperEditorSheet(
    editingHelper: HelperDto?,
    recommendation: HelperRecommendationDto?,
    busy: Boolean,
    errorMessage: String? = null,
    onRecommend: (input: String, kindOverride: HelperKind?) -> Unit,
    onReuseExisting: (helperId: String) -> Unit,
    onCreate: (
        name: String,
        kind: HelperKind,
        description: String,
        initialGoal: String,
        followUp: String,
        rule: String,
        sourceNoteContent: String,
        idempotencyKey: String,
    ) -> Unit,
    onUpdate: (
        helperId: String,
        name: String?,
        description: String?,
        rule: String?,
        kind: HelperKind?,
        confirmKindChange: Boolean,
    ) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val isEdit = editingHelper != null
    var oneSentence by remember(editingHelper?.id) { mutableStateOf("") }
    var name by remember(editingHelper?.id) { mutableStateOf(editingHelper?.name.orEmpty()) }
    var nameTouched by remember(editingHelper?.id) { mutableStateOf(isEdit) }
    var selectedKind by remember(editingHelper?.id) { mutableStateOf(editingHelper?.parsedKind ?: HelperKind.GOAL) }
    var manualKindChosen by remember(editingHelper?.id) { mutableStateOf(isEdit) }
    var description by remember(editingHelper?.id) { mutableStateOf(editingHelper?.description.orEmpty()) }
    var rule by remember(editingHelper?.id) { mutableStateOf(editingHelper?.rule.orEmpty()) }
    var followUp by remember(editingHelper?.id) { mutableStateOf("") }
    var confirmPauseReminders by remember(editingHelper?.id) { mutableStateOf(false) }
    val createAttemptKey = remember(editingHelper?.id, name, selectedKind, oneSentence, followUp) {
        "mob_hlp_${UUID.randomUUID().toString().replace("-", "").take(16)}"
    }

    LaunchedEffect(oneSentence, manualKindChosen, selectedKind) {
        if (!isEdit && oneSentence.trim().length >= 2) {
            onRecommend(oneSentence, if (manualKindChosen) selectedKind else null)
        }
    }

    LaunchedEffect(recommendation) {
        if (!isEdit && recommendation != null) {
            if (!manualKindChosen) {
                selectedKind = recommendation.parsedKind
            }
            if (!nameTouched && recommendation.suggestedName.isNotBlank()) {
                name = recommendation.suggestedName
            }
        }
    }

    val needsReminderPauseConfirm = isEdit &&
        editingHelper.parsedKind == HelperKind.ONGOING &&
        selectedKind != HelperKind.ONGOING &&
        editingHelper.activeReminderCount > 0

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(if (isEdit) R.string.helpers_editor_edit_title else R.string.helpers_editor_new_title),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (!errorMessage.isNullOrBlank()) {
                TownNoticeBanner(
                    message = errorMessage,
                    isError = true,
                    isWarning = false,
                )
            }
            if (!isEdit) {
                TownTextField(
                    value = oneSentence,
                    onValueChange = {
                        oneSentence = it
                        if (description.isBlank() || description == oneSentence.dropLast(1)) {
                            description = it
                        }
                    },
                    label = stringResource(R.string.helpers_editor_one_sentence_label),
                    placeholder = stringResource(R.string.helpers_editor_one_sentence_placeholder),
                    singleLine = false,
                    maxLines = 3,
                )

                val match = recommendation?.match
                if (match != null && match.helperId.isNotBlank()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(colors.muted)
                            .border(0.75.dp, colors.borderStrong, TownTheme.shapes.card)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.helpers_match_banner_title, match.name),
                            style = TownTheme.typography.cardTitle,
                            color = colors.ink,
                        )
                        Text(
                            text = stringResource(R.string.helpers_match_banner_body),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                        )
                        TownSecondaryButton(
                            label = stringResource(R.string.helpers_match_reuse_action, match.name),
                            onClick = { onReuseExisting(match.helperId) },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }

            // Purpose selector (always adjustable)
            Text(
                text = stringResource(R.string.helpers_editor_kind_label),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                HelperKind.entries.forEach { kind ->
                    val selected = selectedKind == kind
                    val isRecommended = !isEdit && recommendation?.parsedKind == kind && oneSentence.isNotBlank()
                    val shape = TownTheme.shapes.card
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 52.dp)
                            .clip(shape)
                            .background(if (selected) colors.selectedRow else colors.surface)
                            .border(
                                width = if (selected) 1.25.dp else 0.75.dp,
                                color = if (selected) colors.ink else colors.borderHairline,
                                shape = shape,
                            )
                            .clickable(role = Role.RadioButton) {
                                selectedKind = kind
                                manualKindChosen = true
                                confirmPauseReminders = false
                            }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(18.dp)
                                .clip(CircleShape)
                                .border(
                                    width = if (selected) 5.dp else 1.5.dp,
                                    color = if (selected) colors.ink else colors.borderStrong,
                                    shape = CircleShape,
                                ),
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = helperKindLabel(kind),
                                    style = TownTheme.typography.rowTitle,
                                    color = colors.ink,
                                )
                                if (isRecommended) {
                                    TownBadge(
                                        label = stringResource(R.string.helpers_editor_recommended_badge),
                                        dotColor = colors.ok,
                                    )
                                }
                            }
                            Text(
                                text = helperKindHint(kind),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                    }
                }
            }

            if (needsReminderPauseConfirm) {
                TownNoticeBanner(
                    message = stringResource(
                        R.string.helpers_editor_kind_change_warning,
                        editingHelper.activeReminderCount,
                    ),
                    isError = false,
                    isWarning = true,
                )
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { confirmPauseReminders = !confirmPauseReminders },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(
                        checked = confirmPauseReminders,
                        onCheckedChange = { confirmPauseReminders = it },
                        colors = CheckboxDefaults.colors(checkedColor = colors.ink, checkmarkColor = colors.onPrimary),
                    )
                    Text(
                        text = stringResource(R.string.helpers_editor_kind_change_confirm),
                        style = TownTheme.typography.body,
                        color = colors.ink,
                    )
                }
            }

            TownTextField(
                value = name,
                onValueChange = {
                    name = it
                    nameTouched = true
                },
                label = stringResource(R.string.helpers_editor_name_label),
                placeholder = stringResource(R.string.helpers_editor_name_placeholder),
            )

            // Single dynamic relevant follow-up question on creation
            if (!isEdit) {
                val (followLabel, followPlaceholder) = when (selectedKind) {
                    HelperKind.GOAL -> R.string.helpers_followup_goal to R.string.helpers_followup_goal_placeholder
                    HelperKind.ONGOING -> R.string.helpers_followup_ongoing to R.string.helpers_followup_ongoing_placeholder
                    HelperKind.REFERENCE -> R.string.helpers_followup_reference to R.string.helpers_followup_reference_placeholder
                }
                TownTextField(
                    value = followUp,
                    onValueChange = { followUp = it },
                    label = stringResource(followLabel),
                    placeholder = stringResource(followPlaceholder),
                    singleLine = false,
                    maxLines = 3,
                )
            } else {
                TownTextField(
                    value = description,
                    onValueChange = { description = it },
                    label = stringResource(R.string.helpers_editor_description_label),
                    placeholder = stringResource(R.string.helpers_editor_description_placeholder),
                    singleLine = false,
                    maxLines = 3,
                )
                TownTextField(
                    value = rule,
                    onValueChange = { rule = it },
                    label = stringResource(R.string.helpers_editor_rule_label),
                    placeholder = stringResource(R.string.helpers_editor_rule_placeholder),
                    singleLine = false,
                    maxLines = 3,
                )
            }

            Spacer(Modifier.height(4.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                val canSubmit = name.isNotBlank() && (!needsReminderPauseConfirm || confirmPauseReminders)
                TownPrimaryButton(
                    label = stringResource(if (isEdit) R.string.helpers_editor_save else R.string.helpers_editor_create),
                    enabled = canSubmit && !busy,
                    loading = busy,
                    onClick = {
                        if (isEdit) {
                            val patch = HelpersOrganizer.buildHelperUpdatePatch(
                                editing = editingHelper,
                                name = name,
                                description = description,
                                rule = rule,
                                kind = selectedKind,
                            )
                            if (patch.isEmpty) {
                                onDismiss()
                            } else {
                                onUpdate(editingHelper.id, patch.name, patch.description, patch.rule, patch.kind, confirmPauseReminders)
                            }
                        } else {
                            val descVal = oneSentence.ifBlank { description }.trim()
                            val goalVal = if (selectedKind == HelperKind.GOAL) descVal.ifBlank { name } else ""
                            val ruleVal = if (selectedKind == HelperKind.ONGOING) followUp else rule
                            val sourceVal = if (selectedKind == HelperKind.REFERENCE) followUp else ""
                            onCreate(name, selectedKind, descVal, goalVal, followUp, ruleVal, sourceVal, createAttemptKey)
                        }
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CompleteGoalSheet(
    helper: HelperDto,
    preview: HelperCompletionPreviewDto,
    busy: Boolean,
    hostName: String = "",
    errorMessage: String? = null,
    onRefreshPreview: () -> Unit = {},
    onOpenTargetDetail: (String) -> Unit = {},
    onConfirm: (summary: String, targetHelperId: String?, selectedItemIds: List<String>, idempotencyKey: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    var summary by remember(preview.goalId) { mutableStateOf("") }
    // Strict opt-in invariants: every candidate starts UNCHECKED and NO recipient is pre-selected.
    var selectedIds by remember(preview.goalId, preview.previewToken) { mutableStateOf<Set<String>>(emptySet()) }
    var targetHelperId by remember(preview.goalId) { mutableStateOf<String?>(null) }
    var targetUnavailable by remember(preview.goalId) { mutableStateOf(false) }
    val permittedTargets = remember(preview.targets) { preview.targets.filter { it.permitted } }
    val activeTarget = HelpersOrganizer.resolveSelectedHandoffTarget(targetHelperId, permittedTargets)

    // Never silently switch recipients if the previously selected helper became unavailable.
    LaunchedEffect(preview.previewToken, permittedTargets) {
        if (targetHelperId != null && activeTarget == null) {
            targetHelperId = null
            targetUnavailable = true
        }
    }

    // Stable attempt key across retries of the exact same selection/target so retrying a
    // partial handoff failure never duplicates goal completion or handoff entries.
    val attemptKey = remember(preview.goalId, preview.previewToken, targetHelperId, selectedIds) {
        "mob_done_${UUID.randomUUID().toString().replace("-", "").take(16)}"
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.helpers_complete_title),
        subtitle = preview.goalTitle,
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (!errorMessage.isNullOrBlank()) {
                TownNoticeBanner(
                    message = errorMessage,
                    isError = true,
                    actionLabel = stringResource(R.string.helpers_complete_refresh_preview),
                    onAction = onRefreshPreview,
                )
            }
            if (!preview.canComplete) {
                TownNoticeBanner(
                    message = stringResource(completionBlockedReasonRes(preview.blockedReason)),
                    isError = false,
                    isWarning = true,
                    actionLabel = stringResource(R.string.helpers_complete_refresh_preview),
                    onAction = onRefreshPreview,
                )
            }
            TownNoticeBanner(
                message = stringResource(R.string.helpers_complete_stays_active, helper.name),
                isError = false,
                isWarning = false,
            )

            TownTextField(
                value = summary,
                onValueChange = { summary = it },
                label = stringResource(R.string.helpers_complete_summary_label),
                placeholder = stringResource(R.string.helpers_complete_summary_placeholder),
                singleLine = false,
                maxLines = 3,
            )

            if (preview.items.isNotEmpty()) {
                TownHairline()
                Text(
                    text = stringResource(R.string.helpers_complete_handoff_heading),
                    style = TownTheme.typography.cardTitle,
                    color = colors.ink,
                )
                Text(
                    text = stringResource(R.string.helpers_complete_handoff_hint),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )

                preview.items.forEach { item ->
                    val checked = selectedIds.contains(item.id)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(if (checked) colors.selectedRow else colors.muted)
                            .clickable {
                                selectedIds = if (checked) selectedIds - item.id else selectedIds + item.id
                            }
                            .padding(horizontal = 8.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Checkbox(
                            checked = checked,
                            onCheckedChange = { on ->
                                selectedIds = if (on) selectedIds + item.id else selectedIds - item.id
                            },
                            colors = CheckboxDefaults.colors(checkedColor = colors.ink, checkmarkColor = colors.onPrimary),
                        )
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(top = 6.dp, end = 6.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = item.title,
                                style = TownTheme.typography.rowTitle,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = item.detail,
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }

                if (selectedIds.isNotEmpty()) {
                    Text(
                        text = stringResource(R.string.helpers_complete_target_label),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    if (targetUnavailable) {
                        TownNoticeBanner(
                            message = stringResource(R.string.helpers_complete_target_unavailable),
                            isError = false,
                            isWarning = true,
                        )
                    }
                    if (permittedTargets.isEmpty()) {
                        Text(
                            text = stringResource(R.string.helpers_complete_no_targets),
                            style = TownTheme.typography.meta,
                            color = colors.inkSubtle,
                        )
                    } else {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            permittedTargets.forEach { target ->
                                val isSel = activeTarget?.helperId == target.helperId
                                val hasDupName = HelpersOrganizer.hasDuplicateTargetName(target, permittedTargets)
                                val targetSubtitle = HelpersOrganizer.handoffTargetSubtitle(target, permittedTargets, hostName)
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .heightIn(min = 48.dp)
                                        .clip(TownTheme.shapes.control)
                                        .background(if (isSel) colors.selectedRow else colors.surface)
                                        .border(
                                            width = if (isSel) 1.25.dp else 0.75.dp,
                                            color = if (isSel) colors.ink else colors.borderHairline,
                                            shape = TownTheme.shapes.control,
                                        )
                                        .clickable(role = Role.RadioButton) {
                                            targetHelperId = target.helperId
                                            targetUnavailable = false
                                        }
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(16.dp)
                                            .clip(CircleShape)
                                            .border(
                                                width = if (isSel) 5.dp else 1.5.dp,
                                                color = if (isSel) colors.ink else colors.borderStrong,
                                                shape = CircleShape,
                                            ),
                                    )
                                    Column(
                                        modifier = Modifier.weight(1f),
                                        verticalArrangement = Arrangement.spacedBy(2.dp),
                                    ) {
                                        Text(
                                            text = target.name,
                                            style = TownTheme.typography.rowTitle,
                                            color = colors.ink,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        if (targetSubtitle.isNotBlank()) {
                                            Text(
                                                text = targetSubtitle,
                                                style = TownTheme.typography.meta,
                                                color = colors.inkMuted,
                                                maxLines = if (hasDupName) 3 else 2,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                    }
                                    if (hasDupName) {
                                        Text(
                                            text = stringResource(R.string.helpers_complete_inspect_target),
                                            style = TownTheme.typography.badge,
                                            color = colors.ink,
                                            modifier = Modifier
                                                .clip(TownTheme.shapes.badge)
                                                .background(colors.muted)
                                                .clickable(role = Role.Button) { onOpenTargetDetail(target.helperId) }
                                                .padding(horizontal = 8.dp, vertical = 6.dp),
                                        )
                                    }
                                    TownBadge(label = helperKindLabel(HelperKind.fromWire(target.kind)))
                                }
                            }
                        }
                    }
                }
            }

            val targetAmbiguous = activeTarget != null &&
                HelpersOrganizer.isTargetIndistinguishableDuplicate(activeTarget, permittedTargets, hostName)
            val canSubmit = HelpersOrganizer.canSubmitGoalCompletion(preview, selectedIds, targetHelperId, hostName)
            val confirmDetail = activeTarget?.let {
                HelpersOrganizer.handoffConfirmDetail(it, permittedTargets, hostName)
            }.orEmpty()
            if (selectedIds.isNotEmpty()) {
                TownNoticeBanner(
                    message = when {
                        activeTarget == null -> stringResource(R.string.helpers_complete_pick_target_prompt, selectedIds.size)
                        targetAmbiguous -> stringResource(R.string.helpers_complete_duplicate_ambiguous_warning)
                        confirmDetail.isNotBlank() -> stringResource(
                            R.string.helpers_complete_confirm_summary_with_detail,
                            selectedIds.size,
                            activeTarget.name,
                            confirmDetail,
                        )
                        else -> stringResource(R.string.helpers_complete_confirm_summary, selectedIds.size, activeTarget.name)
                    },
                    isError = false,
                    isWarning = activeTarget == null || targetAmbiguous,
                    actionLabel = if (targetAmbiguous) stringResource(R.string.helpers_complete_inspect_target) else null,
                    onAction = if (targetAmbiguous) {
                        { onOpenTargetDetail(activeTarget.helperId) }
                    } else {
                        null
                    },
                )
            }
            val confirmLabel = when {
                !preview.canComplete -> stringResource(R.string.helpers_complete_blocked_action)
                selectedIds.isEmpty() -> stringResource(R.string.helpers_complete_confirm)
                activeTarget == null -> stringResource(R.string.helpers_complete_select_target_action)
                targetAmbiguous -> stringResource(R.string.helpers_complete_distinguish_first_action)
                else -> stringResource(R.string.helpers_complete_confirm_short_handoff, selectedIds.size)
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = confirmLabel,
                    enabled = !busy && canSubmit,
                    loading = busy,
                    onClick = {
                        onConfirm(
                            summary,
                            if (selectedIds.isNotEmpty()) activeTarget?.helperId else null,
                            selectedIds.toList(),
                            attemptKey,
                        )
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReminderConfirmSheet(
    helper: HelperDto,
    busy: Boolean,
    onConfirm: (cadenceKind: String, hour: Int, minute: Int, instruction: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    var cadenceKind by remember { mutableStateOf("daily") }
    var hourText by remember { mutableStateOf("9") }
    var minuteText by remember { mutableStateOf("0") }
    var instruction by remember(helper.id) { mutableStateOf(helper.rule.ifBlank { helper.description }) }
    var explicitConfirmed by remember { mutableStateOf(false) }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.helpers_reminder_sheet_title),
        subtitle = helper.name,
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                text = stringResource(R.string.helpers_reminder_sheet_body),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf(
                    "daily" to R.string.helpers_reminder_cadence_daily,
                    "weekly" to R.string.helpers_reminder_cadence_weekly,
                ).forEach { (key, labelRes) ->
                    val active = cadenceKind == key
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 44.dp)
                            .clip(TownTheme.shapes.control)
                            .background(if (active) colors.ink else colors.muted)
                            .clickable(role = Role.RadioButton) { cadenceKind = key }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(labelRes),
                            style = TownTheme.typography.button,
                            color = if (active) colors.onPrimary else colors.ink,
                        )
                    }
                }
            }

            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                TownTextField(
                    value = hourText,
                    onValueChange = { hourText = it.filter(Char::isDigit).take(2) },
                    label = stringResource(R.string.helpers_reminder_hour_label),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    showClearButton = false,
                    modifier = Modifier.weight(1f),
                )
                TownTextField(
                    value = minuteText,
                    onValueChange = { minuteText = it.filter(Char::isDigit).take(2) },
                    label = stringResource(R.string.helpers_reminder_minute_label),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    showClearButton = false,
                    modifier = Modifier.weight(1f),
                )
            }

            TownTextField(
                value = instruction,
                onValueChange = { instruction = it },
                label = stringResource(R.string.helpers_reminder_instruction_label),
                singleLine = false,
                maxLines = 3,
            )

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { explicitConfirmed = !explicitConfirmed },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Checkbox(
                    checked = explicitConfirmed,
                    onCheckedChange = { explicitConfirmed = it },
                    colors = CheckboxDefaults.colors(checkedColor = colors.ink, checkmarkColor = colors.onPrimary),
                )
                Text(
                    text = stringResource(R.string.helpers_reminder_confirm_toggle),
                    style = TownTheme.typography.body,
                    color = colors.ink,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.helpers_reminder_save),
                    enabled = explicitConfirmed && !busy,
                    loading = busy,
                    onClick = {
                        val h = (hourText.toIntOrNull() ?: 9).coerceIn(0, 23)
                        val m = (minuteText.toIntOrNull() ?: 0).coerceIn(0, 59)
                        onConfirm(cadenceKind, h, m, instruction)
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AddGoalSheet(
    busy: Boolean,
    onConfirm: (title: String, doneCriteria: String) -> Unit,
    onDismiss: () -> Unit,
) {
    var title by remember { mutableStateOf("") }
    var doneCriteria by remember { mutableStateOf("") }
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.helpers_add_goal_title),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            TownTextField(
                value = title,
                onValueChange = { title = it },
                label = stringResource(R.string.helpers_add_goal_name_label),
                placeholder = stringResource(R.string.helpers_add_goal_name_placeholder),
            )
            TownTextField(
                value = doneCriteria,
                onValueChange = { doneCriteria = it },
                label = stringResource(R.string.helpers_add_goal_done_label),
                placeholder = stringResource(R.string.helpers_add_goal_done_placeholder),
                singleLine = false,
                maxLines = 3,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.helpers_add_goal_confirm),
                    enabled = title.isNotBlank() && !busy,
                    loading = busy,
                    onClick = { onConfirm(title, doneCriteria) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AddSourceSheet(
    busy: Boolean,
    onConfirm: (title: String, content: String, citation: String) -> Unit,
    onDismiss: () -> Unit,
) {
    var title by remember { mutableStateOf("") }
    var content by remember { mutableStateOf("") }
    var citation by remember { mutableStateOf("") }
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.helpers_add_source_title),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            TownTextField(
                value = title,
                onValueChange = { title = it },
                label = stringResource(R.string.helpers_add_source_name_label),
                placeholder = stringResource(R.string.helpers_add_source_name_placeholder),
            )
            TownTextField(
                value = content,
                onValueChange = { content = it },
                label = stringResource(R.string.helpers_add_source_body_label),
                placeholder = stringResource(R.string.helpers_add_source_body_placeholder),
                singleLine = false,
                maxLines = 5,
            )
            TownTextField(
                value = citation,
                onValueChange = { citation = it },
                label = stringResource(R.string.helpers_add_source_citation_label),
                placeholder = stringResource(R.string.helpers_add_source_citation_placeholder),
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.helpers_add_source_confirm),
                    enabled = content.isNotBlank() && !busy,
                    loading = busy,
                    onClick = { onConfirm(title, content, citation) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ArchiveHelperSheet(
    impact: HelperArchiveImpactDto,
    busy: Boolean,
    onArchive: (disposition: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    var chosenDisposition by remember(impact.helperId) {
        mutableStateOf(
            if (!impact.canArchiveImmediately) "wait" else impact.dispositions.firstOrNull()?.id ?: "archive",
        )
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.helpers_archive_title, impact.helperName),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                text = stringResource(R.string.helpers_archive_impact_readonly),
                style = TownTheme.typography.body,
                color = colors.inkSecondary,
            )

            // Impact summary list
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(TownTheme.shapes.card)
                    .background(colors.muted)
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (impact.incompleteGoalCount > 0) {
                    Text(
                        text = stringResource(R.string.helpers_archive_incomplete_goals, impact.incompleteGoalCount),
                        style = TownTheme.typography.meta,
                        color = colors.ink,
                    )
                }
                if (impact.pendingDecisionCount > 0) {
                    Text(
                        text = stringResource(R.string.helpers_archive_pending_decisions, impact.pendingDecisionCount),
                        style = TownTheme.typography.meta,
                        color = colors.warnText,
                    )
                }
                if (impact.activeReminderCount > 0) {
                    Text(
                        text = stringResource(R.string.helpers_archive_reminders_pause, impact.activeReminderCount),
                        style = TownTheme.typography.meta,
                        color = colors.ink,
                    )
                }
                if (impact.collaborationRoomCount > 0) {
                    Text(
                        text = stringResource(R.string.helpers_archive_shared_rooms, impact.collaborationRoomCount),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                }
            }

            if (impact.runningCount > 0) {
                TownNoticeBanner(
                    message = stringResource(R.string.helpers_archive_running_warning, impact.runningCount),
                    isError = false,
                    isWarning = true,
                )
                listOf(
                    "wait" to R.string.helpers_archive_disposition_wait,
                    "stop_and_archive" to R.string.helpers_archive_disposition_stop,
                ).forEach { (id, labelRes) ->
                    val selected = chosenDisposition == id
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .clip(TownTheme.shapes.control)
                            .background(if (selected) colors.selectedRow else colors.surface)
                            .border(
                                width = if (selected) 1.25.dp else 0.75.dp,
                                color = if (selected) colors.ink else colors.borderHairline,
                                shape = TownTheme.shapes.control,
                            )
                            .clickable(role = Role.RadioButton) { chosenDisposition = id }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(18.dp)
                                .clip(CircleShape)
                                .border(
                                    width = if (selected) 5.dp else 1.5.dp,
                                    color = if (selected) colors.ink else colors.borderStrong,
                                    shape = CircleShape,
                                ),
                        )
                        Text(
                            text = stringResource(labelRes),
                            style = TownTheme.typography.body,
                            color = if (id == "stop_and_archive") colors.danger else colors.ink,
                        )
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                if (chosenDisposition == "stop_and_archive") {
                    TownSolidDestructiveButton(
                        label = stringResource(R.string.helpers_archive_confirm),
                        enabled = !busy,
                        loading = busy,
                        onClick = { onArchive(chosenDisposition) },
                        modifier = Modifier.weight(1f),
                    )
                } else {
                    TownPrimaryButton(
                        label = if (chosenDisposition == "wait") {
                            stringResource(R.string.helpers_archive_keep_active_action)
                        } else {
                            stringResource(R.string.helpers_archive_confirm)
                        },
                        enabled = !busy,
                        loading = busy,
                        onClick = {
                            if (chosenDisposition == "wait") onDismiss() else onArchive(chosenDisposition)
                        },
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RestoreHelperSheet(
    helper: HelperDto,
    busy: Boolean,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.helpers_restore_title, helper.name),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text(
                text = stringResource(R.string.helpers_restore_body),
                style = TownTheme.typography.body,
                color = colors.inkSecondary,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.helpers_restore_confirm),
                    enabled = !busy,
                    loading = busy,
                    onClick = onConfirm,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RemoveFromCollabSheet(
    helper: HelperDto,
    room: HelperCollaborationRoomDto,
    busy: Boolean,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.helpers_remove_collab_title),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Text(
                text = stringResource(R.string.helpers_remove_collab_body, helper.name, room.roomName),
                style = TownTheme.typography.body,
                color = colors.inkSecondary,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownDestructiveButton(
                    label = stringResource(R.string.helpers_remove_collab_confirm),
                    enabled = !busy,
                    loading = busy,
                    onClick = onConfirm,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DeleteHelperSheet(
    helper: HelperDto,
    busy: Boolean,
    onConfirm: (confirmName: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    var typedName by remember(helper.id) { mutableStateOf("") }
    val matches = typedName.trim().equals(helper.name.trim(), ignoreCase = true)

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.helpers_delete_title, helper.name),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (helper.runningCount > 0) {
                TownNoticeBanner(
                    message = stringResource(R.string.helpers_delete_running_blocked),
                    isError = true,
                )
            }
            Text(
                text = stringResource(R.string.helpers_delete_body),
                style = TownTheme.typography.body,
                color = colors.inkSecondary,
            )
            TownTextField(
                value = typedName,
                onValueChange = { typedName = it },
                placeholder = stringResource(R.string.helpers_delete_confirm_placeholder, helper.name),
                enabled = helper.runningCount == 0 && !busy,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownSolidDestructiveButton(
                    label = stringResource(R.string.helpers_delete_confirm),
                    enabled = matches && helper.runningCount == 0 && !busy,
                    loading = busy,
                    onClick = { onConfirm(typedName) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ReuseLessonsSheet(
    sourceHelper: HelperDto,
    busy: Boolean,
    onCreateFromLessons: (newGoalName: String, confirmedLessons: List<String>) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val candidateLessons = remember(sourceHelper.id, sourceHelper.confirmedLessons, sourceHelper.goals, sourceHelper.sources) {
        buildList {
            addAll(sourceHelper.confirmedLessons)
            sourceHelper.goals.forEach { g ->
                addAll(g.lessons)
                addAll(g.resultItems)
            }
            sourceHelper.sources.forEach { src ->
                if (src.content.isNotBlank()) add("${src.title}: ${src.content.take(180)}")
            }
        }.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
    }
    var selectedLessons by remember(sourceHelper.id) { mutableStateOf<Set<String>>(emptySet()) }
    var customLesson by remember(sourceHelper.id) { mutableStateOf("") }
    var newGoalName by remember(sourceHelper.id) { mutableStateOf("") }

    val confirmedLessons = remember(selectedLessons, customLesson) {
        buildList {
            addAll(selectedLessons)
            if (customLesson.isNotBlank()) add(customLesson.trim())
        }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.helpers_reuse_title),
        subtitle = sourceHelper.name,
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            TownNoticeBanner(
                message = stringResource(R.string.helpers_editor_reuse_privacy_note),
                isError = false,
                isWarning = false,
            )

            TownTextField(
                value = newGoalName,
                onValueChange = { newGoalName = it },
                label = stringResource(R.string.helpers_reuse_new_goal_label),
                placeholder = stringResource(R.string.helpers_reuse_new_goal_placeholder),
            )

            if (candidateLessons.isNotEmpty()) {
                candidateLessons.forEach { lesson ->
                    val checked = selectedLessons.contains(lesson)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(if (checked) colors.selectedRow else colors.muted)
                            .clickable {
                                selectedLessons = if (checked) selectedLessons - lesson else selectedLessons + lesson
                            }
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Checkbox(
                            checked = checked,
                            onCheckedChange = { on ->
                                selectedLessons = if (on) selectedLessons + lesson else selectedLessons - lesson
                            },
                            colors = CheckboxDefaults.colors(checkedColor = colors.ink, checkmarkColor = colors.onPrimary),
                        )
                        Text(
                            text = lesson,
                            style = TownTheme.typography.body,
                            color = colors.ink,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            TownTextField(
                value = customLesson,
                onValueChange = { customLesson = it },
                label = stringResource(R.string.helpers_reuse_custom_label),
                placeholder = stringResource(R.string.helpers_reuse_custom_placeholder),
                singleLine = false,
                maxLines = 3,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.helpers_reuse_confirm),
                    enabled = newGoalName.isNotBlank() && confirmedLessons.isNotEmpty() && !busy,
                    loading = busy,
                    onClick = { onCreateFromLessons(newGoalName, confirmedLessons) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SaveSnippetToHelperSheet(
    snippetText: String,
    activeHelpers: List<HelperDto>,
    busy: Boolean,
    onSaveToExisting: (helperId: String, title: String, content: String) -> Unit,
    onCreateNewFromSnippet: (name: String, kind: HelperKind, content: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    var useExisting by remember(activeHelpers) { mutableStateOf(activeHelpers.isNotEmpty()) }
    var selectedHelperId by remember(activeHelpers) { mutableStateOf(activeHelpers.firstOrNull()?.id.orEmpty()) }
    var noteTitle by remember(snippetText) { mutableStateOf(snippetText.trim().lineSequence().firstOrNull()?.take(48).orEmpty()) }
    var newName by remember(snippetText) { mutableStateOf(snippetText.trim().lineSequence().firstOrNull()?.take(36).orEmpty()) }
    var newKind by remember { mutableStateOf(HelperKind.REFERENCE) }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.helpers_save_snippet_title),
        scrollable = true,
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(TownTheme.shapes.card)
                    .background(colors.muted)
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = stringResource(R.string.helpers_save_snippet_preview_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Text(
                    text = snippetText.trim(),
                    style = TownTheme.typography.body,
                    color = colors.ink,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            if (activeHelpers.isNotEmpty()) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf(
                        true to R.string.helpers_save_snippet_mode_existing,
                        false to R.string.helpers_save_snippet_mode_new,
                    ).forEach { (existingFlag, labelRes) ->
                        val active = useExisting == existingFlag
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 44.dp)
                                .clip(TownTheme.shapes.control)
                                .background(if (active) colors.ink else colors.muted)
                                .clickable(role = Role.RadioButton) { useExisting = existingFlag }
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = stringResource(labelRes),
                                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                                color = if (active) colors.onPrimary else colors.ink,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }

            if (useExisting && activeHelpers.isNotEmpty()) {
                TownTextField(
                    value = noteTitle,
                    onValueChange = { noteTitle = it },
                    label = stringResource(R.string.helpers_add_source_name_label),
                )
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    activeHelpers.forEach { h ->
                        val selected = selectedHelperId == h.id
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .clip(TownTheme.shapes.control)
                                .background(if (selected) colors.selectedRow else colors.surface)
                                .border(
                                    width = if (selected) 1.25.dp else 0.75.dp,
                                    color = if (selected) colors.ink else colors.borderHairline,
                                    shape = TownTheme.shapes.control,
                                )
                                .clickable(role = Role.RadioButton) { selectedHelperId = h.id }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = h.name,
                                style = TownTheme.typography.rowTitle,
                                color = colors.ink,
                                modifier = Modifier.weight(1f),
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            TownBadge(label = helperKindLabel(h.parsedKind))
                        }
                    }
                }
            } else {
                TownTextField(
                    value = newName,
                    onValueChange = { newName = it },
                    label = stringResource(R.string.helpers_editor_name_label),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    HelperKind.entries.forEach { k ->
                        val selected = newKind == k
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .heightIn(min = 40.dp)
                                .clip(TownTheme.shapes.control)
                                .background(if (selected) colors.ink else colors.muted)
                                .clickable(role = Role.RadioButton) { newKind = k }
                                .padding(horizontal = 8.dp, vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = helperKindLabel(k),
                                style = TownTheme.typography.badge,
                                color = if (selected) colors.onPrimary else colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.helpers_editor_cancel),
                    onClick = onDismiss,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                )
                val canSave = if (useExisting && activeHelpers.isNotEmpty()) {
                    selectedHelperId.isNotBlank()
                } else {
                    newName.isNotBlank()
                }
                TownPrimaryButton(
                    label = stringResource(R.string.helpers_save_snippet_confirm),
                    enabled = canSave && !busy,
                    loading = busy,
                    onClick = {
                        if (useExisting && activeHelpers.isNotEmpty()) {
                            onSaveToExisting(selectedHelperId, noteTitle, snippetText)
                        } else {
                            onCreateNewFromSnippet(newName, newKind, snippetText)
                        }
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

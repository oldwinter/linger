package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.HelperCollaborationRoomDto
import dev.oldwinter.lingerx.core.HelperDto
import dev.oldwinter.lingerx.core.HelperGoalDto
import dev.oldwinter.lingerx.core.HelperKind
import dev.oldwinter.lingerx.core.HelperRecoveredDraftDto
import dev.oldwinter.lingerx.core.HelpersController
import dev.oldwinter.lingerx.core.HelpersOrganizer
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Full single-helper workspace supporting multiple parallel goals, pending
 * decisions, opt-in ongoing reminders, reference materials with citations,
 * separated lifecycle actions (complete goal / archive / restore / remove from
 * collaboration / permanent delete / reuse lessons), and offline quarantine
 * draft recovery.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun HelperDetailScreen(
    helperId: String,
    controller: HelpersController,
    onBack: () -> Unit,
    onOpenRoom: (roomId: String, focusMessageId: String?) -> Unit,
    onOpenHelper: (helperId: String) -> Unit,
    onShowToast: (String) -> Unit,
    modifier: Modifier = Modifier,
    hostName: String = "",
    showBackButton: Boolean = true,
) {
    val ui by controller.state.collectAsState()
    val colors = TownTheme.colors
    val adaptive = TownTheme.adaptive
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val copiedToast = stringResource(R.string.helpers_recovered_draft_copied_toast)

    var showActionsMenu by remember { mutableStateOf(false) }
    var showEditSheet by remember { mutableStateOf(false) }
    var showAddGoalSheet by remember { mutableStateOf(false) }
    var showAddSourceSheet by remember { mutableStateOf(false) }
    var showReminderSheet by remember { mutableStateOf(false) }
    var showArchiveSheet by remember { mutableStateOf(false) }
    var showRestoreSheet by remember { mutableStateOf(false) }
    var showDeleteSheet by remember { mutableStateOf(false) }
    var showReuseSheet by remember { mutableStateOf(false) }
    var removeCollabTarget by remember { mutableStateOf<HelperCollaborationRoomDto?>(null) }
    var completingGoal by remember(helperId) { mutableStateOf<HelperGoalDto?>(null) }
    var composerText by remember(helperId) { mutableStateOf("") }

    LaunchedEffect(helperId) {
        controller.clearPreviews()
        controller.loadDetail(helperId, refresh = false)
    }

    val detail = ui.activeDetail?.takeIf { it.helper.id == helperId }
    val helper = detail?.helper ?: ui.scope.helpers.firstOrNull { it.id == helperId }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding(),
    ) {
        // Top Bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = adaptive.pageHorizontalPadding, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (showBackButton) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_back,
                    contentDescription = stringResource(R.string.helpers_back_a11y),
                    onClick = onBack,
                )
            }
            if (helper != null) {
                TownAgentAvatar(
                    resolved = detail?.actorAvatars?.get(helper.agentId) ?: ui.scope.actorAvatars[helper.agentId],
                    fallbackSeed = helper.name.ifBlank { helper.id },
                    contentDescription = helper.name,
                    size = 36.dp,
                    cutoutColor = colors.canvas,
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = helper.name,
                        style = TownTheme.typography.subScreenTitle,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    FlowRow(
                        modifier = Modifier
                            .clip(TownTheme.shapes.badge)
                            .clickable(enabled = !helper.isArchived) { showEditSheet = true },
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        TownBadge(label = helperKindLabel(helper.parsedKind))
                        if (helper.isArchived) {
                            TownBadge(label = stringResource(R.string.helpers_archived_badge))
                        }
                    }
                }
                if (helper.roomId.isNotBlank()) {
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_rooms,
                        contentDescription = stringResource(R.string.helpers_detail_open_chat),
                        onClick = { onOpenRoom(helper.roomId, null) },
                    )
                }
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_more_horiz,
                    contentDescription = stringResource(R.string.helpers_more_actions_a11y),
                    onClick = { showActionsMenu = true },
                )
            } else {
                Spacer(Modifier.weight(1f))
            }
        }

        TownHairline(color = colors.borderHairline)

        if (helper == null) {
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
                contentAlignment = Alignment.Center,
            ) {
                if (!ui.error.isNullOrBlank()) {
                    TownNoticeBanner(
                        message = ui.error.orEmpty(),
                        isError = true,
                        actionLabel = stringResource(R.string.helpers_retry),
                        onAction = { controller.loadDetail(helperId, refresh = true) },
                        modifier = Modifier.padding(16.dp),
                    )
                }
            }
        } else {
            val recoveredDrafts = detail?.recoveredDrafts.orEmpty().ifEmpty { helper.recoveredDrafts }

            TownReadableContainer(modifier = Modifier.weight(1f)) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(
                        horizontal = adaptive.pageHorizontalPadding,
                        vertical = 12.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    if (helper.isArchived) {
                        item(key = "archived_banner") {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(TownTheme.shapes.card)
                                    .background(colors.muted)
                                    .border(0.75.dp, colors.borderStrong, TownTheme.shapes.card)
                                    .padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Text(
                                    text = stringResource(R.string.helpers_archived_banner),
                                    style = TownTheme.typography.body,
                                    color = colors.inkSecondary,
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    TownPrimaryButton(
                                        label = stringResource(R.string.helpers_action_restore),
                                        onClick = { showRestoreSheet = true },
                                        modifier = Modifier.weight(1f),
                                    )
                                    TownSecondaryButton(
                                        label = stringResource(R.string.helpers_action_reuse_lessons),
                                        onClick = { showReuseSheet = true },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }
                    }

                    // Quarantined offline drafts (never auto-sent on archive or restore)
                    items(recoveredDrafts, key = { "draft_${it.id}" }) { draft ->
                        RecoveredDraftCard(
                            draft = draft,
                            onCopy = {
                                clipboard.setText(AnnotatedString(draft.text))
                                onShowToast(copiedToast)
                            },
                            onDismiss = { controller.dismissRecoveredDraft(draft.id) },
                        )
                    }

                    // Description & rule summary
                    if (helper.description.isNotBlank() || helper.rule.isNotBlank()) {
                        item(key = "summary_card") {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(TownTheme.shapes.card)
                                    .background(colors.surface)
                                    .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                                    .padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                if (helper.description.isNotBlank()) {
                                    Text(
                                        text = helper.description,
                                        style = TownTheme.typography.body,
                                        color = colors.ink,
                                    )
                                }
                                if (helper.rule.isNotBlank()) {
                                    Text(
                                        text = helper.rule,
                                        style = TownTheme.typography.meta,
                                        color = colors.inkMuted,
                                    )
                                }
                            }
                        }
                    }

                    // Pending Decisions (Waiting for user)
                    if (helper.pendingDecisions.isNotEmpty()) {
                        item(key = "hdr_decisions") {
                            Text(
                                text = stringResource(R.string.helpers_detail_decisions_section),
                                style = TownTheme.typography.eyebrow,
                                color = colors.warnText,
                            )
                        }
                        items(helper.pendingDecisions, key = { "dec_${it.decisionId}" }) { dec ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(TownTheme.shapes.card)
                                    .background(colors.warnSoft)
                                    .border(0.75.dp, colors.warn.copy(alpha = 0.35f), TownTheme.shapes.card)
                                    .padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = dec.title.ifBlank { stringResource(R.string.helpers_goal_status_waiting) },
                                        style = TownTheme.typography.rowTitle,
                                        color = colors.ink,
                                    )
                                    if (dec.summary.isNotBlank()) {
                                        Text(
                                            text = dec.summary,
                                            style = TownTheme.typography.meta,
                                            color = colors.inkSecondary,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                TownCompactButton(
                                    label = stringResource(R.string.helpers_detail_open_decision),
                                    onClick = { onOpenRoom(dec.roomId, dec.messageId.ifBlank { null }) },
                                )
                            }
                        }
                    }

                    // Goals & parallel progress
                    item(key = "hdr_goals") {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = stringResource(R.string.helpers_detail_goals_section),
                                style = TownTheme.typography.eyebrow,
                                color = colors.inkMuted,
                            )
                            if (!helper.isArchived) {
                                TownCompactButton(
                                    label = stringResource(R.string.helpers_detail_add_goal),
                                    leadingIconRes = R.drawable.ic_town_plus,
                                    onClick = { showAddGoalSheet = true },
                                )
                            }
                        }
                    }

                    if (helper.goals.isEmpty()) {
                        item(key = "no_goals") {
                            Text(
                                text = stringResource(
                                    if (helper.isArchived) {
                                        R.string.helpers_detail_no_goals_archived
                                    } else {
                                        R.string.helpers_detail_no_goals
                                    },
                                ),
                                style = TownTheme.typography.meta,
                                color = colors.inkSubtle,
                            )
                        }
                    } else {
                        items(helper.goals, key = { "goal_${it.id}" }) { goal ->
                            HelperGoalCard(
                                goal = goal,
                                readOnly = helper.isArchived,
                                onComplete = {
                                    completingGoal = goal
                                    controller.loadCompletionPreview(helper.id, goal.id)
                                },
                            )
                        }
                    }

                    // Ongoing Reminders section (never auto-enabled; opt-in confirmation only)
                    if (helper.parsedKind == HelperKind.ONGOING || helper.reminders.isNotEmpty()) {
                        item(key = "reminders_section") {
                            val activeRem = helper.reminders.firstOrNull { it.enabled }
                            val pausedByArchive = helper.reminders.any { it.pausedByArchive }
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(TownTheme.shapes.card)
                                    .background(colors.surface)
                                    .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                                    .padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = stringResource(R.string.helpers_detail_reminder_section),
                                        style = TownTheme.typography.cardTitle,
                                        color = colors.ink,
                                    )
                                    TownBadge(
                                        label = stringResource(
                                            if (activeRem != null) {
                                                R.string.helpers_status_reminder_on
                                            } else {
                                                R.string.helpers_status_reminder_off
                                            },
                                        ),
                                        dotColor = if (activeRem != null) colors.successDot else colors.inkSubtle,
                                    )
                                }
                                Text(
                                    text = when {
                                        activeRem != null -> activeRem.instruction.ifBlank { activeRem.scheduleSummary }
                                        pausedByArchive -> stringResource(R.string.helpers_detail_reminder_paused_archive)
                                        else -> stringResource(R.string.helpers_detail_reminder_off_body)
                                    },
                                    style = TownTheme.typography.meta,
                                    color = colors.inkMuted,
                                )
                                if (!helper.isArchived && helper.parsedKind == HelperKind.ONGOING) {
                                    if (activeRem != null) {
                                        TownSecondaryButton(
                                            label = stringResource(R.string.helpers_detail_reminder_pause_action),
                                            onClick = {
                                                controller.configureReminder(
                                                    helperId = helper.id,
                                                    routineId = activeRem.routineId,
                                                    enabled = false,
                                                    confirmed = false,
                                                )
                                            },
                                            modifier = Modifier.fillMaxWidth(),
                                        )
                                    } else {
                                        TownSecondaryButton(
                                            label = stringResource(R.string.helpers_detail_reminder_enable_action),
                                            onClick = { showReminderSheet = true },
                                            modifier = Modifier.fillMaxWidth(),
                                        )
                                    }
                                }
                            }
                        }
                    }

                    // Reference Materials & Citations
                    item(key = "hdr_sources") {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = stringResource(R.string.helpers_detail_sources_section),
                                style = TownTheme.typography.eyebrow,
                                color = colors.inkMuted,
                            )
                            if (!helper.isArchived) {
                                TownCompactButton(
                                    label = stringResource(R.string.helpers_detail_add_source),
                                    leadingIconRes = R.drawable.ic_town_plus,
                                    onClick = { showAddSourceSheet = true },
                                )
                            }
                        }
                    }

                    if (helper.sources.isEmpty()) {
                        item(key = "sources_empty") {
                            Text(
                                text = stringResource(
                                    if (helper.isArchived) {
                                        R.string.helpers_detail_sources_empty_archived
                                    } else {
                                        R.string.helpers_detail_sources_empty
                                    },
                                ),
                                style = TownTheme.typography.meta,
                                color = colors.inkSubtle,
                            )
                        }
                    } else {
                        items(helper.sources, key = { "src_${it.id}" }) { src ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(TownTheme.shapes.card)
                                    .background(colors.surface)
                                    .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                                    .padding(12.dp),
                                verticalAlignment = Alignment.Top,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(3.dp),
                                ) {
                                    Text(
                                        text = src.title,
                                        style = TownTheme.typography.rowTitle,
                                        color = colors.ink,
                                    )
                                    if (src.content.isNotBlank() && src.content != src.title) {
                                        Text(
                                            text = src.content,
                                            style = TownTheme.typography.meta,
                                            color = colors.inkSecondary,
                                            maxLines = 4,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    if (src.citation.isNotBlank()) {
                                        Text(
                                            text = stringResource(R.string.helpers_detail_source_citation, src.citation),
                                            style = TownTheme.typography.badge,
                                            color = colors.inkSubtle,
                                        )
                                    }
                                }
                                if (!helper.isArchived) {
                                    TownCompactIconButton(
                                        iconRes = R.drawable.ic_town_close,
                                        contentDescription = stringResource(R.string.helpers_detail_source_delete_a11y),
                                        tint = colors.inkMuted,
                                        onClick = { controller.deleteSource(helper.id, src.id) },
                                    )
                                }
                            }
                        }
                    }

                    // Shared collaboration spaces (distinct from archiving/deleting the helper)
                    val collabs = helper.removableCollaborations
                    if (collabs.isNotEmpty()) {
                        item(key = "hdr_collab") {
                            Text(
                                text = stringResource(R.string.helpers_detail_collab_section),
                                style = TownTheme.typography.eyebrow,
                                color = colors.inkMuted,
                            )
                        }
                        items(collabs, key = { "collab_${it.roomId}" }) { rm ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(TownTheme.shapes.card)
                                    .background(colors.surface)
                                    .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = rm.roomName,
                                    style = TownTheme.typography.rowTitle,
                                    color = colors.ink,
                                    modifier = Modifier.weight(1f),
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                TownCompactButton(
                                    label = stringResource(R.string.helpers_detail_remove_collab),
                                    onClick = { removeCollabTarget = rm },
                                )
                            }
                        }
                    }

                    // Recent messages preview
                    val msgs = detail?.messages.orEmpty().takeLast(4)
                    if (msgs.isNotEmpty()) {
                        item(key = "hdr_recent") {
                            Text(
                                text = stringResource(R.string.helpers_detail_recent_chat),
                                style = TownTheme.typography.eyebrow,
                                color = colors.inkMuted,
                            )
                        }
                        items(msgs, key = { "msg_${it.id}" }) { msg ->
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(TownTheme.shapes.card)
                                    .background(colors.surface)
                                    .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                                    .clickable(enabled = helper.roomId.isNotBlank()) {
                                        onOpenRoom(helper.roomId, msg.id)
                                    }
                                    .padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(3.dp),
                            ) {
                                Text(
                                    text = msg.author.displayName,
                                    style = TownTheme.typography.badge,
                                    color = colors.inkMuted,
                                )
                                Text(
                                    text = msg.rawMessage,
                                    style = TownTheme.typography.body,
                                    color = colors.ink,
                                    maxLines = 4,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }

            // Bottom quick composer (disabled read-only when archived)
            TownHairline(color = colors.borderHairline)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.surface)
                    .padding(horizontal = adaptive.pageHorizontalPadding, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownTextField(
                    value = composerText,
                    onValueChange = { composerText = it },
                    placeholder = stringResource(
                        if (helper.isArchived) {
                            R.string.helpers_detail_composer_archived
                        } else {
                            R.string.helpers_detail_composer_placeholder
                        },
                        helper.name,
                    ),
                    enabled = !helper.isArchived && ui.busyAction != "send",
                    showClearButton = false,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                    keyboardActions = KeyboardActions(
                        onSend = {
                            if (!helper.isArchived && composerText.isNotBlank()) {
                                val textToSend = composerText
                                controller.sendMessage(helper.id, textToSend) { composerText = "" }
                            }
                        },
                    ),
                    modifier = Modifier.weight(1f),
                )
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_send_up,
                    contentDescription = stringResource(R.string.helpers_detail_send_a11y),
                    tint = if (!helper.isArchived && composerText.isNotBlank()) colors.onPrimary else colors.inkSubtle,
                    containerColor = if (!helper.isArchived && composerText.isNotBlank()) colors.ink else colors.muted,
                    onClick = {
                        if (!helper.isArchived && composerText.isNotBlank()) {
                            val textToSend = composerText
                            controller.sendMessage(helper.id, textToSend) { composerText = "" }
                        }
                    },
                )
            }
        }
    }

    // Overflow lifecycle actions sheet (strict separation of Edit / Archive / Restore / Reuse / Delete)
    if (showActionsMenu && helper != null) {
        TownModalSheet(
            onDismissRequest = { showActionsMenu = false },
            title = helper.name,
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                if (!helper.isArchived) {
                    TownSheetActionRow(
                        label = stringResource(R.string.helpers_detail_edit),
                        iconRes = R.drawable.ic_town_compose,
                        onClick = {
                            showActionsMenu = false
                            showEditSheet = true
                        },
                    )
                    TownSheetActionRow(
                        label = stringResource(R.string.helpers_action_reuse_lessons),
                        iconRes = R.drawable.ic_town_sparkles,
                        onClick = {
                            showActionsMenu = false
                            showReuseSheet = true
                        },
                    )
                    TownSheetActionRow(
                        label = stringResource(R.string.helpers_action_archive),
                        iconRes = R.drawable.ic_town_archive,
                        onClick = {
                            showActionsMenu = false
                            controller.loadArchivePreview(helper.id)
                            showArchiveSheet = true
                        },
                    )
                } else {
                    TownSheetActionRow(
                        label = stringResource(R.string.helpers_action_restore),
                        iconRes = R.drawable.ic_town_refresh,
                        onClick = {
                            showActionsMenu = false
                            showRestoreSheet = true
                        },
                    )
                    TownSheetActionRow(
                        label = stringResource(R.string.helpers_action_reuse_lessons),
                        iconRes = R.drawable.ic_town_sparkles,
                        onClick = {
                            showActionsMenu = false
                            showReuseSheet = true
                        },
                    )
                }
                if (helper.canDelete) {
                    TownHairline()
                    TownSheetActionRow(
                        label = stringResource(R.string.helpers_action_delete),
                        iconRes = R.drawable.ic_town_trash,
                        destructive = true,
                        onClick = {
                            showActionsMenu = false
                            showDeleteSheet = true
                        },
                    )
                }
            }
        }
    }

    if (showEditSheet && helper != null) {
        HelperEditorSheet(
            editingHelper = helper,
            recommendation = null,
            busy = ui.busyAction == "update",
            errorMessage = ui.error,
            onRecommend = { _, _ -> },
            onReuseExisting = {},
            onCreate = { _, _, _, _, _, _, _, _ -> },
            onUpdate = { id, name, desc, rule, kind, confirmKindChange ->
                controller.updateHelper(id, name, desc, rule, kind, confirmKindChange) {
                    showEditSheet = false
                }
            },
            onDismiss = { showEditSheet = false },
        )
    }

    if (showAddGoalSheet && helper != null) {
        AddGoalSheet(
            busy = ui.busyAction == "add_goal",
            onConfirm = { title, done ->
                controller.addGoal(helper.id, title, done) { showAddGoalSheet = false }
            },
            onDismiss = { showAddGoalSheet = false },
        )
    }

    if (showAddSourceSheet && helper != null) {
        AddSourceSheet(
            busy = ui.busyAction == "add_source",
            onConfirm = { title, content, citation ->
                controller.addSource(helper.id, title, content, citation) { showAddSourceSheet = false }
            },
            onDismiss = { showAddSourceSheet = false },
        )
    }

    if (showReminderSheet && helper != null) {
        ReminderConfirmSheet(
            helper = helper,
            busy = ui.busyAction == "reminder",
            onConfirm = { cadence, hour, minute, instr ->
                controller.configureReminder(
                    helperId = helper.id,
                    enabled = true,
                    confirmed = true,
                    cadenceKind = cadence,
                    hour = hour,
                    minute = minute,
                    instruction = instr,
                ) { showReminderSheet = false }
            },
            onDismiss = { showReminderSheet = false },
        )
    }

    val preview = ui.completionPreview
    val activeGoal = completingGoal
    if (helper != null && activeGoal != null && preview != null &&
        HelpersOrganizer.matchesCompletionPreview(preview, helper.id, activeGoal)
    ) {
        CompleteGoalSheet(
            helper = helper,
            preview = preview,
            busy = ui.busyAction == "complete_goal",
            hostName = hostName,
            errorMessage = ui.error,
            onRefreshPreview = { controller.loadCompletionPreview(helper.id, preview.goalId) },
            onOpenTargetDetail = { targetId ->
                completingGoal = null
                controller.clearPreviews()
                onOpenHelper(targetId)
            },
            onConfirm = { summary, targetId, selectedIds, attemptKey ->
                controller.completeGoal(
                    helperId = helper.id,
                    goalId = preview.goalId,
                    resolutionSummary = summary,
                    handoffTargetHelperId = targetId,
                    selectedItemIds = selectedIds,
                    previewToken = preview.previewToken,
                    idempotencyKey = attemptKey,
                ) { completingGoal = null }
            },
            onDismiss = {
                completingGoal = null
                controller.clearPreviews()
            },
        )
    }

    val impact = ui.archiveImpact
    if (showArchiveSheet && helper != null && impact != null) {
        ArchiveHelperSheet(
            impact = impact,
            busy = ui.busyAction == "archive",
            onArchive = { disposition ->
                controller.archiveHelper(helper.id, disposition) {
                    showArchiveSheet = false
                }
            },
            onDismiss = {
                showArchiveSheet = false
                controller.clearPreviews()
            },
        )
    }

    if (showRestoreSheet && helper != null) {
        RestoreHelperSheet(
            helper = helper,
            busy = ui.busyAction == "restore",
            onConfirm = {
                controller.restoreHelper(helper.id) { showRestoreSheet = false }
            },
            onDismiss = { showRestoreSheet = false },
        )
    }

    removeCollabTarget?.let { rm ->
        if (helper != null) {
            RemoveFromCollabSheet(
                helper = helper,
                room = rm,
                busy = ui.busyAction == "remove_collab",
                onConfirm = {
                    controller.removeFromCollaboration(helper.id, rm.roomId) {
                        removeCollabTarget = null
                    }
                },
                onDismiss = { removeCollabTarget = null },
            )
        }
    }

    if (showDeleteSheet && helper != null) {
        DeleteHelperSheet(
            helper = helper,
            busy = ui.busyAction == "delete",
            onConfirm = { confirmName ->
                controller.deleteHelper(helper.id, confirmName) {
                    showDeleteSheet = false
                    onBack()
                }
            },
            onDismiss = { showDeleteSheet = false },
        )
    }

    if (showReuseSheet && helper != null) {
        ReuseLessonsSheet(
            sourceHelper = helper,
            busy = ui.busyAction == "create",
            onCreateFromLessons = { newGoalName, lessons ->
                controller.createHelper(
                    name = newGoalName,
                    kind = HelperKind.GOAL,
                    description = newGoalName,
                    initialGoal = newGoalName,
                    sourceHelperId = helper.id,
                    reusedLessons = lessons,
                ) { created ->
                    showReuseSheet = false
                    if (created.id.isNotBlank()) onOpenHelper(created.id)
                }
            },
            onDismiss = { showReuseSheet = false },
        )
    }
}

@Composable
private fun HelperGoalCard(
    goal: HelperGoalDto,
    readOnly: Boolean,
    onComplete: () -> Unit,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = goal.title,
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
            when {
                goal.isCompleted -> TownBadge(
                    label = stringResource(R.string.helpers_goal_status_completed),
                    dotColor = colors.successDot,
                    backgroundColor = colors.successSoft,
                    textColor = colors.successText,
                )
                goal.isWaitingDecision -> TownBadge(
                    label = stringResource(R.string.helpers_goal_status_waiting),
                    dotColor = colors.warn,
                    backgroundColor = colors.warnSoft,
                    textColor = colors.warnText,
                )
                goal.isRunning -> TownBadge(
                    label = stringResource(
                        R.string.helpers_goal_status_running,
                        goal.parallelRunning.coerceAtLeast(1),
                        goal.parallelTotal.coerceAtLeast(1),
                    ),
                    dotColor = colors.infoDot,
                )
                else -> TownBadge(label = stringResource(R.string.helpers_goal_status_idle))
            }
        }
        val body = goal.summary.ifBlank { goal.description }
        if (body.isNotBlank()) {
            Text(
                text = body,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (goal.resultItems.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                goal.resultItems.take(3).forEach { res ->
                    Text(
                        text = "• $res",
                        style = TownTheme.typography.meta,
                        color = colors.inkSecondary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        if (!readOnly && !goal.isCompleted) {
            TownCompactButton(
                label = stringResource(R.string.helpers_goal_complete_action),
                leadingIconRes = R.drawable.ic_town_check,
                onClick = onComplete,
            )
        }
    }
}

@Composable
private fun RecoveredDraftCard(
    draft: HelperRecoveredDraftDto,
    onCopy: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.warnSoft)
            .border(0.75.dp, colors.warn.copy(alpha = 0.35f), TownTheme.shapes.card)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = stringResource(R.string.helpers_recovered_draft_title),
            style = TownTheme.typography.cardTitle,
            color = colors.warnText,
        )
        Text(
            text = stringResource(R.string.helpers_recovered_draft_body),
            style = TownTheme.typography.meta,
            color = colors.inkSecondary,
        )
        Text(
            text = draft.text,
            style = TownTheme.typography.body,
            color = colors.ink,
            modifier = Modifier
                .fillMaxWidth()
                .clip(TownTheme.shapes.control)
                .background(colors.surface)
                .padding(10.dp),
        )
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TownCompactButton(
                label = stringResource(R.string.helpers_recovered_draft_copy),
                leadingIconRes = R.drawable.ic_town_copy,
                onClick = onCopy,
            )
            TownCompactButton(
                label = stringResource(R.string.helpers_recovered_draft_dismiss),
                onClick = onDismiss,
            )
        }
    }
}

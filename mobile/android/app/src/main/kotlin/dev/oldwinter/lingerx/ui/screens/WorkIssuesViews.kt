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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActorDto
import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.WorkController
import dev.oldwinter.lingerx.core.WorkIssueFilter
import dev.oldwinter.lingerx.core.WorkIssueFilterEngine
import dev.oldwinter.lingerx.core.WorkItemCommentDto
import dev.oldwinter.lingerx.core.WorkItemDetailDto
import dev.oldwinter.lingerx.core.WorkItemRecordDto
import dev.oldwinter.lingerx.core.WorkUiState
import dev.oldwinter.lingerx.ui.components.TownActorAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

@Composable
internal fun WorkIssuesSegment(
    ui: WorkUiState,
    controller: WorkController,
    availableActors: List<ActorDto>,
    availableRooms: List<RoomListItemDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    currentActorId: String?,
    onOpenRoom: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var showCreateSheet by remember { mutableStateOf(false) }

    val mergedAvatars = remember(actorAvatars, ui.issueAvatars, ui.detail?.actorAvatars) {
        actorAvatars + ui.issueAvatars + ui.detail?.actorAvatars.orEmpty()
    }
    val filtered = remember(ui.issues, ui.issueFilter, currentActorId) {
        WorkIssueFilterEngine.filter(ui.issues, ui.issueFilter, currentActorId)
    }
    val justNowLabel = stringResource(R.string.common_just_now)

    Column(modifier = modifier.fillMaxSize()) {
        // Filter chips + compact "+ New" CTA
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
                WorkIssueFilter.entries.forEach { f ->
                    WorkFilterChip(
                        label = issueFilterLabel(f),
                        selected = ui.issueFilter == f,
                        onClick = {
                            haptics?.tick()
                            controller.setIssueFilter(f)
                        },
                    )
                }
            }
            WorkCompactPrimaryPill(
                label = stringResource(R.string.work_issues_new_short),
                iconRes = R.drawable.ic_town_plus,
                onClick = {
                    haptics?.tick()
                    controller.clearIssueCreateError()
                    showCreateSheet = true
                },
            )
        }

        if (!ui.issuesError.isNullOrBlank()) {
            WorkInlineBanner(
                text = ui.issuesError,
                isError = true,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }

        TownHairline(color = colors.borderHairline)

        if (ui.issuesLoading && !ui.issuesLoaded) {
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
                            resId = R.drawable.ic_town_work,
                            contentDescription = null,
                            size = 20.dp,
                            tint = colors.inkMuted,
                        )
                    }
                    Text(
                        text = stringResource(R.string.work_issues_empty_title),
                        style = TownTheme.typography.rowTitle,
                        color = colors.ink,
                    )
                    Text(
                        text = if (ui.issues.isEmpty()) {
                            stringResource(R.string.work_issues_empty_all)
                        } else {
                            stringResource(R.string.work_issues_empty_filtered)
                        },
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                        textAlign = TextAlign.Center,
                    )
                    Spacer(Modifier.height(4.dp))
                    TownPrimaryButton(
                        label = stringResource(R.string.work_issues_new_btn),
                        leadingIconRes = R.drawable.ic_town_plus,
                        onClick = {
                            controller.clearIssueCreateError()
                            showCreateSheet = true
                        },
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
                    key = { _, item -> item.id },
                ) { index, item ->
                    WorkIssueListRow(
                        item = item,
                        actorAvatars = mergedAvatars,
                        timestamp = formatCompactTimestamp(item.updatedAt, justNowLabel = justNowLabel),
                        onClick = {
                            haptics?.tick()
                            controller.openIssueDetail(item)
                        },
                    )
                    if (index < filtered.lastIndex) {
                        TownHairline(startInset = 16.dp)
                    }
                }
            }
        }
    }

    if (showCreateSheet) {
        val resources = LocalResources.current
        WorkCreateIssueSheet(
            busy = ui.issueCreateBusy,
            error = ui.issueCreateError,
            availableActors = availableActors,
            availableRooms = availableRooms,
            actorAvatars = mergedAvatars,
            onDismiss = { showCreateSheet = false },
            onSubmit = { kind, title, desc, priority, assigneeIds, originRoomId ->
                controller.createIssue(
                    kind = kind,
                    title = title,
                    description = desc,
                    priority = priority,
                    assigneeActorIds = assigneeIds,
                    originRoomId = originRoomId,
                    successToast = { num -> resources.getString(R.string.work_issues_toast_created, num) },
                    onSuccess = { showCreateSheet = false },
                )
            },
        )
    }

    val openDetail = ui.detail
    if (ui.selectedIssueId != null && openDetail != null) {
        WorkIssueDetailSheet(
            detail = openDetail,
            loading = ui.detailLoading,
            actionBusy = ui.detailActionBusy,
            error = ui.detailError,
            availableActors = availableActors,
            actorAvatars = mergedAvatars,
            controller = controller,
            onDismiss = { controller.closeIssueDetail() },
            onOpenRoom = { roomId ->
                controller.closeIssueDetail()
                onOpenRoom(roomId)
            },
        )
    }
}

@Composable
private fun WorkIssueListRow(
    item: WorkItemRecordDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    timestamp: String,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val specialist = remember(item) { item.delegatedSpecialist() }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        // Top metadata strip
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(workPriorityDotColor(item.priority)),
                )
                Text(
                    text = "#${item.number}",
                    style = TownTheme.typography.badge.tabular().copy(
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Medium,
                    ),
                    color = colors.inkSubtle,
                    maxLines = 1,
                )
                Text(
                    text = workKindLabel(item.kind),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkSubtle,
                    maxLines = 1,
                )
                TownBadge(
                    label = workStateLabel(item.state, item.isArchived),
                    dotColor = workStateDotColor(item.state, item.isArchived),
                )
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (item.taskExecution != null) {
                    val waitingApproval = item.taskExecution.status.equals("waiting_for_approval", ignoreCase = true)
                    TownBadge(
                        label = stringResource(R.string.work_issues_exec_badge, item.taskExecution.status),
                        dotColor = if (waitingApproval) colors.warn else colors.infoDot,
                    )
                }
                if (timestamp.isNotBlank()) {
                    Text(
                        text = timestamp,
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkSubtle,
                        maxLines = 1,
                    )
                }
            }
        }

        // Title
        Text(
            text = item.title,
            style = TownTheme.typography.rowTitle,
            color = colors.ink,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )

        // Delegated specialist pill
        if (specialist != null) {
            WorkDelegatedSpecialistPill(
                specialist = specialist,
                coordinatorName = null,
                actorAvatars = actorAvatars,
            )
        }

        // Description preview
        if (item.description.isNotBlank()) {
            Text(
                text = item.description.trim(),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        // Waiting banner preview
        if (item.state == "waiting" && !item.waitReason.isNullOrBlank()) {
            Text(
                text = stringResource(R.string.work_issues_wait_reason, item.waitReason.trim()),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                color = colors.warnText,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        // Assignees strip
        if (item.assignees.isNotEmpty()) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                item.assignees.take(3).forEach { a ->
                    TownActorAvatar(
                        actor = a.actor,
                        actorAvatars = actorAvatars,
                        size = 18.dp,
                        cornerRadius = 5.dp,
                        cutoutColor = colors.canvasFlush,
                    )
                }
                Text(
                    text = item.assignees.joinToString(", ") { it.actor.displayName.ifBlank { it.actor.id } },
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun WorkDelegatedSpecialistPill(
    specialist: ActorRefDto,
    coordinatorName: String?,
    actorAvatars: Map<String, ResolvedAvatarDto>,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.muted)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownActorAvatar(
            actor = specialist,
            actorAvatars = actorAvatars,
            size = 20.dp,
            cornerRadius = 5.dp,
            cutoutColor = colors.muted,
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = stringResource(R.string.work_issues_executing_agent, specialist.displayName),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!coordinatorName.isNullOrBlank()) {
                Text(
                    text = stringResource(R.string.work_issues_delegated_by, coordinatorName),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun WorkCreateIssueSheet(
    busy: Boolean,
    error: String?,
    availableActors: List<ActorDto>,
    availableRooms: List<RoomListItemDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onDismiss: () -> Unit,
    onSubmit: (
        kind: String,
        title: String,
        description: String,
        priority: String,
        assigneeIds: List<String>,
        originRoomId: String?,
    ) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var kind by remember { mutableStateOf("issue") }
    var title by remember { mutableStateOf("") }
    var description by remember { mutableStateOf("") }
    var priority by remember { mutableStateOf("medium") }
    var selectedAssignees by remember { mutableStateOf<Set<String>>(emptySet()) }
    var originRoomId by remember { mutableStateOf("") }

    val nonThreadRooms = remember(availableRooms) {
        availableRooms.filter { !it.kind.equals("thread", ignoreCase = true) }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.work_issues_create_title),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!error.isNullOrBlank()) {
                WorkInlineBanner(text = error, isError = true)
            }

            // Kind selector
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.work_issues_kind_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                TownSegmentedPill(
                    options = listOf(
                        "issue" to stringResource(R.string.work_kind_issue),
                        "task" to stringResource(R.string.work_kind_task),
                    ),
                    selectedKey = kind,
                    onSelect = { kind = it },
                    width = 180.dp,
                )
            }

            TownTextField(
                value = title,
                onValueChange = { title = it },
                label = stringResource(R.string.work_issues_title_label),
                placeholder = stringResource(R.string.work_issues_title_placeholder),
                enabled = !busy,
            )

            TownTextField(
                value = description,
                onValueChange = { description = it },
                label = stringResource(R.string.work_issues_desc_label),
                placeholder = stringResource(R.string.work_issues_desc_placeholder),
                singleLine = false,
                maxLines = 5,
                showClearButton = false,
                enabled = !busy,
            )

            // Priority chips
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.work_issues_priority_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf("low", "medium", "high", "urgent").forEach { pr ->
                        WorkFilterChip(
                            label = workPriorityLabel(pr),
                            selected = priority == pr,
                            dotColor = workPriorityDotColor(pr),
                            onClick = {
                                haptics?.tick()
                                priority = pr
                            },
                        )
                    }
                }
            }

            // Assignees picker
            if (availableActors.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.work_issues_assignees_optional),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        availableActors.forEach { act ->
                            val selected = act.id in selectedAssignees
                            WorkActorChip(
                                actor = act,
                                selected = selected,
                                actorAvatars = actorAvatars,
                                onClick = {
                                    haptics?.tick()
                                    selectedAssignees = if (selected) {
                                        selectedAssignees - act.id
                                    } else {
                                        selectedAssignees + act.id
                                    }
                                },
                            )
                        }
                    }
                }
            }

            // Optional source room
            if (nonThreadRooms.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = stringResource(R.string.work_issues_source_room_optional),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        WorkFilterChip(
                            label = stringResource(R.string.work_issues_room_none),
                            selected = originRoomId.isEmpty(),
                            onClick = {
                                haptics?.tick()
                                originRoomId = ""
                            },
                        )
                        nonThreadRooms.forEach { rm ->
                            WorkFilterChip(
                                label = rm.name,
                                selected = originRoomId == rm.id,
                                onClick = {
                                    haptics?.tick()
                                    originRoomId = rm.id
                                },
                            )
                        }
                    }
                }
            }

            Spacer(Modifier.height(4.dp))
            TownPrimaryButton(
                label = stringResource(R.string.work_issues_create_submit),
                enabled = title.isNotBlank() && !busy,
                loading = busy,
                modifier = Modifier.fillMaxWidth(),
                onClick = {
                    onSubmit(
                        kind,
                        title.trim(),
                        description.trim(),
                        priority,
                        selectedAssignees.sorted(),
                        originRoomId.takeIf { it.isNotBlank() },
                    )
                },
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
private fun WorkIssueDetailSheet(
    detail: WorkItemDetailDto,
    loading: Boolean,
    actionBusy: Boolean,
    error: String?,
    availableActors: List<ActorDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    controller: WorkController,
    onDismiss: () -> Unit,
    onOpenRoom: (String) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val item = detail.item ?: return

    var showTransitionSheet by remember { mutableStateOf(false) }
    var showEditSheet by remember { mutableStateOf(false) }
    var showAssignSheet by remember { mutableStateOf(false) }
    var removeAssigneeTarget by remember { mutableStateOf<ActorRefDto?>(null) }
    var deleteCommentTarget by remember { mutableStateOf<WorkItemCommentDto?>(null) }
    var commentDraft by remember(item.id) { mutableStateOf("") }
    var editingCommentId by remember(item.id) { mutableStateOf<String?>(null) }
    var editingCommentBody by remember(item.id) { mutableStateOf("") }

    val justNowLabel = stringResource(R.string.common_just_now)
    val toastArchived = stringResource(R.string.work_issues_toast_archived)
    val toastUnarchived = stringResource(R.string.work_issues_toast_unarchived)
    val toastStatusInProgress = stringResource(
        R.string.work_issues_toast_status_updated,
        stringResource(R.string.work_state_in_progress),
    )

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.work_issues_detail_title, item.number),
        subtitle = workKindLabel(item.kind),
        trailingHeader = {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_refresh,
                contentDescription = stringResource(R.string.work_sync_a11y),
                onClick = {
                    haptics?.tick()
                    controller.refreshIssueDetail(item.id, kindHint = item.kind)
                },
            )
        },
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 620.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (loading) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        strokeWidth = 1.6.dp,
                        color = colors.inkMuted,
                    )
                    Text(
                        text = stringResource(R.string.work_issues_loading_detail),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                }
            }

            if (!error.isNullOrBlank()) {
                WorkInlineBanner(text = error, isError = true)
            }

            // Badges + Title
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                TownBadge(
                    label = workPriorityLabel(item.priority),
                    dotColor = workPriorityDotColor(item.priority),
                )
                TownBadge(
                    label = workStateLabel(item.state, item.isArchived),
                    dotColor = workStateDotColor(item.state, item.isArchived),
                )
            }

            Text(
                text = item.title,
                style = TownTheme.typography.subScreenTitle,
                color = colors.ink,
            )

            item.delegatedSpecialist()?.let { spec ->
                WorkDelegatedSpecialistPill(
                    specialist = spec,
                    coordinatorName = item.createdBy.displayName,
                    actorAvatars = actorAvatars,
                )
            }

            // Markdown description
            if (item.description.isNotBlank()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.canvas)
                        .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                        .padding(12.dp),
                ) {
                    TownMarkdown(
                        markdown = item.description,
                        style = TownMarkdownDefaults.peer(),
                    )
                }
            }

            // Waiting banner
            if (item.state == "waiting") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.warnSoft)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = stringResource(R.string.work_issues_waiting_banner),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.warnText,
                    )
                    if (!item.waitReason.isNullOrBlank()) {
                        Text(
                            text = stringResource(R.string.work_issues_wait_reason, item.waitReason.trim()),
                            style = TownTheme.typography.meta,
                            color = colors.ink,
                        )
                    }
                    if (!item.wakeSource.isNullOrBlank()) {
                        Text(
                            text = stringResource(R.string.work_issues_wake_source, item.wakeSource.trim()),
                            style = TownTheme.typography.badge,
                            color = colors.inkMuted,
                        )
                    }
                }
            }

            // Primary action bar
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (item.state == "waiting") {
                    TownPrimaryButton(
                        label = stringResource(R.string.work_issues_resume_btn),
                        enabled = !actionBusy,
                        leadingIconRes = R.drawable.ic_town_play,
                        onClick = {
                            controller.transitionIssue(
                                item = item,
                                nextState = "in_progress",
                                resolution = null,
                                successToast = toastStatusInProgress,
                            )
                        },
                    )
                }
                TownSecondaryButton(
                    label = stringResource(R.string.work_issues_transition_btn),
                    enabled = !actionBusy,
                    onClick = { showTransitionSheet = true },
                )
                TownSecondaryButton(
                    label = stringResource(R.string.work_edit),
                    enabled = !actionBusy,
                    onClick = { showEditSheet = true },
                )
                TownSecondaryButton(
                    label = if (item.isArchived) {
                        stringResource(R.string.work_issues_unarchive_btn)
                    } else {
                        stringResource(R.string.work_issues_archive_btn)
                    },
                    enabled = !actionBusy,
                    leadingIconRes = R.drawable.ic_town_archive,
                    onClick = {
                        controller.toggleArchiveIssue(
                            item = item,
                            successToast = if (item.isArchived) toastUnarchived else toastArchived,
                        )
                    },
                )
                val targetRoom = item.targetRoomId ?: detail.taskRuns?.workRoomId?.takeIf { it.isNotBlank() }
                if (!targetRoom.isNullOrBlank()) {
                    TownSecondaryButton(
                        label = stringResource(R.string.work_issues_open_conversation),
                        leadingIconRes = R.drawable.ic_town_rooms,
                        onClick = { onOpenRoom(targetRoom) },
                    )
                }
            }

            TownHairline(color = colors.borderHairline)

            // Assignees Section
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = stringResource(R.string.work_issues_assignees_section),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    WorkInlineActionText(
                        label = stringResource(R.string.work_issues_assign_btn),
                        onClick = { showAssignSheet = true },
                    )
                }
                if (item.assignees.isEmpty()) {
                    Text(
                        text = stringResource(R.string.work_issues_unassigned),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                } else {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        item.assignees.forEach { a ->
                            Row(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(colors.muted)
                                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                                    .clickable(role = Role.Button) {
                                        haptics?.tick()
                                        removeAssigneeTarget = a.actor
                                    }
                                    .padding(horizontal = 8.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                TownActorAvatar(
                                    actor = a.actor,
                                    actorAvatars = actorAvatars,
                                    size = 18.dp,
                                    cornerRadius = 4.dp,
                                    cutoutColor = colors.muted,
                                )
                                Text(
                                    text = a.actor.displayName.ifBlank { a.actor.id },
                                    style = TownTheme.typography.badge,
                                    color = colors.ink,
                                )
                                TownIcon(
                                    resId = R.drawable.ic_town_close,
                                    contentDescription = stringResource(R.string.work_issues_remove_assignee_confirm),
                                    size = 12.dp,
                                    tint = colors.inkSubtle,
                                )
                            }
                        }
                    }
                }
            }

            // Task Execution & Conversation section
            if (item.isTask) {
                TownHairline(color = colors.borderHairline)
                WorkTaskExecutionSection(
                    detail = detail,
                    onOpenRoom = onOpenRoom,
                )
            }

            TownHairline(color = colors.borderHairline)

            // Comments section
            val visibleComments = remember(detail.comments) { detail.comments.filterNot { it.isDeleted } }
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = stringResource(R.string.work_issues_comments_section, visibleComments.size),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                if (visibleComments.isEmpty()) {
                    Text(
                        text = stringResource(R.string.work_issues_comments_empty),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                } else {
                    visibleComments.forEach { cm ->
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.canvas)
                                .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                                .padding(10.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    TownActorAvatar(
                                        actor = cm.author,
                                        actorAvatars = actorAvatars,
                                        size = 20.dp,
                                        cornerRadius = 5.dp,
                                        cutoutColor = colors.canvas,
                                    )
                                    Text(
                                        text = cm.author.displayName.ifBlank { cm.author.id },
                                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                                        color = colors.ink,
                                    )
                                    val ts = formatCompactTimestamp(cm.updatedAt.ifBlank { cm.createdAt }, justNowLabel = justNowLabel)
                                    if (ts.isNotBlank()) {
                                        Text(
                                            text = ts,
                                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                            color = colors.inkSubtle,
                                        )
                                    }
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                    WorkInlineActionText(
                                        label = stringResource(R.string.work_edit),
                                        onClick = {
                                            editingCommentId = cm.id
                                            editingCommentBody = cm.body
                                        },
                                    )
                                    WorkInlineActionText(
                                        label = stringResource(R.string.work_delete),
                                        color = colors.danger,
                                        onClick = { deleteCommentTarget = cm },
                                    )
                                }
                            }

                            if (editingCommentId == cm.id) {
                                TownTextField(
                                    value = editingCommentBody,
                                    onValueChange = { editingCommentBody = it },
                                    singleLine = false,
                                    maxLines = 4,
                                    showClearButton = false,
                                    enabled = !actionBusy,
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    TownPrimaryButton(
                                        label = stringResource(R.string.work_save),
                                        enabled = editingCommentBody.isNotBlank() && !actionBusy,
                                        modifier = Modifier.weight(1f),
                                        onClick = {
                                            controller.updateComment(item.id, cm, editingCommentBody) {
                                                editingCommentId = null
                                                editingCommentBody = ""
                                            }
                                        },
                                    )
                                    TownSecondaryButton(
                                        label = stringResource(R.string.work_cancel),
                                        modifier = Modifier.weight(1f),
                                        onClick = { editingCommentId = null },
                                    )
                                }
                            } else {
                                TownMarkdown(
                                    markdown = cm.body,
                                    style = TownMarkdownDefaults.peer(),
                                )
                            }
                        }
                    }
                }

                // Comment composer
                TownTextField(
                    value = commentDraft,
                    onValueChange = { commentDraft = it },
                    placeholder = stringResource(R.string.work_issues_comment_placeholder),
                    singleLine = false,
                    maxLines = 4,
                    showClearButton = false,
                    enabled = !actionBusy,
                )
                TownPrimaryButton(
                    label = stringResource(R.string.work_issues_send_comment),
                    enabled = commentDraft.isNotBlank() && !actionBusy,
                    loading = actionBusy,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        val toSend = commentDraft.trim()
                        controller.addComment(item.id, toSend) {
                            commentDraft = ""
                        }
                    },
                )
            }

            TownHairline(color = colors.borderHairline)

            // Activity Timeline section
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.work_issues_timeline_section, detail.timeline.size),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                if (detail.timeline.isEmpty()) {
                    Text(
                        text = stringResource(R.string.work_issues_timeline_empty),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                } else {
                    detail.timeline.forEach { entry ->
                        val act = entry.activity
                        val cm = entry.comment
                        val line = when {
                            act != null && !act.fromState.isNullOrBlank() && !act.toState.isNullOrBlank() ->
                                stringResource(
                                    R.string.work_issues_timeline_transition,
                                    act.actor.displayName.ifBlank { act.actor.id },
                                    workStateLabel(act.fromState, archived = false),
                                    workStateLabel(act.toState, archived = false),
                                )
                            act != null ->
                                stringResource(
                                    R.string.work_issues_timeline_activity,
                                    act.actor.displayName.ifBlank { act.actor.id },
                                    act.kind.replace('_', ' '),
                                )
                            cm != null ->
                                stringResource(
                                    R.string.work_issues_timeline_commented,
                                    cm.author.displayName.ifBlank { cm.author.id },
                                )
                            else -> ""
                        }
                        if (line.isNotBlank()) {
                            val tsRaw = act?.occurredAt ?: cm?.createdAt.orEmpty()
                            val ts = formatCompactTimestamp(tsRaw, justNowLabel = justNowLabel)
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    text = "- $line",
                                    style = TownTheme.typography.meta,
                                    color = colors.inkMuted,
                                    modifier = Modifier.weight(1f),
                                )
                                if (ts.isNotBlank()) {
                                    Text(
                                        text = ts,
                                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                        color = colors.inkSubtle,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Sub-sheets for Transition, Edit, Assign, Remove Assignee, Delete Comment
    if (showTransitionSheet) {
        WorkIssueTransitionSheet(
            item = item,
            onDismiss = { showTransitionSheet = false },
            onSelect = { nextState, resolution, label ->
                showTransitionSheet = false
                controller.transitionIssue(
                    item = item,
                    nextState = nextState,
                    resolution = resolution,
                    successToast = label,
                )
            },
        )
    }

    if (showEditSheet) {
        val savedToast = stringResource(R.string.work_issues_toast_saved)
        WorkEditIssueSheet(
            item = item,
            busy = actionBusy,
            onDismiss = { showEditSheet = false },
            onSubmit = { title, desc, priority ->
                controller.updateIssue(
                    item = item,
                    title = title,
                    description = desc,
                    priority = priority,
                    successToast = savedToast,
                    onSuccess = { showEditSheet = false },
                )
            },
        )
    }

    if (showAssignSheet) {
        val assignedToast = stringResource(R.string.work_issues_toast_assigned)
        TownModalSheet(
            onDismissRequest = { showAssignSheet = false },
            title = stringResource(R.string.work_issues_assign_sheet_title),
        ) {
            if (availableActors.isEmpty()) {
                Text(
                    text = stringResource(R.string.work_issues_no_actors),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 420.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    availableActors.forEach { actor ->
                        val isAssigned = item.assignees.any { it.actor.id == actor.id }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.canvas)
                                .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                                .clickable(role = Role.Button) {
                                    showAssignSheet = false
                                    if (isAssigned) {
                                        removeAssigneeTarget = ActorRefDto(
                                            id = actor.id,
                                            tenantId = actor.tenantId,
                                            kind = actor.kind,
                                            displayName = actor.displayName,
                                        )
                                    } else {
                                        controller.assignIssue(item, actor, assignedToast)
                                    }
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            TownActorAvatar(
                                actor = ActorRefDto(
                                    id = actor.id,
                                    tenantId = actor.tenantId,
                                    kind = actor.kind,
                                    displayName = actor.displayName,
                                ),
                                actorAvatars = actorAvatars,
                                size = 30.dp,
                                cornerRadius = 7.dp,
                                cutoutColor = colors.canvas,
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = actor.displayName.ifBlank { actor.id },
                                    style = TownTheme.typography.rowTitle,
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = if (actor.kind.equals("agent", ignoreCase = true)) {
                                        stringResource(R.string.work_issues_actor_agent)
                                    } else {
                                        stringResource(R.string.work_issues_actor_human)
                                    },
                                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkMuted,
                                )
                            }
                            if (isAssigned) {
                                TownBadge(
                                    label = stringResource(R.string.work_issues_assigned_badge),
                                    dotColor = colors.successDot,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    removeAssigneeTarget?.let { target ->
        val unassignedToast = stringResource(R.string.work_issues_toast_unassigned)
        TownModalSheet(
            onDismissRequest = { removeAssigneeTarget = null },
            title = stringResource(R.string.work_issues_remove_assignee_title, target.displayName.ifBlank { target.id }),
            subtitle = stringResource(R.string.work_issues_remove_assignee_body, target.displayName.ifBlank { target.id }),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                TownSecondaryButton(
                    label = stringResource(R.string.work_cancel),
                    modifier = Modifier.weight(1f),
                    onClick = { removeAssigneeTarget = null },
                )
                TownDestructiveButton(
                    label = stringResource(R.string.work_issues_remove_assignee_confirm),
                    modifier = Modifier.weight(1f),
                    onClick = {
                        removeAssigneeTarget = null
                        controller.unassignIssue(item, target.id, unassignedToast)
                    },
                )
            }
        }
    }

    deleteCommentTarget?.let { cm ->
        TownModalSheet(
            onDismissRequest = { deleteCommentTarget = null },
            title = stringResource(R.string.work_issues_delete_comment_title),
            subtitle = stringResource(R.string.work_issues_delete_comment_body, cm.author.displayName.ifBlank { cm.author.id }),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                TownSecondaryButton(
                    label = stringResource(R.string.work_cancel),
                    modifier = Modifier.weight(1f),
                    onClick = { deleteCommentTarget = null },
                )
                TownDestructiveButton(
                    label = stringResource(R.string.work_issues_delete_comment_confirm),
                    modifier = Modifier.weight(1f),
                    onClick = {
                        deleteCommentTarget = null
                        controller.deleteComment(item.id, cm)
                    },
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun WorkTaskExecutionSection(
    detail: WorkItemDetailDto,
    onOpenRoom: (String) -> Unit,
) {
    val colors = TownTheme.colors
    val exec = detail.taskExecution
    val conv = detail.taskConversation
    val runs = detail.taskRuns

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            text = stringResource(R.string.work_issues_task_exec_section),
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
        )
        if (exec != null) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val waiting = exec.status.equals("waiting_for_approval", ignoreCase = true)
                TownBadge(
                    label = stringResource(R.string.work_issues_task_status, exec.status),
                    dotColor = if (waiting) colors.warn else colors.infoDot,
                )
                TownBadge(label = stringResource(R.string.work_issues_task_gen, exec.generation))
                if (exec.desiredControl.isNotBlank() && exec.desiredControl != "none") {
                    TownBadge(
                        label = stringResource(R.string.work_issues_task_control, exec.desiredControl),
                        dotColor = colors.warn,
                    )
                }
            }
        } else if (detail.item?.taskExecution != null) {
            TownBadge(
                label = stringResource(R.string.work_issues_task_status, detail.item.taskExecution.status),
                dotColor = colors.infoDot,
            )
        } else {
            Text(
                text = stringResource(R.string.work_issues_task_exec_empty),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        }

        if (conv != null && (conv.inputs.isNotEmpty() || conv.cards.isNotEmpty())) {
            Text(
                text = stringResource(R.string.work_issues_task_inputs_cards, conv.inputs.size, conv.cards.size),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
            )
            conv.inputs.take(3).forEach { input ->
                Text(
                    text = "${input.author.displayName.ifBlank { input.author.id }}: ${input.body}",
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        if (runs != null) {
            Text(
                text = stringResource(R.string.work_issues_task_runs, runs.activeItems.size, runs.historyItems.size),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
            runs.activeItems.forEach { run ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .background(colors.muted)
                        .clickable(enabled = run.roomId.isNotBlank()) { onOpenRoom(run.roomId) }
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = run.agent.displayName.ifBlank { run.runId },
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                    )
                    TownBadge(
                        label = run.status,
                        dotColor = colors.successDot,
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun WorkIssueTransitionSheet(
    item: WorkItemRecordDto,
    onDismiss: () -> Unit,
    onSelect: (nextState: String, resolution: String?, toastMessage: String) -> Unit,
) {
    val openLbl = stringResource(R.string.work_state_open)
    val inProgLbl = stringResource(R.string.work_state_in_progress)
    val waitingLbl = stringResource(R.string.work_state_waiting)
    val resolvedDoneLbl = stringResource(R.string.work_issues_res_completed)
    val resolvedNotPlannedLbl = stringResource(R.string.work_issues_res_not_planned)

    val toastOpen = stringResource(R.string.work_issues_toast_status_updated, openLbl)
    val toastInProg = stringResource(R.string.work_issues_toast_status_updated, inProgLbl)
    val toastWaiting = stringResource(R.string.work_issues_toast_status_updated, waitingLbl)
    val toastDone = stringResource(R.string.work_issues_toast_status_updated, resolvedDoneLbl)
    val toastNotPlanned = stringResource(R.string.work_issues_toast_status_updated, resolvedNotPlannedLbl)

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.work_issues_transition_sheet_title),
        subtitle = stringResource(
            R.string.work_issues_transition_current,
            workStateLabel(item.state, item.isArchived),
        ),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_work,
                label = openLbl,
                showChevron = false,
                onClick = { onSelect("open", null, toastOpen) },
            )
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_play,
                label = inProgLbl,
                showChevron = false,
                onClick = { onSelect("in_progress", null, toastInProg) },
            )
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_pause,
                label = waitingLbl,
                showChevron = false,
                onClick = { onSelect("waiting", null, toastWaiting) },
            )
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_check,
                label = resolvedDoneLbl,
                showChevron = false,
                onClick = { onSelect("resolved", "completed", toastDone) },
            )
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_close,
                label = resolvedNotPlannedLbl,
                showChevron = false,
                onClick = { onSelect("resolved", "not_planned", toastNotPlanned) },
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun WorkEditIssueSheet(
    item: WorkItemRecordDto,
    busy: Boolean,
    onDismiss: () -> Unit,
    onSubmit: (title: String, description: String, priority: String) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var title by remember(item.id) { mutableStateOf(item.title) }
    var description by remember(item.id) { mutableStateOf(item.description) }
    var priority by remember(item.id) { mutableStateOf(item.priority.ifBlank { "medium" }) }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.work_issues_edit_title, item.number),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TownTextField(
                value = title,
                onValueChange = { title = it },
                label = stringResource(R.string.work_issues_title_label),
                enabled = !busy,
            )
            TownTextField(
                value = description,
                onValueChange = { description = it },
                label = stringResource(R.string.work_issues_desc_label),
                singleLine = false,
                maxLines = 6,
                showClearButton = false,
                enabled = !busy,
            )
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.work_issues_priority_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf("low", "medium", "high", "urgent").forEach { pr ->
                        WorkFilterChip(
                            label = workPriorityLabel(pr),
                            selected = priority == pr,
                            dotColor = workPriorityDotColor(pr),
                            onClick = {
                                haptics?.tick()
                                priority = pr
                            },
                        )
                    }
                }
            }
            TownPrimaryButton(
                label = stringResource(R.string.work_issues_save_changes),
                enabled = title.isNotBlank() && !busy,
                loading = busy,
                modifier = Modifier.fillMaxWidth(),
                onClick = { onSubmit(title.trim(), description.trim(), priority) },
            )
        }
    }
}

// --- Shared Work UI Primitives ---

@Composable
internal fun WorkFilterChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    dotColor: Color? = null,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(8.dp)
    val bg = if (selected) colors.ink else colors.muted
    val fg = if (selected) colors.onPrimary else colors.inkSecondary

    Box(
        modifier = modifier
            .heightIn(min = 38.dp)
            .clip(shape)
            .background(bg)
            .clickable(role = Role.Tab, onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 7.dp),
        contentAlignment = Alignment.Center,
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            if (dotColor != null) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(if (selected) colors.onPrimary else dotColor),
                )
            }
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(
                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                ),
                color = fg,
                maxLines = 1,
            )
        }
    }
}

@Composable
internal fun WorkActorChip(
    actor: ActorDto,
    selected: Boolean,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(8.dp)
    val bg = if (selected) colors.ink else colors.muted
    val fg = if (selected) colors.onPrimary else colors.ink

    Row(
        modifier = Modifier
            .heightIn(min = 38.dp)
            .clip(shape)
            .background(bg)
            .clickable(role = Role.Checkbox, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        TownActorAvatar(
            actor = ActorRefDto(
                id = actor.id,
                tenantId = actor.tenantId,
                kind = actor.kind,
                displayName = actor.displayName,
            ),
            actorAvatars = actorAvatars,
            size = 18.dp,
            cornerRadius = 4.dp,
            cutoutColor = bg,
        )
        Text(
            text = actor.displayName.ifBlank { actor.id },
            style = TownTheme.typography.badge.copy(
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            ),
            color = fg,
            maxLines = 1,
        )
    }
}

@Composable
internal fun WorkCompactPrimaryPill(
    label: String,
    iconRes: Int,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(9.dp)
    Row(
        modifier = modifier
            .heightIn(min = 38.dp)
            .clip(shape)
            .background(colors.ink)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        TownIcon(
            resId = iconRes,
            contentDescription = null,
            size = 14.dp,
            tint = colors.onPrimary,
        )
        Text(
            text = label,
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
            color = colors.onPrimary,
            maxLines = 1,
        )
    }
}

@Composable
internal fun WorkInlineBanner(
    text: String,
    isError: Boolean,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val bg = if (isError) colors.dangerSoft else colors.warnSoft
    val fg = if (isError) colors.danger else colors.warnText

    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(bg)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = text,
            style = TownTheme.typography.meta,
            color = fg,
            modifier = Modifier.weight(1f),
        )
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            Text(
                text = actionLabel,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = fg,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable(role = Role.Button, onClick = onAction)
                    .padding(horizontal = 6.dp, vertical = 4.dp),
            )
        }
    }
}

@Composable
internal fun WorkInlineActionText(
    label: String,
    onClick: () -> Unit,
    color: Color = TownTheme.colors.ink,
) {
    Text(
        text = label,
        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
        color = color,
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 4.dp),
    )
}

@Composable
private fun issueFilterLabel(filter: WorkIssueFilter): String = when (filter) {
    WorkIssueFilter.ACTIVE -> stringResource(R.string.work_filter_active)
    WorkIssueFilter.MINE -> stringResource(R.string.work_filter_mine)
    WorkIssueFilter.OPEN -> stringResource(R.string.work_filter_open)
    WorkIssueFilter.IN_PROGRESS -> stringResource(R.string.work_filter_in_progress)
    WorkIssueFilter.WAITING -> stringResource(R.string.work_filter_waiting)
    WorkIssueFilter.RESOLVED -> stringResource(R.string.work_filter_resolved)
    WorkIssueFilter.ARCHIVED -> stringResource(R.string.work_filter_archived)
}

@Composable
private fun workKindLabel(kind: String): String =
    if (kind.equals("task", ignoreCase = true)) {
        stringResource(R.string.work_kind_task)
    } else {
        stringResource(R.string.work_kind_issue)
    }

@Composable
private fun workPriorityLabel(priority: String): String = when (priority.lowercase()) {
    "low" -> stringResource(R.string.work_priority_low)
    "high" -> stringResource(R.string.work_priority_high)
    "urgent" -> stringResource(R.string.work_priority_urgent)
    else -> stringResource(R.string.work_priority_medium)
}

@Composable
private fun workPriorityDotColor(priority: String): Color {
    val colors = TownTheme.colors
    return when (priority.lowercase()) {
        "urgent" -> colors.dangerDot
        "high" -> colors.warn
        "medium" -> colors.infoDot
        else -> colors.inkSubtle
    }
}

@Composable
private fun workStateLabel(state: String, archived: Boolean): String {
    if (archived) return stringResource(R.string.work_state_archived)
    return when (state.lowercase()) {
        "in_progress" -> stringResource(R.string.work_state_in_progress)
        "waiting" -> stringResource(R.string.work_state_waiting)
        "resolved" -> stringResource(R.string.work_state_resolved)
        else -> stringResource(R.string.work_state_open)
    }
}

@Composable
private fun workStateDotColor(state: String, archived: Boolean): Color {
    val colors = TownTheme.colors
    if (archived) return colors.inkSubtle
    return when (state.lowercase()) {
        "in_progress" -> colors.infoDot
        "waiting" -> colors.warn
        "resolved" -> colors.successDot
        else -> colors.inkMuted
    }
}

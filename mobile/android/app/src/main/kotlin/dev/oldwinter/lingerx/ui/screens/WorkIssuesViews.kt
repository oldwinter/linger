package dev.oldwinter.lingerx.ui.screens

import dev.oldwinter.lingerx.core.MessageSource
import dev.oldwinter.lingerx.core.source
import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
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
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownFilterChip
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownSolidDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.TownToastBar
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.delay

private sealed interface IssueDetailSubMode {
    data object Detail : IssueDetailSubMode
    data object Transition : IssueDetailSubMode
    data object Edit : IssueDetailSubMode
    data object Assign : IssueDetailSubMode
    data class ConfirmRemoveAssignee(val actor: ActorRefDto) : IssueDetailSubMode
    data class ConfirmDeleteComment(val comment: WorkItemCommentDto) : IssueDetailSubMode
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WorkIssuesSegment(
    onSource: (MessageSource) -> Unit,
    ui: WorkUiState,
    controller: WorkController,
    availableActors: List<ActorDto>,
    availableRooms: List<RoomListItemDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    currentActorId: String? = "",
    onOpenRoom: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var showCreateSheet by remember { mutableStateOf(false) }

    val resolvedActorId = currentActorId.orEmpty().trim()
    val mergedAvatars = remember(actorAvatars, ui.issueAvatars, ui.detail?.actorAvatars) {
        actorAvatars + ui.issueAvatars + ui.detail?.actorAvatars.orEmpty()
    }
    val filtered = remember(ui.issues, ui.issueFilter, resolvedActorId) {
        WorkIssueFilterEngine.filter(ui.issues, ui.issueFilter, resolvedActorId.ifBlank { null })
    }
    val justNowLabel = stringResource(R.string.common_just_now)
    val toastArchived = stringResource(R.string.work_issues_toast_archived)
    val toastUnarchived = stringResource(R.string.work_issues_toast_unarchived)
    val undoLabel = stringResource(R.string.common_undo)

    LaunchedEffect(ui.pendingArchiveUndo?.id, ui.pendingArchiveUndo?.version) {
        if (ui.pendingArchiveUndo != null) {
            delay(5_000L)
            controller.dismissArchiveUndo()
        }
    }

    Box(modifier = modifier.fillMaxSize()) {
        Column(modifier = Modifier.fillMaxSize()) {
            // Filter chips + compact "+ New" CTA (all >= 44dp hit targets)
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
                    WorkIssueFilter.entries.forEach { f ->
                        TownFilterChip(
                            label = issueFilterLabel(f),
                            selected = ui.issueFilter == f,
                            onClick = { controller.setIssueFilter(f) },
                        )
                    }
                }
                TownCompactButton(
                    label = stringResource(R.string.work_issues_new_short),
                    primary = true,
                    leadingIconRes = R.drawable.ic_town_plus,
                    onClick = {
                        controller.clearIssueCreateError()
                        showCreateSheet = true
                    },
                )
            }

            if (!ui.issuesError.isNullOrBlank()) {
                TownNoticeBanner(
                    message = ui.issuesError,
                    isError = true,
                    actionLabel = stringResource(R.string.common_retry),
                    onAction = { controller.refreshIssues() },
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                )
            }

            TownHairline(color = colors.borderHairline)

            PullToRefreshBox(
                isRefreshing = ui.issuesLoading && ui.issuesLoaded,
                onRefresh = { controller.refreshIssues() },
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                if (ui.issuesLoading && !ui.issuesLoaded) {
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
                            iconRes = R.drawable.ic_town_work,
                            title = stringResource(R.string.work_issues_empty_title),
                            subtitle = if (ui.issues.isEmpty()) {
                                stringResource(R.string.work_issues_empty_all)
                            } else {
                                stringResource(R.string.work_issues_empty_filtered)
                            },
                            actionLabel = stringResource(R.string.work_issues_new_btn),
                            onAction = {
                                controller.clearIssueCreateError()
                                showCreateSheet = true
                            },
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
        }

        // Floating Undo toast when archiving an issue (visible after closing detail sheet)
        val pendingUndo = ui.pendingArchiveUndo
        if (pendingUndo != null && ui.selectedIssueId == null) {
            TownToastBar(
                message = toastArchived,
                actionLabel = undoLabel,
                onAction = {
                    controller.toggleArchiveIssue(
                        item = pendingUndo,
                        successToast = toastUnarchived,
                    )
                },
                onDismiss = { controller.dismissArchiveUndo() },
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .padding(horizontal = 16.dp, vertical = 12.dp),
            )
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
            onSource = onSource,
            detail = openDetail,
            loading = ui.detailLoading,
            actionBusy = ui.detailActionBusy,
            commentBusy = ui.commentBusy,
            error = ui.detailError,
            pendingArchiveUndo = ui.pendingArchiveUndo,
            currentActorId = resolvedActorId,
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
        // Top metadata strip with bounded left group so timestamp never clips or overflows
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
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
                    overflow = TextOverflow.Ellipsis,
                )
                TownBadge(
                    label = workStateLabel(item.state, item.isArchived),
                    dotColor = workStateDotColor(item.state, item.isArchived),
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

        // Title
        Text(
            text = item.title,
            style = TownTheme.typography.rowTitle,
            color = colors.ink,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )

        // Localized execution status badge on its own clean line so top metadata never overflows
        if (item.taskExecution != null) {
            val execStatus = item.taskExecution.status
            val waitingApproval = execStatus.equals("waiting_for_approval", ignoreCase = true)
            TownBadge(
                label = stringResource(R.string.work_issues_exec_badge, workExecStatusLabel(execStatus)),
                dotColor = if (waitingApproval) colors.warn else colors.infoDot,
            )
        }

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
                .imePadding()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!error.isNullOrBlank()) {
                TownNoticeBanner(message = error, isError = true)
            }

            // Kind selector
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
                        val selected = priority == pr
                        TownFilterChip(
                            label = workPriorityLabel(pr),
                            selected = selected,
                            dotColor = workPriorityDotColor(pr, onPrimary = selected),
                            onClick = { priority = pr },
                        )
                    }
                }
            }

            // Assignees picker
            if (availableActors.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = stringResource(R.string.work_issues_source_room_optional),
                        style = TownTheme.typography.eyebrow,
                        color = colors.inkMuted,
                    )
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        TownFilterChip(
                            label = stringResource(R.string.work_issues_room_none),
                            selected = originRoomId.isEmpty(),
                            onClick = { originRoomId = "" },
                        )
                        nonThreadRooms.forEach { rm ->
                            TownFilterChip(
                                label = rm.name,
                                selected = originRoomId == rm.id,
                                onClick = { originRoomId = rm.id },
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
    onSource: (MessageSource) -> Unit,
    detail: WorkItemDetailDto,
    loading: Boolean,
    actionBusy: Boolean,
    commentBusy: Boolean,
    error: String?,
    pendingArchiveUndo: WorkItemRecordDto?,
    currentActorId: String,
    availableActors: List<ActorDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    controller: WorkController,
    onDismiss: () -> Unit,
    onOpenRoom: (String) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val item = detail.item ?: return

    var subMode by remember(item.id) { mutableStateOf<IssueDetailSubMode>(IssueDetailSubMode.Detail) }
    var commentDraft by remember(item.id) { mutableStateOf("") }
    var editingCommentId by remember(item.id) { mutableStateOf<String?>(null) }
    var editingCommentBody by remember(item.id) { mutableStateOf("") }

    val justNowLabel = stringResource(R.string.common_just_now)
    val toastArchived = stringResource(R.string.work_issues_toast_archived)
    val toastUnarchived = stringResource(R.string.work_issues_toast_unarchived)
    val undoLabel = stringResource(R.string.common_undo)
    val toastSaved = stringResource(R.string.work_issues_toast_saved)
    val toastAssigned = stringResource(R.string.work_issues_toast_assigned)
    val toastUnassigned = stringResource(R.string.work_issues_toast_unassigned)
    val toastStatusInProgress = stringResource(
        R.string.work_issues_toast_status_updated,
        stringResource(R.string.work_state_in_progress),
    )

    val headerTitle = when (val mode = subMode) {
        IssueDetailSubMode.Detail -> stringResource(R.string.work_issues_detail_title, item.number)
        IssueDetailSubMode.Transition -> stringResource(R.string.work_issues_transition_sheet_title)
        IssueDetailSubMode.Edit -> stringResource(R.string.work_issues_edit_title, item.number)
        IssueDetailSubMode.Assign -> stringResource(R.string.work_issues_assign_sheet_title)
        is IssueDetailSubMode.ConfirmRemoveAssignee -> stringResource(
            R.string.work_issues_remove_assignee_title,
            mode.actor.displayName.ifBlank { mode.actor.id },
        )
        is IssueDetailSubMode.ConfirmDeleteComment -> stringResource(R.string.work_issues_delete_comment_title)
    }
    val headerSubtitle: String? = when (subMode) {
        IssueDetailSubMode.Detail -> workKindLabel(item.kind)
        IssueDetailSubMode.Transition -> stringResource(
            R.string.work_issues_transition_current,
            workStateLabel(item.state, item.isArchived),
        )
        else -> null
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        contentPadding = PaddingValues(0.dp),
    ) {
        BackHandler(enabled = subMode != IssueDetailSubMode.Detail) {
            subMode = IssueDetailSubMode.Detail
        }

        // Unified single-sheet header: compact inline Back button for sub-modes, zero nested scrims
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(
                    start = if (subMode == IssueDetailSubMode.Detail) 20.dp else 8.dp,
                    end = 8.dp,
                    top = 4.dp,
                    bottom = 8.dp,
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (subMode != IssueDetailSubMode.Detail) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_back,
                    contentDescription = stringResource(R.string.common_back),
                    onClick = {
                        haptics?.tick()
                        subMode = IssueDetailSubMode.Detail
                    },
                )
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = headerTitle,
                    style = TownTheme.typography.subScreenTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (!headerSubtitle.isNullOrBlank()) {
                    Text(
                        text = headerSubtitle,
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (subMode == IssueDetailSubMode.Detail) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.work_sync_a11y),
                    onClick = {
                        haptics?.tick()
                        controller.refreshIssueDetail(item.id, kindHint = item.kind)
                    },
                )
            }
        }
        TownHairline(color = colors.borderHairline)

        when (val mode = subMode) {
            IssueDetailSubMode.Detail -> {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false)
                        .imePadding()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 20.dp, vertical = 14.dp),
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
                        TownNoticeBanner(
                            message = error,
                            isError = true,
                            onDismiss = { controller.clearDetailError() },
                        )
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
                                loading = actionBusy,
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
                            onClick = { subMode = IssueDetailSubMode.Transition },
                        )
                        TownSecondaryButton(
                            label = stringResource(R.string.work_edit),
                            enabled = !actionBusy,
                            onClick = { subMode = IssueDetailSubMode.Edit },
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
                                    undoLabel = if (item.isArchived) "" else undoLabel,
                                    undoSuccessToast = toastUnarchived,
                                )
                            },
                        )
                        if (!item.originMessageId.isNullOrBlank()) {
                            TownSecondaryButton(stringResource(R.string.graphite_source), { onSource(item.source()) })
                        }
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
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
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
                                onClick = { subMode = IssueDetailSubMode.Assign },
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
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                item.assignees.forEach { a ->
                                    // 44dp outer accessible hit zone wrapping a crisp 32dp assignee pill
                                    Box(
                                        modifier = Modifier
                                            .heightIn(min = TownTheme.spacing.touchTarget)
                                            .clip(TownTheme.shapes.control)
                                            .clickable(enabled = !actionBusy, role = Role.Button) {
                                                haptics?.tick()
                                                subMode = IssueDetailSubMode.ConfirmRemoveAssignee(a.actor)
                                            },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .height(32.dp)
                                                .clip(TownTheme.shapes.control)
                                                .background(colors.muted)
                                                .border(0.5.dp, colors.borderHairline, TownTheme.shapes.control)
                                                .padding(horizontal = 8.dp),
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
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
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
                                val canModifyComment = currentActorId.isNotBlank() && cm.author.id == currentActorId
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
                                            modifier = Modifier.weight(1f),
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
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                            val ts = formatCompactTimestamp(
                                                cm.updatedAt.ifBlank { cm.createdAt },
                                                justNowLabel = justNowLabel,
                                            )
                                            if (ts.isNotBlank()) {
                                                Text(
                                                    text = ts,
                                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                                    color = colors.inkSubtle,
                                                    maxLines = 1,
                                                )
                                            }
                                        }
                                        if (canModifyComment) {
                                            Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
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
                                                    onClick = { subMode = IssueDetailSubMode.ConfirmDeleteComment(cm) },
                                                )
                                            }
                                        }
                                    }

                                    if (canModifyComment && editingCommentId == cm.id) {
                                        TownTextField(
                                            value = editingCommentBody,
                                            onValueChange = { editingCommentBody = it },
                                            singleLine = false,
                                            maxLines = 4,
                                            showClearButton = false,
                                            enabled = !commentBusy,
                                        )
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            TownSecondaryButton(
                                                label = stringResource(R.string.work_cancel),
                                                enabled = !commentBusy,
                                                modifier = Modifier.weight(1f),
                                                onClick = { editingCommentId = null },
                                            )
                                            TownPrimaryButton(
                                                label = stringResource(R.string.work_save),
                                                enabled = editingCommentBody.isNotBlank() && !commentBusy,
                                                loading = commentBusy,
                                                modifier = Modifier.weight(1f),
                                                onClick = {
                                                    controller.updateComment(item.id, cm, editingCommentBody) {
                                                        editingCommentId = null
                                                        editingCommentBody = ""
                                                    }
                                                },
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

                        // Comment composer (bound strictly to commentBusy, unaffected by archive/assign/transition)
                        TownTextField(
                            value = commentDraft,
                            onValueChange = { commentDraft = it },
                            placeholder = stringResource(R.string.work_issues_comment_placeholder),
                            singleLine = false,
                            maxLines = 4,
                            showClearButton = false,
                            enabled = !commentBusy,
                        )
                        TownPrimaryButton(
                            label = stringResource(R.string.work_issues_send_comment),
                            enabled = commentDraft.isNotBlank() && !commentBusy,
                            loading = commentBusy,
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
                                            workActivityKindLabel(act.kind),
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
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Text(
                                            text = "· $line",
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

                // Inline Undo toast pinned inside the detail sheet window when user archives from here
                if (pendingArchiveUndo != null && pendingArchiveUndo.id == item.id) {
                    TownToastBar(
                        message = toastArchived,
                        actionLabel = undoLabel,
                        onAction = {
                            controller.toggleArchiveIssue(
                                item = pendingArchiveUndo,
                                successToast = toastUnarchived,
                            )
                        },
                        onDismiss = { controller.dismissArchiveUndo() },
                        modifier = Modifier.padding(horizontal = 20.dp, vertical = 10.dp),
                    )
                }
            }

            IssueDetailSubMode.Transition -> {
                WorkIssueTransitionContent(
                    item = item,
                    busy = actionBusy,
                    onSelect = { nextState, resolution, label ->
                        subMode = IssueDetailSubMode.Detail
                        controller.transitionIssue(
                            item = item,
                            nextState = nextState,
                            resolution = resolution,
                            successToast = label,
                        )
                    },
                    modifier = Modifier.weight(1f, fill = false),
                )
            }

            IssueDetailSubMode.Edit -> {
                WorkEditIssueContent(
                    item = item,
                    busy = actionBusy,
                    onCancel = { subMode = IssueDetailSubMode.Detail },
                    onSubmit = { title, desc, priority ->
                        controller.updateIssue(
                            item = item,
                            title = title,
                            description = desc,
                            priority = priority,
                            successToast = toastSaved,
                            onSuccess = { subMode = IssueDetailSubMode.Detail },
                        )
                    },
                    modifier = Modifier.weight(1f, fill = false),
                )
            }

            IssueDetailSubMode.Assign -> {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 20.dp, vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (availableActors.isEmpty()) {
                        Text(
                            text = stringResource(R.string.work_issues_no_actors),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                        )
                    } else {
                        availableActors.forEach { actor ->
                            val isAssigned = item.assignees.any { it.actor.id == actor.id }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 52.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(colors.canvas)
                                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                                    .clickable(enabled = !actionBusy, role = Role.Button) {
                                        haptics?.tick()
                                        if (isAssigned) {
                                            subMode = IssueDetailSubMode.ConfirmRemoveAssignee(
                                                ActorRefDto(
                                                    id = actor.id,
                                                    tenantId = actor.tenantId,
                                                    kind = actor.kind,
                                                    displayName = actor.displayName,
                                                ),
                                            )
                                        } else {
                                            subMode = IssueDetailSubMode.Detail
                                            controller.assignIssue(item, actor, toastAssigned)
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

            is IssueDetailSubMode.ConfirmRemoveAssignee -> {
                val target = mode.actor
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Text(
                        text = stringResource(
                            R.string.work_issues_remove_assignee_body,
                            target.displayName.ifBlank { target.id },
                        ),
                        style = TownTheme.typography.body,
                        color = colors.inkMuted,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        TownSecondaryButton(
                            label = stringResource(R.string.work_cancel),
                            enabled = !actionBusy,
                            modifier = Modifier.weight(1f),
                            onClick = { subMode = IssueDetailSubMode.Detail },
                        )
                        TownSolidDestructiveButton(
                            label = stringResource(R.string.work_issues_remove_assignee_confirm),
                            loading = actionBusy,
                            enabled = !actionBusy,
                            modifier = Modifier.weight(1f),
                            onClick = {
                                subMode = IssueDetailSubMode.Detail
                                controller.unassignIssue(item, target.id, toastUnassigned)
                            },
                        )
                    }
                }
            }

            is IssueDetailSubMode.ConfirmDeleteComment -> {
                val cm = mode.comment
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Text(
                        text = stringResource(
                            R.string.work_issues_delete_comment_body,
                            cm.author.displayName.ifBlank { cm.author.id },
                        ),
                        style = TownTheme.typography.body,
                        color = colors.inkMuted,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        TownSecondaryButton(
                            label = stringResource(R.string.work_cancel),
                            enabled = !commentBusy,
                            modifier = Modifier.weight(1f),
                            onClick = { subMode = IssueDetailSubMode.Detail },
                        )
                        TownSolidDestructiveButton(
                            label = stringResource(R.string.work_issues_delete_comment_confirm),
                            loading = commentBusy,
                            enabled = !commentBusy,
                            modifier = Modifier.weight(1f),
                            onClick = {
                                controller.deleteComment(item.id, cm) {
                                    subMode = IssueDetailSubMode.Detail
                                }
                            },
                        )
                    }
                }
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
                    label = stringResource(R.string.work_issues_task_status, workExecStatusLabel(exec.status)),
                    dotColor = if (waiting) colors.warn else colors.infoDot,
                )
                TownBadge(label = stringResource(R.string.work_issues_task_gen, exec.generation))
                if (exec.desiredControl.isNotBlank() && !exec.desiredControl.equals("none", ignoreCase = true)) {
                    TownBadge(
                        label = stringResource(
                            R.string.work_issues_task_control,
                            workControlLabel(exec.desiredControl),
                        ),
                        dotColor = colors.warn,
                    )
                }
            }
        } else if (detail.item?.taskExecution != null) {
            val status = detail.item.taskExecution.status
            val waiting = status.equals("waiting_for_approval", ignoreCase = true)
            TownBadge(
                label = stringResource(R.string.work_issues_task_status, workExecStatusLabel(status)),
                dotColor = if (waiting) colors.warn else colors.infoDot,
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
                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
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
                style = TownTheme.typography.meta.tabular(),
                color = colors.inkMuted,
            )
            runs.activeItems.forEach { run ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = TownTheme.spacing.touchTarget)
                        .clip(RoundedCornerShape(8.dp))
                        .background(colors.muted)
                        .clickable(enabled = run.roomId.isNotBlank(), role = Role.Button) {
                            onOpenRoom(run.roomId)
                        }
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = run.agent.displayName.ifBlank { run.runId },
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    TownBadge(
                        label = workExecStatusLabel(run.status),
                        dotColor = if (run.status.equals("waiting_for_approval", ignoreCase = true)) {
                            colors.warn
                        } else {
                            colors.successDot
                        },
                    )
                }
            }
        }
    }
}

private data class TransitionOptionSpec(
    val state: String,
    val resolution: String?,
    val label: String,
    val toastMessage: String,
)

@Composable
private fun WorkIssueTransitionContent(
    item: WorkItemRecordDto,
    busy: Boolean,
    onSelect: (nextState: String, resolution: String?, toastMessage: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    val openLbl = stringResource(R.string.work_state_open)
    val inProgLbl = stringResource(R.string.work_state_in_progress)
    val waitingLbl = stringResource(R.string.work_state_waiting)
    val resolvedDoneLbl = stringResource(R.string.work_issues_res_completed)
    val resolvedNotPlannedLbl = stringResource(R.string.work_issues_res_not_planned)

    val options = listOf(
        TransitionOptionSpec(
            state = "open",
            resolution = null,
            label = openLbl,
            toastMessage = stringResource(R.string.work_issues_toast_status_updated, openLbl),
        ),
        TransitionOptionSpec(
            state = "in_progress",
            resolution = null,
            label = inProgLbl,
            toastMessage = stringResource(R.string.work_issues_toast_status_updated, inProgLbl),
        ),
        TransitionOptionSpec(
            state = "waiting",
            resolution = null,
            label = waitingLbl,
            toastMessage = stringResource(R.string.work_issues_toast_status_updated, waitingLbl),
        ),
        TransitionOptionSpec(
            state = "resolved",
            resolution = "completed",
            label = resolvedDoneLbl,
            toastMessage = stringResource(R.string.work_issues_toast_status_updated, resolvedDoneLbl),
        ),
        TransitionOptionSpec(
            state = "resolved",
            resolution = "not_planned",
            label = resolvedNotPlannedLbl,
            toastMessage = stringResource(R.string.work_issues_toast_status_updated, resolvedNotPlannedLbl),
        ),
    )

    Column(
        modifier = modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(vertical = 6.dp),
    ) {
        options.forEachIndexed { idx, opt ->
            val isCurrent = if (opt.state != "resolved") {
                item.state.equals(opt.state, ignoreCase = true)
            } else if (!item.state.equals("resolved", ignoreCase = true)) {
                false
            } else {
                val res = item.resolution.orEmpty().lowercase()
                if (opt.resolution == "not_planned") {
                    res == "not_planned"
                } else {
                    res != "not_planned"
                }
            }
            val dotColor = workStateDotColor(opt.state, archived = false)

            if (idx > 0) TownHairline(startInset = 44.dp)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 52.dp)
                    .background(if (isCurrent) colors.muted.copy(alpha = 0.55f) else Color.Transparent)
                    .clickable(
                        enabled = !isCurrent && !busy,
                        role = Role.RadioButton,
                        onClick = {
                            haptics?.tick()
                            onSelect(opt.state, opt.resolution, opt.toastMessage)
                        },
                    )
                    .padding(horizontal = 20.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(12.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(dotColor),
                    )
                }
                Text(
                    text = opt.label,
                    style = TownTheme.typography.rowTitle.copy(
                        fontWeight = if (isCurrent) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = if (isCurrent) colors.inkMuted else colors.ink,
                    modifier = Modifier.weight(1f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (isCurrent) {
                    TownBadge(label = stringResource(R.string.work_issues_transition_current_tag))
                    TownIcon(
                        resId = R.drawable.ic_town_check,
                        contentDescription = null,
                        size = 16.dp,
                        tint = colors.inkMuted,
                    )
                }
            }
        }
    }
}

@Composable
private fun WorkEditIssueContent(
    item: WorkItemRecordDto,
    busy: Boolean,
    onCancel: () -> Unit,
    onSubmit: (title: String, description: String, priority: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var title by remember(item.id) { mutableStateOf(item.title) }
    var description by remember(item.id) { mutableStateOf(item.description) }
    var priority by remember(item.id) { mutableStateOf(item.priority.ifBlank { "medium" }) }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .imePadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 14.dp),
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
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
                    val selected = priority == pr
                    TownFilterChip(
                        label = workPriorityLabel(pr),
                        selected = selected,
                        dotColor = workPriorityDotColor(pr, onPrimary = selected),
                        onClick = { priority = pr },
                    )
                }
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            TownSecondaryButton(
                label = stringResource(R.string.work_cancel),
                enabled = !busy,
                modifier = Modifier.weight(1f),
                onClick = onCancel,
            )
            TownPrimaryButton(
                label = stringResource(R.string.work_issues_save_changes),
                enabled = title.isNotBlank() && !busy,
                loading = busy,
                modifier = Modifier.weight(1f),
                onClick = { onSubmit(title.trim(), description.trim(), priority) },
            )
        }
    }
}

// --- Shared Work UI Primitives (>= 44dp accessible hit targets) ---

@Composable
internal fun WorkActorChip(
    actor: ActorDto,
    selected: Boolean,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val shape = TownTheme.shapes.control
    val bg = if (selected) colors.ink else colors.muted
    val fg = if (selected) colors.onPrimary else colors.ink

    Box(
        modifier = Modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(shape)
            .clickable(role = Role.Checkbox) {
                haptics?.tick()
                onClick()
            },
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .height(32.dp)
                .clip(shape)
                .background(bg)
                .padding(horizontal = 10.dp),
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
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun WorkInlineActionText(
    label: String,
    onClick: () -> Unit,
    color: Color = TownTheme.colors.ink,
    modifier: Modifier = Modifier,
) {
    val haptics = TownTheme.haptics
    Box(
        modifier = modifier
            .defaultMinSize(
                minWidth = TownTheme.spacing.touchTarget,
                minHeight = TownTheme.spacing.touchTarget,
            )
            .clip(RoundedCornerShape(8.dp))
            .clickable(role = Role.Button) {
                haptics?.tick()
                onClick()
            }
            .padding(horizontal = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
            color = color,
            maxLines = 1,
        )
    }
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
private fun workPriorityDotColor(priority: String, onPrimary: Boolean = false): Color {
    val colors = TownTheme.colors
    if (onPrimary) {
        return when (priority.lowercase()) {
            "urgent" -> colors.onPrimaryDangerDot
            "high" -> colors.onPrimaryWarnDot
            "medium" -> colors.onPrimaryInfoDot
            else -> colors.onPrimary.copy(alpha = 0.65f)
        }
    }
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

@Composable
private fun workExecStatusLabel(raw: String): String = when (raw.trim().lowercase()) {
    "running", "working", "executing" -> stringResource(R.string.work_exec_status_running)
    "waiting_for_approval" -> stringResource(R.string.work_exec_status_waiting_approval)
    "waiting", "blocked" -> stringResource(R.string.work_exec_status_waiting)
    "pending", "queued" -> stringResource(R.string.work_exec_status_pending)
    "idle" -> stringResource(R.string.work_exec_status_idle)
    "paused" -> stringResource(R.string.work_exec_status_paused)
    "completed", "succeeded", "done", "reported" -> stringResource(R.string.work_exec_status_completed)
    "failed", "error" -> stringResource(R.string.work_exec_status_failed)
    "canceled", "cancelled", "aborted", "stopped" -> stringResource(R.string.work_exec_status_canceled)
    else -> raw.replace('_', ' ')
}

@Composable
private fun workControlLabel(raw: String): String = when (raw.trim().lowercase()) {
    "run" -> stringResource(R.string.work_control_run)
    "pause" -> stringResource(R.string.work_control_pause)
    "stop" -> stringResource(R.string.work_control_stop)
    "cancel" -> stringResource(R.string.work_control_cancel)
    "resume" -> stringResource(R.string.work_control_resume)
    "none" -> stringResource(R.string.work_control_none)
    else -> raw.replace('_', ' ')
}

@Composable
private fun workActivityKindLabel(kind: String): String = when (kind.trim().lowercase()) {
    "created" -> stringResource(R.string.work_activity_created)
    "metadata_updated" -> stringResource(R.string.work_activity_metadata_updated)
    "state_transitioned", "state_transition" -> stringResource(R.string.work_activity_state_transitioned)
    "archived" -> stringResource(R.string.work_activity_archived)
    "unarchived" -> stringResource(R.string.work_activity_unarchived)
    "assignment_added" -> stringResource(R.string.work_activity_assignment_added)
    "assignment_removed" -> stringResource(R.string.work_activity_assignment_removed)
    "access_grant_added" -> stringResource(R.string.work_activity_access_grant_added)
    "access_grant_removed" -> stringResource(R.string.work_activity_access_grant_removed)
    "comment_edited" -> stringResource(R.string.work_activity_comment_edited)
    "comment_deleted" -> stringResource(R.string.work_activity_comment_deleted)
    "work_room_created" -> stringResource(R.string.work_activity_work_room_created)
    "execution_control_requested" -> stringResource(R.string.work_activity_execution_control_requested)
    "task_recovery_decision" -> stringResource(R.string.work_activity_task_recovery_decision)
    "mandate_recorded" -> stringResource(R.string.work_activity_mandate_recorded)
    else -> kind.replace('_', ' ')
}

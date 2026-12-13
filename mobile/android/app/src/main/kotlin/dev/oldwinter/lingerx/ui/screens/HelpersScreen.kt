package dev.oldwinter.lingerx.ui.screens

import androidx.compose.animation.AnimatedVisibility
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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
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
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.HelperDto
import dev.oldwinter.lingerx.core.HelperKind
import dev.oldwinter.lingerx.core.HelpersController
import dev.oldwinter.lingerx.core.HelpersOrganizer
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.ui.components.AvatarPresence
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Novice-facing My Helpers overview screen grouped exclusively by the three
 * user purposes (Get something done / Ongoing help / Ask anytime) plus an entry
 * into Archived helpers. Preserves multi-computer host switching, Light/Dark
 * Town theme, narrow-screen responsiveness, and offline read-only cache cues.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HelpersScreen(
    hostName: String,
    online: Boolean,
    controller: HelpersController,
    onBack: () -> Unit,
    onOpenHelper: (helperId: String) -> Unit,
    onOpenArchived: () -> Unit,
    onOpenHostSwitcher: () -> Unit,
    modifier: Modifier = Modifier,
    selectedHelperId: String? = null,
    showBackButton: Boolean = true,
) {
    val ui by controller.state.collectAsState()
    val colors = TownTheme.colors
    val adaptive = TownTheme.adaptive
    val focusManager = LocalFocusManager.current

    var searchOpen by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }
    var showCreateSheet by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        controller.loadHelpers(refresh = false)
    }

    val grouped = remember(ui.scope.helpers, searchQuery) {
        HelpersOrganizer.partitionAndFilter(ui.scope.helpers, searchQuery)
    }
    val totalArchived = remember(ui.scope.helpers) {
        ui.scope.helpers.count { it.isArchived }
    }
    val pullState = rememberPullToRefreshState()

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        // Top header bar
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
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = stringResource(R.string.helpers_title),
                    style = TownTheme.typography.rootHeader,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (hostName.isNotBlank()) {
                    Row(
                        modifier = Modifier
                            .clip(TownTheme.shapes.badge)
                            .clickable(role = Role.Button, onClick = onOpenHostSwitcher)
                            .padding(vertical = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(6.dp)
                                .clip(CircleShape)
                                .background(if (online && !ui.scope.offline) colors.successDot else colors.warn),
                        )
                        Text(
                            text = hostName,
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_search,
                contentDescription = stringResource(R.string.helpers_search_a11y),
                onClick = {
                    searchOpen = !searchOpen
                    if (!searchOpen) {
                        searchQuery = ""
                        focusManager.clearFocus()
                    }
                },
                containerColor = if (searchOpen) colors.muted else colors.canvas,
            )
            TownCompactButton(
                label = stringResource(R.string.helpers_new_short),
                leadingIconRes = R.drawable.ic_town_plus,
                primary = true,
                onClick = {
                    controller.clearPreviews()
                    showCreateSheet = true
                },
            )
        }

        AnimatedVisibility(visible = searchOpen) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = adaptive.pageHorizontalPadding)
                    .padding(bottom = 10.dp),
            ) {
                TownTextField(
                    value = searchQuery,
                    onValueChange = { searchQuery = it },
                    placeholder = stringResource(R.string.helpers_search_placeholder),
                    leadingIconRes = R.drawable.ic_town_search,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    keyboardActions = KeyboardActions(onSearch = { focusManager.clearFocus() }),
                )
            }
        }

        TownHairline(color = colors.borderHairline)

        PullToRefreshBox(
            isRefreshing = ui.refreshing,
            onRefresh = { controller.loadHelpers(refresh = true) },
            state = pullState,
            indicator = {
                PullToRefreshDefaults.Indicator(
                    state = pullState,
                    isRefreshing = ui.refreshing,
                    modifier = Modifier.align(Alignment.TopCenter),
                    containerColor = colors.surfaceElevated,
                    color = colors.ink,
                )
            },
            modifier = Modifier.weight(1f),
        ) {
            TownReadableContainer {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(
                        horizontal = adaptive.pageHorizontalPadding,
                        vertical = 12.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    if (ui.scope.offline || !online) {
                        item(key = "offline_banner") {
                            TownNoticeBanner(
                                message = stringResource(R.string.helpers_offline_banner),
                                isError = false,
                                isWarning = true,
                            )
                        }
                    }

                    if (!ui.error.isNullOrBlank()) {
                        item(key = "error_banner") {
                            TownNoticeBanner(
                                message = ui.error.orEmpty(),
                                isError = true,
                                actionLabel = stringResource(R.string.helpers_retry),
                                onAction = { controller.loadHelpers(refresh = true) },
                                onDismiss = { controller.clearError() },
                            )
                        }
                    }

                    if (grouped.totalCount == 0 && !ui.loading) {
                        item(key = "empty_state") {
                            if (searchQuery.isNotBlank()) {
                                TownEmptyState(
                                    iconRes = R.drawable.ic_town_search,
                                    title = stringResource(R.string.helpers_empty_search_title),
                                    subtitle = stringResource(R.string.helpers_empty_search_body),
                                )
                            } else {
                                TownEmptyState(
                                    iconRes = R.drawable.ic_town_sparkles,
                                    title = stringResource(R.string.helpers_empty_title),
                                    subtitle = stringResource(R.string.helpers_empty_body),
                                    actionLabel = stringResource(R.string.helpers_new_button),
                                    onAction = {
                                        controller.clearPreviews()
                                        showCreateSheet = true
                                    },
                                    primaryAction = true,
                                )
                            }
                        }
                    } else {
                        if (grouped.goal.isNotEmpty()) {
                            item(key = "hdr_goal") {
                                HelperSectionHeader(
                                    title = stringResource(R.string.helpers_kind_goal),
                                    count = grouped.goal.size,
                                )
                            }
                            items(grouped.goal, key = { "goal_${it.id}" }) { helper ->
                                HelperListCard(
                                    helper = helper,
                                    avatar = ui.scope.actorAvatars[helper.agentId],
                                    selected = helper.id == selectedHelperId,
                                    onClick = { onOpenHelper(helper.id) },
                                )
                            }
                        }

                        if (grouped.ongoing.isNotEmpty()) {
                            item(key = "hdr_ongoing") {
                                HelperSectionHeader(
                                    title = stringResource(R.string.helpers_kind_ongoing),
                                    count = grouped.ongoing.size,
                                )
                            }
                            items(grouped.ongoing, key = { "ongoing_${it.id}" }) { helper ->
                                HelperListCard(
                                    helper = helper,
                                    avatar = ui.scope.actorAvatars[helper.agentId],
                                    selected = helper.id == selectedHelperId,
                                    onClick = { onOpenHelper(helper.id) },
                                )
                            }
                        }

                        if (grouped.reference.isNotEmpty()) {
                            item(key = "hdr_reference") {
                                HelperSectionHeader(
                                    title = stringResource(R.string.helpers_kind_reference),
                                    count = grouped.reference.size,
                                )
                            }
                            items(grouped.reference, key = { "ref_${it.id}" }) { helper ->
                                HelperListCard(
                                    helper = helper,
                                    avatar = ui.scope.actorAvatars[helper.agentId],
                                    selected = helper.id == selectedHelperId,
                                    onClick = { onOpenHelper(helper.id) },
                                )
                            }
                        }

                        // During search, show matching archived helpers directly (read-only)
                        if (searchQuery.isNotBlank() && grouped.archived.isNotEmpty()) {
                            item(key = "hdr_archived_search") {
                                HelperSectionHeader(
                                    title = stringResource(R.string.helpers_archived_section),
                                    count = grouped.archived.size,
                                )
                            }
                            items(grouped.archived, key = { "arch_${it.id}" }) { helper ->
                                HelperListCard(
                                    helper = helper,
                                    avatar = ui.scope.actorAvatars[helper.agentId],
                                    selected = helper.id == selectedHelperId,
                                    onClick = { onOpenHelper(helper.id) },
                                )
                            }
                        }
                    }

                    // Archived helpers entry row
                    if (searchQuery.isBlank() && totalArchived > 0) {
                        item(key = "archived_entry") {
                            Spacer(Modifier.height(4.dp))
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 56.dp)
                                    .clip(TownTheme.shapes.card)
                                    .background(colors.surface)
                                    .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                                    .clickable(role = Role.Button, onClick = onOpenArchived)
                                    .padding(horizontal = 14.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(36.dp)
                                        .clip(TownTheme.shapes.control)
                                        .background(colors.muted),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    TownIcon(
                                        resId = R.drawable.ic_town_archive,
                                        contentDescription = null,
                                        size = 18.dp,
                                        tint = colors.inkMuted,
                                    )
                                }
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = stringResource(R.string.helpers_archived_entry_title, totalArchived),
                                        style = TownTheme.typography.rowTitle.tabular(),
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = stringResource(R.string.helpers_archived_entry_subtitle),
                                        style = TownTheme.typography.meta,
                                        color = colors.inkMuted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                TownIcon(
                                    resId = R.drawable.ic_town_chevron_right,
                                    contentDescription = null,
                                    size = 16.dp,
                                    tint = colors.inkSubtle,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    if (showCreateSheet) {
        HelperEditorSheet(
            editingHelper = null,
            recommendation = ui.recommendation,
            busy = ui.busyAction == "create",
            errorMessage = ui.error,
            onRecommend = { input, override -> controller.recommend(input, override) },
            onReuseExisting = { helperId ->
                showCreateSheet = false
                onOpenHelper(helperId)
            },
            onCreate = { name, kind, description, initialGoal, followUp, rule, sourceNoteContent, attemptKey ->
                controller.createHelper(
                    name = name,
                    kind = kind,
                    description = description,
                    initialGoal = initialGoal,
                    followUpAnswer = followUp,
                    rule = rule,
                    sourceNoteContent = sourceNoteContent,
                    idempotencyKey = attemptKey,
                ) { created ->
                    showCreateSheet = false
                    if (created.id.isNotBlank()) {
                        onOpenHelper(created.id)
                    }
                }
            },
            onUpdate = { _, _, _, _, _, _ -> },
            onDismiss = { showCreateSheet = false },
        )
    }
}

/**
 * Dedicated Archived Helpers read-only directory with inline search, restore,
 * and lesson-only reuse entry points.
 */
@Composable
fun ArchivedHelpersScreen(
    controller: HelpersController,
    onBack: () -> Unit,
    onOpenHelper: (helperId: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val ui by controller.state.collectAsState()
    val colors = TownTheme.colors
    val adaptive = TownTheme.adaptive
    var searchQuery by remember { mutableStateOf("") }
    var restoreTarget by remember { mutableStateOf<HelperDto?>(null) }
    var reuseTarget by remember { mutableStateOf<HelperDto?>(null) }

    val archived = remember(ui.scope.helpers, searchQuery) {
        HelpersOrganizer.partitionAndFilter(ui.scope.helpers, searchQuery).archived
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .statusBarsPadding()
            .navigationBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = adaptive.pageHorizontalPadding, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_back,
                contentDescription = stringResource(R.string.helpers_back_a11y),
                onClick = onBack,
            )
            Text(
                text = stringResource(R.string.helpers_archived_section),
                style = TownTheme.typography.rootHeader,
                color = colors.ink,
                modifier = Modifier.weight(1f),
            )
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = adaptive.pageHorizontalPadding)
                .padding(bottom = 10.dp),
        ) {
            TownTextField(
                value = searchQuery,
                onValueChange = { searchQuery = it },
                placeholder = stringResource(R.string.helpers_search_placeholder),
                leadingIconRes = R.drawable.ic_town_search,
            )
        }
        TownHairline(color = colors.borderHairline)

        TownReadableContainer {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(
                    horizontal = adaptive.pageHorizontalPadding,
                    vertical = 12.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (archived.isEmpty()) {
                    item(key = "archived_empty") {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_archive,
                            title = stringResource(R.string.helpers_archived_empty_title),
                            subtitle = stringResource(R.string.helpers_archived_empty_body),
                        )
                    }
                } else {
                    items(archived, key = { it.id }) { helper ->
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(TownTheme.shapes.card)
                                .background(colors.surface)
                                .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                                .clickable { onOpenHelper(helper.id) }
                                .padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            HelperCardHeaderRow(
                                helper = helper,
                                avatar = ui.scope.actorAvatars[helper.agentId],
                            )
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                TownCompactButton(
                                    label = stringResource(R.string.helpers_action_restore),
                                    onClick = { restoreTarget = helper },
                                )
                                TownCompactButton(
                                    label = stringResource(R.string.helpers_action_reuse_lessons),
                                    onClick = { reuseTarget = helper },
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    restoreTarget?.let { target ->
        RestoreHelperSheet(
            helper = target,
            busy = ui.busyAction == "restore",
            onConfirm = {
                controller.restoreHelper(target.id) {
                    restoreTarget = null
                    onOpenHelper(target.id)
                }
            },
            onDismiss = { restoreTarget = null },
        )
    }

    reuseTarget?.let { source ->
        ReuseLessonsSheet(
            sourceHelper = source,
            busy = ui.busyAction == "create",
            onCreateFromLessons = { newGoalName, lessons ->
                controller.createHelper(
                    name = newGoalName,
                    kind = HelperKind.GOAL,
                    description = newGoalName,
                    initialGoal = newGoalName,
                    sourceHelperId = source.id,
                    reusedLessons = lessons,
                ) { created ->
                    reuseTarget = null
                    if (created.id.isNotBlank()) onOpenHelper(created.id)
                }
            },
            onDismiss = { reuseTarget = null },
        )
    }
}

@Composable
private fun HelperSectionHeader(title: String, count: Int) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = title,
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
        )
        Text(
            text = count.toString(),
            style = TownTheme.typography.badge.tabular(),
            color = colors.inkSubtle,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun HelperListCard(
    helper: HelperDto,
    avatar: ResolvedAvatarDto?,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.card
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(if (selected) colors.selectedRow else colors.surface)
            .border(
                width = if (selected) 1.dp else 0.75.dp,
                color = if (selected) colors.borderStrong else colors.borderHairline,
                shape = shape,
            )
            .clickable(role = Role.Button, onClick = onClick)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        HelperCardHeaderRow(helper = helper, avatar = avatar)

        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (helper.isArchived) {
                TownBadge(label = stringResource(R.string.helpers_archived_badge))
            }
            if (helper.runningCount > 0) {
                TownBadge(
                    label = stringResource(R.string.helpers_status_running, helper.runningCount),
                    dotColor = colors.infoDot,
                )
            }
            if (helper.pendingDecisionCount > 0) {
                TownBadge(
                    label = stringResource(R.string.helpers_status_decisions, helper.pendingDecisionCount),
                    dotColor = colors.warn,
                    backgroundColor = colors.warnSoft,
                    textColor = colors.warnText,
                )
            }
            if (helper.activeGoalCount > 0 && helper.parsedKind == HelperKind.GOAL) {
                TownBadge(label = stringResource(R.string.helpers_status_goals, helper.activeGoalCount))
            }
            if (helper.parsedKind == HelperKind.ONGOING) {
                TownBadge(
                    label = stringResource(
                        if (helper.activeReminderCount > 0) {
                            R.string.helpers_status_reminder_on
                        } else {
                            R.string.helpers_status_reminder_off
                        },
                    ),
                    dotColor = if (helper.activeReminderCount > 0) colors.successDot else colors.inkSubtle,
                )
            }
            if (helper.sourceCount > 0) {
                TownBadge(label = stringResource(R.string.helpers_status_sources, helper.sourceCount))
            }
            if (helper.recoveredDrafts.isNotEmpty()) {
                TownBadge(
                    label = stringResource(R.string.helpers_status_recovered_drafts, helper.recoveredDrafts.size),
                    dotColor = colors.warn,
                    backgroundColor = colors.warnSoft,
                    textColor = colors.warnText,
                )
            }
        }
    }
}

@Composable
private fun HelperCardHeaderRow(
    helper: HelperDto,
    avatar: ResolvedAvatarDto?,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        TownAgentAvatar(
            resolved = avatar,
            fallbackSeed = helper.name.ifBlank { helper.id },
            contentDescription = helper.name,
            size = 42.dp,
            presence = when {
                helper.isArchived -> AvatarPresence.NONE
                helper.runningCount > 0 -> AvatarPresence.WORKING
                else -> AvatarPresence.NONE
            },
            cutoutColor = colors.surface,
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
                    text = helper.name,
                    style = TownTheme.typography.cardTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                TownBadge(label = helperKindLabel(helper.parsedKind))
            }
            val subtitle = helper.latestSummary.ifBlank { helper.description.ifBlank { helper.rule } }
            if (subtitle.isNotBlank()) {
                Text(
                    text = subtitle,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        TownIcon(
            resId = R.drawable.ic_town_chevron_right,
            contentDescription = null,
            size = 16.dp,
            tint = colors.inkSubtle,
        )
    }
}

@Composable
internal fun MyHelpersQuickEntryRow(
    activeCount: Int,
    archivedCount: Int,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val subtitle = when {
        archivedCount > 0 -> stringResource(R.string.helpers_entry_count_with_archived, activeCount, archivedCount)
        activeCount > 0 -> stringResource(R.string.helpers_entry_count, activeCount)
        else -> stringResource(R.string.helpers_entry_subtitle)
    }
    Column(modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 52.dp)
                .clickable(role = Role.Button, onClick = onClick)
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(34.dp)
                    .clip(TownTheme.shapes.control)
                    .background(colors.muted),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_sparkles,
                    contentDescription = null,
                    size = 17.dp,
                    tint = colors.ink,
                )
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(1.dp),
            ) {
                Text(
                    text = stringResource(R.string.helpers_title),
                    style = TownTheme.typography.rowTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = subtitle,
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            TownIcon(
                resId = R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 15.dp,
                tint = colors.inkSubtle,
            )
        }
        TownHairline(startInset = 16.dp, endInset = 16.dp, color = colors.dividerInset)
    }
}

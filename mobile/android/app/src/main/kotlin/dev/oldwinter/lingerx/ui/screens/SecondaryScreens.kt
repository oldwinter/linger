package dev.oldwinter.lingerx.ui.screens

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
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
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.BuildConfig
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.LibraryDocDto
import dev.oldwinter.lingerx.core.LibraryScopeDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.WorkItemDto
import dev.oldwinter.lingerx.ui.components.TownActorAvatar
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Interactive Work tab for tasks, routines, and quick pocket notes.
 * Flush warm-paper list with 0.5dp inset hairlines, underline category tabs,
 * tactile check toggles, real agent avatars, and room jump navigation.
 */
@Composable
fun WorkScreen(
    items: List<WorkItemDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onToggleDone: (String) -> Unit,
    onAddNote: (String) -> Unit,
    onOpenRoom: (String) -> Unit,
    onShowToast: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var activeCategory by rememberSaveable { mutableStateOf("task") }
    var noteDraft by rememberSaveable { mutableStateOf("") }

    val tasks = items.filter { it.category == "task" }
    val routines = items.filter { it.category == "routine" }
    val notes = items.filter { it.category == "note" }
    val visibleItems = when (activeCategory) {
        "routine" -> routines
        "note" -> notes
        else -> tasks
    }
    val openCount = items.count { !it.isDone }

    val justNowLabel = stringResource(R.string.common_just_now)
    val doneLabel = stringResource(R.string.work_status_done)
    val openLabel = stringResource(R.string.work_status_open)
    val inProgressLabel = stringResource(R.string.work_status_in_progress)

    val tabs = listOf(
        TownTabItem(
            key = "task",
            label = stringResource(R.string.work_tab_tasks),
            count = tasks.size,
        ),
        TownTabItem(
            key = "routine",
            label = stringResource(R.string.work_tab_routines),
            count = routines.size,
        ),
        TownTabItem(
            key = "note",
            label = stringResource(R.string.work_tab_notes),
            count = notes.size,
        ),
    )

    fun submitNote() {
        val trimmed = noteDraft.trim()
        if (trimmed.isEmpty()) return
        onAddNote(trimmed)
        noteDraft = ""
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = stringResource(R.string.tab_work),
                style = TownTheme.typography.rootHeader,
                color = colors.ink,
            )
            if (openCount > 0) {
                TownBadge(label = openCount.toString())
            }
        }

        TownUnderlineTabs(
            tabs = tabs,
            selectedKey = activeCategory,
            onSelect = { activeCategory = it },
        )

        if (activeCategory == "note") {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownTextField(
                    value = noteDraft,
                    onValueChange = { noteDraft = it },
                    placeholder = stringResource(R.string.work_add_note_hint),
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { submitNote() }),
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.work_add_note_action),
                    enabled = noteDraft.isNotBlank(),
                    onClick = { submitNote() },
                )
            }
            TownHairline(color = colors.borderHairline)
        }

        if (visibleItems.isEmpty()) {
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
                        text = stringResource(R.string.work_empty),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                        textAlign = TextAlign.Center,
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
                    items = visibleItems,
                    key = { _, item -> item.id },
                ) { index, item ->
                    val statusLabel = when (item.status) {
                        "in_progress" -> inProgressLabel
                        "done" -> doneLabel
                        else -> openLabel
                    }
                    val statusDot = when (item.status) {
                        "in_progress" -> colors.infoDot
                        "done" -> colors.successDot
                        else -> colors.warn
                    }
                    WorkItemRow(
                        item = item,
                        statusLabel = statusLabel,
                        statusDot = statusDot,
                        timestamp = formatCompactTimestamp(item.updatedAt, justNowLabel = justNowLabel),
                        actorAvatars = actorAvatars,
                        onToggleDone = {
                            val markingDone = !item.isDone
                            if (markingDone) {
                                haptics?.confirm()
                            } else {
                                haptics?.tick()
                            }
                            onToggleDone(item.id)
                            if (markingDone) {
                                onShowToast(doneLabel)
                            }
                        },
                        onOpenRoom = item.roomId?.takeIf { it.isNotBlank() }?.let { roomId ->
                            {
                                haptics?.tick()
                                onOpenRoom(roomId)
                            }
                        },
                    )
                    if (index < visibleItems.lastIndex) {
                        TownHairline(startInset = 60.dp)
                    }
                }
            }
        }
    }
}

@Composable
private fun WorkItemRow(
    item: WorkItemDto,
    statusLabel: String,
    statusDot: Color,
    timestamp: String,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onToggleDone: () -> Unit,
    onOpenRoom: (() -> Unit)?,
) {
    val colors = TownTheme.colors
    val circleFill by animateColorAsState(
        targetValue = if (item.isDone) colors.successDot else Color.Transparent,
        animationSpec = tween(durationMillis = 150),
        label = "work_check_fill_${item.id}",
    )
    val circleBorder by animateColorAsState(
        targetValue = if (item.isDone) colors.successDot else colors.inkSubtle,
        animationSpec = tween(durationMillis = 150),
        label = "work_check_border_${item.id}",
    )

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 6.dp, end = 16.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        // 44dp accessible tactile check target
        Box(
            modifier = Modifier
                .size(TownTheme.spacing.touchTarget)
                .clip(CircleShape)
                .clickable(role = Role.Checkbox, onClick = onToggleDone),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                modifier = Modifier
                    .size(22.dp)
                    .clip(CircleShape)
                    .background(circleFill)
                    .border(1.5.dp, circleBorder, CircleShape),
                contentAlignment = Alignment.Center,
            ) {
                if (item.isDone) {
                    TownIcon(
                        resId = R.drawable.ic_town_check,
                        contentDescription = statusLabel,
                        size = 13.dp,
                        tint = Color.White,
                    )
                }
            }
        }

        Row(
            modifier = Modifier
                .weight(1f)
                .clip(RoundedCornerShape(8.dp))
                .then(
                    if (onOpenRoom != null) {
                        Modifier.clickable(role = Role.Button, onClick = onOpenRoom)
                    } else {
                        Modifier
                    },
                )
                .padding(horizontal = 4.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Text(
                    text = item.title,
                    style = TownTheme.typography.rowTitle.copy(
                        textDecoration = if (item.isDone) TextDecoration.LineThrough else TextDecoration.None,
                    ),
                    color = if (item.isDone) colors.inkMuted else colors.ink,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TownBadge(
                        label = statusLabel,
                        dotColor = statusDot,
                    )

                    val assigneeId = item.assigneeId?.takeIf { it.isNotBlank() }
                    val assigneeName = item.assigneeName?.takeIf { it.isNotBlank() }
                    if (assigneeId != null || assigneeName != null) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                            modifier = Modifier.weight(1f, fill = false),
                        ) {
                            if (assigneeId != null && actorAvatars.containsKey(assigneeId)) {
                                TownAgentAvatar(
                                    resolved = actorAvatars[assigneeId],
                                    fallbackSeed = assigneeId,
                                    contentDescription = assigneeName,
                                    size = 18.dp,
                                    cornerRadius = 5.dp,
                                    cutoutColor = colors.canvasFlush,
                                )
                            } else if (assigneeId != null) {
                                TownActorAvatar(
                                    actor = ActorRefDto(
                                        id = assigneeId,
                                        kind = "human",
                                        displayName = assigneeName.orEmpty(),
                                    ),
                                    actorAvatars = actorAvatars,
                                    size = 18.dp,
                                    cornerRadius = 5.dp,
                                    cutoutColor = colors.canvasFlush,
                                )
                            }
                            if (assigneeName != null) {
                                Text(
                                    text = assigneeName,
                                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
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

            if (onOpenRoom != null) {
                TownIcon(
                    resId = R.drawable.ic_town_chevron_right,
                    contentDescription = null,
                    size = 15.dp,
                    tint = colors.inkSubtle,
                )
            }
        }
    }
}

/**
 * Interactive Library tab showcasing synced Town agents (tap to open direct chat)
 * and workspace reference documents under unified underline tabs.
 */
@Composable
fun LibraryScreen(
    scope: LibraryScopeDto,
    docs: List<LibraryDocDto>,
    onOpenAgentChat: (agentId: String, agentName: String) -> Unit,
    onOpenSearch: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var activeTab by rememberSaveable { mutableStateOf("agents") }
    val justNowLabel = stringResource(R.string.common_just_now)

    val tabs = listOf(
        TownTabItem(
            key = "agents",
            label = stringResource(R.string.library_tab_agents),
            count = scope.agents.size,
        ),
        TownTabItem(
            key = "docs",
            label = stringResource(R.string.library_tab_docs),
            count = docs.size,
        ),
    )

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding(),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 6.dp, top = 4.dp, bottom = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text(
                text = stringResource(R.string.tab_library),
                style = TownTheme.typography.rootHeader,
                color = colors.ink,
            )
            val totalCount = scope.agents.size + docs.size
            if (totalCount > 0) {
                TownBadge(label = totalCount.toString())
            }
            Spacer(Modifier.weight(1f))
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_search,
                contentDescription = stringResource(R.string.search_open_a11y),
                onClick = {
                    haptics?.tick()
                    onOpenSearch()
                },
            )
        }

        TownUnderlineTabs(
            tabs = tabs,
            selectedKey = activeTab,
            onSelect = { activeTab = it },
        )

        if (activeTab == "agents") {
            if (scope.agents.isEmpty()) {
                LibraryEmptyState(modifier = Modifier.weight(1f).fillMaxWidth())
            } else {
                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentPadding = PaddingValues(vertical = 6.dp),
                ) {
                    itemsIndexed(
                        items = scope.agents,
                        key = { _, ag -> ag.actor.id },
                    ) { index, ag ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(role = Role.Button) {
                                    haptics?.tick()
                                    onOpenAgentChat(ag.actor.id, ag.actor.displayName)
                                }
                                .padding(horizontal = 16.dp, vertical = 11.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            TownAgentAvatar(
                                resolved = scope.actorAvatars[ag.actor.id],
                                fallbackSeed = ag.actor.id.ifBlank { ag.actor.displayName },
                                contentDescription = ag.actor.displayName,
                                size = 40.dp,
                                cutoutColor = colors.canvasFlush,
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = ag.actor.displayName,
                                    style = TownTheme.typography.rowTitle,
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (ag.description.isNotBlank()) {
                                    Text(
                                        text = ag.description,
                                        style = TownTheme.typography.meta,
                                        color = colors.inkMuted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                            TownBadge(label = ag.agentType)
                            TownIcon(
                                resId = R.drawable.ic_town_chevron_right,
                                contentDescription = stringResource(R.string.library_agent_chat_hint),
                                size = 15.dp,
                                tint = colors.inkSubtle,
                            )
                        }
                        if (index < scope.agents.lastIndex) {
                            TownHairline(startInset = 68.dp)
                        }
                    }
                }
            }
        } else {
            if (docs.isEmpty()) {
                LibraryEmptyState(modifier = Modifier.weight(1f).fillMaxWidth())
            } else {
                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentPadding = PaddingValues(vertical = 6.dp),
                ) {
                    itemsIndexed(
                        items = docs,
                        key = { _, doc -> doc.id },
                    ) { index, doc ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(36.dp)
                                    .clip(RoundedCornerShape(9.dp))
                                    .background(colors.muted),
                                contentAlignment = Alignment.Center,
                            ) {
                                TownIcon(
                                    resId = R.drawable.ic_town_folder,
                                    contentDescription = null,
                                    size = 17.dp,
                                    tint = colors.inkSecondary,
                                )
                            }
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = doc.title,
                                        style = TownTheme.typography.rowTitle,
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    val formattedTime = formatCompactTimestamp(
                                        doc.updatedAt,
                                        justNowLabel = justNowLabel,
                                    )
                                    if (formattedTime.isNotBlank()) {
                                        Text(
                                            text = formattedTime,
                                            style = TownTheme.typography.badge.tabular().copy(
                                                fontWeight = FontWeight.Normal,
                                            ),
                                            color = colors.inkSubtle,
                                            maxLines = 1,
                                        )
                                    }
                                }
                                Text(
                                    text = doc.summary.ifBlank {
                                        stringResource(R.string.library_doc_default_summary)
                                    },
                                    style = TownTheme.typography.meta,
                                    color = colors.inkMuted,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                TownBadge(label = doc.kind)
                            }
                        }
                        if (index < docs.lastIndex) {
                            TownHairline(startInset = 64.dp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun LibraryEmptyState(modifier: Modifier = Modifier) {
    val colors = TownTheme.colors
    Box(
        modifier = modifier.padding(32.dp),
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
                    resId = R.drawable.ic_town_library,
                    contentDescription = null,
                    size = 20.dp,
                    tint = colors.inkMuted,
                )
            }
            Text(
                text = stringResource(R.string.library_empty),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
            )
        }
    }
}

/**
 * Grouped Settings / More tab wired to live corebridge theme, language, haptics,
 * refresh, and host disconnect controls (uses DESIGN.md canvas #F7F7F3 for grouped settings).
 */
@Composable
fun MoreScreen(
    core: CoreScopeDto,
    nativeCoreActive: Boolean,
    onSelectTheme: (String) -> Unit,
    onSelectLanguage: (String) -> Unit,
    onToggleHaptics: (Boolean) -> Unit,
    onRefresh: () -> Unit,
    onOpenConnect: () -> Unit,
    onDisconnect: () -> Unit,
    onShowToast: (String) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val cardShape = TownTheme.shapes.card
    val host = core.activeHost
    val refreshedToast = stringResource(R.string.more_refreshed_toast)

    val hostSubtitle = if (core.demoMode) {
        stringResource(R.string.more_host_demo_subtitle)
    } else {
        buildString {
            append(stringResource(R.string.more_host_connected_subtitle))
            if (core.rttMs > 0) {
                append(" · ${core.rttMs} ms")
            }
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvas)
            .statusBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
            .padding(bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            text = stringResource(R.string.tab_more),
            style = TownTheme.typography.rootHeader,
            color = colors.ink,
            modifier = Modifier.padding(top = 12.dp, bottom = 2.dp),
        )

        // Section 1: Connection
        Text(
            text = stringResource(R.string.more_section_connection),
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
            modifier = Modifier.padding(start = 2.dp, top = 2.dp),
        )

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(cardShape)
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, cardShape)
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownIcon(
                    resId = R.drawable.ic_town_cpu,
                    contentDescription = null,
                    size = 19.dp,
                    tint = colors.ink,
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = host?.name?.takeIf { it.isNotBlank() }
                            ?: stringResource(R.string.connect_nearby_heading),
                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = hostSubtitle,
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                TownBadge(
                    label = stringResource(if (core.online) R.string.status_online else R.string.status_offline),
                    dotColor = if (core.online) colors.successDot else colors.inkSubtle,
                )
            }

            TownHairline()

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                SettingsInlineButton(
                    label = stringResource(R.string.more_pair_action),
                    onClick = {
                        haptics?.tick()
                        onOpenConnect()
                    },
                    modifier = Modifier.weight(1f),
                )
                SettingsInlineButton(
                    label = stringResource(R.string.common_refresh),
                    onClick = {
                        haptics?.tick()
                        onRefresh()
                        onShowToast(refreshedToast)
                    },
                    modifier = Modifier.weight(1f),
                )
                SettingsInlineButton(
                    label = stringResource(R.string.more_disconnect_action),
                    destructive = true,
                    onClick = {
                        haptics?.confirm()
                        onDisconnect()
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }

        // Section 2: Preferences (aligned Appearance & Language controls per DESIGN.md 5.3)
        Text(
            text = stringResource(R.string.more_section_preferences),
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
            modifier = Modifier.padding(start = 2.dp, top = 6.dp),
        )

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(cardShape)
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, cardShape)
                .padding(horizontal = 14.dp, vertical = 6.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.connect_theme_label),
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f)
                        .padding(end = 8.dp),
                )
                TownSegmentedPill(
                    options = listOf(
                        "system" to stringResource(R.string.common_auto),
                        "light" to stringResource(R.string.connect_theme_light),
                        "dark" to stringResource(R.string.connect_theme_dark),
                    ),
                    selectedKey = core.prefs.theme.ifBlank { "system" },
                    onSelect = onSelectTheme,
                    width = 176.dp,
                )
            }
            TownHairline()
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.connect_language_label),
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f)
                        .padding(end = 8.dp),
                )
                TownSegmentedPill(
                    options = listOf(
                        "system" to stringResource(R.string.common_auto),
                        "en" to stringResource(R.string.lang_en),
                        "zh-Hans" to stringResource(R.string.lang_zh),
                    ),
                    selectedKey = core.prefs.language.ifBlank { "system" },
                    onSelect = onSelectLanguage,
                    width = 176.dp,
                )
            }
            TownHairline()
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.more_haptics_label),
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f)
                        .padding(end = 8.dp),
                )
                Switch(
                    checked = !core.prefs.hapticsDisabled,
                    onCheckedChange = { enabled ->
                        onToggleHaptics(enabled)
                        if (enabled) {
                            haptics?.tick()
                        }
                    },
                    colors = SwitchDefaults.colors(
                        checkedThumbColor = colors.onPrimary,
                        checkedTrackColor = colors.ink,
                        uncheckedThumbColor = colors.inkMuted,
                        uncheckedTrackColor = colors.muted,
                        uncheckedBorderColor = colors.borderHairline,
                    ),
                )
            }
        }

        // Section 3: About
        Text(
            text = stringResource(R.string.more_section_about),
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
            modifier = Modifier.padding(start = 2.dp, top = 6.dp),
        )

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(cardShape)
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, cardShape)
                .padding(horizontal = 14.dp, vertical = 4.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 46.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.more_version_label),
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                    color = colors.ink,
                )
                Text(
                    text = BuildConfig.VERSION_NAME,
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.inkMuted,
                )
            }
            TownHairline()
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 46.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.more_engine_label),
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                    color = colors.ink,
                )
                TownBadge(
                    label = stringResource(
                        if (nativeCoreActive) R.string.status_online else R.string.connect_demo_badge,
                    ),
                    dotColor = if (nativeCoreActive) colors.successDot else colors.warn,
                )
            }
        }

        Spacer(Modifier.height(4.dp))
    }
}

@Composable
private fun SettingsInlineButton(
    label: String,
    destructive: Boolean = false,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.control
    Box(
        modifier = modifier
            .height(TownTheme.spacing.touchTarget)
            .clip(shape)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(34.dp)
                .clip(shape)
                .background(if (destructive) colors.dangerSoft else colors.muted),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                color = if (destructive) colors.danger else colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(horizontal = 6.dp),
            )
        }
    }
}

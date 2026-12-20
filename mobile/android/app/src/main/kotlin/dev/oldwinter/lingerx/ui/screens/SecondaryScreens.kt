package dev.oldwinter.lingerx.ui.screens

import dev.oldwinter.lingerx.core.MessageSource
import dev.oldwinter.lingerx.ui.components.WorkspaceHeader
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActorDto
import dev.oldwinter.lingerx.core.AdvancedAction
import dev.oldwinter.lingerx.core.DocsController
import dev.oldwinter.lingerx.core.LibraryDocDto
import dev.oldwinter.lingerx.core.LibraryScopeDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.WikiMemoryController
import dev.oldwinter.lingerx.core.WorkController
import dev.oldwinter.lingerx.core.WorkIdentityScopeKey
import dev.oldwinter.lingerx.core.WorkPocketLogic
import dev.oldwinter.lingerx.core.workCoreGateway
import dev.oldwinter.lingerx.ui.components.LocalModes
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.flow.SharedFlow

/**
 * Interactive Work tab for Issues & Tasks (filters, create, detail, assignees, comments,
 * timeline, task execution), Scheduled Routines (create/edit cadence, Run Now, toggle, delete),
 * and offline-resilient Pocket Notes (scratchpad, outbox durability, on-device Structure Note,
 * and Send to Another Me), plus quick 1-tap Companion shortcuts.
 */
@Composable
fun WorkScreen(
    onSource: (MessageSource) -> Unit,
    availableRooms: List<RoomListItemDto>,
    availableActors: List<ActorDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    currentActorId: String?,
    nativeCoreActive: Boolean,
    dirtyScopes: SharedFlow<List<String>>,
    onOpenRoom: (String) -> Unit,
    onShowToast: (message: String, isError: Boolean) -> Unit,
    modifier: Modifier = Modifier,
    onOpenBriefing: (() -> Unit)? = null,
    onOpenPinnedCards: (() -> Unit)? = null,
    currentScopeKeyProvider: (() -> WorkIdentityScopeKey)? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val modes = LocalModes.current
    val latestContext by rememberUpdatedState(LocalContext.current)
    val core = modes?.core
    val scopeKey = WorkIdentityScopeKey.from(
        nativeCoreActive = nativeCoreActive,
        core = core,
        currentActorId = currentActorId,
    )
    val latestScopeKey by rememberUpdatedState(scopeKey)
    val liveScopeKeyProvider = currentScopeKeyProvider ?: { latestScopeKey }
    // Bind both work and routine coroutine scopes to the active identity so
    // switching account, tenant, host, or actor cancels every in-flight operation.
    val scope = key(scopeKey) { rememberCoroutineScope() }
    val routineScope = key(scopeKey) { rememberCoroutineScope() }
    val controller = remember(scopeKey) {
        WorkController(
            beginRoutine = { modes?.begin?.invoke(AdvancedAction.ROUTINE) },
            scope = scope,
            routineScope = routineScope,
            gateway = workCoreGateway(nativeCoreActive),
            onToast = onShowToast,
            strings = { resId -> latestContext.getString(resId) },
            boundScopeKey = scopeKey,
            currentScopeKeyProvider = liveScopeKeyProvider,
        )
    }
    val ui by key(controller) { controller.state.collectAsState() }
    var activeSegment by rememberSaveable { mutableStateOf("issues") }

    var issueFilter by rememberSaveable { mutableStateOf(ui.issueFilter) }
    var routineRoom by rememberSaveable { mutableStateOf(ui.routineRoomFilter) }
    LaunchedEffect(controller) {
        controller.setIssueFilter(issueFilter)
        controller.setRoutineRoomFilter(routineRoom)
        controller.refreshAll()
    }
    LaunchedEffect(controller) {
        controller.state.collect {
            issueFilter = it.issueFilter
            routineRoom = it.routineRoomFilter
        }
    }
    LaunchedEffect(controller, dirtyScopes) {
        dirtyScopes.collect { dirty ->
            controller.onDirty(dirty)
        }
    }
    DisposableEffect(controller) {
        onDispose {
            controller.dispose()
        }
    }

    val pastNotesCount = remember(ui.pocketNotes, ui.pocketToday) {
        WorkPocketLogic.pastNotes(ui.pocketNotes, ui.pocketToday).size +
            if (ui.pocketDraft.isNotBlank()) 1 else 0
    }

    val tabs = listOf(
        TownTabItem(
            key = "issues",
            label = stringResource(R.string.work_seg_issues),
            count = ui.issues.count { !it.isArchived && it.state != "resolved" },
        ),
        TownTabItem(
            key = "routines",
            label = stringResource(R.string.work_seg_routines),
            count = ui.routines.size,
        ),
        TownTabItem(
            key = "pocket",
            label = stringResource(R.string.work_seg_pocket),
            count = pastNotesCount,
        ),
    )

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding()
            .then(if (TownTheme.adaptive.useNavRail) Modifier.navigationBarsPadding() else Modifier),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 6.dp, top = 6.dp, bottom = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = stringResource(R.string.tab_work),
                style = TownTheme.typography.rootHeader,
                color = colors.ink,
            )
            if (ui.pocketOutboxPending > 0) {
                TownBadge(
                    label = stringResource(R.string.work_outbox_pending_badge, ui.pocketOutboxPending),
                    dotColor = colors.warn,
                )
            }
            if (ui.issuesOffline || ui.routinesOffline) {
                TownBadge(
                    label = stringResource(R.string.work_offline_badge),
                    dotColor = colors.warn,
                )
            }
            Spacer(Modifier.weight(1f))
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_refresh,
                contentDescription = stringResource(R.string.work_sync_a11y),
                onClick = {
                    haptics?.tick()
                    controller.refreshAll()
                },
            )
        }

        TownUnderlineTabs(
            tabs = tabs,
            selectedKey = activeSegment,
            onSelect = { next ->
                if (activeSegment == "pocket" && next != "pocket") {
                    controller.flushPocketDraft()
                }
                activeSegment = next
            },
        )

        TownReadableContainer(
            maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                if (onOpenBriefing != null || onOpenPinnedCards != null) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(horizontal = 16.dp, vertical = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (onOpenBriefing != null) {
                            TownCompactButton(
                                label = stringResource(R.string.companion_entry_briefing_title),
                                leadingIconRes = R.drawable.ic_town_waveform,
                                onClick = onOpenBriefing,
                            )
                        }
                        if (onOpenPinnedCards != null) {
                            TownCompactButton(
                                label = stringResource(R.string.companion_entry_pinned_title),
                                leadingIconRes = R.drawable.ic_town_pin,
                                onClick = onOpenPinnedCards,
                            )
                        }
                    }
                    TownHairline()
                }

                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                ) {
                    when (activeSegment) {
                        "routines" -> key(controller) {
                            WorkRoutinesSegment(
                                onSource = onSource,
                                ui = ui,
                                controller = controller,
                                availableRooms = availableRooms,
                                availableActors = availableActors,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }

                        "pocket" -> WorkPocketSegment(
                            ui = ui,
                            controller = controller,
                            onOpenRoom = onOpenRoom,
                            modifier = Modifier.fillMaxSize(),
                        )

                        else -> WorkIssuesSegment(
                            onSource = onSource,
                            ui = ui,
                            controller = controller,
                            availableActors = availableActors,
                            availableRooms = availableRooms,
                            actorAvatars = actorAvatars,
                            currentActorId = currentActorId.orEmpty(),
                            onOpenRoom = onOpenRoom,
                            modifier = Modifier.fillMaxSize(),
                        )
                    }
                }
            }
        }
    }
}

/**
 * Interactive Library tab showcasing synced Town agents (tap to open direct chat)
 * and workspace reference documents, personal wiki, and memory journals under unified underline tabs.
 */
@Composable
fun LibraryScreen(
    onHost: () -> Unit,
    scope: LibraryScopeDto,
    docs: List<LibraryDocDto>,
    onOpenAgentChat: (agentId: String, agentName: String) -> Unit,
    onOpenSearch: () -> Unit,
    modifier: Modifier = Modifier,
    docsController: DocsController? = null,
    rooms: List<RoomListItemDto> = emptyList(),
    onOpenDocument: (docId: String, title: String) -> Unit = { _, _ -> },
    wikiMemoryController: WikiMemoryController? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var activeTab by rememberSaveable { mutableStateOf("docs") }
    val justNowLabel = stringResource(R.string.common_just_now)
    val fallbackScope = rememberCoroutineScope()
    val effectiveWikiMemory = wikiMemoryController ?: remember(fallbackScope) {
        WikiMemoryController(scope = fallbackScope, isNativeCoreActive = { false })
    }
    val wikiUi by effectiveWikiMemory.wiki.collectAsState()
    val memoryUi by effectiveWikiMemory.memory.collectAsState()
    val docsTreeUi = docsController?.treeState?.collectAsState()?.value
    val activeDocsTree = docsTreeUi?.activeTree()
    val docsBadgeCount = if (activeDocsTree != null) {
        val treeCount = activeDocsTree.documents.size.takeIf { it > 0 }
            ?: activeDocsTree.nodes.count { !it.isFolder }
        maxOf(treeCount, docs.size)
    } else {
        docs.size
    }

    val tabs = listOf(
        TownTabItem(
            key = "docs",
            label = stringResource(R.string.library_tab_docs),
            count = docsBadgeCount,
        ),
        TownTabItem(
            key = "agents",
            label = stringResource(R.string.library_tab_agents),
            count = scope.agents.size,
        ),
        TownTabItem(
            key = "wiki",
            label = stringResource(R.string.wiki_tab_label),
            count = wikiUi.pageCount.takeIf { it > 0 },
        ),
        TownTabItem(
            key = "memory",
            label = stringResource(R.string.memory_tab_label),
            count = memoryUi.items.size.takeIf { it > 0 },
        ),
    )

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .statusBarsPadding()
            .then(if (TownTheme.adaptive.useNavRail) Modifier.navigationBarsPadding() else Modifier),
    ) {
        WorkspaceHeader(stringResource(R.string.tab_library), onHost, actions = {
            TownCompactIconButton(R.drawable.ic_town_search, stringResource(R.string.search_open_a11y), onOpenSearch)
        })

        TownUnderlineTabs(
            tabs = tabs,
            selectedKey = activeTab,
            onSelect = { activeTab = it },
        )

        TownReadableContainer(
            maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            when {
                activeTab == "wiki" -> LibraryWikiTab(
                    controller = effectiveWikiMemory,
                    modifier = Modifier.fillMaxSize(),
                )

                activeTab == "memory" -> LibraryMemoryTab(
                    controller = effectiveWikiMemory,
                    modifier = Modifier.fillMaxSize(),
                )

                activeTab == "agents" -> if (scope.agents.isEmpty()) {
                    LibraryEmptyState(modifier = Modifier.fillMaxSize())
                } else {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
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

                docsController != null -> LibraryDocsTab(
                    controller = docsController,
                    rooms = rooms,
                    fallbackDocs = docs,
                    onOpenDocument = onOpenDocument,
                    modifier = Modifier.fillMaxSize(),
                )

                docs.isEmpty() -> LibraryEmptyState(modifier = Modifier.fillMaxSize())

                else -> LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(vertical = 6.dp),
                ) {
                    itemsIndexed(
                        items = docs,
                        key = { _, doc -> doc.id },
                    ) { index, doc ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(role = Role.Button) {
                                    haptics?.tick()
                                    onOpenDocument(doc.id, doc.title)
                                }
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
    Box(
        modifier = modifier,
        contentAlignment = Alignment.Center,
    ) {
        TownEmptyState(
            iconRes = R.drawable.ic_town_library,
            title = stringResource(R.string.library_empty),
        )
    }
}

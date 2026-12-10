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
import androidx.compose.foundation.layout.navigationBarsPadding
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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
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
import dev.oldwinter.lingerx.core.ActorDto
import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.DocsController
import dev.oldwinter.lingerx.core.LibraryDocDto
import dev.oldwinter.lingerx.core.LibraryScopeDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.WikiMemoryController
import dev.oldwinter.lingerx.core.WorkController
import dev.oldwinter.lingerx.core.WorkIssueFilterEngine
import dev.oldwinter.lingerx.core.WorkItemDto
import dev.oldwinter.lingerx.core.WorkPocketLogic
import dev.oldwinter.lingerx.core.workCoreGateway
import kotlinx.coroutines.flow.SharedFlow
import dev.oldwinter.lingerx.ui.components.TownActorAvatar
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Interactive Work tab for Issues & Tasks (filters, create, detail, assignees, comments,
 * timeline, task execution), Scheduled Routines (create/edit cadence, Run Now, toggle, delete),
 * and offline-resilient Pocket Notes (scratchpad, outbox durability, on-device Structure Note,
 * and Send to Another Me).
 */
@Composable
fun WorkScreen(
    availableRooms: List<RoomListItemDto>,
    availableActors: List<ActorDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    currentActorId: String?,
    nativeCoreActive: Boolean,
    dirtyScopes: SharedFlow<List<String>>,
    onOpenRoom: (String) -> Unit,
    onShowToast: (message: String, isError: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val scope = rememberCoroutineScope()
    val controller = remember(nativeCoreActive) {
        WorkController(
            scope = scope,
            gateway = workCoreGateway(nativeCoreActive),
            onToast = onShowToast,
        )
    }
    val ui by controller.state.collectAsState()
    var activeSegment by rememberSaveable { mutableStateOf("issues") }

    LaunchedEffect(controller) {
        controller.refreshAll()
    }
    LaunchedEffect(controller, dirtyScopes) {
        dirtyScopes.collect { dirty ->
            controller.onDirty(dirty)
        }
    }
    DisposableEffect(controller) {
        onDispose { controller.flushPocketDraft() }
    }

    val openBadgeCount = remember(ui.issues, ui.pocketOutboxPending) {
        WorkIssueFilterEngine.activeBadgeCount(ui.issues, ui.pocketOutboxPending)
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
                .padding(start = 16.dp, end = 8.dp, top = 8.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = stringResource(R.string.tab_work),
                style = TownTheme.typography.rootHeader,
                color = colors.ink,
            )
            if (openBadgeCount > 0) {
                TownBadge(label = openBadgeCount.toString())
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
            when (activeSegment) {
                "routines" -> WorkRoutinesSegment(
                    ui = ui,
                    controller = controller,
                    availableRooms = availableRooms,
                    modifier = Modifier.fillMaxSize(),
                )

                "pocket" -> WorkPocketSegment(
                    ui = ui,
                    controller = controller,
                    onOpenRoom = onOpenRoom,
                    modifier = Modifier.fillMaxSize(),
                )

                else -> WorkIssuesSegment(
                    ui = ui,
                    controller = controller,
                    availableActors = availableActors,
                    availableRooms = availableRooms,
                    actorAvatars = actorAvatars,
                    currentActorId = currentActorId,
                    onOpenRoom = onOpenRoom,
                    modifier = Modifier.fillMaxSize(),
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
    docsController: DocsController? = null,
    rooms: List<RoomListItemDto> = emptyList(),
    onOpenDocument: (docId: String, title: String) -> Unit = { _, _ -> },
    wikiMemoryController: WikiMemoryController? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var activeTab by rememberSaveable { mutableStateOf("agents") }
    val justNowLabel = stringResource(R.string.common_just_now)
    val fallbackScope = rememberCoroutineScope()
    val effectiveWikiMemory = wikiMemoryController ?: remember(fallbackScope) {
        WikiMemoryController(scope = fallbackScope, isNativeCoreActive = { false })
    }
    val wikiUi by effectiveWikiMemory.wiki.collectAsState()
    val memoryUi by effectiveWikiMemory.memory.collectAsState()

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

        if (activeTab == "wiki") {
            LibraryWikiTab(
                controller = effectiveWikiMemory,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            )
        } else if (activeTab == "memory") {
            TownReadableContainer(
                maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                LibraryMemoryTab(
                    controller = effectiveWikiMemory,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        } else if (activeTab == "agents") {
            if (scope.agents.isEmpty()) {
                LibraryEmptyState(modifier = Modifier.weight(1f).fillMaxWidth())
            } else {
                TownReadableContainer(
                    maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                ) {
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
            }
        } else if (docsController != null) {
            TownReadableContainer(
                maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                LibraryDocsTab(
                    controller = docsController,
                    rooms = rooms,
                    fallbackDocs = docs,
                    onOpenDocument = onOpenDocument,
                    modifier = Modifier.fillMaxSize(),
                )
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

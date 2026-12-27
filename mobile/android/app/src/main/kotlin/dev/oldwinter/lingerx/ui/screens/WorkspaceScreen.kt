package dev.oldwinter.lingerx.ui.screens

import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.NativeWorkspaceGateway
import dev.oldwinter.lingerx.core.PreviewWorkspaceGateway
import dev.oldwinter.lingerx.core.WorkspaceAccessState
import dev.oldwinter.lingerx.core.WorkspaceController
import dev.oldwinter.lingerx.core.WorkspaceSegment
import dev.oldwinter.lingerx.core.WorkspaceSummaryDto
import dev.oldwinter.lingerx.ui.components.PullToRefreshThresholdHaptic
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownEmptyDetailPane
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownTabletopLayout
import dev.oldwinter.lingerx.ui.components.TownTwoPaneLayout
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.theme.DisplayPostureState
import dev.oldwinter.lingerx.ui.theme.FoldablePosturePolicy
import dev.oldwinter.lingerx.ui.theme.LocalDisplayPosture
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Desktop Companion Workspace Explorer: workspace selector, confined Files browser +
 * File Reader (code plate & Markdown preview), and Git Changes / Diff / Commits inspector.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WorkspaceScreen(
    initialCwd: String? = null,
    entryToken: Long = 0L,
    hostKey: String = "",
    nativeCoreActive: Boolean = false,
    controller: WorkspaceController? = null,
    onBack: () -> Unit,
    onOpenConnect: () -> Unit,
    onShowToast: (message: String, isError: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val scope = rememberCoroutineScope()
    val activeController = controller ?: remember(hostKey, nativeCoreActive) {
        WorkspaceController(
            scope = scope,
            gateway = if (nativeCoreActive) NativeWorkspaceGateway else PreviewWorkspaceGateway,
        )
    }
    val ui by activeController.state.collectAsState()

    // P1-7 + D7: Consume initialCwd strictly once per navigation entryToken so crossing rail/fold
    // breakpoints preserves manually selected workspace, active file/diff, and search state.
    LaunchedEffect(activeController, entryToken, initialCwd) {
        activeController.ensureWorkspacesLoaded(initialCwd = initialCwd, entryToken = entryToken)
    }

    val consumeBackLocally = ui.isViewingSubScreen ||
        (ui.segment == WorkspaceSegment.FILES && ui.treePath.isNotEmpty())
    BackHandler(enabled = consumeBackLocally) {
        activeController.handleBackPress()
    }

    val posture = LocalDisplayPosture.current
    val density = LocalDensity.current
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val activeWorkspace = ui.activeWorkspace
    val filesSearchOpen = ui.filesSearchOpen
    val pullState = rememberPullToRefreshState()
    PullToRefreshThresholdHaptic(pullState)

    // P2-4 + P2-5: Compute splitMetrics ONCE from the real measured local content width and
    // window X inset, driving BOTH full-screen detail handoff AND side-by-side layout uniformly.
    var contentWindowLeftDp by remember { mutableFloatStateOf(0f) }
    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .onGloballyPositioned { coords ->
                contentWindowLeftDp = with(density) { coords.boundsInWindow().left.toDp().value }
            },
    ) {
        val splitMetrics = if (ui.accessState == WorkspaceAccessState.READY && activeWorkspace != null) {
            FoldablePosturePolicy.computeDualPaneSplit(
                availableWidthDp = maxWidth.value,
                posture = posture,
                leadingInsetDp = contentWindowLeftDp,
                minPaneDp = 240f,
            )
        } else {
            null
        }
        val useSideBySideInspector = splitMetrics != null
        val singlePaneHinge = if (!useSideBySideInspector) {
            FoldablePosturePolicy.computeSinglePaneHingePlacement(
                availableWidthDp = maxWidth.value,
                posture = posture,
                leadingInsetDp = contentWindowLeftDp,
            )
        } else {
            null
        }
        val singlePaneHingeModifier = if (singlePaneHinge != null) {
            Modifier.padding(
                start = singlePaneHinge.startPaddingDp.dp,
                end = singlePaneHinge.endPaddingDp.dp,
            )
        } else {
            Modifier
        }

        val activeFilePath = ui.activeFilePath
        if (activeFilePath != null && !useSideBySideInspector) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(colors.canvasFlush)
                    .then(singlePaneHingeModifier),
            ) {
                WorkspaceFileReaderView(
                    relPath = activeFilePath,
                    file = ui.fileData,
                    loading = ui.fileLoading,
                    error = ui.fileError,
                    errorCode = ui.fileErrorCode,
                    lineFilter = ui.fileLineFilter,
                    wrapLines = ui.fileWrapLines,
                    renderMarkdown = ui.fileRenderMarkdown,
                    onBack = { activeController.closeFile() },
                    onRefresh = { activeController.refreshActiveFile() },
                    onFilterChange = { activeController.setFileLineFilter(it) },
                    onToggleWrap = { activeController.toggleFileWrap() },
                    onSelectMarkdownMode = { activeController.setFileRenderMarkdown(it) },
                    onShowToast = onShowToast,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            return@BoxWithConstraints
        }

        if (ui.activeDiffOpen && !useSideBySideInspector) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(colors.canvasFlush)
                    .then(singlePaneHingeModifier),
            ) {
                WorkspaceDiffViewer(
                    diffPath = ui.activeDiffPath,
                    staged = ui.activeDiffStaged,
                    diffData = ui.diffData,
                    loading = ui.diffLoading,
                    error = ui.diffError,
                    wrapLines = ui.diffWrapLines,
                    onBack = { activeController.closeDiff() },
                    onRefresh = { activeController.refreshActiveDiff() },
                    onSelectStaged = { activeController.setActiveDiffStaged(it) },
                    onToggleWrap = { activeController.toggleDiffWrap() },
                    onShowToast = onShowToast,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            return@BoxWithConstraints
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(colors.canvasFlush)
                .then(singlePaneHingeModifier),
        ) {
            // Flush top header
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.canvasFlush)
                    .statusBarsPadding()
                    .padding(start = 4.dp, end = 6.dp, top = 4.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_back,
                    contentDescription = stringResource(R.string.workspace_back_a11y),
                    onClick = {
                        haptics?.tick()
                        onBack()
                    },
                )
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(horizontal = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.workspace_title),
                            style = TownTheme.typography.subScreenTitle,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (ui.demoMode) {
                            TownBadge(
                                label = stringResource(R.string.workspace_demo_badge),
                                dotColor = colors.warn,
                            )
                        }
                    }
                    if (ui.accessState == WorkspaceAccessState.READY && ui.workspaces.isNotEmpty()) {
                        Text(
                            text = stringResource(
                                if (ui.workspaces.size == 1) {
                                    R.string.workspace_count_subtitle_singular
                                } else {
                                    R.string.workspace_count_subtitle
                                },
                                ui.workspaces.size,
                            ),
                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                            color = colors.inkMuted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (ui.accessState == WorkspaceAccessState.READY &&
                    activeWorkspace != null &&
                    ui.segment == WorkspaceSegment.FILES
                ) {
                    val searchActive = filesSearchOpen || ui.treeQuery.isNotBlank()
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_search,
                        contentDescription = stringResource(R.string.workspace_files_search_a11y),
                        tint = if (searchActive) colors.ink else colors.inkMuted,
                        containerColor = if (searchActive) colors.muted else Color.Transparent,
                        onClick = {
                            haptics?.tick()
                            if (filesSearchOpen) {
                                activeController.setFilesSearchOpen(false)
                                if (ui.treeQuery.isNotEmpty()) {
                                    activeController.setTreeQuery("")
                                }
                            } else {
                                activeController.setFilesSearchOpen(true)
                            }
                        },
                    )
                }
                if (ui.loadingWorkspaces) {
                    Box(
                        modifier = Modifier.size(TownTheme.spacing.touchTarget),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 1.8.dp,
                            color = colors.inkMuted,
                        )
                    }
                } else {
                    TownCompactIconButton(
                        iconRes = R.drawable.ic_town_refresh,
                        contentDescription = stringResource(R.string.workspace_refresh_a11y),
                        iconSize = 17.dp,
                        tint = colors.inkMuted,
                        onClick = {
                            haptics?.tick()
                            activeController.loadWorkspaces()
                        },
                    )
                }
            }

            when (ui.accessState) {
                WorkspaceAccessState.NOT_CONNECTED -> {
                    TownHairline(color = colors.borderHairline)
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .navigationBarsPadding(),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_folder,
                            title = stringResource(R.string.workspace_empty_connect_title),
                            subtitle = stringResource(R.string.workspace_empty_connect_body),
                            actionLabel = stringResource(R.string.workspace_empty_connect_cta),
                            onAction = onOpenConnect,
                            primaryAction = true,
                        )
                    }
                    return@BoxWithConstraints
                }

                WorkspaceAccessState.COMPANION_REQUIRED -> {
                    TownHairline(color = colors.borderHairline)
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .navigationBarsPadding(),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_shield,
                            title = stringResource(R.string.workspace_unavailable_companion_title),
                            subtitle = stringResource(R.string.workspace_unavailable_companion_body),
                            actionLabel = stringResource(R.string.common_refresh),
                            onAction = { activeController.loadWorkspaces() },
                        )
                    }
                    return@BoxWithConstraints
                }

                WorkspaceAccessState.UNAVAILABLE -> {
                    TownHairline(color = colors.borderHairline)
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .navigationBarsPadding(),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_shield,
                            title = stringResource(R.string.workspace_unavailable_title),
                            subtitle = stringResource(R.string.workspace_unavailable_body),
                            actionLabel = stringResource(R.string.common_refresh),
                            onAction = { activeController.loadWorkspaces() },
                        )
                    }
                    return@BoxWithConstraints
                }

                WorkspaceAccessState.READY -> Unit
            }

            if (!ui.workspacesError.isNullOrBlank()) {
                TownNoticeBanner(
                    message = ui.workspacesError.orEmpty().ifBlank { stringResource(R.string.workspace_err_generic) },
                    isError = true,
                    actionLabel = stringResource(R.string.common_retry),
                    onAction = { activeController.loadWorkspaces() },
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                )
            }

            if (ui.loadingWorkspaces && !ui.workspacesLoaded) {
                TownHairline(color = colors.borderHairline)
                WorkspaceLoadingBody(
                    label = stringResource(R.string.workspace_loading),
                    modifier = Modifier.weight(1f).navigationBarsPadding(),
                )
                return@BoxWithConstraints
            }

            if (ui.workspaces.isEmpty() || activeWorkspace == null) {
                TownHairline(color = colors.borderHairline)
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .navigationBarsPadding(),
                    contentAlignment = Alignment.Center,
                ) {
                    TownEmptyState(
                        iconRes = R.drawable.ic_town_folder,
                        title = stringResource(R.string.workspace_empty_none_title),
                        subtitle = stringResource(R.string.workspace_empty_none_body),
                        actionLabel = stringResource(R.string.common_refresh),
                        onAction = { activeController.loadWorkspaces() },
                    )
                }
                return@BoxWithConstraints
            }

            // Workspace selector strip
            WorkspaceSelectorStrip(
                workspaces = ui.workspaces,
                selectedId = activeWorkspace.id,
                onSelect = { activeController.selectWorkspace(it) },
            )

            val dirtyBadgeCount = (ui.gitData?.takeIf { it.workspaceId == activeWorkspace.id }?.dirtyCount
                ?: activeWorkspace.dirtyCount)
                .takeIf { it > 0 }

            TownUnderlineTabs(
                tabs = listOf(
                    TownTabItem(
                        key = WorkspaceSegment.FILES.name,
                        label = stringResource(R.string.workspace_tab_files),
                    ),
                    TownTabItem(
                        key = WorkspaceSegment.GIT.name,
                        label = stringResource(R.string.workspace_tab_git),
                        count = dirtyBadgeCount,
                    ),
                ),
                selectedKey = ui.segment.name,
                onSelect = { key ->
                    val seg = WorkspaceSegment.entries.firstOrNull { it.name == key } ?: WorkspaceSegment.FILES
                    activeController.selectSegment(seg)
                },
            )

            val segmentRefreshing = when (ui.segment) {
                WorkspaceSegment.FILES -> ui.treeLoading && ui.treeData != null
                WorkspaceSegment.GIT -> ui.gitLoading && ui.gitData != null
            }

            val browserContent: @Composable () -> Unit = {
                PullToRefreshBox(
                    isRefreshing = segmentRefreshing,
                    onRefresh = {
                        when (ui.segment) {
                            WorkspaceSegment.FILES -> activeController.refreshTree()
                            WorkspaceSegment.GIT -> activeController.refreshGit()
                        }
                    },
                    state = pullState,
                    indicator = {
                        PullToRefreshDefaults.Indicator(
                            state = pullState,
                            isRefreshing = segmentRefreshing,
                            modifier = Modifier.align(Alignment.TopCenter),
                            containerColor = colors.surface,
                            color = colors.ink,
                        )
                    },
                    modifier = Modifier.fillMaxSize(),
                ) {
                    TownReadableContainer(
                        maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        when (ui.segment) {
                            WorkspaceSegment.FILES -> WorkspaceFilesBrowser(
                                workspace = activeWorkspace,
                                currentPath = ui.treePath,
                                query = ui.treeQuery,
                                tree = ui.treeData,
                                loading = ui.treeLoading,
                                error = ui.treeError,
                                restrictedNoticeName = ui.restrictedNoticeName,
                                onQueryChange = { activeController.setTreeQuery(it) },
                                onNavigateBreadcrumb = { activeController.navigateToBreadcrumb(it) },
                                onNavigateUp = { activeController.navigateUp() },
                                onClickEntry = { activeController.onEntryClicked(it) },
                                onDismissRestrictedNotice = { activeController.dismissRestrictedNotice() },
                                onRefresh = { activeController.refreshTree() },
                                searchOpen = filesSearchOpen,
                            )

                            WorkspaceSegment.GIT -> WorkspaceGitSection(
                                workspace = activeWorkspace,
                                subTab = ui.gitSubTab,
                                staged = ui.gitStaged,
                                git = ui.gitData,
                                loading = ui.gitLoading,
                                error = ui.gitError,
                                onSelectSubTab = { activeController.selectGitSubTab(it) },
                                onSelectStaged = { activeController.setGitStaged(it) },
                                onOpenDiff = { path, isStaged -> activeController.openDiff(path, isStaged) },
                                onSwitchToFiles = { activeController.selectSegment(WorkspaceSegment.FILES) },
                                onRefresh = { activeController.refreshGit() },
                                onShowToast = onShowToast,
                            )
                        }
                    }
                }
            }

            // P2-6: Measure exact local container top Y for Tabletop posture & check both pane heights.
            var bodyWindowTopDp by remember { mutableFloatStateOf(0f) }
            BoxWithConstraints(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .onGloballyPositioned { coords ->
                        bodyWindowTopDp = with(density) { coords.boundsInWindow().top.toDp().value }
                    },
            ) {
                val tabletopSplit = FoldablePosturePolicy.computeTabletopSplit(
                    availableHeightDp = maxHeight.value,
                    posture = posture,
                    topInsetDp = bodyWindowTopDp,
                )
                when {
                    tabletopSplit != null -> {
                        TownTabletopLayout(
                            topHalfHeight = tabletopSplit.leadingPaneDp.dp,
                            hingeGap = tabletopSplit.hingeGapDp.dp,
                            seamColor = colors.canvas,
                            modifier = Modifier.fillMaxSize(),
                            topPane = { browserContent() },
                            bottomPane = {
                                Column(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .background(colors.canvas)
                                        .padding(horizontal = 16.dp, vertical = 12.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    WorkspaceSelectorStrip(
                                        workspaces = ui.workspaces,
                                        selectedId = activeWorkspace.id,
                                        onSelect = { activeController.selectWorkspace(it) },
                                    )
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        WorkspaceToolbarChip(
                                            label = stringResource(R.string.workspace_tab_files),
                                            iconRes = R.drawable.ic_town_folder,
                                            onClick = { activeController.selectSegment(WorkspaceSegment.FILES) },
                                        )
                                        WorkspaceToolbarChip(
                                            label = stringResource(R.string.workspace_tab_git),
                                            iconRes = R.drawable.ic_town_history,
                                            onClick = { activeController.selectSegment(WorkspaceSegment.GIT) },
                                        )
                                        WorkspaceToolbarChip(
                                            label = stringResource(R.string.common_refresh),
                                            iconRes = R.drawable.ic_town_refresh,
                                            onClick = {
                                                when (ui.segment) {
                                                    WorkspaceSegment.FILES -> activeController.refreshTree()
                                                    WorkspaceSegment.GIT -> activeController.refreshGit()
                                                }
                                            },
                                        )
                                    }
                                }
                            },
                        )
                    }

                    splitMetrics != null -> {
                        TownTwoPaneLayout(
                            masterWidth = splitMetrics.leadingPaneDp.dp,
                            dividerWidth = splitMetrics.hingeGapDp.dp,
                            hingeAligned = posture is DisplayPostureState.BookPosture && splitMetrics.avoidsHingeOcclusion,
                            masterPane = browserContent,
                            detailPane = {
                                when {
                                    activeFilePath != null -> WorkspaceFileReaderView(
                                        relPath = activeFilePath,
                                        file = ui.fileData,
                                        loading = ui.fileLoading,
                                        error = ui.fileError,
                                        errorCode = ui.fileErrorCode,
                                        lineFilter = ui.fileLineFilter,
                                        wrapLines = ui.fileWrapLines,
                                        renderMarkdown = ui.fileRenderMarkdown,
                                        onBack = { activeController.closeFile() },
                                        onRefresh = { activeController.refreshActiveFile() },
                                        onFilterChange = { activeController.setFileLineFilter(it) },
                                        onToggleWrap = { activeController.toggleFileWrap() },
                                        onSelectMarkdownMode = { activeController.setFileRenderMarkdown(it) },
                                        onShowToast = onShowToast,
                                        modifier = Modifier.fillMaxSize(),
                                    )

                                    ui.activeDiffOpen -> WorkspaceDiffViewer(
                                        diffPath = ui.activeDiffPath,
                                        staged = ui.activeDiffStaged,
                                        diffData = ui.diffData,
                                        loading = ui.diffLoading,
                                        error = ui.diffError,
                                        wrapLines = ui.diffWrapLines,
                                        onBack = { activeController.closeDiff() },
                                        onRefresh = { activeController.refreshActiveDiff() },
                                        onSelectStaged = { activeController.setActiveDiffStaged(it) },
                                        onToggleWrap = { activeController.toggleDiffWrap() },
                                        onShowToast = onShowToast,
                                        modifier = Modifier.fillMaxSize(),
                                    )

                                    else -> TownEmptyDetailPane(
                                        iconRes = R.drawable.ic_town_folder,
                                        title = stringResource(R.string.workspace_title),
                                        subtitle = stringResource(R.string.fold_workspace_select_item_body),
                                        backgroundColor = colors.canvas,
                                    )
                                }
                            },
                        )
                    }

                    else -> browserContent()
                }
            }
        }
    }
}

@Composable
private fun WorkspaceSelectorStrip(
    workspaces: List<WorkspaceSummaryDto>,
    selectedId: String,
    onSelect: (String) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        workspaces.forEach { ws ->
            val selected = ws.id == selectedId
            val bg = if (selected) colors.ink else colors.muted
            val fg = if (selected) colors.onPrimary else colors.inkSecondary
            val branchFg = if (selected) colors.onPrimary.copy(alpha = 0.78f) else colors.inkMuted
            val dotColor = if (selected) colors.onPrimaryWarnDot else colors.warn

            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(TownTheme.shapes.pill)
                    .clickable(role = Role.Tab) {
                        if (!selected) {
                            haptics?.tick()
                            onSelect(ws.id)
                        }
                    },
                contentAlignment = Alignment.Center,
            ) {
                Row(
                    modifier = Modifier
                        .clip(TownTheme.shapes.pill)
                        .background(bg)
                        .then(
                            if (!selected) {
                                Modifier.border(0.5.dp, colors.borderHairline, TownTheme.shapes.pill)
                            } else {
                                Modifier
                            },
                        )
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = ws.name.ifBlank { ws.rootName.ifBlank { ws.id } },
                        style = TownTheme.typography.badge.copy(
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 12.5.sp,
                        ),
                        color = fg,
                        maxLines = 1,
                    )
                    if (ws.branch.isNotBlank()) {
                        Text(
                            text = ws.branch,
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                            color = branchFg,
                            maxLines = 1,
                        )
                    }
                    if (ws.dirtyCount > 0) {
                        Box(
                            modifier = Modifier
                                .size(6.dp)
                                .clip(CircleShape)
                                .background(dotColor),
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun WorkspaceLoadingBody(
    label: String,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Box(
        modifier = modifier.fillMaxWidth().padding(32.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            CircularProgressIndicator(
                modifier = Modifier.size(22.dp),
                strokeWidth = 2.dp,
                color = colors.inkMuted,
            )
            Text(
                text = label,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        }
    }
}

@Composable
internal fun WorkspaceToolbarChip(
    label: String,
    @DrawableRes iconRes: Int,
    onClick: () -> Unit,
    enabled: Boolean = true,
    tint: Color = TownTheme.colors.inkSecondary,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Box(
        modifier = Modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(TownTheme.shapes.control)
            .clickable(enabled = enabled, role = Role.Button) {
                haptics?.tick()
                onClick()
            },
        contentAlignment = Alignment.Center,
    ) {
        Row(
            modifier = Modifier
                .clip(TownTheme.shapes.control)
                .background(colors.muted)
                .border(0.5.dp, colors.borderHairline, TownTheme.shapes.control)
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = null,
                size = 14.dp,
                tint = if (enabled) tint else colors.inkSubtle,
            )
            Text(
                text = label,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                color = if (enabled) colors.ink else colors.inkSubtle,
                maxLines = 1,
            )
        }
    }
}

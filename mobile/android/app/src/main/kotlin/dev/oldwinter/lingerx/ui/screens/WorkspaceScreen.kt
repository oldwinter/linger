package dev.oldwinter.lingerx.ui.screens

import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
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
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTabItem
import dev.oldwinter.lingerx.ui.components.TownUnderlineTabs
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Desktop Companion Workspace Explorer: workspace selector, confined Files browser +
 * File Reader (code plate & Markdown preview), and Git Changes / Diff / Commits inspector.
 */
@Composable
fun WorkspaceScreen(
    initialCwd: String? = null,
    hostKey: String = "",
    nativeCoreActive: Boolean = false,
    onBack: () -> Unit,
    onOpenConnect: () -> Unit,
    onShowToast: (message: String, isError: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val scope = rememberCoroutineScope()
    val controller = remember(hostKey, nativeCoreActive) {
        WorkspaceController(
            scope = scope,
            gateway = if (nativeCoreActive) NativeWorkspaceGateway else PreviewWorkspaceGateway,
        )
    }
    val ui by controller.state.collectAsState()

    LaunchedEffect(controller, initialCwd) {
        controller.loadWorkspaces(initialCwd)
    }

    val consumeBackLocally = ui.isViewingSubScreen ||
        (ui.segment == WorkspaceSegment.FILES && ui.treePath.isNotEmpty())
    BackHandler(enabled = consumeBackLocally) {
        controller.handleBackPress()
    }

    val activeFilePath = ui.activeFilePath
    if (activeFilePath != null) {
        WorkspaceFileReaderView(
            relPath = activeFilePath,
            file = ui.fileData,
            loading = ui.fileLoading,
            error = ui.fileError,
            errorCode = ui.fileErrorCode,
            lineFilter = ui.fileLineFilter,
            wrapLines = ui.fileWrapLines,
            renderMarkdown = ui.fileRenderMarkdown,
            onBack = { controller.closeFile() },
            onRefresh = { controller.refreshActiveFile() },
            onFilterChange = { controller.setFileLineFilter(it) },
            onToggleWrap = { controller.toggleFileWrap() },
            onSelectMarkdownMode = { controller.setFileRenderMarkdown(it) },
            onShowToast = onShowToast,
            modifier = modifier,
        )
        return
    }

    if (ui.activeDiffOpen) {
        WorkspaceDiffViewer(
            diffPath = ui.activeDiffPath,
            staged = ui.activeDiffStaged,
            diffData = ui.diffData,
            loading = ui.diffLoading,
            error = ui.diffError,
            wrapLines = ui.diffWrapLines,
            onBack = { controller.closeDiff() },
            onRefresh = { controller.refreshActiveDiff() },
            onSelectStaged = { controller.setActiveDiffStaged(it) },
            onToggleWrap = { controller.toggleDiffWrap() },
            onShowToast = onShowToast,
            modifier = modifier,
        )
        return
    }

    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val activeWorkspace = ui.activeWorkspace

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush),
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
                        text = stringResource(R.string.workspace_count_subtitle, ui.workspaces.size),
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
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
                        controller.loadWorkspaces()
                    },
                )
            }
        }

        when (ui.accessState) {
            WorkspaceAccessState.NOT_CONNECTED -> {
                TownHairline(color = colors.borderHairline)
                WorkspaceEmptyState(
                    iconRes = R.drawable.ic_town_folder,
                    title = stringResource(R.string.workspace_empty_connect_title),
                    body = stringResource(R.string.workspace_empty_connect_body),
                    actionLabel = stringResource(R.string.workspace_empty_connect_cta),
                    onAction = onOpenConnect,
                    primaryAction = true,
                    modifier = Modifier.weight(1f).navigationBarsPadding(),
                )
                return
            }

            WorkspaceAccessState.COMPANION_REQUIRED -> {
                TownHairline(color = colors.borderHairline)
                WorkspaceEmptyState(
                    iconRes = R.drawable.ic_town_shield,
                    title = stringResource(R.string.workspace_unavailable_companion_title),
                    body = stringResource(R.string.workspace_unavailable_companion_body),
                    actionLabel = stringResource(R.string.common_refresh),
                    onAction = { controller.loadWorkspaces() },
                    modifier = Modifier.weight(1f).navigationBarsPadding(),
                )
                return
            }

            WorkspaceAccessState.UNAVAILABLE -> {
                TownHairline(color = colors.borderHairline)
                WorkspaceEmptyState(
                    iconRes = R.drawable.ic_town_shield,
                    title = stringResource(R.string.workspace_unavailable_title),
                    body = stringResource(R.string.workspace_unavailable_body),
                    actionLabel = stringResource(R.string.common_refresh),
                    onAction = { controller.loadWorkspaces() },
                    modifier = Modifier.weight(1f).navigationBarsPadding(),
                )
                return
            }

            WorkspaceAccessState.READY -> Unit
        }

        if (!ui.workspacesError.isNullOrBlank()) {
            WorkspaceErrorBanner(
                message = ui.workspacesError.orEmpty(),
                onRetry = { controller.loadWorkspaces() },
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }

        if (ui.loadingWorkspaces && !ui.workspacesLoaded) {
            TownHairline(color = colors.borderHairline)
            WorkspaceLoadingBody(
                label = stringResource(R.string.workspace_loading),
                modifier = Modifier.weight(1f).navigationBarsPadding(),
            )
            return
        }

        if (ui.workspaces.isEmpty() || activeWorkspace == null) {
            TownHairline(color = colors.borderHairline)
            WorkspaceEmptyState(
                iconRes = R.drawable.ic_town_folder,
                title = stringResource(R.string.workspace_empty_none_title),
                body = stringResource(R.string.workspace_empty_none_body),
                actionLabel = stringResource(R.string.common_refresh),
                onAction = { controller.loadWorkspaces() },
                modifier = Modifier.weight(1f).navigationBarsPadding(),
            )
            return
        }

        // Workspace selector strip
        WorkspaceSelectorStrip(
            workspaces = ui.workspaces,
            selectedId = activeWorkspace.id,
            onSelect = { controller.selectWorkspace(it) },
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
                controller.selectSegment(seg)
            },
        )

        TownReadableContainer(
            maxWidth = TownTheme.adaptive.wideReadableMaxWidth,
            modifier = Modifier.weight(1f).fillMaxWidth(),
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
                    onQueryChange = { controller.setTreeQuery(it) },
                    onNavigateBreadcrumb = { controller.navigateToBreadcrumb(it) },
                    onNavigateUp = { controller.navigateUp() },
                    onClickEntry = { controller.onEntryClicked(it) },
                    onDismissRestrictedNotice = { controller.dismissRestrictedNotice() },
                    onRefresh = { controller.refreshTree() },
                )

                WorkspaceSegment.GIT -> WorkspaceGitSection(
                    workspace = activeWorkspace,
                    subTab = ui.gitSubTab,
                    staged = ui.gitStaged,
                    git = ui.gitData,
                    loading = ui.gitLoading,
                    error = ui.gitError,
                    onSelectSubTab = { controller.selectGitSubTab(it) },
                    onSelectStaged = { controller.setGitStaged(it) },
                    onOpenDiff = { path, isStaged -> controller.openDiff(path, isStaged) },
                    onSwitchToFiles = { controller.selectSegment(WorkspaceSegment.FILES) },
                    onRefresh = { controller.refreshGit() },
                )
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
            val dotColor = if (selected) colors.onPrimary else colors.warn

            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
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
internal fun WorkspaceEmptyState(
    @DrawableRes iconRes: Int,
    title: String,
    body: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    primaryAction: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Box(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 28.dp, vertical = 32.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.muted),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = iconRes,
                    contentDescription = null,
                    size = 21.dp,
                    tint = colors.inkMuted,
                )
            }
            Spacer(Modifier.height(2.dp))
            Text(
                text = title,
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                textAlign = TextAlign.Center,
            )
            Text(
                text = body,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
            )
            if (!actionLabel.isNullOrBlank() && onAction != null) {
                Spacer(Modifier.height(6.dp))
                if (primaryAction) {
                    TownPrimaryButton(label = actionLabel, onClick = onAction)
                } else {
                    TownSecondaryButton(label = actionLabel, onClick = onAction)
                }
            }
        }
    }
}

@Composable
internal fun WorkspaceErrorBanner(
    message: String,
    onRetry: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.dangerSoft)
            .border(0.75.dp, colors.danger.copy(alpha = 0.25f), RoundedCornerShape(10.dp))
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_town_alert,
            contentDescription = null,
            size = 16.dp,
            tint = colors.danger,
        )
        Text(
            text = message.ifBlank { stringResource(R.string.workspace_err_generic) },
            style = TownTheme.typography.meta,
            color = colors.danger,
            modifier = Modifier.weight(1f),
        )
        if (onRetry != null) {
            Text(
                text = stringResource(R.string.common_retry),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.danger,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onRetry()
                    }
                    .padding(horizontal = 8.dp, vertical = 6.dp),
            )
        }
    }
}

@Composable
internal fun WorkspaceNoticeBanner(
    message: String,
    isWarning: Boolean = false,
    onDismiss: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val bg = if (isWarning) colors.warnSoft else colors.muted
    val fg = if (isWarning) colors.warnText else colors.inkSecondary
    val border = if (isWarning) colors.warn.copy(alpha = 0.28f) else colors.borderHairline

    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(bg)
            .border(0.75.dp, border, RoundedCornerShape(10.dp))
            .padding(start = 12.dp, end = if (onDismiss != null) 4.dp else 12.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownIcon(
            resId = if (isWarning) R.drawable.ic_town_shield else R.drawable.ic_town_info,
            contentDescription = null,
            size = 15.dp,
            tint = fg,
        )
        Text(
            text = message,
            style = TownTheme.typography.meta,
            color = fg,
            modifier = Modifier.weight(1f),
        )
        if (onDismiss != null) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_close,
                contentDescription = stringResource(R.string.workspace_dismiss_a11y),
                iconSize = 14.dp,
                tint = fg,
                onClick = {
                    haptics?.tick()
                    onDismiss()
                },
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

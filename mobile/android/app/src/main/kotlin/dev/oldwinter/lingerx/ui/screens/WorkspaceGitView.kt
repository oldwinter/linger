package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.collectIsDraggedAsState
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
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.DiffChunk
import dev.oldwinter.lingerx.core.DiffLineKind
import dev.oldwinter.lingerx.core.WorkspaceGitCommitDto
import dev.oldwinter.lingerx.core.WorkspaceGitFileChangeDto
import dev.oldwinter.lingerx.core.WorkspaceGitResponseDto
import dev.oldwinter.lingerx.core.WorkspaceGitSubTab
import dev.oldwinter.lingerx.core.WorkspaceGitTone
import dev.oldwinter.lingerx.core.WorkspaceRelativeTime
import dev.oldwinter.lingerx.core.WorkspaceSummaryDto
import dev.oldwinter.lingerx.core.classifyGitFile
import dev.oldwinter.lingerx.core.filterGitFilesByStage
import dev.oldwinter.lingerx.core.groupDiffLines
import dev.oldwinter.lingerx.core.parseWorkspaceRelativeTime
import dev.oldwinter.lingerx.core.workspaceFileBasename
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

private const val WORKSPACE_DIFF_MAX_CHUNK_LINES = 40

private fun boundDiffChunks(
    chunks: List<DiffChunk>,
    maxLines: Int = WORKSPACE_DIFF_MAX_CHUNK_LINES,
): List<DiffChunk> {
    if (chunks.isEmpty()) return emptyList()
    val out = ArrayList<DiffChunk>(chunks.size)
    for (chunk in chunks) {
        val lines = chunk.text.split('\n')
        if (lines.size <= maxLines) {
            out.add(chunk)
        } else {
            var idx = 0
            while (idx < lines.size) {
                val end = minOf(idx + maxLines, lines.size)
                out.add(DiffChunk(chunk.kind, lines.subList(idx, end).joinToString("\n")))
                idx = end
            }
        }
    }
    return out
}

/**
 * Git segment inside WorkspaceScreen: branch & ahead/behind/dirty summary header,
 * Changes sub-tab (Unstaged/Staged toggle, status badges M/A/D/?/R, tap to inspect diff),
 * and Commits sub-tab (recent commit log with short hash, message, author, relative date).
 */
@Composable
fun WorkspaceGitSection(
    workspace: WorkspaceSummaryDto,
    subTab: WorkspaceGitSubTab,
    staged: Boolean,
    git: WorkspaceGitResponseDto?,
    loading: Boolean,
    error: String?,
    onSelectSubTab: (WorkspaceGitSubTab) -> Unit,
    onSelectStaged: (Boolean) -> Unit,
    onOpenDiff: (diffPath: String, staged: Boolean) -> Unit,
    onSwitchToFiles: () -> Unit,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
    onShowToast: ((message: String, isError: Boolean) -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    val copiedShaToast = stringResource(R.string.workspace_commit_sha_copied_toast)

    if (loading && git == null) {
        WorkspaceLoadingBody(
            label = stringResource(R.string.workspace_git_loading),
            modifier = modifier.fillMaxSize().navigationBarsPadding(),
        )
        return
    }

    val isGitRepo = workspace.isGit || (git?.isGit == true)
    if (!isGitRepo) {
        LazyColumn(
            modifier = modifier
                .fillMaxSize()
                .background(colors.canvasFlush)
                .navigationBarsPadding(),
        ) {
            item(key = "__not_git_repo__") {
                Box(
                    modifier = Modifier.fillParentMaxSize(),
                    contentAlignment = Alignment.Center,
                ) {
                    TownEmptyState(
                        iconRes = R.drawable.ic_town_folder,
                        title = stringResource(R.string.workspace_git_not_repo_title),
                        subtitle = stringResource(R.string.workspace_git_not_repo_body),
                        actionLabel = stringResource(R.string.workspace_git_browse_files_cta),
                        onAction = onSwitchToFiles,
                    )
                }
            }
        }
        return
    }

    val branch = git?.branch?.takeIf { it.isNotBlank() }
        ?: workspace.branch.takeIf { it.isNotBlank() }
        ?: stringResource(R.string.workspace_git_detached)
    val headSha = git?.headSha?.takeIf { it.isNotBlank() } ?: workspace.headSha
    val headSubject = git?.headSubject?.takeIf { it.isNotBlank() } ?: workspace.headSubject
    val ahead = git?.ahead ?: workspace.ahead
    val behind = git?.behind ?: workspace.behind
    val dirtyCount = git?.dirtyCount ?: workspace.dirtyCount
    val allFiles = git?.files.orEmpty()
    val commits = git?.commits.orEmpty()

    val unstagedFiles = remember(allFiles) { filterGitFilesByStage(allFiles, staged = false) }
    val stagedFiles = remember(allFiles) { filterGitFilesByStage(allFiles, staged = true) }
    val visibleFiles = if (staged) stagedFiles else unstagedFiles

    LazyColumn(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush)
            .navigationBarsPadding(),
        contentPadding = PaddingValues(top = 12.dp, bottom = 28.dp),
    ) {
        if (!error.isNullOrBlank()) {
            item(key = "__git_err__") {
                TownNoticeBanner(
                    message = error.ifBlank { stringResource(R.string.workspace_err_generic) },
                    isError = true,
                    actionLabel = stringResource(R.string.common_retry),
                    onAction = onRefresh,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                )
            }
        }

        // Branch & ahead/behind/dirty summary header card
        item(key = "__branch_header__") {
            WorkspaceGitSummaryCard(
                branch = branch,
                displayPath = workspace.displayPath,
                headSha = headSha,
                headSubject = headSubject,
                ahead = ahead,
                behind = behind,
                dirtyCount = dirtyCount,
                modifier = Modifier.padding(horizontal = 16.dp),
            )
            Spacer(Modifier.height(10.dp))
        }

        // Sub-tab switcher: Changes vs Commits
        item(key = "__subtab_bar__") {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TownSegmentedPill(
                    options = listOf(
                        WorkspaceGitSubTab.CHANGES.name to stringResource(R.string.workspace_git_subtab_changes),
                        WorkspaceGitSubTab.COMMITS.name to stringResource(R.string.workspace_git_subtab_commits),
                    ),
                    selectedKey = subTab.name,
                    onSelect = { key ->
                        val next = WorkspaceGitSubTab.entries.firstOrNull { it.name == key }
                            ?: WorkspaceGitSubTab.CHANGES
                        onSelectSubTab(next)
                    },
                    width = null,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            Spacer(Modifier.height(8.dp))
        }

        when (subTab) {
            WorkspaceGitSubTab.CHANGES -> {
                // Staged / Unstaged toggle + full diff button
                item(key = "__changes_controls__") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownSegmentedPill(
                            options = listOf(
                                "unstaged" to stringResource(R.string.workspace_git_mode_unstaged_count, unstagedFiles.size),
                                "staged" to stringResource(R.string.workspace_git_mode_staged_count, stagedFiles.size),
                            ),
                            selectedKey = if (staged) "staged" else "unstaged",
                            onSelect = { key -> onSelectStaged(key == "staged") },
                            width = null,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        if (dirtyCount > 0) {
                            TownSecondaryButton(
                                label = stringResource(R.string.workspace_git_view_full_diff),
                                onClick = { onOpenDiff("", staged) },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                }

                if (allFiles.isEmpty()) {
                    item(key = "__git_clean__") {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_check,
                            title = stringResource(R.string.workspace_git_clean_title),
                            subtitle = stringResource(R.string.workspace_git_clean_body),
                            actionLabel = stringResource(R.string.common_refresh),
                            onAction = onRefresh,
                        )
                    }
                } else if (visibleFiles.isEmpty()) {
                    item(key = "__git_stage_empty__") {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_check,
                            title = stringResource(
                                if (staged) R.string.workspace_git_no_staged_title else R.string.workspace_git_no_unstaged_title,
                            ),
                            subtitle = stringResource(
                                if (staged) R.string.workspace_git_no_staged_body else R.string.workspace_git_no_unstaged_body,
                            ),
                            actionLabel = stringResource(
                                if (staged) R.string.workspace_git_switch_unstaged_cta else R.string.workspace_git_switch_staged_cta,
                            ),
                            onAction = { onSelectStaged(!staged) },
                        )
                    }
                } else {
                    item(key = "__changes_header__") {
                        Text(
                            text = stringResource(R.string.workspace_git_changed_files_header, visibleFiles.size),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                        )
                        TownHairline(color = colors.borderHairline)
                    }
                    itemsIndexed(
                        items = visibleFiles,
                        key = { _, file -> "${if (staged) "s" else "u"}:${file.path}" },
                    ) { idx, file ->
                        if (idx > 0) {
                            TownHairline(startInset = 56.dp, color = colors.dividerInset)
                        }
                        WorkspaceGitFileRow(
                            file = file,
                            onClick = {
                                haptics?.tick()
                                onOpenDiff(file.path, staged)
                            },
                        )
                    }
                }
            }

            WorkspaceGitSubTab.COMMITS -> {
                if (commits.isEmpty()) {
                    item(key = "__commits_empty__") {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_library,
                            title = stringResource(R.string.workspace_commits_empty_title),
                            subtitle = stringResource(R.string.workspace_commits_empty_body),
                            actionLabel = stringResource(R.string.common_refresh),
                            onAction = onRefresh,
                        )
                    }
                } else {
                    item(key = "__commits_header__") {
                        Text(
                            text = stringResource(R.string.workspace_commits_header, commits.size),
                            style = TownTheme.typography.eyebrow,
                            color = colors.inkMuted,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                        )
                        TownHairline(color = colors.borderHairline)
                    }
                    itemsIndexed(
                        items = commits,
                        key = { idx, cm -> cm.sha.ifBlank { "commit_$idx" } },
                    ) { idx, commit ->
                        if (idx > 0) {
                            TownHairline(startInset = 16.dp, color = colors.dividerInset)
                        }
                        WorkspaceGitCommitRow(
                            commit = commit,
                            onCopySha = { sha ->
                                clipboard.setText(AnnotatedString(sha))
                                haptics?.confirm()
                                onShowToast?.invoke(copiedShaToast, false)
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
private fun WorkspaceGitSummaryCard(
    branch: String,
    displayPath: String,
    headSha: String,
    headSubject: String,
    ahead: Int,
    behind: Int,
    dirtyCount: Int,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Column(
        modifier = modifier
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
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = branch,
                    style = TownTheme.typography.cardTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (displayPath.isNotBlank()) {
                    Text(
                        text = displayPath,
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (dirtyCount == 0) {
                TownBadge(
                    label = stringResource(R.string.workspace_git_clean),
                    dotColor = colors.successDot,
                )
            } else {
                TownBadge(
                    label = stringResource(R.string.workspace_git_dirty_count, dirtyCount),
                    dotColor = colors.warn,
                )
            }
        }

        if (headSha.isNotBlank() || ahead > 0 || behind > 0) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (headSha.isNotBlank()) {
                    TownBadge(
                        label = headSha,
                        dotColor = colors.infoDot,
                    )
                }
                if (ahead > 0) {
                    TownBadge(
                        label = stringResource(R.string.workspace_git_ahead, ahead),
                        dotColor = colors.successDot,
                    )
                }
                if (behind > 0) {
                    TownBadge(
                        label = stringResource(R.string.workspace_git_behind, behind),
                        dotColor = colors.warn,
                    )
                }
            }
        }

        if (headSubject.isNotBlank()) {
            Text(
                text = headSubject,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun WorkspaceGitFileRow(
    file: WorkspaceGitFileChangeDto,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val classification = remember(file) { classifyGitFile(file) }
    val badgeDot = when (classification.tone) {
        WorkspaceGitTone.SUCCESS -> colors.successDot
        WorkspaceGitTone.DANGER -> colors.dangerDot
        WorkspaceGitTone.WARNING -> colors.warn
        WorkspaceGitTone.INFO -> colors.infoDot
        WorkspaceGitTone.BRAND -> colors.inkSubtle
    }
    val openDiffA11y = stringResource(R.string.workspace_git_open_diff_a11y, file.path)

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .semantics { contentDescription = openDiffA11y }
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        TownBadge(
            label = classification.badge,
            dotColor = badgeDot,
        )

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = file.path,
                style = TownTheme.typography.rowTitle.copy(fontSize = 14.sp),
                color = colors.ink,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (file.origPath.isNotBlank()) {
                Text(
                    text = stringResource(R.string.workspace_git_renamed_from, file.origPath),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        val addN = file.additions ?: 0
        val delN = file.deletions ?: 0
        if (addN > 0 || delN > 0) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(5.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (addN > 0) {
                    Text(
                        text = "+$addN",
                        style = TownTheme.typography.code.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.successText,
                        maxLines = 1,
                    )
                }
                if (delN > 0) {
                    Text(
                        text = "-$delN",
                        style = TownTheme.typography.code.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.danger,
                        maxLines = 1,
                    )
                }
            }
        }

        TownIcon(
            resId = R.drawable.ic_town_chevron_right,
            contentDescription = null,
            size = 15.dp,
            tint = colors.inkSubtle,
        )
    }
}

@Composable
private fun WorkspaceGitCommitRow(
    commit: WorkspaceGitCommitDto,
    onCopySha: (String) -> Unit,
) {
    val colors = TownTheme.colors
    val relTime = remember(commit.committedAt) { parseWorkspaceRelativeTime(commit.committedAt) }
    val dateLabel = when (relTime) {
        WorkspaceRelativeTime.Empty -> ""
        WorkspaceRelativeTime.JustNow -> stringResource(R.string.workspace_rel_just_now)
        is WorkspaceRelativeTime.Minutes -> stringResource(R.string.workspace_rel_minutes, relTime.count)
        is WorkspaceRelativeTime.Hours -> stringResource(R.string.workspace_rel_hours, relTime.count)
        is WorkspaceRelativeTime.Days -> stringResource(R.string.workspace_rel_days, relTime.count)
        is WorkspaceRelativeTime.DateLabel -> relTime.isoDate
    }
    val shortHash = commit.shortSha.ifBlank { commit.sha.take(8) }
    val copyableSha = commit.sha.ifBlank { shortHash }
    val copyShaA11y = if (shortHash.isNotBlank()) {
        stringResource(R.string.workspace_commit_copy_sha_a11y, shortHash)
    } else {
        ""
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .then(
                if (copyableSha.isNotBlank()) {
                    Modifier
                        .semantics {
                            if (copyShaA11y.isNotBlank()) contentDescription = copyShaA11y
                        }
                        .clickable(role = Role.Button) { onCopySha(copyableSha) }
                } else {
                    Modifier
                },
            )
            .padding(horizontal = 16.dp, vertical = 11.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (shortHash.isNotBlank()) {
                Box(
                    modifier = Modifier
                        .clip(RoundedCornerShape(5.dp))
                        .background(colors.muted)
                        .padding(horizontal = 7.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = shortHash,
                        style = TownTheme.typography.code.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.inkSecondary,
                        maxLines = 1,
                    )
                }
            }
            Text(
                text = commit.author,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (dateLabel.isNotBlank()) {
                Text(
                    text = dateLabel,
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkSubtle,
                    maxLines = 1,
                )
            }
        }
        Text(
            text = commit.subject,
            style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
            color = colors.ink,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Full-screen Unified Diff Viewer matching TownTheme's obsidian terminal/diff palette
 * (diffAdd/diffAddBg, diffDel/diffDelBg, diffHunk, codePlate*).
 */
@Composable
fun WorkspaceDiffViewer(
    diffPath: String,
    staged: Boolean,
    diffData: WorkspaceGitResponseDto?,
    loading: Boolean,
    error: String?,
    wrapLines: Boolean,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onSelectStaged: (Boolean) -> Unit,
    onToggleWrap: () -> Unit,
    onShowToast: (message: String, isError: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current

    val fullDiffTitle = stringResource(R.string.workspace_diff_full_title)
    val copiedDiffToast = stringResource(R.string.workspace_diff_copied_toast)
    val title = remember(diffPath, fullDiffTitle) {
        if (diffPath.isBlank()) fullDiffTitle else workspaceFileBasename(diffPath).ifBlank { diffPath }
    }
    val rawDiff = diffData?.diff.orEmpty()
    val chunks = remember(rawDiff) { boundDiffChunks(groupDiffLines(rawDiff)) }
    var sharedHScrollPx by remember(rawDiff, wrapLines) { mutableIntStateOf(0) }
    var activeHScrollChunk by remember(rawDiff, wrapLines) { mutableStateOf<Int?>(null) }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush),
    ) {
        // Header bar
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
                Text(
                    text = title,
                    style = TownTheme.typography.subScreenTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (diffPath.isNotBlank()) {
                    Text(
                        text = diffPath,
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (rawDiff.isNotBlank()) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_copy,
                    contentDescription = stringResource(R.string.workspace_diff_copy),
                    iconSize = 17.dp,
                    tint = colors.inkMuted,
                    onClick = {
                        clipboard.setText(AnnotatedString(rawDiff))
                        haptics?.confirm()
                        onShowToast(copiedDiffToast, false)
                    },
                )
            }
            if (loading) {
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
                    contentDescription = stringResource(R.string.common_refresh),
                    iconSize = 17.dp,
                    tint = colors.inkMuted,
                    onClick = {
                        haptics?.tick()
                        onRefresh()
                    },
                )
            }
        }

        // Unstaged / Staged switcher
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 4.dp),
        ) {
            TownSegmentedPill(
                options = listOf(
                    "unstaged" to stringResource(R.string.workspace_git_mode_unstaged),
                    "staged" to stringResource(R.string.workspace_git_mode_staged),
                ),
                selectedKey = if (staged) "staged" else "unstaged",
                onSelect = { key -> onSelectStaged(key == "staged") },
                width = null,
                modifier = Modifier.fillMaxWidth(),
            )
        }

        TownHairline(color = colors.borderHairline)

        if (!error.isNullOrBlank()) {
            TownNoticeBanner(
                message = error.ifBlank { stringResource(R.string.workspace_err_generic) },
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = onRefresh,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            )
        }
        if (diffData != null && diffData.diffTruncated) {
            TownNoticeBanner(
                message = stringResource(R.string.workspace_diff_truncated_banner),
                isError = false,
                isWarning = true,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }

        // Obsidian diff plate
        Column(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 12.dp, vertical = 10.dp)
                .clip(TownTheme.shapes.card)
                .border(0.75.dp, colors.codePlateBorder, TownTheme.shapes.card)
                .background(colors.codePlateBg),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.codePlateHeader)
                    .padding(start = 12.dp, end = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = "${stringResource(R.string.workspace_diff_plate_label)} \u00B7 ${
                        stringResource(if (staged) R.string.workspace_git_mode_staged else R.string.workspace_git_mode_unstaged)
                    }",
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                    color = colors.codePlateMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier
                        .heightIn(min = TownTheme.spacing.touchTarget)
                        .clip(RoundedCornerShape(7.dp))
                        .clickable(role = Role.Button) {
                            haptics?.tick()
                            onToggleWrap()
                        }
                        .padding(horizontal = 10.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(
                            if (wrapLines) R.string.workspace_file_wrap_on else R.string.workspace_file_wrap_off,
                        ),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.codePlateInk,
                        maxLines = 1,
                    )
                }
            }
            TownHairline(color = colors.codePlateBorder)

            when {
                loading && diffData == null -> {
                    WorkspaceLoadingBody(
                        label = stringResource(R.string.workspace_diff_loading),
                        modifier = Modifier.weight(1f),
                    )
                }

                chunks.isEmpty() -> {
                    Box(
                        modifier = Modifier.fillMaxSize().padding(16.dp),
                        contentAlignment = Alignment.TopStart,
                    ) {
                        Text(
                            text = stringResource(R.string.workspace_diff_empty),
                            style = TownTheme.typography.code,
                            color = colors.codePlateMuted,
                        )
                    }
                }

                else -> {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(vertical = 8.dp),
                    ) {
                        itemsIndexed(
                            items = chunks,
                            key = { idx, chunk -> "${idx}_${chunk.kind.name}" },
                        ) { idx, chunk ->
                            DiffChunkBlock(
                                chunk = chunk,
                                softWrap = wrapLines,
                                sharedHScrollPx = sharedHScrollPx,
                                isHorizontalDriver = activeHScrollChunk == idx,
                                onBecomeHorizontalDriver = { activeHScrollChunk = idx },
                                onHorizontalScrollChanged = { sharedHScrollPx = it },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun DiffChunkBlock(
    chunk: DiffChunk,
    softWrap: Boolean,
    sharedHScrollPx: Int,
    isHorizontalDriver: Boolean,
    onBecomeHorizontalDriver: () -> Unit,
    onHorizontalScrollChanged: (Int) -> Unit,
) {
    val colors = TownTheme.colors
    val (fg, bg) = when (chunk.kind) {
        DiffLineKind.ADDITION -> colors.diffAdd to colors.diffAddBg
        DiffLineKind.DELETION -> colors.diffDel to colors.diffDelBg
        DiffLineKind.HUNK -> colors.diffHunk to colors.diffHunk.copy(alpha = 0.14f)
        DiffLineKind.HEADER -> colors.codePlateMuted to Color.Transparent
        DiffLineKind.CONTEXT -> colors.codePlateInk to Color.Transparent
    }
    if (softWrap) {
        SelectionContainer {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(bg)
                    .padding(horizontal = 10.dp, vertical = 1.dp),
            ) {
                Text(
                    text = chunk.text,
                    style = TownTheme.typography.code.copy(lineHeight = 17.5.sp),
                    color = fg,
                    softWrap = true,
                )
            }
        }
    } else {
        val hScroll = rememberScrollState()
        val isDragged by hScroll.interactionSource.collectIsDraggedAsState()
        LaunchedEffect(isDragged) {
            if (isDragged) {
                onBecomeHorizontalDriver()
            }
        }
        LaunchedEffect(hScroll.value, isHorizontalDriver) {
            if (isHorizontalDriver) {
                onHorizontalScrollChanged(hScroll.value)
            }
        }
        LaunchedEffect(sharedHScrollPx, hScroll.maxValue, isHorizontalDriver) {
            if (!isHorizontalDriver) {
                val target = sharedHScrollPx.coerceAtMost(hScroll.maxValue)
                if (hScroll.value != target) {
                    hScroll.scrollTo(target)
                }
            }
        }
        SelectionContainer {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(bg),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(hScroll)
                        .padding(horizontal = 10.dp, vertical = 1.dp),
                ) {
                    Text(
                        text = chunk.text,
                        style = TownTheme.typography.code.copy(lineHeight = 17.5.sp),
                        color = fg,
                        softWrap = false,
                    )
                }
            }
        }
    }
}

package dev.oldwinter.lingerx.ui.screens

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.collectIsDraggedAsState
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.WorkspaceFileResponseDto
import dev.oldwinter.lingerx.core.WorkspaceNumberedLine
import dev.oldwinter.lingerx.core.WorkspaceSummaryDto
import dev.oldwinter.lingerx.core.WorkspaceTreeEntryDto
import dev.oldwinter.lingerx.core.WorkspaceTreeResponseDto
import dev.oldwinter.lingerx.core.buildWorkspaceBreadcrumbs
import dev.oldwinter.lingerx.core.filterWorkspaceFileLines
import dev.oldwinter.lingerx.core.formatWorkspaceByteSize
import dev.oldwinter.lingerx.core.isMarkdownWorkspaceFile
import dev.oldwinter.lingerx.core.workspaceFileBasename
import dev.oldwinter.lingerx.core.workspaceFileKindLabel
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownEmptyState
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownNaturePalette
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale

private const val WORKSPACE_CODE_CHUNK_LINES = 40

/**
 * Confined directory browser with filename search, breadcrumb stack, metadata,
 * restricted-file notices, and truncation warnings.
 */
@Composable
fun WorkspaceFilesBrowser(
    workspace: WorkspaceSummaryDto,
    currentPath: String,
    query: String,
    tree: WorkspaceTreeResponseDto?,
    loading: Boolean,
    error: String?,
    restrictedNoticeName: String?,
    onQueryChange: (String) -> Unit,
    onNavigateBreadcrumb: (String) -> Unit,
    onNavigateUp: () -> Unit,
    onClickEntry: (WorkspaceTreeEntryDto) -> Unit,
    onDismissRestrictedNotice: () -> Unit,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
    searchOpen: Boolean = false,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val crumbs = remember(workspace.name, currentPath) {
        buildWorkspaceBreadcrumbs(workspace.name.ifBlank { workspace.rootName }, currentPath)
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush),
    ) {
        // Collapsible inline search field revealed from header search icon (DESIGN.md 8.1)
        AnimatedVisibility(
            visible = searchOpen || query.isNotBlank(),
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            TownTextField(
                value = query,
                onValueChange = onQueryChange,
                placeholder = stringResource(R.string.workspace_files_search_placeholder),
                leadingIconRes = R.drawable.ic_town_search,
                singleLine = true,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            )
        }

        // Breadcrumb stack
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            crumbs.forEachIndexed { idx, crumb ->
                if (idx > 0) {
                    Text(
                        text = "/",
                        style = TownTheme.typography.badge,
                        color = colors.inkSubtle,
                    )
                }
                val bg = if (crumb.isCurrent) colors.ink else colors.muted
                val fg = if (crumb.isCurrent) colors.onPrimary else colors.inkSecondary
                Box(
                    modifier = Modifier
                        .heightIn(min = TownTheme.spacing.touchTarget)
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(enabled = !crumb.isCurrent, role = Role.Button) {
                            haptics?.tick()
                            onNavigateBreadcrumb(crumb.path)
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(bg)
                            .padding(horizontal = 9.dp, vertical = 5.dp),
                    ) {
                        Text(
                            text = crumb.label,
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                            color = fg,
                            maxLines = 1,
                        )
                    }
                }
            }
        }

        TownHairline(color = colors.borderHairline, modifier = Modifier.padding(top = 4.dp))

        if (!restrictedNoticeName.isNullOrBlank()) {
            TownNoticeBanner(
                message = stringResource(R.string.workspace_files_restricted_notice, restrictedNoticeName),
                isError = false,
                isWarning = true,
                onDismiss = onDismissRestrictedNotice,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }
        if (!error.isNullOrBlank()) {
            TownNoticeBanner(
                message = error.ifBlank { stringResource(R.string.workspace_err_generic) },
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = onRefresh,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }
        if (tree != null && tree.truncated) {
            TownNoticeBanner(
                message = stringResource(R.string.workspace_files_truncated_banner, tree.entries.size),
                isError = false,
                isWarning = false,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }

        when {
            loading && tree == null -> {
                WorkspaceLoadingBody(
                    label = stringResource(R.string.workspace_files_loading),
                    modifier = Modifier.weight(1f).navigationBarsPadding(),
                )
            }

            tree == null || (tree.entries.isEmpty() && currentPath.isEmpty()) -> {
                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .navigationBarsPadding(),
                ) {
                    item(key = "__files_empty_root__") {
                        Box(
                            modifier = Modifier.fillParentMaxSize(),
                            contentAlignment = Alignment.Center,
                        ) {
                            TownEmptyState(
                                iconRes = R.drawable.ic_town_folder,
                                title = stringResource(R.string.workspace_files_empty_title),
                                subtitle = stringResource(R.string.workspace_files_empty_body),
                                actionLabel = stringResource(R.string.common_refresh),
                                onAction = onRefresh,
                            )
                        }
                    }
                }
            }

            else -> {
                val showQueryPaths = query.trim().isNotEmpty()
                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .navigationBarsPadding(),
                    contentPadding = PaddingValues(bottom = 24.dp),
                ) {
                    if (currentPath.isNotEmpty()) {
                        item(key = "__up_dir__") {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 52.dp)
                                    .clickable(role = Role.Button) {
                                        haptics?.tick()
                                        onNavigateUp()
                                    }
                                    .padding(horizontal = 16.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                TownIcon(
                                    resId = R.drawable.ic_town_back,
                                    contentDescription = null,
                                    size = 17.dp,
                                    tint = colors.inkMuted,
                                )
                                Text(
                                    text = stringResource(R.string.workspace_files_up_dir),
                                    style = TownTheme.typography.rowTitle,
                                    color = colors.inkMuted,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                            TownHairline(startInset = 46.dp, color = colors.dividerInset)
                        }
                    }

                    if (tree.entries.isEmpty()) {
                        item(key = "__empty_sub__") {
                            TownEmptyState(
                                iconRes = R.drawable.ic_town_folder,
                                title = stringResource(R.string.workspace_files_empty_title),
                                subtitle = stringResource(R.string.workspace_files_empty_body),
                                actionLabel = stringResource(R.string.common_refresh),
                                onAction = onRefresh,
                            )
                        }
                    } else {
                        itemsIndexed(
                            items = tree.entries,
                            key = { _, entry -> "${entry.kind}:${entry.path}" },
                        ) { index, entry ->
                            if (index > 0) {
                                TownHairline(startInset = 46.dp, color = colors.dividerInset)
                            }
                            WorkspaceTreeEntryRow(
                                entry = entry,
                                showRelativePath = showQueryPaths && entry.path != entry.name,
                                onClick = {
                                    haptics?.tick()
                                    onClickEntry(entry)
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun WorkspaceTreeEntryRow(
    entry: WorkspaceTreeEntryDto,
    showRelativePath: Boolean,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val iconRes = when {
        entry.isDir -> R.drawable.ic_town_folder
        entry.restricted -> R.drawable.ic_town_lock
        else -> R.drawable.ic_town_library
    }
    val iconTint = when {
        entry.isDir -> TownNaturePalette.Acorn
        entry.restricted -> colors.warn
        else -> colors.inkMuted
    }
    val kindLabel = workspaceFileKindLabel(entry)
    val metaText = when {
        showRelativePath -> buildString {
            append(entry.path)
            if (!entry.isDir && !entry.restricted) {
                append(" \u00B7 ")
                append(formatWorkspaceByteSize(entry.sizeBytes))
            }
        }
        entry.isDir -> stringResource(R.string.workspace_files_folder_kind)
        entry.restricted -> ""
        else -> buildString {
            append(formatWorkspaceByteSize(entry.sizeBytes))
            if (kindLabel.isNotEmpty()) {
                append(" \u00B7 ")
                append(kindLabel)
            }
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 54.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        TownIcon(
            resId = iconRes,
            contentDescription = null,
            size = 18.dp,
            tint = iconTint,
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = entry.name.ifBlank { entry.path },
                style = TownTheme.typography.rowTitle,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (metaText.isNotEmpty()) {
                Text(
                    text = metaText,
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (entry.restricted) {
            TownBadge(
                label = stringResource(R.string.workspace_files_restricted_badge),
                dotColor = colors.warn,
            )
        } else {
            TownIcon(
                resId = R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 15.dp,
                tint = colors.inkSubtle,
            )
        }
    }
}

/**
 * Full-screen read-only File Reader: line-numbered monospace code plate with horizontal
 * scroll or wrap toggle, in-file line filter, copy file/path actions, Markdown rendered
 * toggle via TownMarkdown for .md files, and truncation/binary notices.
 */
@Composable
fun WorkspaceFileReaderView(
    relPath: String,
    file: WorkspaceFileResponseDto?,
    loading: Boolean,
    error: String?,
    errorCode: String?,
    lineFilter: String,
    wrapLines: Boolean,
    renderMarkdown: Boolean,
    onBack: () -> Unit,
    onRefresh: () -> Unit,
    onFilterChange: (String) -> Unit,
    onToggleWrap: () -> Unit,
    onSelectMarkdownMode: (Boolean) -> Unit,
    onShowToast: (message: String, isError: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current

    val title = remember(relPath, file?.name) {
        file?.name?.takeIf { it.isNotBlank() }
            ?: workspaceFileBasename(relPath).ifBlank { relPath }
    }
    val isMarkdown = remember(relPath, file?.language, file?.isBinary) {
        file?.isBinary != true && isMarkdownWorkspaceFile(relPath, file?.language.orEmpty())
    }
    val copiedContentToast = stringResource(R.string.workspace_file_copied_content_toast)
    val copiedPathToast = stringResource(R.string.workspace_file_copied_path_toast)
    val sensitiveErrorText = stringResource(R.string.workspace_file_sensitive_error)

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
                Text(
                    text = relPath,
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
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

        // Metadata & quick actions strip
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (file != null) {
                if (file.language.isNotBlank()) {
                    TownBadge(
                        label = file.language,
                        dotColor = colors.infoDot,
                    )
                }
                TownBadge(label = formatWorkspaceByteSize(file.sizeBytes))
                if (!file.isBinary) {
                    TownBadge(label = stringResource(R.string.workspace_file_lines_count, file.lineCount))
                }
            }
            WorkspaceToolbarChip(
                label = stringResource(R.string.workspace_file_copy_path),
                iconRes = R.drawable.ic_town_copy,
                onClick = {
                    clipboard.setText(AnnotatedString(relPath))
                    haptics?.confirm()
                    onShowToast(copiedPathToast, false)
                },
            )
            if (file != null && !file.isBinary && file.content.isNotEmpty()) {
                WorkspaceToolbarChip(
                    label = stringResource(R.string.workspace_file_copy_content),
                    iconRes = R.drawable.ic_town_copy,
                    onClick = {
                        clipboard.setText(AnnotatedString(file.content))
                        haptics?.confirm()
                        onShowToast(copiedContentToast, false)
                    },
                )
            }
        }

        // Markdown Preview / Source toggle when viewing a Markdown file
        if (isMarkdown && file != null && file.content.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TownSegmentedPill(
                    options = listOf(
                        "preview" to stringResource(R.string.workspace_file_md_preview),
                        "source" to stringResource(R.string.workspace_file_md_source),
                    ),
                    selectedKey = if (renderMarkdown) "preview" else "source",
                    onSelect = { key -> onSelectMarkdownMode(key == "preview") },
                    width = 180.dp,
                )
            }
        }

        // In-file line filter (Source / code view only)
        val showingCodePlate = file != null &&
            !file.isBinary &&
            file.content.isNotEmpty() &&
            (!isMarkdown || !renderMarkdown)
        if (showingCodePlate) {
            TownTextField(
                value = lineFilter,
                onValueChange = onFilterChange,
                placeholder = stringResource(R.string.workspace_file_filter_placeholder),
                leadingIconRes = R.drawable.ic_town_search,
                singleLine = true,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }

        TownHairline(color = colors.borderHairline)

        if (!error.isNullOrBlank() && file != null) {
            val displayErr = if (errorCode == "SENSITIVE_FILE_BLOCKED") sensitiveErrorText else error
            TownNoticeBanner(
                message = displayErr.ifBlank { stringResource(R.string.workspace_err_generic) },
                isError = true,
                actionLabel = if (errorCode == "SENSITIVE_FILE_BLOCKED") null else stringResource(R.string.common_retry),
                onAction = if (errorCode == "SENSITIVE_FILE_BLOCKED") null else onRefresh,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            )
        }

        if (file != null && file.truncated) {
            TownNoticeBanner(
                message = stringResource(R.string.workspace_file_truncated_banner),
                isError = false,
                isWarning = true,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
            )
        }

        // Body
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .navigationBarsPadding(),
        ) {
            when {
                loading && file == null -> {
                    WorkspaceLoadingBody(label = stringResource(R.string.workspace_file_loading))
                }

                file == null -> {
                    val isSensitive = errorCode == "SENSITIVE_FILE_BLOCKED"
                    Box(
                        modifier = Modifier.fillMaxSize(),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownEmptyState(
                            iconRes = if (isSensitive) R.drawable.ic_town_lock else R.drawable.ic_town_alert,
                            title = stringResource(
                                if (isSensitive) R.string.workspace_file_protected_title else R.string.workspace_file_load_failed_title,
                            ),
                            subtitle = if (isSensitive) {
                                sensitiveErrorText
                            } else {
                                error?.takeIf { it.isNotBlank() } ?: stringResource(R.string.workspace_err_generic)
                            },
                            actionLabel = stringResource(
                                if (isSensitive) R.string.common_back else R.string.common_retry,
                            ),
                            onAction = if (isSensitive) onBack else onRefresh,
                        )
                    }
                }

                file.isBinary -> {
                    Box(
                        modifier = Modifier.fillMaxSize(),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_alert,
                            title = stringResource(R.string.workspace_file_binary_title),
                            subtitle = "${stringResource(R.string.workspace_file_binary_body)} (${formatWorkspaceByteSize(file.sizeBytes)})",
                        )
                    }
                }

                file.content.isEmpty() -> {
                    Box(
                        modifier = Modifier.fillMaxSize(),
                        contentAlignment = Alignment.Center,
                    ) {
                        TownEmptyState(
                            iconRes = R.drawable.ic_town_library,
                            title = title,
                            subtitle = stringResource(R.string.workspace_file_empty_body),
                        )
                    }
                }

                isMarkdown && renderMarkdown -> {
                    val mdStyle = TownMarkdownDefaults.peer().copy(surface = colors.canvasFlush)
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 16.dp, vertical = 14.dp),
                    ) {
                        TownMarkdown(
                            markdown = file.content,
                            style = mdStyle,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Spacer(Modifier.height(24.dp))
                    }
                }

                else -> {
                    WorkspaceCodePlate(
                        content = file.content,
                        languageLabel = file.language.ifBlank { stringResource(R.string.workspace_file_readonly_badge) },
                        lineFilter = lineFilter,
                        wrapLines = wrapLines,
                        onToggleWrap = onToggleWrap,
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun WorkspaceCodePlate(
    content: String,
    languageLabel: String,
    lineFilter: String,
    wrapLines: Boolean,
    onToggleWrap: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val filteredLines = remember(content, lineFilter) {
        filterWorkspaceFileLines(content, lineFilter)
    }
    val hasFilter = lineFilter.trim().isNotEmpty()
    val maxNumWidth = remember(filteredLines) {
        (filteredLines.maxOfOrNull { it.lineNumber }?.toString()?.length ?: 3).coerceAtLeast(3)
    }
    val lineChunks = remember(filteredLines) {
        filteredLines.chunked(WORKSPACE_CODE_CHUNK_LINES)
    }
    var sharedHScrollPx by remember(content, lineFilter, wrapLines) { mutableIntStateOf(0) }
    var activeHScrollChunk by remember(content, lineFilter, wrapLines) { mutableStateOf<Int?>(null) }

    Column(
        modifier = modifier
            .clip(TownTheme.shapes.card)
            .border(0.75.dp, colors.codePlateBorder, TownTheme.shapes.card)
            .background(colors.codePlateBg),
    ) {
        // Plate toolbar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.codePlateHeader)
                .padding(start = 12.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = "${stringResource(R.string.workspace_file_readonly_badge)} \u00B7 $languageLabel",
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

        if (hasFilter) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.codePlateHeader)
                    .padding(horizontal = 12.dp, vertical = 5.dp),
            ) {
                Text(
                    text = stringResource(R.string.workspace_file_filter_matches, filteredLines.size),
                    style = TownTheme.typography.badge.tabular(),
                    color = colors.codePlateMuted,
                )
            }
            TownHairline(color = colors.codePlateBorder)
        }

        if (lineChunks.isEmpty()) {
            Box(
                modifier = Modifier.fillMaxSize().padding(16.dp),
                contentAlignment = Alignment.TopStart,
            ) {
                Text(
                    text = stringResource(R.string.workspace_file_filter_no_matches),
                    style = TownTheme.typography.code,
                    color = colors.codePlateMuted,
                )
            }
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(vertical = 10.dp),
            ) {
                itemsIndexed(
                    items = lineChunks,
                    key = { idx, chunk -> "code_chunk_${idx}_${chunk.firstOrNull()?.lineNumber ?: 0}" },
                ) { idx, chunk ->
                    WorkspaceCodeChunk(
                        lines = chunk,
                        maxNumWidth = maxNumWidth,
                        wrapLines = wrapLines,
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

@Composable
private fun WorkspaceCodeChunk(
    lines: List<WorkspaceNumberedLine>,
    maxNumWidth: Int,
    wrapLines: Boolean,
    sharedHScrollPx: Int,
    isHorizontalDriver: Boolean,
    onBecomeHorizontalDriver: () -> Unit,
    onHorizontalScrollChanged: (Int) -> Unit,
) {
    val colors = TownTheme.colors
    val annotated = remember(lines, maxNumWidth, colors.codePlateMuted, colors.codePlateInk) {
        buildNumberedCodeAnnotatedString(
            lines = lines,
            maxNumWidth = maxNumWidth,
            gutterColor = colors.codePlateMuted,
            codeColor = colors.codePlateInk,
        )
    }

    if (wrapLines) {
        SelectionContainer {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp),
            ) {
                Text(
                    text = annotated,
                    style = TownTheme.typography.code.copy(lineHeight = 18.sp),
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
                    .horizontalScroll(hScroll)
                    .padding(horizontal = 12.dp),
            ) {
                Text(
                    text = annotated,
                    style = TownTheme.typography.code.copy(lineHeight = 18.sp),
                    softWrap = false,
                )
            }
        }
    }
}

private fun buildNumberedCodeAnnotatedString(
    lines: List<WorkspaceNumberedLine>,
    maxNumWidth: Int,
    gutterColor: Color,
    codeColor: Color,
): AnnotatedString {
    if (lines.isEmpty()) return AnnotatedString("")
    val gutterStyle = SpanStyle(color = gutterColor)
    val codeStyle = SpanStyle(color = codeColor)
    return buildAnnotatedString {
        lines.forEachIndexed { idx, item ->
            if (idx > 0) append('\n')
            withStyle(gutterStyle) {
                append(String.format(Locale.US, "%${maxNumWidth}d  ", item.lineNumber))
            }
            withStyle(codeStyle) {
                append(item.text)
            }
        }
    }
}

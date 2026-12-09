package dev.oldwinter.lingerx.ui.screens

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.DocContentClassifier
import dev.oldwinter.lingerx.core.DocFolderCrumb
import dev.oldwinter.lingerx.core.DocItemDto
import dev.oldwinter.lingerx.core.DocMediaKind
import dev.oldwinter.lingerx.core.DocTreeNodeDto
import dev.oldwinter.lingerx.core.DocsController
import dev.oldwinter.lingerx.core.DocsTreeNavigator
import dev.oldwinter.lingerx.core.DocsTreeView
import dev.oldwinter.lingerx.core.LibraryDocDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Library Docs tab: segmented sub-selector (My Docs / Shared / Room Docs),
 * breadcrumb folder stack navigation, SAF upload, create note, and per-row
 * open / rename / delete actions.
 */
@Composable
fun LibraryDocsTab(
    controller: DocsController,
    rooms: List<RoomListItemDto>,
    fallbackDocs: List<LibraryDocDto>,
    onOpenDocument: (docId: String, title: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val context = LocalContext.current
    val ui by controller.treeState.collectAsState()

    var createSheetOpen by remember { mutableStateOf(false) }
    var createTitleDraft by remember { mutableStateOf("") }
    var actionTarget by remember { mutableStateOf<DocItemDto?>(null) }
    var renameTarget by remember { mutableStateOf<DocItemDto?>(null) }
    var renameDraft by remember { mutableStateOf("") }
    var deleteTarget by remember { mutableStateOf<DocItemDto?>(null) }

    val tooLargeMsg = stringResource(R.string.docs_err_upload_too_large)
    val readFailedMsg = stringResource(R.string.docs_err_upload_read)
    val justNowLabel = stringResource(R.string.common_just_now)

    val uploadLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument(),
    ) { uri ->
        if (uri != null) {
            controller.uploadDocumentUri(
                context = context,
                uri = uri,
                parentId = if (ui.activeView == DocsTreeView.MY) ui.currentFolderId else null,
                tooLargeMessage = tooLargeMsg,
                readFailedMessage = readFailedMsg,
            )
        }
    }

    val eligibleRooms = remember(rooms) {
        rooms.filter { !it.kind.equals("thread", ignoreCase = true) }
            .sortedBy { it.isArchived }
    }

    LaunchedEffect(ui.activeView, ui.selectedRoomId, eligibleRooms.size) {
        if (ui.activeView == DocsTreeView.ROOM && ui.selectedRoomId.isBlank() && eligibleRooms.isNotEmpty()) {
            controller.selectRoom(eligibleRooms.first().id)
        } else {
            controller.loadTree()
        }
    }

    BackHandler(enabled = ui.currentTrail.isNotEmpty()) {
        controller.popFolder()
    }

    val activeTree = ui.activeTree()
    val fallbackItems = remember(fallbackDocs) { fallbackDocs.map { DocItemDto.fromLibraryDoc(it) } }
    val listing = remember(activeTree, ui.activeView, ui.currentFolderId, fallbackItems) {
        when (ui.activeView) {
            DocsTreeView.ROOM -> dev.oldwinter.lingerx.core.DocTreeListing(
                documents = activeTree?.documents.orEmpty(),
            )
            DocsTreeView.MY -> DocsTreeNavigator.visibleLevel(
                nodes = activeTree?.nodes.orEmpty(),
                fallbackDocs = activeTree?.documents?.takeIf { it.isNotEmpty() } ?: fallbackItems,
                currentFolderId = ui.currentFolderId,
            )
            DocsTreeView.SHARED -> DocsTreeNavigator.visibleLevel(
                nodes = activeTree?.nodes.orEmpty(),
                fallbackDocs = activeTree?.documents.orEmpty(),
                currentFolderId = ui.currentFolderId,
            )
        }
    }

    Column(modifier = modifier.fillMaxSize()) {
        // Segmented view selector (My Docs / Shared / Room Docs)
        DocsViewSegmentedBar(
            selected = ui.activeView,
            onSelect = { view -> controller.selectView(view, eligibleRooms) },
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 6.dp),
        )

        // Action strip: New note, Upload (SAF), Refresh
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 8.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            DocsCompactActionButton(
                label = stringResource(R.string.docs_new_doc_btn),
                iconRes = R.drawable.ic_town_plus,
                primary = true,
                enabled = !ui.mutating,
                onClick = {
                    haptics?.tick()
                    createTitleDraft = ""
                    createSheetOpen = true
                },
            )
            DocsCompactActionButton(
                label = stringResource(
                    if (ui.uploading) R.string.docs_uploading_label else R.string.docs_upload_btn,
                ),
                iconRes = R.drawable.ic_town_send_up,
                primary = false,
                enabled = !ui.uploading,
                loading = ui.uploading,
                onClick = {
                    haptics?.tick()
                    uploadLauncher.launch(arrayOf("*/*"))
                },
            )
            Spacer(Modifier.weight(1f))
            if (ui.loading) {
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
                    contentDescription = stringResource(R.string.docs_refresh_a11y),
                    iconSize = 17.dp,
                    tint = colors.inkMuted,
                    onClick = {
                        haptics?.tick()
                        controller.loadTree(force = true)
                    },
                )
            }
        }

        // Room picker chips for Room Docs view
        if (ui.activeView == DocsTreeView.ROOM && eligibleRooms.isNotEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                eligibleRooms.forEach { rm ->
                    val selected = rm.id == ui.selectedRoomId
                    val chipShape = RoundedCornerShape(8.dp)
                    Box(
                        modifier = Modifier
                            .heightIn(min = 34.dp)
                            .clip(chipShape)
                            .background(if (selected) colors.ink else colors.muted)
                            .clickable(role = Role.Tab) {
                                haptics?.tick()
                                controller.selectRoom(rm.id)
                            }
                            .padding(horizontal = 12.dp, vertical = 7.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = rm.name.ifBlank { rm.id },
                            style = TownTheme.typography.badge.copy(
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            ),
                            color = if (selected) colors.onPrimary else colors.inkSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }

        // Breadcrumb bar when inside a folder
        if (ui.activeView != DocsTreeView.ROOM && ui.currentTrail.isNotEmpty()) {
            DocsBreadcrumbBar(
                trail = ui.currentTrail,
                onPop = { controller.popFolder() },
                onNavigateToCrumb = { idx -> controller.navigateToCrumb(idx) },
            )
        }

        TownHairline(color = colors.borderHairline)

        // Error or offline cache banner
        if (!ui.error.isNullOrBlank()) {
            DocsBannerRow(
                message = ui.error.orEmpty(),
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = { controller.loadTree(force = true) },
            )
        } else if (activeTree?.fallbackUsed == true) {
            DocsBannerRow(
                message = stringResource(R.string.docs_cached_fallback_banner),
                isError = false,
            )
        }

        // Content list
        when {
            ui.activeView == DocsTreeView.ROOM && eligibleRooms.isEmpty() -> {
                DocsEmptyState(
                    title = stringResource(R.string.docs_empty_title),
                    body = stringResource(R.string.docs_empty_no_rooms),
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                )
            }

            ui.loading && activeTree == null && listing.isEmpty -> {
                Box(
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(R.string.docs_loading),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                }
            }

            listing.isEmpty -> {
                val emptyBody = when {
                    ui.currentTrail.isNotEmpty() -> stringResource(R.string.docs_empty_folder_body)
                    ui.activeView == DocsTreeView.SHARED -> stringResource(R.string.docs_empty_shared_body)
                    ui.activeView == DocsTreeView.ROOM -> stringResource(R.string.docs_empty_room_body)
                    else -> stringResource(R.string.docs_empty_my_body)
                }
                DocsEmptyState(
                    title = stringResource(R.string.docs_empty_title),
                    body = emptyBody,
                    actionLabel = if (ui.activeView == DocsTreeView.MY) stringResource(R.string.docs_new_doc_btn) else null,
                    onAction = if (ui.activeView == DocsTreeView.MY) {
                        {
                            createTitleDraft = ""
                            createSheetOpen = true
                        }
                    } else {
                        null
                    },
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                )
            }

            else -> {
                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentPadding = PaddingValues(vertical = 4.dp),
                ) {
                    itemsIndexed(
                        items = listing.folders,
                        key = { _, f -> "folder:${f.id}" },
                    ) { index, folder ->
                        DocsFolderRow(
                            folder = folder,
                            onClick = {
                                haptics?.tick()
                                controller.enterFolder(folder)
                            },
                        )
                        if (index < listing.folders.lastIndex || listing.documents.isNotEmpty()) {
                            TownHairline(startInset = 64.dp)
                        }
                    }

                    itemsIndexed(
                        items = listing.documents,
                        key = { _, doc -> "doc:${doc.id}" },
                    ) { index, doc ->
                        DocsDocumentRow(
                            doc = doc,
                            justNowLabel = justNowLabel,
                            onOpen = {
                                haptics?.tick()
                                onOpenDocument(doc.id, doc.title)
                            },
                            onMoreActions = {
                                haptics?.tick()
                                actionTarget = doc
                            },
                        )
                        if (index < listing.documents.lastIndex) {
                            TownHairline(startInset = 64.dp)
                        }
                    }
                }
            }
        }
    }

    // Create new document sheet
    if (createSheetOpen) {
        val folderName = ui.currentTrail.lastOrNull()?.name
        TownModalSheet(
            onDismissRequest = { createSheetOpen = false },
            title = stringResource(R.string.docs_create_sheet_title),
            subtitle = folderName?.let { stringResource(R.string.docs_create_in_folder, it) },
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                TownTextField(
                    value = createTitleDraft,
                    onValueChange = { createTitleDraft = it },
                    label = stringResource(R.string.docs_title_label),
                    placeholder = stringResource(R.string.docs_create_placeholder),
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(
                        onDone = {
                            val title = createTitleDraft.trim()
                            createSheetOpen = false
                            controller.createDocument(title = title) { created ->
                                onOpenDocument(created.id, created.title)
                            }
                        },
                    ),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.docs_create_submit),
                    loading = ui.mutating,
                    onClick = {
                        val title = createTitleDraft.trim()
                        createSheetOpen = false
                        controller.createDocument(title = title) { created ->
                            onOpenDocument(created.id, created.title)
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }

    // Per-row action sheet (Open / Rename / Delete)
    actionTarget?.let { target ->
        TownModalSheet(
            onDismissRequest = { actionTarget = null },
            title = target.title.ifBlank { target.id },
            subtitle = target.displayFormat,
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                TownSecondaryButton(
                    label = stringResource(R.string.docs_row_action_open),
                    leadingIconRes = R.drawable.ic_town_library,
                    onClick = {
                        actionTarget = null
                        onOpenDocument(target.id, target.title)
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                TownSecondaryButton(
                    label = stringResource(R.string.docs_row_action_rename),
                    leadingIconRes = R.drawable.ic_town_compose,
                    onClick = {
                        actionTarget = null
                        renameDraft = target.title
                        renameTarget = target
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                TownDestructiveButton(
                    label = stringResource(R.string.docs_row_action_delete),
                    leadingIconRes = R.drawable.ic_town_trash,
                    onClick = {
                        actionTarget = null
                        deleteTarget = target
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }

    // Rename sheet
    renameTarget?.let { target ->
        TownModalSheet(
            onDismissRequest = { renameTarget = null },
            title = stringResource(R.string.docs_rename_sheet_title),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                TownTextField(
                    value = renameDraft,
                    onValueChange = { renameDraft = it },
                    label = stringResource(R.string.docs_title_label),
                    placeholder = stringResource(R.string.docs_rename_placeholder),
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(
                        onDone = {
                            if (renameDraft.isNotBlank()) {
                                val next = renameDraft.trim()
                                renameTarget = null
                                controller.renameDocument(target.id, next)
                            }
                        },
                    ),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.docs_rename_submit),
                    enabled = renameDraft.isNotBlank() && !ui.mutating,
                    loading = ui.mutating,
                    onClick = {
                        val next = renameDraft.trim()
                        renameTarget = null
                        controller.renameDocument(target.id, next)
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }

    // Delete confirm sheet
    deleteTarget?.let { target ->
        val displayTitle = target.title.ifBlank { target.id }
        TownModalSheet(
            onDismissRequest = { deleteTarget = null },
            title = stringResource(R.string.docs_delete_confirm_title, displayTitle),
            subtitle = stringResource(R.string.docs_delete_confirm_body),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                TownDestructiveButton(
                    label = stringResource(R.string.docs_delete_confirm_btn),
                    leadingIconRes = R.drawable.ic_town_trash,
                    loading = ui.mutating,
                    onClick = {
                        deleteTarget = null
                        controller.deleteDocument(target.id)
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = { deleteTarget = null },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}

@Composable
private fun DocsViewSegmentedBar(
    selected: DocsTreeView,
    onSelect: (DocsTreeView) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val options = listOf(
        DocsTreeView.MY to stringResource(R.string.docs_view_my),
        DocsTreeView.SHARED to stringResource(R.string.docs_view_shared),
        DocsTreeView.ROOM to stringResource(R.string.docs_view_room),
    )

    Box(
        modifier = modifier.height(TownTheme.spacing.touchTarget),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(34.dp)
                .clip(RoundedCornerShape(9.dp))
                .background(colors.muted),
        )
        Row(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            options.forEach { (view, label) ->
                val active = view == selected
                val thumbBg by animateColorAsState(
                    targetValue = if (active) colors.surface else Color.Transparent,
                    animationSpec = tween(durationMillis = 140),
                    label = "docs_seg_bg_${view.wireValue}",
                )
                val labelColor by animateColorAsState(
                    targetValue = if (active) colors.ink else colors.inkMuted,
                    animationSpec = tween(durationMillis = 140),
                    label = "docs_seg_fg_${view.wireValue}",
                )
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            role = Role.Tab,
                            onClick = {
                                if (!active) haptics?.tick()
                                onSelect(view)
                            },
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(28.dp)
                            .clip(RoundedCornerShape(6.dp))
                            .background(thumbBg),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = label,
                            style = TownTheme.typography.badge.copy(
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                            ),
                            color = labelColor,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DocsCompactActionButton(
    label: String,
    iconRes: Int,
    primary: Boolean,
    enabled: Boolean,
    loading: Boolean = false,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(8.dp)
    val bg = if (primary) colors.ink else colors.muted
    val fg = if (primary) colors.onPrimary else colors.ink
    Row(
        modifier = Modifier
            .heightIn(min = 36.dp)
            .clip(shape)
            .background(if (enabled) bg else bg.copy(alpha = 0.5f))
            .then(if (!primary) Modifier.border(0.75.dp, colors.borderHairline, shape) else Modifier)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (loading) {
            CircularProgressIndicator(
                modifier = Modifier.size(13.dp),
                strokeWidth = 1.6.dp,
                color = fg,
            )
        } else {
            TownIcon(resId = iconRes, contentDescription = null, size = 14.dp, tint = fg)
        }
        Text(
            text = label,
            style = TownTheme.typography.button.copy(fontSize = 12.5.sp),
            color = fg,
            maxLines = 1,
        )
    }
}

@Composable
private fun DocsBreadcrumbBar(
    trail: List<DocFolderCrumb>,
    onPop: () -> Unit,
    onNavigateToCrumb: (Int) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 4.dp, end = 12.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        TownCompactIconButton(
            iconRes = R.drawable.ic_town_back,
            contentDescription = stringResource(R.string.docs_up_folder_a11y),
            iconSize = 16.dp,
            tint = colors.inkSecondary,
            onClick = {
                haptics?.tick()
                onPop()
            },
        )
        Row(
            modifier = Modifier
                .weight(1f)
                .horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = stringResource(R.string.docs_root_crumb),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onNavigateToCrumb(-1)
                    }
                    .padding(horizontal = 6.dp, vertical = 4.dp),
            )
            trail.forEachIndexed { idx, crumb ->
                TownIcon(
                    resId = R.drawable.ic_town_chevron_right,
                    contentDescription = null,
                    size = 12.dp,
                    tint = colors.inkSubtle,
                )
                val isLast = idx == trail.lastIndex
                Text(
                    text = crumb.name,
                    style = TownTheme.typography.meta.copy(
                        fontWeight = if (isLast) FontWeight.SemiBold else FontWeight.Normal,
                    ),
                    color = if (isLast) colors.ink else colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .then(
                            if (!isLast) {
                                Modifier.clickable(role = Role.Button) {
                                    haptics?.tick()
                                    onNavigateToCrumb(idx)
                                }
                            } else {
                                Modifier
                            },
                        )
                        .padding(horizontal = 6.dp, vertical = 4.dp),
                )
            }
        }
    }
}

@Composable
private fun DocsFolderRow(
    folder: DocTreeNodeDto,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clickable(
                role = Role.Button,
                onClickLabel = stringResource(R.string.docs_folder_a11y, folder.name),
                onClick = onClick,
            )
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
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
                tint = colors.ink,
            )
        }
        Text(
            text = folder.name.ifBlank { folder.id },
            style = TownTheme.typography.rowTitle,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        TownIcon(
            resId = R.drawable.ic_town_chevron_right,
            contentDescription = null,
            size = 15.dp,
            tint = colors.inkSubtle,
        )
    }
}

@Composable
private fun DocsDocumentRow(
    doc: DocItemDto,
    justNowLabel: String,
    onOpen: () -> Unit,
    onMoreActions: () -> Unit,
) {
    val colors = TownTheme.colors
    val kind = remember(doc) {
        DocContentClassifier.classify(
            format = doc.format,
            representationFormat = doc.representationFormat,
            filename = doc.title,
        )
    }
    val iconRes = when (kind) {
        DocMediaKind.IMAGE -> R.drawable.ic_town_image
        DocMediaKind.HTML -> R.drawable.ic_town_globe
        DocMediaKind.CODE -> R.drawable.ic_town_terminal
        DocMediaKind.MARKDOWN, DocMediaKind.BINARY -> R.drawable.ic_town_library
    }
    val formattedTime = formatCompactTimestamp(doc.updatedAt, justNowLabel = justNowLabel)

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 60.dp)
            .clickable(role = Role.Button, onClick = onOpen)
            .padding(start = 16.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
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
                resId = iconRes,
                contentDescription = null,
                size = 17.dp,
                tint = colors.inkSecondary,
            )
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = doc.title.ifBlank { doc.id },
                style = TownTheme.typography.rowTitle,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownBadge(label = doc.displayFormat)
                if (formattedTime.isNotBlank()) {
                    Text(
                        text = formattedTime,
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkSubtle,
                        maxLines = 1,
                    )
                }
            }
        }
        TownCompactIconButton(
            iconRes = R.drawable.ic_town_more_horiz,
            contentDescription = stringResource(R.string.docs_row_actions_a11y, doc.title.ifBlank { doc.id }),
            iconSize = 17.dp,
            tint = colors.inkMuted,
            onClick = onMoreActions,
        )
    }
}

@Composable
private fun DocsBannerRow(
    message: String,
    isError: Boolean,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val bg = if (isError) colors.dangerSoft else colors.warnSoft
    val fg = if (isError) colors.danger else colors.warnText
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(bg)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownIcon(
            resId = if (isError) R.drawable.ic_town_alert else R.drawable.ic_town_info,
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
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            Text(
                text = actionLabel,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = fg,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable(role = Role.Button, onClick = onAction)
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }
    }
}

@Composable
private fun DocsEmptyState(
    title: String,
    body: String,
    modifier: Modifier = Modifier,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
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
                text = title,
                style = TownTheme.typography.rowTitle,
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
                Spacer(Modifier.width(4.dp))
                TownSecondaryButton(label = actionLabel, onClick = onAction)
            }
        }
    }
}

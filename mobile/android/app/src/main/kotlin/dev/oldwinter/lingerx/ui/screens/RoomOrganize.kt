package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomCustomSectionDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoomOrganizeUiState
import dev.oldwinter.lingerx.core.RoomSectionErrorCode
import dev.oldwinter.lingerx.core.RoomSectionIds
import dev.oldwinter.lingerx.core.RoomSectionKind
import dev.oldwinter.lingerx.core.RoomSectionUi
import dev.oldwinter.lingerx.core.RoomSidebarOrganizationDto
import dev.oldwinter.lingerx.core.RoomSortMode
import dev.oldwinter.lingerx.core.stripMarkdownPreview
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownRoomAvatar
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

@Composable
internal fun sortModeDisplayLabel(sortMode: String): String = when (RoomSortMode.normalize(sortMode)) {
    RoomSortMode.RUNNING_FIRST -> stringResource(R.string.room_admin_org_sort_running_first)
    RoomSortMode.MANUAL -> stringResource(R.string.room_admin_org_sort_manual)
    else -> stringResource(R.string.room_admin_org_sort_default)
}

@Composable
internal fun sectionDisplayTitle(section: RoomSectionUi): String = when (section.kind) {
    RoomSectionKind.RUNNING -> stringResource(R.string.room_admin_org_section_running)
    RoomSectionKind.PINNED -> stringResource(R.string.room_admin_org_section_pinned)
    RoomSectionKind.CUSTOM -> section.name
    RoomSectionKind.ALL -> stringResource(R.string.room_admin_org_section_other)
}

/** Header toolbar button opening the Organize sheet, with an active dot when sort mode is non-default. */
@Composable
internal fun OrganizeTriggerIconButton(
    sortMode: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val isNonDefault = RoomSortMode.normalize(sortMode) != RoomSortMode.DEFAULT
    Box(modifier = modifier, contentAlignment = Alignment.Center) {
        TownCompactIconButton(
            iconRes = R.drawable.ic_town_folder,
            contentDescription = stringResource(R.string.room_admin_org_open_a11y),
            tint = if (isNonDefault) colors.ink else colors.inkSecondary,
            containerColor = if (isNonDefault) colors.muted else colors.canvasFlush,
            onClick = onClick,
        )
        if (isNonDefault) {
            Box(
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .offset(x = (-7).dp, y = 7.dp)
                    .size(7.dp)
                    .clip(CircleShape)
                    .background(colors.canvasFlush)
                    .padding(1.2.dp)
                    .clip(CircleShape)
                    .background(colors.ink),
            )
        }
    }
}

/** Quiet inline strip shown when a non-default sort mode is active, with one-tap Reset. */
@Composable
internal fun ActiveSortModeStrip(
    sortMode: String,
    onReset: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (RoomSortMode.normalize(sortMode) == RoomSortMode.DEFAULT) return
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val modeLabel = sortModeDisplayLabel(sortMode)

    Column(modifier = modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 16.dp, end = 12.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            TownBadge(
                label = stringResource(R.string.room_admin_org_active_sort_pill, modeLabel),
                dotColor = colors.ink,
            )
            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onReset()
                    }
                    .padding(horizontal = 10.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = stringResource(R.string.room_admin_org_reset_sort),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.inkSecondary,
                )
            }
        }
        TownHairline(color = colors.dividerInset)
    }
}

/** Flush collapsible section header row for Running, Pinned, Custom, and Other rooms sections. */
@Composable
internal fun RoomSectionHeaderRow(
    section: RoomSectionUi,
    onToggleCollapse: () -> Unit,
    onOpenCustomActions: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val title = sectionDisplayTitle(section)

    Row(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.canvasFlush)
            .padding(start = 10.dp, end = if (onOpenCustomActions != null) 4.dp else 16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier
                .weight(1f)
                .heightIn(min = TownTheme.spacing.touchTarget)
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button) {
                    haptics?.tick()
                    onToggleCollapse()
                }
                .padding(horizontal = 6.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TownIcon(
                resId = if (section.collapsed) R.drawable.ic_town_chevron_right else R.drawable.ic_town_chevron_down,
                contentDescription = null,
                size = 13.dp,
                tint = colors.inkSubtle,
            )
            if (section.kind == RoomSectionKind.RUNNING) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(if (section.summary.hasWaitingApproval) colors.warn else colors.successDot),
                )
            }
            Text(
                text = title,
                style = TownTheme.typography.eyebrow.copy(fontWeight = FontWeight.SemiBold),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (section.collapsed) {
                if (section.summary.activeWorkCount > 0) {
                    val dot = if (section.summary.hasWaitingApproval) colors.warn else colors.successDot
                    TownBadge(
                        label = compactBadgeCount(section.summary.activeWorkCount.toLong()),
                        dotColor = dot,
                    )
                }
                if (section.summary.unreadCount > 0L) {
                    Box(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(colors.ink)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = compactBadgeCount(section.summary.unreadCount),
                            style = TownTheme.typography.navLabel.tabular().copy(
                                fontWeight = FontWeight.SemiBold,
                                fontSize = 10.5.sp,
                            ),
                            color = colors.onPrimary,
                        )
                    }
                }
            }
        }
        if (onOpenCustomActions != null) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_more_horiz,
                contentDescription = stringResource(R.string.room_admin_org_section_actions_a11y, title),
                iconSize = 16.dp,
                tint = colors.inkSubtle,
                onClick = {
                    haptics?.tick()
                    onOpenCustomActions()
                },
            )
        }
    }
}

@Composable
internal fun CustomSectionEmptyHintRow(modifier: Modifier = Modifier) {
    val colors = TownTheme.colors
    Text(
        text = stringResource(R.string.room_admin_org_section_empty_hint),
        style = TownTheme.typography.meta,
        color = colors.inkSubtle,
        modifier = modifier
            .fillMaxWidth()
            .padding(start = 30.dp, end = 16.dp, top = 2.dp, bottom = 10.dp),
    )
}

/** Collapsible header for the Archived rooms section at the bottom of RoomsScreen. */
@Composable
internal fun ArchivedRoomsHeaderRow(
    count: Int,
    expanded: Boolean,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Column(modifier = modifier.fillMaxWidth()) {
        TownHairline(color = colors.dividerInset)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TownTheme.spacing.touchTarget)
                .clickable(role = Role.Button) {
                    haptics?.tick()
                    onToggle()
                }
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownIcon(
                resId = if (expanded) R.drawable.ic_town_chevron_down else R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 13.dp,
                tint = colors.inkSubtle,
            )
            TownIcon(
                resId = R.drawable.ic_town_archive,
                contentDescription = null,
                size = 14.dp,
                tint = colors.inkSubtle,
            )
            Text(
                text = stringResource(R.string.room_admin_archived_section_title, count),
                style = TownTheme.typography.eyebrow.copy(fontWeight = FontWeight.SemiBold),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

/** Flush row for an archived Room with one-tap Restore when permitted. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun ArchivedRoomRow(
    room: RoomListItemDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    canRestore: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
    onRestore: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val preview = room.latestMessage?.let { msg ->
        val body = stripMarkdownPreview(msg.rawMessage)
        if (room.isGroup && msg.author.displayName.isNotBlank()) "${msg.author.displayName}: $body" else body
    }.orEmpty()

    Row(
        modifier = modifier
            .fillMaxWidth()
            .background(colors.canvasFlush)
            .combinedClickable(
                role = Role.Button,
                onClick = onClick,
                onLongClickLabel = stringResource(R.string.participation_actions_title),
                onLongClick = onLongClick,
            )
            .padding(start = 16.dp, end = 12.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(modifier = Modifier.alpha(0.72f)) {
            TownRoomAvatar(
                room = room,
                actorAvatars = actorAvatars,
                size = 38.dp,
                cutoutColor = colors.canvasFlush,
            )
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = room.name,
                    style = TownTheme.typography.rowTitle,
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                TownBadge(label = stringResource(R.string.room_admin_archived_badge))
            }
            if (preview.isNotBlank()) {
                Text(
                    text = preview,
                    style = TownTheme.typography.meta,
                    color = colors.inkSubtle,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (canRestore) {
            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onRestore()
                    },
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .height(32.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(colors.muted)
                        .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                        .padding(horizontal = 10.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(R.string.room_admin_restore_short),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Medium),
                        color = colors.ink,
                    )
                }
            }
        }
    }
}

/**
 * Full Organize modal sheet: choose sort mode (Recent activity / Running first / Manual),
 * create, rename, reorder (up/down), and delete custom sections.
 */
@Composable
internal fun RoomOrganizeSheet(
    organization: RoomSidebarOrganizationDto,
    onDismiss: () -> Unit,
    onSelectSortMode: (String) -> Unit,
    onCreateSection: () -> Unit,
    onRenameSection: (RoomCustomSectionDto) -> Unit,
    onDeleteSection: (RoomCustomSectionDto) -> Unit,
    onMoveSection: (sectionId: String, direction: String) -> Unit,
    organizeUi: RoomOrganizeUiState = RoomOrganizeUiState(),
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val activeSort = RoomSortMode.normalize(organization.sortMode)
    val canAddMore = organization.customSections.size < RoomSectionIds.MAX_CUSTOM_SECTIONS && !organizeUi.busy
    val sheetError = when (organizeUi.editorErrorCode) {
        RoomSectionErrorCode.NAME_EMPTY -> stringResource(R.string.room_admin_org_err_name_empty)
        RoomSectionErrorCode.NAME_DUPLICATE -> stringResource(R.string.room_admin_org_err_name_duplicate)
        RoomSectionErrorCode.LIMIT_REACHED -> stringResource(R.string.room_admin_org_err_limit_reached)
        RoomSectionErrorCode.NOT_FOUND -> stringResource(R.string.room_admin_org_err_not_found)
        else -> organizeUi.editorErrorMessage?.takeIf { it.isNotBlank() }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.room_admin_org_sheet_title),
        trailingHeader = if (organizeUi.busy) {
            {
                CircularProgressIndicator(
                    modifier = Modifier.size(16.dp),
                    strokeWidth = 1.8.dp,
                    color = colors.inkMuted,
                )
            }
        } else {
            null
        },
        contentPadding = PaddingValues(top = 8.dp, bottom = 16.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
        ) {
            if (!sheetError.isNullOrBlank()) {
                TownNoticeBanner(
                    message = sheetError,
                    isError = true,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
                )
            }
            Text(
                text = stringResource(R.string.room_admin_org_sort_heading),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
            )
            listOf(
                RoomSortMode.DEFAULT to stringResource(R.string.room_admin_org_sort_default),
                RoomSortMode.RUNNING_FIRST to stringResource(R.string.room_admin_org_sort_running_first),
                RoomSortMode.MANUAL to stringResource(R.string.room_admin_org_sort_manual),
            ).forEach { (mode, label) ->
                val selected = activeSort == mode
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clickable(enabled = !organizeUi.busy, role = Role.RadioButton) {
                            haptics?.tick()
                            onSelectSortMode(mode)
                        }
                        .padding(horizontal = 20.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        text = label,
                        style = TownTheme.typography.rowTitle.copy(
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                        ),
                        color = if (organizeUi.busy) colors.inkMuted else colors.ink,
                        modifier = Modifier.weight(1f),
                    )
                    if (selected) {
                        TownIcon(
                            resId = R.drawable.ic_town_check,
                            contentDescription = null,
                            size = 16.dp,
                            tint = colors.ink,
                        )
                    }
                }
            }

            TownHairline(
                color = colors.dividerInset,
                modifier = Modifier.padding(vertical = 8.dp),
            )

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.room_admin_org_sections_heading),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                Box(
                    modifier = Modifier
                        .heightIn(min = TownTheme.spacing.touchTarget)
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(enabled = canAddMore, role = Role.Button) {
                            haptics?.tick()
                            onCreateSection()
                        }
                        .padding(horizontal = 8.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        TownIcon(
                            resId = R.drawable.ic_town_plus,
                            contentDescription = null,
                            size = 14.dp,
                            tint = if (canAddMore) colors.ink else colors.inkSubtle,
                        )
                        Text(
                            text = stringResource(R.string.room_admin_org_new_section),
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                            color = if (canAddMore) colors.ink else colors.inkSubtle,
                        )
                    }
                }
            }

            if (organization.customSections.isEmpty()) {
                Text(
                    text = stringResource(R.string.room_admin_org_sections_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 10.dp),
                )
            } else {
                organization.customSections.forEachIndexed { idx, sec ->
                    if (idx > 0) TownHairline(startInset = 20.dp, color = colors.dividerInset)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 52.dp)
                            .padding(start = 20.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(6.dp))
                                .clickable(enabled = !organizeUi.busy, role = Role.Button) {
                                    haptics?.tick()
                                    onRenameSection(sec)
                                }
                                .padding(vertical = 4.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = sec.name,
                                style = TownTheme.typography.rowTitle,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = stringResource(R.string.room_admin_org_section_count, sec.roomIds.size),
                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                            )
                        }
                        if (organization.customSections.size > 1) {
                            if (idx > 0) {
                                TownCompactIconButton(
                                    iconRes = R.drawable.ic_town_chevron_up,
                                    contentDescription = stringResource(R.string.room_admin_org_move_up),
                                    iconSize = 15.dp,
                                    tint = if (organizeUi.busy) colors.inkSubtle else colors.inkMuted,
                                    onClick = { if (!organizeUi.busy) onMoveSection(sec.id, "up") },
                                )
                            }
                            if (idx < organization.customSections.lastIndex) {
                                TownCompactIconButton(
                                    iconRes = R.drawable.ic_town_chevron_down,
                                    contentDescription = stringResource(R.string.room_admin_org_move_down),
                                    iconSize = 15.dp,
                                    tint = if (organizeUi.busy) colors.inkSubtle else colors.inkMuted,
                                    onClick = { if (!organizeUi.busy) onMoveSection(sec.id, "down") },
                                )
                            }
                        }
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_compose,
                            contentDescription = stringResource(R.string.room_admin_org_rename_section),
                            iconSize = 16.dp,
                            tint = if (organizeUi.busy) colors.inkSubtle else colors.inkMuted,
                            onClick = { if (!organizeUi.busy) onRenameSection(sec) },
                        )
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_trash,
                            contentDescription = stringResource(R.string.room_admin_org_delete_section),
                            iconSize = 16.dp,
                            tint = if (organizeUi.busy) colors.danger.copy(alpha = 0.45f) else colors.danger,
                            onClick = { if (!organizeUi.busy) onDeleteSection(sec) },
                        )
                    }
                }
            }
        }
    }
}

/** Bottom sheet allowing the user to assign [room] to an existing custom section or create a new one. */
@Composable
internal fun MoveRoomToSectionSheet(
    room: RoomListItemDto,
    organization: RoomSidebarOrganizationDto,
    currentSectionId: String?,
    onDismiss: () -> Unit,
    onSelectSection: (sectionId: String, sectionName: String?) -> Unit,
    onCreateSectionForRoom: () -> Unit,
) {
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.room_admin_org_move_sheet_title, room.name),
        contentPadding = PaddingValues(top = 8.dp, bottom = 12.dp),
    ) {
        organization.customSections.forEach { sec ->
            val isCurrent = sec.id == currentSectionId
            TownSheetActionRow(
                iconRes = if (isCurrent) R.drawable.ic_town_check else R.drawable.ic_town_folder,
                label = sec.name,
                trailingText = stringResource(R.string.room_admin_org_section_count, sec.roomIds.size),
                showChevron = false,
                onClick = { onSelectSection(sec.id, sec.name) },
            )
        }
        if (!currentSectionId.isNullOrBlank()) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_close,
                label = stringResource(R.string.room_admin_org_remove_from_section),
                showChevron = false,
                onClick = { onSelectSection("", null) },
            )
        }
        TownSheetActionRow(
            iconRes = R.drawable.ic_town_plus,
            label = stringResource(R.string.room_admin_org_new_section),
            showChevron = false,
            onClick = onCreateSectionForRoom,
        )
    }
}

/** Quick action sheet for a custom section header (rename, reorder, delete). */
@Composable
internal fun CustomSectionActionsSheet(
    section: RoomCustomSectionDto,
    canMoveUp: Boolean,
    canMoveDown: Boolean,
    onDismiss: () -> Unit,
    onRename: () -> Unit,
    onMoveUp: () -> Unit,
    onMoveDown: () -> Unit,
    onDelete: () -> Unit,
) {
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = section.name,
        contentPadding = PaddingValues(top = 8.dp, bottom = 12.dp),
    ) {
        if (canMoveUp) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_chevron_up,
                label = stringResource(R.string.room_admin_org_move_up),
                showChevron = false,
                onClick = onMoveUp,
            )
        }
        if (canMoveDown) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_chevron_down,
                label = stringResource(R.string.room_admin_org_move_down),
                showChevron = false,
                onClick = onMoveDown,
            )
        }
        TownSheetActionRow(
            iconRes = R.drawable.ic_town_compose,
            label = stringResource(R.string.room_admin_org_rename_section),
            showChevron = false,
            onClick = onRename,
        )
        TownSheetActionRow(
            iconRes = R.drawable.ic_town_trash,
            label = stringResource(R.string.room_admin_org_delete_section),
            showChevron = false,
            destructive = true,
            onClick = onDelete,
        )
    }
}

/** Create or rename a custom section with structured error mapping. */
@Composable
internal fun SectionNameEditorSheet(
    isRename: Boolean,
    initialName: String,
    organizeUi: RoomOrganizeUiState,
    onDismiss: () -> Unit,
    onClearError: () -> Unit,
    onConfirm: (String) -> Unit,
) {
    val colors = TownTheme.colors
    var name by remember(isRename, initialName) { mutableStateOf(initialName) }
    val nameFocusRequester = remember { FocusRequester() }
    LaunchedEffect(Unit) {
        runCatching { nameFocusRequester.requestFocus() }
    }
    val errorText = when (organizeUi.editorErrorCode) {
        RoomSectionErrorCode.NAME_EMPTY -> stringResource(R.string.room_admin_org_err_name_empty)
        RoomSectionErrorCode.NAME_DUPLICATE -> stringResource(R.string.room_admin_org_err_name_duplicate)
        RoomSectionErrorCode.LIMIT_REACHED -> stringResource(R.string.room_admin_org_err_limit_reached)
        RoomSectionErrorCode.NOT_FOUND -> stringResource(R.string.room_admin_org_err_not_found)
        else -> organizeUi.editorErrorMessage?.takeIf { it.isNotBlank() }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(
            if (isRename) R.string.room_admin_org_editor_rename_title else R.string.room_admin_org_editor_create_title,
        ),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            TownTextField(
                value = name,
                onValueChange = {
                    name = it
                    if (errorText != null) onClearError()
                },
                label = stringResource(R.string.room_admin_org_editor_name_label),
                placeholder = stringResource(R.string.room_admin_org_editor_name_placeholder),
                singleLine = true,
                isError = errorText != null,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(
                    onDone = {
                        if (name.isNotBlank() && !organizeUi.busy) onConfirm(name)
                    },
                ),
                modifier = Modifier.focusRequester(nameFocusRequester),
            )
            if (errorText != null) {
                Text(
                    text = errorText,
                    style = TownTheme.typography.meta,
                    color = colors.danger,
                )
            }
            Spacer(Modifier.height(2.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(if (isRename) R.string.common_save else R.string.common_create),
                    enabled = name.isNotBlank(),
                    loading = organizeUi.busy,
                    onClick = { onConfirm(name) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

/** Confirmation sheet before deleting a custom section. */
@Composable
internal fun DeleteSectionConfirmSheet(
    section: RoomCustomSectionDto,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    TownConfirmSheet(
        title = stringResource(R.string.room_admin_org_delete_confirm_title, section.name),
        body = stringResource(R.string.room_admin_org_delete_confirm_body),
        confirmLabel = stringResource(R.string.room_admin_org_delete_section),
        onDismiss = onDismiss,
        onConfirm = onConfirm,
        destructive = true,
    )
}

private fun compactBadgeCount(count: Long): String = if (count > 99L) "99+" else count.toString()

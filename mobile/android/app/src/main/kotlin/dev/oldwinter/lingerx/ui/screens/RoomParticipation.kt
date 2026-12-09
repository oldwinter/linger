package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoomParticipation
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.theme.TownTheme

/** Fraction of the row width an end-to-start swipe must pass to trigger Leave / Rejoin instead of Read. */
internal const val ROOM_DEEP_SWIPE_FRACTION: Float = 0.5f

/** Action a released end-to-start swipe performs on a Room row. */
internal enum class RoomEndSwipeAction { TOGGLE_READ, PARTICIPATION }

/**
 * Short end-to-start swipes toggle read state; dragging past [ROOM_DEEP_SWIPE_FRACTION]
 * of the row switches to Leave / Rejoin. [offsetPx] is negative while swiping end-to-start.
 */
internal fun roomEndSwipeAction(offsetPx: Float, rowWidthPx: Int): RoomEndSwipeAction =
    if (rowWidthPx > 0 && -offsetPx >= rowWidthPx * ROOM_DEEP_SWIPE_FRACTION) {
        RoomEndSwipeAction.PARTICIPATION
    } else {
        RoomEndSwipeAction.TOGGLE_READ
    }

/** Participation status that the Leave / Rejoin action moves [room] to. */
internal fun nextParticipation(room: RoomListItemDto): String =
    if (room.isLeft) RoomParticipation.JOINED else RoomParticipation.LEFT

/** Long-press room options: pin, read state, organize, archive, and Leave / Rejoin. */
@Composable
internal fun RoomRowActionsSheet(
    room: RoomListItemDto,
    onDismiss: () -> Unit,
    onTogglePin: () -> Unit,
    onToggleUnread: () -> Unit,
    onParticipation: () -> Unit,
    onMoveUp: (() -> Unit)? = null,
    onMoveDown: (() -> Unit)? = null,
    onMoveToSection: (() -> Unit)? = null,
    onRemoveFromSection: (() -> Unit)? = null,
    onToggleArchive: (() -> Unit)? = null,
) {
    val isUnread = room.unreadMessageCount > 0L
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = room.name.ifBlank { stringResource(R.string.participation_actions_title) },
        contentPadding = PaddingValues(top = 8.dp, bottom = 12.dp),
    ) {
        if (onMoveUp != null) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_chevron_down,
                label = stringResource(R.string.room_admin_org_move_up),
                showChevron = false,
                onClick = onMoveUp,
            )
        }
        if (onMoveDown != null) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_chevron_down,
                label = stringResource(R.string.room_admin_org_move_down),
                showChevron = false,
                onClick = onMoveDown,
            )
        }
        if (!room.isArchived) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_pin,
                label = stringResource(if (room.isPinned) R.string.rooms_swipe_unpin else R.string.rooms_swipe_pin),
                showChevron = false,
                onClick = onTogglePin,
            )
            TownSheetActionRow(
                iconRes = if (isUnread) R.drawable.ic_town_check else R.drawable.ic_town_rooms,
                label = stringResource(if (isUnread) R.string.rooms_swipe_read else R.string.rooms_swipe_unread),
                showChevron = false,
                onClick = onToggleUnread,
            )
            if (onMoveToSection != null) {
                TownSheetActionRow(
                    iconRes = R.drawable.ic_town_folder,
                    label = stringResource(R.string.room_admin_org_move_to_section),
                    onClick = onMoveToSection,
                )
            }
            if (onRemoveFromSection != null) {
                TownSheetActionRow(
                    iconRes = R.drawable.ic_town_close,
                    label = stringResource(R.string.room_admin_org_remove_from_section),
                    showChevron = false,
                    onClick = onRemoveFromSection,
                )
            }
        }
        if (onToggleArchive != null) {
            TownSheetActionRow(
                iconRes = if (room.isArchived) R.drawable.ic_town_refresh else R.drawable.ic_town_archive,
                label = stringResource(
                    if (room.isArchived) R.string.room_admin_restore_action else R.string.room_admin_archive_action,
                ),
                showChevron = false,
                onClick = onToggleArchive,
            )
        }
        if (!room.isArchived) {
            TownSheetActionRow(
                iconRes = if (room.isLeft) R.drawable.ic_town_refresh else R.drawable.ic_town_archive,
                label = stringResource(
                    if (room.isLeft) R.string.participation_rejoin_action else R.string.participation_leave_action,
                ),
                showChevron = false,
                destructive = !room.isLeft,
                onClick = onParticipation,
            )
        }
    }
}

/** Confirmation before leaving a Room, matching the legacy client. */
@Composable
internal fun LeaveRoomConfirmSheet(
    room: RoomListItemDto,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.participation_leave_title, room.name),
    ) {
        Text(
            text = stringResource(R.string.participation_leave_body),
            style = TownTheme.typography.meta,
            color = colors.inkMuted,
            modifier = Modifier.padding(bottom = 16.dp),
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            TownSecondaryButton(
                label = stringResource(R.string.common_cancel),
                onClick = onDismiss,
                modifier = Modifier.weight(1f),
            )
            TownDestructiveButton(
                label = stringResource(R.string.participation_leave_confirm),
                onClick = onConfirm,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

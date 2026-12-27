package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.PendingSystemShare
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.SystemShareDraftMergeMode
import dev.oldwinter.lingerx.core.SystemShareIntentPolicy
import dev.oldwinter.lingerx.core.SystemShareOverflowPrompt
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Explicit "Share to Room" confirmation sheet for external Android `ACTION_SEND` /
 * `ACTION_SEND_MULTIPLE` payloads.
 *
 * Security & UX invariants:
 * - Only composed when unlocked and signed in (zero room list exposure while locked).
 * - Displays a sanitized preview of the shared text and validated `content://` attachments.
 * - Preserves the user's selected target room across live room updates (P1-3), clearing selection
 *   and disabling Confirm if that room disappears or becomes non-writable.
 * - Surfaces an explicit draft-overflow warning with recovery choices (Truncate & Append, Replace,
 *   Copy Shared Text, Cancel) whenever merging exceeds the 32,768-char composer cap (P1-1 + P2-3).
 * - NEVER auto-sends: confirming places the payload into the chosen writable room's composer
 *   draft (preserving existing draft text) so the user explicitly reviews and sends it.
 */
@Composable
fun ShareTargetSheet(
    pending: PendingSystemShare,
    writableRooms: List<RoomListItemDto>,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onConfirmRoom: (roomId: String, mode: SystemShareDraftMergeMode) -> Unit,
    onDismiss: () -> Unit,
    overflowPrompt: SystemShareOverflowPrompt? = null,
    onClearOverflow: () -> Unit = {},
    onCopySharedText: (String) -> Unit = {},
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    // P1-3: Key selection state strictly on pending.id so live room reorders never reset selection.
    var selectedRoomId by remember(pending.id) {
        mutableStateOf(writableRooms.firstOrNull()?.id)
    }
    var selectionInitialized by remember(pending.id) {
        mutableStateOf(writableRooms.isNotEmpty())
    }
    LaunchedEffect(pending.id, writableRooms) {
        val next = SystemShareIntentPolicy.reconcileSelectedRoomId(
            currentSelection = selectedRoomId,
            writableRooms = writableRooms,
            initialized = selectionInitialized,
        )
        if (next != selectedRoomId) {
            selectedRoomId = next
            if (overflowPrompt != null) onClearOverflow()
        }
        if (writableRooms.isNotEmpty()) {
            selectionInitialized = true
        }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.share_target_sheet_title),
        subtitle = stringResource(R.string.share_target_sheet_subtitle),
        scrollable = true,
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Sanitized payload preview card
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.muted)
                    .border(0.75.dp, colors.borderHairline, RoundedCornerShape(12.dp))
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = stringResource(R.string.share_target_preview_heading),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                if (pending.subject.isNotBlank()) {
                    Text(
                        text = pending.subject,
                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (pending.text.isNotBlank()) {
                    Text(
                        text = pending.text,
                        style = TownTheme.typography.body,
                        color = colors.inkSecondary,
                        maxLines = 5,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                if (pending.attachments.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = stringResource(
                                R.string.share_target_attachments_count,
                                pending.attachments.size,
                            ),
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.inkSecondary,
                        )
                        pending.attachments.take(4).forEach { att ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(colors.surface)
                                    .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                                    .padding(horizontal = 10.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                TownIcon(
                                    resId = if (att.mimeType.startsWith("image/")) {
                                        R.drawable.ic_town_image
                                    } else {
                                        R.drawable.ic_town_folder
                                    },
                                    contentDescription = null,
                                    size = 15.dp,
                                    tint = colors.inkSecondary,
                                )
                                Text(
                                    text = att.displayLabel,
                                    style = TownTheme.typography.meta,
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    text = att.mimeType.substringAfter('/'),
                                    style = TownTheme.typography.badge,
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                )
                            }
                        }
                        if (pending.attachments.size > 4) {
                            Text(
                                text = stringResource(
                                    R.string.share_target_more_attachments,
                                    pending.attachments.size - 4,
                                ),
                                style = TownTheme.typography.badge,
                                color = colors.inkMuted,
                            )
                        }
                    }
                }
            }

            if (pending.anyTextTruncated) {
                TownNoticeBanner(
                    message = stringResource(R.string.share_target_text_truncated_notice),
                    isError = false,
                    isWarning = true,
                )
            }
            if (pending.rejectedUriCount > 0) {
                TownNoticeBanner(
                    message = stringResource(
                        R.string.share_target_unsafe_uris_skipped,
                        pending.rejectedUriCount,
                    ),
                    isError = false,
                    isWarning = true,
                )
            }
            if (pending.droppedAttachmentCount > 0) {
                TownNoticeBanner(
                    message = stringResource(
                        R.string.share_target_attachment_cap_notice,
                        pending.droppedAttachmentCount,
                    ),
                    isError = false,
                    isWarning = true,
                )
            }

            // P1-1 + P2-3: Explicit draft-overflow recovery deck (never silently drop shared text)
            if (overflowPrompt != null && overflowPrompt.shareId == pending.id) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.warnSoft)
                        .border(0.75.dp, colors.warn.copy(alpha = 0.45f), RoundedCornerShape(12.dp))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        text = stringResource(
                            R.string.share_target_draft_overflow_notice,
                            overflowPrompt.roomName,
                            overflowPrompt.overflowChars,
                        ),
                        style = TownTheme.typography.meta,
                        color = colors.warnText,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownCompactButton(
                            label = stringResource(R.string.share_target_overflow_truncate_append),
                            primary = true,
                            fillWidth = true,
                            onClick = {
                                haptics?.confirm()
                                onConfirmRoom(overflowPrompt.roomId, SystemShareDraftMergeMode.TRUNCATE_AND_APPEND)
                            },
                            modifier = Modifier.weight(1f),
                        )
                        TownCompactButton(
                            label = stringResource(R.string.share_target_overflow_replace),
                            destructive = true,
                            fillWidth = true,
                            onClick = {
                                haptics?.confirm()
                                onConfirmRoom(overflowPrompt.roomId, SystemShareDraftMergeMode.REPLACE)
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownCompactButton(
                            label = stringResource(R.string.share_target_overflow_copy),
                            leadingIconRes = R.drawable.ic_town_copy,
                            fillWidth = true,
                            onClick = {
                                haptics?.tick()
                                onCopySharedText(overflowPrompt.sharedText)
                            },
                            modifier = Modifier.weight(1f),
                        )
                        TownCompactButton(
                            label = stringResource(R.string.common_cancel),
                            fillWidth = true,
                            onClick = {
                                haptics?.tick()
                                onClearOverflow()
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            // Writable room picker
            Text(
                text = stringResource(R.string.share_target_rooms_heading),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )

            if (writableRooms.isEmpty()) {
                TownNoticeBanner(
                    message = stringResource(R.string.share_target_no_writable_rooms),
                    isError = false,
                    isWarning = true,
                )
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(TownTheme.shapes.card)
                        .background(colors.surface)
                        .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card),
                ) {
                    writableRooms.forEachIndexed { index, room ->
                        if (index > 0) TownHairline(startInset = 60.dp)
                        val selected = room.id == selectedRoomId
                        val roomLabel = room.name.ifBlank {
                            room.directPeer?.displayName.orEmpty().ifBlank { room.id }
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 56.dp)
                                .background(if (selected) colors.selectedRow else colors.surface)
                                .clickable(role = Role.RadioButton) {
                                    haptics?.tick()
                                    if (selectedRoomId != room.id && overflowPrompt != null) {
                                        onClearOverflow()
                                    }
                                    selectedRoomId = room.id
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            TownRoomAvatar(
                                room = room,
                                actorAvatars = actorAvatars,
                                size = 36.dp,
                                cutoutColor = if (selected) colors.selectedRow else colors.surface,
                            )
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = roomLabel,
                                    style = TownTheme.typography.rowTitle.copy(
                                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                    ),
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (room.isPinned) {
                                    Text(
                                        text = stringResource(R.string.share_target_room_pinned_badge),
                                        style = TownTheme.typography.badge,
                                        color = colors.inkMuted,
                                        maxLines = 1,
                                    )
                                }
                            }
                            Box(
                                modifier = Modifier
                                    .size(22.dp)
                                    .clip(CircleShape)
                                    .background(if (selected) colors.ink else colors.muted)
                                    .border(
                                        width = 1.dp,
                                        color = if (selected) colors.ink else colors.borderStrong,
                                        shape = CircleShape,
                                    ),
                                contentAlignment = Alignment.Center,
                            ) {
                                if (selected) {
                                    TownIcon(
                                        resId = R.drawable.ic_town_check,
                                        contentDescription = null,
                                        size = 13.dp,
                                        tint = colors.onPrimary,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            Text(
                text = stringResource(R.string.share_target_never_autosend_note),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = {
                        haptics?.tick()
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.share_target_confirm_action),
                    enabled = selectedRoomId != null && writableRooms.any { it.id == selectedRoomId },
                    onClick = {
                        val targetId = selectedRoomId ?: return@TownPrimaryButton
                        haptics?.confirm()
                        onConfirmRoom(targetId, SystemShareDraftMergeMode.APPEND)
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

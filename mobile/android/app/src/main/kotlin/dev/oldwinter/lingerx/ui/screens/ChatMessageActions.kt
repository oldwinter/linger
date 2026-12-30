package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.MessageDto
import dev.oldwinter.lingerx.core.MessageReactionDto
import dev.oldwinter.lingerx.core.MessageThreadSummaryDto
import dev.oldwinter.lingerx.core.ReactionCatalog
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.eligibleForwardRooms
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownRoomAvatar
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Reaction pills and optional thread reply count chip displayed directly beneath a chat bubble.
 * Tapping a reaction pill toggles the current actor's reaction; tapping the thread pill opens the thread.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun MessageReactionsAndThreadRow(
    reactions: List<MessageReactionDto>,
    thread: MessageThreadSummaryDto?,
    isThreadView: Boolean,
    isOwn: Boolean,
    currentActorId: String,
    onToggleReaction: (reactionId: String) -> Unit,
    onOpenThread: (threadRoomId: String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val showThread = !isThreadView && thread != null && thread.replyCount > 0L && thread.threadRoomId.isNotBlank()
    if (reactions.isEmpty() && !showThread) return

    val colors = TownTheme.colors
    val haptics = TownTheme.haptics

    FlowRow(
        modifier = modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(
            space = 6.dp,
            alignment = if (isOwn) Alignment.End else Alignment.Start,
        ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        reactions.forEach { reaction ->
            val reacted = reaction.isReactedBy(currentActorId)
            val pillShape = RoundedCornerShape(8.dp)
            val bgColor = if (reacted) colors.mutedHover else colors.muted
            val borderColor = if (reacted) colors.ink.copy(alpha = 0.42f) else colors.borderHairline
            val borderWidth = if (reacted) 1.dp else 0.75.dp
            val a11y = stringResource(
                R.string.chat_actions_reaction_pill_a11y,
                reaction.reactionId,
                reaction.count,
            )

            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(pillShape)
                    .semantics { contentDescription = a11y }
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        onToggleReaction(reaction.reactionId)
                    },
                contentAlignment = Alignment.Center,
            ) {
                Row(
                    modifier = Modifier
                        .heightIn(min = 30.dp)
                        .clip(pillShape)
                        .background(bgColor)
                        .border(borderWidth, borderColor, pillShape)
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = reaction.displayEmoji,
                        fontSize = 13.sp,
                    )
                    Text(
                        text = reaction.count.toString(),
                        style = TownTheme.typography.badge.tabular().copy(
                            fontWeight = if (reacted) FontWeight.SemiBold else FontWeight.Medium,
                        ),
                        color = if (reacted) colors.ink else colors.inkSecondary,
                    )
                }
            }
        }

        if (showThread) {
            val activeThread = checkNotNull(thread)
            val pillShape = RoundedCornerShape(8.dp)
            val replyLabel = if (activeThread.replyCount == 1L) {
                stringResource(R.string.chat_actions_thread_reply_one)
            } else {
                stringResource(R.string.chat_actions_thread_replies, activeThread.replyCount)
            }
            val openA11y = stringResource(R.string.chat_actions_thread_open_a11y)
            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(pillShape)
                    .clickable(role = Role.Button, onClickLabel = openA11y) {
                        haptics?.tick()
                        onOpenThread(activeThread.threadRoomId)
                    },
                contentAlignment = Alignment.Center,
            ) {
                Row(
                    modifier = Modifier
                        .heightIn(min = 30.dp)
                        .clip(pillShape)
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, pillShape)
                        .padding(horizontal = 9.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_rooms,
                        contentDescription = null,
                        size = 13.dp,
                        tint = colors.inkSecondary,
                    )
                    Text(
                        text = replyLabel,
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Medium),
                        color = colors.ink,
                    )
                    TownIcon(
                        resId = R.drawable.ic_town_chevron_right,
                        contentDescription = null,
                        size = 12.dp,
                        tint = colors.inkSubtle,
                    )
                }
            }
        }
    }
}

/**
 * Long-press action sheet for a chat message:
 * quick emoji reaction bar, reply in thread, pin/unpin, forward, and copy text.
 */
@Composable
fun MessageActionsSheet(
    message: MessageDto,
    effectiveReactions: List<MessageReactionDto>,
    currentActorId: String,
    isPinned: Boolean,
    isThreadView: Boolean,
    onDismiss: () -> Unit,
    onReact: (reactionId: String) -> Unit,
    onTogglePin: () -> Unit,
    onTearOff: (() -> Unit)? = null,
    onRoutine: (() -> Unit)? = null,
    onSaveToHelper: (() -> Unit)? = null,
    onQuoteReply: (() -> Unit)? = null,
    onForward: () -> Unit,
    onReplyInThread: () -> Unit,
    onCopyText: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val previewSubtitle = remember(message.rawMessage, message.segments, message.cardTitle) {
        val text = message.rawMessage
            .ifBlank { message.segments.orEmpty().joinToString("") { it.content } }
            .ifBlank { message.cardTitle.orEmpty() }
            .replace('\n', ' ')
            .trim()
        text.takeIf { it.isNotEmpty() }
    }
    val hasCopyableText = remember(message.rawMessage, message.segments) {
        message.rawMessage.isNotBlank() ||
            message.segments.orEmpty().any { it.content.isNotBlank() }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.chat_actions_sheet_title),
        subtitle = previewSubtitle,
        contentPadding = PaddingValues(top = 8.dp, bottom = 12.dp),
    ) {
        // Quick emoji reaction bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ReactionCatalog.quickReactions.forEach { quick ->
                val reacted = effectiveReactions.any {
                    it.reactionId == quick.id && it.isReactedBy(currentActorId)
                }
                val shape = RoundedCornerShape(12.dp)
                val reactA11y = stringResource(R.string.chat_actions_react_a11y, quick.id)
                Box(
                    modifier = Modifier
                        .size(TownTheme.spacing.touchTarget)
                        .clip(shape)
                        .background(if (reacted) colors.mutedHover else colors.muted)
                        .border(
                            width = if (reacted) 1.dp else 0.75.dp,
                            color = if (reacted) colors.ink.copy(alpha = 0.45f) else colors.borderHairline,
                            shape = shape,
                        )
                        .semantics { contentDescription = reactA11y }
                        .clickable(role = Role.Button) {
                            haptics?.tick()
                            onReact(quick.id)
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = quick.emoji,
                        fontSize = 20.sp,
                    )
                }
            }
        }

        TownHairline(
            color = colors.dividerInset,
            modifier = Modifier.padding(top = 8.dp, bottom = 4.dp),
        )

        if (onQuoteReply != null) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_compose,
                label = stringResource(R.string.chat_actions_quote_reply),
                showChevron = false,
                onClick = onQuoteReply,
            )
        }

        if (!isThreadView) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_rooms,
                label = stringResource(R.string.chat_actions_reply_thread),
                onClick = onReplyInThread,
            )
        }

        TownSheetActionRow(
            iconRes = R.drawable.ic_town_pin,
            label = stringResource(
                if (isPinned) R.string.chat_actions_unpin_message else R.string.chat_actions_pin_message,
            ),
            showChevron = false,
            onClick = onTogglePin,
        )

        TownSheetActionRow(
            iconRes = R.drawable.ic_town_send_up,
            label = stringResource(R.string.chat_actions_forward_message),
            onClick = onForward,
        )

        if (onRoutine != null) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_work,
                label = stringResource(R.string.graphite_routine),
                onClick = onRoutine,
            )
        }
        if (hasCopyableText && onSaveToHelper != null) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_sparkles,
                label = stringResource(R.string.helpers_save_snippet_action),
                onClick = onSaveToHelper,
            )
        }
        if (hasCopyableText && onTearOff != null) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_pin,
                label = stringResource(R.string.commute_action),
                onClick = onTearOff,
            )
        }
        if (hasCopyableText) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_copy,
                label = stringResource(R.string.chat_actions_copy_text),
                showChevron = false,
                onClick = onCopyText,
            )
        }
    }
}

/**
 * Room picker modal sheet for forwarding a message to another Room.
 */
@Composable
fun ForwardRoomPickerSheet(
    rooms: List<RoomListItemDto>,
    currentRoomId: String,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onDismiss: () -> Unit,
    onSelectRoom: (RoomListItemDto) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val targets = remember(rooms, currentRoomId) { eligibleForwardRooms(rooms, currentRoomId) }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.chat_actions_forward_title),
        contentPadding = PaddingValues(vertical = 8.dp),
    ) {
        if (targets.isEmpty()) {
            Text(
                text = stringResource(R.string.chat_actions_forward_empty),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 16.dp),
            )
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 360.dp),
            ) {
                itemsIndexed(
                    items = targets,
                    key = { _, rm -> rm.id },
                ) { idx, room ->
                    val memberCount = room.memberPreview.size.takeIf { it > 0 }
                        ?: if (room.directPeer != null) 2 else 1
                    val subtitle = if (room.isDirect) {
                        stringResource(R.string.chat_actions_forward_direct_subtitle)
                    } else {
                        stringResource(R.string.chat_actions_forward_group_subtitle, memberCount)
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 54.dp)
                            .clickable(role = Role.Button) {
                                haptics?.confirm()
                                onSelectRoom(room)
                            }
                            .padding(horizontal = 20.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        TownRoomAvatar(
                            room = room,
                            actorAvatars = actorAvatars,
                            size = 34.dp,
                            cutoutColor = colors.surface,
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(1.dp),
                        ) {
                            Text(
                                text = room.name.ifBlank { room.id },
                                style = TownTheme.typography.rowTitle,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = subtitle,
                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                                maxLines = 1,
                            )
                        }
                        TownIcon(
                            resId = R.drawable.ic_town_chevron_right,
                            contentDescription = null,
                            size = 15.dp,
                            tint = colors.inkSubtle,
                        )
                    }
                    if (idx < targets.lastIndex) {
                        TownHairline(startInset = 66.dp, color = colors.dividerInset)
                    }
                }
            }
        }
    }
}

/**
 * Slim header banner rendered under the top hairline when viewing a Thread room,
 * showing the parent room name and linking directly back to it.
 */
@Composable
fun ThreadParentBanner(
    parentRoomName: String,
    onOpenParentRoom: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val backA11y = stringResource(R.string.chat_actions_thread_back_parent, parentRoomName)

    Column(modifier = modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TownTheme.spacing.touchTarget)
                .background(colors.canvas)
                .clickable(role = Role.Button, onClickLabel = backA11y) {
                    haptics?.tick()
                    onOpenParentRoom()
                }
                .padding(horizontal = 16.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownIcon(
                resId = R.drawable.ic_town_rooms,
                contentDescription = null,
                size = 15.dp,
                tint = colors.inkMuted,
            )
            Text(
                text = stringResource(R.string.chat_actions_thread_in, parentRoomName),
                style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                color = colors.inkSecondary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            TownIcon(
                resId = R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 14.dp,
                tint = colors.inkSubtle,
            )
        }
        TownHairline(color = colors.borderHairline)
    }
}

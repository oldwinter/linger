package dev.oldwinter.lingerx.ui.screens

import androidx.compose.animation.AnimatedVisibility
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.DecisionCardDto
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.MessageDto
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomDetailScopeDto
import dev.oldwinter.lingerx.ui.components.TownActorAvatar
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownRoomAvatar
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Locked Hybrid v2 Room Chat screen (Arm A — pure Desktop Town faithful):
 * Flush chat canvas (#FFFFFF / #161614), grouped consecutive same-author messages with
 * 32dp .webp avatars, borderless uniform 12dp peer bubbles, warm ink own bubbles with
 * @mention tint, collapsible inline approval row (zero double-nested dark boxes),
 * and Desktop minimal icon-only floating composer (zero 4-bordered text chips).
 */
@Composable
fun RoomChatScreen(
    detail: RoomDetailScopeDto,
    onBack: () -> Unit,
    onStartVoice: () -> Unit,
    onDraftChange: (String) -> Unit,
    onSendMessage: (String) -> Unit,
    onDecideCard: (decisionId: String, decision: String, expectedVersion: Long) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var draft by remember(detail.roomId) { mutableStateOf(detail.draft) }
    var webEnabled by remember { mutableStateOf(false) }
    val listState = rememberLazyListState()

    LaunchedEffect(detail.messages.size) {
        if (detail.messages.isNotEmpty()) {
            listState.animateScrollToItem(detail.messages.lastIndex)
        }
    }

    val room = detail.room
    val memberCount = room?.memberPreview?.size?.coerceAtLeast(1) ?: 1

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasChat)
            .imePadding(),
    ) {
        // Flush Desktop-style header
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .statusBarsPadding()
                .padding(start = 4.dp, end = 6.dp, top = 4.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_back,
                contentDescription = stringResource(R.string.chat_back_a11y),
                onClick = onBack,
            )
            if (room != null) {
                TownRoomAvatar(
                    room = room,
                    actorAvatars = detail.actorAvatars,
                    size = 30.dp,
                    cutoutColor = colors.canvasChat,
                )
                Spacer(Modifier.width(10.dp))
            }
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = room?.name ?: detail.roomId,
                    style = TownTheme.typography.subScreenTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = stringResource(R.string.chat_members_count, memberCount),
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                )
            }
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_waveform,
                contentDescription = stringResource(R.string.chat_voice_a11y),
                onClick = onStartVoice,
            )
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_more_horiz,
                contentDescription = stringResource(R.string.chat_more_a11y),
                onClick = {},
            )
        }
        TownHairline(color = colors.borderHairline)

        // Message stream
        LazyColumn(
            state = listState,
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            itemsIndexed(
                items = detail.messages,
                key = { _, msg -> msg.id },
            ) { index, msg ->
                val prev = detail.messages.getOrNull(index - 1)
                val sameAuthor = prev != null &&
                    prev.author.id == msg.author.id &&
                    prev.card == null &&
                    msg.card == null
                val showTimeDivider = index == 0

                if (showTimeDivider && msg.createdAt.isNotBlank()) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(bottom = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = formatCompactTimestamp(msg.createdAt),
                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                            color = colors.inkSubtle,
                        )
                    }
                }

                val isOwn = msg.author.kind.equals("human", ignoreCase = true)
                when {
                    msg.card != null -> {
                        InlineApprovalMessageRow(
                            message = msg,
                            card = msg.card,
                            actorAvatars = detail.actorAvatars,
                            onSkip = { onDecideCard(msg.card.decisionId, "denied", msg.card.version) },
                            onAllow = { onDecideCard(msg.card.decisionId, "approved", msg.card.version) },
                        )
                    }

                    isOwn -> {
                        OwnMessageBubble(message = msg)
                    }

                    else -> {
                        PeerMessageRow(
                            message = msg,
                            actorAvatars = detail.actorAvatars,
                            groupedWithPrevious = sameAuthor,
                        )
                    }
                }
            }
        }

        // Desktop-minimal floating composer (16dp radius, zero 4-bordered text chips)
        DesktopMinimalComposer(
            draft = draft,
            webEnabled = webEnabled,
            onDraftChange = {
                draft = it
                onDraftChange(it)
            },
            onToggleWeb = { webEnabled = !webEnabled },
            onStartVoice = onStartVoice,
            onSend = {
                val toSend = draft.trim()
                if (toSend.isNotEmpty()) {
                    draft = ""
                    onSendMessage(toSend)
                }
            },
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 12.dp, vertical = 10.dp),
        )
    }
}

@Composable
private fun OwnMessageBubble(message: MessageDto) {
    val colors = TownTheme.colors
    val styled = remember(message.rawMessage, message.segments, colors) {
        buildAnnotatedString {
            val segs = message.segments
            if (!segs.isNullOrEmpty()) {
                segs.forEach { seg ->
                    if (seg.type == "mention") {
                        withStyle(
                            SpanStyle(
                                background = colors.mentionOwnBg,
                                color = colors.mentionOwnInk,
                                fontWeight = FontWeight.Medium,
                            ),
                        ) {
                            append(seg.content)
                        }
                    } else {
                        append(seg.content)
                    }
                }
            } else {
                append(message.rawMessage)
            }
        }
    }

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.End,
    ) {
        Box(
            modifier = Modifier
                .widthIn(max = 286.dp)
                .clip(TownTheme.shapes.bubble) // Uniform 12dp radius per DESIGN.md 8.1
                .background(colors.bubbleOwn)
                .padding(horizontal = 12.dp, vertical = 8.dp),
        ) {
            Text(
                text = styled,
                style = TownTheme.typography.body,
                color = colors.bubbleOwnInk,
            )
        }
    }
}

@Composable
private fun PeerMessageRow(
    message: MessageDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    groupedWithPrevious: Boolean,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (groupedWithPrevious) {
            Spacer(Modifier.width(32.dp))
        } else {
            TownActorAvatar(
                actor = message.author,
                actorAvatars = actorAvatars,
                size = 32.dp,
                cutoutColor = colors.canvasChat,
            )
        }

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (!groupedWithPrevious) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = message.author.displayName,
                        style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                        color = colors.inkSecondary,
                    )
                    if (message.createdAt.isNotBlank()) {
                        Text(
                            text = formatCompactTimestamp(message.createdAt),
                            style = TownTheme.typography.badge.tabular().copy(
                                fontWeight = FontWeight.Normal,
                                fontSize = 11.sp,
                            ),
                            color = colors.inkSubtle,
                        )
                    }
                }
            }

            // Borderless warm stone peer bubble (uniform 12dp radius)
            Box(
                modifier = Modifier
                    .widthIn(max = 290.dp)
                    .clip(TownTheme.shapes.bubble)
                    .background(colors.bubblePeer)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                Text(
                    text = message.rawMessage,
                    style = TownTheme.typography.body,
                    color = colors.ink,
                )
            }
        }
    }
}

/**
 * Quiet single-hairline inline approval row with collapsible command/diff preview
 * so Skip / Allow always remain visible above the fold (no double-nested black boxes).
 */
@Composable
fun InlineApprovalMessageRow(
    message: MessageDto,
    card: DecisionCardDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    onSkip: () -> Unit,
    onAllow: () -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        TownActorAvatar(
            actor = message.author,
            actorAvatars = actorAvatars,
            size = 32.dp,
            cutoutColor = colors.canvasChat,
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = message.author.displayName,
                    style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                    color = colors.inkSecondary,
                )
                Text(
                    text = formatCompactTimestamp(message.createdAt),
                    style = TownTheme.typography.badge.tabular().copy(
                        fontWeight = FontWeight.Normal,
                        fontSize = 11.sp,
                    ),
                    color = colors.inkSubtle,
                )
            }

            ApprovalCardBox(
                card = card,
                onSkip = onSkip,
                onAllow = onAllow,
            )
        }
    }
}

@Composable
fun ApprovalCardBox(
    card: DecisionCardDto,
    onSkip: () -> Unit,
    onAllow: () -> Unit,
    defaultExpanded: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var expanded by remember(card.decisionId) { mutableStateOf(defaultExpanded) }
    val command = remember(card) { card.extractedCommand() }
    val cwd = remember(card) { card.extractedCwd() }
    val diff = remember(card) { card.extractedDiff() }
    val hasDetails = !command.isNullOrBlank() || !diff.isNullOrBlank()
    val shape = TownTheme.shapes.card

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = card.title,
                style = TownTheme.typography.cardTitle.copy(fontSize = 14.5.sp),
                color = colors.ink,
                modifier = Modifier.weight(1f),
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (card.isPending) {
                TownBadge(
                    label = stringResource(R.string.chat_approval_pending),
                    dotColor = colors.warn,
                )
            } else {
                val approved = card.outcome == "approved"
                TownBadge(
                    label = (card.outcome ?: card.status).replaceFirstChar { it.uppercase() },
                    dotColor = if (approved) colors.successDot else colors.inkSubtle,
                )
            }
        }

        if (!command.isNullOrBlank()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.muted)
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = command,
                    style = TownTheme.typography.code,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (!cwd.isNullOrBlank()) {
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = cwd,
                        style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                        color = colors.inkMuted,
                    )
                }
            }
        } else if (card.intent.isNotBlank()) {
            Text(
                text = card.intent,
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        if (hasDetails && !diff.isNullOrBlank()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(6.dp))
                    .clickable(role = Role.Button) { expanded = !expanded }
                    .padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = stringResource(R.string.chat_approval_details),
                    style = TownTheme.typography.badge,
                    color = colors.inkMuted,
                )
                TownIcon(
                    resId = R.drawable.ic_town_chevron_down,
                    contentDescription = null,
                    size = 13.dp,
                    tint = colors.inkSubtle,
                    modifier = Modifier.rotate(if (expanded) 180f else 0f),
                )
            }

            AnimatedVisibility(visible = expanded) {
                UnifiedDiffPlate(diff = diff)
            }
        }

        if (card.isPending) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier
                        .height(34.dp)
                        .clip(TownTheme.shapes.control)
                        .background(colors.muted)
                        .clickable(role = Role.Button, onClick = onSkip)
                        .padding(horizontal = 14.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(R.string.chat_approval_skip),
                        style = TownTheme.typography.button,
                        color = colors.inkSecondary,
                    )
                }
                Spacer(Modifier.width(8.dp))
                Box(
                    modifier = Modifier
                        .height(34.dp)
                        .clip(TownTheme.shapes.control)
                        .background(colors.ink)
                        .clickable(role = Role.Button, onClick = onAllow)
                        .padding(horizontal = 16.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(R.string.chat_approval_allow),
                        style = TownTheme.typography.button,
                        color = colors.onPrimary,
                    )
                }
            }
        }
    }
}

@Composable
private fun UnifiedDiffPlate(diff: String) {
    val colors = TownTheme.colors
    val lines = remember(diff) { diff.lines().take(12) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.codePlateBg)
            .padding(vertical = 8.dp),
    ) {
        lines.forEach { line ->
            val (bg, fg) = when {
                line.startsWith("+") && !line.startsWith("+++") -> colors.diffAddBg to colors.diffAdd
                line.startsWith("-") && !line.startsWith("---") -> colors.diffDelBg to colors.diffDel
                line.startsWith("@@") -> Color.Transparent to colors.diffHunk
                line.startsWith("---") || line.startsWith("+++") -> Color.Transparent to colors.codePlateMuted
                else -> Color.Transparent to colors.codePlateInk
            }
            Text(
                text = line,
                style = TownTheme.typography.code.copy(fontSize = 10.5.sp, lineHeight = 15.5.sp),
                color = fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .fillMaxWidth()
                    .background(bg)
                    .padding(horizontal = 10.dp, vertical = 1.dp),
            )
        }
    }
}

@Composable
private fun DesktopMinimalComposer(
    draft: String,
    webEnabled: Boolean,
    onDraftChange: (String) -> Unit,
    onToggleWeb: () -> Unit,
    onStartVoice: () -> Unit,
    onSend: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val hasText = draft.isNotBlank()
    val shape = TownTheme.shapes.composer

    Column(
        modifier = modifier
            .shadow(
                elevation = if (colors.isDark) 6.dp else 3.dp,
                shape = shape,
                ambientColor = Color.Black.copy(alpha = 0.05f),
                spotColor = Color.Black.copy(alpha = 0.05f),
            )
            .clip(shape)
            .background(colors.surface)
            .border(1.dp, colors.borderHairline, shape)
            .padding(start = 14.dp, end = 10.dp, top = 11.dp, bottom = 8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .padding(end = 4.dp),
        ) {
            if (draft.isEmpty()) {
                Text(
                    text = stringResource(R.string.chat_composer_placeholder),
                    style = TownTheme.typography.body,
                    color = colors.inkSubtle,
                )
            }
            BasicTextField(
                value = draft,
                onValueChange = onDraftChange,
                textStyle = TownTheme.typography.body.copy(color = colors.ink),
                cursorBrush = SolidColor(colors.ink),
                maxLines = 5,
                modifier = Modifier.fillMaxWidth(),
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                ComposerCircleButton(
                    iconRes = R.drawable.ic_town_plus,
                    contentDescription = stringResource(R.string.chat_attach_a11y),
                    containerColor = colors.muted,
                    tint = colors.ink,
                    onClick = {},
                )
                ComposerCircleButton(
                    iconRes = R.drawable.ic_town_globe,
                    contentDescription = stringResource(R.string.chat_web_a11y),
                    containerColor = if (webEnabled) colors.mutedHover else Color.Transparent,
                    tint = if (webEnabled) colors.ink else colors.inkMuted,
                    onClick = onToggleWeb,
                )
            }

            Spacer(Modifier.weight(1f))

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                ComposerCircleButton(
                    iconRes = R.drawable.ic_town_mic,
                    contentDescription = stringResource(R.string.chat_mic_a11y),
                    containerColor = Color.Transparent,
                    tint = colors.inkMuted,
                    onClick = onStartVoice,
                )
                // Dark circular waveform swaps cleanly to solid-ink ArrowUp send when drafting.
                ComposerCircleButton(
                    iconRes = if (hasText) R.drawable.ic_town_send_up else R.drawable.ic_town_waveform,
                    contentDescription = stringResource(
                        if (hasText) R.string.chat_send_a11y else R.string.chat_voice_a11y,
                    ),
                    containerColor = colors.ink,
                    tint = colors.onPrimary,
                    onClick = if (hasText) onSend else onStartVoice,
                )
            }
        }
    }
}

@Composable
private fun ComposerCircleButton(
    iconRes: Int,
    contentDescription: String,
    containerColor: Color,
    tint: Color,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(32.dp)
            .clip(CircleShape)
            .background(containerColor)
            .clickable(role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        TownIcon(
            resId = iconRes,
            contentDescription = contentDescription,
            size = 17.dp,
            tint = tint,
        )
    }
}

@Preview(showBackground = true, widthDp = 390, heightDp = 844)
@Composable
private fun RoomChatScreenPreview() {
    val seed = LingerAppViewModel.seedPreviewState(osDark = false)
    val room = seed.roomsScope.rooms.first()
    TownTheme(darkTheme = false) {
        RoomChatScreen(
            detail = RoomDetailScopeDto(
                roomId = room.id,
                room = room,
                messages = emptyList(),
                actorAvatars = seed.roomsScope.actorAvatars,
            ),
            onBack = {},
            onStartVoice = {},
            onDraftChange = {},
            onSendMessage = {},
            onDecideCard = { _, _, _ -> },
        )
    }
}

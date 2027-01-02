package dev.oldwinter.lingerx.ui.screens

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.*
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.*
import dev.oldwinter.lingerx.ui.components.*
import dev.oldwinter.lingerx.ui.theme.GeistSansFamily
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

internal val LocalBotWorkspace = staticCompositionLocalOf { BotWorkspace() }

internal val requestOrange @Composable get() = TownTheme.colors.needsYouInk

/**
 * Tactile pressed-row background wash mirroring iOS `TownRowPressButtonStyle` using
 * `TownTheme.colors.rowPressed` and respecting reduced-motion power preferences.
 */
@Composable
internal fun rememberRowPressBackground(
    interactionSource: MutableInteractionSource,
    baseColor: Color = Color.Transparent,
): Color {
    val pressed by interactionSource.collectIsPressedAsState()
    val target = if (pressed) TownTheme.colors.rowPressed else baseColor
    if (TownTheme.powerState.reduceMotion) return target
    val animated by animateColorAsState(
        targetValue = target,
        animationSpec = tween(durationMillis = 120),
        label = "town_row_pressed",
    )
    return animated
}

@Composable
internal fun BotText(
    value: String,
    modifier: Modifier = Modifier,
    size: Int = 15,
    color: Color = TownTheme.colors.ink,
    weight: FontWeight = FontWeight.Normal,
    lines: Int = 1,
    tabular: Boolean = false,
) {
    val base = TextStyle(
        fontFamily = GeistSansFamily,
        fontSize = size.sp,
        fontWeight = weight,
        lineHeight = (size + 5).sp,
        letterSpacing = if (size >= 20) (-0.35).sp else if (size >= 15) (-0.12).sp else 0.sp,
    )
    Text(
        text = value,
        modifier = modifier,
        color = color,
        style = if (tabular) base.tabular() else base,
        maxLines = lines,
        overflow = TextOverflow.Ellipsis,
    )
}

@Composable
internal fun BotIconWell(
    modifier: Modifier = Modifier,
    backgroundColor: Color = TownTheme.colors.muted,
    borderColor: Color = TownTheme.colors.borderHairline,
    content: @Composable BoxScope.() -> Unit,
) {
    val shape = RoundedCornerShape(11.dp)
    Box(
        modifier = modifier
            .size(TownTheme.spacing.rowIconWell)
            .clip(shape)
            .background(backgroundColor)
            .border(TownTheme.spacing.hairline, borderColor, shape),
        contentAlignment = Alignment.Center,
        content = content,
    )
}

@Composable
internal fun BotNeedsYouPill(
    count: Int,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Box(
        modifier = modifier
            .defaultMinSize(minWidth = 22.dp, minHeight = 20.dp)
            .clip(CircleShape)
            .background(colors.needsYouBg)
            .border(TownTheme.spacing.hairline, colors.needsYouBorder, CircleShape)
            .padding(horizontal = 8.dp, vertical = 2.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = count.toString(),
            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.SemiBold),
            color = colors.needsYouInk,
            maxLines = 1,
        )
    }
}

@Composable
internal fun BotButton(
    icon: Int,
    label: Int,
    primary: Boolean = false,
    modifier: Modifier = Modifier,
    action: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Box(
        modifier
            .size(TownTheme.spacing.touchTarget)
            .clip(CircleShape)
            .clickable(role = Role.Button) {
                haptics?.tick()
                action()
            },
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier
                .size(if (primary) 42.dp else 38.dp)
                .clip(CircleShape)
                .background(if (primary) colors.ink else Color.Transparent),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = icon,
                contentDescription = stringResource(label),
                size = if (primary) 20.dp else 20.dp,
                tint = if (primary) colors.onPrimary else colors.ink,
            )
        }
    }
}

@Composable
internal fun BotFace(id: String, size: Dp = 40.dp, ring: Boolean = true, modifier: Modifier = Modifier, progress: Boolean = false) {
    val index = LocalBotWorkspace.current
    val bot = index.byId[id]
    val waiting = !progress && ring && bot?.requests?.isNotEmpty() == true
    val working = progress || ring && bot?.working == true
    val online = ring && bot?.online == true
    val colors = TownTheme.colors
    val tint = if (waiting) colors.needsYouInk else colors.warnText
    val status = when {
        waiting -> stringResource(R.string.bot_waiting_count, bot.requests.size)
        working -> stringResource(R.string.bot_working)
        online -> stringResource(R.string.bot_online)
        else -> ""
    }
    Box(modifier.size(size).semantics { if (status.isNotEmpty()) stateDescription = status },
        contentAlignment = Alignment.Center) {
        TownAgentAvatar(index.avatars[id], id, null, size - if (ring) 6.dp else 0.dp, size / 2)
        if (waiting || working) {
            Canvas(Modifier.fillMaxSize()) {
                drawArc(tint, -82f, if (waiting) 360f else 310f, false, style = Stroke(width = 1.6.dp.toPx()))
            }
        }
        if (waiting) {
            Box(Modifier.align(Alignment.BottomEnd).size(17.dp).background(colors.canvasFlush, CircleShape)
                .padding(1.5.dp).background(tint, CircleShape)
                .clearAndSetSemantics { }, contentAlignment = Alignment.Center) {
                Text("?", color = if (colors.isDark) colors.onPrimary else colors.onFill, fontSize = 11.sp,
                    lineHeight = 12.sp, fontWeight = FontWeight.Bold)
            }
        } else if (online) {
            Box(Modifier.align(Alignment.BottomEnd).size(12.dp).background(colors.canvasFlush, CircleShape)
                .padding(2.dp).background(colors.successDot, CircleShape))
        }
    }
}

@Composable
internal fun BotSection(title: String, count: Int, open: Boolean = true, total: Boolean = false, toggle: (() -> Unit)? = null) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val state = stringResource(if (open) R.string.bot_expanded else R.string.bot_collapsed)
    val sectionInteraction = remember { MutableInteractionSource() }
    val sectionBg = if (toggle != null) rememberRowPressBackground(sectionInteraction) else Color.Transparent
    Row(
        Modifier
            .fillMaxWidth()
            .background(sectionBg)
            .then(
                if (toggle != null) {
                    Modifier
                        .semantics { stateDescription = state }
                        .clickable(
                            interactionSource = sectionInteraction,
                            indication = null,
                            role = Role.Button,
                        ) {
                            haptics?.tick()
                            toggle()
                        }
                } else {
                    Modifier
                },
            )
            .heightIn(min = if (toggle != null) TownTheme.spacing.touchTarget else 44.dp)
            .padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Text(
            text = title,
            style = TownTheme.typography.eyebrow.copy(
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold,
                letterSpacing = (-0.1).sp,
            ),
            color = colors.inkSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = total).semantics { heading() },
        )
        if (total && count > 0) {
            BotNeedsYouPill(count = count)
        } else {
            Text(
                text = count.toString(),
                style = TownTheme.typography.meta.tabular(),
                color = colors.inkMuted,
                maxLines = 1,
            )
        }
        if (toggle != null) {
            TownIcon(
                resId = if (open) R.drawable.ic_town_chevron_down else R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 14.dp,
                tint = colors.inkSubtle,
            )
        }
    }
}

@Composable
internal fun BotEmpty(text: Int) {
    Text(
        text = stringResource(text),
        style = TownTheme.typography.meta,
        color = TownTheme.colors.inkMuted,
        maxLines = 4,
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
    )
}

@Composable
internal fun BotRow(
    title: String,
    subtitle: String = "",
    time: String = "",
    modifier: Modifier = Modifier,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    contextLine: String = "",
    subtitleMaxLines: Int = 2,
    boldTitle: Boolean = false,
    click: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val interactionSource = remember { MutableInteractionSource() }
    val pressedBg = if (click != null) rememberRowPressBackground(interactionSource) else Color.Transparent
    Row(
        modifier
            .fillMaxWidth()
            .background(pressedBg)
            .then(
                if (click == null) {
                    Modifier
                } else {
                    Modifier.clickable(
                        interactionSource = interactionSource,
                        indication = null,
                        role = Role.Button,
                        onClick = click,
                    )
                },
            )
            .heightIn(min = 56.dp)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (leading != null) {
            Box(
                modifier = Modifier.widthIn(min = TownTheme.spacing.rowIconWell),
                contentAlignment = Alignment.Center,
            ) {
                leading()
            }
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = title,
                    style = TownTheme.typography.rowTitle.copy(
                        fontWeight = if (boldTitle) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (time.isNotBlank()) {
                    Text(
                        text = formatCompactTimestamp(time),
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                    )
                }
            }
            if (subtitle.isNotBlank()) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = subtitle,
                        style = TownTheme.typography.meta.copy(lineHeight = 18.sp),
                        color = colors.inkMuted,
                        maxLines = subtitleMaxLines,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    trailing?.invoke()
                }
            }
            if (contextLine.isNotBlank()) {
                Text(
                    text = contextLine,
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (subtitle.isBlank()) {
            trailing?.invoke()
        }
    }
}

@Composable
internal fun RequestRow(
    request: PendingDecisionDto, state: LingerUiState, vm: LingerAppViewModel,
    onOpened: () -> Unit = {}, showBot: ((BotProfile) -> Unit)? = null, preferBot: Boolean = true,
) {
    val colors = TownTheme.colors
    val who = request.card.requester
    val index = LocalBotWorkspace.current
    val bot = index.byId[who.id]?.takeIf { who.kind == "agent" }
    val headline = request.card.headlineBot(bot).takeIf { preferBot }
    val author = who.displayName.ifBlank { bot?.name.orEmpty().ifBlank { who.id } }
    val summary = request.card.title.ifBlank { stringResource(R.string.bot_pending) }
    val room = request.roomName.ifBlank { index.rooms.firstOrNull { it.id == request.roomId }?.title().orEmpty() }
    val pendingLabel = stringResource(R.string.decisions_status_pending)
    BotRow(
        title = headline ?: summary,
        subtitle = if (headline != null) summary else author,
        time = request.createdAt,
        boldTitle = true,
        leading = {
            if (showBot != null && bot != null) {
                Box(
                    Modifier
                        .size(TownTheme.spacing.touchTarget)
                        .clip(CircleShape)
                        .semantics { contentDescription = bot.name }
                        .clickable(role = Role.Button) { showBot(bot) },
                    contentAlignment = Alignment.Center,
                ) {
                    BotFace(bot.id, 40.dp)
                }
            } else {
                BotFace(who.id, 40.dp)
            }
        },
        trailing = {
            if (showBot != null && bot != null) {
                BotNeedsYouPill(count = bot.requests.size)
            } else {
                TownBadge(
                    label = pendingLabel,
                    dotColor = colors.needsYouInk,
                    backgroundColor = colors.needsYouBg,
                    textColor = colors.needsYouInk,
                    borderColor = colors.needsYouBorder,
                )
            }
        },
        contextLine = room.takeUnless { it == (headline ?: author) }.orEmpty(),
    ) {
        vm.openSource(request.source(), state, onOpened)
    }
}

@Composable
internal fun BotSegments(labels: List<Int>, active: Int, onSelect: (Int) -> Unit) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val trackShape = RoundedCornerShape(11.dp)
    val thumbShape = RoundedCornerShape(8.dp)
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 6.dp)
            .clip(trackShape)
            .background(colors.muted)
            .border(TownTheme.spacing.hairline, colors.borderHairline, trackShape)
            .padding(3.dp),
    ) {
        labels.forEachIndexed { index, label ->
            val isSelected = active == index
            Box(
                Modifier
                    .weight(1f)
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(thumbShape)
                    .background(if (isSelected) colors.surfaceElevated else Color.Transparent)
                    .then(
                        if (isSelected) {
                            Modifier.border(TownTheme.spacing.hairline, colors.borderHairline, thumbShape)
                        } else {
                            Modifier
                        },
                    )
                    .semantics { selected = isSelected }
                    .clickable(role = Role.Tab) {
                        if (!isSelected) haptics?.tick()
                        onSelect(index)
                    },
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = stringResource(label),
                    style = TownTheme.typography.button.copy(
                        fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                    ),
                    color = if (isSelected) colors.ink else colors.inkMuted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
internal fun RowScope.BotSearch(value: String, label: Int, onValue: (String) -> Unit) {
    val colors = TownTheme.colors
    val hint = stringResource(label)
    val focus = LocalFocusManager.current
    val borderWidth = if (colors.isDark) 0.75.dp else TownTheme.spacing.hairline
    BasicTextField(
        value = value,
        onValueChange = onValue,
        modifier = Modifier
            .weight(1f)
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(CircleShape)
            .background(colors.composerSurface)
            .border(borderWidth, colors.composerBorder, CircleShape)
            .semantics { contentDescription = hint },
        textStyle = TownTheme.typography.body.copy(color = colors.ink),
        singleLine = true,
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
        cursorBrush = SolidColor(colors.focus),
        decorationBox = { inner ->
            Row(Modifier.padding(start = 14.dp, end = if (value.isEmpty()) 14.dp else 0.dp), verticalAlignment = Alignment.CenterVertically) {
                TownIcon(R.drawable.ic_town_search, null, 18.dp, colors.inkMuted)
                Box(Modifier.weight(1f).padding(horizontal = 9.dp)) {
                    if (value.isEmpty()) {
                        Text(
                            text = hint,
                            style = TownTheme.typography.body,
                            color = colors.inkSubtle,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    inner()
                }
                if (value.isNotEmpty()) BotButton(R.drawable.ic_town_close, R.string.bot_clear) { onValue("") }
            }
        },
    )
}

@Composable
internal fun BotExpand(count: Int, expanded: Boolean, flip: () -> Unit) {
    if (count <= 3) return
    val interactionSource = remember { MutableInteractionSource() }
    val pressedBg = rememberRowPressBackground(interactionSource)
    Box(
        Modifier
            .fillMaxWidth()
            .background(pressedBg)
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clickable(
                interactionSource = interactionSource,
                indication = null,
                role = Role.Button,
                onClick = flip,
            )
            .padding(horizontal = 16.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        Text(
            text = if (expanded) stringResource(R.string.bot_less) else stringResource(R.string.bot_more, count),
            style = TownTheme.typography.button,
            color = TownTheme.colors.inkSecondary,
            maxLines = 1,
        )
    }
}
package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.*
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
import dev.oldwinter.lingerx.ui.theme.TownTheme

internal val LocalBotWorkspace = staticCompositionLocalOf { BotWorkspace() }

internal val actionBlue = Color(0xFF176EE7)
internal val requestOrange @Composable get() = if (TownTheme.colors.isDark) Color(0xFFFFA044) else Color(0xFFA94800)

@Composable
internal fun BotText(
    value: String,
    modifier: Modifier = Modifier,
    size: Int = 16,
    color: Color = TownTheme.colors.ink,
    weight: FontWeight = FontWeight.Normal,
    lines: Int = 1,
) = Text(value, modifier, color, fontSize = size.sp, fontWeight = weight,
    lineHeight = (size + 5).sp, maxLines = lines, overflow = TextOverflow.Ellipsis)

@Composable
internal fun BotButton(
    icon: Int,
    label: Int,
    primary: Boolean = false,
    modifier: Modifier = Modifier,
    action: () -> Unit,
) {
    Box(modifier.size(48.dp).clip(CircleShape).clickable(role = Role.Button, onClick = action),
        contentAlignment = Alignment.Center) {
        Box(Modifier.size(if (primary) 46.dp else 40.dp)
            .background(if (primary) actionBlue else Color.Transparent, CircleShape), contentAlignment = Alignment.Center) {
            TownIcon(icon, stringResource(label), if (primary) 24.dp else 21.dp, if (primary) Color.White else TownTheme.colors.ink)
        }
    }
}

@Composable
internal fun BotFace(id: String, size: Dp = 42.dp, ring: Boolean = true, modifier: Modifier = Modifier, progress: Boolean = false) {
    val index = LocalBotWorkspace.current
    val bot = index.byId[id]
    val waiting = !progress && ring && bot?.requests?.isNotEmpty() == true
    val working = progress || ring && bot?.working == true
    val online = ring && bot?.online == true
    val colors = TownTheme.colors
    val tint = if (waiting) requestOrange else colors.warnText
    val status = when {
        waiting -> stringResource(R.string.bot_waiting_count, bot.requests.size)
        working -> stringResource(R.string.bot_working)
        online -> stringResource(R.string.bot_online)
        else -> ""
    }
    Box(modifier.size(size).semantics { if (status.isNotEmpty()) stateDescription = status },
        contentAlignment = Alignment.Center) {
        TownAgentAvatar(index.avatars[id], id, null, size - if (ring) 7.dp else 0.dp, size / 2)
        if (waiting || working) {
            Canvas(Modifier.fillMaxSize()) {
                drawArc(tint, -82f, if (waiting) 360f else 320f, false, style = Stroke(width = 1.8.dp.toPx()))
            }
        }
        if (waiting) {
            Box(Modifier.align(Alignment.BottomEnd).size(18.dp).background(tint, CircleShape)
                .clearAndSetSemantics { }, contentAlignment = Alignment.Center) {
                Text("?", color = if (colors.isDark) Color.Black else Color.White, fontSize = 12.sp,
                    lineHeight = 14.sp, fontWeight = FontWeight.Bold)
            }
        } else if (online) {
            Box(Modifier.align(Alignment.BottomEnd).size(13.dp).background(colors.canvasFlush, CircleShape)
                .padding(2.dp).background(colors.successDot, CircleShape))
        }
    }
}

@Composable
internal fun BotSection(title: String, count: Int, open: Boolean = true, total: Boolean = false, toggle: (() -> Unit)? = null) {
    val colors = TownTheme.colors
    val state = stringResource(if (open) R.string.bot_expanded else R.string.bot_collapsed)
    Row(Modifier.fillMaxWidth().then(if (toggle != null) Modifier.semantics { stateDescription = state }
        .clickable(role = Role.Button, onClick = toggle) else Modifier)
        .heightIn(min = 48.dp).padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
        BotText(title, Modifier.weight(1f, fill = total).semantics { heading() }, 16, colors.ink, FontWeight.SemiBold)
        if (total && count > 0) {
            Box(Modifier.defaultMinSize(22.dp, 22.dp).background(Color(0xFFCF2934), CircleShape)
                .padding(horizontal = 6.dp, vertical = 1.dp), contentAlignment = Alignment.Center) {
                BotText(count.toString(), size = 13, color = Color.White, weight = FontWeight.Bold)
            }
        } else BotText(count.toString(), size = 14, color = colors.inkMuted)
        if (toggle != null) TownIcon(if (open) R.drawable.ic_town_chevron_down else R.drawable.ic_town_chevron_right,
            null, 15.dp, colors.inkMuted)
    }
}

@Composable
internal fun BotEmpty(text: Int) {
    BotText(stringResource(text), Modifier.padding(horizontal = 16.dp, vertical = 12.dp), 14,
        TownTheme.colors.inkMuted, lines = 4)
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
    click: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    Row(modifier.fillMaxWidth().then(if (click == null) Modifier else Modifier.clickable(onClick = click))
        .heightIn(min = 52.dp).padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(11.dp)) {
        leading?.invoke()
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            BotText(title, weight = FontWeight.Medium)
            if (subtitle.isNotBlank()) BotText(subtitle, size = 14, color = colors.inkMuted)
            if (contextLine.isNotBlank()) BotText(contextLine, size = 12, color = colors.inkMuted)
        }
        trailing?.invoke()
        if (time.isNotBlank()) BotText(formatCompactTimestamp(time), Modifier.widthIn(max = 78.dp), 12, colors.inkMuted)
    }
}

@Composable
internal fun RequestRow(
    request: PendingDecisionDto, state: LingerUiState, vm: LingerAppViewModel,
    onOpened: () -> Unit = {}, showBot: ((BotProfile) -> Unit)? = null, preferBot: Boolean = true,
) {
    val who = request.card.requester
    val index = LocalBotWorkspace.current
    val bot = index.byId[who.id]?.takeIf { who.kind == "agent" }
    val headline = request.card.headlineBot(bot).takeIf { preferBot }
    val author = who.displayName.ifBlank { bot?.name.orEmpty().ifBlank { who.id } }
    val summary = request.card.title.ifBlank { stringResource(R.string.bot_pending) }
    val room = request.roomName.ifBlank { index.rooms.firstOrNull { it.id == request.roomId }?.title().orEmpty() }
    BotRow(headline ?: summary, if (headline != null) summary else author, request.createdAt,
        leading = {
            if (showBot != null && bot != null) BotFace(bot.id, 48.dp, modifier = Modifier
                .semantics { contentDescription = bot.name }.clickable(role = Role.Button) { showBot(bot) })
            else BotFace(who.id)
        }, trailing = if (showBot == null || bot == null) null else {
            { BotText(bot.requests.size.toString(), size = 14, color = requestOrange) }
        }, contextLine = room.takeUnless { it == (headline ?: author) }.orEmpty()) {
        vm.openSource(request.source(), state, onOpened)
    }
}

@Composable
internal fun BotSegments(labels: List<Int>, active: Int, onSelect: (Int) -> Unit) {
    val colors = TownTheme.colors
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 5.dp)
        .background(colors.muted, RoundedCornerShape(13.dp)).padding(3.dp)) {
        labels.forEachIndexed { index, label ->
            Box(Modifier.weight(1f).heightIn(min = 48.dp).clip(RoundedCornerShape(10.dp))
                .background(if (active == index) colors.borderStrong else Color.Transparent)
                .semantics { selected = active == index }.clickable(role = Role.Tab) { onSelect(index) },
                contentAlignment = Alignment.Center) {
                BotText(stringResource(label), size = 14,
                    color = if (index == active) colors.ink else colors.inkMuted, weight = FontWeight.Medium)
            }
        }
    }
}

@Composable
internal fun RowScope.BotSearch(value: String, label: Int, onValue: (String) -> Unit) {
    val colors = TownTheme.colors
    val hint = stringResource(label)
    val focus = LocalFocusManager.current
    BasicTextField(value, onValue, modifier = Modifier.weight(1f).heightIn(min = 48.dp)
        .background(colors.muted, CircleShape).semantics { contentDescription = hint },
        textStyle = TextStyle(fontSize = 16.sp, color = colors.ink), singleLine = true,
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { focus.clearFocus() }),
        cursorBrush = SolidColor(colors.info), decorationBox = { inner ->
            Row(Modifier.padding(start = 15.dp), verticalAlignment = Alignment.CenterVertically) {
                TownIcon(R.drawable.ic_town_search, null, 19.dp, colors.inkMuted)
                Box(Modifier.weight(1f).padding(horizontal = 9.dp)) {
                    if (value.isEmpty()) BotText(hint, size = 15, color = colors.inkMuted)
                    inner()
                }
                if (value.isNotEmpty()) BotButton(R.drawable.ic_town_close, R.string.bot_clear) { onValue("") }
            }
        })
}

@Composable
internal fun BotExpand(count: Int, expanded: Boolean, flip: () -> Unit) {
    if (count <= 3) return
    Box(Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(onClick = flip).padding(horizontal = 16.dp),
        contentAlignment = Alignment.CenterStart) {
        BotText(if (expanded) stringResource(R.string.bot_less) else stringResource(R.string.bot_more, count),
            size = 14, color = TownTheme.colors.info)
    }
}
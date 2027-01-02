package dev.oldwinter.lingerx.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.theme.TownTheme
import kotlinx.coroutines.delay

/** Colors and type for one Markdown surface (own bubble, peer bubble, ...). */
data class TownMarkdownStyle(
    val body: TextStyle,
    val ink: Color,
    val muted: Color,
    val link: Color,
    val inlineCodeBg: Color,
    val inlineCodeInk: Color,
    val quoteBar: Color,
    val surface: Color,
    val mention: SpanStyle?,
)

object TownMarkdownDefaults {
    /** Peer / agent bubble on the warm stone surface. */
    @Composable
    fun peer(): TownMarkdownStyle {
        val colors = TownTheme.colors
        return TownMarkdownStyle(
            body = TownTheme.typography.body,
            ink = colors.ink,
            muted = colors.inkSecondary,
            link = colors.info,
            inlineCodeBg = colors.muted,
            inlineCodeInk = colors.ink,
            quoteBar = colors.borderHairline,
            surface = colors.bubblePeer,
            mention = SpanStyle(color = colors.info, fontWeight = FontWeight.Medium),
        )
    }

    /** Own bubble on warm stone (Light), matte graphite (Dark), or calibrated bot surface. */
    @Composable
    fun own(
        bubbleBg: Color? = null,
        bubbleInk: Color? = null,
        isLightSurface: Boolean? = null,
    ): TownMarkdownStyle {
        val colors = TownTheme.colors
        val surface = bubbleBg ?: colors.bubbleOwn
        val ink = bubbleInk ?: colors.bubbleOwnInk
        val useCustom = bubbleBg != null && bubbleInk != null
        val lightSurface = isLightSurface ?: !colors.isDark
        return TownMarkdownStyle(
            body = TownTheme.typography.body,
            ink = ink,
            muted = ink.copy(alpha = 0.78f),
            link = ink,
            inlineCodeBg = ink.copy(alpha = if (lightSurface) 0.08f else 0.14f),
            inlineCodeInk = ink,
            quoteBar = ink.copy(alpha = 0.35f),
            surface = surface,
            mention = SpanStyle(
                background = if (useCustom) {
                    ink.copy(alpha = if (lightSurface) 0.12f else 0.18f)
                } else {
                    colors.mentionOwnBg
                },
                color = if (useCustom) ink else colors.mentionOwnInk,
                fontWeight = FontWeight.Medium,
            ),
        )
    }
}

/**
 * Renders a chat message body as Markdown with Town styling. [mentions] are literal
 * tokens (for example "@Scout") highlighted with [TownMarkdownStyle.mention].
 * Links open only when [MarkdownParser.isOpenableLink] allows them.
 */
@Composable
fun TownMarkdown(
    markdown: String,
    style: TownMarkdownStyle,
    modifier: Modifier = Modifier,
    mentions: List<String> = emptyList(),
) {
    val blocks = remember(markdown) { MarkdownParser.parse(markdown) }
    MarkdownBlocks(blocks = blocks, style = style, mentions = mentions, modifier = modifier)
}

@Composable
private fun MarkdownBlocks(
    blocks: List<MdBlock>,
    style: TownMarkdownStyle,
    mentions: List<String>,
    modifier: Modifier = Modifier,
) {
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        blocks.forEach { block -> MarkdownBlock(block, style, mentions) }
    }
}

@Composable
private fun MarkdownBlock(block: MdBlock, style: TownMarkdownStyle, mentions: List<String>) {
    when (block) {
        is MdBlock.Paragraph -> MarkdownText(block.runs, style, mentions, style.body)
        is MdBlock.Heading -> MarkdownText(
            runs = block.runs,
            style = style,
            mentions = mentions,
            textStyle = style.body.copy(
                fontSize = when (block.level) {
                    1 -> 18.sp
                    2 -> 16.5.sp
                    else -> 15.sp
                },
                lineHeight = when (block.level) {
                    1 -> 24.sp
                    2 -> 22.sp
                    else -> 20.5.sp
                },
                fontWeight = FontWeight.SemiBold,
            ),
        )
        is MdBlock.ListBlock -> MarkdownList(block, style, mentions)
        is MdBlock.Quote -> Row(modifier = Modifier.height(IntrinsicSize.Min)) {
            Box(
                modifier = Modifier
                    .width(2.5.dp)
                    .fillMaxHeight()
                    .clip(RoundedCornerShape(2.dp))
                    .background(style.quoteBar),
            )
            MarkdownBlocks(
                blocks = block.blocks,
                style = style.copy(ink = style.muted),
                mentions = mentions,
                modifier = Modifier.padding(start = 10.dp),
            )
        }
        is MdBlock.Table -> Column(Modifier.horizontalScroll(rememberScrollState())) {
            block.rows.forEachIndexed { row, cells ->
                Row(Modifier.width(IntrinsicSize.Max)) {
                    cells.forEach { runs ->
                        Box(Modifier.width(145.dp).padding(horizontal = 8.dp, vertical = 7.dp)) {
                            MarkdownText(runs, style, mentions,
                                if (row == 0) style.body.copy(fontWeight = FontWeight.SemiBold) else style.body)
                        }
                    }
                }
                TownHairline(color = style.quoteBar, modifier = Modifier.width((145 * cells.size).dp))
            }
        }
        is MdBlock.Code -> MarkdownCodeBlock(block)
        MdBlock.Rule -> TownHairline(color = style.quoteBar, modifier = Modifier.padding(vertical = 4.dp))
    }
}

@Composable
private fun MarkdownText(
    runs: List<MdRun>,
    style: TownMarkdownStyle,
    mentions: List<String>,
    textStyle: TextStyle,
) {
    val uriHandler = LocalUriHandler.current
    val annotated = remember(runs, style, mentions) {
        buildMarkdownAnnotatedString(runs, style, mentions) { url ->
            runCatching { uriHandler.openUri(url) }
        }
    }
    Text(text = annotated, style = textStyle, color = style.ink)
}

/** Builds the AnnotatedString for a list of inline runs. */
internal fun buildMarkdownAnnotatedString(
    runs: List<MdRun>,
    style: TownMarkdownStyle,
    mentions: List<String>,
    onOpenLink: (String) -> Unit,
): AnnotatedString = buildAnnotatedString {
    runs.forEach { run ->
        val span = SpanStyle(
            fontWeight = if (run.bold) FontWeight.SemiBold else null,
            fontStyle = if (run.italic) FontStyle.Italic else null,
            textDecoration = if (run.strike) TextDecoration.LineThrough else null,
            fontFamily = if (run.code) FontFamily.Monospace else null,
            background = if (run.code) style.inlineCodeBg else Color.Unspecified,
            color = if (run.code) style.inlineCodeInk else Color.Unspecified,
        )
        val url = run.url?.takeIf { MarkdownParser.isOpenableLink(it) }
        if (url != null) {
            val link = LinkAnnotation.Url(
                url = url,
                styles = TextLinkStyles(SpanStyle(color = style.link, textDecoration = TextDecoration.Underline)),
                linkInteractionListener = { onOpenLink(url) },
            )
            withLink(link) { withStyle(span) { append(run.text) } }
        } else {
            withStyle(span) { appendWithMentions(run.text, if (run.code) null else style.mention, mentions) }
        }
    }
}

private fun AnnotatedString.Builder.appendWithMentions(text: String, mentionStyle: SpanStyle?, mentions: List<String>) {
    if (mentionStyle == null || mentions.isEmpty()) {
        append(text)
        return
    }
    mentionRanges(text, mentions).let { ranges ->
        var cursor = 0
        ranges.forEach { range ->
            if (range.first > cursor) append(text.substring(cursor, range.first))
            withStyle(mentionStyle) { append(text.substring(range.first, range.last + 1)) }
            cursor = range.last + 1
        }
        if (cursor < text.length) append(text.substring(cursor))
    }
}

/** Non-overlapping ranges of [mentions] tokens in [text], longest token first at each position. */
internal fun mentionRanges(text: String, mentions: List<String>): List<IntRange> {
    val tokens = mentions.filter { it.isNotBlank() }.distinct().sortedByDescending { it.length }
    if (tokens.isEmpty()) return emptyList()
    val ranges = mutableListOf<IntRange>()
    var i = 0
    while (i < text.length) {
        val token = tokens.firstOrNull { text.startsWith(it, i) }
        if (token != null) {
            ranges += i until i + token.length
            i += token.length
        } else {
            i++
        }
    }
    return ranges
}

@Composable
private fun MarkdownList(block: MdBlock.ListBlock, style: TownMarkdownStyle, mentions: List<String>) {
    val doneLabel = stringResource(R.string.markdown_task_done)
    val openLabel = stringResource(R.string.markdown_task_open)
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        block.items.forEachIndexed { index, item ->
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(
                    modifier = Modifier.widthIn(min = 14.dp),
                    contentAlignment = Alignment.TopEnd,
                ) {
                    when {
                        item.checked != null -> TaskBox(
                            checked = item.checked,
                            style = style,
                            modifier = Modifier
                                .padding(top = 3.dp)
                                .semantics { stateDescription = if (item.checked) doneLabel else openLabel },
                        )
                        block.ordered -> Text(
                            text = "${block.start + index}.",
                            style = style.body,
                            color = style.muted,
                        )
                        else -> Box(
                            modifier = Modifier
                                .padding(top = 8.dp, end = 3.dp)
                                .size(4.5.dp)
                                .clip(CircleShape)
                                .background(style.muted),
                        )
                    }
                }
                MarkdownBlocks(
                    blocks = item.blocks,
                    style = if (item.checked == true) style.copy(ink = style.muted) else style,
                    mentions = mentions,
                )
            }
        }
    }
}

@Composable
private fun TaskBox(checked: Boolean, style: TownMarkdownStyle, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(3.dp)
    Box(
        modifier = modifier
            .size(14.dp)
            .clip(shape)
            .then(if (checked) Modifier.background(style.muted) else Modifier.border(1.dp, style.muted, shape)),
        contentAlignment = Alignment.Center,
    ) {
        if (checked) {
            TownIcon(resId = R.drawable.ic_town_check, contentDescription = null, size = 10.dp, tint = style.surface)
        }
    }
}

@Composable
private fun MarkdownCodeBlock(block: MdBlock.Code) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    var copied by remember(block) { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1_500)
            copied = false
        }
    }
    val codeShape = RoundedCornerShape(8.dp)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(codeShape)
            .background(colors.codePlateBg)
            .border(0.75.dp, colors.codePlateBorder, codeShape),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.codePlateHeader)
                .padding(start = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = block.language.ifBlank { stringResource(R.string.markdown_code_label) },
                style = TownTheme.typography.badge,
                color = colors.codePlateMuted,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            Box(
                modifier = Modifier
                    .size(TownTheme.spacing.touchTarget)
                    .clickable(role = Role.Button) {
                        clipboard.setText(AnnotatedString(block.code))
                        haptics?.confirm()
                        copied = true
                    },
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(
                    resId = if (copied) R.drawable.ic_town_check else R.drawable.ic_town_copy,
                    contentDescription = stringResource(if (copied) R.string.common_copied else R.string.markdown_code_copy_a11y),
                    size = 14.dp,
                    tint = colors.codePlateMuted,
                )
            }
        }
        Text(
            text = block.code,
            style = TownTheme.typography.code.copy(fontSize = 12.sp, lineHeight = 17.sp),
            color = colors.codePlateInk,
            softWrap = false,
            modifier = Modifier
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 10.dp, vertical = 8.dp),
        )
    }
}

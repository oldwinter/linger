package dev.oldwinter.lingerx.ui.components

/**
 * Small dependency-free Markdown parser for chat message bodies. It covers the
 * subset agents and people actually send: paragraphs, ATX headings, bullet /
 * numbered / task lists (nested by indentation), block quotes, fenced code,
 * thematic breaks, and inline bold / italic / strikethrough / code / links.
 * Anything it does not recognize stays literal text, so parsing never fails.
 */
sealed interface MdBlock {
    data class Paragraph(val runs: List<MdRun>) : MdBlock
    data class Heading(val level: Int, val runs: List<MdRun>) : MdBlock
    data class ListBlock(val ordered: Boolean, val start: Int, val items: List<MdListItem>) : MdBlock
    data class Quote(val blocks: List<MdBlock>) : MdBlock
    data class Code(val language: String, val code: String) : MdBlock
    data class Table(val rows: List<List<List<MdRun>>>) : MdBlock
    data object Rule : MdBlock
}

/** One list item. [checked] is null for plain items and true/false for task items. */
data class MdListItem(val checked: Boolean?, val blocks: List<MdBlock>)

/** A styled run of inline text. [url] is set for link text. */
data class MdRun(
    val text: String,
    val bold: Boolean = false,
    val italic: Boolean = false,
    val strike: Boolean = false,
    val code: Boolean = false,
    val url: String? = null,
)

object MarkdownParser {
    private val headingRegex = Regex("^ {0,3}(#{1,6})(?:[ \\t]+(.*?))?[ \\t]*#*[ \\t]*$")
    private val ruleRegex = Regex("^ {0,3}([-*_])(?:[ \\t]*\\1){2,}[ \\t]*$")
    private val fenceRegex = Regex("^( {0,3})(`{3,}|~{3,})[ \\t]*([^`]*)$")
    private val bulletRegex = Regex("^( *)([-*+])([ \\t]+(.*))?$")
    private val orderedRegex = Regex("^( *)(\\d{1,9})([.)])([ \\t]+(.*))?$")
    private val quoteRegex = Regex("^ {0,3}> ?(.*)$")
    private val taskRegex = Regex("^\\[([ xX])][ \\t]+(.*)$", RegexOption.DOT_MATCHES_ALL)

    fun parse(markdown: String): List<MdBlock> {
        val lines = markdown.replace("\r\n", "\n").replace('\r', '\n').split('\n')
        return parseBlocks(lines)
    }

    private fun parseBlocks(lines: List<String>): List<MdBlock> {
        val blocks = mutableListOf<MdBlock>()
        var i = 0
        while (i < lines.size) {
            val line = lines[i]
            if (line.isBlank()) {
                i++
                continue
            }
            val fence = fenceRegex.matchEntire(line)
            if (fence != null) {
                val indent = fence.groupValues[1].length
                val fenceToken = fence.groupValues[2]
                val language = fence.groupValues[3].trim()
                val body = mutableListOf<String>()
                i++
                while (i < lines.size && !isClosingFence(lines[i], fenceToken)) {
                    body += lines[i].removeIndent(indent)
                    i++
                }
                i++ // skip the closing fence (or run past the end when unclosed)
                blocks += MdBlock.Code(language, body.joinToString("\n"))
                continue
            }

            val heading = headingRegex.matchEntire(line)
            if (heading != null) {
                blocks += MdBlock.Heading(heading.groupValues[1].length, parseInline(heading.groupValues[2].trim()))
                i++
                continue
            }

            if (ruleRegex.matches(line)) {
                blocks += MdBlock.Rule
                i++
                continue
            }

            if (quoteRegex.matches(line)) {
                val inner = mutableListOf<String>()
                while (i < lines.size) {
                    val m = quoteRegex.matchEntire(lines[i]) ?: break
                    inner += m.groupValues[1]
                    i++
                }
                blocks += MdBlock.Quote(parseBlocks(inner))
                continue
            }

            val marker = listMarker(line)
            if (marker != null) {
                val (block, next) = parseList(lines, i, marker)
                blocks += block
                i = next
                continue
            }

            val columns = tableWidth(lines, i)
            if (columns > 0) {
                val rows = mutableListOf(tableCells(line).map(::parseInline))
                i += 2
                while (i < lines.size && '|' in lines[i]) {
                    val cells = tableCells(lines[i], columns)
                    if (cells.size != columns) break
                    rows += cells.map(::parseInline)
                    i++
                }
                blocks += MdBlock.Table(rows)
                continue
            }
            val para = mutableListOf<String>()
            while (i < lines.size && lines[i].isNotBlank() && (para.isEmpty() || (!startsBlock(lines[i]) && tableWidth(lines, i) == 0))) {
                para += lines[i].trim()
                i++
            }
            blocks += MdBlock.Paragraph(parseInline(para.joinToString("\n")))
        }
        return blocks
    }

    private val tableDivider = Regex(":?-{3,}:?")
    private fun tableCells(line: String, columns: Int = 0): List<String> {
        val text = line.trim().removePrefix("|")
        val cells = mutableListOf<String>()
        val cell = StringBuilder()
        var ticks = 0
        var i = 0
        while (i < text.length) {
            val c = text[i++]
            when {
                c == '\\' && text.getOrNull(i) == '|' -> cell.append(text[i++])
                c == '\\' && text.getOrNull(i) == '\\' -> cell.append(c).append(text[i++])
                c == '`' -> {
                    val start = i - 1
                    while (text.getOrNull(i) == c) i++
                    if (ticks == 0) ticks = i - start else if (ticks == i - start) ticks = 0
                    cell.append(text, start, i)
                }
                c == '|' && ticks == 0 -> {
                    cells += cell.toString().trim()
                    cell.clear()
                }
                else -> cell.append(c)
            }
        }
        // Without a closing pipe, the last separator can start an empty final cell.
        if (cell.isNotEmpty() || cells.size == columns - 1) cells += cell.toString().trim()
        return cells
    }

    private fun tableWidth(lines: List<String>, start: Int): Int {
        val header = lines[start]
        if ('|' !in header || start + 1 >= lines.size) return 0
        val divider = lines[start + 1]
        if ('|' !in divider || "---" !in divider) return 0
        val widths = tableCells(divider)
        if (widths.size !in 2..32 || widths.any { !tableDivider.matches(it) }) return 0
        return if (tableCells(header).size == widths.size) widths.size else 0
    }

    private data class ListMarker(val indent: Int, val ordered: Boolean, val number: Int, val contentOffset: Int, val content: String)

    private fun listMarker(line: String): ListMarker? {
        bulletRegex.matchEntire(line)?.let { m ->
            if (ruleRegex.matches(line)) return null
            val indent = m.groupValues[1].length
            val content = m.groupValues[4]
            val offset = indent + 1 + (m.groupValues[3].length - content.length)
            return ListMarker(indent, ordered = false, number = 0, contentOffset = offset, content = content)
        }
        orderedRegex.matchEntire(line)?.let { m ->
            val indent = m.groupValues[1].length
            val digits = m.groupValues[2]
            val content = m.groupValues[5]
            val offset = indent + digits.length + 1 + (m.groupValues[4].length - content.length)
            return ListMarker(indent, ordered = true, number = digits.toIntOrNull() ?: 1, contentOffset = offset, content = content)
        }
        return null
    }

    private fun parseList(lines: List<String>, startIndex: Int, first: ListMarker): Pair<MdBlock, Int> {
        val items = mutableListOf<MdListItem>()
        var i = startIndex
        var marker: ListMarker? = first
        while (marker != null && marker.ordered == first.ordered && marker.indent == first.indent) {
            val itemLines = mutableListOf(marker.content)
            i++
            // Continuation: lines indented past the list marker, plus blank lines followed by more of them.
            while (i < lines.size) {
                val line = lines[i]
                if (line.isBlank()) {
                    val nextNonBlank = (i + 1 until lines.size).firstOrNull { lines[it].isNotBlank() }
                    if (nextNonBlank != null && indentOf(lines[nextNonBlank]) > first.indent) {
                        itemLines += ""
                        i++
                        continue
                    }
                    break
                }
                val indent = indentOf(line)
                if (indent > first.indent) {
                    itemLines += line.removeIndent(minOf(indent, marker.contentOffset))
                    i++
                    continue
                }
                // Lazy paragraph continuation for unindented text that does not start a new block.
                if (!startsBlock(line) && itemLines.lastOrNull()?.isNotBlank() == true) {
                    itemLines += line.trim()
                    i++
                    continue
                }
                break
            }
            items += buildItem(itemLines)
            // Blank lines between items of the same list keep it one list ("1.\n\n2.").
            var peek = i
            while (peek < lines.size && lines[peek].isBlank()) peek++
            val nextMarker = if (peek < lines.size) listMarker(lines[peek]) else null
            marker = if (nextMarker != null && nextMarker.ordered == first.ordered && nextMarker.indent == first.indent) {
                i = peek
                nextMarker
            } else {
                null
            }
        }
        return MdBlock.ListBlock(first.ordered, if (first.ordered) first.number else 1, items) to i
    }

    private fun buildItem(itemLines: List<String>): MdListItem {
        val firstLine = itemLines.firstOrNull().orEmpty()
        val task = taskRegex.matchEntire(firstLine)
        val content = if (task != null) listOf(task.groupValues[2]) + itemLines.drop(1) else itemLines
        val checked = task?.groupValues?.get(1)?.let { it != " " }
        return MdListItem(checked, parseBlocks(content))
    }

    private fun startsBlock(line: String): Boolean =
        fenceRegex.matches(line) ||
            headingRegex.matches(line) ||
            ruleRegex.matches(line) ||
            quoteRegex.matches(line) ||
            listMarker(line) != null

    private fun isClosingFence(line: String, fence: String): Boolean {
        val trimmed = line.trim()
        return trimmed.length >= fence.length && trimmed.all { it == fence[0] } && indentOf(line) <= 3
    }

    private fun indentOf(line: String): Int {
        var n = 0
        for (c in line) {
            when (c) {
                ' ' -> n++
                '\t' -> n += 4
                else -> return n
            }
        }
        return n
    }

    private fun String.removeIndent(count: Int): String {
        var removed = 0
        var idx = 0
        while (idx < length && removed < count && this[idx] == ' ') {
            removed++
            idx++
        }
        return substring(idx)
    }

    // --- Inline parsing ---

    private const val ESCAPABLE = "\\`*_{}[]()#+-.!~|>"

    fun parseInline(text: String): List<MdRun> {
        val out = mutableListOf<MdRun>()
        parseInlineInto(text, MdRun(""), out)
        return mergeRuns(out)
    }

    private fun parseInlineInto(text: String, style: MdRun, out: MutableList<MdRun>) {
        val buf = StringBuilder()
        fun flush() {
            if (buf.isNotEmpty()) {
                out += style.copy(text = buf.toString())
                buf.clear()
            }
        }
        var i = 0
        while (i < text.length) {
            val c = text[i]
            when {
                c == '\\' && i + 1 < text.length && text[i + 1] in ESCAPABLE -> {
                    buf.append(text[i + 1])
                    i += 2
                }

                c == '`' -> {
                    val ticks = countRun(text, i, '`')
                    val close = findBacktickClose(text, i + ticks, ticks)
                    if (close < 0) {
                        buf.append(text, i, i + ticks)
                        i += ticks
                    } else {
                        flush()
                        val raw = text.substring(i + ticks, close)
                        val code = if (raw.length >= 2 && raw.startsWith(' ') && raw.endsWith(' ') && raw.isNotBlank()) {
                            raw.substring(1, raw.length - 1)
                        } else {
                            raw
                        }
                        out += style.copy(text = code, code = true)
                        i = close + ticks
                    }
                }

                c == '[' -> {
                    val link = matchLink(text, i)
                    if (link == null || style.url != null) {
                        buf.append(c)
                        i++
                    } else {
                        flush()
                        parseInlineInto(link.label, style.copy(url = link.url), out)
                        i = link.end
                    }
                }

                c == '<' && style.url == null -> {
                    val close = text.indexOf('>', i + 1)
                    val candidate = if (close > i) text.substring(i + 1, close) else ""
                    if (close > i && isAutolink(candidate)) {
                        flush()
                        out += style.copy(text = candidate, url = candidate)
                        i = close + 1
                    } else {
                        buf.append(c)
                        i++
                    }
                }

                (c == 'h' || c == 'H') && style.url == null && startsBareUrl(text, i) -> {
                    val end = bareUrlEnd(text, i)
                    flush()
                    val url = text.substring(i, end)
                    out += style.copy(text = url, url = url)
                    i = end
                }

                c == '~' && text.startsWith("~~", i) -> {
                    val close = findDelimiterClose(text, i + 2, "~~")
                    if (close < 0) {
                        buf.append("~~")
                        i += 2
                    } else {
                        flush()
                        parseInlineInto(text.substring(i + 2, close), style.copy(strike = true), out)
                        i = close + 2
                    }
                }

                c == '*' || c == '_' -> {
                    val run = countRun(text, i, c)
                    val consumed = tryEmphasis(text, i, c, run, style, out, ::flush)
                    if (consumed > 0) {
                        i += consumed
                    } else {
                        buf.append(text, i, i + run)
                        i += run
                    }
                }

                else -> {
                    buf.append(c)
                    i++
                }
            }
        }
        flush()
    }

    /** Returns the number of characters consumed, or 0 when the delimiter run stays literal. */
    private fun tryEmphasis(
        text: String,
        start: Int,
        delim: Char,
        run: Int,
        style: MdRun,
        out: MutableList<MdRun>,
        flush: () -> Unit,
    ): Int {
        val after = text.getOrNull(start + run)
        if (after == null || after.isWhitespace()) return 0
        // Underscores only open at word boundaries so snake_case stays literal.
        if (delim == '_' && text.getOrNull(start - 1)?.isLetterOrDigit() == true) return 0
        val width = if (run >= 2) 2 else 1
        val token = delim.toString().repeat(width)
        val close = findEmphasisClose(text, start + width, token, delim)
        if (close < 0) return 0
        flush()
        val inner = text.substring(start + width, close)
        val next = if (width == 2) style.copy(bold = true) else style.copy(italic = true)
        parseInlineInto(inner, next, out)
        return close + width - start
    }

    private fun findEmphasisClose(text: String, from: Int, token: String, delim: Char): Int {
        var i = from
        while (i < text.length) {
            val c = text[i]
            if (c == '\\') {
                i += 2
                continue
            }
            if (c == '`') {
                val ticks = countRun(text, i, '`')
                val close = findBacktickClose(text, i + ticks, ticks)
                i = if (close < 0) i + ticks else close + ticks
                continue
            }
            if (c == delim) {
                val run = countRun(text, i, delim)
                val before = text.getOrNull(i - 1)
                val afterClose = text.getOrNull(i + token.length)
                val closes = (run == token.length || run >= 3) &&
                    i > from &&
                    before != null && !before.isWhitespace() &&
                    (delim != '_' || afterClose == null || !afterClose.isLetterOrDigit())
                if (closes) {
                    // Inside a longer run ("***x***"), close on the run's last chars so the rest nests.
                    return i + run - token.length
                }
                i += run
                continue
            }
            i++
        }
        return -1
    }

    private fun findDelimiterClose(text: String, from: Int, token: String): Int {
        val idx = text.indexOf(token, from)
        return if (idx > from) idx else -1
    }

    private fun countRun(text: String, start: Int, c: Char): Int {
        var n = 0
        while (start + n < text.length && text[start + n] == c) n++
        return n
    }

    private fun findBacktickClose(text: String, from: Int, ticks: Int): Int {
        var i = from
        while (i < text.length) {
            if (text[i] == '`') {
                val run = countRun(text, i, '`')
                if (run == ticks) return i
                i += run
            } else {
                i++
            }
        }
        return -1
    }

    private data class LinkMatch(val label: String, val url: String, val end: Int)

    private fun matchLink(text: String, start: Int): LinkMatch? {
        var depth = 0
        var i = start
        var labelEnd = -1
        while (i < text.length) {
            when (text[i]) {
                '\\' -> i++
                '[' -> depth++
                ']' -> {
                    depth--
                    if (depth == 0) {
                        labelEnd = i
                        break
                    }
                }
            }
            i++
        }
        if (labelEnd < 0 || text.getOrNull(labelEnd + 1) != '(') return null
        var parens = 0
        var j = labelEnd + 2
        while (j < text.length) {
            val c = text[j]
            if (c == '(') parens++
            if (c == ')') {
                if (parens == 0) break
                parens--
            }
            if (c == ' ' || c == '\n') return null
            j++
        }
        if (j >= text.length) return null
        val url = text.substring(labelEnd + 2, j).trim()
        if (url.isEmpty()) return null
        return LinkMatch(text.substring(start + 1, labelEnd), url, j + 1)
    }

    private fun isAutolink(candidate: String): Boolean {
        val lower = candidate.lowercase()
        return (lower.startsWith("https://") || lower.startsWith("http://") || lower.startsWith("mailto:")) &&
            candidate.none { it.isWhitespace() || it == '<' }
    }

    private fun startsBareUrl(text: String, i: Int): Boolean {
        val prev = text.getOrNull(i - 1)
        if (prev != null && (prev.isLetterOrDigit() || prev == '/' || prev == '@')) return false
        return text.startsWith("https://", i, ignoreCase = true) || text.startsWith("http://", i, ignoreCase = true)
    }

    private fun bareUrlEnd(text: String, start: Int): Int {
        var end = start
        while (end < text.length && !text[end].isWhitespace() && text[end] != '<') end++
        // Trailing punctuation belongs to the sentence, and an unbalanced ")" to the surrounding text.
        while (end > start) {
            val last = text[end - 1]
            val unbalancedParen = last == ')' &&
                text.substring(start, end).count { it == '(' } < text.substring(start, end).count { it == ')' }
            if (last in ".,;:!?'\"*_~" || unbalancedParen) end-- else break
        }
        return end
    }

    private fun mergeRuns(runs: List<MdRun>): List<MdRun> {
        val merged = mutableListOf<MdRun>()
        for (r in runs) {
            if (r.text.isEmpty()) continue
            val last = merged.lastOrNull()
            if (last != null && last.copy(text = "") == r.copy(text = "")) {
                merged[merged.lastIndex] = last.copy(text = last.text + r.text)
            } else {
                merged += r
            }
        }
        return merged
    }

    /** Link targets the app may open; matches the core's `shell.openUrl` https-only policy plus mailto. */
    fun isOpenableLink(url: String): Boolean {
        val lower = url.trim().lowercase()
        return lower.startsWith("https://") || lower.startsWith("mailto:")
    }
}

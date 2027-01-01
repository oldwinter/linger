package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/**
 * Composer-recorded provenance for an inline quote prefix inserted into a room draft
 * or queued offline message. Only prefixes with provenance (exact, CRLF-normalized, or
 * lightly-edited matching blockquote) are stripped on withdrawal; ordinary user Markdown
 * lines starting with ">" are never modified.
 */
@Serializable
data class InlineQuoteProvenance(
    @SerialName("message_id") val messageId: String = "",
    val text: String = "",
    @SerialName("source_text") val sourceText: String = "",
)

/**
 * Active reply/quote target banner staged above the Room composer.
 */
data class ComposerReplyQuoteTarget(
    val messageId: String,
    val authorName: String,
    val previewText: String,
    val quoteText: String,
)

@Serializable
data class PersistedReplyQuoteTarget(
    @SerialName("message_id") val messageId: String = "",
    @SerialName("author_name") val authorName: String = "",
    @SerialName("preview_text") val previewText: String = "",
    @SerialName("quote_text") val quoteText: String = "",
) {
    fun toComposerTarget(): ComposerReplyQuoteTarget? {
        val cleanId = messageId.trim()
        if (cleanId.isEmpty()) return null
        return ComposerReplyQuoteTarget(
            messageId = cleanId,
            authorName = authorName,
            previewText = previewText,
            quoteText = quoteText,
        )
    }
}

fun ComposerReplyQuoteTarget.toPersisted(): PersistedReplyQuoteTarget = PersistedReplyQuoteTarget(
    messageId = messageId.trim(),
    authorName = authorName,
    previewText = previewText,
    quoteText = quoteText,
)

/**
 * Encrypted-at-rest draft quote provenance persisted alongside room draft text so
 * quote stripping remains accurate after app relaunch even with empty RAM state.
 */
@Serializable
data class PersistedDraftQuoteMeta(
    @SerialName("reply_target") val replyTarget: PersistedReplyQuoteTarget? = null,
    @SerialName("reply_to_id") val replyToId: String = "",
    @SerialName("inline_quotes") val inlineQuotes: List<InlineQuoteProvenance> = emptyList(),
    @SerialName("target_computer_id") val targetComputerId: String = "",
) {
    fun isEmpty(): Boolean =
        replyTarget == null && replyToId.isBlank() && inlineQuotes.isEmpty() && targetComputerId.isBlank()

    fun effectiveReplyToId(): String =
        replyTarget?.messageId?.trim()?.takeIf(String::isNotEmpty) ?: replyToId.trim()
}

enum class RetractedQuoteNoticeKind {
    DRAFT_QUOTE_CLEARED,
    OUTBOX_QUOTE_CLEARED,
    OUTBOX_ITEM_DROPPED,
}

data class RetractedQuoteNoticeState(
    val roomId: String,
    val kind: RetractedQuoteNoticeKind,
    val retractedMessageIds: Set<String> = emptySet(),
    val timestampMs: Long = System.currentTimeMillis(),
)

/**
 * CoreBridge EventEnvelope payload for `message.retracted` emitted synchronously by Go
 * whenever one or more room messages are withdrawn, hidden, or deleted.
 */
@Serializable
data class RetractedMessageEventDto(
    @SerialName("workspace_scope") val workspaceScope: String = "",
    @SerialName("workspace_generation") val workspaceGeneration: ULong = 0uL,
    @SerialName("room_id") val roomId: String = "",
    @SerialName("message_ids") val messageIds: List<String> = emptyList(),
    @SerialName("draft_cleared") val draftCleared: Boolean = false,
    @SerialName("draft_text") val draftText: String = "",
    @SerialName("draft_reply_to_id") val draftReplyToId: String = "",
    @SerialName("draft_reply_cleared") val draftReplyCleared: Boolean = false,
    @SerialName("outbox_updated_count") val outboxUpdatedCount: Int = 0,
    @SerialName("outbox_dropped_count") val outboxDroppedCount: Int = 0,
    @SerialName("pins_removed_count") val pinsRemovedCount: Int = 0,
    @SerialName("timeline_removed_count") val timelineRemovedCount: Int = 0,
    @SerialName("cache_scrub_error") val cacheScrubError: String = "",
)

data class QuotePrefixCleanResult(
    val body: String,
    val keptQuotes: List<InlineQuoteProvenance>,
    val stripped: Boolean,
)

data class ComposerReconcileResult(
    val nextDraft: String,
    val nextReplyTarget: ComposerReplyQuoteTarget?,
    val nextInlineQuotes: List<InlineQuoteProvenance>,
    val draftChanged: Boolean,
    val replyCleared: Boolean,
)

object RetractedQuoteGuard {
    private const val MAX_PREVIEW_CHARS = 180
    private const val MAX_QUOTE_LINES = 4
    private const val MIN_FUZZY_LEVENSHTEIN_RUNES = 4
    private const val MAX_FUZZY_LEVENSHTEIN_RUNES = 512

    private val metaJson = Json {
        ignoreUnknownKeys = true
        encodeDefaults = false
    }

    fun encodeQuoteMeta(meta: PersistedDraftQuoteMeta): String =
        if (meta.isEmpty()) "" else metaJson.encodeToString(meta)

    fun decodeQuoteMeta(raw: String?): PersistedDraftQuoteMeta? {
        if (raw.isNullOrBlank()) return null
        return runCatching { metaJson.decodeFromString<PersistedDraftQuoteMeta>(raw) }
            .getOrNull()
            ?.takeUnless { it.isEmpty() }
    }

    fun normalizeQuoteNewlines(text: String): String =
        if ('\r' !in text) text else text.replace("\r\n", "\n").replace('\r', '\n')

    internal fun extractLeadingBlockquote(text: String): Triple<String, String, Boolean> {
        if (text.isEmpty()) return Triple("", text, false)
        val lines = text.split('\n')
        var count = 0
        while (count < lines.size) {
            val trimmedLeft = lines[count].trimStart(' ', '\t')
            if (!trimmedLeft.startsWith(">")) break
            count++
        }
        if (count == 0) return Triple("", text, false)
        val block = lines.subList(0, count).joinToString("\n")
        val remainingLines = lines.subList(count, lines.size)
        val afterSeparator = if (remainingLines.isNotEmpty() && remainingLines[0].trim().isEmpty()) {
            remainingLines.drop(1)
        } else {
            remainingLines
        }
        return Triple(block, afterSeparator.joinToString("\n"), true)
    }

    private fun quoteBlockSignatureLines(block: String): List<String> {
        val norm = normalizeQuoteNewlines(block)
        val out = mutableListOf<String>()
        for (line in norm.split('\n')) {
            var trimmed = line.trim()
            while (trimmed.startsWith(">")) {
                trimmed = trimmed.removePrefix(">").trim()
            }
            if (trimmed.isEmpty() || trimmed == "...") continue
            out.add(trimmed.lowercase())
        }
        return out
    }

    private fun splitQuoteSignature(block: String): Pair<String, List<String>> {
        val lines = quoteBlockSignatureLines(block)
        if (lines.isEmpty()) return "" to emptyList()
        if (lines.size >= 2 && lines[0].endsWith(":")) {
            return lines[0] to lines.drop(1)
        }
        return "" to lines
    }

    private fun quoteCompact(text: String): String {
        val sb = StringBuilder(text.length)
        val lower = text.lowercase()
        var idx = 0
        while (idx < lower.length) {
            val cp = lower.codePointAt(idx)
            if (Character.isLetterOrDigit(cp)) {
                sb.appendCodePoint(cp)
            }
            idx += Character.charCount(cp)
        }
        return sb.toString()
    }

    private fun quoteWordTokens(text: String): List<String> {
        val tokens = mutableListOf<String>()
        val cur = StringBuilder()
        val lower = text.lowercase()
        var idx = 0
        while (idx < lower.length) {
            val cp = lower.codePointAt(idx)
            if (Character.isLetterOrDigit(cp)) {
                cur.appendCodePoint(cp)
            } else if (cur.isNotEmpty()) {
                tokens.add(cur.toString())
                cur.setLength(0)
            }
            idx += Character.charCount(cp)
        }
        if (cur.isNotEmpty()) {
            tokens.add(cur.toString())
        }
        return tokens
    }

    private fun toCodePoints(text: String): IntArray {
        val count = text.codePointCount(0, text.length)
        val out = IntArray(count)
        var i = 0
        var idx = 0
        while (idx < text.length) {
            val cp = text.codePointAt(idx)
            out[i++] = cp
            idx += Character.charCount(cp)
        }
        return out
    }

    private fun boundedLevenshtein(a: IntArray, b: IntArray, maxDist: Int): Int {
        if (maxDist < 0) return 1
        val n = a.size
        val m = b.size
        if (n > MAX_FUZZY_LEVENSHTEIN_RUNES || m > MAX_FUZZY_LEVENSHTEIN_RUNES) return maxDist + 1
        if (kotlin.math.abs(n - m) > maxDist) return maxDist + 1
        if (n == 0) return m
        if (m == 0) return n
        var prev = IntArray(m + 1) { it }
        var curr = IntArray(m + 1)
        for (i in 1..n) {
            curr[0] = i
            var rowMin = curr[0]
            for (j in 1..m) {
                val cost = if (a[i - 1] == b[j - 1]) 0 else 1
                var v = prev[j] + 1
                val ins = curr[j - 1] + 1
                if (ins < v) v = ins
                val sub = prev[j - 1] + cost
                if (sub < v) v = sub
                curr[j] = v
                if (v < rowMin) rowMin = v
            }
            if (rowMin > maxDist) return maxDist + 1
            val tmp = prev
            prev = curr
            curr = tmp
        }
        return prev[m]
    }

    private fun blockquoteMatchesProvenance(block: String, q: InlineQuoteProvenance): Boolean {
        val anchor = q.sourceText.ifBlank { q.text }
        if (anchor.isBlank()) return false
        val (provAuthor, provContent) = splitQuoteSignature(anchor)
        val (candAuthor, candContent) = splitQuoteSignature(block)
        if (provContent.isEmpty() || candContent.isEmpty()) return false
        if (provAuthor.isNotEmpty() && candAuthor.isNotEmpty() && candAuthor != provAuthor) {
            return false
        }
        val provBody = provContent.joinToString("\n")
        val candBody = candContent.joinToString("\n")

        val provCompact = quoteCompact(provBody)
        val candCompact = quoteCompact(candBody)
        if (provCompact.isNotEmpty() && candCompact == provCompact) {
            return true
        }

        val provTokens = quoteWordTokens(provBody)
        val candTokens = quoteWordTokens(candBody)
        if (provTokens.isNotEmpty() && candTokens.isNotEmpty()) {
            val candSet = candTokens.toHashSet()
            val matched = provTokens.count { it in candSet }
            val needed = (provTokens.size * 3 + 4) / 5
            if (matched >= needed) return true
        }

        if (provCompact.isNotEmpty() && candCompact.isNotEmpty()) {
            val provCps = toCodePoints(provCompact)
            val candCps = toCodePoints(candCompact)
            val pLen = provCps.size
            val cLen = candCps.size
            if (pLen >= MIN_FUZZY_LEVENSHTEIN_RUNES &&
                cLen >= MIN_FUZZY_LEVENSHTEIN_RUNES &&
                pLen <= MAX_FUZZY_LEVENSHTEIN_RUNES &&
                cLen <= MAX_FUZZY_LEVENSHTEIN_RUNES
            ) {
                val maxDist = maxOf(1, pLen / 4)
                val maxExtra = maxOf(2, pLen / 3)
                if (kotlin.math.abs(cLen - pLen) <= maxDist &&
                    cLen <= pLen + maxExtra &&
                    boundedLevenshtein(provCps, candCps, maxDist) <= maxDist
                ) {
                    return true
                }
            }
        }
        return false
    }

    private fun matchQuoteAtPrefix(
        remaining: String,
        q: InlineQuoteProvenance,
    ): Triple<String, String, Boolean> {
        val normQuote = normalizeQuoteNewlines(q.text)
        if (normQuote.isNotEmpty()) {
            val (next, exact) = withoutQuotePrefix(remaining, normQuote)
            if (exact) return Triple(normQuote, next, true)
        }
        val normSource = normalizeQuoteNewlines(q.sourceText)
        if (normSource.isNotEmpty() && normSource != normQuote) {
            val (next, exact) = withoutQuotePrefix(remaining, normSource)
            if (exact) return Triple(normSource, next, true)
        }
        val (block, rest, hasBlock) = extractLeadingBlockquote(remaining)
        if (hasBlock && blockquoteMatchesProvenance(block, q)) {
            return Triple(block, rest, true)
        }
        return Triple("", remaining, false)
    }

    /**
     * Builds a canonical Markdown blockquote prefix matching Web's quote-reply formatting.
     */
    fun formatInlineQuote(authorName: String, rawMessage: String): String {
        val cleanAuthor = authorName.trim()
        val normalizedBody = normalizeQuoteNewlines(rawMessage).trim()
        val bodyLines = normalizedBody
            .lines()
            .map { it.trimEnd() }
            .filter { it.isNotBlank() }
            .take(MAX_QUOTE_LINES)
            .map { line ->
                if (line.length > MAX_PREVIEW_CHARS) {
                    line.take(MAX_PREVIEW_CHARS).trimEnd() + "..."
                } else {
                    line
                }
            }
        val lines = buildList {
            if (cleanAuthor.isNotEmpty()) {
                add("> $cleanAuthor:")
            }
            if (bodyLines.isEmpty()) {
                add("> ...")
            } else {
                bodyLines.forEach { add("> $it") }
            }
        }
        return lines.joinToString("\n")
    }

    fun buildReplyQuoteTarget(message: MessageDto): ComposerReplyQuoteTarget {
        val author = message.author.displayName.trim().ifEmpty { message.author.id }
        val raw = message.rawMessage
            .ifBlank { message.segments.orEmpty().joinToString("") { it.content } }
            .ifBlank { message.card?.title.orEmpty() }
            .ifBlank { message.cardTitle.orEmpty() }
            .ifBlank { message.attachments.firstOrNull()?.filename.orEmpty() }
            .trim()
        val preview = raw.replace('\n', ' ').trim().let { compact ->
            if (compact.length > MAX_PREVIEW_CHARS) {
                compact.take(MAX_PREVIEW_CHARS).trimEnd() + "..."
            } else {
                compact
            }
        }
        val quoteText = formatInlineQuote(author, raw)
        return ComposerReplyQuoteTarget(
            messageId = message.id,
            authorName = author,
            previewText = preview,
            quoteText = quoteText,
        )
    }

    fun prependQuoteToDraft(currentDraft: String, quoteText: String): String {
        if (quoteText.isBlank()) return currentDraft
        if (currentDraft.isBlank()) return "$quoteText\n\n"
        return "$quoteText\n\n$currentDraft"
    }

    /**
     * Strips [quoteText] from the start of [body] when it matches verbatim as a leading block
     * after normalizing CRLF/CR line endings to LF.
     */
    fun withoutQuotePrefix(body: String, quoteText: String): Pair<String, Boolean> {
        if (quoteText.isEmpty()) return body to false
        val normBody = normalizeQuoteNewlines(body)
        val normQuote = normalizeQuoteNewlines(quoteText)
        if (normBody == normQuote) return "" to true
        if (normBody.startsWith("$normQuote\n\n")) return normBody.substring(normQuote.length + 2) to true
        if (normBody.startsWith("$normQuote\n")) return normBody.substring(normQuote.length + 1) to true
        return body to false
    }

    /**
     * Keeps provenance entries whose exact, CRLF-normalized, or lightly-edited blockquote
     * still occupies the leading block of [body]. Drops provenance once deleted by the user.
     */
    fun filterActiveInlineQuotes(
        body: String,
        quotes: List<InlineQuoteProvenance>,
    ): List<InlineQuoteProvenance> {
        if (quotes.isEmpty() || body.isEmpty()) return emptyList()
        var remaining = normalizeQuoteNewlines(body)
        val kept = mutableListOf<InlineQuoteProvenance>()
        for (q in quotes) {
            val id = q.messageId.trim()
            if (id.isEmpty() || (q.text.isEmpty() && q.sourceText.isEmpty())) continue
            val (matched, next, ok) = matchQuoteAtPrefix(remaining, q)
            if (!ok) continue
            val normQuote = normalizeQuoteNewlines(q.text)
            val source = when {
                q.sourceText.isNotEmpty() -> q.sourceText
                matched != normQuote -> normQuote
                else -> ""
            }
            kept.add(InlineQuoteProvenance(messageId = id, text = matched, sourceText = source))
            remaining = next
        }
        return kept
    }

    /**
     * Strips withdrawn inline quote prefixes while preserving surviving quotes and user-typed text.
     */
    fun cleanQuotePrefixes(
        body: String,
        quotes: List<InlineQuoteProvenance>,
        withdrawnIds: Set<String>,
    ): QuotePrefixCleanResult {
        if (quotes.isEmpty() || withdrawnIds.isEmpty() || body.isEmpty()) {
            return QuotePrefixCleanResult(
                body = body,
                keptQuotes = filterActiveInlineQuotes(body, quotes),
                stripped = false,
            )
        }
        var remaining = normalizeQuoteNewlines(body)
        val kept = mutableListOf<InlineQuoteProvenance>()
        var stripped = false
        for (q in quotes) {
            val id = q.messageId.trim()
            if (id.isEmpty() || (q.text.isEmpty() && q.sourceText.isEmpty())) continue
            val (matched, next, ok) = matchQuoteAtPrefix(remaining, q)
            if (!ok) continue
            remaining = next
            if (id in withdrawnIds) {
                stripped = true
            } else {
                val normQuote = normalizeQuoteNewlines(q.text)
                val source = when {
                    q.sourceText.isNotEmpty() -> q.sourceText
                    matched != normQuote -> normQuote
                    else -> ""
                }
                kept.add(InlineQuoteProvenance(messageId = id, text = matched, sourceText = source))
            }
        }
        if (!stripped) {
            return QuotePrefixCleanResult(body = body, keptQuotes = kept, stripped = false)
        }
        val parts = buildList {
            kept.forEach { add(it.text) }
            if (remaining.isNotEmpty()) add(remaining)
        }
        return QuotePrefixCleanResult(
            body = parts.joinToString("\n\n"),
            keptQuotes = kept,
            stripped = true,
        )
    }

    fun reconcileComposerState(
        draft: String,
        replyTarget: ComposerReplyQuoteTarget?,
        inlineQuotes: List<InlineQuoteProvenance>,
        withdrawnIds: Set<String>,
        fallbackReplyToId: String = "",
    ): ComposerReconcileResult {
        if (withdrawnIds.isEmpty()) {
            return ComposerReconcileResult(
                nextDraft = draft,
                nextReplyTarget = replyTarget,
                nextInlineQuotes = filterActiveInlineQuotes(draft, inlineQuotes),
                draftChanged = false,
                replyCleared = false,
            )
        }
        val cleaned = cleanQuotePrefixes(draft, inlineQuotes, withdrawnIds)
        val effectiveReplyId = replyTarget?.messageId?.trim()?.takeIf(String::isNotEmpty)
            ?: fallbackReplyToId.trim()
        val replyCleared = effectiveReplyId.isNotEmpty() && effectiveReplyId in withdrawnIds
        val nextReply = if (replyCleared) null else replyTarget
        var nextDraft = cleaned.body
        var draftChanged = cleaned.stripped
        if (replyCleared && !draftChanged && cleaned.keptQuotes.isEmpty() && nextDraft.isNotEmpty()) {
            val (_, rest, hasBlock) = extractLeadingBlockquote(normalizeQuoteNewlines(nextDraft))
            if (hasBlock) {
                nextDraft = rest
                draftChanged = true
            }
        }
        return ComposerReconcileResult(
            nextDraft = nextDraft,
            nextReplyTarget = nextReply,
            nextInlineQuotes = cleaned.keptQuotes,
            draftChanged = draftChanged,
            replyCleared = replyCleared,
        )
    }

    /**
     * Detects retracted message IDs safely within the authoritative sequence window of [nextMessages]
     * so messages merely paged out of an older window are never falsely marked withdrawn.
     */
    fun detectWithdrawnMessageIds(
        previousMessages: List<MessageDto>,
        nextMessages: List<MessageDto>,
        nextHasMore: Boolean,
        explicitRetractedIds: Set<String>,
    ): Set<String> {
        val out = linkedSetOf<String>()
        explicitRetractedIds.forEach { id ->
            val trimmed = id.trim()
            if (trimmed.isNotEmpty()) out.add(trimmed)
        }
        if (previousMessages.isEmpty()) return out

        val presentIds = nextMessages.mapNotNull { it.id.trim().takeIf(String::isNotEmpty) }.toSet()
        val windowMinSeq: Long? = when {
            !nextHasMore -> 0L
            else -> nextMessages.firstOrNull()?.roomSeq
        }
        val windowMaxSeq: Long? = nextMessages.mapNotNull { it.roomSeq }.maxOrNull()
        if (windowMinSeq == null) return out

        for (old in previousMessages) {
            val id = old.id.trim()
            if (id.isEmpty() || id in presentIds) continue
            val seq = old.roomSeq
            if (seq != null) {
                val withinMax = windowMaxSeq == null || seq <= windowMaxSeq
                if (seq >= windowMinSeq && withinMax) {
                    out.add(id)
                }
            } else if (!nextHasMore && nextMessages.isNotEmpty()) {
                out.add(id)
            }
        }
        return out
    }

    fun scrubRoomMessages(messages: List<MessageDto>, withdrawnIds: Set<String>): List<MessageDto> {
        if (withdrawnIds.isEmpty() || messages.isEmpty()) return messages
        return messages.mapNotNull { msg ->
            if (msg.id in withdrawnIds) return@mapNotNull null
            val replyId = msg.replyToMessageId?.trim()
            if (replyId != null && replyId in withdrawnIds) {
                msg.copy(replyToMessageId = null)
            } else {
                msg
            }
        }
    }

    fun scrubPinnedIds(pinnedIds: Set<String>, withdrawnIds: Set<String>): Set<String> {
        if (pinnedIds.isEmpty() || withdrawnIds.isEmpty()) return pinnedIds
        return pinnedIds.filterNot { it in withdrawnIds }.toSet()
    }

    fun resolveNoticeKind(
        event: RetractedMessageEventDto?,
        localDraftChanged: Boolean,
        localReplyCleared: Boolean,
    ): RetractedQuoteNoticeKind? = when {
        event != null && event.outboxDroppedCount > 0 -> RetractedQuoteNoticeKind.OUTBOX_ITEM_DROPPED
        event != null && event.outboxUpdatedCount > 0 -> RetractedQuoteNoticeKind.OUTBOX_QUOTE_CLEARED
        (event != null && (event.draftCleared || event.draftReplyCleared)) ||
            localDraftChanged || localReplyCleared -> RetractedQuoteNoticeKind.DRAFT_QUOTE_CLEARED
        else -> null
    }

    /**
     * Enforces strict cross-workspace isolation so a withdrawal event from Workspace A
     * can never clear drafts, reply banners, or pins in Workspace B.
     */
    fun matchesWorkspaceEvent(
        event: RetractedMessageEventDto,
        currentScope: String?,
        currentGeneration: ULong?,
        isDemoMode: Boolean,
    ): Boolean {
        if (isDemoMode) return true
        val evScope = event.workspaceScope.trim()
        val curScope = currentScope?.trim().orEmpty()
        if (evScope.isNotEmpty() && curScope.isNotEmpty() && evScope != curScope) {
            return false
        }
        if (event.workspaceGeneration > 0uL && currentGeneration != null && currentGeneration > 0uL &&
            event.workspaceGeneration != currentGeneration
        ) {
            return false
        }
        return true
    }
}

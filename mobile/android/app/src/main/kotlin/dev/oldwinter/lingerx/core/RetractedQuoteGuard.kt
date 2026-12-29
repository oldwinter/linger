package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Composer-recorded provenance for a verbatim inline quote prefix inserted into a room draft
 * or queued offline message. Only prefixes with provenance are stripped on withdrawal; ordinary
 * user Markdown lines starting with ">" are never modified.
 */
@Serializable
data class InlineQuoteProvenance(
    @SerialName("message_id") val messageId: String = "",
    val text: String = "",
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

    /**
     * Builds a canonical Markdown blockquote prefix matching Web's quote-reply formatting.
     */
    fun formatInlineQuote(authorName: String, rawMessage: String): String {
        val cleanAuthor = authorName.trim()
        val normalizedBody = rawMessage
            .replace("\r\n", "\n")
            .replace('\r', '\n')
            .trim()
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
     * Strips [quoteText] from the start of [body] only when it matches verbatim as a leading block.
     */
    fun withoutQuotePrefix(body: String, quoteText: String): Pair<String, Boolean> {
        if (quoteText.isEmpty()) return body to false
        if (body == quoteText) return "" to true
        if (body.startsWith("$quoteText\n\n")) return body.substring(quoteText.length + 2) to true
        if (body.startsWith("$quoteText\n")) return body.substring(quoteText.length + 1) to true
        return body to false
    }

    /**
     * Keeps only provenance entries whose verbatim prefix still occupies the leading block of [body].
     */
    fun filterActiveInlineQuotes(
        body: String,
        quotes: List<InlineQuoteProvenance>,
    ): List<InlineQuoteProvenance> {
        if (quotes.isEmpty() || body.isEmpty()) return emptyList()
        var remaining = body
        val kept = mutableListOf<InlineQuoteProvenance>()
        for (q in quotes) {
            val id = q.messageId.trim()
            if (id.isEmpty() || q.text.isEmpty()) continue
            val (next, ok) = withoutQuotePrefix(remaining, q.text)
            if (!ok) continue
            kept.add(InlineQuoteProvenance(messageId = id, text = q.text))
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
        var remaining = body
        val kept = mutableListOf<InlineQuoteProvenance>()
        var stripped = false
        for (q in quotes) {
            val id = q.messageId.trim()
            if (id.isEmpty() || q.text.isEmpty()) continue
            val (next, ok) = withoutQuotePrefix(remaining, q.text)
            if (!ok) continue
            remaining = next
            if (id in withdrawnIds) {
                stripped = true
            } else {
                kept.add(InlineQuoteProvenance(messageId = id, text = q.text))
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
        val replyCleared = replyTarget != null && replyTarget.messageId.trim() in withdrawnIds
        val nextReply = if (replyCleared) null else replyTarget
        return ComposerReconcileResult(
            nextDraft = cleaned.body,
            nextReplyTarget = nextReply,
            nextInlineQuotes = cleaned.keptQuotes,
            draftChanged = cleaned.stripped,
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

import Foundation
import LingerCoreBridge

/// Composer-recorded provenance for an inline quote prefix inserted into a room draft
/// or queued offline message. Only prefixes with recorded provenance (exact, CRLF-normalized,
/// or lightly-edited matching blockquote) are stripped on withdrawal; ordinary user-written
/// Markdown lines beginning with ">" are never modified.
public struct InlineQuoteProvenance: Codable, Sendable, Equatable, Hashable {
    public let messageId: String
    public let text: String
    public let sourceText: String

    enum CodingKeys: String, CodingKey {
        case messageId = "message_id"
        case text
        case sourceText = "source_text"
    }

    public init(messageId: String, text: String, sourceText: String = "") {
        self.messageId = messageId
        self.text = text
        self.sourceText = sourceText
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.messageId = (try? c.decode(String.self, forKey: .messageId)) ?? ""
        self.text = (try? c.decode(String.self, forKey: .text)) ?? ""
        self.sourceText = (try? c.decode(String.self, forKey: .sourceText)) ?? ""
    }
}

/// Keychain-persisted draft quote provenance stored beside plain draft text so quote
/// stripping stays accurate across app relaunch even when RAM maps are empty.
public struct PersistedDraftQuoteMeta: Codable, Sendable, Equatable {
    public let replyTarget: MessageDTO?
    public let replyToId: String
    public let inlineQuotes: [InlineQuoteProvenance]

    enum CodingKeys: String, CodingKey {
        case replyTarget = "reply_target"
        case replyToId = "reply_to_id"
        case inlineQuotes = "inline_quotes"
    }

    public init(
        replyTarget: MessageDTO? = nil,
        replyToId: String = "",
        inlineQuotes: [InlineQuoteProvenance] = []
    ) {
        self.replyTarget = replyTarget
        self.replyToId = replyToId
        self.inlineQuotes = inlineQuotes
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.replyTarget = try? c.decodeIfPresent(MessageDTO.self, forKey: .replyTarget)
        self.replyToId = (try? c.decode(String.self, forKey: .replyToId)) ?? ""
        self.inlineQuotes = (try? c.decode([InlineQuoteProvenance].self, forKey: .inlineQuotes)) ?? []
    }

    public var isEmpty: Bool {
        replyTarget == nil
            && replyToId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && inlineQuotes.isEmpty
    }

    public var effectiveReplyToId: String {
        let targetId = replyTarget?.id.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !targetId.isEmpty { return targetId }
        return replyToId.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

public enum RetractedQuoteNoticeKind: String, Sendable, Equatable {
    case draftQuoteCleared
    case outboxQuoteCleared
    case outboxItemDropped

    public var localizationKey: String {
        switch self {
        case .draftQuoteCleared:
            return "chat_retracted_quote_cleared_notice"
        case .outboxQuoteCleared:
            return "chat_retracted_outbox_cleared_notice"
        case .outboxItemDropped:
            return "chat_retracted_outbox_dropped_notice"
        }
    }
}

public struct RetractedQuoteNoticeState: Sendable, Equatable {
    public let roomId: String
    public let kind: RetractedQuoteNoticeKind
    public let retractedMessageIds: Set<String>

    public init(roomId: String, kind: RetractedQuoteNoticeKind, retractedMessageIds: Set<String> = []) {
        self.roomId = roomId
        self.kind = kind
        self.retractedMessageIds = retractedMessageIds
    }
}

public struct QuotePrefixCleanResult: Sendable, Equatable {
    public let body: String
    public let keptQuotes: [InlineQuoteProvenance]
    public let stripped: Bool

    public init(body: String, keptQuotes: [InlineQuoteProvenance], stripped: Bool) {
        self.body = body
        self.keptQuotes = keptQuotes
        self.stripped = stripped
    }
}

public struct ComposerReconcileResult: Sendable, Equatable {
    public let nextDraft: String
    public let nextReplyTarget: MessageDTO?
    public let nextInlineQuotes: [InlineQuoteProvenance]
    public let draftChanged: Bool
    public let replyCleared: Bool

    public init(
        nextDraft: String,
        nextReplyTarget: MessageDTO?,
        nextInlineQuotes: [InlineQuoteProvenance],
        draftChanged: Bool,
        replyCleared: Bool
    ) {
        self.nextDraft = nextDraft
        self.nextReplyTarget = nextReplyTarget
        self.nextInlineQuotes = nextInlineQuotes
        self.draftChanged = draftChanged
        self.replyCleared = replyCleared
    }
}

public enum RetractedQuoteGuard {
    private static let maxPreviewChars = 180
    private static let maxQuoteLines = 4

    public static func normalizeQuoteNewlines(_ text: String) -> String {
        guard text.contains("\r") else { return text }
        return text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
    }

    static func extractLeadingBlockquote(_ text: String) -> (block: String, rest: String, ok: Bool) {
        guard !text.isEmpty else { return ("", text, false) }
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var count = 0
        while count < lines.count {
            let trimmedLeft = lines[count].drop(while: { $0 == " " || $0 == "\t" })
            guard trimmedLeft.hasPrefix(">") else { break }
            count += 1
        }
        guard count > 0 else { return ("", text, false) }
        let block = lines[0 ..< count].joined(separator: "\n")
        var remaining = Array(lines[count...])
        if let first = remaining.first, first.trimmingCharacters(in: .whitespaces).isEmpty {
            remaining.removeFirst()
        }
        return (block, remaining.joined(separator: "\n"), true)
    }

    private static func quoteBlockSignatureLines(_ block: String) -> [String] {
        let norm = normalizeQuoteNewlines(block)
        var out: [String] = []
        for rawLine in norm.split(separator: "\n", omittingEmptySubsequences: false) {
            var trimmed = String(rawLine).trimmingCharacters(in: .whitespacesAndNewlines)
            while trimmed.hasPrefix(">") {
                trimmed = String(trimmed.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if trimmed.isEmpty || trimmed == "..." { continue }
            out.append(trimmed.lowercased())
        }
        return out
    }

    private static func splitQuoteSignature(_ block: String) -> (authorLine: String, contentLines: [String]) {
        let lines = quoteBlockSignatureLines(block)
        guard !lines.isEmpty else { return ("", []) }
        if lines.count >= 2 && lines[0].hasSuffix(":") {
            return (lines[0], Array(lines.dropFirst()))
        }
        return ("", lines)
    }

    private static func linesOverlap(_ lhs: [String], _ rhs: [String]) -> Bool {
        for x in lhs {
            for y in rhs {
                if x == y { return true }
                if y.count >= 3 && x.contains(y) { return true }
                if x.count >= 3 && y.contains(x) { return true }
            }
        }
        return false
    }

    private static func blockquoteMatchesProvenance(_ block: String, quote: InlineQuoteProvenance) -> Bool {
        let (blockAuthor, blockContent) = splitQuoteSignature(block)
        guard !blockAuthor.isEmpty || !blockContent.isEmpty else { return false }
        var provAuthors: [String] = []
        var provContent: [String] = []
        func addProv(_ raw: String) {
            guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
            let (author, content) = splitQuoteSignature(raw)
            if !author.isEmpty { provAuthors.append(author) }
            provContent.append(contentsOf: content)
        }
        addProv(quote.sourceText)
        addProv(quote.text)
        guard !provAuthors.isEmpty || !provContent.isEmpty else { return false }
        if !blockContent.isEmpty && !provContent.isEmpty {
            return linesOverlap(blockContent, provContent)
        }
        if !blockAuthor.isEmpty && !provAuthors.isEmpty {
            return linesOverlap([blockAuthor], provAuthors)
        }
        return false
    }

    private static func matchQuoteAtPrefix(
        remaining: String,
        quote: InlineQuoteProvenance
    ) -> (matchedText: String, nextRemaining: String, ok: Bool) {
        let normQuote = normalizeQuoteNewlines(quote.text)
        if !normQuote.isEmpty {
            let (next, exact) = withoutQuotePrefix(body: remaining, quoteText: normQuote)
            if exact { return (normQuote, next, true) }
        }
        let normSource = normalizeQuoteNewlines(quote.sourceText)
        if !normSource.isEmpty && normSource != normQuote {
            let (next, exact) = withoutQuotePrefix(body: remaining, quoteText: normSource)
            if exact { return (normSource, next, true) }
        }
        let extracted = extractLeadingBlockquote(remaining)
        if extracted.ok && blockquoteMatchesProvenance(extracted.block, quote: quote) {
            return (extracted.block, extracted.rest, true)
        }
        return ("", remaining, false)
    }

    public static func formatInlineQuote(authorName: String, rawMessage: String) -> String {
        let cleanAuthor = authorName.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = normalizeQuoteNewlines(rawMessage)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let bodyLines: [String] = normalized
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { String($0).trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
            .prefix(maxQuoteLines)
            .map { line in
                if line.count > maxPreviewChars {
                    let trimmed = String(line.prefix(maxPreviewChars)).trimmingCharacters(in: .whitespaces)
                    return "\(trimmed)..."
                }
                return line
            }

        var lines: [String] = []
        if !cleanAuthor.isEmpty {
            lines.append("> \(cleanAuthor):")
        }
        if bodyLines.isEmpty {
            lines.append("> ...")
        } else {
            lines.append(contentsOf: bodyLines.map { "> \($0)" })
        }
        return lines.joined(separator: "\n")
    }

    public static func prependQuoteToDraft(currentDraft: String, quoteText: String) -> String {
        guard !quoteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return currentDraft
        }
        if currentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "\(quoteText)\n\n"
        }
        return "\(quoteText)\n\n\(currentDraft)"
    }

    public static func withoutQuotePrefix(body: String, quoteText: String) -> (String, Bool) {
        guard !quoteText.isEmpty else { return (body, false) }
        let normBody = normalizeQuoteNewlines(body)
        let normQuote = normalizeQuoteNewlines(quoteText)
        if normBody == normQuote {
            return ("", true)
        }
        let doubleNL = "\(normQuote)\n\n"
        if normBody.hasPrefix(doubleNL) {
            return (String(normBody.dropFirst(doubleNL.count)), true)
        }
        let singleNL = "\(normQuote)\n"
        if normBody.hasPrefix(singleNL) {
            return (String(normBody.dropFirst(singleNL.count)), true)
        }
        return (body, false)
    }

    public static func filterActiveInlineQuotes(
        body: String,
        quotes: [InlineQuoteProvenance]
    ) -> [InlineQuoteProvenance] {
        guard !quotes.isEmpty, !body.isEmpty else { return [] }
        var remaining = normalizeQuoteNewlines(body)
        var kept: [InlineQuoteProvenance] = []
        for quote in quotes {
            let id = quote.messageId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, (!quote.text.isEmpty || !quote.sourceText.isEmpty) else { continue }
            let match = matchQuoteAtPrefix(remaining: remaining, quote: quote)
            guard match.ok else { continue }
            let normQuote = normalizeQuoteNewlines(quote.text)
            let source: String
            if !quote.sourceText.isEmpty {
                source = quote.sourceText
            } else if match.matchedText != normQuote {
                source = normQuote
            } else {
                source = ""
            }
            kept.append(InlineQuoteProvenance(messageId: id, text: match.matchedText, sourceText: source))
            remaining = match.nextRemaining
        }
        return kept
    }

    public static func cleanQuotePrefixes(
        body: String,
        quotes: [InlineQuoteProvenance],
        withdrawnIds: Set<String>
    ) -> QuotePrefixCleanResult {
        guard !quotes.isEmpty, !withdrawnIds.isEmpty, !body.isEmpty else {
            return QuotePrefixCleanResult(
                body: body,
                keptQuotes: filterActiveInlineQuotes(body: body, quotes: quotes),
                stripped: false
            )
        }
        var remaining = normalizeQuoteNewlines(body)
        var kept: [InlineQuoteProvenance] = []
        var stripped = false
        for quote in quotes {
            let id = quote.messageId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, (!quote.text.isEmpty || !quote.sourceText.isEmpty) else { continue }
            let match = matchQuoteAtPrefix(remaining: remaining, quote: quote)
            guard match.ok else { continue }
            remaining = match.nextRemaining
            if withdrawnIds.contains(id) {
                stripped = true
            } else {
                let normQuote = normalizeQuoteNewlines(quote.text)
                let source: String
                if !quote.sourceText.isEmpty {
                    source = quote.sourceText
                } else if match.matchedText != normQuote {
                    source = normQuote
                } else {
                    source = ""
                }
                kept.append(InlineQuoteProvenance(messageId: id, text: match.matchedText, sourceText: source))
            }
        }
        guard stripped else {
            return QuotePrefixCleanResult(body: body, keptQuotes: kept, stripped: false)
        }
        var parts = kept.map(\.text)
        if !remaining.isEmpty {
            parts.append(remaining)
        }
        return QuotePrefixCleanResult(
            body: parts.joined(separator: "\n\n"),
            keptQuotes: kept,
            stripped: true
        )
    }

    public static func reconcileComposerState(
        draft: String,
        replyTarget: MessageDTO?,
        inlineQuotes: [InlineQuoteProvenance],
        withdrawnIds: Set<String>,
        fallbackReplyToId: String = ""
    ) -> ComposerReconcileResult {
        guard !withdrawnIds.isEmpty else {
            return ComposerReconcileResult(
                nextDraft: draft,
                nextReplyTarget: replyTarget,
                nextInlineQuotes: filterActiveInlineQuotes(body: draft, quotes: inlineQuotes),
                draftChanged: false,
                replyCleared: false
            )
        }
        let cleaned = cleanQuotePrefixes(body: draft, quotes: inlineQuotes, withdrawnIds: withdrawnIds)
        let targetId = replyTarget?.id.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let effectiveReplyId = !targetId.isEmpty ? targetId : fallbackReplyToId.trimmingCharacters(in: .whitespacesAndNewlines)
        let replyCleared = !effectiveReplyId.isEmpty && withdrawnIds.contains(effectiveReplyId)
        var nextDraft = cleaned.body
        var draftChanged = cleaned.stripped
        if replyCleared && !draftChanged && cleaned.keptQuotes.isEmpty && !nextDraft.isEmpty {
            let extracted = extractLeadingBlockquote(normalizeQuoteNewlines(nextDraft))
            if extracted.ok {
                nextDraft = extracted.rest
                draftChanged = true
            }
        }
        return ComposerReconcileResult(
            nextDraft: nextDraft,
            nextReplyTarget: replyCleared ? nil : replyTarget,
            nextInlineQuotes: cleaned.keptQuotes,
            draftChanged: draftChanged,
            replyCleared: replyCleared
        )
    }

    public static func detectWithdrawnMessageIds(
        previousMessages: [MessageDTO],
        nextMessages: [MessageDTO],
        nextHasMore: Bool,
        explicitRetractedIds: Set<String>
    ) -> Set<String> {
        var out = Set(explicitRetractedIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
        guard !previousMessages.isEmpty else { return out }

        let presentIds = Set(nextMessages.map { $0.id.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
        let windowMinSeq: Int64? = nextHasMore ? nextMessages.first?.roomSeq : 0
        guard let minSeq = windowMinSeq else { return out }
        let windowMaxSeq = nextMessages.compactMap(\.roomSeq).max()

        for old in previousMessages {
            let id = old.id.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, !presentIds.contains(id) else { continue }
            if let seq = old.roomSeq {
                let withinMax = windowMaxSeq == nil || seq <= (windowMaxSeq ?? seq)
                if seq >= minSeq && withinMax {
                    out.insert(id)
                }
            } else if !nextHasMore && !nextMessages.isEmpty {
                out.insert(id)
            }
        }
        return out
    }

    public static func scrubRoomMessages(_ messages: [MessageDTO], withdrawnIds: Set<String>) -> [MessageDTO] {
        guard !withdrawnIds.isEmpty, !messages.isEmpty else { return messages }
        return messages.compactMap { msg in
            if withdrawnIds.contains(msg.id) {
                return nil
            }
            var copy = msg
            if let replyId = copy.replyToMessageId?.trimmingCharacters(in: .whitespacesAndNewlines),
               withdrawnIds.contains(replyId)
            {
                copy.replyToMessageId = nil
            }
            return copy
        }
    }

    public static func scrubPinnedIds(_ pinnedIds: Set<String>, withdrawnIds: Set<String>) -> Set<String> {
        guard !pinnedIds.isEmpty, !withdrawnIds.isEmpty else { return pinnedIds }
        return pinnedIds.subtracting(withdrawnIds)
    }

    public static func resolveNoticeKind(
        event: RetractedMessageEventDTO?,
        localDraftChanged: Bool,
        localReplyCleared: Bool
    ) -> RetractedQuoteNoticeKind? {
        if let event {
            if event.outboxDroppedCount > 0 { return .outboxItemDropped }
            if event.outboxUpdatedCount > 0 { return .outboxQuoteCleared }
            if event.draftCleared || event.draftReplyCleared { return .draftQuoteCleared }
        }
        if localDraftChanged || localReplyCleared {
            return .draftQuoteCleared
        }
        return nil
    }

    public static func matchesWorkspaceEvent(
        event: RetractedMessageEventDTO,
        currentScope: String?,
        currentGeneration: UInt64?,
        isDemoMode: Bool
    ) -> Bool {
        if isDemoMode { return true }
        let evScope = event.workspaceScope.trimmingCharacters(in: .whitespacesAndNewlines)
        let curScope = (currentScope ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !evScope.isEmpty && !curScope.isEmpty && evScope != curScope {
            return false
        }
        if event.workspaceGeneration > 0, let curGen = currentGeneration, curGen > 0,
           event.workspaceGeneration != curGen
        {
            return false
        }
        return true
    }
}

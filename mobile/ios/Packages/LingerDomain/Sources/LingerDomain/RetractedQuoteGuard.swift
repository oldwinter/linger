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
    public let targetComputerId: String

    enum CodingKeys: String, CodingKey {
        case replyTarget = "reply_target"
        case replyToId = "reply_to_id"
        case inlineQuotes = "inline_quotes"
        case targetComputerId = "target_computer_id"
    }

    public init(
        replyTarget: MessageDTO? = nil,
        replyToId: String = "",
        inlineQuotes: [InlineQuoteProvenance] = [],
        targetComputerId: String = ""
    ) {
        self.replyTarget = replyTarget
        self.replyToId = replyToId
        self.inlineQuotes = inlineQuotes
        self.targetComputerId = targetComputerId
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.replyTarget = try? c.decodeIfPresent(MessageDTO.self, forKey: .replyTarget)
        self.replyToId = (try? c.decode(String.self, forKey: .replyToId)) ?? ""
        self.inlineQuotes = (try? c.decode([InlineQuoteProvenance].self, forKey: .inlineQuotes)) ?? []
        self.targetComputerId = (try? c.decode(String.self, forKey: .targetComputerId)) ?? ""
    }

    public var isEmpty: Bool {
        replyTarget == nil
            && replyToId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && inlineQuotes.isEmpty
            && targetComputerId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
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
    private static let minFuzzyLevenshteinRunes = 4
    private static let maxFuzzyLevenshteinRunes = 512

    public static func normalizeQuoteNewlines(_ text: String) -> String {
        guard text.utf8.contains(0x0D) else { return text }
        let lf: UnicodeScalar = "\n"
        var out = String.UnicodeScalarView()
        out.reserveCapacity(text.unicodeScalars.count)
        let scalars = text.unicodeScalars
        var idx = scalars.startIndex
        while idx < scalars.endIndex {
            let scalar = scalars[idx]
            if scalar.value == 0x0D {
                out.append(lf)
                let next = scalars.index(after: idx)
                if next < scalars.endIndex && scalars[next].value == 0x0A {
                    idx = scalars.index(after: next)
                } else {
                    idx = next
                }
            } else {
                out.append(scalar)
                idx = scalars.index(after: idx)
            }
        }
        return String(out)
    }

    static func extractLeadingBlockquote(_ text: String) -> (block: String, rest: String, ok: Bool) {
        guard !text.isEmpty else { return ("", text, false) }
        let norm = normalizeQuoteNewlines(text)
        let lines = norm.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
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

    private static func quoteCompact(_ text: String) -> String {
        var out = String.UnicodeScalarView()
        for scalar in text.lowercased().unicodeScalars where CharacterSet.alphanumerics.contains(scalar) {
            out.append(scalar)
        }
        return String(out)
    }

    private static func quoteWordTokens(_ text: String) -> [String] {
        var tokens: [String] = []
        var cur = String.UnicodeScalarView()
        for scalar in text.lowercased().unicodeScalars {
            if CharacterSet.alphanumerics.contains(scalar) {
                cur.append(scalar)
            } else if !cur.isEmpty {
                tokens.append(String(cur))
                cur = String.UnicodeScalarView()
            }
        }
        if !cur.isEmpty {
            tokens.append(String(cur))
        }
        return tokens
    }

    private static func boundedLevenshtein(_ a: [UnicodeScalar], _ b: [UnicodeScalar], maxDist: Int) -> Int {
        guard maxDist >= 0 else { return 1 }
        let n = a.count
        let m = b.count
        if n > maxFuzzyLevenshteinRunes || m > maxFuzzyLevenshteinRunes { return maxDist + 1 }
        if abs(n - m) > maxDist { return maxDist + 1 }
        if n == 0 { return m }
        if m == 0 { return n }
        var prev = Array(0 ... m)
        var curr = Array(repeating: 0, count: m + 1)
        for i in 1 ... n {
            curr[0] = i
            var rowMin = curr[0]
            for j in 1 ... m {
                let cost = a[i - 1] == b[j - 1] ? 0 : 1
                var v = prev[j] + 1
                let ins = curr[j - 1] + 1
                if ins < v { v = ins }
                let sub = prev[j - 1] + cost
                if sub < v { v = sub }
                curr[j] = v
                if v < rowMin { rowMin = v }
            }
            if rowMin > maxDist { return maxDist + 1 }
            swap(&prev, &curr)
        }
        return prev[m]
    }

    private static func blockquoteMatchesProvenance(_ block: String, quote: InlineQuoteProvenance) -> Bool {
        let anchor = quote.sourceText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? quote.text
            : quote.sourceText
        guard !anchor.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        let (provAuthor, provContent) = splitQuoteSignature(anchor)
        let (candAuthor, candContent) = splitQuoteSignature(block)
        guard !provContent.isEmpty, !candContent.isEmpty else { return false }
        if !provAuthor.isEmpty && !candAuthor.isEmpty && candAuthor != provAuthor {
            return false
        }
        let provBody = provContent.joined(separator: "\n")
        let candBody = candContent.joined(separator: "\n")

        let provCompact = quoteCompact(provBody)
        let candCompact = quoteCompact(candBody)
        if !provCompact.isEmpty && candCompact == provCompact {
            return true
        }

        let provTokens = quoteWordTokens(provBody)
        let candTokens = quoteWordTokens(candBody)
        if !provTokens.isEmpty && !candTokens.isEmpty {
            let candSet = Set(candTokens)
            let matched = provTokens.filter { candSet.contains($0) }.count
            let needed = (provTokens.count * 3 + 4) / 5
            if matched >= needed { return true }
        }

        if !provCompact.isEmpty && !candCompact.isEmpty {
            let provScalars = Array(provCompact.unicodeScalars)
            let candScalars = Array(candCompact.unicodeScalars)
            let pLen = provScalars.count
            let cLen = candScalars.count
            if pLen >= minFuzzyLevenshteinRunes
                && cLen >= minFuzzyLevenshteinRunes
                && pLen <= maxFuzzyLevenshteinRunes
                && cLen <= maxFuzzyLevenshteinRunes
            {
                let maxDist = max(1, pLen / 4)
                let maxExtra = max(2, pLen / 3)
                if abs(cLen - pLen) <= maxDist
                    && cLen <= pLen + maxExtra
                    && boundedLevenshtein(provScalars, candScalars, maxDist: maxDist) <= maxDist
                {
                    return true
                }
            }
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

import Foundation
import LingerCoreBridge

/// Composer-recorded provenance for a verbatim inline quote prefix inserted into a room draft
/// or queued offline message. Only prefixes with recorded provenance are stripped on withdrawal;
/// ordinary user-written Markdown lines beginning with ">" are never modified.
public struct InlineQuoteProvenance: Codable, Sendable, Equatable, Hashable {
    public let messageId: String
    public let text: String

    enum CodingKeys: String, CodingKey {
        case messageId = "message_id"
        case text
    }

    public init(messageId: String, text: String) {
        self.messageId = messageId
        self.text = text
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

    public static func formatInlineQuote(authorName: String, rawMessage: String) -> String {
        let cleanAuthor = authorName.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = rawMessage
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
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
        if body == quoteText {
            return ("", true)
        }
        let doubleNL = "\(quoteText)\n\n"
        if body.hasPrefix(doubleNL) {
            return (String(body.dropFirst(doubleNL.count)), true)
        }
        let singleNL = "\(quoteText)\n"
        if body.hasPrefix(singleNL) {
            return (String(body.dropFirst(singleNL.count)), true)
        }
        return (body, false)
    }

    public static func filterActiveInlineQuotes(
        body: String,
        quotes: [InlineQuoteProvenance]
    ) -> [InlineQuoteProvenance] {
        guard !quotes.isEmpty, !body.isEmpty else { return [] }
        var remaining = body
        var kept: [InlineQuoteProvenance] = []
        for quote in quotes {
            let id = quote.messageId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, !quote.text.isEmpty else { continue }
            let (next, matched) = withoutQuotePrefix(body: remaining, quoteText: quote.text)
            guard matched else { continue }
            kept.append(InlineQuoteProvenance(messageId: id, text: quote.text))
            remaining = next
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
        var remaining = body
        var kept: [InlineQuoteProvenance] = []
        var stripped = false
        for quote in quotes {
            let id = quote.messageId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty, !quote.text.isEmpty else { continue }
            let (next, matched) = withoutQuotePrefix(body: remaining, quoteText: quote.text)
            guard matched else { continue }
            remaining = next
            if withdrawnIds.contains(id) {
                stripped = true
            } else {
                kept.append(InlineQuoteProvenance(messageId: id, text: quote.text))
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
        withdrawnIds: Set<String>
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
        let replyCleared: Bool
        if let targetId = replyTarget?.id.trimmingCharacters(in: .whitespacesAndNewlines),
           !targetId.isEmpty,
           withdrawnIds.contains(targetId)
        {
            replyCleared = true
        } else {
            replyCleared = false
        }
        return ComposerReconcileResult(
            nextDraft: cleaned.body,
            nextReplyTarget: replyCleared ? nil : replyTarget,
            nextInlineQuotes: cleaned.keptQuotes,
            draftChanged: cleaned.stripped,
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

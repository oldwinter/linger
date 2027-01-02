import Foundation
import LingerCoreBridge
import LingerDesignSystem

// MARK: - Message Source & Repeatable Focus Anchor (W3 -> W4/W5 Live Center contract)

/// Structured origin reference tying a pending decision, work item, or routine run
/// back to the exact `(roomId, messageId, tenantId, decisionId)` message anchor.
public struct MessageSource: Equatable, Hashable, Sendable {
    public let roomId: String
    public let messageId: String
    public let tenantId: String
    public let decisionId: String?

    public init(roomId: String, messageId: String, tenantId: String = "", decisionId: String? = nil) {
        self.roomId = roomId
        self.messageId = messageId
        self.tenantId = tenantId
        self.decisionId = decisionId
    }

    public func matches(message: MessageDTO, room: RoomListItemDTO) -> Bool {
        guard room.id == roomId, message.roomId == roomId, message.id == messageId else { return false }
        if !message.tenantId.isEmpty && message.tenantId != room.tenantId { return false }
        if let decisionId {
            return !decisionId.isEmpty && message.card?.decisionId == decisionId
        }
        return true
    }
}

public extension PendingDecisionDTO {
    var messageSource: MessageSource {
        MessageSource(roomId: roomId, messageId: messageId, decisionId: card.decisionId)
    }
}

/// Repeatable message focus request. Incrementing `requestToken` guarantees jumping to the
/// **same** `messageId` a second time re-triggers smooth scroll and highlight animation.
public struct MessageFocusRequest: Equatable, Hashable, Sendable {
    public let roomId: String
    public let messageId: String
    public let requestToken: UInt64

    public init(roomId: String, messageId: String, requestToken: UInt64) {
        self.roomId = roomId
        self.messageId = messageId
        self.requestToken = requestToken
    }

    public var consumptionKey: String {
        "\(requestToken):\(roomId):\(messageId)"
    }
}

/// Pure controller tracking repeatable message anchor jump consumption and highlight pulse state.
public struct MessageFocusCoordinator: Equatable, Sendable {
    public private(set) var nextToken: UInt64 = 0
    public private(set) var activeRequest: MessageFocusRequest?
    public private(set) var lastConsumedKey: String?
    public private(set) var highlightedMessageId: String?

    public init() {}

    @discardableResult
    public mutating func requestFocus(roomId: String, messageId: String) -> MessageFocusRequest {
        nextToken &+= 1
        let req = MessageFocusRequest(roomId: roomId, messageId: messageId, requestToken: nextToken)
        activeRequest = req
        return req
    }

    /// Returns the target index in `messages` if `activeRequest` has not yet been consumed for this token.
    public mutating func consumeIfPending(roomId: String, messages: [MessageDTO]) -> (index: Int, messageId: String)? {
        guard let req = activeRequest,
              req.roomId == roomId,
              !req.messageId.isEmpty,
              req.consumptionKey != lastConsumedKey
        else {
            return nil
        }
        guard let idx = messages.firstIndex(where: { $0.id == req.messageId && ($0.roomId.isEmpty || $0.roomId == roomId) }) else {
            return nil
        }
        lastConsumedKey = req.consumptionKey
        highlightedMessageId = req.messageId
        return (idx, req.messageId)
    }

    public mutating func clearHighlight(for messageId: String) {
        if highlightedMessageId == messageId {
            highlightedMessageId = nil
        }
    }

    public mutating func reset() {
        activeRequest = nil
        lastConsumedKey = nil
        highlightedMessageId = nil
    }
}

// MARK: - Strict Bottom-Tracking & Jump-to-Latest State Machine

/// Pure state machine for the chat timeline's "Jump to latest" pill.
/// Guarantees two hard invariants:
/// 1. When the user is at the bottom (`isAtBottom == true`), the pill is ALWAYS hidden immediately.
/// 2. Tapping the pill ALWAYS targets `bottomAnchorID` (strictly downward to the newest message),
///    never scrolling backwards/upwards.
public struct ChatScrollState: Equatable, Sendable {
    public static let bottomAnchorID = "__chat_timeline_bottom_anchor__"

    public private(set) var isAtBottom: Bool = true
    public private(set) var unseenBelowCount: Int = 0
    public private(set) var scrollToBottomTrigger: UInt64 = 0
    public private(set) var messageCount: Int = 0

    public init(isAtBottom: Bool = true, unseenBelowCount: Int = 0, messageCount: Int = 0) {
        self.isAtBottom = isAtBottom
        self.unseenBelowCount = unseenBelowCount
        self.messageCount = messageCount
    }

    public var showsJumpToLatest: Bool {
        !isAtBottom && messageCount > 0
    }

    public mutating func setAtBottom(_ atBottom: Bool) {
        isAtBottom = atBottom
        if atBottom {
            unseenBelowCount = 0
        }
    }

    public mutating func observeMessages(count: Int, appendedDelta: Int) {
        messageCount = max(0, count)
        if messageCount == 0 {
            isAtBottom = true
            unseenBelowCount = 0
            return
        }
        if appendedDelta > 0 && !isAtBottom {
            unseenBelowCount += appendedDelta
        } else if isAtBottom {
            unseenBelowCount = 0
        }
    }

    /// Triggers an immediate strict scroll to `bottomAnchorID` and clears unseen badge.
    @discardableResult
    public mutating func jumpToLatest() -> String {
        unseenBelowCount = 0
        isAtBottom = true
        scrollToBottomTrigger &+= 1
        return Self.bottomAnchorID
    }
}

// MARK: - @Mention & /Skill Inline Completion Logic (1:1 with Android)

public struct AtMentionQuery: Equatable, Sendable {
    public let startIndex: Int
    public let query: String

    public init(startIndex: Int, query: String) {
        self.startIndex = startIndex
        self.query = query
    }
}

public enum MentionPickerLogic {
    /// Detects a trailing `@...` token when `@` is at index 0 or preceded by whitespace.
    /// Email addresses such as `user@example.com` return `nil`.
    public static func findActiveMentionQuery(in draft: String) -> AtMentionQuery? {
        let chars = Array(draft)
        guard !chars.isEmpty else { return nil }
        var i = chars.count - 1
        while i >= 0 && !chars[i].isWhitespace {
            i -= 1
        }
        let tokenStart = i + 1
        guard tokenStart < chars.count, chars[tokenStart] == "@" else { return nil }
        let query = String(chars[(tokenStart + 1)...])
        guard !query.contains("@") else { return nil }
        return AtMentionQuery(startIndex: tokenStart, query: query)
    }

    public static func filterMembers(_ members: [ActorRefDTO], query: String) -> [ActorRefDTO] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let nonBlank = members.filter { !$0.displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard !needle.isEmpty else { return nonBlank }
        return nonBlank
            .filter { $0.displayName.lowercased().contains(needle) }
            .sorted { a, b in
                let aPrefix = a.displayName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix(needle)
                let bPrefix = b.displayName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix(needle)
                if aPrefix != bPrefix { return aPrefix }
                return a.displayName.localizedCaseInsensitiveCompare(b.displayName) == .orderedAscending
            }
    }

    public static func insertMention(
        into draft: String,
        displayName: String,
        activeQuery: AtMentionQuery? = nil
    ) -> String {
        if let activeQuery {
            let chars = Array(draft)
            let safeStart = max(0, min(activeQuery.startIndex, chars.count))
            let prefix = String(chars[0 ..< safeStart])
            return "\(prefix)@\(displayName) "
        }
        let sep = (!draft.isEmpty && !draft.hasSuffix(" ") && !draft.hasSuffix("\n")) ? " " : ""
        return "\(draft)\(sep)@\(displayName) "
    }
}

public struct SlashSkillQuery: Equatable, Sendable {
    public let startIndex: Int
    public let query: String

    public init(startIndex: Int, query: String) {
        self.startIndex = startIndex
        self.query = query
    }
}

public enum SkillPickerLogic {
    /// Detects a trailing `/...` skill trigger when `/` is at index 0 or preceded by whitespace.
    /// URLs like `https://example.com/path` return `nil`.
    public static func findActiveSlashQuery(in draft: String) -> SlashSkillQuery? {
        let chars = Array(draft)
        guard !chars.isEmpty else { return nil }
        var i = chars.count - 1
        while i >= 0 && !chars[i].isWhitespace {
            i -= 1
        }
        let tokenStart = i + 1
        guard tokenStart < chars.count, chars[tokenStart] == "/" else { return nil }
        let query = String(chars[(tokenStart + 1)...])
        guard !query.contains("/") else { return nil }
        return SlashSkillQuery(startIndex: tokenStart, query: query)
    }

    public static func formatSkillToken(_ skill: SkillManifestDTO) -> String {
        let name = skill.name.trimmingCharacters(in: .whitespacesAndNewlines)
        let label = name.isEmpty ? skill.skillId.trimmingCharacters(in: .whitespacesAndNewlines) : name
        return label.hasPrefix("/") ? label : "/\(label)"
    }

    public static func filterSkills(_ skills: [SkillManifestDTO], query: String) -> [SkillManifestDTO] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let nonBlank = skills.filter {
            !$0.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !$0.skillId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        guard !needle.isEmpty else {
            return nonBlank.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        }
        return nonBlank
            .filter {
                $0.name.lowercased().contains(needle)
                    || $0.packageName.lowercased().contains(needle)
                    || $0.description.lowercased().contains(needle)
                    || $0.skillId.lowercased().contains(needle)
            }
            .sorted { a, b in
                let aPrefix = a.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix(needle)
                let bPrefix = b.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix(needle)
                if aPrefix != bPrefix { return aPrefix }
                return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
    }

    public static func insertSkill(
        into draft: String,
        skill: SkillManifestDTO,
        activeQuery: SlashSkillQuery? = nil
    ) -> String {
        let token = formatSkillToken(skill)
        if let activeQuery {
            let chars = Array(draft)
            let safeStart = max(0, min(activeQuery.startIndex, chars.count))
            let prefix = String(chars[0 ..< safeStart])
            return "\(prefix)\(token) "
        }
        let sep = (!draft.isEmpty && !draft.hasSuffix(" ") && !draft.hasSuffix("\n")) ? " " : ""
        return "\(draft)\(sep)\(token) "
    }
}

// MARK: - Uploads, Attachments, Reactions & Forwarding

public let maxAttachmentUploadBytes: Int64 = 25 * 1024 * 1024

public enum ComposerUploadStatus: String, Codable, Equatable, Sendable {
    case uploading
    case uploaded
    case failed
}

public struct ComposerUploadItem: Codable, Equatable, Identifiable, Sendable {
    public var id: String { localId }
    public let localId: String
    public let roomId: String
    public let filename: String
    public let mediaType: String
    public let sizeBytes: Int64
    public let stagedPath: String
    public let idempotencyKey: String
    public var status: ComposerUploadStatus
    public var uploadId: String?
    public var errorMessage: String?

    public var isImage: Bool {
        mediaType.lowercased().hasPrefix("image/")
    }

    public init(
        localId: String = UUID().uuidString,
        roomId: String,
        filename: String,
        mediaType: String,
        sizeBytes: Int64,
        stagedPath: String,
        idempotencyKey: String = "up_\(UUID().uuidString)",
        status: ComposerUploadStatus = .uploading,
        uploadId: String? = nil,
        errorMessage: String? = nil
    ) {
        self.localId = localId
        self.roomId = roomId
        self.filename = filename
        self.mediaType = mediaType
        self.sizeBytes = sizeBytes
        self.stagedPath = stagedPath
        self.idempotencyKey = idempotencyKey
        self.status = status
        self.uploadId = uploadId
        self.errorMessage = errorMessage
    }
}

/// Blocks sending while any upload is in flight so pending attachments are never dropped silently.
public func isComposerSendEnabled(draft: String, uploads: [ComposerUploadItem]) -> Bool {
    if uploads.contains(where: { $0.status == .uploading }) { return false }
    if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
    return uploads.contains { $0.status == .uploaded && !($0.uploadId?.isEmpty ?? true) }
}

private let maxAttachmentFilenameUTF8Bytes = 180
private let maxAttachmentExtensionUTF8Bytes = 32

private func trimAttachmentFilenameEdges(_ value: String) -> String {
    let trimSet = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "."))
    return value.trimmingCharacters(in: trimSet)
}

private func trimAttachmentStemTrailingEdges(_ value: String) -> String {
    var scalars = value.unicodeScalars
    while let last = scalars.last, last == "." || last.properties.isWhitespace {
        scalars.removeLast()
    }
    return String(scalars)
}

private func truncateUTF8Scalars(_ value: String, maxBytes: Int) -> String {
    guard maxBytes > 0 else { return "" }
    var out = String.UnicodeScalarView()
    var usedBytes = 0
    for scalar in value.unicodeScalars {
        let len = scalar.utf8.count
        if usedBytes + len > maxBytes {
            break
        }
        out.append(scalar)
        usedBytes += len
    }
    return String(out)
}

public func sanitizeAttachmentFilename(_ raw: String?, fallback: String = "attachment") -> String {
    let base = (raw ?? "")
        .replacingOccurrences(of: "\\", with: "/")
        .split(separator: "/")
        .last.map(String.init) ?? ""
    let forbidden = CharacterSet(charactersIn: "<>:\"/|?*")
    let cleanedScalars = base.unicodeScalars.filter { scalar in
        scalar.value >= 0x20 && scalar.value != 0x7F &&
            scalar.properties.generalCategory != .control &&
            scalar.properties.generalCategory != .format
    }.map { scalar -> UnicodeScalar in
        forbidden.contains(scalar) ? "_" : scalar
    }
    let cleaned = trimAttachmentFilenameEdges(String(String.UnicodeScalarView(cleanedScalars)))
    if cleaned.isEmpty { return fallback }
    if cleaned.utf8.count <= maxAttachmentFilenameUTF8Bytes { return cleaned }

    var ext = ""
    var stem = cleaned
    if let dot = cleaned.unicodeScalars.lastIndex(of: "."), dot > cleaned.unicodeScalars.startIndex {
        let candidate = String(cleaned.unicodeScalars[dot...])
        if candidate.utf8.count >= 2,
           candidate.utf8.count <= maxAttachmentExtensionUTF8Bytes,
           candidate.utf8.count < maxAttachmentFilenameUTF8Bytes {
            ext = candidate
            stem = String(cleaned.unicodeScalars[..<dot])
        }
    }
    let maxStemBytes = maxAttachmentFilenameUTF8Bytes - ext.utf8.count
    let truncatedStem = trimAttachmentStemTrailingEdges(truncateUTF8Scalars(stem, maxBytes: maxStemBytes))
    let result = truncatedStem.isEmpty ? trimAttachmentFilenameEdges(ext) : (truncatedStem + ext)
    if result.isEmpty || result == "." || result == ".." {
        return fallback
    }
    return result
}

public func formatAttachmentSize(_ sizeBytes: Int64) -> String {
    guard sizeBytes > 0 else { return "0 B" }
    let kb: Double = 1024
    let mb = kb * 1024
    if Double(sizeBytes) < kb {
        return "\(sizeBytes) B"
    } else if Double(sizeBytes) < mb {
        return String(format: "%.1f KB", Double(sizeBytes) / kb)
    } else {
        return String(format: "%.1f MB", Double(sizeBytes) / mb)
    }
}

public struct QuickReaction: Equatable, Identifiable, Sendable {
    public let id: String
    public let emoji: String

    public init(id: String, emoji: String) {
        self.id = id
        self.emoji = emoji
    }
}

public enum ReactionCatalog {
    public static let quickReactions: [QuickReaction] = [
        QuickReaction(id: "+1", emoji: "\u{1F44D}"),
        QuickReaction(id: "heart", emoji: "\u{2764}\u{FE0F}"),
        QuickReaction(id: "joy", emoji: "\u{1F602}"),
        QuickReaction(id: "eyes", emoji: "\u{1F440}"),
        QuickReaction(id: "tada", emoji: "\u{1F389}"),
        QuickReaction(id: "white_check_mark", emoji: "\u{2705}"),
    ]

    private static let emojiById: [String: String] = [
        "+1": "\u{1F44D}",
        "thumbsup": "\u{1F44D}",
        "thumbs_up": "\u{1F44D}",
        "heart": "\u{2764}\u{FE0F}",
        "ok_hand": "\u{1F44C}",
        "smile": "\u{1F604}",
        "joy": "\u{1F602}",
        "laughing": "\u{1F606}",
        "eyes": "\u{1F440}",
        "tada": "\u{1F389}",
        "white_check_mark": "\u{2705}",
        "check": "\u{2705}",
        "fire": "\u{1F525}",
        "rocket": "\u{1F680}",
        "clap": "\u{1F44F}",
        "pray": "\u{1F64F}",
        "100": "\u{1F4AF}",
        "thinking_face": "\u{1F914}",
    ]

    public static func displayEmoji(for reactionId: String) -> String {
        emojiById[reactionId.trimmingCharacters(in: .whitespacesAndNewlines)] ?? reactionId
    }
}

public func applyOptimisticReaction(
    _ reactions: [MessageReactionDTO],
    reactionId: String,
    actorId: String,
    add: Bool
) -> [MessageReactionDTO] {
    guard !reactionId.isEmpty, !actorId.isEmpty else { return reactions }
    var result = reactions
    if let idx = result.firstIndex(where: { $0.reactionId == reactionId }) {
        let existing = result[idx]
        if add {
            if !existing.actorIds.contains(actorId) {
                result[idx] = MessageReactionDTO(reactionId: reactionId, actorIds: existing.actorIds + [actorId])
            }
        } else {
            let remaining = existing.actorIds.filter { $0 != actorId }
            if remaining.isEmpty {
                result.remove(at: idx)
            } else {
                result[idx] = MessageReactionDTO(reactionId: reactionId, actorIds: remaining)
            }
        }
    } else if add {
        result.append(MessageReactionDTO(reactionId: reactionId, actorIds: [actorId]))
    }
    return result
}

public func eligibleForwardRooms(_ rooms: [RoomListItemDTO], currentRoomId: String) -> [RoomListItemDTO] {
    rooms.filter { !$0.id.isEmpty && $0.id != currentRoomId && !$0.isThread && !$0.isArchived }
}

// MARK: - Chat Routine Drafting (Hard Privacy Redline: Empty Initial Instruction)

public enum RoutineCadencePreset: String, CaseIterable, Sendable, Identifiable {
    case manual
    case daily
    case weekly

    public var id: String { rawValue }

    public var titleKey: String {
        switch self {
        case .manual: return "ios_routine_cadence_manual"
        case .daily: return "ios_routine_cadence_daily"
        case .weekly: return "ios_routine_cadence_weekly"
        }
    }
}

/// Routine draft initiated from a helpful assistant reply or delivered attachment.
/// PRODUCT REDLINE: `empty(roomId:)` MUST ALWAYS initialize `name = ""` and `instruction = ""`
/// with zero copied message text or private file contents; cancelling discards without saving.
public struct ChatRoutineDraft: Equatable, Sendable {
    public let roomId: String
    public var name: String
    public var instruction: String
    public var cadence: RoutineCadencePreset
    public var mentionActorId: String?

    public init(
        roomId: String,
        name: String = "",
        instruction: String = "",
        cadence: RoutineCadencePreset = .weekly,
        mentionActorId: String? = nil
    ) {
        self.roomId = roomId
        self.name = name
        self.instruction = instruction
        self.cadence = cadence
        self.mentionActorId = mentionActorId
    }

    /// Canonical factory invoked from message context menus. Never receives message text or attachments.
    public static func empty(roomId: String) -> ChatRoutineDraft {
        ChatRoutineDraft(roomId: roomId, name: "", instruction: "", cadence: .weekly, mentionActorId: nil)
    }

    public var isValidForSubmission: Bool {
        !roomId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

public extension MessageDTO {
    /// Exact port of Android `MessageDto.canStartRoutine(room, actorId)`.
    /// Eligible only for persisted conversation replies by an assistant or messages with delivered attachments.
    func canStartRoutine(room: RoomListItemDTO?, actorId: String) -> Bool {
        guard let room, !room.isArchived, !room.isLeft, room.isDirect || room.isGroup else { return false }
        guard !roomId.isEmpty, roomId == room.id,
              !tenantId.isEmpty, tenantId == room.tenantId,
              !id.isEmpty, (roomSeq ?? 0) > 0,
              messageKind == "conversation",
              card == nil,
              !actorId.isEmpty,
              !author.id.isEmpty,
              author.tenantId.isEmpty || author.tenantId == tenantId
        else { return false }

        let isAgent = author.kind == "agent" && author.id != actorId
        let hasDeliveredAttachment = attachments.contains { !$0.documentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return (isAgent && !rawMessage.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            || ((isAgent || author.id == actorId) && hasDeliveredAttachment)
    }
}

// MARK: - Timestamp & Member Copy Invariants

/// Ensures strictly one timestamp per message / grouped message run (10-minute boundary or day change).
public func shouldShowTimeDivider(
    index: Int,
    prev: MessageDTO?,
    current: MessageDTO,
    justNowLabel: String,
    now: Date = Date()
) -> Bool {
    guard !current.createdAt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
    guard index > 0, let prev else { return true }
    let prevStamp = TownTimestampFormatter.formatCompact(prev.createdAt, justNowLabel: justNowLabel, now: now)
    let currStamp = TownTimestampFormatter.formatCompact(current.createdAt, justNowLabel: justNowLabel, now: now)
    if currStamp.isEmpty || currStamp == prevStamp { return false }

    if let prevDate = TownTimestampFormatter.parseISO8601(prev.createdAt),
       let currDate = TownTimestampFormatter.parseISO8601(current.createdAt)
    {
        if !Calendar.current.isDate(prevDate, inSameDayAs: currDate) { return true }
        return abs(currDate.timeIntervalSince(prevDate)) >= 600
    }
    return true
}

/// Singular vs plural member label matching Android PR #1802 (`1 member` vs `N members`).
public func formatMemberCountLabel(count: Int, language: AppLanguagePreference) -> String {
    let clamped = max(1, count)
    if clamped == 1 {
        return TownL10n.string("graphite_member_one", language: language)
    }
    return TownL10n.format("chat_members_count", language: language, Int64(clamped))
}

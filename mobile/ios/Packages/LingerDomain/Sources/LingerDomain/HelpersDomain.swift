import Foundation
import LingerCoreBridge

// MARK: - Helper Kind & Navigation

/// Novice-facing helper purposes matching TeamHub OpenAPI HelperPurpose and
/// mobile/internal/helpers.Kind. Archived is a separate lifecycle state so
/// restoring a helper always preserves its original purpose.
public enum HelperKind: String, CaseIterable, Sendable, Identifiable, Hashable {
    case goal
    case ongoing
    case reference

    public var id: String { rawValue }

    public var wireValue: String {
        switch self {
        case .goal: return "goal"
        case .ongoing: return "ongoing"
        case .reference: return "reference"
        }
    }

    public var wirePurpose: String {
        switch self {
        case .goal: return "one_time_goal"
        case .ongoing: return "ongoing_help"
        case .reference: return "on_demand_qa"
        }
    }

    public static func fromWire(_ raw: String?) -> HelperKind {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "ongoing", "ongoing_help", "long_term", "routine":
            return .ongoing
        case "reference", "on_demand_qa", "ask_anytime", "knowledge":
            return .reference
        default:
            return .goal
        }
    }
}

public extension HelperDTO {
    var parsedKind: HelperKind {
        HelperKind.fromWire(kind)
    }
}

public extension HelperRecommendationDTO {
    var parsedKind: HelperKind {
        HelperKind.fromWire(recommendedKind)
    }
}

public enum HelpersNavDestination: Hashable, Sendable {
    case helpersList
    case helperDetail(String)
    case archivedHelpers
    case roomChat(roomId: String, focusMessageId: String? = nil)
    case terminalsList
    case terminalDetail(address: String, computerId: String, preferConversation: Bool = false)
    case workspaceBrowser(initialCwd: String? = nil)
    case briefing
    case worldRadio
    case pinnedCards
    case personalPulse
    case voiceVocabulary
    case settingsDetail(SettingsDetailSection)
}

// MARK: - Grouping & Update Patch

public struct HelperGroupedLists: Equatable, Sendable {
    public let goal: [HelperDTO]
    public let ongoing: [HelperDTO]
    public let reference: [HelperDTO]
    public let archived: [HelperDTO]

    public init(
        goal: [HelperDTO],
        ongoing: [HelperDTO],
        reference: [HelperDTO],
        archived: [HelperDTO]
    ) {
        self.goal = goal
        self.ongoing = ongoing
        self.reference = reference
        self.archived = archived
    }

    public var activeCount: Int {
        goal.count + ongoing.count + reference.count
    }

    public var totalCount: Int {
        activeCount + archived.count
    }
}

public struct HelperUpdatePatch: Equatable, Sendable {
    public let name: String?
    public let description: String?
    public let rule: String?
    public let kind: HelperKind?

    public init(
        name: String? = nil,
        description: String? = nil,
        rule: String? = nil,
        kind: HelperKind? = nil
    ) {
        self.name = name
        self.description = description
        self.rule = rule
        self.kind = kind
    }

    public var isEmpty: Bool {
        name == nil && description == nil && rule == nil && kind == nil
    }
}

// MARK: - HelpersOrganizer (1:1 parity with Android HelpersModels.kt)

public enum HelpersOrganizer {
    private static let excerptMaxDisplayUnits = 32
    private static let leadingTrimTokens: Set<String> = [
        " ", ",", ".", ";", ":", "\u{FF0C}", "\u{3002}", "\u{FF1B}", "\u{3001}", "\u{FF1A}",
    ]

    public static func partitionAndFilter(helpers: [HelperDTO], query: String) -> HelperGroupedLists {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let matched: [HelperDTO]
        if q.isEmpty {
            matched = helpers
        } else {
            matched = helpers.filter { h in
                h.name.lowercased().contains(q)
                    || h.description.lowercased().contains(q)
                    || h.rule.lowercased().contains(q)
                    || h.latestSummary.lowercased().contains(q)
                    || h.goals.contains {
                        $0.title.lowercased().contains(q) || $0.summary.lowercased().contains(q)
                    }
                    || h.sources.contains {
                        $0.title.lowercased().contains(q) || $0.content.lowercased().contains(q)
                    }
            }
        }
        let active = matched.filter { !$0.isArchived }
        let archived = matched.filter { $0.isArchived }
        return HelperGroupedLists(
            goal: active.filter { $0.parsedKind == .goal },
            ongoing: active.filter { $0.parsedKind == .ongoing },
            reference: active.filter { $0.parsedKind == .reference },
            archived: archived
        )
    }

    /// Enforces the opt-in handoff default invariant in the UI layer as well:
    /// candidate handoff items always start unselected and only permitted targets remain.
    public static func sanitizeCompletionPreview(
        _ preview: HelperCompletionPreviewDTO
    ) -> HelperCompletionPreviewDTO {
        var copy = preview
        copy.items = preview.items.map { item in
            var next = item
            next.selected = false
            return next
        }
        copy.targets = preview.targets.filter { $0.permitted }
        return copy
    }

    /// Resolves an explicitly chosen handoff target only if it is still permitted and present.
    /// Never silently falls back to the first target when nil or when a target becomes unavailable.
    public static func resolveSelectedHandoffTarget(
        selectedTargetId: String?,
        targets: [HelperHandoffTargetDTO]
    ) -> HelperHandoffTargetDTO? {
        let id = selectedTargetId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !id.isEmpty else { return nil }
        return targets.first { $0.permitted && $0.helperId == id }
    }

    /// Zero-selection goal completion is always allowed; once any candidate item is selected,
    /// the user must explicitly choose an available permitted target helper that is visually
    /// distinguishable from other same-named targets in both the list and confirmation summary.
    public static func canConfirmGoalCompletion(
        selectedItemIds: Set<String>,
        selectedTargetId: String?,
        targets: [HelperHandoffTargetDTO],
        hostName: String = ""
    ) -> Bool {
        if selectedItemIds.isEmpty { return true }
        guard let active = resolveSelectedHandoffTarget(selectedTargetId: selectedTargetId, targets: targets) else {
            return false
        }
        return !isTargetIndistinguishableDuplicate(target: active, allTargets: targets, hostName: hostName)
    }

    /// Verifies that a completion preview strictly belongs to the currently active helper and goal
    /// so late responses after switching helpers or goals can never be rendered or submitted.
    public static func matchesCompletionPreview(
        preview: HelperCompletionPreviewDTO?,
        helperId: String,
        goal: HelperGoalDTO?
    ) -> Bool {
        guard let preview, let goal else { return false }
        let expectedHelper = helperId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !expectedHelper.isEmpty,
              preview.helperId.trimmingCharacters(in: .whitespacesAndNewlines) == expectedHelper
        else {
            return false
        }
        let previewGoal = preview.goalId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !previewGoal.isEmpty else { return false }
        let workItemId = goal.workItemId.trimmingCharacters(in: .whitespacesAndNewlines)
        return previewGoal == goal.id.trimmingCharacters(in: .whitespacesAndNewlines)
            || (!workItemId.isEmpty && previewGoal == workItemId)
    }

    /// Final submit guard for CompleteGoalSheet: requires both preview.canComplete and valid
    /// handoff selection (with zero-selection still allowed whenever canComplete is true).
    public static func canSubmitGoalCompletion(
        preview: HelperCompletionPreviewDTO,
        selectedItemIds: Set<String>,
        selectedTargetId: String?,
        hostName: String = ""
    ) -> Bool {
        guard preview.canComplete else { return false }
        let permitted = preview.targets.filter { $0.permitted }
        return canConfirmGoalCompletion(
            selectedItemIds: selectedItemIds,
            selectedTargetId: selectedTargetId,
            targets: permitted,
            hostName: hostName
        )
    }

    /// Returns a friendly human-readable device name, or "" when the value looks like a raw
    /// IP address, host:port, URL, DNS hostname, or internal identifier.
    public static func friendlyHostDisplayName(_ rawHostName: String) -> String {
        let trimmed = rawHostName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let lower = trimmed.lowercased()
        if lower.contains("://") || lower == "localhost" || lower.hasPrefix("localhost:") {
            return ""
        }
        if lower.hasPrefix("actor_") || lower.hasPrefix("host_") || lower.hasPrefix("agent_") {
            return ""
        }
        if matchesRegex(trimmed, pattern: #"^(\[?[0-9a-fA-F:]+\]?|\d{1,3}(\.\d{1,3}){3})(:\d+)?$"#) {
            return ""
        }
        if matchesRegex(trimmed, pattern: #"^[^\s/:]+:\d+$"#) {
            return ""
        }
        if matchesRegex(lower, pattern: #"^[a-z0-9-]+(\.[a-z0-9-]+)+$"#) {
            return ""
        }
        return trimmed
    }

    public static func hasDuplicateTargetName(
        target: HelperHandoffTargetDTO,
        allTargets: [HelperHandoffTargetDTO]
    ) -> Bool {
        !sameNamePermittedPeers(target: target, allTargets: allTargets).isEmpty
    }

    /// Produces a user-facing distinguishing subtitle for a handoff target without ever
    /// exposing host IP/port/URLs or internal actor/helper IDs. When duplicate names share a
    /// long common prefix, extracts a compact grapheme-safe excerpt prioritizing the differing text.
    public static func handoffTargetSubtitle(
        target: HelperHandoffTargetDTO,
        allTargets: [HelperHandoffTargetDTO],
        hostName: String = ""
    ) -> String {
        let peers = sameNamePermittedPeers(target: target, allTargets: allTargets)
        if peers.isEmpty {
            return primaryTargetDetail(target)
        }
        let excerpt = distinguishingTargetExcerpt(target: target, sameNamePeers: peers)
        let friendlyHost = friendlyHostDisplayName(hostName)
        let timeLabel = formatReadableTimestamp(target.updatedAt)
        return [excerpt, friendlyHost, timeLabel]
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .joined(separator: " · ")
    }

    /// Produces a short distinguishing label for the bottom confirmation summary when a
    /// duplicate-named target is chosen, prioritizing differing text so users can still tell
    /// same-named helpers apart after scrolling down. Returns "" for uniquely named targets.
    public static func handoffConfirmDetail(
        target: HelperHandoffTargetDTO,
        allTargets: [HelperHandoffTargetDTO],
        hostName: String = ""
    ) -> String {
        let peers = sameNamePermittedPeers(target: target, allTargets: allTargets)
        if peers.isEmpty { return "" }
        let excerpt = distinguishingTargetExcerpt(target: target, sameNamePeers: peers)
        let friendlyHost = friendlyHostDisplayName(hostName)
        let excerptKey = normalizeComparable(excerpt)
        let excerptIsUnique = !excerptKey.isEmpty && !peers.contains { peer in
            let peerPeers = sameNamePermittedPeers(target: peer, allTargets: allTargets)
            return normalizeComparable(distinguishingTargetExcerpt(target: peer, sameNamePeers: peerPeers)) == excerptKey
        }
        var parts: [String] = []
        if !excerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            parts.append(excerpt)
        }
        if !friendlyHost.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            parts.append(friendlyHost)
        }
        if !excerptIsUnique {
            let timeLabel = formatReadableTimestamp(target.updatedAt)
            if !timeLabel.isEmpty {
                parts.append(timeLabel)
            }
        }
        return parts.joined(separator: " · ")
    }

    /// Returns true when another permitted same-named target renders identically in either the
    /// target list subtitle or the bottom confirmation detail, preventing accidental mis-handoff.
    public static func isTargetIndistinguishableDuplicate(
        target: HelperHandoffTargetDTO,
        allTargets: [HelperHandoffTargetDTO],
        hostName: String = ""
    ) -> Bool {
        let peers = sameNamePermittedPeers(target: target, allTargets: allTargets)
        if peers.isEmpty { return false }
        let mySub = normalizeComparable(handoffTargetSubtitle(target: target, allTargets: allTargets, hostName: hostName))
        let myConfirm = normalizeComparable(handoffConfirmDetail(target: target, allTargets: allTargets, hostName: hostName))
        return peers.contains { peer in
            let peerSub = normalizeComparable(handoffTargetSubtitle(target: peer, allTargets: allTargets, hostName: hostName))
            let peerConfirm = normalizeComparable(handoffConfirmDetail(target: peer, allTargets: allTargets, hostName: hostName))
            return mySub == peerSub || myConfirm == peerConfirm
        }
    }

    public static func buildHelperUpdatePatch(
        editing: HelperDTO,
        name: String,
        description: String,
        rule: String,
        kind: HelperKind
    ) -> HelperUpdatePatch {
        let nextName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let nextDesc = description.trimmingCharacters(in: .whitespacesAndNewlines)
        let nextRule = rule.trimmingCharacters(in: .whitespacesAndNewlines)
        return HelperUpdatePatch(
            name: nextName != editing.name.trimmingCharacters(in: .whitespacesAndNewlines) ? nextName : nil,
            description: nextDesc != editing.description.trimmingCharacters(in: .whitespacesAndNewlines) ? nextDesc : nil,
            rule: nextRule != editing.rule.trimmingCharacters(in: .whitespacesAndNewlines) ? nextRule : nil,
            kind: kind != editing.parsedKind ? kind : nil
        )
    }

    /// Maps backend blocked_reason codes to localized string keys.
    public static func completionBlockedReasonKey(_ code: String) -> String {
        switch code.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "work_still_running":
            return "helpers_complete_blocked_running"
        case "pending_decision":
            return "helpers_complete_blocked_decision"
        case "helper_archived", "archived":
            return "helpers_complete_blocked_archived"
        default:
            return "helpers_complete_blocked_default"
        }
    }

    /// Local fallback recommendation used in offline demo mode when Go CoreBridge has no seeded helpers.
    public static func recommendLocally(
        prompt: String,
        existingHelpers: [HelperDTO],
        manualKind: HelperKind? = nil
    ) -> HelperRecommendationDTO {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        let inferredKind: HelperKind
        if let manualKind {
            inferredKind = manualKind
        } else if lower.contains("every ")
            || lower.contains("daily")
            || lower.contains("weekly")
            || lower.contains("remind")
            || lower.contains("monitor")
            || lower.contains("watch")
            || lower.contains("\u{6BCF}\u{5929}")
            || lower.contains("\u{6BCF}\u{5468}")
            || lower.contains("\u{63D0}\u{9192}")
            || lower.contains("\u{6301}\u{7EED}")
        {
            inferredKind = .ongoing
        } else if lower.contains("handbook")
            || lower.contains("reference")
            || lower.contains("docs")
            || lower.contains("faq")
            || lower.contains("ask")
            || lower.contains("manual")
            || lower.contains("\u{8D44}\u{6599}")
            || lower.contains("\u{624B}\u{518C}")
            || lower.contains("\u{968F}\u{65F6}\u{95EE}")
        {
            inferredKind = .reference
        } else {
            inferredKind = .goal
        }

        let followUpKey: String = switch inferredKind {
        case .goal: "helpers.followup.goal"
        case .ongoing: "helpers.followup.ongoing"
        case .reference: "helpers.followup.reference"
        }

        let words = trimmed.split(whereSeparator: { $0.isWhitespace }).prefix(4).map(String.init)
        let suggestedName = words.joined(separator: " ")

        let match: HelperMatchCandidateDTO? = existingHelpers
            .filter { !$0.isArchived }
            .compactMap { helper -> HelperMatchCandidateDTO? in
                guard !trimmed.isEmpty else { return nil }
                let hLower = "\(helper.name) \(helper.description) \(helper.rule)".lowercased()
                let tokens = lower.split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init).filter { $0.count >= 2 }
                let hits = tokens.filter { hLower.contains($0) }.count
                let directNameHit = !helper.name.isEmpty && (lower.contains(helper.name.lowercased()) || helper.name.lowercased().contains(lower))
                let score = directNameHit ? 0.92 : (tokens.isEmpty ? 0 : Double(hits) / Double(tokens.count))
                guard score >= 0.45 else { return nil }
                return HelperMatchCandidateDTO(
                    helperId: helper.id,
                    name: helper.name,
                    kind: helper.kind,
                    score: score,
                    reason: helper.description.isEmpty ? helper.latestSummary : helper.description
                )
            }
            .sorted { $0.score > $1.score }
            .first

        return HelperRecommendationDTO(
            recommendedKind: inferredKind.wireValue,
            suggestedName: suggestedName,
            followUpKey: followUpKey,
            manualOverride: manualKind != nil,
            match: match
        )
    }

    // MARK: - Private Helpers

    private static func sameNamePermittedPeers(
        target: HelperHandoffTargetDTO,
        allTargets: [HelperHandoffTargetDTO]
    ) -> [HelperHandoffTargetDTO] {
        let normName = normalizeComparable(target.name)
        return allTargets.filter {
            $0.permitted && $0.helperId != target.helperId && normalizeComparable($0.name) == normName
        }
    }

    private static func primaryTargetDetail(_ target: HelperHandoffTargetDTO) -> String {
        let desc = canonicalDisplayText(target.description)
        if !desc.isEmpty { return desc }
        let summary = canonicalDisplayText(target.summary)
        if !summary.isEmpty { return summary }
        return canonicalDisplayText(target.rule)
    }

    private static func bestDistinguishingRawDetail(
        target: HelperHandoffTargetDTO,
        sameNamePeers: [HelperHandoffTargetDTO]
    ) -> String {
        let primary = primaryTargetDetail(target)
        let primaryKey = normalizeComparable(primary)
        let primaryCollides = primaryKey.isEmpty || sameNamePeers.contains {
            normalizeComparable(primaryTargetDetail($0)) == primaryKey
        }
        if !primaryCollides { return primary }
        for fallback in [canonicalDisplayText(target.summary), canonicalDisplayText(target.rule)] {
            let fallbackKey = normalizeComparable(fallback)
            if !fallbackKey.isEmpty && fallbackKey != primaryKey {
                return fallback
            }
        }
        return primary
    }

    private static func distinguishingTargetExcerpt(
        target: HelperHandoffTargetDTO,
        sameNamePeers: [HelperHandoffTargetDTO],
        maxUnits: Int = excerptMaxDisplayUnits
    ) -> String {
        let raw = bestDistinguishingRawDetail(target: target, sameNamePeers: sameNamePeers)
        guard !raw.isEmpty else { return "" }
        let rawKey = normalizeComparable(raw)
        let graphemes = raw.map { String($0) }
        if displayUnitsOf(graphemes, from: 0, to: graphemes.count) <= maxUnits {
            return raw
        }

        let peerTexts = sameNamePeers
            .map { peer in
                bestDistinguishingRawDetail(
                    target: peer,
                    sameNamePeers: [target] + sameNamePeers.filter { $0.helperId != peer.helperId }
                )
            }
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && normalizeComparable($0) != rawKey }

        if peerTexts.isEmpty {
            return takeHeadWithinUnits(graphemes, maxUnits: maxUnits)
        }

        let peerGraphemes = peerTexts.map { $0.map { String($0) } }
        let maxLcp = peerGraphemes.map { commonPrefixGraphemesIgnoreCase(graphemes, $0) }.max() ?? 0
        let prefixUnits = displayUnitsOf(graphemes, from: 0, to: maxLcp)
        if prefixUnits <= maxUnits / 3 {
            return takeHeadWithinUnits(graphemes, maxUnits: maxUnits)
        }

        let tailBudget = max(4, maxUnits - 1)
        let tailUnits = displayUnitsOf(graphemes, from: maxLcp, to: graphemes.count)
        if tailUnits <= tailBudget {
            let startIdx = stepBackWithinUnits(graphemes, endIdx: graphemes.count, maxUnits: tailBudget)
            let trimmed = trimLeadingClausePunctuation(graphemes, startIdx: startIdx, maxIdx: maxLcp)
            return "\u{2026}" + graphemes[trimmed..<graphemes.count].joined()
        }

        let innerBudget = max(4, maxUnits - 2)
        let leadInBudget = min(8, max(4, innerBudget / 4))
        let rawStart = stepBackWithinUnits(graphemes, endIdx: maxLcp, maxUnits: leadInBudget)
        let startIdx = trimLeadingClausePunctuation(graphemes, startIdx: rawStart, maxIdx: maxLcp)
        let endIdx = stepForwardWithinUnits(graphemes, startIdx: startIdx, maxUnits: innerBudget)
        let core = graphemes[startIdx..<endIdx].joined().replacingOccurrences(
            of: #"\s+$"#,
            with: "",
            options: .regularExpression
        )
        let prefix = startIdx > 0 ? "\u{2026}" : ""
        let suffix = endIdx < graphemes.count ? "\u{2026}" : ""
        return prefix + core + suffix
    }

    private static func graphemeDisplayUnits(_ grapheme: String) -> Int {
        guard let firstScalar = grapheme.unicodeScalars.first else { return 0 }
        let cp = firstScalar.value
        if cp > 0xFFFF || grapheme.unicodeScalars.count > 1 { return 2 }
        if cp >= 0x2E80 { return 2 }
        return 1
    }

    private static func displayUnitsOf(_ graphemes: [String], from start: Int, to end: Int) -> Int {
        guard start < end else { return 0 }
        var total = 0
        for i in start..<end {
            total += graphemeDisplayUnits(graphemes[i])
        }
        return total
    }

    private static func takeHeadWithinUnits(_ graphemes: [String], maxUnits: Int) -> String {
        let budget = max(2, maxUnits - 1)
        let endIdx = stepForwardWithinUnits(graphemes, startIdx: 0, maxUnits: budget)
        let head = graphemes[0..<endIdx].joined().replacingOccurrences(
            of: #"\s+$"#,
            with: "",
            options: .regularExpression
        )
        return endIdx < graphemes.count ? "\(head)\u{2026}" : head
    }

    private static func stepForwardWithinUnits(_ graphemes: [String], startIdx: Int, maxUnits: Int) -> Int {
        var used = 0
        var idx = startIdx
        while idx < graphemes.count {
            let w = graphemeDisplayUnits(graphemes[idx])
            if used + w > maxUnits && idx > startIdx { break }
            used += w
            idx += 1
        }
        return idx
    }

    private static func stepBackWithinUnits(_ graphemes: [String], endIdx: Int, maxUnits: Int) -> Int {
        var used = 0
        var idx = endIdx
        while idx > 0 {
            let w = graphemeDisplayUnits(graphemes[idx - 1])
            if used + w > maxUnits && idx < endIdx { break }
            used += w
            idx -= 1
        }
        return idx
    }

    private static func trimLeadingClausePunctuation(
        _ graphemes: [String],
        startIdx: Int,
        maxIdx: Int
    ) -> Int {
        var idx = startIdx
        while idx < maxIdx && idx < graphemes.count && leadingTrimTokens.contains(graphemes[idx]) {
            idx += 1
        }
        return idx
    }

    private static func commonPrefixGraphemesIgnoreCase(_ a: [String], _ b: [String]) -> Int {
        let limit = min(a.count, b.count)
        var i = 0
        while i < limit && a[i].lowercased() == b[i].lowercased() {
            i += 1
        }
        return i
    }

    private static func collapseWhitespace(_ text: String) -> String {
        text.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
    }

    private static func canonicalDisplayText(_ text: String) -> String {
        let collapsed = collapseWhitespace(text)
        guard !collapsed.isEmpty else { return "" }
        return collapsed.precomposedStringWithCanonicalMapping
    }

    private static func normalizeComparable(_ text: String) -> String {
        canonicalDisplayText(text).lowercased()
    }

    private static func formatReadableTimestamp(_ iso: String) -> String {
        let raw = iso.trimmingCharacters(in: .whitespacesAndNewlines)
        guard raw.count >= 16 else { return "" }
        let chars = Array(raw)
        let datePart = String(chars[5..<10])
        let timePart = String(chars[11..<16])
        return "\(datePart) \(timePart)"
    }

    private static func matchesRegex(_ text: String, pattern: String) -> Bool {
        text.range(of: pattern, options: .regularExpression) != nil
    }
}

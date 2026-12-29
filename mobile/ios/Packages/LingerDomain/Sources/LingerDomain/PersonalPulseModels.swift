import Foundation
import LingerCoreBridge
import LingerDesignSystem

public enum PersonalPulseCategoryFilter: String, CaseIterable, Hashable, Sendable, Identifiable {
    case all = "all"
    case needsYou = "needs_you"
    case goalProof = "goal_proof"
    case agentWork = "agent_work"
    case reflections = "reflections"

    public var id: String { rawValue }

    public var titleKey: String {
        switch self {
        case .all: return "pulse_filter_all"
        case .needsYou: return "pulse_filter_needs_you"
        case .goalProof: return "pulse_filter_goals"
        case .agentWork: return "pulse_filter_assistant"
        case .reflections: return "pulse_filter_notes"
        }
    }
}

public enum PersonalPulseFeedbackKind: String, Hashable, Sendable {
    case gotIt = "acknowledge"
    case snooze8h = "follow_up_later"
    case saveToPocket = "keep_note"
    case lessLikeThis = "stay_silent"
}

public struct PersonalPulseUndoBanner: Equatable, Sendable {
    public let moment: PersonalMomentItemDTO
    public let action: PersonalPulseFeedbackKind
    public let fromOverflow: Bool
    public let messageKey: String
    public let canUndo: Bool
    public let token: UUID
    public let committedAfterSeq: UInt64
    public let editionDate: String

    public init(
        moment: PersonalMomentItemDTO,
        action: PersonalPulseFeedbackKind,
        fromOverflow: Bool = false,
        messageKey: String,
        canUndo: Bool = true,
        token: UUID = UUID(),
        committedAfterSeq: UInt64 = 0,
        editionDate: String = ""
    ) {
        self.moment = moment
        self.action = action
        self.fromOverflow = fromOverflow
        self.messageKey = messageKey
        self.canUndo = canUndo
        self.token = token
        self.committedAfterSeq = committedAfterSeq
        self.editionDate = editionDate
    }
}

public struct PersonalPulsePreferencesPatch: Equatable, Sendable {
    public let focusPrompt: String?
    public let mutedTopics: [String]?
    public let autoNightlyEnabled: Bool?
    public let localMorningHour: Int?
    public let timezone: String?

    public init(
        focusPrompt: String? = nil,
        mutedTopics: [String]? = nil,
        autoNightlyEnabled: Bool? = nil,
        localMorningHour: Int? = nil,
        timezone: String? = nil
    ) {
        self.focusPrompt = focusPrompt
        self.mutedTopics = mutedTopics
        self.autoNightlyEnabled = autoNightlyEnabled
        self.localMorningHour = localMorningHour
        self.timezone = timezone
    }
}

/// Per-field dirty-tracked draft for the Brief Preferences sheet.
/// Untouched fields continuously sync from the latest live `PersonalPulseCurationDTO`,
/// and `toPatch()` emits ONLY user-dirtied fields so concurrent server updates (such as
/// newly added muted topics or server timezone) are never erased by a partial edit.
public struct PersonalPulsePreferencesDraft: Equatable, Sendable {
    public var hydrated: Bool
    public var focusPrompt: String
    public var mutedTopics: [String]
    public var autoNightlyEnabled: Bool
    public var localMorningHour: Int
    public var focusDirty: Bool
    public var mutedTopicsDirty: Bool
    public var autoNightlyDirty: Bool
    public var morningHourDirty: Bool

    public init(
        hydrated: Bool = false,
        focusPrompt: String = "",
        mutedTopics: [String] = [],
        autoNightlyEnabled: Bool = true,
        localMorningHour: Int = PersonalPulseValidation.defaultMorningHour,
        focusDirty: Bool = false,
        mutedTopicsDirty: Bool = false,
        autoNightlyDirty: Bool = false,
        morningHourDirty: Bool = false
    ) {
        self.hydrated = hydrated
        self.focusPrompt = focusPrompt
        self.mutedTopics = mutedTopics
        self.autoNightlyEnabled = autoNightlyEnabled
        self.localMorningHour = localMorningHour
        self.focusDirty = focusDirty
        self.mutedTopicsDirty = mutedTopicsDirty
        self.autoNightlyDirty = autoNightlyDirty
        self.morningHourDirty = morningHourDirty
    }

    public mutating func syncWithLive(_ curation: PersonalPulseCurationDTO) {
        hydrated = true
        if !focusDirty { focusPrompt = curation.focusPrompt }
        if !mutedTopicsDirty { mutedTopics = curation.mutedTopics }
        if !autoNightlyDirty { autoNightlyEnabled = curation.autoNightlyEnabled }
        if !morningHourDirty {
            localMorningHour = PersonalPulseValidation.clampMorningHour(curation.localMorningHour)
        }
    }

    public mutating func setFocusPrompt(_ value: String) {
        focusPrompt = value
        focusDirty = true
    }

    public mutating func setAutoNightly(_ value: Bool) {
        autoNightlyEnabled = value
        autoNightlyDirty = true
    }

    public mutating func setMorningHour(_ hour: Int) {
        localMorningHour = PersonalPulseValidation.clampMorningHour(hour)
        morningHourDirty = true
    }

    public mutating func unmuteTopic(_ topic: String) {
        mutedTopics.removeAll { $0 == topic }
        mutedTopicsDirty = true
    }

    public func toPatch() -> PersonalPulsePreferencesPatch {
        PersonalPulsePreferencesPatch(
            focusPrompt: focusDirty ? focusPrompt : nil,
            mutedTopics: mutedTopicsDirty ? mutedTopics : nil,
            autoNightlyEnabled: autoNightlyDirty ? autoNightlyEnabled : nil,
            localMorningHour: morningHourDirty ? localMorningHour : nil
        )
    }
}

public enum PersonalPulseValidation {
    public static let focusPromptMaxCodePoints = 400
    public static let ideaTitleMaxCodePoints = 140
    public static let ideaSummaryMaxCodePoints = 600
    public static let defaultMorningHour = 7
    public static let snoozeHoursDefault = 8
    public static let morningHourChoices: [Int] = [5, 6, 7, 8, 9, 10, 11, 12, 18, 21]

    public static func countCodePoints(_ text: String) -> Int {
        text.unicodeScalars.count
    }

    public static func matchesCategory(_ moment: PersonalMomentItemDTO, filter: PersonalPulseCategoryFilter) -> Bool {
        filter == .all || moment.category == filter.rawValue
    }

    public static func clampMorningHour(_ hour: Int) -> Int {
        min(23, max(0, hour))
    }

    public static func formatMorningHour(_ hour: Int) -> String {
        let clamped = clampMorningHour(hour)
        return String(format: "%02d:00", clamped)
    }

    public static func normalizeMutedTopics(_ topics: [String]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for raw in topics {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            let key = trimmed.lowercased()
            if seen.insert(key).inserted {
                out.append(trimmed)
                if out.count >= 32 { break }
            }
        }
        return out
    }

    public static func slotTitleKey(for slot: String?) -> String {
        switch (slot ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "midday": return "pulse_slot_midday"
        case "evening": return "pulse_slot_evening"
        case "late": return "pulse_slot_late"
        default: return "pulse_slot_morning"
        }
    }

    /// Maps errors strictly from structured CoreBridge error codes + localized fallback.
    /// Raw backend prose is never inspected or surfaced to UI.
    public static func safeErrorMessage(
        code: String?,
        fallbackKey: String,
        language: AppLanguagePreference
    ) -> String {
        let normalizedCode = (code ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        switch normalizedCode {
        case "UNAUTHORIZED", "FORBIDDEN", "INVALID_TOKEN":
            return TownL10n.string("offline_workspace_banner_detail_auth_required", language: language)
        case "TIMEOUT", "DEADLINE_EXCEEDED", "REQUEST_TIMEOUT":
            return TownL10n.string("offline_workspace_banner_detail_timeout", language: language)
        case "NOT_CONNECTED", "HOST_OFFLINE", "OFFLINE", "NETWORK_UNAVAILABLE", "NO_INTERNET":
            return TownL10n.string("offline_workspace_banner_detail_network_offline", language: language)
        case "TLS_MISMATCH", "SPKI_MISMATCH", "TLS_ERROR":
            return TownL10n.string("offline_workspace_banner_detail_tls_error", language: language)
        case "DNS_UNREACHABLE":
            return TownL10n.string("offline_workspace_banner_detail_dns_unreachable", language: language)
        case "CONNECTION_REFUSED":
            return TownL10n.string("offline_workspace_banner_detail_connection_refused", language: language)
        case "RELAY_DISCONNECTED":
            return TownL10n.string("offline_workspace_banner_detail_relay_disconnected", language: language)
        default:
            return TownL10n.string(fallbackKey, language: language)
        }
    }
}

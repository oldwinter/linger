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

    public init(
        moment: PersonalMomentItemDTO,
        action: PersonalPulseFeedbackKind,
        fromOverflow: Bool = false,
        messageKey: String
    ) {
        self.moment = moment
        self.action = action
        self.fromOverflow = fromOverflow
        self.messageKey = messageKey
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

    /// Strictly allowlisted error resolver so untrusted CoreBridge or network messages
    /// (tokens, JSON payloads, URLs, IP addresses, or stack traces) never leak into UI.
    public static func safeErrorMessage(
        code: String?,
        rawMessage: String?,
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
        case "TLS_MISMATCH", "SPKI_MISMATCH":
            return TownL10n.string("offline_workspace_banner_detail_tls_error", language: language)
        default:
            break
        }

        let trimmedRaw = (rawMessage ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmedRaw.lowercased()
        let containsUnsafeStructure = trimmedRaw.contains("{")
            || trimmedRaw.contains("}")
            || trimmedRaw.contains("://")
            || lower.contains("bearer ")
            || lower.contains("token=")
            || lower.contains("secret=")
            || lower.contains("password")

        if !containsUnsafeStructure {
            if lower.contains("401") || lower.contains("403") || lower.contains("unauthorized") {
                return TownL10n.string("offline_workspace_banner_detail_auth_required", language: language)
            }
            if lower.contains("timed out") || lower.contains("timeout") || lower.contains("deadline exceeded") {
                return TownL10n.string("offline_workspace_banner_detail_timeout", language: language)
            }
            if lower.contains("offline") || lower.contains("network unavailable") || lower.contains("no internet") {
                return TownL10n.string("offline_workspace_banner_detail_network_offline", language: language)
            }
        }

        return TownL10n.string(fallbackKey, language: language)
    }
}

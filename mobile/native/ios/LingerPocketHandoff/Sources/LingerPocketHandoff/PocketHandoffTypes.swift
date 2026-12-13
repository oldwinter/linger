import Foundation

/// High-level studio agent execution states matching Relay's APNs Live Activity contract.
public enum StudioAgentState: String, Codable, Sendable, CaseIterable, Hashable {
    case idle
    case working
    case lookAround = "look_around"
    case needsYou = "needs_you"
    case error
    case waitingQuota = "waiting_quota"
    case done

    /// Concise status text suitable for Lock Screen and Dynamic Island badges.
    public var shortStatusLabel: String {
        switch self {
        case .idle:
            return "Idle"
        case .working:
            return "Working"
        case .lookAround:
            return "Checking"
        case .needsYou:
            return "Needs you"
        case .error:
            return "Error"
        case .waitingQuota:
            return "Quota"
        case .done:
            return "Done"
        }
    }

    /// SF Symbol icon representing this agent state in compact and minimal slots.
    public var systemSymbolName: String {
        switch self {
        case .idle:
            return "moon.zzz"
        case .working:
            return "bolt.fill"
        case .lookAround:
            return "eye.fill"
        case .needsYou:
            return "exclamationmark.bubble.fill"
        case .error:
            return "exclamationmark.triangle.fill"
        case .waitingQuota:
            return "hourglass"
        case .done:
            return "checkmark.circle.fill"
        }
    }
}

/// Risk classification carried in zero-secret Live Activity updates.
public enum PocketRiskTier: String, Codable, Sendable, CaseIterable, Hashable {
    case none
    case low
    case medium
    case high

    /// Only low-risk actions may expose a quick lock-screen approval affordance.
    /// High-risk decisions strictly forbid inline lock-screen approval and must
    /// open the main app for full diff review and Face ID biometric confirmation.
    public var allowsInlineLockScreenApproval: Bool {
        self == .low
    }

    /// High-risk decisions require inspecting the full diff in the main app.
    public var requiresFullDiffReview: Bool {
        self == .high
    }

    /// Action CTA label shown on the Lock Screen and Expanded Dynamic Island.
    public var lockScreenActionTitle: String {
        switch self {
        case .none:
            return "Open"
        case .low:
            return "Review / Approve"
        case .medium:
            return "Review"
        case .high:
            return "Inspect Diff"
        }
    }

    /// Short pill caption identifying the decision risk tier.
    public var badgeLabel: String {
        switch self {
        case .none:
            return "Live"
        case .low:
            return "Low"
        case .medium:
            return "Medium"
        case .high:
            return "High Risk"
        }
    }
}

/// Opaque correlation handle routed through APNs without leaking prompts, diffs, or secrets.
public struct PocketHandoffHandle: Codable, Hashable, Sendable {
    public let hostId: String
    public let roomId: String
    public let eventId: String
    public let decisionId: String?

    enum CodingKeys: String, CodingKey {
        case hostId = "host_id"
        case roomId = "room_id"
        case eventId = "event_id"
        case decisionId = "decision_id"
    }

    public init(
        hostId: String,
        roomId: String,
        eventId: String,
        decisionId: String? = nil
    ) {
        self.hostId = hostId
        self.roomId = roomId
        self.eventId = eventId
        self.decisionId = decisionId
    }
}

/// Static Live Activity attributes transmitted during APNs push-to-start or local start.
public struct PocketHandoffAttributesPayload: Codable, Hashable, Sendable {
    /// Exact `attributes-type` string sent by Relay in APNs push-to-start payloads.
    public static let attributesTypeName = "PocketHandoffActivityAttributes"

    public let hostId: String
    public let hostName: String?

    enum CodingKeys: String, CodingKey {
        case hostId = "host_id"
        case hostName = "host_name"
    }

    public init(hostId: String, hostName: String? = nil) {
        self.hostId = hostId
        self.hostName = hostName
    }
}

/// Zero-secret dynamic `content-state` payload matching Relay's APNs `liveactivity` contract.
public struct PocketHandoffContentState: Codable, Hashable, Sendable {
    public let activeCount: Int
    public let primaryAgentLabel: String
    public let primaryAvatarKey: String
    public let state: StudioAgentState
    public let progressCurrent: Int
    public let progressTotal: Int
    public let needsYouCount: Int
    public let riskTier: PocketRiskTier
    public let handle: PocketHandoffHandle

    enum CodingKeys: String, CodingKey {
        case activeCount = "active_count"
        case primaryAgentLabel = "primary_agent_label"
        case primaryAvatarKey = "primary_avatar_key"
        case state
        case progressCurrent = "progress_current"
        case progressTotal = "progress_total"
        case needsYouCount = "needs_you_count"
        case riskTier = "risk_tier"
        case handle
    }

    public init(
        activeCount: Int,
        primaryAgentLabel: String,
        primaryAvatarKey: String,
        state: StudioAgentState,
        progressCurrent: Int,
        progressTotal: Int,
        needsYouCount: Int,
        riskTier: PocketRiskTier,
        handle: PocketHandoffHandle
    ) {
        self.activeCount = activeCount
        self.primaryAgentLabel = primaryAgentLabel
        self.primaryAvatarKey = primaryAvatarKey
        self.state = state
        self.progressCurrent = progressCurrent
        self.progressTotal = progressTotal
        self.needsYouCount = needsYouCount
        self.riskTier = riskTier
        self.handle = handle
    }

    /// True when at least one agent task is active or waiting for user input.
    /// Idle Mac lock transitions do not start a Live Activity.
    public var isActiveForHandoff: Bool {
        activeCount > 0 || needsYouCount > 0
    }

    /// Strips ASCII control characters and newlines, trims surrounding whitespace,
    /// and caps the display label at 32 characters.
    public var sanitizedAgentLabel: String {
        var cleaned = String.UnicodeScalarView()
        cleaned.reserveCapacity(primaryAgentLabel.unicodeScalars.count)
        for scalar in primaryAgentLabel.unicodeScalars {
            let value = scalar.value
            // Drop ASCII C0 controls (0x00...0x1F), DEL (0x7F), and Unicode line/paragraph separators.
            if value < 0x20 || value == 0x7F || value == 0x2028 || value == 0x2029 {
                continue
            }
            cleaned.append(scalar)
        }
        let trimmed = String(cleaned).trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count <= 32 {
            return trimmed
        }
        return String(trimmed.prefix(32))
    }

    /// Clamped progress ratio in `0.0...1.0` when `progressTotal > 0`, otherwise `nil`.
    public var progressFraction: Double? {
        guard progressTotal > 0 else {
            return nil
        }
        let raw = Double(progressCurrent) / Double(progressTotal)
        return min(max(raw, 0.0), 1.0)
    }

    /// Builds a concise single-line headline guaranteed to be at most `maxCharacters`
    /// characters (default 18 for Dynamic Island / Lock Screen readability).
    public func compactPrimaryLine(maxCharacters: Int = 18) -> String {
        guard maxCharacters > 0 else {
            return ""
        }

        let agent = sanitizedAgentLabel.isEmpty ? "LingerX" : sanitizedAgentLabel
        let candidate: String
        if progressTotal > 0 {
            let clampedCurrent = min(max(0, progressCurrent), progressTotal)
            candidate = "\(agent) \(clampedCurrent)/\(progressTotal)"
        } else if needsYouCount > 0 || state == .needsYou {
            candidate = "\(agent) \u{00B7} Needs you"
        } else if state == .error {
            candidate = "\(agent) \u{00B7} Error"
        } else if state == .waitingQuota {
            candidate = "\(agent) \u{00B7} Quota"
        } else if state == .done {
            candidate = "\(agent) \u{00B7} Done"
        } else {
            candidate = agent
        }

        return Self.truncate(candidate, maxCharacters: maxCharacters)
    }

    /// Builds a safe, percent-encoded `lingerx://` deep link for tapping the Live Activity.
    public func deepLinkURL() -> URL {
        if let safeDecision = Self.sanitizedDecisionID(handle.decisionId) {
            return Self.buildDeepLink(
                host: "approval",
                pathSegment: safeDecision,
                queryItems: [
                    ("room_id", handle.roomId),
                    ("host_id", handle.hostId),
                    ("event_id", handle.eventId),
                ]
            )
        }

        if needsYouCount > 0 || state == .needsYou {
            return Self.buildDeepLink(
                host: "approval",
                pathSegment: nil,
                queryItems: [
                    ("room_id", handle.roomId),
                    ("host_id", handle.hostId),
                    ("event_id", handle.eventId),
                ]
            )
        }

        let trimmedRoom = Self.stripControlCharacters(handle.roomId)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedRoom.isEmpty && trimmedRoom.lowercased() != "handoff" {
            return Self.buildDeepLink(
                host: "room",
                pathSegment: trimmedRoom,
                queryItems: [
                    ("host_id", handle.hostId),
                ]
            )
        }

        return Self.buildDeepLink(
            host: "talk",
            pathSegment: nil,
            queryItems: [
                ("host_id", handle.hostId),
            ]
        )
    }

    private static func truncate(_ text: String, maxCharacters: Int) -> String {
        guard text.count > maxCharacters else {
            return text
        }
        if maxCharacters <= 3 {
            return String(text.prefix(maxCharacters))
        }
        let bodyLimit = maxCharacters - 3
        let rawPrefix = String(text.prefix(bodyLimit))
        let trimmedPrefix = rawPrefix.replacingOccurrences(
            of: "[\\s\\u{00B7}]+$",
            with: "",
            options: .regularExpression
        )
        let prefix = trimmedPrefix.isEmpty ? rawPrefix : trimmedPrefix
        return "\(prefix)..."
    }

    private static func sanitizedDecisionID(_ raw: String?) -> String? {
        guard let raw else {
            return nil
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return nil
        }
        for scalar in trimmed.unicodeScalars {
            let v = scalar.value
            let isUpper = v >= 0x41 && v <= 0x5A
            let isLower = v >= 0x61 && v <= 0x7A
            let isDigit = v >= 0x30 && v <= 0x39
            let isAllowedPunct = v == 0x5F || v == 0x2D // '_' or '-'
            if !(isUpper || isLower || isDigit || isAllowedPunct) {
                return nil
            }
        }
        return trimmed
    }

    private static func stripControlCharacters(_ raw: String) -> String {
        String(
            String.UnicodeScalarView(
                raw.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F }
            )
        )
    }

    /// RFC 3986 unreserved characters: A-Z, a-z, 0-9, '-', '_', '.', '~'.
    private static let rfc3986Unreserved: CharacterSet = {
        var set = CharacterSet()
        set.insert(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")
        return set
    }()

    static func percentEncodeComponent(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: rfc3986Unreserved) ?? ""
    }

    private static func buildDeepLink(
        host: String,
        pathSegment: String?,
        queryItems: [(String, String)]
    ) -> URL {
        var components = URLComponents()
        components.scheme = "lingerx"
        components.host = host
        if let pathSegment, !pathSegment.isEmpty {
            components.percentEncodedPath = "/\(percentEncodeComponent(pathSegment))"
        }
        if !queryItems.isEmpty {
            components.percentEncodedQueryItems = queryItems.map { name, value in
                URLQueryItem(
                    name: percentEncodeComponent(name),
                    value: percentEncodeComponent(value)
                )
            }
        }
        return components.url ?? URL(string: "lingerx://talk")!
    }
}

/// Novice-facing Helper purpose values matching TeamHub OpenAPI HelperPurpose.
public enum HelperPurposeKind: String, Codable, Sendable, CaseIterable, Hashable {
    case oneTimeGoal = "one_time_goal"
    case ongoingHelp = "ongoing_help"
    case onDemandQa = "on_demand_qa"
}

/// Builds validated `lingerx://helpers` and `lingerx://helper/<id>` deep links
/// for iOS Widgets, Live Activities, and App Intents.
public enum HelperDeepLinkBuilder {
    public static func helpersURL(hostId: String? = nil) -> URL {
        var components = URLComponents()
        components.scheme = "lingerx"
        components.host = "helpers"
        if let safeHost = sanitizeID(hostId) {
            components.percentEncodedQueryItems = [
                URLQueryItem(
                    name: "host_id",
                    value: PocketHandoffContentState.percentEncodeComponent(safeHost)
                )
            ]
        }
        return components.url ?? URL(string: "lingerx://helpers")!
    }

    public static func helperURL(helperId: String, hostId: String? = nil) -> URL? {
        guard let safeId = sanitizeID(helperId) else {
            return nil
        }
        var components = URLComponents()
        components.scheme = "lingerx"
        components.host = "helper"
        components.percentEncodedPath = "/\(PocketHandoffContentState.percentEncodeComponent(safeId))"
        if let safeHost = sanitizeID(hostId) {
            components.percentEncodedQueryItems = [
                URLQueryItem(
                    name: "host_id",
                    value: PocketHandoffContentState.percentEncodeComponent(safeHost)
                )
            ]
        }
        return components.url
    }

    private static func sanitizeID(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 128 else { return nil }
        for scalar in trimmed.unicodeScalars {
            let v = scalar.value
            let ok = (v >= 0x41 && v <= 0x5A) ||
                (v >= 0x61 && v <= 0x7A) ||
                (v >= 0x30 && v <= 0x39) ||
                v == 0x5F || v == 0x2D
            if !ok { return nil }
        }
        return trimmed
    }
}

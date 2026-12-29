import Foundation
import LingerCoreBridge

public enum TargetComputerProblem: String, Sendable, Equatable {
    case offline
    case unavailable
    case checking
    case mismatch

    public var localizationKey: String {
        switch self {
        case .offline:
            return "chat_target_computer_notice_offline"
        case .unavailable:
            return "chat_target_computer_notice_unavailable"
        case .checking:
            return "chat_target_computer_notice_checking"
        case .mismatch:
            return "chat_target_computer_notice_mismatch"
        }
    }
}

public enum TargetComputerSwitchDecision: Sendable, Equatable {
    case noOp
    case applyImmediately
    case confirmBindings
}

/// Captures the initiating room and workspace lease identity for a pending
/// binding-review target-computer switch confirmation so a workspace or room
/// switch can never mutate a different workspace.
public struct PendingTargetComputerSwitch: Sendable, Equatable {
    public let roomId: String
    public let nextComputerId: String?
    public let workspaceId: UUID?
    public let workspaceEpoch: UInt64

    public init(
        roomId: String,
        nextComputerId: String?,
        workspaceId: UUID?,
        workspaceEpoch: UInt64
    ) {
        self.roomId = roomId
        self.nextComputerId = nextComputerId
        self.workspaceId = workspaceId
        self.workspaceEpoch = workspaceEpoch
    }

    public func matches(
        roomId currentRoomId: String,
        workspaceId currentWorkspaceId: UUID?,
        workspaceEpoch currentWorkspaceEpoch: UInt64
    ) -> Bool {
        roomId == currentRoomId
            && workspaceId != nil
            && workspaceId == currentWorkspaceId
            && workspaceEpoch == currentWorkspaceEpoch
    }
}

/// Pure, Swift 6 Sendable domain guard implementing paired-computer target
/// disambiguation, offline draft retention, and binding-review confirmation.
public enum TargetComputerGuard: Sendable {
    public static let codeOffline = "TARGET_COMPUTER_OFFLINE"
    public static let codeUnavailable = "TARGET_COMPUTER_UNAVAILABLE"
    public static let codeMismatch = "TARGET_COMPUTER_MISMATCH"

    private static let localPathRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"(?:^|[\s`"'(])(?:file://|[a-z]:[\\/]|\\\\|~/|/[^/\s]+/)"#,
        options: [.caseInsensitive]
    )

    public static func isTargetComputerErrorCode(_ code: String?) -> Bool {
        guard let code else { return false }
        let norm = code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        return norm == codeOffline || norm == codeUnavailable || norm == codeMismatch
    }

    public static func isAvailable(_ computer: TargetComputerOptionDTO) -> Bool {
        computer.status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "online"
            && !computer.upgradeRequired
    }

    /// Scalar-safe suffix disambiguator matching Web `shortId(id, computers)`.
    public static func shortId(_ id: String, computers: [TargetComputerOptionDTO]) -> String {
        let cleanId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return "" }
        let scalars = Array(cleanId.unicodeScalars)
        var size = min(8, scalars.count)
        while size < scalars.count {
            let suffix = String(String.UnicodeScalarView(scalars.suffix(size)))
            let collides = computers.contains { other in
                let otherId = other.computerId.trimmingCharacters(in: .whitespacesAndNewlines)
                return !otherId.isEmpty && otherId != cleanId && otherId.hasSuffix(suffix)
            }
            if !collides { break }
            size += 1
        }
        return String(String.UnicodeScalarView(scalars.suffix(size)))
    }

    public static func hasDuplicateDisplayName(
        _ computer: TargetComputerOptionDTO,
        in computers: [TargetComputerOptionDTO]
    ) -> Bool {
        let name = computer.displayName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !name.isEmpty else { return false }
        var matches = 0
        for item in computers {
            if item.displayName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == name {
                matches += 1
                if matches >= 2 { return true }
            }
        }
        return false
    }

    public static func disambiguatedLabel(
        for computer: TargetComputerOptionDTO,
        in computers: [TargetComputerOptionDTO]
    ) -> String {
        let name = computer.displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        let short = shortId(computer.computerId, computers: computers)
        if name.isEmpty { return short }
        if hasDuplicateDisplayName(computer, in: computers), !short.isEmpty {
            return "\(name) \u{00B7} \(short)"
        }
        return name
    }

    public static func messageComputerLabel(
        id: String,
        displayName: String?,
        fallbackComputerWord: String,
        computers: [TargetComputerOptionDTO] = []
    ) -> String {
        let cleanId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanName = displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !cleanName.isEmpty {
            let short = shortId(cleanId, computers: computers)
            return short.isEmpty ? cleanName : "\(cleanName) \u{00B7} \(short)"
        }
        let trimmedWord = fallbackComputerWord.trimmingCharacters(in: .whitespacesAndNewlines)
        let word = trimmedWord.isEmpty ? "Computer" : trimmedWord
        return cleanId.isEmpty ? word : "\(word) \u{00B7} \(cleanId)"
    }

    public static func shouldShowSelector(
        room: RoomListItemDTO?,
        mentionableMembers: [ActorRefDTO],
        targetComputerId: String?,
        computers: [TargetComputerOptionDTO]
    ) -> Bool {
        let pinned = !(targetComputerId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        if pinned { return true }
        guard !computers.isEmpty else { return false }
        if room?.directPeer?.kind.lowercased() == "agent" { return true }
        if room?.memberPreview.contains(where: { $0.kind.lowercased() == "agent" }) == true { return true }
        return mentionableMembers.contains(where: { $0.kind.lowercased() == "agent" })
    }

    /// Literal syntax check matching Web `hasComputerBindings`: detects attached
    /// files, staged quotes/replies, or local-path syntax without ever probing the
    /// host or device filesystem.
    public static func hasComputerBindings(
        draftBody: String,
        hasFiles: Bool,
        hasReplyOrQuotes: Bool
    ) -> Bool {
        if hasFiles || hasReplyOrQuotes { return true }
        guard !draftBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let regex = localPathRegex
        else {
            return false
        }
        let range = NSRange(draftBody.startIndex ..< draftBody.endIndex, in: draftBody)
        return regex.firstMatch(in: draftBody, options: [], range: range) != nil
    }

    public static func evaluateTargetProblem(
        targetComputerId: String?,
        computers: [TargetComputerOptionDTO],
        computersLoaded: Bool,
        serverErrorCode: String? = nil
    ) -> TargetComputerProblem? {
        let cleanId = targetComputerId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !cleanId.isEmpty else { return nil }
        let normErr = serverErrorCode?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() ?? ""
        if normErr == codeMismatch { return .mismatch }
        if !computersLoaded && computers.isEmpty {
            switch normErr {
            case codeOffline:
                return .offline
            case codeUnavailable:
                return .unavailable
            default:
                return .checking
            }
        }
        guard let selected = computers.first(where: {
            $0.computerId.trimmingCharacters(in: .whitespacesAndNewlines) == cleanId
        }) else {
            return .unavailable
        }
        if !isAvailable(selected) {
            return .offline
        }
        switch normErr {
        case codeOffline:
            return .offline
        case codeUnavailable:
            return .unavailable
        case codeMismatch:
            return .mismatch
        default:
            return nil
        }
    }

    public static func decideTargetSwitch(
        currentTargetId: String?,
        nextTargetId: String?,
        draftBody: String,
        hasFiles: Bool,
        hasReplyOrQuotes: Bool
    ) -> TargetComputerSwitchDecision {
        let cur = currentTargetId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let next = nextTargetId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if cur == next { return .noOp }
        if !cur.isEmpty && hasComputerBindings(
            draftBody: draftBody,
            hasFiles: hasFiles,
            hasReplyOrQuotes: hasReplyOrQuotes
        ) {
            return .confirmBindings
        }
        return .applyImmediately
    }

    public static func errorCode(for problem: TargetComputerProblem) -> String {
        switch problem {
        case .offline:
            return codeOffline
        case .unavailable, .checking:
            return codeUnavailable
        case .mismatch:
            return codeMismatch
        }
    }

    public static func demoDefaultComputers() -> [TargetComputerOptionDTO] {
        let raw = [
            TargetComputerOptionDTO(
                computerId: "comp_macbook_a1b2c3d4",
                displayName: "MacBook Pro",
                status: "online",
                upgradeRequired: false,
                available: true,
                platform: "darwin"
            ),
            TargetComputerOptionDTO(
                computerId: "comp_macbook_e5f60718",
                displayName: "MacBook Pro",
                status: "offline",
                upgradeRequired: false,
                available: false,
                platform: "darwin"
            ),
        ]
        return raw.map { item in
            TargetComputerOptionDTO(
                computerId: item.computerId,
                displayName: item.displayName,
                shortId: shortId(item.computerId, computers: raw),
                disambiguatedLabel: disambiguatedLabel(for: item, in: raw),
                hasDuplicateName: hasDuplicateDisplayName(item, in: raw),
                status: item.status,
                upgradeRequired: item.upgradeRequired,
                available: item.available,
                platform: item.platform
            )
        }
    }
}

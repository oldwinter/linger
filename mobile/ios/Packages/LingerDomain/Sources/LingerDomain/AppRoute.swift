import Foundation
import LingerDesignSystem

public enum RootTab: Int, CaseIterable, Codable, Sendable, Identifiable {
    case rooms = 0
    case live = 1
    case work = 2
    case library = 3
    case more = 4

    public var id: Int { rawValue }

    /// Scheme A Graphite Workbench primary bottom-bar tabs (Messages, Live, Library, More).
    /// Work remains reachable from More and deep links, matching Android `visibleDestinations`.
    public static func visibleBottomTabs(simpleMode: Bool, active: RootTab) -> [RootTab] {
        let baseOrder: [RootTab] = [.rooms, .live, .library, .more]
        return baseOrder.filter { tab in
            if tab == active { return true }
            if tab == .rooms || tab == .more { return true }
            return !simpleMode
        }
    }

    public var icon: TownIconName {
        switch self {
        case .rooms: return .townRooms
        case .live: return .townLive
        case .work: return .townWork
        case .library: return .townLibrary
        case .more: return .townMore
        }
    }

    public func title(language: AppLanguagePreference, simpleMode: Bool) -> String {
        switch self {
        case .rooms:
            return TownL10n.string(simpleMode ? "mode_chats" : "rooms_title", language: language)
        case .live:
            return TownL10n.string("tab_live", language: language)
        case .work:
            return TownL10n.string("tab_work", language: language)
        case .library:
            return TownL10n.string("tab_library", language: language)
        case .more:
            return TownL10n.string("tab_more", language: language)
        }
    }
}

public enum DeepLinkDestination: Equatable, Sendable {
    case none
    case pair
    case approvals
    case room(String)
    case helpers
    case helper(String)
}

/// Fast client-side destination extraction matching Android `DeepLinkRoutes`.
/// Full URI validation remains owned by Go `corebridge` (`lifecycle.openUrl`).
public enum DeepLinkRoutes {
    public static func resolve(_ uri: String) -> DeepLinkDestination {
        let trimmed = uri.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        let prefix: String
        if lower.hasPrefix("lingerx://") {
            prefix = "lingerx://"
        } else if lower.hasPrefix("linger://") {
            prefix = "linger://"
        } else {
            return .none
        }

        let rest = String(trimmed.dropFirst(prefix.count))
        let pathOnly = rest
            .split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? rest
        let noFrag = pathOnly
            .split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? pathOnly
        let segments = noFrag.split(separator: "/").map(String.init).filter { !$0.isEmpty }
        guard let head = segments.first?.lowercased() else { return .none }

        switch head {
        case "pair":
            return .pair
        case "approval", "approvals":
            return .approvals
        case "room":
            guard segments.count >= 2, !segments[1].isEmpty else { return .none }
            return .room(segments[1])
        case "helpers":
            return .helpers
        case "helper":
            guard segments.count >= 2, !segments[1].isEmpty else { return .none }
            return .helper(segments[1])
        default:
            return .none
        }
    }
}

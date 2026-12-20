import Foundation
import LingerDesignSystem

public enum Wave1ShowcaseSection: String, Sendable {
    case none
    case avatars
    case designSystem
    case coreHealth
}

public enum Wave2DebugDestination: String, Equatable, Sendable {
    case none
    case connect
    case connectPin
    case connectManual
    case connectDirect
    case connectRelayCode
    case hostSwitcher
    case moreConnection
    case moreSettings
    case lockOverlay
    case pairConfirm
}

public enum Wave3DebugDestination: Equatable, Sendable {
    case none
    case roomsSearch(String)
    case roomsCreate
    case roomsOrganize
    case chat(roomId: String, focusMessageId: String? = nil)
    case chatLightbox(roomId: String)
    case chatActions(roomId: String, messageId: String)
    case chatRoutine(roomId: String, messageId: String)
    case chatInspector(roomId: String)
    case chatScrolledUp(roomId: String)
}

public enum Wave4DebugDestination: Equatable, Sendable {
    case none
    case weeklyDraft
    case weeklyDraftEdited
    case unknownOutcome
    case gallery
    case receipts
    case narrowActionStack
}

public struct LaunchConfiguration: Equatable, Sendable {
    public let demoMode: Bool
    public let initialTheme: AppThemePreference?
    public let initialLanguage: AppLanguagePreference?
    public let initialTab: RootTab
    public let initialMode: InterfaceMode?
    public let showcase: Wave1ShowcaseSection
    public let wave2Destination: Wave2DebugDestination
    public let wave3Destination: Wave3DebugDestination
    public let wave4Destination: Wave4DebugDestination
    public let initialDraft: String?
    public let simulateOffline: Bool
    public let simulateMultiHost: Bool
    public let startBiometricLocked: Bool
    public let autoplayDemo: Bool
    public let autoplayWave2: Bool
    public let autoplayWave3: Bool
    public let autoplayWave4: Bool

    public init(
        demoMode: Bool = false,
        initialTheme: AppThemePreference? = nil,
        initialLanguage: AppLanguagePreference? = nil,
        initialTab: RootTab = .rooms,
        initialMode: InterfaceMode? = nil,
        showcase: Wave1ShowcaseSection = .none,
        wave2Destination: Wave2DebugDestination = .none,
        wave3Destination: Wave3DebugDestination = .none,
        wave4Destination: Wave4DebugDestination = .none,
        initialDraft: String? = nil,
        simulateOffline: Bool = false,
        simulateMultiHost: Bool = false,
        startBiometricLocked: Bool = false,
        autoplayDemo: Bool = false,
        autoplayWave2: Bool = false,
        autoplayWave3: Bool = false,
        autoplayWave4: Bool = false
    ) {
        self.demoMode = demoMode
        self.initialTheme = initialTheme
        self.initialLanguage = initialLanguage
        self.initialTab = initialTab
        self.initialMode = initialMode
        self.showcase = showcase
        self.wave2Destination = wave2Destination
        self.wave3Destination = wave3Destination
        self.wave4Destination = wave4Destination
        self.initialDraft = initialDraft
        self.simulateOffline = simulateOffline
        self.simulateMultiHost = simulateMultiHost
        self.startBiometricLocked = startBiometricLocked
        self.autoplayDemo = autoplayDemo
        self.autoplayWave2 = autoplayWave2
        self.autoplayWave3 = autoplayWave3
        self.autoplayWave4 = autoplayWave4
    }

    public static func parse(arguments: [String] = ProcessInfo.processInfo.arguments) -> LaunchConfiguration {
        func value(after flag: String) -> String? {
            guard let idx = arguments.firstIndex(of: flag), idx + 1 < arguments.count else {
                return nil
            }
            return arguments[idx + 1]
        }

        // Cold-start parity (#620): release / default unpaired boot lands on Connect unless --demo is passed.
        let demoMode = arguments.contains("--demo")
        let theme = value(after: "--theme").flatMap(AppThemePreference.init(rawValue:))
        let language = value(after: "--locale").flatMap(AppLanguagePreference.init(rawValue:))
        let mode = value(after: "--mode").flatMap(InterfaceMode.init(rawValue:))

        let tab: RootTab
        switch value(after: "--tab")?.lowercased() {
        case "live": tab = .live
        case "work": tab = .work
        case "library": tab = .library
        case "more": tab = .more
        default: tab = .rooms
        }

        let showcase: Wave1ShowcaseSection
        switch value(after: "--showcase")?.lowercased() {
        case "avatars": showcase = .avatars
        case "design", "design-system": showcase = .designSystem
        case "health", "core": showcase = .coreHealth
        default: showcase = .none
        }

        let rawRoute = value(after: "--route") ?? ""
        let wave2Destination: Wave2DebugDestination
        switch rawRoute.lowercased() {
        case "connect": wave2Destination = .connect
        case "connect:pin": wave2Destination = .connectPin
        case "connect:manual": wave2Destination = .connectManual
        case "connect:direct": wave2Destination = .connectDirect
        case "connect:relay-code": wave2Destination = .connectRelayCode
        case "host-switcher": wave2Destination = .hostSwitcher
        case "more:connection": wave2Destination = .moreConnection
        case "more:settings": wave2Destination = .moreSettings
        case "lock": wave2Destination = .lockOverlay
        case "pair-confirm": wave2Destination = .pairConfirm
        default: wave2Destination = .none
        }

        let wave3Destination: Wave3DebugDestination
        let routeParts = rawRoute.split(separator: ":").map(String.init)
        switch routeParts.first?.lowercased() {
        case "rooms":
            switch routeParts.dropFirst().first?.lowercased() {
            case "create": wave3Destination = .roomsCreate
            case "organize": wave3Destination = .roomsOrganize
            case "search": wave3Destination = .roomsSearch(routeParts.dropFirst(2).joined(separator: ":"))
            default: wave3Destination = .none
            }
        case "chat":
            let roomId = routeParts.count >= 2 ? routeParts[1] : "room_acme"
            if routeParts.count >= 4 && routeParts[2].lowercased() == "focus" {
                wave3Destination = .chat(roomId: roomId, focusMessageId: routeParts[3])
            } else if routeParts.count >= 3 && routeParts[2].lowercased() == "lightbox" {
                wave3Destination = .chatLightbox(roomId: roomId)
            } else if routeParts.count >= 4 && routeParts[2].lowercased() == "actions" {
                wave3Destination = .chatActions(roomId: roomId, messageId: routeParts[3])
            } else if routeParts.count >= 4 && routeParts[2].lowercased() == "routine" {
                wave3Destination = .chatRoutine(roomId: roomId, messageId: routeParts[3])
            } else if routeParts.count >= 3 && routeParts[2].lowercased() == "inspector" {
                wave3Destination = .chatInspector(roomId: roomId)
            } else if routeParts.count >= 3 && routeParts[2].lowercased() == "scrolled" {
                wave3Destination = .chatScrolledUp(roomId: roomId)
            } else {
                wave3Destination = .chat(roomId: roomId, focusMessageId: nil)
            }
        default:
            wave3Destination = .none
        }

        let wave4Destination: Wave4DebugDestination
        switch rawRoute.lowercased() {
        case "decisions:weekly-draft": wave4Destination = .weeklyDraft
        case "decisions:weekly-draft-edited": wave4Destination = .weeklyDraftEdited
        case "decisions:unknown-outcome": wave4Destination = .unknownOutcome
        case "decisions:gallery": wave4Destination = .gallery
        case "decisions:receipts": wave4Destination = .receipts
        case "decisions:narrow": wave4Destination = .narrowActionStack
        default: wave4Destination = .none
        }

        return LaunchConfiguration(
            demoMode: demoMode,
            initialTheme: theme,
            initialLanguage: language,
            initialTab: tab,
            initialMode: mode,
            showcase: showcase,
            wave2Destination: wave2Destination,
            wave3Destination: wave3Destination,
            wave4Destination: wave4Destination,
            initialDraft: value(after: "--draft"),
            simulateOffline: arguments.contains("--offline"),
            simulateMultiHost: arguments.contains("--multi-host-demo"),
            startBiometricLocked: arguments.contains("--biometric-locked") || wave2Destination == .lockOverlay,
            autoplayDemo: arguments.contains("--autoplay-demo"),
            autoplayWave2: arguments.contains("--autoplay-wave2"),
            autoplayWave3: arguments.contains("--autoplay-wave3"),
            autoplayWave4: arguments.contains("--autoplay-wave4")
        )
    }
}

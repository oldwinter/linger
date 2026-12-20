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

public struct LaunchConfiguration: Equatable, Sendable {
    public let demoMode: Bool
    public let initialTheme: AppThemePreference?
    public let initialLanguage: AppLanguagePreference?
    public let initialTab: RootTab
    public let initialMode: InterfaceMode?
    public let showcase: Wave1ShowcaseSection
    public let wave2Destination: Wave2DebugDestination
    public let simulateOffline: Bool
    public let simulateMultiHost: Bool
    public let startBiometricLocked: Bool
    public let autoplayDemo: Bool
    public let autoplayWave2: Bool

    public init(
        demoMode: Bool = false,
        initialTheme: AppThemePreference? = nil,
        initialLanguage: AppLanguagePreference? = nil,
        initialTab: RootTab = .rooms,
        initialMode: InterfaceMode? = nil,
        showcase: Wave1ShowcaseSection = .none,
        wave2Destination: Wave2DebugDestination = .none,
        simulateOffline: Bool = false,
        simulateMultiHost: Bool = false,
        startBiometricLocked: Bool = false,
        autoplayDemo: Bool = false,
        autoplayWave2: Bool = false
    ) {
        self.demoMode = demoMode
        self.initialTheme = initialTheme
        self.initialLanguage = initialLanguage
        self.initialTab = initialTab
        self.initialMode = initialMode
        self.showcase = showcase
        self.wave2Destination = wave2Destination
        self.simulateOffline = simulateOffline
        self.simulateMultiHost = simulateMultiHost
        self.startBiometricLocked = startBiometricLocked
        self.autoplayDemo = autoplayDemo
        self.autoplayWave2 = autoplayWave2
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

        let wave2Destination: Wave2DebugDestination
        switch value(after: "--route")?.lowercased() {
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

        return LaunchConfiguration(
            demoMode: demoMode,
            initialTheme: theme,
            initialLanguage: language,
            initialTab: tab,
            initialMode: mode,
            showcase: showcase,
            wave2Destination: wave2Destination,
            simulateOffline: arguments.contains("--offline"),
            simulateMultiHost: arguments.contains("--multi-host-demo"),
            startBiometricLocked: arguments.contains("--biometric-locked") || wave2Destination == .lockOverlay,
            autoplayDemo: arguments.contains("--autoplay-demo"),
            autoplayWave2: arguments.contains("--autoplay-wave2")
        )
    }
}

import Foundation
import LingerDesignSystem

public enum Wave1ShowcaseSection: String, Sendable {
    case none
    case avatars
    case designSystem
    case coreHealth
}

public struct LaunchConfiguration: Equatable, Sendable {
    public let demoMode: Bool
    public let initialTheme: AppThemePreference?
    public let initialLanguage: AppLanguagePreference?
    public let initialTab: RootTab
    public let initialMode: InterfaceMode
    public let showcase: Wave1ShowcaseSection
    public let autoplayDemo: Bool

    public init(
        demoMode: Bool = true,
        initialTheme: AppThemePreference? = nil,
        initialLanguage: AppLanguagePreference? = nil,
        initialTab: RootTab = .rooms,
        initialMode: InterfaceMode = .expert,
        showcase: Wave1ShowcaseSection = .none,
        autoplayDemo: Bool = false
    ) {
        self.demoMode = demoMode
        self.initialTheme = initialTheme
        self.initialLanguage = initialLanguage
        self.initialTab = initialTab
        self.initialMode = initialMode
        self.showcase = showcase
        self.autoplayDemo = autoplayDemo
    }

    public static func parse(arguments: [String] = ProcessInfo.processInfo.arguments) -> LaunchConfiguration {
        func value(after flag: String) -> String? {
            guard let idx = arguments.firstIndex(of: flag), idx + 1 < arguments.count else {
                return nil
            }
            return arguments[idx + 1]
        }

        let hasLiveFlag = arguments.contains("--live")
        let demoMode = arguments.contains("--demo") || !hasLiveFlag
        let theme = value(after: "--theme").flatMap(AppThemePreference.init(rawValue:))
        let language = value(after: "--locale").flatMap(AppLanguagePreference.init(rawValue:))
        let mode = value(after: "--mode").flatMap(InterfaceMode.init(rawValue:)) ?? .expert

        let tab: RootTab
        switch value(after: "--tab")?.lowercased() {
        case "live": tab = .live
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

        return LaunchConfiguration(
            demoMode: demoMode,
            initialTheme: theme,
            initialLanguage: language,
            initialTab: tab,
            initialMode: mode,
            showcase: showcase,
            autoplayDemo: arguments.contains("--autoplay-demo")
        )
    }
}

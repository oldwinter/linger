import Foundation

public enum AppLanguagePreference: String, CaseIterable, Codable, Sendable, Identifiable {
    case system
    case en
    case zhHans = "zh-Hans"

    public var id: String { rawValue }

    public var resolvedCode: String {
        switch self {
        case .en:
            return "en"
        case .zhHans:
            return "zh-Hans"
        case .system:
            if let first = Locale.preferredLanguages.first?.lowercased(), first.hasPrefix("zh") {
                return "zh-Hans"
            }
            return "en"
        }
    }

    public var locale: Locale {
        Locale(identifier: resolvedCode)
    }
}

/// Live in-app localization lookup backed directly by LingerDesignSystem's synced
/// `en.lproj` and `zh-Hans.lproj` string catalogs (zero restart required on switch).
public enum TownL10n {
    public static var resourceBundle: Bundle { Bundle.module }

    public static func bundle(for preference: AppLanguagePreference) -> Bundle {
        let code = preference.resolvedCode
        if let path = Bundle.module.path(forResource: code, ofType: "lproj"),
           let localized = Bundle(path: path)
        {
            return localized
        }
        return Bundle.module
    }

    public static func string(_ key: String, language: AppLanguagePreference = .system) -> String {
        bundle(for: language).localizedString(forKey: key, value: key, table: "Localizable")
    }

    public static func string(_ key: String, table: String, language: AppLanguagePreference = .system) -> String {
        bundle(for: language).localizedString(forKey: key, value: key, table: table)
    }

    public static func format(_ key: String, language: AppLanguagePreference = .system, _ args: CVarArg...) -> String {
        let template = string(key, language: language)
        return String(format: template, locale: language.locale, arguments: args)
    }

    public static func formatted(_ key: String, language: AppLanguagePreference = .system, _ args: CVarArg...) -> String {
        let template = string(key, language: language)
        return String(format: template, locale: language.locale, arguments: args)
    }
}

import CoreText
import SwiftUI

// MARK: - Fixed sRGB Hex Color Helper

public extension Color {
    /// Parses `#RRGGBB` or `#AARRGGBB` in fixed sRGB so Light paper and Dark graphite
    /// contrast never drifts across iOS system tint preferences.
    init(sRGBHex hex: UInt32, alpha: Double = 1.0) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
    }

    init?(hexString: String, alpha: Double = 1.0) {
        let cleaned = hexString.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "#", with: "")
        guard cleaned.count == 6, let value = UInt32(cleaned, radix: 16) else {
            return nil
        }
        self.init(sRGBHex: value, alpha: alpha)
    }
}

// MARK: - Scheme A: Graphite Workbench Palette (1:1 parity with TownTheme.kt)

public struct TownColors: Equatable, Sendable {
    public let isDark: Bool
    public let canvasFlush: Color
    public let canvasChat: Color
    public let canvas: Color
    public let sidebar: Color
    public let selectedRow: Color
    public let surface: Color
    public let surfaceElevated: Color
    public let muted: Color
    public let mutedHover: Color
    public let ink: Color
    public let inkSecondary: Color
    public let inkMuted: Color
    public let inkSubtle: Color
    public let onPrimary: Color
    public let onFill: Color
    public let bubblePeer: Color
    public let bubbleOwn: Color
    public let bubbleOwnInk: Color
    public let mentionOwnBg: Color
    public let mentionOwnInk: Color
    public let borderHairline: Color
    public let borderStrong: Color
    public let dividerInset: Color
    public let scrim: Color
    public let unread: Color
    public let danger: Color
    public let dangerDot: Color
    public let dangerSoft: Color
    public let warn: Color
    public let warnText: Color
    public let warnSoft: Color
    public let ok: Color
    public let successText: Color
    public let successDot: Color
    public let successSoft: Color
    public let info: Color
    public let infoDot: Color
    public let onPrimarySuccessDot: Color
    public let onPrimaryInfoDot: Color
    public let onPrimaryWarnDot: Color
    public let onPrimaryDangerDot: Color
    public let voiceEnd: Color
    public let swipePin: Color
    public let swipeRead: Color
    public let swipeDanger: Color
    public let swipeOk: Color
    public let codePlateBg: Color
    public let codePlateHeader: Color
    public let codePlateBorder: Color
    public let codePlateInk: Color
    public let codePlateMuted: Color
    public let diffAdd: Color
    public let diffAddBg: Color
    public let diffDel: Color
    public let diffDelBg: Color
    public let diffHunk: Color
    public let viewfinderTop: Color
    public let viewfinderMid: Color
    public let viewfinderBot: Color
    public let viewfinderInk: Color
    public let dockGlass: Color
    public let focus: Color
    public let attentionSurface: Color
    public let voiceAction: Color
    public let composerSurface: Color
    public let composerBorder: Color
    public let composerActionBg: Color
    public let composerSendBg: Color
    public let composerSendInk: Color
    public let needsYouBg: Color
    public let needsYouInk: Color
    public let needsYouBorder: Color
    public let bubbleOwnBorder: Color
    public let rowPressed: Color

    /// High-contrast SwiftUI `Toggle` active track tint (prevents white thumb blending into white ink track in Dark mode).
    public var switchTint: Color {
        isDark ? Color(sRGBHex: 0x3D7D63) : ink
    }

    public static let light = TownColors(
        isDark: false,
        canvasFlush: Color(sRGBHex: 0xFDFDFC),
        canvasChat: Color(sRGBHex: 0xFFFFFF),
        canvas: Color(sRGBHex: 0xF7F7F3),
        sidebar: Color(sRGBHex: 0xF3F3EE),
        selectedRow: Color(sRGBHex: 0xF0F0EA),
        surface: Color(sRGBHex: 0xFFFFFF),
        surfaceElevated: Color(sRGBHex: 0xFFFFFF),
        muted: Color(sRGBHex: 0xF0F0EA),
        mutedHover: Color(sRGBHex: 0xEAEAE3),
        ink: Color(sRGBHex: 0x1A1A16),
        inkSecondary: Color(sRGBHex: 0x414038),
        inkMuted: Color(sRGBHex: 0x66655B),
        inkSubtle: Color(sRGBHex: 0x7A796E),
        onPrimary: Color(sRGBHex: 0xFFFFFF),
        onFill: Color(sRGBHex: 0xFFFFFF),
        bubblePeer: Color(sRGBHex: 0xF2F2EC),
        bubbleOwn: Color(sRGBHex: 0xEFEEE8),
        bubbleOwnInk: Color(sRGBHex: 0x1A1A16),
        mentionOwnBg: Color(sRGBHex: 0x1A1A16, alpha: 0.08),
        mentionOwnInk: Color(sRGBHex: 0x1A1A16),
        borderHairline: Color(sRGBHex: 0xE6E6DF),
        borderStrong: Color(sRGBHex: 0xD5D5CC),
        dividerInset: Color(sRGBHex: 0xECECE6),
        scrim: Color(sRGBHex: 0x000000, alpha: 0.42),
        unread: Color(sRGBHex: 0xC6370C),
        danger: Color(sRGBHex: 0xB8320A),
        dangerDot: Color(sRGBHex: 0xC6370C),
        dangerSoft: Color(sRGBHex: 0xC6370C, alpha: 0.08),
        warn: Color(sRGBHex: 0xC77B00),
        warnText: Color(sRGBHex: 0x8F5400),
        warnSoft: Color(sRGBHex: 0xC77B00, alpha: 0.11),
        ok: Color(sRGBHex: 0x3D7D63),
        successText: Color(sRGBHex: 0x3A6622),
        successDot: Color(sRGBHex: 0x437128),
        successSoft: Color(sRGBHex: 0x437128, alpha: 0.10),
        info: Color(sRGBHex: 0x0969B8),
        infoDot: Color(sRGBHex: 0x0975CE),
        onPrimarySuccessDot: Color(sRGBHex: 0x7BC45A),
        onPrimaryInfoDot: Color(sRGBHex: 0x58B2FA),
        onPrimaryWarnDot: Color(sRGBHex: 0xFAB22E),
        onPrimaryDangerDot: Color(sRGBHex: 0xF06542),
        voiceEnd: Color(sRGBHex: 0xD42734),
        swipePin: Color(sRGBHex: 0x4A644E),
        swipeRead: Color(sRGBHex: 0x356B70),
        swipeDanger: Color(sRGBHex: 0xB8320A),
        swipeOk: Color(sRGBHex: 0x3D7D63),
        codePlateBg: Color(sRGBHex: 0x1B1B18),
        codePlateHeader: Color(sRGBHex: 0x23231F),
        codePlateBorder: Color(sRGBHex: 0x2E2E2A),
        codePlateInk: Color(sRGBHex: 0xECEBE5),
        codePlateMuted: Color(sRGBHex: 0xA3A29A),
        diffAdd: Color(sRGBHex: 0x75BE55),
        diffAddBg: Color(sRGBHex: 0x75BE55, alpha: 0.15),
        diffDel: Color(sRGBHex: 0xF06542),
        diffDelBg: Color(sRGBHex: 0xF06542, alpha: 0.15),
        diffHunk: Color(sRGBHex: 0x58B2FA),
        viewfinderTop: Color(sRGBHex: 0x161613),
        viewfinderMid: Color(sRGBHex: 0x1F1E1A),
        viewfinderBot: Color(sRGBHex: 0x131310),
        viewfinderInk: Color(sRGBHex: 0xF9F9F4),
        dockGlass: Color(sRGBHex: 0xFBFBF8, alpha: 0.91),
        focus: Color(sRGBHex: 0x1A1A16),
        attentionSurface: Color(sRGBHex: 0xE9EEF6),
        voiceAction: Color(sRGBHex: 0xFF7262),
        composerSurface: Color(sRGBHex: 0xFFFFFF),
        composerBorder: Color(sRGBHex: 0xDFDFD6),
        composerActionBg: Color(sRGBHex: 0xF2F2EC),
        composerSendBg: Color(sRGBHex: 0x1A1A16),
        composerSendInk: Color(sRGBHex: 0xFFFFFF),
        needsYouBg: Color(sRGBHex: 0xC77B00, alpha: 0.11),
        needsYouInk: Color(sRGBHex: 0x8F5400),
        needsYouBorder: Color(sRGBHex: 0xC77B00, alpha: 0.24),
        bubbleOwnBorder: Color(sRGBHex: 0x1A1A16, alpha: 0.08),
        rowPressed: Color(sRGBHex: 0xF0F0EA)
    )

    public static let dark = TownColors(
        isDark: true,
        canvasFlush: Color(sRGBHex: 0x07080A),
        canvasChat: Color(sRGBHex: 0x07080A),
        canvas: Color(sRGBHex: 0x07080A),
        sidebar: Color(sRGBHex: 0x0D0E11),
        selectedRow: Color(sRGBHex: 0x1F2229),
        surface: Color(sRGBHex: 0x121316),
        surfaceElevated: Color(sRGBHex: 0x191B20),
        muted: Color(sRGBHex: 0x1F2229),
        mutedHover: Color(sRGBHex: 0x282C35),
        ink: Color(sRGBHex: 0xF5F5F7),
        inkSecondary: Color(sRGBHex: 0xC7CAD1),
        inkMuted: Color(sRGBHex: 0xA6AAB4),
        inkSubtle: Color(sRGBHex: 0x999FA9),
        onPrimary: Color(sRGBHex: 0x07080A),
        onFill: Color(sRGBHex: 0xFFFFFF),
        bubblePeer: Color(sRGBHex: 0x191B20),
        bubbleOwn: Color(sRGBHex: 0x272A32),
        bubbleOwnInk: Color(sRGBHex: 0xF5F5F7),
        mentionOwnBg: Color(sRGBHex: 0xFFFFFF, alpha: 0.13),
        mentionOwnInk: Color(sRGBHex: 0xF5F5F7),
        borderHairline: Color(sRGBHex: 0x23252C),
        borderStrong: Color(sRGBHex: 0x363942),
        dividerInset: Color(sRGBHex: 0x202228),
        scrim: Color(sRGBHex: 0x000000, alpha: 0.55),
        unread: Color(sRGBHex: 0xFF6363),
        danger: Color(sRGBHex: 0xFF8585),
        dangerDot: Color(sRGBHex: 0xFF8585),
        dangerSoft: Color(sRGBHex: 0xFF8585, alpha: 0.14),
        warn: Color(sRGBHex: 0xF5BD66),
        warnText: Color(sRGBHex: 0xF5BD66),
        warnSoft: Color(sRGBHex: 0xF5BD66, alpha: 0.14),
        ok: Color(sRGBHex: 0x5ED9AC),
        successText: Color(sRGBHex: 0x5ED9AC),
        successDot: Color(sRGBHex: 0x34D399),
        successSoft: Color(sRGBHex: 0x5ED9AC, alpha: 0.14),
        info: Color(sRGBHex: 0x86BAFF),
        infoDot: Color(sRGBHex: 0x86BAFF),
        onPrimarySuccessDot: Color(sRGBHex: 0x167354),
        onPrimaryInfoDot: Color(sRGBHex: 0x0969B8),
        onPrimaryWarnDot: Color(sRGBHex: 0x8F5400),
        onPrimaryDangerDot: Color(sRGBHex: 0xB62F44),
        voiceEnd: Color(sRGBHex: 0xD42734),
        swipePin: Color(sRGBHex: 0x434756),
        swipeRead: Color(sRGBHex: 0x295980),
        swipeDanger: Color(sRGBHex: 0xA72C42),
        swipeOk: Color(sRGBHex: 0x20634E),
        codePlateBg: Color(sRGBHex: 0x0D0E11),
        codePlateHeader: Color(sRGBHex: 0x191B20),
        codePlateBorder: Color(sRGBHex: 0x23252C),
        codePlateInk: Color(sRGBHex: 0xF5F5F7),
        codePlateMuted: Color(sRGBHex: 0xA6AAB4),
        diffAdd: Color(sRGBHex: 0x5ED9AC),
        diffAddBg: Color(sRGBHex: 0x5ED9AC, alpha: 0.14),
        diffDel: Color(sRGBHex: 0xFF8585),
        diffDelBg: Color(sRGBHex: 0xFF8585, alpha: 0.14),
        diffHunk: Color(sRGBHex: 0x86BAFF),
        viewfinderTop: Color(sRGBHex: 0x07080A),
        viewfinderMid: Color(sRGBHex: 0x191B20),
        viewfinderBot: Color(sRGBHex: 0x0D0E11),
        viewfinderInk: Color(sRGBHex: 0xF5F5F7),
        dockGlass: Color(sRGBHex: 0x121316, alpha: 0.93),
        focus: Color(sRGBHex: 0xFF6363),
        attentionSurface: Color(sRGBHex: 0x252B35),
        voiceAction: Color(sRGBHex: 0xFF7262),
        composerSurface: Color(sRGBHex: 0x191B20),
        composerBorder: Color(sRGBHex: 0x2D303A),
        composerActionBg: Color(sRGBHex: 0x23262F),
        composerSendBg: Color(sRGBHex: 0xFF6363),
        composerSendInk: Color(sRGBHex: 0x07080A),
        needsYouBg: Color(sRGBHex: 0xF5BD66, alpha: 0.14),
        needsYouInk: Color(sRGBHex: 0xF5BD66),
        needsYouBorder: Color(sRGBHex: 0xF5BD66, alpha: 0.28),
        bubbleOwnBorder: Color(sRGBHex: 0xFFFFFF, alpha: 0.07),
        rowPressed: Color(sRGBHex: 0x191B20)
    )

    public static func resolved(isDark: Bool) -> TownColors {
        isDark ? .dark : .light
    }
}

// MARK: - Botanical Swatches & Telemetry Palette

public enum TownNaturePalette {
    public static let sun = Color(sRGBHex: 0xC85028)
    public static let lichen = Color(sRGBHex: 0x6C781E)
    public static let rain = Color(sRGBHex: 0x3A7E85)
    public static let butter = Color(sRGBHex: 0x857200)
    public static let lake = Color(sRGBHex: 0x3D7D63)
    public static let bubblegum = Color(sRGBHex: 0xC4406D)
    public static let grass = Color(sRGBHex: 0x497A4D)
    public static let lavender = Color(sRGBHex: 0x7F5D99)
    public static let acorn = Color(sRGBHex: 0x966718)
    public static let bluebell = Color(sRGBHex: 0x4D6FA8)
    public static let fawn = Color(sRGBHex: 0x8C5F57)

    public static let allSwatches: [(name: String, color: Color)] = [
        ("Sun", sun), ("Lichen", lichen), ("Rain", rain), ("Butter", butter),
        ("Lake", lake), ("Bubblegum", bubblegum), ("Grass", grass), ("Lavender", lavender),
        ("Acorn", acorn), ("Bluebell", bluebell), ("Fawn", fawn),
    ]

    public static let humanTileSwatches: [Color] = [lake, bluebell, acorn, grass, fawn]
}

public struct TownTelemetryColors: Equatable, Sendable {
    public let pinned = Color(sRGBHex: 0x509578)
    public let weights = Color(sRGBHex: 0x4E9BA2)
    public let kv = Color(sRGBHex: 0x698CC7)
    public let compute = Color(sRGBHex: 0xA17CB9)
    public let multimodal = Color(sRGBHex: 0x5E9662)
    public let voice = Color(sRGBHex: 0x839127)
    public let wired = Color(sRGBHex: 0xB07F77)
    public let apps = Color(sRGBHex: 0xB88022)
    public let compressed = Color(sRGBHex: 0xA08E00)
    public let free: Color
    public let ringTrack: Color
    public let ringMuted: Color
    public let ringWarn: Color
    public let ringBad: Color
    public let ok: Color
    public let warn: Color
    public let bad: Color
    public let marker: Color

    public init(colors: TownColors) {
        self.free = colors.muted
        self.ringTrack = colors.borderHairline
        self.ringMuted = colors.inkMuted
        self.ringWarn = colors.warn
        self.ringBad = colors.danger
        self.ok = colors.successDot
        self.warn = colors.warn
        self.bad = colors.danger
        self.marker = colors.inkSecondary
    }
}

// MARK: - Shapes, Spacing & Typography

public enum TownRadius {
    public static let badge: CGFloat = 4
    public static let thumb: CGFloat = 6
    public static let control: CGFloat = 8
    public static let card: CGFloat = 12
    public static let bubble: CGFloat = 12
    public static let bubbleOwn: CGFloat = 16
    public static let composer: CGFloat = 16
    public static let composerPill: CGFloat = 24
    public static let sheet: CGFloat = 18
}

public enum TownSpacing {
    public static let unit: CGFloat = 4
    public static let pageHorizontal: CGFloat = 16
    public static let narrowPageHorizontal: CGFloat = 12
    public static let cardPadding: CGFloat = 14
    public static let sectionGap: CGFloat = 12
    public static let rowIconWell: CGFloat = 40
    public static let rowDividerWellInset: CGFloat = 68
    public static let roomDividerInset: CGFloat = 74
    public static let chatGroupedGap: CGFloat = 4
    public static let chatTurnGap: CGFloat = 16
    public static let touchTarget: CGFloat = 44
}

/// Calibrated vertical spacing between chat rows: tighter within grouped bursts, wider across speaker turns.
public enum TownChatRhythm {
    public static let groupedGap: CGFloat = TownSpacing.chatGroupedGap
    public static let turnGap: CGFloat = TownSpacing.chatTurnGap

    public static func topSpacing(isFirst: Bool, groupedWithPrevious: Bool) -> CGFloat {
        if isFirst { return 0 }
        return groupedWithPrevious ? groupedGap : turnGap
    }
}

public enum TownFontRegistry {
    private static let lock = NSLock()
    private nonisolated(unsafe) static var registered = false

    /// Registers the bundled Geist Variable TTF inside the LingerDesignSystem resource bundle.
    @discardableResult
    public static func registerBundledFonts() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if registered { return true }
        guard let url = Bundle.module.url(forResource: "geist_variable", withExtension: "ttf", subdirectory: "Fonts")
            ?? Bundle.module.url(forResource: "geist_variable", withExtension: "ttf")
        else {
            return false
        }
        CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        registered = true
        return true
    }
}

public enum TownTypography {
    private static func sans(size: CGFloat, weight: Font.Weight, relativeTo style: Font.TextStyle) -> Font {
        _ = TownFontRegistry.registerBundledFonts()
        return Font.custom("Geist", size: size, relativeTo: style).weight(weight)
    }

    public static var rootHeader: Font { sans(size: 24, weight: .semibold, relativeTo: .title2) }
    public static var subScreenTitle: Font { sans(size: 16.5, weight: .semibold, relativeTo: .headline) }
    public static var cardTitle: Font { sans(size: 15.5, weight: .semibold, relativeTo: .subheadline) }
    public static var rowTitle: Font { sans(size: 15, weight: .medium, relativeTo: .body) }
    public static var body: Font { sans(size: 14.5, weight: .regular, relativeTo: .body) }
    public static var button: Font { sans(size: 13, weight: .medium, relativeTo: .callout) }
    public static var meta: Font { sans(size: 12.5, weight: .regular, relativeTo: .footnote) }
    public static var eyebrow: Font { sans(size: 12, weight: .medium, relativeTo: .caption) }
    public static var badge: Font { sans(size: 11.5, weight: .medium, relativeTo: .caption2) }
    public static var navLabel: Font { sans(size: 10, weight: .medium, relativeTo: .caption2) }
    public static var voiceCaptionLive: Font { sans(size: 21, weight: .medium, relativeTo: .title3) }
    public static var voiceCaptionPrev: Font { sans(size: 15, weight: .regular, relativeTo: .body) }
    public static var code: Font { .system(size: 11.5, weight: .regular, design: .monospaced) }
}

// MARK: - Theme Preference & Environment

public enum AppThemePreference: String, CaseIterable, Codable, Sendable, Identifiable {
    case system
    case light
    case dark

    public var id: String { rawValue }

    public func isDark(systemColorScheme: ColorScheme) -> Bool {
        switch self {
        case .light: return false
        case .dark: return true
        case .system: return systemColorScheme == .dark
        }
    }

    public var preferredColorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

private struct TownColorsKey: EnvironmentKey {
    static let defaultValue: TownColors = .light
}

private struct TownLanguageKey: EnvironmentKey {
    static let defaultValue: AppLanguagePreference = .system
}

public extension EnvironmentValues {
    var townColors: TownColors {
        get { self[TownColorsKey.self] }
        set { self[TownColorsKey.self] = newValue }
    }

    var townLanguage: AppLanguagePreference {
        get { self[TownLanguageKey.self] }
        set { self[TownLanguageKey.self] = newValue }
    }
}

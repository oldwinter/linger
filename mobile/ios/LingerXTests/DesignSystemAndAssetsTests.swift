import LingerDesignSystem
import UIKit
import XCTest

final class DesignSystemAndAssetsTests: XCTestCase {
    func testAll81MusicAvatarsExistAndLoadFromBundle() {
        XCTAssertEqual(CanonicalAvatarCatalog.entries.count, 81)

        let noteCount = CanonicalAvatarCatalog.entries.filter { $0.family == .note }.count
        let beatCount = CanonicalAvatarCatalog.entries.filter { $0.family == .beat }.count
        let bandCount = CanonicalAvatarCatalog.entries.filter { $0.family == .band }.count
        XCTAssertEqual(noteCount, 27)
        XCTAssertEqual(beatCount, 27)
        XCTAssertEqual(bandCount, 27)

        for entry in CanonicalAvatarCatalog.entries {
            let img = UIImage(named: entry.assetName, in: TownL10n.resourceBundle, compatibleWith: nil)
            XCTAssertNotNil(img, "Missing compiled avatar asset in bundle: \(entry.assetName)")
        }

        // Starter figures must never be returned by deterministic seed fallback.
        for seed in ["alice", "bob", "agent-1", "agent-2", "release-ops", "design-critic"] {
            let entry = CanonicalAvatarCatalog.entry(forSeed: seed)
            XCTAssertFalse(CanonicalAvatarCatalog.starterFigures.contains(entry.figure))
        }
    }

    func testAllVectorIconsAndBrandAssetsLoadFromBundle() {
        XCTAssertGreaterThanOrEqual(TownIconName.allCases.count, 63)
        for icon in TownIconName.allCases {
            let img = UIImage(named: icon.rawValue, in: TownL10n.resourceBundle, compatibleWith: nil)
            XCTAssertNotNil(img, "Missing compiled icon asset in bundle: \(icon.rawValue)")
        }

        XCTAssertNotNil(UIImage(named: "profile_background", in: TownL10n.resourceBundle, compatibleWith: nil))
        XCTAssertNotNil(UIImage(named: "linger_brand_mark", in: TownL10n.resourceBundle, compatibleWith: nil))
        XCTAssertTrue(TownFontRegistry.registerBundledFonts())
    }

    func testBotBubbleThemeMaintainsWCAGAAContrast() throws {
        let samples = ["#DC785B", "#698470", "#2B476F", "#FAEAD7", "#FFFFFF", "#000000", "#F8BA4F"]
        for hex in samples {
            let lightPalette = try XCTUnwrap(BotBubbleTheme.computePalette(hexColor: hex, isDark: false))
            let lightInkRGB = lightPalette.isLightSurface ? (26, 26, 22) : (255, 255, 255)
            let lightContrast = BotBubbleTheme.contrastRatio(bg: lightPalette.backgroundRGB, fg: lightInkRGB)
            XCTAssertGreaterThanOrEqual(lightContrast, 4.5, "Light bubble contrast < 4.5 for \(hex)")

            let darkPalette = try XCTUnwrap(BotBubbleTheme.computePalette(hexColor: hex, isDark: true))
            let darkContrast = BotBubbleTheme.contrastRatio(bg: darkPalette.backgroundRGB, fg: (245, 245, 247))
            XCTAssertGreaterThanOrEqual(darkContrast, 4.5, "Dark bubble contrast < 4.5 for \(hex)")
        }
    }

    func testGraphiteThemePreferenceResolution() {
        XCTAssertFalse(AppThemePreference.light.isDark(systemColorScheme: .dark))
        XCTAssertTrue(AppThemePreference.dark.isDark(systemColorScheme: .light))
        XCTAssertTrue(AppThemePreference.system.isDark(systemColorScheme: .dark))
        XCTAssertFalse(AppThemePreference.system.isDark(systemColorScheme: .light))
        XCTAssertEqual(TownColors.resolved(isDark: true), TownColors.dark)
        XCTAssertEqual(TownColors.resolved(isDark: false), TownColors.light)
    }
}

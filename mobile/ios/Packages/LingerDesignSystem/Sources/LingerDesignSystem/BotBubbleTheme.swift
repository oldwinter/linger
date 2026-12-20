import Foundation
import SwiftUI

/// Calibrated outgoing message bubble palette derived from a bot's primary brand
/// color, mirroring `BotBubbleTheme.kt` and `apps/web/src/features/rooms/chat/bot-bubble-theme.ts`
/// so Web, Desktop, Android, and iOS maintain WCAG AA (>= 4.5:1) contrast.
public struct BotBubblePalette: Equatable, Sendable {
    public let backgroundRGB: (Int, Int, Int)
    public let background: Color
    public let ink: Color
    public let borderColor: Color?
    public let isLightSurface: Bool

    public static func == (lhs: BotBubblePalette, rhs: BotBubblePalette) -> Bool {
        lhs.backgroundRGB == rhs.backgroundRGB
            && lhs.isLightSurface == rhs.isLightSurface
            && lhs.ink == rhs.ink
            && lhs.borderColor == rhs.borderColor
    }
}

public enum BotBubbleTheme {
    private static let minAAContrast: Double = 4.5
    private static let graphiteRGB: (Double, Double, Double) = (37.0, 40.0, 48.0)

    public static func computePalette(hexColor: String?, isDark: Bool) -> BotBubblePalette? {
        guard let rgb = parseHexRGB(hexColor) else { return nil }
        let lum = relativeLuminance(r: rgb.0, g: rgb.1, b: rgb.2)

        if !isDark {
            let darkInkLum = relativeLuminance(r: 26.0, g: 26.0, b: 22.0)
            let whiteInkLum = 1.0
            let isLight = contrastRatio(lum, darkInkLum) >= contrastRatio(lum, whiteInkLum)
            var finalRGB = rgb
            var finalLum = lum
            let targetInkLum = isLight ? darkInkLum : whiteInkLum
            let nudgeTarget: (Double, Double, Double) = isLight ? (255.0, 255.0, 255.0) : (26.0, 26.0, 22.0)
            var step = 0
            while step < 8 && contrastRatio(finalLum, targetInkLum) < minAAContrast {
                finalRGB = mixRGB(finalRGB, nudgeTarget, baseWeight: 0.92)
                finalLum = relativeLuminance(r: finalRGB.0, g: finalRGB.1, b: finalRGB.2)
                step += 1
            }
            let clamped = clampRGB(finalRGB)
            return BotBubblePalette(
                backgroundRGB: clamped,
                background: color(from: clamped),
                ink: isLight ? TownColors.light.ink : TownColors.light.onPrimary,
                borderColor: finalLum > 0.78 ? TownColors.light.ink.opacity(0.12) : nil,
                isLightSurface: isLight
            )
        }

        let blended = clampRGB(mixRGB(rgb, graphiteRGB, baseWeight: 0.32))
        return BotBubblePalette(
            backgroundRGB: blended,
            background: color(from: blended),
            ink: TownColors.dark.ink,
            borderColor: TownColors.light.onPrimary.opacity(0.10),
            isLightSurface: false
        )
    }

    public static func contrastRatio(bg: (Int, Int, Int), fg: (Int, Int, Int)) -> Double {
        let l1 = relativeLuminance(r: Double(bg.0), g: Double(bg.1), b: Double(bg.2))
        let l2 = relativeLuminance(r: Double(fg.0), g: Double(fg.1), b: Double(fg.2))
        return contrastRatio(l1, l2)
    }

    private static func contrastRatio(_ l1: Double, _ l2: Double) -> Double {
        (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
    }

    private static func parseHexRGB(_ raw: String?) -> (Double, Double, Double)? {
        guard let raw else { return nil }
        let hex = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "#", with: "")
        guard hex.count == 6, let val = UInt32(hex, radix: 16) else { return nil }
        return (
            Double((val >> 16) & 0xFF),
            Double((val >> 8) & 0xFF),
            Double(val & 0xFF)
        )
    }

    private static func relativeLuminance(r: Double, g: Double, b: Double) -> Double {
        func linear(_ ch: Double) -> Double {
            let s = ch / 255.0
            return s <= 0.04045 ? s / 12.92 : pow((s + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    }

    private static func mixRGB(
        _ base: (Double, Double, Double),
        _ target: (Double, Double, Double),
        baseWeight: Double
    ) -> (Double, Double, Double) {
        let tw = 1.0 - baseWeight
        return (
            base.0 * baseWeight + target.0 * tw,
            base.1 * baseWeight + target.1 * tw,
            base.2 * baseWeight + target.2 * tw
        )
    }

    private static func clampRGB(_ rgb: (Double, Double, Double)) -> (Int, Int, Int) {
        (
            min(255, max(0, Int(rgb.0.rounded()))),
            min(255, max(0, Int(rgb.1.rounded()))),
            min(255, max(0, Int(rgb.2.rounded())))
        )
    }

    private static func color(from rgb: (Int, Int, Int)) -> Color {
        Color(.sRGB, red: Double(rgb.0) / 255.0, green: Double(rgb.1) / 255.0, blue: Double(rgb.2) / 255.0, opacity: 1.0)
    }
}

import Foundation

#if canImport(WidgetKit) && canImport(ActivityKit) && canImport(SwiftUI) && os(iOS)
import ActivityKit
import SwiftUI
import WidgetKit
#endif

/// Platform-neutral sRGB color specification parsed from `#RRGGBB` hex tokens.
public struct PocketRGBColor: Equatable, Hashable, Sendable {
    public let hex: String
    public let red: Double
    public let green: Double
    public let blue: Double
    public let alpha: Double

    public init(hex: String, alpha: Double = 1.0) {
        let cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "#", with: "")
            .uppercased()
        self.hex = "#\(cleaned)"
        self.alpha = min(max(alpha, 0.0), 1.0)
        if cleaned.count == 6, let value = UInt64(cleaned, radix: 16) {
            self.red = Double((value >> 16) & 0xFF) / 255.0
            self.green = Double((value >> 8) & 0xFF) / 255.0
            self.blue = Double(value & 0xFF) / 255.0
        } else {
            self.red = 0.0
            self.green = 0.0
            self.blue = 0.0
        }
    }
}

/// Scheme A Graphite Workbench Light (`#F7F7F3`) and Dark (`#121416`) semantic token palette
/// shared between WidgetKit Live Activity views and cross-platform Swift unit tests.
public struct PocketHandoffThemePalette: Equatable, Sendable {
    public let isDark: Bool
    public let background: PocketRGBColor
    public let surface: PocketRGBColor
    public let border: PocketRGBColor
    public let textPrimary: PocketRGBColor
    public let textMuted: PocketRGBColor
    public let brand: PocketRGBColor
    public let riskNone: PocketRGBColor
    public let riskLow: PocketRGBColor
    public let riskMedium: PocketRGBColor
    public let riskHigh: PocketRGBColor

    public static let townLight = PocketHandoffThemePalette(
        isDark: false,
        background: PocketRGBColor(hex: "#F7F7F3"),
        surface: PocketRGBColor(hex: "#FFFFFF"),
        border: PocketRGBColor(hex: "#E6E6DF"),
        textPrimary: PocketRGBColor(hex: "#1A1A16"),
        textMuted: PocketRGBColor(hex: "#66655B"),
        brand: PocketRGBColor(hex: "#FF7262"),
        riskNone: PocketRGBColor(hex: "#0969B8"),
        riskLow: PocketRGBColor(hex: "#3D7D63"),
        riskMedium: PocketRGBColor(hex: "#C77B00"),
        riskHigh: PocketRGBColor(hex: "#B8320A")
    )

    public static let townDark = PocketHandoffThemePalette(
        isDark: true,
        background: PocketRGBColor(hex: "#121416"),
        surface: PocketRGBColor(hex: "#1A1D21"),
        border: PocketRGBColor(hex: "#32353B"),
        textPrimary: PocketRGBColor(hex: "#F5F5F7"),
        textMuted: PocketRGBColor(hex: "#A6AAB4"),
        brand: PocketRGBColor(hex: "#FF7262"),
        riskNone: PocketRGBColor(hex: "#86BAFF"),
        riskLow: PocketRGBColor(hex: "#5ED9AC"),
        riskMedium: PocketRGBColor(hex: "#F5BD66"),
        riskHigh: PocketRGBColor(hex: "#FF8585")
    )

    /// Returns the semantic color token for a risk tier (green low, amber medium, red high).
    public func riskColor(for tier: PocketRiskTier) -> PocketRGBColor {
        switch tier {
        case .none:
            return riskNone
        case .low:
            return riskLow
        case .medium:
            return riskMedium
        case .high:
            return riskHigh
        }
    }
}

/// Platform-neutral presentation model derived from `PocketHandoffContentState`.
/// Keeps Lock Screen security rules and compact display formatting testable on macOS.
public struct PocketHandoffPresentationModel: Equatable, Sendable {
    public let primaryLine: String
    public let secondaryLine: String
    public let compactTrailingText: String
    public let progressFraction: Double?
    public let riskTier: PocketRiskTier
    public let riskBadgeText: String
    public let riskAccent: PocketRGBColor
    public let actionTitle: String
    public let allowsInlineLockScreenApproval: Bool
    public let requiresFullDiffReview: Bool
    public let deepLinkURL: URL
    public let symbolName: String

    public init(
        state: PocketHandoffContentState,
        hostName: String? = nil,
        palette: PocketHandoffThemePalette = .townDark
    ) {
        self.primaryLine = state.compactPrimaryLine(maxCharacters: 18)
        self.progressFraction = state.progressFraction
        self.riskTier = state.riskTier
        self.riskBadgeText = state.riskTier.badgeLabel
        self.riskAccent = palette.riskColor(for: state.riskTier)
        self.actionTitle = state.riskTier.lockScreenActionTitle
        self.allowsInlineLockScreenApproval = state.riskTier.allowsInlineLockScreenApproval
        self.requiresFullDiffReview = state.riskTier.requiresFullDiffReview
        self.deepLinkURL = state.deepLinkURL()
        self.symbolName = state.state.systemSymbolName

        if state.needsYouCount > 0 {
            let noun = state.needsYouCount == 1 ? "decision" : "decisions"
            self.secondaryLine = "\(state.needsYouCount) \(noun) waiting"
            self.compactTrailingText = "!\(state.needsYouCount)"
        } else if state.progressTotal > 0 {
            let clamped = min(max(0, state.progressCurrent), state.progressTotal)
            let hostPrefix = hostName.flatMap { $0.isEmpty ? nil : "\($0) \u{00B7} " } ?? ""
            self.secondaryLine = "\(hostPrefix)\(state.state.shortStatusLabel)"
            self.compactTrailingText = "\(clamped)/\(state.progressTotal)"
        } else {
            let count = max(0, state.activeCount)
            self.secondaryLine = count > 0 ? "\(count) active on Mac" : state.state.shortStatusLabel
            self.compactTrailingText = count > 0 ? "\(count)" : state.state.shortStatusLabel
        }
    }
}

#if canImport(WidgetKit) && canImport(ActivityKit) && canImport(SwiftUI) && os(iOS)
private extension Color {
    init(pocketRGB: PocketRGBColor) {
        self.init(
            .sRGB,
            red: pocketRGB.red,
            green: pocketRGB.green,
            blue: pocketRGB.blue,
            opacity: pocketRGB.alpha
        )
    }
}

/// Lock Screen and Notification Banner Live Activity surface.
public struct PocketHandoffLockScreenView: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let attributes: PocketHandoffActivityAttributes
    public let state: PocketHandoffContentState

    public init(
        attributes: PocketHandoffActivityAttributes,
        state: PocketHandoffContentState
    ) {
        self.attributes = attributes
        self.state = state
    }

    public var body: some View {
        let palette: PocketHandoffThemePalette = colorScheme == .dark ? .townDark : .townLight
        let model = PocketHandoffPresentationModel(
            state: state,
            hostName: attributes.hostName,
            palette: palette
        )
        let accent = Color(pocketRGB: model.riskAccent)
        let onAccent = palette.isDark ? Color(pocketRGB: palette.background) : Color.white

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: model.symbolName)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(accent)
                    .symbolEffect(.pulse, isActive: !reduceMotion && state.state == .working)

                Text(model.primaryLine)
                    .font(.headline.weight(.semibold))
                    .foregroundStyle(Color(pocketRGB: palette.textPrimary))
                    .lineLimit(1)

                Spacer(minLength: 4)

                Text(model.riskBadgeText)
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .foregroundStyle(accent)
                    .background(accent.opacity(palette.isDark ? 0.18 : 0.12), in: Capsule())
            }

            if let fraction = model.progressFraction {
                ProgressView(value: fraction)
                    .tint(accent)
                    .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: fraction)
            }

            HStack(spacing: 8) {
                Text(model.secondaryLine)
                    .font(.caption)
                    .foregroundStyle(Color(pocketRGB: palette.textMuted))
                    .lineLimit(1)

                Spacer(minLength: 4)

                // Always deep-link into the main app for review/diff inspection;
                // high-risk decisions strictly forbid blind approval from Lock Screen.
                Link(destination: model.deepLinkURL) {
                    HStack(spacing: 4) {
                        if model.requiresFullDiffReview {
                            Image(systemName: "lock.shield.fill")
                                .font(.caption2)
                        }
                        Text(model.actionTitle)
                            .font(.caption.weight(.semibold))
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .foregroundStyle(model.requiresFullDiffReview ? onAccent : accent)
                    .background(
                        model.requiresFullDiffReview
                            ? accent
                            : accent.opacity(palette.isDark ? 0.20 : 0.14),
                        in: Capsule()
                    )
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(Color(pocketRGB: palette.background))
        .widgetURL(model.deepLinkURL)
    }
}

/// Expanded Dynamic Island bottom action and progress row obeying `accessibilityReduceMotion`.
private struct PocketHandoffExpandedBottomView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let model: PocketHandoffPresentationModel

    var body: some View {
        let accent = Color(pocketRGB: model.riskAccent)
        VStack(alignment: .leading, spacing: 6) {
            if let fraction = model.progressFraction {
                ProgressView(value: fraction)
                    .tint(accent)
                    .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: fraction)
            }
            HStack {
                Text(model.secondaryLine)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 6)
                Link(destination: model.deepLinkURL) {
                    Text(model.actionTitle)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .foregroundStyle(model.requiresFullDiffReview ? Color(pocketRGB: PocketHandoffThemePalette.townDark.background) : accent)
                        .background(
                            model.requiresFullDiffReview ? accent : accent.opacity(0.22),
                            in: Capsule()
                        )
                }
            }
        }
    }
}

/// WidgetKit Live Activity configuration for Dynamic Island (Compact / Minimal / Expanded) and Lock Screen.
public struct PocketHandoffLiveActivityWidget: Widget {
    public let kind: String = "LingerPocketHandoffLiveActivity"

    public init() {}

    public var body: some WidgetConfiguration {
        ActivityConfiguration(for: PocketHandoffActivityAttributes.self) { context in
            let darkPalette = PocketHandoffThemePalette.townDark
            let model = PocketHandoffPresentationModel(
                state: context.state,
                hostName: context.attributes.hostName,
                palette: darkPalette
            )
            PocketHandoffLockScreenView(
                attributes: context.attributes,
                state: context.state
            )
            .activityBackgroundTint(Color(pocketRGB: darkPalette.background))
            .activitySystemActionForegroundColor(Color(pocketRGB: model.riskAccent))
        } dynamicIsland: { context in
            let darkPalette = PocketHandoffThemePalette.townDark
            let model = PocketHandoffPresentationModel(
                state: context.state,
                hostName: context.attributes.hostName,
                palette: darkPalette
            )
            let accent = Color(pocketRGB: model.riskAccent)

            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Image(systemName: model.symbolName)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(accent)
                        .padding(.leading, 4)
                }

                DynamicIslandExpandedRegion(.trailing) {
                    Text(model.riskBadgeText)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(accent.opacity(0.20), in: Capsule())
                        .padding(.trailing, 4)
                }

                DynamicIslandExpandedRegion(.center) {
                    Text(model.primaryLine)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Color(pocketRGB: darkPalette.textPrimary))
                        .lineLimit(1)
                }

                DynamicIslandExpandedRegion(.bottom) {
                    PocketHandoffExpandedBottomView(model: model)
                        .padding(.horizontal, 4)
                }
            } compactLeading: {
                Image(systemName: model.symbolName)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(accent)
            } compactTrailing: {
                Text(model.compactTrailingText)
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .foregroundStyle(accent)
                    .lineLimit(1)
            } minimal: {
                if context.state.needsYouCount > 0 {
                    Text("\(min(context.state.needsYouCount, 99))")
                        .font(.caption2.monospacedDigit().weight(.bold))
                        .foregroundStyle(accent)
                } else {
                    Image(systemName: model.symbolName)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(accent)
                }
            }
            .widgetURL(model.deepLinkURL)
            .keylineTint(accent)
        }
    }
}
#endif

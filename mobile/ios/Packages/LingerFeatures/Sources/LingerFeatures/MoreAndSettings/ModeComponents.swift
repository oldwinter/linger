import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - SwiftUI Environment Key for Declarative Interface Layout Policy

private struct InterfaceLayoutPolicyKey: EnvironmentKey {
    static let defaultValue: InterfaceLayoutPolicy = .engineering
}

public extension EnvironmentValues {
    var interfaceLayoutPolicy: InterfaceLayoutPolicy {
        get { self[InterfaceLayoutPolicyKey.self] }
        set { self[InterfaceLayoutPolicyKey.self] = newValue }
    }
}

// MARK: - Raycast x Orca Two-Card Interface Layout Switcher

/// Inline two-card one-tap Everyday Mode / Engineering Mode hot-switcher.
/// Switches instantaneously with zero restart while preserving drafts and active conversations.
public struct InterfaceLayoutSwitcherCard: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let activeMode: InterfaceMode
    public let onSelect: (InterfaceMode) -> Void

    public init(activeMode: InterfaceMode, onSelect: @escaping (InterfaceMode) -> Void) {
        self.activeMode = activeMode
        self.onSelect = onSelect
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(TownL10n.string("mode_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Text(TownL10n.string("mode_local", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(alignment: .top, spacing: 10) {
                layoutOptionCard(for: .simple)
                layoutOptionCard(for: .expert)
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("interface_layout.switcher")
    }

    private func layoutOptionCard(for mode: InterfaceMode) -> some View {
        let isEveryday = mode == .simple
        let selected = activeMode == mode
        let title = TownL10n.string(isEveryday ? "mode_simple" : "mode_expert", language: language)
        let summary = TownL10n.string(isEveryday ? "mode_simple_hint" : "mode_expert_hint", language: language)

        return Button {
            guard activeMode != mode else { return }
            onSelect(mode)
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                ZStack(alignment: .topTrailing) {
                    LayoutWireframePreview(kind: mode.layoutKind, selected: selected)
                    if selected {
                        HStack(spacing: 3) {
                            Image(systemName: "checkmark")
                                .font(.system(size: 8.5, weight: .bold))
                            Text(TownL10n.string("mode_current", language: language))
                                .font(.system(size: 9.5, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(colors.surface)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(colors.ink))
                        .padding(5)
                    } else {
                        Circle()
                            .fill(colors.surface.opacity(0.85))
                            .overlay(Circle().stroke(colors.inkSubtle.opacity(0.65), lineWidth: 1.25))
                            .frame(width: 14, height: 14)
                            .padding(6)
                    }
                }

                Text(title)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)

                Text(summary)
                    .font(.system(size: 11.5))
                    .foregroundStyle(colors.inkMuted)
                    .lineLimit(nil)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)

                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .padding(10)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(selected ? colors.surface : colors.muted.opacity(0.65))
            )
            .overlay(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .stroke(
                        selected ? colors.ink.opacity(0.45) : colors.borderHairline,
                        lineWidth: selected ? 1.5 : 0.75
                    )
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("interface_layout.card.\(mode.rawValue)")
        .accessibilityAddTraits(selected ? [.isSelected] : [])
        .accessibilityLabel("\(title). \(summary)")
    }
}

/// Minimalist Raycast x Orca architectural wireframe illustrating Everyday vs Engineering density.
private struct LayoutWireframePreview: View {
    @Environment(\.townColors) private var colors

    let kind: InterfaceLayoutKind
    let selected: Bool

    var body: some View {
        Canvas { context, size in
            let w = size.width
            let h = size.height
            let ink = colors.ink

            func fillRect(_ rect: CGRect, radius: CGFloat, opacity: Double) {
                let path = Path(roundedRect: rect, cornerRadius: radius)
                context.fill(path, with: .color(ink.opacity(opacity)))
            }

            func strokeRect(_ rect: CGRect, radius: CGFloat, opacity: Double, lineWidth: CGFloat = 1) {
                let path = Path(roundedRect: rect, cornerRadius: radius)
                context.stroke(path, with: .color(ink.opacity(opacity)), lineWidth: lineWidth)
            }

            if kind == .everyday {
                // Calm single-column conversation + clean document card + bottom composer
                fillRect(CGRect(x: 6, y: 6, width: w * 0.34, height: 4.5), radius: 2, opacity: selected ? 0.36 : 0.24)
                fillRect(CGRect(x: w - 18, y: 6, width: 12, height: 4.5), radius: 2, opacity: 0.14)

                // Assistant bubble
                fillRect(CGRect(x: 6, y: 17, width: w * 0.62, height: 5), radius: 2, opacity: 0.16)
                fillRect(CGRect(x: 6, y: 24, width: w * 0.44, height: 4), radius: 2, opacity: 0.10)

                // Clean artifact / document preview card
                fillRect(CGRect(x: 6, y: 33, width: w - 12, height: 15), radius: 4, opacity: selected ? 0.09 : 0.06)
                fillRect(CGRect(x: 11, y: 37, width: w * 0.32, height: 3.5), radius: 1.5, opacity: 0.26)
                fillRect(CGRect(x: 11, y: 42.5, width: w * 0.52, height: 2.5), radius: 1.2, opacity: 0.14)

                // Composer bar
                strokeRect(CGRect(x: 6, y: h - 13, width: w - 12, height: 8), radius: 4, opacity: selected ? 0.28 : 0.18)
            } else {
                // Engineering workbench: split rail + telemetry strip + terminal & diff panes
                let railW = w * 0.20
                fillRect(CGRect(x: 5, y: 5, width: railW, height: h - 10), radius: 3, opacity: 0.07)
                fillRect(CGRect(x: 8, y: 9, width: railW - 6, height: 4), radius: 1.5, opacity: 0.28)
                fillRect(CGRect(x: 8, y: 16, width: railW - 8, height: 3), radius: 1.5, opacity: 0.16)
                fillRect(CGRect(x: 8, y: 22, width: railW - 6, height: 3), radius: 1.5, opacity: 0.16)
                fillRect(CGRect(x: 8, y: 28, width: railW - 10, height: 3), radius: 1.5, opacity: 0.14)
                fillRect(CGRect(x: 8, y: 34, width: railW - 7, height: 3), radius: 1.5, opacity: 0.14)

                let mainX = railW + 9
                let mainW = w - mainX - 5

                // Telemetry & multi-tab header strip
                fillRect(CGRect(x: mainX, y: 5, width: mainW * 0.28, height: 4.5), radius: 2, opacity: selected ? 0.34 : 0.22)
                fillRect(CGRect(x: mainX + mainW * 0.32, y: 5, width: mainW * 0.24, height: 4.5), radius: 2, opacity: 0.16)
                fillRect(CGRect(x: mainX + mainW * 0.60, y: 5, width: mainW * 0.24, height: 4.5), radius: 2, opacity: 0.16)

                // Chat + diff pane
                fillRect(CGRect(x: mainX, y: 13, width: mainW, height: 22), radius: 3, opacity: 0.06)
                fillRect(CGRect(x: mainX + 4, y: 17, width: mainW * 0.56, height: 3.5), radius: 1.5, opacity: 0.20)
                fillRect(CGRect(x: mainX + 4, y: 23, width: mainW * 0.72, height: 3), radius: 1.5, opacity: 0.14)
                fillRect(CGRect(x: mainX + 4, y: 28, width: mainW * 0.42, height: 3), radius: 1.5, opacity: 0.14)

                // Terminal split pane
                fillRect(CGRect(x: mainX, y: 38, width: mainW, height: h - 43), radius: 3, opacity: selected ? 0.14 : 0.10)
                fillRect(CGRect(x: mainX + 4, y: 42, width: mainW * 0.34, height: 2.5), radius: 1, opacity: 0.38)
                fillRect(CGRect(x: mainX + 4, y: 47, width: mainW * 0.58, height: 2.5), radius: 1, opacity: 0.24)
                fillRect(CGRect(x: mainX + 4, y: 52, width: mainW * 0.44, height: 2.5), radius: 1, opacity: 0.20)
            }
        }
        .frame(height: 64)
        .frame(maxWidth: .infinity)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(colors.canvas.opacity(0.9))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(colors.borderHairline, lineWidth: 0.6)
        )
        .accessibilityHidden(true)
    }
}

/// Compact symmetric layout pill button for top headers (one-tap Everyday <-> Engineering toggle).
public struct InterfaceLayoutModePill: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let mode: InterfaceMode
    public let action: () -> Void

    public init(mode: InterfaceMode, action: @escaping () -> Void) {
        self.mode = mode
        self.action = action
    }

    public var body: some View {
        let isEveryday = mode == .simple
        let shortLabel = TownL10n.string(
            isEveryday ? "mode_everyday_short" : "mode_engineering_short",
            language: language
        )
        let switchLabel = TownL10n.string(
            isEveryday ? "mode_switch_to_engineering" : "mode_switch_to_everyday",
            language: language
        )

        Button(action: action) {
            HStack(spacing: 4) {
                Circle()
                    .fill(isEveryday ? colors.inkMuted : colors.infoDot)
                    .frame(width: 6, height: 6)
                Text(shortLabel)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(colors.inkSecondary)
                    .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .frame(minHeight: 30)
            .background(
                Capsule()
                    .fill(colors.muted)
                    .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.6))
            )
            .frame(minHeight: TownSpacing.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("interface_layout.pill")
        .accessibilityLabel(switchLabel)
        .accessibilityValue(shortLabel)
    }
}

/// Modal sheet rendering the two-card Everyday / Engineering layout switcher without any preview strip.
public struct InterfaceModeSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let currentChoice: InterfaceMode
    public let onChoose: (InterfaceMode) -> Void
    public let onDismiss: () -> Void

    public init(
        currentChoice: InterfaceMode,
        onChoose: @escaping (InterfaceMode) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.currentChoice = currentChoice
        self.onChoose = onChoose
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                InterfaceLayoutSwitcherCard(activeMode: currentChoice) { next in
                    onChoose(next)
                    onDismiss()
                }
                .padding(16)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("mode_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language), action: onDismiss)
                }
            }
        }
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
    }
}

/// Retired temporary preview strip retained as an empty compatibility symbol.
@available(*, deprecated, message: "Temporary preview bar is retired in favor of symmetric hot-switching.")
public struct ModePreviewBanner: View {
    public let onReturnToSimple: () -> Void
    public let onSetExpertDefault: () -> Void

    public init(onReturnToSimple: @escaping () -> Void, onSetExpertDefault: @escaping () -> Void) {
        self.onReturnToSimple = onReturnToSimple
        self.onSetExpertDefault = onSetExpertDefault
    }

    public var body: some View {
        EmptyView()
    }
}

/// Retired graduation invitation banner retained as an empty compatibility symbol.
@available(*, deprecated, message: "Graduation invitation banner is retired in favor of symmetric hot-switching.")
public struct ModeInvitationBanner: View {
    public let reason: AdvancedAction
    public let onStaySimple: () -> Void
    public let onPreviewExpert: () -> Void
    public let onClose: () -> Void

    public init(
        reason: AdvancedAction,
        onStaySimple: @escaping () -> Void,
        onPreviewExpert: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self.reason = reason
        self.onStaySimple = onStaySimple
        self.onPreviewExpert = onPreviewExpert
        self.onClose = onClose
    }

    public var body: some View {
        EmptyView()
    }
}

/// Compact activity link shown on Everyday mode screens when Live has active or pending items.
public struct SimpleActivityRow: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let pendingCount: Int
    public let hasActiveRooms: Bool
    public let onOpenLive: () -> Void

    public init(pendingCount: Int, hasActiveRooms: Bool, onOpenLive: @escaping () -> Void) {
        self.pendingCount = pendingCount
        self.hasActiveRooms = hasActiveRooms
        self.onOpenLive = onOpenLive
    }

    public var body: some View {
        if pendingCount > 0 || hasActiveRooms {
            Button(action: onOpenLive) {
                HStack(spacing: 8) {
                    Circle()
                        .fill(pendingCount > 0 ? colors.warn : colors.infoDot)
                        .frame(width: 7, height: 7)
                    Text(
                        pendingCount > 0
                            ? TownL10n.format("mode_pending", language: language, Int64(pendingCount))
                            : TownL10n.string("mode_live", language: language)
                    )
                    .font(TownTypography.meta.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                    Spacer()
                    TownIcon(.townChevronRight, size: 14, tint: colors.inkSubtle)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: TownSpacing.touchTarget)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .fill(colors.muted)
                )
            }
            .buttonStyle(.plain)
            .padding(.horizontal, 16)
            .padding(.bottom, 6)
        }
    }
}

import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Top preview strip shown when a Simple-mode user previews Expert mode without changing their default.
public struct ModePreviewBanner: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let onReturnToSimple: () -> Void
    public let onSetExpertDefault: () -> Void

    public init(onReturnToSimple: @escaping () -> Void, onSetExpertDefault: @escaping () -> Void) {
        self.onReturnToSimple = onReturnToSimple
        self.onSetExpertDefault = onSetExpertDefault
    }

    public var body: some View {
        HStack(spacing: 8) {
            TownCompactButton(
                label: TownL10n.string("mode_return", language: language),
                action: onReturnToSimple
            )
            Spacer(minLength: 4)
            TownCompactButton(
                label: TownL10n.string("mode_default", language: language),
                primary: true,
                action: onSetExpertDefault
            )
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(colors.muted)
        .overlay(alignment: .bottom) {
            TownHairline()
        }
    }
}

/// Modal sheet allowing seamless switching between Simple, Expert, and temporary Expert preview.
public struct InterfaceModeSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let currentChoice: InterfaceMode
    public let isSimpleActive: Bool
    public let onChoose: (InterfaceMode) -> Void
    public let onPreviewExpert: () -> Void
    public let onDismiss: () -> Void

    public init(
        currentChoice: InterfaceMode,
        isSimpleActive: Bool,
        onChoose: @escaping (InterfaceMode) -> Void,
        onPreviewExpert: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.currentChoice = currentChoice
        self.isSimpleActive = isSimpleActive
        self.onChoose = onChoose
        self.onPreviewExpert = onPreviewExpert
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text(TownL10n.string("mode_local", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                        .padding(.horizontal, 4)

                    ForEach(InterfaceMode.allCases) { mode in
                        let isSimple = mode == .simple
                        TownSheetActionRow(
                            icon: isSimple ? .townRooms : .townWork,
                            label: TownL10n.string(isSimple ? "mode_simple" : "mode_expert", language: language),
                            subtitle: TownL10n.string(isSimple ? "mode_simple_hint" : "mode_expert_hint", language: language),
                            trailingText: currentChoice == mode ? TownL10n.string("mode_current", language: language) : nil,
                            showChevron: false,
                            selected: currentChoice == mode
                        ) {
                            onChoose(mode)
                            onDismiss()
                        }
                    }

                    if isSimpleActive {
                        TownSecondaryButton(
                            label: TownL10n.string("mode_preview", language: language),
                            leadingIcon: .townLive
                        ) {
                            onPreviewExpert()
                            onDismiss()
                        }
                        .padding(.top, 4)
                    }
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

/// Contextual Expert mode invitation banner shown on idle Rooms screen (mirrors Android `ModeInvitation`).
public struct ModeInvitationBanner: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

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

    private var reasonText: String {
        switch reason {
        case .routine: return TownL10n.string("mode_why_routine", language: language)
        case .terminal: return TownL10n.string("mode_why_terminal", language: language)
        case .jury: return TownL10n.string("mode_why_jury", language: language)
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                Text(reasonText)
                    .font(TownTypography.rowTitle)
                    .foregroundStyle(colors.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                TownCompactIconButton(
                    icon: .townClose,
                    accessibilityLabel: TownL10n.string("common_close", language: language),
                    tint: colors.inkMuted,
                    iconSize: 15,
                    action: onClose
                )
            }
            HStack(spacing: 8) {
                TownCompactButton(
                    label: TownL10n.string("mode_stay", language: language),
                    action: onStaySimple
                )
                TownCompactButton(
                    label: TownL10n.string("mode_preview", language: language),
                    primary: true,
                    action: onPreviewExpert
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(colors.muted)
        .overlay(alignment: .bottom) {
            TownHairline()
        }
    }
}

/// Compact activity link shown on Simple mode Rooms screen when Live has active or pending items.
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

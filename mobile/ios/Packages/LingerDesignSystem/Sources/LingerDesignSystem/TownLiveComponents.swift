import SwiftUI

// MARK: - Graphite Workbench Underline Tab Strip (1:1 with Android TownUnderlineTabs)

public struct TownUnderlineTabItem: Identifiable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let count: Int?
    public let isAttention: Bool

    public init(id: String, label: String, count: Int? = nil, isAttention: Bool = false) {
        self.id = id
        self.label = label
        self.count = count
        self.isAttention = isAttention
    }
}

public struct TownUnderlineTabs: View {
    @Environment(\.townColors) private var colors
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public let items: [TownUnderlineTabItem]
    public let selectedId: String
    public let onSelect: (String) -> Void

    public init(
        items: [TownUnderlineTabItem],
        selectedId: String,
        onSelect: @escaping (String) -> Void
    ) {
        self.items = items
        self.selectedId = selectedId
        self.onSelect = onSelect
    }

    public var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 14) {
                        ForEach(items) { item in
                            let selected = item.id == selectedId
                            Button {
                                onSelect(item.id)
                            } label: {
                                VStack(spacing: 8) {
                                    HStack(spacing: 5) {
                                        Text(item.label)
                                            .font(TownTypography.button.weight(selected ? .semibold : .regular))
                                            .foregroundStyle(selected ? colors.ink : colors.inkMuted)
                                            .lineLimit(1)
                                        if let count = item.count, count > 0 {
                                            let pillFill: Color = item.isAttention
                                                ? colors.needsYouBg
                                                : (selected ? colors.ink : colors.muted)
                                            let pillInk: Color = item.isAttention
                                                ? colors.needsYouInk
                                                : (selected ? colors.onPrimary : colors.inkSecondary)
                                            let pillStroke: Color = item.isAttention
                                                ? colors.needsYouBorder
                                                : Color.clear
                                            Text(TownBottomTabPresentation.formatCompactBadgeCount(count))
                                                .font(TownTypography.badge.weight(.semibold))
                                                .monospacedDigit()
                                                .foregroundStyle(pillInk)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 1.5)
                                                .background(
                                                    Capsule()
                                                        .fill(pillFill)
                                                        .overlay(
                                                            Capsule().stroke(pillStroke, lineWidth: item.isAttention ? 0.5 : 0)
                                                        )
                                                )
                                        }
                                    }
                                    .padding(.top, 9)

                                    Rectangle()
                                        .fill(selected ? colors.ink : Color.clear)
                                        .frame(height: 2)
                                }
                                .frame(minHeight: TownSpacing.touchTarget)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .id(item.id)
                            .accessibilityAddTraits(selected ? [.isSelected] : [])
                        }
                    }
                    .padding(.horizontal, 16)
                }
                .onAppear {
                    proxy.scrollTo(selectedId, anchor: .center)
                }
                .onChange(of: selectedId) { _, next in
                    if reduceMotion {
                        proxy.scrollTo(next, anchor: .center)
                    } else {
                        withAnimation(.easeOut(duration: 0.18)) {
                            proxy.scrollTo(next, anchor: .center)
                        }
                    }
                }
            }
            TownHairline(color: colors.borderHairline)
        }
        .sensoryFeedback(.selection, trigger: selectedId)
    }
}

// MARK: - Filter Chip (Compact Graphite Workbench Pill)

public struct TownFilterChip: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let selected: Bool
    public let dotColor: Color?
    public let count: Int?
    public let action: () -> Void

    public init(
        label: String,
        selected: Bool,
        dotColor: Color? = nil,
        count: Int? = nil,
        action: @escaping () -> Void
    ) {
        self.label = label
        self.selected = selected
        self.dotColor = dotColor
        self.count = count
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let dotColor {
                    Circle()
                        .fill(selected ? (colors.isDark ? dotColor : colors.onPrimary) : dotColor)
                        .frame(width: 6, height: 6)
                }
                Text(label)
                    .font(TownTypography.badge.weight(selected ? .semibold : .medium))
                    .foregroundStyle(selected ? colors.onPrimary : colors.inkSecondary)
                    .lineLimit(1)
                if let count, count > 0 {
                    Text("\(count)")
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(selected ? colors.onPrimary.opacity(0.85) : colors.inkMuted)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(minHeight: 32)
            .background(
                Capsule()
                    .fill(selected ? colors.ink : colors.surface)
                    .overlay(
                        Capsule()
                            .stroke(selected ? colors.ink : colors.borderHairline, lineWidth: 0.75)
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }
}

// MARK: - Empty State & Section Card

public struct TownEmptyState: View {
    @Environment(\.townColors) private var colors

    public let icon: TownIconName
    public let title: String
    public let subtitle: String
    public let actionLabel: String?
    public let onAction: (() -> Void)?

    public init(
        icon: TownIconName,
        title: String,
        subtitle: String,
        actionLabel: String? = nil,
        onAction: (() -> Void)? = nil
    ) {
        self.icon = icon
        self.title = title
        self.subtitle = subtitle
        self.actionLabel = actionLabel
        self.onAction = onAction
    }

    public var body: some View {
        VStack(spacing: 10) {
            ZStack {
                Circle()
                    .fill(colors.muted)
                    .frame(width: 44, height: 44)
                TownIcon(icon, size: 20, tint: colors.inkMuted)
            }
            Text(title)
                .font(TownTypography.cardTitle)
                .foregroundStyle(colors.ink)
                .multilineTextAlignment(.center)
            Text(subtitle)
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkMuted)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            if let actionLabel, let onAction {
                TownCompactButton(label: actionLabel, primary: false, action: onAction)
                    .padding(.top, 2)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 24)
        .padding(.vertical, 28)
    }
}

/// Graphite Workbench crisp hairline card container (zero glow, zero gradient).
public struct TownCard<Content: View>: View {
    @Environment(\.townColors) private var colors

    public let padding: CGFloat
    public let background: Color?
    public let borderColor: Color?
    private let content: Content

    public init(
        padding: CGFloat = TownSpacing.cardPadding,
        background: Color? = nil,
        borderColor: Color? = nil,
        @ViewBuilder content: () -> Content
    ) {
        self.padding = padding
        self.background = background
        self.borderColor = borderColor
        self.content = content()
    }

    public var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(background ?? colors.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .stroke(borderColor ?? colors.borderHairline, lineWidth: 0.75)
                    )
            )
    }
}

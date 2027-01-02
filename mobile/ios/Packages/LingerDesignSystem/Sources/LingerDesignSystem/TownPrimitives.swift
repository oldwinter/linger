import SwiftUI

/// Renders any synced Town & Graphite template SVG icon tinted cleanly.
public struct TownIcon: View {
    public let name: TownIconName
    public let size: CGFloat
    public let tint: Color

    public init(_ name: TownIconName, size: CGFloat = 20, tint: Color) {
        self.name = name
        self.size = size
        self.tint = tint
    }

    public var body: some View {
        Image(name.rawValue, bundle: .module)
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .foregroundStyle(tint)
            .accessibilityHidden(true)
    }
}

public struct TownHairline: View {
    @Environment(\.townColors) private var colors
    @Environment(\.displayScale) private var displayScale

    public let startInset: CGFloat
    public let color: Color?

    public init(startInset: CGFloat = 0, color: Color? = nil) {
        self.startInset = startInset
        self.color = color
    }

    public var body: some View {
        Rectangle()
            .fill(color ?? colors.borderHairline)
            .frame(height: max(0.5, 1.0 / displayScale))
            .padding(.leading, startInset)
    }
}

public struct TownBadge: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let dotColor: Color?
    public let background: Color?
    public let foreground: Color?
    public let borderColor: Color?

    public init(
        label: String,
        dotColor: Color? = nil,
        background: Color? = nil,
        foreground: Color? = nil,
        borderColor: Color? = nil
    ) {
        self.label = label
        self.dotColor = dotColor
        self.background = background
        self.foreground = foreground
        self.borderColor = borderColor
    }

    public init(
        text: String,
        tint: Color? = nil,
        background: Color? = nil,
        borderColor: Color? = nil
    ) {
        self.label = text
        self.dotColor = nil
        self.background = background
        self.foreground = tint
        self.borderColor = borderColor
    }

    public var body: some View {
        HStack(spacing: 5) {
            if let dotColor {
                Circle()
                    .fill(dotColor)
                    .frame(width: 6, height: 6)
            }
            Text(label)
                .font(TownTypography.badge)
                .monospacedDigit()
                .foregroundStyle(foreground ?? colors.inkSecondary)
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3.5)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.badge + 2, style: .continuous)
                .fill(background ?? colors.muted)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.badge + 2, style: .continuous)
                        .stroke(borderColor ?? Color.clear, lineWidth: borderColor == nil ? 0 : 0.5)
                )
        )
    }
}

/// Restrained warm-amber status pill for compact "Needs you" and pending approval indicators.
public struct TownNeedsYouStatusPill: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let isDanger: Bool

    public init(label: String, isDanger: Bool = false) {
        self.label = label
        self.isDanger = isDanger
    }

    public var body: some View {
        TownBadge(
            label: label,
            dotColor: isDanger ? colors.dangerDot : colors.needsYouInk,
            background: isDanger ? colors.dangerSoft : colors.needsYouBg,
            foreground: isDanger ? colors.danger : colors.needsYouInk,
            borderColor: isDanger ? colors.danger.opacity(0.28) : colors.needsYouBorder
        )
    }
}

/// Restrained warm-amber attention counter pill used for "Needs you" section headings and pending counts.
public struct TownNeedsYouPill: View {
    @Environment(\.townColors) private var colors

    public let count: Int
    public let accessibilityId: String?

    public init(count: Int, accessibilityId: String? = nil) {
        self.count = count
        self.accessibilityId = accessibilityId
    }

    public var body: some View {
        let labelText = Text(TownBottomTabPresentation.formatCompactBadgeCount(count))
            .font(TownTypography.badge.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(colors.needsYouInk)
            .lineLimit(1)

        Group {
            if let accessibilityId {
                labelText.accessibilityIdentifier(accessibilityId)
            } else {
                labelText
            }
        }
        .padding(.horizontal, 8)
        .frame(minWidth: 22, minHeight: 20)
        .background(
            Capsule()
                .fill(colors.needsYouBg)
                .overlay(Capsule().stroke(colors.needsYouBorder, lineWidth: 0.5))
        )
    }
}

/// Consistent 40x40pt neutral icon well keeping Home/Feed/Sessions leading columns vertically aligned.
public struct TownRowIconWell<Content: View>: View {
    @Environment(\.townColors) private var colors
    private let background: Color?
    private let border: Color?
    private let content: Content

    public init(
        background: Color? = nil,
        border: Color? = nil,
        @ViewBuilder content: () -> Content
    ) {
        self.background = background
        self.border = border
        self.content = content()
    }

    public var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .fill(background ?? colors.muted)
                .overlay(
                    RoundedRectangle(cornerRadius: 11, style: .continuous)
                        .stroke(border ?? colors.borderHairline, lineWidth: 0.5)
                )
            content
        }
        .frame(width: TownSpacing.rowIconWell, height: TownSpacing.rowIconWell)
    }
}

/// Instant tactile press feedback for list rows without loud highlight flashes; respects Reduce Motion.
public struct TownRowPressButtonStyle: ButtonStyle {
    @Environment(\.townColors) private var colors
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(configuration.isPressed ? colors.rowPressed : Color.clear)
            .opacity(configuration.isPressed && reduceMotion ? 0.84 : 1.0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

public struct ActivityHeading: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let count: Int?
    public let dotColor: Color?
    public let attention: Bool

    public init(_ label: String, count: Int? = nil, dotColor: Color? = nil, attention: Bool = false) {
        self.label = label
        self.count = count
        self.dotColor = dotColor
        self.attention = attention
    }

    public var body: some View {
        HStack(spacing: 8) {
            if let dotColor, !attention {
                Circle()
                    .fill(dotColor)
                    .frame(width: 8, height: 8)
            }
            Text(label)
                .font(TownTypography.eyebrow.weight(.semibold))
                .foregroundStyle(colors.inkSecondary)
            Spacer(minLength: 0)
            if let count {
                if attention && count > 0 {
                    TownNeedsYouPill(count: count)
                } else {
                    Text("\(count)")
                        .font(TownTypography.meta)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

public struct TownCompactIconButton: View {
    @Environment(\.townColors) private var colors

    public let icon: TownIconName
    public let accessibilityLabel: String
    public let tint: Color?
    public let iconSize: CGFloat
    public let action: () -> Void

    public init(
        icon: TownIconName,
        accessibilityLabel: String,
        tint: Color? = nil,
        iconSize: CGFloat = 20,
        action: @escaping () -> Void
    ) {
        self.icon = icon
        self.accessibilityLabel = accessibilityLabel
        self.tint = tint
        self.iconSize = iconSize
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            TownIcon(icon, size: iconSize, tint: tint ?? colors.ink)
                .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel)
    }
}

/// Graphite Workbench root header matching Android's `WorkspaceHeader` (`Graphite.kt`).
/// Adapts gracefully to narrow screens and large Dynamic Type sizes.
public struct WorkspaceHeader<Actions: View, TitleActions: View>: View {
    @Environment(\.townColors) private var colors
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    public let brandTitle: String
    public let title: String
    public let hostLabel: String
    public let statusLabel: String
    public let statusDot: Color
    public let onHostTap: () -> Void
    private let actions: Actions
    private let titleActions: TitleActions

    public init(
        brandTitle: String = "LingerX",
        title: String,
        hostLabel: String,
        statusLabel: String,
        statusDot: Color,
        onHostTap: @escaping () -> Void,
        @ViewBuilder actions: () -> Actions = { EmptyView() },
        @ViewBuilder titleActions: () -> TitleActions = { EmptyView() }
    ) {
        self.brandTitle = brandTitle
        self.title = title
        self.hostLabel = hostLabel
        self.statusLabel = statusLabel
        self.statusDot = statusDot
        self.onHostTap = onHostTap
        self.actions = actions()
        self.titleActions = titleActions()
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 8) {
                if !dynamicTypeSize.isAccessibilitySize {
                    Text(brandTitle)
                        .font(.system(size: 19, weight: .semibold))
                        .tracking(-0.3)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                        .padding(.trailing, 4)
                }
                Button(action: onHostTap) {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(statusDot)
                            .frame(width: 7, height: 7)
                        Text(hostLabel)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        TownIcon(.townChevronDown, size: 12, tint: colors.inkMuted)
                    }
                    .frame(minHeight: TownSpacing.touchTarget, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(hostLabel), \(statusLabel)")

                Spacer(minLength: 4)
                actions
            }

            HStack(alignment: .center, spacing: 8) {
                Text(title)
                    .font(TownTypography.rootHeader)
                    .tracking(-0.45)
                    .foregroundStyle(colors.ink)
                    .lineLimit(2)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 4)
                titleActions
            }
            .frame(minHeight: 46)
        }
        .padding(.leading, 17)
        .padding(.trailing, 8)
    }
}

/// Coral floating voice control (`#FF7262`) matching Scheme A Graphite Workbench.
public struct FloatingCoralVoiceButton: View {
    @Environment(\.townColors) private var colors

    public let accessibilityLabel: String
    public let action: () -> Void

    public init(accessibilityLabel: String, action: @escaping () -> Void) {
        self.accessibilityLabel = accessibilityLabel
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            TownIcon(.townWaveform, size: 22, tint: colors.onFill)
                .frame(width: 54, height: 54)
                .background(
                    Circle()
                        .fill(colors.voiceAction)
                        .shadow(color: Color.black.opacity(colors.isDark ? 0.36 : 0.16), radius: 10, x: 0, y: 4)
                )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(accessibilityLabel)
    }
}

public struct TownToastBar: View {
    @Environment(\.townColors) private var colors

    public let message: String
    public let isError: Bool
    public let actionLabel: String?
    public let onAction: (() -> Void)?
    public let onDismiss: () -> Void

    public init(
        message: String,
        isError: Bool = false,
        actionLabel: String? = nil,
        onAction: (() -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.message = message
        self.isError = isError
        self.actionLabel = actionLabel
        self.onAction = onAction
        self.onDismiss = onDismiss
    }

    public var body: some View {
        HStack(spacing: 10) {
            Circle()
                .fill(isError ? colors.dangerDot : colors.successDot)
                .frame(width: 8, height: 8)
            Text(message)
                .font(TownTypography.meta)
                .foregroundStyle(colors.ink)
                .lineLimit(2)
            Spacer(minLength: 4)
            if let actionLabel, let onAction {
                Button(action: onAction) {
                    Text(actionLabel)
                        .font(TownTypography.button)
                        .foregroundStyle(colors.info)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                }
                .buttonStyle(.plain)
            }
            Button(action: onDismiss) {
                TownIcon(.townClose, size: 14, tint: colors.inkMuted)
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.surfaceElevated)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
                .shadow(color: Color.black.opacity(colors.isDark ? 0.40 : 0.12), radius: 12, x: 0, y: 4)
        )
    }
}

/// Desktop-matched blue-white settings profile cover (`profile_background.png`).
/// Strictly displays only the current tenant-matched human display name and cached portrait,
/// falling back gracefully to initials or the neutral person icon without leaking prior accounts.
public struct SettingsProfileCoverView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    public let displayName: String
    public let seed: String
    public let isMatchedActor: Bool
    public let cachedPortraitData: Data?

    public init(
        displayName: String,
        seed: String,
        isMatchedActor: Bool = false,
        cachedPortraitData: Data? = nil
    ) {
        self.displayName = displayName
        self.seed = seed
        self.isMatchedActor = isMatchedActor
        self.cachedPortraitData = cachedPortraitData
    }

    public var body: some View {
        if !dynamicTypeSize.isAccessibilitySize {
            ZStack(alignment: .topLeading) {
                Image("profile_background", bundle: .module)
                    .resizable()
                    .scaledToFill()
                    .frame(maxWidth: .infinity)
                    .frame(height: 88)
                    .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))

                HStack(alignment: .bottom, spacing: 12) {
                    avatarWell
                    Text(displayName)
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                        .padding(.bottom, 6)
                    Spacer(minLength: 0)
                }
                .padding(.leading, 12)
                .padding(.top, 60)
                .accessibilityElement(children: .combine)
            }
        }
    }

    @ViewBuilder
    private var avatarWell: some View {
        ZStack {
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.attentionSurface)
                .frame(width: 54, height: 54)

            if let data = cachedPortraitData, let uiImage = UIImage(data: data) {
                Image(uiImage: uiImage)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 54, height: 54)
                    .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
            } else if isMatchedActor {
                TownHumanInitialAvatarView(displayName: displayName, seed: seed, size: 54)
            } else {
                TownIcon(.graphitePerson, size: 26, tint: colors.inkSecondary)
            }
        }
        .padding(3)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.canvas)
        )
    }
}

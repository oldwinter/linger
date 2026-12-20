import SwiftUI

// MARK: - Buttons

public struct TownPrimaryButton: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let leadingIcon: TownIconName?
    public let loading: Bool
    public let enabled: Bool
    public let action: () -> Void

    public init(
        label: String,
        leadingIcon: TownIconName? = nil,
        loading: Bool = false,
        enabled: Bool = true,
        action: @escaping () -> Void
    ) {
        self.label = label
        self.leadingIcon = leadingIcon
        self.loading = loading
        self.enabled = enabled
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if loading {
                    ProgressView()
                        .controlSize(.small)
                        .tint(colors.onPrimary)
                } else if let leadingIcon {
                    TownIcon(leadingIcon, size: 16, tint: colors.onPrimary)
                }
                Text(label)
                    .font(TownTypography.button)
                    .foregroundStyle(colors.onPrimary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .frame(minHeight: TownSpacing.touchTarget)
            .padding(.horizontal, 14)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                    .fill(enabled && !loading ? colors.ink : colors.ink.opacity(0.42))
            )
        }
        .buttonStyle(.plain)
        .disabled(!enabled || loading)
    }
}

public struct TownSecondaryButton: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let leadingIcon: TownIconName?
    public let loading: Bool
    public let enabled: Bool
    public let destructive: Bool
    public let action: () -> Void

    public init(
        label: String,
        leadingIcon: TownIconName? = nil,
        loading: Bool = false,
        enabled: Bool = true,
        destructive: Bool = false,
        action: @escaping () -> Void
    ) {
        self.label = label
        self.leadingIcon = leadingIcon
        self.loading = loading
        self.enabled = enabled
        self.destructive = destructive
        self.action = action
    }

    public var body: some View {
        let fg = destructive ? colors.danger : colors.ink
        let bg = destructive ? colors.dangerSoft : colors.muted
        let stroke = destructive ? colors.danger.opacity(0.28) : colors.borderHairline

        Button(action: action) {
            HStack(spacing: 8) {
                if loading {
                    ProgressView()
                        .controlSize(.small)
                        .tint(fg)
                } else if let leadingIcon {
                    TownIcon(leadingIcon, size: 16, tint: fg)
                }
                Text(label)
                    .font(TownTypography.button)
                    .foregroundStyle(fg)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .frame(minHeight: TownSpacing.touchTarget)
            .padding(.horizontal, 14)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                    .fill(bg)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                            .stroke(stroke, lineWidth: 0.75)
                    )
            )
            .opacity(enabled ? 1.0 : 0.50)
        }
        .buttonStyle(.plain)
        .disabled(!enabled || loading)
    }
}

public struct TownCompactButton: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let leadingIcon: TownIconName?
    public let primary: Bool
    public let destructive: Bool
    public let loading: Bool
    public let enabled: Bool
    public let fillWidth: Bool
    public let action: () -> Void

    public init(
        label: String,
        leadingIcon: TownIconName? = nil,
        primary: Bool = false,
        destructive: Bool = false,
        loading: Bool = false,
        enabled: Bool = true,
        fillWidth: Bool = false,
        action: @escaping () -> Void
    ) {
        self.label = label
        self.leadingIcon = leadingIcon
        self.primary = primary
        self.destructive = destructive
        self.loading = loading
        self.enabled = enabled
        self.fillWidth = fillWidth
        self.action = action
    }

    public var body: some View {
        let fg: Color = {
            if primary { return colors.onPrimary }
            if destructive { return colors.danger }
            return colors.ink
        }()
        let bg: Color = {
            if primary { return colors.ink }
            if destructive { return colors.dangerSoft }
            return colors.muted
        }()
        let border: Color = {
            if primary { return Color.clear }
            if destructive { return colors.danger.opacity(0.28) }
            return colors.borderHairline
        }()

        Button(action: action) {
            HStack(spacing: 6) {
                if loading {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(fg)
                } else if let leadingIcon {
                    TownIcon(leadingIcon, size: 14, tint: fg)
                }
                Text(label)
                    .font(TownTypography.badge.weight(.medium))
                    .foregroundStyle(fg)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: fillWidth ? .infinity : nil)
            .frame(minHeight: 36)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                    .fill(bg)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .stroke(border, lineWidth: 0.75)
                    )
            )
            .frame(minHeight: TownSpacing.touchTarget)
            .contentShape(Rectangle())
            .opacity(enabled ? 1.0 : 0.48)
        }
        .buttonStyle(.plain)
        .disabled(!enabled || loading)
    }
}

// MARK: - Banners & Inputs

public struct TownNoticeBanner: View {
    @Environment(\.townColors) private var colors

    public let message: String
    public let isError: Bool
    public let isWarning: Bool
    public let onDismiss: (() -> Void)?

    public init(
        message: String,
        isError: Bool = false,
        isWarning: Bool = false,
        onDismiss: (() -> Void)? = nil
    ) {
        self.message = message
        self.isError = isError
        self.isWarning = isWarning
        self.onDismiss = onDismiss
    }

    public var body: some View {
        let tint: Color = isError ? colors.danger : (isWarning ? colors.warnText : colors.info)
        let bg: Color = isError ? colors.dangerSoft : (isWarning ? colors.warnSoft : colors.muted)
        let border: Color = isError ? colors.danger.opacity(0.28) : (isWarning ? colors.warn.opacity(0.32) : colors.borderHairline)

        HStack(alignment: .top, spacing: 8) {
            TownIcon(isError || isWarning ? .townAlert : .townInfo, size: 15, tint: tint)
                .padding(.top, 2)
            Text(message)
                .font(TownTypography.meta)
                .foregroundStyle(tint)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if let onDismiss {
                Button(action: onDismiss) {
                    TownIcon(.townClose, size: 13, tint: tint)
                        .frame(width: 28, height: 28)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(bg)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(border, lineWidth: 0.75)
                )
        )
    }
}

public struct TownLabeledTextField: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let placeholder: String
    @Binding public var text: String
    public let isSecure: Bool
    public let leadingIcon: TownIconName?
    public let keyboardType: UIKeyboardType
    public let autocapitalization: TextInputAutocapitalization
    public let enabled: Bool
    public let monospaced: Bool
    public let onSubmit: (() -> Void)?

    @State private var revealSecret = false

    public init(
        label: String = "",
        placeholder: String = "",
        text: Binding<String>,
        isSecure: Bool = false,
        leadingIcon: TownIconName? = nil,
        keyboardType: UIKeyboardType = .default,
        autocapitalization: TextInputAutocapitalization = .never,
        enabled: Bool = true,
        monospaced: Bool = false,
        onSubmit: (() -> Void)? = nil
    ) {
        self.label = label
        self.placeholder = placeholder
        self._text = text
        self.isSecure = isSecure
        self.leadingIcon = leadingIcon
        self.keyboardType = keyboardType
        self.autocapitalization = autocapitalization
        self.enabled = enabled
        self.monospaced = monospaced
        self.onSubmit = onSubmit
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !label.isEmpty {
                Text(label)
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkSecondary)
            }
            HStack(spacing: 8) {
                if let leadingIcon {
                    TownIcon(leadingIcon, size: 16, tint: colors.inkMuted)
                }
                Group {
                    if isSecure && !revealSecret {
                        SecureField(placeholder, text: $text)
                    } else {
                        TextField(placeholder, text: $text)
                    }
                }
                .font(monospaced ? TownTypography.code : TownTypography.body)
                .foregroundStyle(colors.ink)
                .tint(colors.focus)
                .keyboardType(keyboardType)
                .textInputAutocapitalization(autocapitalization)
                .autocorrectionDisabled(true)
                .disabled(!enabled)
                .onSubmit { onSubmit?() }

                if isSecure {
                    Button {
                        revealSecret.toggle()
                    } label: {
                        TownIcon(revealSecret ? .townEyeOff : .townEye, size: 16, tint: colors.inkMuted)
                            .frame(width: 32, height: 32)
                    }
                    .buttonStyle(.plain)
                } else if !text.isEmpty && enabled {
                    Button {
                        text = ""
                    } label: {
                        TownIcon(.townClose, size: 13, tint: colors.inkMuted)
                            .frame(width: 28, height: 28)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: TownSpacing.touchTarget)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                    .fill(colors.muted)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )
        }
    }
}

public struct TownSegmentedPill: View {
    @Environment(\.townColors) private var colors

    public let options: [(key: String, label: String)]
    public let selectedKey: String
    public let onSelect: (String) -> Void

    public init(
        options: [(key: String, label: String)],
        selectedKey: String,
        onSelect: @escaping (String) -> Void
    ) {
        self.options = options
        self.selectedKey = selectedKey
        self.onSelect = onSelect
    }

    public var body: some View {
        HStack(spacing: 2) {
            ForEach(options, id: \.key) { option in
                let selected = option.key == selectedKey
                Button {
                    onSelect(option.key)
                } label: {
                    Text(option.label)
                        .font(TownTypography.badge.weight(selected ? .semibold : .regular))
                        .foregroundStyle(selected ? colors.ink : colors.inkMuted)
                        .lineLimit(1)
                        .padding(.horizontal, 10)
                        .frame(minHeight: 28)
                        .background(
                            Capsule()
                                .fill(selected ? colors.surface : Color.clear)
                        )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(3)
        .background(
            Capsule()
                .fill(colors.muted)
                .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.75))
        )
    }
}

// MARK: - Sheet Rows & Confirmation Sheet

public struct TownSheetActionRow: View {
    @Environment(\.townColors) private var colors

    public let icon: TownIconName
    public let label: String
    public let subtitle: String?
    public let trailingText: String?
    public let destructive: Bool
    public let showChevron: Bool
    public let enabled: Bool
    public let selected: Bool
    public let action: () -> Void

    public init(
        icon: TownIconName,
        label: String,
        subtitle: String? = nil,
        trailingText: String? = nil,
        destructive: Bool = false,
        showChevron: Bool = true,
        enabled: Bool = true,
        selected: Bool = false,
        action: @escaping () -> Void
    ) {
        self.icon = icon
        self.label = label
        self.subtitle = subtitle
        self.trailingText = trailingText
        self.destructive = destructive
        self.showChevron = showChevron
        self.enabled = enabled
        self.selected = selected
        self.action = action
    }

    public var body: some View {
        let fg = destructive ? colors.danger : colors.ink
        let iconTint = destructive ? colors.danger : colors.inkSecondary

        Button(action: action) {
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                        .fill(destructive ? colors.dangerSoft : colors.muted)
                        .frame(width: 32, height: 32)
                    TownIcon(icon, size: 17, tint: iconTint)
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(label)
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(fg)
                        .multilineTextAlignment(.leading)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 6)

                if let trailingText, !trailingText.isEmpty {
                    Text(trailingText)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
                if selected {
                    TownIcon(.townCheck, size: 16, tint: colors.ink)
                } else if showChevron {
                    TownIcon(.townChevronRight, size: 15, tint: colors.inkSubtle)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(minHeight: 52)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(selected ? colors.selectedRow : Color.clear)
            )
            .contentShape(Rectangle())
            .opacity(enabled ? 1.0 : 0.48)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }
}

public struct TownConfirmSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let title: String
    public let bodyText: String
    public let confirmLabel: String
    public let destructive: Bool
    public let loading: Bool
    public let onCancel: () -> Void
    public let onConfirm: () -> Void

    public init(
        title: String,
        bodyText: String,
        confirmLabel: String,
        destructive: Bool = false,
        loading: Bool = false,
        onCancel: @escaping () -> Void,
        onConfirm: @escaping () -> Void
    ) {
        self.title = title
        self.bodyText = bodyText
        self.confirmLabel = confirmLabel
        self.destructive = destructive
        self.loading = loading
        self.onCancel = onCancel
        self.onConfirm = onConfirm
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(title)
                .font(TownTypography.subScreenTitle)
                .foregroundStyle(colors.ink)
            Text(bodyText)
                .font(TownTypography.body)
                .foregroundStyle(colors.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 10) {
                TownSecondaryButton(
                    label: TownL10n.string("common_cancel", language: language),
                    enabled: !loading,
                    action: onCancel
                )
                if destructive {
                    TownSecondaryButton(
                        label: confirmLabel,
                        loading: loading,
                        enabled: !loading,
                        destructive: true,
                        action: onConfirm
                    )
                } else {
                    TownPrimaryButton(
                        label: confirmLabel,
                        loading: loading,
                        enabled: !loading,
                        action: onConfirm
                    )
                }
            }
            .padding(.top, 4)
        }
        .padding(20)
        .background(colors.surface)
        .presentationDetents([.height(250), .medium])
        .presentationDragIndicator(.visible)
    }
}

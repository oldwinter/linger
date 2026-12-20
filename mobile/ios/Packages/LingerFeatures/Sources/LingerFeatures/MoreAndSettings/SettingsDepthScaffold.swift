import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Shared Chrome & Card primitives for all Wave 9 Settings Depth sub-screens
/// (Scheme A Graphite Workbench flat hairline cards, readable switch tint, and back navigation).
public struct SettingsDepthScaffold<Content: View>: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let title: String
    public let subtitle: String?
    public let isLoading: Bool
    public let onBack: () -> Void
    public let onRefresh: (() -> Void)?
    @ViewBuilder public let content: () -> Content

    public init(
        title: String,
        subtitle: String? = nil,
        isLoading: Bool = false,
        onBack: @escaping () -> Void,
        onRefresh: (() -> Void)? = nil,
        @ViewBuilder content: @escaping () -> Content
    ) {
        self.title = title
        self.subtitle = subtitle
        self.isLoading = isLoading
        self.onBack = onBack
        self.onRefresh = onRefresh
        self.content = content
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                TownCompactIconButton(
                    icon: .townBack,
                    accessibilityLabel: TownL10n.string("sdepth_back_a11y", language: language),
                    action: onBack
                )
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                if let onRefresh {
                    TownCompactIconButton(
                        icon: .townRefresh,
                        accessibilityLabel: TownL10n.string("common_refresh", language: language),
                        action: onRefresh
                    )
                    .disabled(isLoading)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)

            if isLoading {
                ProgressView()
                    .progressViewStyle(.linear)
                    .tint(colors.ink)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    content()
                    Spacer(minLength: 28)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
            }
        }
        .background(colors.canvas)
        .navigationBarHidden(true)
    }
}

public struct SettingsDepthCard<Content: View>: View {
    @Environment(\.townColors) private var colors
    @ViewBuilder public let content: () -> Content

    public init(@ViewBuilder content: @escaping () -> Content) {
        self.content = content
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }
}

public struct SettingsDepthKeyValueRow: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let value: String
    public let monospaced: Bool

    public init(label: String, value: String, monospaced: Bool = false) {
        self.label = label
        self.value = value
        self.monospaced = monospaced
    }

    public var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label)
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkMuted)
            Spacer(minLength: 8)
            Text(value)
                .font(monospaced ? TownTypography.code : TownTypography.meta)
                .monospacedDigit()
                .foregroundStyle(colors.ink)
                .multilineTextAlignment(.trailing)
        }
    }
}

public struct SettingsDepthToggleRow: View {
    @Environment(\.townColors) private var colors

    public let title: String
    public let subtitle: String?
    public let isOn: Binding<Bool>
    public let enabled: Bool

    public init(
        title: String,
        subtitle: String? = nil,
        isOn: Binding<Bool>,
        enabled: Bool = true
    ) {
        self.title = title
        self.subtitle = subtitle
        self.isOn = isOn
        self.enabled = enabled
    }

    public var body: some View {
        Toggle(isOn: isOn) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(TownTypography.rowTitle)
                    .foregroundStyle(colors.ink)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                }
            }
        }
        .tint(colors.switchTint)
        .disabled(!enabled)
    }
}

public struct SettingsDepthEyebrow: View {
    @Environment(\.townColors) private var colors
    public let text: String

    public init(_ text: String) {
        self.text = text
    }

    public var body: some View {
        Text(text)
            .font(TownTypography.eyebrow)
            .foregroundStyle(colors.inkMuted)
            .padding(.top, 2)
            .padding(.leading, 2)
    }
}

/// Open-source licenses & privacy isolation modal presented from Settings -> About.
public struct OpenSourceLicensesSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    public let onDismiss: () -> Void

    public init(onDismiss: @escaping () -> Void) {
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    SettingsDepthCard {
                        Text(TownL10n.string("ios_w9_about_privacy_title", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.string("ios_w9_about_privacy_body", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkSecondary)
                    }

                    ForEach(OpenSourceLicenseCatalog.entries) { entry in
                        SettingsDepthCard {
                            HStack(alignment: .firstTextBaseline) {
                                Text(entry.name)
                                    .font(TownTypography.rowTitle.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                Spacer(minLength: 8)
                                TownBadge(label: entry.license)
                            }
                            Text(entry.note)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas)
            .navigationTitle(TownL10n.string("ios_w9_about_licenses_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_done", language: language), action: onDismiss)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

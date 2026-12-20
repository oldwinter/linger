import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

// MARK: - 6-Digit PIN + TOFU Fingerprint Sheet

public struct PinPairSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let defaultUrl: String
    public let autoProbe: Bool
    public let busy: Bool
    public let probe: PairProbeDTO?
    public let probeBusy: Bool
    public let errorMessage: String?
    public let onProbe: (String, Bool) -> Void
    public let onDismiss: () -> Void
    public let onConfirm: (String, String, String, Bool) -> Void

    @State private var url: String
    @State private var pin: String = ""
    @State private var allowHttp: Bool = false
    @State private var probedUrl: String?

    public init(
        defaultUrl: String,
        autoProbe: Bool,
        busy: Bool,
        probe: PairProbeDTO?,
        probeBusy: Bool,
        errorMessage: String?,
        onProbe: @escaping (String, Bool) -> Void,
        onDismiss: @escaping () -> Void,
        onConfirm: @escaping (String, String, String, Bool) -> Void
    ) {
        self.defaultUrl = defaultUrl
        self.autoProbe = autoProbe
        self.busy = busy
        self.probe = probe
        self.probeBusy = probeBusy
        self.errorMessage = errorMessage
        self.onProbe = onProbe
        self.onDismiss = onDismiss
        self.onConfirm = onConfirm
        self._url = State(initialValue: defaultUrl)
    }

    private var normalizedUrl: String { normalizePinHostUrl(url) }
    private var verified: PairProbeDTO? {
        guard let probe, let probedUrl, probedUrl == normalizedUrl else { return nil }
        return probe
    }
    private var isPlainHttp: Bool { normalizedUrl.lowercased().hasPrefix("http://") }
    private var needsProbe: Bool { !isPlainHttp && verified == nullValue }
    private var nullValue: PairProbeDTO? { nil }
    private var pairingWindowClosed: Bool { verified != nil && verified?.pairingOpen == false }
    private var plainHttpAllowed: Bool { !isPlainHttp || allowHttp }
    private var canSubmit: Bool {
        !normalizedUrl.isEmpty
            && pin.count == 6
            && !busy
            && !needsProbe
            && !pairingWindowClosed
            && plainHttpAllowed
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    TownLabeledTextField(
                        label: TownL10n.string("connect_pin_url_label", language: language),
                        placeholder: "https://192.168.1.42:48210",
                        text: Binding(
                            get: { url },
                            set: { next in
                                url = next
                                probedUrl = nil
                            }
                        ),
                        keyboardType: .URL,
                        enabled: !busy
                    )

                    TownSecondaryButton(
                        label: TownL10n.string(probeBusy ? "connect_pin_verifying" : "connect_pin_verify_action", language: language),
                        leadingIcon: .townShield,
                        loading: probeBusy,
                        enabled: !busy && !probeBusy && !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ) {
                        let target = normalizePinHostUrl(url)
                        if !target.isEmpty {
                            url = target
                            probedUrl = target
                            onProbe(target, allowHttp)
                        }
                    }

                    if let verified {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(TownL10n.string("connect_pin_fingerprint_label", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.inkMuted)
                            Text(verified.displayCode)
                                .font(TownTypography.code)
                                .foregroundStyle(colors.ink)
                            Text(TownL10n.string("connect_pin_fingerprint_hint", language: language))
                                .font(TownTypography.badge)
                                .foregroundStyle(colors.inkMuted)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .fill(colors.muted)
                        )

                        if pairingWindowClosed {
                            TownNoticeBanner(
                                message: TownL10n.string("connect_pin_window_closed", language: language),
                                isError: true
                            )
                        }
                    } else if !isPlainHttp {
                        Text(TownL10n.string("connect_pin_verify_required", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("connect_pin_code_label", language: language),
                        placeholder: "000000",
                        text: Binding(
                            get: { pin },
                            set: { next in
                                pin = String(next.filter(\.isNumber).prefix(6))
                            }
                        ),
                        keyboardType: .numberPad,
                        enabled: !busy,
                        monospaced: true,
                        onSubmit: {
                            if canSubmit {
                                onConfirm(normalizedUrl, pin, verified?.observedFingerprint ?? "", allowHttp)
                            }
                        }
                    )

                    AllowPlainHttpRow(
                        checked: Binding(
                            get: { allowHttp },
                            set: { next in
                                allowHttp = next
                                probedUrl = nil
                            }
                        ),
                        enabled: !busy
                    )

                    if let errorMessage, !errorMessage.isEmpty {
                        TownNoticeBanner(message: errorMessage, isError: true)
                    }

                    HStack(spacing: 10) {
                        TownSecondaryButton(
                            label: TownL10n.string("common_cancel", language: language),
                            enabled: !busy,
                            action: onDismiss
                        )
                        TownPrimaryButton(
                            label: TownL10n.string("connect_pin_confirm_action", language: language),
                            loading: busy,
                            enabled: canSubmit
                        ) {
                            onConfirm(normalizedUrl, pin, verified?.observedFingerprint ?? "", allowHttp)
                        }
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("connect_pair_code", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_close", language: language), action: onDismiss)
                        .disabled(busy)
                }
            }
        }
        .task {
            let target = normalizePinHostUrl(url)
            if autoProbe && !target.isEmpty && !target.lowercased().hasPrefix("http://") {
                probedUrl = target
                onProbe(target, false)
            }
        }
        .presentationDetents([.fraction(0.84), .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Manual Pairing URI / QR JSON / Tailscale URL Sheet

public struct ManualURISheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let busy: Bool
    public let errorMessage: String?
    public let onDismiss: () -> Void
    public let onConfirm: (String, Bool) -> Void

    @State private var uri: String = ""
    @State private var allowHttp: Bool = false

    public init(
        busy: Bool,
        errorMessage: String?,
        onDismiss: @escaping () -> Void,
        onConfirm: @escaping (String, Bool) -> Void
    ) {
        self.busy = busy
        self.errorMessage = errorMessage
        self.onDismiss = onDismiss
        self.onConfirm = onConfirm
    }

    private var parsedPreview: PendingPairConfirmation? {
        PairUriPreviewParser.parse(uri)
    }

    private var canSubmit: Bool {
        !uri.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !busy
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("ios_manual_input_hint", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)

                    TownLabeledTextField(
                        label: TownL10n.string("connect_manual_label", language: language),
                        placeholder: "lingerx://pair?...",
                        text: $uri,
                        leadingIcon: .townLink,
                        keyboardType: .URL,
                        enabled: !busy,
                        monospaced: true,
                        onSubmit: {
                            if canSubmit { onConfirm(uri, allowHttp) }
                        }
                    )

                    if let preview = parsedPreview {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                TownIcon(.townShield, size: 15, tint: colors.successDot)
                                Text(preview.hostName)
                                    .font(TownTypography.rowTitle.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                TownBadge(
                                    label: preview.isRelayUri
                                        ? TownL10n.string("pair_confirm_mode_relay", language: language)
                                        : TownL10n.string("pair_confirm_mode_lan", language: language),
                                    dotColor: preview.isRelayUri ? colors.warn : colors.successDot
                                )
                            }
                            Text(preview.targetAddress)
                                .font(TownTypography.code)
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(2)
                            if !preview.identitySummary.isEmpty {
                                Text(preview.identitySummary)
                                    .font(TownTypography.code)
                                    .foregroundStyle(colors.inkMuted)
                            }
                        }
                        .padding(12)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .fill(colors.muted)
                                .overlay(
                                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                        .stroke(colors.borderHairline, lineWidth: 0.75)
                                )
                        )
                    }

                    AllowPlainHttpRow(checked: $allowHttp, enabled: !busy)

                    if let errorMessage, !errorMessage.isEmpty {
                        TownNoticeBanner(message: errorMessage, isError: true)
                    }

                    HStack(spacing: 10) {
                        TownSecondaryButton(
                            label: TownL10n.string("common_cancel", language: language),
                            enabled: !busy,
                            action: onDismiss
                        )
                        TownPrimaryButton(
                            label: TownL10n.string("connect_pair_action", language: language),
                            loading: busy,
                            enabled: canSubmit
                        ) {
                            onConfirm(uri, allowHttp)
                        }
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("connect_manual_url", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        if let clip = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines),
                           !clip.isEmpty
                        {
                            uri = clip
                        }
                    } label: {
                        HStack(spacing: 4) {
                            TownIcon(.townLink, size: 14, tint: colors.ink)
                            Text(TownL10n.string("connect_paste_link", language: language))
                                .font(TownTypography.badge.weight(.medium))
                                .foregroundStyle(colors.ink)
                        }
                    }
                    .disabled(busy)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Direct TeamHub Account Sign-In Sheet

public struct DirectLoginSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let busy: Bool
    public let errorMessage: String?
    public let onDismiss: () -> Void
    public let onConfirm: (String, String, String, Bool) -> Void

    @State private var url: String = "https://"
    @State private var email: String = ""
    @State private var password: String = ""
    @State private var allowHttp: Bool = false

    public init(
        busy: Bool,
        errorMessage: String?,
        onDismiss: @escaping () -> Void,
        onConfirm: @escaping (String, String, String, Bool) -> Void
    ) {
        self.busy = busy
        self.errorMessage = errorMessage
        self.onDismiss = onDismiss
        self.onConfirm = onConfirm
    }

    private var canSubmit: Bool {
        let cleanUrl = url.trimmingCharacters(in: .whitespacesAndNewlines)
        let validUrl = !cleanUrl.isEmpty && cleanUrl != "https://" && cleanUrl != "http://"
        return validUrl
            && !email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !password.isEmpty
            && !busy
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    TownLabeledTextField(
                        label: TownL10n.string("connect_login_url_label", language: language),
                        placeholder: "https://teamhub.example.com",
                        text: $url,
                        keyboardType: .URL,
                        enabled: !busy
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("connect_login_email_label", language: language),
                        placeholder: "alex@example.com",
                        text: $email,
                        keyboardType: .emailAddress,
                        enabled: !busy
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("connect_login_password_label", language: language),
                        placeholder: "••••••••",
                        text: $password,
                        isSecure: true,
                        enabled: !busy,
                        onSubmit: {
                            if canSubmit { onConfirm(url, email, password, allowHttp) }
                        }
                    )

                    AllowPlainHttpRow(checked: $allowHttp, enabled: !busy)

                    if let errorMessage, !errorMessage.isEmpty {
                        TownNoticeBanner(message: errorMessage, isError: true)
                    }

                    HStack(spacing: 10) {
                        TownSecondaryButton(
                            label: TownL10n.string("common_cancel", language: language),
                            enabled: !busy,
                            action: onDismiss
                        )
                        TownPrimaryButton(
                            label: TownL10n.string("connect_direct_login_action", language: language),
                            loading: busy,
                            enabled: canSubmit
                        ) {
                            onConfirm(url, email, password, allowHttp)
                        }
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("connect_direct_login", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_close", language: language), action: onDismiss)
                        .disabled(busy)
                }
            }
        }
        .presentationDetents([.fraction(0.84), .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Relay Pending Verification & Icebreaker Cards

public struct RelayPendingVerificationCard: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let code: String
    public let onCancel: () -> Void

    public init(code: String, onCancel: @escaping () -> Void) {
        self.code = code
        self.onCancel = onCancel
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                TownIcon(.townShield, size: 16, tint: colors.ink)
                Text(TownL10n.string("connect_relay_verify_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Spacer()
                ProgressView()
                    .controlSize(.small)
                    .tint(colors.inkMuted)
            }

            Text(formatRelayConfirmationCode(code))
                .font(.system(size: 28, weight: .semibold, design: .monospaced))
                .monospacedDigit()
                .tracking(4)
                .foregroundStyle(colors.ink)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(colors.surface)
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                )

            Text(TownL10n.string("connect_relay_verify_hint", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)

            HStack {
                Text(TownL10n.string("connect_relay_verify_waiting", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
                Spacer()
                TownCompactButton(
                    label: TownL10n.string("common_cancel", language: language),
                    destructive: true,
                    action: onCancel
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(colors.muted)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(colors.ink.opacity(0.20), lineWidth: 1)
                )
        )
    }
}

public struct ConnectNoDesktopIcebreakerCard: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let onEnterDemo: () -> Void
    private let guideURL = "https://github.com/oldwinter/linger/releases"

    public init(onEnterDemo: @escaping () -> Void) {
        self.onEnterDemo = onEnterDemo
    }

    public var body: some View {
        let shareBody = TownL10n.format("onboarding_connect_share_body", language: language, guideURL)

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(colors.successSoft)
                        .frame(width: 26, height: 26)
                    TownIcon(.townQr, size: 15, tint: colors.successText)
                }
                Text(TownL10n.string("onboarding_connect_icebreaker_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
            }

            Text(TownL10n.string("onboarding_connect_icebreaker_body", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)
                .fixedSize(horizontal: false, vertical: true)

            HStack(spacing: 8) {
                TownCompactButton(
                    label: TownL10n.string("onboarding_connect_try_demo", language: language),
                    primary: true,
                    action: onEnterDemo
                )
                ShareLink(
                    item: shareBody,
                    subject: Text(TownL10n.string("onboarding_connect_share_subject", language: language))
                ) {
                    Text(TownL10n.string("onboarding_connect_share_guide", language: language))
                        .font(TownTypography.badge.weight(.medium))
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 36)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .fill(colors.muted)
                                .overlay(
                                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                        .stroke(colors.borderHairline, lineWidth: 0.75)
                                )
                        )
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }
}

public struct AllowPlainHttpRow: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Binding public var checked: Bool
    public let enabled: Bool

    public init(checked: Binding<Bool>, enabled: Bool) {
        self._checked = checked
        self.enabled = enabled
    }

    public var body: some View {
        Button {
            if enabled { checked.toggle() }
        } label: {
            HStack(spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(checked ? colors.ink : colors.muted)
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(checked ? colors.ink : colors.borderHairline, lineWidth: 1)
                        )
                        .frame(width: 20, height: 20)
                    if checked {
                        TownIcon(.townCheck, size: 13, tint: colors.onPrimary)
                    }
                }
                Text(TownL10n.string("connect_allow_http", language: language))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkSecondary)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 4)
            }
            .frame(minHeight: TownSpacing.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
    }
}

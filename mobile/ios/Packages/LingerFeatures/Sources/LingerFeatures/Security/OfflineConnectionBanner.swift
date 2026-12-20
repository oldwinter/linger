import LingerDesignSystem
import SwiftUI

/// Session expired / device revoked recovery banner mirroring Android `SessionExpiredRecoveryBanner.kt`.
public struct SessionExpiredRecoveryBanner: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let onRePair: () -> Void
    public let onReconnect: () -> Void

    public init(onRePair: @escaping () -> Void, onReconnect: @escaping () -> Void) {
        self.onRePair = onRePair
        self.onReconnect = onReconnect
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                TownIcon(.townAlert, size: 16, tint: colors.danger)
                    .padding(.top, 1)
                Text(TownL10n.string("session_expired_banner", language: language))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.danger)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
            }
            HStack(spacing: 8) {
                TownCompactButton(
                    label: TownL10n.string("session_expired_repair_action", language: language),
                    primary: true,
                    fillWidth: true,
                    action: onRePair
                )
                TownCompactButton(
                    label: TownL10n.string("session_expired_reconnect_action", language: language),
                    fillWidth: true,
                    action: onReconnect
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(colors.dangerSoft)
        .overlay(alignment: .bottom) {
            TownHairline(color: colors.danger.opacity(0.25))
        }
    }
}

/// Calm offline / reconnecting banner keeping navigation paths open and reassuring the user
/// that unsent drafts remain intact on-device.
public struct OfflineWorkspaceBanner: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let hostName: String
    public let isReconnecting: Bool
    public let busy: Bool
    public let onReconnect: () -> Void
    public let onSwitchHost: () -> Void

    public init(
        hostName: String,
        isReconnecting: Bool,
        busy: Bool,
        onReconnect: @escaping () -> Void,
        onSwitchHost: @escaping () -> Void
    ) {
        self.hostName = hostName
        self.isReconnecting = isReconnecting
        self.busy = busy
        self.onReconnect = onReconnect
        self.onSwitchHost = onSwitchHost
    }

    public var body: some View {
        let accent = isReconnecting ? colors.warnText : colors.danger
        let bg = isReconnecting ? colors.warnSoft : colors.dangerSoft

        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                if isReconnecting {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(accent)
                        .padding(.top, 2)
                } else {
                    TownIcon(.townWifi, size: 15, tint: accent)
                        .padding(.top, 1)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(
                        isReconnecting
                            ? "\(hostName) · \(TownL10n.string("status_reconnecting", language: language))"
                            : "\(hostName) · \(TownL10n.string("ios_offline_banner_title", language: language))"
                    )
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(accent)

                    Text(
                        TownL10n.string(
                            isReconnecting ? "ios_reconnecting_banner_body" : "ios_offline_banner_body",
                            language: language
                        )
                    )
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 4)
            }

            HStack(spacing: 8) {
                TownCompactButton(
                    label: TownL10n.string("more_reconnect_action", language: language),
                    primary: true,
                    loading: busy,
                    enabled: !busy,
                    fillWidth: true,
                    action: onReconnect
                )
                TownCompactButton(
                    label: TownL10n.string("ios_host_switcher_title", language: language),
                    fillWidth: true,
                    action: onSwitchHost
                )
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(bg)
        .overlay(alignment: .bottom) {
            TownHairline(color: accent.opacity(0.25))
        }
    }
}

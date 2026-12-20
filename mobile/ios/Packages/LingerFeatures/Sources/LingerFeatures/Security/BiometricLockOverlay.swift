import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

/// Opaque background privacy shield + full biometric / passcode App Lock cover
/// mirroring Android `BiometricLockScreen.kt` with native iOS Face ID / Touch ID & Settings recovery.
public struct BiometricLockOverlay: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.openURL) private var openURL

    public let isLocked: Bool
    public let availability: BiometricAvailability
    public let isAuthenticating: Bool
    public let error: BiometricAuthError?
    public let onUnlockBiometric: () -> Void
    public let onUnlockPasscode: () -> Void
    public let onDismissError: () -> Void
    public let onRecoverDisableLock: () -> Void

    public init(
        isLocked: Bool,
        availability: BiometricAvailability,
        isAuthenticating: Bool,
        error: BiometricAuthError?,
        onUnlockBiometric: @escaping () -> Void,
        onUnlockPasscode: @escaping () -> Void,
        onDismissError: @escaping () -> Void,
        onRecoverDisableLock: @escaping () -> Void
    ) {
        self.isLocked = isLocked
        self.availability = availability
        self.isAuthenticating = isAuthenticating
        self.error = error
        self.onUnlockBiometric = onUnlockBiometric
        self.onUnlockPasscode = onUnlockPasscode
        self.onDismissError = onDismissError
        self.onRecoverDisableLock = onRecoverDisableLock
    }

    private var biometryLabel: String {
        switch availability.kind {
        case .faceID:
            return TownL10n.string("ios_lock_face_id", language: language)
        case .touchID:
            return TownL10n.string("ios_lock_touch_id", language: language)
        case .opticID:
            return "Optic ID"
        case .passcodeOnly, .none:
            return TownL10n.string("ios_lock_passcode", language: language)
        }
    }

    private var errorText: String? {
        guard let error else { return nil }
        switch error {
        case .lockout:
            return TownL10n.string("settings_lock_error_lockout", language: language)
        case .hardwareUnavailable:
            return TownL10n.string("settings_lock_error_hw_unavailable", language: language)
        case .passcodeNotSet:
            return TownL10n.string("settings_lock_unavailable_error", language: language)
        case .failed(let raw):
            return raw.isEmpty ? TownL10n.string("settings_lock_unavailable_error", language: language) : raw
        }
    }

    public var body: some View {
        ZStack {
            colors.canvas
                .ignoresSafeArea()

            if !isLocked {
                // Multitasking privacy shield shown while app is inactive / backgrounded.
                VStack(spacing: 14) {
                    Image("linger_brand_mark", bundle: TownL10n.resourceBundle)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 60, height: 60)
                        .clipShape(RoundedRectangle(cornerRadius: 15, style: .continuous))
                    Text(TownL10n.string("app_name", language: language))
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                    Text(TownL10n.string("ios_lock_privacy_shield_hint", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
                .padding(24)
            } else {
                GeometryReader { geo in
                    ScrollView {
                        VStack(spacing: 16) {
                            Image("linger_brand_mark", bundle: TownL10n.resourceBundle)
                                .resizable()
                                .scaledToFill()
                                .frame(width: 64, height: 64)
                                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))

                            Text(TownL10n.string("settings_lock_title", language: language))
                                .font(TownTypography.subScreenTitle)
                                .foregroundStyle(colors.ink)
                                .multilineTextAlignment(.center)

                            Text(
                                TownL10n.string(
                                    availability.isAvailable ? "settings_lock_subtitle" : "settings_lock_unavailable_subtitle",
                                    language: language
                                )
                            )
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .multilineTextAlignment(.center)

                            if let errorText {
                                TownNoticeBanner(message: errorText, isError: true, onDismiss: onDismissError)
                            }

                            if availability.isAvailable {
                                TownPrimaryButton(
                                    label: TownL10n.format("ios_lock_unlock_with_kind", language: language, biometryLabel),
                                    leadingIcon: .townShield,
                                    loading: isAuthenticating,
                                    enabled: !isAuthenticating,
                                    action: onUnlockBiometric
                                )

                                if availability.supportsPasscodeFallback && availability.kind != .passcodeOnly {
                                    TownSecondaryButton(
                                        label: TownL10n.string("ios_lock_use_passcode", language: language),
                                        leadingIcon: .townLock,
                                        enabled: !isAuthenticating,
                                        action: onUnlockPasscode
                                    )
                                }

                                if errorText != nil {
                                    TownSecondaryButton(
                                        label: TownL10n.string("settings_lock_open_security_settings", language: language),
                                        leadingIcon: .townSettings
                                    ) {
                                        if let url = URL(string: UIApplication.openSettingsURLString) {
                                            openURL(url)
                                        }
                                    }
                                }
                            } else {
                                TownNoticeBanner(
                                    message: TownL10n.string("settings_lock_unavailable_body", language: language),
                                    isWarning: true
                                )
                                TownPrimaryButton(
                                    label: TownL10n.string("settings_lock_open_security_settings", language: language),
                                    leadingIcon: .townSettings
                                ) {
                                    if let url = URL(string: UIApplication.openSettingsURLString) {
                                        openURL(url)
                                    }
                                }
                                TownSecondaryButton(
                                    label: TownL10n.string("settings_lock_recover_unlock", language: language),
                                    action: onRecoverDisableLock
                                )
                            }
                        }
                        .frame(maxWidth: 340)
                        .padding(.horizontal, 24)
                        .padding(.vertical, 36)
                        .frame(maxWidth: .infinity, minHeight: geo.size.height)
                    }
                    .scrollBounceBehavior(.basedOnSize)
                }
            }
        }
        .contentShape(Rectangle())
        .accessibilityAddTraits(.isModal)
    }
}

import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Explicit confirmation sheet required for every external `lingerx://pair` / `linger://pair`
/// deep link, preventing silent host swaps (1:1 with Android `DeepLinkPairConfirmSheet.kt`).
public struct DeepLinkPairConfirmSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let pending: PendingPairConfirmation
    public let activeHost: HostProfileDTO?
    public let busy: Bool
    public let onConfirm: () -> Void
    public let onDismiss: () -> Void

    public init(
        pending: PendingPairConfirmation,
        activeHost: HostProfileDTO?,
        busy: Bool,
        onConfirm: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.pending = pending
        self.activeHost = activeHost
        self.busy = busy
        self.onConfirm = onConfirm
        self.onDismiss = onDismiss
    }

    private var modeLabel: String {
        switch pending.mode {
        case .lan: return TownL10n.string("pair_confirm_mode_lan", language: language)
        case .tailscale: return TownL10n.string("pair_confirm_mode_tailscale", language: language)
        case .relay: return TownL10n.string("pair_confirm_mode_relay", language: language)
        case .direct: return TownL10n.string("pair_confirm_mode_direct", language: language)
        }
    }

    private var switchWarning: String {
        let activeLabel = (activeHost?.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? activeHost!.name.trimmingCharacters(in: .whitespacesAndNewlines)
            : (activeHost?.id.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
        if !activeLabel.isEmpty {
            return TownL10n.format("pair_confirm_switch_warning_active", language: language, activeLabel)
        }
        return TownL10n.string("pair_confirm_switch_warning_generic", language: language)
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("pair_confirm_subtitle", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)

                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 10) {
                            ZStack {
                                RoundedRectangle(cornerRadius: 9, style: .continuous)
                                    .fill(colors.surface)
                                    .frame(width: 34, height: 34)
                                TownIcon(.townShield, size: 17, tint: colors.ink)
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                Text(pending.hostName)
                                    .font(TownTypography.rowTitle.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                                Text(TownL10n.format("pair_confirm_mode_label", language: language, modeLabel))
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.inkMuted)
                            }
                            Spacer(minLength: 4)
                            TownBadge(label: modeLabel)
                        }

                        detailLine(
                            label: TownL10n.string("pair_confirm_address_label", language: language),
                            value: pending.targetAddress,
                            monospace: true
                        )

                        if let secondary = pending.secondaryEndpoint, !secondary.isEmpty {
                            detailLine(
                                label: TownL10n.string("pair_confirm_fallback_label", language: language),
                                value: secondary,
                                monospace: true
                            )
                        }

                        switch pending.identityKind {
                        case .tlsFingerprint:
                            detailLine(
                                label: TownL10n.string("pair_confirm_fp_label", language: language),
                                value: pending.identitySummary,
                                monospace: true
                            )
                        case .relayHostKey:
                            detailLine(
                                label: TownL10n.string("pair_confirm_relay_key_label", language: language),
                                value: pending.identitySummary,
                                monospace: true
                            )
                        case .none:
                            detailLine(
                                label: TownL10n.string("pair_confirm_security_label", language: language),
                                value: TownL10n.string("pair_confirm_unencrypted_value", language: language),
                                monospace: false
                            )
                        }

                        if let secondaryId = pending.secondaryIdentitySummary, !secondaryId.isEmpty {
                            detailLine(
                                label: TownL10n.string("pair_confirm_relay_key_label", language: language),
                                value: secondaryId,
                                monospace: true
                            )
                        }
                    }
                    .padding(14)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .fill(colors.muted)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )

                    if !pending.tlsEnabled {
                        TownNoticeBanner(
                            message: TownL10n.string("pair_confirm_plain_http_warning", language: language),
                            isError: true
                        )
                    }

                    TownNoticeBanner(message: switchWarning, isWarning: true)

                    HStack(spacing: 10) {
                        TownSecondaryButton(
                            label: TownL10n.string("common_cancel", language: language),
                            enabled: !busy,
                            action: onDismiss
                        )
                        TownPrimaryButton(
                            label: TownL10n.string("pair_confirm_action", language: language),
                            loading: busy,
                            enabled: !busy,
                            action: onConfirm
                        )
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .background(colors.surface)
            .navigationTitle(TownL10n.string("pair_confirm_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
        }
        .interactiveDismissDisabled(busy)
        .presentationDetents([.fraction(0.80), .large])
        .presentationDragIndicator(.visible)
    }

    private func detailLine(label: String, value: String, monospace: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)
            Text(value)
                .font(monospace ? TownTypography.code : TownTypography.meta)
                .foregroundStyle(colors.ink)
                .lineLimit(2)
        }
    }
}

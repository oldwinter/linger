import LingerCoreBridge
import LingerDesignSystem
import SwiftUI

/// Transparent 3-tier route badge (LAN Direct / Tailscale / E2EE Relay) with live RTT and E2EE lock,
/// mirroring Android `TransparentRouteBadge` (`ConnectRouteTransparency.kt`).
public struct TransparentRouteBadge: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let route: TransparentRouteBadgeState
    public let onDarkChrome: Bool
    public let compact: Bool

    public init(
        route: TransparentRouteBadgeState,
        onDarkChrome: Bool = false,
        compact: Bool = false
    ) {
        self.route = route
        self.onDarkChrome = onDarkChrome
        self.compact = compact
    }

    private var tierLabel: String {
        switch route.tier {
        case .lan: return TownL10n.string("route_badge_lan_direct", language: language)
        case .tailscale: return TownL10n.string("route_badge_tailscale", language: language)
        case .relay: return TownL10n.string("route_badge_e2ee_relay", language: language)
        case .unknown: return TownL10n.string("mode_route_unknown", language: language)
        }
    }

    private var dotColor: Color {
        switch route.tier {
        case .lan: return onDarkChrome ? colors.onPrimarySuccessDot : colors.successDot
        case .tailscale: return onDarkChrome ? colors.onPrimaryInfoDot : colors.infoDot
        case .relay: return onDarkChrome ? colors.onPrimaryWarnDot : colors.warn
        case .unknown: return onDarkChrome ? colors.viewfinderInk.opacity(0.50) : colors.inkSubtle
        }
    }

    private var bgColor: Color {
        if onDarkChrome {
            return route.tier == .relay
                ? colors.onPrimaryWarnDot.opacity(0.18)
                : colors.viewfinderInk.opacity(0.12)
        }
        switch route.tier {
        case .relay: return colors.warnSoft
        case .lan: return colors.successSoft
        case .tailscale, .unknown: return colors.surface
        }
    }

    private var borderColor: Color {
        if onDarkChrome {
            return route.tier == .relay
                ? colors.onPrimaryWarnDot.opacity(0.36)
                : colors.viewfinderInk.opacity(0.18)
        }
        switch route.tier {
        case .relay: return colors.warn.opacity(0.28)
        case .lan: return colors.successDot.opacity(0.22)
        case .tailscale, .unknown: return colors.borderHairline
        }
    }

    private var textColor: Color {
        if onDarkChrome { return colors.viewfinderInk }
        switch route.tier {
        case .relay: return colors.warnText
        case .lan: return colors.successText
        case .tailscale, .unknown: return colors.inkSecondary
        }
    }

    public var body: some View {
        HStack(spacing: 5) {
            Circle()
                .fill(dotColor)
                .frame(width: 6, height: 6)

            Text(tierLabel)
                .font(TownTypography.badge.weight(.medium))
                .foregroundStyle(textColor)
                .lineLimit(1)

            if route.rttMs > 0 {
                Text(TownL10n.format("route_badge_rtt_ms", language: language, Int64(route.rttMs)))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(onDarkChrome ? colors.viewfinderInk.opacity(0.78) : colors.inkMuted)
                    .lineLimit(1)
            }

            if route.isEndToEndEncrypted {
                TownIcon(.townLock, size: compact ? 11 : 12, tint: textColor)
            }
        }
        .padding(.horizontal, compact ? 7 : 9)
        .padding(.vertical, compact ? 3 : 4)
        .background(
            Capsule()
                .fill(bgColor)
                .overlay(Capsule().stroke(borderColor, lineWidth: 0.75))
        )
        .fixedSize(horizontal: true, vertical: false)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(
            route.isEndToEndEncrypted
                ? "\(tierLabel), \(TownL10n.string("route_e2ee_lock_a11y", language: language))"
                : tierLabel
        )
    }
}

public struct ConnectTopConnectionStatusBar: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let hostName: String
    public let phase: String
    public let online: Bool
    public let route: TransparentRouteBadgeState

    public init(hostName: String, phase: String, online: Bool, route: TransparentRouteBadgeState) {
        self.hostName = hostName
        self.phase = phase
        self.online = online
        self.route = route
    }

    private var statusDot: Color {
        if !online { return colors.onPrimaryDangerDot }
        switch phase {
        case "connected": return colors.onPrimarySuccessDot
        case "connecting", "reconnecting": return colors.onPrimaryWarnDot
        default: return colors.onPrimaryDangerDot
        }
    }

    private var statusLabel: String {
        if !online { return TownL10n.string("connect_status_bar_offline", language: language) }
        switch phase {
        case "connected": return TownL10n.string("connect_status_bar_connected", language: language)
        case "connecting", "reconnecting": return TownL10n.string("connect_status_bar_reconnecting", language: language)
        default: return TownL10n.string("status_disconnected", language: language)
        }
    }

    public var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusDot)
                .frame(width: 7, height: 7)

            VStack(alignment: .leading, spacing: 2) {
                Text("\(hostName) · \(statusLabel)")
                    .font(TownTypography.badge.weight(.medium))
                    .foregroundStyle(colors.viewfinderInk)
                    .lineLimit(1)

                if route.tier == .relay && !route.relayHost.isEmpty {
                    Text(TownL10n.format("route_relay_host_label", language: language, route.relayHost))
                        .font(TownTypography.code)
                        .foregroundStyle(colors.viewfinderInk.opacity(0.72))
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            TransparentRouteBadge(route: route, onDarkChrome: true, compact: true)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.viewfinderInk.opacity(0.11))
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.viewfinderInk.opacity(0.16), lineWidth: 0.75)
                )
        )
    }
}

public struct ActiveConnectionHostCard: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let host: HostProfileDTO
    public let phase: String
    public let online: Bool
    public let route: TransparentRouteBadgeState
    public let busy: Bool
    public let onTryLanUpgrade: () -> Void

    public init(
        host: HostProfileDTO,
        phase: String,
        online: Bool,
        route: TransparentRouteBadgeState,
        busy: Bool,
        onTryLanUpgrade: @escaping () -> Void
    ) {
        self.host = host
        self.phase = phase
        self.online = online
        self.route = route
        self.busy = busy
        self.onTryLanUpgrade = onTryLanUpgrade
    }

    private var statusDot: Color {
        if !online { return colors.dangerDot }
        switch phase {
        case "connected": return colors.successDot
        case "connecting", "reconnecting": return colors.warn
        default: return colors.dangerDot
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(colors.surface)
                        .frame(width: 36, height: 36)
                    TownIcon(.townCpu, size: 18, tint: colors.ink)
                }
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Circle().fill(statusDot).frame(width: 6, height: 6)
                        Text(host.name.isEmpty ? host.id : host.name)
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                    }
                    if route.tier == .relay && !route.relayHost.isEmpty {
                        Text(relaySecuritySummary)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
            }

            HStack(spacing: 8) {
                TransparentRouteBadge(route: route, onDarkChrome: false, compact: false)
                Spacer(minLength: 4)
                if route.canTryLanUpgrade && phase == "connected" && online {
                    TownCompactButton(
                        label: TownL10n.string("route_try_lan_upgrade", language: language),
                        enabled: !busy,
                        action: onTryLanUpgrade
                    )
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(colors.muted)
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }

    private var relaySecuritySummary: String {
        var parts = [TownL10n.format("route_relay_host_label", language: language, route.relayHost)]
        if route.staticPublicKeyPinned {
            parts.append(TownL10n.string("route_static_key_pinned", language: language))
        }
        if route.spkiPinned {
            parts.append(TownL10n.string("route_spki_pinned", language: language))
        }
        return parts.joined(separator: " · ")
    }
}

public struct DiscoveredHostRow: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let host: DiscoveredHostDTO
    public let busy: Bool
    public let onPair: () -> Void

    public init(host: DiscoveredHostDTO, busy: Bool, onPair: @escaping () -> Void) {
        self.host = host
        self.busy = busy
        self.onPair = onPair
    }

    public var body: some View {
        let hasFp = !(host.tlsFingerprint?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        let routeBadge = TransparentRouteBadgeState(
            tier: .lan,
            rttMs: 0,
            isEndToEndEncrypted: host.tls,
            relayHost: "",
            staticPublicKeyPinned: false,
            spkiPinned: host.tls && hasFp,
            spkiPinCount: (host.tls && hasFp) ? 1 : 0,
            preferredRoute: RoutePreference.auto,
            canTryLanUpgrade: false
        )

        HStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(colors.surface)
                    .frame(width: 40, height: 40)
                TownIcon(.townCpu, size: 20, tint: colors.ink)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(host.name.isEmpty ? host.host : host.name)
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)

                HStack(spacing: 6) {
                    TransparentRouteBadge(route: routeBadge, onDarkChrome: false, compact: true)
                    if !host.tls {
                        Text(TownL10n.string("route_unencrypted_hint", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.warnText)
                            .lineLimit(1)
                    } else if !host.pairingOpen {
                        Text(TownL10n.string("settings_connect_pairing_closed", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                }
            }
            Spacer(minLength: 4)

            Button(action: onPair) {
                HStack(spacing: 6) {
                    if busy {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(colors.onPrimary)
                    }
                    Text(TownL10n.string(busy ? "connect_pairing_busy" : "connect_pair_action", language: language))
                        .font(TownTypography.button)
                        .foregroundStyle(colors.onPrimary)
                }
                .padding(.horizontal, 15)
                .frame(height: 34)
                .background(Capsule().fill(busy ? colors.ink.opacity(0.8) : colors.ink))
                .frame(minHeight: TownSpacing.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(busy)
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(colors.muted)
        )
    }
}

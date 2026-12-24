import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Scheme A Graphite Workbench Computer Switcher sheet triggered from `WorkspaceHeader` on any root tab.
public struct HostSwitcherSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    public let onDismiss: () -> Void

    public init(store: LingerAppStore, onDismiss: @escaping () -> Void) {
        self.store = store
        self.onDismiss = onDismiss
    }

    private var savedHosts: [HostProfileDTO] {
        store.savedHosts
    }

    private var activeHostId: String? {
        store.activeHostProfile?.id
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("ios_host_switcher_subtitle", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)

                    if savedHosts.isEmpty {
                        TownNoticeBanner(
                            message: TownL10n.string("more_host_disconnected_subtitle", language: language),
                            isWarning: true
                        )
                    } else {
                        VStack(spacing: 0) {
                            ForEach(Array(savedHosts.enumerated()), id: \.element.id) { idx, host in
                                if idx > 0 {
                                    TownHairline(startInset: 14)
                                }
                                hostSwitcherRow(host, isActive: host.id == activeHostId)
                            }
                        }
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .fill(colors.surface)
                                .overlay(
                                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                        .stroke(colors.borderHairline, lineWidth: 0.75)
                                )
                        )
                    }

                    Text(TownL10n.string("ios_host_isolation_notice", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkSubtle)

                    VStack(spacing: 8) {
                        TownPrimaryButton(
                            label: TownL10n.string("ios_host_switcher_add", language: language),
                            leadingIcon: .townPlus
                        ) {
                            onDismiss()
                            store.openConnect(returnTo: store.route)
                        }
                        TownSecondaryButton(
                            label: TownL10n.string("ios_host_switcher_manage", language: language),
                            leadingIcon: .graphiteMonitor
                        ) {
                            onDismiss()
                            store.openMoreConnectionDetails()
                        }
                    }
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .background(colors.canvas)
            .navigationTitle(TownL10n.string("ios_host_switcher_title", language: language))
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

    private func hostSwitcherRow(_ host: HostProfileDTO, isActive: Bool) -> some View {
        let modeText: String = {
            switch host.mode {
            case "relay": return TownL10n.string("settings_host_mode_relay", language: language)
            case "direct": return TownL10n.string("settings_host_mode_direct", language: language)
            default: return TownL10n.string("settings_host_mode_companion", language: language)
            }
        }()
        let statusDot: Color = {
            if !isActive { return colors.inkSubtle }
            if store.core.demoMode { return colors.inkMuted }
            if !store.core.online || store.core.phase == "expired" || store.core.phase == "disconnected" {
                return colors.dangerDot
            }
            if store.core.phase == "connected" { return colors.successDot }
            return colors.warn
        }()

        return Button {
            if !isActive {
                Task {
                    await store.switchHost(host)
                    onDismiss()
                }
            } else {
                onDismiss()
                store.openMoreConnectionDetails()
            }
        } label: {
            HStack(spacing: 12) {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(isActive ? colors.attentionSurface : colors.muted)
                        .frame(width: 38, height: 38)
                    TownIcon(.graphiteMonitor, size: 20, tint: isActive ? colors.ink : colors.inkSecondary)
                }

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Circle().fill(statusDot).frame(width: 7, height: 7)
                        Text(host.name.isEmpty ? host.id : host.name)
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        if isActive {
                            TownBadge(
                                label: TownL10n.string("settings_host_active", language: language),
                                dotColor: statusDot
                            )
                        }
                    }

                    HStack(spacing: 6) {
                        Text(modeText)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        if host.hasRelayConfig {
                            TownBadge(label: TownL10n.string("settings_host_relay_ready", language: language))
                        }
                        if let rtt = host.lastRttMs, rtt > 0 {
                            Text("\(rtt) ms")
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkSubtle)
                        }
                    }

                    if let email = host.accountEmail, !email.isEmpty {
                        Text(email)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkSubtle)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)

                if isActive {
                    TownIcon(.townCheck, size: 16, tint: colors.ink)
                } else {
                    Text(TownL10n.string("settings_host_switch", language: language))
                        .font(TownTypography.badge.weight(.medium))
                        .foregroundStyle(colors.inkSecondary)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("switch.host." + host.id)
        .disabled(store.isBusy)
    }
}

/// Computer detail & management sheet: switch/default, rename, preferred route, live connection probe, and unpair.
public struct HostDetailSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let host: HostProfileDTO
    public let isActive: Bool
    public let busy: Bool
    public let probe: HostProbeDTO?
    public let onSwitch: () -> Void
    public let onRename: (String, String) -> Void
    public let onUpdateRelay: ((String) -> Void)?
    public let onSelectRoute: (String) -> Void
    public let onProbe: () -> Void
    public let onRequestUnpair: () -> Void
    public let onDismiss: () -> Void

    @State private var showRenameForm = false
    @State private var editedName: String
    @State private var editedTailscale: String
    @State private var showRelayForm = false
    @State private var editedRelayUrl: String
    @State private var showRoutePicker = false

    public init(
        host: HostProfileDTO,
        isActive: Bool,
        busy: Bool,
        probe: HostProbeDTO?,
        onSwitch: @escaping () -> Void,
        onRename: @escaping (String, String) -> Void,
        onUpdateRelay: ((String) -> Void)? = nil,
        onSelectRoute: @escaping (String) -> Void,
        onProbe: @escaping () -> Void,
        onRequestUnpair: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.host = host
        self.isActive = isActive
        self.busy = busy
        self.probe = probe
        self.onSwitch = onSwitch
        self.onRename = onRename
        self.onUpdateRelay = onUpdateRelay
        self.onSelectRoute = onSelectRoute
        self.onProbe = onProbe
        self.onRequestUnpair = onRequestUnpair
        self.onDismiss = onDismiss
        self._editedName = State(initialValue: host.name)
        self._editedTailscale = State(initialValue: host.tailscaleUrl ?? "")
        self._editedRelayUrl = State(initialValue: host.relayUrl ?? "")
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if !host.primaryUrl.isEmpty {
                        Text(host.primaryUrl)
                            .font(TownTypography.code)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.horizontal, 4)
                    }

                    if let probe {
                        TownNoticeBanner(
                            message: probe.reachable
                                ? TownL10n.format("ios_host_probe_ok", language: language, probe.via.uppercased(), Int64(probe.rttMs))
                                : (probe.error?.isEmpty == false ? probe.error! : TownL10n.string("ios_host_probe_failed", language: language)),
                            isError: !probe.reachable,
                            isWarning: false
                        )
                    }

                    if !isActive {
                        TownSheetActionRow(
                            icon: .townRefresh,
                            label: TownL10n.string("ios_host_set_default_action", language: language),
                            showChevron: false,
                            enabled: !busy
                        ) {
                            onSwitch()
                            onDismiss()
                        }
                    }

                    TownSheetActionRow(
                        icon: .townCompose,
                        label: TownL10n.string("ios_host_rename_action", language: language),
                        trailingText: host.name,
                        showChevron: true,
                        enabled: !busy
                    ) {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            showRenameForm.toggle()
                        }
                    }

                    if showRenameForm {
                        VStack(spacing: 10) {
                            TownLabeledTextField(
                                label: TownL10n.string("ios_host_rename_placeholder", language: language),
                                placeholder: host.name,
                                text: $editedName,
                                autocapitalization: .words,
                                enabled: !busy
                            )
                            TownLabeledTextField(
                                label: TownL10n.string("ios_host_tailscale_placeholder", language: language),
                                placeholder: "https://mac.tail99.ts.net:48210",
                                text: $editedTailscale,
                                keyboardType: .URL,
                                enabled: !busy
                            )
                            TownPrimaryButton(
                                label: TownL10n.string("common_save", language: language),
                                enabled: !busy && !editedName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            ) {
                                onRename(
                                    editedName.trimmingCharacters(in: .whitespacesAndNewlines),
                                    editedTailscale.trimmingCharacters(in: .whitespacesAndNewlines)
                                )
                                showRenameForm = false
                            }
                        }
                        .padding(12)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .fill(colors.muted)
                        )
                    }

                    if !host.routeOptions.isEmpty {
                        TownSheetActionRow(
                            icon: .townGlobe,
                            label: TownL10n.string("settings_route_label", language: language),
                            trailingText: routeDisplayLabel(host.effectivePreferredRoute),
                            showChevron: true,
                            enabled: !busy
                        ) {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                showRoutePicker.toggle()
                            }
                        }

                        if showRoutePicker {
                            VStack(spacing: 4) {
                                ForEach(host.routeOptions, id: \.self) { route in
                                    let isCurrent = route == host.effectivePreferredRoute
                                    TownSheetActionRow(
                                        icon: isCurrent ? .townCheck : .townGlobe,
                                        label: routeDisplayLabel(route),
                                        showChevron: false,
                                        selected: isCurrent
                                    ) {
                                        if !isCurrent { onSelectRoute(route) }
                                        showRoutePicker = false
                                    }
                                }
                            }
                            .padding(8)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                    .fill(colors.muted)
                            )
                        }
                    }

                    if let onUpdateRelay {
                        TownSheetActionRow(
                            icon: .townLink,
                            label: TownL10n.string("ios_w9_settings_relay_url_label", language: language),
                            trailingText: host.relayUrl?.isEmpty == false ? host.relayUrl! : TownL10n.string("sdepth_common_none", language: language),
                            showChevron: true,
                            enabled: !busy
                        ) {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                showRelayForm.toggle()
                            }
                        }

                        if showRelayForm {
                            VStack(spacing: 10) {
                                TownLabeledTextField(
                                    label: TownL10n.string("ios_w9_settings_relay_url_label", language: language),
                                    placeholder: TownL10n.string("ios_w9_settings_relay_url_ph", language: language),
                                    text: $editedRelayUrl,
                                    keyboardType: .URL,
                                    enabled: !busy
                                )
                                TownPrimaryButton(
                                    label: TownL10n.string("common_save", language: language),
                                    enabled: !busy
                                ) {
                                    onUpdateRelay(editedRelayUrl.trimmingCharacters(in: .whitespacesAndNewlines))
                                    showRelayForm = false
                                }
                            }
                            .padding(12)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                    .fill(colors.muted)
                            )
                        }
                    }

                    TownSheetActionRow(
                        icon: .townShield,
                        label: TownL10n.string("ios_host_probe_action", language: language),
                        showChevron: false,
                        enabled: !busy,
                        action: onProbe
                    )

                    TownHairline()

                    TownSheetActionRow(
                        icon: .townTrash,
                        label: TownL10n.string("settings_unpair", language: language),
                        destructive: true,
                        showChevron: false,
                        enabled: !busy
                    ) {
                        onDismiss()
                        onRequestUnpair()
                    }
                }
                .padding(16)
            }
            .background(colors.surface)
            .navigationTitle(host.name.isEmpty ? TownL10n.string("settings_host_actions_title", language: language) : host.name)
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

    private func routeDisplayLabel(_ route: String) -> String {
        switch route {
        case RoutePreference.lan: return TownL10n.string("settings_route_lan", language: language)
        case RoutePreference.tailscale: return TownL10n.string("settings_route_tailscale", language: language)
        case RoutePreference.relay: return TownL10n.string("settings_route_relay", language: language)
        default: return TownL10n.string("settings_route_auto", language: language)
        }
    }
}

/// Shareable diagnostics report sheet exported from Go `corebridge` `diagnostics` scope.
public struct DiagnosticsPreviewSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let reportText: String
    public let onDismiss: () -> Void

    public init(reportText: String, onDismiss: @escaping () -> Void) {
        self.reportText = reportText
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                ScrollView {
                    Text(reportText)
                        .font(TownTypography.code)
                        .foregroundStyle(colors.codePlateInk)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                }
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .fill(colors.codePlateBg)
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .stroke(colors.codePlateBorder, lineWidth: 0.75)
                        )
                )
                .padding(.horizontal, 16)

                HStack(spacing: 10) {
                    ShareLink(
                        item: reportText,
                        subject: Text(TownL10n.string("settings_diag_share_title", language: language))
                    ) {
                        HStack(spacing: 6) {
                            TownIcon(.townLink, size: 15, tint: colors.onPrimary)
                            Text(TownL10n.string("settings_diag_share_title", language: language))
                                .font(TownTypography.button)
                                .foregroundStyle(colors.onPrimary)
                        }
                        .frame(maxWidth: .infinity)
                        .frame(minHeight: TownSpacing.touchTarget)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control + 2, style: .continuous)
                                .fill(colors.ink)
                        )
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
            }
            .padding(.top, 12)
            .background(colors.surface)
            .navigationTitle(TownL10n.string("ios_diagnostics_preview_title", language: language))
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

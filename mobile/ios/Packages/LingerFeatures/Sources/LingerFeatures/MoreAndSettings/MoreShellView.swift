import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import UIKit

private enum MoreConfirmSheet: Identifiable {
    case disconnect
    case rotateToken
    case clearCache
    case unpair(HostProfileDTO)
    case revokeDevice(CompanionDeviceDTO)

    var id: String {
        switch self {
        case .disconnect: return "disconnect"
        case .rotateToken: return "rotateToken"
        case .clearCache: return "clearCache"
        case .unpair(let host): return "unpair:\(host.id)"
        case .revokeDevice(let device): return "revoke:\(device.deviceId)"
        }
    }
}

/// Scheme A Graphite Workbench 3-page More Hub (`HOME` / `CONNECTION` / `SETTINGS`),
/// achieving 1:1 Android Wave 9 Deep Settings parity: tenant-matched desktop blue-white
/// profile painting, Preferences & System grouping, exact-match Settings Search surfacing
/// collapsed tools (PR #1802), disk cache inspection, updater, licenses, and iOS extensions.
public struct MoreShellView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var workspaceToolsExpanded = false
    @State private var desktopToolsExpanded = false
    @State private var connectionOpenedFromSettings = false
    @State private var selectedHostDetail: HostProfileDTO?
    @State private var activeConfirm: MoreConfirmSheet?

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var activeHost: HostProfileDTO? {
        store.activeHostProfile
    }

    private var isConnected: Bool {
        store.core.demoMode || (store.effectiveOnline && store.effectivePhase == "connected")
    }

    private var hostSubtitle: String {
        if !store.effectiveOnline {
            return TownL10n.string("status_offline", language: language)
        }
        if store.core.demoMode && store.activeRouteBadge.tier == .lan && store.activeHostProfile?.id == "host_studio_mac" {
            return TownL10n.string("more_host_demo_subtitle", language: language)
        }
        switch store.effectivePhase {
        case "connected":
            let base = TownL10n.string("more_host_connected_subtitle", language: language)
            let rtt = store.activeRouteBadge.rttMs
            return rtt > 0 ? "\(base) · \(rtt) ms" : base
        case "connecting", "reconnecting":
            return TownL10n.string("more_host_reconnecting_subtitle", language: language)
        case "expired":
            return TownL10n.string("more_host_expired_subtitle", language: language)
        default:
            return TownL10n.string("more_host_disconnected_subtitle", language: language)
        }
    }

    public var body: some View {
        NavigationStack(path: $store.moreNavigationPath) {
            VStack(spacing: 0) {
                headerBar

                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            switch store.moreSubPage {
                            case .home:
                                homePageContent
                            case .connection:
                                connectionPageContent
                            case .settings:
                                settingsPageContent
                            }

                            Spacer(minLength: 28)
                        }
                        .padding(.horizontal, 16)
                        .padding(.top, 4)
                    }
                    .task(id: store.activeShowcaseSheet) {
                        guard store.activeShowcaseSheet == .coreHealth else { return }
                        store.moreSubPage = .settings
                        try? await Task.sleep(for: .milliseconds(350))
                        await store.runLiveCoreHealthCheck()
                        store.dismissToast()
                        withAnimation(.easeInOut(duration: 0.2)) {
                            proxy.scrollTo("coreHealth", anchor: .bottom)
                        }
                    }
                }
            }
            .background(store.moreSubPage == .home ? colors.canvasFlush : colors.canvas)
            .navigationBarHidden(true)
            .navigationDestination(for: HelpersNavDestination.self) { dest in
                switch dest {
                case .helpersList:
                    HelpersListView(store: store)
                case .helperDetail(let helperId):
                    HelperDetailView(store: store, helperId: helperId)
                case .archivedHelpers:
                    ArchivedHelpersView(store: store)
                case .roomChat(let roomId, _):
                    RoomChatView(
                        store: store,
                        roomId: roomId,
                        onBackOverride: {
                            store.popMoreNavigation()
                        }
                    )
                case .terminalsList:
                    TerminalsListView(store: store)
                case .terminalDetail(let address, let computerId, let preferConversation):
                    TerminalDetailView(
                        store: store,
                        address: address,
                        computerId: computerId,
                        preferConversation: preferConversation
                    )
                case .workspaceBrowser(let initialCwd):
                    WorkspaceBrowserView(store: store, initialCwd: initialCwd)
                case .briefing:
                    BriefingView(store: store)
                case .worldRadio:
                    WorldRadioView(store: store)
                case .pinnedCards:
                    PinnedCardsView(store: store)
                case .settingsDetail(let section):
                    settingsDetailDestination(section)
                }
            }
        }
        .task(id: "\(activeHost?.id ?? "")-\(store.core.phase)-\(store.moreSubPage.rawValue)") {
            await store.refreshCompanionDevices()
            store.syncWave6ControllersWithCurrentScope()
            store.refreshDiskCacheSizeNow()
            if !store.helpersController.loaded {
                await store.helpersController.loadHelpers(refresh: false)
            }
        }
        .sheet(item: $selectedHostDetail) { host in
            HostDetailSheet(
                host: host,
                isActive: host.id == activeHost?.id,
                busy: store.isBusy,
                probe: store.hostProbes[host.id],
                onSwitch: {
                    Task { await store.switchHost(host) }
                },
                onRename: { name, ts in
                    Task { await store.renameHost(host, newName: name, tailscaleUrl: ts) }
                },
                onUpdateRelay: { relayUrl in
                    Task { await store.updateHostRelay(host, relayUrl: relayUrl) }
                },
                onSelectRoute: { route in
                    Task { await store.setPreferredRoute(host: host, route: route) }
                },
                onProbe: {
                    Task { await store.probeHost(host) }
                },
                onRequestUnpair: {
                    activeConfirm = .unpair(host)
                },
                onDismiss: {
                    selectedHostDetail = nil
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(item: $activeConfirm) { confirm in
            confirmSheetContent(confirm)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
        .sheet(isPresented: $store.showLicensesSheet) {
            OpenSourceLicensesSheet {
                store.showLicensesSheet = false
            }
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(isPresented: Binding(
            get: { store.diagnosticsReportText != nil },
            set: { if !$0 { store.diagnosticsReportText = nil } }
        )) {
            if let report = store.diagnosticsReportText {
                DiagnosticsPreviewSheet(reportText: report) {
                    store.diagnosticsReportText = nil
                }
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
    }

    @ViewBuilder
    private func settingsDetailDestination(_ section: SettingsDetailSection) -> some View {
        switch section {
        case .companion:
            SettingsCompanionStatusView(store: store)
        case .rules:
            SettingsRulesView(store: store)
        case .profile:
            SettingsProfileView(store: store)
        case .integrations:
            SettingsIntegrationsView(store: store)
        case .edgeAI:
            SettingsEdgeAIView(store: store)
        case .privacyRouter:
            SettingsPrivacyRouterView(store: store)
        case .pushNotifications:
            SettingsPushView(store: store)
        case .labs:
            SettingsLabsView(store: store)
        case .iosExtensions:
            SettingsIOSExtensionsView(store: store)
        }
    }

    // MARK: - Header Bar

    @ViewBuilder
    private var headerBar: some View {
        let status = store.headerStatus(colors: colors)
        if store.moreSubPage == .home {
            WorkspaceHeader(
                title: TownL10n.string("tab_more", language: language),
                hostLabel: store.headerHostLabel,
                statusLabel: status.label,
                statusDot: status.dot,
                onHostTap: { store.showHostSwitcher = true }
            )
        } else {
            VStack(spacing: 8) {
                HStack(spacing: 4) {
                    TownCompactIconButton(
                        icon: .townBack,
                        accessibilityLabel: TownL10n.string("common_back", language: language)
                    ) {
                        navigateBackSubPage()
                    }
                    Text(
                        TownL10n.string(
                            store.moreSubPage == .settings ? "graphite_settings" : "more_section_connection",
                            language: language
                        )
                    )
                    .font(TownTypography.subScreenTitle)
                    .foregroundStyle(colors.ink)
                    Spacer()
                }
                .padding(.horizontal, 8)
                .padding(.top, 4)

                if store.moreSubPage == .settings {
                    TownLabeledTextField(
                        placeholder: TownL10n.string("graphite_find_settings", language: language),
                        text: $store.settingsSearchQuery,
                        leadingIcon: .townSearch
                    )
                    .padding(.horizontal, 16)
                    .padding(.bottom, 6)
                }
            }
        }
    }

    private func navigateBackSubPage() {
        if store.moreSubPage == .settings && !store.settingsSearchQuery.isEmpty {
            store.settingsSearchQuery = ""
        } else if store.moreSubPage == .connection && connectionOpenedFromSettings {
            connectionOpenedFromSettings = false
            store.moreSubPage = .settings
        } else {
            store.moreSubPage = .home
        }
    }

    // MARK: - Page 1: HOME (Single text-labeled Settings row + clean connection summary)

    @ViewBuilder
    private var homePageContent: some View {
        let status = store.headerStatus(colors: colors)
        let route = store.activeRouteBadge

        Button {
            connectionOpenedFromSettings = false
            store.moreSubPage = .connection
        } label: {
            HStack(spacing: 14) {
                TownIcon(.graphiteMonitor, size: 36, tint: colors.inkSecondary)
                VStack(alignment: .leading, spacing: 5) {
                    Text(activeHost?.name.isEmpty == false ? activeHost!.name : TownL10n.string("more_section_connection", language: language))
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    HStack(spacing: 6) {
                        Circle().fill(status.dot).frame(width: 8, height: 8)
                        Text(hostSubtitle)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkSecondary)
                            .lineLimit(1)
                    }
                    if isConnected && route.tier != .unknown {
                        TransparentRouteBadge(route: route, onDarkChrome: false, compact: true)
                    }
                }
                Spacer(minLength: 4)
                TownIcon(.townChevronRight, size: 15, tint: colors.inkSubtle)
            }
            .padding(.horizontal, 15)
            .padding(.vertical, 16)
            .background(cardSurface)
        }
        .buttonStyle(.plain)

        sectionEyebrow(TownL10n.string("graphite_common", language: language))

        VStack(spacing: 0) {
            helpersEntryRow
            TownHairline(startInset: 38)

            if store.isSimpleMode {
                workspaceRow(
                    icon: .townLive,
                    title: TownL10n.string("mode_live", language: language),
                    detail: store.totalPendingCount > 0
                        ? TownL10n.format("mode_pending", language: language, Int64(store.totalPendingCount))
                        : nil
                ) {
                    store.selectTab(.live)
                }
                TownHairline(startInset: 38)
            }

            workspaceRow(
                icon: .townWork,
                title: TownL10n.string("mode_work", language: language),
                detail: store.workActiveBadgeCount > 0
                    ? "\(store.workActiveBadgeCount)"
                    : nil
            ) {
                store.openWorkTab(segment: .issues)
            }
            TownHairline(startInset: 38)

            if store.isSimpleMode {
                workspaceRow(
                    icon: .townLibrary,
                    title: TownL10n.string("tab_library", language: language)
                ) {
                    store.selectTab(.library)
                }
                TownHairline(startInset: 38)
            }

            workspaceRow(
                icon: .townWaveform,
                title: TownL10n.string("companion_entry_quicktalk_title", language: language),
                tint: colors.voiceAction
            ) {
                store.openQuickTalk()
            }
            TownHairline(startInset: 38)

            // Single text-labeled Settings entry (Disconnect & Diagnostics live inside Connection detail)
            workspaceRow(
                icon: .townSettings,
                title: TownL10n.string("graphite_settings", language: language)
            ) {
                store.moreSubPage = .settings
            }

            if store.modeSession.isSimple && store.modeSession.history.canExplore && !store.lockController.isLocked {
                TownHairline(startInset: 38)
                workspaceRow(
                    icon: .townLive,
                    title: TownL10n.string("mode_explore", language: language)
                ) {
                    store.modeSession.markExplored()
                    store.previewExpertMode()
                }
            }
        }

        // Companion Surfaces (Voice, Morning Briefing, World Radio, Pinned Cards)
        sectionEyebrow(TownL10n.string("companion_more_section", language: language))

        VStack(spacing: 0) {
            workspaceRow(
                icon: .townPhone,
                title: TownL10n.string("ios_w8_voice_more_entry_title", language: language),
                tint: colors.voiceAction
            ) {
                Task { await store.startVoiceCall() }
            }
            TownHairline(startInset: 38)

            workspaceRow(
                icon: .townWaveform,
                title: TownL10n.string("companion_entry_briefing_title", language: language)
            ) {
                store.openBriefing()
            }
            TownHairline(startInset: 38)

            workspaceRow(
                icon: .townGlobe,
                title: TownL10n.string("world_radio_more_entry_title", language: language),
                detail: store.worldRadioController.isPlayingOrBuffering
                    ? TownL10n.string("world_radio_status_on_air", language: language)
                    : nil
            ) {
                store.openWorldRadio()
            }
            TownHairline(startInset: 38)

            workspaceRow(
                icon: .townPin,
                title: TownL10n.string("companion_entry_pinned_title", language: language),
                detail: store.companionSurfacesController.pinnedLoaded && !store.companionSurfacesController.pinnedItems.isEmpty
                    ? "\(store.companionSurfacesController.pinnedItems.count)"
                    : nil
            ) {
                store.openPinnedCards()
            }
        }

        // Desktop tools (visible in Expert mode or when blocked terminals exist; collapsible in Simple mode)
        let toolsVisible = !store.isSimpleMode || store.core.blockedTerminalCount > 0
        if toolsVisible {
            sectionEyebrow(TownL10n.string("workspace_more_section", language: language))
        } else {
            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    desktopToolsExpanded.toggle()
                }
            } label: {
                HStack {
                    Text(TownL10n.string("workspace_more_section", language: language))
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                    Spacer()
                    TownIcon(desktopToolsExpanded ? .townChevronUp : .townChevronDown, size: 15, tint: colors.inkMuted)
                }
                .padding(.vertical, 8)
            }
            .buttonStyle(.plain)
        }

        if toolsVisible || desktopToolsExpanded {
            VStack(spacing: 0) {
                workspaceRow(
                    icon: .townFolder,
                    title: TownL10n.string("graphite_device_files", language: language)
                ) {
                    store.openWorkspaceBrowser()
                }
                TownHairline(startInset: 38)
                workspaceRow(
                    icon: .townTerminal,
                    title: TownL10n.string("terminals_title", language: language),
                    detail: store.core.blockedTerminalCount > 0
                        ? "\(store.core.blockedTerminalCount)"
                        : nil
                ) {
                    store.openTerminals()
                }
            }
        }
    }

    // MARK: - Page 2: CONNECTION & DIAGNOSTICS

    private var helpersEntryRow: some View {
        let activeCount = store.helpersActiveCount
        let archivedCount = store.helpersArchivedCount
        let faces = store.helpersLeadingPreviewFaces
        let subtitle: String = {
            if activeCount > 0 && archivedCount > 0 {
                return TownL10n.format("helpers_entry_count_with_archived", language: language, activeCount, archivedCount)
            } else if activeCount > 0 {
                return TownL10n.format("helpers_entry_count", language: language, activeCount)
            } else {
                return TownL10n.string("helpers_entry_subtitle", language: language)
            }
        }()

        return Button {
            store.openHelpers()
        } label: {
            HStack(spacing: 12) {
                if faces.isEmpty {
                    TownIcon(.townSparkles, size: 19, tint: colors.inkSecondary)
                        .frame(width: 24)
                } else {
                    HelperFacesStrip(
                        helpers: faces,
                        avatars: store.helpersController.actorAvatars,
                        size: 24
                    )
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(TownL10n.string("helpers_title", language: language))
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                    Text(subtitle)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
                Spacer(minLength: 6)
                TownIcon(.townChevronRight, size: 14, tint: colors.inkSubtle)
            }
            .padding(.vertical, 12)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var connectionPageContent: some View {
        let status = store.headerStatus(colors: colors)
        let route = store.activeRouteBadge

        sectionEyebrow(TownL10n.string("more_section_connection", language: language))

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                TownIcon(.townCpu, size: 20, tint: colors.ink)
                VStack(alignment: .leading, spacing: 2) {
                    Text(activeHost?.name.isEmpty == false ? activeHost!.name : TownL10n.string("connect_nearby_heading", language: language))
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(hostSubtitle)
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                TownBadge(label: status.label, dotColor: status.dot)
            }

            if isConnected && route.tier != .unknown {
                HStack(spacing: 8) {
                    TransparentRouteBadge(route: route, onDarkChrome: false, compact: true)
                    if route.tier == .relay && !route.relayHost.isEmpty {
                        Text(TownL10n.format("route_relay_host_label", language: language, route.relayHost))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if route.canTryLanUpgrade && store.effectiveOnline {
                        TownCompactButton(
                            label: TownL10n.string("route_try_lan_upgrade", language: language),
                            enabled: !store.isBusy
                        ) {
                            Task { await store.tryLanUpgrade() }
                        }
                    }
                }
            }

            TownHairline()

            SettingsDepthToggleRow(
                title: TownL10n.string("ios_w9_settings_network_airplane_label", language: language),
                subtitle: TownL10n.string("ios_w9_settings_network_airplane_hint", language: language),
                isOn: Binding(
                    get: { store.offlinePreviewEnabled },
                    set: { store.setOfflinePreview($0) }
                )
            )

            TownHairline()

            HStack(spacing: 8) {
                TownCompactButton(
                    label: TownL10n.string("more_pair_action", language: language),
                    fillWidth: true
                ) {
                    store.openConnect(returnTo: .main(.more))
                }
                TownCompactButton(
                    label: TownL10n.string(isConnected ? "common_refresh" : "more_reconnect_action", language: language),
                    loading: store.isRefreshing,
                    fillWidth: true
                ) {
                    Task {
                        await store.reconnectActiveHost()
                        if isConnected {
                            store.showToast(TownL10n.string("more_refreshed_toast", language: language))
                        }
                    }
                }
                TownCompactButton(
                    label: TownL10n.string("more_disconnect_action", language: language),
                    destructive: true,
                    fillWidth: true
                ) {
                    activeConfirm = .disconnect
                }
            }

            if let host = activeHost, !host.routeOptions.isEmpty {
                TownHairline()
                Button {
                    selectedHostDetail = host
                } label: {
                    HStack {
                        Text(TownL10n.string("settings_route_label", language: language))
                            .font(TownTypography.rowTitle)
                            .foregroundStyle(colors.ink)
                        Spacer()
                        Text(routeDisplayLabel(host.effectivePreferredRoute))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                        TownIcon(.townChevronRight, size: 15, tint: colors.inkSubtle)
                    }
                    .frame(minHeight: 40)
                }
                .buttonStyle(.plain)
            }

            TownHairline()

            HStack(spacing: 8) {
                if let host = activeHost, host.canRotateToken && store.core.isConnected && !store.core.demoMode {
                    TownCompactButton(
                        label: TownL10n.string("settings_rotate_token", language: language),
                        enabled: !store.isBusy,
                        fillWidth: true
                    ) {
                        activeConfirm = .rotateToken
                    }
                }
                TownCompactButton(
                    label: TownL10n.string("ios_w9_settings_probe_all_btn", language: language),
                    enabled: !store.isBusy && !store.savedHosts.isEmpty,
                    fillWidth: true
                ) {
                    Task { await store.probeAllHosts() }
                }
                TownCompactButton(
                    label: TownL10n.string("settings_diag_export", language: language),
                    enabled: !store.isBusy,
                    fillWidth: true
                ) {
                    Task { await store.exportDiagnostics() }
                }
            }
        }
        .padding(14)
        .background(cardSurface)

        if !store.savedHosts.isEmpty {
            sectionEyebrow(TownL10n.string("settings_section_hosts", language: language))
            VStack(spacing: 0) {
                ForEach(Array(store.savedHosts.enumerated()), id: \.element.id) { idx, saved in
                    if idx > 0 { TownHairline() }
                    savedHostRow(saved, isActive: saved.id == activeHost?.id)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 4)
            .background(cardSurface)
        }

        if !store.settingsScope.companionDevices.isEmpty {
            sectionEyebrow(TownL10n.string("settings_section_devices", language: language))
            VStack(spacing: 0) {
                ForEach(Array(store.settingsScope.companionDevices.enumerated()), id: \.element.id) { idx, device in
                    if idx > 0 { TownHairline() }
                    pairedDeviceRow(device)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 4)
            .background(cardSurface)
        }
    }

    private func savedHostRow(_ host: HostProfileDTO, isActive: Bool) -> some View {
        let modeText: String = {
            switch host.mode {
            case "relay": return TownL10n.string("settings_host_mode_relay", language: language)
            case "direct": return TownL10n.string("settings_host_mode_direct", language: language)
            default: return TownL10n.string("settings_host_mode_companion", language: language)
            }
        }()

        return HStack(spacing: 10) {
            Button {
                selectedHostDetail = host
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(host.name.isEmpty ? host.id : host.name)
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .lineLimit(1)
                        if isActive {
                            TownBadge(
                                label: TownL10n.string("settings_host_active", language: language),
                                dotColor: colors.successDot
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
                        if let probe = store.hostProbes[host.id] {
                            Text(probe.reachable ? "\(probe.rttMs) ms" : TownL10n.string("status_offline", language: language))
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(probe.reachable ? colors.successDot : colors.danger)
                        } else if let rtt = host.lastRttMs, rtt > 0 {
                            Text("\(rtt) ms")
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkSubtle)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if !isActive {
                TownCompactButton(
                    label: TownL10n.string("settings_host_switch", language: language),
                    enabled: !store.isBusy
                ) {
                    Task { await store.switchHost(host) }
                }
            }
            Button {
                selectedHostDetail = host
            } label: {
                TownIcon(.townChevronRight, size: 15, tint: colors.inkSubtle)
                    .frame(width: 28, height: 44)
            }
            .buttonStyle(.plain)
        }
        .padding(.vertical, 8)
    }

    private func pairedDeviceRow(_ device: CompanionDeviceDTO) -> some View {
        let metaKey = device.activeConnections == 1 ? "settings_device_meta_singular" : "settings_device_meta"
        return HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(device.deviceName.isEmpty ? device.deviceId : device.deviceName)
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    if device.isCurrent {
                        TownBadge(label: TownL10n.string("settings_device_this", language: language))
                    }
                }
                Text(TownL10n.format(metaKey, language: language, device.platform, Int64(device.activeConnections)))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
            }
            Spacer(minLength: 4)
            if !device.isCurrent {
                TownCompactButton(
                    label: TownL10n.string("settings_device_revoke", language: language),
                    destructive: true,
                    enabled: !store.isBusy
                ) {
                    activeConfirm = .revokeDevice(device)
                }
            }
        }
        .padding(.vertical, 8)
    }

    // MARK: - Page 3: DEEP SETTINGS (Scheme A + PR #1802 Searchable Collapsed Tools)

    @ViewBuilder
    private var settingsPageContent: some View {
        let searchResult = SettingsSearchEngine.evaluate(
            query: store.settingsSearchQuery,
            workspaceExpanded: workspaceToolsExpanded,
            hasModes: true,
            lockAvailable: store.lockController.availability.isAvailable,
            language: language
        )

        // Desktop-sourced Blue-White Profile Painting (strictly tenant-matched local human actor)
        if searchResult.showProfileCover {
            let resolvedProfile = SettingsActorResolver.resolveProfile(
                core: store.core,
                language: language,
                portraitCache: store.isolation.profilePortraitCache,
                activeBoundaryKey: store.activeBoundaryKey
            )
            SettingsProfileCoverView(
                displayName: resolvedProfile.displayName,
                seed: resolvedProfile.seed,
                isMatchedActor: resolvedProfile.isMatchedActor,
                cachedPortraitData: resolvedProfile.portraitData
            )
        }

        if searchResult.isSearching && !searchResult.hasAnyMatch {
            VStack(alignment: .leading, spacing: 6) {
                Text(TownL10n.string("ios_w9_settings_search_empty_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Text(TownL10n.string("ios_w9_settings_search_empty_body", language: language))
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(16)
            .background(cardSurface)
        }

        // GROUP 1: PREFERENCES
        if !searchResult.visiblePreferences.isEmpty {
            sectionEyebrow(TownL10n.string("more_section_preferences", language: language))

            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(searchResult.visiblePreferences.enumerated()), id: \.element.id) { idx, item in
                    if idx > 0 { TownHairline() }
                    preferenceRowContent(item)
                }
            }
            .padding(14)
            .background(cardSurface)
        }

        // GROUP 2: WORKSPACE & AI TOOLS (with Collapsible Advanced Tools surfaced on search)
        if !searchResult.visibleWorkspaceSections.isEmpty || searchResult.showWorkspaceDisclosure {
            sectionEyebrow(TownL10n.string("sdepth_more_section", language: language))

            VStack(spacing: 0) {
                let directSections = searchResult.visibleWorkspaceSections.filter { !$0.isCollapsedByDefault }
                let collapsedSections = searchResult.visibleWorkspaceSections.filter(\.isCollapsedByDefault)

                ForEach(Array(directSections.enumerated()), id: \.element.id) { idx, section in
                    if idx > 0 { TownHairline(startInset: 38) }
                    settingsDetailRow(section, surfacedFromCollapsed: false)
                }

                if searchResult.showWorkspaceDisclosure {
                    if !directSections.isEmpty { TownHairline(startInset: 38) }
                    Button {
                        withAnimation(.easeInOut(duration: 0.18)) {
                            workspaceToolsExpanded.toggle()
                        }
                    } label: {
                        HStack(spacing: 12) {
                            TownIcon(.townSparkles, size: 19, tint: colors.inkSecondary)
                            Text(TownL10n.string("mode_workspace_options", language: language))
                                .font(TownTypography.rowTitle)
                                .foregroundStyle(colors.ink)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: 6)
                            TownIcon(
                                workspaceToolsExpanded ? .townChevronUp : .townChevronDown,
                                size: 15,
                                tint: colors.inkMuted
                            )
                        }
                        .frame(minHeight: 52)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }

                if !collapsedSections.isEmpty {
                    ForEach(Array(collapsedSections.enumerated()), id: \.element.id) { idx, section in
                        if idx > 0 || !directSections.isEmpty || searchResult.showWorkspaceDisclosure {
                            TownHairline(startInset: 38)
                        }
                        settingsDetailRow(
                            section,
                            surfacedFromCollapsed: searchResult.collapsedMatchedSectionIds.contains(section)
                        )
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 4)
            .background(cardSurface)
        }

        // GROUP 3: SYSTEM (Connection, Offline Cache, App Updates, About & Licenses)
        let showSystemGroup = searchResult.showConnectionRow
            || searchResult.showCacheSection
            || searchResult.showUpdatesSection
            || searchResult.showAboutSection

        if showSystemGroup {
            sectionEyebrow(TownL10n.string("ios_w9_settings_system_section", language: language))
        }

        if searchResult.showConnectionRow {
            workspaceRow(
                icon: .townLink,
                title: TownL10n.string("more_section_connection", language: language),
                detail: activeHost?.name
            ) {
                connectionOpenedFromSettings = true
                store.moreSubPage = .connection
            }
            .padding(.horizontal, 14)
            .background(cardSurface)
        }

        if searchResult.showCacheSection {
            VStack(alignment: .leading, spacing: 10) {
                let stats = store.settingsScope.cacheStats
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(TownL10n.string("settings_section_cache", language: language))
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(TownL10n.format("settings_cache_breakdown", language: language, stats.rooms, stats.messages, stats.documents))
                            .font(TownTypography.badge)
                            .monospacedDigit()
                            .foregroundStyle(colors.inkMuted)
                        Text(
                            TownL10n.format(
                                "ios_w9_settings_cache_disk_size",
                                language: language,
                                formatDiskByteSize(store.settingsDepthController.diskCacheBytes)
                            )
                        )
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkSubtle)
                    }
                    Spacer()
                    Text("\(stats.totalRows)")
                        .font(TownTypography.meta)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                }
                TownSecondaryButton(
                    label: TownL10n.string("settings_cache_clear", language: language),
                    enabled: !store.isBusy,
                    destructive: true
                ) {
                    activeConfirm = .clearCache
                }
            }
            .padding(14)
            .background(cardSurface)
        }

        if searchResult.showUpdatesSection {
            updatesCard
        }

        if searchResult.showAboutSection {
            liveCoreHealthCard
                .id("coreHealth")
        }
    }

    @ViewBuilder
    private func preferenceRowContent(_ item: SettingsPreferenceItem) -> some View {
        switch item {
        case .mode:
            let modeDetail: String = {
                if store.modeSession.preview { return TownL10n.string("mode_previewing", language: language) }
                return TownL10n.string(store.isSimpleMode ? "mode_simple" : "mode_expert", language: language)
            }()
            workspaceRow(
                icon: .graphiteMonitor,
                title: TownL10n.string("mode_title", language: language),
                detail: modeDetail
            ) {
                store.showModePicker = true
            }

        case .appearance:
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    TownIcon(.graphiteSun, size: 18, tint: colors.inkSecondary)
                    Text(TownL10n.string("connect_theme_label", language: language))
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                }
                Picker(
                    TownL10n.string("connect_theme_label", language: language),
                    selection: Binding(
                        get: { store.themePreference },
                        set: { next in Task { await store.setTheme(next) } }
                    )
                ) {
                    Text(TownL10n.string("graphite_preference_system", language: language)).tag(AppThemePreference.system)
                    Text(TownL10n.string("connect_theme_light", language: language)).tag(AppThemePreference.light)
                    Text(TownL10n.string("connect_theme_dark", language: language)).tag(AppThemePreference.dark)
                }
                .pickerStyle(.segmented)
            }

        case .language:
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    TownIcon(.townGlobe, size: 18, tint: colors.inkSecondary)
                    Text(TownL10n.string("connect_language_label", language: language))
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                }
                Picker(
                    TownL10n.string("connect_language_label", language: language),
                    selection: Binding(
                        get: { store.languagePreference },
                        set: { next in Task { await store.setLanguage(next) } }
                    )
                ) {
                    Text(TownL10n.string("common_auto", language: language)).tag(AppLanguagePreference.system)
                    Text(TownL10n.string("lang_en", language: language)).tag(AppLanguagePreference.en)
                    Text(TownL10n.string("lang_zh", language: language)).tag(AppLanguagePreference.zhHans)
                }
                .pickerStyle(.segmented)
            }

        case .haptics:
            Toggle(
                isOn: Binding(
                    get: { !store.core.prefs.hapticsDisabled },
                    set: { enabled in Task { await store.setHapticsEnabled(enabled) } }
                )
            ) {
                HStack(spacing: 10) {
                    TownIcon(.townSparkles, size: 18, tint: colors.inkSecondary)
                    Text(TownL10n.string("more_haptics_label", language: language))
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                }
            }
            .tint(colors.switchTint)

        case .returnSends:
            Toggle(
                isOn: Binding(
                    get: { store.core.composerReturnSends || store.core.prefs.composerReturnSends },
                    set: { enabled in Task { await store.setComposerReturnSends(enabled) } }
                )
            ) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(TownL10n.string("settings_return_sends_label", language: language))
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                    Text(TownL10n.string("settings_return_sends_hint", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                }
            }
            .tint(colors.switchTint)

        case .voiceAndRadio:
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    TownIcon(.townPhone, size: 18, tint: colors.inkSecondary)
                    Text(TownL10n.string("ios_w9_settings_voice_radio_title", language: language))
                        .font(TownTypography.rowTitle.weight(.medium))
                        .foregroundStyle(colors.ink)
                }
                SettingsDepthToggleRow(
                    title: TownL10n.string("ios_w9_settings_voice_captions_label", language: language),
                    subtitle: TownL10n.string("ios_w9_settings_voice_captions_hint", language: language),
                    isOn: Binding(
                        get: { store.settingsDepthController.voiceCaptionsEnabled },
                        set: { store.settingsDepthController.setVoiceCaptionsEnabled($0) }
                    )
                )
                SettingsDepthToggleRow(
                    title: TownL10n.string("ios_w9_settings_radio_public_dir_label", language: language),
                    subtitle: TownL10n.string("ios_w9_settings_radio_public_dir_hint", language: language),
                    isOn: Binding(
                        get: { store.settingsDepthController.radioPublicDirectoryEnabled },
                        set: { store.settingsDepthController.setRadioPublicDirectoryEnabled($0) }
                    )
                )
            }

        case .biometricLock:
            VStack(alignment: .leading, spacing: 10) {
                Toggle(
                    isOn: Binding(
                        get: { store.lockController.isEnabled },
                        set: { enabled in Task { await store.setBiometricLock(enabled) } }
                    )
                ) {
                    HStack(spacing: 10) {
                        TownIcon(.townLock, size: 18, tint: colors.inkSecondary)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(TownL10n.string("settings_biometric_label", language: language))
                                .font(TownTypography.rowTitle)
                                .foregroundStyle(colors.ink)
                            Text(
                                TownL10n.string(
                                    store.lockController.availability.isAvailable
                                        ? "settings_biometric_hint"
                                        : "settings_biometric_unavailable",
                                    language: language
                                )
                            )
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                        }
                    }
                }
                .tint(colors.switchTint)

                if store.lockController.isEnabled {
                    HStack {
                        Text(TownL10n.string("ios_lock_timeout_label", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkSecondary)
                        Spacer()
                        Menu {
                            ForEach(BiometricLockTimeout.allCases) { option in
                                Button {
                                    store.lockController.timeout = option
                                } label: {
                                    HStack {
                                        Text(TownL10n.string(option.localizationKey, language: language))
                                        if store.lockController.timeout == option {
                                            Image(systemName: "checkmark")
                                        }
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Text(TownL10n.string(store.lockController.timeout.localizationKey, language: language))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.ink)
                                TownIcon(.townChevronDown, size: 12, tint: colors.inkMuted)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .fill(colors.muted)
                            )
                        }
                    }

                    TownSecondaryButton(
                        label: TownL10n.string("ios_lock_now_action", language: language),
                        leadingIcon: .townShield
                    ) {
                        Task { await store.triggerLockNow() }
                    }
                }
            }
        }
    }

    private func settingsDetailRow(_ section: SettingsDetailSection, surfacedFromCollapsed: Bool) -> some View {
        let subtitle: String = {
            if section == .pushNotifications {
                return TownL10n.string("ios_w9_settings_apns_sub", language: language)
            }
            return TownL10n.string(section.subtitleKey, language: language)
        }()

        return Button {
            store.openSettingsDetail(section)
        } label: {
            HStack(spacing: 12) {
                TownIcon(section.icon, size: 20, tint: colors.inkSecondary)
                    .frame(width: 24)
                VStack(alignment: .leading, spacing: 3) {
                    Text(TownL10n.string(section.titleKey, language: language))
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 6) {
                        if surfacedFromCollapsed {
                            TownBadge(
                                label: TownL10n.string("ios_w9_settings_collapsed_match_badge", language: language),
                                dotColor: colors.voiceAction
                            )
                        }
                        Text(subtitle)
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 6)
                if section == .labs && store.experimentalFeaturesSession.enabledCount > 0 {
                    TownBadge(label: "\(store.experimentalFeaturesSession.enabledCount)")
                }
                TownIcon(.townChevronRight, size: 14, tint: colors.inkSubtle)
            }
            .frame(minHeight: 54)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var updatesCard: some View {
        let update = store.settingsScope.update
        let phase = AppUpdatePhase.from(update?.phase)
        let statusText: String = {
            switch phase {
            case .checking:
                return TownL10n.string("settings_update_checking", language: language)
            case .upToDate:
                return TownL10n.string("settings_update_up_to_date", language: language)
            case .available:
                return TownL10n.format("settings_update_available", language: language, update?.release?.version ?? "")
            case .error:
                return CoreErrorSanitizer.sanitize(update?.errorMessage) ?? TownL10n.string("settings_update_error_generic", language: language)
            default:
                return TownL10n.string("ios_w9_about_updates_ios_note", language: language)
            }
        }()

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(TownL10n.string("settings_section_updates", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Spacer()
                TownBadge(label: "v\(update?.currentVersion.isEmpty == false ? update!.currentVersion : "0.1.0")")
            }
            Text(statusText)
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)

            HStack(spacing: 8) {
                TownCompactButton(
                    label: TownL10n.string("settings_update_check", language: language),
                    loading: phase == .checking || store.settingsDepthController.busy,
                    enabled: !store.settingsDepthController.busy,
                    fillWidth: true
                ) {
                    Task { await store.settingsDepthController.checkForAppUpdates() }
                }
                if let htmlUrl = update?.release?.htmlUrl, let url = URL(string: htmlUrl) {
                    TownCompactButton(
                        label: TownL10n.string("ios_w9_about_updates_open_release", language: language),
                        fillWidth: true
                    ) {
                        UIApplication.shared.open(url)
                    }
                }
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    private var liveCoreHealthCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                TownIcon(.townShield, size: 18, tint: colors.successDot)
                Text(TownL10n.string("more_section_about", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Spacer()
                TownBadge(
                    label: store.diagnostics.isRunning
                        ? TownL10n.string("status_online", language: language)
                        : TownL10n.string("status_offline", language: language),
                    dotColor: store.diagnostics.isRunning ? colors.successDot : colors.dangerDot
                )
            }

            VStack(spacing: 6) {
                healthRow(TownL10n.string("more_version_label", language: language), "0.1.0")
                healthRow(
                    TownL10n.string("more_engine_label", language: language),
                    store.diagnostics.isNativeActive
                        ? "\(TownL10n.string("status_online", language: language)) · #\(store.diagnostics.lastRevision)"
                        : TownL10n.string("rooms_host_demo", language: language)
                )
                healthRow("RTT", String(format: "%.1f ms", store.diagnostics.lastRoundTripMs))
                healthRow(
                    TownL10n.string("ops_tab_agents", language: language),
                    "\(CanonicalAvatarCatalog.entries.count) · \(TownIconName.allCases.count)"
                )
                healthRow(
                    TownL10n.string("sdepth_edge_title", language: language),
                    "\(store.extensionsStatus.edgeThermalState) · \(store.extensionsStatus.edgeMemoryBudgetMB) MB"
                )
            }

            TownHairline()

            workspaceRow(
                icon: .townLibrary,
                title: TownL10n.string("ios_w9_about_licenses_title", language: language)
            ) {
                store.showLicensesSheet = true
            }

            TownPrimaryButton(
                label: TownL10n.string("common_refresh", language: language),
                leadingIcon: .townRefresh
            ) {
                Task { await store.runLiveCoreHealthCheck() }
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    // MARK: - Confirmation Sheet Content

    @ViewBuilder
    private func confirmSheetContent(_ confirm: MoreConfirmSheet) -> some View {
        switch confirm {
        case .disconnect:
            TownConfirmSheet(
                title: TownL10n.string("settings_disconnect_title", language: language),
                bodyText: TownL10n.string("settings_disconnect_body", language: language),
                confirmLabel: TownL10n.string("more_disconnect_action", language: language),
                destructive: true,
                loading: store.isBusy,
                onCancel: { activeConfirm = nil },
                onConfirm: {
                    activeConfirm = nil
                    Task { await store.disconnectHost() }
                }
            )
        case .rotateToken:
            TownConfirmSheet(
                title: TownL10n.string("settings_rotate_title", language: language),
                bodyText: TownL10n.string("settings_rotate_body", language: language),
                confirmLabel: TownL10n.string("settings_rotate_token", language: language),
                destructive: false,
                loading: store.isBusy,
                onCancel: { activeConfirm = nil },
                onConfirm: {
                    activeConfirm = nil
                    Task { await store.rotateToken() }
                }
            )
        case .clearCache:
            TownConfirmSheet(
                title: TownL10n.string("settings_cache_clear_title", language: language),
                bodyText: TownL10n.string("settings_cache_clear_body", language: language),
                confirmLabel: TownL10n.string("settings_cache_clear", language: language),
                destructive: true,
                loading: store.isBusy,
                onCancel: { activeConfirm = nil },
                onConfirm: {
                    activeConfirm = nil
                    Task { await store.clearCache() }
                }
            )
        case .unpair(let host):
            TownConfirmSheet(
                title: TownL10n.format("settings_unpair_title", language: language, host.name.isEmpty ? host.id : host.name),
                bodyText: TownL10n.string("settings_unpair_body", language: language),
                confirmLabel: TownL10n.string("settings_unpair", language: language),
                destructive: true,
                loading: store.isBusy,
                onCancel: { activeConfirm = nil },
                onConfirm: {
                    activeConfirm = nil
                    Task { await store.unpairHost(host) }
                }
            )
        case .revokeDevice(let device):
            TownConfirmSheet(
                title: TownL10n.format("settings_device_revoke_title", language: language, device.deviceName.isEmpty ? device.deviceId : device.deviceName),
                bodyText: TownL10n.string("settings_device_revoke_body", language: language),
                confirmLabel: TownL10n.string("settings_device_revoke", language: language),
                destructive: true,
                loading: store.isBusy,
                onCancel: { activeConfirm = nil },
                onConfirm: {
                    activeConfirm = nil
                    Task { await store.revokeCompanionDevice(device) }
                }
            )
        }
    }

    // MARK: - Helpers

    private func sectionEyebrow(_ text: String) -> some View {
        Text(text)
            .font(TownTypography.eyebrow)
            .foregroundStyle(colors.inkMuted)
            .padding(.top, 4)
            .padding(.leading, 2)
    }

    private func workspaceRow(
        icon: TownIconName,
        title: String,
        detail: String? = nil,
        tint: Color? = nil,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                TownIcon(icon, size: 21, tint: tint ?? colors.inkSecondary)
                Text(title)
                    .font(TownTypography.rowTitle)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Spacer(minLength: 6)
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
                TownIcon(.townChevronRight, size: 15, tint: colors.inkSubtle)
            }
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func healthRow(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label)
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkMuted)
            Spacer(minLength: 8)
            Text(value)
                .font(TownTypography.meta)
                .monospacedDigit()
                .foregroundStyle(colors.ink)
                .lineLimit(1)
        }
    }

    private func routeDisplayLabel(_ route: String) -> String {
        switch route {
        case RoutePreference.lan: return TownL10n.string("settings_route_lan", language: language)
        case RoutePreference.tailscale: return TownL10n.string("settings_route_tailscale", language: language)
        case RoutePreference.relay: return TownL10n.string("settings_route_relay", language: language)
        default: return TownL10n.string("settings_route_auto", language: language)
        }
    }

    private var cardSurface: some View {
        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
            .fill(colors.surface)
            .overlay(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .stroke(colors.borderHairline, lineWidth: 0.75)
            )
    }
}

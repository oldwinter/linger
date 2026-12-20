import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

public struct MoreShellView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    public var body: some View {
        VStack(spacing: 0) {
            WorkspaceHeader(
                title: TownL10n.string("tab_more", language: language),
                hostLabel: store.core.activeHost?.name ?? TownL10n.string("rooms_host_demo", language: language),
                statusLabel: TownL10n.string(store.core.isConnected ? "status_online" : "status_offline", language: language),
                statusDot: store.core.isConnected ? colors.successDot : colors.dangerDot,
                onHostTap: { Task { await store.runLiveCoreHealthCheck() } }
            )

            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        SettingsProfileCoverView(
                            displayName: TownL10n.string(store.core.demoMode ? "graphite_demo_profile" : "graphite_guest", language: language),
                            seed: store.core.activeHost?.id ?? "lingerx"
                        )

                        connectionCard
                        appearanceAndLanguageCard
                        interfaceModeCard
                        liveCoreHealthCard
                            .id("coreHealth")

                        Spacer(minLength: 24)
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 4)
                }
                .task(id: store.activeShowcaseSheet) {
                    guard store.activeShowcaseSheet == .coreHealth else { return }
                    try? await Task.sleep(for: .milliseconds(350))
                    await store.runLiveCoreHealthCheck()
                    store.dismissToast()
                    withAnimation(.easeInOut(duration: 0.2)) {
                        proxy.scrollTo("coreHealth", anchor: .bottom)
                    }
                }
            }
        }
        .background(colors.canvas)
    }

    private var connectionCard: some View {
        HStack(spacing: 14) {
            TownIcon(.graphiteMonitor, size: 34, tint: colors.inkSecondary)
            VStack(alignment: .leading, spacing: 4) {
                Text(store.core.activeHost?.name ?? TownL10n.string("more_section_connection", language: language))
                    .font(TownTypography.subScreenTitle)
                    .foregroundStyle(colors.ink)
                HStack(spacing: 6) {
                    Circle()
                        .fill(store.core.isConnected ? colors.successDot : colors.dangerDot)
                        .frame(width: 8, height: 8)
                    Text(TownL10n.string(store.core.demoMode ? "more_host_demo_subtitle" : "more_host_connected_subtitle", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)
                }
            }
            Spacer(minLength: 4)
            TownBadge(
                label: store.core.activeVia?.uppercased() ?? "DEMO",
                dotColor: colors.infoDot
            )
        }
        .padding(15)
        .background(cardSurface)
    }

    private var appearanceAndLanguageCard: some View {
        VStack(alignment: .leading, spacing: 12) {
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

            TownHairline()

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
                Text(TownL10n.string("graphite_preference_system", language: language)).tag(AppLanguagePreference.system)
                Text(TownL10n.string("lang_en", language: language)).tag(AppLanguagePreference.en)
                Text(TownL10n.string("lang_zh", language: language)).tag(AppLanguagePreference.zhHans)
            }
            .pickerStyle(.segmented)
        }
        .padding(14)
        .background(cardSurface)
    }

    private var interfaceModeCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                TownIcon(.graphiteMonitor, size: 18, tint: colors.inkSecondary)
                Text(TownL10n.string("mode_title", language: language))
                    .font(TownTypography.rowTitle)
                    .foregroundStyle(colors.ink)
                Spacer()
                TownBadge(
                    label: TownL10n.string(store.interfaceMode == .simple ? "mode_simple" : "mode_expert", language: language),
                    dotColor: colors.voiceAction
                )
            }

            Picker(
                TownL10n.string("mode_title", language: language),
                selection: Binding(
                    get: { store.interfaceMode },
                    set: { store.setInterfaceMode($0) }
                )
            ) {
                Text(TownL10n.string("mode_simple", language: language)).tag(InterfaceMode.simple)
                Text(TownL10n.string("mode_expert", language: language)).tag(InterfaceMode.expert)
            }
            .pickerStyle(.segmented)
        }
        .padding(14)
        .background(cardSurface)
    }

    private var liveCoreHealthCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                TownIcon(.townShield, size: 18, tint: colors.successDot)
                Text(TownL10n.string("more_section_about", language: language))
                    .font(TownTypography.rowTitle)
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
                healthRow(
                    TownL10n.string("more_section_connection", language: language),
                    store.diagnostics.isNativeActive
                        ? "\(TownL10n.string("status_online", language: language)) · #\(store.diagnostics.lastRevision)"
                        : TownL10n.string("rooms_host_demo", language: language)
                )
                healthRow("RTT", String(format: "%.1f ms", store.diagnostics.lastRoundTripMs))
                healthRow(
                    TownL10n.string("common_refresh", language: language),
                    "\(store.diagnostics.dispatchCount) / \(store.diagnostics.snapshotCount)"
                )
                healthRow(
                    TownL10n.string("ops_tab_agents", language: language),
                    "\(CanonicalAvatarCatalog.entries.count) · \(TownIconName.allCases.count)"
                )
                healthRow(
                    TownL10n.string("sdepth_edge_title", language: language),
                    "\(store.extensionsStatus.edgeThermalState) · \(store.extensionsStatus.edgeMemoryBudgetMB) MB"
                )
            }

            Button {
                Task { await store.runLiveCoreHealthCheck() }
            } label: {
                HStack(spacing: 6) {
                    TownIcon(.townRefresh, size: 15, tint: colors.onPrimary)
                    Text(TownL10n.string("common_refresh", language: language))
                        .font(TownTypography.button)
                        .foregroundStyle(colors.onPrimary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                        .fill(colors.ink)
                )
            }
            .buttonStyle(.plain)
        }
        .padding(14)
        .background(cardSurface)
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

    private var cardSurface: some View {
        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
            .fill(colors.surface)
            .overlay(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .stroke(colors.borderHairline, lineWidth: 0.75)
            )
    }
}

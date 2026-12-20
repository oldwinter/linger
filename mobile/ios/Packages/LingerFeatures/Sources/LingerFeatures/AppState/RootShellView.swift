import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Scheme A Graphite Workbench root shell supporting compact bottom navigation
/// and regular-width / iPad split navigation with live theme & locale switching.
public struct RootShellView: View {
    @Environment(\.colorScheme) private var systemColorScheme
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var resolvedDark: Bool {
        store.themePreference.isDark(systemColorScheme: systemColorScheme)
    }

    private var colors: TownColors {
        TownColors.resolved(isDark: resolvedDark)
    }

    private var visibleTabs: [RootTab] {
        RootTab.visibleBottomTabs(
            simpleMode: store.interfaceMode == .simple,
            active: store.activeTab
        )
    }

    public var body: some View {
        ZStack(alignment: .bottom) {
            Group {
                if horizontalSizeClass == .regular {
                    regularSplitShell
                } else {
                    compactBottomBarShell
                }
            }

            if let toast = store.toastMessage {
                TownToastBar(message: toast, isError: store.toastIsError) {
                    store.dismissToast()
                }
                .padding(.horizontal, 16)
                .padding(.bottom, horizontalSizeClass == .regular ? 20 : 72)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .environment(\.townColors, colors)
        .environment(\.townLanguage, store.languagePreference)
        .preferredColorScheme(store.themePreference.preferredColorScheme)
        .task {
            await store.ensureStarted(systemDark: systemColorScheme == .dark)
            #if DEBUG
            if store.autoplayDemo {
                await runAutoplayWalkthrough()
            }
            #endif
        }
    }

    #if DEBUG
    private func runAutoplayWalkthrough() async {
        try? await Task.sleep(for: .milliseconds(1600))
        if let pending = store.roomsScope.pendingDecisions.first {
            await store.approvePendingDecision(pending)
        }
        try? await Task.sleep(for: .milliseconds(1500))
        store.dismissToast()
        withAnimation(.easeInOut(duration: 0.25)) { store.activeTab = .live }
        try? await Task.sleep(for: .milliseconds(1600))
        withAnimation(.easeInOut(duration: 0.25)) { store.activeTab = .library }
        try? await Task.sleep(for: .milliseconds(2000))
        withAnimation(.easeInOut(duration: 0.25)) { store.activeTab = .more }
        try? await Task.sleep(for: .milliseconds(1200))
        await store.runLiveCoreHealthCheck()
        try? await Task.sleep(for: .milliseconds(1200))
        await store.setTheme(.light)
        try? await Task.sleep(for: .milliseconds(1200))
        await store.setLanguage(.en)
        try? await Task.sleep(for: .milliseconds(1200))
        store.dismissToast()
        withAnimation(.easeInOut(duration: 0.25)) { store.activeTab = .rooms }
    }
    #endif

    private var compactBottomBarShell: some View {
        VStack(spacing: 0) {
            tabContent(for: store.activeTab)
                .frame(maxWidth: .infinity, maxHeight: .infinity)

            TownHairline(color: colors.borderHairline)

            HStack(spacing: 0) {
                ForEach(visibleTabs) { tab in
                    bottomBarButton(tab)
                }
            }
            .padding(.top, 6)
            .padding(.bottom, 4)
            .background(colors.dockGlass)
        }
        .background(colors.canvasFlush.ignoresSafeArea())
    }

    private var regularSplitShell: some View {
        NavigationSplitView {
            List(visibleTabs, selection: Binding<RootTab?>(
                get: { store.activeTab },
                set: { if let next = $0 { store.activeTab = next } }
            )) { tab in
                HStack(spacing: 10) {
                    TownIcon(tab.icon, size: 18, tint: store.activeTab == tab ? colors.ink : colors.inkMuted)
                    Text(tab.title(language: store.languagePreference, simpleMode: store.interfaceMode == .simple))
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                    Spacer()
                    if let badge = badgeCount(for: tab), badge > 0 {
                        Text("\(badge)")
                            .font(TownTypography.badge)
                            .monospacedDigit()
                            .foregroundStyle(colors.onFill)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(colors.unread))
                    }
                }
                .tag(tab)
            }
            .navigationTitle("LingerX")
        } detail: {
            tabContent(for: store.activeTab)
        }
    }

    private func bottomBarButton(_ tab: RootTab) -> some View {
        let selected = store.activeTab == tab
        let badge = badgeCount(for: tab)
        let label = tab.title(language: store.languagePreference, simpleMode: store.interfaceMode == .simple)

        return Button {
            store.activeTab = tab
        } label: {
            VStack(spacing: 3) {
                ZStack(alignment: .topTrailing) {
                    TownIcon(tab.icon, size: 22, tint: selected ? colors.ink : colors.inkMuted)
                    if let badge, badge > 0 {
                        Text(badge > 99 ? "99+" : "\(badge)")
                            .font(.system(size: 9.5, weight: .semibold))
                            .monospacedDigit()
                            .foregroundStyle(colors.onFill)
                            .padding(.horizontal, 4.5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(colors.unread))
                            .offset(x: 10, y: -4)
                    }
                }
                Text(label)
                    .font(TownTypography.navLabel)
                    .foregroundStyle(selected ? colors.ink : colors.inkMuted)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    @ViewBuilder
    private func tabContent(for tab: RootTab) -> some View {
        switch tab {
        case .rooms:
            RoomsShellView(store: store)
        case .live:
            LiveShellView(store: store)
        case .library, .work:
            LibraryShowcaseView(
                store: store,
                initialSection: store.activeShowcaseSheet == .designSystem ? .designSystem : .avatars
            )
        case .more:
            MoreShellView(store: store)
        }
    }

    private func badgeCount(for tab: RootTab) -> Int? {
        switch tab {
        case .rooms:
            let total = Int(store.core.unreadRoomTotal)
            return total > 0 ? total : nil
        case .live:
            let pending = store.totalPendingCount
            return pending > 0 ? pending : nil
        default:
            return nil
        }
    }
}

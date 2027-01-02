import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Scheme A Graphite Workbench Live Ops Center (Wave 5):
/// - Dedicated `NavigationStack(path: $store.liveNavigationPath)` so Source Message Jump and
///   Run Watch always return to the exact active tab, filters, and scroll position.
/// - 5 underline tabs with live count badges (`Overview`, `Needs you`, `Runs`, `Assistants`, `Compute`).
/// - Top-bar Terminals shortcut with blocked red indicator pip + Pull-to-Refresh.
/// - Calm offline notice preserving filter context & offering a safe return path to Rooms.
public struct LiveShellView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var tabs: [TownUnderlineTabItem] {
        let needsCount = store.liveNeedsYouCount
        let runsCount = store.liveRunsBadgeCount
        let agentsCount = store.liveAgentsBadgeCount
        return [
            TownUnderlineTabItem(
                id: LiveTabKey.overview.rawValue,
                label: TownL10n.string("ios_live_tab_overview", language: language)
            ),
            TownUnderlineTabItem(
                id: LiveTabKey.needsYou.rawValue,
                label: TownL10n.string("ios_live_tab_needs_you", language: language),
                count: needsCount > 0 ? needsCount : nil,
                isAttention: true
            ),
            TownUnderlineTabItem(
                id: LiveTabKey.runs.rawValue,
                label: TownL10n.string("ios_live_tab_runs", language: language),
                count: runsCount > 0 ? runsCount : nil
            ),
            TownUnderlineTabItem(
                id: LiveTabKey.agents.rawValue,
                label: TownL10n.string("ios_live_tab_agents", language: language),
                count: agentsCount > 0 ? agentsCount : nil
            ),
            TownUnderlineTabItem(
                id: LiveTabKey.compute.rawValue,
                label: TownL10n.string("ios_live_tab_compute", language: language)
            ),
        ]
    }

    public var body: some View {
        NavigationStack(path: Binding(
            get: { store.liveNavigationPath },
            set: { store.updateLiveNavigation($0) }
        )) {
            liveRootView
                .navigationBarHidden(true)
                .navigationDestination(for: LiveNavDestination.self) { dest in
                    switch dest {
                    case .runWatch(let roomId, let runId):
                        RunWatchView(store: store, roomId: roomId, runId: runId)
                    case .sourceChat(let roomId):
                        RoomChatView(
                            store: store,
                            roomId: roomId,
                            showBackButton: true,
                            onBackOverride: {
                                store.popLiveNavigation()
                            }
                        )
                    case .taskDetail(let taskId):
                        LiveTaskDetailView(store: store, taskId: taskId)
                    }
                }
        }
        .sheet(
            isPresented: Binding(
                get: {
                    store.liveSnoozeTargetDecision != nil
                        && store.liveSnoozeTargetWorkspace != nil
                        && store.liveSnoozeTargetWorkspace === store.currentWorkspace
                },
                set: { if !$0 { store.clearLiveSnoozeTarget() } }
            )
        ) {
            if let decision = store.liveSnoozeTargetDecision,
               let targetWorkspace = store.liveSnoozeTargetWorkspace,
               targetWorkspace === store.currentWorkspace
            {
                SnoozePresetSheet(
                    onPick: { preset in
                        store.clearLiveSnoozeTarget()
                        Task { await store.snoozeDecision(decision, preset: preset, workspace: targetWorkspace) }
                    },
                    onDismiss: { store.clearLiveSnoozeTarget() }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .sheet(
            isPresented: Binding(
                get: {
                    store.liveStopRunTarget != nil
                        && store.liveStopRunTargetWorkspace != nil
                        && store.liveStopRunTargetWorkspace === store.currentWorkspace
                },
                set: { if !$0 { store.clearLiveStopRunTarget() } }
            )
        ) {
            if let run = store.liveStopRunTarget,
               let targetWorkspace = store.liveStopRunTargetWorkspace,
               targetWorkspace === store.currentWorkspace
            {
                TownConfirmSheet(
                    title: TownL10n.string("runwatch_stop_title", language: language),
                    bodyText: TownL10n.format(
                        "runwatch_stop_body_named",
                        language: language,
                        run.agent.displayName.isEmpty ? "Scout" : run.agent.displayName,
                        store.roomDisplayName(forRoomId: run.roomId)
                    ),
                    confirmLabel: TownL10n.string("runwatch_stop_now", language: language),
                    destructive: true,
                    loading: store.runWatchBusyByRunId[run.runId] == true,
                    onCancel: { store.clearLiveStopRunTarget() },
                    onConfirm: {
                        store.clearLiveStopRunTarget()
                        Task { await store.cancelRun(roomId: run.roomId, runId: run.runId, workspace: targetWorkspace) }
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .sheet(
            isPresented: Binding(
                get: {
                    store.liveStopTaskTarget != nil
                        && store.liveStopTaskTargetWorkspace != nil
                        && store.liveStopTaskTargetWorkspace === store.currentWorkspace
                },
                set: { if !$0 { store.clearLiveStopTaskTarget() } }
            )
        ) {
            if let task = store.liveStopTaskTarget,
               let targetWorkspace = store.liveStopTaskTargetWorkspace,
               targetWorkspace === store.currentWorkspace
            {
                TownConfirmSheet(
                    title: TownL10n.string("runwatch_live_task_stop_title", language: language),
                    bodyText: TownL10n.format(
                        "runwatch_live_task_stop_body",
                        language: language,
                        task.title.isEmpty ? task.taskId : task.title,
                        store.roomDisplayName(forRoomId: task.originRoomId)
                    ),
                    confirmLabel: TownL10n.string("runwatch_live_task_stop_confirm", language: language),
                    destructive: true,
                    onCancel: { store.clearLiveStopTaskTarget() },
                    onConfirm: {
                        store.clearLiveStopTaskTarget()
                        Task { await store.cancelBackgroundTask(task, workspace: targetWorkspace) }
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .sheet(
            isPresented: Binding(
                get: {
                    store.liveDestructiveTerminalTarget != nil
                        && store.liveDestructiveTerminalTargetWorkspace != nil
                        && store.liveDestructiveTerminalTargetWorkspace === store.currentWorkspace
                },
                set: { if !$0 { store.clearLiveDestructiveTerminalTarget() } }
            )
        ) {
            if let target = store.liveDestructiveTerminalTarget,
               let targetWorkspace = store.liveDestructiveTerminalTargetWorkspace,
               targetWorkspace === store.currentWorkspace
            {
                let bodyText = target.terminal.blockReason ?? target.terminal.tail ?? target.terminal.title
                TownConfirmSheet(
                    title: TownL10n.string("terminals_confirm_enter_title", language: language),
                    bodyText: bodyText,
                    confirmLabel: TownL10n.string("common_confirm", language: language),
                    destructive: true,
                    onCancel: { store.clearLiveDestructiveTerminalTarget() },
                    onConfirm: {
                        let term = target.terminal
                        let reply = target.replyText
                        store.clearLiveDestructiveTerminalTarget()
                        Task { await store.sendTerminalReply(terminal: term, text: reply, workspace: targetWorkspace) }
                    }
                )
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
            }
        }
        .task(id: store.currentWorkspace?.id) {
            if let workspace = store.currentWorkspace,
               !store.opsController.state.agentsLoaded && !store.opsController.state.agentsLoading
            {
                await store.opsController.refreshAgents(silent: true, workspace: workspace)
            }
        }
    }

    private var liveRootView: some View {
        let status = store.headerStatus(colors: colors)
        let backdrop = store.liveSubTab == .compute ? colors.canvas : colors.canvasFlush

        return VStack(spacing: 0) {
            WorkspaceHeader(
                title: TownL10n.string("live_title", language: language),
                hostLabel: store.headerHostLabel,
                statusLabel: status.label,
                statusDot: status.dot,
                onHostTap: { store.showHostSwitcher = true },
                actions: {
                    if store.layoutPolicy.showTerminals {
                        ZStack(alignment: .topTrailing) {
                            TownCompactIconButton(
                                icon: .townTerminal,
                                accessibilityLabel: TownL10n.string("terminals_nav_a11y", language: language)
                            ) {
                                store.selectLiveSubTab(.needsYou)
                            }
                            if !store.liveScope.blockedTerminals.isEmpty {
                                Circle()
                                    .fill(colors.dangerDot)
                                    .frame(width: 8, height: 8)
                                    .overlay(Circle().stroke(colors.canvasFlush, lineWidth: 1.5))
                                    .offset(x: -9, y: 10)
                            }
                        }
                    }

                    TownCompactIconButton(
                        icon: .townRefresh,
                        accessibilityLabel: TownL10n.string("common_refresh", language: language)
                    ) {
                        Task { await store.refreshLiveCenter() }
                    }
                }
            )

            TownUnderlineTabs(
                items: tabs,
                selectedId: store.liveSubTab.rawValue,
                onSelect: { raw in
                    if let tab = LiveTabKey(rawValue: raw) {
                        store.selectLiveSubTab(tab)
                    }
                }
            )

            if !store.effectiveOnline {
                offlineFilterPreservingBanner
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(backdrop)
            }

            Group {
                switch store.liveSubTab {
                case .overview:
                    LiveOverviewView(store: store)
                case .needsYou:
                    LiveNeedsYouView(store: store)
                case .runs:
                    LiveRunsListView(store: store)
                case .agents:
                    LiveAgentsSectionView(store: store)
                case .compute:
                    LiveComputeSectionView(store: store)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(backdrop)
            .refreshable {
                await store.refreshLiveCenter()
            }
        }
        .background(backdrop.ignoresSafeArea())
    }

    private var offlineFilterPreservingBanner: some View {
        HStack(spacing: 10) {
            TownIcon(.townAlert, size: 15, tint: colors.warnText)
            Text(TownL10n.string("ios_live_offline_notice", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.warnText)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button {
                store.selectTab(.rooms)
            } label: {
                Text(TownL10n.string("ios_live_offline_safe_return", language: language))
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(
                        Capsule()
                            .fill(colors.surface)
                            .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.75))
                    )
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.warnSoft)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.warn.opacity(0.32), lineWidth: 0.75)
                )
        )
    }
}

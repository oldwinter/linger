import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

// MARK: - Shared Run Status & Recovery Label Helpers (1:1 with Android RunWatchScreen.kt)

public func liveRunStatusLabel(_ status: String, language: AppLanguagePreference) -> String {
    switch status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "running": return TownL10n.string("runwatch_status_running", language: language)
    case "working": return TownL10n.string("runwatch_status_working", language: language)
    case "active": return TownL10n.string("runwatch_status_active", language: language)
    case "completed": return TownL10n.string("runwatch_status_completed", language: language)
    case "succeeded": return TownL10n.string("runwatch_status_succeeded", language: language)
    case "failed": return TownL10n.string("runwatch_status_failed", language: language)
    case "aborted": return TownL10n.string("runwatch_status_aborted", language: language)
    case "stopped", "cancelled", "canceled": return TownL10n.string("runwatch_status_stopped", language: language)
    default: return status.isEmpty ? TownL10n.string("runwatch_status_active", language: language) : status
    }
}

public func liveRecoveryBadgeLabel(_ recovery: RunRecoverySummary, language: AppLanguagePreference) -> String? {
    switch recovery.badgeKind {
    case .autoResumed:
        if recovery.showAttemptFraction {
            return TownL10n.format(
                "runwatch_recovery_auto_resumed_attempt",
                language: language,
                Int64(recovery.attemptNumber),
                Int64(recovery.maxAttempts)
            )
        }
        return TownL10n.string("runwatch_recovery_auto_resumed", language: language)
    case .manualResumed:
        return TownL10n.string("runwatch_recovery_manual_resumed", language: language)
    case .none:
        return nil
    }
}

public func liveRecoveryPromptBadgeLabel(_ recovery: RunRecoverySummary, language: AppLanguagePreference) -> String? {
    switch recovery.resumePrompt {
    case .pausedOnQuit: return TownL10n.string("runwatch_recovery_badge_paused_on_quit", language: language)
    case .capExhausted: return TownL10n.string("runwatch_recovery_badge_cap_exhausted", language: language)
    case .interrupted: return TownL10n.string("runwatch_recovery_badge_interrupted", language: language)
    case .none: return nil
    }
}

public func liveRecoveryCauseLabel(_ cause: RunRecoveryCauseKind, language: AppLanguagePreference) -> String? {
    switch cause {
    case .updateInstall: return TownL10n.string("runwatch_recovery_cause_update_install", language: language)
    case .hostRestart: return TownL10n.string("runwatch_recovery_cause_host_restart", language: language)
    case .manualQuit: return TownL10n.string("runwatch_recovery_cause_manual_quit", language: language)
    case .processInterrupted: return TownL10n.string("runwatch_recovery_cause_process_interrupted", language: language)
    case .none: return nil
    }
}

public func liveRunToneColor(_ tone: RunTone, colors: TownColors) -> Color {
    switch tone {
    case .info: return colors.infoDot
    case .success: return colors.successDot
    case .warning: return colors.warn
    case .danger: return colors.dangerDot
    }
}

// MARK: - Live Overview View (Scheme A Status Overview + Status/Time/Assistant/Room Filters)

public struct LiveOverviewView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    public var body: some View {
        let workspace = store.currentWorkspace
        let snapshot = store.liveOverviewSnapshot
        let allCount = store.liveUnfilteredOverviewCount

        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    filterStrip(allCount: allCount, shownCount: snapshot.totalVisibleCount)
                        .padding(.top, 10)
                        .padding(.bottom, 8)

                    TownHairline()

                    if snapshot.isEmpty {
                        if store.liveFilterState.hasActiveOverviewFilters {
                            TownEmptyState(
                                icon: .townSearch,
                                title: TownL10n.string("ios_live_filter_empty_title", language: language),
                                subtitle: TownL10n.string("ios_live_filter_empty_body", language: language),
                                actionLabel: TownL10n.string("ios_live_filter_reset", language: language)
                            ) {
                                store.resetLiveFilters()
                            }
                            .padding(.top, 24)
                        } else {
                            TownEmptyState(
                                icon: .townCheck,
                                title: TownL10n.string("live_empty_title", language: language),
                                subtitle: TownL10n.string("live_empty_body", language: language)
                            )
                            .padding(.top, 24)
                        }
                    } else {
                        // Bucket 1: Needs confirmation
                        if snapshot.needsConfirmationCount > 0 {
                            ActivityHeading(
                                TownL10n.string("ios_live_group_needs_confirmation", language: language),
                                count: snapshot.needsConfirmationCount,
                                dotColor: colors.needsYouInk,
                                attention: true
                            )
                            ForEach(snapshot.pendingDecisions) { pending in
                                let anchor = "dec_\(pending.card.decisionId)"
                                overviewDecisionRow(pending: pending, anchorId: anchor)
                                    .id(anchor)
                            }
                            ForEach(snapshot.waitingTasks) { task in
                                let anchor = "task_\(task.taskId)"
                                LiveTaskRowView(
                                    task: task,
                                    roomName: store.roomDisplayName(forRoomId: task.originRoomId),
                                    avatarSpec: store.avatarSpec(
                                        forActorId: task.assigneeAgentId.isEmpty ? task.taskId : task.assigneeAgentId,
                                        fallbackSeed: task.assigneeName.isEmpty ? task.title : task.assigneeName
                                    ),
                                    onOpenOrSource: {
                                        Task { await store.openTaskSourceFromLive(task, scrollAnchorId: anchor) }
                                    },
                                    onStop: { store.stageLiveStopTaskTarget(task, workspace: workspace) }
                                )
                                .id(anchor)
                            }
                            if store.layoutPolicy.showTerminals {
                                ForEach(snapshot.blockedTerminals) { term in
                                    let anchor = "term_\(term.id)"
                                    overviewTerminalRow(term: term)
                                        .id(anchor)
                                }
                            }
                        }

                        // Bucket 2: In progress
                        if snapshot.inProgressCount > 0 {
                            ActivityHeading(
                                TownL10n.string("ios_live_group_in_progress", language: language),
                                count: snapshot.inProgressCount,
                                dotColor: colors.successDot
                            )
                            ForEach(snapshot.activeRuns) { run in
                                let anchor = "run_\(run.runId)"
                                LiveRunRowView(
                                    run: run,
                                    roomName: store.roomDisplayName(forRoomId: run.roomId),
                                    avatarSpec: store.avatarSpec(forActorId: run.agent.id, fallbackSeed: run.agent.displayName),
                                    busy: store.runWatchBusyByRunId[run.runId] == true,
                                    onWatch: {
                                        store.openRunWatchFromLive(roomId: run.roomId, runId: run.runId, scrollAnchorId: anchor)
                                    },
                                    onStop: { store.stageLiveStopRunTarget(run, workspace: workspace) },
                                    onResume: {
                                        guard let workspace, workspace === store.currentWorkspace else { return }
                                        Task { await store.resumeInterruptedRun(roomId: run.roomId, runId: run.runId, workspace: workspace) }
                                    },
                                    onViewSource: run.explicitMessageSource != nil
                                        ? { Task { await store.openRunSourceFromLive(run, scrollAnchorId: anchor) } }
                                        : nil
                                )
                                .id(anchor)
                            }
                            ForEach(snapshot.workingTasks) { task in
                                let anchor = "task_\(task.taskId)"
                                LiveTaskRowView(
                                    task: task,
                                    roomName: store.roomDisplayName(forRoomId: task.originRoomId),
                                    avatarSpec: store.avatarSpec(
                                        forActorId: task.assigneeAgentId.isEmpty ? task.taskId : task.assigneeAgentId,
                                        fallbackSeed: task.assigneeName.isEmpty ? task.title : task.assigneeName
                                    ),
                                    onOpenOrSource: {
                                        Task { await store.openTaskSourceFromLive(task, scrollAnchorId: anchor) }
                                    },
                                    onStop: { store.stageLiveStopTaskTarget(task, workspace: workspace) }
                                )
                                .id(anchor)
                            }
                        }

                        // Bucket 3: Needs recovery & attention
                        if snapshot.needsRecoveryCount > 0 {
                            ActivityHeading(
                                TownL10n.string("ios_live_group_needs_recovery", language: language),
                                count: snapshot.needsRecoveryCount,
                                dotColor: colors.dangerDot
                            )
                            ForEach(snapshot.recoveryRuns) { run in
                                let anchor = "run_\(run.runId)"
                                LiveRunRowView(
                                    run: run,
                                    roomName: store.roomDisplayName(forRoomId: run.roomId),
                                    avatarSpec: store.avatarSpec(forActorId: run.agent.id, fallbackSeed: run.agent.displayName),
                                    busy: store.runWatchBusyByRunId[run.runId] == true,
                                    onWatch: {
                                        store.openRunWatchFromLive(roomId: run.roomId, runId: run.runId, scrollAnchorId: anchor)
                                    },
                                    onStop: { store.stageLiveStopRunTarget(run, workspace: workspace) },
                                    onResume: {
                                        guard let workspace, workspace === store.currentWorkspace else { return }
                                        Task { await store.resumeInterruptedRun(roomId: run.roomId, runId: run.runId, workspace: workspace) }
                                    },
                                    onViewSource: run.explicitMessageSource != nil
                                        ? { Task { await store.openRunSourceFromLive(run, scrollAnchorId: anchor) } }
                                        : nil
                                )
                                .id(anchor)
                            }
                        }

                        // Bucket 4: Completed
                        if snapshot.completedCount > 0 {
                            ActivityHeading(
                                TownL10n.string("ios_live_group_completed", language: language),
                                count: snapshot.completedCount,
                                dotColor: colors.inkMuted
                            )
                            ForEach(snapshot.completedRuns) { run in
                                let anchor = "run_\(run.runId)"
                                LiveRunRowView(
                                    run: run,
                                    roomName: store.roomDisplayName(forRoomId: run.roomId),
                                    avatarSpec: store.avatarSpec(forActorId: run.agent.id, fallbackSeed: run.agent.displayName),
                                    busy: store.runWatchBusyByRunId[run.runId] == true,
                                    onWatch: {
                                        store.openRunWatchFromLive(roomId: run.roomId, runId: run.runId, scrollAnchorId: anchor)
                                    },
                                    onStop: { store.stageLiveStopRunTarget(run, workspace: workspace) },
                                    onResume: {
                                        guard let workspace, workspace === store.currentWorkspace else { return }
                                        Task { await store.resumeInterruptedRun(roomId: run.roomId, runId: run.runId, workspace: workspace) }
                                    },
                                    onViewSource: run.explicitMessageSource != nil
                                        ? { Task { await store.openRunSourceFromLive(run, scrollAnchorId: anchor) } }
                                        : nil
                                )
                                .id(anchor)
                            }
                        }
                    }

                    Spacer(minLength: 24)
                }
            }
            .onAppear {
                if let anchor = store.liveLastReturnedItemId ?? store.liveScrollAnchorId {
                    DispatchQueue.main.async {
                        proxy.scrollTo(anchor, anchor: .center)
                    }
                }
            }
            .onChange(of: store.liveLastReturnedItemId) { _, next in
                if let anchor = next {
                    DispatchQueue.main.async {
                        withAnimation(.easeOut(duration: 0.2)) {
                            proxy.scrollTo(anchor, anchor: .center)
                        }
                    }
                }
            }
        }
    }

    // MARK: - Status, Time, Assistant & Room Filter Controls

    private func filterStrip(allCount: Int, shownCount: Int) -> some View {
        let assistants = store.liveAvailableAssistants
        let rooms = store.liveAvailableRooms

        return VStack(alignment: .leading, spacing: 8) {
            // Row 1: Status buckets
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    TownFilterChip(
                        label: TownL10n.string("ios_live_filter_all_status", language: language),
                        selected: store.liveFilterState.statusFilter == .all,
                        count: allCount
                    ) {
                        store.updateLiveFilter { $0.statusFilter = .all }
                    }
                    TownFilterChip(
                        label: TownL10n.string("ios_live_filter_needs_confirmation", language: language),
                        selected: store.liveFilterState.statusFilter == .needsConfirmation,
                        dotColor: colors.warn
                    ) {
                        store.updateLiveFilter {
                            $0.statusFilter = ($0.statusFilter == .needsConfirmation) ? .all : .needsConfirmation
                        }
                    }
                    TownFilterChip(
                        label: TownL10n.string("ios_live_filter_in_progress", language: language),
                        selected: store.liveFilterState.statusFilter == .inProgress,
                        dotColor: colors.successDot
                    ) {
                        store.updateLiveFilter {
                            $0.statusFilter = ($0.statusFilter == .inProgress) ? .all : .inProgress
                        }
                    }
                    TownFilterChip(
                        label: TownL10n.string("ios_live_filter_needs_recovery", language: language),
                        selected: store.liveFilterState.statusFilter == .needsRecovery,
                        dotColor: colors.dangerDot
                    ) {
                        store.updateLiveFilter {
                            $0.statusFilter = ($0.statusFilter == .needsRecovery) ? .all : .needsRecovery
                        }
                    }
                    TownFilterChip(
                        label: TownL10n.string("ios_live_filter_completed", language: language),
                        selected: store.liveFilterState.statusFilter == .completed,
                        dotColor: colors.inkMuted
                    ) {
                        store.updateLiveFilter {
                            $0.statusFilter = ($0.statusFilter == .completed) ? .all : .completed
                        }
                    }
                }
                .padding(.horizontal, 16)
            }

            // Row 2: Time window, Assistant, Room dropdown menus + Reset pill
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    Menu {
                        ForEach(LiveTimeWindowFilter.allCases) { win in
                            Button {
                                store.updateLiveFilter { $0.timeFilter = win }
                            } label: {
                                HStack {
                                    Text(timeWindowLabel(win))
                                    if store.liveFilterState.timeFilter == win {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                        }
                    } label: {
                        filterMenuPill(
                            label: timeWindowLabel(store.liveFilterState.timeFilter),
                            active: store.liveFilterState.timeFilter != .all
                        )
                    }

                    if !assistants.isEmpty {
                        Menu {
                            Button {
                                store.updateLiveFilter { $0.agentIdFilter = nil }
                            } label: {
                                HStack {
                                    Text(TownL10n.string("ios_live_filter_assistant_all", language: language))
                                    if store.liveFilterState.agentIdFilter == nil {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                            ForEach(assistants) { assistant in
                                Button {
                                    store.updateLiveFilter { $0.agentIdFilter = assistant.id }
                                } label: {
                                    HStack {
                                        Text(assistant.label)
                                        if store.liveFilterState.agentIdFilter == assistant.id {
                                            Image(systemName: "checkmark")
                                        }
                                    }
                                }
                            }
                        } label: {
                            let selectedName = assistants.first(where: { $0.id == store.liveFilterState.agentIdFilter })?.label
                            filterMenuPill(
                                label: selectedName ?? TownL10n.string("ios_live_filter_assistant_all", language: language),
                                active: store.liveFilterState.agentIdFilter != nil
                            )
                        }
                    }

                    if !rooms.isEmpty {
                        Menu {
                            Button {
                                store.updateLiveFilter { $0.roomIdFilter = nil }
                            } label: {
                                HStack {
                                    Text(TownL10n.string("ios_live_filter_room_all", language: language))
                                    if store.liveFilterState.roomIdFilter == nil {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                            ForEach(rooms) { room in
                                Button {
                                    store.updateLiveFilter { $0.roomIdFilter = room.id }
                                } label: {
                                    HStack {
                                        Text(room.label)
                                        if store.liveFilterState.roomIdFilter == room.id {
                                            Image(systemName: "checkmark")
                                        }
                                    }
                                }
                            }
                        } label: {
                            let selectedName = rooms.first(where: { $0.id == store.liveFilterState.roomIdFilter })?.label
                            filterMenuPill(
                                label: selectedName ?? TownL10n.string("ios_live_filter_room_all", language: language),
                                active: store.liveFilterState.roomIdFilter != nil
                            )
                        }
                    }

                    if store.liveFilterState.hasActiveOverviewFilters {
                        Button {
                            store.resetLiveFilters()
                        } label: {
                            HStack(spacing: 4) {
                                TownIcon(.townClose, size: 11, tint: colors.danger)
                                Text(TownL10n.string("ios_live_filter_reset", language: language))
                                    .font(TownTypography.badge.weight(.medium))
                                    .foregroundStyle(colors.danger)
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .frame(minHeight: 30)
                            .background(Capsule().fill(colors.dangerSoft))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
            }

            if store.liveFilterState.hasActiveOverviewFilters {
                Text(TownL10n.format("ios_live_filter_active_banner", language: language, Int64(shownCount)))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)
                    .padding(.horizontal, 17)
            }
        }
    }

    private func filterMenuPill(label: String, active: Bool) -> some View {
        HStack(spacing: 4) {
            Text(label)
                .font(TownTypography.badge.weight(active ? .semibold : .medium))
                .foregroundStyle(active ? colors.onPrimary : colors.inkSecondary)
                .lineLimit(1)
            TownIcon(.townChevronDown, size: 11, tint: active ? colors.onPrimary : colors.inkMuted)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(minHeight: 30)
        .background(
            Capsule()
                .fill(active ? colors.ink : colors.muted)
                .overlay(
                    Capsule()
                        .stroke(active ? colors.ink : colors.borderHairline, lineWidth: 0.75)
                )
        )
    }

    private func overviewDecisionRow(pending: PendingDecisionDTO, anchorId: String) -> some View {
        let decoded = pending.card.decodeTyped()
        let title = decisionCardDisplayTitle(decoded: decoded, language: language)
        let requester = decisionRequesterName(decoded: decoded, botName: store.hub.requester(for: pending)?.name)
        let source = MessageSource(roomId: pending.roomId, messageId: pending.messageId)
        let subtitle = [requester, pending.roomName].filter { !$0.isEmpty }.joined(separator: " · ")
        let compactTime = pending.createdAt.isEmpty
            ? ""
            : TownTimestampFormatter.formatCompact(pending.createdAt, justNowLabel: TownL10n.string("common_just_now", language: language))

        return Button {
            if source.hasExplicitSourceAnchor {
                Task { await store.openSourceFromLive(source, scrollAnchorId: anchorId) }
            } else {
                store.selectLiveSubTab(.needsYou)
            }
        } label: {
            HStack(alignment: .top, spacing: 12) {
                TownAgentAvatarView(
                    spec: store.avatarSpec(forActorId: pending.card.requester?.id ?? pending.roomId, fallbackSeed: requester),
                    size: TownSpacing.rowIconWell
                )
                .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))

                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(title)
                            .font(TownTypography.rowTitle.weight(.semibold))
                            .foregroundStyle(colors.ink)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        Spacer(minLength: 4)
                        if !compactTime.isEmpty {
                            Text(compactTime)
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(colors.inkMuted)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                    if !subtitle.isEmpty {
                        Text(subtitle)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                    HStack(alignment: .center, spacing: 8) {
                        TownNeedsYouStatusPill(
                            label: TownL10n.string("decisions_status_pending", language: language)
                        )
                        Spacer(minLength: 4)
                        HStack(spacing: 3) {
                            Text(
                                TownL10n.string(
                                    source.hasExplicitSourceAnchor ? "ios_live_view_source" : "ios_live_linked_decision_open",
                                    language: language
                                )
                            )
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.inkSecondary)
                            TownIcon(.townChevronRight, size: 12, tint: colors.inkMuted)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(minHeight: 64)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(colors.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: colors.isDark ? 0.75 : 0.5)
                    )
            )
            .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
        }
        .buttonStyle(TownRowPressButtonStyle())
        .padding(.horizontal, 16)
        .padding(.vertical, 5)
    }

    private func overviewTerminalRow(term: BlockedTerminalDTO) -> some View {
        let heading = (term.blockReason?.isEmpty == false ? term.blockReason! : (term.title.isEmpty ? term.name : term.title))
        let subtitle = [term.name, term.roomName.isEmpty ? term.computerName : term.roomName]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        return Button {
            store.selectLiveSubTab(.needsYou)
        } label: {
            HStack(spacing: 12) {
                TownRowIconWell(background: colors.needsYouBg, border: colors.needsYouBorder) {
                    TownIcon(.townTerminal, size: 18, tint: colors.needsYouInk)
                }

                VStack(alignment: .leading, spacing: 3) {
                    Text(heading)
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    if !subtitle.isEmpty {
                        Text(subtitle)
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                TownNeedsYouStatusPill(
                    label: TownL10n.string("live_terminal_waiting", language: language),
                    isDanger: isDestructiveTerminalBlockKind(term.blockKind)
                )
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(minHeight: 64)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(colors.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: colors.isDark ? 0.75 : 0.5)
                    )
            )
            .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
        }
        .buttonStyle(TownRowPressButtonStyle())
        .padding(.horizontal, 16)
        .padding(.vertical, 5)
    }

    private func timeWindowLabel(_ win: LiveTimeWindowFilter) -> String {
        switch win {
        case .all: return TownL10n.string("ios_live_filter_time_all", language: language)
        case .lastHour: return TownL10n.string("ios_live_filter_time_1h", language: language)
        case .today: return TownL10n.string("ios_live_filter_time_24h", language: language)
        case .last7Days: return TownL10n.string("ios_live_filter_time_7d", language: language)
        }
    }
}

// MARK: - Live Needs You Tab (Pending Decision Cards, Blocked Terminals Obsidian Plate, Snoozed Section)

struct LiveNeedsYouDecisionLease {
    let roomId: String
    let card: DecisionCardDTO
    let workspace: WorkspaceLease?

    @MainActor
    func loadConnections(in store: LingerAppStore) async -> [ExternalConnectionDTO] {
        guard let workspace, workspace === store.currentWorkspace else { return [] }
        return await store.fetchExternalConnections(workspace: workspace)
    }

    @MainActor
    func submit(_ submission: DecisionSubmission, in store: LingerAppStore) async -> (ok: Bool, error: String?) {
        guard let workspace, workspace === store.currentWorkspace else { return (false, nil) }
        return await store.submitDecision(roomId: roomId, card: card, submission: submission, workspace: workspace)
    }
}

public struct LiveNeedsYouView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Bindable public var store: LingerAppStore
    @State private var snoozedExpanded: Bool = false

    public init(store: LingerAppStore) {
        self.store = store
    }

    public var body: some View {
        let workspace = store.currentWorkspace
        let visible = store.viewerLiveScope
        let pending = visible.pendingDecisions
        let terminals = store.layoutPolicy.showTerminals ? visible.blockedTerminals : []
        let snoozed = visible.snoozedDecisions
        let hub = store.hub
        let scope = store.core.identityScopeKey(nativeCoreActive: store.diagnostics.isNativeActive)
        let isEmpty = pending.isEmpty && terminals.isEmpty && snoozed.isEmpty

        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                if isEmpty {
                    TownEmptyState(
                        icon: .townCheck,
                        title: TownL10n.string("live_empty_title", language: language),
                        subtitle: TownL10n.string("live_empty_body", language: language)
                    )
                    .padding(.top, 36)
                } else {
                    if !pending.isEmpty {
                        ActivityHeading(
                            TownL10n.string("ops_live_section_approvals", language: language),
                            count: pending.count,
                            dotColor: colors.needsYouInk,
                            attention: true
                        )

                        ForEach(pending) { item in
                            let bot = hub.requester(for: item)
                            let preview = HubRequestPreview(item: item, bot: bot, language: language)
                            let attempt = OutboundAttempt(
                                scope: scope,
                                roomId: item.roomId,
                                decisionId: item.card.decisionId,
                                version: item.card.version
                            )
                            let source = MessageSource(roomId: item.roomId, messageId: item.messageId)
                            let decisionLease = LiveNeedsYouDecisionLease(roomId: item.roomId, card: item.card, workspace: workspace)
                            let compactTime = item.createdAt.isEmpty
                                ? ""
                                : TownTimestampFormatter.formatCompact(item.createdAt, justNowLabel: TownL10n.string("common_just_now", language: language))
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 8) {
                                    TownAgentAvatarView(
                                        spec: store.avatarSpec(
                                            forActorId: item.card.requester?.id ?? item.roomId,
                                            fallbackSeed: preview.requester
                                        ),
                                        size: 28
                                    )
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                                    Text("\(preview.requester) · \(preview.room)")
                                        .font(TownTypography.meta.weight(.medium))
                                        .foregroundStyle(colors.inkSecondary)
                                        .lineLimit(1)
                                    Spacer(minLength: 4)
                                    if !compactTime.isEmpty {
                                        Text(compactTime)
                                            .font(TownTypography.badge)
                                            .monospacedDigit()
                                            .foregroundStyle(colors.inkMuted)
                                            .lineLimit(1)
                                            .fixedSize(horizontal: true, vertical: false)
                                    }
                                    if source.hasExplicitSourceAnchor {
                                        Button {
                                            Task {
                                                await store.openSourceFromLive(source, scrollAnchorId: "dec_\(item.card.decisionId)")
                                            }
                                        } label: {
                                            HStack(spacing: 3) {
                                                Text(TownL10n.string("ios_live_view_source", language: language))
                                                    .font(TownTypography.badge.weight(.medium))
                                                    .foregroundStyle(colors.inkSecondary)
                                                TownIcon(.townChevronRight, size: 11, tint: colors.inkMuted)
                                            }
                                            .padding(.horizontal, 9)
                                            .padding(.vertical, 5)
                                            .background(
                                                Capsule()
                                                    .fill(colors.muted)
                                                    .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.5))
                                            )
                                            .frame(minHeight: TownSpacing.touchTarget)
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }

                                DecisionCardView(
                                    roomId: item.roomId,
                                    card: item.card,
                                    currentActorId: store.effectiveActorIdForDecisions,
                                    requesterBotName: bot?.name,
                                    online: store.effectiveOnline,
                                    defaultExpanded: false,
                                    hidePendingStatusBadge: true,
                                    forceStackButtons: store.debugForceStackDecisionButtons,
                                    deliveryOutcomeOverride: store.outboundDeliveryTracker.outcomesByDecisionId[item.card.decisionId],
                                    isOutboundAttemptLocked: store.outboundDeliveryTracker.isAttemptLocked(attempt),
                                    reviewDraftKey: store.reviewDraftKey(roomId: item.roomId, card: item.card),
                                    scopedDrafts: store.isolation.scopedDrafts,
                                    draftRevision: store.draftRevision,
                                    loadConnections: {
                                        await decisionLease.loadConnections(in: store)
                                    },
                                    screenshotWorkspace: store.attachmentWorkspace,
                                    fetchScreenshot: { decisionId, force, workspace in
                                        await store.fetchDecisionScreenshot(decisionId: decisionId, forceRefresh: force, workspace: workspace)
                                    },
                                    onVerifyDelivery: {
                                        guard let workspace, workspace === store.currentWorkspace else { return }
                                        store.showToast(TownL10n.string("ios_draft_verify_delivery_toast", language: language))
                                    },
                                    onJumpToSource: { msgId in
                                        guard let workspace, workspace === store.currentWorkspace else { return }
                                        let src = MessageSource(roomId: item.roomId, messageId: msgId)
                                        Task { await store.openSourceFromLive(src, scrollAnchorId: "dec_\(item.card.decisionId)") }
                                    },
                                    onSubmit: { submission in
                                        await decisionLease.submit(submission, in: store)
                                    }
                                )

                                HStack {
                                    Spacer()
                                    LiveTextActionButton(label: TownL10n.string("runwatch_snooze", language: language)) {
                                        store.stageLiveSnoozeTarget(item, workspace: workspace)
                                    }
                                }
                            }
                            .padding(.horizontal, 16)
                            TownHairline(startInset: 16)
                        }
                    }

                    if !terminals.isEmpty {
                        ActivityHeading(
                            TownL10n.string("ops_live_section_blocked_terminals", language: language),
                            count: terminals.count,
                            dotColor: colors.dangerDot
                        )

                        ForEach(terminals) { term in
                            let key = term.address.isEmpty ? term.id : term.address
                            BlockedTerminalCardView(
                                terminal: term,
                                busy: store.liveTerminalBusySessionIds.contains(key),
                                onSendKey: { keyText in
                                    guard let workspace, workspace === store.currentWorkspace else { return }
                                    if isDestructiveTerminalBlockKind(term.blockKind) && (keyText == "y\n" || keyText == "\n") {
                                        store.stageLiveDestructiveTerminalTarget(term, replyText: keyText, workspace: workspace)
                                    } else {
                                        Task { await store.sendTerminalReply(terminal: term, text: keyText, workspace: workspace) }
                                    }
                                }
                            )
                            .padding(.horizontal, 16)
                        }
                    }

                    if !snoozed.isEmpty {
                        VStack(alignment: .leading, spacing: 0) {
                            TownHairline()
                            Button {
                                if reduceMotion {
                                    snoozedExpanded.toggle()
                                } else {
                                    withAnimation(.easeInOut(duration: 0.16)) {
                                        snoozedExpanded.toggle()
                                    }
                                }
                            } label: {
                                HStack(spacing: 8) {
                                    TownIcon(snoozedExpanded ? .townChevronDown : .townChevronRight, size: 13, tint: colors.inkMuted)
                                    Text(TownL10n.string("runwatch_snoozed_section", language: language))
                                        .font(TownTypography.eyebrow)
                                        .foregroundStyle(colors.inkMuted)
                                    Spacer()
                                    TownBadge(label: "\(snoozed.count)")
                                }
                                .padding(.horizontal, 16)
                                .frame(minHeight: TownSpacing.touchTarget)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if snoozedExpanded {
                                ForEach(snoozed) { item in
                                    let decoded = item.card.decodeTyped()
                                    let src = MessageSource(roomId: item.roomId, messageId: item.messageId)
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(decisionCardDisplayTitle(decoded: decoded, language: language))
                                                .font(TownTypography.rowTitle)
                                                .foregroundStyle(colors.inkSecondary)
                                                .lineLimit(1)
                                            let until = item.snoozedUntil.map {
                                                TownTimestampFormatter.formatCompact($0, justNowLabel: TownL10n.string("common_just_now", language: language))
                                            }
                                            Text([item.roomName, until.map { TownL10n.format("runwatch_snoozed_until", language: language, $0) }]
                                                .compactMap { $0 }
                                                .filter { !$0.isEmpty }
                                                .joined(separator: " · "))
                                                .font(TownTypography.meta)
                                                .foregroundStyle(colors.inkMuted)
                                                .lineLimit(1)
                                        }
                                        .frame(maxWidth: .infinity, alignment: .leading)

                                        LiveTextActionButton(label: TownL10n.string("runwatch_unsnooze", language: language)) {
                                            guard let workspace, workspace === store.currentWorkspace else { return }
                                            Task { await store.unsnoozeDecision(item, workspace: workspace) }
                                        }
                                    }
                                    .padding(.leading, 32)
                                    .padding(.trailing, 12)
                                    .padding(.vertical, 6)
                                    .contentShape(Rectangle())
                                    .onTapGesture {
                                        if src.hasExplicitSourceAnchor {
                                            Task { await store.openSourceFromLive(src) }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    Spacer(minLength: 24)
                }
            }
            .padding(.top, 8)
        }
    }
}

private struct BlockedTerminalCardView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    let terminal: BlockedTerminalDTO
    let busy: Bool
    let onSendKey: (String) -> Void

    var body: some View {
        let isDestructive = isDestructiveTerminalBlockKind(terminal.blockKind)
        let headline = (terminal.blockReason?.isEmpty == false ? terminal.blockReason! : (terminal.name.isEmpty ? terminal.computerName : terminal.name))
        let subtitle = [terminal.name, terminal.roomName.isEmpty ? terminal.computerName : terminal.roomName]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                TownIcon(.townTerminal, size: 15, tint: colors.codePlateInk)
                VStack(alignment: .leading, spacing: 1) {
                    Text(headline)
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.codePlateInk)
                        .lineLimit(2)
                    Text(subtitle)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.codePlateMuted)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                TownBadge(
                    label: TownL10n.string("live_terminal_waiting", language: language),
                    dotColor: isDestructive ? colors.dangerDot : colors.warn,
                    background: colors.codePlateHeader,
                    foreground: colors.codePlateInk
                )
            }

            if !terminal.title.isEmpty {
                Text("$ \(terminal.title)")
                    .font(TownTypography.code)
                    .foregroundStyle(colors.codePlateInk)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.thumb, style: .continuous)
                            .fill(colors.codePlateHeader)
                    )
            }

            if let tail = terminal.tail, !tail.isEmpty {
                Text(tail)
                    .font(TownTypography.code)
                    .foregroundStyle(colors.codePlateMuted)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 8) {
                terminalKeycap(label: "y", sendText: "y\n", emphasize: true, danger: isDestructive)
                terminalKeycap(label: "n", sendText: "n\n", emphasize: false, danger: false)
                terminalKeycap(label: "Enter", sendText: "\n", emphasize: false, danger: isDestructive)
                terminalKeycap(label: "Esc", sendText: "\u{1B}", emphasize: false, danger: false)
                Spacer(minLength: 0)
                if busy {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(colors.codePlateInk)
                }
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.codePlateBg)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(isDestructive ? colors.danger.opacity(0.45) : colors.codePlateBorder, lineWidth: 0.75)
                )
        )
    }

    private func terminalKeycap(label: String, sendText: String, emphasize: Bool, danger: Bool) -> some View {
        Button {
            onSendKey(sendText)
        } label: {
            Text(label)
                .font(TownTypography.code.weight(.semibold))
                .foregroundStyle(danger ? colors.danger : (emphasize ? colors.onPrimary : colors.codePlateInk))
                .padding(.horizontal, 12)
                .frame(minWidth: 40, minHeight: 34)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.thumb, style: .continuous)
                        .fill(danger ? colors.dangerSoft : (emphasize ? colors.codePlateInk : colors.codePlateHeader))
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.thumb, style: .continuous)
                                .stroke(colors.codePlateBorder, lineWidth: 0.75)
                        )
                )
        }
        .buttonStyle(.plain)
        .disabled(busy)
    }
}

// MARK: - Live Runs Tab (Agent Runs & Background Tasks)

public struct LiveRunsListView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    public init(store: LingerAppStore) {
        self.store = store
    }

    public var body: some View {
        let workspace = store.currentWorkspace
        let runs = LiveRunsOrdering.sorted(store.liveScope.activeRuns)
        let tasks = store.liveScope.runningTasks

        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if runs.isEmpty && tasks.isEmpty {
                    TownEmptyState(
                        icon: .townLive,
                        title: TownL10n.string("runwatch_live_runs_empty_title", language: language),
                        subtitle: TownL10n.string("runwatch_live_runs_empty_body", language: language)
                    )
                    .padding(.top, 36)
                } else {
                    if !runs.isEmpty {
                        ActivityHeading(
                            TownL10n.string("runwatch_live_runs_section", language: language),
                            count: runs.count,
                            dotColor: colors.infoDot
                        )

                        ForEach(runs) { run in
                            LiveRunRowView(
                                run: run,
                                roomName: store.roomDisplayName(forRoomId: run.roomId),
                                avatarSpec: store.avatarSpec(forActorId: run.agent.id, fallbackSeed: run.agent.displayName),
                                busy: store.runWatchBusyByRunId[run.runId] == true,
                                onWatch: {
                                    store.openRunWatchFromLive(roomId: run.roomId, runId: run.runId, scrollAnchorId: "run_\(run.runId)")
                                },
                                onStop: { store.stageLiveStopRunTarget(run, workspace: workspace) },
                                onResume: {
                                    guard let workspace, workspace === store.currentWorkspace else { return }
                                    Task { await store.resumeInterruptedRun(roomId: run.roomId, runId: run.runId, workspace: workspace) }
                                },
                                onViewSource: run.explicitMessageSource != nil
                                    ? { Task { await store.openRunSourceFromLive(run, scrollAnchorId: "run_\(run.runId)") } }
                                    : nil
                            )
                        }
                    }

                    if !tasks.isEmpty {
                        ActivityHeading(
                            TownL10n.string("runwatch_live_tasks_section", language: language),
                            count: tasks.count,
                            dotColor: colors.successDot
                        )

                        ForEach(tasks) { task in
                            LiveTaskRowView(
                                task: task,
                                roomName: store.roomDisplayName(forRoomId: task.originRoomId),
                                avatarSpec: store.avatarSpec(
                                    forActorId: task.assigneeAgentId.isEmpty ? task.taskId : task.assigneeAgentId,
                                    fallbackSeed: task.assigneeName.isEmpty ? task.title : task.assigneeName
                                ),
                                onOpenOrSource: {
                                    Task { await store.openTaskSourceFromLive(task, scrollAnchorId: "task_\(task.taskId)") }
                                },
                                onStop: { store.stageLiveStopTaskTarget(task, workspace: workspace) }
                            )
                        }
                    }

                    Spacer(minLength: 24)
                }
            }
        }
    }
}

// MARK: - Reusable Live Run Row, Task Row, Task Detail & Snooze Sheet

public struct LiveRunRowView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let run: RoomRunStatusDTO
    public let roomName: String
    public let avatarSpec: TownAvatarSpec
    public let busy: Bool
    public let onWatch: () -> Void
    public let onStop: () -> Void
    public let onResume: () -> Void
    public let onViewSource: (() -> Void)?

    public var body: some View {
        let recovery = RunPresentationFold.recoverySummary(meta: run)
        let presentation = LiveQueuePresentation.resolveRun(
            status: run.status,
            isActive: run.isActive,
            canManualResume: recovery.canManualResume
        )
        let recoveryBadge = liveRecoveryBadgeLabel(recovery, language: language)
            ?? liveRecoveryPromptBadgeLabel(recovery, language: language)
        let elapsed = RunElapsed.label(for: run.createdAt, language: language)
        let isUserStopped = !run.isActive
            && !recovery.canManualResume
            && (run.failure?.code.lowercased() == "user_stopped" || run.stopReason == "user_stopped" || run.resumeAvailable == false)

        VStack(alignment: .leading, spacing: 0) {
            Button(action: onWatch) {
                HStack(alignment: .top, spacing: 12) {
                    TownAgentAvatarView(spec: avatarSpec, size: TownSpacing.rowIconWell)
                        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(run.agent.displayName.isEmpty ? "Scout" : run.agent.displayName)
                                .font(TownTypography.rowTitle.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            if let elapsed, !elapsed.isEmpty {
                                Text(elapsed)
                                    .font(TownTypography.badge)
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkMuted)
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                        }

                        if !roomName.isEmpty {
                            Text(roomName)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                                .lineLimit(1)
                        }

                        if let title = run.visibilityTitle, !title.isEmpty {
                            Text(title)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 14)
                .padding(.top, 12)
                .padding(.bottom, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(TownRowPressButtonStyle())

            TownHairline(startInset: 66, color: colors.dividerInset)

            HStack(alignment: .center, spacing: 6) {
                switch presentation.state {
                case .waiting:
                    TownNeedsYouStatusPill(label: liveRunStatusLabel(run.status, language: language))
                case .active:
                    TownBadge(
                        label: liveRunStatusLabel(run.status, language: language),
                        dotColor: colors.infoDot,
                        borderColor: colors.borderHairline
                    )
                case .completed:
                    TownBadge(
                        label: liveRunStatusLabel(run.status, language: language),
                        dotColor: colors.successDot,
                        borderColor: colors.borderHairline
                    )
                case .blocked:
                    TownBadge(
                        label: liveRunStatusLabel(run.status, language: language),
                        dotColor: recovery.canManualResume ? colors.warn : colors.dangerDot,
                        background: recovery.canManualResume ? colors.needsYouBg : colors.dangerSoft,
                        foreground: recovery.canManualResume ? colors.needsYouInk : colors.danger,
                        borderColor: recovery.canManualResume ? colors.needsYouBorder : colors.danger.opacity(0.28)
                    )
                }

                if let recoveryBadge {
                    TownBadge(
                        label: recoveryBadge,
                        dotColor: recovery.badgeKind == .autoResumed ? colors.infoDot : colors.inkMuted,
                        borderColor: colors.borderHairline
                    )
                } else if isUserStopped {
                    TownBadge(
                        label: TownL10n.string("ios_live_run_stopped_by_user", language: language),
                        dotColor: colors.inkMuted,
                        borderColor: colors.borderHairline
                    )
                }

                Spacer(minLength: 4)

                switch presentation.primaryAction {
                case .stop:
                    LiveTextActionButton(
                        label: TownL10n.string("runwatch_live_stop", language: language),
                        danger: true,
                        action: onStop
                    )
                case .resume:
                    LiveTextActionButton(
                        label: busy
                            ? TownL10n.string("runwatch_recovery_resuming", language: language)
                            : TownL10n.string(recovery.isCapExhausted ? "runwatch_recovery_resume_anyway" : "runwatch_recovery_resume", language: language),
                        action: onResume
                    )
                case .watch, .openSource:
                    if let onViewSource {
                        LiveTextActionButton(
                            label: TownL10n.string("ios_live_view_source", language: language),
                            action: onViewSource
                        )
                    } else {
                        LiveTextActionButton(
                            label: TownL10n.string("runwatch_live_watch", language: language),
                            action: onWatch
                        )
                    }
                }
            }
            .padding(.leading, 66)
            .padding(.trailing, 8)
            .padding(.vertical, 2)
        }
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: colors.isDark ? 0.75 : 0.5)
                )
        )
        .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
        .padding(.horizontal, 16)
        .padding(.vertical, 5)
    }
}

public struct LiveTaskRowView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let task: TenantRunningTaskDTO
    public let roomName: String
    public let avatarSpec: TownAvatarSpec
    public let onOpenOrSource: () -> Void
    public let onStop: () -> Void

    public var body: some View {
        let hasAnchor = task.directMessageSource != nil
        let agent = task.assigneeName.isEmpty ? "Scout" : task.assigneeName
        let subtitle = [agent, roomName].filter { !$0.isEmpty }.joined(separator: " · ")
        let elapsed = RunElapsed.label(for: task.startedAt, language: language)
        let presentation = LiveQueuePresentation.resolveTask(
            isWaitingForApproval: task.isWaitingForApproval,
            hasSourceAnchor: hasAnchor,
            canStop: true
        )

        VStack(alignment: .leading, spacing: 0) {
            Button(action: onOpenOrSource) {
                HStack(alignment: .top, spacing: 12) {
                    TownAgentAvatarView(spec: avatarSpec, size: TownSpacing.rowIconWell)
                        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(task.title.isEmpty ? task.taskId : task.title)
                                .font(TownTypography.rowTitle.weight(.semibold))
                                .foregroundStyle(colors.ink)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: 4)
                            if let elapsed, !elapsed.isEmpty {
                                Text(elapsed)
                                    .font(TownTypography.badge)
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkMuted)
                                    .lineLimit(1)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                        }

                        if !subtitle.isEmpty {
                            Text(subtitle)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                                .lineLimit(1)
                        }

                        if !task.latestSummary.isEmpty {
                            Text(task.latestSummary)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkSecondary)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 14)
                .padding(.top, 12)
                .padding(.bottom, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(TownRowPressButtonStyle())

            TownHairline(startInset: 66, color: colors.dividerInset)

            HStack(alignment: .center, spacing: 8) {
                if presentation.state == .waiting {
                    TownNeedsYouStatusPill(
                        label: TownL10n.string("runwatch_live_task_waiting", language: language)
                    )
                } else {
                    TownBadge(
                        label: TownL10n.string("runwatch_live_task_running", language: language),
                        dotColor: colors.successDot,
                        borderColor: colors.borderHairline
                    )
                }

                Spacer(minLength: 4)

                switch presentation.primaryAction {
                case .openSource:
                    LiveTextActionButton(
                        label: TownL10n.string("ios_live_view_source", language: language),
                        action: onOpenOrSource
                    )
                case .stop:
                    LiveTextActionButton(
                        label: TownL10n.string("runwatch_live_stop", language: language),
                        danger: true,
                        action: onStop
                    )
                case .resume, .watch:
                    LiveTextActionButton(
                        label: TownL10n.string("local_health_card_view_details", language: language),
                        action: onOpenOrSource
                    )
                }
            }
            .padding(.leading, 66)
            .padding(.trailing, 8)
            .padding(.vertical, 2)
        }
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: colors.isDark ? 0.75 : 0.5)
                )
        )
        .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
        .padding(.horizontal, 16)
        .padding(.vertical, 5)
    }
}

/// Dedicated safe detail screen when a background task has NO `sourceMessageId`:
/// stays safely in task detail without blind jump or crash (PR #1386 & #1802 invariant).
public struct LiveTaskDetailView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    public let taskId: String

    public init(store: LingerAppStore, taskId: String) {
        self.store = store
        self.taskId = taskId
    }

    private var task: TenantRunningTaskDTO? {
        store.liveScope.runningTasks.first { $0.taskId == taskId }
    }

    public var body: some View {
        let workspace = store.currentWorkspace
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                TownCompactIconButton(
                    icon: .townBack,
                    accessibilityLabel: TownL10n.string("ios_live_return_live_a11y", language: language)
                ) {
                    store.popLiveNavigation()
                }
                Text(task?.title ?? taskId)
                    .font(TownTypography.subScreenTitle)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                Spacer()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            TownHairline()

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    TownNoticeBanner(
                        message: TownL10n.string("ios_live_source_unavailable", language: language),
                        isError: false,
                        isWarning: false
                    )

                    if let task {
                        TownCard {
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(spacing: 8) {
                                    Text(task.title)
                                        .font(TownTypography.cardTitle)
                                        .foregroundStyle(colors.ink)
                                    Spacer()
                                    TownBadge(
                                        label: TownL10n.string(
                                            task.isWaitingForApproval ? "runwatch_live_task_waiting" : "runwatch_live_task_running",
                                            language: language
                                        ),
                                        dotColor: task.isWaitingForApproval ? colors.warn : colors.successDot
                                    )
                                }

                                if !task.assigneeName.isEmpty {
                                    Text("\(task.assigneeName) · \(store.roomDisplayName(forRoomId: task.originRoomId))")
                                        .font(TownTypography.meta)
                                        .foregroundStyle(colors.inkMuted)
                                }

                                if !task.latestSummary.isEmpty {
                                    Text(task.latestSummary)
                                        .font(TownTypography.body)
                                        .foregroundStyle(colors.inkSecondary)
                                }

                                TownDestructiveButton(
                                    label: TownL10n.string("runwatch_live_task_stop_confirm", language: language)
                                ) {
                                    store.stageLiveStopTaskTarget(task, workspace: workspace)
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
        }
        .background(colors.canvasFlush.ignoresSafeArea())
        .navigationBarHidden(true)
    }
}

public struct LiveTextActionButton: View {
    @Environment(\.townColors) private var colors

    public let label: String
    public let danger: Bool
    public let tint: Color?
    public let action: () -> Void

    public init(label: String, danger: Bool = false, tint: Color? = nil, action: @escaping () -> Void) {
        self.label = label
        self.danger = danger
        self.tint = tint
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Text(label)
                .font(TownTypography.badge.weight(.semibold))
                .foregroundStyle(danger ? colors.danger : (tint ?? colors.ink))
                .padding(.horizontal, 10)
                .frame(minHeight: TownSpacing.touchTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

public struct SnoozePresetSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let onPick: (SnoozePreset) -> Void
    public let onDismiss: () -> Void

    @State private var pickTick: Int = 0

    public init(onPick: @escaping (SnoozePreset) -> Void, onDismiss: @escaping () -> Void) {
        self.onPick = onPick
        self.onDismiss = onDismiss
    }

    public var body: some View {
        VStack(spacing: 0) {
            TownSheetHeader(
                title: TownL10n.string("runwatch_snooze_title", language: language),
                subtitle: TownL10n.string("runwatch_snooze_subtitle", language: language)
            )

            VStack(alignment: .leading, spacing: 4) {
                TownSheetActionRow(
                    icon: .townPause,
                    label: TownL10n.string("runwatch_snooze_1h", language: language),
                    showChevron: false
                ) {
                    pickTick &+= 1
                    onPick(.oneHour)
                }
                TownSheetActionRow(
                    icon: .townPause,
                    label: TownL10n.string("runwatch_snooze_later", language: language),
                    showChevron: false
                ) {
                    pickTick &+= 1
                    onPick(.laterToday)
                }
                TownSheetActionRow(
                    icon: .townPause,
                    label: TownL10n.string("runwatch_snooze_tomorrow", language: language),
                    showChevron: false
                ) {
                    pickTick &+= 1
                    onPick(.tomorrow)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            Spacer(minLength: 8)
        }
        .background(colors.surface.ignoresSafeArea())
        .presentationDetents([.height(310)])
        .presentationDragIndicator(.visible)
        .sensoryFeedback(.selection, trigger: pickTick)
    }
}

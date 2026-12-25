import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

struct RunWatchStopConfirmation: Identifiable {
    let id = UUID()
    let roomId: String
    let runId: String
    let visitEpoch: UInt64
    let workspace: WorkspaceLease

    @MainActor
    func isCurrent(in store: LingerAppStore) -> Bool {
        workspace === store.currentWorkspace && visitEpoch == store.runStopVisitEpoch
    }

    @MainActor
    func confirm(in store: LingerAppStore) async {
        guard isCurrent(in: store) else { return }
        await store.cancelRun(
            roomId: roomId,
            runId: runId,
            expectedRequestId: nil,
            visitEpoch: visitEpoch,
            workspace: workspace
        )
    }
}

/// Live Run Watch detail screen (1:1 parity with Android `RunWatchScreen.kt` + PR #1077 L2 Restart-Resume):
/// - Real-time elapsed timer, status & recovery callout, Stop Run (with confirmation), L2 Restart-Resume,
///   Redeliver unconfirmed inputs, linked pending decision shortcut, and explicit Source Message jump.
/// - Turn Telemetry strip (tokens, cache hit, tools, phase latency waterfall).
/// - Execution Plan checklist, streamed Markdown output, filterable tool/activity timeline (`All`/`Running`/`Failed`),
///   Expand/Collapse all, compaction & KV degraded milestones, and obsidian monospace detail plates.
public struct RunWatchView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore
    public let roomId: String
    public let runId: String

    @State private var activityFilter: RunActivityFilter = .all
    @State private var expandedActivityIds: Set<String> = []
    @State private var now: Date = Date()
    @State private var stopConfirm: RunWatchStopConfirmation?

    public init(store: LingerAppStore, roomId: String, runId: String) {
        self.store = store
        self.roomId = roomId
        self.runId = runId
    }

    private var runMeta: RoomRunStatusDTO? {
        store.runStatus(forRunId: runId, roomId: roomId)
    }

    private var events: [ParsedPresentationEventDTO] {
        store.runWatchEventsByRunId[runId] ?? []
    }

    private var model: RunWatchModel {
        RunPresentationFold.fold(events: events, meta: runMeta)
    }

    private var roomName: String {
        store.roomDisplayName(forRoomId: roomId)
    }

    private var linkedPendingDecision: PendingDecisionDTO? {
        store.viewerLiveScope.pendingDecisions.first { $0.roomId == roomId }
    }

    private var isSyncing: Bool {
        store.runWatchSyncingByRunId[runId] == true
    }

    private struct RunRead: Equatable {
        let runId: String
        let workspace: UUID?
    }

    private var isBusy: Bool {
        store.runWatchBusyByRunId[runId] == true
    }

    public var body: some View {
        let workspace = store.currentWorkspace
        let currentModel = model
        let visibleActivities = RunPresentationFold.filter(currentModel.activities, by: activityFilter)
        let agentName = (runMeta?.agent.displayName.isEmpty == false)
            ? runMeta!.agent.displayName
            : TownL10n.string("runwatch_title", language: language)
        let elapsed = runMeta.flatMap { RunElapsed.label(for: $0.createdAt, language: language, now: now) }
            ?? TownL10n.string("runwatch_live", language: language)

        VStack(spacing: 0) {
            // Top bar
            HStack(spacing: 8) {
                TownCompactIconButton(
                    icon: .townBack,
                    accessibilityLabel: TownL10n.string("runwatch_back_a11y", language: language)
                ) {
                    store.popLiveNavigation()
                }

                TownAgentAvatarView(
                    spec: store.avatarSpec(forActorId: runMeta?.agent.id ?? agentName, fallbackSeed: agentName),
                    size: 30
                )

                VStack(alignment: .leading, spacing: 1) {
                    Text(agentName)
                        .font(TownTypography.subScreenTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text([roomName, TownL10n.format("runwatch_header_meta", language: language, String(runId.suffix(8)), elapsed)]
                        .filter { !$0.isEmpty }
                        .joined(separator: " · "))
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                TownBadge(
                    label: liveRunStatusLabel(currentModel.statusKey, language: language),
                    dotColor: liveRunToneColor(currentModel.tone, colors: colors)
                )

                if isSyncing {
                    ProgressView()
                        .controlSize(.small)
                        .frame(width: TownSpacing.touchTarget, height: TownSpacing.touchTarget)
                } else {
                    TownCompactIconButton(
                        icon: .townRefresh,
                        accessibilityLabel: TownL10n.string("runwatch_sync_a11y", language: language)
                    ) {
                        guard let workspace, workspace === store.currentWorkspace else { return }
                        Task { await store.syncRunPresentation(roomId: roomId, runId: runId, workspace: workspace) }
                    }
                }
            }
            .padding(.leading, 4)
            .padding(.trailing, 6)
            .padding(.vertical, 6)

            TownHairline()

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    // Status, Recovery & Action Controls
                    VStack(alignment: .leading, spacing: 10) {
                        if let err = store.runWatchErrorByRunId[runId], !err.isEmpty {
                            TownNoticeBanner(message: err, isError: true)
                        }

                        if currentModel.recovery.showRecoveryCallout {
                            RunRecoveryCalloutView(recovery: currentModel.recovery)
                        } else if !currentModel.isLive && !currentModel.recovery.canManualResume
                            && (runMeta?.failure?.code.lowercased() == "user_stopped" || runMeta?.stopReason == "user_stopped" || runMeta?.resumeAvailable == false)
                        {
                            TownNoticeBanner(
                                message: TownL10n.string("ios_live_run_stopped_by_user", language: language),
                                isError: false,
                                isWarning: false
                            )
                        }

                        if let pending = linkedPendingDecision {
                            linkedDecisionShortcut(pending)
                        }

                        if !currentModel.statusDetail.isEmpty {
                            Text(currentModel.statusDetail)
                                .font(TownTypography.body)
                                .foregroundStyle(colors.inkSecondary)
                        } else if let title = runMeta?.visibilityTitle, !title.isEmpty {
                            Text(title)
                                .font(TownTypography.body)
                                .foregroundStyle(colors.inkSecondary)
                        }

                        if !currentModel.failureCode.isEmpty && currentModel.recovery.shouldShowFailureCode {
                            Text(TownL10n.format("runwatch_failure", language: language, currentModel.failureCode))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.danger)
                        }

                        if let run = runMeta, run.explicitMessageSource != nil {
                            TownSecondaryButton(
                                label: TownL10n.string("ios_live_view_source", language: language),
                                leadingIcon: .townRooms
                            ) {
                                Task { await store.openRunSourceFromLive(run) }
                            }
                        }

                        if currentModel.isLive {
                            let matchedStop = store.runStopRetryState.matchesRun(roomId: roomId, runId: runId)
                                ? store.runStopRetryState
                                : nil
                            let stopPhase = matchedStop?.phase ?? .idle
                            let capturedRequestId = stopPhase == .retryRequired ? matchedStop?.requestId : nil
                            let capturedVisitEpoch = store.runStopVisitEpoch
                            if stopPhase == .retryRequired {
                                let reasonKey: String = {
                                    switch matchedStop?.failureReason {
                                    case .offline:
                                        return "run_stop_offline_hint"
                                    case .timeout:
                                        return "run_stop_timeout_hint"
                                    default:
                                        return "run_stop_not_delivered"
                                    }
                                }()
                                TownNoticeBanner(
                                    message: TownL10n.string(reasonKey, table: "StopRetry", language: language),
                                    isError: true
                                )
                            }
                            TownDestructiveButton(
                                label: {
                                    switch stopPhase {
                                    case .stopping:
                                        return TownL10n.string("run_stop_stopping", table: "StopRetry", language: language)
                                    case .retryRequired:
                                        return TownL10n.string("run_stop_retry_action", table: "StopRetry", language: language)
                                    case .idle, .stopped:
                                        return TownL10n.string("runwatch_stop_run", language: language)
                                    }
                                }(),
                                // Drive stop loading strictly from stopPhase so 8s timeout unlocks Retry immediately
                                // even while an earlier hung bridge dispatch has not yet settled.
                                loading: stopPhase == .stopping
                            ) {
                                guard stopPhase != .stopping, let workspace, workspace === store.currentWorkspace else { return }
                                if stopPhase == .retryRequired {
                                    Task {
                                        await store.cancelRun(
                                            roomId: roomId,
                                            runId: runId,
                                            expectedRequestId: capturedRequestId,
                                            visitEpoch: capturedVisitEpoch,
                                            workspace: workspace
                                        )
                                    }
                                } else {
                                    stopConfirm = RunWatchStopConfirmation(
                                        roomId: roomId,
                                        runId: runId,
                                        visitEpoch: capturedVisitEpoch,
                                        workspace: workspace
                                    )
                                }
                            }
                        }

                        if currentModel.recovery.canManualResume {
                            TownPrimaryButton(
                                label: TownL10n.string(
                                    currentModel.recovery.isCapExhausted
                                        ? "runwatch_recovery_resume_anyway"
                                        : "runwatch_recovery_resume",
                                    language: language
                                ),
                                leadingIcon: .townPlay,
                                loading: isBusy
                            ) {
                                guard let workspace, workspace === store.currentWorkspace else { return }
                                Task {
                                    await store.resumeInterruptedRun(roomId: roomId, runId: runId, workspace: workspace)
                                }
                            }
                        }

                        if currentModel.unconfirmedCount > 0 {
                            TownSecondaryButton(
                                label: TownL10n.string("runwatch_redeliver", language: language),
                                loading: isBusy
                            ) {
                                guard let workspace, workspace === store.currentWorkspace else { return }
                                Task {
                                    await store.redeliverRunInputs(roomId: roomId, runId: runId, workspace: workspace)
                                }
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 14)

                    TownHairline(startInset: 16)

                    // Turn Telemetry Strip
                    if let turnTelemetry = currentModel.turnTelemetry {
                        TurnTelemetryStripView(telemetry: turnTelemetry)
                        TownHairline(startInset: 16)
                    }

                    // Execution Plan Checklist
                    if !currentModel.planSteps.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(TownL10n.string("runwatch_plan_title", language: language))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkMuted)
                            if !currentModel.planExplanation.isEmpty {
                                Text(currentModel.planExplanation)
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkMuted)
                            }
                            ForEach(Array(currentModel.planSteps.enumerated()), id: \.offset) { _, step in
                                planStepRow(step)
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)

                        TownHairline(startInset: 16)
                    }

                    // Streamed Output
                    if !currentModel.outputText.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(TownL10n.string("runwatch_output_title", language: language))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkMuted)
                            TownMarkdownView(
                                markdown: currentModel.outputText,
                                style: .peer(colors: colors)
                            )
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)

                        TownHairline(startInset: 16)
                    }

                    // Tools & Activity Timeline
                    activitiesHeader(activities: currentModel.activities)

                    if currentModel.activities.isEmpty {
                        Text(TownL10n.string("runwatch_activities_empty", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 14)
                    } else if visibleActivities.isEmpty {
                        Text(TownL10n.string("runwatch_filter_empty", language: language))
                            .font(TownTypography.meta)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 14)
                    } else {
                        ForEach(visibleActivities) { act in
                            if act.isCompactionMilestone || act.isKvDegradedNotice {
                                milestoneRow(act)
                            } else {
                                activityRow(act)
                            }
                            TownHairline(startInset: 16)
                        }
                    }

                    Spacer(minLength: 28)
                }
            }
        }
        .background(colors.canvasFlush.ignoresSafeArea())
        .navigationBarHidden(true)
        .task(id: RunRead(runId: runId, workspace: workspace?.id)) {
            guard let workspace, workspace === store.currentWorkspace else { return }
            await store.syncRunPresentation(roomId: roomId, runId: runId, workspace: workspace)
            while !Task.isCancelled && model.isLive {
                now = Date()
                try? await Task.sleep(for: .seconds(1))
            }
        }
        .onChange(of: workspace?.id) { _, _ in
            stopConfirm = nil
            store.leaveRunStopSurface(roomId: roomId, runId: runId)
        }
        .onChange(of: currentModel.isLive) { _, isLive in
            if !isLive {
                stopConfirm = nil
                store.reconcileRunStopRetryState(forRoomId: roomId)
            }
        }
        .onDisappear {
            stopConfirm = nil
            store.leaveRunStopSurface(roomId: roomId, runId: runId)
        }
        .sheet(
            item: Binding(
                get: {
                    guard let target = stopConfirm, target.isCurrent(in: store) else { return nil }
                    return target
                },
                set: { stopConfirm = $0 }
            )
        ) { target in
            TownConfirmSheet(
                title: TownL10n.string("runwatch_stop_title", language: language),
                bodyText: TownL10n.string("runwatch_stop_body", language: language),
                confirmLabel: TownL10n.string("runwatch_stop_now", language: language),
                destructive: true,
                loading: isBusy,
                onCancel: { stopConfirm = nil },
                onConfirm: {
                    stopConfirm = nil
                    guard target.isCurrent(in: store) else { return }
                    Task {
                        await target.confirm(in: store)
                    }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
    }

    private func linkedDecisionShortcut(_ pending: PendingDecisionDTO) -> some View {
        let src = MessageSource(roomId: pending.roomId, messageId: pending.messageId)
        return HStack(spacing: 10) {
            Circle()
                .fill(colors.warn)
                .frame(width: 8, height: 8)
            Text(TownL10n.string("ios_live_linked_decision_banner", language: language))
                .font(TownTypography.meta.weight(.medium))
                .foregroundStyle(colors.ink)
                .lineLimit(2)
            Spacer(minLength: 4)
            TownCompactButton(
                label: TownL10n.string("ios_live_linked_decision_open", language: language),
                primary: true
            ) {
                if src.hasExplicitSourceAnchor {
                    Task { await store.openSourceFromLive(src) }
                } else {
                    store.popLiveNavigation()
                    store.selectLiveSubTab(.needsYou)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.warnSoft)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.warn.opacity(0.32), lineWidth: 0.75)
                )
        )
    }

    private func planStepRow(_ step: AgentRuntimePlanStepDTO) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Group {
                if step.status == "completed" {
                    TownIcon(.townCheck, size: 15, tint: colors.successDot)
                } else if step.status == "in_progress" {
                    Circle()
                        .fill(colors.infoDot)
                        .frame(width: 8, height: 8)
                        .padding(3.5)
                } else {
                    Circle()
                        .stroke(colors.inkSubtle, lineWidth: 1.2)
                        .frame(width: 13, height: 13)
                        .padding(1)
                }
            }
            .padding(.top, 2)

            Text(step.content)
                .font(TownTypography.body.weight(step.status == "in_progress" ? .semibold : .regular))
                .foregroundStyle(step.status == "completed" ? colors.inkMuted : colors.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func activitiesHeader(activities: [RunActivity]) -> some View {
        let allExpanded = !activities.isEmpty && activities.allSatisfy { expandedActivityIds.contains($0.id) }
        return VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(TownL10n.string("runwatch_activities_title", language: language))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                Spacer()
                if !activities.isEmpty {
                    Button {
                        if allExpanded {
                            expandedActivityIds.removeAll()
                        } else {
                            expandedActivityIds = Set(activities.map(\.id))
                        }
                    } label: {
                        Text(TownL10n.string(allExpanded ? "runwatch_collapse_all" : "runwatch_expand_all", language: language))
                            .font(TownTypography.badge.weight(.medium))
                            .foregroundStyle(colors.inkSecondary)
                            .padding(.horizontal, 10)
                            .frame(minHeight: TownSpacing.touchTarget)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.leading, 16)
            .padding(.trailing, 6)
            .padding(.top, 10)

            if !activities.isEmpty {
                TownUnderlineTabs(
                    items: [
                        TownUnderlineTabItem(
                            id: RunActivityFilter.all.rawValue,
                            label: TownL10n.string("runwatch_filter_all", language: language),
                            count: activities.count
                        ),
                        TownUnderlineTabItem(
                            id: RunActivityFilter.running.rawValue,
                            label: TownL10n.string("runwatch_filter_running", language: language),
                            count: activities.filter(\.isRunning).count
                        ),
                        TownUnderlineTabItem(
                            id: RunActivityFilter.failed.rawValue,
                            label: TownL10n.string("runwatch_filter_failed", language: language),
                            count: activities.filter(\.isFailed).count
                        ),
                    ],
                    selectedId: activityFilter.rawValue
                ) { raw in
                    if let next = RunActivityFilter(rawValue: raw) {
                        activityFilter = next
                    }
                }
            }
        }
    }

    private func milestoneRow(_ activity: RunActivity) -> some View {
        let t = TownTelemetryColors(colors: colors)
        let label = TownL10n.string(
            activity.isCompactionMilestone ? "telemetry_turn_compaction_milestone" : "telemetry_turn_kv_milestone",
            language: language
        )
        return VStack(alignment: .leading, spacing: 4) {
            TownBadge(label: label, dotColor: activity.isCompactionMilestone ? t.weights : colors.warn)
            if !activity.detail.isEmpty {
                Text(activity.detail)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private func activityRow(_ activity: RunActivity) -> some View {
        let expanded = expandedActivityIds.contains(activity.id)
        let dotColor: Color = {
            if activity.isRunning { return colors.infoDot }
            if activity.isFailed { return colors.dangerDot }
            return colors.successDot
        }()
        let statusKey = activity.isRunning ? "running" : activity.outcome

        return VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.easeInOut(duration: 0.16)) {
                    if expanded {
                        expandedActivityIds.remove(activity.id)
                    } else {
                        expandedActivityIds.insert(activity.id)
                    }
                }
            } label: {
                HStack(spacing: 10) {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 7, height: 7)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(activity.title.isEmpty ? activity.kind : activity.title)
                            .font(TownTypography.rowTitle.weight(.medium))
                            .foregroundStyle(colors.ink)
                            .multilineTextAlignment(.leading)
                        if !activity.detail.isEmpty && !expanded {
                            Text(activity.detail)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    TownBadge(label: liveRunStatusLabel(statusKey, language: language), dotColor: dotColor)
                    if !activity.detail.isEmpty || !activity.blocks.isEmpty {
                        TownIcon(expanded ? .townChevronUp : .townChevronDown, size: 13, tint: colors.inkSubtle)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded {
                let plateBody = buildActivityPlateText(activity)
                if !plateBody.isEmpty {
                    Text(plateBody)
                        .font(TownTypography.code)
                        .foregroundStyle(colors.codePlateInk)
                        .textSelection(.enabled)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                .fill(colors.codePlateBg)
                                .overlay(
                                    RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                        .stroke(colors.codePlateBorder, lineWidth: 0.75)
                                )
                        )
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private func buildActivityPlateText(_ activity: RunActivity) -> String {
        var chunks: [String] = []
        if !activity.detail.isEmpty { chunks.append(activity.detail) }
        for b in activity.blocks {
            if !b.code.isEmpty { chunks.append(b.code) }
            else if !b.content.isEmpty { chunks.append(b.content) }
            else if !b.text.isEmpty { chunks.append(b.text) }
        }
        return chunks.joined(separator: "\n")
    }
}

// MARK: - Run Recovery Callout

public struct RunRecoveryCalloutView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let recovery: RunRecoverySummary

    public init(recovery: RunRecoverySummary) {
        self.recovery = recovery
    }

    public var body: some View {
        let badge = liveRecoveryBadgeLabel(recovery, language: language)
            ?? liveRecoveryPromptBadgeLabel(recovery, language: language)
        if let badge {
            VStack(alignment: .leading, spacing: 5) {
                TownBadge(
                    label: badge,
                    dotColor: recovery.badgeKind == .autoResumed
                        ? colors.infoDot
                        : (recovery.canManualResume ? colors.warn : colors.inkMuted)
                )
                if let cause = liveRecoveryCauseLabel(recovery.causeKind, language: language) {
                    Text(cause)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)
                }
                if !recovery.resumedFromRunId.isEmpty {
                    Text(TownL10n.format("runwatch_recovery_prior_run", language: language, String(recovery.resumedFromRunId.suffix(10))))
                        .font(TownTypography.code)
                        .foregroundStyle(colors.inkMuted)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card - 2, style: .continuous)
                    .fill(colors.surfaceElevated)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card - 2, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )
        }
    }
}

// MARK: - Room Chat Run Watch Banner (1:1 with Android RunWatchChatBanner)

public struct RunWatchChatBanner: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let run: RoomRunStatusDTO
    private let botName: String?
    public let busy: Bool
    public let onOpenRunWatch: () -> Void
    public let onResume: () -> Void

    @State private var now: Date = Date()

    public init(
        run: RoomRunStatusDTO,
        botName: String? = nil,
        busy: Bool = false,
        onOpenRunWatch: @escaping () -> Void,
        onResume: @escaping () -> Void
    ) {
        self.run = run
        self.botName = botName
        self.busy = busy
        self.onOpenRunWatch = onOpenRunWatch
        self.onResume = onResume
    }

    public var body: some View {
        let active = run.isActive
        let recovery = RunPresentationFold.recoverySummary(meta: run)
        let agentName = botName ?? (run.agent.displayName.isEmpty
            ? TownL10n.string("common_default_agent", language: language) : run.agent.displayName)
        let elapsed = RunElapsed.label(for: run.createdAt, language: language, now: now)
        let message: String = {
            if active {
                if let elapsed {
                    return TownL10n.format("runwatch_banner_working", language: language, agentName, elapsed)
                }
                return "\(agentName) · \(liveRunStatusLabel("working", language: language))"
            }
            switch recovery.resumePrompt {
            case .capExhausted:
                return TownL10n.format("runwatch_recovery_cap_exhausted", language: language, agentName)
            case .pausedOnQuit:
                return TownL10n.format("runwatch_recovery_paused_on_quit", language: language, agentName)
            case .interrupted:
                return TownL10n.format("runwatch_recovery_interrupted", language: language, agentName)
            case .none:
                return TownL10n.format("runwatch_banner_stopped", language: language, agentName)
            }
        }()
        let badge = liveRecoveryBadgeLabel(recovery, language: language)

        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Circle()
                    .fill(active ? colors.infoDot : colors.warn)
                    .frame(width: 6, height: 6)

                VStack(alignment: .leading, spacing: 3) {
                    Text(message)
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)
                        .lineLimit(2)
                    if let badge {
                        TownBadge(
                            label: badge,
                            dotColor: recovery.badgeKind == .autoResumed ? colors.infoDot : colors.inkMuted
                        )
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if recovery.canManualResume {
                    Button(action: onResume) {
                        Text(TownL10n.string(
                            busy
                                ? "runwatch_recovery_resuming"
                                : (recovery.isCapExhausted ? "runwatch_recovery_resume_anyway" : "runwatch_recovery_resume"),
                            language: language
                        ))
                        .font(TownTypography.badge.weight(.semibold))
                        .foregroundStyle(colors.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(
                            Capsule()
                                .fill(colors.surfaceElevated)
                                .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.75))
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                } else {
                    HStack(spacing: 3) {
                        Text(TownL10n.string(active ? "runwatch_banner_watch" : "runwatch_banner_view", language: language))
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        TownIcon(.townChevronRight, size: 12, tint: colors.inkMuted)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 9)
            .background(colors.canvas)
            .contentShape(Rectangle())
            .onTapGesture(perform: onOpenRunWatch)

            TownHairline()
        }
        .task(id: "\(run.runId)-\(active)") {
            while !Task.isCancelled && active {
                now = Date()
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }
}

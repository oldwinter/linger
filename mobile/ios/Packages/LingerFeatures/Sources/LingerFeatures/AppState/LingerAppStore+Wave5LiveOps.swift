import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

// MARK: - Wave 5 Live Ops, Run Watch, Recovery & Round-Trip Store Extension

extension LingerAppStore {
    // MARK: - Computed Live Ops Overview & Tab Badge Counts (1:1 with Android PR #1386 & #1802)

    // Keep the raw snapshot so a core-only identity update can restore the viewer's requests.
    var viewerLiveScope: LiveScopeDTO {
        let viewer = effectiveActorIdForDecisions
        let tenant = decisionTenantId
        var scope = liveScope
        scope.pendingDecisions.removeAll { !$0.isVisible(to: viewer, tenant: tenant) }
        scope.snoozedDecisions.removeAll { !$0.isVisible(to: viewer, tenant: tenant) }
        return scope
    }

    public var liveRoomNamesMap: [String: String] {
        var map: [String: String] = [:]
        for room in roomsScope.rooms where !room.id.isEmpty {
            map[room.id] = room.name
        }
        for dec in viewerLiveScope.pendingDecisions where !dec.roomId.isEmpty && !dec.roomName.isEmpty {
            if map[dec.roomId] == nil { map[dec.roomId] = dec.roomName }
        }
        for term in liveScope.blockedTerminals {
            if let rid = term.roomId, !rid.isEmpty, !term.roomName.isEmpty, map[rid] == nil {
                map[rid] = term.roomName
            }
        }
        return map
    }

    public var liveOverviewSnapshot: LiveOverviewSnapshot {
        LiveOverviewEngine.project(scope: viewerLiveScope, filters: liveFilterState)
    }

    public var liveUnfilteredOverviewCount: Int {
        LiveOverviewEngine.project(scope: viewerLiveScope, filters: LiveOpsFilterState()).totalVisibleCount
    }

    public var liveAvailableRooms: [LiveFilterFacetOption] {
        LiveOverviewEngine.availableRooms(scope: viewerLiveScope, roomNames: liveRoomNamesMap)
    }

    public var liveAvailableAssistants: [LiveFilterFacetOption] {
        LiveOverviewEngine.availableAgents(scope: viewerLiveScope)
    }

    public var liveNeedsYouCount: Int {
        // The core aggregate includes other owners and has no actor metadata.
        LiveRunsOrdering.needsYouCount(viewerLiveScope, blockedTerminalCount: core.blockedTerminalCount)
    }

    public var liveRunsBadgeCount: Int {
        LiveRunsOrdering.runningCount(liveScope)
    }

    public var liveAgentsBadgeCount: Int {
        opsController.state.agents.count
    }

    public func runStatus(forRunId runId: String, roomId: String? = nil) -> RoomRunStatusDTO? {
        if let found = liveScope.activeRuns.first(where: { $0.runId == runId }) {
            return found
        }
        if let roomId, let found = roomDetailsById[roomId]?.runStatuses.first(where: { $0.runId == runId }) {
            return found
        }
        for detail in roomDetailsById.values {
            if let found = detail.runStatuses.first(where: { $0.runId == runId }) {
                return found
            }
        }
        return nil
    }

    /// Active or recently aborted run banner for a Room Chat screen (1:1 with Android RunWatchChatBanner).
    public func chatBannerRun(forRoomId roomId: String) -> RoomRunStatusDTO? {
        let fromDetail = roomDetailsById[roomId]?.runStatuses ?? []
        let fromLive = liveScope.activeRuns.filter { $0.roomId == roomId }
        var byId: [String: RoomRunStatusDTO] = [:]
        for r in fromLive { byId[r.runId] = r }
        for r in fromDetail { byId[r.runId] = r }
        return RunPresentationFold.bannerRun(from: Array(byId.values))
    }

    public func roomDisplayName(forRoomId roomId: String) -> String {
        if let name = liveRoomNamesMap[roomId], !name.isEmpty {
            return name
        }
        return roomId
    }

    // MARK: - Live Filter Mutation & Isolation Recording

    public func updateLiveFilter(_ mutate: (inout LiveOpsFilterState) -> Void) {
        var next = liveFilterState
        mutate(&next)
        liveFilterState = next
        isolation.recordLiveOpsState(filterState: next)
    }

    public func resetLiveFilters() {
        liveFilterState.clearFilters()
        isolation.recordLiveOpsState(filterState: liveFilterState)
    }

    public func selectLiveSubTab(_ tab: LiveTabKey) {
        liveSubTab = tab
        liveFilterState.activeTab = tab
        guard let workspace = currentWorkspace else { return }
        if tab == .agents && !opsController.state.agentsLoaded && !opsController.state.agentsLoading {
            Task { await opsController.refreshAgents(workspace: workspace) }
        } else if tab == .compute && !opsController.state.computeLoaded && !opsController.state.computeLoading {
            Task { await opsController.refreshCompute(workspace: workspace) }
        }
    }

    // MARK: - Source Message Jump Round-Trip (PR #1386 & #1802 Hard Invariants)

    /// Opens an explicit `(roomId, messageId)` source anchor from Live Ops, pushing `.sourceChat(roomId)`
    /// onto `liveNavigationPath` while strictly preserving `liveSubTab`, `liveFilterState`, and `liveScrollAnchorId`.
    /// - Refuses to jump when `sourceMessageId` or `roomId` is missing (returns `false`, preserves detail view).
    /// - Re-triggers `MessageFocusCoordinator` with a fresh monotonic token on EVERY call, so jumping twice
    ///   to the exact same message always scrolls and highlights again.
    @discardableResult
    public func openSourceFromLive(
        _ source: MessageSource,
        scrollAnchorId: String? = nil
    ) async -> Bool {
        guard source.hasExplicitSourceAnchor else {
            showToast(TownL10n.string("ios_live_source_unavailable", language: languagePreference))
            return false
        }
        let roomId = source.roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        let messageId = source.messageId.trimmingCharacters(in: .whitespacesAndNewlines)

        if let scrollAnchorId, !scrollAnchorId.isEmpty {
            liveScrollAnchorId = scrollAnchorId
            liveFilterState.scrollAnchorId = scrollAnchorId
        }

        // Request fresh monotonic focus token BEFORE pushing so RoomChatView highlights on appear every time.
        focusCoordinator.requestFocus(roomId: roomId, messageId: messageId)
        liveRoundTripFocusCount &+= 1

        // Preload room detail & locate message across up to 3 history pages if needed.
        let generation = hubGeneration
        await ensureSourceMessageLoaded(roomId: roomId, messageId: messageId)
        guard generation == hubGeneration else { return false }

        let destination = LiveNavDestination.sourceChat(roomId: roomId)
        if liveNavigationPath.last != destination {
            liveNavigationPath.append(destination)
        }
        return true
    }

    /// Resolves a background task's source message anchor (`originMessageId` or `work.detail` lookup).
    /// When no explicit `sourceMessageId` exists, keeps the user on task detail without mis-jumping or crashing.
    @discardableResult
    public func openTaskSourceFromLive(
        _ task: TenantRunningTaskDTO,
        scrollAnchorId: String? = nil
    ) async -> Bool {
        if let scrollAnchorId, !scrollAnchorId.isEmpty {
            liveScrollAnchorId = scrollAnchorId
            liveFilterState.scrollAnchorId = scrollAnchorId
        }

        if let direct = task.directMessageSource {
            return await openSourceFromLive(direct, scrollAnchorId: scrollAnchorId)
        }

        // In live connected mode, query `work.detail` in case the server carries an explicit origin_message_id.
        if !core.demoMode && !task.workItemId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let resp = await bridge.dispatch(
                type: "work.detail",
                payload: .object(["work_id": .string(task.workItemId)])
            )
            if resp.ok, let decoded = try? resp.data?.decode(WorkItemDetailResponseLiteDTO.self),
               let item = decoded.item,
               let resolvedMsgId = item.originMessageId?.trimmingCharacters(in: .whitespacesAndNewlines),
               !resolvedMsgId.isEmpty
            {
                let resolvedRoomId = (item.originRoomId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                    ? item.originRoomId!
                    : task.originRoomId
                let resolvedSource = MessageSource(roomId: resolvedRoomId, messageId: resolvedMsgId)
                if resolvedSource.hasExplicitSourceAnchor {
                    return await openSourceFromLive(resolvedSource, scrollAnchorId: scrollAnchorId)
                }
            }
        }

        // Missing source message anchor: stay safely in task detail (NEVER jump blindly or crash).
        let detailDest = LiveNavDestination.taskDetail(taskId: task.taskId)
        if liveNavigationPath.last != detailDest {
            liveNavigationPath.append(detailDest)
        }
        showToast(TownL10n.string("ios_live_source_unavailable", language: languagePreference))
        return false
    }

    /// Opens a run's explicit source message if present; otherwise stays on Run Watch without mis-jumping.
    @discardableResult
    public func openRunSourceFromLive(
        _ run: RoomRunStatusDTO,
        scrollAnchorId: String? = nil
    ) async -> Bool {
        if let scrollAnchorId, !scrollAnchorId.isEmpty {
            liveScrollAnchorId = scrollAnchorId
            liveFilterState.scrollAnchorId = scrollAnchorId
        }
        if let source = run.explicitMessageSource {
            return await openSourceFromLive(source, scrollAnchorId: scrollAnchorId)
        }
        showToast(TownL10n.string("ios_live_source_unavailable", language: languagePreference))
        return false
    }

    public func openRunWatchFromLive(
        roomId: String,
        runId: String,
        scrollAnchorId: String? = nil
    ) {
        if let scrollAnchorId, !scrollAnchorId.isEmpty {
            liveScrollAnchorId = scrollAnchorId
            liveFilterState.scrollAnchorId = scrollAnchorId
        }
        isolation.recordLiveOpsState(cachedRunId: runId)
        let dest = LiveNavDestination.runWatch(roomId: roomId, runId: runId)
        if liveNavigationPath.last != dest {
            liveNavigationPath.append(dest)
        }
        queueRunPresentation(roomId: roomId, runId: runId)
    }

    public func openRunWatchFromChat(roomId: String, runId: String) {
        isolation.recordLiveOpsState(cachedRunId: runId)
        let dest = LiveNavDestination.runWatch(roomId: roomId, runId: runId)
        if activeTab == .live {
            if liveNavigationPath.last != dest {
                liveNavigationPath.append(dest)
            }
        } else {
            activeTab = .live
            route = .main(.live)
            liveNavigationPath = [dest]
        }
        queueRunPresentation(roomId: roomId, runId: runId)
    }

    public func switchRunWatch(roomId: String, newRunId: String) {
        let trimmed = newRunId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isolation.recordLiveOpsState(cachedRunId: trimmed)
        let dest = LiveNavDestination.runWatch(roomId: roomId, runId: trimmed)
        if case .runWatch = liveNavigationPath.last {
            liveNavigationPath[liveNavigationPath.count - 1] = dest
        } else {
            liveNavigationPath.append(dest)
        }
        queueRunPresentation(roomId: roomId, runId: trimmed)
    }

    /// Pops the top Live navigation screen, restoring Live Ops with intact filters and scroll anchor.
    public func popLiveNavigation() {
        guard !liveNavigationPath.isEmpty else { return }
        updateLiveNavigation(Array(liveNavigationPath.dropLast()))
    }

    /// The navigation stack also calls this setter on an interactive back gesture.
    public func updateLiveNavigation(_ path: [LiveNavDestination]) {
        guard path != liveNavigationPath else { return }
        liveNavigationPath = path
        if path.isEmpty {
            liveLastReturnedItemId = liveScrollAnchorId
        }
    }

    @discardableResult
    internal func ensureSourceMessageLoaded(roomId: String, messageId: String, pageLoaded: Bool = false) async -> Bool {
        let generation = hubGeneration
        if !pageLoaded && roomDetailsById[roomId]?.messages.contains(where: { $0.id == messageId }) != true {
            await refreshRoomDetail(roomId: roomId, loadFromServer: true)
        }
        // The bridge owns the cursor. Reuse the manual history path and stop on a stalled page.
        var visited = Set<String>()
        for _ in 0..<3 {
            guard generation == hubGeneration, !Task.isCancelled,
                  let detail = roomDetailsById[roomId], detail.hasMore,
                  !detail.messages.contains(where: { $0.id == messageId }),
                  let oldest = detail.messages.first?.id, !oldest.isEmpty,
                  visited.insert(oldest).inserted else { break }
            guard await loadEarlierMessages(roomId: roomId) else { return false }
        }
        return generation == hubGeneration && !Task.isCancelled
    }

    // MARK: - Live Inbox & Run Operations (Real Go CoreBridge Dispatches)

    public func refreshLiveCenter() async {
        guard !connectingHost, !core.biometricLocked, !lockController.isLocked else { return }
        liveRefreshSequence &+= 1
        let sequence = liveRefreshSequence
        var ownedGeneration = hubGeneration
        var ownedEpoch = workspaceEpoch
        var ownedWorkspace = currentWorkspace
        isRefreshing = true
        defer {
            if liveRefreshSequence == sequence
                && hubGeneration == ownedGeneration
                && workspaceEpoch == ownedEpoch
                && currentWorkspace === ownedWorkspace
            {
                isRefreshing = false
            }
        }

        if !core.demoMode, let workspace = ownedWorkspace, canUseWorkspaceNetwork {
            let resp = await dispatchWorkspace(type: "inbox.refresh", payload: .object([:]), workspace: workspace)
            guard liveRefreshSequence == sequence,
                  !Task.isCancelled,
                  !connectingHost,
                  !core.biometricLocked,
                  !lockController.isLocked else { return }
            if workspace === currentWorkspace {
                guard hubGeneration == ownedGeneration, workspaceEpoch == ownedEpoch else { return }
            } else if resp.code == "WORKSPACE_CHANGED",
                      currentWorkspace == nil,
                      hubGeneration == ownedGeneration,
                      workspaceEpoch == ownedEpoch &+ 1
            {
                ownedEpoch = workspaceEpoch
                ownedWorkspace = nil
                isRefreshing = true
            } else {
                return
            }
        }
        let result = await performRefreshAllScopes(scopes: ["core", "rooms", "live", "library"])
        if let ownership = result.ownership,
           liveRefreshSequence == sequence,
           ownership.generation == hubGeneration,
           ownership.epoch == workspaceEpoch,
           ownership.workspace === currentWorkspace
        {
            ownedGeneration = ownership.generation
            ownedEpoch = ownership.epoch
            ownedWorkspace = ownership.workspace
        }
        guard result.completed,
              let refreshed = result.ownership,
              liveRefreshSequence == sequence,
              !Task.isCancelled,
              !connectingHost,
              !core.biometricLocked,
              !lockController.isLocked,
              refreshed.generation == hubGeneration,
              refreshed.epoch == workspaceEpoch,
              refreshed.workspace === currentWorkspace else { return }
        guard canUseWorkspaceNetwork else { return }
        if liveSubTab == .agents {
            isRefreshing = true
            await opsController.refreshAgents(workspace: refreshed.workspace)
        } else if liveSubTab == .compute {
            isRefreshing = true
            let cid = opsController.state.selectedComputerId
            await opsController.refreshCompute(computerId: cid.isEmpty ? nil : cid, workspace: refreshed.workspace)
        }
        guard liveRefreshSequence == sequence,
              hubGeneration == ownedGeneration,
              workspaceEpoch == ownedEpoch,
              refreshed.workspace === currentWorkspace else { return }
    }

    public func snoozeDecision(_ item: PendingDecisionDTO, preset: SnoozePreset) async {
        guard let workspace = currentWorkspace else { return }
        await snoozeDecision(item, preset: preset, workspace: workspace)
    }

    func snoozeDecision(_ item: PendingDecisionDTO, preset: SnoozePreset, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        let untilIso = preset.iso8601Until()
        clearLiveSnoozeTarget()

        if core.demoMode {
            demoSnoozedDecisionIds.insert(item.card.decisionId)
            demoUnsnoozedDecisionIds.remove(item.card.decisionId)
            liveScope = enrichWave5LiveScope(liveScope)
            showToast(TownL10n.string("runwatch_snoozed_toast", language: languagePreference))
            return
        }

        guard canUseWorkspaceNetwork else { return }
        let resp = await dispatchWorkspace(
            type: "inbox.snooze",
            payload: .object([
                "kind": .string(NeedsYouItemKind.decision),
                "id": .string(item.card.decisionId),
                "until": .string(untilIso),
            ]),
            workspace: workspace
        )
        guard workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.string("runwatch_snoozed_toast", language: languagePreference))
            await refreshAllScopes(scopes: ["core", "live", "rooms"])
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("common_error", language: languagePreference), isError: true)
        }
    }

    public func unsnoozeDecision(_ item: PendingDecisionDTO) async {
        guard let workspace = currentWorkspace else { return }
        await unsnoozeDecision(item, workspace: workspace)
    }

    func unsnoozeDecision(_ item: PendingDecisionDTO, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        if core.demoMode {
            demoSnoozedDecisionIds.remove(item.card.decisionId)
            demoUnsnoozedDecisionIds.insert(item.card.decisionId)
            liveScope = enrichWave5LiveScope(liveScope)
            showToast(TownL10n.string("runwatch_unsnoozed_toast", language: languagePreference))
            return
        }

        guard canUseWorkspaceNetwork else { return }
        let resp = await dispatchWorkspace(
            type: "inbox.unsnooze",
            payload: .object([
                "kind": .string(NeedsYouItemKind.decision),
                "id": .string(item.card.decisionId),
            ]),
            workspace: workspace
        )
        guard workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.string("runwatch_unsnoozed_toast", language: languagePreference))
            await refreshAllScopes(scopes: ["core", "live", "rooms"])
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("common_error", language: languagePreference), isError: true)
        }
    }

    public func sendTerminalReply(terminal: BlockedTerminalDTO, text: String) async {
        guard let workspace = currentWorkspace else { return }
        await sendTerminalReply(terminal: terminal, text: text, workspace: workspace)
    }

    func sendTerminalReply(terminal: BlockedTerminalDTO, text: String, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        let key = terminal.address.isEmpty ? terminal.id : terminal.address
        guard !liveTerminalBusySessionIds.contains(key) else { return }

        if core.demoMode {
            liveTerminalBusySessionIds.insert(key)
            let epoch = workspaceEpoch
            defer {
                if epoch == workspaceEpoch && workspace === currentWorkspace {
                    liveTerminalBusySessionIds.remove(key)
                }
            }
            demoResolvedTerminalSessionIds.insert(terminal.id)
            liveScope = enrichWave5LiveScope(liveScope)
            showToast(TownL10n.string("live_terminal_sent_toast", language: languagePreference))
            return
        }

        guard canUseWorkspaceNetwork else { return }
        let epoch = workspaceEpoch
        liveTerminalBusySessionIds.insert(key)
        defer {
            if epoch == workspaceEpoch && workspace === currentWorkspace {
                liveTerminalBusySessionIds.remove(key)
            }
        }
        let resp = await dispatchWorkspace(
            type: "inbox.replyTerminal",
            payload: .object([
                "address": .string(terminal.address),
                "computer_id": .string(terminal.computerId),
                "text": .string(text),
            ]),
            workspace: workspace
        )
        guard epoch == workspaceEpoch, workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.string("live_terminal_sent_toast", language: languagePreference))
            await refreshAllScopes(scopes: ["core", "live"])
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("common_error", language: languagePreference), isError: true)
        }
    }

    // MARK: - Run Watch Presentation Sync, Stop, Redeliver & L2 Restart-Resume

    func queueRunPresentation(roomId: String, runId: String) {
        guard let workspace = currentWorkspace else { return }
        Task {
            guard workspace === currentWorkspace else { return }
            await syncRunPresentation(roomId: roomId, runId: runId, workspace: workspace)
        }
    }

    public func syncRunPresentation(roomId: String, runId: String) async {
        guard let workspace = currentWorkspace else { return }
        await syncRunPresentation(roomId: roomId, runId: runId, workspace: workspace)
    }

    func syncRunPresentation(roomId: String, runId: String, workspace: WorkspaceLease) async {
        guard !runId.isEmpty, workspace === currentWorkspace, !Task.isCancelled else { return }
        let generation = hubGeneration
        let epoch = workspaceEpoch
        let sequence = nextRunPresentationSequence(for: runId)
        let liveSequence = nextLiveScopeSequence()
        runWatchSyncingByRunId[runId] = true
        runWatchErrorByRunId.removeValue(forKey: runId)
        defer {
            if isCurrentRunPresentation(runId: runId, generation: generation, epoch: epoch, sequence: sequence, workspace: workspace) {
                runWatchSyncingByRunId[runId] = false
            }
        }

        if core.demoMode {
            guard isCurrentRunPresentation(runId: runId, generation: generation, epoch: epoch, sequence: sequence, workspace: workspace) else { return }
            runWatchEventsByRunId[runId] = Wave5DemoFixtures.makeDemoPresentationEvents(
                for: runId,
                language: languagePreference
            )
            return
        }

        if canUseWorkspaceNetwork {
            let resp = await dispatchWorkspace(
                type: "runs.syncPresentation",
                payload: .object([
                    "room_id": .string(roomId),
                    "run_id": .string(runId),
                ]),
                workspace: workspace
            )
            guard isCurrentRunPresentation(runId: runId, generation: generation, epoch: epoch, sequence: sequence, workspace: workspace), !Task.isCancelled else { return }
            if !resp.ok, let msg = CoreErrorSanitizer.sanitize(resp.message) {
                runWatchErrorByRunId[runId] = msg
            }
        }

        let key = "run:\(runId)"
        guard let snap = await readWorkspace([key, "live"], workspace: workspace),
              isCurrentRunPresentation(runId: runId, generation: generation, epoch: epoch, sequence: sequence, workspace: workspace),
              snap.unchanged != true,
              snap.rev >= lastSnapshotRev else { return }
        lastSnapshotRev = snap.rev
        if let decoded = snap.decodeScope(RunScopeDTO.self, forKey: key), decoded.runId == runId {
            runWatchEventsByRunId[runId] = decoded.events
        }
        if liveSequence == liveScopeSequence,
           let decodedLive = snap.decodeScope(LiveScopeDTO.self, forKey: "live")
        {
            liveScope = enrichedLiveScope(decodedLive)
        }
    }

    public func cancelRun(roomId: String, runId: String) async {
        guard let workspace = currentWorkspace else { return }
        await cancelRun(roomId: roomId, runId: runId, workspace: workspace)
    }

    func cancelRun(roomId: String, runId: String, workspace: WorkspaceLease) async {
        guard !runId.isEmpty, workspace === currentWorkspace, canUseWorkspaceNetwork else { return }
        runWatchBusyByRunId[runId] = true
        clearLiveStopRunTarget()
        defer {
            if workspace === currentWorkspace { runWatchBusyByRunId[runId] = false }
        }

        if core.demoMode {
            demoStoppedRunIds.insert(runId)
            liveScope = enrichWave5LiveScope(liveScope)
            showToast(TownL10n.string("runwatch_stop_requested_toast", language: languagePreference))
            return
        }

        let resp = await dispatchWorkspace(
            type: "runs.cancel",
            payload: .object([
                "room_id": .string(roomId),
                "run_id": .string(runId),
            ]),
            workspace: workspace
        )
        guard workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.string("runwatch_stop_requested_toast", language: languagePreference))
            await syncRunPresentation(roomId: roomId, runId: runId, workspace: workspace)
            guard workspace === currentWorkspace else { return }
            await refreshAllScopes(scopes: ["core", "live", "rooms"])
        } else {
            let msg = CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("common_error", language: languagePreference)
            runWatchErrorByRunId[runId] = msg
            showToast(msg, isError: true)
        }
    }

    public func redeliverRunInputs(roomId: String, runId: String) async {
        guard let workspace = currentWorkspace else { return }
        await redeliverRunInputs(roomId: roomId, runId: runId, workspace: workspace)
    }

    func redeliverRunInputs(roomId: String, runId: String, workspace: WorkspaceLease) async {
        guard !runId.isEmpty, workspace === currentWorkspace, canUseWorkspaceNetwork else { return }
        runWatchBusyByRunId[runId] = true
        defer {
            if workspace === currentWorkspace { runWatchBusyByRunId[runId] = false }
        }

        if core.demoMode {
            showToast(TownL10n.string("runwatch_redelivered_toast", language: languagePreference))
            return
        }

        let resp = await dispatchWorkspace(
            type: "runs.redeliver",
            payload: .object([
                "room_id": .string(roomId),
                "run_id": .string(runId),
            ]),
            workspace: workspace
        )
        guard workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.string("runwatch_redelivered_toast", language: languagePreference))
            await syncRunPresentation(roomId: roomId, runId: runId, workspace: workspace)
        } else {
            let msg = CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("common_error", language: languagePreference)
            runWatchErrorByRunId[runId] = msg
            showToast(msg, isError: true)
        }
    }

    /// Executes L2 Restart-Resume (`runs.resume`) honoring all 4 HTTP 200 states (`resumed`, `already_resumed`,
    /// `already_active`, `not_resumable`) plus transport failure, switching Run Watch to the resumed run ID.
    @discardableResult
    public func resumeInterruptedRun(roomId: String, runId: String) async -> RunResumeOutcome {
        guard let workspace = currentWorkspace else {
            return RunResumeOutcome(kind: .failed)
        }
        return await resumeInterruptedRun(roomId: roomId, runId: runId, workspace: workspace)
    }

    @discardableResult
    func resumeInterruptedRun(roomId: String, runId: String, workspace: WorkspaceLease) async -> RunResumeOutcome {
        guard !runId.isEmpty, workspace === currentWorkspace, canUseWorkspaceNetwork else {
            return RunResumeOutcome(kind: .failed)
        }
        runWatchBusyByRunId[runId] = true
        defer {
            if workspace === currentWorkspace { runWatchBusyByRunId[runId] = false }
        }

        if core.demoMode {
            if let existing = runStatus(forRunId: runId, roomId: roomId),
               !existing.canManualResume
            {
                let outcome = RunResumeOutcome(kind: .notResumable)
                showToast(TownL10n.string("runwatch_recovery_not_resumable_toast", language: languagePreference), isError: true)
                return outcome
            }
            let newId = "\(runId)_resumed"
            let base = runStatus(forRunId: runId, roomId: roomId)
            let resumed = RoomRunStatusDTO(
                runId: newId,
                roomId: roomId,
                agent: base?.agent ?? RoomRunStatusAgentRefDTO(id: "act_ada", displayName: "Ada"),
                status: RunStatusConstants.active,
                visibilityTitle: base?.visibilityTitle,
                createdAt: ISO8601DateFormatter().string(from: Date()),
                updatedAt: ISO8601DateFormatter().string(from: Date()),
                usage: base?.usage,
                recoveryOrigin: RunRecoveryOriginConstants.manualResume,
                resumedFromRunId: runId,
                recoveryInterruptedCause: base?.recoveryInterruptedCause,
                recoveryAttemptNumber: (base?.recoveryAttemptNumber ?? 0) + 1,
                recoveryMaxAttempts: base?.recoveryMaxAttempts ?? 3,
                sourceMessageId: base?.sourceMessageId
            )
            demoResumedRunsByOldId[runId] = resumed
            liveScope = enrichWave5LiveScope(liveScope)
            runWatchEventsByRunId[newId] = Wave5DemoFixtures.makeDemoPresentationEvents(for: newId, language: languagePreference)
            showToast(TownL10n.string("runwatch_recovery_resumed_toast", language: languagePreference))
            switchRunWatch(roomId: roomId, newRunId: newId)
            return RunResumeOutcome(kind: .resumed, resumedRunId: newId)
        }

        let resp = await dispatchWorkspace(
            type: "runs.resume",
            payload: .object([
                "room_id": .string(roomId),
                "run_id": .string(runId),
                "request_id": .string("ios:\(UUID().uuidString)"),
            ]),
            workspace: workspace
        )
        guard workspace === currentWorkspace else { return RunResumeOutcome(kind: .failed) }
        let outcome = parseManualResumeOutcome(resp)
        switch outcome.kind {
        case .resumed:
            showToast(TownL10n.string("runwatch_recovery_resumed_toast", language: languagePreference))
        case .alreadyResumed:
            showToast(TownL10n.string("runwatch_recovery_already_resumed_toast", language: languagePreference))
        case .alreadyActive:
            showToast(TownL10n.string("runwatch_recovery_already_active_toast", language: languagePreference))
        case .notResumable:
            let msg = TownL10n.string("runwatch_recovery_not_resumable_toast", language: languagePreference)
            runWatchErrorByRunId[runId] = msg
            showToast(msg, isError: true)
        case .failed:
            let msg = CoreErrorSanitizer.sanitize(outcome.errorMessage)
                ?? TownL10n.string("runwatch_recovery_resume_failed_toast", language: languagePreference)
            runWatchErrorByRunId[runId] = msg
            showToast(msg, isError: true)
        }

        await refreshAllScopes(scopes: ["core", "live", "rooms"])
        guard workspace === currentWorkspace else { return RunResumeOutcome(kind: .failed) }
        if outcome.shouldSwitchRun, let newId = outcome.resumedRunId {
            switchRunWatch(roomId: roomId, newRunId: newId)
        } else {
            await syncRunPresentation(roomId: roomId, runId: runId, workspace: workspace)
        }
        return outcome
    }

    public func cancelBackgroundTask(_ task: TenantRunningTaskDTO) async {
        guard let workspace = currentWorkspace else { return }
        await cancelBackgroundTask(task, workspace: workspace)
    }

    func cancelBackgroundTask(_ task: TenantRunningTaskDTO, workspace: WorkspaceLease) async {
        guard workspace === currentWorkspace else { return }
        clearLiveStopTaskTarget()
        if core.demoMode {
            demoCancelledTaskIds.insert(task.taskId)
            liveScope = enrichWave5LiveScope(liveScope)
            showToast(TownL10n.string("runwatch_live_task_stopped_toast", language: languagePreference))
            return
        }

        guard canUseWorkspaceNetwork else { return }
        let resp = await dispatchWorkspace(
            type: "runs.cancelTask",
            payload: .object([
                "room_id": .string(task.originRoomId),
                "task_id": .string(task.taskId),
            ]),
            workspace: workspace
        )
        guard workspace === currentWorkspace else { return }
        if resp.ok {
            showToast(TownL10n.string("runwatch_live_task_stopped_toast", language: languagePreference))
            await refreshAllScopes(scopes: ["core", "live"])
        } else {
            showToast(CoreErrorSanitizer.sanitize(resp.message) ?? TownL10n.string("common_error", language: languagePreference), isError: true)
        }
    }

    public func openDirectChatWithAgent(agentActorId: String, displayName: String) async {
        if core.demoMode {
            if let existing = roomsScope.rooms.first(where: { $0.isDirect && $0.name.localizedCaseInsensitiveContains(displayName) }) {
                activeTab = .rooms
                route = .main(.rooms)
                await openRoom(existing.id)
                return
            }
            activeTab = .rooms
            route = .main(.rooms)
            await openRoom(Wave3DemoFixtures.weeklyRoomId)
            return
        }

        let resp = await bridge.dispatch(
            type: "rooms.openDirect",
            payload: .object(["agent_actor_id": .string(agentActorId)])
        )
        if resp.ok, let roomId = resp.data?.objectValue?["room_id"]?.stringValue, !roomId.isEmpty {
            await refreshAllScopes(scopes: ["rooms"])
            activeTab = .rooms
            route = .main(.rooms)
            await openRoom(roomId)
        } else if let msg = CoreErrorSanitizer.sanitize(resp.message) {
            showToast(msg, isError: true)
        }
    }

    // MARK: - Demo LiveScope Augmentation & Atomic Isolation Wipe

    internal func enrichWave5LiveScope(_ raw: LiveScopeDTO) -> LiveScopeDTO {
        guard core.demoMode else { return raw }

        var pending = raw.pendingDecisions.filter {
            demoResolvedDecisionCards[$0.card.decisionId] == nil && !demoSnoozedDecisionIds.contains($0.card.decisionId)
        }
        if demoResolvedDecisionCards[Wave4DemoFixtures.weeklyDraftDecisionId] == nil,
           !demoSnoozedDecisionIds.contains(Wave4DemoFixtures.weeklyDraftDecisionId),
           !pending.contains(where: { $0.card.decisionId == Wave4DemoFixtures.weeklyDraftDecisionId })
        {
            pending.insert(Wave4DemoFixtures.makeWeeklyPendingDecision(language: languagePreference), at: 0)
        }

        var snoozed = raw.snoozedDecisions.filter { !demoUnsnoozedDecisionIds.contains($0.card.decisionId) }
        for item in Wave5DemoFixtures.makeDemoSnoozedDecisions(language: languagePreference, unsnoozedIds: demoUnsnoozedDecisionIds)
        where !snoozed.contains(where: { $0.card.decisionId == item.card.decisionId })
        {
            snoozed.append(item)
        }
        for rawPending in raw.pendingDecisions where demoSnoozedDecisionIds.contains(rawPending.card.decisionId) {
            if !snoozed.contains(where: { $0.card.decisionId == rawPending.card.decisionId }) {
                snoozed.append(rawPending)
            }
        }
        if demoSnoozedDecisionIds.contains(Wave4DemoFixtures.weeklyDraftDecisionId) {
            let weekly = Wave4DemoFixtures.makeWeeklyPendingDecision(language: languagePreference)
            if !snoozed.contains(where: { $0.card.decisionId == weekly.card.decisionId }) {
                snoozed.append(weekly)
            }
        }

        let runs = Wave5DemoFixtures.makeDemoRuns(
            language: languagePreference,
            stoppedRunIds: demoStoppedRunIds,
            resumedRuns: demoResumedRunsByOldId
        )
        let tasks = Wave5DemoFixtures.makeDemoTasks(
            language: languagePreference,
            cancelledTaskIds: demoCancelledTaskIds
        )
        let terminals = raw.blockedTerminals.isEmpty
            ? Wave5DemoFixtures.makeDemoBlockedTerminals(language: languagePreference, resolvedIds: demoResolvedTerminalSessionIds)
            : raw.blockedTerminals.filter { !demoResolvedTerminalSessionIds.contains($0.id) }

        return LiveScopeDTO(
            activeRuns: runs,
            runningTasks: tasks,
            pendingDecisions: pending,
            snoozedDecisions: snoozed,
            blockedTerminals: terminals,
            snoozedTerminals: raw.snoozedTerminals,
            waitingWorkItems: raw.waitingWorkItems,
            snoozedWorkItems: raw.snoozedWorkItems,
            computers: raw.computers,
            localModels: raw.localModels,
            modelSource: raw.modelSource,
            actorAvatars: raw.actorAvatars,
            needsYouAvailable: true,
            needsYouCounts: NeedsYouInboxCountsDTO(
                needsYou: pending.count + terminals.count,
                waiting: tasks.filter(\.isWaitingForApproval).count,
                decisions: pending.count,
                herdrTerminals: terminals.count,
                workItems: raw.waitingWorkItems.count,
                snoozed: snoozed.count
            )
        )
    }

    internal func clearWave5LiveOpsState() {
        liveNavigationPath.removeAll()
        liveFilterState = LiveOpsFilterState()
        liveScrollAnchorId = nil
        liveLastReturnedItemId = nil
        liveSubTab = .overview
        runWatchEventsByRunId.removeAll()
        runWatchSyncingByRunId.removeAll()
        runWatchBusyByRunId.removeAll()
        runWatchErrorByRunId.removeAll()
        liveTerminalBusySessionIds.removeAll()
        liveSnoozeTargetDecision = nil
        liveStopRunTarget = nil
        liveStopTaskTarget = nil
        liveDestructiveTerminalTarget = nil
        demoStoppedRunIds.removeAll()
        demoResumedRunsByOldId.removeAll()
        demoCancelledTaskIds.removeAll()
        demoSnoozedDecisionIds.removeAll()
        demoUnsnoozedDecisionIds.removeAll()
        demoResolvedTerminalSessionIds.removeAll()
        opsController.resetAll()
    }

    internal func handleWave5DirtyScopes(_ dirty: [String]) async {
        guard let workspace = currentWorkspace else { return }
        await opsController.onDirty(dirty: dirty, activeTab: liveSubTab, workspace: workspace)
        guard workspace === currentWorkspace else { return }
        if case .runWatch(let roomId, let runId) = liveNavigationPath.last,
           RunPresentationFold.shouldReload(dirty: dirty, runId: runId)
        {
            await syncRunPresentation(roomId: roomId, runId: runId, workspace: workspace)
        }
    }

    // MARK: - Debug / Simulator QA Route Hydration

    internal func applyWave5DebugLaunchConfiguration() async {
        #if DEBUG
        guard launchConfig.wave5Destination != .none else { return }
        route = .main(.live)
        activeTab = .live
        liveScope = enrichWave5LiveScope(liveScope)

        switch launchConfig.wave5Destination {
        case .none:
            break
        case .overview:
            liveSubTab = .overview
            await opsController.refreshAgents(silent: true)
            await opsController.refreshCompute(silent: true)
        case .overviewFiltered:
            liveSubTab = .overview
            updateLiveFilter { filter in
                filter.roomIdFilter = Wave3DemoFixtures.weeklyRoomId
                filter.agentIdFilter = "act_scout"
            }
            await opsController.refreshAgents(silent: true)
        case .needsYou:
            liveSubTab = .needsYou
        case .runs:
            liveSubTab = .runs
        case .runWatch(let runId):
            liveSubTab = .runs
            let resolvedId = runId.isEmpty ? Wave5DemoFixtures.activeRunId : runId
            let rid = runStatus(forRunId: resolvedId)?.roomId ?? Wave3DemoFixtures.weeklyRoomId
            openRunWatchFromLive(roomId: rid, runId: resolvedId)
        case .runWatchRecovery:
            liveSubTab = .runs
            openRunWatchFromLive(roomId: "room_acme", runId: Wave5DemoFixtures.interruptedRunId)
        case .agents:
            liveSubTab = .agents
            await opsController.refreshAgents()
        case .agentsAvatar:
            liveSubTab = .agents
            await opsController.refreshAgents()
            if let first = opsController.state.agents.first {
                opsController.openAvatarPicker(for: first)
            }
        case .compute:
            liveSubTab = .compute
            await opsController.refreshCompute()
        case .computeModels:
            liveSubTab = .compute
            debugScrollComputeToModelsOnLaunch = true
            await opsController.refreshCompute()
            debugScrollComputeToModelsTrigger &+= 1
        case .computeCheckup:
            liveSubTab = .compute
            await opsController.refreshCompute()
            if let target = opsController.state.modelTargetId {
                await opsController.openLocalHealthSheet(computerId: target)
            }
        case .offline:
            liveSubTab = .overview
            updateLiveFilter { filter in
                filter.roomIdFilter = Wave3DemoFixtures.weeklyRoomId
            }
        }
        #endif
    }
}

import Foundation
import LingerCoreBridge
import LingerDomain

struct ScopeRefreshOwnership {
    let generation: UInt64
    let epoch: UInt64
    let workspace: WorkspaceLease
}

struct ScopeRefreshResult {
    let ownership: ScopeRefreshOwnership?
    let completed: Bool
}

struct ScopedWorkspaceTarget<Value>: Identifiable {
    let id = UUID()
    let value: Value
    let workspace: WorkspaceLease

    @MainActor
    func isCurrent(in store: LingerAppStore) -> Bool {
        workspace === store.currentWorkspace
    }
}

struct RoomLeaveConfirmation: Identifiable {
    let id = UUID()
    let room: RoomListItemDTO
    let workspace: WorkspaceLease

    @MainActor
    func isCurrent(in store: LingerAppStore) -> Bool {
        workspace === store.currentWorkspace
    }

    @MainActor
    func confirm(in store: LingerAppStore) async {
        guard isCurrent(in: store) else { return }
        await store.setRoomParticipation(room, status: "left", workspace: workspace)
    }
}

extension CoreScopeDTO {
    func sameWorkspace(as previous: CoreScopeDTO) -> Bool {
        workspaceScope == previous.workspaceScope && workspaceGeneration == previous.workspaceGeneration
            && workspaceVerified == previous.workspaceVerified && biometricLocked == previous.biometricLocked
            && phase == previous.phase && online == previous.online && demoMode == previous.demoMode
            && activeHost?.id == previous.activeHost?.id && activeHost?.accountId == previous.activeHost?.accountId
            && activeHost?.tenantId == previous.activeHost?.tenantId && tenantId == previous.tenantId
            && identity?.account?.id == previous.identity?.account?.id
    }

    func makeWorkspace() -> WorkspaceLease? {
        guard !biometricLocked else { return nil }
        if demoMode { return WorkspaceLease() }
        if workspaceVerified == nil { return WorkspaceLease() }
        if workspaceVerified == true {
            guard let account = identity?.account?.id, !account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  let tenantId, !tenantId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        }
        return WorkspaceLease(scope: workspaceScope, generation: workspaceGeneration)
    }
}

extension LingerAppStore {
    func revokeAttachmentAccess() {
        attachmentDownloads.reset()
        workspaceLease?.invalidate()
        workspaceLease = nil
    }

    func invalidateWorkspace() {
        revokeAttachmentAccess()
        workspaceEpoch &+= 1
        roomAttachmentOwners.removeAll()
        roomRefreshSequenceByRoom.removeAll()
        runPresentationSequenceByRunId.removeAll()
        liveScopeSequence &+= 1
        isRefreshing = false
        isLoadingEarlierByRoom.removeAll()
        uploadsByRoom.removeAll()
        inlineQuotesByRoom.removeAll()
        retractedNoticesByRoom.removeAll()
        retractedMessageIdsByRoom.removeAll()
        targetComputers.removeAll()
        targetComputersLoaded = false
        targetComputerByRoom.removeAll()
        targetComputerErrorByRoom.removeAll()
        targetComputerNoticeDismissedByRoom.removeAll()
        runWatchEventsByRunId.removeAll()
        runWatchSyncingByRunId.removeAll()
        runWatchErrorByRunId.removeAll()
        runWatchBusyByRunId.removeAll()
        seenTerminalRunOrdinalById.removeAll()
        seenTerminalRunOrder.removeAll()
        liveTerminalBusySessionIds.removeAll()
        clearLiveSnoozeTarget()
        clearLiveStopRunTarget()
        clearLiveStopTaskTarget()
        clearLiveDestructiveTerminalTarget()
        clearRoomCreateSheet()
        clearRoomOrganizeSheet()
        clearHelpersCreateSheet()
        clearPulseQuickIdeaSheet()
        clearPulsePreferencesSheet()
        personalPulseController.reset()
        voiceVocabularyController.reset()
        edgeStreamController.resetForScopeChange()
        closeMailCanvas()
    }

    func stageRoomCreateSheet(for actorID: String? = nil, workspace: WorkspaceLease?) {
        guard let workspace, workspace === currentWorkspace else {
            clearRoomCreateSheet()
            return
        }
        newSessionActorID = actorID
        roomCreateSheetWorkspace = workspace
        showRoomCreateSheet = true
    }

    func clearRoomCreateSheet() {
        showRoomCreateSheet = false
        roomCreateSheetWorkspace = nil
        newSessionActorID = nil
    }

    func stageRoomOrganizeSheet(workspace: WorkspaceLease?) {
        guard let workspace, workspace === currentWorkspace else {
            clearRoomOrganizeSheet()
            return
        }
        roomOrganizeSheetWorkspace = workspace
        showRoomOrganizeSheet = true
    }

    func clearRoomOrganizeSheet() {
        showRoomOrganizeSheet = false
        roomOrganizeSheetWorkspace = nil
    }

    func stageHelpersCreateSheet(workspace: WorkspaceLease?) {
        guard let workspace, workspace === currentWorkspace else {
            clearHelpersCreateSheet()
            return
        }
        helpersCreateSheetWorkspace = workspace
        helpersShowCreateSheet = true
    }

    func clearHelpersCreateSheet() {
        helpersShowCreateSheet = false
        helpersCreateSheetWorkspace = nil
    }

    func stagePulseQuickIdeaSheet(workspace: WorkspaceLease?) {
        guard let workspace, workspace === currentWorkspace else {
            clearPulseQuickIdeaSheet()
            return
        }
        personalPulseController.ideaErrorMessage = nil
        pulseQuickIdeaSheetWorkspace = workspace
        pulseShowQuickIdeaSheet = true
    }

    func clearPulseQuickIdeaSheet() {
        pulseShowQuickIdeaSheet = false
        pulseQuickIdeaSheetWorkspace = nil
        personalPulseController.ideaErrorMessage = nil
    }

    func stagePulsePreferencesSheet(workspace: WorkspaceLease?) {
        guard let workspace, workspace === currentWorkspace else {
            clearPulsePreferencesSheet()
            return
        }
        personalPulseController.prefsErrorMessage = nil
        pulsePreferencesSheetWorkspace = workspace
        pulseShowPreferencesSheet = true
    }

    func clearPulsePreferencesSheet() {
        pulseShowPreferencesSheet = false
        pulsePreferencesSheetWorkspace = nil
        personalPulseController.prefsErrorMessage = nil
    }

    func stageLiveSnoozeTarget(_ item: PendingDecisionDTO, workspace: WorkspaceLease?) {
        guard let workspace, workspace === currentWorkspace else {
            clearLiveSnoozeTarget()
            return
        }
        liveSnoozeTargetWorkspace = workspace
        liveSnoozeTargetDecision = item
    }

    func clearLiveSnoozeTarget() {
        liveSnoozeTargetDecision = nil
        liveSnoozeTargetWorkspace = nil
    }

    func stageLiveStopRunTarget(_ run: RoomRunStatusDTO, workspace: WorkspaceLease?) {
        guard let workspace, workspace === currentWorkspace else {
            clearLiveStopRunTarget()
            return
        }
        liveStopRunTargetWorkspace = workspace
        liveStopRunTarget = run
    }

    func clearLiveStopRunTarget() {
        liveStopRunTarget = nil
        liveStopRunTargetWorkspace = nil
    }

    func stageLiveStopTaskTarget(_ task: TenantRunningTaskDTO, workspace: WorkspaceLease?) {
        guard let workspace, workspace === currentWorkspace else {
            clearLiveStopTaskTarget()
            return
        }
        liveStopTaskTargetWorkspace = workspace
        liveStopTaskTarget = task
    }

    func clearLiveStopTaskTarget() {
        liveStopTaskTarget = nil
        liveStopTaskTargetWorkspace = nil
    }

    func stageLiveDestructiveTerminalTarget(_ terminal: BlockedTerminalDTO, replyText: String, workspace: WorkspaceLease?) {
        guard let workspace, workspace === currentWorkspace else {
            clearLiveDestructiveTerminalTarget()
            return
        }
        liveDestructiveTerminalTargetWorkspace = workspace
        liveDestructiveTerminalTarget = (terminal, replyText)
    }

    func clearLiveDestructiveTerminalTarget() {
        liveDestructiveTerminalTarget = nil
        liveDestructiveTerminalTargetWorkspace = nil
    }

    func nextRoomRefreshSequence(for roomId: String) -> UInt64 {
        let next = roomRefreshSequenceByRoom[roomId, default: 0] &+ 1
        roomRefreshSequenceByRoom[roomId] = next
        return next
    }

    func nextRunPresentationSequence(for runId: String) -> UInt64 {
        let next = runPresentationSequenceByRunId[runId, default: 0] &+ 1
        runPresentationSequenceByRunId[runId] = next
        return next
    }

    func nextLiveScopeSequence() -> UInt64 {
        liveScopeSequence &+= 1
        return liveScopeSequence
    }

    func isCurrentRoomRefresh(
        roomId: String,
        generation: UInt64,
        epoch: UInt64,
        sequence: UInt64,
        workspace: WorkspaceLease
    ) -> Bool {
        generation == hubGeneration
            && epoch == workspaceEpoch
            && roomRefreshSequenceByRoom[roomId] == sequence
            && workspace === currentWorkspace
    }

    func isCurrentRunPresentation(
        runId: String,
        generation: UInt64,
        epoch: UInt64,
        sequence: UInt64,
        workspace: WorkspaceLease
    ) -> Bool {
        generation == hubGeneration
            && epoch == workspaceEpoch
            && runPresentationSequenceByRunId[runId] == sequence
            && workspace === currentWorkspace
    }

    func dispatchWorkspace(type: String, payload: JSONValue, workspace: WorkspaceLease) async -> ActionResponseDTO {
        guard workspace === currentWorkspace else { return ActionResponseDTO(ok: false, code: "WORKSPACE_CHANGED") }
        let response = await bridge.dispatch(type: type, payload: payload, workspace: workspace)
        if response.code == "WORKSPACE_CHANGED", workspace === currentWorkspace {
            retireWorkspaceContent()
        }
        return response
    }

    // A pre-stamp or transitional bridge may ignore the request fields. Verify
    // the core returned by this same read before projecting any of its contents.
    func readWorkspace(_ scopes: [String], roomId: String? = nil, workspace: WorkspaceLease) async -> SnapshotResponseDTO? {
        guard workspace === currentWorkspace, !Task.isCancelled else { return nil }
        // Old room readers only support a single room scope. Their result never
        // authorizes live media or a persisted, path-based thumbnail.
        let needsCore = workspace.scope != nil || roomId == nil
        let requested = needsCore ? scopes + ["core"] : scopes
        let snap = await bridge.snapshot(scopes: requested, roomId: roomId, workspace: workspace)
        guard workspace === currentWorkspace, !Task.isCancelled else { return nil }
        if snap.code == "WORKSPACE_CHANGED" {
            retireWorkspaceContent()
            return nil
        }
        guard snap.ok else { return nil }
        if needsCore {
            guard let owner = snap.decodeScope(CoreScopeDTO.self, forKey: "core"),
                  owner.sameWorkspace(as: core) else {
                retireWorkspaceContent()
                return nil
            }
        }
        return snap
    }

    func retireWorkspaceIfCurrent(_ workspace: WorkspaceLease) {
        if workspace === workspaceLease || workspace === currentWorkspace {
            retireWorkspaceContent()
        }
    }

    func retireWorkspaceContent() {
        for task in demoStreamTasksByRoom.values {
            task.cancel()
        }
        demoStreamTasksByRoom.removeAll()
        invalidateWorkspace()
        roomsScope = RoomsScopeDTO()
        liveScope = LiveScopeDTO()
        libraryScope = LibraryScopeDTO()
        roomDetailsById.removeAll()
        roomInspectById.removeAll()
        pinnedMessageIdsByRoom.removeAll()
        streamingMessageByRoom.removeAll()
        draftReplies.removeAll()
        demoResumedRunsByOldId.removeAll()
        opsController.resetAll()
        closeMailCanvas()
    }

    var currentWorkspace: WorkspaceLease? {
        guard !connectingHost, !core.biometricLocked, !lockController.isLocked,
              let lease = workspaceLease, lease.isCurrent else { return nil }
        if core.demoMode || lease.scope != nil { return lease }
        guard core.phase == "connected" || core.phase == "reconnecting" else { return nil }
        return lease
    }

    var attachmentWorkspace: WorkspaceLease? {
        guard let lease = currentWorkspace else { return nil }
        if core.demoMode { return lease }
        guard let host = core.activeHost, !host.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        // Only the stamped core can vouch for continuity without a live identity.
        if core.workspaceVerified == false, core.identity == nil { return lease }
        guard let account = core.identity?.account?.id, !account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let tenant = core.tenantId, !tenant.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        if lease.scope == nil && (!core.isConnected || !effectiveOnline) { return nil }
        return lease
    }

    var canUseWorkspaceNetwork: Bool {
        core.demoMode || (core.workspaceVerified != false && effectiveOnline && core.isConnected)
    }

    func attachmentOwner(roomId: String, message: MessageDTO) -> WorkspaceLease? {
        guard let workspace = attachmentWorkspace else { return nil }
        if core.demoMode { return workspace }
        guard workspace.scope != nil, roomAttachmentOwners[roomId] === workspace,
              message.roomId == roomId, !message.tenantId.isEmpty,
              message.tenantId == (core.tenantId ?? core.activeHost?.tenantId) else { return nil }
        return workspace
    }

    /// The bridge owns the authenticated cache. A message-supplied local path is
    /// never proof of ownership. Only synthetic demo messages have local previews.
    func attachmentData(_ attachment: MessageAttachmentDTO, workspace: WorkspaceLease, forceRefresh: Bool = false) async -> Data? {
        guard workspace === attachmentWorkspace, !Task.isCancelled else { return nil }
        if core.demoMode {
            guard let path = attachment.localPreviewPath else { return nil }
            return try? Data(contentsOf: URL(fileURLWithPath: path))
        }
        guard workspace.scope != nil, let path = attachment.contentPath else { return nil }
        return await mediaData(type: "media.fetch", key: "url", value: path, workspace: workspace, forceRefresh: forceRefresh)
    }

    func mediaData(type: String, key: String, value: String, workspace: WorkspaceLease, forceRefresh: Bool) async -> Data? {
        guard workspace === attachmentWorkspace, !Task.isCancelled, workspace.scope != nil || core.demoMode else { return nil }
        let cacheOnly = !canUseWorkspaceNetwork
        let response = await dispatchWorkspace(
            type: type,
            payload: .object([
                key: .string(value),
                "force_refresh": .bool(forceRefresh && !cacheOnly),
                "cache_only": .bool(cacheOnly),
            ]),
            workspace: workspace
        )
        guard workspace === attachmentWorkspace, !Task.isCancelled, response.ok,
              let file = try? response.data?.decode(MediaFetchResultDTO.self),
              !file.path.isEmpty, !cacheOnly || file.cached else { return nil }
        // Snapshot the bytes while still under the captured owner. A system share
        // must never reopen a mutable cache URL after another account takes over.
        return try? Data(contentsOf: URL(fileURLWithPath: file.path))
    }
}

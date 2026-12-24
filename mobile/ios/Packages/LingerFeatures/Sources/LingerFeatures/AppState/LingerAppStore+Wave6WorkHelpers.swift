import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

// MARK: - Wave 6 Work (Issues, Automations, Pocket) & Helpers Store Extension

extension LingerAppStore {
    // MARK: - Computed Lists & Helpers

    public var workActiveBadgeCount: Int {
        workController.activeWorkBadgeCount
    }

    public var workAvailableRooms: [RoomListItemDTO] {
        roomsScope.rooms.filter { !$0.id.isEmpty }
    }

    public var workAvailableActors: [ActorRefDTO] {
        if core.demoMode {
            return Wave6DemoFixtures.demoActors()
        }
        var seen: Set<String> = []
        var out: [ActorRefDTO] = []
        for actor in core.identity?.actors ?? [] where !actor.id.isEmpty {
            if seen.insert(actor.id).inserted {
                out.append(actor)
            }
        }
        for agent in opsController.state.agents where !agent.actor.id.isEmpty {
            if seen.insert(agent.actor.id).inserted {
                out.append(agent.actor)
            }
        }
        for wi in workController.issues {
            if !wi.createdBy.id.isEmpty && seen.insert(wi.createdBy.id).inserted {
                out.append(wi.createdBy)
            }
            for asg in wi.assignees where !asg.actor.id.isEmpty {
                if seen.insert(asg.actor.id).inserted {
                    out.append(asg.actor)
                }
            }
        }
        return out
    }

    public var workAvailableAgentNames: [String] {
        let names = workAvailableActors
            .filter(\.isAgent)
            .map { $0.displayName.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        var seen: Set<String> = []
        return names.filter { seen.insert($0.lowercased()).inserted }
    }

    public var helpersActiveCount: Int {
        helpersController.activeHelpers.count
    }

    public var helpersArchivedCount: Int {
        helpersController.archivedHelpers.count
    }

    public var helpersLeadingPreviewFaces: [HelperDTO] {
        Array(helpersController.activeHelpers.prefix(3))
    }

    // MARK: - Work Segment & Sync

    public func selectWorkSegment(_ segment: WorkSegmentKey) {
        if workActiveSegment == .pocket && segment != .pocket {
            workController.flushPocketDraftIfDirty()
        }
        workActiveSegment = segment
        isolation.recordWorkState(segment: segment)
        Task {
            switch segment {
            case .issues:
                if !workController.issuesLoaded {
                    await workController.refreshIssues()
                }
            case .routines:
                if !workController.routinesLoaded {
                    await workController.refreshRoutines(refresh: false)
                }
            case .pocket:
                if !workController.pocketLoaded {
                    await workController.refreshPocketNotes(refresh: false)
                }
            }
        }
    }

    public func openWorkTab(segment: WorkSegmentKey = .issues) {
        activeTab = .work
        route = .main(.work)
        selectWorkSegment(segment)
    }

    // MARK: - Automation Editor Presentation (Create / Edit / Duplicate / Chat Draft)

    public func presentNewRoutineEditor(defaultRoomId: String? = nil) {
        let rooms = workAvailableRooms
        let pickedRoom = rooms.first { $0.id == (defaultRoomId ?? workController.routineRoomFilter) }
            ?? rooms.first
        let draft = RoutineCadenceCodec.defaultDraft(
            roomId: pickedRoom?.id ?? "",
            deviceTz: TimeZone.current.identifier
        )
        workRoutineFormDraft = draft
        workRoutineFormInitialDraft = draft
        workRoutineFormFromChat = false
        workShowRoutineForm = true
        Task { await workController.loadNamedWebhooks(force: false) }
    }

    public func presentEditRoutineEditor(_ routine: RoutineRecordDTO) {
        let draft = RoutineCadenceCodec.fromRoutine(routine)
        workRoutineFormDraft = draft
        workRoutineFormInitialDraft = draft
        workRoutineFormFromChat = false
        workShowRoutineForm = true
        Task { await workController.loadNamedWebhooks(force: false) }
    }

    public func presentDuplicateRoutineEditor(_ routine: RoutineRecordDTO) {
        let suffix = TownL10n.string("ios_work_routine_duplicate_suffix", language: languagePreference)
        let draft = RoutineCadenceCodec.duplicateDraft(from: routine, copySuffix: suffix)
        workRoutineFormDraft = draft
        workRoutineFormInitialDraft = draft
        workRoutineFormFromChat = false
        workShowRoutineForm = true
        Task { await workController.loadNamedWebhooks(force: false) }
    }

    /// Strict privacy redline: creating an automation from a Chat message or attachment
    /// ALWAYS starts with empty `name` and empty `instruction` — never copies conversation prose or files.
    public func makeEmptyChatRoutineDraft(roomId: String) -> RoutineFormDraft {
        var draft = RoutineCadenceCodec.defaultDraft(
            roomId: roomId,
            deviceTz: TimeZone.current.identifier
        )
        draft.name = ""
        draft.instruction = ""
        return draft
    }

    public func dismissRoutineEditorWithoutSaving() {
        workShowRoutineForm = false
        workRoutineFormDraft = nil
        workRoutineFormInitialDraft = nil
        workRoutineFormFromChat = false
        workController.routineSaveError = nil
    }

    // MARK: - Source Message Jump Round-Trip (PR #1386 & #1802 Hard Invariants)

    /// Opens an explicit `(roomId, messageId)` source anchor from a Routine Run History entry.
    /// - Strictly requires `run.routineId == routine.id`, non-empty `roomId`, and non-empty `messageId`.
    /// - If absent, stays inside Routine Run Details and never mis-jumps.
    /// - If present, saves `workReturnState` (segment, filters, active routine detail, scroll anchor),
    ///   triggers a fresh monotonic `MessageFocusCoordinator` token (so consecutive double-jumps
    ///   both re-scroll & re-highlight), and pushes `.sourceChat(roomId)` on `workNavigationPath`.
    @discardableResult
    public func openRoutineRunSource(
        routine: RoutineRecordDTO,
        run: RoutineRunDTO
    ) async -> Bool {
        guard let source = run.explicitMessageSource(forRoutineId: routine.id) else {
            showToast(TownL10n.string("ios_work_routine_run_no_source_hint", language: languagePreference))
            return false
        }
        return await openSourceFromWork(
            source,
            activeRoutineDetailId: routine.id,
            activeIssueDetailId: nil,
            scrollAnchorId: run.id
        )
    }

    /// Opens an explicit `(originRoomId, originMessageId)` source anchor from a Work Issue/Task.
    @discardableResult
    public func openWorkIssueSource(_ item: WorkItemRecordDTO) async -> Bool {
        guard let source = item.explicitMessageSource else {
            showToast(TownL10n.string("ios_live_source_unavailable", language: languagePreference))
            return false
        }
        return await openSourceFromWork(
            source,
            activeRoutineDetailId: nil,
            activeIssueDetailId: item.id,
            scrollAnchorId: item.id
        )
    }

    /// Opens a work item's room conversation (used by "Open conversation" button in WorkIssueDetailSheet).
    public func openWorkConversation(roomId: String, activeIssueId: String? = nil) async {
        let cleanRoom = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanRoom.isEmpty else { return }
        workReturnState = WorkReturnState(
            activeSegment: workActiveSegment,
            issueFilter: workController.issueFilter,
            issueSearchQuery: workController.issueSearchQuery,
            routineRoomFilter: workController.routineRoomFilter,
            routineSearchQuery: workController.routineSearchQuery,
            activeRoutineDetailId: nil,
            activeIssueDetailId: activeIssueId,
            scrollAnchorId: activeIssueId
        )
        workPresentedIssueDetailId = nil
        workPresentedRoutineDetailId = nil
        let generation = hubGeneration
        await refreshRoomDetail(roomId: cleanRoom)
        guard generation == hubGeneration else { return }
        let dest = WorkNavDestination.sourceChat(roomId: cleanRoom)
        if workNavigationPath.last != dest {
            workNavigationPath.append(dest)
        }
    }

    @discardableResult
    public func openSourceFromWork(
        _ source: MessageSource,
        activeRoutineDetailId: String? = nil,
        activeIssueDetailId: String? = nil,
        scrollAnchorId: String? = nil
    ) async -> Bool {
        guard source.hasExplicitSourceAnchor else {
            showToast(TownL10n.string("ios_work_routine_run_no_source_hint", language: languagePreference))
            return false
        }
        let roomId = source.roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        let messageId = source.messageId.trimmingCharacters(in: .whitespacesAndNewlines)

        workReturnState = WorkReturnState(
            activeSegment: workActiveSegment,
            issueFilter: workController.issueFilter,
            issueSearchQuery: workController.issueSearchQuery,
            routineRoomFilter: workController.routineRoomFilter,
            routineSearchQuery: workController.routineSearchQuery,
            activeRoutineDetailId: activeRoutineDetailId,
            activeIssueDetailId: activeIssueDetailId,
            scrollAnchorId: scrollAnchorId
        )
        workScrollAnchorId = scrollAnchorId

        // Dismiss modal detail sheet before pushing NavigationStack destination cleanly;
        // popWorkNavigation() restores it automatically upon return.
        workPresentedRoutineDetailId = nil
        workPresentedIssueDetailId = nil

        // Always issue a fresh monotonic focus token BEFORE pushing so jumping twice consecutively
        // to the exact same message triggers scroll + highlight BOTH times.
        focusCoordinator.requestFocus(roomId: roomId, messageId: messageId)
        workRoundTripFocusCount &+= 1

        let generation = hubGeneration
        await ensureSourceMessageLoaded(roomId: roomId, messageId: messageId)
        guard generation == hubGeneration else { return false }

        let destination = WorkNavDestination.sourceChat(roomId: roomId)
        if workNavigationPath.last != destination {
            workNavigationPath.append(destination)
        }
        return true
    }

    /// Returns from a Source Chat pushed from Work, preserving segment, filters, search query,
    /// scroll anchor, and re-opening the Automation / Issue detail sheet the user came from.
    public func popWorkNavigation() {
        guard !workNavigationPath.isEmpty else { return }
        updateWorkNavigation(Array(workNavigationPath.dropLast()))
    }

    /// Restore the source even when UIKit initiated the pop instead of the toolbar button.
    public func updateWorkNavigation(_ path: [WorkNavDestination]) {
        guard path != workNavigationPath else { return }
        workNavigationPath = path
        guard path.isEmpty, let ret = workReturnState else { return }
        workActiveSegment = ret.activeSegment
        workController.setIssueFilter(ret.issueFilter)
        workController.issueSearchQuery = ret.issueSearchQuery
        workController.setRoutineRoomFilter(ret.routineRoomFilter)
        workController.routineSearchQuery = ret.routineSearchQuery
        workScrollAnchorId = ret.scrollAnchorId
        workLastReturnedItemId = ret.scrollAnchorId

        if let routineId = ret.activeRoutineDetailId, !routineId.isEmpty {
            workController.activeRoutineDetailId = routineId
            workPresentedRoutineDetailId = routineId
        } else if let issueId = ret.activeIssueDetailId, !issueId.isEmpty {
            workPresentedIssueDetailId = issueId
        }
    }

    // MARK: - Helpers Navigation (Wired into More Hub & Deep Links)

    public func openHelpers() {
        moreSubPage = .home
        activeTab = .more
        route = .main(.more)
        if moreNavigationPath.first != .helpersList {
            moreNavigationPath = [.helpersList]
        }
        Task { await helpersController.loadHelpers(refresh: false) }
    }

    public func openHelperDetail(_ helperId: String) {
        let cleanId = helperId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return }
        moreSubPage = .home
        activeTab = .more
        route = .main(.more)
        if moreNavigationPath.isEmpty {
            moreNavigationPath = [.helpersList, .helperDetail(cleanId)]
        } else if moreNavigationPath.last != .helperDetail(cleanId) {
            moreNavigationPath.append(.helperDetail(cleanId))
        }
        Task { await helpersController.loadDetail(helperId: cleanId, refresh: false) }
    }

    public func openArchivedHelpers() {
        moreSubPage = .home
        activeTab = .more
        route = .main(.more)
        if moreNavigationPath.isEmpty {
            moreNavigationPath = [.helpersList, .archivedHelpers]
        } else if moreNavigationPath.last != .archivedHelpers {
            moreNavigationPath.append(.archivedHelpers)
        }
        Task { await helpersController.loadHelpers(refresh: false) }
    }

    public func openRoomFromHelper(roomId: String, focusMessageId: String? = nil) async {
        let generation = hubGeneration
        let cleanRoom = roomId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanRoom.isEmpty else { return }
        if let msgId = focusMessageId?.trimmingCharacters(in: .whitespacesAndNewlines), !msgId.isEmpty {
            focusCoordinator.requestFocus(roomId: cleanRoom, messageId: msgId)
            await ensureSourceMessageLoaded(roomId: cleanRoom, messageId: msgId)
        } else {
            await refreshRoomDetail(roomId: cleanRoom)
        }
        guard generation == hubGeneration else { return }
        let dest = HelpersNavDestination.roomChat(roomId: cleanRoom, focusMessageId: focusMessageId)
        if moreNavigationPath.last != dest {
            moreNavigationPath.append(dest)
        }
    }

    public func popMoreNavigation() {
        if !moreNavigationPath.isEmpty {
            moreNavigationPath.removeLast()
        }
    }

    // MARK: - Lease-Bound Helper Mutations

    @discardableResult
    func createHelper(
        name: String,
        kind: HelperKind,
        description: String,
        initialGoal: String = "",
        followUpAnswer: String = "",
        rule: String = "",
        enableReminder: Bool = false,
        reminderConfirmed: Bool = false,
        reminderCadence: String = "daily",
        reminderHour: Int? = 9,
        reminderMinute: Int? = 0,
        reminderWeekdays: [String]? = nil,
        sourceNoteTitle: String = "",
        sourceNoteContent: String = "",
        sourceHelperId: String = "",
        reusedLessons: [String] = [],
        idempotencyKey: String? = nil,
        workspace: WorkspaceLease
    ) async -> HelperDTO? {
        guard workspace === currentWorkspace,
              core.demoMode || workspace.scope == nil || canUseWorkspaceNetwork else { return nil }
        let created = await helpersController.createHelper(
            name: name,
            kind: kind,
            description: description,
            initialGoal: initialGoal,
            followUpAnswer: followUpAnswer,
            rule: rule,
            enableReminder: enableReminder,
            reminderConfirmed: reminderConfirmed,
            reminderCadence: reminderCadence,
            reminderHour: reminderHour,
            reminderMinute: reminderMinute,
            reminderWeekdays: reminderWeekdays,
            sourceNoteTitle: sourceNoteTitle,
            sourceNoteContent: sourceNoteContent,
            sourceHelperId: sourceHelperId,
            reusedLessons: reusedLessons,
            idempotencyKey: idempotencyKey,
            workspace: workspace,
            onWorkspaceChanged: { [weak self] in
                self?.retireWorkspaceIfCurrent(workspace)
            }
        )
        guard workspace === currentWorkspace else { return nil }
        return created
    }

    @discardableResult
    func updateHelper(
        helperId: String,
        patch: HelperUpdatePatch,
        confirmKindChange: Bool = false,
        workspace: WorkspaceLease
    ) async -> Bool {
        guard workspace === currentWorkspace,
              core.demoMode || workspace.scope == nil || canUseWorkspaceNetwork else { return false }
        let ok = await helpersController.updateHelper(
            helperId: helperId,
            patch: patch,
            confirmKindChange: confirmKindChange,
            workspace: workspace,
            onWorkspaceChanged: { [weak self] in
                self?.retireWorkspaceIfCurrent(workspace)
            }
        )
        guard workspace === currentWorkspace else { return false }
        return ok
    }

    // MARK: - Isolation & Dirty Scope Sync

    public func clearWave6WorkAndHelpersState() {
        workNavigationPath.removeAll()
        moreNavigationPath.removeAll()
        workActiveSegment = .issues
        workReturnState = nil
        workScrollAnchorId = nil
        workLastReturnedItemId = nil
        workPresentedIssueDetailId = nil
        workPresentedRoutineDetailId = nil
        workShowCreateIssueSheet = false
        workShowRoutineForm = false
        workRoutineFormDraft = nil
        workRoutineFormInitialDraft = nil
        workShowProvisioningAlertSheet = false
        helpersShowCreateSheet = false
        helpersSaveSnippetTarget = nil
        workController.resetAllState()
        helpersController.resetAllState()
    }

    public func syncWave6ControllersWithCurrentScope() {
        let scopeKey = core.identityScopeKey(nativeCoreActive: true)
        workController.syncScope(scopeKey)
        helpersController.syncScope(scopeKey)
    }

    public func handleWave6DirtyScopes(_ scopes: [String]) async {
        let set = Set(scopes)
        if set.contains("work") {
            if workActiveSegment == .issues || workController.issuesLoaded {
                await workController.refreshIssues()
            }
            if workActiveSegment == .routines || workController.routinesLoaded {
                await workController.refreshRoutines(refresh: false)
            }
            if workActiveSegment == .pocket || workController.pocketLoaded {
                await workController.refreshPocketNotes(refresh: false)
            }
        }
        if set.contains("helpers") {
            await helpersController.loadHelpers(refresh: false)
            if let activeId = helpersController.activeDetail?.helper.id, !activeId.isEmpty {
                await helpersController.loadDetail(helperId: activeId, refresh: false)
            }
        }
    }

    // MARK: - Wave 6 Debug Launch Routing

    public func applyWave6DebugLaunchConfiguration() async {
        let dest = launchConfig.wave6Destination
        guard dest != .none else { return }

        syncWave6ControllersWithCurrentScope()
        await workController.refreshAll()
        await helpersController.loadHelpers(refresh: false)

        switch dest {
        case .none:
            break
        case .workIssues:
            openWorkTab(segment: .issues)
        case .workIssueDetail(let issueId):
            openWorkTab(segment: .issues)
            let target = workController.issues.first { $0.id == issueId } ?? workController.issues.first
            if let target {
                await workController.openIssueDetail(target)
                workPresentedIssueDetailId = target.id
            }
        case .workRoutines:
            openWorkTab(segment: .routines)
        case .workRoutineEditor:
            openWorkTab(segment: .routines)
            if let first = workController.routines.first {
                presentEditRoutineEditor(first)
            } else {
                presentNewRoutineEditor()
            }
        case .workRoutineDetail(let routineId):
            openWorkTab(segment: .routines)
            let target = workController.routines.first { $0.id == routineId } ?? workController.routines.first
            if let target {
                await workController.openRoutineDetail(target)
                workScrollAnchorId = workController.routineRunsById[target.id]?.first?.id
                workPresentedRoutineDetailId = target.id
            }
        case .workPocket:
            openWorkTab(segment: .pocket)
        case .helpers:
            openHelpers()
        case .helperDetail(let helperId):
            let targetId = helperId ?? helpersController.activeHelpers.first?.id ?? Wave6DemoFixtures.helperGoalId
            openHelperDetail(targetId)
        case .helpersArchived:
            openArchivedHelpers()
        case .helpersCreate:
            openHelpers()
            helpersShowCreateSheet = true
        case .chatRoutineFull(let roomId, let messageId):
            activeTab = .rooms
            route = .main(.rooms)
            await openRoom(roomId)
            debugRoutineMessageId = messageId
        }
    }
}

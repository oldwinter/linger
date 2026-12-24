import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

public struct WorkArchiveUndoState: Equatable, Sendable {
    public let itemId: String
    public let number: Int64
    public let title: String
    public let version: Int64
}

// MARK: - WorkController (Issues + Automations/Routines + Pocket Notes)

@MainActor
@Observable
public final class WorkController {
    // Scope & identity isolation
    public private(set) var scopeKey: WorkIdentityScopeKey?
    private var scopeGeneration: UInt64 = 0

    // Issues state
    public var issues: [WorkItemRecordDTO] = []
    public var issueAvatars: [String: ResolvedAvatarDTO] = [:]
    public var issuesLoading: Bool = false
    public var issuesLoaded: Bool = false
    public var issuesOffline: Bool = false
    public var issuesError: String?
    public var issueFilter: WorkIssueFilter = .active
    public var issueSearchQuery: String = ""
    public var issueCreateBusy: Bool = false
    public var issueCreateError: String?
    public var pendingArchiveUndo: WorkArchiveUndoState?

    // Issue Detail state
    public var selectedIssueId: String?
    public var issueDetail: WorkItemDetailDTO?
    public var issueDetailLoading: Bool = false
    public var issueDetailBusy: Bool = false
    public var commentBusy: Bool = false
    public var issueDetailError: String?

    // Routines / Automations state
    public var routines: [RoutineRecordDTO] = []
    public var routinesLoading: Bool = false
    public var routinesLoaded: Bool = false
    public var routinesOffline: Bool = false
    public var routinesError: String?
    public var routineRoomFilter: String = ""
    public var routineSearchQuery: String = ""
    public var routineSaveBusy: Bool = false
    public var routineSaveError: String?
    public var routineBusyId: String?
    public var routineRunBusyId: String?
    public var routineDeleteBusyId: String?
    public var routineProvisioningAlerts: [RoutineProvisioningAlertState] = []

    // Named Webhooks picker state (P2)
    public var namedWebhooks: [RoutineWebhookOptionDTO] = []
    public var namedWebhooksLoading: Bool = false
    public var namedWebhooksLoaded: Bool = false
    public var namedWebhooksError: String?

    // Routine Detail & Run History state
    public var activeRoutineDetailId: String?
    public var routineDetailLoading: Bool = false
    public var routineRunsById: [String: [RoutineRunDTO]] = [:]
    public var routineRunsNextCursorById: [String: String] = [:]
    public var routineRunsLoadingId: String?
    public var routineRunsLoadingMoreId: String?
    public var routineRunsErrorById: [String: String] = [:]
    public var routineRunCancelingIds: Set<String> = []

    // Pocket Notes state
    public var pocketTodayDate: String = Wave6DemoFixtures.todayDateString()
    public var pocketNotes: [PocketNoteRecordDTO] = []
    public var pocketLoading: Bool = false
    public var pocketLoaded: Bool = false
    public var pocketOffline: Bool = false
    public var pocketOutboxPending: Int = 0
    public var pocketError: String?
    public var pocketDraftText: String = ""
    public var pocketLastSavedContent: String = ""
    public var pocketExpectedUpdatedAt: String?
    public var pocketSaveStatus: PocketSaveStatus = .saved
    public var pocketDirty: Bool = false
    public var pocketConflictServerText: String?
    public var pocketStructureBusy: Bool = false
    public var pocketStructureResult: StructuredPocketNoteDTO?
    public var pocketSendBusy: Bool = false
    public var pocketDeleteBusyDate: String?

    // Dependencies
    private let bridge: any CoreBridgeClient
    private let isDemoMode: () -> Bool
    private let isOffline: () -> Bool
    private let languageProvider: () -> AppLanguagePreference
    private let onToast: (String, Bool) -> Void
    private let onRecordIsolation: (WorkSegmentKey?, WorkIssueFilter?, String?, [String]?, [String]?, Bool?) -> Void

    private var pocketDebounceTask: Task<Void, Never>?
    private var demoSeedLanguage: AppLanguagePreference?
    private var demoMutated: Bool = false
    private var localSeq: Int64 = 200

    public init(
        bridge: any CoreBridgeClient,
        isDemoMode: @escaping () -> Bool,
        isOffline: @escaping () -> Bool,
        languageProvider: @escaping () -> AppLanguagePreference,
        onToast: @escaping (String, Bool) -> Void,
        onRecordIsolation: @escaping (WorkSegmentKey?, WorkIssueFilter?, String?, [String]?, [String]?, Bool?) -> Void
    ) {
        self.bridge = bridge
        self.isDemoMode = isDemoMode
        self.isOffline = isOffline
        self.languageProvider = languageProvider
        self.onToast = onToast
        self.onRecordIsolation = onRecordIsolation
    }

    // MARK: - Computed Projections

    public var filteredIssues: [WorkItemRecordDTO] {
        WorkIssueFilterEngine.filter(
            items: issues,
            filter: issueFilter,
            currentActorId: scopeKey?.actorId,
            searchQuery: issueSearchQuery
        )
    }

    public var activeWorkBadgeCount: Int {
        WorkIssueFilterEngine.activeBadgeCount(items: issues, pocketOutboxPending: pocketOutboxPending)
    }

    public var activeRoutinesCount: Int {
        routines.filter(\.enabled).count
    }

    public func filteredRoutines(roomNames: [String: String] = [:]) -> [RoutineRecordDTO] {
        let roomFilter = routineRoomFilter.trimmingCharacters(in: .whitespacesAndNewlines)
        let q = routineSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return routines.filter { rt in
            if !roomFilter.isEmpty && rt.roomId != roomFilter {
                return false
            }
            guard !q.isEmpty else { return true }
            let rName = roomNames[rt.roomId]?.lowercased() ?? ""
            return rt.name.lowercased().contains(q)
                || rt.instruction.lowercased().contains(q)
                || rName.contains(q)
        }
    }

    public var activeRoutineDetail: RoutineRecordDTO? {
        guard let id = activeRoutineDetailId else { return nil }
        return routines.first { $0.id == id }
    }

    public var pocketHistoryNotes: [PocketNoteRecordDTO] {
        WorkPocketLogic.pastNotes(items: pocketNotes, todayDate: pocketTodayDate)
    }

    public var pocketDisplaySaveStatus: PocketDisplaySaveStatus {
        if pocketSaveStatus == .saving { return .saving }
        if pocketSaveStatus == .conflict { return .conflict }
        if pocketSaveStatus == .error { return .error }
        if pocketSaveStatus == .savedOffline || pocketOutboxPending > 0 { return .savedOffline }
        if pocketDirty { return .dirty }
        return .saved
    }

    // MARK: - Scope Sync & Atomic Reset

    public func syncScope(_ next: WorkIdentityScopeKey) {
        if let prev = scopeKey, prev.boundaryKey != next.boundaryKey {
            resetAllState()
        }
        scopeKey = next
        if isDemoMode() {
            seedDemoIfNeeded(language: languageProvider())
        }
    }

    public func refreshDemoLocalizationIfNeeded() {
        guard isDemoMode(), !demoMutated else { return }
        let lang = languageProvider()
        if demoSeedLanguage != lang {
            seedDemo(language: lang)
        }
    }

    public func resetAllState() {
        scopeGeneration &+= 1
        pocketDebounceTask?.cancel()
        pocketDebounceTask = nil

        issues = []
        issueAvatars = [:]
        issuesLoading = false
        issuesLoaded = false
        issuesOffline = false
        issuesError = nil
        issueFilter = .active
        issueSearchQuery = ""
        issueCreateBusy = false
        issueCreateError = nil
        pendingArchiveUndo = nil

        selectedIssueId = nil
        issueDetail = nil
        issueDetailLoading = false
        issueDetailBusy = false
        commentBusy = false
        issueDetailError = nil

        routines = []
        routinesLoading = false
        routinesLoaded = false
        routinesOffline = false
        routinesError = nil
        routineRoomFilter = ""
        routineSearchQuery = ""
        routineSaveBusy = false
        routineSaveError = nil
        routineBusyId = nil
        routineRunBusyId = nil
        routineDeleteBusyId = nil
        routineProvisioningAlerts = []

        namedWebhooks = []
        namedWebhooksLoading = false
        namedWebhooksLoaded = false
        namedWebhooksError = nil

        activeRoutineDetailId = nil
        routineDetailLoading = false
        routineRunsById = [:]
        routineRunsNextCursorById = [:]
        routineRunsLoadingId = nil
        routineRunsLoadingMoreId = nil
        routineRunsErrorById = [:]
        routineRunCancelingIds = []

        pocketTodayDate = Wave6DemoFixtures.todayDateString()
        pocketNotes = []
        pocketLoading = false
        pocketLoaded = false
        pocketOffline = false
        pocketOutboxPending = 0
        pocketError = nil
        pocketDraftText = ""
        pocketLastSavedContent = ""
        pocketExpectedUpdatedAt = nil
        pocketSaveStatus = .saved
        pocketDirty = false
        pocketConflictServerText = nil
        pocketStructureBusy = false
        pocketStructureResult = nil
        pocketSendBusy = false
        pocketDeleteBusyDate = nil

        demoSeedLanguage = nil
        demoMutated = false
    }

    private func seedDemoIfNeeded(language: AppLanguagePreference) {
        if !issuesLoaded || !routinesLoaded || !pocketLoaded || (!demoMutated && demoSeedLanguage != language) {
            seedDemo(language: language)
        }
    }

    private func seedDemo(language: AppLanguagePreference) {
        demoSeedLanguage = language
        let demoItems = Wave6DemoFixtures.demoIssues(language: language)
        let demoRts = Wave6DemoFixtures.demoRoutines(language: language)
        let demoPockets = Wave6DemoFixtures.demoPocketNotes(language: language)
        issues = demoItems
        issueAvatars = Wave6DemoFixtures.demoActorAvatars()
        issuesLoaded = true
        issuesLoading = false
        issuesOffline = isOffline()
        issuesError = nil

        routines = demoRts
        routinesLoaded = true
        routinesLoading = false
        routinesOffline = isOffline()
        routinesError = nil

        var runsMap: [String: [RoutineRunDTO]] = [:]
        for rt in demoRts {
            runsMap[rt.id] = Wave6DemoFixtures.demoRoutineRuns(routineId: rt.id, language: language)
        }
        routineRunsById = runsMap
        namedWebhooks = Wave6DemoFixtures.demoNamedWebhooks()
        namedWebhooksLoaded = true

        pocketTodayDate = Wave6DemoFixtures.todayDateString()
        pocketNotes = demoPockets
        pocketLoaded = true
        pocketLoading = false
        pocketOffline = isOffline()
        if let today = demoPockets.first(where: { $0.date == pocketTodayDate }) {
            pocketDraftText = today.text
            pocketLastSavedContent = today.text
            pocketExpectedUpdatedAt = today.updatedAt
            pocketSaveStatus = .saved
            pocketDirty = false
        }

        onRecordIsolation(
            nil,
            issueFilter,
            routineRoomFilter,
            demoItems.map(\.id),
            demoRts.map(\.id),
            false
        )
    }

    // MARK: - Unified Refresh

    public func refreshAll() async {
        if isDemoMode() {
            seedDemoIfNeeded(language: languageProvider())
            issuesOffline = isOffline()
            routinesOffline = isOffline()
            pocketOffline = isOffline()
            return
        }
        await refreshIssues()
        await refreshRoutines(refresh: true)
        await refreshPocketNotes(refresh: true)
    }

    // MARK: - Issues Operations

    public func setIssueFilter(_ filter: WorkIssueFilter) {
        issueFilter = filter
        onRecordIsolation(nil, filter, nil, nil, nil, nil)
    }

    public func refreshIssues() async {
        let gen = scopeGeneration
        if isDemoMode() {
            seedDemoIfNeeded(language: languageProvider())
            issuesOffline = isOffline()
            return
        }
        issuesLoading = true
        issuesError = nil
        let resp = await bridge.dispatch(
            type: "work.listFiltered",
            payload: .object([
                "include_archived": .bool(true),
                "limit": .number(100),
            ])
        )
        guard gen == scopeGeneration else { return }
        issuesLoading = false
        issuesLoaded = true
        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(WorkItemListResultDTO.self)
        {
            issues = decoded.items
            for (k, v) in decoded.actorAvatars {
                issueAvatars[k] = v
            }
            issuesOffline = decoded.offline || isOffline()
            issuesError = nil
            onRecordIsolation(nil, nil, nil, decoded.items.map(\.id), nil, nil)
        } else {
            issuesOffline = isOffline()
            issuesError = nonEmpty(resp.message)
        }
    }

    @discardableResult
    public func createIssue(
        kind: String,
        title: String,
        description: String,
        priority: String,
        assigneeActorIds: [String],
        originRoomId: String?
    ) async -> WorkItemRecordDTO? {
        let gen = scopeGeneration
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty else { return nil }
        let cleanDesc = description.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanOrigin = originRoomId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveOrigin = (cleanOrigin?.isEmpty == false) ? cleanOrigin : nil
        let lang = languageProvider()

        if isDemoMode() {
            demoMutated = true
            localSeq += 1
            let actors = Wave6DemoFixtures.demoActors()
            let now = ISO8601DateFormatter().string(from: Date())
            let assigned = assigneeActorIds.compactMap { aid -> WorkItemAssignmentDetailDTO? in
                guard let actor = actors.first(where: { $0.id == aid }) else { return nil }
                return WorkItemAssignmentDetailDTO(actor: actor, assignedAt: now)
            }
            let me = actors.first ?? ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex")
            let created = WorkItemRecordDTO(
                id: "wi_demo_\(localSeq)",
                tenantId: "ten_demo",
                number: localSeq,
                kind: kind,
                title: cleanTitle,
                description: cleanDesc,
                state: "open",
                priority: priority,
                version: 1,
                originRoomId: effectiveOrigin,
                assignees: assigned,
                createdBy: me,
                updatedBy: me,
                createdAt: now,
                updatedAt: now
            )
            issues.insert(created, at: 0)
            onRecordIsolation(nil, nil, nil, issues.map(\.id), nil, nil)
            onToast(TownL10n.formatted("work_issues_toast_created", language: lang, created.number), false)
            return created
        }

        issueCreateBusy = true
        issueCreateError = nil
        var obj: [String: JSONValue] = [
            "kind": .string(kind),
            "title": .string(cleanTitle),
            "priority": .string(priority),
        ]
        if !cleanDesc.isEmpty { obj["description"] = .string(cleanDesc) }
        if !assigneeActorIds.isEmpty {
            obj["assignee_actor_ids"] = .array(assigneeActorIds.map { .string($0) })
        }
        if let effectiveOrigin { obj["origin_room_id"] = .string(effectiveOrigin) }

        let resp = await bridge.dispatch(type: "work.create", payload: .object(obj))
        guard gen == scopeGeneration else { return nil }
        issueCreateBusy = false

        if resp.ok, let data = resp.data,
           let created = (try? data.decode(WorkItemMutationResultDTO.self))?.workItem
        {
            upsertIssue(created, prepend: true)
            onToast(TownL10n.formatted("work_issues_toast_created", language: lang, created.number), false)
            return created
        } else {
            let msg = nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang)
            issueCreateError = msg
            onToast(msg, true)
            return nil
        }
    }

    public func openIssueDetail(_ item: WorkItemRecordDTO) async {
        selectedIssueId = item.id
        issueDetailError = nil
        if isDemoMode() {
            issueDetail = Wave6DemoFixtures.demoIssueDetail(for: item, language: languageProvider())
            issueDetailLoading = false
            return
        }
        issueDetail = WorkItemDetailDTO(workItemId: item.id, item: item, actorAvatars: issueAvatars)
        await refreshIssueDetail(workItemId: item.id, kindHint: item.kind)
    }

    public func closeIssueDetail() {
        selectedIssueId = nil
        issueDetail = nil
        issueDetailLoading = false
        issueDetailBusy = false
        commentBusy = false
        issueDetailError = nil
    }

    public func refreshIssueDetail(workItemId: String, kindHint: String = "") async {
        let gen = scopeGeneration
        let cleanId = workItemId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return }
        if isDemoMode() {
            if let item = issues.first(where: { $0.id == cleanId }) {
                let existingComments = issueDetail?.workItemId == cleanId ? issueDetail?.comments : nil
                var detail = Wave6DemoFixtures.demoIssueDetail(for: item, language: languageProvider())
                if let existingComments { detail.comments = existingComments }
                issueDetail = detail
            }
            issueDetailLoading = false
            return
        }

        issueDetailLoading = true
        issueDetailError = nil
        var obj: [String: JSONValue] = ["work_item_id": .string(cleanId)]
        if !kindHint.isEmpty { obj["kind"] = .string(kindHint) }
        let resp = await bridge.dispatch(type: "work.detail", payload: .object(obj))
        guard gen == scopeGeneration, selectedIssueId == cleanId else { return }
        issueDetailLoading = false

        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(WorkItemDetailDTO.self)
        {
            if let updated = decoded.item {
                upsertIssue(updated, prepend: false)
            }
            for (k, v) in decoded.actorAvatars {
                issueAvatars[k] = v
            }
            issueDetail = decoded
            issueDetailError = decoded.errors.firstError
        } else {
            issueDetailError = nonEmpty(resp.message)
        }
    }

    @discardableResult
    public func updateIssue(
        _ item: WorkItemRecordDTO,
        title: String,
        description: String,
        priority: String
    ) async -> Bool {
        let gen = scopeGeneration
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty else { return false }
        let cleanDesc = description.trimmingCharacters(in: .whitespacesAndNewlines)
        let lang = languageProvider()

        if isDemoMode() {
            demoMutated = true
            var updated = item
            updated.title = cleanTitle
            updated.description = cleanDesc
            updated.priority = priority
            updated.version += 1
            updated.updatedAt = ISO8601DateFormatter().string(from: Date())
            applyUpdatedIssue(updated)
            onToast(TownL10n.string("work_issues_toast_saved", language: lang), false)
            return true
        }

        issueDetailBusy = true
        issueDetailError = nil
        let resp = await bridge.dispatch(
            type: "work.update",
            payload: .object([
                "work_item_id": .string(item.id),
                "expected_version": .number(Double(item.version)),
                "title": .string(cleanTitle),
                "description": .string(cleanDesc),
                "priority": .string(priority),
            ])
        )
        guard gen == scopeGeneration else { return false }
        issueDetailBusy = false

        if resp.ok, let data = resp.data,
           let updated = (try? data.decode(WorkItemMutationResultDTO.self))?.workItem
        {
            applyUpdatedIssue(updated)
            onToast(TownL10n.string("work_issues_toast_saved", language: lang), false)
            return true
        } else {
            let msg = nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang)
            issueDetailError = msg
            onToast(msg, true)
            return false
        }
    }

    @discardableResult
    public func transitionIssue(
        _ item: WorkItemRecordDTO,
        nextState: String,
        resolution: String? = nil
    ) async -> Bool {
        let gen = scopeGeneration
        let lang = languageProvider()

        if isDemoMode() {
            demoMutated = true
            var updated = item
            updated.state = nextState
            updated.resolution = resolution
            updated.version += 1
            updated.updatedAt = ISO8601DateFormatter().string(from: Date())
            if nextState == "resolved" {
                updated.waitReason = nil
                if var exec = updated.taskExecution {
                    exec.status = "completed"
                    updated.taskExecution = exec
                }
            } else if nextState == "in_progress" {
                updated.waitReason = nil
                if var exec = updated.taskExecution {
                    exec.status = "running"
                    updated.taskExecution = exec
                }
            }
            applyUpdatedIssue(updated)
            onToast(TownL10n.string("work_issues_toast_status_updated", language: lang), false)
            return true
        }

        issueDetailBusy = true
        issueDetailError = nil
        var obj: [String: JSONValue] = [
            "work_item_id": .string(item.id),
            "state": .string(nextState),
            "expected_version": .number(Double(item.version)),
        ]
        if let resolution, !resolution.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["resolution"] = .string(resolution)
        }
        let resp = await bridge.dispatch(type: "work.transition", payload: .object(obj))
        guard gen == scopeGeneration else { return false }
        issueDetailBusy = false

        if resp.ok, let data = resp.data,
           let updated = (try? data.decode(WorkItemMutationResultDTO.self))?.workItem
        {
            applyUpdatedIssue(updated)
            await refreshIssueDetail(workItemId: updated.id, kindHint: updated.kind)
            onToast(TownL10n.string("work_issues_toast_status_updated", language: lang), false)
            return true
        } else {
            let msg = nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang)
            issueDetailError = msg
            onToast(msg, true)
            return false
        }
    }

    @discardableResult
    public func setIssueArchived(_ item: WorkItemRecordDTO, archived: Bool) async -> Bool {
        let gen = scopeGeneration
        let lang = languageProvider()

        if isDemoMode() {
            demoMutated = true
            var updated = item
            updated.archivedAt = archived ? ISO8601DateFormatter().string(from: Date()) : nil
            updated.version += 1
            updated.updatedAt = ISO8601DateFormatter().string(from: Date())
            applyUpdatedIssue(updated)
            if archived {
                pendingArchiveUndo = WorkArchiveUndoState(
                    itemId: updated.id,
                    number: updated.number,
                    title: updated.title,
                    version: updated.version
                )
                onToast(TownL10n.string("work_issues_toast_archived", language: lang), false)
            } else {
                if pendingArchiveUndo?.itemId == updated.id { pendingArchiveUndo = nil }
                onToast(TownL10n.string("work_issues_toast_unarchived", language: lang), false)
            }
            return true
        }

        issueDetailBusy = true
        issueDetailError = nil
        let action = archived ? "work.archive" : "work.unarchive"
        let resp = await bridge.dispatch(
            type: action,
            payload: .object([
                "work_item_id": .string(item.id),
                "expected_version": .number(Double(item.version)),
            ])
        )
        guard gen == scopeGeneration else { return false }
        issueDetailBusy = false

        if resp.ok, let data = resp.data,
           let updated = (try? data.decode(WorkItemMutationResultDTO.self))?.workItem
        {
            applyUpdatedIssue(updated)
            if archived {
                pendingArchiveUndo = WorkArchiveUndoState(
                    itemId: updated.id,
                    number: updated.number,
                    title: updated.title,
                    version: updated.version
                )
                onToast(TownL10n.string("work_issues_toast_archived", language: lang), false)
            } else {
                if pendingArchiveUndo?.itemId == updated.id { pendingArchiveUndo = nil }
                onToast(TownL10n.string("work_issues_toast_unarchived", language: lang), false)
            }
            return true
        } else {
            let msg = nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang)
            issueDetailError = msg
            onToast(msg, true)
            return false
        }
    }

    public func undoLastArchive() async {
        guard let undo = pendingArchiveUndo else { return }
        pendingArchiveUndo = nil
        if let item = issues.first(where: { $0.id == undo.itemId }) {
            _ = await setIssueArchived(item, archived: false)
        }
    }

    public func assignActor(item: WorkItemRecordDTO, actor: ActorRefDTO) async {
        let gen = scopeGeneration
        let lang = languageProvider()
        if isDemoMode() {
            demoMutated = true
            var updated = item
            if !updated.assignees.contains(where: { $0.actor.id == actor.id }) {
                updated.assignees.append(
                    WorkItemAssignmentDetailDTO(
                        actor: actor,
                        assignedAt: ISO8601DateFormatter().string(from: Date())
                    )
                )
            }
            applyUpdatedIssue(updated)
            onToast(TownL10n.string("work_issues_toast_assigned", language: lang), false)
            return
        }

        issueDetailBusy = true
        let resp = await bridge.dispatch(
            type: "work.assign",
            payload: .object([
                "work_item_id": .string(item.id),
                "actor_id": .string(actor.id),
            ])
        )
        guard gen == scopeGeneration else { return }
        issueDetailBusy = false
        if resp.ok {
            if let data = resp.data,
               let updated = (try? data.decode(WorkAssignResultDTO.self))?.workItem
            {
                applyUpdatedIssue(updated)
            }
            await refreshIssueDetail(workItemId: item.id, kindHint: item.kind)
            onToast(TownL10n.string("work_issues_toast_assigned", language: lang), false)
        } else {
            onToast(nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang), true)
        }
    }

    public func unassignActor(item: WorkItemRecordDTO, actorId: String) async {
        let gen = scopeGeneration
        let lang = languageProvider()
        if isDemoMode() {
            demoMutated = true
            var updated = item
            updated.assignees.removeAll { $0.actor.id == actorId }
            applyUpdatedIssue(updated)
            onToast(TownL10n.string("work_issues_toast_unassigned", language: lang), false)
            return
        }

        issueDetailBusy = true
        let resp = await bridge.dispatch(
            type: "work.unassign",
            payload: .object([
                "work_item_id": .string(item.id),
                "actor_id": .string(actorId),
            ])
        )
        guard gen == scopeGeneration else { return }
        issueDetailBusy = false
        if resp.ok {
            if let data = resp.data,
               let updated = (try? data.decode(WorkAssignResultDTO.self))?.workItem
            {
                applyUpdatedIssue(updated)
            }
            await refreshIssueDetail(workItemId: item.id, kindHint: item.kind)
            onToast(TownL10n.string("work_issues_toast_unassigned", language: lang), false)
        } else {
            onToast(nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang), true)
        }
    }

    public func addComment(workItemId: String, body: String) async -> Bool {
        let gen = scopeGeneration
        let clean = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return false }
        let lang = languageProvider()

        if isDemoMode() {
            demoMutated = true
            localSeq += 1
            let now = ISO8601DateFormatter().string(from: Date())
            let comment = WorkItemCommentDTO(
                id: "cmt_demo_\(localSeq)",
                tenantId: "ten_demo",
                workItemId: workItemId,
                author: ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex"),
                body: clean,
                createdAt: now,
                updatedAt: now
            )
            if var detail = issueDetail, detail.workItemId == workItemId {
                detail.comments.append(comment)
                issueDetail = detail
            }
            return true
        }

        commentBusy = true
        let resp = await bridge.dispatch(
            type: "work.comment.create",
            payload: .object([
                "work_item_id": .string(workItemId),
                "body": .string(clean),
            ])
        )
        guard gen == scopeGeneration else { return false }
        commentBusy = false

        if resp.ok {
            await refreshIssueDetail(workItemId: workItemId)
            return true
        } else {
            onToast(nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang), true)
            return false
        }
    }

    public func updateComment(workItemId: String, commentId: String, body: String) async -> Bool {
        let gen = scopeGeneration
        let clean = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return false }
        let lang = languageProvider()

        if isDemoMode() {
            demoMutated = true
            if var detail = issueDetail, detail.workItemId == workItemId,
               let idx = detail.comments.firstIndex(where: { $0.id == commentId })
            {
                detail.comments[idx].body = clean
                detail.comments[idx].updatedAt = ISO8601DateFormatter().string(from: Date())
                issueDetail = detail
            }
            return true
        }

        commentBusy = true
        let resp = await bridge.dispatch(
            type: "work.comment.update",
            payload: .object([
                "work_item_id": .string(workItemId),
                "comment_id": .string(commentId),
                "body": .string(clean),
            ])
        )
        guard gen == scopeGeneration else { return false }
        commentBusy = false
        if resp.ok {
            await refreshIssueDetail(workItemId: workItemId)
            return true
        } else {
            onToast(nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang), true)
            return false
        }
    }

    public func deleteComment(workItemId: String, commentId: String) async {
        let gen = scopeGeneration
        let lang = languageProvider()
        if isDemoMode() {
            demoMutated = true
            if var detail = issueDetail, detail.workItemId == workItemId {
                detail.comments.removeAll { $0.id == commentId }
                issueDetail = detail
            }
            return
        }

        commentBusy = true
        let resp = await bridge.dispatch(
            type: "work.comment.delete",
            payload: .object([
                "work_item_id": .string(workItemId),
                "comment_id": .string(commentId),
            ])
        )
        guard gen == scopeGeneration else { return }
        commentBusy = false
        if resp.ok {
            await refreshIssueDetail(workItemId: workItemId)
        } else {
            onToast(nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang), true)
        }
    }

    private func upsertIssue(_ item: WorkItemRecordDTO, prepend: Bool) {
        if let idx = issues.firstIndex(where: { $0.id == item.id }) {
            issues[idx] = item
        } else if prepend {
            issues.insert(item, at: 0)
        } else {
            issues.append(item)
        }
        onRecordIsolation(nil, nil, nil, issues.map(\.id), nil, nil)
    }

    private func applyUpdatedIssue(_ item: WorkItemRecordDTO) {
        upsertIssue(item, prepend: false)
        if var detail = issueDetail, detail.workItemId == item.id {
            detail.item = item
            issueDetail = detail
        }
    }

    // MARK: - Automations / Routines Operations (P1 + P2)

    public func setRoutineRoomFilter(_ roomId: String) {
        routineRoomFilter = roomId
        onRecordIsolation(nil, nil, roomId, nil, nil, nil)
    }

    public func refreshRoutines(refresh: Bool = false) async {
        let gen = scopeGeneration
        if isDemoMode() {
            seedDemoIfNeeded(language: languageProvider())
            routinesOffline = isOffline()
            return
        }
        routinesLoading = true
        routinesError = nil
        var obj: [String: JSONValue] = [:]
        if refresh { obj["refresh"] = .bool(true) }
        let resp = await bridge.dispatch(type: "work.routine.list", payload: .object(obj))
        guard gen == scopeGeneration else { return }
        routinesLoading = false
        routinesLoaded = true
        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(WorkRoutineListResultDTO.self)
        {
            routines = decoded.items
            routinesOffline = decoded.offline || isOffline()
            routinesError = nil
            onRecordIsolation(nil, nil, nil, nil, decoded.items.map(\.id), nil)
        } else {
            routinesOffline = isOffline()
            routinesError = resolveRoutineError(code: resp.code, message: resp.message, fallbackKey: "work_routines_err_load_failed")
        }
    }

    public func loadNamedWebhooks(force: Bool = false) async {
        let gen = scopeGeneration
        if isDemoMode() {
            namedWebhooks = Wave6DemoFixtures.demoNamedWebhooks()
            namedWebhooksLoaded = true
            namedWebhooksLoading = false
            namedWebhooksError = nil
            return
        }
        if namedWebhooksLoaded && !force { return }
        namedWebhooksLoading = true
        namedWebhooksError = nil
        let resp = await bridge.dispatch(type: "work.routine.webhooks", payload: nil)
        guard gen == scopeGeneration else { return }
        namedWebhooksLoading = false
        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(WorkRoutineWebhooksResultDTO.self)
        {
            namedWebhooks = decoded.items
            namedWebhooksLoaded = true
            namedWebhooksError = nil
        } else {
            namedWebhooksError = nonEmpty(resp.message)
                ?? TownL10n.string("work_routines_filter_webhook_load_failed", language: languageProvider())
        }
    }

    public func openRoutineDetail(_ routine: RoutineRecordDTO) async {
        activeRoutineDetailId = routine.id
        if !isDemoMode() {
            await refreshRoutineDetail(routineId: routine.id)
        }
        await loadRoutineRuns(routineId: routine.id, reset: true)
    }

    public func closeRoutineDetail() {
        activeRoutineDetailId = nil
    }

    public func refreshRoutineDetail(routineId: String) async {
        let gen = scopeGeneration
        guard !isDemoMode() else { return }
        routineDetailLoading = true
        let resp = await bridge.dispatch(
            type: "work.routine.get",
            payload: .object(["routine_id": .string(routineId)])
        )
        guard gen == scopeGeneration else { return }
        routineDetailLoading = false
        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(WorkRoutineMutationResultDTO.self),
           let rt = decoded.routine
        {
            upsertRoutine(rt, prepend: false)
        }
    }

    @discardableResult
    public func saveRoutine(
        draft: RoutineFormDraft,
        workspace: WorkspaceLease? = nil,
        onWorkspaceChanged: (@MainActor () -> Void)? = nil
    ) async -> RoutineRecordDTO? {
        if let workspace, !workspace.isCurrent { return nil }
        let gen = scopeGeneration
        let lang = languageProvider()
        if let err = RoutineCadenceCodec.validateForm(draft) {
            let msg = TownL10n.string(err.localizationKey, language: lang)
            routineSaveError = msg
            onToast(msg, true)
            return nil
        }

        if isDemoMode() {
            demoMutated = true
            let now = ISO8601DateFormatter().string(from: Date())
            let builtCadenceJSON: JSONValue? = RoutineCadenceCodec.buildCadence(draft).flatMap { cad in
                guard let data = try? CoreBridgeCodec.encoder.encode(cad) else { return nil }
                return try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: data)
            }
            let saved: RoutineRecordDTO
            if draft.isEditing, let existing = routines.first(where: { $0.id == draft.editingId }) {
                var next = existing
                next.name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
                next.instruction = draft.instruction.trimmingCharacters(in: .whitespacesAndNewlines)
                next.cadence = builtCadenceJSON ?? existing.cadence
                next.mentionActorId = nonEmpty(draft.mentionActorId)
                next.modelOverride = nonEmpty(draft.modelOverride)
                next.reasoningEffortOverride = nonEmpty(draft.reasoningEffortOverride)
                next.workItemId = nonEmpty(draft.workItemId)
                next.missedRunGraceMinutes = Int(draft.missedRunGraceMinutesText.trimmingCharacters(in: .whitespacesAndNewlines))
                next.runsInMode = draft.effectiveRunsInModeApiValue
                next.resultsToMode = draft.effectiveResultsToModeApiValue
                next.resultsToTarget = draft.canonicalExternalTarget
                next.precheckCommand = nonEmpty(draft.precheckCommand)
                next.quietWhenUnchanged = draft.quietWhenUnchanged
                next.failLoudOnMissingSource = draft.failLoudOnMissingSource
                next.revision += 1
                next.updatedAt = now
                saved = next
                upsertRoutine(saved, prepend: false)
            } else {
                localSeq += 1
                saved = RoutineRecordDTO(
                    id: "rt_demo_\(localSeq)",
                    roomId: draft.roomId,
                    name: draft.name.trimmingCharacters(in: .whitespacesAndNewlines),
                    instruction: draft.instruction.trimmingCharacters(in: .whitespacesAndNewlines),
                    enabled: true,
                    revision: 1,
                    mentionActorId: nonEmpty(draft.mentionActorId),
                    cadence: builtCadenceJSON,
                    modelOverride: nonEmpty(draft.modelOverride),
                    reasoningEffortOverride: nonEmpty(draft.reasoningEffortOverride),
                    workItemId: nonEmpty(draft.workItemId),
                    missedRunGraceMinutes: Int(draft.missedRunGraceMinutesText.trimmingCharacters(in: .whitespacesAndNewlines)),
                    runsInMode: draft.effectiveRunsInModeApiValue,
                    resultsToMode: draft.effectiveResultsToModeApiValue,
                    resultsToTarget: draft.canonicalExternalTarget,
                    precheckCommand: nonEmpty(draft.precheckCommand),
                    quietWhenUnchanged: draft.quietWhenUnchanged,
                    failLoudOnMissingSource: draft.failLoudOnMissingSource,
                    createdByActorId: "act_alex",
                    createdAt: now,
                    updatedAt: now
                )
                upsertRoutine(saved, prepend: true)
            }
            routineSaveError = nil
            onToast(TownL10n.string("work_routines_toast_saved", language: lang), false)
            return saved
        }

        let payload: JSONValue? = draft.isEditing
            ? RoutineCadenceCodec.buildUpdatePayload(draft)
            : RoutineCadenceCodec.buildCreatePayload(draft)
        guard let payload else { return nil }

        routineSaveBusy = true
        routineSaveError = nil
        let action = draft.isEditing ? "work.routine.update" : "work.routine.create"
        let resp: ActionResponseDTO
        if let workspace {
            guard workspace.isCurrent else {
                routineSaveBusy = false
                return nil
            }
            resp = await bridge.dispatch(type: action, payload: payload, workspace: workspace)
            if resp.code == "WORKSPACE_CHANGED" {
                if gen == scopeGeneration { routineSaveBusy = false }
                workspace.invalidate()
                onWorkspaceChanged?()
                return nil
            }
            guard gen == scopeGeneration, workspace.isCurrent else {
                if gen == scopeGeneration { routineSaveBusy = false }
                return nil
            }
        } else {
            resp = await bridge.dispatch(type: action, payload: payload)
            guard gen == scopeGeneration else { return nil }
        }
        routineSaveBusy = false

        if resp.ok, let data = resp.data,
           let saved = (try? data.decode(WorkRoutineMutationResultDTO.self))?.routine
        {
            upsertRoutine(saved, prepend: !draft.isEditing)
            let statusLabelFn: (String) -> String = { st in
                switch st {
                case "manual_required": return TownL10n.string("work_routines_webhook_status_manual", language: lang)
                case "air_gapped_blocked": return TownL10n.string("work_routines_webhook_status_airgap", language: lang)
                case "forbidden": return TownL10n.string("work_routines_webhook_status_forbidden", language: lang)
                case "failed": return TownL10n.string("work_routines_webhook_status_failed", language: lang)
                default: return st.isEmpty ? "Failed" : st
                }
            }
            let formatEntryFn: (String, String, String) -> String = { provider, target, status in
                TownL10n.formatted("work_routines_webhook_toast_entry", language: lang, provider, target, status)
            }
            let formatEntryWithHintFn: (String, String, String, String) -> String = { provider, target, status, hint in
                TownL10n.formatted("work_routines_webhook_toast_entry_hint", language: lang, provider, target, status, hint)
            }
            let builtAlert = RoutineWebhookProvisioningFormatter.buildAlertState(
                routineId: saved.id,
                routineName: saved.name,
                entries: saved.webhookProvisioning,
                statusLabel: statusLabelFn,
                formatEntry: formatEntryFn,
                formatEntryWithHint: formatEntryWithHintFn
            )
            routineProvisioningAlerts.removeAll { $0.routineId == saved.id }
            if let builtAlert {
                routineProvisioningAlerts.insert(builtAlert, at: 0)
                onToast(builtAlert.summaryText, true)
            } else {
                onToast(TownL10n.string("work_routines_toast_saved", language: lang), false)
            }
            return saved
        } else {
            let msg = resolveRoutineError(code: resp.code, message: resp.message, fallbackKey: "work_routines_err_save_failed")
            routineSaveError = msg
            onToast(msg, true)
            return nil
        }
    }

    public func toggleRoutineEnabled(_ rt: RoutineRecordDTO, enabled: Bool) async {
        let gen = scopeGeneration
        guard routineBusyId == nil else { return }
        let lang = languageProvider()
        let toastKey = enabled ? "work_routines_toast_enabled" : "work_routines_toast_paused"

        if isDemoMode() {
            demoMutated = true
            var updated = rt
            updated.enabled = enabled
            updated.revision += 1
            upsertRoutine(updated, prepend: false)
            onToast(TownL10n.string(toastKey, language: lang), false)
            return
        }

        var optimistic = rt
        optimistic.enabled = enabled
        upsertRoutine(optimistic, prepend: false)
        routineBusyId = rt.id
        routinesError = nil

        let resp = await bridge.dispatch(
            type: "work.routine.update",
            payload: .object([
                "routine_id": .string(rt.id),
                "expected_revision": .number(Double(max(1, rt.revision))),
                "enabled": .bool(enabled),
            ])
        )
        guard gen == scopeGeneration else { return }
        routineBusyId = nil

        if resp.ok, let data = resp.data,
           let updated = (try? data.decode(WorkRoutineMutationResultDTO.self))?.routine
        {
            upsertRoutine(updated, prepend: false)
            onToast(TownL10n.string(toastKey, language: lang), false)
        } else {
            upsertRoutine(rt, prepend: false)
            let msg = resolveRoutineError(code: resp.code, message: resp.message, fallbackKey: "work_routines_err_update_failed")
            routinesError = msg
            onToast(msg, true)
        }
    }

    public func runRoutineNow(_ rt: RoutineRecordDTO) async {
        let gen = scopeGeneration
        guard routineRunBusyId == nil else { return }
        let lang = languageProvider()

        if isDemoMode() {
            demoMutated = true
            localSeq += 1
            let now = ISO8601DateFormatter().string(from: Date())
            var updated = rt
            updated.lastFireAt = now
            updated.lastFireStatus = "fired"
            upsertRoutine(updated, prepend: false)
            let newRun = RoutineRunDTO(
                id: "rtrun_demo_\(localSeq)",
                tenantId: "ten_demo",
                roomId: rt.roomId,
                routineId: rt.id,
                triggerKind: "manual",
                status: "succeeded",
                startedAt: now,
                finishedAt: now,
                summary: nonEmpty(rt.lastFireDetail) ?? rt.instruction,
                messageId: rt.roomId == Wave3DemoFixtures.weeklyRoomId ? Wave3DemoFixtures.weeklySummaryMessageId : nil,
                createdAt: now,
                updatedAt: now
            )
            var existing = routineRunsById[rt.id] ?? []
            existing.insert(newRun, at: 0)
            routineRunsById[rt.id] = existing
            onToast(TownL10n.string("work_routines_toast_triggered", language: lang), false)
            return
        }

        routineRunBusyId = rt.id
        let resp = await bridge.dispatch(
            type: "work.routine.runNow",
            payload: .object(["routine_id": .string(rt.id)])
        )
        guard gen == scopeGeneration else { return }
        routineRunBusyId = nil

        if resp.ok {
            onToast(TownL10n.string("work_routines_toast_triggered", language: lang), false)
            await loadRoutineRuns(routineId: rt.id, reset: true)
        } else {
            let msg = resolveRoutineError(code: resp.code, message: resp.message, fallbackKey: "work_routines_err_trigger_failed")
            onToast(msg, true)
        }
    }

    @discardableResult
    public func deleteRoutine(_ rt: RoutineRecordDTO) async -> Bool {
        let gen = scopeGeneration
        guard routineDeleteBusyId == nil else { return false }
        let lang = languageProvider()

        if isDemoMode() {
            demoMutated = true
            routines.removeAll { $0.id == rt.id }
            routineRunsById.removeValue(forKey: rt.id)
            routineProvisioningAlerts.removeAll { $0.routineId == rt.id }
            if activeRoutineDetailId == rt.id { activeRoutineDetailId = nil }
            onRecordIsolation(nil, nil, nil, nil, routines.map(\.id), nil)
            onToast(TownL10n.string("work_routines_toast_deleted", language: lang), false)
            return true
        }

        routineDeleteBusyId = rt.id
        let resp = await bridge.dispatch(
            type: "work.routine.delete",
            payload: .object(["routine_id": .string(rt.id)])
        )
        guard gen == scopeGeneration else { return false }
        routineDeleteBusyId = nil

        if resp.ok {
            routines.removeAll { $0.id == rt.id }
            routineRunsById.removeValue(forKey: rt.id)
            routineProvisioningAlerts.removeAll { $0.routineId == rt.id }
            if activeRoutineDetailId == rt.id { activeRoutineDetailId = nil }
            onRecordIsolation(nil, nil, nil, nil, routines.map(\.id), nil)
            onToast(TownL10n.string("work_routines_toast_deleted", language: lang), false)
            return true
        } else {
            let msg = resolveRoutineError(code: resp.code, message: resp.message, fallbackKey: "work_routines_err_delete_failed")
            onToast(msg, true)
            return false
        }
    }

    public func loadRoutineRuns(routineId: String, reset: Bool = true) async {
        let gen = scopeGeneration
        if isDemoMode() {
            if routineRunsById[routineId] == nil {
                routineRunsById[routineId] = Wave6DemoFixtures.demoRoutineRuns(
                    routineId: routineId,
                    language: languageProvider()
                )
            }
            return
        }
        let cursor = reset ? nil : routineRunsNextCursorById[routineId]
        if !reset && (cursor?.isEmpty ?? true) { return }

        if reset {
            routineRunsLoadingId = routineId
        } else {
            routineRunsLoadingMoreId = routineId
        }
        routineRunsErrorById.removeValue(forKey: routineId)

        var obj: [String: JSONValue] = [
            "routine_id": .string(routineId),
            "limit": .number(20),
        ]
        if let cursor, !cursor.isEmpty {
            obj["cursor"] = .string(cursor)
        }
        let resp = await bridge.dispatch(type: "work.routine.runs", payload: .object(obj))
        guard gen == scopeGeneration else { return }
        if routineRunsLoadingId == routineId { routineRunsLoadingId = nil }
        if routineRunsLoadingMoreId == routineId { routineRunsLoadingMoreId = nil }

        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(WorkRoutineRunListResultDTO.self)
        {
            if reset {
                routineRunsById[routineId] = decoded.items
            } else {
                var merged = routineRunsById[routineId] ?? []
                let existingIds = Set(merged.map(\.id))
                for item in decoded.items where !existingIds.contains(item.id) {
                    merged.append(item)
                }
                routineRunsById[routineId] = merged
            }
            if !decoded.nextCursor.isEmpty {
                routineRunsNextCursorById[routineId] = decoded.nextCursor
            } else {
                routineRunsNextCursorById.removeValue(forKey: routineId)
            }
        } else {
            routineRunsErrorById[routineId] = resolveRoutineError(
                code: resp.code,
                message: resp.message,
                fallbackKey: "work_routines_err_load_runs_failed"
            )
        }
    }

    public func cancelRoutineRun(routineId: String, runId: String) async {
        let gen = scopeGeneration
        let lang = languageProvider()
        guard !routineRunCancelingIds.contains(runId) else { return }

        if isDemoMode() {
            demoMutated = true
            if var runs = routineRunsById[routineId],
               let idx = runs.firstIndex(where: { $0.id == runId })
            {
                runs[idx].status = "canceled"
                runs[idx].cancellationRequestedAt = ISO8601DateFormatter().string(from: Date())
                routineRunsById[routineId] = runs
            }
            onToast(TownL10n.string("work_routines_run_toast_canceled", language: lang), false)
            return
        }

        routineRunCancelingIds.insert(runId)
        let resp = await bridge.dispatch(
            type: "work.routine.runCancel",
            payload: .object([
                "routine_id": .string(routineId),
                "run_id": .string(runId),
            ])
        )
        guard gen == scopeGeneration else { return }
        routineRunCancelingIds.remove(runId)

        if resp.ok {
            if let data = resp.data,
               let decoded = try? data.decode(WorkRoutineRunCancelResultDTO.self),
               let updated = decoded.run
            {
                if var runs = routineRunsById[routineId],
                   let idx = runs.firstIndex(where: { $0.id == runId })
                {
                    runs[idx] = updated
                    routineRunsById[routineId] = runs
                }
                let toastKey = decoded.accepted ? "work_routines_run_toast_accepted" : "work_routines_run_toast_canceled"
                onToast(TownL10n.string(toastKey, language: lang), false)
            } else {
                onToast(TownL10n.string("work_routines_run_toast_canceled", language: lang), false)
                await loadRoutineRuns(routineId: routineId, reset: true)
            }
        } else {
            let msg = resolveRoutineError(code: resp.code, message: resp.message, fallbackKey: "work_routines_err_cancel_run_failed")
            onToast(msg, true)
        }
    }

    public func dismissProvisioningAlerts() {
        routineProvisioningAlerts = []
    }

    private func upsertRoutine(_ rt: RoutineRecordDTO, prepend: Bool) {
        if let idx = routines.firstIndex(where: { $0.id == rt.id }) {
            routines[idx] = rt
        } else if prepend {
            routines.insert(rt, at: 0)
        } else {
            routines.append(rt)
        }
        onRecordIsolation(nil, nil, nil, nil, routines.map(\.id), nil)
    }

    private func resolveRoutineError(code: String?, message: String?, fallbackKey: String) -> String {
        let lang = languageProvider()
        switch code?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "CONFLICT", "REVISION_CONFLICT":
            return TownL10n.string("work_routines_err_conflict", language: lang)
        case "FORBIDDEN":
            return TownL10n.string("work_routines_err_forbidden", language: lang)
        case "UNAUTHORIZED":
            return TownL10n.string("work_routines_err_unauthorized", language: lang)
        case "NOT_FOUND":
            return TownL10n.string("work_routines_err_not_found", language: lang)
        case "RATE_LIMITED":
            return TownL10n.string("work_routines_err_rate_limited", language: lang)
        case "ROOM_ARCHIVED":
            return TownL10n.string("work_routines_err_room_archived", language: lang)
        case "LIMIT_REACHED":
            return TownL10n.string("work_routines_err_limit_reached", language: lang)
        case "UNSUPPORTED", "NOT_SUPPORTED":
            return TownL10n.string("work_routines_err_unsupported", language: lang)
        case "NOT_CONNECTED", "OFFLINE":
            return TownL10n.string("work_routines_err_not_connected", language: lang)
        case "TIMEOUT":
            return TownL10n.string("work_routines_err_timeout", language: lang)
        default:
            return nonEmpty(message) ?? TownL10n.string(fallbackKey, language: lang)
        }
    }

    // MARK: - Pocket Notes Operations (650ms Debounce + Outbox + Conflict + Structure + Send)

    public func refreshPocketNotes(refresh: Bool = false) async {
        let gen = scopeGeneration
        if isDemoMode() {
            seedDemoIfNeeded(language: languageProvider())
            pocketOffline = isOffline()
            return
        }
        pocketLoading = true
        pocketError = nil
        let resp = await bridge.dispatch(
            type: "work.pocket.list",
            payload: .object([
                "limit": .number(60),
                "refresh": .bool(refresh),
            ])
        )
        guard gen == scopeGeneration else { return }
        pocketLoading = false
        pocketLoaded = true
        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(WorkPocketListResultDTO.self)
        {
            if !decoded.today.isEmpty { pocketTodayDate = decoded.today }
            pocketNotes = decoded.items
            pocketOffline = decoded.offline || isOffline()
            pocketOutboxPending = decoded.outboxPending
            pocketExpectedUpdatedAt = decoded.expectedUpdatedAt ?? pocketExpectedUpdatedAt
            pocketError = nonEmpty(decoded.error)
            let status = WorkPocketLogic.parseSaveStatus(
                decoded.saveState,
                conflict: decoded.conflict,
                queuedOffline: decoded.outboxPending > 0
            )
            if !pocketDirty && pocketSaveStatus != .conflict {
                pocketDraftText = decoded.todayText
                pocketLastSavedContent = decoded.todayText
                pocketSaveStatus = status
            }
            if decoded.conflict {
                pocketSaveStatus = .conflict
                pocketConflictServerText = decoded.serverText
            }
        } else {
            pocketOffline = isOffline()
            pocketError = nonEmpty(resp.message)
        }
    }

    public func updatePocketDraft(_ nextText: String) {
        pocketDraftText = nextText
        let dirty = nextText != pocketLastSavedContent
        pocketDirty = dirty
        if dirty && pocketSaveStatus != .conflict {
            pocketSaveStatus = .saved // display status shows .unsaved because pocketDirty == true
        }
        onRecordIsolation(nil, nil, nil, nil, nil, dirty)
        pocketDebounceTask?.cancel()
        guard dirty else { return }
        let gen = scopeGeneration
        pocketDebounceTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 650_000_000)
            guard !Task.isCancelled, let self, self.scopeGeneration == gen else { return }
            await self.savePocketNoteNow(forceOverwrite: false)
        }
    }

    public func quickAddPocketLine(_ line: String) {
        let merged = WorkPocketLogic.appendQuickLine(currentDraft: pocketDraftText, quickLine: line)
        guard merged != pocketDraftText else { return }
        updatePocketDraft(merged)
    }

    public func flushPocketDraftIfDirty() {
        guard pocketDirty || pocketDraftText != pocketLastSavedContent else { return }
        pocketDebounceTask?.cancel()
        Task { await savePocketNoteNow(forceOverwrite: false) }
    }

    public func savePocketNoteNow(forceOverwrite: Bool = false) async {
        let gen = scopeGeneration
        pocketDebounceTask?.cancel()
        let contentToSave = pocketDraftText
        let lang = languageProvider()

        if isDemoMode() {
            demoMutated = true
            let now = ISO8601DateFormatter().string(from: Date())
            let updated = PocketNoteRecordDTO(
                date: pocketTodayDate,
                text: contentToSave,
                updatedAt: now
            )
            if let idx = pocketNotes.firstIndex(where: { $0.date == pocketTodayDate }) {
                pocketNotes[idx] = updated
            } else {
                pocketNotes.insert(updated, at: 0)
            }
            pocketLastSavedContent = contentToSave
            pocketExpectedUpdatedAt = now
            pocketConflictServerText = nil
            if isOffline() {
                pocketOutboxPending = max(1, pocketOutboxPending)
                pocketSaveStatus = .savedOffline
                pocketDirty = true
            } else {
                pocketOutboxPending = 0
                pocketSaveStatus = .saved
                pocketDirty = false
            }
            onRecordIsolation(nil, nil, nil, nil, nil, pocketDirty)
            return
        }

        pocketSaveStatus = .saving
        var obj: [String: JSONValue] = [
            "text": .string(contentToSave),
            "force_overwrite": .bool(forceOverwrite),
        ]
        if !forceOverwrite, let expected = pocketExpectedUpdatedAt, !expected.isEmpty {
            obj["expected_updated_at"] = .string(expected)
        }
        if let tenant = scopeKey?.tenantId, !tenant.isEmpty {
            obj["expected_tenant_id"] = .string(tenant)
        }

        let resp = await bridge.dispatch(type: "work.pocket.save", payload: .object(obj))
        guard gen == scopeGeneration else { return }

        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(WorkPocketSaveResultDTO.self)
        {
            let status = WorkPocketLogic.parseSaveStatus(
                decoded.saveState,
                conflict: decoded.conflict,
                queuedOffline: decoded.queuedOffline
            )
            pocketSaveStatus = status
            pocketOutboxPending = decoded.outboxPending
            if let exp = decoded.expectedUpdatedAt, !exp.isEmpty {
                pocketExpectedUpdatedAt = exp
            }
            if decoded.conflict {
                pocketConflictServerText = decoded.serverText
                pocketDirty = true
                return
            }
            if !decoded.note.date.isEmpty {
                if let idx = pocketNotes.firstIndex(where: { $0.date == decoded.note.date }) {
                    pocketNotes[idx] = decoded.note
                } else {
                    pocketNotes.insert(decoded.note, at: 0)
                }
            }
            pocketLastSavedContent = contentToSave
            pocketConflictServerText = nil
            pocketDirty = !(status == .saved && decoded.outboxPending == 0)
            pocketError = nonEmpty(decoded.error)
            onRecordIsolation(nil, nil, nil, nil, nil, pocketDirty)
        } else {
            pocketSaveStatus = .error
            pocketError = nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang)
        }
    }

    public func reloadLatestServerPocketNote() {
        guard let serverContent = pocketConflictServerText else { return }
        pocketDraftText = serverContent
        pocketLastSavedContent = serverContent
        pocketConflictServerText = nil
        pocketSaveStatus = .saved
        pocketDirty = false
        onRecordIsolation(nil, nil, nil, nil, nil, false)
    }

    public func structurePocketDraft() async {
        let gen = scopeGeneration
        let raw = pocketDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return }

        if isDemoMode() {
            pocketStructureResult = WorkPocketLogic.localPreviewStructure(raw)
            return
        }

        pocketStructureBusy = true
        let resp = await bridge.dispatch(
            type: "work.pocket.structure",
            payload: .object(["text": .string(raw)])
        )
        guard gen == scopeGeneration else { return }
        pocketStructureBusy = false
        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(StructuredPocketNoteDTO.self)
        {
            pocketStructureResult = decoded
        } else {
            pocketStructureResult = WorkPocketLogic.localPreviewStructure(raw)
        }
    }

    public func applyStructuredPocketNote() {
        guard let result = pocketStructureResult else { return }
        let next = WorkPocketLogic.applyStructuredNote(result)
        pocketStructureResult = nil
        updatePocketDraft(next)
        onToast(TownL10n.string("work_pocket_toast_structured", language: languageProvider()), false)
    }

    public func sendPocketToAnotherMe() async -> String? {
        let gen = scopeGeneration
        let raw = pocketDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return nil }
        let lang = languageProvider()
        flushPocketDraftIfDirty()

        if isDemoMode() {
            onToast(TownL10n.string("work_pocket_toast_sent_another_me", language: lang), false)
            return Wave3DemoFixtures.weeklyRoomId
        }

        pocketSendBusy = true
        let resp = await bridge.dispatch(
            type: "work.pocket.sendToAnotherMe",
            payload: .object(["text": .string(raw)])
        )
        guard gen == scopeGeneration else { return nil }
        pocketSendBusy = false
        if resp.ok {
            onToast(TownL10n.string("work_pocket_toast_sent_another_me", language: lang), false)
            let roomId = (try? resp.data?.decode(PocketSendToAnotherMeResultDTO.self))?.roomId
            return (roomId?.isEmpty == false) ? roomId : nil
        } else {
            onToast(nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang), true)
            return nil
        }
    }

    public func deletePocketNote(_ note: PocketNoteRecordDTO) async {
        let gen = scopeGeneration
        let lang = languageProvider()
        if isDemoMode() {
            demoMutated = true
            pocketNotes.removeAll { $0.date == note.date }
            onToast(TownL10n.string("work_pocket_toast_deleted", language: lang), false)
            return
        }

        pocketDeleteBusyDate = note.date
        let resp = await bridge.dispatch(
            type: "work.pocket.delete",
            payload: .object(["date": .string(note.date)])
        )
        guard gen == scopeGeneration else { return }
        pocketDeleteBusyDate = nil
        if resp.ok {
            pocketNotes.removeAll { $0.date == note.date }
            onToast(TownL10n.string("work_pocket_toast_deleted", language: lang), false)
        } else {
            onToast(nonEmpty(resp.message) ?? TownL10n.string("work_sync_failed", language: lang), true)
        }
    }

    private func nonEmpty(_ text: String?) -> String? {
        guard let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain

// MARK: - HelpersController (1:1 parity with Android HelpersController.kt & all 21 Go helpers.* actions)

@MainActor
@Observable
public final class HelpersController {
    // Scope & identity isolation
    public private(set) var scopeKey: WorkIdentityScopeKey?
    private var scopeGeneration: UInt64 = 0
    private var listRequest: UInt64 = 0
    private var detailRequest: UInt64 = 0
    private var completionPreviewSeq: UInt64 = 0

    // Main Helpers list & detail state
    public var helpers: [HelperDTO] = []
    public var recoveredDrafts: [HelperRecoveredDraftDTO] = []
    public var actorAvatars: [String: ResolvedAvatarDTO] = [:]
    public var offline: Bool = false
    public var loading: Bool = false
    public var loaded: Bool = false
    public var error: String?
    public var searchQuery: String = ""

    public var activeDetail: HelperDetailDTO?
    public var detailLoading: Bool = false
    public var busyAction: String?

    public var recommendation: HelperRecommendationDTO?
    public var completionPreview: HelperCompletionPreviewDTO?
    public var archiveImpact: HelperArchiveImpactDTO?

    // Dependencies
    private let bridge: any CoreBridgeClient
    private let canLoadList: (Bool) -> Bool
    private let canUseWorkspaceNetwork: () -> Bool
    private let isDemoMode: () -> Bool
    private let isOffline: () -> Bool
    private let languageProvider: () -> AppLanguagePreference
    private let onToast: (String, Bool) -> Void
    private let onRefreshScopes: ([String]) async -> Void
    private let onRecordIsolation: ([String]) -> Void

    var usePrimaryDemoFixtures = true
    private var demoSeedLanguage: AppLanguagePreference?
    private var demoMutated: Bool = false
    private var localSeq: Int = 100

    public init(
        bridge: any CoreBridgeClient,
        canLoadList: @escaping (Bool) -> Bool = { _ in true },
        canUseWorkspaceNetwork: @escaping () -> Bool = { true },
        isDemoMode: @escaping () -> Bool,
        isOffline: @escaping () -> Bool,
        languageProvider: @escaping () -> AppLanguagePreference,
        onToast: @escaping (String, Bool) -> Void,
        onRefreshScopes: @escaping ([String]) async -> Void,
        onRecordIsolation: @escaping ([String]) -> Void
    ) {
        self.bridge = bridge
        self.canLoadList = canLoadList
        self.canUseWorkspaceNetwork = canUseWorkspaceNetwork
        self.isDemoMode = isDemoMode
        self.isOffline = isOffline
        self.languageProvider = languageProvider
        self.onToast = onToast
        self.onRefreshScopes = onRefreshScopes
        self.onRecordIsolation = onRecordIsolation
    }

    // MARK: - Computed Projections

    public var grouped: HelperGroupedLists {
        HelpersOrganizer.partitionAndFilter(helpers: helpers, query: searchQuery)
    }

    public var activeHelpers: [HelperDTO] {
        helpers.filter { !$0.isArchived }
    }

    public var archivedHelpers: [HelperDTO] {
        helpers.filter(\.isArchived)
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
        scopeKey = nil
        scopeGeneration &+= 1
        completionPreviewSeq &+= 1
        helpers = []
        recoveredDrafts = []
        actorAvatars = [:]
        offline = false
        loading = false
        loaded = false
        error = nil
        searchQuery = ""
        activeDetail = nil
        detailLoading = false
        busyAction = nil
        recommendation = nil
        completionPreview = nil
        archiveImpact = nil
        demoSeedLanguage = nil
        demoMutated = false
    }

    private func seedDemoIfNeeded(language: AppLanguagePreference) {
        if !loaded || (!demoMutated && demoSeedLanguage != language) {
            seedDemo(language: language)
        }
    }

    private func seedDemo(language: AppLanguagePreference) {
        demoSeedLanguage = language
        let seeded = usePrimaryDemoFixtures ? Wave6DemoFixtures.demoHelpers(language: language) : []
        helpers = seeded
        recoveredDrafts = seeded.flatMap(\.recoveredDrafts)
        actorAvatars = usePrimaryDemoFixtures ? Wave6DemoFixtures.demoActorAvatars() : [:]
        offline = isOffline()
        loaded = true
        loading = false
        error = nil
        onRecordIsolation(seeded.map(\.id))
    }

    public func clearRecommendation() { recommendation = nil }
    public func clearCompletionPreview() {
        completionPreviewSeq &+= 1
        completionPreview = nil
    }
    public func clearArchiveImpact() { archiveImpact = nil }
    public func clearError() { error = nil }

    // MARK: - List & Detail

    func invalidateReads() {
        listRequest &+= 1
        detailRequest &+= 1
        loading = false
        detailLoading = false
    }

    public func loadHelpers(refresh: Bool = false) async {
        guard canLoadList(refresh) else { return }
        let gen = scopeGeneration
        if isDemoMode() {
            seedDemoIfNeeded(language: languageProvider())
            offline = isOffline()
            return
        }
        listRequest &+= 1
        let request = listRequest
        loading = true
        error = nil
        let resp = await bridge.dispatch(
            type: "helpers.list",
            payload: .object(["refresh": .bool(refresh)])
        )
        guard gen == scopeGeneration, request == listRequest else { return }
        loading = false
        guard canLoadList(refresh) else { return }
        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(HelpersScopeDTO.self)
        {
            if let scopeKey {
                guard scopeKey.hostId == decoded.hostId, scopeKey.tenantId == decoded.tenantId else { return }
            }
            loaded = true
            helpers = decoded.helpers
            recoveredDrafts = decoded.recoveredDrafts
            actorAvatars = decoded.actorAvatars
            offline = decoded.offline || isOffline()
            if let id = activeDetail?.helper.id {
                if let current = helpers.first(where: { $0.id == id }) {
                    syncActiveDetailIfMatching(current)
                    activeDetail?.offline = offline
                } else {
                    activeDetail = nil
                }
            }
            error = nil
            onRecordIsolation(decoded.helpers.map(\.id))
        } else {
            offline = isOffline()
            error = friendlyError(code: resp.code, message: resp.message)
        }
    }

    public func loadDetail(helperId: String, refresh: Bool = false, preserveError: Bool = false) async {
        let gen = scopeGeneration
        let cleanId = helperId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, canLoadList(refresh) else { return }

        if isDemoMode() {
            seedDemoIfNeeded(language: languageProvider())
            if let helper = helpers.first(where: { $0.id == cleanId }) {
                let existingMessages = activeDetail?.helper.id == cleanId ? activeDetail?.messages : nil
                let demoMessages: [MessageDTO] = existingMessages ?? [
                    MessageDTO(
                        id: "hmsg_\(cleanId)_1",
                        roomId: helper.roomId.isEmpty ? Wave3DemoFixtures.weeklyRoomId : helper.roomId,
                        author: ActorRefDTO(
                            id: helper.agentId.isEmpty ? helper.id : helper.agentId,
                            tenantId: "ten_demo",
                            kind: "agent",
                            displayName: helper.name
                        ),
                        rawMessage: helper.latestSummary.isEmpty ? helper.description : helper.latestSummary,
                        createdAt: helper.updatedAt
                    ),
                ]
                activeDetail = HelperDetailDTO(
                    helper: helper,
                    messages: demoMessages,
                    recoveredDrafts: helper.recoveredDrafts,
                    actorAvatars: actorAvatars,
                    offline: isOffline()
                )
            }
            detailLoading = false
            return
        }

        // Even refresh=false may fetch overview, messages and documents in Go.
        // Offline, only the list is a local read. Both detail screens can use it.
        guard canLoadList(true) else {
            await loadHelpers()
            return
        }
        detailRequest &+= 1
        let request = detailRequest
        detailLoading = true
        if !preserveError { error = nil }
        let resp = await bridge.dispatch(
            type: "helpers.detail",
            payload: .object([
                "helper_id": .string(cleanId),
                "refresh": .bool(refresh),
            ])
        )
        guard gen == scopeGeneration, request == detailRequest else { return }
        detailLoading = false
        guard canLoadList(true) else { return }
        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(HelperDetailDTO.self)
        {
            guard decoded.helper.id == cleanId,
                  decoded.helper.tenantId.isEmpty || decoded.helper.tenantId == scopeKey?.tenantId else { return }
            activeDetail = decoded
            for (k, v) in decoded.actorAvatars {
                actorAvatars[k] = v
            }
            if let idx = helpers.firstIndex(where: { $0.id == decoded.helper.id }) {
                helpers[idx] = decoded.helper
            }
            offline = decoded.offline || isOffline()
        } else if !preserveError {
            error = friendlyError(code: resp.code, message: resp.message)
        }
    }

    // MARK: - Recommend

    public func recommend(prompt: String, manualKind: HelperKind? = nil) async {
        let gen = scopeGeneration
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty && manualKind == nil {
            recommendation = nil
            return
        }
        if isDemoMode() {
            recommendation = HelpersOrganizer.recommendLocally(
                prompt: trimmed,
                existingHelpers: helpers,
                manualKind: manualKind
            )
            return
        }
        var obj: [String: JSONValue] = ["input": .string(trimmed)]
        if let manualKind { obj["kind_override"] = .string(manualKind.wireValue) }
        let resp = await bridge.dispatch(type: "helpers.recommend", payload: .object(obj))
        guard gen == scopeGeneration else { return }
        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(HelperRecommendationDTO.self)
        {
            recommendation = decoded
        } else {
            recommendation = HelpersOrganizer.recommendLocally(
                prompt: trimmed,
                existingHelpers: helpers,
                manualKind: manualKind
            )
        }
    }

    // MARK: - Create & Update

    @discardableResult
    public func createHelper(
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
        workspace: WorkspaceLease? = nil,
        onWorkspaceChanged: (@MainActor () -> Void)? = nil
    ) async -> HelperDTO? {
        if let workspace, !workspace.isCurrent { return nil }
        let gen = scopeGeneration
        let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanName.isEmpty else { return nil }
        let effectiveKey = (idempotencyKey?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? idempotencyKey!.trimmingCharacters(in: .whitespacesAndNewlines)
            : "mob_hlp_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))"

        if isDemoMode() {
            demoMutated = true
            localSeq += 1
            let now = ISO8601DateFormatter().string(from: Date())
            let allAvatars = CanonicalAvatarCatalog.entries
            let fig = allAvatars[(localSeq * 5) % max(1, allAvatars.count)].figure
            let helperId = "hlp_demo_\(localSeq)"
            var goals: [HelperGoalDTO] = []
            if !initialGoal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                goals.append(
                    HelperGoalDTO(
                        id: "goal_demo_\(localSeq)",
                        title: initialGoal.trimmingCharacters(in: .whitespacesAndNewlines),
                        doneCriteria: followUpAnswer.trimmingCharacters(in: .whitespacesAndNewlines),
                        status: "idle",
                        lessons: reusedLessons,
                        updatedAt: now
                    )
                )
            }
            var reminders: [HelperReminderDTO] = []
            if kind == .ongoing && enableReminder && reminderConfirmed {
                let hh = String(format: "%02d", reminderHour ?? 9)
                let mm = String(format: "%02d", reminderMinute ?? 0)
                reminders.append(
                    HelperReminderDTO(
                        id: "rem_demo_\(localSeq)",
                        routineId: "rt_rem_\(localSeq)",
                        name: cleanName,
                        scheduleSummary: "\(reminderCadence.capitalized) \(hh):\(mm)",
                        instruction: followUpAnswer,
                        enabled: true,
                        revision: 1
                    )
                )
            }
            var sources: [HelperSourceNoteDTO] = []
            if !sourceNoteTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !sourceNoteContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            {
                sources.append(
                    HelperSourceNoteDTO(
                        id: "src_demo_\(localSeq)",
                        title: sourceNoteTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? cleanName : sourceNoteTitle.trimmingCharacters(in: .whitespacesAndNewlines),
                        content: sourceNoteContent.trimmingCharacters(in: .whitespacesAndNewlines),
                        updatedAt: now
                    )
                )
            }
            let created = HelperDTO(
                id: helperId,
                tenantId: "ten_demo",
                agentId: "act_\(helperId)",
                roomId: Wave3DemoFixtures.weeklyRoomId,
                name: cleanName,
                kind: kind.wireValue,
                description: description.trimmingCharacters(in: .whitespacesAndNewlines),
                rule: rule.trimmingCharacters(in: .whitespacesAndNewlines),
                avatarKey: fig,
                activeGoalCount: goals.count,
                activeReminderCount: reminders.count,
                sourceCount: sources.count,
                latestSummary: description.trimmingCharacters(in: .whitespacesAndNewlines),
                updatedAt: now,
                goals: goals,
                reminders: reminders,
                sources: sources,
                confirmedLessons: reusedLessons,
                canDelete: true
            )
            helpers.insert(created, at: 0)
            onRecordIsolation(helpers.map(\.id))
            return created
        }

        if let workspace {
            guard workspace.isCurrent, workspace.scope == nil || canUseWorkspaceNetwork() else { return nil }
        }
        busyAction = "create"
        error = nil
        var obj: [String: JSONValue] = [
            "name": .string(cleanName),
            "kind": .string(kind.wireValue),
            "description": .string(description.trimmingCharacters(in: .whitespacesAndNewlines)),
            "idempotency_key": .string(effectiveKey),
        ]
        if !initialGoal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["initial_goal"] = .string(initialGoal.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !followUpAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["follow_up_answer"] = .string(followUpAnswer.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !rule.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["rule"] = .string(rule.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if enableReminder && reminderConfirmed && kind == .ongoing {
            obj["enable_reminder"] = .bool(true)
            obj["reminder_confirmed"] = .bool(true)
            let cad = reminderCadence.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            obj["reminder_cadence"] = .string(cad)
            if cad.isEmpty || cad == "daily" || cad == "weekly" {
                if let h = reminderHour { obj["reminder_hour"] = .number(Double(h)) }
                if let m = reminderMinute { obj["reminder_minute"] = .number(Double(m)) }
            }
            if let weekdays = reminderWeekdays, !weekdays.isEmpty {
                obj["reminder_weekdays"] = .array(weekdays.map { .string($0) })
            }
            obj["reminder_timezone"] = .string(TimeZone.current.identifier)
        }
        if !sourceNoteTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["source_note_title"] = .string(sourceNoteTitle.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !sourceNoteContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["source_note_content"] = .string(sourceNoteContent.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !sourceHelperId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["source_helper_id"] = .string(sourceHelperId.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !reusedLessons.isEmpty {
            obj["reused_lessons"] = .array(reusedLessons.map { .string($0) })
        }

        let resp: ActionResponseDTO
        if let workspace {
            guard workspace.isCurrent else {
                if gen == scopeGeneration { busyAction = nil }
                return nil
            }
            resp = await bridge.dispatch(type: "helpers.create", payload: .object(obj), workspace: workspace)
            if resp.code == "WORKSPACE_CHANGED" {
                if gen == scopeGeneration { busyAction = nil }
                onWorkspaceChanged?()
                workspace.invalidate()
                return nil
            }
            guard gen == scopeGeneration, workspace.isCurrent else {
                if gen == scopeGeneration { busyAction = nil }
                return nil
            }
        } else {
            resp = await bridge.dispatch(type: "helpers.create", payload: .object(obj))
            guard gen == scopeGeneration else { return nil }
        }
        busyAction = nil

        if resp.ok, let data = resp.data,
           let helperObj = data.objectValue?["helper"],
           let created = try? helperObj.decode(HelperDTO.self)
        {
            await onRefreshScopes(["helpers", "rooms", "work", "library"])
            guard gen == scopeGeneration, workspace?.isCurrent ?? true else { return nil }
            await loadHelpers(refresh: false)
            return created
        } else {
            let err = friendlyError(code: resp.code, message: resp.message)
            error = err
            onToast(err, true)
            let codeUpper = resp.code?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            if codeUpper == "HELPER_CREATED_INITIAL_GOAL_FAILED" || codeUpper == "HELPER_CREATED_SETUP_FAILED" {
                await onRefreshScopes(["helpers", "rooms", "work", "library"])
            }
            return nil
        }
    }

    @discardableResult
    public func updateHelper(
        helperId: String,
        patch: HelperUpdatePatch,
        confirmKindChange: Bool = false,
        workspace: WorkspaceLease? = nil,
        onWorkspaceChanged: (@MainActor () -> Void)? = nil
    ) async -> Bool {
        if let workspace, !workspace.isCurrent { return false }
        let gen = scopeGeneration
        if patch.isEmpty { return true }

        if isDemoMode() {
            demoMutated = true
            guard let idx = helpers.firstIndex(where: { $0.id == helperId }) else { return false }
            if let name = patch.name { helpers[idx].name = name }
            if let desc = patch.description { helpers[idx].description = desc }
            if let rule = patch.rule { helpers[idx].rule = rule }
            if let kind = patch.kind {
                let wasOngoing = helpers[idx].parsedKind == .ongoing
                helpers[idx].kind = kind.wireValue
                if wasOngoing && kind != .ongoing {
                    for i in helpers[idx].reminders.indices {
                        helpers[idx].reminders[i].enabled = false
                    }
                    helpers[idx].activeReminderCount = 0
                }
            }
            helpers[idx].updatedAt = ISO8601DateFormatter().string(from: Date())
            syncActiveDetailIfMatching(helpers[idx])
            return true
        }

        if let workspace {
            guard workspace.isCurrent, workspace.scope == nil || canUseWorkspaceNetwork() else { return false }
        }
        busyAction = "update"
        error = nil
        var obj: [String: JSONValue] = ["helper_id": .string(helperId)]
        if let name = patch.name { obj["name"] = .string(name) }
        if let desc = patch.description { obj["description"] = .string(desc) }
        if let rule = patch.rule { obj["rule"] = .string(rule) }
        if let kind = patch.kind { obj["kind"] = .string(kind.wireValue) }
        if confirmKindChange { obj["confirm_kind_change"] = .bool(true) }

        let resp: ActionResponseDTO
        if let workspace {
            guard workspace.isCurrent else {
                if gen == scopeGeneration { busyAction = nil }
                return false
            }
            resp = await bridge.dispatch(type: "helpers.update", payload: .object(obj), workspace: workspace)
            if resp.code == "WORKSPACE_CHANGED" {
                if gen == scopeGeneration { busyAction = nil }
                onWorkspaceChanged?()
                workspace.invalidate()
                return false
            }
            guard gen == scopeGeneration, workspace.isCurrent else {
                if gen == scopeGeneration { busyAction = nil }
                return false
            }
        } else {
            resp = await bridge.dispatch(type: "helpers.update", payload: .object(obj))
            guard gen == scopeGeneration else { return false }
        }
        busyAction = nil
        if resp.ok {
            await onRefreshScopes(["helpers", "library", "rooms"])
            guard gen == scopeGeneration, workspace?.isCurrent ?? true else { return false }
            await loadDetail(helperId: helperId, refresh: false)
            guard gen == scopeGeneration, workspace?.isCurrent ?? true else { return false }
            await loadHelpers(refresh: false)
            return true
        } else {
            let err = friendlyError(code: resp.code, message: resp.message)
            error = err
            onToast(err, true)
            return false
        }
    }

    // MARK: - Goals & Opt-In Completion Handoff

    @discardableResult
    public func addGoal(
        helperId: String,
        title: String,
        doneCriteria: String = "",
        reusedLessons: [String] = []
    ) async -> Bool {
        let gen = scopeGeneration
        let clean = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return false }

        if isDemoMode() {
            demoMutated = true
            localSeq += 1
            guard let idx = helpers.firstIndex(where: { $0.id == helperId }) else { return false }
            let now = ISO8601DateFormatter().string(from: Date())
            let goal = HelperGoalDTO(
                id: "goal_demo_\(localSeq)",
                title: clean,
                doneCriteria: doneCriteria.trimmingCharacters(in: .whitespacesAndNewlines),
                status: "idle",
                lessons: reusedLessons,
                updatedAt: now
            )
            helpers[idx].goals.insert(goal, at: 0)
            helpers[idx].activeGoalCount = helpers[idx].goals.filter { !$0.isCompleted }.count
            syncActiveDetailIfMatching(helpers[idx])
            return true
        }

        busyAction = "add_goal"
        error = nil
        var obj: [String: JSONValue] = [
            "helper_id": .string(helperId),
            "title": .string(clean),
            "idempotency_key": .string("mob_goal_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))"),
        ]
        if !doneCriteria.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["done_criteria"] = .string(doneCriteria.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !reusedLessons.isEmpty {
            obj["reused_lessons"] = .array(reusedLessons.map { .string($0) })
        }
        let resp = await bridge.dispatch(type: "helpers.goal.create", payload: .object(obj))
        guard gen == scopeGeneration else { return false }
        busyAction = nil
        if resp.ok {
            await onRefreshScopes(["helpers", "work"])
            await loadDetail(helperId: helperId, refresh: false)
            return true
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
            return false
        }
    }

    public func loadCompletionPreview(helperId: String, goalId: String) async {
        completionPreviewSeq &+= 1
        let reqSeq = completionPreviewSeq
        let gen = scopeGeneration
        completionPreview = nil
        error = nil

        if isDemoMode() {
            guard let helper = helpers.first(where: { $0.id == helperId }),
                  let goal = helper.goals.first(where: { $0.id == goalId || $0.workItemId == goalId })
            else { return }
            let targets = helpers
                .filter { !$0.isArchived && $0.id != helperId }
                .map { other in
                    HelperHandoffTargetDTO(
                        helperId: other.id,
                        name: other.name,
                        kind: other.kind,
                        description: other.description,
                        rule: other.rule,
                        summary: other.latestSummary,
                        updatedAt: other.updatedAt,
                        permitted: true
                    )
                }
            var items: [HelperHandoffCandidateItemDTO] = []
            if !goal.summary.isEmpty {
                items.append(
                    HelperHandoffCandidateItemDTO(
                        id: "item_summary_\(goal.id)",
                        title: goal.title,
                        detail: goal.summary,
                        sourceKind: "summary",
                        selected: false
                    )
                )
            }
            for (idx, lesson) in goal.lessons.enumerated() {
                items.append(
                    HelperHandoffCandidateItemDTO(
                        id: "item_lesson_\(goal.id)_\(idx)",
                        title: lesson,
                        detail: helper.name,
                        sourceKind: "lesson",
                        selected: false
                    )
                )
            }
            let blockedReason: String = goal.isRunning
                ? "work_still_running"
                : (goal.isWaitingDecision ? "pending_decision" : "")
            let preview = HelperCompletionPreviewDTO(
                helperId: helperId,
                goalId: goal.id,
                goalTitle: goal.title,
                recap: goal.summary,
                canComplete: blockedReason.isEmpty && !helper.isArchived,
                blockedReason: helper.isArchived ? "helper_archived" : blockedReason,
                previewSource: "demo",
                previewToken: "tok_\(goal.id)",
                items: items,
                targets: targets,
                staysActiveNote: true
            )
            completionPreview = HelpersOrganizer.sanitizeCompletionPreview(preview)
            return
        }

        busyAction = "complete_preview"
        let resp = await bridge.dispatch(
            type: "helpers.goal.completePreview",
            payload: .object([
                "helper_id": .string(helperId),
                "goal_id": .string(goalId),
            ])
        )
        guard gen == scopeGeneration, reqSeq == completionPreviewSeq else { return }
        busyAction = nil
        if resp.ok, let data = resp.data,
           var decoded = try? data.decode(HelperCompletionPreviewDTO.self)
        {
            if decoded.helperId.isEmpty { decoded.helperId = helperId }
            if decoded.goalId.isEmpty { decoded.goalId = goalId }
            if decoded.helperId.trimmingCharacters(in: .whitespacesAndNewlines) == helperId.trimmingCharacters(in: .whitespacesAndNewlines) {
                completionPreview = HelpersOrganizer.sanitizeCompletionPreview(decoded)
            }
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
        }
    }

    @discardableResult
    public func completeGoal(
        helperId: String,
        goalId: String,
        resolutionSummary: String,
        handoffTargetHelperId: String?,
        selectedItemIds: [String],
        previewToken: String = "",
        idempotencyKey: String? = nil
    ) async -> Bool {
        let gen = scopeGeneration
        let lang = languageProvider()
        if let activePreview = completionPreview,
           activePreview.helperId.trimmingCharacters(in: .whitespacesAndNewlines) == helperId.trimmingCharacters(in: .whitespacesAndNewlines),
           activePreview.goalId.trimmingCharacters(in: .whitespacesAndNewlines) == goalId.trimmingCharacters(in: .whitespacesAndNewlines),
           !activePreview.canComplete
        {
            let err = TownL10n.string(HelpersOrganizer.completionBlockedReasonKey(activePreview.blockedReason), language: lang)
            error = err
            onToast(err, true)
            return false
        }

        let cleanIds = Array(Set(selectedItemIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }))
        let cleanTarget = handoffTargetHelperId?.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanIds.isEmpty && (cleanTarget?.isEmpty ?? true) {
            let err = TownL10n.formatted("helpers_complete_pick_target_prompt", language: lang, cleanIds.count)
            error = err
            onToast(err, true)
            return false
        }

        if isDemoMode() {
            demoMutated = true
            guard let idx = helpers.firstIndex(where: { $0.id == helperId }),
                  let gIdx = helpers[idx].goals.firstIndex(where: { $0.id == goalId || $0.workItemId == goalId })
            else { return false }
            helpers[idx].goals[gIdx].status = "completed"
            if !resolutionSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                helpers[idx].goals[gIdx].summary = resolutionSummary.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            helpers[idx].activeGoalCount = helpers[idx].goals.filter { !$0.isCompleted }.count
            if let cleanTarget, !cleanTarget.isEmpty, !cleanIds.isEmpty,
               let tIdx = helpers.firstIndex(where: { $0.id == cleanTarget })
            {
                let handedItems = (completionPreview?.items ?? []).filter { cleanIds.contains($0.id) }
                for item in handedItems {
                    helpers[tIdx].sources.insert(
                        HelperSourceNoteDTO(
                            id: "src_ho_\(UUID().uuidString.prefix(8))",
                            title: item.title,
                            content: item.detail,
                            citation: helpers[idx].name,
                            updatedAt: ISO8601DateFormatter().string(from: Date())
                        ),
                        at: 0
                    )
                }
                helpers[tIdx].sourceCount = helpers[tIdx].sources.count
            }
            syncActiveDetailIfMatching(helpers[idx])
            completionPreview = nil
            let msg = cleanIds.isEmpty
                ? TownL10n.string("helpers_complete_done_toast", language: lang)
                : TownL10n.formatted("helpers_complete_handoff_done_toast", language: lang, cleanIds.count)
            onToast(msg, false)
            return true
        }

        let effectiveKey = (idempotencyKey?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            ? idempotencyKey!.trimmingCharacters(in: .whitespacesAndNewlines)
            : "mob_done_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))"

        busyAction = "complete_goal"
        error = nil
        var obj: [String: JSONValue] = [
            "helper_id": .string(helperId),
            "goal_id": .string(goalId),
            "expected_handoff_count": .number(Double(cleanIds.count)),
            "idempotency_key": .string(effectiveKey),
        ]
        if !resolutionSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["resolution_summary"] = .string(resolutionSummary.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !previewToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["preview_token"] = .string(previewToken.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if let cleanTarget, !cleanTarget.isEmpty, !cleanIds.isEmpty {
            obj["handoff_target_helper_id"] = .string(cleanTarget)
            obj["selected_item_ids"] = .array(cleanIds.map { .string($0) })
        }

        let resp = await bridge.dispatch(type: "helpers.goal.complete", payload: .object(obj))
        guard gen == scopeGeneration else { return false }
        busyAction = nil

        if resp.ok {
            completionPreview = nil
            error = nil
            let handedOff = Int(resp.data?.objectValue?["handed_off_count"]?.intValue ?? 0)
            let msg = handedOff > 0
                ? TownL10n.formatted("helpers_complete_handoff_done_toast", language: lang, handedOff)
                : TownL10n.string("helpers_complete_done_toast", language: lang)
            onToast(msg, false)
            await onRefreshScopes(["helpers", "work", "rooms"])
            await loadDetail(helperId: helperId, refresh: false)
            return true
        } else {
            let err = friendlyError(code: resp.code, message: resp.message)
            error = err
            onToast(err, true)
            let codeUpper = resp.code?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
            if codeUpper == "GOAL_COMPLETED_HANDOFF_FAILED" || codeUpper == "HANDOFF_COUNT_MISMATCH" {
                await onRefreshScopes(["helpers", "work", "rooms"])
                await loadDetail(helperId: helperId, refresh: false, preserveError: true)
            }
            return false
        }
    }

    // MARK: - Reminders (Explicit Opt-In Confirmation)

    @discardableResult
    public func configureReminder(
        helperId: String,
        routineId: String? = nil,
        enabled: Bool,
        confirmed: Bool,
        cadenceKind: String? = nil,
        hour: Int? = nil,
        minute: Int? = nil,
        weekdays: [String]? = nil,
        instruction: String = ""
    ) async -> Bool {
        let gen = scopeGeneration
        if enabled && !confirmed { return false }

        if isDemoMode() {
            demoMutated = true
            guard let idx = helpers.firstIndex(where: { $0.id == helperId }) else { return false }
            let cad = (cadenceKind?.isEmpty == false ? cadenceKind! : "daily")
            let hh = String(format: "%02d", hour ?? 9)
            let mm = String(format: "%02d", minute ?? 0)
            if let routineId, let rIdx = helpers[idx].reminders.firstIndex(where: { $0.routineId == routineId || $0.id == routineId }) {
                helpers[idx].reminders[rIdx].enabled = enabled
                helpers[idx].reminders[rIdx].pausedByArchive = false
                if !instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    helpers[idx].reminders[rIdx].instruction = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
                }
            } else if enabled {
                localSeq += 1
                helpers[idx].reminders.append(
                    HelperReminderDTO(
                        id: "rem_demo_\(localSeq)",
                        routineId: "rt_rem_\(localSeq)",
                        roomId: helpers[idx].roomId,
                        name: helpers[idx].name,
                        scheduleSummary: "\(cad.capitalized) \(hh):\(mm)",
                        instruction: instruction.trimmingCharacters(in: .whitespacesAndNewlines),
                        enabled: true,
                        revision: 1
                    )
                )
            }
            helpers[idx].activeReminderCount = helpers[idx].reminders.filter(\.enabled).count
            syncActiveDetailIfMatching(helpers[idx])
            return true
        }

        busyAction = "reminder"
        error = nil
        let resolvedCadence = cadenceKind?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let effectiveCadence = (resolvedCadence?.isEmpty == false)
            ? resolvedCadence
            : ((enabled && (routineId?.isEmpty ?? true)) ? "daily" : nil)

        var obj: [String: JSONValue] = [
            "helper_id": .string(helperId),
            "enabled": .bool(enabled),
            "confirmed": .bool(confirmed),
        ]
        if let routineId, !routineId.isEmpty { obj["routine_id"] = .string(routineId) }
        if let effectiveCadence {
            obj["cadence_kind"] = .string(effectiveCadence)
            if effectiveCadence == "daily" || effectiveCadence == "weekly" {
                obj["hour"] = .number(Double(hour ?? 9))
                obj["minute"] = .number(Double(minute ?? 0))
            }
        }
        if let weekdays, !weekdays.isEmpty {
            obj["weekdays"] = .array(weekdays.map { .string($0) })
        }
        obj["timezone"] = .string(TimeZone.current.identifier)
        if !instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["instruction"] = .string(instruction.trimmingCharacters(in: .whitespacesAndNewlines))
        }

        let resp = await bridge.dispatch(type: "helpers.reminder.configure", payload: .object(obj))
        guard gen == scopeGeneration else { return false }
        busyAction = nil
        if resp.ok {
            await onRefreshScopes(["helpers", "work"])
            await loadDetail(helperId: helperId, refresh: false)
            return true
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
            return false
        }
    }

    // MARK: - Sources & Save From Conversation

    @discardableResult
    public func addSource(
        helperId: String,
        title: String,
        content: String,
        citation: String = "",
        originRoomId: String = "",
        originMessageId: String = ""
    ) async -> Bool {
        let gen = scopeGeneration
        let cleanContent = content.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanContent.isEmpty else { return false }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)

        if isDemoMode() {
            demoMutated = true
            localSeq += 1
            guard let idx = helpers.firstIndex(where: { $0.id == helperId }) else { return false }
            let src = HelperSourceNoteDTO(
                id: "src_demo_\(localSeq)",
                documentId: "doc_demo_\(localSeq)",
                title: cleanTitle.isEmpty ? String(cleanContent.prefix(32)) : cleanTitle,
                content: cleanContent,
                citation: citation.trimmingCharacters(in: .whitespacesAndNewlines),
                originRoomId: originRoomId,
                originMessageId: originMessageId,
                updatedAt: ISO8601DateFormatter().string(from: Date())
            )
            helpers[idx].sources.insert(src, at: 0)
            helpers[idx].sourceCount = helpers[idx].sources.count
            syncActiveDetailIfMatching(helpers[idx])
            return true
        }

        busyAction = "add_source"
        var obj: [String: JSONValue] = [
            "helper_id": .string(helperId),
            "title": .string(cleanTitle),
            "content": .string(cleanContent),
        ]
        if !citation.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            obj["citation"] = .string(citation.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if !originRoomId.isEmpty { obj["origin_room_id"] = .string(originRoomId) }
        if !originMessageId.isEmpty { obj["origin_message_id"] = .string(originMessageId) }

        let resp = await bridge.dispatch(type: "helpers.source.add", payload: .object(obj))
        guard gen == scopeGeneration else { return false }
        busyAction = nil
        if resp.ok {
            await onRefreshScopes(["helpers", "library"])
            await loadDetail(helperId: helperId, refresh: false)
            return true
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
            return false
        }
    }

    public func deleteSource(helperId: String, sourceId: String) async {
        let gen = scopeGeneration
        if isDemoMode() {
            demoMutated = true
            guard let idx = helpers.firstIndex(where: { $0.id == helperId }) else { return }
            helpers[idx].sources.removeAll { $0.id == sourceId }
            helpers[idx].sourceCount = helpers[idx].sources.count
            syncActiveDetailIfMatching(helpers[idx])
            return
        }

        busyAction = "delete_source"
        let resp = await bridge.dispatch(
            type: "helpers.source.delete",
            payload: .object([
                "helper_id": .string(helperId),
                "source_id": .string(sourceId),
            ])
        )
        guard gen == scopeGeneration else { return }
        busyAction = nil
        if resp.ok {
            await onRefreshScopes(["helpers", "library"])
            await loadDetail(helperId: helperId, refresh: false)
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
        }
    }

    @discardableResult
    public func saveSnippetFromConversation(
        mode: String,
        targetHelperId: String?,
        newHelperName: String?,
        newHelperKind: HelperKind,
        title: String,
        content: String,
        citation: String,
        originRoomId: String,
        originMessageId: String,
        workspace: WorkspaceLease? = nil,
        onWorkspaceChanged: (@MainActor () -> Void)? = nil
    ) async -> Bool {
        if let workspace, !workspace.isCurrent { return false }
        let gen = scopeGeneration
        let lang = languageProvider()
        if isDemoMode() {
            if mode == "existing", let hid = targetHelperId {
                let ok = await addSource(
                    helperId: hid,
                    title: title,
                    content: content,
                    citation: citation,
                    originRoomId: originRoomId,
                    originMessageId: originMessageId
                )
                guard workspace?.isCurrent ?? true else { return false }
                if ok {
                    onToast(TownL10n.string("helpers_save_snippet_done_toast", language: lang), false)
                }
                return ok
            } else if let name = newHelperName, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                let created = await createHelper(
                    name: name,
                    kind: newHelperKind,
                    description: title,
                    sourceNoteTitle: title,
                    sourceNoteContent: content,
                    workspace: workspace,
                    onWorkspaceChanged: onWorkspaceChanged
                )
                guard workspace?.isCurrent ?? true else { return false }
                if created != nil {
                    onToast(TownL10n.string("helpers_save_snippet_done_toast", language: lang), false)
                    return true
                }
                return false
            }
            return false
        }

        if let workspace {
            guard workspace.isCurrent, workspace.scope == nil || canUseWorkspaceNetwork() else { return false }
        }
        busyAction = "from_conversation"
        let isReuse = mode == "existing"
        var obj: [String: JSONValue] = [
            "confirmed": .bool(true),
            "action": .string(isReuse ? "reuse_helper" : "create_helper"),
            "source_room_id": .string(originRoomId),
            "source_message_ids": originMessageId.isEmpty ? .array([]) : .array([.string(originMessageId)]),
            "confirmed_summary": .string(content.trimmingCharacters(in: .whitespacesAndNewlines)),
            "note_title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines)),
        ]
        if isReuse, let targetHelperId, !targetHelperId.isEmpty {
            obj["target_helper_id"] = .string(targetHelperId)
            obj["reuse_mode"] = .string("save_note")
        }
        if !isReuse, let newHelperName, !newHelperName.isEmpty {
            obj["name"] = .string(newHelperName.trimmingCharacters(in: .whitespacesAndNewlines))
            obj["kind"] = .string(newHelperKind.wireValue)
            obj["description"] = .string(title.trimmingCharacters(in: .whitespacesAndNewlines))
        }

        let planPayload: JSONValue = .object([
            "room_id": .string(originRoomId),
            "message_id": .string(originMessageId),
            "content": .string(content.trimmingCharacters(in: .whitespacesAndNewlines)),
        ])
        let planResp: ActionResponseDTO
        if let workspace {
            guard workspace.isCurrent else {
                busyAction = nil
                return false
            }
            planResp = await bridge.dispatch(
                type: "helpers.fromConversation.plan",
                payload: planPayload,
                workspace: workspace
            )
            if planResp.code == "WORKSPACE_CHANGED" {
                if gen == scopeGeneration { busyAction = nil }
                onWorkspaceChanged?()
                workspace.invalidate()
                return false
            }
            guard gen == scopeGeneration, workspace.isCurrent else {
                if gen == scopeGeneration { busyAction = nil }
                return false
            }
        } else {
            planResp = await bridge.dispatch(
                type: "helpers.fromConversation.plan",
                payload: planPayload
            )
            guard gen == scopeGeneration else { return false }
        }
        _ = planResp

        let resp: ActionResponseDTO
        if let workspace {
            guard workspace.isCurrent else {
                if gen == scopeGeneration { busyAction = nil }
                return false
            }
            resp = await bridge.dispatch(
                type: "helpers.fromConversation.commit",
                payload: .object(obj),
                workspace: workspace
            )
            if resp.code == "WORKSPACE_CHANGED" {
                if gen == scopeGeneration { busyAction = nil }
                onWorkspaceChanged?()
                workspace.invalidate()
                return false
            }
            guard gen == scopeGeneration, workspace.isCurrent else {
                if gen == scopeGeneration { busyAction = nil }
                return false
            }
        } else {
            resp = await bridge.dispatch(type: "helpers.fromConversation.commit", payload: .object(obj))
            guard gen == scopeGeneration else { return false }
        }
        busyAction = nil
        if resp.ok {
            onToast(TownL10n.string("helpers_save_snippet_done_toast", language: lang), false)
            await onRefreshScopes(["helpers", "library", "rooms"])
            guard gen == scopeGeneration, workspace?.isCurrent ?? true else { return false }
            await loadHelpers(refresh: false)
            return true
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
            return false
        }
    }

    // MARK: - Archive / Restore / Remove Collaboration / Delete / Message / Drafts

    public func loadArchivePreview(helperId: String) async {
        let gen = scopeGeneration
        archiveImpact = nil
        if isDemoMode() {
            guard let helper = helpers.first(where: { $0.id == helperId }) else { return }
            let running = helper.goals.filter(\.isRunning).map(\.title)
            let incomplete = helper.goals.filter { !$0.isCompleted }.map(\.title)
            let activeRems = helper.reminders.filter(\.enabled).map(\.name)
            archiveImpact = HelperArchiveImpactDTO(
                helperId: helper.id,
                helperName: helper.name,
                kind: helper.kind,
                runningCount: max(helper.runningCount, running.count),
                runningItems: running,
                incompleteGoalCount: incomplete.count,
                incompleteGoals: incomplete,
                pendingDecisionCount: helper.pendingDecisions.count,
                activeReminderCount: activeRems.count,
                activeReminders: activeRems,
                collaborationRoomCount: helper.removableCollaborations.count,
                canArchiveImmediately: max(helper.runningCount, running.count) == 0,
                dispositions: max(helper.runningCount, running.count) > 0 ? [
                    HelperArchiveDispositionDTO(id: "wait", labelKey: "helpers_archive_disposition_wait", destructive: false),
                    HelperArchiveDispositionDTO(id: "stop_and_archive", labelKey: "helpers_archive_disposition_stop", destructive: true),
                ] : []
            )
            return
        }

        busyAction = "archive_preview"
        let resp = await bridge.dispatch(
            type: "helpers.archive.preview",
            payload: .object(["helper_id": .string(helperId)])
        )
        guard gen == scopeGeneration else { return }
        busyAction = nil
        if resp.ok, let data = resp.data,
           let decoded = try? data.decode(HelperArchiveImpactDTO.self)
        {
            archiveImpact = decoded
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
        }
    }

    @discardableResult
    public func archiveHelper(helperId: String, disposition: String = "") async -> Bool {
        let gen = scopeGeneration
        let lang = languageProvider()
        if isDemoMode() {
            demoMutated = true
            guard let idx = helpers.firstIndex(where: { $0.id == helperId }) else { return false }
            if disposition == "wait" {
                archiveImpact = nil
                return false
            }
            helpers[idx].archivedAt = ISO8601DateFormatter().string(from: Date())
            helpers[idx].readOnly = true
            helpers[idx].runningCount = 0
            for i in helpers[idx].reminders.indices where helpers[idx].reminders[i].enabled {
                helpers[idx].reminders[i].enabled = false
                helpers[idx].reminders[i].pausedByArchive = true
            }
            helpers[idx].activeReminderCount = 0
            syncActiveDetailIfMatching(helpers[idx])
            archiveImpact = nil
            onToast(TownL10n.string("helpers_archive_done_toast", language: lang), false)
            return true
        }

        busyAction = "archive"
        var obj: [String: JSONValue] = ["helper_id": .string(helperId)]
        if !disposition.isEmpty { obj["disposition"] = .string(disposition) }
        let resp = await bridge.dispatch(type: "helpers.archive", payload: .object(obj))
        guard gen == scopeGeneration else { return false }
        busyAction = nil
        if resp.ok {
            archiveImpact = nil
            onToast(TownL10n.string("helpers_archive_done_toast", language: lang), false)
            await onRefreshScopes(["helpers", "rooms", "work"])
            await loadHelpers(refresh: false)
            await loadDetail(helperId: helperId, refresh: false)
            return true
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
            return false
        }
    }

    @discardableResult
    public func restoreHelper(helperId: String) async -> Bool {
        let gen = scopeGeneration
        let lang = languageProvider()
        if isDemoMode() {
            demoMutated = true
            guard let idx = helpers.firstIndex(where: { $0.id == helperId }) else { return false }
            // Restoring preserves original kind, NEVER backfills or auto-enables paused reminders.
            helpers[idx].archivedAt = nil
            helpers[idx].readOnly = false
            syncActiveDetailIfMatching(helpers[idx])
            onToast(TownL10n.string("helpers_restore_done_toast", language: lang), false)
            return true
        }

        busyAction = "restore"
        let resp = await bridge.dispatch(
            type: "helpers.restore",
            payload: .object(["helper_id": .string(helperId)])
        )
        guard gen == scopeGeneration else { return false }
        busyAction = nil
        if resp.ok {
            onToast(TownL10n.string("helpers_restore_done_toast", language: lang), false)
            await onRefreshScopes(["helpers", "rooms", "work"])
            await loadHelpers(refresh: false)
            await loadDetail(helperId: helperId, refresh: false)
            return true
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
            return false
        }
    }

    @discardableResult
    public func removeFromCollaboration(helperId: String, roomId: String) async -> Bool {
        let gen = scopeGeneration
        let lang = languageProvider()
        if isDemoMode() {
            demoMutated = true
            guard let idx = helpers.firstIndex(where: { $0.id == helperId }) else { return false }
            helpers[idx].collaborationRooms.removeAll { $0.roomId == roomId }
            syncActiveDetailIfMatching(helpers[idx])
            onToast(TownL10n.string("helpers_remove_collab_done_toast", language: lang), false)
            return true
        }

        busyAction = "remove_collab"
        let resp = await bridge.dispatch(
            type: "helpers.removeFromCollaboration",
            payload: .object([
                "helper_id": .string(helperId),
                "room_id": .string(roomId),
            ])
        )
        guard gen == scopeGeneration else { return false }
        busyAction = nil
        if resp.ok {
            onToast(TownL10n.string("helpers_remove_collab_done_toast", language: lang), false)
            await onRefreshScopes(["helpers", "rooms"])
            await loadDetail(helperId: helperId, refresh: false)
            return true
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
            return false
        }
    }

    @discardableResult
    public func deleteHelper(helperId: String, confirmName: String) async -> Bool {
        let gen = scopeGeneration
        let lang = languageProvider()
        if isDemoMode() {
            demoMutated = true
            guard let helper = helpers.first(where: { $0.id == helperId }),
                  helper.name == confirmName.trimmingCharacters(in: .whitespacesAndNewlines),
                  helper.runningCount == 0
            else { return false }
            helpers.removeAll { $0.id == helperId }
            if activeDetail?.helper.id == helperId { activeDetail = nil }
            onRecordIsolation(helpers.map(\.id))
            onToast(TownL10n.string("helpers_delete_done_toast", language: lang), false)
            return true
        }

        busyAction = "delete"
        let resp = await bridge.dispatch(
            type: "helpers.delete",
            payload: .object([
                "helper_id": .string(helperId),
                "confirm_name": .string(confirmName.trimmingCharacters(in: .whitespacesAndNewlines)),
            ])
        )
        guard gen == scopeGeneration else { return false }
        busyAction = nil
        if resp.ok {
            if activeDetail?.helper.id == helperId { activeDetail = nil }
            onToast(TownL10n.string("helpers_delete_done_toast", language: lang), false)
            await onRefreshScopes(["helpers", "rooms", "work", "library"])
            await loadHelpers(refresh: false)
            return true
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
            return false
        }
    }

    @discardableResult
    public func sendMessage(helperId: String, text: String) async -> Bool {
        let gen = scopeGeneration
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return false }
        let lang = languageProvider()

        if isDemoMode() {
            demoMutated = true
            guard let helper = helpers.first(where: { $0.id == helperId }), !helper.isArchived else { return false }
            if isOffline() {
                onToast(TownL10n.string("helpers_detail_queued_offline_toast", language: lang), false)
                return true
            }
            localSeq += 1
            let msg = MessageDTO(
                id: "hmsg_demo_\(localSeq)",
                roomId: helper.roomId.isEmpty ? Wave3DemoFixtures.weeklyRoomId : helper.roomId,
                author: ActorRefDTO(id: "act_alex", tenantId: "ten_demo", kind: "human", displayName: "Alex"),
                rawMessage: clean,
                createdAt: ISO8601DateFormatter().string(from: Date())
            )
            if var detail = activeDetail, detail.helper.id == helperId {
                detail.messages.append(msg)
                activeDetail = detail
            }
            return true
        }

        busyAction = "send_message"
        let resp = await bridge.dispatch(
            type: "helpers.sendMessage",
            payload: .object([
                "helper_id": .string(helperId),
                "text": .string(clean),
                "idempotency_key": .string("mob_hmsg_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))"),
            ])
        )
        guard gen == scopeGeneration else { return false }
        busyAction = nil
        if resp.ok {
            let queued = resp.data?.objectValue?["queued"]?.boolValue ?? false
            if queued {
                onToast(TownL10n.string("helpers_detail_queued_offline_toast", language: lang), false)
            }
            await loadDetail(helperId: helperId, refresh: false)
            return true
        } else {
            onToast(friendlyError(code: resp.code, message: resp.message), true)
            return false
        }
    }

    public func dismissRecoveredDraft(draftId: String, helperId: String) async {
        let gen = scopeGeneration
        if isDemoMode() {
            demoMutated = true
            recoveredDrafts.removeAll { $0.id == draftId }
            if let idx = helpers.firstIndex(where: { $0.id == helperId }) {
                helpers[idx].recoveredDrafts.removeAll { $0.id == draftId }
                syncActiveDetailIfMatching(helpers[idx])
            }
            return
        }

        let resp = await bridge.dispatch(
            type: "helpers.draft.dismiss",
            payload: .object(["draft_id": .string(draftId)])
        )
        guard gen == scopeGeneration else { return }
        if resp.ok {
            recoveredDrafts.removeAll { $0.id == draftId }
            await loadDetail(helperId: helperId, refresh: false)
        }
    }

    // MARK: - Private

    private func syncActiveDetailIfMatching(_ helper: HelperDTO) {
        if var detail = activeDetail, detail.helper.id == helper.id {
            detail.helper = helper
            detail.recoveredDrafts = helper.recoveredDrafts
            activeDetail = detail
        }
    }

    private func friendlyError(code: String?, message: String?) -> String {
        let lang = languageProvider()
        switch code?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() {
        case "HELPER_CREATED_INITIAL_GOAL_FAILED":
            return TownL10n.string("helpers_error_initial_goal_partial", language: lang)
        case "HELPER_CREATED_SETUP_FAILED":
            return TownL10n.string("helpers_error_create_setup_partial", language: lang)
        case "GOAL_COMPLETED_HANDOFF_FAILED":
            return TownL10n.string("helpers_error_handoff_partial", language: lang)
        case "HANDOFF_COUNT_MISMATCH":
            return TownL10n.string("helpers_error_handoff_mismatch", language: lang)
        case "STALE_PREVIEW_TOKEN", "PREVIEW_EXPIRED":
            return TownL10n.string("helpers_error_handoff_stale", language: lang)
        case "NATIVE_UNAVAILABLE", "RUNTIME_REQUIRED":
            return TownL10n.string("helpers_error_runtime_required", language: lang)
        default:
            if let m = message?.trimmingCharacters(in: .whitespacesAndNewlines), !m.isEmpty {
                return m
            }
            return TownL10n.string("helpers_error_load", language: lang)
        }
    }
}

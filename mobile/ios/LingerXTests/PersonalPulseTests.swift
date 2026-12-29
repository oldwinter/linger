import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

/// Deterministic controllable bridge spy for verifying P1-1 workspace-stamped dispatches,
/// P2-2/P2-3 concurrent feedback interleaving, and P2-4 re-entrancy guards under Swift 6.
private actor PulseTestBridge: CoreBridgeClient {
    struct RecordedCall: Sendable {
        let type: String
        let payload: JSONValue?
        let stamped: Bool
        let scope: String?
        let generation: UInt64?
    }

    var calls: [RecordedCall] = []
    var failFeedbackKeys: Set<String> = []
    var failFeedbackActions: Set<String>? = nil
    var failBriefCategories: Set<String> = []
    var rejectWorkspaceChangedTypes: Set<String> = []
    var rejectWorkspaceChangedKeys: Set<String>? = nil
    var rejectWorkspaceChangedCode: String = "WORKSPACE_CHANGED"
    var holdNextDispatchesCount: Int = 0
    var holdActionTypes: Set<String>? = nil
    private var heldContinuations: [CheckedContinuation<Void, Never>] = []
    var moments: [PersonalMomentItemDTO]
    var overflowMoments: [PersonalMomentItemDTO] = []
    var referenceDay: String = "2026-12-29"
    var curation: PersonalPulseCurationDTO
    var curationLoadFails: Bool = false
    var saveToPocketFails: Bool = false
    var generatingRemaining: Int = 0
    var ideaCounter: Int = 0

    init(
        moments: [PersonalMomentItemDTO] = [
            PersonalMomentItemDTO(
                key: "mom_a",
                category: "goal_proof",
                kind: "checkpoint_ready",
                title: "Release checkpoint ready",
                summary: "CoreBridge checks passed.",
                timestamp: "2026-12-29T06:40:00Z",
                sourceLabel: "Goal progress",
                isNew: true,
                topicSignature: "release-checkpoint"
            ),
            PersonalMomentItemDTO(
                key: "mom_b",
                category: "reflections",
                kind: "meeting_digest",
                title: "Design review notes",
                summary: "Keep mute copy honest.",
                timestamp: "2026-12-29T06:00:00Z",
                sourceLabel: "Meeting notes",
                topicSignature: "design-review"
            ),
        ],
        curation: PersonalPulseCurationDTO = PersonalPulseCurationDTO(
            focusPrompt: "Watch mobile blockers",
            mutedTopics: ["Daily dependency bumps", "Newsletters"],
            autoNightlyEnabled: true,
            localMorningHour: 8,
            timezone: "America/New_York",
            updatedAt: "2026-12-29T06:00:00Z"
        )
    ) {
        self.moments = moments
        self.curation = curation
    }

    func setOptions(
        failFeedbackKeys: Set<String>? = nil,
        failFeedbackActions: Set<String>? = nil,
        failBriefCategories: Set<String>? = nil,
        rejectWorkspaceChangedTypes: Set<String>? = nil,
        rejectWorkspaceChangedKeys: Set<String>? = nil,
        rejectWorkspaceChangedCode: String? = nil,
        holdNextDispatchesCount: Int? = nil,
        holdActionTypes: Set<String>? = nil,
        curationLoadFails: Bool? = nil,
        saveToPocketFails: Bool? = nil,
        generatingRemaining: Int? = nil,
        moments: [PersonalMomentItemDTO]? = nil,
        overflowMoments: [PersonalMomentItemDTO]? = nil,
        referenceDay: String? = nil,
        curation: PersonalPulseCurationDTO? = nil
    ) {
        if let failFeedbackKeys { self.failFeedbackKeys = failFeedbackKeys }
        if let failFeedbackActions { self.failFeedbackActions = failFeedbackActions }
        if let failBriefCategories { self.failBriefCategories = failBriefCategories }
        if let rejectWorkspaceChangedTypes { self.rejectWorkspaceChangedTypes = rejectWorkspaceChangedTypes }
        if let rejectWorkspaceChangedKeys { self.rejectWorkspaceChangedKeys = rejectWorkspaceChangedKeys }
        if let rejectWorkspaceChangedCode { self.rejectWorkspaceChangedCode = rejectWorkspaceChangedCode }
        if let holdNextDispatchesCount {
            self.holdNextDispatchesCount = holdNextDispatchesCount
            self.holdActionTypes = holdActionTypes
        } else if let holdActionTypes {
            self.holdActionTypes = holdActionTypes
        }
        if let curationLoadFails { self.curationLoadFails = curationLoadFails }
        if let saveToPocketFails { self.saveToPocketFails = saveToPocketFails }
        if let generatingRemaining { self.generatingRemaining = generatingRemaining }
        if let moments { self.moments = moments }
        if let overflowMoments { self.overflowMoments = overflowMoments }
        if let referenceDay { self.referenceDay = referenceDay }
        if let curation { self.curation = curation }
    }

    func releaseNextHeld() {
        guard !heldContinuations.isEmpty else { return }
        let cont = heldContinuations.removeFirst()
        cont.resume()
    }

    func releaseAllHeld() {
        let all = heldContinuations
        heldContinuations.removeAll()
        for c in all { c.resume() }
    }

    func heldCount() -> Int { heldContinuations.count }
    func recordedCalls() -> [RecordedCall] { calls }

    func start(config: StartConfigDTO) async throws {}
    func stop() async -> Int32 { 0 }
    func diagnostics() async -> CoreBridgeDiagnostics { CoreBridgeDiagnostics(isNativeActive: true, isRunning: true) }
    func eventStream() async -> AsyncStream<EventEnvelopeDTO> { AsyncStream { $0.finish() } }
    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        SnapshotResponseDTO(ok: true, rev: 1)
    }
    func snapshot(scopes: [String], roomId: String?, workspace: WorkspaceLease) async -> SnapshotResponseDTO {
        SnapshotResponseDTO(ok: true, rev: 1)
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        calls.append(RecordedCall(type: type, payload: payload, stamped: false, scope: nil, generation: nil))
        return ActionResponseDTO(ok: false, code: "UNSTAMPED_FORBIDDEN", message: "unstamped dispatch forbidden")
    }

    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        guard workspace.isCurrent else {
            return ActionResponseDTO(ok: false, code: "WORKSPACE_CHANGED")
        }
        calls.append(
            RecordedCall(
                type: type,
                payload: payload,
                stamped: true,
                scope: workspace.scope,
                generation: workspace.generation
            )
        )
        let shouldHold = holdNextDispatchesCount > 0
            && (holdActionTypes?.contains(type) ?? (type != "pulse.brief.markSeen"))
        if shouldHold {
            holdNextDispatchesCount -= 1
            await withCheckedContinuation { cont in
                heldContinuations.append(cont)
            }
        }
        guard workspace.isCurrent else {
            return ActionResponseDTO(ok: false, code: "WORKSPACE_CHANGED")
        }
        if rejectWorkspaceChangedTypes.contains(type) {
            let momentKey = payload?.objectValue?["moment_key"]?.stringValue ?? ""
            if rejectWorkspaceChangedKeys == nil || rejectWorkspaceChangedKeys?.contains(momentKey) == true {
                return ActionResponseDTO(ok: false, code: rejectWorkspaceChangedCode)
            }
        }
        return respond(type: type, payload: payload)
    }

    private func respond(type: String, payload: JSONValue?) -> ActionResponseDTO {
        switch type {
        case "pulse.brief.get":
            let cat = payload?.objectValue?["category"]?.stringValue ?? "all"
            if failBriefCategories.contains(cat) {
                return ActionResponseDTO(ok: false, rev: 1, code: "INTERNAL", message: "category brief failed")
            }
            let filtered = moments.filter { item in
                (cat.isEmpty || cat == "all" || item.category == cat) && !item.muted && item.snoozedUntil.isEmpty
            }
            let filteredOverflow = overflowMoments.filter { item in
                (cat.isEmpty || cat == "all" || item.category == cat) && !item.muted && item.snoozedUntil.isEmpty
            }
            let isGen = generatingRemaining > 0
            if generatingRemaining > 0 { generatingRemaining -= 1 }
            let ed = PersonalMomentsEditionResponseDTO(
                editionSlot: "morning",
                referenceDay: referenceDay,
                generatedAt: "2026-12-29T07:00:00Z",
                headline: "Today's Brief",
                moments: filtered,
                generating: isGen,
                curatedCount: filtered.count,
                overflowMoments: filteredOverflow
            )
            let dto = PersonalPulseBriefDTO(
                edition: ed,
                curation: curationLoadFails ? nil : curation,
                curationLoaded: !curationLoadFails,
                demo: false
            )
            return ActionResponseDTO(ok: true, rev: 1, data: try? JSONValue.from(dto))
        case "pulse.brief.markSeen":
            let dto = PersonalPulseSeenDTO(lastSeenAt: "2026-12-29T07:05:00Z", demo: false)
            return ActionResponseDTO(ok: true, rev: 1, data: try? JSONValue.from(dto))
        case "pulse.moment.feedback":
            let key = payload?.objectValue?["moment_key"]?.stringValue ?? ""
            let action = payload?.objectValue?["action"]?.stringValue ?? ""
            if failFeedbackKeys.contains(key),
               (failFeedbackActions == nil || failFeedbackActions?.contains(action) == true)
            {
                return ActionResponseDTO(ok: false, rev: 1, code: "ACTION_FAILED", message: "transient failure")
            }
            let res = PersonalMomentFeedbackResponseDTO(
                momentKey: key,
                action: action,
                snoozedUntil: action == "follow_up_later" ? "2026-12-29T15:00:00Z" : "",
                muted: action == "stay_silent",
                savedToPocketNote: action == "keep_note" && !saveToPocketFails,
                updatedAt: "2026-12-29T07:06:00Z"
            )
            return ActionResponseDTO(ok: true, rev: 1, data: try? JSONValue.from(PersonalPulseFeedbackResultDTO(result: res, demo: false)))
        case "pulse.preferences.get":
            if curationLoadFails {
                return ActionResponseDTO(ok: false, rev: 1, code: "ACTION_FAILED", message: "curation unavailable")
            }
            return ActionResponseDTO(ok: true, rev: 1, data: try? JSONValue.from(PersonalPulsePreferencesDTO(curation: curation, demo: false)))
        case "pulse.preferences.update":
            let focus = payload?.objectValue?["focus_prompt"]?.stringValue ?? curation.focusPrompt
            let muted = payload?.objectValue?["muted_topics"]?.arrayValue?.compactMap(\.stringValue) ?? curation.mutedTopics
            let nightly = payload?.objectValue?["auto_nightly_enabled"]?.boolValue ?? curation.autoNightlyEnabled
            let hour = payload?.objectValue?["local_morning_hour"]?.intValue.map(Int.init) ?? curation.localMorningHour
            let tz = payload?.objectValue?["timezone"]?.stringValue ?? curation.timezone
            curation = PersonalPulseCurationDTO(
                focusPrompt: focus,
                mutedTopics: muted,
                autoNightlyEnabled: nightly,
                localMorningHour: hour,
                timezone: tz,
                updatedAt: "2026-12-29T07:10:00Z"
            )
            return ActionResponseDTO(ok: true, rev: 1, data: try? JSONValue.from(PersonalPulsePreferencesDTO(curation: curation, demo: false)))
        case "pulse.idea.create":
            ideaCounter += 1
            let title = payload?.objectValue?["title"]?.stringValue ?? ""
            let summary = payload?.objectValue?["summary"]?.stringValue ?? ""
            let idea = PersonalIdeaDTO(id: "idea_\(ideaCounter)", title: title, summary: summary)
            return ActionResponseDTO(ok: true, rev: 1, data: try? JSONValue.from(PersonalPulseIdeaResultDTO(idea: idea, demo: false)))
        default:
            return ActionResponseDTO(ok: false, code: "UNKNOWN")
        }
    }
}

final class PersonalPulseTests: XCTestCase {
    func testValidationHelpersAndStructuredCodeOnlyErrorSanitization() {
        XCTAssertEqual(PersonalPulseValidation.clampMorningHour(-2), 0)
        XCTAssertEqual(PersonalPulseValidation.clampMorningHour(29), 23)
        XCTAssertEqual(PersonalPulseValidation.formatMorningHour(7), "07:00")
        XCTAssertEqual(PersonalPulseValidation.formatMorningHour(21), "21:00")
        XCTAssertEqual(
            PersonalPulseValidation.normalizeMutedTopics([" Newsletters ", "newsletters", "", "CI noise"]),
            ["Newsletters", "CI noise"]
        )

        // P3-3: Strictly structured error codes (never raw prose).
        let safeFallback = PersonalPulseValidation.safeErrorMessage(
            code: "ACTION_FAILED",
            fallbackKey: "pulse_err_load",
            language: .en
        )
        XCTAssertEqual(safeFallback, TownL10n.string("pulse_err_load", language: .en))

        let authMsg = PersonalPulseValidation.safeErrorMessage(
            code: "UNAUTHORIZED",
            fallbackKey: "pulse_err_load",
            language: .en
        )
        XCTAssertEqual(authMsg, TownL10n.string("offline_workspace_banner_detail_auth_required", language: .en))

        let timeoutMsg = PersonalPulseValidation.safeErrorMessage(
            code: "TIMEOUT",
            fallbackKey: "pulse_err_load",
            language: .en
        )
        XCTAssertEqual(timeoutMsg, TownL10n.string("offline_workspace_banner_detail_timeout", language: .en))
    }

    @MainActor
    func testP1WorkspaceStampedDispatchAndStaleLeaseCancellation() async throws {
        let spy = PulseTestBridge()
        let leaseA = try XCTUnwrap(WorkspaceLease(scope: "ws_alpha", generation: 7))
        let leaseB = try XCTUnwrap(WorkspaceLease(scope: "ws_beta", generation: 8))
        var activeLease: WorkspaceLease? = leaseA

        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { activeLease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        await ctrl.loadBrief(refresh: false)
        XCTAssertTrue(ctrl.loaded)
        XCTAssertEqual(ctrl.edition?.moments.count, 2)

        // Every dispatched pulse.* action MUST carry the exact WorkspaceLease stamp.
        let calls = await spy.recordedCalls()
        XCTAssertFalse(calls.isEmpty)
        for call in calls {
            XCTAssertTrue(call.stamped, "Action \(call.type) must use workspace-stamped dispatch")
            XCTAssertEqual(call.scope, "ws_alpha")
            XCTAssertEqual(call.generation, 7)
        }

        // Switching workspace invalidates leaseA and rejects any write attempted under stale leaseA.
        leaseA.invalidate()
        activeLease = leaseB
        ctrl.reset()

        let staleIdeaOK = await ctrl.captureIdea(title: "Stale write", summary: "", workspace: leaseA)
        XCTAssertFalse(staleIdeaOK)
        let afterCalls = await spy.recordedCalls()
        XCTAssertFalse(afterCalls.contains(where: { $0.type == "pulse.idea.create" }))
    }

    @MainActor
    func testP1UnloadedCurationBlocksSaveAndPreservesServerTimezoneAndMutes() async throws {
        let spy = PulseTestBridge()
        await spy.setOptions(curationLoadFails: true)
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_prefs", generation: 1))

        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        // 1. Brief loads with curation_loaded=false -> savePreferences MUST block and dispatch zero updates.
        await ctrl.loadBrief(refresh: false)
        XCTAssertFalse(ctrl.curationLoaded)
        XCTAssertNotNil(ctrl.curationLoadErrorMessage)

        let blockedSave = await ctrl.savePreferences(
            focusPrompt: "Would wipe mutes",
            mutedTopics: [],
            autoNightlyEnabled: false,
            localMorningHour: 6
        )
        XCTAssertFalse(blockedSave)
        XCTAssertEqual(ctrl.prefsErrorMessage, TownL10n.string("pulse_prefs_load_failed", language: .en))
        let callsBeforeReload = await spy.recordedCalls()
        XCTAssertFalse(callsBeforeReload.contains(where: { $0.type == "pulse.preferences.update" }))

        // 2. Reload curation cleanly -> edit ONLY focusPrompt -> server timezone & mutes preserved!
        await spy.setOptions(curationLoadFails: false)
        await ctrl.reloadPreferences()
        XCTAssertTrue(ctrl.curationLoaded)
        XCTAssertEqual(ctrl.curation?.timezone, "America/New_York")

        let savedOK = await ctrl.savePreferences(
            focusPrompt: "Watch Wave 3 release milestones",
            mutedTopics: ["Daily dependency bumps", "Newsletters"],
            autoNightlyEnabled: true,
            localMorningHour: 8
        )
        XCTAssertTrue(savedOK)
        let callsAfterSave = await spy.recordedCalls()
        let updateCall = try XCTUnwrap(callsAfterSave.last(where: { $0.type == "pulse.preferences.update" }))
        XCTAssertNil(updateCall.payload?.objectValue?["timezone"], "Must never overwrite server timezone with device timezone")
        XCTAssertNil(updateCall.payload?.objectValue?["muted_topics"], "Must not rewrite unchanged muted_topics")
        XCTAssertEqual(ctrl.curation?.timezone, "America/New_York")
        XCTAssertEqual(ctrl.curation?.mutedTopics, ["Daily dependency bumps", "Newsletters"])
    }

    @MainActor
    func testP1HonestStaySilentNoticeAndP2PocketNoteFalseAndSnoozeUndo() async throws {
        let spy = PulseTestBridge()
        await spy.setOptions(saveToPocketFails: true)
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_fb", generation: 1))
        var toasts: [(String, Bool)] = []

        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en },
            onToast: { msg, isErr in toasts.append((msg, isErr)) }
        )
        await ctrl.loadBrief(refresh: false)
        let first = try XCTUnwrap(ctrl.edition?.moments.first)

        // P2-1: saved_to_pocket_note == false MUST NOT set savedPocketKeys or success toast!
        await ctrl.submitFeedback(item: first, action: .saveToPocket)
        XCTAssertFalse(ctrl.savedPocketKeys.contains(first.key))
        XCTAssertFalse(toasts.contains(where: { $0.0 == TownL10n.string("pulse_toast_saved_pocket", language: .en) }))
        XCTAssertTrue(toasts.contains(where: { $0.0 == TownL10n.string("pulse_err_save_pocket", language: .en) && $0.1 }))

        // Snooze 8h IS undoable: commit shows canUndo=true banner, Undo sends acknowledge and restores.
        await ctrl.submitFeedback(item: first, action: .snooze8h)
        XCTAssertEqual(ctrl.edition?.moments.count, 1)
        XCTAssertEqual(ctrl.undoBanner?.canUndo, true)
        XCTAssertEqual(ctrl.undoBanner?.messageKey, "pulse_toast_snoozed")

        await ctrl.undoLastFeedback()
        XCTAssertNil(ctrl.undoBanner)
        XCTAssertEqual(ctrl.edition?.moments.count, 2)

        // P1-3: stay_silent surfaces honest non-undoable 30-day mute notice; undoLastFeedback is a strict no-op.
        let callsBeforeMute = await spy.recordedCalls()
        let feedbackCountBeforeMute = callsBeforeMute.filter { $0.type == "pulse.moment.feedback" }.count
        await ctrl.submitFeedback(item: first, action: .lessLikeThis)
        XCTAssertEqual(ctrl.edition?.moments.count, 1)
        XCTAssertEqual(ctrl.undoBanner?.canUndo, false)
        XCTAssertEqual(ctrl.undoBanner?.messageKey, "pulse_muted_notice_30d")

        await ctrl.undoLastFeedback()
        let callsAfterNoop = await spy.recordedCalls()
        let feedbackCountAfterNoop = callsAfterNoop.filter { $0.type == "pulse.moment.feedback" }.count
        XCTAssertEqual(feedbackCountAfterNoop, feedbackCountBeforeMute + 1)
        XCTAssertEqual(ctrl.edition?.moments.count, 1)
    }

    @MainActor
    func testP2RollbackIsolationFilterCheckDoubleSubmitAndUnicodeScalarBounds() async throws {
        let spy = PulseTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_race", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        await ctrl.loadBrief(refresh: false)
        let momA = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_a" })) // goal_proof
        let momB = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_b" })) // reflections

        // P2-2 + P2-3 Probe 1: Snooze A (fails) + Mute B (succeeds) concurrently ->
        // Undo stays nil while in-flight; when A fails, A rolls back while B stays muted (NEVER revived!).
        await spy.setOptions(
            failFeedbackKeys: ["mom_a"],
            holdNextDispatchesCount: 2,
            holdActionTypes: ["pulse.moment.feedback"]
        )
        let taskA = Task { await ctrl.submitFeedback(item: momA, action: .snooze8h) }
        let taskB = Task { await ctrl.submitFeedback(item: momB, action: .lessLikeThis) }
        while await spy.heldCount() < 2 {
            await Task.yield()
        }
        XCTAssertNil(ctrl.undoBanner, "Undo banner must never appear before feedback commits")

        await spy.releaseAllHeld()
        await taskA.value
        await taskB.value
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_a"])
        XCTAssertEqual(ctrl.undoBanner?.moment.key, "mom_b")
        XCTAssertEqual(ctrl.undoBanner?.canUndo, false)

        // P2-3 Probe 2: Snooze A (goal_proof) -> switch to reflections -> Undo A ->
        // A MUST NOT be inserted into reflections list!
        await spy.setOptions(failFeedbackKeys: [])
        await ctrl.submitFeedback(item: momA, action: .snooze8h)
        XCTAssertEqual(ctrl.undoBanner?.canUndo, true)

        await ctrl.selectCategory(.reflections)
        XCTAssertEqual(ctrl.category, .reflections)

        await ctrl.undoLastFeedback()
        XCTAssertNil(ctrl.undoBanner)
        XCTAssertFalse(ctrl.edition?.moments.contains(where: { $0.key == "mom_a" }) ?? true)

        // P2-5: 601 surrogate-pair emoji rejected with zero truncation; 600 accepted intact.
        let over600 = String(repeating: "\u{1F600}", count: 601)
        let rejected = await ctrl.captureIdea(title: "Emoji over", summary: over600)
        XCTAssertFalse(rejected)
        XCTAssertEqual(ctrl.ideaErrorMessage, TownL10n.string("pulse_idea_notes_too_long", language: .en))

        // P2-4: Concurrent double-submit of captureIdea dispatches EXACTLY 1 pulse.idea.create.
        let exact600 = String(repeating: "\u{1F600}", count: 600)
        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.idea.create"])
        let ideaTask1 = Task { await ctrl.captureIdea(title: "Double tap", summary: exact600) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }
        let secondImmediate = await ctrl.captureIdea(title: "Double tap", summary: exact600)
        XCTAssertFalse(secondImmediate)
        await spy.releaseAllHeld()
        let firstOK = await ideaTask1.value
        XCTAssertTrue(firstOK)
        let ideaCalls = await spy.recordedCalls().filter { $0.type == "pulse.idea.create" }
        XCTAssertEqual(ideaCalls.count, 1)
        XCTAssertEqual(ideaCalls.first?.payload?.objectValue?["summary"]?.stringValue, exact600)
    }

    @MainActor
    func testP2BoundedGeneratingPollingAndP3OverflowFiltering() async throws {
        let spy = PulseTestBridge()
        await spy.setOptions(generatingRemaining: 2)
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_poll", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en },
            generatingPollIntervalNs: 1_000_000,
            maxGeneratingPolls: 6
        )

        ctrl.setScreenVisible(true)
        await ctrl.loadBrief(refresh: true)
        // Wait briefly for bounded refresh=false polling to complete 2 polls and stop when generating == false.
        for _ in 0..<100 where ctrl.edition?.generating == true {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertEqual(ctrl.edition?.generating, false)
        let briefCalls = await spy.recordedCalls().filter { $0.type == "pulse.brief.get" }
        let refreshFlags = briefCalls.map { $0.payload?.objectValue?["refresh"]?.boolValue ?? false }
        XCTAssertEqual(refreshFlags, [true, false, false])

        // P3-1: MockCoreBridge filters overflow moments identically to curated moments.
        let mock = MockCoreBridge()
        let mockLease = WorkspaceLease()
        let goalResp = await mock.dispatch(
            type: "pulse.brief.get",
            payload: .object(["category": .string("goal_proof")]),
            workspace: mockLease
        )
        let goalBrief = try XCTUnwrap(try? goalResp.data?.decode(PersonalPulseBriefDTO.self))
        XCTAssertEqual(goalBrief.edition.moments.count, 1)
        XCTAssertEqual(goalBrief.edition.overflowMoments.count, 0)
    }

    @MainActor
    func testR4P1DelayedCallbackAfterWorkspaceSwitchNeverMutatesOrRollsBackIntoNewWorkspace() async throws {
        let momA = PersonalMomentItemDTO(
            key: "mom_a",
            category: "goal_proof",
            kind: "checkpoint_ready",
            title: "Workspace A card",
            summary: "Belongs strictly to workspace A."
        )
        let momNewOnly = PersonalMomentItemDTO(
            key: "new_only",
            category: "goal_proof",
            kind: "checkpoint_ready",
            title: "Workspace B card",
            summary: "Belongs strictly to workspace B."
        )
        let spy = PulseTestBridge(moments: [momA])
        let leaseA = try XCTUnwrap(WorkspaceLease(scope: "ws_a", generation: 1))
        let leaseB = try XCTUnwrap(WorkspaceLease(scope: "ws_b", generation: 2))
        var activeLease: WorkspaceLease? = leaseA

        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { activeLease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        // 1. Load workspace A ([mom_a]).
        await ctrl.loadBrief(refresh: false)
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_a"])

        // 2. Switch to workspace B and load [new_only].
        leaseA.invalidate()
        activeLease = leaseB
        ctrl.reset()
        await spy.setOptions(moments: [momNewOnly])
        await ctrl.loadBrief(refresh: false)
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["new_only"])

        let callsBeforeStale = await spy.recordedCalls()
        let feedbackCountBefore = callsBeforeStale.filter { $0.type == "pulse.moment.feedback" }.count

        // 3. Delayed callback from workspace A fires AFTER workspace B loaded -> MUST be a no-op with 0 POSTs!
        await ctrl.submitFeedback(item: momA, action: .snooze8h, workspace: leaseA)
        await ctrl.submitFeedback(item: momA, action: .snooze8h, workspace: leaseB)
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["new_only"])
        let callsAfterStale = await spy.recordedCalls()
        let feedbackCountAfter = callsAfterStale.filter { $0.type == "pulse.moment.feedback" }.count
        XCTAssertEqual(feedbackCountAfter, feedbackCountBefore)

        // 4. Server rejecting an active feedback with WORKSPACE_CHANGED or STALE_SCOPE MUST skip rollback.
        await spy.setOptions(
            rejectWorkspaceChangedTypes: ["pulse.moment.feedback"],
            rejectWorkspaceChangedCode: "STALE_SCOPE"
        )
        await ctrl.submitFeedback(item: momNewOnly, action: .snooze8h, workspace: leaseB)
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), [])
        XCTAssertNil(ctrl.errorMessage)
    }

    @MainActor
    func testR4P1PreferencesDraftPerFieldDirtyTrackingPreservesPolledMutesAndTimezone() async throws {
        let initialCuration = PersonalPulseCurationDTO(
            focusPrompt: "Initial focus",
            mutedTopics: [],
            autoNightlyEnabled: true,
            localMorningHour: 8,
            timezone: "America/New_York",
            updatedAt: "2026-12-29T06:00:00Z"
        )
        let spy = PulseTestBridge(curation: initialCuration)
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_prefs_r4", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        // 1. Sheet hydrates when server has mutedTopics = [].
        await ctrl.loadBrief(refresh: false)
        var draft = PersonalPulsePreferencesDraft()
        let loadedCuration = try XCTUnwrap(ctrl.curation)
        draft.syncWithLive(loadedCuration)
        XCTAssertEqual(draft.mutedTopics, [])

        // 2. User edits ONLY focusPrompt.
        draft.setFocusPrompt("Focus only edit")
        XCTAssertTrue(draft.focusDirty)
        XCTAssertFalse(draft.mutedTopicsDirty)

        // 3. Background poll arrives with newly added muted topic ["topic_x"].
        let polledCuration = PersonalPulseCurationDTO(
            focusPrompt: "Initial focus",
            mutedTopics: ["topic_x"],
            autoNightlyEnabled: true,
            localMorningHour: 8,
            timezone: "America/New_York",
            updatedAt: "2026-12-29T06:05:00Z"
        )
        await spy.setOptions(curation: polledCuration)
        await ctrl.loadBrief(refresh: false)
        XCTAssertEqual(ctrl.curation?.mutedTopics, ["topic_x"])

        // Even before re-syncing draft (and after syncWithLive), toPatch() MUST NOT emit muted_topics!
        let patchBeforeSync = draft.toPatch()
        XCTAssertEqual(patchBeforeSync.focusPrompt, "Focus only edit")
        XCTAssertNil(patchBeforeSync.mutedTopics)

        let updatedLive = try XCTUnwrap(ctrl.curation)
        draft.syncWithLive(updatedLive)
        XCTAssertEqual(draft.focusPrompt, "Focus only edit")
        XCTAssertEqual(draft.mutedTopics, ["topic_x"])

        let savedOK = await ctrl.savePreferences(patch: draft.toPatch(), workspace: lease)
        XCTAssertTrue(savedOK)
        let recorded = await spy.recordedCalls()
        let putCall = try XCTUnwrap(recorded.last(where: { $0.type == "pulse.preferences.update" }))
        XCTAssertEqual(putCall.payload?.objectValue?["focus_prompt"]?.stringValue, "Focus only edit")
        XCTAssertNil(putCall.payload?.objectValue?["muted_topics"], "Focus-only save must never overwrite newly polled mutes")
        XCTAssertNil(putCall.payload?.objectValue?["timezone"], "Focus-only save must preserve server timezone")
        XCTAssertEqual(ctrl.curation?.mutedTopics, ["topic_x"])
        XCTAssertEqual(ctrl.curation?.timezone, "America/New_York")
    }

    @MainActor
    func testR4P2ConcurrentBriefPollNeverResurrectsPendingOrCommittedMutedCardAndRapidRefreshCoalesces() async throws {
        let spy = PulseTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_r4_p2", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        await ctrl.loadBrief(refresh: false)
        let momA = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_a" }))

        // P2-2: Hold stay_silent POST in flight while a refresh=false poll returns stale mom_a ->
        // pendingHiddenMomentKeys keeps mom_a hidden during poll, and sequence-bound committedHiddenAfterSeq
        // keeps it hidden for any poll started BEFORE commit!
        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.moment.feedback"])
        let muteTask = Task { await ctrl.submitFeedback(item: momA, action: .lessLikeThis, workspace: lease) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }
        await ctrl.loadBrief(refresh: false, workspace: lease)
        XCTAssertFalse(ctrl.edition?.moments.contains(where: { $0.key == "mom_a" }) ?? true)
        XCTAssertNil(ctrl.undoBanner)

        // Start a second pre-commit poll (held) BEFORE stay_silent commits, commit stay_silent FIRST,
        // then let the pre-commit poll arrive AFTER commit -> MUST still stay hidden!
        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.brief.get"])
        let preCommitPoll = Task { await ctrl.loadBrief(refresh: false, workspace: lease) }
        while await spy.heldCount() < 2 {
            await Task.yield()
        }
        await spy.releaseNextHeld() // stay_silent commits first
        await muteTask.value
        XCTAssertEqual(ctrl.undoBanner?.messageKey, "pulse_muted_notice_30d")
        XCTAssertEqual(ctrl.undoBanner?.canUndo, false)
        // Verify honest R4 copy does NOT promise "Preferences".
        let muteCopy = TownL10n.string("pulse_muted_notice_30d", language: .en)
        XCTAssertFalse(muteCopy.lowercased().contains("preferences"))

        await spy.releaseAllHeld() // pre-commit poll completes AFTER commit
        await preCommitPoll.value
        XCTAssertFalse(ctrl.edition?.moments.contains(where: { $0.key == "mom_a" }) ?? true)

        // P2-3: A reload started AFTER commit (requestSeq > committedSeq) is authoritative:
        // if an 8h snooze has expired on the server and returns mom_a, it MUST reappear cleanly!
        await ctrl.loadBrief(refresh: true, workspace: lease)
        XCTAssertTrue(ctrl.edition?.moments.contains(where: { $0.key == "mom_a" }) ?? false)

        // P2-3 (R4): Two back-to-back manual refresh=true calls before the first finishes dispatch strictly 1 refresh=true!
        let callsBeforeRefresh = await spy.recordedCalls()
        let prevManualRefreshCount = callsBeforeRefresh.filter {
            $0.type == "pulse.brief.get" && ($0.payload?.objectValue?["refresh"]?.boolValue == true)
        }.count

        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.brief.get"])
        let refresh1 = Task { await ctrl.loadBrief(refresh: true, workspace: lease) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }
        XCTAssertTrue(ctrl.isRefreshing)
        await ctrl.loadBrief(refresh: true, workspace: lease)
        await spy.releaseAllHeld()
        await refresh1.value

        XCTAssertFalse(ctrl.isRefreshing)
        let callsAfterRefresh = await spy.recordedCalls()
        let newManualRefreshCount = callsAfterRefresh.filter {
            $0.type == "pulse.brief.get" && ($0.payload?.objectValue?["refresh"]?.boolValue == true)
        }.count
        XCTAssertEqual(newManualRefreshCount, prevManualRefreshCount + 1)
    }

    @MainActor
    func testR5P2FailedFeedbackAfterSilentPollRestoresCardFromLatestServerEdition() async throws {
        let spy = PulseTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_r5_p2_2", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        await ctrl.loadBrief(refresh: false, workspace: lease)
        let momA = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_a" }))

        // Start a feedback POST that will fail with an ordinary error, and hold it while
        // a background refresh=false poll completes and updates latestServerEdition.
        await spy.setOptions(
            failFeedbackKeys: ["mom_a"],
            holdNextDispatchesCount: 1,
            holdActionTypes: ["pulse.moment.feedback"]
        )
        let failTask = Task { await ctrl.submitFeedback(item: momA, action: .snooze8h, workspace: lease) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }

        await ctrl.loadBrief(refresh: false, workspace: lease)
        XCTAssertFalse(ctrl.edition?.moments.contains(where: { $0.key == "mom_a" }) ?? true)

        // Release failing feedback POST -> mom_a MUST be cleanly restored from latestServerEdition!
        await spy.releaseAllHeld()
        await failTask.value
        XCTAssertTrue(ctrl.edition?.moments.contains(where: { $0.key == "mom_a" }) ?? false)
        XCTAssertNotNil(ctrl.errorMessage)
    }

    @MainActor
    func testR5P2CategorySwitchPreservesManualRefreshOwnership() async throws {
        let spy = PulseTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_r5_p2_4", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        // 1. Start manual refresh=true (held in flight).
        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.brief.get"])
        let manualRefresh = Task { await ctrl.loadBrief(refresh: true, workspace: lease) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }
        XCTAssertTrue(ctrl.isRefreshing)

        // 2. Switch category while manual refresh=true is still pending -> completes WITHOUT clearing isRefreshing!
        await ctrl.selectCategory(.reflections, workspace: lease)
        XCTAssertEqual(ctrl.category, .reflections)
        XCTAssertTrue(ctrl.isRefreshing)

        // 3. Second manual refresh tap while first is still pending -> coalesced (strictly 1 refresh=true total)!
        await ctrl.loadBrief(refresh: true, workspace: lease)
        await spy.releaseAllHeld()
        await manualRefresh.value

        XCTAssertFalse(ctrl.isRefreshing)
        let recorded = await spy.recordedCalls()
        let forcedCount = recorded.filter {
            $0.type == "pulse.brief.get" && ($0.payload?.objectValue?["refresh"]?.boolValue == true)
        }.count
        XCTAssertEqual(forcedCount, 1)
    }

    @MainActor
    func testR5P2ExhaustedGeneratingPollsReEnableNonForcingRefreshStatusRetry() async throws {
        let spy = PulseTestBridge()
        await spy.setOptions(generatingRemaining: 7) // initial load + 6 bounded polls stay generating; 8th finishes!
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_r5_p2_5", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en },
            generatingPollIntervalNs: 1_000_000,
            maxGeneratingPolls: 6
        )

        ctrl.setScreenVisible(true)
        await ctrl.loadBrief(refresh: true, workspace: lease)

        // Wait for the 6 bounded refresh=false polls to exhaust while server is still generating.
        for _ in 0..<200 where ctrl.generatingPollingActive || !ctrl.generatingPollExhausted {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertEqual(ctrl.edition?.generating, true)
        XCTAssertFalse(ctrl.generatingPollingActive)
        XCTAssertTrue(ctrl.generatingPollExhausted)

        let callsAfterExhaust = await spy.recordedCalls()
        let briefCallsAfterExhaust = callsAfterExhaust.filter { $0.type == "pulse.brief.get" }
        XCTAssertEqual(briefCallsAfterExhaust.count, 7)

        // Tapping Refresh after exhaustion MUST dispatch a non-forcing refresh=false status retry
        // and immediately display the finished brief!
        await ctrl.loadBrief(refresh: true, workspace: lease)
        XCTAssertEqual(ctrl.edition?.generating, false)
        XCTAssertFalse(ctrl.generatingPollExhausted)

        let callsAfterRetry = await spy.recordedCalls()
        let briefCallsAfterRetry = callsAfterRetry.filter { $0.type == "pulse.brief.get" }
        let refreshFlags = briefCallsAfterRetry.map { $0.payload?.objectValue?["refresh"]?.boolValue ?? false }
        XCTAssertEqual(refreshFlags.count, 8)
        XCTAssertEqual(refreshFlags.filter { $0 }.count, 1)
        XCTAssertEqual(refreshFlags.last, false)
    }

    @MainActor
    func testR6P2StaleScopeSuppressionSurvivesHidingAnotherCardUntilFreshGet() async throws {
        for staleCode in ["STALE_SCOPE", "WORKSPACE_CHANGED"] {
            let spy = PulseTestBridge()
            let lease1 = try XCTUnwrap(WorkspaceLease(scope: "ws_r6_stale", generation: 1))
            let lease2 = try XCTUnwrap(WorkspaceLease(scope: "ws_r6_stale", generation: 2))
            var activeLease: WorkspaceLease? = lease1

            let ctrl = PersonalPulseController(
                bridge: spy,
                workspaceProvider: { activeLease },
                onWorkspaceChanged: { activeLease = lease2 },
                isDemoMode: { false },
                isOffline: { false },
                languageProvider: { .en }
            )

            await ctrl.loadBrief(refresh: false)
            let momA = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_a" }))
            let momB = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_b" }))

            // Hide A -> bridge rejects with STALE_SCOPE / WORKSPACE_CHANGED (before reset):
            // A stays hidden, no error/undo banner.
            await spy.setOptions(
                rejectWorkspaceChangedTypes: ["pulse.moment.feedback"],
                rejectWorkspaceChangedKeys: ["mom_a"],
                rejectWorkspaceChangedCode: staleCode
            )
            await ctrl.submitFeedback(item: momA, action: .snooze8h)
            XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_b"])
            XCTAssertNil(ctrl.errorMessage)
            XCTAssertNil(ctrl.undoBanner)

            // Hide B -> re-projecting latestServerEdition MUST keep A hidden with only 1 GET total!
            await ctrl.submitFeedback(item: momB, action: .lessLikeThis)
            let callsBeforeFreshGet = await spy.recordedCalls()
            let getCountBeforeFresh = callsBeforeFreshGet.filter { $0.type == "pulse.brief.get" }.count
            XCTAssertEqual(getCountBeforeFresh, 1)
            XCTAssertEqual(ctrl.edition?.moments.map(\.key), [])

            // Fresh authoritative GET prunes stale suppression and shows server truth.
            await ctrl.loadBrief(refresh: true)
            let callsAfterFreshGet = await spy.recordedCalls()
            let getCountAfterFresh = callsAfterFreshGet.filter { $0.type == "pulse.brief.get" }.count
            XCTAssertEqual(getCountAfterFresh, 2)
            XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_a", "mom_b"])
        }
    }

    @MainActor
    func testR6P2FailedFeedbackAndUndoRespectSelectedCategoryWhenCategoryGetFails() async throws {
        let spy = PulseTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_r6_cat", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        await ctrl.loadBrief(refresh: false, workspace: lease)
        let goalA = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_a" })) // goal_proof

        // Part (a): Hold failing snooze on goal A -> switch to Reflections (GET fails) ->
        // feedback on A fails -> visible under Reflections MUST stay ONLY reflection mom_b!
        await spy.setOptions(
            failFeedbackKeys: ["mom_a"],
            failFeedbackActions: ["follow_up_later"],
            failBriefCategories: ["reflections"],
            holdNextDispatchesCount: 1,
            holdActionTypes: ["pulse.moment.feedback"]
        )
        let failTask = Task { await ctrl.submitFeedback(item: goalA, action: .snooze8h, workspace: lease) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }

        await ctrl.selectCategory(.reflections, workspace: lease)
        XCTAssertEqual(ctrl.category, .reflections)
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_b"])

        await spy.releaseAllHeld()
        await failTask.value
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_b"])

        // Part (b): Return to All -> Snooze goal A (succeeds) -> switch to Reflections (GET fails) ->
        // Undo goal A (succeeds) -> visible under Reflections MUST STILL stay ONLY reflection mom_b!
        await spy.setOptions(failFeedbackKeys: [])
        await ctrl.selectCategory(.all, workspace: lease)
        await ctrl.submitFeedback(item: goalA, action: .snooze8h, workspace: lease)
        XCTAssertEqual(ctrl.undoBanner?.canUndo, true)

        await ctrl.selectCategory(.reflections, workspace: lease)
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_b"])

        await ctrl.undoLastFeedback(workspace: lease)
        XCTAssertNil(ctrl.undoBanner)
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_b"])
        XCTAssertTrue(ctrl.edition?.overflowMoments.isEmpty ?? false)
    }

    @MainActor
    func testR6P2UndoReconcilesByCanonicalMomentKeyAcrossCuratedAndOverflowWithoutDuplicates() async throws {
        let spy = PulseTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_r6_undo_move", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        // 1. Initial brief has mom_a in curated.
        await ctrl.loadBrief(refresh: false, workspace: lease)
        let momA = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_a" }))
        let momB = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_b" }))

        // 2. Hold snooze on mom_a while a silent poll moves mom_a to overflow with an updated title.
        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.moment.feedback"])
        let snoozeTask = Task { await ctrl.submitFeedback(item: momA, action: .snooze8h, workspace: lease) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }

        let movedA = PersonalMomentItemDTO(
            key: "mom_a",
            category: "goal_proof",
            kind: "checkpoint_ready",
            title: "Fresh server title in overflow",
            summary: "Moved to overflow by server.",
            timestamp: "2026-12-29T06:50:00Z",
            sourceLabel: "Goal progress",
            topicSignature: "release-checkpoint"
        )
        await spy.setOptions(moments: [momB], overflowMoments: [movedA])
        await ctrl.loadBrief(refresh: false, workspace: lease)
        XCTAssertFalse(ctrl.edition?.moments.contains(where: { $0.key == "mom_a" }) ?? true)
        XCTAssertFalse(ctrl.edition?.overflowMoments.contains(where: { $0.key == "mom_a" }) ?? true)

        // 3. Commit snooze -> tap Undo -> strictly 1 copy of mom_a in overflow with updated title!
        await spy.releaseAllHeld()
        await snoozeTask.value
        XCTAssertEqual(ctrl.undoBanner?.canUndo, true)

        await ctrl.undoLastFeedback(workspace: lease)
        XCTAssertNil(ctrl.undoBanner)
        let curatedCopies = ctrl.edition?.moments.filter { $0.key == "mom_a" } ?? []
        let overflowCopies = ctrl.edition?.overflowMoments.filter { $0.key == "mom_a" } ?? []
        XCTAssertEqual(curatedCopies.count, 0)
        XCTAssertEqual(overflowCopies.count, 1)
        XCTAssertEqual(overflowCopies.first?.title, "Fresh server title in overflow")
    }

    @MainActor
    func testR6P2AuthoritativePostCommitReloadRetiresExpiredSnoozeUndoBanner() async throws {
        let spy = PulseTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_r6_retire", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        await ctrl.loadBrief(refresh: false, workspace: lease)
        let momA = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_a" }))
        let momB = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_b" }))

        // Start snooze (held) and a pre-commit poll (held) BEFORE commit.
        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.moment.feedback"])
        let snoozeTask = Task { await ctrl.submitFeedback(item: momA, action: .snooze8h, workspace: lease) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }

        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.brief.get"])
        let preCommitPoll = Task { await ctrl.loadBrief(refresh: false, workspace: lease) }
        while await spy.heldCount() < 2 {
            await Task.yield()
        }

        // Commit snooze FIRST, then complete pre-commit poll -> mom_a stays hidden AND Undo banner stays active!
        await spy.releaseNextHeld()
        await snoozeTask.value
        XCTAssertNotNil(ctrl.undoBanner)

        await spy.releaseAllHeld()
        await preCommitPoll.value
        XCTAssertFalse(ctrl.edition?.moments.contains(where: { $0.key == "mom_a" }) ?? true)
        XCTAssertNotNil(ctrl.undoBanner)

        // Post-commit GET where mom_a is still absent on server -> Undo banner stays active!
        await spy.setOptions(moments: [momB])
        await ctrl.loadBrief(refresh: false, workspace: lease)
        XCTAssertFalse(ctrl.edition?.moments.contains(where: { $0.key == "mom_a" }) ?? true)
        XCTAssertNotNil(ctrl.undoBanner)

        // Post-commit GET after snooze expires returning mom_a with fresh title ->
        // Undo banner MUST retire immediately and fresh title MUST be preserved!
        let freshA = PersonalMomentItemDTO(
            key: "mom_a",
            category: "goal_proof",
            kind: "checkpoint_ready",
            title: "Fresh title after 8h snooze expiry",
            summary: "Returned after snooze expired.",
            timestamp: "2026-12-29T15:00:00Z",
            sourceLabel: "Goal progress",
            topicSignature: "release-checkpoint"
        )
        await spy.setOptions(moments: [freshA, momB])
        await ctrl.loadBrief(refresh: true, workspace: lease)
        XCTAssertNil(ctrl.undoBanner)
        let returnedA = ctrl.edition?.moments.first(where: { $0.key == "mom_a" })
        XCTAssertEqual(returnedA?.title, "Fresh title after 8h snooze expiry")
    }

    @MainActor
    func testR6P3OfflineCategorySwitchPreservesManualRefreshTokenUntilCompletion() async throws {
        let spy = PulseTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_r6_offline", generation: 1))
        var offline = false
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { offline },
            languageProvider: { .en }
        )

        // 1. Initial load (refresh=false).
        await ctrl.loadBrief(refresh: false, workspace: lease)

        // 2. Start forced manual refresh=true (held in flight).
        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.brief.get"])
        let refresh1 = Task { await ctrl.loadBrief(refresh: true, workspace: lease) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }
        XCTAssertTrue(ctrl.isRefreshing)

        // 3. Go offline without workspace reset and switch category -> MUST preserve manual refresh ownership!
        offline = true
        await ctrl.selectCategory(.reflections, workspace: lease)
        XCTAssertTrue(ctrl.offline)
        XCTAssertTrue(ctrl.isRefreshing)

        // 4. Reconnect while first forced refresh=true is still held -> tap refresh -> coalesces ([false, true])!
        offline = false
        await ctrl.loadBrief(refresh: true, workspace: lease)
        let callsWhileHeld = await spy.recordedCalls()
        let flagsWhileHeld = callsWhileHeld
            .filter { $0.type == "pulse.brief.get" }
            .map { $0.payload?.objectValue?["refresh"]?.boolValue ?? false }
        XCTAssertEqual(flagsWhileHeld, [false, true])

        // 5. Release first manual refresh -> completes & clears isRefreshing -> next tap dispatches refresh=true!
        await spy.releaseAllHeld()
        await refresh1.value
        XCTAssertFalse(ctrl.isRefreshing)

        await ctrl.loadBrief(refresh: true, workspace: lease)
        XCTAssertFalse(ctrl.isRefreshing)
        let callsAfter = await spy.recordedCalls()
        let flagsAfter = callsAfter
            .filter { $0.type == "pulse.brief.get" }
            .map { $0.payload?.objectValue?["refresh"]?.boolValue ?? false }
        XCTAssertEqual(flagsAfter, [false, true, true])
    }

    @MainActor
    func testR7P2CrossDayRolloverDuringInFlightSnoozeNeverArmsUndoBannerOrInsertsYesterdayCard() async throws {
        let spy = PulseTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_r7_rollover_snooze", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        let dec30Card = PersonalMomentItemDTO(
            key: "mom_dec30_c",
            category: "goal_proof",
            kind: "checkpoint_ready",
            title: "Dec 30 fresh moment",
            summary: "Today only.",
            timestamp: "2026-12-30T07:00:00Z",
            sourceLabel: "Goal progress"
        )

        // 1. Load Dec 29 brief and hold Dec 29 snooze on mom_a in flight.
        await ctrl.loadBrief(refresh: false, workspace: lease)
        let dec29MomA = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_a" }))
        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.moment.feedback"])
        let snoozeTask = Task { await ctrl.submitFeedback(item: dec29MomA, action: .snooze8h, workspace: lease) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }

        // 2. While Dec 29 snooze is in flight, Dec 30 silent poll returns Dec 30 edition omitting mom_a.
        await spy.setOptions(moments: [dec30Card], overflowMoments: [], referenceDay: "2026-12-30")
        await ctrl.loadBrief(refresh: false, workspace: lease)
        XCTAssertEqual(ctrl.edition?.referenceDay, "2026-12-30")
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_dec30_c"])

        // 3. Dec 29 snooze commits -> MUST NOT arm Undo banner on Dec 30!
        await spy.releaseAllHeld()
        await snoozeTask.value
        XCTAssertNil(ctrl.undoBanner)

        // 4. Post-commit Dec 30 GET omitting mom_a keeps undoBanner nil; Undo dispatches 0 acknowledge calls.
        await ctrl.loadBrief(refresh: false, workspace: lease)
        XCTAssertNil(ctrl.undoBanner)
        await ctrl.undoLastFeedback(workspace: lease)

        let recorded = await spy.recordedCalls()
        let feedbackActions = recorded
            .filter { $0.type == "pulse.moment.feedback" }
            .compactMap { $0.payload?.objectValue?["action"]?.stringValue }
        XCTAssertEqual(feedbackActions, ["follow_up_later"])
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_dec30_c"])
        XCTAssertTrue(ctrl.edition?.overflowMoments.isEmpty ?? false)
    }

    @MainActor
    func testR7P2PostCommitDayRolloverRetiresUndoBannerAndInFlightUndoRolloverNeverInsertsYesterdayCard() async throws {
        let spy = PulseTestBridge()
        let lease = try XCTUnwrap(WorkspaceLease(scope: "ws_r7_rollover_undo", generation: 1))
        let ctrl = PersonalPulseController(
            bridge: spy,
            workspaceProvider: { lease },
            isDemoMode: { false },
            isOffline: { false },
            languageProvider: { .en }
        )

        let dec30Card = PersonalMomentItemDTO(
            key: "mom_dec30_c",
            category: "goal_proof",
            kind: "checkpoint_ready",
            title: "Dec 30 fresh moment",
            summary: "Today only.",
            timestamp: "2026-12-30T07:00:00Z",
            sourceLabel: "Goal progress"
        )

        // Part 1: Dec 29 snooze commits -> Undo banner armed with editionDate == 2026-12-29 ->
        // Dec 30 edition arrives -> Undo banner immediately retires!
        await ctrl.loadBrief(refresh: false, workspace: lease)
        let dec29MomA = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_a" }))
        let dec29MomB = try XCTUnwrap(ctrl.edition?.moments.first(where: { $0.key == "mom_b" }))
        await ctrl.submitFeedback(item: dec29MomA, action: .snooze8h, workspace: lease)
        XCTAssertEqual(ctrl.undoBanner?.editionDate, "2026-12-29")

        await spy.setOptions(moments: [dec30Card], overflowMoments: [], referenceDay: "2026-12-30")
        await ctrl.loadBrief(refresh: false, workspace: lease)
        XCTAssertNil(ctrl.undoBanner)

        // Part 2: Reset to Dec 29 -> Snooze commits -> Undo acknowledge held in flight ->
        // Dec 30 edition arrives -> Undo completes -> Dec 29 mom_a is NOT inserted into Dec 30!
        ctrl.reset()
        await spy.setOptions(moments: [dec29MomA, dec29MomB], overflowMoments: [], referenceDay: "2026-12-29")
        await ctrl.loadBrief(refresh: false, workspace: lease)
        await ctrl.submitFeedback(item: dec29MomA, action: .snooze8h, workspace: lease)
        XCTAssertEqual(ctrl.undoBanner?.editionDate, "2026-12-29")

        await spy.setOptions(holdNextDispatchesCount: 1, holdActionTypes: ["pulse.moment.feedback"])
        let undoTask = Task { await ctrl.undoLastFeedback(workspace: lease) }
        while await spy.heldCount() < 1 {
            await Task.yield()
        }

        await spy.setOptions(moments: [dec30Card], overflowMoments: [], referenceDay: "2026-12-30")
        await ctrl.loadBrief(refresh: false, workspace: lease)
        XCTAssertNil(ctrl.undoBanner)
        XCTAssertEqual(ctrl.edition?.referenceDay, "2026-12-30")

        await spy.releaseAllHeld()
        await undoTask.value
        XCTAssertEqual(ctrl.edition?.moments.map(\.key), ["mom_dec30_c"])
        XCTAssertTrue(ctrl.edition?.overflowMoments.isEmpty ?? false)
    }
}

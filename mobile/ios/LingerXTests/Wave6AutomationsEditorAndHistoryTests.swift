import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class Wave6AutomationsEditorAndHistoryTests: XCTestCase {
    private func makeDemoStore() async -> LingerAppStore {
        let store = await MainActor.run {
            LingerAppStore(
                launchConfig: LaunchConfiguration(demoMode: true, initialLanguage: .en, initialTab: .work),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: true,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore()
            )
        }
        await MainActor.run {
            store.syncWave6ControllersWithCurrentScope()
        }
        await store.workController.refreshAll()
        return store
    }

    func testRoutineCadenceCodecsRRuleEventListenerAndExternalTargets() {
        // 1. Visual RRULE round-trip + frequency validation
        let weekdayParsed = RoutineRRuleCodec.parseToVisual(RRulePreset.everyWeekday.expression)
        XCTAssertTrue(weekdayParsed.losslesslyVisualizable)
        XCTAssertEqual(weekdayParsed.visual.freq, .weekly)
        XCTAssertEqual(weekdayParsed.visual.weekdays, Set(["MO", "TU", "WE", "TH", "FR"]))
        XCTAssertNil(RoutineRRuleCodec.validate(RRulePreset.everyWeekday.expression))
        XCTAssertEqual(RoutineRRuleCodec.validate("FREQ=MINUTELY;INTERVAL=5"), .invalid)
        XCTAssertEqual(RoutineRRuleCodec.validate("FREQ=HOURLY;BYMINUTE=0,5,10,15,20,25,30,35,40,45,50,55"), .tooFrequent)

        // 2. All 8 Event Listener sources & rule serialization
        XCTAssertEqual(RoutineEventListenerCodec.sources.count, 8)
        let mailRule = RoutineEventListenerCodec.transitionRule(
            RoutineEventListenerCodec.defaultRule(),
            nextSource: "gmail"
        )
        XCTAssertEqual(mailRule.source, "gmail")
        XCTAssertEqual(mailRule.event, "new_mail")
        let encoded = RoutineEventListenerCodec.toJSONList([mailRule])
        XCTAssertEqual(encoded.count, 1)
        let decoded = RoutineEventListenerCodec.fromJSONList(encoded)
        XCTAssertEqual(decoded.first?.source, "gmail")

        // 3. External delivery target normalization & sensitive value blocking
        let normalizedLinear = RoutineExternalTargetCodec.normalize(mode: .linearIssue, raw: "eng-123")
        XCTAssertEqual(normalizedLinear?.canonical, "linear:ENG-123")
        XCTAssertTrue(RoutineExternalTargetCodec.containsSensitiveValue("Bearer sk-proj-1234567890abcdef"))
        XCTAssertNil(RoutineExternalTargetCodec.sanitizeWebhookDisplayName("whsec_secret_123456789"))
        XCTAssertEqual(RoutineExternalTargetCodec.sanitizeWebhookDisplayName("Release Hook"), "Release Hook")

        // 4. Duplicate draft clears editing ID and appends copy suffix
        let source = Wave6DemoFixtures.demoRoutines(language: .en).first!
        let dup = RoutineCadenceCodec.duplicateDraft(from: source, copySuffix: "Copy")
        XCTAssertFalse(dup.isEditing)
        XCTAssertTrue(dup.editingId.isEmpty)
        XCTAssertEqual(dup.name, source.name + " (Copy)")
        XCTAssertEqual(dup.instruction, source.instruction)
    }

    func testAutomationEditorCreateEditDuplicateAndCancelDiscardsAllChanges() async throws {
        let store = await makeDemoStore()
        let ctrl = await MainActor.run { store.workController }

        let initialCount = await MainActor.run { ctrl.routines.count }
        let originalOpt = await MainActor.run { ctrl.routines.first }
        let original = try XCTUnwrap(originalOpt)
        let originalName = original.name
        let originalInstruction = original.instruction

        // Open edit form, modify draft, verify dirty detection, then CANCEL without saving
        await MainActor.run {
            store.presentEditRoutineEditor(original)
            XCTAssertNotNil(store.workRoutineFormDraft)
            XCTAssertNotNil(store.workRoutineFormInitialDraft)
            var edited = store.workRoutineFormDraft!
            edited.name = "UNSAVED MUTATION THAT MUST BE DISCARDED"
            edited.instruction = "Should never persist"
            XCTAssertTrue(edited.hasUnsavedChanges(comparedTo: store.workRoutineFormInitialDraft!))
            store.dismissRoutineEditorWithoutSaving()
        }

        // Verify zero mutations were persisted
        let afterCancelOpt = await MainActor.run { ctrl.routines.first(where: { $0.id == original.id }) }
        let afterCancel = try XCTUnwrap(afterCancelOpt)
        XCTAssertEqual(afterCancel.name, originalName)
        XCTAssertEqual(afterCancel.instruction, originalInstruction)
        let countAfterCancel = await MainActor.run { ctrl.routines.count }
        XCTAssertEqual(countAfterCancel, initialCount)

        // Create a real automation and confirm it saves
        var newDraft = RoutineCadenceCodec.defaultDraft(roomId: Wave3DemoFixtures.weeklyRoomId)
        newDraft.name = "Monday Standup Prep"
        newDraft.instruction = "Summarize open priorities before 9 AM."
        newDraft.quietWhenUnchanged = true
        let savedOpt = await ctrl.saveRoutine(draft: newDraft)
        let saved = try XCTUnwrap(savedOpt)
        XCTAssertEqual(saved.name, "Monday Standup Prep")
        XCTAssertEqual(saved.quietWhenUnchanged, true)
        let countAfterCreate = await MainActor.run { ctrl.routines.count }
        XCTAssertEqual(countAfterCreate, initialCount + 1)

        // Toggle enable/pause
        await ctrl.toggleRoutineEnabled(saved, enabled: false)
        let pausedState = await MainActor.run { ctrl.routines.first(where: { $0.id == saved.id })?.enabled }
        XCTAssertEqual(pausedState, false)

        // Delete
        let deleted = await ctrl.deleteRoutine(saved)
        XCTAssertTrue(deleted)
        let countAfterDelete = await MainActor.run { ctrl.routines.count }
        XCTAssertEqual(countAfterDelete, initialCount)
    }

    func testChatLongPressDraftAutomationPrivacyRedlineEmptyInitialInstruction() async {
        let store = await makeDemoStore()
        let beforeCount = await MainActor.run { store.workController.routines.count }

        // HARD PRIVACY REDLINE: Drafting automation from chat MUST start with empty name & empty instruction
        let chatDraft = await MainActor.run {
            store.makeEmptyChatRoutineDraft(roomId: Wave3DemoFixtures.weeklyRoomId)
        }
        XCTAssertEqual(chatDraft.roomId, Wave3DemoFixtures.weeklyRoomId)
        XCTAssertEqual(chatDraft.name, "")
        XCTAssertEqual(chatDraft.instruction, "")
        XCTAssertFalse(chatDraft.isEditing)

        // Validation must refuse empty name/instruction
        XCTAssertEqual(RoutineCadenceCodec.validateForm(chatDraft), .nameRequired)

        // Cancelling without saving creates zero drafts or automations
        await MainActor.run {
            store.dismissRoutineEditorWithoutSaving()
        }
        let afterCount = await MainActor.run { store.workController.routines.count }
        XCTAssertEqual(afterCount, beforeCount)
    }

    func testRoutineRunHistorySourceJumpWithAndWithoutMessageIdAndDoubleJumpPreservesFilters() async throws {
        let store = await makeDemoStore()
        let ctrl = await MainActor.run { store.workController }

        let digestOpt = await MainActor.run {
            ctrl.routines.first(where: { $0.id == Wave6DemoFixtures.routineDigestId })
        }
        let digest = try XCTUnwrap(digestOpt)
        await ctrl.openRoutineDetail(digest)

        // Apply Work Automations filters before opening source
        await MainActor.run {
            store.workActiveSegment = .routines
            ctrl.setRoutineRoomFilter(Wave3DemoFixtures.weeklyRoomId)
            ctrl.routineSearchQuery = "Digest"
            store.workPresentedRoutineDetailId = digest.id
        }

        let runs = await MainActor.run { ctrl.routineRunsById[digest.id] ?? [] }
        let runWithSource = try XCTUnwrap(runs.first(where: { $0.id == Wave6DemoFixtures.routineRunWithSourceId }))
        let runWithoutSource = try XCTUnwrap(runs.first(where: { $0.id == Wave6DemoFixtures.routineRunNoSourceId }))

        // 1. Run WITHOUT messageId MUST NOT jump and MUST keep user in details
        XCTAssertNil(runWithoutSource.explicitMessageSource(forRoutineId: digest.id))
        let jumpedNoSource = await store.openRoutineRunSource(routine: digest, run: runWithoutSource)
        XCTAssertFalse(jumpedNoSource)
        await MainActor.run {
            XCTAssertTrue(store.workNavigationPath.isEmpty)
            XCTAssertNil(store.focusCoordinator.activeRequest)
            XCTAssertEqual(store.workPresentedRoutineDetailId, digest.id)
        }

        // 2. Mismatched routineId MUST NOT jump
        XCTAssertNil(runWithSource.explicitMessageSource(forRoutineId: "rt_other_routine"))

        // 3. FIRST jump to explicit source message -> focuses message #2 and pushes chat
        let firstJump = await store.openRoutineRunSource(routine: digest, run: runWithSource)
        XCTAssertTrue(firstJump)
        let firstTokenOpt = await MainActor.run { store.focusCoordinator.activeRequest?.requestToken }
        let firstToken = try XCTUnwrap(firstTokenOpt)
        await MainActor.run {
            XCTAssertEqual(store.workNavigationPath, [.sourceChat(roomId: Wave3DemoFixtures.weeklyRoomId)])
            XCTAssertEqual(store.focusCoordinator.activeRequest?.messageId, Wave3DemoFixtures.weeklySummaryMessageId)
            XCTAssertEqual(store.workRoundTripFocusCount, 1)
        }

        // 4. Return -> MUST preserve Automations tab, room filter, search query, scroll anchor, AND re-open detail
        await MainActor.run {
            // The first return uses the path binding of an interactive back gesture.
            store.updateWorkNavigation([])
            XCTAssertTrue(store.workNavigationPath.isEmpty)
            XCTAssertEqual(store.workActiveSegment, .routines)
            XCTAssertEqual(ctrl.routineRoomFilter, Wave3DemoFixtures.weeklyRoomId)
            XCTAssertEqual(ctrl.routineSearchQuery, "Digest")
            XCTAssertEqual(store.workScrollAnchorId, runWithSource.id)
            XCTAssertEqual(store.workPresentedRoutineDetailId, digest.id)
        }

        // 5. SECOND consecutive jump to the EXACT SAME message -> fresh monotonic token fires highlight again!
        let secondJump = await store.openRoutineRunSource(routine: digest, run: runWithSource)
        XCTAssertTrue(secondJump)
        let secondTokenOpt = await MainActor.run { store.focusCoordinator.activeRequest?.requestToken }
        let secondToken = try XCTUnwrap(secondTokenOpt)
        XCTAssertGreaterThan(secondToken, firstToken)
        await MainActor.run {
            XCTAssertEqual(store.workNavigationPath, [.sourceChat(roomId: Wave3DemoFixtures.weeklyRoomId)])
            XCTAssertEqual(store.focusCoordinator.activeRequest?.messageId, Wave3DemoFixtures.weeklySummaryMessageId)
            XCTAssertEqual(store.workRoundTripFocusCount, 2)
        }

        // 6. Return again -> filters still intact!
        await MainActor.run {
            store.popWorkNavigation()
            XCTAssertEqual(ctrl.routineRoomFilter, Wave3DemoFixtures.weeklyRoomId)
            XCTAssertEqual(ctrl.routineSearchQuery, "Digest")
            XCTAssertEqual(store.workPresentedRoutineDetailId, digest.id)
        }
    }
}

import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class Wave6HelpersAndIsolationTests: XCTestCase {
    private func makeDemoStore() async -> LingerAppStore {
        let store = await MainActor.run {
            LingerAppStore(
                launchConfig: LaunchConfiguration(demoMode: true, initialLanguage: .en, initialTab: .more),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: true,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore()
            )
        }
        await MainActor.run {
            store.syncWave6ControllersWithCurrentScope()
        }
        await store.helpersController.loadHelpers(refresh: false)
        return store
    }

    func testHelpersPurposeGroupingSearchAndArchivedVisibility() {
        let demo = Wave6DemoFixtures.demoHelpers(language: .en)
        let grouped = HelpersOrganizer.partitionAndFilter(helpers: demo, query: "")
        XCTAssertEqual(grouped.goal.count, 1)
        XCTAssertEqual(grouped.ongoing.count, 1)
        XCTAssertEqual(grouped.reference.count, 1)
        XCTAssertEqual(grouped.archived.count, 1)
        XCTAssertEqual(grouped.activeCount, 3)

        // Search matches archived helpers cleanly without mixing them into active buckets
        let archivedSearch = HelpersOrganizer.partitionAndFilter(helpers: demo, query: "Offsite")
        XCTAssertEqual(archivedSearch.activeCount, 0)
        XCTAssertEqual(archivedSearch.archived.map(\.id), [Wave6DemoFixtures.helperArchivedId])
    }

    func testGoalCompletionOptInDefaultAndDuplicateNameDisambiguation() {
        // 1. Opt-in invariant: sanitizeCompletionPreview unchecks everything & drops unpermitted targets
        let raw = HelperCompletionPreviewDTO(
            helperId: "hlp_1",
            goalId: "goal_1",
            goalTitle: "Ship release",
            canComplete: true,
            items: [
                HelperHandoffCandidateItemDTO(id: "i1", title: "Checklist", selected: true),
                HelperHandoffCandidateItemDTO(id: "i2", title: "Notes", selected: true),
            ],
            targets: [
                HelperHandoffTargetDTO(helperId: "t1", name: "Ops Helper", description: "Handles weekly product reports for EU", updatedAt: "2026-12-20T09:00:00Z", permitted: true),
                HelperHandoffTargetDTO(helperId: "t2", name: "Ops Helper", description: "Handles weekly product reports for US", updatedAt: "2026-12-20T10:00:00Z", permitted: true),
                HelperHandoffTargetDTO(helperId: "t3", name: "Private Helper", permitted: false),
            ]
        )
        let clean = HelpersOrganizer.sanitizeCompletionPreview(raw)
        XCTAssertTrue(clean.items.allSatisfy { !$0.selected })
        XCTAssertEqual(clean.targets.map(\.helperId), ["t1", "t2"])

        // 2. Zero-selection allowed without target; non-empty selection requires explicit target
        XCTAssertTrue(HelpersOrganizer.canSubmitGoalCompletion(preview: clean, selectedItemIds: [], selectedTargetId: nil))
        XCTAssertFalse(HelpersOrganizer.canSubmitGoalCompletion(preview: clean, selectedItemIds: ["i1"], selectedTargetId: nil))
        XCTAssertTrue(HelpersOrganizer.canSubmitGoalCompletion(preview: clean, selectedItemIds: ["i1"], selectedTargetId: "t1"))

        // 3. Distinguishing excerpts differ and never leak raw IP/URL/internal IDs
        XCTAssertEqual(HelpersOrganizer.friendlyHostDisplayName("192.168.1.50:48210"), "")
        XCTAssertEqual(HelpersOrganizer.friendlyHostDisplayName("https://example.com"), "")
        XCTAssertEqual(HelpersOrganizer.friendlyHostDisplayName("host_12345"), "")
        XCTAssertEqual(HelpersOrganizer.friendlyHostDisplayName("Studio Mac"), "Studio Mac")

        let sub1 = HelpersOrganizer.handoffTargetSubtitle(target: clean.targets[0], allTargets: clean.targets, hostName: "Studio Mac")
        let sub2 = HelpersOrganizer.handoffTargetSubtitle(target: clean.targets[1], allTargets: clean.targets, hostName: "Studio Mac")
        XCTAssertNotEqual(sub1, sub2)
        XCTAssertFalse(HelpersOrganizer.isTargetIndistinguishableDuplicate(target: clean.targets[0], allTargets: clean.targets, hostName: "Studio Mac"))

        // 4. Indistinguishable duplicate blocks submission to prevent accidental mis-handoff
        let identicalTargets = [
            HelperHandoffTargetDTO(helperId: "d1", name: "Same", description: "Same desc", updatedAt: "2026-12-20T09:00:00Z", permitted: true),
            HelperHandoffTargetDTO(helperId: "d2", name: "Same", description: "Same desc", updatedAt: "2026-12-20T09:00:00Z", permitted: true),
        ]
        XCTAssertTrue(HelpersOrganizer.isTargetIndistinguishableDuplicate(target: identicalTargets[0], allTargets: identicalTargets))
        XCTAssertFalse(HelpersOrganizer.canConfirmGoalCompletion(selectedItemIds: ["i1"], selectedTargetId: "d1", targets: identicalTargets))
    }

    func testHelpersLifecycleCreateEditReminderOptInArchiveRestoreDelete() async throws {
        let store = await makeDemoStore()
        let ctrl = await MainActor.run { store.helpersController }

        // Create helper
        let createdOpt = await ctrl.createHelper(
            name: "Travel Planner",
            kind: .ongoing,
            description: "Keeps itineraries tidy",
            rule: "Always confirm before booking."
        )
        let created = try XCTUnwrap(createdOpt)
        XCTAssertEqual(created.parsedKind, .ongoing)
        XCTAssertEqual(created.activeReminderCount, 0)

        // Reminder opt-in guard: unconfirmed enable MUST be rejected
        let rejected = await ctrl.configureReminder(helperId: created.id, enabled: true, confirmed: false, cadenceKind: "daily", hour: 9, minute: 0)
        XCTAssertFalse(rejected)

        // Confirmed reminder succeeds
        let enabled = await ctrl.configureReminder(helperId: created.id, enabled: true, confirmed: true, cadenceKind: "daily", hour: 9, minute: 0, instruction: "Check flights")
        XCTAssertTrue(enabled)
        let remCountAfterEnable = await MainActor.run { ctrl.helpers.first(where: { $0.id == created.id })?.activeReminderCount }
        XCTAssertEqual(remCountAfterEnable, 1)

        // Archive pauses active reminders; Restore does NOT auto-re-enable them
        await ctrl.loadArchivePreview(helperId: created.id)
        let archived = await ctrl.archiveHelper(helperId: created.id)
        XCTAssertTrue(archived)
        let stateAfterArchive = await MainActor.run { ctrl.helpers.first(where: { $0.id == created.id }) }
        XCTAssertEqual(stateAfterArchive?.isArchived, true)
        XCTAssertEqual(stateAfterArchive?.activeReminderCount, 0)

        let restored = await ctrl.restoreHelper(helperId: created.id)
        XCTAssertTrue(restored)
        let stateAfterRestore = await MainActor.run { ctrl.helpers.first(where: { $0.id == created.id }) }
        XCTAssertEqual(stateAfterRestore?.isArchived, false)
        XCTAssertEqual(stateAfterRestore?.activeReminderCount, 0) // Never auto-re-enabled!

        // Delete requires exact name match
        let wrongDelete = await ctrl.deleteHelper(helperId: created.id, confirmName: "Wrong Name")
        XCTAssertFalse(wrongDelete)
        let rightDelete = await ctrl.deleteHelper(helperId: created.id, confirmName: "Travel Planner")
        XCTAssertTrue(rightDelete)
        let stillExists = await MainActor.run { ctrl.helpers.contains(where: { $0.id == created.id }) }
        XCTAssertFalse(stillExists)
    }

    func testCrossHostAndAccountIsolationAtomicallyClearsWave6WorkAndHelpers() async {
        let coordinator = await MainActor.run {
            AccountIsolationCoordinator(
                scopedDrafts: ScopedDraftsStore(secretStore: InMemorySecretStore()),
                reviewEdits: ReviewEditsStore()
            )
        }
        let scopeA = WorkIdentityScopeKey(hostId: "host_a", accountId: "acc_a", tenantId: "ten_a", actorId: "act_a", demoMode: false, nativeCoreActive: true)
        let scopeB = WorkIdentityScopeKey(hostId: "host_b", accountId: "acc_b", tenantId: "ten_b", actorId: "act_b", demoMode: false, nativeCoreActive: true)

        await MainActor.run {
            _ = coordinator.reconcile(with: scopeA, biometricLocked: false)
            coordinator.recordWorkState(
                segment: .routines,
                issueFilter: .waiting,
                routineRoomFilter: "room_secret_a",
                cachedIssueIDs: ["wi_secret_a"],
                cachedRoutineIDs: ["rt_secret_a"],
                pocketDraftDirty: true
            )
            coordinator.recordHelpersState(cachedHelperIDs: ["hlp_secret_a"])
            XCTAssertEqual(coordinator.workActiveSegment, .routines)
            XCTAssertEqual(coordinator.workIssueFilter, .waiting)
            XCTAssertEqual(coordinator.workRoutineRoomFilter, "room_secret_a")
            XCTAssertEqual(coordinator.workCachedIssueIDs, ["wi_secret_a"])
            XCTAssertEqual(coordinator.workCachedRoutineIDs, ["rt_secret_a"])
            XCTAssertTrue(coordinator.workPocketDraftDirty)
            XCTAssertEqual(coordinator.helpersCachedIDs, ["hlp_secret_a"])

            // Switch host/account -> atomic wipe of ALL Wave 6 state
            let purged = coordinator.reconcile(with: scopeB, biometricLocked: false)
            XCTAssertTrue(purged)
            XCTAssertEqual(coordinator.workActiveSegment, .issues)
            XCTAssertEqual(coordinator.workIssueFilter, .active)
            XCTAssertEqual(coordinator.workRoutineRoomFilter, "")
            XCTAssertTrue(coordinator.workCachedIssueIDs.isEmpty)
            XCTAssertTrue(coordinator.workCachedRoutineIDs.isEmpty)
            XCTAssertFalse(coordinator.workPocketDraftDirty)
            XCTAssertTrue(coordinator.helpersCachedIDs.isEmpty)
        }
    }

    func testBilingualStringsParityAndZeroUserFacingDevJargon() {
        let wave6Keys = [
            "ios_work_search_issues_placeholder",
            "ios_work_search_routines_placeholder",
            "ios_work_routine_duplicate_btn",
            "ios_work_routine_unsaved_title",
            "ios_work_routine_unsaved_body",
            "ios_work_routine_run_view_source",
            "ios_work_routine_run_no_source_hint",
            "ios_work_routine_chat_empty_privacy_hint",
            "work_seg_issues",
            "work_seg_routines",
            "work_seg_pocket",
            "helpers_title",
            "helpers_kind_goal",
            "helpers_kind_ongoing",
            "helpers_kind_reference",
        ]
        let bannedJargon = ["worktree", "daemon"]
        for key in wave6Keys {
            let en = TownL10n.string(key, language: .en)
            let zh = TownL10n.string(key, language: .zhHans)
            XCTAssertNotEqual(en, key, "Missing EN translation for \(key)")
            XCTAssertNotEqual(zh, key, "Missing zh-Hans translation for \(key)")
            for jargon in bannedJargon {
                XCTAssertFalse(en.lowercased().contains(jargon), "Dev jargon '\(jargon)' in EN string \(key): \(en)")
                XCTAssertFalse(zh.lowercased().contains(jargon), "Dev jargon '\(jargon)' in zh-Hans string \(key): \(zh)")
            }
        }
    }
}

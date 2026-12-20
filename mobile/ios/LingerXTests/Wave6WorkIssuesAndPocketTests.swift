import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class Wave6WorkIssuesAndPocketTests: XCTestCase {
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

    func testIssueFilteringSearchAndBadgeCounts() {
        let issues = Wave6DemoFixtures.demoIssues(language: .en)
        XCTAssertEqual(issues.count, 4)

        let active = WorkIssueFilterEngine.filter(items: issues, filter: .active, currentActorId: "act_alex")
        XCTAssertEqual(active.count, 3)

        let inProgress = WorkIssueFilterEngine.filter(items: issues, filter: .inProgress, currentActorId: "act_alex")
        XCTAssertEqual(inProgress.map(\.id), [Wave6DemoFixtures.issueLaunchId])

        let waiting = WorkIssueFilterEngine.filter(items: issues, filter: .waiting, currentActorId: "act_alex")
        XCTAssertEqual(waiting.map(\.id), [Wave6DemoFixtures.issueHandbookId])

        let archived = WorkIssueFilterEngine.filter(items: issues, filter: .archived, currentActorId: "act_alex")
        XCTAssertEqual(archived.map(\.id), [Wave6DemoFixtures.issueArchivedId])

        let byNumber = WorkIssueFilterEngine.filter(items: issues, filter: .active, currentActorId: "act_alex", searchQuery: "#108")
        XCTAssertEqual(byNumber.map(\.id), [Wave6DemoFixtures.issueLaunchId])

        let byAssignee = WorkIssueFilterEngine.filter(items: issues, filter: .active, currentActorId: "act_alex", searchQuery: "Nova")
        XCTAssertEqual(byAssignee.map(\.id), [Wave6DemoFixtures.issueHandbookId])

        let badge = WorkIssueFilterEngine.activeBadgeCount(items: issues, pocketOutboxPending: 2)
        XCTAssertEqual(badge, 5)
    }

    func testWorkControllerIssueCrudTransitionsArchiveUndoAndComments() async throws {
        let store = await makeDemoStore()
        let ctrl = await MainActor.run { store.workController }

        // Create
        let createdOpt = await ctrl.createIssue(
            kind: "task",
            title: "Verify Wave 6 iOS work center",
            description: "Run all tests and capture screenshots.",
            priority: "high",
            assigneeActorIds: ["act_scout"],
            originRoomId: Wave3DemoFixtures.weeklyRoomId
        )
        let created = try XCTUnwrap(createdOpt)
        XCTAssertEqual(created.state, "open")
        XCTAssertEqual(created.priority, "high")

        // Open detail & update
        await ctrl.openIssueDetail(created)
        let updated = await ctrl.updateIssue(
            created,
            title: "Verify Wave 6 iOS work center (updated)",
            description: "Updated acceptance checklist.",
            priority: "urgent"
        )
        XCTAssertTrue(updated)
        let refreshedOpt = await MainActor.run { ctrl.issues.first(where: { $0.id == created.id }) }
        let refreshed = try XCTUnwrap(refreshedOpt)
        XCTAssertEqual(refreshed.priority, "urgent")
        XCTAssertEqual(refreshed.title, "Verify Wave 6 iOS work center (updated)")

        // Transition
        let transitioned = await ctrl.transitionIssue(refreshed, nextState: "in_progress")
        XCTAssertTrue(transitioned)
        let inProgOpt = await MainActor.run { ctrl.issues.first(where: { $0.id == created.id }) }
        let inProg = try XCTUnwrap(inProgOpt)
        XCTAssertEqual(inProg.state, "in_progress")

        // Comments CRUD
        let addedComment = await ctrl.addComment(workItemId: created.id, body: "First review note")
        XCTAssertTrue(addedComment)
        let commentIdOpt = await MainActor.run { ctrl.issueDetail?.comments.last?.id }
        let commentId = try XCTUnwrap(commentIdOpt)
        let editedComment = await ctrl.updateComment(workItemId: created.id, commentId: commentId, body: "Revised review note")
        XCTAssertTrue(editedComment)
        let updatedBody = await MainActor.run { ctrl.issueDetail?.comments.first(where: { $0.id == commentId })?.body }
        XCTAssertEqual(updatedBody, "Revised review note")
        await ctrl.deleteComment(workItemId: created.id, commentId: commentId)
        let remaining = await MainActor.run { ctrl.issueDetail?.comments.contains(where: { $0.id == commentId }) ?? false }
        XCTAssertFalse(remaining)

        // Archive + Undo
        let archivedOk = await ctrl.setIssueArchived(inProg, archived: true)
        XCTAssertTrue(archivedOk)
        let undoPresent = await MainActor.run { ctrl.pendingArchiveUndo?.itemId == created.id }
        XCTAssertTrue(undoPresent)
        let isArchivedNow = await MainActor.run { ctrl.issues.first(where: { $0.id == created.id })?.isArchived ?? false }
        XCTAssertTrue(isArchivedNow)

        await ctrl.undoLastArchive()
        let isRestored = await MainActor.run { !(ctrl.issues.first(where: { $0.id == created.id })?.isArchived ?? true) }
        XCTAssertTrue(isRestored)
    }

    func testPocketQuickAddStructureApplyAndConflictRecovery() async {
        let store = await makeDemoStore()
        let ctrl = await MainActor.run { store.workController }

        // Quick-add appends cleanly
        let appended = WorkPocketLogic.appendQuickLine(currentDraft: "- Line 1", quickLine: "Buy milk")
        XCTAssertEqual(appended, "- Line 1\nBuy milk")

        await MainActor.run {
            ctrl.quickAddPocketLine("Review Wave 6 automation history")
        }
        let draftAfterAdd = await MainActor.run { ctrl.pocketDraftText }
        XCTAssertTrue(draftAfterAdd.contains("Review Wave 6 automation history"))

        // Structure preview & apply
        await ctrl.structurePocketDraft()
        let structured = await MainActor.run { ctrl.pocketStructureResult }
        XCTAssertNotNil(structured)
        await MainActor.run {
            ctrl.applyStructuredPocketNote()
        }
        await ctrl.savePocketNoteNow(forceOverwrite: false)
        let status = await MainActor.run { ctrl.pocketDisplaySaveStatus }
        XCTAssertEqual(status, .saved)

        // Conflict reload latest server version
        await MainActor.run {
            ctrl.pocketSaveStatus = .conflict
            ctrl.pocketConflictServerText = "Server authoritative version"
            ctrl.reloadLatestServerPocketNote()
        }
        let reloaded = await MainActor.run { (ctrl.pocketDraftText, ctrl.pocketDisplaySaveStatus) }
        XCTAssertEqual(reloaded.0, "Server authoritative version")
        XCTAssertEqual(reloaded.1, .saved)

        // Past notes filter excludes today
        let pastCount = await MainActor.run { ctrl.pocketHistoryNotes.count }
        XCTAssertEqual(pastCount, 1)
    }
}

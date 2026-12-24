import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class Wave7GlobalSearchTests: XCTestCase {
    func testGlobalSearchGroupingTargetResolutionAndSnippetHighlights() {
        let hits: [SearchHitDTO] = [
            SearchHitDTO(kind: "helper", source: "live", entityId: "hlp_1", title: "Launch Helper"),
            SearchHitDTO(kind: "document", source: "offline_cache", entityId: "doc_1", title: "Launch Review.md", snippet: "Q4 [Launch] review"),
            SearchHitDTO(kind: "message", source: "live", entityId: "msg_42", roomId: "room_weekly", roomName: "Weekly", title: "Scout", snippet: "Ready for launch sign-off"),
            SearchHitDTO(kind: "work_item", source: "live", entityId: "wi_9", title: "Verify launch build"),
            SearchHitDTO(kind: "room", source: "live", entityId: "room_weekly", roomId: "room_weekly", title: "Weekly Launch"),
        ]

        // Fixed section order: Messages -> Rooms -> Documents -> Work -> Helpers
        let sections = GlobalSearchEngine.group(hits)
        XCTAssertEqual(sections.map(\.group), [.messages, .rooms, .documents, .work, .helpers])

        // Target resolution
        XCTAssertEqual(GlobalSearchEngine.targetOf(hits[2]), .room(roomId: "room_weekly", focusMessageId: "msg_42"))
        XCTAssertEqual(GlobalSearchEngine.targetOf(hits[4]), .room(roomId: "room_weekly", focusMessageId: nil))
        XCTAssertEqual(GlobalSearchEngine.targetOf(hits[1]), .document(docId: "doc_1", title: "Launch Review.md"))
        XCTAssertEqual(GlobalSearchEngine.targetOf(hits[3]), .work(entityId: "wi_9", kind: "work_item"))
        XCTAssertEqual(GlobalSearchEngine.targetOf(hits[0]), .helper(helperId: "hlp_1"))

        // Offline FTS5 bracket highlight runs
        let ftsRuns = GlobalSearchEngine.snippetRuns(snippet: "Q4 [Launch] review [notes]", query: "launch", bracketMarked: true)
        XCTAssertEqual(ftsRuns.filter(\.highlighted).map(\.text), ["Launch", "notes"])
        XCTAssertEqual(ftsRuns.map(\.text).joined(), "Q4 Launch review notes")

        // Live case-insensitive substring highlight runs
        let liveRuns = GlobalSearchEngine.snippetRuns(snippet: "Ready for LAUNCH sign-off", query: "launch", bracketMarked: false)
        XCTAssertEqual(liveRuns.filter(\.highlighted).map(\.text), ["LAUNCH"])
    }

    func testRecentSearchHistoryDedupLimitAndSourceJump() async {
        var recent: [String] = []
        for i in 1 ... 12 {
            recent = GlobalSearchEngine.insertRecentQuery("query \(i)", into: recent)
        }
        XCTAssertEqual(recent.count, GlobalSearchEngine.maxRecentQueries)
        XCTAssertEqual(recent.first, "query 12")

        // Case-insensitive dedup promotes existing query to top
        recent = GlobalSearchEngine.insertRecentQuery("QUERY 10", into: recent)
        XCTAssertEqual(recent.first, "QUERY 10")
        XCTAssertEqual(recent.filter { $0.lowercased() == "query 10" }.count, 1)

        // End-to-end store jump from message hit focuses source message via MessageFocusCoordinator
        let store = await MainActor.run {
            LingerAppStore(
                launchConfig: LaunchConfiguration(demoMode: true, initialLanguage: .en, initialTab: .library),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: true,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore()
            )
        }
        await store.docsController.loadTree(view: .my, force: true)
        await store.workController.refreshAll()
        await store.helpersController.loadHelpers(refresh: false)
        await store.globalSearchController.runImmediateSearch("Launch")

        await MainActor.run {
            let sections = store.globalSearchController.allSections
            XCTAssertFalse(sections.isEmpty)
            XCTAssertEqual(store.isolation.recentSearchQueries.first, "Launch")
        }

        // Selecting a document hit pushes DocumentReader on Library navigation stack
        let docHit = SearchHitDTO(kind: "document", source: "live", entityId: Wave7DemoFixtures.docReviewId, title: "Launch Review")
        await store.handleSearchHitSelection(docHit, dismissModal: false)
        await MainActor.run {
            XCTAssertEqual(store.activeTab, .library)
            XCTAssertEqual(
                store.libraryNavigationPath.last,
                .documentReader(docId: Wave7DemoFixtures.docReviewId, initialTitle: "Launch Review")
            )
        }

        // Selecting a message hit switches to Rooms and arms MessageFocusCoordinator on exact message
        let msgHit = SearchHitDTO(
            kind: "message",
            source: "live",
            entityId: Wave3DemoFixtures.weeklySummaryMessageId,
            roomId: Wave3DemoFixtures.weeklyRoomId,
            title: "Scout"
        )
        await store.handleSearchHitSelection(msgHit, dismissModal: true)
        await MainActor.run {
            XCTAssertEqual(store.activeTab, .rooms)
            XCTAssertEqual(store.chatNavigationPath.last?.roomID, Wave3DemoFixtures.weeklyRoomId)
            XCTAssertEqual(store.focusCoordinator.activeRequest?.messageId, Wave3DemoFixtures.weeklySummaryMessageId)
        }
    }
}

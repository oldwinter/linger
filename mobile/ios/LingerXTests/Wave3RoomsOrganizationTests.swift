import Foundation
import LingerCoreBridge
import LingerDomain
import XCTest

final class Wave3RoomsOrganizationTests: XCTestCase {
    private func makeRoom(
        id: String,
        name: String,
        kind: String = "group",
        unread: Int64 = 0,
        pinnedAt: String? = nil,
        archivedAt: String? = nil,
        updatedAt: String = "2026-12-20T07:00:00Z",
        latestText: String? = nil,
        latestMsgId: String = "msg_1",
        directPeerActive: Bool? = nil,
        createdBy: ActorRefDTO? = ActorRefDTO(id: "act_alex", tenantId: "ten_1", kind: "human", displayName: "Alex")
    ) -> RoomListItemDTO {
        RoomListItemDTO(
            id: id,
            tenantId: "ten_1",
            kind: kind,
            name: name,
            description: "Topic for \(name)",
            createdBy: createdBy,
            directPeer: kind == "direct" ? ActorRefDTO(id: "act_\(id)", tenantId: "ten_1", kind: "agent", displayName: name) : nil,
            directPeerActive: directPeerActive,
            latestMessage: latestText.map {
                LatestMessageSummaryDTO(id: latestMsgId, roomSeq: 1, rawMessage: $0, createdAt: updatedAt)
            },
            unreadMessageCount: unread,
            pinnedAt: pinnedAt,
            archivedAt: archivedAt,
            updatedAt: updatedAt
        )
    }

    func testStatusGroupingAndTopPendingDeduplicationAndNoEmptyPlaceholder() {
        let rConfirm = makeRoom(id: "r_confirm", name: "Acme Launch", unread: 2, updatedAt: "2026-12-20T07:10:00Z", latestText: "Waiting approval", latestMsgId: "m_pend")
        let rWorking = makeRoom(id: "r_working", name: "Scout", kind: "direct", updatedAt: "2026-12-20T07:08:00Z", latestText: "Indexing...")
        let rDone1 = makeRoom(id: "r_done_1", name: "Design Review", kind: "direct", updatedAt: "2026-12-20T06:00:00Z", latestText: "Clean hairlines")
        let rDone2 = makeRoom(id: "r_done_2", name: "Release Ops", pinnedAt: "2026-12-20T05:00:00Z", updatedAt: "2026-12-20T05:30:00Z", latestText: "Tagged rc2")

        let pending = PendingDecisionDTO(
            roomId: "r_confirm",
            roomName: "Acme Launch",
            messageId: "m_pend",
            card: DecisionCardDTO(decisionId: "dec_1", kind: "runtime_permission", status: "pending", title: "Run tests")
        )

        // 1. Top pending selection & deduplication
        let top = RoomOrganizationEngine.topPendingDecision(from: [pending], searchOpen: false, filter: .all)
        XCTAssertEqual(top?.card.decisionId, "dec_1")
        XCTAssertTrue(
            RoomOrganizationEngine.shouldDeduplicatePendingTag(
                roomId: "r_confirm",
                latestMessageId: "m_pend",
                topPending: top
            )
        )
        XCTAssertFalse(
            RoomOrganizationEngine.shouldDeduplicatePendingTag(
                roomId: "r_working",
                latestMessageId: "msg_1",
                topPending: top
            )
        )

        // 2. Status grouping: Needs confirmation -> In progress -> Completed (pinned first inside Completed)
        let sections = RoomOrganizationEngine.buildRoomSections(
            rooms: [rDone1, rWorking, rDone2, rConfirm],
            organization: RoomSidebarOrganizationDTO(),
            workingRoomIds: ["r_working": true],
            runningTasksByRoom: [:],
            pendingRoomIds: ["r_confirm"],
            topPendingRoomId: top?.roomId
        )
        XCTAssertEqual(sections.map(\.kind), [.needsConfirmation, .inProgress, .completed])
        XCTAssertEqual(sections[0].rooms.map(\.id), ["r_confirm"])
        XCTAssertTrue(sections[0].showHeader)
        XCTAssertEqual(sections[1].rooms.map(\.id), ["r_working"])
        XCTAssertTrue(sections[1].showHeader)
        XCTAssertEqual(sections[2].rooms.map(\.id), ["r_done_2", "r_done_1"])

        // 3. When zero pending & zero working exist: NO empty placeholder, renders conversations directly!
        XCTAssertNil(RoomOrganizationEngine.topPendingDecision(from: [], searchOpen: false, filter: .all))
        let plainSections = RoomOrganizationEngine.buildRoomSections(
            rooms: [rDone1, rDone2],
            organization: RoomSidebarOrganizationDTO(),
            workingRoomIds: [:],
            runningTasksByRoom: [:],
            pendingRoomIds: []
        )
        XCTAssertEqual(plainSections.count, 1)
        XCTAssertEqual(plainSections[0].kind, .all)
        XCTAssertFalse(plainSections[0].showHeader)
        XCTAssertEqual(plainSections[0].rooms.map(\.id), ["r_done_2", "r_done_1"])
    }

    func testCustomSectionsSortModesArchivePartitionAndSearchFiltering() {
        let r1 = makeRoom(id: "r1", name: "Weekly Report", unread: 3, pinnedAt: "2026-12-20T07:00:00Z", updatedAt: "2026-12-20T07:00:00Z", latestText: "Q4 metrics")
        let r2 = makeRoom(id: "r2", name: "Design Studio", kind: "direct", updatedAt: "2026-12-20T06:00:00Z", latestText: "Contrast verified")
        let r3 = makeRoom(id: "r3", name: "Old Sprint", archivedAt: "2026-12-19T12:00:00Z", updatedAt: "2026-12-19T12:00:00Z")
        let thread = makeRoom(id: "th1", name: "Thread", kind: "thread")

        let (active, archived) = RoomOrganizationEngine.partitionArchivedRooms([r1, r2, r3, thread])
        XCTAssertEqual(active.map(\.id), ["r1", "r2"])
        XCTAssertEqual(archived.map(\.id), ["r3"])

        let org = RoomSidebarOrganizationDTO(
            sortMode: RoomSortMode.runningFirst.rawValue,
            customSections: [RoomCustomSectionDTO(id: "sec_1", name: "Focus", roomIds: ["r2"])],
            collapsedSections: ["custom:sec_1": true]
        )
        let organized = RoomOrganizationEngine.buildRoomSections(
            rooms: active,
            organization: org,
            workingRoomIds: ["r1": true]
        )
        XCTAssertEqual(organized.map(\.kind), [.running, .custom])
        XCTAssertEqual(organized[0].rooms.map(\.id), ["r1"])
        XCTAssertTrue(organized[1].collapsed)
        XCTAssertEqual(organized[1].name, "Focus")

        // Search & filter checks
        let unreadOnly = RoomOrganizationEngine.filterRooms(
            active, filter: .unread, query: "", workingRoomIds: [:], runningTasksByRoom: [:], pendingRoomIds: []
        )
        XCTAssertEqual(unreadOnly.map(\.id), ["r1"])

        let queryHit = RoomOrganizationEngine.filterRooms(
            active, filter: .all, query: "contrast", workingRoomIds: [:], runningTasksByRoom: [:], pendingRoomIds: []
        )
        XCTAssertEqual(queryHit.map(\.id), ["r2"])

        // Archive permission rules
        let activeDm = makeRoom(id: "dm_act", name: "Scout", kind: "direct", directPeerActive: true)
        let inactiveDm = makeRoom(id: "dm_inact", name: "Old Bot", kind: "direct", directPeerActive: false)
        XCTAssertTrue(RoomOrganizationEngine.canManageRoomArchive(currentActorId: "act_alex", demoMode: false, room: r1))
        XCTAssertFalse(RoomOrganizationEngine.canManageRoomArchive(currentActorId: "act_alex", demoMode: false, room: activeDm))
        XCTAssertTrue(RoomOrganizationEngine.canManageRoomArchive(currentActorId: "act_alex", demoMode: false, room: inactiveDm))
    }
}

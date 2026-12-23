import LingerCoreBridge
import LingerDomain
import LingerFeatures
import XCTest

final class BotHubTests: XCTestCase {
    func testNavigationContractAndEmptyAccount() {
        XCTAssertEqual(HomeTab.allCases.map(\.rawValue), ["feed", "bots", "sessions", "activity", "more"])
        let hub = BotHub(tenant: "fresh", roomScope: RoomsScopeDTO(), live: LiveScopeDTO(), helpers: [], agents: [])
        XCTAssertTrue(hub.bots.isEmpty)
        XCTAssertTrue(hub.pending.isEmpty)
        XCTAssertEqual(hub.unread, 0)
        XCTAssertNil(HubDestination.profile("bot").roomID)
    }

    @MainActor
    func testDecisionSourceIsTheRequesterNotTheFirstMember() throws {
        let request = Wave4DemoFixtures.makeWeeklyPendingDecision(language: .en)
        let actor = try XCTUnwrap(request.card.requester)
        let second = ActorRefDTO(id: "second", tenantId: "ten_demo", kind: "agent", displayName: actor.displayName)
        let room = RoomListItemDTO(id: request.roomId, tenantId: "ten_demo", kind: "group", name: "Team",
                                   memberPreview: [second, actor])
        let scope = RoomsScopeDTO(rooms: [room], pendingDecisions: [request])
        let hub = BotHub(tenant: "ten_demo", roomScope: scope, live: LiveScopeDTO(pendingDecisions: [request]),
                         helpers: [], agents: [])
        XCTAssertEqual(hub.pending.count, 1)
        XCTAssertEqual(hub.unread, 0)
        XCTAssertEqual(hub.bots.filter(\.needsYou).map(\.actor.id), [actor.id])
        XCTAssertEqual(hub.bot(in: room.id, actorID: actor.id)?.actor.id, actor.id)
        XCTAssertNil(hub.bot(in: room.id))
        XCTAssertNil(hub.bot(in: room.id, actorID: "missing"))
        let snoozed = BotHub(tenant: "ten_demo", roomScope: scope,
                             live: LiveScopeDTO(snoozedDecisions: [request]), helpers: [], agents: [])
        XCTAssertTrue(snoozed.pending.isEmpty)
        let other = BotHub(tenant: "other", roomScope: scope, live: LiveScopeDTO(), helpers: [], agents: [])
        XCTAssertTrue(other.pending.isEmpty)
        XCTAssertTrue(other.bots.isEmpty)
    }

    private func request(_ id: String, room: String, actor: ActorRefDTO?, owner: String = "viewer") -> PendingDecisionDTO {
        PendingDecisionDTO(roomId: room, roomName: room, messageId: "message-" + id,
                           card: DecisionCardDTO(decisionId: id, requester: actor,
                                                 decisionOwner: ActorRefDTO(id: owner, tenantId: "team", kind: "human")))
    }

    func testBotBadgeCountsIdentitiesWhileFeedCountsRequestsAndActivityCountsUnread() throws {
        let actor = ActorRefDTO(id: "agent", tenantId: "team", displayName: "Assistant")
        let rooms = ["first", "second"].map {
            RoomListItemDTO(id: $0, tenantId: "team", kind: "group", name: $0, memberPreview: [actor], unreadMessageCount: 3)
        }
        let first = request("review", room: "first", actor: actor)
        let second = request("permission", room: "second", actor: actor)
        let helper = HelperDTO(id: "helper", tenantId: "team", agentId: actor.id, roomId: "first", name: "Coordinator")
        func snapshot(_ requests: [PendingDecisionDTO]) -> BotHub {
            BotHub(tenant: "team", roomScope: RoomsScopeDTO(rooms: rooms, pendingDecisions: requests),
                   live: LiveScopeDTO(pendingDecisions: requests), helpers: [helper], agents: [], viewerID: "viewer")
        }
        for remaining in [[first, second], [second], []] {
            let hub = snapshot(remaining)
            XCTAssertEqual(hub.pending.count, remaining.count)
            XCTAssertEqual(hub.waitingBots.count, remaining.isEmpty ? 0 : 1)
            XCTAssertEqual(hub.unread, 2)
            XCTAssertEqual(hub.waitingBots.flatMap(\.requests).map(\.messageId), remaining.map(\.messageId))
            XCTAssertEqual(hub.waitingBots.flatMap(\.requests).map(\.roomId), remaining.map(\.roomId))
        }
        let hub = snapshot([first, second])
        let bot = try XCTUnwrap(hub.waitingBots.first)
        XCTAssertEqual(bot.id, "helper:helper")
        XCTAssertEqual(hub.bot(for: actor, in: "second")?.name, bot.name)
        XCTAssertEqual(hub.requester(for: first)?.id, hub.requester(for: second)?.id)
    }

    func testSameNamePeopleAndUnattributedRequestsNeverMergeWithBotIdentity() {
        let a = ActorRefDTO(id: "a", tenantId: "team", displayName: "Sam")
        let b = ActorRefDTO(id: "b", tenantId: "team", displayName: "Sam")
        let person = ActorRefDTO(id: "a", tenantId: "team", kind: "human", displayName: "Sam")
        let foreign = ActorRefDTO(id: "a", tenantId: "other", displayName: "Sam")
        let unnamed = ActorRefDTO(id: "", tenantId: "team", displayName: "Sam")
        let room = RoomListItemDTO(id: "shared", tenantId: "team", kind: "group", name: "Team", memberPreview: [a, b])
        let all = [request("first", room: room.id, actor: a), request("second", room: room.id, actor: b),
                   request("person", room: room.id, actor: person), request("unknown", room: room.id, actor: nil),
                   request("missingID", room: room.id, actor: unnamed), request("foreign", room: room.id, actor: foreign),
                   request("otherAccount", room: room.id, actor: b, owner: "other")]
        let scope = RoomsScopeDTO(rooms: [room], pendingDecisions: all)
        let hub = BotHub(tenant: "team", roomScope: scope, live: LiveScopeDTO(), helpers: [], agents: [], viewerID: "viewer")
        XCTAssertEqual(hub.pending.count, 5)
        XCTAssertEqual(Set(hub.waitingBots.map(\.id)), ["actor:a", "actor:b"])
        XCTAssertEqual(hub.waitingBots.flatMap(\.requests).count, 2)
        for author in [nil, person, foreign, unnamed] {
            XCTAssertNil(hub.bot(for: author, in: room.id))
        }
        let prior = request("otherAccount", room: room.id, actor: b, owner: "viewer")
        let switched = BotHub(tenant: "team", roomScope: scope, live: LiveScopeDTO(snoozedDecisions: [prior]),
                              helpers: [], agents: [], viewerID: "other")
        XCTAssertEqual(switched.pending.map(\.messageId), ["message-otherAccount"])
        XCTAssertEqual(switched.waitingBots.map(\.id), ["actor:b"])
    }

    func testAmbiguousHelperDoesNotClaimRequestOrAuthor() {
        let actor = ActorRefDTO(id: "a", tenantId: "team", displayName: "Sam")
        let room = RoomListItemDTO(id: "shared", tenantId: "team", kind: "group", name: "Team", memberPreview: [actor])
        let helpers = ["h1", "h2"].map { HelperDTO(id: $0, tenantId: "team", agentId: actor.id, roomId: room.id, name: "Sam") }
        let pending = request("review", room: room.id, actor: actor)
        let hub = BotHub(tenant: "team", roomScope: RoomsScopeDTO(rooms: [room], pendingDecisions: [pending]),
                         live: LiveScopeDTO(), helpers: helpers, agents: [])
        XCTAssertEqual(hub.pending.count, 1)
        XCTAssertTrue(hub.waitingBots.isEmpty)
        XCTAssertNil(hub.requester(for: pending))
        XCTAssertNil(hub.bot(for: actor, in: room.id))
    }

    func testSharedAgentMustNotCombineSeparateHelpers() {
        let actor = ActorRefDTO(id: "agent", tenantId: "team", kind: "agent", displayName: "Two helpers")
        let rooms = ["first", "second", "third"].map {
            RoomListItemDTO(id: $0, tenantId: "team", kind: "group", name: $0, memberPreview: [actor])
        }
        let helpers = rooms.prefix(2).map {
            HelperDTO(id: $0.id, tenantId: "team", agentId: actor.id, roomId: $0.id, name: $0.name)
        }
        let hub = BotHub(tenant: "team", roomScope: RoomsScopeDTO(rooms: rooms), live: LiveScopeDTO(),
                         helpers: helpers, agents: [TenantAgentDTO(actor: actor)])
        XCTAssertEqual(hub.bots.count, 2)
        XCTAssertEqual(hub.bot(in: "second", actorID: actor.id)?.rooms.map(\.id), ["second"])
        XCTAssertNil(hub.bot(in: "third", actorID: actor.id))
    }

    func testActivityCountsUnreadSessionsIndependentlyFromRequests() {
        let rooms = (1 ... 100).map { index in
            RoomListItemDTO(id: "room-\(index)", tenantId: "team", kind: "group", name: String(repeating: "Title ", count: 25),
                            unreadMessageCount: Int64(index), archivedAt: index == 3 ? "2026-01-01T12:00:00Z" : nil)
        }
        let hub = BotHub(tenant: "team", roomScope: RoomsScopeDTO(rooms: rooms, workingRoomIds: ["room-1": true]),
                         live: LiveScopeDTO(), helpers: [], agents: [])
        XCTAssertEqual(hub.unread, 99)
        XCTAssertTrue(hub.pending.isEmpty)
        XCTAssertTrue(hub.workingIDs.contains("room-1"))
    }

    @MainActor
    func testReplacingSessionPreservesDraftAndSingleReturnPath() async {
        let store = LingerAppStore(
            launchConfig: LaunchConfiguration(demoMode: true, initialLanguage: .en, initialTab: .rooms),
            modeStorage: InMemoryKeyValueStorage(), hadPriorCoreDataDirectory: true,
            lockStorage: InMemoryKeyValueStorage(), draftsSecretStore: InMemorySecretStore()
        )
        let room = Wave3DemoFixtures.weeklyRoomId
        store.chatNavigationPath.append(.profile("helper"))
        await store.openRoom(room, focusMessageId: Wave4DemoFixtures.weeklyDraftMessageId, botID: "helper")
        store.updateDraft(roomId: room, text: "Unsent")
        await store.openRoom(Wave4DemoFixtures.galleryRoomId, botID: "helper", replacing: true)
        XCTAssertEqual(store.chatNavigationPath.count, 2)
        XCTAssertEqual(store.activeOpenRoomId, Wave4DemoFixtures.galleryRoomId)
        XCTAssertEqual(store.draftText(for: Wave4DemoFixtures.galleryRoomId), "")
        await store.openRoom(room, botID: "helper", replacing: true)
        XCTAssertEqual(store.draftText(for: room), "Unsent")
        store.popCurrentRoom()
        XCTAssertNil(store.activeOpenRoomId)
        XCTAssertEqual(store.chatNavigationPath, [.profile("helper")])
    }

    @MainActor
    func testChangeHostResetsSourceAndAttributionBeforeRefresh() async throws {
        let store = LingerAppStore(
            launchConfig: LaunchConfiguration(demoMode: true, initialLanguage: .en, initialTab: .rooms),
            modeStorage: InMemoryKeyValueStorage(), hadPriorCoreDataDirectory: true,
            lockStorage: InMemoryKeyValueStorage(), draftsSecretStore: InMemorySecretStore()
        )
        store.seedMultiHostDemoFixtures()
        let other = try XCTUnwrap(store.savedHosts.first { $0.id == "host_office_relay" })
        let request = Wave4DemoFixtures.makeWeeklyPendingDecision(language: .en)
        store.roomsScope = RoomsScopeDTO(pendingDecisions: [request])
        store.liveScope = LiveScopeDTO(pendingDecisions: [request])
        store.homeTab = .activity
        store.chatNavigationPath = [.chat(request.roomId, bot: "first")]
        store.showToast("First account", actionLabel: "Undo") {}
        await store.switchHost(other)
        XCTAssertEqual(store.homeTab, .feed)
        XCTAssertTrue(store.chatNavigationPath.isEmpty)
        XCTAssertTrue(store.roomsScope.pendingDecisions.isEmpty)
        XCTAssertTrue(store.liveScope.pendingDecisions.isEmpty)
        XCTAssertNil(store.toastActionLabel)
        XCTAssertEqual(store.activeHostProfile?.id, other.id)
    }
}

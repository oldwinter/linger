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
                         helpers: [], agents: [], viewerID: request.card.decisionOwner.id)
        XCTAssertEqual(hub.pending.count, 1)
        XCTAssertEqual(hub.unread, 0)
        XCTAssertEqual(hub.bots.filter(\.needsYou).map(\.actor.id), [actor.id])
        XCTAssertEqual(hub.bot(in: room.id, actorID: actor.id)?.actor.id, actor.id)
        XCTAssertNil(hub.bot(in: room.id))
        XCTAssertNil(hub.bot(in: room.id, actorID: "missing"))
        let snoozed = BotHub(tenant: "ten_demo", roomScope: scope,
                             live: LiveScopeDTO(snoozedDecisions: [request]), helpers: [], agents: [],
                             viewerID: request.card.decisionOwner.id)
        XCTAssertTrue(snoozed.pending.isEmpty)
        let other = BotHub(tenant: "other", roomScope: scope, live: LiveScopeDTO(), helpers: [], agents: [],
                           viewerID: request.card.decisionOwner.id)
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
                         live: LiveScopeDTO(), helpers: helpers, agents: [], viewerID: "viewer")
        XCTAssertEqual(hub.pending.count, 1)
        XCTAssertTrue(hub.waitingBots.isEmpty)
        XCTAssertNil(hub.requester(for: pending))
        XCTAssertNil(hub.bot(for: actor, in: room.id))
    }

    func testSharedCollaborationAndUnlistedThreadUseOneOwnershipRule() {
        let actor = ActorRefDTO(id: "a", tenantId: "team", displayName: "Same")
        let helpers = ["h1", "h2"].map {
            HelperDTO(id: $0, tenantId: "team", agentId: actor.id, roomId: $0, name: "Same",
                      collaborationRooms: [HelperCollaborationRoomDTO(roomId: "shared")])
        }
        let shared = request("review", room: "shared", actor: actor)
        let main = request("direct", room: "h1", actor: actor)
        let room = RoomListItemDTO(id: "shared", tenantId: "team", kind: "group", name: "Team", memberPreview: [actor])
        let hub = BotHub(tenant: "team", roomScope: RoomsScopeDTO(rooms: [room]),
                         live: LiveScopeDTO(pendingDecisions: [shared, main]), helpers: helpers, agents: [], viewerID: "viewer")
        XCTAssertEqual(hub.pending.map(\.messageId), ["message-review", "message-direct"])
        XCTAssertNil(hub.requester(for: shared))
        XCTAssertNil(hub.bot(for: actor, in: "shared"))
        XCTAssertEqual(hub.waitingBots.map(\.id), ["helper:h1"])
        XCTAssertEqual(hub.waitingBots.first?.requests.map(\.messageId), ["message-direct"])
        XCTAssertEqual(hub.requester(for: main)?.id, "helper:h1")

        let thread = PendingDecisionDTO(roomId: "off-page", roomName: "Thread", roomKind: "thread",
                                        parentRoomId: room.id, messageId: "source", card: main.card)
        let other = BotHub(tenant: "team", roomScope: RoomsScopeDTO(),
                           live: LiveScopeDTO(pendingDecisions: [thread]), helpers: [helpers[0]], agents: [], viewerID: "viewer")
        XCTAssertEqual(other.requester(for: thread)?.id, "helper:h1")
        XCTAssertEqual(other.bot(in: thread.roomId, actorID: actor.id)?.requests.first?.messageId, "source")
        XCTAssertEqual(other.waitingBots.count, 1)
        XCTAssertTrue(other.rooms.isEmpty)
        XCTAssertTrue(other.bots[0].rooms.isEmpty)
    }

    func testRequestPreviewUsesTrustedTitleAndSanitizesBothIdentityPaths() throws {
        let actor = ActorRefDTO(id: "a", tenantId: "team", displayName: "Sa\u{202E}m\u{061c}")
        let card = DecisionCardDTO(decisionId: "review", kind: "cli_action_confirmation",
                                   title: "Untrusted override", requester: actor, cliActionConfirmation: .object([
                                    "action_code": .string("privacy.vault.clear"),
                                    "domain": .string("privacy"), "risk_level": .string("critical"),
                                    "action_digest": .string(String(repeating: "a", count: 64)),
                                   ]))
        let item = PendingDecisionDTO(roomId: "room", roomName: "Team\u{202E}", card: card)
        let helper = HelperDTO(id: "helper", tenantId: "team", agentId: actor.id, roomId: "room", name: "Alias")
        let hub = BotHub(tenant: "team", roomScope: RoomsScopeDTO(pendingDecisions: [item]),
                         live: LiveScopeDTO(), helpers: [helper], agents: [], viewerID: "viewer")
        let owner = try XCTUnwrap(hub.requester(for: item))
        XCTAssertEqual(owner.name, "Alias")
        for candidate in [nil, owner] {
            let preview = HubRequestPreview(item: item, bot: candidate, language: .en)
            XCTAssertNotEqual(preview.title, card.title)
            XCTAssertEqual(preview.title, decisionCardDisplayTitle(decoded: card.decodeTyped(), language: .en))
            XCTAssertEqual(preview.requester, "Sa m")
            XCTAssertEqual(preview.room, "Team")
        }
    }

    func testOrdinaryPreviewSanitizesControlsAndKeepsTheActualActor() throws {
        let actor = ActorRefDTO(id: "a", tenantId: "team", displayName: "Sa\u{202E}m\u{061c}")
        let item = PendingDecisionDTO(roomId: "room", roomName: "Team",
            card: DecisionCardDTO(decisionId: "review", kind: "question", title: "Review\u{202E}\nnow\r", requester: actor))
        let helper = HelperDTO(id: "helper", tenantId: "team", agentId: actor.id, roomId: "room", name: "Alias")
        let hub = BotHub(tenant: "team", roomScope: RoomsScopeDTO(pendingDecisions: [item]),
                         live: LiveScopeDTO(), helpers: [helper], agents: [], viewerID: "viewer")
        let owner = try XCTUnwrap(hub.requester(for: item))
        let preview = HubRequestPreview(item: item, bot: owner, language: .en)
        XCTAssertEqual(preview.title, "Review now")
        XCTAssertEqual(preview.requester, "Alias (Sa m)")
        XCTAssertEqual(HubRequestPreview(item: item, bot: nil, language: .en).requester, "Sa m")
    }

    func testSharedRoomPreviewAndUnlistedRunRequireScopedAuthor() throws {
        let actor = ActorRefDTO(id: "a", tenantId: "team", displayName: "One")
        let other = ActorRefDTO(id: "b", tenantId: "team", displayName: "Two")
        let room = RoomListItemDTO(id: "group", tenantId: "team", name: "Shared", memberPreview: [actor, other],
                                   latestMessage: LatestMessageSummaryDTO(rawMessage: "Sent by One", author: actor))
        let helper = HelperDTO(id: "helper", agentId: "a", roomId: "group", name: " \u{202E} ")
        let run = RoomRunStatusDTO(runId: "job", roomId: "thread", agent: RoomRunStatusAgentRefDTO(id: "a"))
        let foreign = RoomListItemDTO(id: "foreign", tenantId: "other", name: "Hidden")
        let otherRun = RoomRunStatusDTO(runId: "wrong", roomId: "foreign", agent: run.agent)
        let hub = BotHub(tenant: "team", roomScope: RoomsScopeDTO(rooms: [room, foreign]),
                         live: LiveScopeDTO(activeRuns: [run, otherRun]), helpers: [helper], agents: [])
        let first = try XCTUnwrap(hub.bot(for: actor, in: room.id))
        XCTAssertEqual(first.name, "One")
        XCTAssertEqual(first.summary, "Sent by One")
        XCTAssertEqual(hub.bot(for: other, in: room.id)?.summary, "")
        XCTAssertTrue(first.working)
        XCTAssertEqual(first.activeRuns.map(\.id), ["job"])
        XCTAssertEqual(hub.bot(for: run, in: "thread")?.id, first.id)
        XCTAssertNil(hub.bot(for: run, in: "group"))
        XCTAssertNil(hub.bot(for: otherRun, in: "foreign"))
        XCTAssertFalse(hub.acceptsAgent(ActorRefDTO(id: "a", tenantId: "other")))
    }

    func testUnanchoredRecapBelongsToTheRoomAndNeverBorrowsAMessage() {
        let run = RoomRunStatusDTO(runId: "job", roomId: "room", status: "completed")
        XCTAssertNil(run.explicitMessageSource)
        XCTAssertNil(LiveRunsOrdering.roomSummary([run], roomId: "other"))
        XCTAssertEqual(LiveRunsOrdering.roomSummary([run], roomId: "room")?.id, run.id)
        let linked = RoomRunStatusDTO(runId: "linked", roomId: "room", status: "completed", sourceMessageId: " message ")
        XCTAssertEqual(linked.explicitMessageSource?.messageId, "message")
        XCTAssertNil(LiveRunsOrdering.roomSummary([linked], roomId: "room"))
        let active = RoomRunStatusDTO(runId: "active", roomId: "room", status: "active", sourceMessageId: " ")
        XCTAssertNil(LiveRunsOrdering.roomSummary([run, active], roomId: "room"))
    }

    func testSessionSearchMatchesDisplayedHelperAndOriginalNameWithoutSkippingFilters() {
        let peer = ActorRefDTO(id: "bot", tenantId: "team", displayName: "Scout")
        let room = RoomListItemDTO(id: "room", tenantId: "team", kind: "direct", name: "Research", directPeer: peer)
        let helper = HelperDTO(id: "helper", tenantId: "team", agentId: peer.id, roomId: room.id, name: "Atlas")
        let hub = BotHub(tenant: "team", roomScope: RoomsScopeDTO(rooms: [room]),
                         live: LiveScopeDTO(), helpers: [helper], agents: [])
        func matches(_ query: String, _ filter: RoomsFilter) -> [String] {
            RoomOrganizationEngine.filterRooms([room], filter: filter, query: query, workingRoomIds: [:],
                runningTasksByRoom: [:], pendingRoomIds: [], sessionTitle: hub.sessionTitle).map(\.id)
        }
        XCTAssertEqual(matches("atLAS", .direct), [room.id])
        XCTAssertEqual(matches("Research", .all), [room.id])
        XCTAssertTrue(matches("Atlas", .unread).isEmpty)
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
    func testSimulatedHostRemainsIsolatedWhenHelpersAndRoomsReload() async throws {
        let store = LingerAppStore(
            bridge: MockCoreBridge(), launchConfig: LaunchConfiguration(demoMode: true),
            modeStorage: InMemoryKeyValueStorage(), hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(), draftsSecretStore: InMemorySecretStore()
        )
        await store.ensureStarted(systemDark: true)
        await store.helpersController.loadHelpers()
        XCTAssertFalse(store.helpersController.helpers.isEmpty)
        let original = try XCTUnwrap(store.activeHostProfile)
        store.seedMultiHostDemoFixtures()
        let other = try XCTUnwrap(store.savedHosts.first { $0.id == "host_office_relay" })
        await store.switchHost(other)
        await store.refreshAllScopes()
        await store.helpersController.loadHelpers(refresh: true)
        XCTAssertTrue(store.hub.bots.isEmpty)
        XCTAssertTrue(store.hub.pending.isEmpty)
        XCTAssertTrue(store.hub.activity.isEmpty)
        XCTAssertTrue(store.helpersController.helpers.isEmpty)
        XCTAssertTrue(store.helpersController.actorAvatars.isEmpty)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)
        await store.workspaceController.loadWorkspaces()
        XCTAssertEqual(store.workspaceController.accessState, .notConnected)
        XCTAssertTrue(store.workspaceController.workspaces.isEmpty)
        await store.switchHost(original)
        XCTAssertFalse(store.helpersController.helpers.isEmpty)
        XCTAssertEqual(store.activeHostProfile?.id, original.id)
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

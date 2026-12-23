import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
@testable import LingerFeatures
import SQLite3
import SwiftUI
import XCTest

/// Exercise the non-demo store against the same action names and payloads as the Go bridge.
/// A suspended response captures the outgoing computer's data before the host changes.
private actor HubBridge: CoreBridgeClient {
    let base = MockCoreBridge()
    private var blocked = Set<String>()
    private var waiting = [String: CheckedContinuation<Void, Never>]()
    private(set) var pages = [Bool]()
    private(set) var helperHosts = [String]()
    private(set) var refreshFlags = [Bool]()
    private let stalled: Bool
    private let historyError: Bool

    init(stalled: Bool = false, historyError: Bool = false) {
        self.stalled = stalled
        self.historyError = historyError
    }

    func hold(_ type: String) { blocked.insert(type) }

    func resume(_ type: String) {
        blocked.remove(type)
        waiting.removeValue(forKey: type)?.resume()
    }

    func waitForDispatch(_ type: String) async throws {
        for _ in 0..<500 {
            if waiting[type] != nil { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        resume(type)
        XCTFail("Missing dispatch: \(type)")
    }

    func start(config: StartConfigDTO) async throws { try await base.start(config: config) }
    func eventStream() async -> AsyncStream<EventEnvelopeDTO> { AsyncStream { $0.finish() } }
    func stop() async -> Int32 { await base.stop() }
    func diagnostics() async -> CoreBridgeDiagnostics { await base.diagnostics() }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        let host = await base.activeHostId ?? ""
        let tenant = await base.hosts.first { $0.id == host }?.tenantId ?? ""
        if blocked.remove(type) != nil {
            await withCheckedContinuation { waiting[type] = $0 }
        }
        switch type {
        case "helpers.list":
            helperHosts.append(host)
            guard let refresh = payload?.objectValue?["refresh"]?.boolValue else {
                return ActionResponseDTO(ok: false, code: "INVALID_PAYLOAD")
            }
            refreshFlags.append(refresh)
            let list = HelpersScopeDTO(helpers: [HelperDTO(id: host, tenantId: tenant, agentId: "agent", name: "Atlas")],
                                       hostId: host, tenantId: tenant)
            return ActionResponseDTO(ok: true, data: try? .from(list))
        case "rooms.sendMessage" where !(await base.online):
            return ActionResponseDTO(ok: true, data: .object(["message": .object(["id": .string("")])]))
        case "rooms.loadMessages":
            guard let older = payload?.objectValue?["older"]?.boolValue,
                  payload == .object(["room_id": .string("history"), "older": .bool(older)]) else {
                return ActionResponseDTO(ok: false, code: "INVALID_PAYLOAD")
            }
            pages.append(older)
            if older && historyError {
                return ActionResponseDTO(ok: false, code: "OFFLINE", message: "History unavailable offline")
            }
            return ActionResponseDTO(ok: true)
        default:
            return await base.dispatch(type: type, payload: payload, id: id)
        }
    }

    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        if scopes == ["room:history"], roomId == "history" {
            let found = !stalled && !historyError && pages.last == true
            let messages = (found ? ["original", "latest"] : ["latest"]).map { MessageDTO(id: $0, roomId: "history") }
            let detail = RoomDetailScopeDTO(roomId: "history", messages: messages, hasMore: true)
            return SnapshotResponseDTO(ok: true, data: ["room:history": try! .from(detail)])
        }
        return await base.snapshot(scopes: scopes, roomId: roomId, runId: runId, sinceRev: sinceRev)
    }
}

@MainActor
final class BotHubContractTests: XCTestCase {
    private func start(_ bridge: HubBridge) async -> LingerAppStore {
        let store = LingerAppStore(
            bridge: bridge, launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(), hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(), draftsSecretStore: InMemorySecretStore()
        )
        await store.ensureStarted(systemDark: false)
        XCTAssertFalse(store.core.demoMode)
        return store
    }

    /// Exercise the shipped Go ABI and its own cache migrations. Port zero cannot serve a peer.
    func testNativeOfflineCacheHasHelpersButNoVerifiedDecisionViewer() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let cache = root.appendingPathComponent("cache")
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let prefs = """
        {"linger.hosts.v1":[{"id":"offline","mode":"direct","name":"Offline Lab","tenant_id":"lab",
          "account_id":"synthetic","primary_url":"http://127.0.0.1:0","allow_plain_http":true}],
         "linger.preferences.v1":{"active_host_id":"offline"}}
        """
        try Data(prefs.utf8).write(to: root.appendingPathComponent("preferences.json"))
        let secrets = InMemorySecretStore()
        try secrets.set(key: "host:offline:credential", value: Data(UUID().uuidString.utf8))
        let runtime = CoreBridgeRuntime(hostRouter: HostBridgeRouter(secretStore: secrets, cacheDir: cache.path))
        let config = StartConfigDTO(dataDir: root.path, cacheDir: cache.path, appVersion: "test", versionCode: 1,
                                    platform: "ios", deviceName: "Simulator", locale: "en", isDark: false,
                                    autoConnect: false, startDiscovery: false, useHostPrefs: false, demoMode: false)
        let connect = JSONValue.object(["host_id": .string("offline")])
        try await runtime.start(config: config)
        _ = await runtime.dispatch(type: "host.connect", payload: connect)
        _ = await runtime.stop()
        try seedOfflineCache(at: cache.appendingPathComponent("offline.sqlite"))
        try await runtime.start(config: config)
        _ = await runtime.dispatch(type: "lifecycle.setOnline", payload: .object(["online": .bool(false)]))
        let result = await runtime.dispatch(type: "host.connect", payload: connect)
        XCTAssertFalse(result.ok)
        let store = LingerAppStore(
            bridge: runtime, launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(), hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(), draftsSecretStore: InMemorySecretStore()
        )
        await store.refreshAllScopes()
        XCTAssertFalse(store.core.demoMode)
        guard !store.core.online else { return XCTFail("Synthetic cache must remain offline") }
        XCTAssertEqual(store.core.phase, "reconnecting")
        XCTAssertEqual(store.core.activeHost?.accountId, "synthetic")
        XCTAssertNil(store.core.identity)
        await store.helpersController.loadHelpers()
        XCTAssertEqual(store.hub.bots.map(\.id), ["helper:atlas"])
        await store.openRoom("shared")
        await store.refreshAllScopes()
        XCTAssertEqual(store.roomsScope.pendingDecisions.map(\.card.decisionOwner.id), ["other"])
        XCTAssertTrue(store.hub.pending.isEmpty)
        XCTAssertTrue(store.hub.waitingBots.isEmpty)
        XCTAssertFalse(store.canQueueOfflineMessage(in: store.roomsScope.rooms.first))

        // Test the Go acknowledgment separately from the UI eligibility gate above.
        let receipt = await runtime.dispatch(type: "rooms.sendMessage", payload: .object([
            "room_id": .string("shared"), "text": .string("Synthetic offline draft"), "observe_delivery": .bool(true)
        ]))
        _ = await runtime.stop()
        XCTAssertTrue(receipt.ok)
        XCTAssertEqual(receipt.data?.objectValue?["message"]?.objectValue?["id"]?.stringValue, "")
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        XCTAssertEqual(sqlite3_open_v2(cache.appendingPathComponent("offline.sqlite").path, &db, SQLITE_OPEN_READONLY, nil), SQLITE_OK)
        var statement: OpaquePointer?
        defer { sqlite3_finalize(statement) }
        let count = "SELECT count(*) FROM outbox_queue WHERE kind = 'message.create' AND target_id = 'shared'"
        XCTAssertEqual(sqlite3_prepare_v2(db, count, -1, &statement, nil), SQLITE_OK)
        XCTAssertEqual(sqlite3_step(statement), SQLITE_ROW)
        XCTAssertEqual(sqlite3_column_int(statement, 0), 1)
    }

    private func seedOfflineCache(at url: URL) throws {
        var db: OpaquePointer?
        let result = sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READWRITE, nil)
        defer { sqlite3_close(db) }
        XCTAssertEqual(result, SQLITE_OK)
        let seed = """
        INSERT INTO helpers_cache(tenant_id, helper_id, kind, name, archived, payload_json, updated_at)
        VALUES ('lab','atlas','custom','Atlas',0,
          '{"id":"atlas","tenant_id":"lab","agent_id":"agent","room_id":"shared","name":"Atlas"}','2026-01-01');
        INSERT INTO rooms(room_id, tenant_id, name, kind, payload_json, updated_at)
        VALUES ('shared','lab','Planning','group',
          '{"id":"shared","tenant_id":"lab","kind":"group","name":"Planning"}','2026-01-01');
        INSERT INTO messages(message_id, room_id, author_name, raw_message, payload_json, created_at)
        VALUES ('source','shared','Scout','',
          '{"id":"source","room_id":"shared","tenant_id":"lab","card":{"status":"pending","decision_id":"decision",
          "title":"Synthetic review","requester":{"kind":"agent","id":"agent","display_name":"Scout"},
          "decision_owner":{"kind":"human","id":"other"}}}','2026-01-01');
        """
        XCTAssertEqual(sqlite3_exec(db, seed, nil, nil, nil), SQLITE_OK)
    }

    func testOriginalMessageLoadsOnPageTwoAndStalledCursorStops() async {
        for stalled in [false, true] {
            let bridge = HubBridge(stalled: stalled)
            let store = await start(bridge)
            await store.openRoom("history", focusMessageId: "original")
            let pages = await bridge.pages
            XCTAssertEqual(pages, [false, true])
            let messages = store.roomDetail(for: "history").messages
            let focused = store.focusCoordinator.consumeIfPending(roomId: "history", messages: messages)
            XCTAssertEqual(focused?.messageId, stalled ? nil : "original")
            XCTAssertEqual(store.focusCoordinator.highlightedMessageId, stalled ? nil : "original")
        }
    }

    func testOfflineReadsOnlyTheReconciledCacheAndOnlineRefreshResumes() async throws {
        for phase in ["connected", "reconnecting"] {
            let bridge = HubBridge()
            await bridge.base.setConnectionState(phase: phase, online: false)
            let store = await start(bridge)
            let host = try XCTUnwrap(store.core.activeHost)
            await store.helpersController.loadHelpers()
            XCTAssertEqual(store.hub.bots.first?.helper?.id, host.id)
            XCTAssertTrue(store.helpersController.offline)
            await store.helpersController.loadHelpers(refresh: true)
            let local = await bridge.refreshFlags
            XCTAssertEqual(local, [false])

            await bridge.base.setConnectionState(phase: "connected", online: true)
            await store.refreshHub()
            let online = await bridge.refreshFlags
            XCTAssertEqual(online, [false, true])
            XCTAssertFalse(store.helpersController.offline)
        }
    }

    func testUnverifiedScopesAndLateLockCannotPopulateTheList() async throws {
        let bridge = HubBridge()
        let store = await start(bridge)
        let valid = store.core
        store.core.online = false
        for phase in ["connecting", "disconnected", "expired"] {
            store.core.phase = phase
            XCTAssertNil(store.hubLoadGeneration)
        }
        store.core = valid
        store.core.identity = CurrentIdentityDTO(account: AccountRefDTO(id: "different"))
        XCTAssertNil(store.hubLoadGeneration)
        store.core.identity = nil
        store.core.activeHost = HostProfileDTO(id: valid.activeHost?.id ?? "", tenantId: valid.tenantId)
        XCTAssertNil(store.hubLoadGeneration)
        store.core = valid
        await bridge.hold("helpers.list")
        let request = Task { await store.helpersController.loadHelpers() }
        try await bridge.waitForDispatch("helpers.list")
        store.core.biometricLocked = true
        await bridge.resume("helpers.list")
        await request.value
        XCTAssertFalse(store.helpersController.loading)
        XCTAssertTrue(store.helpersController.helpers.isEmpty)
    }

    func testMissingOrWrongTenantActorCannotSeeOwnedRequests() async throws {
        let bridge = HubBridge()
        let store = await start(bridge)
        let host = try XCTUnwrap(store.core.activeHost)
        let tenant = try XCTUnwrap(host.tenantId)
        let actor = ActorRefDTO(id: "agent", tenantId: tenant, kind: "agent", displayName: "Scout")
        let viewer = store.core.currentActorId()
        XCTAssertFalse(viewer.isEmpty)
        let requests = [viewer, "another"].map { owner in
            PendingDecisionDTO(roomId: "shared", roomName: "Shared", messageId: owner,
                card: DecisionCardDTO(decisionId: owner, requester: actor,
                    decisionOwner: ActorRefDTO(id: owner, tenantId: tenant, kind: "human")))
        }
        await bridge.base.setPendingDecisions(requests, forHost: host.id)
        await store.refreshAllScopes()
        let helper = HelperDTO(id: "atlas", roomId: "shared", pendingDecisionCount: 4, pendingDecisions: [
            HelperPendingDecisionDTO(decisionId: viewer, messageId: viewer),
            HelperPendingDecisionDTO(decisionId: "another", roomId: "shared", messageId: "another"),
            HelperPendingDecisionDTO(decisionId: viewer, roomId: "foreign", messageId: viewer),
            HelperPendingDecisionDTO(decisionId: viewer, roomId: "shared", messageId: "stale")
        ])
        XCTAssertEqual(helper.visibleDecisions(in: store.hub.pending).map(\.decisionId), [viewer])
        XCTAssertEqual(store.hub.pending.map(\.messageId), [viewer])
        XCTAssertEqual(store.hub.waitingBots.count, 1)
        XCTAssertEqual(store.liveOverviewSnapshot.pendingDecisions.map(\.messageId), [viewer])
        XCTAssertEqual(store.totalPendingCount, 1)
        let identity = store.core.identity
        for missing in [nil, CurrentIdentityDTO(actors: [ActorRefDTO(id: viewer, tenantId: "other")])] {
            store.core.identity = missing
            XCTAssertTrue(store.effectiveActorIdForDecisions.isEmpty)
            XCTAssertTrue(store.hub.pending.isEmpty)
            XCTAssertTrue(helper.visibleDecisions(in: store.hub.pending).isEmpty)
            XCTAssertTrue(store.hub.pendingRoomIDs.isEmpty)
            XCTAssertTrue(store.hub.waitingBots.isEmpty)
            XCTAssertTrue(store.liveOverviewSnapshot.pendingDecisions.isEmpty)
            XCTAssertEqual(store.liveNeedsYouCount, 0)
            XCTAssertEqual(store.totalPendingCount, 0)
        }
        store.core.identity = identity
        XCTAssertEqual(store.hub.waitingBots.first?.requests.map(\.messageId), [viewer])
        store.core.tenantId = nil
        store.core.identity = CurrentIdentityDTO(actors: [ActorRefDTO(id: viewer, tenantId: "other")])
        XCTAssertTrue(store.hub.pending.isEmpty)
        XCTAssertEqual(store.totalPendingCount, 0)
    }

    func testQueuedMessageIsAcknowledgedAndHistoryFailureSurvivesSourceJump() async {
        let bridge = HubBridge(historyError: true)
        await bridge.base.setConnectionState(phase: "reconnecting", online: false)
        let store = await start(bridge)
        let room = "history"
        await store.openRoom(room, focusMessageId: "original")
        XCTAssertTrue(store.toastIsError)
        XCTAssertEqual(store.toastMessage, "History unavailable offline")
        store.dismissToast()
        store.updateDraft(roomId: room, text: "Synthetic offline note")
        await store.sendMessage(roomId: room, text: "Synthetic offline note")
        XCTAssertEqual(store.draftText(for: room), "")
        XCTAssertEqual(store.toastMessage, TownL10n.string("helpers_detail_queued_offline_toast", language: store.languagePreference))
        XCTAssertFalse(store.toastIsError)
        store.dismissToast()
        await bridge.base.setConnectionState(phase: "connected", online: true)
        await store.refreshAllScopes()
        await store.sendMessage(roomId: room, text: "Synthetic online note")
        XCTAssertNil(store.toastMessage)
    }

    func testSwitchBlocksPrematureReadsAndDiscardsThePreviousAccountsLateResponse() async throws {
        let bridge = HubBridge()
        let store = await start(bridge)
        let first = try XCTUnwrap(store.activeHostProfile)
        let other = try XCTUnwrap(store.savedHosts.first { $0.id != first.id })
        XCTAssertNotEqual(first.accountId, other.accountId)
        await bridge.hold("helpers.list")
        let old = Task { await store.helpersController.loadHelpers() }
        try await bridge.waitForDispatch("helpers.list")
        await bridge.hold("host.connect")
        let transition = Task { await store.switchHost(other) }
        try await bridge.waitForDispatch("host.connect")
        XCTAssertNil(store.hubLoadGeneration)
        XCTAssertNil(store.helpersController.scopeKey)
        await store.refreshHub()
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)
        XCTAssertTrue(store.hub.bots.isEmpty)
        let earlyReads = await bridge.helperHosts
        XCTAssertTrue(earlyReads.isEmpty)
        await bridge.resume("host.connect")
        await transition.value
        XCTAssertNotNil(store.hubLoadGeneration)
        await bridge.base.setConnectionState(phase: "reconnecting", online: false)
        await store.refreshAllScopes()
        await store.helpersController.loadHelpers()
        XCTAssertTrue(store.helpersController.offline)
        XCTAssertEqual(store.helpersController.scopeKey?.accountId, other.accountId)
        XCTAssertEqual(store.helpersController.helpers.map(\.id), [other.id])
        await bridge.resume("helpers.list")
        await old.value
        XCTAssertEqual(store.helpersController.helpers.map(\.id), [other.id])
        XCTAssertTrue(store.helpersController.loaded)
    }

    func testFailedSwitchRestoresOriginalScopeAndSameHostCanReload() async throws {
        let bridge = HubBridge()
        let store = await start(bridge)
        let first = try XCTUnwrap(store.activeHostProfile)
        let other = try XCTUnwrap(store.savedHosts.first { $0.id != first.id })
        await bridge.base.setActionError("host.connect", code: "UNAVAILABLE", message: "Unavailable")
        await store.switchHost(other)
        XCTAssertTrue(store.toastIsError)
        XCTAssertEqual(store.activeHostProfile?.id, first.id)
        XCTAssertNotNil(store.hubLoadGeneration)
        await store.helpersController.loadHelpers()
        XCTAssertEqual(store.helpersController.helpers.map(\.id), [first.id])
        await store.switchHost(first)
        XCTAssertFalse(store.helpersController.loaded)
        await store.helpersController.loadHelpers()
        let reads = await bridge.helperHosts
        XCTAssertEqual(reads, [first.id, first.id])
    }

    func testDirectChatSkipsArchivedLeftAndOtherTenantAndReusesTheBotProfile() async throws {
        let store = await start(HubBridge())
        let tenant = try XCTUnwrap(store.activeHostProfile?.tenantId)
        let peer = ActorRefDTO(id: "peer", tenantId: tenant, kind: "agent", displayName: "Bot")
        store.roomsScope.rooms = ["old", "left", "foreign", "active"].map { room in
            RoomListItemDTO(id: room, tenantId: room == "foreign" ? "different" : tenant, kind: "direct",
                            name: room, directPeer: peer, participation: room == "left" ? "left" : nil,
                            archivedAt: room == "old" ? "2026-12-01" : nil)
        }
        store.chatNavigationPath = [.profile("bot")]
        await store.openDirectConversation(with: peer, botID: "bot")
        XCTAssertEqual(store.chatNavigationPath, [.profile("bot"), .chat("active", bot: "bot")])
        store.showBotTasks("bot")
        XCTAssertEqual(store.chatNavigationPath, [.profile("bot")])
        store.moreNavigationPath = [.helpersList]
        store.selectHome(.more)
        XCTAssertTrue(store.moreNavigationPath.isEmpty)
    }

    func testLightBotActionsAndStatusContrast() {
        let colors = TownColors.light
        func rgb(_ color: Color) -> (Int, Int, Int) {
            let value = color.resolve(in: EnvironmentValues())
            return (Int((value.red * 255).rounded()), Int((value.green * 255).rounded()), Int((value.blue * 255).rounded()))
        }
        for background in [colors.hubCanvas, colors.hubControl] {
            for color in [colors.hubAttention, colors.hubAction, colors.hubHint] {
                XCTAssertGreaterThanOrEqual(BotBubbleTheme.contrastRatio(bg: rgb(background), fg: rgb(color)), 4.5)
            }
            for color in [colors.hubProgress, colors.hubSuccess] {
                XCTAssertGreaterThanOrEqual(BotBubbleTheme.contrastRatio(bg: rgb(background), fg: rgb(color)), 3)
            }
        }
        XCTAssertEqual(TownColors.dark.hubAttention, .orange)
        XCTAssertEqual(TownColors.dark.hubProgress, .yellow)
    }
}

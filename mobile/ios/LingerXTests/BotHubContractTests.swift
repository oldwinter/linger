import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
@testable import LingerFeatures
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
    private let stalled: Bool

    init(stalled: Bool = false) { self.stalled = stalled }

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
        if blocked.remove(type) != nil {
            await withCheckedContinuation { waiting[type] = $0 }
        }
        switch type {
        case "helpers.list":
            helperHosts.append(host)
            let list = HelpersScopeDTO(helpers: [HelperDTO(id: host, agentId: "agent", name: host)], hostId: host)
            return ActionResponseDTO(ok: true, data: try? .from(list))
        case "rooms.loadMessages":
            guard let older = payload?.objectValue?["older"]?.boolValue,
                  payload == .object(["room_id": .string("history"), "older": .bool(older)]) else {
                return ActionResponseDTO(ok: false, code: "INVALID_PAYLOAD")
            }
            pages.append(older)
            return ActionResponseDTO(ok: true)
        default:
            return await base.dispatch(type: type, payload: payload, id: id)
        }
    }

    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        if scopes == ["room:history"], roomId == "history" {
            let found = !stalled && pages.last == true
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
        await store.helpersController.loadHelpers()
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

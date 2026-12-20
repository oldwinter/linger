import Foundation
import LingerCoreBridge
import XCTest

final class CoreBridgeRuntimeIntegrationTests: XCTestCase {
    func testNativeCoreStartDispatchSnapshotEventsAndZeroLeakFree() async throws {
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-core-test-\(UUID().uuidString)", isDirectory: true)
        let dataDir = tempRoot.appendingPathComponent("data", isDirectory: true)
        let cacheDir = tempRoot.appendingPathComponent("cache", isDirectory: true)
        try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let secrets = InMemorySecretStore()
        let router = HostBridgeRouter(
            secretStore: secrets,
            appVersion: "0.1.0-test",
            versionCode: 42,
            cacheDir: cacheDir.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)

        let eventStream = await runtime.eventStream()
        let eventCollector = Task<[EventEnvelopeDTO], Never> {
            var collected: [EventEnvelopeDTO] = []
            for await event in eventStream {
                collected.append(event)
                if collected.count >= 2 { break }
            }
            return collected
        }

        try await runtime.start(config: StartConfigDTO(
            dataDir: dataDir.path,
            cacheDir: cacheDir.path,
            appVersion: "0.1.0-test",
            versionCode: 42,
            platform: "ios",
            deviceName: "iPhone Simulator",
            locale: "en",
            isDark: true,
            autoConnect: false,
            startDiscovery: false,
            useHostPrefs: false,
            demoMode: true
        ))

        // Verify live Go snapshot across core, rooms, live, library scopes.
        let snap = await runtime.snapshot(scopes: ["core", "rooms", "live", "library"])
        XCTAssertTrue(snap.ok, "Expected snapshot ok, got: \(snap.message ?? "nil")")

        let core = try XCTUnwrap(snap.decodeScope(CoreScopeDTO.self, forKey: "core"))
        XCTAssertTrue(core.demoMode)
        XCTAssertEqual(core.activeHost?.id, "host_studio_mac")

        let rooms = try XCTUnwrap(snap.decodeScope(RoomsScopeDTO.self, forKey: "rooms"))
        XCTAssertGreaterThanOrEqual(rooms.rooms.count, 5)
        XCTAssertFalse(rooms.actorAvatars.isEmpty)

        let live = try XCTUnwrap(snap.decodeScope(LiveScopeDTO.self, forKey: "live"))
        XCTAssertFalse(live.pendingDecisions.isEmpty)
        XCTAssertFalse(live.blockedTerminals.isEmpty)

        let library = try XCTUnwrap(snap.decodeScope(LibraryScopeDTO.self, forKey: "library"))
        XCTAssertGreaterThanOrEqual(library.agents.count, 6)

        // Dispatch real preference mutations & verify theme.changed / locale.changed events fire.
        let themeResp = await runtime.dispatch(
            type: "prefs.setTheme",
            payload: .object(["theme": .string("dark")])
        )
        XCTAssertTrue(themeResp.ok)

        let langResp = await runtime.dispatch(
            type: "prefs.setLanguage",
            payload: .object(["language": .string("zh-Hans")])
        )
        XCTAssertTrue(langResp.ok)

        // Dispatch a real demo card decision and verify state transition.
        let firstDecision = try XCTUnwrap(live.pendingDecisions.first)
        let decideResp = await runtime.dispatch(
            type: "rooms.decideCard",
            payload: .object([
                "room_id": .string(firstDecision.roomId),
                "decision_id": .string(firstDecision.card.decisionId),
                "decision": .string("approve"),
                "expected_version": .integer(firstDecision.card.version),
            ])
        )
        XCTAssertTrue(decideResp.ok, "Expected decideCard ok, got: \(decideResp.message ?? "nil")")

        // Trigger a synchronous Go -> Swift HostBridge call (updater.appInfo via updater.check or host op).
        let i18nResp = await runtime.dispatch(
            type: "i18n.format",
            payload: .object(["key": .string("app.name")])
        )
        XCTAssertTrue(i18nResp.ok)

        // Wait briefly for coalesced async events from Go -> Swift C callback.
        try await Task.sleep(for: .milliseconds(250))
        eventCollector.cancel()
        let collectedEvents = await eventCollector.value
        XCTAssertGreaterThanOrEqual(collectedEvents.count, 1, "Expected Go async events via LingerEventFn")

        let diag = await runtime.diagnostics()
        XCTAssertTrue(diag.isNativeActive)
        XCTAssertTrue(diag.isRunning)
        XCTAssertEqual(diag.startCount, 1)
        XCTAssertEqual(diag.dispatchCount, 4)
        XCTAssertEqual(diag.snapshotCount, 1)
        // Every dispatch + snapshot returns a heap-allocated LingerBuf that Swift must free 1:1.
        XCTAssertEqual(diag.freedBufferCount, diag.dispatchCount + diag.snapshotCount)
        XCTAssertGreaterThanOrEqual(diag.eventCount, 1)

        // Clean shutdown + restart safety check.
        let stopCode = await runtime.stop()
        XCTAssertEqual(stopCode, 0)
        let stopAgain = await runtime.stop()
        XCTAssertEqual(stopAgain, 0)
    }

    func testHostBridgeRouterSecretsAndUpdaterCapabilities() {
        let secrets = InMemorySecretStore()
        let router = HostBridgeRouter(
            secretStore: secrets,
            appVersion: "1.2.3",
            versionCode: 10203,
            cacheDir: "/tmp/cache"
        )

        let secretB64 = Data("lmc_test_secret_token".utf8).base64EncodedString()
        let setResp = router.handle(HostCallRequestDTO(
            op: "secrets.set",
            args: ["key": .string("tok"), "value_base64": .string(secretB64)]
        ))
        XCTAssertTrue(setResp.ok)

        let getResp = router.handle(HostCallRequestDTO(
            op: "secrets.get",
            args: ["key": .string("tok")]
        ))
        XCTAssertTrue(getResp.ok)
        XCTAssertEqual(getResp.data?.objectValue?["value_base64"]?.stringValue, secretB64)

        let delResp = router.handle(HostCallRequestDTO(
            op: "secrets.delete",
            args: ["key": .string("tok")]
        ))
        XCTAssertTrue(delResp.ok)

        let missingResp = router.handle(HostCallRequestDTO(
            op: "secrets.get",
            args: ["key": .string("tok")]
        ))
        XCTAssertFalse(missingResp.ok)
        XCTAssertEqual(missingResp.code, "NotFound")

        let infoResp = router.handle(HostCallRequestDTO(op: "updater.appInfo"))
        XCTAssertTrue(infoResp.ok)
        XCTAssertEqual(infoResp.data?.objectValue?["can_self_install"]?.boolValue, false)
        XCTAssertEqual(infoResp.data?.objectValue?["voice_native_libs_bundled"]?.boolValue, true)
    }
}

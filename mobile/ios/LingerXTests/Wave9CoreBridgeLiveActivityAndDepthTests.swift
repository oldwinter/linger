import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

/// Real Go `LingerCore.xcframework` C-ABI integration tests for Wave 9:
/// - New Go `push.syncLiveActivityGrant` & `push.clearLiveActivityGrant` actions (zero secret echo + validation)
/// - Full Settings Depth suite (`settings.companion.status`, `settings.rules.*`, `settings.profile.*`,
///   `settings.integrations.*`, `settings.edge.*`, `settings.privacy.*`, `settings.push.get`)
/// - Closing parity actions (`replay.project`, `rooms.contextTelemetry`, `ops.telemetry.usageSummary`)
final class Wave9CoreBridgeLiveActivityAndDepthTests: XCTestCase {
    private func makeTempDirs() throws -> (root: URL, data: URL, cache: URL) {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-wave9-core-\(UUID().uuidString)", isDirectory: true)
        let data = root.appendingPathComponent("data", isDirectory: true)
        let cache = root.appendingPathComponent("cache", isDirectory: true)
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        return (root, data, cache)
    }

    func testRealGoCoreBridgeLiveActivityGrantSyncAndClearRoundTrip() async throws {
        let dirs = try makeTempDirs()
        defer { try? FileManager.default.removeItem(at: dirs.root) }

        let router = HostBridgeRouter(
            secretStore: InMemorySecretStore(),
            appVersion: "0.1.0-wave9",
            versionCode: 9,
            cacheDir: dirs.cache.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)
        try await runtime.start(config: StartConfigDTO(
            dataDir: dirs.data.path,
            cacheDir: dirs.cache.path,
            appVersion: "0.1.0-wave9",
            versionCode: 9,
            platform: "ios",
            deviceName: "iPhone Simulator",
            locale: "en",
            isDark: true,
            autoConnect: false,
            startDiscovery: false,
            useHostPrefs: false,
            demoMode: true
        ))
        defer { Task { _ = await runtime.stop() } }

        // 1. Invalid token must fail closed cleanly over real Go C-ABI
        let badResp = await runtime.dispatch(
            type: "push.syncLiveActivityGrant",
            payload: .object([
                "token": .string("apns-la:short"),
                "token_kind": .string("push_to_start"),
            ])
        )
        XCTAssertFalse(badResp.ok, "Invalid Live Activity token must be rejected by Go corebridge")

        // 2. Sync valid push_to_start grant -> active, zero raw token echo
        let rawPushToStartHex = String(repeating: "ab", count: 32)
        let syncStartResp = await runtime.dispatch(
            type: "push.syncLiveActivityGrant",
            payload: .object([
                "token": .string("apns-la:\(rawPushToStartHex)"),
                "token_kind": .string("push_to_start"),
            ])
        )
        XCTAssertTrue(syncStartResp.ok, "push.syncLiveActivityGrant failed: \(syncStartResp.message ?? "")")
        let startResult = try XCTUnwrap(try syncStartResp.data?.decode(SettingsLiveActivityGrantResultDTO.self))
        XCTAssertTrue(startResult.synced)
        XCTAssertTrue(startResult.liveActivityGrantActive)
        XCTAssertTrue(startResult.state.status.liveActivityGrantActive)
        XCTAssertEqual(startResult.tokenKind, "push_to_start")
        XCTAssertFalse(startResult.tokenPreview.contains(rawPushToStartHex), "Raw APNs token must never be echoed")

        // 3. Sync per-activity update grant
        let rawActivityHex = String(repeating: "cd", count: 32)
        let syncUpdateResp = await runtime.dispatch(
            type: "push.syncLiveActivityGrant",
            payload: .object([
                "token": .string("apns-la:\(rawActivityHex)"),
                "token_kind": .string("activity_update"),
                "activity_id": .string("act_ios_w9_01"),
            ])
        )
        XCTAssertTrue(syncUpdateResp.ok, "activity_update sync failed: \(syncUpdateResp.message ?? "")")
        let updateResult = try XCTUnwrap(try syncUpdateResp.data?.decode(SettingsLiveActivityGrantResultDTO.self))
        XCTAssertEqual(updateResult.activityId, "act_ios_w9_01")
        XCTAssertTrue(updateResult.liveActivityGrantActive)

        // 4. Clear activity_update only -> push_to_start stays active
        let partialClearResp = await runtime.dispatch(
            type: "push.clearLiveActivityGrant",
            payload: .object([
                "token_kind": .string("activity_update"),
                "activity_id": .string("act_ios_w9_01"),
            ])
        )
        XCTAssertTrue(partialClearResp.ok)
        let partialClear = try XCTUnwrap(try partialClearResp.data?.decode(SettingsLiveActivityGrantResultDTO.self))
        XCTAssertTrue(partialClear.cleared)
        XCTAssertTrue(partialClear.liveActivityGrantActive)

        // 5. Clear all grants -> liveActivityGrantActive becomes false
        let fullClearResp = await runtime.dispatch(
            type: "push.clearLiveActivityGrant",
            payload: .object([:])
        )
        XCTAssertTrue(fullClearResp.ok)
        let fullClear = try XCTUnwrap(try fullClearResp.data?.decode(SettingsLiveActivityGrantResultDTO.self))
        XCTAssertTrue(fullClear.cleared)
        XCTAssertFalse(fullClear.liveActivityGrantActive)
        XCTAssertFalse(fullClear.state.status.liveActivityGrantActive)
    }

    func testRealGoCoreBridgeAllSettingsDepthAndReplayActions() async throws {
        let dirs = try makeTempDirs()
        defer { try? FileManager.default.removeItem(at: dirs.root) }

        let router = HostBridgeRouter(
            secretStore: InMemorySecretStore(),
            appVersion: "0.1.0-wave9",
            versionCode: 9,
            cacheDir: dirs.cache.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)
        try await runtime.start(config: StartConfigDTO(
            dataDir: dirs.data.path,
            cacheDir: dirs.cache.path,
            appVersion: "0.1.0-wave9",
            versionCode: 9,
            platform: "ios",
            deviceName: "iPhone Simulator",
            locale: "en",
            isDark: true,
            autoConnect: false,
            startDiscovery: false,
            useHostPrefs: false,
            demoMode: true
        ))
        defer { Task { _ = await runtime.stop() } }

        // Exercise SettingsDepthController end-to-end against real Go C-ABI
        let controller = await MainActor.run {
            SettingsDepthController(
                bridge: runtime,
                kvStorage: InMemoryKeyValueStorage(),
                toastHandler: { _ in }
            )
        }

        await controller.loadCompanionStatus()
        let compStatus = await MainActor.run { controller.companionStatus }
        XCTAssertNotNil(compStatus)

        await controller.loadRules()
        let rulesLoaded = await MainActor.run { controller.rulesLoaded }
        XCTAssertTrue(rulesLoaded)

        await controller.loadProfile()
        let profileLoaded = await MainActor.run { controller.profileLoaded }
        XCTAssertTrue(profileLoaded)

        await controller.loadIntegrations()
        let integLoaded = await MainActor.run { controller.integrationsLoaded }
        XCTAssertTrue(integLoaded)

        await controller.loadEdge(refreshTelemetry: true)
        let edgeData = await MainActor.run { controller.edgeData }
        XCTAssertNotNil(edgeData)

        await controller.loadPrivacyOverview()
        let privacyData = await MainActor.run { controller.privacyData }
        XCTAssertNotNil(privacyData)

        await controller.loadPushState()
        let pushState = await MainActor.run { controller.pushState }
        XCTAssertNotNil(pushState)

        // Instant Replay real Go projection check (`replay.project`)
        let replayRun = try await controller.runInstantReplayProjection()
        XCTAssertGreaterThanOrEqual(replayRun.executed, 1)

        // Room context telemetry real Go dispatch (`rooms.contextTelemetry`)
        let ctxResp = await runtime.dispatch(
            type: "rooms.contextTelemetry",
            payload: .object(["room_id": .string("room_scout")])
        )
        XCTAssertTrue(ctxResp.ok, "rooms.contextTelemetry failed: \(ctxResp.message ?? "")")
    }
}

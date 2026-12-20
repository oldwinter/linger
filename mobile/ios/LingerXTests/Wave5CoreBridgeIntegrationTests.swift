import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class Wave5CoreBridgeIntegrationTests: XCTestCase {
    private func makeTempDirs() throws -> (root: URL, data: URL, cache: URL) {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-wave5-core-\(UUID().uuidString)", isDirectory: true)
        let data = root.appendingPathComponent("data", isDirectory: true)
        let cache = root.appendingPathComponent("cache", isDirectory: true)
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        return (root, data, cache)
    }

    func testRealGoCoreBridgeAgentsComputeLocalHealthAndTerminalActions() async throws {
        let dirs = try makeTempDirs()
        defer { try? FileManager.default.removeItem(at: dirs.root) }

        let router = HostBridgeRouter(
            secretStore: InMemorySecretStore(),
            appVersion: "0.1.0-wave5",
            versionCode: 5,
            cacheDir: dirs.cache.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)
        try await runtime.start(config: StartConfigDTO(
            dataDir: dirs.data.path,
            cacheDir: dirs.cache.path,
            appVersion: "0.1.0-wave5",
            versionCode: 5,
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

        // 1. Live snapshot decodes cleanly
        let liveSnap = await runtime.snapshot(scopes: ["live"], roomId: nil, runId: nil, sinceRev: 0)
        XCTAssertTrue(liveSnap.ok)
        let liveScope = try XCTUnwrap(liveSnap.decodeScope(LiveScopeDTO.self, forKey: "live"))
        XCTAssertTrue(liveScope.needsYouAvailable)

        // 2. Agents lifecycle over real Go LingerCore.xcframework
        let listResp = await runtime.dispatch(type: "ops.agents.list", payload: nil)
        XCTAssertTrue(listResp.ok, "ops.agents.list failed: \(listResp.message ?? "")")
        let listDto = try XCTUnwrap(try listResp.data?.decode(OpsAgentsListDTO.self))
        XCTAssertFalse(listDto.agents.isEmpty)

        let createResp = await runtime.dispatch(
            type: "ops.agents.create",
            payload: .object([
                "name": .string("Wave5 QA Assistant"),
                "description": .string("Checks live center parity"),
                "instructions": .string("Verify Wave 5 features."),
            ])
        )
        XCTAssertTrue(createResp.ok)
        let created = try XCTUnwrap(try createResp.data?.decode(OpsAgentMutationDTO.self)).agent
        XCTAssertFalse(created.id.isEmpty)

        let avatarResp = await runtime.dispatch(
            type: "ops.agents.updateAvatar",
            payload: .object([
                "agent_id": .string(created.id),
                "avatar_key": .string("figure:beat_07:5673B0"),
            ])
        )
        XCTAssertTrue(avatarResp.ok)

        let skillsResp = await runtime.dispatch(
            type: "ops.agents.skills.list",
            payload: .object(["agent_id": .string(created.id)])
        )
        XCTAssertTrue(skillsResp.ok)

        let deleteResp = await runtime.dispatch(
            type: "ops.agents.delete",
            payload: .object(["agent_id": .string(created.id)])
        )
        XCTAssertTrue(deleteResp.ok)

        // 3. Compute + Telemetry + Local Models + Model Source + Permissions + Browser + Local Health
        let computeResp = await runtime.dispatch(type: "ops.compute.refresh", payload: nil)
        XCTAssertTrue(computeResp.ok, "ops.compute.refresh failed: \(computeResp.message ?? "")")
        let computeDto = try XCTUnwrap(try computeResp.data?.decode(OpsComputeSnapshotDTO.self))
        XCTAssertFalse(computeDto.computers.isEmpty)
        let cid = computeDto.selectedComputerId
        XCTAssertFalse(cid.isEmpty)

        let permResp = await runtime.dispatch(type: "ops.computer.permissions.get", payload: .object(["computer_id": .string(cid)]))
        XCTAssertTrue(permResp.ok)
        let grantsResp = await runtime.dispatch(type: "ops.computer.grants.list", payload: .object(["computer_id": .string(cid)]))
        XCTAssertTrue(grantsResp.ok)
        let browserResp = await runtime.dispatch(type: "ops.computer.browser.get", payload: .object(["computer_id": .string(cid)]))
        XCTAssertTrue(browserResp.ok)
        let scanResp = await runtime.dispatch(type: "ops.computer.skills.scan", payload: .object(["computer_id": .string(cid)]))
        XCTAssertTrue(scanResp.ok)
        let recheckResp = await runtime.dispatch(type: "ops.models.recheck", payload: .object(["computer_id": .string(cid)]))
        XCTAssertTrue(recheckResp.ok)

        let switchResp = await runtime.dispatch(
            type: "ops.modelSource.switch",
            payload: .object(["computer_id": .string(cid), "mode": .string("subscription"), "runtime": .string("claude")])
        )
        XCTAssertTrue(switchResp.ok)
        let healthOverviewResp = await runtime.dispatch(
            type: "ops.localHealth.overview",
            payload: .object(["computer_id": .string(cid)])
        )
        XCTAssertTrue(healthOverviewResp.ok)
        let healthRunResp = await runtime.dispatch(
            type: "ops.localHealth.run",
            payload: .object(["computer_id": .string(cid), "force": .bool(true)])
        )
        XCTAssertTrue(healthRunResp.ok)
    }

    func testEndToEndStoreRunResumeAndHostSwitchIsolation() async throws {
        let dirs = try makeTempDirs()
        defer { try? FileManager.default.removeItem(at: dirs.root) }

        let router = HostBridgeRouter(
            secretStore: InMemorySecretStore(),
            appVersion: "0.1.0-wave5",
            versionCode: 5,
            cacheDir: dirs.cache.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)
        let store = await MainActor.run {
            LingerAppStore(
                bridge: runtime,
                launchConfig: LaunchConfiguration(demoMode: true, initialTab: .live),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: true,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore()
            )
        }
        await store.ensureStarted(systemDark: true)

        // 1. User-stopped run refuses resume (LIFE-02)
        let stoppedOutcome = await store.resumeInterruptedRun(
            roomId: Wave3DemoFixtures.weeklyRoomId,
            runId: Wave5DemoFixtures.stoppedRunId
        )
        XCTAssertEqual(stoppedOutcome.kind, .notResumable)

        // 2. Interrupted recoverable run resumes cleanly and switches Run Watch to new resumed run ID
        await MainActor.run {
            store.openRunWatchFromLive(roomId: "room_acme", runId: Wave5DemoFixtures.interruptedRunId)
        }
        let resumedOutcome = await store.resumeInterruptedRun(
            roomId: "room_acme",
            runId: Wave5DemoFixtures.interruptedRunId
        )
        XCTAssertEqual(resumedOutcome.kind, .resumed)
        let newRunId = try XCTUnwrap(resumedOutcome.resumedRunId)
        await MainActor.run {
            XCTAssertEqual(store.liveNavigationPath.last, .runWatch(roomId: "room_acme", runId: newRunId))
        }

        // 3. Populate OpsController & Live filters, then verify host switch atomically wipes ALL Wave 5 state
        await store.opsController.refreshAgents()
        await store.opsController.refreshCompute()
        await MainActor.run {
            XCTAssertFalse(store.opsController.state.agents.isEmpty)
            XCTAssertFalse(store.opsController.state.computers.isEmpty)
            store.updateLiveFilter { f in
                f.roomIdFilter = Wave3DemoFixtures.weeklyRoomId
                f.statusFilter = .inProgress
            }
            store.seedMultiHostDemoFixtures()
        }
        let otherHost = await MainActor.run {
            store.savedHosts.first { $0.id == "host_office_relay" }
        }
        if let otherHost {
            await store.switchHost(otherHost)
        }
        await MainActor.run {
            XCTAssertTrue(store.liveNavigationPath.isEmpty)
            XCTAssertFalse(store.liveFilterState.hasActiveOverviewFilters)
            XCTAssertNil(store.liveScrollAnchorId)
            XCTAssertTrue(store.runWatchEventsByRunId.isEmpty)
            XCTAssertTrue(store.opsController.state.agents.isEmpty)
            XCTAssertTrue(store.opsController.state.computers.isEmpty)
        }
    }
}

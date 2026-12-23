import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import LingerFeatures
import XCTest

final class Wave5SourceRoundTripAndFocusTests: XCTestCase {
    private func makeTempStore(demoMode: Bool = true) async throws -> (LingerAppStore, URL) {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-w5-rt-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let router = HostBridgeRouter(
            secretStore: InMemorySecretStore(),
            appVersion: "0.1.0-w5",
            versionCode: 5,
            cacheDir: root.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)
        let store = await MainActor.run {
            LingerAppStore(
                bridge: runtime,
                launchConfig: LaunchConfiguration(demoMode: demoMode, initialTab: .live),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: true,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore()
            )
        }
        await store.ensureStarted(systemDark: true)
        return (store, root)
    }

    func testMessageSourceStrictExplicitAnchorAndUnavailableReasons() {
        let valid = MessageSource(roomId: "room_1", messageId: "msg_1", tenantId: "ten_1")
        XCTAssertTrue(valid.hasExplicitSourceAnchor)

        let missingMsg = MessageSource(roomId: "room_1", messageId: "")
        XCTAssertFalse(missingMsg.hasExplicitSourceAnchor)

        let missingRoom = MessageSource(roomId: "", messageId: "msg_1")
        XCTAssertFalse(missingRoom.hasExplicitSourceAnchor)

        let liveCore = CoreScopeDTO(
            demoMode: false,
            activeHost: HostProfileDTO(id: "host_1", name: "Mac", tenantId: "ten_1"),
            phase: "connected",
            online: true,
            tenantId: "ten_1",
            identity: CurrentIdentityDTO(actors: [ActorRefDTO(id: "act_1", tenantId: "ten_1", kind: "human", displayName: "Alex")])
        )
        let joinedRoom = RoomListItemDTO(id: "room_1", tenantId: "ten_1", name: "Main", participation: "joined")
        let leftRoom = RoomListItemDTO(id: "room_2", tenantId: "ten_1", name: "Left", participation: "left")
        let otherTenantRoom = RoomListItemDTO(id: "room_3", tenantId: "ten_other", name: "Other", participation: "joined")

        XCTAssertNil(valid.unavailableReason(core: liveCore, effectiveOnline: true, rooms: [joinedRoom]))
        XCTAssertEqual(missingMsg.unavailableReason(core: liveCore, effectiveOnline: true, rooms: [joinedRoom]), .missingSource)
        XCTAssertEqual(valid.unavailableReason(core: liveCore, effectiveOnline: false, rooms: [joinedRoom]), .offline)
        XCTAssertEqual(MessageSource(roomId: "room_2", messageId: "m1").unavailableReason(core: liveCore, effectiveOnline: true, rooms: [leftRoom]), .noAccess)
        XCTAssertEqual(MessageSource(roomId: "room_3", messageId: "m1", tenantId: "ten_1").unavailableReason(core: liveCore, effectiveOnline: true, rooms: [otherTenantRoom]), .noAccess)
    }

    func testMissingSourceMessageIdKeepsTaskAndRunDetailSafelyWithoutJumping() async throws {
        let (store, root) = try await makeTempStore(demoMode: true)
        defer { try? FileManager.default.removeItem(at: root) }

        // Task WITHOUT originMessageId must open `.taskDetail` instead of pushing `.sourceChat` or crashing
        let taskWithoutSource = TenantRunningTaskDTO(
            taskId: Wave5DemoFixtures.taskWithoutSourceId,
            workItemId: "",
            originRoomId: "room_acme",
            assigneeAgentId: "act_ada",
            assigneeName: "Ada",
            title: "Nightly workspace digest",
            status: "running",
            originMessageId: nil
        )
        let jumpedTask = await store.openTaskSourceFromLive(taskWithoutSource, scrollAnchorId: "task_\(taskWithoutSource.taskId)")
        XCTAssertFalse(jumpedTask)
        await MainActor.run {
            XCTAssertEqual(store.liveNavigationPath, [.taskDetail(taskId: taskWithoutSource.taskId)])
            XCTAssertNil(store.focusCoordinator.activeRequest)
        }

        // Run WITHOUT sourceMessageId must refuse jump and keep navigation clean
        await MainActor.run { store.popLiveNavigation() }
        let runWithoutSource = RoomRunStatusDTO(
            runId: Wave5DemoFixtures.stoppedRunId,
            roomId: Wave3DemoFixtures.weeklyRoomId,
            agent: RoomRunStatusAgentRefDTO(id: "act_scout", displayName: "Scout"),
            status: RunStatusConstants.aborted,
            sourceMessageId: nil
        )
        let jumpedRun = await store.openRunSourceFromLive(runWithoutSource, scrollAnchorId: "run_\(runWithoutSource.runId)")
        XCTAssertFalse(jumpedRun)
        await MainActor.run {
            XCTAssertTrue(store.liveNavigationPath.isEmpty)
            XCTAssertNil(store.focusCoordinator.activeRequest)
        }
    }

    func testReturnToLivePreservesFiltersScrollAnchorAndDoubleJumpReHighlightsSameMessage() async throws {
        let (store, root) = try await makeTempStore(demoMode: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let targetSource = MessageSource(roomId: Wave3DemoFixtures.weeklyRoomId, messageId: Wave3DemoFixtures.weeklySummaryMessageId)
        let anchorId = "run_\(Wave5DemoFixtures.activeRunId)"

        // 1. Set specific filters on Live Overview (Room + Assistant + Status + Time)
        await MainActor.run {
            store.selectLiveSubTab(.overview)
            store.updateLiveFilter { f in
                f.statusFilter = .inProgress
                f.timeFilter = .lastHour
                f.roomIdFilter = Wave3DemoFixtures.weeklyRoomId
                f.agentIdFilter = "act_scout"
            }
        }

        // 2. FIRST jump from Live Ops to source message
        let firstJumpOk = await store.openSourceFromLive(targetSource, scrollAnchorId: anchorId)
        XCTAssertTrue(firstJumpOk)

        let sampleMessages = [
            MessageDTO(id: "msg_weekly_1", roomId: Wave3DemoFixtures.weeklyRoomId),
            MessageDTO(id: Wave3DemoFixtures.weeklySummaryMessageId, roomId: Wave3DemoFixtures.weeklyRoomId),
            MessageDTO(id: "msg_weekly_3", roomId: Wave3DemoFixtures.weeklyRoomId),
        ]
        let firstToken = await MainActor.run { () -> UInt64? in
            XCTAssertEqual(store.liveNavigationPath, [.sourceChat(roomId: Wave3DemoFixtures.weeklyRoomId)])
            XCTAssertEqual(store.liveRoundTripFocusCount, 1)
            let req = store.focusCoordinator.activeRequest
            XCTAssertEqual(req?.roomId, Wave3DemoFixtures.weeklyRoomId)
            XCTAssertEqual(req?.messageId, Wave3DemoFixtures.weeklySummaryMessageId)
            // Simulate RoomChatView consuming the first highlight request
            let consumed = store.focusCoordinator.consumeIfPending(roomId: Wave3DemoFixtures.weeklyRoomId, messages: sampleMessages)
            XCTAssertEqual(consumed?.messageId, Wave3DemoFixtures.weeklySummaryMessageId)
            XCTAssertEqual(consumed?.index, 1)
            XCTAssertEqual(store.focusCoordinator.highlightedMessageId, Wave3DemoFixtures.weeklySummaryMessageId)
            return req?.requestToken
        }
        XCTAssertNotNil(firstToken)

        // 3. Return from source chat back to Live Ops -> verify exact filters & scroll anchor preserved!
        await MainActor.run {
            // The first return uses the path binding of an interactive back gesture.
            store.updateLiveNavigation([])
            XCTAssertTrue(store.liveNavigationPath.isEmpty)
            XCTAssertEqual(store.liveSubTab, .overview)
            XCTAssertEqual(store.liveFilterState.statusFilter, .inProgress)
            XCTAssertEqual(store.liveFilterState.timeFilter, .lastHour)
            XCTAssertEqual(store.liveFilterState.roomIdFilter, Wave3DemoFixtures.weeklyRoomId)
            XCTAssertEqual(store.liveFilterState.agentIdFilter, "act_scout")
            XCTAssertEqual(store.liveScrollAnchorId, anchorId)
            XCTAssertEqual(store.liveLastReturnedItemId, anchorId)
        }

        // 4. SECOND jump to the EXACT SAME source message -> MUST trigger a fresh focus token & highlight again!
        let secondJumpOk = await store.openSourceFromLive(targetSource, scrollAnchorId: anchorId)
        XCTAssertTrue(secondJumpOk)

        let secondToken = await MainActor.run { () -> UInt64? in
            XCTAssertEqual(store.liveNavigationPath, [.sourceChat(roomId: Wave3DemoFixtures.weeklyRoomId)])
            XCTAssertEqual(store.liveRoundTripFocusCount, 2)
            let req = store.focusCoordinator.activeRequest
            XCTAssertEqual(req?.roomId, Wave3DemoFixtures.weeklyRoomId)
            XCTAssertEqual(req?.messageId, Wave3DemoFixtures.weeklySummaryMessageId)
            let consumed = store.focusCoordinator.consumeIfPending(roomId: Wave3DemoFixtures.weeklyRoomId, messages: sampleMessages)
            XCTAssertEqual(consumed?.messageId, Wave3DemoFixtures.weeklySummaryMessageId)
            XCTAssertEqual(consumed?.index, 1)
            return req?.requestToken
        }
        XCTAssertNotNil(secondToken)
        XCTAssertNotEqual(firstToken, secondToken, "Repeated jumps to the same source message must emit distinct monotonic focus tokens")

        // 5. Return a second time -> filters & scroll anchor still intact!
        await MainActor.run {
            store.popLiveNavigation()
            XCTAssertEqual(store.liveFilterState.roomIdFilter, Wave3DemoFixtures.weeklyRoomId)
            XCTAssertEqual(store.liveFilterState.agentIdFilter, "act_scout")
            XCTAssertEqual(store.liveScrollAnchorId, anchorId)
        }
    }
}

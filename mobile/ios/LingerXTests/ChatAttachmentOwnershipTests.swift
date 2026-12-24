import Foundation
import LingerCoreBridge
import LingerDomain
@testable import LingerFeatures
import UniformTypeIdentifiers
import XCTest

/// No network or device credentials. All owners deliberately reuse the same room,
/// message, document, version and result path.
private actor AttachmentBridge: CoreBridgeClient {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    var core = CoreScopeDTO()
    var revision: UInt64 = 0
    var cached = false
    var paused = false
    var pauseSnapshot = false
    var rejectSnapshot = false
    private(set) var snapshots: [SnapshotRequestDTO] = []
    var held: CheckedContinuation<Void, Never>?
    private(set) var requests: [ActionRequestDTO] = []

    func select(_ next: CoreScopeDTO, cached: Bool = false) {
        core = next
        self.cached = cached
        revision += 1
    }

    func pause() { paused = true }
    func holdSnapshot() { pauseSnapshot = true }
    func rejectNextSnapshot() { rejectSnapshot = true }
    func resume() {
        held?.resume()
        held = nil
    }

    func waitForRequest() async throws {
        for _ in 0..<100 {
            if held != nil { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        paused = false
        XCTFail("The bridge did not receive the request")
    }

    func start(config: StartConfigDTO) async throws {}
    func stop() async -> Int32 { 0 }
    func eventStream() async -> AsyncStream<EventEnvelopeDTO> { AsyncStream { $0.finish() } }
    func diagnostics() async -> CoreBridgeDiagnostics { CoreBridgeDiagnostics() }

    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        snapshots.append(SnapshotRequestDTO(scopes: scopes, roomId: roomId))
        return response(for: scopes)
    }

    private func response(for scopes: [String]) -> SnapshotResponseDTO {
        let message = MessageDTO(id: "m", tenantId: core.tenantId ?? "", roomId: "r", attachments: [
            MessageAttachmentDTO(documentId: "d", documentVersionId: "v", filename: "fixture.png", mediaType: "image/png"),
        ])
        let room = RoomDetailScopeDTO(roomId: "r", messages: [message])
        var data: [String: JSONValue] = [:]
        if scopes.contains("core") { data["core"] = try? .from(core) }
        if scopes.contains("room:r") { data["room:r"] = try? .from(room) }
        let label = "\(core.workspaceScope ?? "legacy")/\(core.workspaceGeneration ?? 0)"
        if scopes.contains("live") {
            let run = RoomRunStatusDTO(runId: "same", roomId: "r", visibilityTitle: label)
            data["live"] = try? .from(LiveScopeDTO(activeRuns: [run]))
        }
        if scopes.contains("rooms") {
            data["rooms"] = try? .from(RoomsScopeDTO(rooms: [RoomListItemDTO(id: "r", name: label)]))
        }
        if scopes.contains("run:same") {
            let event = ParsedPresentationEventDTO(title: label)
            data["run:same"] = try? .from(RunScopeDTO(runId: "same", events: [event]))
        }
        return SnapshotResponseDTO(ok: true, rev: revision, data: data)
    }

    // Deliberately ignore the request stamp, as an older snapshot implementation might.
    func snapshot(scopes: [String], roomId: String?, workspace: WorkspaceLease) async -> SnapshotResponseDTO {
        snapshots.append(SnapshotRequestDTO(scopes: scopes, roomId: roomId, workspace: workspace))
        if rejectSnapshot {
            rejectSnapshot = false
            return SnapshotResponseDTO(ok: false, code: "WORKSPACE_CHANGED")
        }
        let snap = response(for: scopes)
        if pauseSnapshot {
            pauseSnapshot = false
            await withCheckedContinuation { held = $0 }
        }
        return snap
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        requests.append(ActionRequestDTO(id: id, type: type, payload: payload))
        return ActionResponseDTO(ok: true)
    }

    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        requests.append(ActionRequestDTO(type: type, payload: payload, workspace: workspace))
        let result = MediaFetchResultDTO(path: file.path, cached: cached)
        if paused {
            paused = false
            await withCheckedContinuation { held = $0 }
        }
        if type == "rooms.uploadAttachment" {
            let upload = MessageAttachmentUploadDTO(id: "remote", roomId: "r")
            return ActionResponseDTO(ok: true, data: try? .from(UploadAttachmentResponseDTO(upload: upload)))
        }
        return ActionResponseDTO(ok: true, data: try? .from(result))
    }
}

@MainActor
final class ChatAttachmentOwnershipTests: XCTestCase {
    private let bridge = AttachmentBridge()
    private let secrets = InMemorySecretStore()
    private let attachment = MessageAttachmentDTO(documentId: "d", documentVersionId: "v", filename: "fixture.png", mediaType: "image/png")

    private func makeStore() -> LingerAppStore {
        let file = bridge.file
        addTeardownBlock { try? FileManager.default.removeItem(at: file) }
        return LingerAppStore(
            bridge: bridge, launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(), hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(), draftsSecretStore: secrets
        )
    }

    private func snapshot(_ scope: String? = "one", generation: UInt64? = 1, account: String = "a",
                          host: String = "h", tenant: String = "t", verified: Bool? = true) -> CoreScopeDTO {
        let profile = HostProfileDTO(id: host, accountId: account, tenantId: tenant)
        var core = CoreScopeDTO(activeHost: profile, phase: "connected", online: true, tenantId: tenant,
                                identity: CurrentIdentityDTO(account: AccountRefDTO(id: account)))
        core.workspaceScope = scope
        core.workspaceGeneration = generation
        core.workspaceVerified = verified
        return core
    }

    private func activate(_ core: CoreScopeDTO, in store: LingerAppStore, cached: Bool = false) async {
        await bridge.select(core, cached: cached)
        await store.refreshAllScopes(scopes: ["core"])
    }

    func testCapabilityAndEnvelopeAreAllOrNothing() throws {
        let lease = try XCTUnwrap(WorkspaceLease(scope: "opaque:/a", generation: 42))
        let request = ActionRequestDTO(type: "media.fetch", workspace: lease)
        let fields = try JSONValue.from(request).objectValue
        XCTAssertEqual(fields?["workspace_scope"], .string("opaque:/a"))
        XCTAssertEqual(fields?["workspace_generation"], .integer(42))
        let room = try JSONValue.from(SnapshotRequestDTO(scopes: ["room:r"], workspace: lease)).objectValue
        XCTAssertEqual(room?["workspace_scope"], fields?["workspace_scope"])
        XCTAssertEqual(room?["workspace_generation"], fields?["workspace_generation"])
        for request in [ActionRequestDTO(type: "prefs.setTheme"), ActionRequestDTO(type: "rooms.setDraft", workspace: WorkspaceLease())] {
            let raw = try JSONValue.from(request).objectValue
            XCTAssertNil(raw?["workspace_scope"])
            XCTAssertNil(raw?["workspace_generation"])
        }
        let invalid = try JSONValue.object(["workspace_verified": .null]).decode(CoreScopeDTO.self)
        XCTAssertNil(invalid.makeWorkspace())
        let partial = try JSONValue.object(["workspace_verified": .bool(true)]).decode(CoreScopeDTO.self)
        XCTAssertFalse(partial.online)
        XCTAssertNil(WorkspaceLease(scope: " ", generation: 1))
        XCTAssertNil(WorkspaceLease(scope: "one", generation: nil))
    }

    private func sharedBytes(_ provider: NSItemProvider) async -> Data? {
        await withCheckedContinuation { continuation in
            _ = provider.loadDataRepresentation(for: .png) { data, _ in continuation.resume(returning: data) }
        }
    }

    func testSamePathSwitchesRetireQueuedReadsAndShareProviders() async throws {
        let store = makeStore()
        await activate(snapshot(), in: store)
        let first = try XCTUnwrap(store.attachmentWorkspace)
        try Data("A".utf8).write(to: bridge.file)
        let bytes = await store.attachmentData(attachment, workspace: first)
        let content = AttachmentContent(attachment: attachment, workspace: first, data: try XCTUnwrap(bytes))
        let provider = content.itemProvider()
        let shared = await sharedBytes(provider)
        XCTAssertEqual(shared, Data("A".utf8))
        for next in [snapshot("two", account: "b"), snapshot("three", tenant: "u"), snapshot("four", host: "other")] {
            await activate(next, in: store)
            XCTAssertFalse(first.isCurrent)
            let stale = await store.attachmentData(attachment, workspace: first)
            XCTAssertNil(stale)
            try Data("B".utf8).write(to: bridge.file)
            let current = try XCTUnwrap(store.attachmentWorkspace)
            let actual = await store.attachmentData(attachment, workspace: current)
            XCTAssertEqual(actual, Data("B".utf8))
            XCTAssertEqual(content.data, Data("A".utf8))
        }
        let count = await bridge.requests.count
        XCTAssertEqual(count, 4)
        let revoked = await sharedBytes(provider)
        XCTAssertNil(revoked)
    }

    func testLateReturnCannotSurviveLockOrAccountRoundTrip() async throws {
        let store = makeStore()
        await activate(snapshot(), in: store)
        let first = try XCTUnwrap(store.attachmentWorkspace)
        try Data("A".utf8).write(to: bridge.file)
        await bridge.pause()
        let pending = Task { await store.attachmentData(attachment, workspace: first) }
        try await bridge.waitForRequest()
        await store.triggerLockNow()
        XCTAssertNil(store.attachmentWorkspace)
        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        await activate(snapshot(generation: 3), in: store)
        await bridge.resume()
        let result = await pending.value
        XCTAssertNil(result)
        let current = try XCTUnwrap(store.attachmentWorkspace)
        let own = await store.attachmentData(attachment, workspace: current, forceRefresh: true)
        XCTAssertEqual(own, Data("A".utf8))
        let last = await bridge.requests.last
        XCTAssertEqual(last?.payload?.objectValue?["force_refresh"], .bool(true))
        XCTAssertEqual(last?.workspaceGeneration, 3)
        XCTAssertEqual(last?.workspaceScope, "one")
    }

    func testOfflineRestartAcceptsOnlyStampedCacheHits() async throws {
        var offline = snapshot(generation: 7, verified: false)
        offline.phase = "reconnecting"
        offline.online = false
        offline.identity = nil
        let store = makeStore()
        await activate(offline, in: store, cached: true)
        let workspace = try XCTUnwrap(store.attachmentWorkspace)
        try Data("cached".utf8).write(to: bridge.file)
        let hit = await store.attachmentData(attachment, workspace: workspace, forceRefresh: true)
        XCTAssertEqual(hit, Data("cached".utf8))
        let last = await bridge.requests.last
        XCTAssertEqual(last?.payload?.objectValue?["force_refresh"], .bool(false))
        XCTAssertEqual(last?.payload?.objectValue?["cache_only"], .bool(true))
        XCTAssertEqual(last?.workspaceScope, "one")
        let restarted = makeStore()
        offline.workspaceGeneration = 1
        await activate(offline, in: restarted)
        let stale = await restarted.attachmentData(attachment, workspace: workspace)
        XCTAssertNil(stale)
        let current = try XCTUnwrap(restarted.attachmentWorkspace)
        let miss = await restarted.attachmentData(attachment, workspace: current)
        XCTAssertNil(miss)
    }

    func testMissingOwnerAndLegacyCacheAreNeverAdopted() async throws {
        let store = makeStore()
        for invalid in [snapshot(nil), snapshot(""), snapshot(account: ""), snapshot(generation: nil), snapshot(nil, verified: false)] {
            await activate(invalid, in: store)
            XCTAssertNil(store.attachmentWorkspace)
        }
        await activate(snapshot(nil, generation: nil, verified: nil), in: store)
        let legacy = try XCTUnwrap(store.attachmentWorkspace)
        let file = bridge.file
        try Data("local".utf8).write(to: file)
        let local = MessageAttachmentDTO(documentId: "d", localPreviewPath: file.path)
        let stale = await store.attachmentData(local, workspace: legacy)
        XCTAssertNil(stale)
        let requests = await bridge.requests
        XCTAssertTrue(requests.isEmpty)
        await activate(CoreScopeDTO(demoMode: true), in: store)
        let demo = try XCTUnwrap(store.attachmentWorkspace)
        let preview = await store.attachmentData(local, workspace: demo)
        XCTAssertEqual(preview, Data("local".utf8))
    }

    func testSnapshotMustProveTheSameOwnerEvenWhenStampIsIgnored() async throws {
        let store = makeStore()
        await activate(snapshot(), in: store)
        await bridge.select(snapshot("other", generation: 2, account: "b"))
        await store.refreshRoomDetail(roomId: "r")
        XCTAssertNil(store.roomDetailsById["r"])
        await store.refreshAllScopes(scopes: ["core"])
        await store.refreshRoomDetail(roomId: "r")
        let message = try XCTUnwrap(store.roomDetailsById["r"]?.messages.first)
        XCTAssertNotNil(store.attachmentOwner(roomId: "r", message: message))
        await activate(snapshot("other", generation: 3, account: "b"), in: store)
        XCTAssertNil(store.attachmentOwner(roomId: "r", message: message))
    }

    func testRunAndLiveCannotCrossAccountOrGenerationWithTheSameRunId() async throws {
        let store = makeStore()
        await activate(snapshot(), in: store)
        for next in [snapshot("two", generation: 2, account: "b"), snapshot("two", generation: 3, account: "b")] {
            await bridge.holdSnapshot()
            let late = Task { await store.syncRunPresentation(roomId: "r", runId: "same") }
            try await bridge.waitForRequest()
            await activate(next, in: store)
            await store.syncRunPresentation(roomId: "r", runId: "same")
            let label = "two/\(try XCTUnwrap(next.workspaceGeneration))"
            XCTAssertEqual(store.runWatchEventsByRunId["same"]?.first?.title, label)
            store.runWatchSyncingByRunId["same"] = true
            await bridge.resume()
            await late.value
            XCTAssertEqual(store.runWatchEventsByRunId["same"]?.first?.title, label)
            XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, label)
            XCTAssertTrue(store.runWatchSyncingByRunId["same"] == true)
        }
        let requests = await bridge.requests
        XCTAssertEqual(requests.map(\.workspaceGeneration), [1, 2, 2, 3])
        await bridge.rejectNextSnapshot()
        await store.syncRunPresentation(roomId: "r", runId: "same")
        XCTAssertTrue(store.runWatchEventsByRunId.isEmpty)
        XCTAssertTrue(store.liveScope.activeRuns.isEmpty)
    }

    func testControlDiscoveryAndScopedBusinessReadsDoNotAdoptLateState() async throws {
        let store = makeStore()
        await bridge.select(snapshot())
        await bridge.holdSnapshot()
        let pending = Task { await store.refreshAllScopes() }
        try await bridge.waitForRequest()
        let reads = await bridge.snapshots
        XCTAssertEqual(reads.count, 2)
        XCTAssertNil(reads.first?.workspaceScope)
        XCTAssertFalse(reads.first?.scopes.contains("live") ?? true)
        XCTAssertEqual(reads.last?.workspaceScope, "one")
        XCTAssertEqual(reads.last?.workspaceGeneration, 1)
        XCTAssertTrue(reads.last?.scopes.contains("core") == true)
        await bridge.select(snapshot("two", generation: 2, account: "b"))
        await store.refreshAllScopes()
        await bridge.resume()
        await pending.value
        XCTAssertEqual(store.roomsScope.rooms.first?.name, "two/2")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "two/2")
        await bridge.select(snapshot(nil, generation: nil, verified: false))
        await store.refreshAllScopes()
        XCTAssertTrue(store.liveScope.activeRuns.isEmpty)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)
        let before = await bridge.snapshots.count
        await store.syncRunPresentation(roomId: "r", runId: "same")
        await store.refreshAllScopes(scopes: ["live"])
        let after = await bridge.snapshots.count
        XCTAssertEqual(before, after)
    }

    func testLockedAndUnconfirmedRunsDropLateSyncAndSkipNetworkOffline() async throws {
        let store = makeStore()
        await activate(snapshot(), in: store)
        let baselineReadCount = await bridge.snapshots.count
        await bridge.pause()
        let late = Task { await store.syncRunPresentation(roomId: "r", runId: "same") }
        try await bridge.waitForRequest()
        await store.triggerLockNow()
        await bridge.resume()
        await late.value
        let reads = await bridge.snapshots
        XCTAssertEqual(reads.count, baselineReadCount)
        XCTAssertTrue(store.runWatchEventsByRunId.isEmpty)
        await activate(snapshot(generation: 2, verified: false), in: store)
        let before = await bridge.requests.count
        await store.syncRunPresentation(roomId: "r", runId: "same")
        let after = await bridge.requests.count
        XCTAssertEqual(before, after)
        XCTAssertEqual(store.runWatchEventsByRunId["same"]?.first?.title, "one/2")
        await bridge.holdSnapshot()
        let pending = Task { await store.syncRunPresentation(roomId: "r", runId: "same") }
        try await bridge.waitForRequest()
        await activate(snapshot(nil, verified: false), in: store)
        await bridge.resume()
        await pending.value
        XCTAssertTrue(store.runWatchEventsByRunId.isEmpty)
        XCTAssertTrue(store.liveScope.activeRuns.isEmpty)
    }

    func testPendingFileSurvivesLateUploadAndRestoresOnlyForItsOwner() async throws {
        let store = makeStore()
        await activate(snapshot(), in: store)
        await bridge.pause()
        let upload = Task {
            await store.stageAndUploadAttachment(roomId: "r", data: Data("owned".utf8),
                                                 rawFilename: "fixture.txt", mediaType: "text/plain")
        }
        try await bridge.waitForRequest()
        let item = try XCTUnwrap(store.pendingUploads(for: "r").first)
        defer { try? FileManager.default.removeItem(atPath: item.stagedPath) }
        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        await bridge.resume()
        await upload.value
        XCTAssertTrue(store.pendingUploads(for: "r").isEmpty)
        await activate(snapshot(generation: 3, verified: false), in: store)
        XCTAssertEqual(store.pendingUploads(for: "r").first?.status, .failed)
        await store.retryUpload(roomId: "r", localId: item.localId)
        let requests = await bridge.requests
        XCTAssertEqual(requests.count, 1)
        await activate(snapshot(generation: 4), in: store)
        await store.retryUpload(roomId: "r", localId: item.localId)
        XCTAssertEqual(store.pendingUploads(for: "r").first?.uploadId, "remote")
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: item.stagedPath)), Data("owned".utf8))
    }

    func testScopedWritesCarryLeaseAndRetirementClearsLiveTargets() async throws {
        let store = makeStore()
        await activate(snapshot(), in: store)
        let run = RoomRunStatusDTO(runId: "same", roomId: "r")
        store.roomDetailsById["r"] = RoomDetailScopeDTO(roomId: "r", runStatuses: [run])
        store.liveStopRunTarget = run
        store.liveStopTaskTarget = TenantRunningTaskDTO(taskId: "task", originRoomId: "r")
        store.liveSnoozeTargetDecision = PendingDecisionDTO(
            roomId: "r", roomName: "Room", card: DecisionCardDTO(decisionId: "decision")
        )

        await store.stopGenerating(roomId: "r")
        await store.cancelBackgroundTask(TenantRunningTaskDTO(taskId: "task", originRoomId: "r"))
        let requests = await bridge.requests
        let scopedWrites = requests.filter { ["runs.cancel", "runs.cancelTask"].contains($0.type) }
        XCTAssertEqual(scopedWrites.map(\.workspaceGeneration), [1, 1])
        XCTAssertTrue(scopedWrites.allSatisfy { $0.workspaceScope == "one" })

        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        XCTAssertNil(store.liveStopRunTarget)
        XCTAssertNil(store.liveStopTaskTarget)
        XCTAssertNil(store.liveSnoozeTargetDecision)
    }

    func testDecisionScreenshotUsesCacheOnlyForUnconfirmedOfflineWorkspace() async throws {
        var offline = snapshot(generation: 8, verified: false)
        offline.phase = "reconnecting"
        offline.online = false
        offline.identity = nil
        let store = makeStore()
        await activate(offline, in: store, cached: true)
        let workspace = try XCTUnwrap(store.attachmentWorkspace)
        try Data("cached-screenshot".utf8).write(to: bridge.file)

        let bytes = await store.fetchDecisionScreenshot(decisionId: "decision", forceRefresh: true, workspace: workspace)
        XCTAssertEqual(bytes, Data("cached-screenshot".utf8))
        let last = await bridge.requests.last
        XCTAssertEqual(last?.type, "decisions.screenshot")
        XCTAssertEqual(last?.payload?.objectValue?["cache_only"], .bool(true))
        XCTAssertEqual(last?.payload?.objectValue?["force_refresh"], .bool(false))
    }

    func testLockedCoreRefreshDoesNotCreateLeaseAndUnlockReloadsProjectedScopes() async throws {
        let store = makeStore()
        await activate(snapshot(), in: store)
        await store.triggerLockNow()
        XCTAssertNil(store.currentWorkspace)

        var lockedCore = snapshot()
        lockedCore.prefs.biometricLock = true
        await bridge.select(lockedCore)
        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertNil(store.currentWorkspace)

        await store.recoverUnlockByDisablingLock()
        XCTAssertNotNil(store.currentWorkspace)
        let reads = await bridge.snapshots
        XCTAssertTrue(reads.last?.scopes.contains("rooms") == true)
        XCTAssertTrue(reads.last?.scopes.contains("live") == true)
        XCTAssertTrue(reads.last?.scopes.contains("library") == true)
    }
}

import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
@testable import LingerFeatures
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import UserNotifications
import XCTest

/// No network or device credentials. All owners deliberately reuse the same room,
/// message, document, version and result path.
private actor AttachmentBridge: CoreBridgeClient {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    var core = CoreScopeDTO()
    var revision: UInt64 = 0
    var labelSuffix: String = ""
    var cached = false
    var paused = false
    var pauseSnapshot = false
    var pauseControlSnapshot = false
    var rejectSnapshot = false
    var failSnapshot = false
    var failControlSnapshot = false
    private var stopFailure: String?
    func replyToStops(with code: String) { stopFailure = code }
    private var forceSuspendLock = false
    func setForceSuspendLock(_ value: Bool) { forceSuspendLock = value }

    var rejectDispatch = false
    var rejectDispatchType: String?
    private(set) var snapshots: [SnapshotRequestDTO] = []
    var held: [CheckedContinuation<Void, Never>] = []
    private(set) var requests: [ActionRequestDTO] = []

    func select(_ next: CoreScopeDTO, cached: Bool = false, labelSuffix: String = "") {
        core = next
        self.cached = cached
        self.labelSuffix = labelSuffix
        revision += 1
    }

    func bumpRevision(labelSuffix: String = "") {
        self.labelSuffix = labelSuffix
        revision += 1
    }

    func setLabelSuffix(_ labelSuffix: String) {
        self.labelSuffix = labelSuffix
    }

    func pause() { paused = true }
    func holdSnapshot() { pauseSnapshot = true }
    func holdControlSnapshot() { pauseControlSnapshot = true }
    func rejectNextSnapshot() { rejectSnapshot = true }
    func failNextSnapshot() { failSnapshot = true }
    func failNextControlSnapshot() { failControlSnapshot = true }
    func rejectNextDispatch() { rejectDispatch = true }
    func rejectNextDispatch(ofType type: String) { rejectDispatchType = type }
    func resume() {
        let pending = held
        held.removeAll()
        for cont in pending { cont.resume() }
    }

    func resumeFirst() {
        guard !held.isEmpty else { return }
        held.removeFirst().resume()
    }

    func waitForRequest(count: Int = 1) async throws {
        for _ in 0..<100 {
            if held.count >= count { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        paused = false
        pauseSnapshot = false
        pauseControlSnapshot = false
        XCTFail("The bridge did not receive the request")
    }

    private var eventContinuation: AsyncStream<EventEnvelopeDTO>.Continuation?
    private var streamEvents = false

    func enableEventStream() { streamEvents = true }
    func emitEvent(_ envelope: EventEnvelopeDTO) { eventContinuation?.yield(envelope) }
    func finishEventStream() {
        eventContinuation?.finish()
        eventContinuation = nil
    }

    func start(config: StartConfigDTO) async throws {}
    func stop() async -> Int32 { 0 }
    func eventStream() async -> AsyncStream<EventEnvelopeDTO> {
        guard streamEvents else { return AsyncStream { $0.finish() } }
        let (stream, cont) = AsyncStream.makeStream(of: EventEnvelopeDTO.self)
        eventContinuation = cont
        return stream
    }
    func diagnostics() async -> CoreBridgeDiagnostics { CoreBridgeDiagnostics() }

    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        snapshots.append(SnapshotRequestDTO(scopes: scopes, roomId: roomId))
        if failControlSnapshot {
            failControlSnapshot = false
            return SnapshotResponseDTO(ok: false, code: "INTERNAL_ERROR")
        }
        let snap = response(for: scopes)
        if pauseControlSnapshot {
            pauseControlSnapshot = false
            await withCheckedContinuation { held.append($0) }
        }
        return snap
    }

    private func response(for scopes: [String]) -> SnapshotResponseDTO {
        let message = MessageDTO(id: "m", tenantId: core.tenantId ?? "", roomId: "r", attachments: [
            MessageAttachmentDTO(documentId: "d", documentVersionId: "v", filename: "fixture.png", mediaType: "image/png"),
        ])
        let room = RoomDetailScopeDTO(roomId: "r", messages: [message])
        var data: [String: JSONValue] = [:]
        if scopes.contains("core") { data["core"] = try? .from(core) }
        if scopes.contains("room:r") { data["room:r"] = try? .from(room) }
        let label = "\(core.workspaceScope ?? "legacy")/\(core.workspaceGeneration ?? 0)\(labelSuffix)"
        if scopes.contains("live") {
            let run = RoomRunStatusDTO(runId: "same", roomId: "r", visibilityTitle: label)
            data["live"] = try? .from(LiveScopeDTO(activeRuns: [run]))
        }
        if scopes.contains("rooms") {
            data["rooms"] = try? .from(RoomsScopeDTO(rooms: [RoomListItemDTO(id: "r", name: label)]))
        }
        for scope in scopes where scope.hasPrefix("run:") {
            let runId = String(scope.dropFirst(4))
            let event = ParsedPresentationEventDTO(title: label)
            data[scope] = try? .from(RunScopeDTO(runId: runId, events: [event]))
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
        if failSnapshot {
            failSnapshot = false
            return SnapshotResponseDTO(ok: false, code: "INTERNAL_ERROR")
        }
        let snap = response(for: scopes)
        if pauseSnapshot {
            pauseSnapshot = false
            await withCheckedContinuation { held.append($0) }
        }
        return snap
    }

    private func dispatchSuccessResponse(type: String, payload: JSONValue?) -> ActionResponseDTO {
        let label = "\(core.workspaceScope ?? "legacy")/\(core.workspaceGeneration ?? 0)\(labelSuffix)"
        if type == "rooms.uploadAttachment" {
            let upload = MessageAttachmentUploadDTO(id: "remote", roomId: "r")
            return ActionResponseDTO(ok: true, data: try? .from(UploadAttachmentResponseDTO(upload: upload)))
        }
        if type == "mail.get" || type == "mail.send" || type == "mail.decline" {
            let docId = payload?.objectValue?["document_id"]?.stringValue ?? "doc_mail"
            let status: String = switch type {
            case "mail.send": "sent"
            case "mail.decline": "declined"
            default: "draft"
            }
            let mail = MailCanvasStateDTO(
                to: "team@example.com",
                subject: "Draft \(docId)",
                body: "Body for \(docId)",
                status: status,
                sourceDigest: "sha256:abc123",
                canEdit: true
            )
            return ActionResponseDTO(ok: true, data: try? .from(MailCanvasResultDTO(documentId: docId, mail: mail)))
        }
        if type == "replay.project" {
            let run = ReplayRunDTO(source: "corebridge", version: "1", executed: 1, counts: [1])
            return ActionResponseDTO(ok: true, data: try? .from(run))
        }
        if type == "helpers.create" {
            let name = payload?.objectValue?["name"]?.stringValue ?? "Helper"
            let kind = payload?.objectValue?["kind"]?.stringValue ?? "goal"
            let helper = HelperDTO(id: "hlp_\(label)", tenantId: core.tenantId ?? "t", name: name, kind: kind)
            return ActionResponseDTO(ok: true, data: .object(["helper": (try? .from(helper)) ?? .null]))
        }
        if type == "work.routine.create" || type == "work.routine.update" {
            let name = payload?.objectValue?["name"]?.stringValue ?? "Routine"
            let roomId = payload?.objectValue?["room_id"]?.stringValue ?? "r"
            let routine = RoutineRecordDTO(id: "rt_\(label)", roomId: roomId, name: name, instruction: "Check status")
            return ActionResponseDTO(ok: true, data: try? .from(WorkRoutineMutationResultDTO(routine: routine)))
        }
        if type == "pinned.create" {
            let title = payload?.objectValue?["title"]?.stringValue ?? "Pinned"
            let card = PinnedWidgetDTO(id: "pw_\(label)", title: title)
            let list = PinnedWidgetListResponseDTO(items: [card])
            return ActionResponseDTO(ok: true, data: try? .from(PinnedWidgetMutationResponseDTO(widget: card, list: list)))
        }
        if type == "ops.agents.list" {
            let agent = OpsAgentDTO(
                actor: ActorRefDTO(id: "ag_\(label)", tenantId: core.tenantId ?? "t", kind: "agent", displayName: "Agent \(label)"),
                agentManagementId: "am_\(label)"
            )
            return ActionResponseDTO(ok: true, data: try? .from(OpsAgentsListDTO(agents: [agent])))
        }
        if type == "ops.compute.refresh" {
            let compId = "comp_\(label)"
            let comp = LocalComputerDTO(computerId: compId, displayName: "Computer \(label)", status: "online")
            let models = LocalModelsViewDTO(
                computer: LocalModelsComputerDTO(computerId: compId, displayName: "Computer \(label)", status: "online")
            )
            return ActionResponseDTO(
                ok: true,
                data: try? .from(OpsComputeSnapshotDTO(computers: [comp], selectedComputerId: compId, localModels: models))
            )
        }
        if type == "settings.integrations.get" {
            let conn = ExternalConnectionDTO(id: "conn_\(label)", provider: "gmail", status: "connected", identityLabel: label)
            return ActionResponseDTO(ok: true, data: try? .from(SettingsIntegrationsResponseDTO(connections: [conn])))
        }
        if type == "lifecycle.setSuspended" {
            let suspended = payload?.objectValue?["suspended"]?.boolValue ?? false
            let deferLock = payload?.objectValue?["defer_lock"]?.boolValue ?? false
            let locked = forceSuspendLock || (suspended && !deferLock && core.prefs.biometricLock)
            return ActionResponseDTO(
                ok: true,
                data: .object([
                    "suspended": .bool(suspended),
                    "biometric_locked": .bool(locked),
                ])
            )
        }
        let result = MediaFetchResultDTO(path: file.path, cached: cached)
        return ActionResponseDTO(ok: true, data: try? .from(result))
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        requests.append(ActionRequestDTO(id: id, type: type, payload: payload))
        if paused {
            paused = false
            await withCheckedContinuation { held.append($0) }
        }
        return dispatchSuccessResponse(type: type, payload: payload)
    }

    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        requests.append(ActionRequestDTO(type: type, payload: payload, workspace: workspace))
        if rejectDispatch {
            rejectDispatch = false
            return ActionResponseDTO(ok: false, code: "WORKSPACE_CHANGED")
        }
        if rejectDispatchType == type {
            rejectDispatchType = nil
            return ActionResponseDTO(ok: false, code: "WORKSPACE_CHANGED")
        }
        if paused {
            paused = false
            await withCheckedContinuation { held.append($0) }
        }
        if let stopFailure {
            if type == "attachments.pause" || type == "attachments.cancel" {
                return ActionResponseDTO(ok: false, code: stopFailure)
            }
            if type == "attachments.download" {
                return ActionResponseDTO(ok: true, data: .object([
                    "workspace_scope": .string("alpha"), "workspace_generation": .integer(7), "download_id": .integer(1),
                    "document_version_id": .string("v1"), "state": .string("queued"), "downloaded_bytes": .integer(0),
                    "total_bytes": .integer(100), "percent": .integer(0), "cache_hit": .bool(false),
                ]))
            }
        }
        return dispatchSuccessResponse(type: type, payload: payload)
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

    func testAttachmentEventsRespectAttemptAndWorkspaceUntilRevocation() async throws {
        let store = makeStore()
        await activate(snapshot(), in: store)
        let workspace = try XCTUnwrap(store.attachmentWorkspace)
        let file = MessageAttachmentDTO(
            documentVersionId: "v", sizeBytes: 100, sha256: String(repeating: "a", count: 64), available: true
        )
        let downloads = store.attachmentDownloads
        await bridge.pause()
        downloads.send(.download, file: file, workspace: workspace, store: store)
        try await bridge.waitForRequest()
        let request = await bridge.requests.last
        XCTAssertEqual(request?.type, "attachments.download")
        XCTAssertEqual(request?.workspaceScope, "one")
        XCTAssertEqual(request?.workspaceGeneration, 1)
        XCTAssertEqual(request?.payload?.objectValue?["sha256"], .string(file.sha256))
        func event(_ state: String, id: UInt64 = 1, generation: UInt64 = 1, code: String? = nil) -> AttachmentProgress {
            AttachmentProgress(
                scope: "one", generation: generation, id: id, version: "v", state: state,
                downloaded: 42, total: 100, percent: 42, cacheHit: false, path: nil, code: code
            )
        }
        downloads.accept(event("downloading"), store: store)
        downloads.accept(event("queued"), store: store)
        downloads.accept(event("failed", id: 2, code: "NOT_FOUND"), store: store)
        downloads.accept(event("failed", generation: 2, code: "FORBIDDEN"), store: store)
        XCTAssertEqual(downloads.transfers["v"]?.phase, .downloading)
        downloads.accept(event("paused"), store: store)
        XCTAssertEqual(downloads.transfers["v"]?.downloaded, 42)
        downloads.send(.resume, file: file, workspace: workspace, store: store)
        downloads.accept(event("downloading", id: 2), store: store)
        downloads.accept(event("failed", id: 2, code: "NOT_FOUND"), store: store)
        await bridge.resume()
        XCTAssertTrue(downloads.transfers.isEmpty)
        XCTAssertTrue(downloads.revoked.contains("v"))
        await activate(snapshot("two", generation: 2), in: store)
        XCTAssertTrue(downloads.revoked.isEmpty)
        downloads.send(.download, file: file, workspace: workspace, store: store)
        XCTAssertTrue(downloads.transfers.isEmpty)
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

    func testCapturedWorkspaceLeaseRejectsStaleWritesAndClearsRetiredTargets() async throws {
        let store = makeStore()
        await activate(snapshot(), in: store)
        let first = try XCTUnwrap(store.currentWorkspace)
        let run = RoomRunStatusDTO(runId: "same", roomId: "r")
        let interrupted = RoomRunStatusDTO(runId: "same", roomId: "r", status: "aborted", resumeAvailable: true)
        let task = TenantRunningTaskDTO(taskId: "task", originRoomId: "r")
        let decision = PendingDecisionDTO(roomId: "r", roomName: "Room", card: DecisionCardDTO(decisionId: "decision"))
        let terminal = BlockedTerminalDTO(id: "term1", computerId: "comp1", address: "term1")

        store.roomDetailsById["r"] = RoomDetailScopeDTO(roomId: "r", runStatuses: [run, interrupted])
        store.streamingMessageByRoom["r"] = MessageDTO(id: "stream", roomId: "r", rawMessage: "partial")
        store.draftReplies["r"] = MessageDTO(id: "reply", roomId: "r", rawMessage: "hi")
        store.mailCanvasDocumentId = "doc_1"
        store.stageLiveStopRunTarget(run, workspace: first)
        store.stageLiveStopTaskTarget(task, workspace: first)
        store.stageLiveSnoozeTarget(decision, workspace: first)
        store.stageLiveDestructiveTerminalTarget(terminal, replyText: "y\n", workspace: first)
        XCTAssertTrue(store.liveStopRunTargetWorkspace === first)
        XCTAssertTrue(store.liveStopTaskTargetWorkspace === first)
        XCTAssertTrue(store.liveSnoozeTargetWorkspace === first)
        XCTAssertTrue(store.liveDestructiveTerminalTargetWorkspace === first)

        // Switching workspaces clears all staged targets and retires stale resume/confirmation state.
        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        XCTAssertNil(store.liveStopRunTarget)
        XCTAssertNil(store.liveStopRunTargetWorkspace)
        XCTAssertNil(store.liveStopTaskTarget)
        XCTAssertNil(store.liveStopTaskTargetWorkspace)
        XCTAssertNil(store.liveSnoozeTargetDecision)
        XCTAssertNil(store.liveSnoozeTargetWorkspace)
        XCTAssertNil(store.liveDestructiveTerminalTarget)
        XCTAssertNil(store.liveDestructiveTerminalTargetWorkspace)
        XCTAssertNil(store.streamingMessageByRoom["r"])
        XCTAssertNil(store.draftReplies["r"])
        XCTAssertNil(store.mailCanvasDocumentId)

        // Re-staging or writing with the stale captured lease must be dropped with zero requests.
        store.roomDetailsById["r"] = RoomDetailScopeDTO(roomId: "r", runStatuses: [run])
        let before = await bridge.requests.count
        store.stageLiveStopRunTarget(run, workspace: first)
        store.stageLiveStopTaskTarget(task, workspace: first)
        store.stageLiveSnoozeTarget(decision, workspace: first)
        store.stageLiveDestructiveTerminalTarget(terminal, replyText: "y\n", workspace: first)
        XCTAssertNil(store.liveStopRunTarget)
        XCTAssertNil(store.liveStopTaskTarget)
        XCTAssertNil(store.liveSnoozeTargetDecision)
        XCTAssertNil(store.liveDestructiveTerminalTarget)

        await store.stopGenerating(roomId: "r", workspace: first)
        await store.cancelRun(roomId: "r", runId: "same", workspace: first)
        await store.cancelBackgroundTask(task, workspace: first)
        await store.snoozeDecision(decision, preset: .oneHour, workspace: first)
        await store.unsnoozeDecision(decision, workspace: first)
        await store.sendTerminalReply(terminal: terminal, text: "y\n", workspace: first)
        let resumeOutcome = await store.resumeInterruptedRun(roomId: "r", runId: "same", workspace: first)
        XCTAssertEqual(resumeOutcome.kind, .failed)
        await store.redeliverRunInputs(roomId: "r", runId: "same", workspace: first)
        let loaded = await store.loadEarlierMessages(roomId: "r", workspace: first)
        XCTAssertFalse(loaded)
        let after = await bridge.requests.count
        XCTAssertEqual(before, after)

        // WORKSPACE_CHANGED retirement clears active targets and resume banners.
        let second = try XCTUnwrap(store.currentWorkspace)
        store.stageLiveStopRunTarget(run, workspace: second)
        await bridge.rejectNextDispatch()
        await store.cancelRun(roomId: "r", runId: "same", workspace: second)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertNil(store.liveStopRunTarget)
        XCTAssertNil(store.chatBannerRun(forRoomId: "r"))
    }

    func testSamePhaseWorkspaceChangeRepopulatesScopesAndRefreshLiveCenterRecoversAfterRetirement() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        XCTAssertEqual(store.roomsScope.rooms.first?.name, "one/1")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "one/1")

        // Same phase ("connected"), same online (true), same biometricLocked (false), different workspace.
        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        XCTAssertEqual(store.roomsScope.rooms.first?.name, "two/2")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "two/2")

        // Force retirement via WORKSPACE_CHANGED during refreshLiveCenter; it must recover cleanly.
        await bridge.select(snapshot("three", generation: 3, account: "c"))
        await bridge.rejectNextDispatch()
        await store.refreshLiveCenter()
        XCTAssertFalse(store.isRefreshing)
        XCTAssertEqual(store.currentWorkspace?.scope, "three")
        XCTAssertEqual(store.currentWorkspace?.generation, 3)
        XCTAssertEqual(store.roomsScope.rooms.first?.name, "three/3")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "three/3")

        // Calling refreshLiveCenter when already retired (unlocked) safely rediscovers without inbox.refresh.
        store.retireWorkspaceContent()
        XCTAssertNil(store.currentWorkspace)
        XCTAssertTrue(store.liveScope.activeRuns.isEmpty)
        let requestsBefore = await bridge.requests.count
        await bridge.select(snapshot("four", generation: 4, account: "d"))
        await store.refreshLiveCenter()
        let requestsAfter = await bridge.requests.count
        XCTAssertEqual(requestsBefore, requestsAfter)
        XCTAssertEqual(store.currentWorkspace?.scope, "four")
        XCTAssertEqual(store.roomsScope.rooms.first?.name, "four/4")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "four/4")

        // Calling refreshLiveCenter while locked must do nothing.
        await store.triggerLockNow()
        let snapsBeforeLock = await bridge.snapshots.count
        let reqsBeforeLock = await bridge.requests.count
        await store.refreshLiveCenter()
        let snapsAfterLock = await bridge.snapshots.count
        let reqsAfterLock = await bridge.requests.count
        XCTAssertEqual(snapsBeforeLock, snapsAfterLock)
        XCTAssertEqual(reqsBeforeLock, reqsAfterLock)
    }

    func testNetworkWriteGuardsOldBridgeCompatibilityAndBusyFlagIsolation() async throws {
        let store = makeStore()
        var unconfirmed = snapshot(generation: 2, verified: false)
        unconfirmed.online = true
        await activate(unconfirmed, in: store)

        let run = RoomRunStatusDTO(runId: "same", roomId: "r")
        let task = TenantRunningTaskDTO(taskId: "task", originRoomId: "r")
        let decision = PendingDecisionDTO(roomId: "r", roomName: "Room", card: DecisionCardDTO(decisionId: "decision"))
        let terminal = BlockedTerminalDTO(id: "term1", computerId: "comp1", address: "term1")
        store.roomDetailsById["r"] = RoomDetailScopeDTO(roomId: "r", runStatuses: [run])

        let beforeUnconfirmed = await bridge.requests.count
        await store.stopGenerating(roomId: "r")
        await store.cancelRun(roomId: "r", runId: "same")
        await store.cancelBackgroundTask(task)
        await store.snoozeDecision(decision, preset: .oneHour)
        await store.unsnoozeDecision(decision)
        await store.sendTerminalReply(terminal: terminal, text: "y\n")
        await store.refreshLiveCenter()
        let afterUnconfirmed = await bridge.requests.count
        XCTAssertEqual(beforeUnconfirmed, afterUnconfirmed)

        // Legacy bridge (no workspace_scope/generation/verified) keeps current-session compatibility.
        await activate(snapshot(nil, generation: nil, verified: nil), in: store)
        store.roomDetailsById["r"] = RoomDetailScopeDTO(roomId: "r", runStatuses: [run])
        await store.stopGenerating(roomId: "r")
        await store.cancelBackgroundTask(task)
        await store.snoozeDecision(decision, preset: .oneHour)
        await store.unsnoozeDecision(decision)
        await store.sendTerminalReply(terminal: terminal, text: "y\n")
        let legacyRequests = await bridge.requests.suffix(5)
        XCTAssertEqual(
            legacyRequests.map(\.type),
            ["runs.cancel", "runs.cancelTask", "inbox.snooze", "inbox.unsnooze", "inbox.replyTerminal"]
        )
        XCTAssertTrue(legacyRequests.allSatisfy { $0.workspaceScope == nil && $0.workspaceGeneration == nil })

        // Cross-workspace busy-flag isolation in sendTerminalReply.
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        await bridge.pause()
        let firstReply = Task { await store.sendTerminalReply(terminal: terminal, text: "y\n") }
        try await bridge.waitForRequest(count: 1)
        XCTAssertTrue(store.liveTerminalBusySessionIds.contains("term1"))

        await activate(snapshot("one", generation: 2, account: "a"), in: store)
        XCTAssertFalse(store.liveTerminalBusySessionIds.contains("term1"))
        await bridge.pause()
        let secondReply = Task { await store.sendTerminalReply(terminal: terminal, text: "n\n") }
        try await bridge.waitForRequest(count: 2)
        XCTAssertTrue(store.liveTerminalBusySessionIds.contains("term1"))

        await bridge.resumeFirst()
        await firstReply.value
        XCTAssertTrue(store.liveTerminalBusySessionIds.contains("term1"))
        await bridge.resume()
        await secondReply.value
        XCTAssertFalse(store.liveTerminalBusySessionIds.contains("term1"))

        // Cross-workspace busy-flag isolation in loadEarlierMessages (same-path generation bump).
        await bridge.pause()
        let firstLoad = Task { await store.loadEarlierMessages(roomId: "r") }
        try await bridge.waitForRequest(count: 1)
        XCTAssertEqual(store.isLoadingEarlierByRoom["r"], true)

        await activate(snapshot("one", generation: 3, account: "a"), in: store)
        XCTAssertNil(store.isLoadingEarlierByRoom["r"])
        await bridge.pause()
        let secondLoad = Task { await store.loadEarlierMessages(roomId: "r") }
        try await bridge.waitForRequest(count: 2)
        XCTAssertEqual(store.isLoadingEarlierByRoom["r"], true)

        await bridge.resumeFirst()
        _ = await firstLoad.value
        XCTAssertEqual(store.isLoadingEarlierByRoom["r"], true)
        await bridge.resume()
        _ = await secondLoad.value
        XCTAssertEqual(store.isLoadingEarlierByRoom["r"], false)
    }

    func testSyncRunPresentationFencesStaleRevisionAndOverlappingLiveScope() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)

        // Hold an older-revision syncRunPresentation snapshot while live advances to a newer revision.
        await bridge.holdSnapshot()
        let staleSync = Task { await store.syncRunPresentation(roomId: "r", runId: "same") }
        try await bridge.waitForRequest(count: 1)

        await bridge.bumpRevision(labelSuffix: "@rev2")
        await store.refreshAllScopes(scopes: ["live"])
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "one/1@rev2")

        await bridge.resume()
        await staleSync.value
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "one/1@rev2")
        XCTAssertNil(store.runWatchEventsByRunId["same"])

        // Same-revision overlapping syncRunPresentation across two runs must not let the earlier call clobber liveScope.
        await bridge.holdSnapshot()
        let earlierRun = Task { await store.syncRunPresentation(roomId: "r", runId: "runA") }
        try await bridge.waitForRequest(count: 1)

        await bridge.setLabelSuffix("@sameRevNewer")
        await store.syncRunPresentation(roomId: "r", runId: "runB")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "one/1@sameRevNewer")
        XCTAssertEqual(store.runWatchEventsByRunId["runB"]?.first?.title, "one/1@sameRevNewer")

        await bridge.resume()
        await earlierRun.value
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "one/1@sameRevNewer")
        XCTAssertEqual(store.runWatchEventsByRunId["runA"]?.first?.title, "one/1@rev2")
    }

    func testRunWatchStopConfirmationCapturesImmutableLeaseAcrossSwitch() async throws {
        let store = makeStore()
        defer { store.clearRunStopRetryState() }
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        let first = try XCTUnwrap(store.currentWorkspace)
        let confirm = RunWatchStopConfirmation(
            roomId: "r",
            runId: "same",
            visitEpoch: store.runStopVisitEpoch,
            workspace: first
        )
        XCTAssertTrue(confirm.isCurrent(in: store))

        // Switch workspaces while the animated confirmation sheet is open or in the same turn.
        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        XCTAssertFalse(confirm.isCurrent(in: store))

        let requestsBefore = await bridge.requests.count
        await confirm.confirm(in: store)
        let requestsAfterStaleConfirm = await bridge.requests.count
        XCTAssertEqual(requestsBefore, requestsAfterStaleConfirm)

        // Retiring the workspace also invalidates a newly captured confirmation lease.
        let second = try XCTUnwrap(store.currentWorkspace)
        let retiredConfirm = RunWatchStopConfirmation(
            roomId: "r",
            runId: "same",
            visitEpoch: store.runStopVisitEpoch,
            workspace: second
        )
        XCTAssertTrue(retiredConfirm.isCurrent(in: store))
        store.retireWorkspaceContent()
        XCTAssertFalse(retiredConfirm.isCurrent(in: store))
        await retiredConfirm.confirm(in: store)
        let requestsAfterRetirement = await bridge.requests.count
        XCTAssertEqual(requestsBefore, requestsAfterRetirement)

        // Leaving and re-entering the same workspace surface advances runStopVisitEpoch,
        // invalidating a previously captured confirmation on the identical workspace lease.
        await activate(snapshot("three", generation: 3, account: "c"), in: store)
        let third = try XCTUnwrap(store.currentWorkspace)
        let staleVisitConfirm = RunWatchStopConfirmation(
            roomId: "r",
            runId: "same",
            visitEpoch: store.runStopVisitEpoch,
            workspace: third
        )
        XCTAssertTrue(staleVisitConfirm.isCurrent(in: store))
        store.leaveRunStopSurface(roomId: "r", runId: "same")
        XCTAssertTrue(store.currentWorkspace === third)
        XCTAssertFalse(staleVisitConfirm.isCurrent(in: store))
        await staleVisitConfirm.confirm(in: store)
        let requestsAfterSameWorkspaceLeave = await bridge.requests.count
        XCTAssertEqual(requestsBefore, requestsAfterSameWorkspaceLeave)

        // Confirming while still on the captured lease and visitEpoch cancels only that workspace's run.
        let validConfirm = RunWatchStopConfirmation(
            roomId: "r",
            runId: "same",
            visitEpoch: store.runStopVisitEpoch,
            workspace: third
        )
        XCTAssertTrue(validConfirm.isCurrent(in: store))
        await validConfirm.confirm(in: store)
        let cancelRequests = await bridge.requests.filter { $0.type == "runs.cancel" }
        XCTAssertEqual(cancelRequests.count, 1)
        XCTAssertEqual(cancelRequests.first?.workspaceScope, "three")
        XCTAssertEqual(cancelRequests.first?.workspaceGeneration, 3)
    }

    func testRoomLeaveConfirmationAndParticipationRespectWorkspaceLease() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        let first = try XCTUnwrap(store.currentWorkspace)
        let room = RoomListItemDTO(id: "r", name: "Shared Room")
        let leaveConfirm = RoomLeaveConfirmation(room: room, workspace: first)
        XCTAssertTrue(leaveConfirm.isCurrent(in: store))

        // Workspace switch invalidates the captured leave confirmation before onConfirm executes.
        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        XCTAssertFalse(leaveConfirm.isCurrent(in: store))
        let before = await bridge.requests.count
        await leaveConfirm.confirm(in: store)
        let afterStale = await bridge.requests.count
        XCTAssertEqual(before, afterStale)

        // Unconfirmed workspace skips participation network writes.
        var unconfirmed = snapshot("two", generation: 3, account: "b", verified: false)
        unconfirmed.online = true
        await activate(unconfirmed, in: store)
        await store.setRoomParticipation(room, status: "left")
        let afterUnconfirmed = await bridge.requests.count
        XCTAssertEqual(before, afterUnconfirmed)

        // Active stamped workspace sends rooms.setParticipation with the captured lease.
        await activate(snapshot("two", generation: 4, account: "b"), in: store)
        let active = try XCTUnwrap(store.currentWorkspace)
        let activeLeave = RoomLeaveConfirmation(room: room, workspace: active)
        await activeLeave.confirm(in: store)
        let leaveRequests = await bridge.requests.filter { $0.type == "rooms.setParticipation" }
        XCTAssertEqual(leaveRequests.count, 1)
        XCTAssertEqual(leaveRequests.first?.workspaceScope, "two")
        XCTAssertEqual(leaveRequests.first?.workspaceGeneration, 4)

        // Legacy bridge keeps participation write compatibility without workspace stamp.
        await activate(snapshot(nil, generation: nil, verified: nil), in: store)
        await store.setRoomParticipation(room, status: "joined")
        let lastLeave = await bridge.requests.last { $0.type == "rooms.setParticipation" }
        XCTAssertNotNil(lastLeave)
        XCTAssertNil(lastLeave?.workspaceScope)
        XCTAssertNil(lastLeave?.workspaceGeneration)
    }

    func testRefreshRoomDetailAndRefreshLiveCenterReturnSafelyAfterRetirement() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        let initialErr = await store.refreshRoomDetail(roomId: "r")
        XCTAssertNil(initialErr)
        XCTAssertNotNil(store.roomDetailsById["r"])

        // Retirement during room snapshot read must return nil (no stale error or room state).
        await bridge.rejectNextSnapshot()
        let retiredSnapshotErr = await store.refreshRoomDetail(roomId: "r")
        XCTAssertNil(retiredSnapshotErr)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertNil(store.roomDetailsById["r"])
        XCTAssertNil(store.roomAttachmentOwners["r"])
        XCTAssertNil(store.roomRefreshSequenceByRoom["r"])

        // Calling refreshRoomDetail while already retired returns nil with zero requests or state mutation.
        let snapsBeforeRetired = await bridge.snapshots.count
        let reqsBeforeRetired = await bridge.requests.count
        let alreadyRetiredErr = await store.refreshRoomDetail(roomId: "r", loadFromServer: true)
        XCTAssertNil(alreadyRetiredErr)
        let snapsAfterRetired = await bridge.snapshots.count
        let reqsAfterRetired = await bridge.requests.count
        XCTAssertEqual(snapsBeforeRetired, snapsAfterRetired)
        XCTAssertEqual(reqsBeforeRetired, reqsAfterRetired)
        XCTAssertNil(store.roomRefreshSequenceByRoom["r"])

        // Retirement during rooms.loadMessages returns nil without leaving stale state.
        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        await bridge.rejectNextDispatch()
        let retiredDispatchErr = await store.refreshRoomDetail(roomId: "r", loadFromServer: true)
        XCTAssertNil(retiredDispatchErr)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertNil(store.roomDetailsById["r"])
        XCTAssertNil(store.roomRefreshSequenceByRoom["r"])

        // Genuine non-retirement snapshot failure while still current still surfaces an error.
        await activate(snapshot("two", generation: 3, account: "b"), in: store)
        await bridge.failNextSnapshot()
        let genuineErr = await store.refreshRoomDetail(roomId: "r")
        XCTAssertNotNil(genuineErr)
        XCTAssertNotNil(store.currentWorkspace)

        // refreshLiveCenter retiring mid-flight clears isRefreshing immediately and does not clobber a newer workspace.
        await bridge.pause()
        let staleLiveRefresh = Task { await store.refreshLiveCenter() }
        try await bridge.waitForRequest(count: 1)
        XCTAssertTrue(store.isRefreshing)

        store.retireWorkspaceContent()
        XCTAssertFalse(store.isRefreshing)
        XCTAssertTrue(store.liveScope.activeRuns.isEmpty)
        XCTAssertTrue(store.opsController.state.agents.isEmpty)

        await activate(snapshot("three", generation: 4, account: "c"), in: store)
        store.isRefreshing = true
        await bridge.resume()
        await staleLiveRefresh.value
        XCTAssertTrue(store.isRefreshing)
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "three/4")
        store.isRefreshing = false

        // refreshLiveCenter that hits WORKSPACE_CHANGED and stays retired (unverified core) leaves no stale state.
        await bridge.select(snapshot(nil, generation: nil, verified: false))
        await bridge.rejectNextDispatch()
        await store.refreshLiveCenter()
        XCTAssertFalse(store.isRefreshing)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertTrue(store.liveScope.activeRuns.isEmpty)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)
        XCTAssertTrue(store.opsController.state.agents.isEmpty)
    }

    func testOverlappingSyncRunPresentationSameRunSameRevisionFencesStaleState() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        let baselineRev = store.lastSnapshotRev

        // Two overlapping syncRunPresentation calls for the SAME run at the SAME revision.
        await bridge.holdSnapshot()
        let earlier = Task { await store.syncRunPresentation(roomId: "r", runId: "same") }
        try await bridge.waitForRequest(count: 1)

        await bridge.setLabelSuffix("@sameRevNewer")
        await bridge.holdSnapshot()
        let later = Task { await store.syncRunPresentation(roomId: "r", runId: "same") }
        try await bridge.waitForRequest(count: 2)
        XCTAssertEqual(store.runWatchSyncingByRunId["same"], true)

        // When the earlier call finishes first while the newer call is still active, it must not write events,
        // clobber liveScope, or prematurely clear the syncing flag.
        await bridge.resumeFirst()
        await earlier.value
        XCTAssertNil(store.runWatchEventsByRunId["same"])
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "one/1")
        XCTAssertEqual(store.runWatchSyncingByRunId["same"], true)

        // The newer same-revision call commits both run events and liveScope and clears syncing.
        await bridge.resume()
        await later.value
        XCTAssertEqual(store.lastSnapshotRev, baselineRev)
        XCTAssertEqual(store.runWatchEventsByRunId["same"]?.first?.title, "one/1@sameRevNewer")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "one/1@sameRevNewer")
        XCTAssertEqual(store.runWatchSyncingByRunId["same"], false)

        // When the earlier same-run same-revision call returns AFTER a newer call already completed,
        // it must not overwrite the newer events or liveScope.
        await bridge.holdSnapshot()
        let lateReturn = Task { await store.syncRunPresentation(roomId: "r", runId: "same") }
        try await bridge.waitForRequest(count: 1)

        await bridge.setLabelSuffix("@sameRevNewest")
        await store.syncRunPresentation(roomId: "r", runId: "same")
        XCTAssertEqual(store.runWatchEventsByRunId["same"]?.first?.title, "one/1@sameRevNewest")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "one/1@sameRevNewest")

        await bridge.resume()
        await lateReturn.value
        XCTAssertEqual(store.lastSnapshotRev, baselineRev)
        XCTAssertEqual(store.runWatchEventsByRunId["same"]?.first?.title, "one/1@sameRevNewest")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "one/1@sameRevNewest")
        XCTAssertEqual(store.runWatchSyncingByRunId["same"], false)
    }

    func testRefreshLiveCenterSuspendedInRefreshAllScopesCannotAdoptStaleEpochOrClobberNewWorkspace() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)

        // 1. Suspend inside refreshAllScopes control ("core") snapshot while switching to workspace two/2.
        store.liveSubTab = .agents
        await bridge.holdControlSnapshot()
        let suspendedControl = Task { await store.refreshLiveCenter() }
        try await bridge.waitForRequest(count: 1)

        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        store.isRefreshing = true
        let opsBeforeControlResume = await bridge.requests.filter { $0.type == "ops.agents.list" }.count
        await bridge.resume()
        await suspendedControl.value

        XCTAssertTrue(store.isRefreshing, "Aborted refreshLiveCenter must not clear the newly active workspace isRefreshing flag")
        XCTAssertEqual(store.currentWorkspace?.scope, "two")
        XCTAssertEqual(store.currentWorkspace?.generation, 2)
        XCTAssertEqual(store.roomsScope.rooms.first?.name, "two/2")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "two/2")
        let opsAfterControlResume = await bridge.requests.filter { $0.type == "ops.agents.list" }.count
        XCTAssertEqual(opsBeforeControlResume, opsAfterControlResume)
        store.isRefreshing = false

        // 2. Suspend inside refreshAllScopes scoped content ("rooms/live/library") readWorkspace while switching to three/3.
        store.liveSubTab = .compute
        await bridge.holdSnapshot()
        let suspendedContent = Task { await store.refreshLiveCenter() }
        try await bridge.waitForRequest(count: 1)

        await activate(snapshot("three", generation: 3, account: "c"), in: store)
        store.isRefreshing = true
        let computeBeforeResume = await bridge.requests.filter { $0.type == "ops.compute.refresh" }.count
        await bridge.resume()
        await suspendedContent.value

        XCTAssertTrue(store.isRefreshing, "Suspended content read in refreshLiveCenter must not overwrite or clear new workspace busy state")
        XCTAssertEqual(store.currentWorkspace?.scope, "three")
        XCTAssertEqual(store.currentWorkspace?.generation, 3)
        XCTAssertEqual(store.roomsScope.rooms.first?.name, "three/3")
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "three/3")
        let computeAfterResume = await bridge.requests.filter { $0.type == "ops.compute.refresh" }.count
        XCTAssertEqual(computeBeforeResume, computeAfterResume)
        store.isRefreshing = false

        // 3. Retired workspace refreshLiveCenter suspended in control snapshot while an external refresh re-activates
        // the SAME core (same hubGeneration and workspaceEpoch, fresh WorkspaceLease).
        store.retireWorkspaceContent()
        XCTAssertNil(store.currentWorkspace)
        store.liveSubTab = .agents
        await bridge.holdControlSnapshot()
        let staleRecovery = Task { await store.refreshLiveCenter() }
        try await bridge.waitForRequest(count: 1)

        await store.refreshAllScopes(scopes: ["core"])
        XCTAssertEqual(store.currentWorkspace?.scope, "three")
        store.isRefreshing = true
        let opsBeforeSameCoreResume = await bridge.requests.filter { $0.type == "ops.agents.list" }.count
        await bridge.resume()
        await staleRecovery.value

        XCTAssertTrue(store.isRefreshing, "Superseded retired refreshLiveCenter must not clobber same-core re-activated workspace")
        let opsAfterSameCoreResume = await bridge.requests.filter { $0.type == "ops.agents.list" }.count
        XCTAssertEqual(opsBeforeSameCoreResume, opsAfterSameCoreResume)
        store.isRefreshing = false

        // 4. Current-workspace refreshLiveCenter still finishes cleanly and clears isRefreshing.
        store.liveSubTab = .overview
        await store.refreshLiveCenter()
        XCTAssertFalse(store.isRefreshing)
        XCTAssertEqual(store.liveScope.activeRuns.first?.visibilityTitle, "three/3")
    }

    func testLeaseBoundSecondarySheetsMailCanvasAndRoomsShellMutations() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        let first = try XCTUnwrap(store.currentWorkspace)
        let room = RoomListItemDTO(id: "r", name: "Shared Room", unreadMessageCount: 2)
        let destRoom = RoomListItemDTO(id: "r2", name: "Target Room")
        let msg = MessageDTO(id: "m1", tenantId: "t", roomId: "r", rawMessage: "Hello")
        let section = RoomCustomSectionDTO(id: "sec_1", name: "Ops", roomIds: ["r"])
        let verdictCard = JuryVerdictCardDTO(
            topic: "Ship?",
            summary: "Ready",
            verdictLabel: "consensus",
            tallies: JuryVerdictTalliesDTO(support: 2, caution: 0, oppose: 0, abstain: 0),
            jurors: [],
            consensus: [],
            recommendedNextSteps: [],
            roundsCompleted: 1,
            totalTokens: 100
        )

        // 1. MailCanvasReviewSheet lease ownership and mid-flight switch protection.
        await store.openMailCanvas(documentId: "doc_mail_1", workspace: first)
        XCTAssertEqual(store.mailCanvasDocumentId, "doc_mail_1")
        XCTAssertTrue(store.mailCanvasWorkspace === first)
        XCTAssertEqual(store.mailCanvasState?.status, "draft")
        let mailGetReq = await bridge.requests.last { $0.type == "mail.get" }
        XCTAssertEqual(mailGetReq?.workspaceScope, "one")
        XCTAssertEqual(mailGetReq?.workspaceGeneration, 1)

        await bridge.pause()
        let inFlightSend = Task { await store.sendActiveMailCanvas(workspace: first) }
        try await bridge.waitForRequest(count: 1)
        XCTAssertTrue(store.mailCanvasBusy)

        // Stage RoomsShell sheets and leaveTarget under workspace one/1, then switch to two/2.
        let roomsShellLeave = RoomLeaveConfirmation(room: room, workspace: first)
        let moveSectionTarget = ScopedWorkspaceTarget(value: room, workspace: first)
        store.stageRoomCreateSheet(for: "act_bot", workspace: first)
        store.stageRoomOrganizeSheet(workspace: first)
        store.stageHelpersCreateSheet(workspace: first)
        XCTAssertTrue(roomsShellLeave.isCurrent(in: store))
        XCTAssertTrue(moveSectionTarget.isCurrent(in: store))
        XCTAssertTrue(store.showRoomCreateSheet)
        XCTAssertTrue(store.showRoomOrganizeSheet)
        XCTAssertTrue(store.helpersShowCreateSheet)

        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        let second = try XCTUnwrap(store.currentWorkspace)

        // Switch must dismiss MailCanvas, RoomsShell sheets, and invalidate leave/move targets immediately.
        XCTAssertNil(store.mailCanvasDocumentId)
        XCTAssertNil(store.mailCanvasWorkspace)
        XCTAssertNil(store.mailCanvasState)
        XCTAssertFalse(store.mailCanvasBusy)
        XCTAssertFalse(store.showRoomCreateSheet)
        XCTAssertNil(store.roomCreateSheetWorkspace)
        XCTAssertFalse(store.showRoomOrganizeSheet)
        XCTAssertNil(store.roomOrganizeSheetWorkspace)
        XCTAssertFalse(store.helpersShowCreateSheet)
        XCTAssertNil(store.helpersCreateSheetWorkspace)
        XCTAssertFalse(roomsShellLeave.isCurrent(in: store))
        XCTAssertFalse(moveSectionTarget.isCurrent(in: store))

        // Open workspace two/2's MailCanvas before resuming workspace one/1's stale mail.send.
        await store.openMailCanvas(documentId: "doc_mail_2", workspace: second)
        await bridge.resume()
        await inFlightSend.value
        XCTAssertEqual(store.mailCanvasDocumentId, "doc_mail_2")
        XCTAssertTrue(store.mailCanvasWorkspace === second)
        XCTAssertEqual(store.mailCanvasState?.status, "draft")
        XCTAssertFalse(store.mailCanvasBusy)

        // 2. Stale lease `first` must be discarded before ANY write across MailCanvas, RoomInspector,
        // ChatParitySheets, RoomChat secondary actions, Wave4Decisions, and RoomsShell mutations.
        let reqCountBeforeStale = await bridge.requests.count
        await store.openMailCanvas(documentId: "doc_stale", workspace: first)
        await store.sendActiveMailCanvas(workspace: first)
        await store.declineActiveMailCanvas(workspace: first)
        await roomsShellLeave.confirm(in: store)
        await store.loadRoomInspector(roomId: "r", workspace: first)
        await store.updateRoomMetadata(roomId: "r", name: "Stale", description: "", workspace: first)
        await store.setRoomArchive(room, archived: true, workspace: first)
        await store.addRoomMember(roomId: "r", actorId: "act_a", workspace: first)
        await store.removeRoomMember(roomId: "r", actorId: "act_a", workspace: first)
        await store.togglePinMessage(roomId: "r", messageId: "m1", workspace: first)
        let staleShare = await store.createRoomShare(roomId: "r", workspace: first)
        XCTAssertNil(staleShare)
        await store.revokeRoomShare(roomId: "r", shareId: "sh_1", workspace: first)
        let staleTelemetry = await store.fetchRoomContextTelemetry(roomId: "r", workspace: first)
        XCTAssertNil(staleTelemetry)
        let staleGuard = await store.fetchLocalJuryGuard(workspace: first)
        XCTAssertNil(staleGuard)
        let staleDebate = await store.runLocalJuryDebate(roomId: "r", topic: "Stale", workspace: first)
        XCTAssertNil(staleDebate)
        let staleVerdict = await store.postLocalJuryVerdict(roomId: "r", verdictCard: verdictCard, workspace: first)
        XCTAssertFalse(staleVerdict)
        do {
            _ = try await store.runInstantReplayProjection(workspace: first)
            XCTFail("Expected stale instant replay projection to throw")
        } catch {}
        await store.toggleMessageReaction(roomId: "r", message: msg, reactionId: "thumbs_up", workspace: first)
        await store.forwardMessage(fromRoomId: "r", messageId: "m1", toRoom: destRoom, workspace: first)
        await store.openOrCreateThread(roomId: "r", message: msg, workspace: first)
        let staleSnippet = await store.saveSnippetFromConversation(
            mode: "new",
            targetHelperId: nil,
            newHelperName: "Stale",
            newHelperKind: .reference,
            title: "Snippet",
            content: "Text",
            citation: "",
            originRoomId: "r",
            originMessageId: "m1",
            workspace: first
        )
        XCTAssertFalse(staleSnippet)
        await store.pinMessageAsCard(roomId: "r", message: msg, workspace: first)
        await store.createGroupRoom(name: "Stale Group", description: "", memberIds: [], workspace: first)
        await store.toggleRoomPin(room, workspace: first)
        await store.toggleRoomUnread(room, workspace: first)
        await store.markAllRoomsRead(workspace: first)
        await store.markRoomRead("r", workspace: first)
        store.toggleRoomMute(room, workspace: first)
        XCTAssertFalse(store.mutedRoomIds.contains("r"))
        await store.setRoomSortMode(.runningFirst, unpinnedOrder: ["r"], workspace: first)
        await store.createCustomSection(name: "Stale", workspace: first)
        await store.deleteCustomSection(section, workspace: first)
        await store.assignRoomToSection(roomId: "r", sectionId: "sec_1", sectionName: "Ops", workspace: first)
        await store.toggleSectionCollapse("sec_1", workspace: first)
        await store.renameCustomSection(section, newName: "Renamed", workspace: first)
        await store.moveCustomSection(section, direction: -1, workspace: first)
        let staleConnections = await store.fetchExternalConnections(workspace: first)
        XCTAssertTrue(staleConnections.isEmpty)
        let staleDecision = await store.submitDecision(
            roomId: "r",
            card: DecisionCardDTO(decisionId: "dec_1", kind: "approval", status: "pending", title: "Approve", version: 1),
            submission: DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 1),
            workspace: first
        )
        XCTAssertFalse(staleDecision.ok)
        let reqCountAfterStale = await bridge.requests.count
        XCTAssertEqual(reqCountBeforeStale, reqCountAfterStale, "Stale captured lease must never dispatch any mutation")

        // 3. Active stamped workspace `second` carries workspace_scope + workspace_generation across mutations.
        let countBeforeSecond = await bridge.requests.count
        await store.sendActiveMailCanvas(workspace: second)
        await store.updateRoomMetadata(roomId: "r", name: "Active", description: "Desc", workspace: second)
        await store.addRoomMember(roomId: "r", actorId: "act_b", workspace: second)
        _ = await store.postLocalJuryVerdict(roomId: "r", verdictCard: verdictCard, workspace: second)
        _ = try await store.runInstantReplayProjection(workspace: second)
        await store.createCustomSection(name: "ActiveSec", workspace: second)
        let secondStamped = await bridge.requests.dropFirst(countBeforeSecond).filter {
            ["mail.send", "rooms.update", "rooms.addMember", "rooms.juryVerdict", "replay.project", "rooms.section.create"].contains($0.type)
        }
        XCTAssertEqual(secondStamped.count, 6)
        XCTAssertTrue(secondStamped.allSatisfy { $0.workspaceScope == "two" && $0.workspaceGeneration == 2 })

        // 4. Lock clears active MailCanvas and RoomsShell sheet leases.
        store.stageRoomCreateSheet(workspace: second)
        store.stageRoomOrganizeSheet(workspace: second)
        await store.triggerLockNow()
        XCTAssertNil(store.mailCanvasDocumentId)
        XCTAssertNil(store.mailCanvasWorkspace)
        XCTAssertFalse(store.showRoomCreateSheet)
        XCTAssertFalse(store.showRoomOrganizeSheet)

        // 5. Legacy bridge (no workspace_scope/generation/verified) retains full compatibility.
        await store.recoverUnlockByDisablingLock()
        await activate(snapshot(nil, generation: nil, verified: nil), in: store)
        let legacy = try XCTUnwrap(store.currentWorkspace)
        let countBeforeLegacy = await bridge.requests.count
        await store.openMailCanvas(documentId: "doc_legacy", workspace: legacy)
        await store.sendActiveMailCanvas(workspace: legacy)
        await store.declineActiveMailCanvas(workspace: legacy)
        await store.updateRoomMetadata(roomId: "r", name: "Legacy", description: "", workspace: legacy)
        let legacyLeave = RoomLeaveConfirmation(room: room, workspace: legacy)
        await legacyLeave.confirm(in: store)
        let legacyReqs = await bridge.requests.dropFirst(countBeforeLegacy).filter {
            ["mail.get", "mail.send", "mail.decline", "rooms.update", "rooms.setParticipation"].contains($0.type)
        }
        XCTAssertEqual(legacyReqs.count, 5)
        XCTAssertTrue(legacyReqs.allSatisfy { $0.workspaceScope == nil && $0.workspaceGeneration == nil })
    }

    func testControllerWorkspaceChangedRetiresCurrentWorkspaceContent() async throws {
        let store = makeStore()
        let msg = MessageDTO(id: "m1", tenantId: "t", roomId: "r", rawMessage: "Important summary")
        var routineDraft = RoutineCadenceCodec.defaultDraft(roomId: "r", deviceTz: "UTC")
        routineDraft.name = "Daily Digest"
        routineDraft.instruction = "Summarize open tasks"

        // 1. HelpersController saveSnippetFromConversation WORKSPACE_CHANGED on plan retires content.
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        let lease1 = try XCTUnwrap(store.currentWorkspace)
        XCTAssertFalse(store.roomsScope.rooms.isEmpty)
        await bridge.rejectNextDispatch(ofType: "helpers.fromConversation.plan")
        let planOk = await store.saveSnippetFromConversation(
            mode: "new",
            targetHelperId: nil,
            newHelperName: "Release Helper",
            newHelperKind: .reference,
            title: "Notes",
            content: "Snippet",
            citation: "Room",
            originRoomId: "r",
            originMessageId: "m1",
            workspace: lease1
        )
        XCTAssertFalse(planOk)
        XCTAssertFalse(lease1.isCurrent)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)
        XCTAssertTrue(store.liveScope.activeRuns.isEmpty)
        XCTAssertNil(store.helpersController.busyAction)

        // 2. HelpersController saveSnippetFromConversation WORKSPACE_CHANGED on commit retires content.
        await activate(snapshot("one", generation: 2, account: "a"), in: store)
        let lease2 = try XCTUnwrap(store.currentWorkspace)
        await bridge.rejectNextDispatch(ofType: "helpers.fromConversation.commit")
        let commitOk = await store.saveSnippetFromConversation(
            mode: "new",
            targetHelperId: nil,
            newHelperName: "Release Helper",
            newHelperKind: .reference,
            title: "Notes",
            content: "Snippet",
            citation: "Room",
            originRoomId: "r",
            originMessageId: "m1",
            workspace: lease2
        )
        XCTAssertFalse(commitOk)
        XCTAssertFalse(lease2.isCurrent)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)
        XCTAssertTrue(store.liveScope.activeRuns.isEmpty)
        XCTAssertNil(store.helpersController.busyAction)

        // 3. WorkController saveRoutine (saveRoutineFromChat) WORKSPACE_CHANGED retires content.
        await activate(snapshot("one", generation: 3, account: "a"), in: store)
        let lease3 = try XCTUnwrap(store.currentWorkspace)
        await bridge.rejectNextDispatch(ofType: "work.routine.create")
        let savedRoutine = await store.saveRoutineFromChat(draft: routineDraft, workspace: lease3)
        XCTAssertNil(savedRoutine)
        XCTAssertFalse(lease3.isCurrent)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)
        XCTAssertTrue(store.liveScope.activeRuns.isEmpty)
        XCTAssertFalse(store.workController.routineSaveBusy)

        // 4. CompanionSurfacesController createPinnedCard (pinMessageAsCard) WORKSPACE_CHANGED retires content.
        await activate(snapshot("one", generation: 4, account: "a"), in: store)
        let lease4 = try XCTUnwrap(store.currentWorkspace)
        await bridge.rejectNextDispatch(ofType: "pinned.create")
        await store.pinMessageAsCard(roomId: "r", message: msg, workspace: lease4)
        XCTAssertFalse(lease4.isCurrent)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)
        XCTAssertTrue(store.liveScope.activeRuns.isEmpty)
        XCTAssertFalse(store.companionSurfacesController.pinnedMutating)

        // 5. HelpersController createHelper & updateHelper WORKSPACE_CHANGED retire content.
        await activate(snapshot("one", generation: 5, account: "a"), in: store)
        let lease5 = try XCTUnwrap(store.currentWorkspace)
        await bridge.rejectNextDispatch(ofType: "helpers.create")
        let created = await store.createHelper(name: "Ops Bot", kind: .goal, description: "Track ops", workspace: lease5)
        XCTAssertNil(created)
        XCTAssertFalse(lease5.isCurrent)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)

        await activate(snapshot("one", generation: 6, account: "a"), in: store)
        let lease6 = try XCTUnwrap(store.currentWorkspace)
        await bridge.rejectNextDispatch(ofType: "helpers.update")
        let updated = await store.updateHelper(
            helperId: "hlp_1",
            patch: HelperUpdatePatch(name: "Renamed"),
            workspace: lease6
        )
        XCTAssertFalse(updated)
        XCTAssertFalse(lease6.isCurrent)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)
    }

    func testHelperEditorSheetAndOpsControllerLeaseAndNetworkEnforcement() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        let first = try XCTUnwrap(store.currentWorkspace)
        let existingHelper = HelperDTO(id: "hlp_existing", tenantId: "t", name: "Old Name", kind: "goal")

        // 1. Active stamped workspace passes captured lease to helpers.create & helpers.update via HelperEditorSheet.
        let countBeforeHelper = await bridge.requests.count
        let createRes = await HelperEditorSheet.submitEditor(
            store: store,
            editing: nil,
            workspace: first,
            oneSentence: "Track releases",
            name: "Release Tracker",
            descriptionText: "Tracks release status",
            ruleText: "",
            selectedKind: .goal,
            followUpAnswer: "",
            enableReminder: false,
            reminderConfirmed: false,
            confirmKindChangePause: false,
            idempotencyKey: "mob_hlp_test1"
        )
        XCTAssertTrue(createRes.succeeded)
        XCTAssertNotNil(createRes.created)

        let updateRes = await HelperEditorSheet.submitEditor(
            store: store,
            editing: existingHelper,
            workspace: first,
            oneSentence: "",
            name: "New Name",
            descriptionText: "Updated",
            ruleText: "",
            selectedKind: .goal,
            followUpAnswer: "",
            enableReminder: false,
            reminderConfirmed: false,
            confirmKindChangePause: false,
            idempotencyKey: "mob_hlp_test2"
        )
        XCTAssertTrue(updateRes.succeeded)
        let helperReqs = await bridge.requests.dropFirst(countBeforeHelper).filter {
            $0.type == "helpers.create" || $0.type == "helpers.update"
        }
        XCTAssertEqual(helperReqs.count, 2)
        XCTAssertTrue(helperReqs.allSatisfy { $0.workspaceScope == "one" && $0.workspaceGeneration == 1 })

        // 2. Active stamped workspace binds ops.agents.list and ops.compute.refresh to lease.
        let countBeforeOps = await bridge.requests.count
        await store.opsController.refreshAgents(workspace: first)
        await store.opsController.refreshCompute(workspace: first)
        XCTAssertEqual(store.opsController.state.agents.first?.id, "ag_one/1")
        XCTAssertEqual(store.opsController.state.computers.first?.computerId, "comp_one/1")
        let opsReqs = await bridge.requests.dropFirst(countBeforeOps).filter {
            $0.type == "ops.agents.list" || $0.type == "ops.compute.refresh"
        }
        XCTAssertEqual(opsReqs.count, 2)
        XCTAssertTrue(opsReqs.allSatisfy { $0.workspaceScope == "one" && $0.workspaceGeneration == 1 })

        // 3. In-flight ops.agents.list and ops.compute.refresh paused across workspace switch cannot write stale state.
        await bridge.pause()
        let staleAgents = Task { await store.opsController.refreshAgents(workspace: first) }
        try await bridge.waitForRequest(count: 1)

        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        let second = try XCTUnwrap(store.currentWorkspace)
        XCTAssertTrue(store.opsController.state.agents.isEmpty)
        await bridge.resume()
        await staleAgents.value
        XCTAssertTrue(store.opsController.state.agents.isEmpty)

        // 4. Stale lease `first` is rejected before dispatch for HelperEditorSheet and OpsController.
        let countBeforeStale = await bridge.requests.count
        let staleCreate = await HelperEditorSheet.submitEditor(
            store: store,
            editing: nil,
            workspace: first,
            oneSentence: "Stale",
            name: "Stale Helper",
            descriptionText: "Should not send",
            ruleText: "",
            selectedKind: .goal,
            followUpAnswer: "",
            enableReminder: false,
            reminderConfirmed: false,
            confirmKindChangePause: false,
            idempotencyKey: "mob_hlp_stale"
        )
        XCTAssertFalse(staleCreate.succeeded)
        let staleUpdate = await HelperEditorSheet.submitEditor(
            store: store,
            editing: existingHelper,
            workspace: first,
            oneSentence: "",
            name: "Stale Rename",
            descriptionText: "",
            ruleText: "",
            selectedKind: .goal,
            followUpAnswer: "",
            enableReminder: false,
            reminderConfirmed: false,
            confirmKindChangePause: false,
            idempotencyKey: "mob_hlp_stale2"
        )
        XCTAssertFalse(staleUpdate.succeeded)
        await store.opsController.refreshAgents(workspace: first)
        await store.opsController.refreshCompute(workspace: first)
        let countAfterStale = await bridge.requests.count
        XCTAssertEqual(countBeforeStale, countAfterStale)

        // 5. Unconfirmed workspace blocks network helpers.create/update and ops reads.
        var unconfirmed = snapshot("two", generation: 3, account: "b", verified: false)
        unconfirmed.online = true
        await activate(unconfirmed, in: store)
        let unconfirmedLease = try XCTUnwrap(store.currentWorkspace)
        let countBeforeUnconfirmed = await bridge.requests.count
        _ = await store.createHelper(name: "Blocked", kind: .goal, description: "Blocked", workspace: unconfirmedLease)
        _ = await store.updateHelper(helperId: "hlp_existing", patch: HelperUpdatePatch(name: "Blocked"), workspace: unconfirmedLease)
        await store.opsController.refreshAgents(workspace: unconfirmedLease)
        await store.opsController.refreshCompute(workspace: unconfirmedLease)
        let countAfterUnconfirmed = await bridge.requests.count
        XCTAssertEqual(countBeforeUnconfirmed, countAfterUnconfirmed)

        // 6. WORKSPACE_CHANGED from ops.agents.list and ops.compute.refresh retires current workspace.
        await activate(snapshot("two", generation: 4, account: "b"), in: store)
        let opsLease1 = try XCTUnwrap(store.currentWorkspace)
        await bridge.rejectNextDispatch(ofType: "ops.agents.list")
        await store.opsController.refreshAgents(workspace: opsLease1)
        XCTAssertFalse(opsLease1.isCurrent)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)

        await activate(snapshot("two", generation: 5, account: "b"), in: store)
        let opsLease2 = try XCTUnwrap(store.currentWorkspace)
        await bridge.rejectNextDispatch(ofType: "ops.compute.refresh")
        await store.opsController.refreshCompute(workspace: opsLease2)
        XCTAssertFalse(opsLease2.isCurrent)
        XCTAssertNil(store.currentWorkspace)
        XCTAssertTrue(store.roomsScope.rooms.isEmpty)

        // 7. Legacy bridge keeps compatibility for helpers.create/update and ops.agents.list/ops.compute.refresh.
        await activate(snapshot(nil, generation: nil, verified: nil), in: store)
        let legacy = try XCTUnwrap(store.currentWorkspace)
        let countBeforeLegacy = await bridge.requests.count
        let legacyCreate = await HelperEditorSheet.submitEditor(
            store: store,
            editing: nil,
            workspace: legacy,
            oneSentence: "Legacy",
            name: "Legacy Helper",
            descriptionText: "Legacy desc",
            ruleText: "",
            selectedKind: .goal,
            followUpAnswer: "",
            enableReminder: false,
            reminderConfirmed: false,
            confirmKindChangePause: false,
            idempotencyKey: "mob_hlp_legacy"
        )
        XCTAssertTrue(legacyCreate.succeeded)
        let legacyUpdate = await HelperEditorSheet.submitEditor(
            store: store,
            editing: existingHelper,
            workspace: legacy,
            oneSentence: "",
            name: "Legacy Updated",
            descriptionText: "Legacy desc",
            ruleText: "",
            selectedKind: .goal,
            followUpAnswer: "",
            enableReminder: false,
            reminderConfirmed: false,
            confirmKindChangePause: false,
            idempotencyKey: "mob_hlp_legacy2"
        )
        XCTAssertTrue(legacyUpdate.succeeded)
        await store.opsController.refreshAgents(workspace: legacy)
        await store.opsController.refreshCompute(workspace: legacy)
        XCTAssertEqual(store.opsController.state.agents.first?.id, "ag_legacy/0")
        XCTAssertEqual(store.opsController.state.computers.first?.computerId, "comp_legacy/0")
        let legacyReqs = await bridge.requests.dropFirst(countBeforeLegacy).filter {
            ["helpers.create", "helpers.update", "ops.agents.list", "ops.compute.refresh"].contains($0.type)
        }
        XCTAssertEqual(legacyReqs.count, 4)
        XCTAssertTrue(legacyReqs.allSatisfy { $0.workspaceScope == nil && $0.workspaceGeneration == nil })
        _ = second
    }

    func testLiveNeedsYouDecisionCardLeaseBinding() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        let first = try XCTUnwrap(store.currentWorkspace)
        let card = DecisionCardDTO(decisionId: "dec_live_1", kind: "runtime_permission", status: "pending", title: "Approve deploy", version: 1)
        let submission = DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 1)
        let firstBinding = LiveNeedsYouDecisionLease(roomId: "r", card: card, workspace: first)

        // 1. Active stamped workspace binds both loadConnections and submit to captured lease.
        let countBeforeActive = await bridge.requests.count
        let conns = await firstBinding.loadConnections(in: store)
        XCTAssertEqual(conns.first?.id, "conn_one/1")
        let submitRes = await firstBinding.submit(submission, in: store)
        XCTAssertTrue(submitRes.ok)
        let stampedReqs = await bridge.requests.dropFirst(countBeforeActive).filter {
            $0.type == "settings.integrations.get" || $0.type == "rooms.decideCard"
        }
        XCTAssertEqual(stampedReqs.count, 2)
        XCTAssertTrue(stampedReqs.allSatisfy { $0.workspaceScope == "one" && $0.workspaceGeneration == 1 })

        // 2. Switching workspace invalidates captured LiveNeedsYouDecisionLease before any request.
        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        let countBeforeStale = await bridge.requests.count
        let staleConns = await firstBinding.loadConnections(in: store)
        let staleSubmit = await firstBinding.submit(submission, in: store)
        XCTAssertTrue(staleConns.isEmpty)
        XCTAssertFalse(staleSubmit.ok)
        let nilBinding = LiveNeedsYouDecisionLease(roomId: "r", card: card, workspace: nil)
        let nilConns = await nilBinding.loadConnections(in: store)
        let nilSubmit = await nilBinding.submit(submission, in: store)
        XCTAssertTrue(nilConns.isEmpty)
        XCTAssertFalse(nilSubmit.ok)
        let countAfterStale = await bridge.requests.count
        XCTAssertEqual(countBeforeStale, countAfterStale)

        // 3. Legacy bridge keeps compatibility without workspace stamps.
        await activate(snapshot(nil, generation: nil, verified: nil), in: store)
        let legacy = try XCTUnwrap(store.currentWorkspace)
        let legacyBinding = LiveNeedsYouDecisionLease(roomId: "r", card: card, workspace: legacy)
        let countBeforeLegacy = await bridge.requests.count
        let legacyConns = await legacyBinding.loadConnections(in: store)
        XCTAssertEqual(legacyConns.first?.id, "conn_legacy/0")
        let legacySubmit = await legacyBinding.submit(submission, in: store)
        XCTAssertTrue(legacySubmit.ok)
        let legacyReqs = await bridge.requests.dropFirst(countBeforeLegacy).filter {
            $0.type == "settings.integrations.get" || $0.type == "rooms.decideCard"
        }
        XCTAssertEqual(legacyReqs.count, 2)
        XCTAssertTrue(legacyReqs.allSatisfy { $0.workspaceScope == nil && $0.workspaceGeneration == nil })
    }

    func testRefreshLiveCenterFailedRecoveryClearsIsRefreshing() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)

        // 1. Retired workspace re-leases in control snapshot, then scoped content read fails -> isRefreshing must clear.
        store.retireWorkspaceContent()
        XCTAssertNil(store.currentWorkspace)
        await bridge.failNextSnapshot()
        await store.refreshLiveCenter()
        XCTAssertFalse(store.isRefreshing, "Failed content read after re-lease must clear isRefreshing")
        XCTAssertEqual(store.currentWorkspace?.scope, "one")

        // 2. Active workspace hits WORKSPACE_CHANGED in inbox.refresh, re-leases in control snapshot,
        // then scoped content read fails -> isRefreshing must clear.
        await bridge.rejectNextDispatch(ofType: "inbox.refresh")
        await bridge.failNextSnapshot()
        await store.refreshLiveCenter()
        XCTAssertFalse(store.isRefreshing, "Failed recovery after inbox.refresh WORKSPACE_CHANGED must clear isRefreshing")
        XCTAssertEqual(store.currentWorkspace?.scope, "one")

        // 3. Retired workspace fails to re-lease (unverified core) -> isRefreshing must clear.
        await bridge.select(snapshot(nil, generation: nil, verified: false))
        store.retireWorkspaceContent()
        await store.refreshLiveCenter()
        XCTAssertFalse(store.isRefreshing, "Failed re-lease on unverified core must clear isRefreshing")
        XCTAssertNil(store.currentWorkspace)

        // 4. Control snapshot failure during refreshLiveCenter -> isRefreshing must clear.
        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        await bridge.failNextControlSnapshot()
        await store.refreshLiveCenter()
        XCTAssertFalse(store.isRefreshing, "Control snapshot failure must clear isRefreshing")
    }

    func testRoomChatViewContextMenuCopyWorkspaceLeaseGuard() async throws {
        let store = makeStore()
        await activate(snapshot("one", generation: 1, account: "a"), in: store)
        let first = try XCTUnwrap(store.currentWorkspace)
        var copiedTexts: [String] = []

        // 1. Nil workspace is blocked.
        store.dismissToast()
        let nilCopied = RoomChatView.copyMessageTextIfCurrent(
            "secret-nil",
            workspace: nil,
            in: store,
            language: .en,
            writePasteboard: { copiedTexts.append($0) }
        )
        XCTAssertFalse(nilCopied)
        XCTAssertTrue(copiedTexts.isEmpty)
        XCTAssertNil(store.toastMessage)

        // 2. Active workspace succeeds.
        let activeCopied = RoomChatView.copyMessageTextIfCurrent(
            "hello-one",
            workspace: first,
            in: store,
            language: .en,
            writePasteboard: { copiedTexts.append($0) }
        )
        XCTAssertTrue(activeCopied)
        XCTAssertEqual(copiedTexts, ["hello-one"])
        XCTAssertNotNil(store.toastMessage)

        // 3. Stale lease after workspace switch is blocked.
        await activate(snapshot("two", generation: 2, account: "b"), in: store)
        let second = try XCTUnwrap(store.currentWorkspace)
        store.dismissToast()
        let staleCopied = RoomChatView.copyMessageTextIfCurrent(
            "secret-one",
            workspace: first,
            in: store,
            language: .en,
            writePasteboard: { copiedTexts.append($0) }
        )
        XCTAssertFalse(staleCopied)
        XCTAssertEqual(copiedTexts, ["hello-one"])
        XCTAssertNil(store.toastMessage)

        // 4. Locked workspace blocks previously captured lease.
        await store.triggerLockNow()
        let lockedCopied = RoomChatView.copyMessageTextIfCurrent(
            "secret-two",
            workspace: second,
            in: store,
            language: .en,
            writePasteboard: { copiedTexts.append($0) }
        )
        XCTAssertFalse(lockedCopied)
        XCTAssertEqual(copiedTexts, ["hello-one"])
        XCTAssertNil(store.toastMessage)
    }
}

@MainActor
final class AttachmentDownloadsTests: XCTestCase {
    private let file = MessageAttachmentDTO(
        documentVersionId: "v1", filename: "review.pdf", sizeBytes: 100,
        sha256: String(repeating: "a", count: 64), available: true
    )
    // Same scope, document version, checksum and size as the Android cache fixture.
    private let path = "media/attachments-v1-8ed3f6ad685b959ead7022518e1af76cd816f8e8ec7ccdda1ed4018e8f2223f8/"
        + "049e73d9cc97d056d5bd46f027b18613acffa1c8700b30c1b2b33c3042851ccf"

    private func startDownload(
        bridge: any CoreBridgeClient = MockCoreBridge(), enqueue: Bool = true
    ) throws -> (LingerAppStore, WorkspaceLease) {
        let store = LingerAppStore(
            bridge: bridge, launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(), hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(), draftsSecretStore: InMemorySecretStore()
        )
        var core = CoreScopeDTO(
            activeHost: HostProfileDTO(id: "studio", accountId: "user", tenantId: "team"),
            phase: "connected", online: true, tenantId: "team",
            identity: CurrentIdentityDTO(account: AccountRefDTO(id: "user"))
        )
        core.workspaceScope = "alpha"
        core.workspaceGeneration = 7
        core.workspaceVerified = true
        store.core = core
        store.workspaceLease = core.makeWorkspace()
        let workspace = try XCTUnwrap(store.attachmentWorkspace)
        if enqueue { store.attachmentDownloads.send(.download, file: file, workspace: workspace, store: store) }
        return (store, workspace)
    }

    private func event(
        _ state: String, id: UInt64 = 1, bytes: Int64 = 42, path: String? = nil, code: String? = nil
    ) -> AttachmentProgress {
        AttachmentProgress(
            scope: "alpha", generation: 7, id: id, version: "v1", state: state,
            downloaded: bytes, total: 100, percent: Int(bytes), cacheHit: false, path: path, code: code
        )
    }

    func testResumeRejectsPreviousWriterAndRequiresVerifiedLocalFile() throws {
        let (store, workspace) = try startDownload()
        let downloads = store.attachmentDownloads
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        store.coreCacheDirPath = root.path
        let url = root.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(repeating: 0, count: 100).write(to: url)

        let first = try XCTUnwrap(downloads.transfers["v1"])
        XCTAssertEqual(first.phase, .queued)
        downloads.accept(event("downloading"), store: store)
        XCTAssertEqual(downloads.transfers["v1"]?.phase, .downloading)
        downloads.send(.pause, file: file, workspace: workspace, store: store)
        downloads.accept(event("paused"), store: store)
        XCTAssertEqual(downloads.transfers["v1"]?.phase, .paused)
        XCTAssertEqual(downloads.transfers["v1"]?.downloaded, 42)
        downloads.send(.resume, file: file, workspace: workspace, store: store)
        XCTAssertNotEqual(downloads.transfers["v1"]?.attempt, first.attempt)
        downloads.accept(event("completed", bytes: 100, path: path), store: store)
        XCTAssertEqual(downloads.transfers["v1"]?.phase, .queued)
        downloads.accept(event("downloading", id: 2, bytes: 64), store: store)
        XCTAssertEqual(downloads.transfers["v1"]?.percent, 64)
        downloads.accept(event("verifying", id: 2, bytes: 100), store: store)
        XCTAssertEqual(downloads.transfers["v1"]?.phase, .verifying)
        downloads.accept(event("completed", id: 2, bytes: 100, path: path), store: store)
        let cached = try XCTUnwrap(downloads.transfers["v1"])
        XCTAssertEqual(cached.phase, .cached)
        XCTAssertEqual(cached.verifiedURL(cache: root.path, scope: "alpha")?.path, url.resolvingSymlinksInPath().path)
        XCTAssertNil(cached.verifiedURL(cache: root.path, scope: "other"))
        try Data([1]).write(to: url)
        XCTAssertNil(cached.verifiedURL(cache: root.path, scope: "alpha"))
    }

    func testBackgroundProgressIsThrottledAndClearedOnAuthLoss() throws {
        let (store, _) = try startDownload()
        let downloads = store.attachmentDownloads
        downloads.accept(event("downloading"), store: store)
        let row = try XCTUnwrap(downloads.transfers["v1"])
        let notice = row.notificationContent(language: .en)
        XCTAssertEqual(notice.title, "Attachment downloads")
        XCTAssertEqual(notice.body, "42 B / 100 B · 42%")
        XCTAssertEqual(notice.interruptionLevel, .passive)
        downloads.enterBackground(store: store)
        let posted = try XCTUnwrap(downloads.lastPosted[row.attempt])
        downloads.accept(event("downloading", bytes: 43), store: store)
        XCTAssertEqual(downloads.lastPosted[row.attempt], posted)
        downloads.accept(event("failed", code: "UNAUTHORIZED"), store: store)
        XCTAssertTrue(downloads.transfers.isEmpty)
        XCTAssertTrue(downloads.revoked.isEmpty)
        XCTAssertTrue(downloads.lastPosted.isEmpty)
        downloads.accept(event("downloading", bytes: 80), store: store)
        XCTAssertTrue(downloads.transfers.isEmpty)
    }

    func testGoWireLegacyFilesAndLiveImagePresentation() throws {
        func decode(_ json: String) throws -> MessageAttachmentDTO {
            try JSONDecoder().decode(MessageAttachmentDTO.self, from: Data(json.utf8))
        }
        for wire in [
            #"{"available":false,"filename":"legacy.pdf","size_bytes":1024}"#,
            #"{"available":false,"sha256":"","filename":"legacy.pdf","size_bytes":1024}"#,
            #"{"filename":"legacy.pdf","size_bytes":1024}"#,
        ] {
            XCTAssertEqual(try decode(wire).presentation, .legacyFile)
        }
        let photo = try decode("""
            {"available":true,"document_id":"photo","document_version_id":"v1","media_type":"image/png",
             "filename":"design.png","sha256":"\(file.sha256)","size_bytes":1024}
            """)
        XCTAssertTrue(photo.downloadable)
        XCTAssertEqual(photo.presentation, .inlineImage)
        XCTAssertNotNil(photo.contentPath)
        XCTAssertEqual(file.presentation, .download)
        let removed = try decode(#"{"available":false,"document_id":"photo","media_type":"image/png","sha256":"abc"}"#)
        XCTAssertEqual(removed.presentation, .download)
        XCTAssertFalse(removed.downloadable)
    }

    private func activeTransfer(_ bridge: AttachmentBridge, failure: String = "DOWNLOAD_NOT_FOUND") async throws
        -> (LingerAppStore, WorkspaceLease) {
        let (store, workspace) = try startDownload(bridge: bridge, enqueue: false)
        await bridge.replyToStops(with: failure)
        let request = try XCTUnwrap(store.attachmentDownloads.send(.download, file: file, workspace: workspace, store: store))
        await request.value
        store.attachmentDownloads.accept(event("downloading"), store: store)
        XCTAssertEqual(store.attachmentDownloads.transfers["v1"]?.phase, .downloading)
        return (store, workspace)
    }

    func testMissingWriterOnPauseOrCancelDefersToTerminalProgress() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let local = root.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: local.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(repeating: 0, count: 100).write(to: local)
        for command in [AttachmentCommand.pause, .cancel] {
            for terminal in ["completed", "canceled"] {
                let bridge = AttachmentBridge()
                let (store, workspace) = try await activeTransfer(bridge)
                store.coreCacheDirPath = root.path
                let downloads = store.attachmentDownloads
                let stop = try XCTUnwrap(downloads.send(command, file: file, workspace: workspace, store: store))
                await stop.value
                let request = await bridge.requests.last
                XCTAssertEqual(request?.type, command.rawValue)
                XCTAssertEqual(downloads.transfers["v1"]?.phase, .downloading)
                downloads.accept(event(terminal, bytes: 100, path: terminal == "completed" ? path : nil), store: store)
                XCTAssertEqual(downloads.transfers["v1"]?.phase, terminal == "completed" ? .cached : .canceled)
            }
        }
    }

    func testStopFailureStillRevokesAccessOrFails() async throws {
        for code in ["UNAUTHORIZED", "BIOMETRIC_LOCKED", "WORKSPACE_CHANGED", "401", "4403", "FORBIDDEN", "NOT_FOUND", "403", "404"] {
            for command in [AttachmentCommand.pause, .cancel] {
                let (store, workspace) = try await activeTransfer(AttachmentBridge(), failure: code)
                let downloads = store.attachmentDownloads
                let stop = try XCTUnwrap(downloads.send(command, file: file, workspace: workspace, store: store))
                await stop.value
                XCTAssertTrue(downloads.transfers.isEmpty, "\(code)/\(command.rawValue)")
                XCTAssertEqual(downloads.revoked.contains("v1"), ["FORBIDDEN", "NOT_FOUND", "403", "404"].contains(code))
            }
        }
        // Canceling a paused download still surfaces cache-delete errors as failed.
        let bridge = AttachmentBridge()
        let (store, workspace) = try await activeTransfer(bridge, failure: "ATTACHMENT_CACHE_FAILED")
        let downloads = store.attachmentDownloads
        downloads.accept(event("paused"), store: store)
        let cancel = try XCTUnwrap(downloads.send(.cancel, file: file, workspace: workspace, store: store))
        await cancel.value
        XCTAssertEqual(downloads.transfers["v1"]?.phase, .failed)
    }

    func testPausedCancelClearsStateAndBackgroundOnDownloadNotFound() async throws {
        let bridge = AttachmentBridge()
        let (store, workspace) = try await activeTransfer(bridge, failure: "DOWNLOAD_NOT_FOUND")
        let downloads = store.attachmentDownloads
        downloads.accept(event("paused"), store: store)
        XCTAssertEqual(downloads.transfers["v1"]?.phase, .paused)
        let stop = try XCTUnwrap(downloads.send(.cancel, file: file, workspace: workspace, store: store))
        await stop.value
        XCTAssertEqual(downloads.transfers["v1"]?.phase, .canceled)
        XCTAssertTrue(downloads.lastPosted.isEmpty)
        let retry = downloads.send(.download, file: file, workspace: workspace, store: store)
        XCTAssertNotNil(retry)
        await retry?.value
    }

    func testTransientPauseErrorKeepsActiveTransferAndBackgroundTaskUntilCompletion() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let local = root.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: local.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(repeating: 0, count: 100).write(to: local)

        for code in ["TIMEOUT", "INTERNAL_ERROR", "EMPTY_RESPONSE", "IO"] {
            let bridge = AttachmentBridge()
            let (store, workspace) = try await activeTransfer(bridge, failure: code)
            store.coreCacheDirPath = root.path
            let downloads = store.attachmentDownloads
            let probe = BackgroundProbe()
            probe.start(downloads, store: store)
            let pause = try XCTUnwrap(downloads.send(.pause, file: file, workspace: workspace, store: store))
            await pause.value
            XCTAssertEqual(downloads.transfers["v1"]?.phase, .downloading, code)
            XCTAssertTrue(probe.ended.isEmpty, code)
            downloads.accept(event("downloading", bytes: 80), store: store)
            XCTAssertEqual(downloads.transfers["v1"]?.downloaded, 80, code)
            downloads.accept(event("completed", bytes: 100, path: path), store: store)
            XCTAssertEqual(downloads.transfers["v1"]?.phase, .cached, code)
            XCTAssertTrue(downloads.lastPosted.isEmpty, code)
            XCTAssertEqual(probe.ended, [probe.token], code)
        }
    }

    func testDeferredBackgroundLockTimeoutPreservesTransferAndStrictBridgeLockRevokes() async throws {
        // Non-immediate timeout (5 min) defers Go suspend lock so background downloads continue.
        let bridge = AttachmentBridge()
        let (store, workspace) = try await activeTransfer(bridge)
        store.lockController.isEnabled = true
        store.lockController.timeout = .fiveMinutes
        await store.handleScenePhase(.background)
        let suspendReq = await bridge.requests.last(where: { $0.type == "lifecycle.setSuspended" })
        XCTAssertEqual(suspendReq?.payload?.objectValue?["suspended"], .bool(true))
        XCTAssertEqual(suspendReq?.payload?.objectValue?["defer_lock"], .bool(true))
        XCTAssertFalse(store.core.biometricLocked)
        XCTAssertTrue(workspace.isCurrent)
        XCTAssertEqual(store.attachmentDownloads.transfers["v1"]?.phase, .downloading)

        // If the runtime still locks on suspend, iOS immediately ends the background task and clears notices.
        let strictBridge = AttachmentBridge()
        await strictBridge.setForceSuspendLock(true)
        let (strictStore, strictWorkspace) = try await activeTransfer(strictBridge)
        let probe = BackgroundProbe()
        probe.start(strictStore.attachmentDownloads, store: strictStore)
        strictStore.lockController.isEnabled = true
        strictStore.lockController.timeout = .fiveMinutes
        await strictStore.handleScenePhase(.background)
        XCTAssertTrue(strictStore.core.biometricLocked)
        XCTAssertFalse(strictWorkspace.isCurrent)
        XCTAssertTrue(strictStore.attachmentDownloads.transfers.isEmpty)
        XCTAssertTrue(strictStore.attachmentDownloads.lastPosted.isEmpty)
        XCTAssertEqual(probe.ended, [probe.token])

        // Immediate timeout must never send defer_lock=true.
        let immBridge = AttachmentBridge()
        let (immStore, _) = try await activeTransfer(immBridge)
        immStore.lockController.isEnabled = true
        immStore.lockController.timeout = .immediate
        await immStore.handleScenePhase(.background)
        let immSuspendReq = await immBridge.requests.last(where: { $0.type == "lifecycle.setSuspended" })
        XCTAssertEqual(immSuspendReq?.payload?.objectValue?["defer_lock"], .bool(false))
        XCTAssertTrue(immStore.core.biometricLocked)
    }

    func testSanitizeAttachmentFilenameStripsBidiOverridesAndCapsOversizedNames() {
        XCTAssertEqual(sanitizeAttachmentFilename("invoice\u{202E}fdp.apk"), "invoicefdp.apk")
        XCTAssertEqual(
            sanitizeAttachmentFilename("\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}\u{200E}\u{200F}\u{061C}clean.pdf"),
            "clean.pdf"
        )
        let huge = String(repeating: "a", count: 100_000) + ".apk"
        let sanitized = sanitizeAttachmentFilename(huge)
        XCTAssertLessThanOrEqual(sanitized.utf8.count, 180)
        XCTAssertTrue(sanitized.hasSuffix(".apk"))
        XCTAssertFalse(sanitized.contains("\u{202E}"))

        // Mn combining marks must not bypass the 180-byte UTF-8 cap via grapheme-cluster counting.
        let combining = sanitizeAttachmentFilename("a" + String(repeating: "\u{0301}", count: 100_000) + ".apk")
        XCTAssertLessThanOrEqual(combining.utf8.count, 180)
        XCTAssertTrue(combining.hasSuffix(".apk"))

        // 100 CJK characters (304 UTF-8 bytes) must be truncated cleanly to <= 180 UTF-8 bytes preserving .pdf.
        let cjk = sanitizeAttachmentFilename(String(repeating: "\u{4E2D}", count: 100) + ".pdf")
        XCTAssertLessThanOrEqual(cjk.utf8.count, 180)
        XCTAssertTrue(cjk.hasSuffix(".pdf"))
        XCTAssertEqual(String(decoding: Data(cjk.utf8), as: UTF8.self), cjk)

        // 4-byte emoji truncation must never split a scalar and must stay <= 180 UTF-8 bytes.
        let emoji = sanitizeAttachmentFilename("a" + String(repeating: "\u{1F600}", count: 60) + ".png")
        XCTAssertLessThanOrEqual(emoji.utf8.count, 180)
        XCTAssertTrue(emoji.hasSuffix(".png"))
        XCTAssertEqual(String(decoding: Data(emoji.utf8), as: UTF8.self), emoji)

        // Degenerate alternating dots & spaces collapse cleanly.
        XCTAssertEqual(sanitizeAttachmentFilename(". ."), "attachment")
        XCTAssertEqual(sanitizeAttachmentFilename(" . . "), "attachment")
        XCTAssertEqual(sanitizeAttachmentFilename("." + String(repeating: " ", count: 300) + "."), "attachment")
        XCTAssertEqual(sanitizeAttachmentFilename("." + String(repeating: " ", count: 300) + ".pdf"), "pdf")
        XCTAssertEqual(sanitizeAttachmentFilename("a" + String(repeating: " ", count: 300) + ".pdf"), "a.pdf")
    }

    func testExpiredDeferredBiometricLockBlocksForegroundEntryPointsBeforeActive() async throws {
        enum EntryPoint: CaseIterable {
            case deepLink
            case notificationTap
            case shortcut
            case inactive
        }

        for entry in EntryPoint.allCases {
            var nowSeconds: TimeInterval = 500.0
            let bridge = AttachmentBridge()
            await bridge.replyToStops(with: "DOWNLOAD_NOT_FOUND")
            let store = LingerAppStore(
                bridge: bridge,
                launchConfig: LaunchConfiguration(demoMode: false),
                modeStorage: InMemoryKeyValueStorage(),
                hadPriorCoreDataDirectory: false,
                lockStorage: InMemoryKeyValueStorage(),
                draftsSecretStore: InMemorySecretStore(),
                lockMonotonicNow: { nowSeconds }
            )
            await store.ensureStarted(systemDark: false)
            var core = CoreScopeDTO(
                activeHost: HostProfileDTO(id: "studio", accountId: "user", tenantId: "team"),
                phase: "connected", online: true, tenantId: "team",
                identity: CurrentIdentityDTO(account: AccountRefDTO(id: "user"))
            )
            core.workspaceScope = "alpha"
            core.workspaceGeneration = 7
            core.workspaceVerified = true
            store.core = core
            store.workspaceLease = core.makeWorkspace()
            let workspace = try XCTUnwrap(store.attachmentWorkspace)
            let dlTask = try XCTUnwrap(store.attachmentDownloads.send(.download, file: file, workspace: workspace, store: store))
            await dlTask.value
            store.attachmentDownloads.accept(event("downloading"), store: store)

            let probe = BackgroundProbe()
            probe.start(store.attachmentDownloads, store: store)

            store.lockController.isEnabled = true
            store.lockController.timeout = .oneMinute
            await store.handleScenePhase(.background)
            XCTAssertFalse(store.lockController.isLocked)
            XCTAssertFalse(store.core.biometricLocked)

            // Advance monotonic clock past the 1-minute timeout without sending `.active`.
            nowSeconds += 65.0

            switch entry {
            case .deepLink:
                store.handleIncomingDeepLink("lingerx://room/room_secret")
            case .notificationTap:
                store.handleNotificationRouteTap(
                    NotificationRoutePayload(
                        category: .general,
                        hostId: "studio",
                        roomId: "room_secret",
                        eventId: "ev_1"
                    )
                )
            case .shortcut:
                let outcome = await store.performShortcutAction(.liveVoice)
                XCTAssertEqual(outcome, .lockedDeferred)
            case .inactive:
                await store.handleScenePhase(.inactive)
            }

            // Allow spawned main-actor sync task (for synchronous entry points) to dispatch.
            for _ in 0..<20 {
                let reqs = await bridge.requests
                if reqs.contains(where: { $0.type == "lifecycle.setBiometricLocked" && $0.payload?.objectValue?["locked"] == .bool(true) }) {
                    break
                }
                try await Task.sleep(for: .milliseconds(5))
            }

            XCTAssertTrue(store.lockController.isLocked, "\(entry)")
            XCTAssertTrue(store.core.biometricLocked, "\(entry)")
            XCTAssertFalse(workspace.isCurrent, "\(entry)")
            XCTAssertNil(store.workspaceLease, "\(entry)")
            XCTAssertTrue(store.attachmentDownloads.transfers.isEmpty, "\(entry)")
            XCTAssertEqual(probe.ended, [probe.token], "\(entry)")

            let requests = await bridge.requests
            XCTAssertTrue(
                requests.contains(where: { $0.type == "lifecycle.setBiometricLocked" && $0.payload?.objectValue?["locked"] == .bool(true) }),
                "Expected lifecycle.setBiometricLocked(true) for \(entry)"
            )
            let forbiddenTypes = Set(["push.notificationOpened", "rooms.loadMessages", "voice.prepareSession"])
            XCTAssertFalse(
                requests.contains(where: { forbiddenTypes.contains($0.type) }),
                "Entry point \(entry) leaked privileged dispatch before unlock: \(requests.map(\.type))"
            )
        }
    }

    private func makeExpiredDeferredLockStore(
        enableEventStream: Bool = false
    ) async throws -> (
        store: LingerAppStore,
        bridge: AttachmentBridge,
        workspace: WorkspaceLease,
        probe: BackgroundProbe,
        advanceClock: (TimeInterval) -> Void
    ) {
        var nowSeconds: TimeInterval = 500.0
        let bridge = AttachmentBridge()
        await bridge.replyToStops(with: "DOWNLOAD_NOT_FOUND")
        if enableEventStream {
            await bridge.enableEventStream()
        }
        let store = LingerAppStore(
            bridge: bridge,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore(),
            lockMonotonicNow: { nowSeconds }
        )
        await store.ensureStarted(systemDark: false)
        var core = CoreScopeDTO(
            activeHost: HostProfileDTO(id: "studio", accountId: "user", tenantId: "team"),
            phase: "connected", online: true, tenantId: "team",
            identity: CurrentIdentityDTO(account: AccountRefDTO(id: "user"))
        )
        core.workspaceScope = "alpha"
        core.workspaceGeneration = 7
        core.workspaceVerified = true
        store.core = core
        store.workspaceLease = core.makeWorkspace()
        store.liveScope = LiveScopeDTO(activeRuns: [
            RoomRunStatusDTO(runId: "run_secret", roomId: "room_secret", visibilityTitle: "Confidential Payroll Review"),
        ])
        store.refreshWidgetSnapshots(showToast: false)
        XCTAssertEqual(
            store.widgetSnapshotStore.readWorkspaceSnapshot()?.activeTasks.first?.title,
            "Confidential Payroll Review"
        )

        let workspace = try XCTUnwrap(store.attachmentWorkspace)
        let dlTask = try XCTUnwrap(store.attachmentDownloads.send(.download, file: file, workspace: workspace, store: store))
        await dlTask.value
        store.attachmentDownloads.accept(event("downloading"), store: store)

        let probe = BackgroundProbe()
        probe.start(store.attachmentDownloads, store: store)

        store.lockController.isEnabled = true
        store.lockController.timeout = .oneMinute
        await store.handleScenePhase(.background)
        XCTAssertFalse(store.lockController.isLocked)
        XCTAssertFalse(store.core.biometricLocked)
        return (store, bridge, workspace, probe, { delta in nowSeconds += delta })
    }

    func testSilentAPNsBackgroundMessageEnforcesExpiredDeferredLockAndClearsWidgets() async throws {
        let (store, bridge, workspace, probe, advanceClock) = try await makeExpiredDeferredLockStore()
        defer { store.widgetSnapshotStore.clearAllSnapshots() }

        advanceClock(65.0)
        let payload = NotificationRoutePayload(
            category: .general,
            hostId: "studio",
            roomId: "room_secret",
            eventId: "ev_bg_silent"
        )
        await store.apnsManager.handleRemoteNotificationPayload(payload)

        XCTAssertTrue(store.lockController.isLocked)
        XCTAssertTrue(store.core.biometricLocked)
        XCTAssertFalse(workspace.isCurrent)
        XCTAssertNil(store.workspaceLease)
        XCTAssertTrue(store.attachmentDownloads.transfers.isEmpty)
        XCTAssertEqual(probe.ended, [probe.token])
        XCTAssertNil(store.widgetSnapshotStore.readWorkspaceSnapshot())
        XCTAssertNil(store.widgetSnapshotStore.readPinnedCardsSnapshot())

        let requests = await bridge.requests
        XCTAssertTrue(
            requests.contains(where: { $0.type == "lifecycle.setBiometricLocked" && $0.payload?.objectValue?["locked"] == .bool(true) })
        )
        XCTAssertFalse(requests.contains(where: { $0.type == "push.messageReceived" }))
    }

    func testBackgroundTokenRefreshEventLoopAndShareEnforceExpiredDeferredLock() async throws {
        // 1. onTokenReady (didRegisterDeviceToken) after expired deferred lock.
        do {
            let (store, bridge, workspace, probe, advanceClock) = try await makeExpiredDeferredLockStore()
            defer { store.widgetSnapshotStore.clearAllSnapshots() }
            advanceClock(65.0)
            store.apnsManager.didRegisterDeviceToken(Data([0xDE, 0xAD, 0xBE, 0xEF]))
            for _ in 0..<40 {
                if store.lockController.isLocked { break }
                try await Task.sleep(for: .milliseconds(5))
            }
            XCTAssertTrue(store.lockController.isLocked)
            XCTAssertTrue(store.core.biometricLocked)
            XCTAssertFalse(workspace.isCurrent)
            XCTAssertEqual(probe.ended, [probe.token])
            XCTAssertNil(store.widgetSnapshotStore.readWorkspaceSnapshot())
            let requests = await bridge.requests
            XCTAssertTrue(
                requests.contains(where: { $0.type == "lifecycle.setBiometricLocked" && $0.payload?.objectValue?["locked"] == .bool(true) })
            )
            XCTAssertFalse(requests.contains(where: { $0.type == "push.tokenRefreshed" }))
        }

        // 2. performRefreshAllScopes after expired deferred lock performs zero snapshot fetches.
        do {
            let (store, bridge, workspace, probe, advanceClock) = try await makeExpiredDeferredLockStore()
            defer { store.widgetSnapshotStore.clearAllSnapshots() }
            let snapshotsBefore = await bridge.snapshots.count
            advanceClock(65.0)
            let result = await store.performRefreshAllScopes(scopes: ["core", "rooms", "live"])
            XCTAssertFalse(result.completed)
            XCTAssertNil(result.ownership)
            XCTAssertTrue(store.lockController.isLocked)
            XCTAssertTrue(store.core.biometricLocked)
            XCTAssertFalse(workspace.isCurrent)
            XCTAssertEqual(probe.ended, [probe.token])
            XCTAssertNil(store.widgetSnapshotStore.readWorkspaceSnapshot())
            let snapshotsAfter = await bridge.snapshots.count
            XCTAssertEqual(snapshotsAfter, snapshotsBefore)
            let requests = await bridge.requests
            XCTAssertTrue(
                requests.contains(where: { $0.type == "lifecycle.setBiometricLocked" && $0.payload?.objectValue?["locked"] == .bool(true) })
            )
        }

        // 3. startEventLoop receiving snapshot.changed and attachment.progress after expired deferred lock.
        for eventType in ["snapshot.changed", "attachment.progress"] {
            let (store, bridge, workspace, probe, advanceClock) = try await makeExpiredDeferredLockStore(enableEventStream: true)
            defer {
                store.widgetSnapshotStore.clearAllSnapshots()
                Task { await bridge.finishEventStream() }
            }
            let snapshotsBefore = await bridge.snapshots.count
            advanceClock(65.0)
            if eventType == "snapshot.changed" {
                await bridge.emitEvent(EventEnvelopeDTO(type: "snapshot.changed", dirty: ["core", "rooms", "live"]))
            } else {
                await bridge.emitEvent(
                    EventEnvelopeDTO(
                        type: "attachment.progress",
                        data: .object([
                            "workspace_scope": .string("alpha"),
                            "workspace_generation": .integer(7),
                            "download_id": .integer(1),
                            "document_version_id": .string("v1"),
                            "state": .string("downloading"),
                            "downloaded_bytes": .integer(90),
                            "total_bytes": .integer(100),
                            "percent": .integer(90),
                            "cache_hit": .bool(false),
                        ])
                    )
                )
            }
            for _ in 0..<40 {
                let reqs = await bridge.requests
                if store.lockController.isLocked && reqs.contains(where: { $0.type == "lifecycle.setBiometricLocked" }) {
                    break
                }
                try await Task.sleep(for: .milliseconds(5))
            }
            XCTAssertTrue(store.lockController.isLocked, eventType)
            XCTAssertTrue(store.core.biometricLocked, eventType)
            XCTAssertFalse(workspace.isCurrent, eventType)
            XCTAssertTrue(store.attachmentDownloads.transfers.isEmpty, eventType)
            XCTAssertEqual(probe.ended, [probe.token], eventType)
            XCTAssertNil(store.widgetSnapshotStore.readWorkspaceSnapshot(), eventType)
            let snapshotsAfter = await bridge.snapshots.count
            XCTAssertEqual(snapshotsAfter, snapshotsBefore, eventType)
        }

        // 4. handleIncomingShareDeepLink after expired deferred lock locks, clears widgets, and withholds pendingSharePayload.
        do {
            let (store, bridge, workspace, probe, advanceClock) = try await makeExpiredDeferredLockStore()
            defer {
                store.widgetSnapshotStore.clearAllSnapshots()
                store.shareHandoffStore.purgeAll()
            }
            advanceClock(65.0)
            store.handleIncomingShareDeepLink("lingerx://share?title=PrivateNote&text=SensitiveBody")
            for _ in 0..<40 {
                let reqs = await bridge.requests
                if reqs.contains(where: { $0.type == "lifecycle.setBiometricLocked" && $0.payload?.objectValue?["locked"] == .bool(true) }) {
                    break
                }
                try await Task.sleep(for: .milliseconds(5))
            }
            XCTAssertTrue(store.lockController.isLocked)
            XCTAssertTrue(store.core.biometricLocked)
            XCTAssertFalse(workspace.isCurrent)
            XCTAssertEqual(probe.ended, [probe.token])
            XCTAssertNil(store.pendingSharePayload)
            XCTAssertNil(store.widgetSnapshotStore.readWorkspaceSnapshot())
        }
    }

    func testNonFiniteElapsedTimeFailsClosedInAppLockController() {
        for anomalousNow in [Double.nan, Double.infinity, -Double.infinity] {
            var clock: TimeInterval = 1_000.0
            let controller = AppLockController(
                authenticator: MockBiometricAuthenticator(),
                storage: InMemoryKeyValueStorage(),
                monotonicNow: { clock },
                initiallyEnabled: true,
                initiallyLocked: false
            )
            controller.timeout = .fifteenMinutes
            XCTAssertFalse(controller.handleScenePhase(.background))
            clock = anomalousNow
            XCTAssertTrue(controller.enforceTimeoutIfNeeded(), "Expected non-finite \(anomalousNow) to fail closed")
            XCTAssertTrue(controller.isLocked)
            XCTAssertTrue(controller.isPrivacyShieldVisible)
        }
    }

    @MainActor
    private final class BackgroundProbe {
        var expiration: (@MainActor @Sendable () -> Void)?
        var ended: [UIBackgroundTaskIdentifier] = []
        let token = UIBackgroundTaskIdentifier(rawValue: 17)

        func start(_ downloads: AttachmentDownloads, store: LingerAppStore) {
            downloads.enterBackground(store: store, begin: { callback in
                self.expiration = callback
                return self.token
            }, end: { self.ended.append($0) })
        }
    }

    func testExpirationDismissesImmediatelyAndAwaitsPauseBeforeEnding() async throws {
        let bridge = AttachmentBridge()
        let (store, _) = try await activeTransfer(bridge)
        let downloads = store.attachmentDownloads
        let probe = BackgroundProbe()
        probe.start(downloads, store: store)
        XCTAssertEqual(downloads.lastPosted.count, 1)
        await bridge.pause()
        let expire = try XCTUnwrap(probe.expiration)
        expire()
        XCTAssertTrue(downloads.lastPosted.isEmpty)
        try await bridge.waitForRequest()
        let request = await bridge.requests.last
        XCTAssertEqual(request?.type, "attachments.pause")
        XCTAssertTrue(probe.ended.isEmpty)
        downloads.accept(event("downloading", bytes: 62), store: store)
        XCTAssertTrue(downloads.lastPosted.isEmpty)
        await bridge.resume()
        for _ in 0..<100 where probe.ended.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(probe.ended, [probe.token])
        expire()
        XCTAssertEqual(probe.ended.count, 1)
    }

    func testExpirationBoundsAnUnresponsivePauseAndIgnoresLateReply() async throws {
        let bridge = AttachmentBridge()
        let (store, _) = try await activeTransfer(bridge)
        let probe = BackgroundProbe()
        probe.start(store.attachmentDownloads, store: store)
        await bridge.pause()
        try XCTUnwrap(probe.expiration)()
        try await bridge.waitForRequest()
        XCTAssertTrue(probe.ended.isEmpty)
        for _ in 0..<300 where probe.ended.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        await bridge.resume()
        XCTAssertEqual(probe.ended, [probe.token])
        store.attachmentDownloads.enterForeground()
        XCTAssertEqual(probe.ended.count, 1)
    }

    func testExpirationEndsOnceAfterDownloadOwnerIsReleased() async throws {
        var downloads: AttachmentDownloads? = AttachmentDownloads()
        let observer = { [weak downloads] in downloads }
        let probe = BackgroundProbe()
        let bridge = AttachmentBridge()
        let (active, lease) = try await activeTransfer(bridge)
        let request = try XCTUnwrap(downloads?.send(.download, file: file, workspace: lease, store: active))
        await request.value
        probe.start(try XCTUnwrap(downloads), store: active)
        downloads = nil
        XCTAssertNil(observer())
        let expire = try XCTUnwrap(probe.expiration)
        expire()
        expire()
        XCTAssertEqual(probe.ended, [probe.token])
    }

    func testManualAndImmediateBackgroundLockRevokeTransfersAndLease() async throws {
        for manual in [true, false] {
            let (store, workspace) = try await activeTransfer(AttachmentBridge())
            let probe = BackgroundProbe()
            probe.start(store.attachmentDownloads, store: store)
            if manual {
                await store.triggerLockNow()
            } else {
                store.lockController.isEnabled = true
                store.lockController.timeout = .immediate
                await store.handleScenePhase(.background)
            }
            XCTAssertTrue(store.core.biometricLocked)
            XCTAssertFalse(workspace.isCurrent)
            XCTAssertNil(store.workspaceLease)
            XCTAssertTrue(store.attachmentDownloads.transfers.isEmpty)
            XCTAssertTrue(store.attachmentDownloads.lastPosted.isEmpty)
            XCTAssertEqual(probe.ended, [probe.token])
            store.attachmentDownloads.accept(event("downloading"), store: store)
            XCTAssertTrue(store.attachmentDownloads.transfers.isEmpty)
        }
    }

    func testShareItemKeepsVerifiedURLAcrossCacheEviction() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let local = root.appendingPathComponent(path)
        try FileManager.default.createDirectory(at: local.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(repeating: 0, count: 100).write(to: local)
        let transfer = AttachmentTransfer(file: file, previousID: 0, phase: .cached, total: 100, path: path)
        let item = try XCTUnwrap(AttachmentDownloadCard.ShareItem(transfer, cache: root.path, scope: "alpha"))
        let canonical = local.resolvingSymlinksInPath()
        try FileManager.default.removeItem(at: local)
        XCTAssertEqual(item.url, canonical)
        XCTAssertNil(AttachmentDownloadCard.ShareItem(transfer, cache: root.path, scope: "alpha"))
    }

    func testSourceLabelsSeparateExecutionFromTeamHubStorage() {
        let computers = [
            TargetComputerOptionDTO(computerId: "studio", displayName: "Studio", status: "online"),
            TargetComputerOptionDTO(computerId: "linux", displayName: "Workstation", status: "offline"),
        ]
        func label(_ target: String?) -> AttachmentSourceLabel {
            let problem = TargetComputerGuard.evaluateTargetProblem(
                targetComputerId: target, computers: computers, computersLoaded: true
            )
            return AttachmentSourceLabel(target: target, computers: computers, problem: problem, ink: .primary, onSwitch: {})
        }
        let studio = label("studio").labels(language: .en)
        let offline = label("linux").labels(language: .en)
        XCTAssertEqual(studio.execution, "Execution computer · Studio")
        XCTAssertNil(studio.fallback)
        XCTAssertEqual(offline.execution, "Execution computer · Workstation")
        XCTAssertEqual(offline.source, studio.source)
        XCTAssertEqual(offline.source, "Files upload to and download from the shared TeamHub space.")
        XCTAssertEqual(offline.fallback, "This computer is offline or unavailable. Your files stay accessible in TeamHub.")
        XCTAssertEqual(label(nil).labels(language: .en).execution, "Execution computer · Agent default")
        XCTAssertNotNil(label("removed").labels(language: .en).fallback)
    }
}

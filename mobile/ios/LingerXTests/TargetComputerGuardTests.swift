import Foundation
import LingerCoreBridge
import LingerDomain
@testable import LingerFeatures
import XCTest

private actor TargetComputerStubBridge: CoreBridgeClient {
    private let base = MockCoreBridge()
    private var computersPayload: TargetComputerListDTO
    private var sendErrorCode: String?
    private var revalidateErrorCode: String?
    private var sendCalls: [[String: JSONValue]] = []
    private var revalidateCalls: [[String: JSONValue]] = []

    init(computers: [TargetComputerOptionDTO], sendErrorCode: String? = nil) {
        self.computersPayload = TargetComputerListDTO(computers: computers, loaded: true, demo: false)
        self.sendErrorCode = sendErrorCode
    }

    func setSendErrorCode(_ code: String?) {
        sendErrorCode = code
    }

    func setRevalidateErrorCode(_ code: String?) {
        revalidateErrorCode = code
    }

    func setComputers(_ computers: [TargetComputerOptionDTO]) {
        computersPayload = TargetComputerListDTO(computers: computers, loaded: true, demo: false)
    }

    func recordedSendCalls() -> [[String: JSONValue]] {
        sendCalls
    }

    func recordedRevalidateCalls() -> [[String: JSONValue]] {
        revalidateCalls
    }

    func start(config: StartConfigDTO) async throws {
        try await base.start(config: config)
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        await handleDispatch(type: type, payload: payload)
    }

    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        await handleDispatch(type: type, payload: payload)
    }

    private func handleDispatch(type: String, payload: JSONValue?) async -> ActionResponseDTO {
        if type == "computers.list" {
            let encoded = try? CoreBridgeCodec.encoder.encode(computersPayload)
            let data = encoded.flatMap { try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: $0) }
            return ActionResponseDTO(ok: true, rev: 1, data: data)
        }
        if type == "computers.revalidateOutbox" {
            if let obj = payload?.objectValue {
                revalidateCalls.append(obj)
            }
            if let revalidateErrorCode {
                return ActionResponseDTO(ok: false, rev: 1, code: revalidateErrorCode, message: "still offline")
            }
            let dto = TargetComputerRevalidateOutboxDTO(
                roomId: payload?.objectValue?["room_id"]?.stringValue ?? "",
                targetComputerId: payload?.objectValue?["replacement_computer_id"]?.stringValue
                    ?? payload?.objectValue?["target_computer_id"]?.stringValue
                    ?? "",
                revalidatedCount: 1,
                drainedCount: 1,
                computers: computersPayload.computers,
                loaded: true,
                demo: false
            )
            let encoded = try? CoreBridgeCodec.encoder.encode(dto)
            let data = encoded.flatMap { try? CoreBridgeCodec.decoder.decode(JSONValue.self, from: $0) }
            return ActionResponseDTO(ok: true, rev: 2, data: data)
        }
        if type == "rooms.setDraftMeta" || type == "rooms.setDraft" {
            return ActionResponseDTO(ok: true, rev: 1)
        }
        if type == "rooms.sendMessage" {
            if let obj = payload?.objectValue {
                sendCalls.append(obj)
            }
            if let sendErrorCode {
                return ActionResponseDTO(ok: false, rev: 1, code: sendErrorCode, message: "target rejected")
            }
            return ActionResponseDTO(ok: true, rev: 2, data: .object([
                "message": .object([
                    "id": .string("msg_sent_1"),
                    "target_computer_id": payload?.objectValue?["target_computer_id"] ?? .string(""),
                ]),
            ]))
        }
        return await base.dispatch(type: type, payload: payload, id: nil)
    }

    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        await base.snapshot(scopes: scopes, roomId: roomId, runId: runId, sinceRev: sinceRev)
    }

    func snapshot(scopes: [String], roomId: String?, workspace: WorkspaceLease) async -> SnapshotResponseDTO {
        await base.snapshot(scopes: scopes, roomId: roomId, workspace: workspace)
    }

    func stop() async -> Int32 {
        await base.stop()
    }

    func diagnostics() async -> CoreBridgeDiagnostics {
        await base.diagnostics()
    }

    func eventStream() async -> AsyncStream<EventEnvelopeDTO> {
        await base.eventStream()
    }
}

final class TargetComputerGuardTests: XCTestCase {
    private func makeComputer(
        id: String,
        name: String,
        status: String = "online",
        upgradeRequired: Bool = false
    ) -> TargetComputerOptionDTO {
        TargetComputerOptionDTO(
            computerId: id,
            displayName: name,
            status: status,
            upgradeRequired: upgradeRequired,
            available: status == "online" && !upgradeRequired
        )
    }

    func testDisambiguatesDuplicateDisplayNamesCaseInsensitivelyWithUniqueScalarSafeSuffix() {
        let list = [
            makeComputer(id: "comp_1111_shared01", name: "MacBook Pro", status: "online"),
            makeComputer(id: "comp_2222_shared01", name: "  macbook pro ", status: "offline"),
            makeComputer(id: "comp_3333_unique99", name: "Studio Mini", status: "online"),
        ]

        XCTAssertTrue(TargetComputerGuard.hasDuplicateDisplayName(list[0], in: list))
        XCTAssertTrue(TargetComputerGuard.hasDuplicateDisplayName(list[1], in: list))
        XCTAssertFalse(TargetComputerGuard.hasDuplicateDisplayName(list[2], in: list))

        XCTAssertEqual(TargetComputerGuard.shortId(list[0].computerId, computers: list), "1_shared01")
        XCTAssertEqual(TargetComputerGuard.shortId(list[1].computerId, computers: list), "2_shared01")
        XCTAssertEqual(
            TargetComputerGuard.disambiguatedLabel(for: list[0], in: list),
            "MacBook Pro \u{00B7} 1_shared01"
        )
        XCTAssertEqual(
            TargetComputerGuard.disambiguatedLabel(for: list[1], in: list),
            "macbook pro \u{00B7} 2_shared01"
        )
        XCTAssertEqual(TargetComputerGuard.disambiguatedLabel(for: list[2], in: list), "Studio Mini")
    }

    func testDetectsComputerBindingsFromFilesQuotesAndLocalPathSyntaxOnly() {
        XCTAssertTrue(TargetComputerGuard.hasComputerBindings(draftBody: "plain", hasFiles: true, hasReplyOrQuotes: false))
        XCTAssertTrue(TargetComputerGuard.hasComputerBindings(draftBody: "plain", hasFiles: false, hasReplyOrQuotes: true))
        XCTAssertTrue(TargetComputerGuard.hasComputerBindings(draftBody: "open file:///tmp/report.txt", hasFiles: false, hasReplyOrQuotes: false))
        XCTAssertTrue(TargetComputerGuard.hasComputerBindings(draftBody: "check ~/Documents/notes.md", hasFiles: false, hasReplyOrQuotes: false))
        XCTAssertTrue(TargetComputerGuard.hasComputerBindings(draftBody: #"read C:\Users\alex\log.txt"#, hasFiles: false, hasReplyOrQuotes: false))
        XCTAssertTrue(TargetComputerGuard.hasComputerBindings(draftBody: #"inspect \\fileserver\share\a.csv"#, hasFiles: false, hasReplyOrQuotes: false))
        XCTAssertTrue(TargetComputerGuard.hasComputerBindings(draftBody: "tail /var/log/app.log", hasFiles: false, hasReplyOrQuotes: false))

        XCTAssertFalse(TargetComputerGuard.hasComputerBindings(draftBody: "Summarize Q4 metrics and send update.", hasFiles: false, hasReplyOrQuotes: false))
        XCTAssertFalse(TargetComputerGuard.hasComputerBindings(draftBody: "Compare A/B test results", hasFiles: false, hasReplyOrQuotes: false))
    }

    func testEvaluatesOfflineUpgradeUnavailableCheckingAndMismatchProblems() {
        let list = [
            makeComputer(id: "comp_online", name: "MacBook Pro", status: "online"),
            makeComputer(id: "comp_offline", name: "MacBook Pro", status: "offline"),
            makeComputer(id: "comp_upgrade", name: "Linux Box", status: "online", upgradeRequired: true),
        ]

        XCTAssertNil(TargetComputerGuard.evaluateTargetProblem(targetComputerId: nil, computers: list, computersLoaded: true))
        XCTAssertNil(TargetComputerGuard.evaluateTargetProblem(targetComputerId: "comp_online", computers: list, computersLoaded: true))
        XCTAssertEqual(
            TargetComputerGuard.evaluateTargetProblem(targetComputerId: "comp_offline", computers: list, computersLoaded: true),
            .offline
        )
        XCTAssertEqual(
            TargetComputerGuard.evaluateTargetProblem(targetComputerId: "comp_upgrade", computers: list, computersLoaded: true),
            .offline
        )
        XCTAssertEqual(
            TargetComputerGuard.evaluateTargetProblem(targetComputerId: "comp_revoked", computers: list, computersLoaded: true),
            .unavailable
        )
        XCTAssertEqual(
            TargetComputerGuard.evaluateTargetProblem(targetComputerId: "comp_online", computers: [], computersLoaded: false),
            .checking
        )
        XCTAssertEqual(
            TargetComputerGuard.evaluateTargetProblem(
                targetComputerId: "comp_online",
                computers: list,
                computersLoaded: true,
                serverErrorCode: TargetComputerGuard.codeMismatch
            ),
            .mismatch
        )
    }

    func testDecidesSwitchConfirmationOnlyWhenSwitchingAwayFromPinnedComputerWithBindings() {
        XCTAssertEqual(
            TargetComputerGuard.decideTargetSwitch(
                currentTargetId: "comp_a",
                nextTargetId: "comp_a",
                draftBody: "~/repo/a.txt",
                hasFiles: true,
                hasReplyOrQuotes: true
            ),
            .noOp
        )
        XCTAssertEqual(
            TargetComputerGuard.decideTargetSwitch(
                currentTargetId: "comp_a",
                nextTargetId: "comp_b",
                draftBody: "inspect ~/repo/a.txt",
                hasFiles: false,
                hasReplyOrQuotes: false
            ),
            .confirmBindings
        )
        XCTAssertEqual(
            TargetComputerGuard.decideTargetSwitch(
                currentTargetId: "comp_a",
                nextTargetId: nil,
                draftBody: "plain",
                hasFiles: true,
                hasReplyOrQuotes: false
            ),
            .confirmBindings
        )
        XCTAssertEqual(
            TargetComputerGuard.decideTargetSwitch(
                currentTargetId: "comp_a",
                nextTargetId: "comp_b",
                draftBody: "plain",
                hasFiles: false,
                hasReplyOrQuotes: false
            ),
            .applyImmediately
        )
        XCTAssertEqual(
            TargetComputerGuard.decideTargetSwitch(
                currentTargetId: nil,
                nextTargetId: "comp_b",
                draftBody: "inspect ~/repo/a.txt",
                hasFiles: true,
                hasReplyOrQuotes: true
            ),
            .applyImmediately
        )
    }

    func testPersistedDraftQuoteMetaBackwardCompatibilityAndTargetRetention() throws {
        let legacyData = Data(#"{"reply_to_id":"msg_1","inline_quotes":[]}"#.utf8)
        let decodedLegacy = try CoreBridgeCodec.decoder.decode(PersistedDraftQuoteMeta.self, from: legacyData)
        XCTAssertEqual(decodedLegacy.replyToId, "msg_1")
        XCTAssertEqual(decodedLegacy.targetComputerId, "")

        let pinned = PersistedDraftQuoteMeta(targetComputerId: "comp_macbook_e5f60718")
        XCTAssertFalse(pinned.isEmpty)
        let encoded = try CoreBridgeCodec.encoder.encode(pinned)
        let decodedPinned = try CoreBridgeCodec.decoder.decode(PersistedDraftQuoteMeta.self, from: encoded)
        XCTAssertEqual(decodedPinned.targetComputerId, "comp_macbook_e5f60718")
    }

    @MainActor
    func testAppStorePersistsTargetComputerAndRetainsDraftOnOfflineRejection() async {
        let computers = TargetComputerGuard.demoDefaultComputers()
        let onlineId = computers[0].computerId
        let offlineId = computers[1].computerId
        let stubBridge = TargetComputerStubBridge(computers: computers, sendErrorCode: TargetComputerGuard.codeMismatch)
        let secrets = InMemorySecretStore()
        let store = LingerAppStore(
            bridge: stubBridge,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: MockBiometricAuthenticator(),
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: secrets
        )

        store.core.workspaceScope = "ws_tc"
        store.core.workspaceGeneration = 1
        store.core.workspaceVerified = true
        store.core.demoMode = false
        store.core.activeHost = HostProfileDTO(
            id: "host_tc",
            name: "Host",
            primaryUrl: "https://example.invalid",
            accountId: "acc_1",
            tenantId: "ten_1"
        )
        store.core.phase = "connected"
        store.core.online = true
        store.core.tenantId = "ten_1"
        store.core.identity = CurrentIdentityDTO(
            account: AccountRefDTO(id: "acc_1", email: "alex@example.com")
        )
        store.workspaceLease = store.core.makeWorkspace()

        await store.refreshTargetComputers()
        XCTAssertEqual(store.targetComputers.count, 2)
        XCTAssertTrue(store.targetComputersLoaded)

        // Pin offline computer + write draft -> persisted in .qmeta and fail-closed before bridge dispatch.
        store.updateDraft(roomId: "room_1", text: "Run build on ~/workspace/app")
        store.selectTargetComputer(roomId: "room_1", computerId: offlineId)
        store.isolation.scopedDrafts.flush()
        XCTAssertEqual(store.selectedTargetComputerId(for: "room_1"), offlineId)
        XCTAssertEqual(store.targetComputerProblem(for: "room_1"), .offline)

        await store.sendMessage(roomId: "room_1", text: "Run build on ~/workspace/app")
        let callsAfterOffline = await stubBridge.recordedSendCalls()
        XCTAssertEqual(callsAfterOffline.count, 0)
        XCTAssertEqual(store.draftText(for: "room_1"), "Run build on ~/workspace/app")
        XCTAssertEqual(store.selectedTargetComputerId(for: "room_1"), offlineId)

        // Switch to online computer where server returns TARGET_COMPUTER_MISMATCH -> draft + target retained.
        store.selectTargetComputer(roomId: "room_1", computerId: onlineId)
        store.isolation.scopedDrafts.flush()
        await store.sendMessage(roomId: "room_1", text: "Run build on ~/workspace/app")
        let callsAfterMismatch = await stubBridge.recordedSendCalls()
        XCTAssertEqual(callsAfterMismatch.count, 1)
        XCTAssertEqual(callsAfterMismatch[0]["target_computer_id"]?.stringValue, onlineId)
        XCTAssertEqual(store.draftText(for: "room_1"), "Run build on ~/workspace/app")
        XCTAssertEqual(store.selectedTargetComputerId(for: "room_1"), onlineId)
        XCTAssertEqual(store.targetComputerProblem(for: "room_1"), .mismatch)

        // Relaunch simulation: clear RAM target map and rehydrate from Keychain .qmeta.
        store.targetComputerByRoom.removeAll()
        store.hydratePersistedRoomQuoteMetaIfNeeded(roomId: "room_1")
        XCTAssertEqual(store.targetComputerByRoom["room_1"], onlineId)
        XCTAssertEqual(store.selectedTargetComputerId(for: "room_1"), onlineId)
    }

    @MainActor
    func testWorkspaceChangeInvalidatesPendingTargetSwitchWithZeroCrossWorkspaceMutation() {
        let computers = TargetComputerGuard.demoDefaultComputers()
        let onlineId = computers[0].computerId
        let offlineId = computers[1].computerId
        let stubBridge = TargetComputerStubBridge(computers: computers)
        let store = LingerAppStore(
            bridge: stubBridge,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: MockBiometricAuthenticator(),
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )

        store.core.workspaceScope = "ws_a"
        store.core.workspaceGeneration = 1
        store.core.workspaceVerified = true
        store.core.demoMode = false
        store.core.activeHost = HostProfileDTO(
            id: "host_a",
            name: "Host A",
            primaryUrl: "https://a.example.invalid",
            accountId: "acc_a",
            tenantId: "ten_a"
        )
        store.core.phase = "connected"
        store.core.online = true
        store.core.tenantId = "ten_a"
        store.core.identity = CurrentIdentityDTO(account: AccountRefDTO(id: "acc_a", email: "a@example.com"))
        let leaseA = store.core.makeWorkspace()
        store.workspaceLease = leaseA
        store.targetComputerByRoom["room_shared"] = onlineId

        let pendingFromA = PendingTargetComputerSwitch(
            roomId: "room_shared",
            nextComputerId: offlineId,
            workspaceId: leaseA?.id,
            workspaceEpoch: store.workspaceEpoch
        )

        // Switching rooms within the same workspace must fail closed.
        let appliedWrongRoom = store.confirmPendingTargetComputerSwitch(pendingFromA, forRoomId: "room_other")
        XCTAssertFalse(appliedWrongRoom)
        XCTAssertNil(store.targetComputerByRoom["room_other"])
        XCTAssertEqual(store.targetComputerByRoom["room_shared"], onlineId)

        // Switching workspace invalidates the lease and increments workspaceEpoch.
        store.invalidateWorkspace()
        store.core.workspaceScope = "ws_b"
        store.core.workspaceGeneration = 2
        store.core.tenantId = "ten_b"
        store.core.identity = CurrentIdentityDTO(account: AccountRefDTO(id: "acc_b", email: "b@example.com"))
        store.workspaceLease = store.core.makeWorkspace()

        let appliedAfterWorkspaceSwitch = store.confirmPendingTargetComputerSwitch(
            pendingFromA,
            forRoomId: "room_shared"
        )
        XCTAssertFalse(appliedAfterWorkspaceSwitch)
        XCTAssertNil(store.targetComputerByRoom["room_shared"])
    }

    @MainActor
    func testRetryAndExplicitSwitchInvokeComputersRevalidateOutbox() async throws {
        let computers = TargetComputerGuard.demoDefaultComputers()
        let onlineId = computers[0].computerId
        let offlineId = computers[1].computerId
        let stubBridge = TargetComputerStubBridge(computers: computers)
        let store = LingerAppStore(
            bridge: stubBridge,
            launchConfig: LaunchConfiguration(demoMode: false),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: MockBiometricAuthenticator(),
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )

        store.core.workspaceScope = "ws_reval"
        store.core.workspaceGeneration = 1
        store.core.workspaceVerified = true
        store.core.demoMode = false
        store.core.activeHost = HostProfileDTO(
            id: "host_r",
            name: "Host R",
            primaryUrl: "https://r.example.invalid",
            accountId: "acc_r",
            tenantId: "ten_r"
        )
        store.core.phase = "connected"
        store.core.online = true
        store.core.tenantId = "ten_r"
        store.core.identity = CurrentIdentityDTO(account: AccountRefDTO(id: "acc_r", email: "r@example.com"))
        store.workspaceLease = store.core.makeWorkspace()
        await store.refreshTargetComputers()

        // 1. Retry / Revalidate for an offline computer preserves target_computer_id and omits replacement_computer_id.
        store.selectTargetComputer(roomId: "room_1", computerId: offlineId)
        store.targetComputerErrorByRoom["room_1"] = TargetComputerGuard.codeOffline
        await store.revalidateTargetComputerOutbox(roomId: "room_1")

        let callsAfterRetry = await stubBridge.recordedRevalidateCalls()
        XCTAssertEqual(callsAfterRetry.count, 1)
        XCTAssertEqual(callsAfterRetry[0]["room_id"]?.stringValue, "room_1")
        XCTAssertEqual(callsAfterRetry[0]["target_computer_id"]?.stringValue, offlineId)
        XCTAssertNil(callsAfterRetry[0]["replacement_computer_id"])
        XCTAssertNil(store.targetComputerErrorByRoom["room_1"])

        // 2. Explicit user switch away from an offline target dispatches computers.revalidateOutbox with replacement_computer_id.
        store.selectTargetComputer(roomId: "room_1", computerId: onlineId)
        for _ in 0 ..< 100 {
            let calls = await stubBridge.recordedRevalidateCalls()
            if calls.count >= 2 {
                break
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        let callsAfterSwitch = await stubBridge.recordedRevalidateCalls()
        XCTAssertEqual(callsAfterSwitch.count, 2)
        XCTAssertEqual(callsAfterSwitch[1]["room_id"]?.stringValue, "room_1")
        XCTAssertEqual(callsAfterSwitch[1]["target_computer_id"]?.stringValue, offlineId)
        XCTAssertEqual(callsAfterSwitch[1]["replacement_computer_id"]?.stringValue, onlineId)
    }
}

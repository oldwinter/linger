import Foundation
import LingerCoreBridge
import LingerDomain
import LingerFeatures
import XCTest

final class Wave4CoreBridgeIntegrationTests: XCTestCase {
    private func makeTempDirs() throws -> (root: URL, data: URL, cache: URL) {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("linger-wave4-core-\(UUID().uuidString)", isDirectory: true)
        let data = root.appendingPathComponent("data", isDirectory: true)
        let cache = root.appendingPathComponent("cache", isDirectory: true)
        try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        return (root, data, cache)
    }

    func testRealGoCoreDecisionDispatchValidationAndMemoryAccounting() async throws {
        let dirs = try makeTempDirs()
        defer { try? FileManager.default.removeItem(at: dirs.root) }

        let router = HostBridgeRouter(
            secretStore: InMemorySecretStore(),
            appVersion: "0.1.0-wave4",
            versionCode: 4,
            cacheDir: dirs.cache.path
        )
        let runtime = CoreBridgeRuntime(hostRouter: router)

        try await runtime.start(config: StartConfigDTO(
            dataDir: dirs.data.path,
            cacheDir: dirs.cache.path,
            appVersion: "0.1.0-wave4",
            versionCode: 4,
            platform: "ios",
            deviceName: "iPhone Simulator",
            locale: "en",
            isDark: true,
            autoConnect: false,
            startDiscovery: false,
            useHostPrefs: false,
            demoMode: true
        ))
        defer {
            Task { _ = await runtime.stop() }
        }

        // 1. Read pending decision card from real Go corebridge demo snapshot
        let snap1 = await runtime.snapshot(scopes: ["rooms", "live", "room:room_acme"], roomId: "room_acme", runId: nil, sinceRev: 0)
        XCTAssertTrue(snap1.ok)
        let liveScope = try XCTUnwrap(snap1.decodeScope(LiveScopeDTO.self, forKey: "live"))
        let pending = try XCTUnwrap(liveScope.pendingDecisions.first)
        let decoded = pending.card.decodeTyped()
        XCTAssertEqual(decoded.kind, .runtimePermission)
        XCTAssertTrue(decoded.renderable)

        // 2. Submit real rooms.decideCard using DecisionSubmission wire payload
        let sub = try XCTUnwrap(
            DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: pending.card.version)
                .sanitizedFor(decoded: decoded, currentActorId: "act_alex")
        )
        let decideResp = await runtime.dispatch(
            type: "rooms.decideCard",
            payload: sub.toCoreBridgePayload(roomId: pending.roomId, decisionId: pending.card.decisionId)
        )
        XCTAssertTrue(decideResp.ok, "Expected real Go rooms.decideCard ok, got: \(decideResp.message ?? "nil")")

        // 3. Verify real Go snapshot cleared the pending decision and updated room timeline card
        let snap2 = await runtime.snapshot(scopes: ["live", "room:room_acme"], roomId: "room_acme", runId: nil, sinceRev: 0)
        let liveAfter = try XCTUnwrap(snap2.decodeScope(LiveScopeDTO.self, forKey: "live"))
        XCTAssertFalse(liveAfter.pendingDecisions.contains { $0.card.decisionId == pending.card.decisionId })

        let detailAfter = try XCTUnwrap(snap2.decodeScope(RoomDetailScopeDTO.self, forKey: "room:room_acme"))
        let decidedCard = detailAfter.messages.compactMap(\.card).first { $0.decisionId == pending.card.decisionId }
        XCTAssertEqual(decidedCard?.status, "decided")
        XCTAssertEqual(decidedCard?.outcome, "approved")

        // 4. Verify Go corebridge validation on Wave 4 surface actions (screenshot / mail / jury)
        let badShot = await runtime.dispatch(type: "decisions.screenshot", payload: .object([:]))
        XCTAssertFalse(badShot.ok)
        XCTAssertEqual(badShot.code, "INVALID_PAYLOAD")

        let badMail = await runtime.dispatch(type: "mail.send", payload: .object(["document_id": .string("doc_1")]))
        XCTAssertFalse(badMail.ok)
        XCTAssertEqual(badMail.code, "INVALID_PAYLOAD")

        let badJury = await runtime.dispatch(type: "rooms.juryDebate", payload: .object(["topic": .string(""), "personas": .array([])]))
        XCTAssertFalse(badJury.ok)
        XCTAssertEqual(badJury.code, "INVALID_PAYLOAD")

        // 5. Verify 1:1 C ABI buffer free accounting
        let diag = await runtime.diagnostics()
        XCTAssertEqual(diag.freedBufferCount, diag.dispatchCount + diag.snapshotCount)
        let rc = await runtime.stop()
        XCTAssertEqual(rc, 0)
    }

    @MainActor
    func testAppStoreOutboundDeliveryOutcomesAndNoAutoResendEndToEnd() async throws {
        let digest = "sha256:" + String(repeating: "c", count: 64)
        let mock = MockCoreBridge()
        let actorId = "act_acc_alex"
        let owner = ActorRefDTO(id: actorId, tenantId: "ten_studio", kind: "human", displayName: "Studio Mac")
        let card = DecisionCardDTO(
            cardType: "decision_requested",
            decisionId: "dec_out_live",
            kind: "connector_write",
            status: "pending",
            title: "Send launch update",
            version: 1,
            payloadDigest: digest,
            decisionOwner: owner,
            connectorWrite: .object([
                "kind": .string("message"),
                "app": .string("gmail"),
                "account": .string("alex@linger.dev"),
                "editable_body": .bool(true),
                "message": .object([
                    "format": .string("text"),
                    "to": .array([]),
                    "cc": .array([.string("ops@linger.dev")]),
                    "bcc": .array([]),
                    "subject": .string("CC-only rollout update"),
                    "body": .string("Ready for review."),
                ]),
            ])
        )
        let msg = MessageDTO(id: "m_out", tenantId: "ten_studio", roomId: "room_studio_1", card: card)
        await mock.setMessages([msg], forRoom: "room_studio_1")
        await mock.setPendingDecisions(
            [PendingDecisionDTO(roomId: "room_studio_1", roomName: "Studio Launch", messageId: "m_out", card: card)],
            forHost: "host_studio_mac"
        )
        await mock.setSimulatedConnectorDeliveryStatus("unknown")

        let store = LingerAppStore(
            bridge: mock,
            launchConfig: LaunchConfiguration(demoMode: false, initialLanguage: .en),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: StubBiometricAuthenticator(),
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )
        await store.ensureStarted(systemDark: false)
        await store.openRoom("room_studio_1")

        let sub = DecisionSubmission(
            decision: DecisionVerb.approve,
            expectedVersion: 1,
            editedBody: "Revised CC-only rollout update.",
            expectedDigest: digest,
            outbound: true
        )

        // 0. Fail-closed: when nativeCoreActive == false, outbound submit is blocked without dispatching.
        let blockedNonNative = await store.submitDecision(roomId: "room_studio_1", card: card, submission: sub)
        XCTAssertFalse(blockedNonNative.ok)
        let nonNativeDispatches = await mock.recordedActions().filter { $0 == "rooms.decideCard" }.count
        XCTAssertEqual(nonNativeDispatches, 0)

        // Enable simulated native core and refresh diagnostics.
        await mock.setSimulateNativeActive(true)
        await store.refreshAllScopes(scopes: ["core"])

        // 1. Stale PAYLOAD_DIGEST_MISMATCH must cancel the unlaunched attempt so user can retry after reload.
        await mock.setActionError("rooms.decideCard", code: "PAYLOAD_DIGEST_MISMATCH", message: "digest mismatch")
        let staleResp = await store.submitDecision(roomId: "room_studio_1", card: card, submission: sub)
        XCTAssertFalse(staleResp.ok)
        XCTAssertNil(store.outboundDeliveryTracker.outcomesByDecisionId["dec_out_live"])

        // 2. Real submit returning status="unknown" -> outcome recorded as .outcomeUnknown, attempt permanently locked.
        let first = await store.submitDecision(roomId: "room_studio_1", card: card, submission: sub)
        XCTAssertFalse(first.ok)
        XCTAssertEqual(store.outboundDeliveryTracker.outcomesByDecisionId["dec_out_live"], .outcomeUnknown)

        // 3. Second submit attempt of same outbound draft MUST be refused (no auto-resend!).
        let countBefore = await mock.recordedActions().filter { $0 == "rooms.decideCard" }.count
        let second = await store.submitDecision(roomId: "room_studio_1", card: card, submission: sub)
        XCTAssertFalse(second.ok)
        let countAfter = await mock.recordedActions().filter { $0 == "rooms.decideCard" }.count
        XCTAssertEqual(countAfter, countBefore, "Locked outbound attempt must NEVER resend rooms.decideCard")

        // 4. Delivered & Failed outcomes on distinct decision IDs.
        let digest2 = "sha256:" + String(repeating: "d", count: 64)
        let cardDelivered = DecisionCardDTO(
            cardType: "decision_requested",
            decisionId: "dec_out_delivered",
            kind: "connector_write",
            status: "pending",
            title: "Send BCC-only digest",
            version: 1,
            payloadDigest: digest2,
            decisionOwner: owner,
            connectorWrite: .object([
                "kind": .string("message"),
                "app": .string("gmail"),
                "account": .string("alex@linger.dev"),
                "message": .object([
                    "to": .array([]),
                    "cc": .array([]),
                    "bcc": .array([.string("audit@linger.dev")]),
                    "subject": .string("BCC-only notice"),
                    "body": .string("Logged."),
                ]),
            ])
        )
        let digest3 = "sha256:" + String(repeating: "e", count: 64)
        let cardFailed = DecisionCardDTO(
            cardType: "decision_requested",
            decisionId: "dec_out_failed",
            kind: "connector_write",
            status: "pending",
            title: "Send partner memo",
            version: 1,
            payloadDigest: digest3,
            decisionOwner: owner,
            connectorWrite: .object([
                "kind": .string("message"),
                "app": .string("gmail"),
                "account": .string("alex@linger.dev"),
                "message": .object([
                    "to": .array([.string("partner@example.com")]),
                    "subject": .string("Partner Memo"),
                    "body": .string("Hi"),
                ]),
            ])
        )
        await mock.setMessages([
            MessageDTO(id: "m_del", tenantId: "ten_studio", roomId: "room_studio_1", card: cardDelivered),
            MessageDTO(id: "m_fail", tenantId: "ten_studio", roomId: "room_studio_1", card: cardFailed),
        ], forRoom: "room_studio_1")
        await mock.setPendingDecisions([
            PendingDecisionDTO(roomId: "room_studio_1", roomName: "Studio Launch", messageId: "m_del", card: cardDelivered),
            PendingDecisionDTO(roomId: "room_studio_1", roomName: "Studio Launch", messageId: "m_fail", card: cardFailed),
        ], forHost: "host_studio_mac")
        await store.refreshAllScopes(scopes: ["core", "rooms", "live"])
        await store.refreshRoomDetail(roomId: "room_studio_1")

        await mock.setSimulatedConnectorDeliveryStatus("succeeded")
        let deliveredRes = await store.submitDecision(
            roomId: "room_studio_1",
            card: cardDelivered,
            submission: DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 1, expectedDigest: digest2, outbound: true)
        )
        XCTAssertTrue(deliveredRes.ok)
        XCTAssertEqual(store.outboundDeliveryTracker.outcomesByDecisionId["dec_out_delivered"], .delivered)

        await mock.setSimulatedConnectorDeliveryStatus("failed")
        let failedRes = await store.submitDecision(
            roomId: "room_studio_1",
            card: cardFailed,
            submission: DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 1, expectedDigest: digest3, outbound: true)
        )
        XCTAssertFalse(failedRes.ok)
        XCTAssertEqual(store.outboundDeliveryTracker.outcomesByDecisionId["dec_out_failed"], .failed)

        // 5. Supporting actions: settings.integrations.get & mail.{get,send,decline}
        let connections = await store.fetchExternalConnections()
        XCTAssertEqual(connections.count, 2)
        await store.openMailCanvas(documentId: "doc_mail_1")
        XCTAssertEqual(store.mailCanvasState?.status, "draft")
        await store.sendActiveMailCanvas()
        XCTAssertEqual(store.mailCanvasState?.status, "sent")
        await store.declineActiveMailCanvas()
        XCTAssertEqual(store.mailCanvasState?.status, "declined")
    }
}

private final class StubBiometricAuthenticator: BiometricAuthenticating, @unchecked Sendable {
    func availability() -> BiometricAvailability { .unavailable }
    func authenticate(reason: String, allowDevicePasscode: Bool) async -> BiometricAuthOutcome { .succeeded }
}

import Foundation
import LingerCoreBridge
import LingerDomain
import XCTest

final class Wave4OutboundDraftReviewTests: XCTestCase {
    private let validDigest = "sha256:" + String(repeating: "a", count: 64)
    private let owner = ActorRefDTO(id: "act_me", tenantId: "ten_1", kind: "human", displayName: "Alex")

    private func makeOutboundCard(
        to: [String] = [],
        cc: [String] = [],
        bcc: [String] = [],
        destination: String? = nil,
        body: String = "  original body  ",
        editableBody: Bool = true,
        digest: String? = nil,
        version: Int64 = 2,
        status: String = "pending",
        expiresAt: String? = nil
    ) -> DecisionCardDTO {
        var msgObj: [String: JSONValue] = [
            "format": .string("text"),
            "to": .array(to.map { .string($0) }),
            "cc": .array(cc.map { .string($0) }),
            "bcc": .array(bcc.map { .string($0) }),
            "subject": .string("Weekly Report"),
            "body": .string(body),
        ]
        if let destination {
            msgObj["destination"] = .string(destination)
        }
        return DecisionCardDTO(
            cardType: "decision_requested",
            decisionId: "dec_out_1",
            kind: "connector_write",
            status: status,
            title: "Send weekly email",
            version: version,
            payloadDigest: digest,
            decisionOwner: owner,
            expiresAt: expiresAt,
            connectorWrite: .object([
                "kind": .string("message"),
                "app": .string("gmail"),
                "account": .string("alex@linger.dev"),
                "editable_body": .bool(editableBody),
                "message": .object(msgObj),
            ])
        )
    }

    func testRecipientValidationAllowsToOnlyCcOnlyBccOnlyAndBlocksEmptyMalformedOrWrongActor() {
        let editSub = DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 2, editedBody: "  revised body  ")

        // 1. Non-empty To passes
        let toCard = makeOutboundCard(to: ["exec@example.invalid"], digest: validDigest)
        XCTAssertEqual(editSub.sanitizedFor(decoded: toCard.decodeTyped(), currentActorId: "act_me")?.outbound, true)

        // 2. CC-only passes (PR #1802 regression requirement)
        let ccOnlyCard = makeOutboundCard(cc: ["compliance@example.invalid"], digest: validDigest)
        XCTAssertEqual(editSub.sanitizedFor(decoded: ccOnlyCard.decodeTyped(), currentActorId: "act_me")?.outbound, true)
        XCTAssertNil(editSub.sanitizedFor(decoded: ccOnlyCard.decodeTyped(), currentActorId: "act_other"))

        // 3. BCC-only passes (PR #1802 regression requirement)
        let bccOnlyCard = makeOutboundCard(bcc: ["audit@example.invalid"], digest: validDigest)
        XCTAssertEqual(editSub.sanitizedFor(decoded: bccOnlyCard.decodeTyped(), currentActorId: "act_me")?.outbound, true)
        XCTAssertNil(editSub.sanitizedFor(decoded: bccOnlyCard.decodeTyped(), currentActorId: "act_other"))

        // 4. All three empty or whitespace-only -> blocked!
        let emptyCard = makeOutboundCard(to: ["  "], cc: [""], bcc: ["\t"], digest: validDigest)
        guard case .connectorWrite(let emptyPayload) = emptyCard.decodeTyped().payload else { return XCTFail() }
        XCTAssertEqual(
            OutboundRecipientValidator.validate(card: emptyCard, payload: emptyPayload, actorId: "act_me"),
            .missingRecipients
        )
        XCTAssertNil(editSub.sanitizedFor(decoded: emptyCard.decodeTyped(), currentActorId: "act_me"))

        // 5. Malformed email recipient format -> blocked!
        let malformedCard = makeOutboundCard(to: ["not-an-email"], cc: ["ok@linger.dev"], digest: validDigest)
        guard case .connectorWrite(let badPayload) = malformedCard.decodeTyped().payload else { return XCTFail() }
        XCTAssertEqual(
            OutboundRecipientValidator.validate(card: malformedCard, payload: badPayload, actorId: "act_me"),
            .invalidRecipientFormat(["not-an-email"])
        )
        XCTAssertNil(editSub.sanitizedFor(decoded: malformedCard.decodeTyped(), currentActorId: "act_me"))

        // 6. Wrong actor -> blocked!
        guard case .connectorWrite(let validPayload) = toCard.decodeTyped().payload else { return XCTFail() }
        XCTAssertEqual(
            OutboundRecipientValidator.validate(card: toCard, payload: validPayload, actorId: "act_intruder"),
            .unauthorizedActor
        )
        XCTAssertEqual(
            OutboundRecipientValidator.validate(card: toCard, payload: validPayload, actorId: ""),
            .unauthorizedActor
        )

        // 7. Display-name email format "Alex <alex@linger.dev>" parses validly
        XCTAssertTrue(OutboundRecipientValidator.isValidEmailAddress("Alex <alex@linger.dev>"))
        XCTAssertFalse(OutboundRecipientValidator.isValidEmailAddress("alex @linger.dev"))
        XCTAssertFalse(OutboundRecipientValidator.isValidEmailAddress("@linger.dev"))
    }

    func testEditedDraftPreservesWhitespaceBindsDigestAndDenyOmitsEdits() throws {
        let card = makeOutboundCard(to: ["person@example.invalid"], body: "  old  ", digest: validDigest)
        let decoded = card.decodeTyped()
        guard case .connectorWrite(let cw) = decoded.payload else { return XCTFail() }
        XCTAssertEqual(cw.message?.body, "  old  ")

        let revised = DecisionSubmission(
            decision: DecisionVerb.approve,
            expectedVersion: 2,
            editedBody: "  revised  ",
            editedCc: ["lead@example.invalid"]
        )
        let safe = try XCTUnwrap(revised.sanitizedFor(decoded: decoded, currentActorId: "act_me"))
        let wire = safe.toCoreBridgePayload(roomId: "r", decisionId: "dec_out_1")
        let req = try XCTUnwrap(wire.objectValue?["request"]?.objectValue)
        XCTAssertEqual(req["expected_payload_digest"]?.stringValue, validDigest)
        XCTAssertEqual(req["expected_version"]?.intValue, 2)
        XCTAssertEqual(req["edited_body"]?.stringValue, "  revised  ")
        XCTAssertEqual(req["edited_cc"]?.arrayValue?.compactMap(\.stringValue), ["lead@example.invalid"])

        // Changed payload digest rejects the previous revised submission
        let changedDigestCard = makeOutboundCard(to: ["person@example.invalid"], digest: "sha256:" + String(repeating: "b", count: 64))
        XCTAssertNil(safe.sanitizedFor(decoded: changedDigestCard.decodeTyped(), currentActorId: "act_me"))

        // Deny preserves original intent and never sends edited_body
        let deny = try XCTUnwrap(DecisionSubmission(decision: DecisionVerb.deny, expectedVersion: 2).sanitizedFor(decoded: decoded, currentActorId: "act_me"))
        let denyReq = try XCTUnwrap(deny.toCoreBridgePayload(roomId: "r", decisionId: "dec_out_1").objectValue?["request"]?.objectValue)
        XCTAssertNil(denyReq["edited_body"])
        XCTAssertEqual(denyReq["decision"]?.stringValue, DecisionVerb.deny)

        // Reject missing digest, invalid digest, expired, non-editable, remember=true, >20k chars, NUL byte
        XCTAssertNil(revised.sanitizedFor(decoded: makeOutboundCard(to: ["a@b.co"], digest: nil).decodeTyped(), currentActorId: "act_me"))
        XCTAssertNil(revised.sanitizedFor(decoded: makeOutboundCard(to: ["a@b.co"], digest: "bad").decodeTyped(), currentActorId: "act_me"))
        XCTAssertNil(revised.sanitizedFor(decoded: makeOutboundCard(to: ["a@b.co"], editableBody: false, digest: validDigest).decodeTyped(), currentActorId: "act_me"))
        XCTAssertNil(revised.sanitizedFor(decoded: makeOutboundCard(to: ["a@b.co"], digest: validDigest, expiresAt: "2020-01-01T00:00:00Z").decodeTyped(), currentActorId: "act_me"))
        XCTAssertNil(DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 2, remember: true, editedBody: "ok").sanitizedFor(decoded: decoded, currentActorId: "act_me"))
        XCTAssertNil(DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 2, editedBody: String(repeating: "a", count: 20_001)).sanitizedFor(decoded: decoded, currentActorId: "act_me"))
        XCTAssertNil(DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 2, editedBody: "bad\u{0000}text").sanitizedFor(decoded: decoded, currentActorId: "act_me"))
    }

    func testDeliveryOutcomeStateMachineAndNoAutoResendGuard() throws {
        // Authoritative connector receipt matching
        let okData = try CoreBridgeCodec.decoder.decode(
            JSONValue.self,
            from: Data(#"{"message":{"room_id":"r","card":{"card_type":"decision_requested","decision_id":"d","kind":"connector_write","status":"succeeded"}}}"#.utf8)
        )
        let okResp = ActionResponseDTO(ok: true, data: okData)
        XCTAssertEqual(OutboundDeliveryOutcome.from(status: okResp.connectorDeliveryStatus(roomId: "r", decisionId: "d")), .delivered)
        XCTAssertNil(okResp.connectorDeliveryStatus(roomId: "r", decisionId: "other"))
        XCTAssertNil(okResp.connectorDeliveryStatus(roomId: "other", decisionId: "d"))
        XCTAssertNil(ActionResponseDTO(ok: false, data: okData).connectorDeliveryStatus(roomId: "r", decisionId: "d"))

        let wrongKindData = try CoreBridgeCodec.decoder.decode(
            JSONValue.self,
            from: Data(#"{"message":{"room_id":"r","card":{"card_type":"decision_requested","decision_id":"d","kind":"question","status":"succeeded"}}}"#.utf8)
        )
        XCTAssertNil(ActionResponseDTO(ok: true, data: wrongKindData).connectorDeliveryStatus(roomId: "r", decisionId: "d"))

        // Three-state mapping (+ cancelled)
        XCTAssertEqual(OutboundDeliveryOutcome.from(status: "succeeded"), .delivered)
        XCTAssertEqual(OutboundDeliveryOutcome.from(status: "failed"), .failed)
        XCTAssertEqual(OutboundDeliveryOutcome.from(status: "denied"), .cancelled)
        XCTAssertEqual(OutboundDeliveryOutcome.from(status: "expired"), .cancelled)
        XCTAssertEqual(OutboundDeliveryOutcome.from(status: "approved"), .outcomeUnknown)
        XCTAssertEqual(OutboundDeliveryOutcome.from(status: "unknown"), .outcomeUnknown)
        XCTAssertEqual(OutboundDeliveryOutcome.from(status: nil), .outcomeUnknown)
        XCTAssertTrue(OutboundDeliveryOutcome.outcomeUnknown.blocksAutoResend)

        // OutboundAttempt validation & single-flight no-auto-resend lock
        let scope = WorkIdentityScopeKey(hostId: "h1", accountId: "acc1", tenantId: "ten_1", actorId: "act_me", demoMode: false, nativeCoreActive: true)
        let room = RoomListItemDTO(id: "r", tenantId: "ten_1", name: "Weekly")
        let card = makeOutboundCard(to: ["exec@linger.dev"], digest: validDigest)
        let safeSub = try XCTUnwrap(DecisionSubmission(decision: DecisionVerb.approve, expectedVersion: 2, editedBody: "edited").sanitizedFor(decoded: card.decodeTyped(), currentActorId: "act_me"))
        let detail = RoomDetailScopeDTO(roomId: "r", room: room, messages: [MessageDTO(id: "m1", tenantId: "ten_1", roomId: "r", card: card)])
        let attempt = OutboundAttempt(scope: scope, roomId: "r", decisionId: "dec_out_1", version: 2)

        XCTAssertTrue(attempt.isValid(currentScope: scope, biometricLocked: false, online: true, isConnected: true, rooms: [room], activeRoomDetail: detail, pendingDecisions: [], submission: safeSub))
        // Offline blocks outbound send!
        XCTAssertFalse(attempt.isValid(currentScope: scope, biometricLocked: false, online: false, isConnected: true, rooms: [room], activeRoomDetail: detail, pendingDecisions: [], submission: safeSub))
        // Biometric lock blocks outbound send!
        XCTAssertFalse(attempt.isValid(currentScope: scope, biometricLocked: true, online: true, isConnected: true, rooms: [room], activeRoomDetail: detail, pendingDecisions: [], submission: safeSub))
        // Host switch blocks outbound send!
        let otherHostScope = WorkIdentityScopeKey(hostId: "h2", accountId: "acc1", tenantId: "ten_1", actorId: "act_me", demoMode: false, nativeCoreActive: true)
        XCTAssertFalse(attempt.isValid(currentScope: otherHostScope, biometricLocked: false, online: true, isConnected: true, rooms: [room], activeRoomDetail: detail, pendingDecisions: [], submission: safeSub))
        // Stale copy in live scope with newer version blocks outbound send!
        let stalePending = PendingDecisionDTO(roomId: "r", roomName: "Weekly", messageId: "m1", card: makeOutboundCard(to: ["exec@linger.dev"], digest: validDigest, version: 3))
        XCTAssertFalse(attempt.isValid(currentScope: scope, biometricLocked: false, online: true, isConnected: true, rooms: [room], activeRoomDetail: detail, pendingDecisions: [stalePending], submission: safeSub))

        // Single-flight tracker prevents duplicate / automatic resend
        var tracker = OutboundDeliveryTracker()
        XCTAssertTrue(tracker.beginAttempt(attempt))
        XCTAssertFalse(tracker.beginAttempt(attempt), "Duplicate attempt for same outbound version must be refused")
        tracker.recordOutcome(.outcomeUnknown, forDecisionId: "dec_out_1")
        XCTAssertTrue(tracker.isAttemptLocked(attempt))
    }
}

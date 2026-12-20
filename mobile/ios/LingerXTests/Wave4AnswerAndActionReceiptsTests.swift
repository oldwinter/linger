import Foundation
import LingerCoreBridge
import LingerDomain
import XCTest

final class Wave4AnswerAndActionReceiptsTests: XCTestCase {
    func testAnswerReceiptDistinguishesSelfVsOtherResponderAndRetainsAllOriginalOptions() throws {
        let owner = ActorRefDTO(id: "act_me", tenantId: "ten_1", kind: "human", displayName: "Alex")
        let peer = ActorRefDTO(id: "act_maya", tenantId: "ten_1", kind: "human", displayName: "Maya Lin")

        let answeredCard = DecisionCardDTO(
            decisionId: "dec_q_1",
            kind: "question",
            status: "answered",
            title: "Select rollout checks",
            decisionOwner: owner,
            decidedBy: peer,
            answer: .object([
                "answers": .object([
                    "q_checks": .array([.string("a"), .string("b"), .string("c"), .string("custom_d")]),
                ]),
                "comment": .string("Run narrow width check too."),
            ]),
            question: .object([
                "questions": .array([
                    .object([
                        "id": .string("q_checks"),
                        "prompt": .string("Choose checks"),
                        "input": .string("multi_select"),
                        "options": .array([
                            .object(["id": .string("a"), "label": .string("First Check")]),
                            .object(["id": .string("b"), "label": .string("Second Check")]),
                            .object(["id": .string("c"), "label": .string("Third Check")]),
                            .object(["id": .string("u"), "label": .string("Unselected Check")]),
                        ]),
                    ]),
                ]),
            ])
        )

        // Viewer is Alex (decisionOwner), but Maya Lin answered -> own == false, responder == "Maya Lin"
        let peerReceipt = try XCTUnwrap(answeredCard.answerReceipt(viewerId: "act_me"))
        XCTAssertFalse(peerReceipt.own)
        XCTAssertEqual(peerReceipt.responder, "Maya Lin")
        XCTAssertEqual(peerReceipt.note, "Run narrow width check too.")
        let line = try XCTUnwrap(peerReceipt.lines.first)
        XCTAssertEqual(line.prompt, "Choose checks")
        XCTAssertTrue(line.isMultiSelect)
        XCTAssertEqual(line.values, ["First Check", "Second Check", "Third Check", "custom_d"])
        XCTAssertEqual(line.allOptions.count, 4)
        XCTAssertEqual(line.allOptions.filter(\.selected).count, 3)
        XCTAssertEqual(line.allOptions.first(where: { $0.id == "u" })?.selected, false)

        // Viewer is Maya Lin -> own == true
        let selfReceipt = try XCTUnwrap(answeredCard.answerReceipt(viewerId: "act_maya"))
        XCTAssertTrue(selfReceipt.own)

        // No recorded decidedBy -> own == false, responder == nil
        var unrecorded = answeredCard
        unrecorded.decidedBy = nil
        let unknownReceipt = try XCTUnwrap(unrecorded.answerReceipt(viewerId: "act_me"))
        XCTAssertFalse(unknownReceipt.own)
        XCTAssertNil(unknownReceipt.responder)

        // Pending or missing answer -> nil
        var pending = answeredCard
        pending.status = "pending"
        XCTAssertNil(pending.answerReceipt(viewerId: "act_me"))
        var missingAns = answeredCard
        missingAns.answer = nil
        XCTAssertNil(missingAns.answerReceipt(viewerId: "act_me"))
    }

    func testActionReceiptVisibilitySampleFoldingAndRepeatableSourceJump() {
        let collapsed = ActionReceiptSummary.collapseSamples(
            ["Weekly Summary", "Report.pdf", "  Weekly   Summary ", "Weekly Summary", "Notes.md", "Extra.txt"],
            maxSamples: 3
        )
        XCTAssertEqual(collapsed, ["Weekly Summary ×3", "Report.pdf", "Notes.md"])

        let egressReceipt = ActionReceiptSummary(
            id: "rec_1",
            deliveryOutcome: .delivered,
            headline: "Sent weekly summary",
            sources: [ActionReceiptSourceRef(label: "Summary", roomId: "room_weekly", messageId: "msg_2")],
            hasOffDeviceEgress: true
        )
        XCTAssertTrue(egressReceipt.isVisible(under: .always))
        XCTAssertTrue(egressReceipt.isVisible(under: .egressOnly))
        XCTAssertFalse(egressReceipt.isVisible(under: .hidden))

        let localOnlyReceipt = ActionReceiptSummary(
            id: "rec_2",
            deliveryOutcome: .delivered,
            headline: "Read local notes",
            hasOffDeviceEgress: false
        )
        XCTAssertTrue(localOnlyReceipt.isVisible(under: .always))
        XCTAssertFalse(localOnlyReceipt.isVisible(under: .egressOnly))
        XCTAssertFalse(localOnlyReceipt.isVisible(under: .hidden))

        // Repeatable jump to same source message via MessageFocusCoordinator
        var focus = MessageFocusCoordinator()
        let msg = MessageDTO(id: "msg_2", roomId: "room_weekly", rawMessage: "Summary")
        focus.requestFocus(roomId: "room_weekly", messageId: "msg_2")
        XCTAssertEqual(focus.consumeIfPending(roomId: "room_weekly", messages: [msg])?.messageId, "msg_2")
        XCTAssertNil(focus.consumeIfPending(roomId: "room_weekly", messages: [msg]))
        focus.requestFocus(roomId: "room_weekly", messageId: "msg_2")
        XCTAssertEqual(focus.consumeIfPending(roomId: "room_weekly", messages: [msg])?.messageId, "msg_2")
    }
}

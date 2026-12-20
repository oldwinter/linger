import Foundation
import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import XCTest

final class Wave3ChatTimelineAndScrollTests: XCTestCase {
    func testRepeatableFocusMessageAnchorJumpHandlesSameMessageIdTwice() {
        var coordinator = MessageFocusCoordinator()
        let messages = [
            MessageDTO(id: "m1", roomId: "r1", rawMessage: "First"),
            MessageDTO(id: "m2", roomId: "r1", rawMessage: "Target"),
            MessageDTO(id: "m3", roomId: "r1", rawMessage: "Latest"),
        ]

        // Jump 1 to m2
        let req1 = coordinator.requestFocus(roomId: "r1", messageId: "m2")
        let hit1 = coordinator.consumeIfPending(roomId: "r1", messages: messages)
        XCTAssertEqual(hit1?.index, 1)
        XCTAssertEqual(hit1?.messageId, "m2")
        XCTAssertEqual(coordinator.highlightedMessageId, "m2")

        // Same token must not re-fire redundantly
        XCTAssertNil(coordinator.consumeIfPending(roomId: "r1", messages: messages))

        // Repeat jump to the EXACT SAME messageId m2 must succeed with a fresh requestToken!
        let req2 = coordinator.requestFocus(roomId: "r1", messageId: "m2")
        XCTAssertGreaterThan(req2.requestToken, req1.requestToken)
        let hit2 = coordinator.consumeIfPending(roomId: "r1", messages: messages)
        XCTAssertEqual(hit2?.index, 1)
        XCTAssertEqual(hit2?.messageId, "m2")

        // MessageSource strict matching
        let room = RoomListItemDTO(id: "r1", tenantId: "ten_1", name: "Acme")
        let cardMsg = MessageDTO(
            id: "m_card",
            tenantId: "ten_1",
            roomId: "r1",
            card: DecisionCardDTO(decisionId: "dec_99", kind: "runtime_permission", title: "Approve")
        )
        let src = MessageSource(roomId: "r1", messageId: "m_card", tenantId: "ten_1", decisionId: "dec_99")
        XCTAssertTrue(src.matches(message: cardMsg, room: room))
        XCTAssertFalse(MessageSource(roomId: "r1", messageId: "m_card", decisionId: "dec_other").matches(message: cardMsg, room: room))
    }

    func testJumpToLatestHidesImmediatelyAtBottomAndAlwaysTargetsBottomAnchor() {
        var scroll = ChatScrollState()
        scroll.observeMessages(count: 10, appendedDelta: 0)

        // At bottom -> pill MUST be hidden
        XCTAssertTrue(scroll.isAtBottom)
        XCTAssertFalse(scroll.showsJumpToLatest)

        // User scrolls up -> pill appears; new messages increment unseen counter
        scroll.setAtBottom(false)
        XCTAssertTrue(scroll.showsJumpToLatest)
        scroll.observeMessages(count: 12, appendedDelta: 2)
        XCTAssertEqual(scroll.unseenBelowCount, 2)

        // Tap Jump-to-Latest -> strictly returns bottomAnchorID, resets unseen, immediately hides pill
        let targetId = scroll.jumpToLatest()
        XCTAssertEqual(targetId, ChatScrollState.bottomAnchorID)
        XCTAssertTrue(scroll.isAtBottom)
        XCTAssertFalse(scroll.showsJumpToLatest)
        XCTAssertEqual(scroll.unseenBelowCount, 0)

        // Manual scroll back to bottom also hides pill immediately
        scroll.setAtBottom(false)
        scroll.observeMessages(count: 13, appendedDelta: 1)
        XCTAssertTrue(scroll.showsJumpToLatest)
        scroll.setAtBottom(true)
        XCTAssertFalse(scroll.showsJumpToLatest)
        XCTAssertEqual(scroll.unseenBelowCount, 0)
    }

    func testMentionAndSkillCompletionLogic() {
        // Email address must NOT trigger @mention
        XCTAssertNil(MentionPickerLogic.findActiveMentionQuery(in: "email user@example.com"))
        let mQuery = MentionPickerLogic.findActiveMentionQuery(in: "Hello @sc")
        XCTAssertEqual(mQuery, AtMentionQuery(startIndex: 6, query: "sc"))

        let members = [
            ActorRefDTO(id: "a1", displayName: "Design Scout"),
            ActorRefDTO(id: "a2", displayName: "Scout"),
        ]
        let filteredM = MentionPickerLogic.filterMembers(members, query: "sc")
        XCTAssertEqual(filteredM.map(\.displayName), ["Scout", "Design Scout"])
        XCTAssertEqual(
            MentionPickerLogic.insertMention(into: "Hello @sc", displayName: "Scout", activeQuery: mQuery),
            "Hello @Scout "
        )

        // URL path must NOT trigger /skill
        XCTAssertNil(SkillPickerLogic.findActiveSlashQuery(in: "open https://lingerx.dev/docs"))
        let sQuery = SkillPickerLogic.findActiveSlashQuery(in: "please /week")
        XCTAssertEqual(sQuery, SlashSkillQuery(startIndex: 7, query: "week"))
        let skills = [
            SkillManifestDTO(skillId: "s1", name: "weekly-report", description: "Summary"),
            SkillManifestDTO(skillId: "s2", name: "audit", description: "Review"),
        ]
        let matched = SkillPickerLogic.filterSkills(skills, query: "week")
        XCTAssertEqual(matched.map(\.name), ["weekly-report"])
        XCTAssertEqual(
            SkillPickerLogic.insertSkill(into: "please /week", skill: matched[0], activeQuery: sQuery),
            "please /weekly-report "
        )
    }

    func testChatRoutineHardPrivacyRedlineInitialInstructionIsAlwaysEmpty() {
        let room = RoomListItemDTO(id: "room_1", tenantId: "ten_1", kind: "group", name: "Weekly")
        let agent = ActorRefDTO(id: "act_scout", tenantId: "ten_1", kind: "agent", displayName: "Scout")
        let human = ActorRefDTO(id: "act_alex", tenantId: "ten_1", kind: "human", displayName: "Alex")

        let helpfulAgentReply = MessageDTO(
            id: "m_reply",
            tenantId: "ten_1",
            roomId: "room_1",
            roomSeq: 4,
            author: agent,
            messageKind: "conversation",
            rawMessage: "Confidential revenue summary $12.4M"
        )
        let ownPlainMsg = MessageDTO(
            id: "m_own",
            tenantId: "ten_1",
            roomId: "room_1",
            roomSeq: 5,
            author: human,
            messageKind: "conversation",
            rawMessage: "My private note"
        )
        let ownWithDeliveredAttachment = MessageDTO(
            id: "m_att",
            tenantId: "ten_1",
            roomId: "room_1",
            roomSeq: 6,
            author: human,
            messageKind: "conversation",
            rawMessage: "",
            attachments: [MessageAttachmentDTO(documentId: "doc_secret", filename: "private-payroll.pdf")]
        )

        XCTAssertTrue(helpfulAgentReply.canStartRoutine(room: room, actorId: "act_alex"))
        XCTAssertFalse(ownPlainMsg.canStartRoutine(room: room, actorId: "act_alex"))
        XCTAssertTrue(ownWithDeliveredAttachment.canStartRoutine(room: room, actorId: "act_alex"))

        // HARD PRODUCT REDLINE: initial draft MUST be strictly empty (no copied message text, no filename)
        let draft = ChatRoutineDraft.empty(roomId: room.id)
        XCTAssertEqual(draft.roomId, "room_1")
        XCTAssertEqual(draft.name, "")
        XCTAssertEqual(draft.instruction, "")
        XCTAssertFalse(draft.instruction.contains("Confidential"))
        XCTAssertFalse(draft.instruction.contains("private-payroll.pdf"))
        XCTAssertFalse(draft.isValidForSubmission)
    }

    func testSingularMemberCopyAndSingleTimestampDividerRules() {
        XCTAssertEqual(formatMemberCountLabel(count: 1, language: .en), "1 member")
        XCTAssertEqual(formatMemberCountLabel(count: 4, language: .en), "4 members")
        XCTAssertNotEqual(formatMemberCountLabel(count: 1, language: .zhHans), "")

        let m1 = MessageDTO(id: "1", createdAt: "2026-12-20T07:00:00Z")
        let m2SameBlock = MessageDTO(id: "2", createdAt: "2026-12-20T07:03:00Z")
        let m3Later = MessageDTO(id: "3", createdAt: "2026-12-20T07:20:00Z")
        let now = TownTimestampFormatter.parseISO8601("2026-12-20T08:00:00Z")!

        XCTAssertTrue(shouldShowTimeDivider(index: 0, prev: nil, current: m1, justNowLabel: "Just now", now: now))
        XCTAssertFalse(shouldShowTimeDivider(index: 1, prev: m1, current: m2SameBlock, justNowLabel: "Just now", now: now))
        XCTAssertTrue(shouldShowTimeDivider(index: 2, prev: m2SameBlock, current: m3Later, justNowLabel: "Just now", now: now))
    }
}

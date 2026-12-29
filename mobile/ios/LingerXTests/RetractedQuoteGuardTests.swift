import Foundation
import LingerCoreBridge
import LingerDomain
@testable import LingerFeatures
import XCTest

final class RetractedQuoteGuardTests: XCTestCase {
    @MainActor
    private func makeStore(bridge: any CoreBridgeClient = MockCoreBridge()) -> LingerAppStore {
        LingerAppStore(
            bridge: bridge,
            launchConfig: LaunchConfiguration(demoMode: true),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: MockBiometricAuthenticator(),
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: InMemorySecretStore()
        )
    }

    func testCleanQuotePrefixesPreservesUserTextAndOrdinaryMarkdown() {
        let q1 = InlineQuoteProvenance(messageId: "msg_1", text: "> Alice:\n> Confidential alpha")
        let q2 = InlineQuoteProvenance(messageId: "msg_2", text: "> Bob:\n> Keep beta")

        let single = RetractedQuoteGuard.cleanQuotePrefixes(
            body: "\(q1.text)\n\nUser reply preserved",
            quotes: [q1],
            withdrawnIds: ["msg_1"]
        )
        XCTAssertTrue(single.stripped)
        XCTAssertEqual(single.body, "User reply preserved")
        XCTAssertTrue(single.keptQuotes.isEmpty)

        let stacked = RetractedQuoteGuard.cleanQuotePrefixes(
            body: "\(q1.text)\n\n\(q2.text)\n\nStacked reply",
            quotes: [q1, q2],
            withdrawnIds: ["msg_1"]
        )
        XCTAssertTrue(stacked.stripped)
        XCTAssertEqual(stacked.body, "\(q2.text)\n\nStacked reply")
        XCTAssertEqual(stacked.keptQuotes, [q2])

        let manual = "> Manual markdown quote\n\nUntouched"
        let untouched = RetractedQuoteGuard.cleanQuotePrefixes(
            body: manual,
            quotes: [q1],
            withdrawnIds: ["msg_1"]
        )
        XCTAssertFalse(untouched.stripped)
        XCTAssertEqual(untouched.body, manual)
        XCTAssertTrue(untouched.keptQuotes.isEmpty)
    }

    func testDetectWithdrawnRespectsPaginationWindowAndScrubsMessages() {
        let m1 = MessageDTO(id: "msg_1", roomId: "room_a", roomSeq: 1, rawMessage: "Paged out older")
        let m2 = MessageDTO(id: "msg_2", roomId: "room_a", roomSeq: 2, rawMessage: "Withdrawn message")
        let m3 = MessageDTO(
            id: "msg_3",
            roomId: "room_a",
            roomSeq: 3,
            rawMessage: "Reply referencing withdrawn",
            replyToMessageId: "msg_2"
        )

        let paged = RetractedQuoteGuard.detectWithdrawnMessageIds(
            previousMessages: [m1, m2, m3],
            nextMessages: [m3],
            nextHasMore: true,
            explicitRetractedIds: []
        )
        XCTAssertTrue(paged.isEmpty)

        let full = RetractedQuoteGuard.detectWithdrawnMessageIds(
            previousMessages: [m1, m2, m3],
            nextMessages: [m1, m3],
            nextHasMore: false,
            explicitRetractedIds: []
        )
        XCTAssertEqual(full, ["msg_2"])

        let scrubbed = RetractedQuoteGuard.scrubRoomMessages([m1, m2, m3], withdrawnIds: ["msg_2"])
        XCTAssertEqual(scrubbed.map(\.id), ["msg_1", "msg_3"])
        XCTAssertNil(scrubbed.last?.replyToMessageId)
    }

    func testMatchesWorkspaceEventEnforcesWorkspaceIsolation() {
        let event = RetractedMessageEventDTO(
            workspaceScope: "ws_a",
            workspaceGeneration: 7,
            roomId: "room_shared",
            messageIds: ["msg_1"],
            draftCleared: true
        )
        XCTAssertTrue(
            RetractedQuoteGuard.matchesWorkspaceEvent(
                event: event,
                currentScope: "ws_a",
                currentGeneration: 7,
                isDemoMode: false
            )
        )
        XCTAssertFalse(
            RetractedQuoteGuard.matchesWorkspaceEvent(
                event: event,
                currentScope: "ws_b",
                currentGeneration: 7,
                isDemoMode: false
            )
        )
        XCTAssertFalse(
            RetractedQuoteGuard.matchesWorkspaceEvent(
                event: event,
                currentScope: "ws_a",
                currentGeneration: 8,
                isDemoMode: false
            )
        )
    }

    @MainActor
    func testStoreStageReplyQuoteAndMessageRetractedEventScrubsAllSurfaces() {
        let store = makeStore()
        store.core.demoMode = true
        let workspace = WorkspaceLease()
        store.workspaceLease = workspace

        let roomId = "room_e19"
        let msgKeep = MessageDTO(
            id: "msg_keep",
            roomId: roomId,
            roomSeq: 1,
            author: ActorRefDTO(id: "act_1", displayName: "Alice"),
            rawMessage: "Visible message"
        )
        let msgSecret = MessageDTO(
            id: "msg_secret",
            roomId: roomId,
            roomSeq: 2,
            author: ActorRefDTO(id: "act_2", displayName: "Bob"),
            rawMessage: "Secret retracted line"
        )
        store.roomDetailsById[roomId] = RoomDetailScopeDTO(
            roomId: roomId,
            messages: [msgKeep, msgSecret]
        )
        store.pinnedMessageIdsByRoom[roomId] = ["msg_keep", "msg_secret"]
        store.roomInspectById[roomId] = RoomInspectDTO(
            roomId: roomId,
            pins: [msgKeep, msgSecret]
        )

        store.stageReplyQuote(roomId: roomId, message: msgSecret)
        let stagedDraft = store.draftText(for: roomId)
        XCTAssertTrue(stagedDraft.contains("Secret retracted line"))
        store.updateDraft(roomId: roomId, text: "\(stagedDraft)My clean comment")
        XCTAssertEqual(store.draftReplies[roomId]?.id, "msg_secret")
        XCTAssertEqual(store.inlineQuotesByRoom[roomId]?.first?.messageId, "msg_secret")

        let eventData: JSONValue = .object([
            "room_id": .string(roomId),
            "message_ids": .array([.string("msg_secret")]),
            "draft_cleared": .bool(true),
            "draft_text": .string("My clean comment"),
            "draft_reply_cleared": .bool(true),
            "pins_removed_count": .number(1),
            "timeline_removed_count": .number(1),
        ])
        store.handleMessageRetractedEvent(eventData)

        let cleanedDraft = store.draftText(for: roomId)
        XCTAssertEqual(cleanedDraft, "My clean comment")
        XCTAssertFalse(cleanedDraft.contains("Secret retracted line"))
        XCTAssertNil(store.draftReplies[roomId])
        XCTAssertNil(store.inlineQuotesByRoom[roomId])
        XCTAssertEqual(store.pinnedMessageIdsByRoom[roomId], ["msg_keep"])
        XCTAssertEqual(store.roomInspectById[roomId]?.pins.map(\.id), ["msg_keep"])
        XCTAssertEqual(store.roomDetailsById[roomId]?.messages.map(\.id), ["msg_keep"])
        XCTAssertEqual(store.retractedNoticesByRoom[roomId]?.kind, .draftQuoteCleared)

        store.dismissRetractedQuoteNotice(roomId: roomId)
        XCTAssertNil(store.retractedNoticesByRoom[roomId])
    }

    @MainActor
    func testStorePureQuoteSendAfterRetractionDoesNotLeakOrFail() async {
        let store = makeStore()
        store.core.demoMode = true
        let workspace = WorkspaceLease()
        store.workspaceLease = workspace

        let roomId = "room_e19_pure"
        let msgSecret = MessageDTO(
            id: "msg_gone",
            roomId: roomId,
            roomSeq: 1,
            author: ActorRefDTO(id: "act_2", displayName: "Bob"),
            rawMessage: "Pure secret quote"
        )
        store.roomDetailsById[roomId] = RoomDetailScopeDTO(roomId: roomId, messages: [msgSecret])
        store.stageReplyQuote(roomId: roomId, message: msgSecret)
        let quoteOnlyDraft = store.draftText(for: roomId)

        // Mark msg_gone retracted, then simulate a raced send with the stale quote-only text.
        store.retractedMessageIdsByRoom[roomId] = ["msg_gone"]
        await store.sendMessage(roomId: roomId, text: quoteOnlyDraft, replyToId: "msg_gone")

        let remainingDraft = store.draftText(for: roomId)
        XCTAssertEqual(remainingDraft, "")
        XCTAssertNil(store.draftReplies[roomId])
        XCTAssertEqual(store.retractedNoticesByRoom[roomId]?.kind, .draftQuoteCleared)
        let failedCount = store.roomDetail(for: roomId).messages.filter(\.sendFailed).count
        XCTAssertEqual(failedCount, 0)
    }

    @MainActor
    func testStoreIgnoresCrossWorkspaceRetractionEvent() {
        let store = makeStore()
        var coreB = CoreScopeDTO()
        coreB.demoMode = false
        coreB.phase = "connected"
        coreB.workspaceScope = "scope_workspace_b"
        coreB.workspaceGeneration = 2
        coreB.workspaceVerified = true
        store.core = coreB
        let leaseB = WorkspaceLease(scope: "scope_workspace_b", generation: 2)
        XCTAssertNotNil(leaseB)
        store.workspaceLease = leaseB
        XCTAssertNotNil(store.currentWorkspace)

        let roomId = "room_shared"
        let msg = MessageDTO(
            id: "msg_shared",
            roomId: roomId,
            roomSeq: 1,
            author: ActorRefDTO(id: "act_1", displayName: "Alice"),
            rawMessage: "Workspace B message"
        )
        store.roomDetailsById[roomId] = RoomDetailScopeDTO(roomId: roomId, messages: [msg])
        store.stageReplyQuote(roomId: roomId, message: msg)
        let beforeDraft = store.draftText(for: roomId)

        let staleWorkspaceAEvent: JSONValue = .object([
            "workspace_scope": .string("scope_workspace_a"),
            "workspace_generation": .number(1),
            "room_id": .string(roomId),
            "message_ids": .array([.string("msg_shared")]),
            "draft_cleared": .bool(true),
            "draft_text": .string(""),
            "draft_reply_cleared": .bool(true),
        ])
        store.handleMessageRetractedEvent(staleWorkspaceAEvent)

        XCTAssertEqual(store.draftText(for: roomId), beforeDraft)
        XCTAssertEqual(store.draftReplies[roomId]?.id, "msg_shared")
        XCTAssertEqual(store.roomDetailsById[roomId]?.messages.map(\.id), ["msg_shared"])
        XCTAssertNil(store.retractedNoticesByRoom[roomId])
    }
}

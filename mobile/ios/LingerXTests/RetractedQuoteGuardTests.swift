import Foundation
import LingerCoreBridge
import LingerDomain
@testable import LingerFeatures
import XCTest

private actor RetractedEventStreamBridge: CoreBridgeClient {
    private let base = MockCoreBridge()
    private let events = AsyncStream<EventEnvelopeDTO>.makeStream()

    func start(config: StartConfigDTO) async throws {
        try await base.start(config: config)
    }

    func dispatch(type: String, payload: JSONValue?, id: String?) async -> ActionResponseDTO {
        await base.dispatch(type: type, payload: payload, id: id)
    }

    func snapshot(scopes: [String], roomId: String?, runId: String?, sinceRev: UInt64) async -> SnapshotResponseDTO {
        await base.snapshot(scopes: scopes, roomId: roomId, runId: runId, sinceRev: sinceRev)
    }

    func dispatch(type: String, payload: JSONValue?, workspace: WorkspaceLease) async -> ActionResponseDTO {
        await base.dispatch(type: type, payload: payload, workspace: workspace)
    }

    func snapshot(scopes: [String], roomId: String?, workspace: WorkspaceLease) async -> SnapshotResponseDTO {
        await base.snapshot(scopes: scopes, roomId: roomId, workspace: workspace)
    }

    func stop() async -> Int32 {
        events.continuation.finish()
        return await base.stop()
    }

    func diagnostics() async -> CoreBridgeDiagnostics {
        await base.diagnostics()
    }

    func eventStream() async -> AsyncStream<EventEnvelopeDTO> {
        events.stream
    }

    func emit(_ envelope: EventEnvelopeDTO) {
        events.continuation.yield(envelope)
    }

    func finish() {
        events.continuation.finish()
    }
}

final class RetractedQuoteGuardTests: XCTestCase {
    @MainActor
    private func makeStore(
        bridge: any CoreBridgeClient = MockCoreBridge(),
        draftsSecretStore: any SecretStore = InMemorySecretStore(),
        demoMode: Bool = true
    ) -> LingerAppStore {
        LingerAppStore(
            bridge: bridge,
            launchConfig: LaunchConfiguration(demoMode: demoMode),
            modeStorage: InMemoryKeyValueStorage(),
            hadPriorCoreDataDirectory: false,
            lockAuthenticator: MockBiometricAuthenticator(),
            lockStorage: InMemoryKeyValueStorage(),
            draftsSecretStore: draftsSecretStore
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

    func testQuoteHardeningCRLFEditedBlockquoteReplyOnlyAndNegativeControl() {
        let quote = InlineQuoteProvenance(
            messageId: "msg_secret",
            text: "> Alice:\n> SECRET",
            sourceText: "> Alice:\n> SECRET"
        )

        XCTAssertEqual(RetractedQuoteGuard.normalizeQuoteNewlines("a\r\nb\rc\r\r\nd\n"), "a\nb\nc\n\nd\n")
        XCTAssertEqual(RetractedQuoteGuard.normalizeQuoteNewlines("plain\nline"), "plain\nline")
        let crlf = RetractedQuoteGuard.cleanQuotePrefixes(
            body: "> Alice:\r\n> SECRET\r\n\r\nKeep CRLF",
            quotes: [quote],
            withdrawnIds: ["msg_secret"]
        )
        XCTAssertTrue(crlf.stripped)
        XCTAssertEqual(crlf.body, "Keep CRLF")
        XCTAssertTrue(crlf.keptQuotes.isEmpty)

        // 2. Minor edit inside quoted blockquote retains provenance and strips on withdrawal.
        let editedDraft = "> Alice:\n> SECRET!\n\nKeep edited"
        let retained = RetractedQuoteGuard.filterActiveInlineQuotes(body: editedDraft, quotes: [quote])
        XCTAssertEqual(retained.count, 1)
        XCTAssertEqual(retained.first?.messageId, "msg_secret")
        XCTAssertEqual(retained.first?.sourceText, quote.sourceText)
        let cleanedEdited = RetractedQuoteGuard.cleanQuotePrefixes(
            body: editedDraft,
            quotes: retained,
            withdrawnIds: ["msg_secret"]
        )
        XCTAssertTrue(cleanedEdited.stripped)
        XCTAssertEqual(cleanedEdited.body, "Keep edited")

        let spacedDraft = "> Alice:\n> S E C R E T\n\nKeep"
        let spacedActive = RetractedQuoteGuard.filterActiveInlineQuotes(body: spacedDraft, quotes: [quote])
        XCTAssertEqual(spacedActive.count, 1)
        XCTAssertEqual(spacedActive.first?.messageId, "msg_secret")
        let cleanedSpaced = RetractedQuoteGuard.cleanQuotePrefixes(
            body: spacedDraft,
            quotes: [quote],
            withdrawnIds: ["msg_secret"]
        )
        XCTAssertTrue(cleanedSpaced.stripped)
        XCTAssertEqual(cleanedSpaced.body, "Keep")
        XCTAssertTrue(cleanedSpaced.keptQuotes.isEmpty)

        let unrelatedDraft = "> Alice:\n> Secretariat budget\n\nKeep"
        XCTAssertTrue(RetractedQuoteGuard.filterActiveInlineQuotes(body: unrelatedDraft, quotes: [quote]).isEmpty)
        let cleanedUnrelated = RetractedQuoteGuard.cleanQuotePrefixes(
            body: unrelatedDraft,
            quotes: [quote],
            withdrawnIds: ["msg_secret"]
        )
        XCTAssertFalse(cleanedUnrelated.stripped)
        XCTAssertEqual(cleanedUnrelated.body, unrelatedDraft)
        XCTAssertTrue(cleanedUnrelated.keptQuotes.isEmpty)

        let tokenMatch = RetractedQuoteGuard.cleanQuotePrefixes(
            body: "> Alice:\n> SECRET note\n\nKeep",
            quotes: [quote],
            withdrawnIds: ["msg_secret"]
        )
        XCTAssertTrue(tokenMatch.stripped)
        XCTAssertEqual(tokenMatch.body, "Keep")

        let typoMatch = RetractedQuoteGuard.cleanQuotePrefixes(
            body: "> Alice:\n> SECRE\n\nKeep",
            quotes: [quote],
            withdrawnIds: ["msg_secret"]
        )
        XCTAssertTrue(typoMatch.stripped)
        XCTAssertEqual(typoMatch.body, "Keep")

        let otherAuthor = "> Bob:\n> SECRET\n\nKeep"
        let mismatchAuthor = RetractedQuoteGuard.cleanQuotePrefixes(
            body: otherAuthor,
            quotes: [quote],
            withdrawnIds: ["msg_secret"]
        )
        XCTAssertFalse(mismatchAuthor.stripped)
        XCTAssertEqual(mismatchAuthor.body, otherAuthor)

        let shortQuote = InlineQuoteProvenance(messageId: "msg_short", text: "> A", sourceText: "> A")
        let shortOther = "> B\n\nKeep"
        let shortOtherRes = RetractedQuoteGuard.cleanQuotePrefixes(
            body: shortOther,
            quotes: [shortQuote],
            withdrawnIds: ["msg_short"]
        )
        XCTAssertFalse(shortOtherRes.stripped)
        XCTAssertEqual(shortOtherRes.body, shortOther)

        let shortExactRes = RetractedQuoteGuard.cleanQuotePrefixes(
            body: "> A!\n\nKeep",
            quotes: [shortQuote],
            withdrawnIds: ["msg_short"]
        )
        XCTAssertTrue(shortExactRes.stripped)
        XCTAssertEqual(shortExactRes.body, "Keep")

        let hugeBody = String(repeating: "a", count: 20_000)
        let hugeQuote = InlineQuoteProvenance(
            messageId: "msg_huge",
            text: "> Alice:\n> \(hugeBody)",
            sourceText: "> Alice:\n> \(hugeBody)"
        )
        let hugeEdited = "> Alice:\n> \(String(repeating: "a", count: 19_999))b\n\nKeep"
        let startHuge = Date()
        let hugeEditedRes = RetractedQuoteGuard.cleanQuotePrefixes(
            body: hugeEdited,
            quotes: [hugeQuote],
            withdrawnIds: ["msg_huge"]
        )
        XCTAssertLessThan(Date().timeIntervalSince(startHuge), 2.0)
        XCTAssertFalse(hugeEditedRes.stripped)
        XCTAssertEqual(hugeEditedRes.body, hugeEdited)

        let hugeExactRes = RetractedQuoteGuard.cleanQuotePrefixes(
            body: "\(hugeQuote.text)\n\nKeep",
            quotes: [hugeQuote],
            withdrawnIds: ["msg_huge"]
        )
        XCTAssertTrue(hugeExactRes.stripped)
        XCTAssertEqual(hugeExactRes.body, "Keep")

        // 3. Same-author second quote is not falsely stripped when first quote was manually deleted.
        let q1 = InlineQuoteProvenance(messageId: "msg_1", text: "> Alice:\n> First alpha")
        let q2 = InlineQuoteProvenance(messageId: "msg_2", text: "> Alice:\n> Second beta")
        let onlySecond = "> Alice:\n> Second beta\n\nKeep second"
        let keptSecond = RetractedQuoteGuard.cleanQuotePrefixes(
            body: onlySecond,
            quotes: [q1, q2],
            withdrawnIds: ["msg_1"]
        )
        XCTAssertFalse(keptSecond.stripped)
        XCTAssertEqual(keptSecond.body, onlySecond)
        XCTAssertEqual(keptSecond.keptQuotes.map(\.messageId), ["msg_2"])

        // 4. Reply-only metadata strips leading blockquote while preserving plain-text replies.
        let replyTarget = MessageDTO(
            id: "msg_secret",
            roomId: "room_1",
            roomSeq: 3,
            author: ActorRefDTO(id: "act_1", displayName: "Alice"),
            rawMessage: "SECRET"
        )
        let replyBlock = RetractedQuoteGuard.reconcileComposerState(
            draft: "> Alice:\r\n> SECRET\r\n\r\nKeep reply body",
            replyTarget: replyTarget,
            inlineQuotes: [],
            withdrawnIds: ["msg_secret"]
        )
        XCTAssertTrue(replyBlock.draftChanged)
        XCTAssertTrue(replyBlock.replyCleared)
        XCTAssertNil(replyBlock.nextReplyTarget)
        XCTAssertEqual(replyBlock.nextDraft, "Keep reply body")

        let replyPlain = RetractedQuoteGuard.reconcileComposerState(
            draft: "Plain reply without blockquote",
            replyTarget: replyTarget,
            inlineQuotes: [],
            withdrawnIds: ["msg_secret"]
        )
        XCTAssertFalse(replyPlain.draftChanged)
        XCTAssertTrue(replyPlain.replyCleared)
        XCTAssertEqual(replyPlain.nextDraft, "Plain reply without blockquote")

        // 5. Negative control: ordinary unprovenanced user Markdown stays 100% untouched.
        let manual = "> my own note\n\nKeep"
        let negative = RetractedQuoteGuard.reconcileComposerState(
            draft: manual,
            replyTarget: nil,
            inlineQuotes: [],
            withdrawnIds: ["msg_secret"]
        )
        XCTAssertFalse(negative.draftChanged)
        XCTAssertFalse(negative.replyCleared)
        XCTAssertEqual(negative.nextDraft, manual)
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
    func testPersistedDraftQuoteProvenanceStrippedAfterRelaunch() {
        let sharedSecretStore = InMemorySecretStore()
        let roomId = "room_relaunch_ios"

        // Session 1: stage quote + user text and flush to Keychain-backed store.
        let store1 = makeStore(draftsSecretStore: sharedSecretStore)
        store1.core.demoMode = true
        store1.workspaceLease = WorkspaceLease()
        let msgSecret = MessageDTO(
            id: "msg_secret",
            roomId: roomId,
            roomSeq: 1,
            author: ActorRefDTO(id: "act_2", displayName: "Bob"),
            rawMessage: "RELAUNCH_SECRET_IOS"
        )
        store1.stageReplyQuote(roomId: roomId, message: msgSecret)
        let staged = store1.draftText(for: roomId)
        store1.updateDraft(roomId: roomId, text: "\(staged)Keep after relaunch")
        store1.isolation.scopedDrafts.flush()

        // Session 2: fresh store with empty RAM sharing the same persisted secret store.
        let store2 = makeStore(draftsSecretStore: sharedSecretStore)
        store2.core.demoMode = true
        store2.workspaceLease = WorkspaceLease()
        XCTAssertNil(store2.draftReplies[roomId])
        XCTAssertNil(store2.inlineQuotesByRoom[roomId])
        let beforeRetract = store2.draftText(for: roomId)
        XCTAssertTrue(beforeRetract.contains("RELAUNCH_SECRET_IOS"))

        // Event does not supply draft_text; stripping must use persisted quote provenance.
        let eventData: JSONValue = .object([
            "room_id": .string(roomId),
            "message_ids": .array([.string("msg_secret")]),
        ])
        store2.handleMessageRetractedEvent(eventData)
        store2.isolation.scopedDrafts.flush()

        let cleaned = store2.draftText(for: roomId)
        XCTAssertEqual(cleaned, "Keep after relaunch")
        XCTAssertFalse(cleaned.contains("RELAUNCH_SECRET_IOS"))
        XCTAssertNil(store2.draftReplies[roomId])
        XCTAssertNil(store2.inlineQuotesByRoom[roomId])
        XCTAssertEqual(store2.retractedNoticesByRoom[roomId]?.kind, .draftQuoteCleared)

        // Session 3: verify persisted store has zero secret text and cleared quote metadata.
        let key = store2.draftStorageKey(for: roomId)
        let persistedCheck = ScopedDraftsStore(secretStore: sharedSecretStore, debounceMs: 0)
        XCTAssertEqual(persistedCheck.open(key: key), "Keep after relaunch")
        XCTAssertNil(persistedCheck.openQuoteMeta(key: key))
    }

    @MainActor
    func testCoreBridgeEventStreamDeliversMessageRetractedToStoreEndToEnd() async throws {
        let bridge = RetractedEventStreamBridge()
        let store = makeStore(bridge: bridge, demoMode: true)
        await store.ensureStarted(systemDark: false)
        addTeardownBlock { await bridge.finish() }

        let roomId = "room_stream_e19"
        let msgKeep = MessageDTO(
            id: "msg_keep",
            roomId: roomId,
            roomSeq: 1,
            author: ActorRefDTO(id: "act_1", displayName: "Alice"),
            rawMessage: "Visible keep message"
        )
        let msgSecret = MessageDTO(
            id: "msg_secret",
            roomId: roomId,
            roomSeq: 2,
            author: ActorRefDTO(id: "act_2", displayName: "Bob"),
            rawMessage: "STREAM_SECRET_LINE"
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
        let staged = store.draftText(for: roomId)
        store.updateDraft(roomId: roomId, text: "\(staged)Surviving stream comment")

        let envelope = EventEnvelopeDTO(
            type: "message.retracted",
            rev: 99,
            data: .object([
                "workspace_scope": .string(store.core.workspaceScope ?? ""),
                "workspace_generation": .integer(Int64(store.core.workspaceGeneration ?? 0)),
                "room_id": .string(roomId),
                "message_ids": .array([.string("msg_secret")]),
                "draft_cleared": .bool(true),
                "draft_text": .string("Surviving stream comment"),
                "draft_reply_cleared": .bool(true),
                "pins_removed_count": .number(1),
                "timeline_removed_count": .number(1),
            ])
        )
        await bridge.emit(envelope)

        for _ in 0 ..< 200 {
            if store.retractedNoticesByRoom[roomId] != nil {
                break
            }
            try await Task.sleep(for: .milliseconds(10))
        }

        let cleanedDraft = store.draftText(for: roomId)
        let remainingIds = store.roomDetailsById[roomId]?.messages.map(\.id) ?? []
        let remainingPinIds = store.pinnedMessageIdsByRoom[roomId] ?? []
        let remainingInspectPinIds = store.roomInspectById[roomId]?.pins.map(\.id) ?? []
        let noticeKind = store.retractedNoticesByRoom[roomId]?.kind
        XCTAssertEqual(cleanedDraft, "Surviving stream comment")
        XCTAssertFalse(cleanedDraft.contains("STREAM_SECRET_LINE"))
        XCTAssertNil(store.draftReplies[roomId])
        XCTAssertNil(store.inlineQuotesByRoom[roomId])
        XCTAssertEqual(remainingIds, ["msg_keep"])
        XCTAssertEqual(remainingPinIds, ["msg_keep"])
        XCTAssertEqual(remainingInspectPinIds, ["msg_keep"])
        XCTAssertEqual(noticeKind, .draftQuoteCleared)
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

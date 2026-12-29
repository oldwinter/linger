package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RetractedQuoteGuardTest {

    @Test
    fun cleanQuotePrefixesPreservesUserTextAndOrdinaryMarkdown() {
        val quote1 = InlineQuoteProvenance(messageId = "msg_1", text = "> Alice:\n> Confidential alpha")
        val quote2 = InlineQuoteProvenance(messageId = "msg_2", text = "> Bob:\n> Surviving beta")

        val single = RetractedQuoteGuard.cleanQuotePrefixes(
            body = "${quote1.text}\n\nKeep my own draft",
            quotes = listOf(quote1),
            withdrawnIds = setOf("msg_1"),
        )
        assertTrue(single.stripped)
        assertEquals("Keep my own draft", single.body)
        assertTrue(single.keptQuotes.isEmpty())

        val stacked = RetractedQuoteGuard.cleanQuotePrefixes(
            body = "${quote1.text}\n\n${quote2.text}\n\nCombined reply",
            quotes = listOf(quote1, quote2),
            withdrawnIds = setOf("msg_1"),
        )
        assertTrue(stacked.stripped)
        assertEquals("${quote2.text}\n\nCombined reply", stacked.body)
        assertEquals(listOf(quote2), stacked.keptQuotes)

        val manualMarkdown = "> User-written blockquote\n\nUntouched"
        val untouched = RetractedQuoteGuard.cleanQuotePrefixes(
            body = manualMarkdown,
            quotes = listOf(quote1),
            withdrawnIds = setOf("msg_1"),
        )
        assertFalse(untouched.stripped)
        assertEquals(manualMarkdown, untouched.body)
        assertTrue(untouched.keptQuotes.isEmpty())
    }

    @Test
    fun reconcileComposerStateClearsReplyBannerAndPureQuoteDraft() {
        val msg = MessageDto(
            id = "msg_secret",
            roomId = "room_1",
            roomSeq = 5L,
            author = ActorRefDto(id = "act_1", displayName = "Alice"),
            rawMessage = "Original secret line",
        )
        val target = RetractedQuoteGuard.buildReplyQuoteTarget(msg)
        val draft = RetractedQuoteGuard.prependQuoteToDraft("My follow-up", target.quoteText)
        val quotes = listOf(InlineQuoteProvenance(messageId = msg.id, text = target.quoteText))

        val result = RetractedQuoteGuard.reconcileComposerState(
            draft = draft,
            replyTarget = target,
            inlineQuotes = quotes,
            withdrawnIds = setOf("msg_secret"),
        )
        assertTrue(result.draftChanged)
        assertTrue(result.replyCleared)
        assertNull(result.nextReplyTarget)
        assertEquals("My follow-up", result.nextDraft)
        assertTrue(result.nextInlineQuotes.isEmpty())

        val pureQuote = RetractedQuoteGuard.reconcileComposerState(
            draft = target.quoteText,
            replyTarget = target,
            inlineQuotes = quotes,
            withdrawnIds = setOf("msg_secret"),
        )
        assertTrue(pureQuote.draftChanged)
        assertTrue(pureQuote.replyCleared)
        assertEquals("", pureQuote.nextDraft)
    }

    @Test
    fun detectWithdrawnMessageIdsRespectsPaginationWindowAndScrubsTimeline() {
        val m1 = MessageDto(id = "msg_1", roomId = "room_a", roomSeq = 1L, rawMessage = "Older paged out")
        val m2 = MessageDto(id = "msg_2", roomId = "room_a", roomSeq = 2L, rawMessage = "Withdrawn middle")
        val m3 = MessageDto(
            id = "msg_3",
            roomId = "room_a",
            roomSeq = 3L,
            rawMessage = "Reply to withdrawn",
            replyToMessageId = "msg_2",
        )

        // Paginated page (hasMore=true, minSeq=2) must NOT treat seq 1 as withdrawn.
        val paged = RetractedQuoteGuard.detectWithdrawnMessageIds(
            previousMessages = listOf(m1, m2, m3),
            nextMessages = listOf(m3),
            nextHasMore = true,
            explicitRetractedIds = emptySet(),
        )
        assertEquals(emptySet<String>(), paged)

        // Full page (hasMore=false) detects msg_2 as withdrawn within [0..3].
        val full = RetractedQuoteGuard.detectWithdrawnMessageIds(
            previousMessages = listOf(m1, m2, m3),
            nextMessages = listOf(m1, m3),
            nextHasMore = false,
            explicitRetractedIds = emptySet(),
        )
        assertEquals(setOf("msg_2"), full)

        // Scrubbing removes msg_2 and clears m3.replyToMessageId pointing to msg_2.
        val scrubbed = RetractedQuoteGuard.scrubRoomMessages(listOf(m1, m2, m3), setOf("msg_2"))
        assertEquals(listOf("msg_1", "msg_3"), scrubbed.map { it.id })
        assertNull(scrubbed.last().replyToMessageId)
    }

    @Test
    fun matchesWorkspaceEventEnforcesCrossWorkspaceIsolation() {
        val eventA = RetractedMessageEventDto(
            workspaceScope = "scope_workspace_a",
            workspaceGeneration = 4uL,
            roomId = "room_shared",
            messageIds = listOf("msg_1"),
            draftCleared = true,
        )
        assertTrue(
            RetractedQuoteGuard.matchesWorkspaceEvent(
                event = eventA,
                currentScope = "scope_workspace_a",
                currentGeneration = 4uL,
                isDemoMode = false,
            ),
        )
        assertFalse(
            RetractedQuoteGuard.matchesWorkspaceEvent(
                event = eventA,
                currentScope = "scope_workspace_b",
                currentGeneration = 4uL,
                isDemoMode = false,
            ),
        )
        assertFalse(
            RetractedQuoteGuard.matchesWorkspaceEvent(
                event = eventA,
                currentScope = "scope_workspace_a",
                currentGeneration = 5uL,
                isDemoMode = false,
            ),
        )
    }

    @Test
    fun resolveNoticeKindPrioritizesOutboxDropThenOutboxClearThenDraftClear() {
        val dropped = RetractedMessageEventDto(
            roomId = "room_1",
            draftCleared = true,
            outboxUpdatedCount = 1,
            outboxDroppedCount = 1,
        )
        assertEquals(
            RetractedQuoteNoticeKind.OUTBOX_ITEM_DROPPED,
            RetractedQuoteGuard.resolveNoticeKind(dropped, localDraftChanged = true, localReplyCleared = true),
        )
        val updated = RetractedMessageEventDto(
            roomId = "room_1",
            outboxUpdatedCount = 1,
        )
        assertEquals(
            RetractedQuoteNoticeKind.OUTBOX_QUOTE_CLEARED,
            RetractedQuoteGuard.resolveNoticeKind(updated, localDraftChanged = false, localReplyCleared = false),
        )
        assertEquals(
            RetractedQuoteNoticeKind.DRAFT_QUOTE_CLEARED,
            RetractedQuoteGuard.resolveNoticeKind(null, localDraftChanged = false, localReplyCleared = true),
        )
        assertNull(
            RetractedQuoteGuard.resolveNoticeKind(null, localDraftChanged = false, localReplyCleared = false),
        )
    }

    @Test
    fun chatActionsControllerScrubsRetractedPinsSynchronously() = runBlocking {
        val scope = CoroutineScope(Job() + Dispatchers.Unconfined)
        val fakeGateway = object : ChatActionsGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonObject): ActionResponseDto {
                if (type == "rooms.listPins") {
                    return ActionResponseDto(
                        ok = true,
                        data = buildJsonObject {
                            put("room_id", "room_1")
                            put(
                                "messages",
                                buildJsonArray {
                                    add(buildJsonObject { put("id", "msg_keep") })
                                    add(buildJsonObject { put("id", "msg_retracted") })
                                },
                            )
                        },
                    )
                }
                return ActionResponseDto(ok = true)
            }
        }
        val controller = ChatActionsController(
            scope = scope,
            isNativeCoreActive = { true },
            refreshScopes = {},
            gatewayProvider = { fakeGateway },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )
        controller.loadPins("room_1")
        assertTrue(controller.uiState.value.isPinned("room_1", "msg_keep"))
        assertTrue(controller.uiState.value.isPinned("room_1", "msg_retracted"))

        controller.scrubRetractedPins("room_1", setOf("msg_retracted"))
        assertTrue(controller.uiState.value.isPinned("room_1", "msg_keep"))
        assertFalse(controller.uiState.value.isPinned("room_1", "msg_retracted"))
    }

    @Test
    fun roomAdminControllerScrubsRetractedInspectorPins() = runBlocking {
        val scope = CoroutineScope(Job() + Dispatchers.Unconfined)
        val state = LingerUiState(nativeCoreActive = true)
        val controller = RoomAdminController(
            scope = scope,
            currentState = { state },
            updateState = {},
            refresh = {},
            showToast = { _, _, _, _ -> },
            strings = { "" },
            dispatch = { type, _ ->
                if (type == "rooms.inspect") {
                    ActionResponseDto(
                        ok = true,
                        data = buildJsonObject {
                            put("room_id", "room_1")
                            put(
                                "pins",
                                buildJsonArray {
                                    add(buildJsonObject { put("id", "msg_keep"); put("raw_message", "Keep") })
                                    add(buildJsonObject { put("id", "msg_secret"); put("raw_message", "Secret") })
                                },
                            )
                        },
                    )
                } else {
                    ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )
        controller.loadInspector("room_1")
        assertEquals(listOf("msg_keep", "msg_secret"), controller.inspector.value.inspect?.pins?.map { it.id })

        controller.scrubRetractedPins("room_1", setOf("msg_secret"))
        assertEquals(listOf("msg_keep"), controller.inspector.value.inspect?.pins?.map { it.id })
    }
}

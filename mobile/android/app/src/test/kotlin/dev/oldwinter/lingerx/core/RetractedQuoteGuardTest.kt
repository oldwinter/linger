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

    @Test
    fun quoteHardeningHandlesCrlfEditedBlockquoteReplyOnlyAndNegativeControl() {
        val quote = InlineQuoteProvenance(
            messageId = "msg_secret",
            text = "> Alice:\n> SECRET",
            sourceText = "> Alice:\n> SECRET",
        )

        // 1. CRLF conversion still strips cleanly.
        val crlf = RetractedQuoteGuard.cleanQuotePrefixes(
            body = "> Alice:\r\n> SECRET\r\n\r\nKeep CRLF",
            quotes = listOf(quote),
            withdrawnIds = setOf("msg_secret"),
        )
        assertTrue(crlf.stripped)
        assertEquals("Keep CRLF", crlf.body)
        assertTrue(crlf.keptQuotes.isEmpty())

        // 2. Minor edit inside quoted blockquote retains provenance and strips on withdrawal.
        val editedDraft = "> Alice:\n> SECRET!\n\nKeep edited"
        val retained = RetractedQuoteGuard.filterActiveInlineQuotes(editedDraft, listOf(quote))
        assertEquals(1, retained.size)
        assertEquals("msg_secret", retained.first().messageId)
        assertEquals(quote.sourceText, retained.first().sourceText)
        val cleanedEdited = RetractedQuoteGuard.cleanQuotePrefixes(
            body = editedDraft,
            quotes = retained,
            withdrawnIds = setOf("msg_secret"),
        )
        assertTrue(cleanedEdited.stripped)
        assertEquals("Keep edited", cleanedEdited.body)

        val spacedDraft = "> Alice:\n> S E C R E T\n\nKeep"
        val spacedActive = RetractedQuoteGuard.filterActiveInlineQuotes(spacedDraft, listOf(quote))
        assertEquals(1, spacedActive.size)
        assertEquals("msg_secret", spacedActive.first().messageId)
        val cleanedSpaced = RetractedQuoteGuard.cleanQuotePrefixes(
            body = spacedDraft,
            quotes = listOf(quote),
            withdrawnIds = setOf("msg_secret"),
        )
        assertTrue(cleanedSpaced.stripped)
        assertEquals("Keep", cleanedSpaced.body)
        assertTrue(cleanedSpaced.keptQuotes.isEmpty())

        val unrelatedDraft = "> Alice:\n> Secretariat budget\n\nKeep"
        assertTrue(RetractedQuoteGuard.filterActiveInlineQuotes(unrelatedDraft, listOf(quote)).isEmpty())
        val cleanedUnrelated = RetractedQuoteGuard.cleanQuotePrefixes(
            body = unrelatedDraft,
            quotes = listOf(quote),
            withdrawnIds = setOf("msg_secret"),
        )
        assertFalse(cleanedUnrelated.stripped)
        assertEquals(unrelatedDraft, cleanedUnrelated.body)
        assertTrue(cleanedUnrelated.keptQuotes.isEmpty())

        val tokenMatch = RetractedQuoteGuard.cleanQuotePrefixes(
            body = "> Alice:\n> SECRET note\n\nKeep",
            quotes = listOf(quote),
            withdrawnIds = setOf("msg_secret"),
        )
        assertTrue(tokenMatch.stripped)
        assertEquals("Keep", tokenMatch.body)

        val typoMatch = RetractedQuoteGuard.cleanQuotePrefixes(
            body = "> Alice:\n> SECRE\n\nKeep",
            quotes = listOf(quote),
            withdrawnIds = setOf("msg_secret"),
        )
        assertTrue(typoMatch.stripped)
        assertEquals("Keep", typoMatch.body)

        val otherAuthor = "> Bob:\n> SECRET\n\nKeep"
        val mismatchAuthor = RetractedQuoteGuard.cleanQuotePrefixes(
            body = otherAuthor,
            quotes = listOf(quote),
            withdrawnIds = setOf("msg_secret"),
        )
        assertFalse(mismatchAuthor.stripped)
        assertEquals(otherAuthor, mismatchAuthor.body)

        val shortQuote = InlineQuoteProvenance(messageId = "msg_short", text = "> A", sourceText = "> A")
        val shortOther = "> B\n\nKeep"
        val shortOtherRes = RetractedQuoteGuard.cleanQuotePrefixes(
            body = shortOther,
            quotes = listOf(shortQuote),
            withdrawnIds = setOf("msg_short"),
        )
        assertFalse(shortOtherRes.stripped)
        assertEquals(shortOther, shortOtherRes.body)

        val shortExactRes = RetractedQuoteGuard.cleanQuotePrefixes(
            body = "> A!\n\nKeep",
            quotes = listOf(shortQuote),
            withdrawnIds = setOf("msg_short"),
        )
        assertTrue(shortExactRes.stripped)
        assertEquals("Keep", shortExactRes.body)

        val hugeBody = "a".repeat(20_000)
        val hugeQuote = InlineQuoteProvenance(
            messageId = "msg_huge",
            text = "> Alice:\n> $hugeBody",
            sourceText = "> Alice:\n> $hugeBody",
        )
        val hugeEdited = "> Alice:\n> ${"a".repeat(19_999)}b\n\nKeep"
        val startNs = System.nanoTime()
        val hugeEditedRes = RetractedQuoteGuard.cleanQuotePrefixes(
            body = hugeEdited,
            quotes = listOf(hugeQuote),
            withdrawnIds = setOf("msg_huge"),
        )
        val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
        assertTrue("oversized fuzzy guard should complete quickly, took ${elapsedMs}ms", elapsedMs < 2_000L)
        assertFalse(hugeEditedRes.stripped)
        assertEquals(hugeEdited, hugeEditedRes.body)

        val hugeExactRes = RetractedQuoteGuard.cleanQuotePrefixes(
            body = "${hugeQuote.text}\n\nKeep",
            quotes = listOf(hugeQuote),
            withdrawnIds = setOf("msg_huge"),
        )
        assertTrue(hugeExactRes.stripped)
        assertEquals("Keep", hugeExactRes.body)

        // 3. Same-author second quote is not falsely stripped when first quote was manually deleted.
        val q1 = InlineQuoteProvenance(messageId = "msg_1", text = "> Alice:\n> First alpha")
        val q2 = InlineQuoteProvenance(messageId = "msg_2", text = "> Alice:\n> Second beta")
        val onlySecond = "> Alice:\n> Second beta\n\nKeep second"
        val keptSecond = RetractedQuoteGuard.cleanQuotePrefixes(onlySecond, listOf(q1, q2), setOf("msg_1"))
        assertFalse(keptSecond.stripped)
        assertEquals(onlySecond, keptSecond.body)
        assertEquals(listOf("msg_2"), keptSecond.keptQuotes.map { it.messageId })

        // 4. Reply-only metadata strips leading blockquote while preserving plain-text replies.
        val replyTarget = ComposerReplyQuoteTarget(
            messageId = "msg_secret",
            authorName = "Alice",
            previewText = "SECRET",
            quoteText = "> Alice:\n> SECRET",
        )
        val replyBlock = RetractedQuoteGuard.reconcileComposerState(
            draft = "> Alice:\r\n> SECRET\r\n\r\nKeep reply body",
            replyTarget = replyTarget,
            inlineQuotes = emptyList(),
            withdrawnIds = setOf("msg_secret"),
        )
        assertTrue(replyBlock.draftChanged)
        assertTrue(replyBlock.replyCleared)
        assertNull(replyBlock.nextReplyTarget)
        assertEquals("Keep reply body", replyBlock.nextDraft)

        val replyPlain = RetractedQuoteGuard.reconcileComposerState(
            draft = "Plain reply without quote",
            replyTarget = replyTarget,
            inlineQuotes = emptyList(),
            withdrawnIds = setOf("msg_secret"),
        )
        assertFalse(replyPlain.draftChanged)
        assertTrue(replyPlain.replyCleared)
        assertEquals("Plain reply without quote", replyPlain.nextDraft)

        // 5. Negative control: ordinary unprovenanced user Markdown stays 100% untouched.
        val manual = "> my own note\n\nKeep"
        val negative = RetractedQuoteGuard.reconcileComposerState(
            draft = manual,
            replyTarget = null,
            inlineQuotes = emptyList(),
            withdrawnIds = setOf("msg_secret"),
        )
        assertFalse(negative.draftChanged)
        assertFalse(negative.replyCleared)
        assertEquals(manual, negative.nextDraft)
    }

    @Test
    fun scopedDraftsPersistsQuoteProvenanceAcrossRelaunchAndStripsOnRetract() = runBlocking {
        val backing = LinkedHashMap<String, String>()
        val scope = CoroutineScope(Job() + Dispatchers.Unconfined)
        val key = draftKey(target = "host_1", roomId = "room_relaunch", hostId = "h1")
        val msg = MessageDto(
            id = "msg_secret",
            roomId = "room_relaunch",
            roomSeq = 4L,
            author = ActorRefDto(id = "act_1", displayName = "Alice"),
            rawMessage = "RELAUNCH_SECRET_ANDROID",
        )
        val target = RetractedQuoteGuard.buildReplyQuoteTarget(msg)
        val quote = InlineQuoteProvenance(
            messageId = msg.id,
            text = target.quoteText,
            sourceText = target.quoteText,
        )

        // Session 1: persist draft text + quote provenance.
        val session1 = ScopedDrafts(
            scope = scope,
            read = { k -> backing[k] },
            write = { k, v -> if (v.isEmpty()) backing.remove(k) else backing[k] = v },
            io = Dispatchers.Unconfined,
            debounceMs = 0L,
            deletePrefix = { p -> backing.keys.removeAll { it.startsWith(p) } },
            clearStorage = { backing.clear() },
        )
        session1.edit(key, "${target.quoteText}\n\nKeep after relaunch")
        session1.editQuoteMeta(
            key,
            PersistedDraftQuoteMeta(
                replyTarget = target.toPersisted(),
                replyToId = target.messageId,
                inlineQuotes = listOf(quote),
            ),
        )
        session1.clearMemory()

        // Session 2: brand new ScopedDrafts with empty RAM reads persisted text + quote meta.
        val session2 = ScopedDrafts(
            scope = scope,
            read = { k -> backing[k] },
            write = { k, v -> if (v.isEmpty()) backing.remove(k) else backing[k] = v },
            io = Dispatchers.Unconfined,
            debounceMs = 0L,
            deletePrefix = { p -> backing.keys.removeAll { it.startsWith(p) } },
            clearStorage = { backing.clear() },
        )
        val restoredDraft = session2.readDraftSync(key)
        val restoredMeta = session2.readQuoteMeta(key)
        assertTrue(restoredDraft.contains("RELAUNCH_SECRET_ANDROID"))
        assertEquals("msg_secret", restoredMeta?.effectiveReplyToId())
        assertEquals(1, restoredMeta?.inlineQuotes?.size)

        val reconciled = RetractedQuoteGuard.reconcileComposerState(
            draft = restoredDraft,
            replyTarget = restoredMeta?.replyTarget?.toComposerTarget(),
            inlineQuotes = restoredMeta?.inlineQuotes.orEmpty(),
            withdrawnIds = setOf("msg_secret"),
            fallbackReplyToId = restoredMeta?.effectiveReplyToId().orEmpty(),
        )
        assertTrue(reconciled.draftChanged)
        assertTrue(reconciled.replyCleared)
        assertEquals("Keep after relaunch", reconciled.nextDraft)
        assertNull(reconciled.nextReplyTarget)
        assertTrue(reconciled.nextInlineQuotes.isEmpty())

        session2.edit(key, reconciled.nextDraft)
        session2.editQuoteMeta(key, null)
        assertEquals("Keep after relaunch", backing[key])
        assertNull(backing["$key.qmeta"])
    }
}

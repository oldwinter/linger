package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GraphiteFlowsTest {
    private val room = RoomListItemDto(id = "r", tenantId = "t")
    private val human = MessageCardActorRefDto(id = "me", kind = "human")
    private val message = MessageDto(
        id = "m", roomId = room.id, tenantId = room.tenantId, roomSeq = 1,
        author = ActorRefDto(id = "agent"), rawMessage = "private text",
    )
    private val scope = CoreScopeDto(
        activeHost = HostProfileDto(id = "host", tenantId = "t", accountId = "account"),
        tenantId = "t", phase = "connected",
        identity = CurrentIdentityDto(listOf(ActorDto("me", "t")), AccountRefDto("account")),
    )
    private val state = LingerUiState(
        nativeCoreActive = true, core = scope, roomsScope = RoomsScopeDto(rooms = listOf(room)),
    )
    private val digest = "sha256:" + "a".repeat(64)
    private val card = DecisionCardDto(
        decisionId = "d", kind = "connector_write", version = 2, payloadDigest = digest,
        decisionOwner = human,
        connectorWrite = CoreBridgeJson.parseToJsonElement(
            """{"kind":"message","editable_body":true,"message":{"to":["person@example.test"],"body":"  old  "}}""",
        ),
    )
    private val edited = DecisionSubmission(DecisionVerb.APPROVE, 2, editedBody = "  revised  ")

    @Test
    fun sourceRequiresExactRoomTenantAndMessage() {
        val source = RoutineRunDto(roomId = "r", messageId = "m", tenantId = "t").source()
        assertNull(source.unavailableReason(state))
        assertTrue(source.matches(message, room))
        assertFalse(source.matches(message.copy(roomId = "other"), room))
        assertFalse(source.matches(message.copy(id = "other"), room))
        assertFalse(source.matches(message.copy(tenantId = "other"), room))
        assertEquals(R.string.graphite_access, source.copy(tenantId = "other").unavailableReason(state))
        assertEquals(R.string.graphite_access, source.copy(roomId = "other").unavailableReason(state))
        assertEquals(R.string.graphite_missing, source.copy(messageId = "").unavailableReason(state))
        assertEquals(R.string.graphite_offline, source.unavailableReason(state.copy(core = scope.copy(online = false))))
        val left = room.copy(participation = RoomParticipation.LEFT)
        assertEquals(R.string.graphite_access, source.unavailableReason(state.copy(roomsScope = RoomsScopeDto(listOf(left)))))
    }

    @Test
    fun decisionRequiresMatchingCardAndWorkUsesOriginOnly() {
        val target = PendingDecisionDto(roomId = "r", messageId = "m", card = card).source()
        assertFalse(target.matches(message, room))
        assertTrue(target.matches(message.copy(card = card), room))
        assertFalse(target.matches(message.copy(card = card.copy(decisionId = "other")), room))
        val work = WorkItemRecordDto(originRoomId = "r", originMessageId = "m", workRoomId = "other")
        assertEquals("r", work.source().roomId)
        assertEquals("m", work.source().messageId)
    }

    @Test
    fun answerUsesRecordedResponderInsteadOfCardOwnerOrRequester() {
        val answered = DecisionCardDto(
            kind = "question", status = "answered", decisionOwner = human,
            decidedBy = human.copy(id = "someone", displayName = "Other"),
            question = CoreBridgeJson.parseToJsonElement(
                """{"questions":[{"id":"q","prompt":"Choose","input":"multi_select","options":[{"id":"a","label":"First"}]}]}""",
            ),
            answer = CoreBridgeJson.parseToJsonElement("""{"answers":{"q":["a","b","c","d"]},"comment":"note"}"""),
        )
        val receipt = requireNotNull(answered.receipt("me"))
        assertFalse(receipt.own)
        assertEquals("Other", receipt.responder)
        assertEquals("Choose", receipt.lines.single().prompt)
        assertEquals(listOf("First", "b", "c", "d"), receipt.lines.single().values)
        assertEquals("note", receipt.note)
        assertTrue(requireNotNull(answered.receipt("someone")).own)
        assertFalse(requireNotNull(answered.copy(decidedBy = null).receipt("me")).own)
        assertNull(answered.copy(answer = null).receipt("me"))
        assertNull(answered.copy(status = "pending").receipt("me"))
    }

    @Test
    fun editPreservesWhitespaceAndBindsOriginalRevision() {
        val decoded = card.decodeTyped()
        assertEquals("  old  ", (decoded.payload as DecisionCardPayload.ConnectorWrite).message?.body)
        val safe = requireNotNull(edited.sanitizedFor(decoded, "me"))
        val req = safe.toCoreBridgePayload("r", "d").getValue("request").jsonObject
        assertEquals(JsonPrimitive(digest), req["expected_payload_digest"])
        assertEquals(JsonPrimitive(2), req["expected_version"])
        assertEquals(JsonPrimitive("  revised  "), req["edited_body"])
        assertNull(safe.sanitizedFor(card.copy(payloadDigest = "sha256:" + "b".repeat(64)).decodeTyped(), "me"))
        val deny = requireNotNull(DecisionSubmission(DecisionVerb.DENY, 2).sanitizedFor(decoded, "me"))
        assertFalse(deny.toCoreBridgePayload("r", "d").getValue("request").jsonObject.containsKey("edited_body"))
    }

    @Test
    fun messageRequiresAtLeastOneNonBlankDestinationAcrossAllRecipientFields() {
        fun decoded(key: String, value: String) = card.copy(
            connectorWrite = CoreBridgeJson.parseToJsonElement(
                """{"kind":"message","editable_body":true,"message":{"$key":["$value"],"body":"old"}}""",
            ),
        ).decodeTyped()
        for (field in listOf("to", "cc", "bcc")) {
            val draft = decoded(field, "test@example.invalid")
            assertTrue(field, edited.sanitizedFor(draft, "me")?.outbound == true)
            assertNull(edited.sanitizedFor(draft, "other"))
            assertNull(edited.sanitizedFor(decoded(field, "  "), "me"))
        }
    }

    @Test
    fun neverEditMissingExpiredChangedOrUnownedDrafts() {
        for (invalid in listOf(
            card.copy(payloadDigest = null), card.copy(payloadDigest = "invalid"), card.copy(version = 3),
            card.copy(status = "approved"), card.copy(expiresAt = "2020-01-01T00:00:00Z"),
            card.copy(connectorWrite = CoreBridgeJson.parseToJsonElement("""{"kind":"message","editable_body":true}""")),
            card.copy(connectorWrite = CoreBridgeJson.parseToJsonElement("""{"kind":"message","message":{"to":["x"]}}""")),
        )) assertNull(edited.sanitizedFor(invalid.decodeTyped(), "me"))
        assertNull(edited.sanitizedFor(card.decodeTyped(), "other"))
        assertNull(edited.copy(decision = "deny").sanitizedFor(card.decodeTyped(), "me"))
        assertNull(edited.copy(remember = true).sanitizedFor(card.decodeTyped(), "me"))
        assertNull(edited.copy(editedBody = "a".repeat(20_001)).sanitizedFor(card.decodeTyped(), "me"))
    }

    @Test
    fun staleConnectionsAndDuplicateCopiesDoNotAuthorizeChangedPayloads() {
        val attempt = OutboundAttempt(state.identityKey(), "r", "d", 2)
        val safe = requireNotNull(edited.sanitizedFor(card.decodeTyped(), "me"))
        val loaded = state.copy(activeRoomDetail = RoomDetailScopeDto("r", room, listOf(message.copy(card = card))))
        assertTrue(attempt.validIn(loaded, safe))
        assertFalse(attempt.validIn(state, safe))
        assertFalse(attempt.validIn(loaded.copy(core = scope.copy(activeHost = HostProfileDto(id = "other"))), safe))
        assertFalse(attempt.validIn(loaded.copy(core = scope.copy(identity = null)), safe))
        assertFalse(attempt.validIn(loaded.copy(core = scope.copy(online = false)), safe))
        assertFalse(attempt.validIn(loaded.copy(core = scope.copy(biometricLocked = true)), safe))
        val changed = PendingDecisionDto(roomId = "r", messageId = "m", card = card.copy(version = 3))
        assertFalse(attempt.validIn(loaded.copy(liveScope = LiveScopeDto(listOf(changed))), safe))
    }

    @Test
    fun onlyMatchingConnectorReceiptProvesSuccess() {
        val response = ActionResponseDto(ok = true, data = CoreBridgeJson.parseToJsonElement(
            """{"message":{"room_id":"r","card":{"decision_id":"d","kind":"connector_write","status":"succeeded"}}}""",
        ))
        assertEquals(R.string.graphite_draft_success, deliveryLabel(response.deliveryStatus("r", "d")))
        val unrelated = response.copy(data = CoreBridgeJson.parseToJsonElement(
            """{"message":{"room_id":"r","card":{"decision_id":"d","kind":"question","status":"succeeded"}}}""",
        ))
        assertNull(unrelated.deliveryStatus("r", "d"))
        assertNull(response.deliveryStatus("r", "other"))
        assertNull(response.deliveryStatus("other", "d"))
        assertNull(response.copy(ok = false).deliveryStatus("r", "d"))
        assertEquals(R.string.graphite_draft_unknown, deliveryLabel("approved"))
        assertEquals(R.string.graphite_draft_unknown, deliveryLabel(null))
        assertEquals(R.string.graphite_draft_failed, deliveryLabel("failed"))
    }

    @Test
    fun automationStartsEmptyOnlyForPersistedEligibleMessages() {
        assertTrue(message.canStartRoutine(room, "me"))
        assertFalse(message.copy(roomSeq = null).canStartRoutine(room, "me"))
        assertFalse(message.copy(card = card).canStartRoutine(room, "me"))
        assertFalse(message.copy(tenantId = "other").canStartRoutine(room, "me"))
        assertFalse(message.copy(messageKind = "system").canStartRoutine(room, "me"))
        val mine = message.copy(author = ActorRefDto(id = "me", kind = "human"))
        assertFalse(mine.canStartRoutine(room, "me"))
        val attached = mine.copy(attachments = listOf(MessageAttachmentDto(documentId = "doc", filename = "private")))
        assertTrue(attached.canStartRoutine(room, "me"))
        assertFalse(attached.canStartRoutine(room, "other"))
        val draft = RoutineCadenceCodec.defaultDraft(room.id)
        assertEquals("", draft.instruction)
        assertEquals("", draft.name)
        assertNull(RoutineCadenceCodec.buildCreatePayload(draft))
    }
}

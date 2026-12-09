package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatActionsTest {

    @Test
    fun `message decodes reactions thread summary and reply id`() {
        val msg = CoreBridgeJson.decodeFromString<MessageDto>(
            """
            {
              "id": "msg_1",
              "room_id": "room_a",
              "raw_message": "Ship it",
              "reactions": [
                {"reaction_id": "+1", "actor_ids": ["act_1", "act_2"]},
                {"reaction_id": "heart", "actor_ids": ["act_2"]}
              ],
              "reply_to_message_id": "msg_0",
              "thread": {
                "thread_room_id": "thread_msg_1",
                "reply_count": 3,
                "latest_reply_at": "2026-12-09T10:00:00Z"
              }
            }
            """.trimIndent(),
        )
        assertEquals(2, msg.reactions.size)
        assertEquals(2, msg.reactions[0].count)
        assertTrue(msg.reactions[0].isReactedBy("act_1"))
        assertFalse(msg.reactions[1].isReactedBy("act_1"))
        assertEquals("\uD83D\uDC4D", msg.reactions[0].displayEmoji)
        assertEquals("\u2764\uFE0F", msg.reactions[1].displayEmoji)
        assertEquals("msg_0", msg.replyToMessageId)
        assertEquals("thread_msg_1", msg.thread?.threadRoomId)
        assertEquals(3L, msg.thread?.replyCount)
    }

    @Test
    fun `core scope decodes current identity and resolves actor id`() {
        val core = CoreBridgeJson.decodeFromString<CoreScopeDto>(
            """
            {
              "tenant_id": "ten_2",
              "identity": {
                "actors": [
                  {"id": "act_t1", "tenant_id": "ten_1", "kind": "human", "display_name": "Alex"},
                  {"id": "act_t2", "tenant_id": "ten_2", "kind": "human", "display_name": "Alex"}
                ]
              }
            }
            """.trimIndent(),
        )
        assertEquals("act_t2", core.currentActorId())
        assertEquals("act_alex", CoreScopeDto(demoMode = true).currentActorId())
        assertEquals("", CoreScopeDto(demoMode = false).currentActorId())
    }

    @Test
    fun `upload and thread responses decode snake case wire payloads`() {
        val upload = CoreBridgeJson.decodeFromString<UploadAttachmentResponseDto>(
            """{"upload":{"id":"up_7","room_id":"room_a","filename":"notes.pdf","media_type":"application/pdf","size_bytes":4096,"status":"ready"}}""",
        )
        assertEquals("up_7", upload.upload.id)
        assertEquals("notes.pdf", upload.upload.filename)
        assertEquals(4096L, upload.upload.sizeBytes)

        val thread = CoreBridgeJson.decodeFromString<OpenThreadResponseDto>(
            """{"thread_room_id":"thread_42","room":{"id":"thread_42","kind":"thread","parent_room_id":"room_a","root_message_id":"msg_1"}}""",
        )
        assertEquals("thread_42", thread.threadRoomId)
        assertEquals("room_a", thread.room?.parentRoomId)
        assertEquals("msg_1", thread.room?.rootMessageId)
    }

    @Test
    fun `reaction catalog maps canonical and legacy ids`() {
        assertEquals("\uD83D\uDC4D", ReactionCatalog.displayEmoji("+1"))
        assertEquals("\uD83D\uDC4D", ReactionCatalog.displayEmoji("thumbs_up"))
        assertEquals("\u2705", ReactionCatalog.displayEmoji("white_check_mark"))
        assertEquals("\u2705", ReactionCatalog.displayEmoji("check"))
        assertEquals("custom_id", ReactionCatalog.displayEmoji("custom_id"))
        assertTrue(ReactionCatalog.quickReactions.any { it.id == "+1" })
        assertTrue(ReactionCatalog.quickReactions.any { it.id == "white_check_mark" })
    }

    @Test
    fun `applyOptimisticReaction adds toggles and prunes empty groups`() {
        val start = listOf(MessageReactionDto("+1", listOf("act_other")))
        val added = applyOptimisticReaction(start, "+1", "act_me", add = true)
        assertEquals(listOf("act_other", "act_me"), added.single().actorIds)

        val addedNew = applyOptimisticReaction(added, "heart", "act_me", add = true)
        assertEquals(2, addedNew.size)
        assertEquals(listOf("act_me"), addedNew[1].actorIds)

        val removedHeart = applyOptimisticReaction(addedNew, "heart", "act_me", add = false)
        assertEquals(1, removedHeart.size)

        val removedPlus = applyOptimisticReaction(removedHeart, "+1", "act_me", add = false)
        assertEquals(listOf("act_other"), removedPlus.single().actorIds)
    }

    @Test
    fun `eligibleForwardRooms excludes current room and threads`() {
        val rooms = listOf(
            RoomListItemDto(id = "room_1", kind = "group", name = "Current"),
            RoomListItemDto(id = "room_2", kind = "direct", name = "Scout"),
            RoomListItemDto(id = "thread_1", kind = "thread", name = "Thread"),
            RoomListItemDto(id = "room_3", kind = "group", name = "Ops"),
        )
        assertEquals(listOf("room_2", "room_3"), eligibleForwardRooms(rooms, "room_1").map { it.id })
    }

    @Test
    fun `composer send enabled requires text or ready upload and blocks while uploading`() {
        val uploading = ComposerUploadItem("l1", "r", "a.png", "image/png", 10, "/p", "k", ComposerUploadStatus.UPLOADING)
        val uploaded = uploading.copy(status = ComposerUploadStatus.UPLOADED, uploadId = "up_1")
        val failed = uploading.copy(status = ComposerUploadStatus.FAILED, errorMessage = "err")

        assertFalse(isComposerSendEnabled("", emptyList()))
        assertTrue(isComposerSendEnabled("hi", emptyList()))
        assertTrue(isComposerSendEnabled("", listOf(uploaded)))
        assertFalse(isComposerSendEnabled("hi", listOf(uploading)))
        assertFalse(isComposerSendEnabled("", listOf(failed)))
        assertTrue(isComposerSendEnabled("hi", listOf(failed)))
    }

    @Test
    fun `sanitizeAttachmentFilename strips paths and control chars`() {
        assertEquals("report.pdf", sanitizeAttachmentFilename("../../evil/report.pdf"))
        assertEquals("my_file.txt", sanitizeAttachmentFilename("my:file\n.txt"))
        assertEquals("attachment", sanitizeAttachmentFilename("..."))
    }

    @Test
    fun `controller handles upload retry cancel and consume`() {
        val calls = mutableListOf<Pair<String, JsonObject>>()
        var failUpload = true
        val fakeGw = object : ChatActionsGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonObject): ActionResponseDto {
                calls += type to payload
                return when (type) {
                    "rooms.uploadAttachment" -> if (failUpload) {
                        ActionResponseDto(ok = false, code = "TIMEOUT", message = "timed out")
                    } else {
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"upload":{"id":"up_99","filename":"doc.pdf","size_bytes":2048}}""",
                            ),
                        )
                    }
                    "rooms.cancelUpload" -> ActionResponseDto(ok = true)
                    else -> ActionResponseDto(ok = true)
                }
            }
        }
        val controller = ChatActionsController(
            scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            refreshScopes = {},
            gatewayProvider = { fakeGw },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        val item = ComposerUploadItem("loc_1", "room_a", "doc.pdf", "application/pdf", 2048, "/tmp/none", "k1")
        controller.enqueueStagedUpload(item)
        assertEquals(ComposerUploadStatus.FAILED, controller.uiState.value.uploadsFor("room_a").single().status)

        failUpload = false
        controller.retryUpload("room_a", "loc_1")
        val uploaded = controller.uiState.value.uploadsFor("room_a").single()
        assertEquals(ComposerUploadStatus.UPLOADED, uploaded.status)
        assertEquals("up_99", uploaded.uploadId)

        // Cancel dispatches rooms.cancelUpload for already-uploaded items.
        controller.cancelOrRemoveUpload("room_a", "loc_1")
        assertTrue(controller.uiState.value.uploadsFor("room_a").isEmpty())
        assertTrue(calls.any { it.first == "rooms.cancelUpload" && (it.second["upload_id"] as JsonPrimitive).content == "up_99" })

        // Re-upload and consume ready IDs on send.
        controller.enqueueStagedUpload(item.copy(localId = "loc_2"))
        assertEquals(listOf("up_99"), controller.takeReadyUploadIds("room_a"))
        assertTrue(controller.uiState.value.uploadsFor("room_a").isEmpty())
    }

    @Test
    fun `controller handles reactions pins forward and threads with rollback on failure`() {
        val refreshed = mutableListOf<List<String>>()
        val calls = mutableListOf<String>()
        var failNext = false
        val fakeGw = object : ChatActionsGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonObject): ActionResponseDto {
                calls += type
                if (failNext) return ActionResponseDto(ok = false, code = "ACTION_FAILED", message = "boom")
                return when (type) {
                    "rooms.listPins" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"room_id":"room_a","messages":[{"id":"msg_1"}]}"""),
                    )
                    "rooms.openThread" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"thread_room_id":"thread_msg_1"}"""),
                    )
                    else -> ActionResponseDto(ok = true)
                }
            }
        }
        val controller = ChatActionsController(
            scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined),
            isNativeCoreActive = { true },
            refreshScopes = { refreshed += it },
            gatewayProvider = { fakeGw },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // Load pins then unpin then fail pin (verify rollback).
        controller.loadPins("room_a")
        assertTrue(controller.uiState.value.isPinned("room_a", "msg_1"))

        var pinResult: Pair<Boolean, String?>? = null
        controller.togglePinMessage("room_a", "msg_1") { pinned, err -> pinResult = pinned to err }
        assertEquals(false to null, pinResult)
        assertFalse(controller.uiState.value.isPinned("room_a", "msg_1"))

        failNext = true
        controller.togglePinMessage("room_a", "msg_1") { pinned, err -> pinResult = pinned to err }
        assertEquals(false to "boom", pinResult)
        assertFalse(controller.uiState.value.isPinned("room_a", "msg_1"))
        failNext = false

        // Forward message.
        var fwdOk = false
        controller.forwardMessage("room_a", "msg_1", "room_b") { ok, err ->
            fwdOk = ok && err == null
        }
        assertTrue(fwdOk)
        assertTrue(refreshed.any { it.contains("room:room_b") })

        // Open thread.
        var openedThread: String? = null
        controller.openThread("room_a", "msg_1", onOpened = { openedThread = it }, onError = {})
        assertEquals("thread_msg_1", openedThread)

        // Reaction toggle error rolls back optimistic state.
        val msg = MessageDto(id = "msg_2", roomId = "room_a")
        failNext = true
        var reactErr: String? = null
        controller.toggleReaction("room_a", msg, "+1", "act_me") { reactErr = it }
        assertEquals("boom", reactErr)
        assertNull(controller.uiState.value.optimisticReactionsByMessage["msg_2"])
    }
}

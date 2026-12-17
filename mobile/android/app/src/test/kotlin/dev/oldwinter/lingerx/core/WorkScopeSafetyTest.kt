package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.coroutines.CoroutineContext

class WorkScopeSafetyTest {

    private val scopeA = WorkIdentityScopeKey(
        nativeCoreActive = true,
        demoMode = false,
        hostId = "host_a",
        tenantId = "ten_a",
        accountId = "acc_a",
        actorId = "act_a",
    )

    private val scopeB = WorkIdentityScopeKey(
        nativeCoreActive = true,
        demoMode = false,
        hostId = "host_b",
        tenantId = "ten_b",
        accountId = "acc_b",
        actorId = "act_b",
    )

    @Test
    fun `stale non-routine actions drop state mutations and callbacks after dispose or identity switch`() = runBlocking {
        val sampleItem = WorkItemRecordDto(
            id = "wi_old",
            tenantId = "ten_a",
            number = 42L,
            kind = "issue",
            title = "Old tenant item",
            state = "open",
            priority = "high",
            version = 1L,
        )
        val sampleComment = WorkItemCommentDto(
            id = "c_old",
            tenantId = "ten_a",
            workItemId = "wi_old",
            body = "Old comment",
            version = 1L,
        )
        val sampleActor = ActorDto(
            id = "act_member",
            tenantId = "ten_a",
            kind = "human",
            displayName = "Member",
        )

        val actionsWithMainCallbacks = listOf(
            "sendPocketToAnotherMe",
            "createIssue",
            "updateIssue",
            "transitionIssue",
            "toggleArchiveIssue",
            "assignIssue",
            "unassignIssue",
            "addComment",
            "updateComment",
            "deleteComment",
            "deletePocketNote",
        )
        val actionsWithStateOnly = listOf(
            "refreshIssues",
            "refreshIssueDetail",
            "refreshPocketNotes",
            "savePocketNow",
            "structurePocketDraft",
        )

        for (action in actionsWithMainCallbacks + actionsWithStateOnly) {
            for (invalidateDuringDispatch in listOf(true, false)) {
                val queuedMain = ArrayDeque<Runnable>()
                val fakeMain = object : CoroutineDispatcher() {
                    override fun dispatch(context: CoroutineContext, block: Runnable) {
                        queuedMain.addLast(block)
                    }
                }
                val callbacks = mutableListOf<String>()
                var activeScope = scopeA
                lateinit var controller: WorkController
                val dispatchedTypes = mutableListOf<String>()

                val gateway = object : WorkCoreGateway {
                    override val isActive: Boolean = true
                    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                        dispatchedTypes.add(type)
                        if (invalidateDuringDispatch && type != "work.pocket.save") {
                            activeScope = scopeB
                            controller.dispose()
                        } else if (invalidateDuringDispatch && action == "savePocketNow") {
                            activeScope = scopeB
                            controller.dispose()
                        }
                        return when (type) {
                            "work.listFiltered" -> ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"items":[{"id":"wi_old","number":42,"title":"Leaked","state":"open"}]}""",
                                ),
                            )
                            "work.create", "work.update", "work.transition", "work.archive" -> ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"work_item":{"id":"wi_old","number":42,"title":"Leaked","state":"in_progress","version":2,"archived_at":"2026-12-18T00:00:00Z"}}""",
                                ),
                            )
                            "work.detail" -> ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"work_item_id":"wi_old","item":{"id":"wi_old","number":42,"title":"Leaked","state":"open"}}""",
                                ),
                            )
                            "work.assign", "work.unassign" -> ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"work_item":{"id":"wi_old","number":42,"title":"Leaked","state":"open","version":2}}""",
                                ),
                            )
                            "work.comment.create", "work.comment.update", "work.comment.delete" -> ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"comment":{"id":"c_old","work_item_id":"wi_old","body":"Leaked comment","version":2}}""",
                                ),
                            )
                            "work.pocket.list" -> ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"today":"2026-12-18","items":[{"date":"2026-12-18","text":"Leaked note"}],"today_text":"Leaked note","save_state":"saved","outbox_pending":0}""",
                                ),
                            )
                            "work.pocket.save" -> ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"note":{"date":"2026-12-18","text":"Leaked draft"},"save_state":"saved","server_text":"Leaked draft","outbox_pending":0}""",
                                ),
                            )
                            "work.pocket.delete" -> ActionResponseDto(ok = true)
                            "work.pocket.structure" -> ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"title":"Leaked","cleaned_text":"Leaked","markdown":"# Leaked"}""",
                                ),
                            )
                            "work.pocket.sendToAnotherMe" -> ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"room_id":"room_old_tenant"}""",
                                ),
                            )
                            else -> ActionResponseDto(ok = true)
                        }
                    }
                }

                controller = WorkController(
                    scope = this,
                    gateway = gateway,
                    onToast = { msg, _ -> callbacks.add("toast:$msg") },
                    onActionToast = { msg, _, _ -> callbacks.add("actionToast:$msg") },
                    ioDispatcher = Dispatchers.Unconfined,
                    mainDispatcher = fakeMain,
                    pocketDebounceMs = 60_000L,
                    boundScopeKey = scopeA,
                    currentScopeKeyProvider = { activeScope },
                )

                // Seed pre-action state required by detail/pocket methods.
                if (action in setOf("sendPocketToAnotherMe", "savePocketNow", "structurePocketDraft")) {
                    controller._state.value = controller.state.value.copy(pocketDraft = "Tenant A draft")
                }
                if (action in setOf("refreshIssueDetail", "addComment", "updateComment", "deleteComment")) {
                    controller._state.value = controller.state.value.copy(
                        selectedIssueId = sampleItem.id,
                        detail = WorkItemDetailDto(
                            workItemId = sampleItem.id,
                            item = sampleItem,
                            comments = listOf(sampleComment),
                        ),
                    )
                }

                when (action) {
                    "sendPocketToAnotherMe" -> controller.sendPocketToAnotherMe("Sent") { roomId ->
                        callbacks.add("openRoom:$roomId")
                    }
                    "refreshIssues" -> controller.refreshIssues()
                    "createIssue" -> controller.createIssue(
                        kind = "issue",
                        title = "New item",
                        description = "",
                        priority = "medium",
                        assigneeActorIds = emptyList(),
                        originRoomId = null,
                        successToast = { "Created #$it" },
                        onSuccess = { callbacks.add("created:${it.id}") },
                    )
                    "refreshIssueDetail" -> controller.refreshIssueDetail(sampleItem.id)
                    "updateIssue" -> controller.updateIssue(
                        item = sampleItem,
                        title = "Updated",
                        description = "",
                        priority = "high",
                        successToast = "Updated",
                        onSuccess = { callbacks.add("updated") },
                    )
                    "transitionIssue" -> controller.transitionIssue(
                        item = sampleItem,
                        nextState = "in_progress",
                        successToast = "Transitioned",
                    )
                    "toggleArchiveIssue" -> controller.toggleArchiveIssue(
                        item = sampleItem,
                        successToast = "Archived",
                        undoLabel = "Undo",
                    )
                    "assignIssue" -> controller.assignIssue(sampleItem, sampleActor, "Assigned")
                    "unassignIssue" -> controller.unassignIssue(sampleItem, sampleActor.id, "Unassigned")
                    "addComment" -> controller.addComment(sampleItem.id, "Hello") { callbacks.add("commentAdded") }
                    "updateComment" -> controller.updateComment(sampleItem.id, sampleComment, "Edited") {
                        callbacks.add("commentUpdated")
                    }
                    "deleteComment" -> controller.deleteComment(sampleItem.id, sampleComment) {
                        callbacks.add("commentDeleted")
                    }
                    "refreshPocketNotes" -> controller.refreshPocketNotes()
                    "savePocketNow" -> controller.savePocketNow()
                    "deletePocketNote" -> controller.deletePocketNote("2026-12-18", "Deleted note")
                    "structurePocketDraft" -> controller.structurePocketDraft()
                }

                assertTrue("$action should have dispatched at least once", dispatchedTypes.isNotEmpty())
                if (!invalidateDuringDispatch) {
                    if (action in actionsWithMainCallbacks) {
                        assertTrue("$action expected queued main callback", queuedMain.isNotEmpty())
                    }
                    activeScope = scopeB
                    controller.dispose()
                }
                while (queuedMain.isNotEmpty()) {
                    queuedMain.removeFirst().run()
                }

                val finalState = controller.state.value
                assertTrue(
                    "$action (duringDispatch=$invalidateDuringDispatch) leaked callbacks: $callbacks",
                    callbacks.isEmpty(),
                )
                assertTrue("$action leaked issues", finalState.issues.isEmpty())
                assertNull("$action leaked detail", finalState.detail)
                assertTrue("$action leaked pocketNotes", finalState.pocketNotes.isEmpty())
                assertEquals("$action leaked pocketDraft", "", finalState.pocketDraft)
                assertNull("$action leaked pocketStructuredPreview", finalState.pocketStructuredPreview)
                assertNull("$action leaked pendingArchiveUndo", finalState.pendingArchiveUndo)
                assertFalse("$action left sendBusy true", finalState.pocketSendBusy)
                assertEquals(1L, finalState.workScopeToken)
            }
        }
    }

    @Test
    fun `dispose after tenant switch never flushes old pocketDraft into new tenant`() = runBlocking {
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        var activeScope = scopeA
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type to payload)
                return ActionResponseDto(ok = true)
            }
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
            pocketDebounceMs = 60_000L,
            boundScopeKey = scopeA,
            currentScopeKeyProvider = { activeScope },
        )

        controller.onPocketDraftChanged("Tenant A confidential scratchpad")
        assertTrue(controller.state.value.pocketDirty)

        // Simulate account/tenant switch completing before DisposableEffect.onDispose runs.
        activeScope = scopeB
        controller.dispose()

        assertTrue(
            "Cross-tenant dispose must not dispatch work.pocket.save, got $dispatched",
            dispatched.isEmpty(),
        )
        assertEquals("", controller.state.value.pocketDraft)
        assertFalse(controller.state.value.pocketDirty)

        // Direct flushPocketDraft after identity switch is also suppressed.
        controller.flushPocketDraft()
        assertTrue(dispatched.isEmpty())
    }

    @Test
    fun `dispose under same active scope flushes pending pocketDraft with expected_tenant_id`() = runBlocking {
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        val activeScope = scopeA
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type to payload)
                return ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"note":{"date":"2026-12-18","text":"Same tenant draft"},"save_state":"saved","server_text":"Same tenant draft","outbox_pending":0}""",
                    ),
                )
            }
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
            pocketDebounceMs = 60_000L,
            boundScopeKey = scopeA,
            currentScopeKeyProvider = { activeScope },
        )

        controller.onPocketDraftChanged("Same tenant draft")
        controller.dispose()

        assertEquals(1, dispatched.size)
        assertEquals("work.pocket.save", dispatched[0].first)
        val payload = dispatched[0].second as JsonObject
        assertEquals("Same tenant draft", payload["text"]?.jsonPrimitive?.content)
        assertEquals("ten_a", payload["expected_tenant_id"]?.jsonPrimitive?.content)
    }

    @Test
    fun `same-scope dispose flush aborts if identity changes before IO dispatcher executes`() = runBlocking {
        val queuedIo = ArrayDeque<Runnable>()
        val deferredIo = object : CoroutineDispatcher() {
            override fun dispatch(context: CoroutineContext, block: Runnable) {
                queuedIo.addLast(block)
            }
        }
        val dispatched = mutableListOf<String>()
        var activeScope = scopeA
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type)
                return ActionResponseDto(ok = true)
            }
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = deferredIo,
            mainDispatcher = Dispatchers.Unconfined,
            pocketDebounceMs = 60_000L,
            boundScopeKey = scopeA,
            currentScopeKeyProvider = { activeScope },
        )

        controller.onPocketDraftChanged("Race window draft")
        controller.dispose()
        assertEquals(1, queuedIo.size)

        // Tenant switches before the queued IO flush runs.
        activeScope = scopeB
        while (queuedIo.isNotEmpty()) {
            queuedIo.removeFirst().run()
        }

        assertTrue("Queued dispose flush must abort after identity switch, got $dispatched", dispatched.isEmpty())
    }

    @Test
    fun `pending pocket debounce timer is cancelled when identity switches before debounce expires`() = runBlocking {
        val dispatched = mutableListOf<String>()
        var activeScope = scopeA
        val gateway = object : WorkCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                dispatched.add(type)
                return ActionResponseDto(ok = true)
            }
        }
        val controller = WorkController(
            scope = this,
            gateway = gateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
            pocketDebounceMs = 25L,
            boundScopeKey = scopeA,
            currentScopeKeyProvider = { activeScope },
        )

        controller.onPocketDraftChanged("Will switch before debounce")
        activeScope = scopeB
        delay(60L)

        assertTrue("Debounce save must not fire after identity switch, got $dispatched", dispatched.isEmpty())
    }
}

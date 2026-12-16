package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.isActive
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.coroutines.CoroutineContext

class WorkRoutineScopeTests {
    @Test
    fun `event rules ignore non-string fields and malformed array members in drafts and chips`() {
        val rule = CoreBridgeJson.parseToJsonElement(
            """{"source":{},"event":[],"in":[{},null,42," ops "],"from":[[],false,"dev"],"except":{},"subject":[],"label":{},"project":[],"on":{},"contains":[],"webhook_id":{}}""",
        ).jsonObject
        val draft = RoutineEventListenerCodec.fromJsonList(listOf(rule)).single()
        assertEquals("slack", draft.source)
        assertEquals(listOf("ops"), draft.inItems)
        assertEquals(listOf("dev"), draft.fromItems)
        assertTrue(draft.exceptItems.isEmpty())
        assertNull(draft.savedContainsRaw)
        assertEquals("in=ops from=dev", RoutineEventListenerCodec.formatRedactedChip(rule))
    }

    @Test
    fun `work dirty before and after save preserves callbacks alerts and webhooks`() = runBlocking {
        val toasts = mutableListOf<String>()
        var savedCount = 0
        var refreshCount = 0
        lateinit var controller: WorkController
        val gateway = object : WorkCoreGateway {
            override val isActive = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                if (type == "work.routine.webhooks") {
                    return ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"items":[{"id":"hook","name":"Test"}]}"""),
                    )
                }
                if (type == "work.routine.list") refreshCount++
                if (type != "work.routine.create") return ActionResponseDto(ok = true)
                // CoreBridge marks work dirty before returning the saved routine.
                controller.onDirty(listOf("work"))
                return ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(
                        """{"routine":{"id":"rt_old","room_id":"room_1","name":"Old","instruction":"Watch","revision":1,"webhook_provisioning":[{"provider":"github","target":"org/repo","status":"failed"}]}}""",
                    ),
                )
            }
        }
        controller = WorkController(
            scope = this,
            gateway = gateway,
            onToast = { msg, _ -> toasts.add(msg) },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )
        val draft = RoutineCadenceCodec.defaultDraft("room_1").copy(
            name = "Watch",
            instruction = "Watch",
            kind = RoutineCadenceKind.EVENT_LISTENER,
            eventRules = listOf(RoutineEventRuleDraft(source = "github", event = "pr_opened", inItems = listOf("org/repo"))),
        )
        val token = controller.state.value.routineScopeToken
        controller.loadRoutineWebhooks()
        controller.saveRoutine(draft, "Saved") { savedCount++ }
        assertEquals(1, controller.state.value.routineWebhooks.size)
        assertEquals(1, controller.state.value.routineProvisioningAlerts.size)
        controller.onDirty(listOf("work"))
        val refreshed = controller.state.value
        assertEquals(token, refreshed.routineScopeToken)
        assertEquals(2, refreshCount)
        assertEquals(1, refreshed.routineWebhooks.size)
        assertEquals(RoutineWebhooksLoadState.LOADED, refreshed.routineWebhooksState)
        assertEquals(1, refreshed.routineProvisioningAlerts.size)
        assertFalse(refreshed.routineSaveBusy)
        assertEquals(1, savedCount)
        assertEquals(1, toasts.size)

        controller.resetRoutineScope()
        val reset = controller.state.value
        assertTrue(reset.routineScopeToken > token)
        assertTrue(reset.routineWebhooks.isEmpty())
        assertEquals(RoutineWebhooksLoadState.IDLE, reset.routineWebhooksState)
        assertTrue(reset.routineProvisioningAlerts.isEmpty())
    }

    @Test
    fun `identity change cancels routine work and drops late state and callbacks for every action`() = runBlocking {
        val rt = RoutineRecordDto(id = "rt_old", roomId = "room_1", name = "Old", instruction = "Watch", revision = 1L)
        val draft = RoutineCadenceCodec.defaultDraft("room_1").copy(name = "Watch", instruction = "Watch")
        val callbacks = mutableListOf<String>()
        for (action in listOf("get", "update", "runNow", "delete", "runCancel", "create")) {
            for (resetDuringDispatch in listOf(true, false)) {
                val queued = ArrayDeque<Runnable>()
                val main = object : CoroutineDispatcher() {
                    override fun dispatch(context: CoroutineContext, block: Runnable) {
                        queued.addLast(block)
                    }
                }
                lateinit var controller: WorkController
                var dispatched = ""
                val gateway = object : WorkCoreGateway {
                    override val isActive = true
                    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                        dispatched = type
                        if (resetDuringDispatch) controller.resetRoutineScope()
                        return ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"routine":{"id":"rt_old","room_id":"room_1","name":"Old","instruction":"Watch","revision":2}}""",
                            ),
                        )
                    }
                }
                // Also exercise a queued UI callback with a live parent, where only the token can reject it.
                val child = if (resetDuringDispatch) CoroutineScope(coroutineContext + SupervisorJob(coroutineContext[Job])) else this
                controller = WorkController(
                    scope = this,
                    routineScope = child,
                    gateway = gateway,
                    onToast = { message, _ -> callbacks.add(message) },
                    beginRoutine = { ActionReceipt { callbacks.add("credit") } },
                    ioDispatcher = Dispatchers.Unconfined,
                    mainDispatcher = main,
                )
                val initial = controller.state.value
                when (action) {
                    "get" -> controller.fetchRoutineForEdit(rt) { callbacks.add("loaded") }
                    "update" -> controller.toggleRoutineEnabled(rt, false, "Updated")
                    "runNow" -> controller.runRoutineNow(rt, "Run")
                    "delete" -> controller.deleteRoutine(rt, "Deleted")
                    "runCancel" -> controller.cancelRoutineRun(rt.id, "run_1", "Canceled", "Accepted")
                    "create" -> controller.saveRoutine(draft, "Saved") { callbacks.add("saved") }
                }
                assertEquals("work.routine.$action", dispatched)
                if (resetDuringDispatch) {
                    assertFalse(action, child.isActive)
                } else {
                    assertEquals(action, 1, queued.size)
                    controller.resetRoutineScope()
                }
                while (queued.isNotEmpty()) queued.removeFirst().run()
                assertTrue(action, isActive)
                assertEquals(action, initial.copy(routineScopeToken = 1L), controller.state.value)
                assertTrue("$action leaked $callbacks", callbacks.isEmpty())
            }
        }
    }
}

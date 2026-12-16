package dev.oldwinter.lingerx.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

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
    fun `work dirty resets alerts and webhooks and ignores an old save after scope changes`() = runBlocking {
        val toasts = mutableListOf<String>()
        var savedCount = 0
        var resetDuringSave = false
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
                if (type != "work.routine.create") return ActionResponseDto(ok = true)
                if (resetDuringSave) controller.resetRoutineScope()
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
        controller.loadRoutineWebhooks()
        controller.saveRoutine(draft, "Saved") { savedCount++ }
        assertEquals(1, controller.state.value.routineWebhooks.size)
        assertEquals(1, controller.state.value.routineProvisioningAlerts.size)
        controller.onDirty(listOf("work"))
        val reset = controller.state.value
        assertTrue(reset.routineWebhooks.isEmpty())
        assertEquals(RoutineWebhooksLoadState.IDLE, reset.routineWebhooksState)
        assertTrue(reset.routineProvisioningAlerts.isEmpty())

        resetDuringSave = true
        controller.saveRoutine(draft, "Saved") { savedCount++ }
        assertTrue(controller.state.value.routineScopeToken > reset.routineScopeToken)
        assertTrue(controller.state.value.routineProvisioningAlerts.isEmpty())
        assertFalse(controller.state.value.routineSaveBusy)
        assertEquals(1, savedCount)
        assertEquals(1, toasts.size)
    }
}

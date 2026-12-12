package dev.oldwinter.lingerx.core

import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OpsComputeTargetTest {
    // Dispatch immediately, then choose the order in which replies reach the UI.
    private val replies = mutableListOf<Runnable>()
    private val queued = mutableListOf<Runnable>()
    private var pauseCommands = false
    private val requests = mutableListOf<Pair<String, String>>()
    private val commands get() = requests.filterNot { it.first == "ops.compute.refresh" }
    private var response = success(snapshot("A"))
    private val controller = OpsController(
        scope = CoroutineScope(Dispatchers.Unconfined),
        gateway = object : OpsCoreGateway {
            override val isActive = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                requests += type to payload?.jsonObject?.get("computer_id")?.jsonPrimitive?.content.orEmpty()
                return response
            }
        },
        ioDispatcher = object : CoroutineDispatcher() {
            override fun isDispatchNeeded(context: CoroutineContext) = pauseCommands
            override fun dispatch(context: CoroutineContext, block: Runnable) {
                queued += block
            }
        },
        mainDispatcher = object : CoroutineDispatcher() {
            override fun dispatch(context: CoroutineContext, block: Runnable) {
                replies += block
            }
        },
    )
    private val state get() = controller.state.value

    private fun deliver(index: Int = 0) = replies.removeAt(index).run()

    private inline fun <reified T> success(value: T) =
        ActionResponseDto(ok = true, data = CoreBridgeJson.encodeToJsonElement(value))

    private fun snapshot(id: String, version: String = id) = OpsComputeSnapshotDto(
        computers = listOf("A", "B").map { LocalComputerDto(computerId = it, displayName = it, status = "online") },
        selectedComputerId = id,
        localModels = LocalModelsViewDto(
            computer = LocalModelsComputerDto(computerId = id),
            models = listOf(LocalModelViewDto(model = LocalModelDto(id = "shared", name = version))),
        ),
        modelSource = ModelSourceViewDto(computerId = id, status = ModelSourceStatusDto(runtimeModel = version)),
        systemTelemetry = SystemTelemetryViewDto(computerId = id, displayName = version),
    )

    private fun loadA() {
        controller.refreshCompute("A")
        deliver()
        assertTarget("A")
    }

    private fun assertTarget(id: String, version: String = id) {
        assertEquals(id, state.selectedComputerId)
        assertEquals(id, state.modelTargetId)
        assertEquals(id, state.localModels?.computer?.computerId)
        assertEquals(version, state.localModels?.models?.single()?.model?.name)
        assertEquals(version, state.modelSource?.status?.runtimeModel)
        assertEquals(version, state.systemTelemetry?.displayName)
        assertFalse(state.computeLoading)
        assertNull(state.computeError)
    }

    @Test
    fun lateARefreshCannotReplaceB() {
        loadA()
        controller.onDirty(listOf("live"), "compute")
        response = success(snapshot("B"))
        controller.selectComputer("B")
        deliver(1)
        deliver()
        assertTarget("B")
    }

    @Test
    fun returningToARejectsPreviousAAndBReplies() {
        loadA()
        controller.refreshCompute()
        response = ActionResponseDto(ok = false, message = "B timeout")
        controller.selectComputer("B")
        response = success(snapshot("A", "new"))
        controller.selectComputer("A")
        deliver(2)
        deliver(1)
        deliver()
        assertTarget("A", "new")
    }

    private fun tryCommands(id: String) {
        controller.actOnLocalModel(id, "shared", "Shared", "load")
        controller.recheckLocalModels(id)
        controller.switchModelSource(id, "local")
        val draft = ByokFormDraft(baseUrl = "https://example.invalid", modelId = "shared")
        controller.testByokConnection(id, draft)
        controller.fetchByokProviderModels(id, draft)
    }

    @Test
    fun loadingAndTimeoutBlockCommandsUntilRetryConfirmsB() {
        loadA()
        response = ActionResponseDto(ok = false, message = "B timeout")
        controller.selectComputer("B")
        assertTrue(state.computeLoading)
        assertNull(state.modelTargetId)
        tryCommands("A")
        tryCommands("B")
        assertEquals(emptyList<Pair<String, String>>(), commands)
        deliver()
        assertEquals("B", state.selectedComputerId)
        assertEquals("B timeout", state.computeError)
        assertNull(state.localModels)
        assertNull(state.systemTelemetry)
        assertNull(state.modelSource)
        tryCommands("B")
        response = success(snapshot("B"))
        controller.refreshCompute()
        deliver()
        assertTarget("B")
        tryCommands("A")
        tryCommands("B")
        assertEquals(
            listOf(
                "ops.models.act",
                "ops.models.recheck",
                "ops.modelSource.switch",
                "ops.modelSource.test",
                "ops.modelSource.byokModels",
            ).map { it to "B" },
            commands,
        )
        assertEquals(listOf("A", "B", "B"), requests.filter { it.first == "ops.compute.refresh" }.map { it.second })
    }

    @Test
    fun staleCardAndDialogsAreClearedOnSelection() {
        loadA()
        controller.openRemoveModelDialog(RemoveModelDialogState("A", "shared", "Shared"))
        controller.openByokSheet()
        controller.selectComputer("B")
        assertNull(state.localModels)
        assertNull(state.modelSource)
        assertNull(state.systemTelemetry)
        assertNull(state.removeModelDialog)
        assertFalse(state.byokSheetOpen)
    }

    @Test
    fun partialFailuresAndWrongHostSnapshotsAreNotActionable() {
        loadA()
        val a = snapshot("A")
        val b = snapshot("B")
        for (bad in listOf(
            b.copy(errors = OpsComputeErrorsDto(localModels = "B timeout")),
            b.copy(errors = OpsComputeErrorsDto(modelSource = "B timeout")),
            b.copy(offline = true),
            a,
            b.copy(localModels = a.localModels),
            b.copy(modelSource = a.modelSource),
            b.copy(systemTelemetry = a.systemTelemetry),
        )) {
            response = success(bad)
            controller.refreshCompute("B")
            deliver()
            assertEquals("B", state.selectedComputerId)
            assertNotNull(state.computeError)
            assertNull(state.modelTargetId)
            assertNull(state.localModels)
            assertNull(state.modelSource)
            assertNull(state.systemTelemetry)
            tryCommands("A")
            tryCommands("B")
            assertTrue(commands.isEmpty())
        }
    }

    @Test
    fun previousSelectionCannotUpdateModelsOrSourceAfterReturningToA() {
        loadA()
        val old = snapshot("A")
        response = success(
            OpsLocalModelActionResultDto(
                computerId = "A",
                localModels = old.localModels,
                conflict = OpsLocalModelConflictDto(canForce = true),
            ),
        )
        controller.actOnLocalModel("A", "shared", "Shared", "load")
        response = success(OpsLocalModelsRecheckDto(computerId = "A", localModels = old.localModels))
        controller.recheckLocalModels("A")
        response = success(OpsModelSourceDto(computerId = "A", modelSource = old.modelSource!!))
        controller.switchModelSource("A", "local")
        response = success(snapshot("B"))
        controller.selectComputer("B")
        deliver(3)
        assertTrue(state.modelBusyActions.isEmpty())
        assertFalse(state.modelSourceBusy)
        assertFalse(state.recheckBusy)
        response = success(snapshot("A", "new"))
        controller.selectComputer("A")
        deliver(3)
        repeat(3) { deliver() }
        assertNull(state.forceLoadDialog)
        assertTarget("A", "new")
    }

    @Test
    fun queuedCommandsCannotLeaveAfterSwitchingAwayAndBack() {
        loadA()
        pauseCommands = true
        tryCommands("A")
        assertEquals(5, queued.size)
        pauseCommands = false
        response = success(snapshot("B"))
        controller.selectComputer("B")
        deliver()
        response = success(snapshot("A", "new"))
        controller.selectComputer("A")
        deliver()
        queued.forEach { it.run() }
        assertTrue(commands.isEmpty())
        assertTarget("A", "new")
    }

    @Test
    fun mismatchedModelCommandResultsRequireRefresh() {
        val a = snapshot("A")
        response = success(snapshot("B"))
        controller.refreshCompute("B")
        deliver()
        response = success(OpsLocalModelsRecheckDto(computerId = "B", localModels = a.localModels))
        controller.recheckLocalModels("B")
        deliver()
        assertNull(state.modelTargetId)
        assertNotNull(state.computeError)
        tryCommands("A")
        tryCommands("B")
        assertEquals(listOf("ops.models.recheck" to "B"), commands)
    }

    @Test
    fun openingAnotherComputersSheetAlsoInvalidatesModels() {
        loadA()
        response = success(snapshot("B"))
        controller.openPermissionsSheet("B")
        assertEquals("B", state.selectedComputerId)
        assertNull(state.modelTargetId)
        deliver()
        assertTarget("B")
        controller.dismissPermissionsSheet()
        controller.openBrowserSheet("A")
        assertEquals("A", state.selectedComputerId)
        assertNull(state.modelTargetId)
        assertNull(state.localModels)
    }
}

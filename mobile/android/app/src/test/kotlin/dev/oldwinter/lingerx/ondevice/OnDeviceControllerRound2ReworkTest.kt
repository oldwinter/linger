package dev.oldwinter.lingerx.ondevice

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class OnDeviceControllerRound2ReworkTest {

    private class RecordingDispatcher : ModelDownloadDispatcher {
        data class StartCall(val modelId: String, val mirror: DownloadMirrorSource, val allowMeteredOnce: Boolean)
        val starts = CopyOnWriteArrayList<StartCall>()
        val cancels = CopyOnWriteArrayList<String>()

        override fun startDownload(modelId: String, mirror: DownloadMirrorSource) {
            starts += StartCall(modelId, mirror, allowMeteredOnce = false)
        }

        override fun startDownload(modelId: String, mirror: DownloadMirrorSource, allowMeteredOnce: Boolean) {
            starts += StartCall(modelId, mirror, allowMeteredOnce = allowMeteredOnce)
        }

        override fun cancelDownload(modelId: String) {
            cancels += modelId
        }
    }

    private class NoOpEngine : OnDeviceInferenceEngine {
        override val engineFamily: OnDeviceEngineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML
        override val loadedModelId: String? = null
        override val loadedModelName: String? = null
        override val activeBackendLabel: String = ""
        override suspend fun loadModel(
            spec: OnDeviceModelSpec,
            modelFile: File,
            accelerator: AcceleratorPreference,
            maxContextTokens: Int,
            cpuThreads: Int,
        ): EngineLoadResult = EngineLoadResult(spec.id, spec.displayName, "CPU", false, 1L, engineFamily)
        override suspend fun generateChatTurn(
            sessionId: String,
            historyBeforePrompt: List<LocalChatMessage>,
            userPrompt: String,
            systemInstruction: String,
            enableThinking: Boolean,
            enableLocalTools: Boolean,
            callbacks: GenerationChunkCallbacks,
        ): LocalInferenceMetrics = LocalInferenceMetrics()
        override suspend fun generateStatelessCompletion(
            messages: List<Pair<String, String>>,
            temperature: Double?,
            maxTokens: Int?,
            onDelta: (String) -> Unit,
        ): LocalInferenceMetrics = LocalInferenceMetrics()
        override fun cancelActiveGeneration() = Unit
        override fun resetConversation(sessionId: String?) = Unit
        override suspend fun unload() = Unit
        override fun handleTrimMemory(level: Int) = Unit
        override fun close() = Unit
    }

    private class BlockingOnDeviceEngine(
        private val targetModelId: String,
        private val startedGate: CompletableDeferred<Unit>,
        private val releaseGate: CompletableDeferred<Unit>,
        private val onCancel: () -> Unit,
    ) : OnDeviceInferenceEngine {
        override val engineFamily: OnDeviceEngineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML
        override var loadedModelId: String? = targetModelId
        override var loadedModelName: String? = "Imported Test GGUF"
        override var activeBackendLabel: String = "Vulkan + SME2"
        val cancelCalls = AtomicInteger(0)

        override suspend fun loadModel(
            spec: OnDeviceModelSpec,
            modelFile: File,
            accelerator: AcceleratorPreference,
            maxContextTokens: Int,
            cpuThreads: Int,
        ): EngineLoadResult {
            loadedModelId = spec.id
            loadedModelName = spec.displayName
            return EngineLoadResult(spec.id, spec.displayName, activeBackendLabel, false, 1L, engineFamily)
        }

        override suspend fun generateChatTurn(
            sessionId: String,
            historyBeforePrompt: List<LocalChatMessage>,
            userPrompt: String,
            systemInstruction: String,
            enableThinking: Boolean,
            enableLocalTools: Boolean,
            callbacks: GenerationChunkCallbacks,
        ): LocalInferenceMetrics {
            startedGate.complete(Unit)
            releaseGate.await()
            return LocalInferenceMetrics(backendLabel = activeBackendLabel)
        }

        override suspend fun generateStatelessCompletion(
            messages: List<Pair<String, String>>,
            temperature: Double?,
            maxTokens: Int?,
            onDelta: (String) -> Unit,
        ): LocalInferenceMetrics = LocalInferenceMetrics()

        override fun cancelActiveGeneration() {
            cancelCalls.incrementAndGet()
            onCancel()
            releaseGate.complete(Unit)
        }

        override fun resetConversation(sessionId: String?) = Unit
        override suspend fun unload() { loadedModelId = null }
        override fun handleTrimMemory(level: Int) = Unit
        override fun close() = Unit
    }

    private fun gib(n: Long): Long = n * 1024L * 1024L * 1024L

    @Test
    fun `evaluateDownloadPreflightAsync runs off caller thread and evaluates battery and thermal even when Wi-Fi-only blocks`() = runBlocking {
        val root = Files.createTempDirectory("linger-preflight-async").toFile()
        val ioExec = Executors.newSingleThreadExecutor { r -> Thread(r, "test-io-preflight-worker") }
        val ioDispatcher = ioExec.asCoroutineDispatcher()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(40) })
            val observedThread = AtomicReference<String>("")
            val hw = DeviceHardwareProfile(
                totalRamBytes = gib(12),
                availableRamBytes = gib(6),
                batteryPercent = 10,
                charging = false,
                thermalStatus = "serious",
            )
            val controller = OnDeviceController(
                appContext = null,
                scope = scope,
                store = store,
                storage = storage,
                nativePackManager = null,
                hardwareProvider = { hw },
                desktopNotesProvider = { emptyList() },
                engineOverride = NoOpEngine(),
                openAiClient = LocalOpenAiLoopbackClient(),
                piClient = PhonePiBridgeClient(),
                downloadDispatcher = RecordingDispatcher(),
                isMeteredNetworkProvider = {
                    observedThread.set(Thread.currentThread().name)
                    true
                },
                onShowToast = { _, _ -> },
                token = OnDeviceControllerInternalToken,
                ioDispatcher = ioDispatcher,
            )
            controller.setDownloadGuards(wifiOnly = true, pauseOnLowBattery = true, pauseOnThermal = true)

            val callerThread = Thread.currentThread().name
            val eval = controller.evaluateDownloadPreflightAsync("spark-x2.6-4b-q4km")
            assertNotNull(eval)
            assertTrue(
                "Expected injected IO dispatcher thread, got '${observedThread.get()}'",
                observedThread.get().startsWith("test-io-preflight-worker"),
            )
            assertTrue("Must run off caller thread", observedThread.get() != callerThread)

            val (result, isMetered) = eval!!
            assertTrue(isMetered)
            assertFalse(result.allowed)
            assertTrue(result.storageOk)
            assertTrue(result.wifiBlocked)
            assertFalse("Battery guard must still be evaluated when Wi-Fi-only blocks", result.batteryOk)
            assertFalse("Thermal guard must still be evaluated when Wi-Fi-only blocks", result.thermalOk)
        } finally {
            scope.cancel()
            ioExec.shutdownNow()
            root.deleteRecursively()
        }
    }

    @Test
    fun `startDownload allowMeteredOnce permits single cellular download without mutating global wifiOnlyDownloads and still enforces battery guard`() = runBlocking {
        val root = Files.createTempDirectory("linger-metered-once").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(40) })
            val dispatcher = RecordingDispatcher()
            val hwRef = AtomicReference(
                DeviceHardwareProfile(
                    totalRamBytes = gib(12),
                    availableRamBytes = gib(6),
                    batteryPercent = 80,
                    charging = false,
                    thermalStatus = "nominal",
                ),
            )
            val controller = OnDeviceController(
                appContext = null,
                scope = scope,
                store = store,
                storage = storage,
                nativePackManager = null,
                hardwareProvider = { hwRef.get() },
                desktopNotesProvider = { emptyList() },
                engineOverride = NoOpEngine(),
                openAiClient = LocalOpenAiLoopbackClient(),
                piClient = PhonePiBridgeClient(),
                downloadDispatcher = dispatcher,
                isMeteredNetworkProvider = { true },
                onShowToast = { _, _ -> },
                token = OnDeviceControllerInternalToken,
            )
            controller.setDownloadGuards(wifiOnly = true, pauseOnLowBattery = true, pauseOnThermal = true)

            // Default startDownload is blocked by Wi-Fi-only guard.
            controller.startDownload("spark-x2.6-4b-q4km")
            assertEquals(0, dispatcher.starts.size)
            assertTrue(controller.state.value.config.wifiOnlyDownloads)

            // One-time cellular override succeeds AND keeps global wifiOnlyDownloads = true!
            controller.startDownload("spark-x2.6-4b-q4km", allowMeteredOnce = true)
            assertEquals(1, dispatcher.starts.size)
            assertTrue(dispatcher.starts[0].allowMeteredOnce)
            assertTrue("Global wifiOnlyDownloads must remain true", controller.state.value.config.wifiOnlyDownloads)

            // Even with allowMeteredOnce = true, low battery MUST still block!
            controller.cancelDownload("spark-x2.6-4b-q4km")
            hwRef.set(hwRef.get().copy(batteryPercent = 10, charging = false))
            controller.refreshHardwareAndDisk()
            for (i in 0 until 40) {
                if (controller.state.value.hardware.batteryPercent == 10) break
                Thread.sleep(25)
            }
            assertEquals(10, controller.state.value.hardware.batteryPercent)
            controller.startDownload("qwen3-0.6b", allowMeteredOnce = true)
            assertEquals("Battery guard must still block allowMeteredOnce", 1, dispatcher.starts.size)
            assertEquals(DownloadPhase.FAILED, controller.state.value.downloads["qwen3-0.6b"]?.phase)
        } finally {
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun `discardDownload cleans up partial part and meta files and resets to NOT_DOWNLOADED unlike cancelDownload`() = runBlocking {
        val root = Files.createTempDirectory("linger-discard-dl").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(40) })
            val dispatcher = RecordingDispatcher()
            val spec = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
            val artifact = spec.resolvedArtifacts().first()
            val partFile = storage.artifactPartFile(spec, artifact).apply {
                parentFile?.mkdirs()
                writeBytes(ByteArray(4096) { 0x1A })
            }
            val metaFile = storage.artifactMetaFile(spec, artifact).apply {
                writeText("{\"etag\":\"abc\"}")
            }

            val controller = OnDeviceController(
                appContext = null,
                scope = scope,
                store = store,
                storage = storage,
                nativePackManager = null,
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                desktopNotesProvider = { emptyList() },
                engineOverride = NoOpEngine(),
                openAiClient = LocalOpenAiLoopbackClient(),
                piClient = PhonePiBridgeClient(),
                downloadDispatcher = dispatcher,
                isMeteredNetworkProvider = { false },
                onShowToast = { _, _ -> },
                token = OnDeviceControllerInternalToken,
                ioDispatcher = Dispatchers.Unconfined,
            )

            // Pause (`cancelDownload`) preserves `.part` checkpoint for resume.
            controller.cancelDownload(spec.id)
            assertTrue("Pause must keep .part file", partFile.exists())
            assertEquals(DownloadPhase.PAUSED, storage.currentDownloadState(spec).phase)

            // Discard (`discardDownload`) cancels AND deletes `.part` + `.meta.json` and resets state to NOT_DOWNLOADED.
            controller.discardDownload(spec.id)
            assertFalse("Discard must delete .part file", partFile.exists())
            assertFalse("Discard must delete .meta.json file", metaFile.exists())
            assertEquals(DownloadPhase.NOT_DOWNLOADED, controller.state.value.downloads[spec.id]?.phase)
            assertEquals(0L, controller.state.value.downloads[spec.id]?.downloadedBytes)
            assertTrue(dispatcher.cancels.contains(spec.id))
        } finally {
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun `switching execution source while generating cancels the OLD active source before switching config`() = runBlocking {
        val root = Files.createTempDirectory("linger-source-switch-race").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(40) })

            val importedId = "imported-local-test-gguf"
            val fakeWeight = File(root, "models/imported/local.gguf").apply {
                parentFile?.mkdirs()
                writeBytes(ByteArray(128) { 0x55 })
            }
            val importedSpec = OnDeviceModelSpec(
                id = importedId,
                displayName = "Imported Test GGUF",
                family = "Spark 2.5",
                fileName = "local.gguf",
                expectedSizeBytes = 128L,
                estimatedRamMb = 1024,
                defaultContextTokens = 4096,
                quantization = "Q4_K_M",
                tier = ModelTierBadge.IMPORTED,
                isImported = true,
                localPathOverride = fakeWeight.absolutePath,
            )
            store.saveImportedModels(listOf(importedSpec))

            val started = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            val sourceAtCancelTime = AtomicReference<LocalExecutionSource?>(null)
            lateinit var controller: OnDeviceController
            val cancelTriggered = AtomicBoolean(false)

            val engine = BlockingOnDeviceEngine(importedId, started, release) {
                cancelTriggered.set(true)
                sourceAtCancelTime.set(controller.state.value.config.activeSource)
            }

            controller = OnDeviceController(
                appContext = null,
                scope = scope,
                store = store,
                storage = storage,
                nativePackManager = null,
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                desktopNotesProvider = { emptyList() },
                engineOverride = engine,
                openAiClient = LocalOpenAiLoopbackClient(),
                piClient = PhonePiBridgeClient(),
                downloadDispatcher = RecordingDispatcher(),
                isMeteredNetworkProvider = { false },
                onShowToast = { _, _ -> },
                token = OnDeviceControllerInternalToken,
            )
            controller.selectModel(importedId)
            controller.selectExecutionSource(LocalExecutionSource.ON_DEVICE_LITERT)

            controller.sendMessage("Test active turn")
            withTimeout(5_000L) { started.await() }
            assertTrue(controller.state.value.isGenerating)

            // Switch source mid-generation -> must cancel ON_DEVICE_LITERT BEFORE updating activeSource!
            controller.selectExecutionSource(LocalExecutionSource.LOCAL_OPENAI_SERVER)

            assertTrue("Old engine cancelActiveGeneration must be invoked", cancelTriggered.get())
            assertEquals(1, engine.cancelCalls.get())
            assertEquals(
                "Cancellation must run while activeSource is still ON_DEVICE_LITERT",
                LocalExecutionSource.ON_DEVICE_LITERT,
                sourceAtCancelTime.get(),
            )
            assertEquals(LocalExecutionSource.LOCAL_OPENAI_SERVER, controller.state.value.config.activeSource)
        } finally {
            scope.cancel()
            root.deleteRecursively()
        }
    }
}

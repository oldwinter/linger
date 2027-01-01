package dev.oldwinter.lingerx.ondevice

import androidx.work.NetworkType
import dev.oldwinter.lingerx.core.INFER_PACK_BASE_PINNED_ENGINE_VERSION
import dev.oldwinter.lingerx.core.NativePackInstallSource
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.core.NativePackSpec
import dev.oldwinter.lingerx.core.NativePackUiState
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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

    private fun withImportedModel(
        gguf: Boolean,
        beforeLoad: suspend () -> Unit,
        check: suspend (OnDeviceController, MutableStateFlow<NativePackUiState>, LocalChatStore) -> Unit,
    ) = runBlocking {
        val root = Files.createTempDirectory("linger-auto-load").toFile()
        val job = SupervisorJob()
        val scope = CoroutineScope(coroutineContext + job)
        try {
            val file = File(root, if (gguf) "vision.gguf" else "tiny.litertlm").apply { writeBytes(ByteArray(2048)) }
            val model = OnDeviceModelSpec(
                id = "imported_test", displayName = "Imported", family = "Test", fileName = file.name,
                expectedSizeBytes = file.length(), estimatedRamMb = 1024, defaultContextTokens = 4096,
                quantization = "Q4", tier = ModelTierBadge.IMPORTED, isImported = true,
                localPathOverride = file.absolutePath, supportsVision = gguf,
                engineFamily = if (gguf) OnDeviceEngineFamily.LINGER_FAST_GGML else OnDeviceEngineFamily.LITERT_LM,
                artifactFormat = if (gguf) ModelArtifactFormat.GGUF_SINGLE else ModelArtifactFormat.LITERTLM,
            )
            val store = LocalChatStore(root).apply { saveImportedModels(listOf(model)) }
            val initial = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)
            val pack = MutableStateFlow(
                if (gguf) initial.copy(phase = NativePackPhase.READY, installSource = NativePackInstallSource.SPLIT_INSTALLED)
                else initial,
            )
            val engine = object : OnDeviceInferenceEngine by NoOpEngine() {
                override suspend fun loadBundle(bundle: EngineModelBundle, options: EngineLoadOptions): EngineLoadResult {
                    beforeLoad()
                    return EngineLoadResult(model.id, model.displayName, "CPU", false, 1L, model.engineFamily)
                }
            }
            val hardware = DeviceHardwareProfile(
                totalRamBytes = gib(12), availableRamBytes = gib(6), androidApiLevel = 35, supportsFastGgmlEngine = true,
            )
            OnDeviceController(
                appContext = null, scope = scope, store = store, storage = OnDeviceModelStorage(File(root, "models")),
                nativePackManager = null, hardwareProvider = { hardware }, desktopNotesProvider = { emptyList() },
                engineOverride = engine, openAiClient = LocalOpenAiLoopbackClient(), piClient = PhonePiBridgeClient(),
                downloadDispatcher = RecordingDispatcher(), isMeteredNetworkProvider = { false }, onShowToast = { _, _ -> },
                token = OnDeviceControllerInternalToken, inferPackStateFlowProvider = { pack },
                inferPackReadyProvider = { pack.value.isReady },
            ).use { controller ->
                controller.selectModel(model.id)
                withTimeout(5_000L) { check(controller, pack, store) }
            }
        } finally {
            job.cancelAndJoin()
            root.deleteRecursively()
        }
    }

    @Test
    fun lateGgufLoadFailureKeepsDraftAndImagesUntilSuccessfulRetry() {
        val loadStarted = CompletableDeferred<Unit>()
        val releaseLoad = CompletableDeferred<Unit>()
        var attempts = 0
        withImportedModel(gguf = true, beforeLoad = {
            if (++attempts == 1) {
                loadStarted.complete(Unit)
                releaseLoad.await()
                throw UnsatisfiedLinkError("dlopen failed: cannot locate symbol vkCreateBuffer")
            }
        }) { controller, _, store ->
            val text = "  describe this  "
            val images = listOf(LocalImageAttachment("/cache/vision.jpg"))
            var draft = text
            var pendingImages = images
            fun send() = controller.sendMessage(draft, pendingImages, onTurnCommitted = {
                draft = ""
                pendingImages = emptyList()
            })
            assertTrue(send())
            loadStarted.await()
            assertEquals(text, draft)
            assertEquals(images, pendingImages)
            releaseLoad.complete(Unit)
            val failed = controller.state.first { !it.isGenerating }
            assertEquals(EngineErrorKind.INFER_PACK_LOAD_FAILED, failed.engineErrorKind)
            assertTrue(failed.activeSession!!.messages.isEmpty())
            assertTrue(store.loadSessions().single().messages.isEmpty())
            assertEquals(text, draft)
            assertEquals(images, pendingImages)

            assertTrue(send())
            val sent = controller.state.first { !it.isGenerating }.activeSession!!.messages.first()
            assertEquals(text.trim(), sent.content)
            assertEquals(images, sent.imageAttachments)
            assertEquals("", draft)
            assertTrue(pendingImages.isEmpty())
            assertEquals(2, attempts)
        }
    }

    @Test
    fun packReadyPreservesTypedLiteRtErrorWithIdenticalText() = withImportedModel(
        gguf = false,
        beforeLoad = { throw IllegalStateException(LingerInferNative.MISSING_INFER_PACK_MESSAGE) },
    ) { controller, pack, _ ->
        controller.loadModel(controller.state.value.config.selectedModelId)
        val error = controller.state.first { it.enginePhase == EngineRuntimePhase.ERROR }
        assertEquals(EngineErrorKind.GENERIC, error.engineErrorKind)
        pack.value = pack.value.copy(phase = NativePackPhase.READY, installSource = NativePackInstallSource.SPLIT_INSTALLED)
        val ready = controller.state.first { it.inferPack.isReady }
        assertEquals(EngineRuntimePhase.ERROR, ready.enginePhase)
        assertEquals(EngineErrorKind.GENERIC, ready.engineErrorKind)
        assertEquals(LingerInferNative.MISSING_INFER_PACK_MESSAGE, ready.engineError)
    }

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

    @Test
    fun `ModelDownloadServiceCoordinator discardDownload waits for live job exit suppresses paused resurrection and purges partial files`() = runBlocking {
        val root = Files.createTempDirectory("linger-coord-discard-race").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val listenerId = "test-discard-race-listener"
        ModelDownloadServiceBus.clearStateForTesting()
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(40) })
            val spec = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
            val artifact = spec.resolvedArtifacts().first()
            val partFile = storage.artifactPartFile(spec, artifact)
            val metaFile = storage.artifactMetaFile(spec, artifact)

            val cancelledResumes = CopyOnWriteArrayList<String>()
            val idleStops = AtomicInteger(0)
            val runnerStarted = CompletableDeferred<Unit>()
            val cancelReached = CompletableDeferred<Unit>()
            val allowRunnerExit = CompletableDeferred<Unit>()
            val runnerExited = AtomicBoolean(false)
            val pausedEmissionAttempted = AtomicBoolean(false)

            val coordinator = ModelDownloadServiceCoordinator(
                scope = scope,
                store = store,
                storage = storage,
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                isMeteredNetworkProvider = { false },
                enqueueResume = { _, _, _ -> },
                cancelResume = { id -> cancelledResumes += id },
                onIdleStop = { idleStops.incrementAndGet() },
                downloadRunner = { dlSpec, mirror, _, _, _, onProgress ->
                    partFile.parentFile?.mkdirs()
                    partFile.writeBytes(ByteArray(4096) { 0x33 })
                    metaFile.writeText("{\"etag\":\"live-etag\"}")
                    onProgress(
                        ModelDownloadProgress(
                            modelId = dlSpec.id,
                            phase = DownloadPhase.DOWNLOADING,
                            downloadedBytes = 4096L,
                            totalBytes = dlSpec.expectedSizeBytes,
                            activeMirror = mirror,
                        ),
                    )
                    runnerStarted.complete(Unit)
                    try {
                        CompletableDeferred<Unit>().await()
                    } catch (ce: CancellationException) {
                        withContext(NonCancellable) {
                            cancelReached.complete(Unit)
                            allowRunnerExit.await()
                            // Simulate ModelDownloadManager multi-file pause emission + late write during cancel.
                            partFile.writeBytes(ByteArray(8192) { 0x44 })
                            pausedEmissionAttempted.set(true)
                            onProgress(
                                ModelDownloadProgress(
                                    modelId = dlSpec.id,
                                    phase = DownloadPhase.PAUSED,
                                    downloadedBytes = 8192L,
                                    totalBytes = dlSpec.expectedSizeBytes,
                                    activeMirror = mirror,
                                ),
                            )
                        }
                        throw ce
                    } finally {
                        runnerExited.set(true)
                    }
                    @Suppress("UNREACHABLE_CODE")
                    storage.modelFile(dlSpec)
                },
            )

            assertTrue(coordinator.startDownload(spec.id, DownloadMirrorSource.MODELSCOPE))
            withTimeout(5_000L) { runnerStarted.await() }
            assertTrue(coordinator.hasActiveDownloads())

            val phasesAfterDiscard = CopyOnWriteArrayList<DownloadPhase>()
            ModelDownloadServiceBus.register(listenerId) { progress ->
                if (progress.modelId == spec.id) {
                    phasesAfterDiscard += progress.phase
                }
            }

            // Trigger discard while download is actively running.
            val discardJob = coordinator.discardDownload(spec.id)
            assertNotNull(discardJob)
            withTimeout(5_000L) { cancelReached.await() }

            // Service must stay active and NOT invoke onIdleStop before discard finishes!
            assertTrue("Coordinator must remain active while discard waits for cancelAndJoin", coordinator.hasActiveDownloads())
            assertEquals("Service must not stop before discard completes", 0, idleStops.get())
            assertFalse("Runner has not exited yet", runnerExited.get())

            // Allow live download runner to finish its cancellation unwinding (including simulated PAUSED emission).
            allowRunnerExit.complete(Unit)
            withTimeout(5_000L) { discardJob!!.join() }

            assertTrue("Discard must wait until live runner exits", runnerExited.get())
            assertTrue("Simulated multi-file PAUSED callback must have executed during cancel", pausedEmissionAttempted.get())
            assertFalse("Partial .part file must be purged after runner exits", partFile.exists())
            assertFalse("Partial .meta.json file must be purged after runner exits", metaFile.exists())
            assertTrue("WorkManager resume must be cancelled on discard", cancelledResumes.contains(spec.id))
            assertEquals(
                "Zero DOWNLOADING/PAUSED/FAILED emissions allowed after discard starts",
                listOf(DownloadPhase.NOT_DOWNLOADED),
                phasesAfterDiscard.toList(),
            )
            assertEquals(DownloadPhase.NOT_DOWNLOADED, ModelDownloadServiceBus.current(spec.id)?.phase)
            assertFalse(coordinator.hasActiveDownloads())
            assertEquals("Service must stop once discard completes", 1, idleStops.get())

            // Also verify discard works when download is already paused/idle (no live job).
            phasesAfterDiscard.clear()
            partFile.parentFile?.mkdirs()
            partFile.writeBytes(ByteArray(2048) { 0x55 })
            metaFile.writeText("{\"etag\":\"paused-etag\"}")
            val idleDiscardJob = coordinator.discardDownload(spec.id)
            assertNotNull(idleDiscardJob)
            withTimeout(5_000L) { idleDiscardJob!!.join() }
            assertFalse("Idle discard must delete .part", partFile.exists())
            assertFalse("Idle discard must delete .meta.json", metaFile.exists())
            assertEquals(listOf(DownloadPhase.NOT_DOWNLOADED), phasesAfterDiscard.toList())
            assertEquals(2, idleStops.get())
        } finally {
            ModelDownloadServiceBus.unregister(listenerId)
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun `ModelDownloadServiceCoordinator timeout WorkManager handoff preserves exact allowMeteredOnce without conflating wifiOnly`() = runBlocking {
        val root = Files.createTempDirectory("linger-coord-timeout-metered").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        ModelDownloadServiceBus.clearStateForTesting()
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(40) })

            data class EnqueuedResume(
                val modelId: String,
                val mirror: DownloadMirrorSource,
                val wifiOnly: Boolean,
                val allowMeteredOnce: Boolean,
            )

            // Path 1: Normal download with global wifiOnlyDownloads = false and allowMeteredOnce = false.
            store.saveConfig(store.loadConfig(DeviceHardwareProfile()).copy(wifiOnlyDownloads = false))
            val enqueuedPath1 = CopyOnWriteArrayList<EnqueuedResume>()
            val started1 = CompletableDeferred<Unit>()
            val coord1 = ModelDownloadServiceCoordinator(
                scope = scope,
                store = store,
                storage = storage,
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                isMeteredNetworkProvider = { true },
                enqueueResume = { _, _, _ -> },
                cancelResume = {},
                enqueueResumeWithOverride = { id, mirror, wifiOnly, allowOnce ->
                    enqueuedPath1 += EnqueuedResume(id, mirror, wifiOnly, allowOnce)
                },
                downloadRunner = { dlSpec, _, _, _, _, _ ->
                    started1.complete(Unit)
                    CompletableDeferred<Unit>().await()
                    @Suppress("UNREACHABLE_CODE")
                    storage.modelFile(dlSpec)
                },
            )
            assertTrue(coord1.startDownload("spark-x2.6-4b-q4km", DownloadMirrorSource.MODELSCOPE, allowMeteredOnce = false))
            withTimeout(5_000L) { started1.await() }
            coord1.handleTimeout()

            assertEquals(1, enqueuedPath1.size)
            val req1 = enqueuedPath1[0]
            assertFalse("Global wifiOnlyDownloads was false", req1.wifiOnly)
            assertFalse("Normal download must NOT set allowMeteredOnce=true", req1.allowMeteredOnce)

            val data1 = ModelDownloadForegroundService.buildResumeWorkInputData(req1.modelId, req1.mirror, req1.allowMeteredOnce)
            val constraints1 = ModelDownloadForegroundService.buildResumeWorkConstraints(req1.wifiOnly, req1.allowMeteredOnce)
            assertFalse(
                "EXTRA_ALLOW_METERED_ONCE must be false when download did not use one-time override",
                data1.getBoolean(ModelDownloadForegroundService.EXTRA_ALLOW_METERED_ONCE, true),
            )
            assertEquals(NetworkType.CONNECTED, constraints1.requiredNetworkType)
            assertTrue(
                "If user later enables wifiOnlyDownloads=true, resume worker must enforce Wi-Fi-only",
                ModelDownloadForegroundService.effectiveResumeWifiOnly(globalWifiOnly = true, inputData = data1),
            )

            // Path 2: Explicit one-time cellular override with global wifiOnlyDownloads = true and allowMeteredOnce = true.
            store.saveConfig(store.loadConfig(DeviceHardwareProfile()).copy(wifiOnlyDownloads = true))
            val enqueuedPath2 = CopyOnWriteArrayList<EnqueuedResume>()
            val started2 = CompletableDeferred<Unit>()
            val coord2 = ModelDownloadServiceCoordinator(
                scope = scope,
                store = store,
                storage = storage,
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                isMeteredNetworkProvider = { true },
                enqueueResume = { _, _, _ -> },
                cancelResume = {},
                enqueueResumeWithOverride = { id, mirror, wifiOnly, allowOnce ->
                    enqueuedPath2 += EnqueuedResume(id, mirror, wifiOnly, allowOnce)
                },
                downloadRunner = { dlSpec, _, _, _, _, _ ->
                    started2.complete(Unit)
                    CompletableDeferred<Unit>().await()
                    @Suppress("UNREACHABLE_CODE")
                    storage.modelFile(dlSpec)
                },
            )
            assertTrue(coord2.startDownload("spark-x2.6-4b-q4km", DownloadMirrorSource.HF_MIRROR, allowMeteredOnce = true))
            withTimeout(5_000L) { started2.await() }
            coord2.handleTimeout()

            assertEquals(1, enqueuedPath2.size)
            val req2 = enqueuedPath2[0]
            assertTrue("Global wifiOnlyDownloads remains true", req2.wifiOnly)
            assertTrue("One-time cellular override must be preserved across timeout", req2.allowMeteredOnce)

            val data2 = ModelDownloadForegroundService.buildResumeWorkInputData(req2.modelId, req2.mirror, req2.allowMeteredOnce)
            val constraints2 = ModelDownloadForegroundService.buildResumeWorkConstraints(req2.wifiOnly, req2.allowMeteredOnce)
            assertTrue(data2.getBoolean(ModelDownloadForegroundService.EXTRA_ALLOW_METERED_ONCE, false))
            assertEquals(NetworkType.CONNECTED, constraints2.requiredNetworkType)
            assertFalse(
                "One-time cellular override allows resume worker to proceed on metered network",
                ModelDownloadForegroundService.effectiveResumeWifiOnly(globalWifiOnly = true, inputData = data2),
            )

            // Sanity check: strict Wi-Fi-only without override requires UNMETERED network.
            val strictConstraints = ModelDownloadForegroundService.buildResumeWorkConstraints(
                wifiOnly = true,
                allowMeteredOnce = false,
            )
            assertEquals(NetworkType.UNMETERED, strictConstraints.requiredNetworkType)
        } finally {
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun `ModelDownloadServiceCoordinator duplicate startDownload does not overwrite active mirror or allowMeteredOnce`() = runBlocking {
        val root = Files.createTempDirectory("linger-coord-dup-start").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        ModelDownloadServiceBus.clearStateForTesting()
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(40) })
            store.saveConfig(store.loadConfig(DeviceHardwareProfile()).copy(wifiOnlyDownloads = true))

            val started = CompletableDeferred<Unit>()
            val runnerStarts = AtomicInteger(0)
            val enqueued = CopyOnWriteArrayList<Triple<String, DownloadMirrorSource, Boolean>>()

            val coordinator = ModelDownloadServiceCoordinator(
                scope = scope,
                store = store,
                storage = storage,
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                isMeteredNetworkProvider = { true },
                enqueueResume = { _, _, _ -> },
                cancelResume = {},
                enqueueResumeWithOverride = { id, mirror, _, allowOnce ->
                    enqueued += Triple(id, mirror, allowOnce)
                },
                downloadRunner = { dlSpec, _, _, _, _, _ ->
                    runnerStarts.incrementAndGet()
                    started.complete(Unit)
                    CompletableDeferred<Unit>().await()
                    @Suppress("UNREACHABLE_CODE")
                    storage.modelFile(dlSpec)
                },
            )

            assertTrue(coordinator.startDownload("spark-x2.6-4b-q4km", DownloadMirrorSource.MODELSCOPE, allowMeteredOnce = true))
            withTimeout(5_000L) { started.await() }

            // Duplicate startDownload with conflicting mirror & allowMeteredOnce must be ignored without mutating metadata.
            assertTrue(coordinator.startDownload("spark-x2.6-4b-q4km", DownloadMirrorSource.HUGGINGFACE, allowMeteredOnce = false))
            assertEquals(1, runnerStarts.get())

            coordinator.handleTimeout()
            assertEquals(
                listOf(Triple("spark-x2.6-4b-q4km", DownloadMirrorSource.MODELSCOPE, true)),
                enqueued.toList(),
            )
        } finally {
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun `AndroidModelDownloadDispatcher and OnDeviceController delegate discardDownload to service without local race`() = runBlocking {
        val root = Files.createTempDirectory("linger-controller-discard-delegate").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        ModelDownloadServiceBus.clearStateForTesting()
        try {
            // Verify AndroidModelDownloadDispatcher routes ACTION_DISCARD & cancels WorkManager resume.
            val commands = CopyOnWriteArrayList<ModelDownloadCommand>()
            val workCancels = CopyOnWriteArrayList<String>()
            val okDispatcher = AndroidModelDownloadDispatcher(
                foregroundStarter = { commands += it },
                serviceStarter = { commands += it },
                workCanceller = { workCancels += it },
            )
            assertTrue(okDispatcher.discardDownload("spark-x2.6-4b-q4km"))
            assertEquals(listOf("spark-x2.6-4b-q4km"), workCancels.toList())
            assertEquals(
                listOf(ModelDownloadCommand(ModelDownloadForegroundService.ACTION_DISCARD, "spark-x2.6-4b-q4km", null)),
                commands.toList(),
            )

            // When startService fails (e.g. background restriction), discardDownload returns false for safe local fallback.
            val failingDispatcher = AndroidModelDownloadDispatcher(
                foregroundStarter = {},
                serviceStarter = { throw IllegalStateException("Background start restricted") },
                workCanceller = { workCancels += it },
            )
            assertFalse(failingDispatcher.discardDownload("spark-x2.6-4b-q4km"))

            // When dispatcher accepts discard ownership (returns true), controller waits for service bus NOT_DOWNLOADED instead of racing local deletion.
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(40) })
            val spec = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
            val artifact = spec.resolvedArtifacts().first()
            val partFile = storage.artifactPartFile(spec, artifact).apply {
                parentFile?.mkdirs()
                writeBytes(ByteArray(1024) { 0x77 })
            }
            val discardedIds = CopyOnWriteArrayList<String>()
            val serviceOwnedDispatcher = object : ModelDownloadDispatcher {
                override fun startDownload(modelId: String, mirror: DownloadMirrorSource) = Unit
                override fun cancelDownload(modelId: String) = Unit
                override fun discardDownload(modelId: String): Boolean {
                    discardedIds += modelId
                    return true
                }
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
                downloadDispatcher = serviceOwnedDispatcher,
                isMeteredNetworkProvider = { false },
                onShowToast = { _, _ -> },
                token = OnDeviceControllerInternalToken,
                ioDispatcher = Dispatchers.Unconfined,
            )
            controller.discardDownload(spec.id)
            assertEquals(listOf(spec.id), discardedIds.toList())
            assertTrue("Controller must not race service by deleting partial file locally when service took ownership", partFile.exists())

            // Service coordinator finishes discard and emits NOT_DOWNLOADED on bus -> controller state converges.
            storage.discardPartialDownload(spec)
            ModelDownloadServiceBus.emit(storage.currentDownloadState(spec))
            assertEquals(DownloadPhase.NOT_DOWNLOADED, controller.state.value.downloads[spec.id]?.phase)
            assertEquals(0L, controller.state.value.downloads[spec.id]?.downloadedBytes)
        } finally {
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun `loadModel blocks uninstalled infer_pack_base_arm64 without dlopen or duplicate toast, and clears error on pack ready`() = runBlocking {
        val root = Files.createTempDirectory("linger-infer-pack-gate").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(40) })
            val importedFile = File(root, "Spark-X2.6-4B-Q4_K_M.gguf").apply {
                writeBytes(ByteArray(2048) { 0x42 })
            }
            val importedSpark = OnDeviceModelSpec(
                id = "imported_spark_test",
                displayName = "Spark-X2.6-4B Q4_K_M",
                family = "Spark 2.5",
                fileName = importedFile.name,
                expectedSizeBytes = importedFile.length(),
                estimatedRamMb = 3800,
                defaultContextTokens = 8192,
                quantization = "Q4_K_M",
                tier = ModelTierBadge.IMPORTED,
                isImported = true,
                localPathOverride = importedFile.absolutePath,
                engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
                artifactFormat = ModelArtifactFormat.GGUF_SINGLE,
            )
            store.saveImportedModels(listOf(importedSpark))

            val inferPackFlow = MutableStateFlow(NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64))
            val hwProbeCount = AtomicInteger(0)
            val hwRef = AtomicReference(
                DeviceHardwareProfile(
                    totalRamBytes = gib(12),
                    availableRamBytes = gib(3),
                    socModel = "MT6993",
                    isMediaTek = true,
                    dimensityTier = "9500",
                    androidApiLevel = 35,
                    supportsFastGgmlEngine = true,
                ),
            )
            val engineLoadCalls = AtomicInteger(0)
            val engineShouldThrowRawDlopen = AtomicBoolean(false)
            val toasts = CopyOnWriteArrayList<Pair<String, Boolean>>()

            val fakeEngine = object : OnDeviceInferenceEngine {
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
                ): EngineLoadResult = loadBundle(EngineModelBundle(spec, modelFile), EngineLoadOptions())

                override suspend fun loadBundle(
                    bundle: EngineModelBundle,
                    options: EngineLoadOptions,
                ): EngineLoadResult {
                    engineLoadCalls.incrementAndGet()
                    if (engineShouldThrowRawDlopen.get()) {
                        throw IllegalStateException("dlopen failed: library \"liblinger_infer_jni.so\" not found")
                    }
                    return EngineLoadResult(
                        modelId = bundle.spec.id,
                        modelName = bundle.spec.displayName,
                        activeBackendLabel = "Vulkan (Immortalis)",
                        usedFallbackCpu = false,
                        initMs = 12L,
                        engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
                    )
                }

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

            val controller = OnDeviceController(
                appContext = null,
                scope = scope,
                store = store,
                storage = storage,
                nativePackManager = null,
                hardwareProvider = {
                    hwProbeCount.incrementAndGet()
                    hwRef.get()
                },
                desktopNotesProvider = { emptyList() },
                engineOverride = fakeEngine,
                openAiClient = LocalOpenAiLoopbackClient(),
                piClient = PhonePiBridgeClient(),
                downloadDispatcher = RecordingDispatcher(),
                isMeteredNetworkProvider = { false },
                onShowToast = { msg, err -> toasts += msg to err },
                token = OnDeviceControllerInternalToken,
                ioDispatcher = Dispatchers.Unconfined,
                inferPackReadyProvider = { inferPackFlow.value.isReady },
                inferPackStateFlowProvider = { inferPackFlow },
            )

            // 1. Missing infer_pack_base_arm64 blocks BEFORE engine.loadBundle (zero dlopen) and emits zero bottom toast!
            controller.loadModel(importedSpark.id)
            withTimeout(2_000L) {
                while (controller.state.value.enginePhase != EngineRuntimePhase.ERROR) {
                    delay(10L)
                }
            }
            assertEquals("Engine must NOT be invoked while infer_pack_base_arm64 is missing", 0, engineLoadCalls.get())
            assertEquals(LingerInferNative.MISSING_INFER_PACK_MESSAGE, controller.state.value.engineError)
            assertFalse(controller.state.value.engineError.orEmpty().contains("dlopen"))
            assertTrue("Must not emit duplicate bottom toast when engineError is set inline", toasts.isEmpty())

            // 2. When inferPack transitions NOT_INSTALLED -> READY, stale engineError clears AND hardware re-probes.
            val probesBeforeReady = hwProbeCount.get()
            inferPackFlow.value = inferPackFlow.value.copy(
                phase = NativePackPhase.READY,
                installSource = NativePackInstallSource.SPLIT_INSTALLED,
                engineVersion = INFER_PACK_BASE_PINNED_ENGINE_VERSION,
            )
            withTimeout(2_000L) {
                while (controller.state.value.engineError != null || hwProbeCount.get() <= probesBeforeReady) {
                    delay(10L)
                }
            }
            assertNull("Stale engineError must clear when infer_pack_base_arm64 becomes READY", controller.state.value.engineError)
            assertEquals(EngineRuntimePhase.UNLOADED, controller.state.value.enginePhase)
            assertTrue("Hardware probe must refresh when infer_pack_base_arm64 becomes READY", hwProbeCount.get() > probesBeforeReady)

            // 3. Defense-in-depth: if engine throws raw dlopen failure, sanitize error and still emit zero bottom toast.
            engineShouldThrowRawDlopen.set(true)
            controller.loadModel(importedSpark.id)
            withTimeout(2_000L) {
                while (controller.state.value.enginePhase != EngineRuntimePhase.ERROR) {
                    delay(10L)
                }
            }
            assertEquals(1, engineLoadCalls.get())
            assertEquals(LingerInferNative.MISSING_INFER_PACK_MESSAGE, controller.state.value.engineError)
            assertTrue("Engine load failure must not emit duplicate bottom toast", toasts.isEmpty())

            // 4. API < 29 blocks BEFORE engine.loadBundle without emitting a duplicate bottom toast.
            engineShouldThrowRawDlopen.set(false)
            hwRef.set(hwRef.get().copy(androidApiLevel = 28, supportsFastGgmlEngine = false))
            controller.refreshHardwareAndDisk()
            withTimeout(2_000L) {
                while (controller.state.value.hardware.androidApiLevel != 28) {
                    delay(10L)
                }
            }
            controller.loadModel(importedSpark.id)
            withTimeout(2_000L) {
                while (controller.state.value.engineError?.contains("API 29") != true) {
                    delay(10L)
                }
            }
            assertEquals("API 28 must block before invoking engine", 1, engineLoadCalls.get())
            assertEquals(EngineErrorKind.UNSUPPORTED_API_FOR_FAST_GGML, controller.state.value.engineErrorKind)
            assertTrue(toasts.isEmpty())

            controller.close()
        } finally {
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun `chat sendMessage blocks prerequisites without persisting English errors, rejects REMOVING, preserves unrelated errors, and avoids misclassifying LiteRT or symbol failures`() = runBlocking {
        val root = Files.createTempDirectory("linger-item1666-r2").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val store = LocalChatStore(root)
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(40) })
            val ggufFile = File(root, "imported-q4.gguf").apply { writeBytes(ByteArray(2048) { 0x33 }) }
            val liteRtFile = File(root, "qwen3-1.7b.litertlm").apply { writeBytes(ByteArray(2048) { 0x44 }) }
            val importedGguf = OnDeviceModelSpec(
                id = "imported_gguf_r2",
                displayName = "Imported Local 4B",
                family = "Local GGUF",
                fileName = ggufFile.name,
                expectedSizeBytes = ggufFile.length(),
                estimatedRamMb = 3000,
                defaultContextTokens = 8192,
                quantization = "Q4_K_M",
                tier = ModelTierBadge.IMPORTED,
                isImported = true,
                localPathOverride = ggufFile.absolutePath,
                engineFamily = OnDeviceEngineFamily.LINGER_FAST_GGML,
                artifactFormat = ModelArtifactFormat.GGUF_SINGLE,
            )
            val importedLiteRt = OnDeviceModelSpec(
                id = "imported_litert_r2",
                displayName = "Imported LiteRT 1.7B",
                family = "LiteRT",
                fileName = liteRtFile.name,
                expectedSizeBytes = liteRtFile.length(),
                estimatedRamMb = 1400,
                defaultContextTokens = 4096,
                quantization = "INT4",
                tier = ModelTierBadge.IMPORTED,
                isImported = true,
                localPathOverride = liteRtFile.absolutePath,
                engineFamily = OnDeviceEngineFamily.LITERT_LM,
                artifactFormat = ModelArtifactFormat.LITERTLM,
            )
            store.saveImportedModels(listOf(importedGguf, importedLiteRt))

            val inferPackFlow = MutableStateFlow(NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64))
            val lowLevelLibsPresentOnDisk = AtomicBoolean(false)
            val hwProbeCount = AtomicInteger(0)
            val hwRef = AtomicReference(
                DeviceHardwareProfile(
                    totalRamBytes = gib(12),
                    availableRamBytes = gib(6),
                    socModel = "MT6993",
                    isMediaTek = true,
                    dimensityTier = "9500",
                    androidApiLevel = 35,
                    supportsFastGgmlEngine = true,
                ),
            )
            val engineLoadCalls = AtomicInteger(0)
            val nextLoadError = AtomicReference<Throwable?>(null)
            val toasts = CopyOnWriteArrayList<Pair<String, Boolean>>()

            val fakeEngine = object : OnDeviceInferenceEngine {
                override val engineFamily: OnDeviceEngineFamily = OnDeviceEngineFamily.AUTO
                override val loadedModelId: String? = null
                override val loadedModelName: String? = null
                override val activeBackendLabel: String = ""
                override suspend fun loadModel(
                    spec: OnDeviceModelSpec,
                    modelFile: File,
                    accelerator: AcceleratorPreference,
                    maxContextTokens: Int,
                    cpuThreads: Int,
                ): EngineLoadResult = loadBundle(EngineModelBundle(spec, modelFile), EngineLoadOptions())

                override suspend fun loadBundle(
                    bundle: EngineModelBundle,
                    options: EngineLoadOptions,
                ): EngineLoadResult {
                    engineLoadCalls.incrementAndGet()
                    nextLoadError.getAndSet(null)?.let { throw it }
                    return EngineLoadResult(
                        modelId = bundle.spec.id,
                        modelName = bundle.spec.displayName,
                        activeBackendLabel = "Vulkan",
                        usedFallbackCpu = false,
                        initMs = 8L,
                        engineFamily = OnDeviceEngineRouter.resolveEngineFamily(bundle.spec, bundle.primaryFile),
                    )
                }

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

            val controller = OnDeviceController(
                appContext = null,
                scope = scope,
                store = store,
                storage = storage,
                nativePackManager = null,
                hardwareProvider = {
                    hwProbeCount.incrementAndGet()
                    hwRef.get()
                },
                desktopNotesProvider = { emptyList() },
                engineOverride = fakeEngine,
                openAiClient = LocalOpenAiLoopbackClient(),
                piClient = PhonePiBridgeClient(),
                downloadDispatcher = RecordingDispatcher(),
                isMeteredNetworkProvider = { false },
                onShowToast = { msg, err -> toasts += msg to err },
                token = OnDeviceControllerInternalToken,
                ioDispatcher = Dispatchers.Unconfined,
                inferPackReadyProvider = { lowLevelLibsPresentOnDisk.get() },
                inferPackStateFlowProvider = { inferPackFlow },
            )
            controller.selectModel(importedGguf.id)

            // Finding 2a: sendMessage with unloaded GGUF + uninstalled pack MUST return false (preserving draft),
            // make 0 engine calls, emit 0 toasts, and persist ZERO user/assistant error bubbles in LocalChatStore.
            val acceptedMissing = controller.sendMessage("Hello without pack")
            assertFalse("sendMessage must reject when infer_pack_base_arm64 is absent", acceptedMissing)
            assertEquals(0, engineLoadCalls.get())
            assertTrue(toasts.isEmpty())
            assertEquals(EngineErrorKind.MISSING_INFER_PACK_BASE, controller.state.value.engineErrorKind)
            assertEquals(LingerInferNative.MISSING_INFER_PACK_MESSAGE, controller.state.value.engineError)
            assertTrue("Active chat must not contain persisted error bubbles", controller.state.value.activeSession?.messages.orEmpty().isEmpty())
            assertTrue("LocalChatStore must not persist English error bubbles", store.loadSessions().first().messages.isEmpty())

            // Finding 2b: sendMessage with unloaded GGUF on API 28 MUST return false, set UNSUPPORTED_API_FOR_FAST_GGML,
            // and persist ZERO English messages to LocalChatStore.
            hwRef.set(hwRef.get().copy(androidApiLevel = 28, supportsFastGgmlEngine = false))
            controller.refreshHardwareAndDisk()
            withTimeout(2_000L) {
                while (controller.state.value.hardware.androidApiLevel != 28) delay(10L)
            }
            val acceptedApi28 = controller.sendMessage("Hello on API 28")
            assertFalse("sendMessage must reject GGUF on API 28", acceptedApi28)
            assertEquals(0, engineLoadCalls.get())
            assertEquals(EngineErrorKind.UNSUPPORTED_API_FOR_FAST_GGML, controller.state.value.engineErrorKind)
            assertTrue(controller.state.value.activeSession?.messages.orEmpty().isEmpty())
            assertTrue(store.loadSessions().first().messages.isEmpty())

            // Restore API 35.
            hwRef.set(hwRef.get().copy(androidApiLevel = 35, supportsFastGgmlEngine = true))
            controller.refreshHardwareAndDisk()
            withTimeout(2_000L) {
                while (controller.state.value.hardware.androidApiLevel != 35) delay(10L)
            }

            // Finding 5: While pack phase is REMOVING (even though low-level .so files are STILL on disk!),
            // BOTH sendMessage and loadModel MUST block before invoking engine.loadBundle.
            lowLevelLibsPresentOnDisk.set(true)
            inferPackFlow.value = inferPackFlow.value.copy(
                phase = NativePackPhase.REMOVING,
                installSource = NativePackInstallSource.SPLIT_INSTALLED,
                engineVersion = "0.1.0",
            )
            withTimeout(2_000L) {
                while (controller.state.value.inferPack.phase != NativePackPhase.REMOVING) delay(10L)
            }
            assertFalse("sendMessage must block while split removal is in progress", controller.sendMessage("During removal"))
            assertEquals(0, engineLoadCalls.get())
            assertEquals(EngineErrorKind.MISSING_INFER_PACK_BASE, controller.state.value.engineErrorKind)
            controller.loadModel(importedGguf.id)
            delay(50L)
            assertEquals("loadModel must block while split removal is in progress", 0, engineLoadCalls.get())

            // Finding 3 + Finding 4: LiteRT failures ("LiteRT delegate not found", missing liblitertlm_jni.so,
            // and "LiteRT out of memory") MUST NEVER blame infer_pack_base_arm64, AND transitioning inferPack
            // to READY MUST NOT wipe an unrelated LiteRT error (while still refreshing hardware).
            lowLevelLibsPresentOnDisk.set(false)
            inferPackFlow.value = NativePackUiState.initial(NativePackSpec.INFER_PACK_BASE_ARM64)
            withTimeout(2_000L) {
                while (controller.state.value.inferPack.phase != NativePackPhase.NOT_INSTALLED) delay(10L)
            }

            nextLoadError.set(IllegalStateException("LiteRT delegate not found"))
            controller.loadModel(importedLiteRt.id)
            withTimeout(2_000L) {
                while (controller.state.value.engineError != "LiteRT delegate not found") delay(10L)
            }
            assertEquals(EngineErrorKind.GENERIC, controller.state.value.engineErrorKind)

            nextLoadError.set(UnsatisfiedLinkError("dlopen failed: library \"liblitertlm_jni.so\" not found"))
            controller.loadModel(importedLiteRt.id)
            withTimeout(2_000L) {
                while (controller.state.value.engineError?.contains("liblitertlm_jni.so") != true) delay(10L)
            }
            assertEquals(EngineErrorKind.GENERIC, controller.state.value.engineErrorKind)
            assertFalse(controller.state.value.engineError == LingerInferNative.MISSING_INFER_PACK_MESSAGE)

            nextLoadError.set(IllegalStateException("LiteRT out of memory"))
            controller.loadModel(importedLiteRt.id)
            withTimeout(2_000L) {
                while (controller.state.value.engineError != "LiteRT out of memory") delay(10L)
            }
            assertEquals(EngineRuntimePhase.ERROR, controller.state.value.enginePhase)
            assertEquals(EngineErrorKind.GENERIC, controller.state.value.engineErrorKind)

            val probesBeforePackReady = hwProbeCount.get()
            lowLevelLibsPresentOnDisk.set(true)
            inferPackFlow.value = inferPackFlow.value.copy(
                phase = NativePackPhase.READY,
                installSource = NativePackInstallSource.SPLIT_INSTALLED,
                engineVersion = INFER_PACK_BASE_PINNED_ENGINE_VERSION,
            )
            withTimeout(2_000L) {
                while (hwProbeCount.get() <= probesBeforePackReady) delay(10L)
            }
            assertEquals("Unrelated LiteRT OOM error must NOT be cleared by infer pack readiness", "LiteRT out of memory", controller.state.value.engineError)
            assertEquals(EngineRuntimePhase.ERROR, controller.state.value.enginePhase)
            assertEquals(EngineErrorKind.GENERIC, controller.state.value.engineErrorKind)

            // Finding 3 (GGUF symbol incompatibility vs missing pack): missing symbol in installed liblinger_infer.so
            // MUST map to INFER_PACK_LOAD_FAILED (not MISSING_INFER_PACK_BASE), and model errors stay GENERIC.
            nextLoadError.set(UnsatisfiedLinkError("dlopen failed: cannot locate symbol \"vkCreateBuffer\" referenced by \"/data/app/liblinger_infer.so\""))
            controller.loadModel(importedGguf.id)
            withTimeout(2_000L) {
                while (controller.state.value.engineErrorKind != EngineErrorKind.INFER_PACK_LOAD_FAILED) delay(10L)
            }
            assertEquals(LingerInferNative.FAILED_INFER_PACK_LOAD_MESSAGE, controller.state.value.engineError)

            nextLoadError.set(IllegalStateException("Corrupt GGUF header"))
            controller.loadModel(importedGguf.id)
            withTimeout(2_000L) {
                while (controller.state.value.engineError != "Corrupt GGUF header") delay(10L)
            }
            assertEquals(EngineErrorKind.GENERIC, controller.state.value.engineErrorKind)

            controller.close()
        } finally {
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
    }
}

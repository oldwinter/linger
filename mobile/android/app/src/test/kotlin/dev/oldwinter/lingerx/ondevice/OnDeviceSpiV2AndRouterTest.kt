package dev.oldwinter.lingerx.ondevice

import dev.oldwinter.lingerx.ondevice.nativebridge.InferPackLoadException
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNativeBridge
import dev.oldwinter.lingerx.ondevice.nativebridge.NativeLibraryLoadFailureKind
import dev.oldwinter.lingerx.ondevice.nativebridge.NativeLibraryLoadResult
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class OnDeviceSpiV2AndRouterTest {

    private class RecordingMockEngine(
        override val engineFamily: OnDeviceEngineFamily,
        private val log: MutableList<String>,
    ) : OnDeviceInferenceEngine {
        override var loadedModelId: String? = null
        override var loadedModelName: String? = null
        override var activeBackendLabel: String = ""
        val unloadCount = AtomicInteger(0)

        override suspend fun loadModel(
            spec: OnDeviceModelSpec,
            modelFile: File,
            accelerator: AcceleratorPreference,
            maxContextTokens: Int,
            cpuThreads: Int,
        ): EngineLoadResult {
            log.add("load:${engineFamily.name}:${spec.id}")
            loadedModelId = spec.id
            loadedModelName = spec.displayName
            activeBackendLabel = if (engineFamily == OnDeviceEngineFamily.LINGER_FAST_GGML) "Vulkan GPU" else "GPU"
            return EngineLoadResult(spec.id, spec.displayName, activeBackendLabel, false, 5L, engineFamily)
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
            callbacks.onTextDelta("reply-from-${engineFamily.name}")
            return LocalInferenceMetrics(
                backendLabel = activeBackendLabel,
                modelLabel = loadedModelName.orEmpty(),
                engineFamily = engineFamily,
            )
        }

        override suspend fun generateStatelessCompletion(
            messages: List<Pair<String, String>>,
            temperature: Double?,
            maxTokens: Int?,
            onDelta: (String) -> Unit,
        ): LocalInferenceMetrics {
            onDelta("shared-${engineFamily.name}")
            return LocalInferenceMetrics(
                backendLabel = activeBackendLabel,
                modelLabel = loadedModelName.orEmpty(),
                engineFamily = engineFamily,
            )
        }

        override fun cancelActiveGeneration() = Unit
        override fun resetConversation(sessionId: String?) = Unit
        override suspend fun unload() {
            log.add("unload:${engineFamily.name}:${loadedModelId}")
            unloadCount.incrementAndGet()
            loadedModelId = null
            loadedModelName = null
            activeBackendLabel = ""
        }
        override fun handleTrimMemory(level: Int) {
            if (level >= LegacyTrimLevel.RUNNING_CRITICAL) {
                loadedModelId = null
            }
        }
        override fun close() = Unit
    }

    private class FakeNativeBridge(
        private val availableResult: NativeLibraryLoadResult = NativeLibraryLoadResult(loaded = true, apiSupported = true),
    ) : LingerInferNativeBridge {
        var lastKvCacheDir: String? = null
        var lastBlacklistPath: String? = null
        var lastModelPath: String = ""
        var lastMmprojPath: String? = null
        var lastContext: Int = 0
        var lastThreads: Int = 0
        var lastAccelerator: Int = -1
        var lastKvQuant: Int = -1
        var lastVisionRes: Int = 0
        var lastThinking: Int = -1
        var lastTemperature: Float = -1f
        var lastModelFamily: String? = null
        var lastRequestSeq: Long = 0L
        var lastCancelledSeq: Long = 0L
        val cancelCalls = AtomicInteger(0)
        var lastTrimLevel: Int = -1
        var lastTrimThreadName: String? = null
        val trimCalls = AtomicInteger(0)
        var unloadCalls: Int = 0
        var destroyCalls: Int = 0
        val destroyed = AtomicBoolean(false)
        val callAfterDestroy = AtomicBoolean(false)
        private val inFlightStateful = AtomicInteger(0)
        val maxConcurrentStateful = AtomicInteger(0)
        var probeJson: String =
            """{"cpu_isa":"sme2 i8mm asimddp bf16","vulkan_device":"Immortalis-G925","vulkan_available":1,"vulkan_blacklisted":0,"recommended_cpu_threads":6}"""
        var onGenerateHook: ((Long, LingerInferNative.Callbacks) -> Int)? = null

        private inline fun <T> trackStateful(block: () -> T): T {
            if (destroyed.get()) callAfterDestroy.set(true)
            val now = inFlightStateful.incrementAndGet()
            maxConcurrentStateful.accumulateAndGet(now) { prev, cur -> maxOf(prev, cur) }
            try {
                return block()
            } finally {
                inFlightStateful.decrementAndGet()
            }
        }

        override fun ensureAvailable(): NativeLibraryLoadResult = availableResult
        override fun abiVersion(): Int = 1
        override fun engineVersion(): String = "0.1.0"
        override fun probeHardware(blacklistPath: String?): String = probeJson
        override fun create(kvCacheDir: String?, blacklistPath: String?): Long = trackStateful {
            lastKvCacheDir = kvCacheDir
            lastBlacklistPath = blacklistPath
            42L
        }

        override fun loadModel(
            handle: Long,
            model: String,
            mmproj: String?,
            context: Int,
            threads: Int,
            accelerator: Int,
            kvQuant: Int,
            visionResolution: Int,
        ): Int = trackStateful {
            lastModelPath = model
            lastMmprojPath = mmproj
            lastContext = context
            lastThreads = threads
            lastAccelerator = accelerator
            lastKvQuant = kvQuant
            lastVisionRes = visionResolution
            0
        }

        override fun generateTurn(
            handle: Long,
            requestSeq: Long,
            sessionId: String?,
            prompt: String,
            thinking: Int,
            temperature: Float,
            topP: Float,
            maxTokens: Int,
            modelFamily: String?,
            callback: LingerInferNative.Callbacks,
        ): Int = trackStateful {
            lastRequestSeq = requestSeq
            lastThinking = thinking
            lastTemperature = temperature
            lastModelFamily = modelFamily
            val hook = onGenerateHook
            if (hook != null) return@trackStateful hook(requestSeq, callback)
            callback.onThoughtChunk("plan")
            callback.onTextChunk("answer")
            callback.onHudSample(
                """{"phase":2,"ttft_ms":92,"prefill_tok_per_sec":412.5,"decode_tok_per_sec":34.2,"prompt_tokens":48,"generated_tokens":16,"context_capacity_tokens":8192,"rss_mb":3200,"kv_cache_mb":144,"active_backend_detail":"Vulkan (Immortalis-G925)","flash_moe_cache_hit_rate":0.85}""",
            )
            0
        }

        override fun cancel(handle: Long, requestSeq: Long): Int {
            if (destroyed.get()) callAfterDestroy.set(true)
            cancelCalls.incrementAndGet()
            lastCancelledSeq = requestSeq
            return 0
        }

        override fun setVisionResolution(handle: Long, maxEdge: Int): Int = trackStateful {
            lastVisionRes = maxEdge
            0
        }

        override fun trimMemory(handle: Long, level: Int): Int = trackStateful {
            lastTrimLevel = level
            lastTrimThreadName = Thread.currentThread().name
            trimCalls.incrementAndGet()
            0
        }

        override fun unload(handle: Long) = trackStateful {
            unloadCalls += 1
        }

        override fun destroy(handle: Long) = trackStateful {
            destroyCalls += 1
            destroyed.set(true)
        }
    }

    @Test
    fun `router enforces exclusive single-model residency and routes litertlm vs gguf cleanly`() = runBlocking {
        val dir = Files.createTempDirectory("linger-router-test").toFile()
        try {
            val liteRtFile = File(dir, "qwen3.litertlm").apply { writeBytes(ByteArray(128) { 1 }) }
            val ggufFile = File(dir, "spark.gguf").apply { writeBytes(ByteArray(128) { 2 }) }
            val events = CopyOnWriteArrayList<String>()
            val liteRt = RecordingMockEngine(OnDeviceEngineFamily.LITERT_LM, events)
            val fast = RecordingMockEngine(OnDeviceEngineFamily.LINGER_FAST_GGML, events)
            val router = OnDeviceEngineRouter(liteRt, fast)

            val liteSpec = OnDeviceModelCatalog.findById("qwen3-4b-instruct-2507")!!
            val sparkSpec = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!

            val res1 = router.loadModel(liteSpec, liteRtFile, AcceleratorPreference.AUTO, 4096, 4)
            assertEquals(OnDeviceEngineFamily.LITERT_LM, res1.engineFamily)
            assertEquals("qwen3-4b-instruct-2507", router.loadedModelId)
            assertNull(fast.loadedModelId)

            // Switching to GGUF MUST unload LiteRT-LM first before loading Linger Fast GGML.
            val res2 = router.loadModel(sparkSpec, ggufFile, AcceleratorPreference.AUTO, 8192, 6)
            assertEquals(OnDeviceEngineFamily.LINGER_FAST_GGML, res2.engineFamily)
            assertEquals("spark-x2.6-4b-q4km", router.loadedModelId)
            assertNull(liteRt.loadedModelId)
            assertEquals(1, liteRt.unloadCount.get())
            assertEquals(
                listOf(
                    "load:LITERT_LM:qwen3-4b-instruct-2507",
                    "unload:LITERT_LM:qwen3-4b-instruct-2507",
                    "load:LINGER_FAST_GGML:spark-x2.6-4b-q4km",
                ),
                events,
            )

            // OpenAI share server transparently reuses whichever engine is active on the router.
            val shared = StringBuilder()
            val metrics = router.generateStatelessCompletion(
                messages = listOf("user" to "hi"),
                temperature = 0.6,
                maxTokens = 64,
                onDelta = { shared.append(it) },
            )
            assertEquals("shared-LINGER_FAST_GGML", shared.toString())
            assertEquals(OnDeviceEngineFamily.LINGER_FAST_GGML, metrics.engineFamily)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `native bridge API 29 gate rejects API 26-28 without throwing UnsatisfiedLinkError`() {
        LingerInferNative.resetLoadedStateForTesting()
        var loadCalled = false
        val res26 = LingerInferNative.ensureLoaded(
            sdkInt = 26,
            loadLibraryFn = { loadCalled = true },
            loadPathFn = { loadCalled = true },
        )
        assertFalse(res26.loaded)
        assertFalse(res26.apiSupported)
        assertFalse(loadCalled)

        val res28 = LingerInferNative.ensureLoaded(
            sdkInt = 28,
            loadLibraryFn = { loadCalled = true },
            loadPathFn = { loadCalled = true },
        )
        assertFalse(res28.loaded)
        assertFalse(res28.apiSupported)
        assertFalse(loadCalled)

        // On API 29+, missing .so catches UnsatisfiedLinkError cleanly and sanitizes raw dlopen details.
        val attemptedLibs = mutableListOf<String>()
        val res29Missing = LingerInferNative.ensureLoaded(
            sdkInt = 29,
            loadLibraryFn = { libName ->
                attemptedLibs += libName
                throw UnsatisfiedLinkError("dlopen failed: library \"liblinger_infer_jni.so\" not found")
            },
        )
        assertFalse(res29Missing.loaded)
        assertTrue(res29Missing.apiSupported)
        assertEquals(NativeLibraryLoadFailureKind.MISSING_INFER_LIBRARY, res29Missing.failureKind)
        assertEquals(listOf("linger_infer"), attemptedLibs)
        assertEquals(LingerInferNative.MISSING_INFER_PACK_MESSAGE, res29Missing.reason)
        assertFalse("Raw dlopen message must never leak to user-facing reason", res29Missing.reason.orEmpty().contains("dlopen"))
        assertFalse("Raw .so filename must never leak to user-facing reason", res29Missing.reason.orEmpty().contains("liblinger_infer_jni.so"))

        // Incompatible binary / unresolved symbol / missing transitive dependency MUST NOT be misclassified as missing pack!
        LingerInferNative.resetLoadedStateForTesting()
        val symbolErr = LingerInferNative.ensureLoaded(
            sdkInt = 35,
            loadLibraryFn = {
                throw UnsatisfiedLinkError("dlopen failed: cannot locate symbol \"vkCreateBuffer\" referenced by \"/data/app/liblinger_infer.so\"")
            },
        )
        assertFalse(symbolErr.loaded)
        assertEquals(NativeLibraryLoadFailureKind.INCOMPATIBLE_OR_LOAD_FAILED, symbolErr.failureKind)
        assertEquals(LingerInferNative.FAILED_INFER_PACK_LOAD_MESSAGE, symbolErr.reason)

        // Strict missing-library classifier rejects LiteRT, system dependency, symbol, ABI, and generic "not found" errors.
        for (missingInferMsg in listOf(
            "dlopen failed: library \"liblinger_infer_jni.so\" not found",
            "dlopen failed: library \"liblinger_infer.so\" not found: needed by /data/app/liblinger_infer_jni.so",
            "dalvik.system.PathClassLoader[...] couldn't find \"liblinger_infer_jni.so\"",
            "no linger_infer_jni in java.library.path",
        )) {
            assertTrue("Should classify as missing infer lib: $missingInferMsg", LingerInferNative.looksLikeMissingNativeLibraryError(missingInferMsg))
            assertEquals(NativeLibraryLoadFailureKind.MISSING_INFER_LIBRARY, LingerInferNative.classifyLoadFailure(missingInferMsg))
        }
        for (nonMissingMsg in listOf(
            "LiteRT delegate not found",
            "dlopen failed: library \"liblitertlm_jni.so\" not found",
            "dlopen failed: library \"libvulkan.so\" not found: needed by \"/data/app/liblinger_infer.so\"",
            "dlopen failed: cannot locate symbol \"ggml_init\" referenced by \"/data/app/liblinger_infer.so\"",
            "dlopen failed: \"/data/app/liblinger_infer_jni.so\" is 32-bit instead of 64-bit",
            "Model file not found",
            "",
            null,
        )) {
            assertFalse("Must NOT classify as missing infer lib: $nonMissingMsg", LingerInferNative.looksLikeMissingNativeLibraryError(nonMissingMsg))
            assertEquals(NativeLibraryLoadFailureKind.INCOMPATIBLE_OR_LOAD_FAILED, LingerInferNative.classifyLoadFailure(nonMissingMsg))
        }

        // When loadLibraryFn succeeds in the fallback path (e.g. extractNativeLibs=false), linger_infer MUST preload before linger_infer_jni.
        LingerInferNative.resetLoadedStateForTesting()
        val loadOrder = mutableListOf<String>()
        val res29Ok = LingerInferNative.ensureLoaded(
            sdkInt = 35,
            nativeLibDir = null,
            loadLibraryFn = { libName -> loadOrder += libName },
        )
        assertTrue(res29Ok.loaded)
        assertTrue(res29Ok.apiSupported)
        assertEquals(NativeLibraryLoadFailureKind.NONE, res29Ok.failureKind)
        assertEquals(listOf("linger_infer", "linger_infer_jni"), loadOrder)
        LingerInferNative.resetLoadedStateForTesting()
    }

    @Test
    fun missingInferLibraryRequiresTheExactFailedOperand() {
        for (error in listOf(
            """dlopen failed: library "libother_liblinger_infer.so" not found""",
            """couldn't find "liblinger_infer.so.debug"""",
            "dlopen failed: liblinger_infer.so: open libvulkan.so failed (ENOENT)",
            "dlopen failed: /data/libother_liblinger_infer_jni.so: ENOENT",
            "dlopen failed: library LIBLINGER_INFER.so not found",
        )) {
            assertEquals(error, NativeLibraryLoadFailureKind.INCOMPATIBLE_OR_LOAD_FAILED, LingerInferNative.classifyLoadFailure(error))
        }
        for (error in listOf(
            """dlopen failed: library "/data/app/liblinger_infer.so" not found""",
            "open /data/app/liblinger_infer_jni.so failed (ENOENT)",
            "liblinger_infer.so: ENOENT",
            "dlopen failed: /data/app/liblinger_infer.so: open failed: ENOENT",
        )) {
            assertEquals(error, NativeLibraryLoadFailureKind.MISSING_INFER_LIBRARY, LingerInferNative.classifyLoadFailure(error))
        }
    }

    @Test
    fun `DeviceHardwareInspector skips absent native library probes until pack is ready`() {
        val ensureCalls = AtomicInteger(0)
        val probeCalls = AtomicInteger(0)
        val bridge = object : LingerInferNativeBridge by FakeNativeBridge() {
            override fun ensureAvailable(): NativeLibraryLoadResult {
                ensureCalls.incrementAndGet()
                return NativeLibraryLoadResult(loaded = true, apiSupported = true)
            }

            override fun probeHardwareV3(blacklistPath: String?, htpRuntimeDir: String?): String {
                probeCalls.incrementAndGet()
                return """{"cpu_isa":"sme2 i8mm asimddp","vulkan_device":"Immortalis-G925","vulkan_available":1,"vulkan_blacklisted":0,"recommended_cpu_threads":6}"""
            }
        }

        // Repeated refreshes while infer_pack_base_arm64 is absent MUST make 0 ensureAvailable / dlopen calls.
        repeat(4) {
            val skipped = DeviceHardwareInspector.probeNativeHardwareIfAvailable(
                sdkInt = 35,
                allowNativeProbe = false,
                nativeBridge = bridge,
            )
            assertNull(skipped)
        }
        assertEquals(0, ensureCalls.get())
        assertEquals(0, probeCalls.get())

        // API < 29 also skips native probing cleanly.
        assertNull(
            DeviceHardwareInspector.probeNativeHardwareIfAvailable(
                sdkInt = 28,
                allowNativeProbe = true,
                nativeBridge = bridge,
            ),
        )
        assertEquals(0, ensureCalls.get())

        // Once pack is ready (allowNativeProbe = true) on API 29+, probe runs and parses hardware capabilities.
        val probe = DeviceHardwareInspector.probeNativeHardwareIfAvailable(
            sdkInt = 35,
            allowNativeProbe = true,
            nativeBridge = bridge,
        )
        assertNotNull(probe)
        assertEquals("Immortalis-G925", probe?.vulkanDeviceName)
        assertEquals(1, ensureCalls.get())
        assertEquals(1, probeCalls.get())
    }

    @Test
    fun `LingerFastEngineManager gates API 28, enforces Spark and Qwen4 rules, streams HUD, cancels, and trims`() = runBlocking {
        val dir = Files.createTempDirectory("linger-fast-test").toFile()
        try {
            val gguf = File(dir, "model.gguf").apply { writeBytes(ByteArray(256) { 7 }) }
            val mmproj = File(dir, "mmproj.gguf").apply { writeBytes(ByteArray(128) { 9 }) }
            val kvDir = File(dir, "kv-cache")
            val sentinel = File(dir, "vulkan_blacklist.sentinel")
            val hw = DeviceHardwareProfile(thermalStatus = "fair")

            // 1. API 28 fails gracefully without crashing.
            val bridge28 = FakeNativeBridge()
            val mgr28 = LingerFastEngineManager(
                kvCacheDir = kvDir,
                blacklistSentinelFile = sentinel,
                hardwareProvider = { hw },
                bridge = bridge28,
                sdkIntProvider = { 28 },
            )
            assertFalse(mgr28.isSupportedOnDevice())
            var threwOn28 = false
            try {
                mgr28.loadModel(OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!, gguf, AcceleratorPreference.AUTO, 8192, 6)
            } catch (err: IllegalStateException) {
                threwOn28 = err.message.orEmpty().contains("API 29")
            }
            assertTrue(threwOn28)
            mgr28.close()

            // 1b. Missing native pack error from bridge is sanitized (never leaks raw dlopen prose).
            val missingPackBridge = FakeNativeBridge(
                availableResult = NativeLibraryLoadResult(
                    loaded = false,
                    apiSupported = true,
                    reason = "dlopen failed: library \"liblinger_infer_jni.so\" not found",
                ),
            )
            val mgrMissing = LingerFastEngineManager(
                kvCacheDir = kvDir,
                blacklistSentinelFile = sentinel,
                hardwareProvider = { hw },
                bridge = missingPackBridge,
                sdkIntProvider = { 35 },
            )
            var missingErr: InferPackLoadException? = null
            try {
                mgrMissing.loadModel(OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!, gguf, AcceleratorPreference.AUTO, 8192, 6)
            } catch (err: InferPackLoadException) {
                missingErr = err
            }
            assertEquals(NativeLibraryLoadFailureKind.MISSING_INFER_LIBRARY, missingErr?.failureKind)
            assertEquals(LingerInferNative.MISSING_INFER_PACK_MESSAGE, missingErr?.message)
            assertFalse(missingErr?.message.orEmpty().contains("dlopen"))
            mgrMissing.close()

            // 1c. Incompatible native library / missing symbol error preserves INCOMPATIBLE_OR_LOAD_FAILED (never MISSING_INFER_PACK_MESSAGE).
            val incompatBridge = FakeNativeBridge(
                availableResult = NativeLibraryLoadResult(
                    loaded = false,
                    apiSupported = true,
                    reason = "dlopen failed: cannot locate symbol \"foo\" referenced by \"liblinger_infer.so\"",
                ),
            )
            val mgrIncompat = LingerFastEngineManager(
                kvCacheDir = kvDir,
                blacklistSentinelFile = sentinel,
                hardwareProvider = { hw },
                bridge = incompatBridge,
                sdkIntProvider = { 35 },
            )
            var incompatErr: InferPackLoadException? = null
            try {
                mgrIncompat.loadModel(OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!, gguf, AcceleratorPreference.AUTO, 8192, 6)
            } catch (err: InferPackLoadException) {
                incompatErr = err
            }
            assertEquals(NativeLibraryLoadFailureKind.INCOMPATIBLE_OR_LOAD_FAILED, incompatErr?.failureKind)
            assertEquals(LingerInferNative.FAILED_INFER_PACK_LOAD_MESSAGE, incompatErr?.message)
            mgrIncompat.close()

            // 2. API 35 full lifecycle: Spark thinking NONE -> 0, HUD sample, lazy mmproj, vision resolution, context 32768.
            val bridge = FakeNativeBridge()
            val mgr = LingerFastEngineManager(
                kvCacheDir = kvDir,
                blacklistSentinelFile = sentinel,
                hardwareProvider = { hw },
                bridge = bridge,
                sdkIntProvider = { 35 },
            )
            val spark = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
            val loadRes = mgr.loadBundle(
                bundle = EngineModelBundle(spec = spark, primaryFile = gguf, mmprojFile = mmproj),
                options = EngineLoadOptions(
                    accelerator = AcceleratorPreference.AUTO,
                    maxContextTokens = 32768,
                    cpuThreads = 6,
                    kvCacheQuant = KvCacheQuantization.Q8_0,
                    visionResolution = 512,
                ),
            )
            assertEquals("Vulkan (Immortalis-G925)", loadRes.activeBackendLabel)
            assertEquals(32768, bridge.lastContext)
            assertEquals(mmproj.absolutePath, bridge.lastMmprojPath)
            assertEquals(kvDir.absolutePath, bridge.lastKvCacheDir)
            assertEquals(sentinel.absolutePath, bridge.lastBlacklistPath)

            val texts = mutableListOf<String>()
            val thoughts = mutableListOf<String>()
            val huds = mutableListOf<LiveInferenceHudSample>()
            val metrics = mgr.generateChatTurnV2(
                sessionId = "local_chat_spark",
                historyBeforePrompt = emptyList(),
                userPrompt = "Summarize this",
                systemInstruction = "Be concise",
                thinkingEffort = ThinkingEffort.NONE,
                enableLocalTools = true,
                callbacks = GenerationChunkCallbacks(
                    onTextDelta = { texts += it },
                    onThinkingDelta = { thoughts += it },
                    onHudSample = { huds += it },
                ),
            )
            assertEquals(0, bridge.lastThinking) // Spark NONE -> 0 (enable_thinking=false)
            assertEquals("spark2_5", bridge.lastModelFamily)
            assertEquals("answer", texts.joinToString(""))
            assertEquals("plan", thoughts.joinToString(""))
            assertEquals(1, huds.size)
            assertEquals(HudSamplePhase.DECODE, huds[0].phase)
            assertEquals(92L, huds[0].ttftMs)
            assertEquals(34.2, huds[0].decodeTokPerSec, 0.01)
            assertEquals("fair", huds[0].thermalStatus)
            assertEquals(0.85, huds[0].flashMoeCacheHitRate, 0.001)
            assertEquals(3200, metrics.rssMb)

            // 3. Qwen4 temperature guardrail: 0.0f clamped to 0.6f (chat) and 0.4f (LOW/structured).
            assertEquals(0.6f, LingerFastEngineManager.resolveSafeTemperature("qwen4", 0.0f, ThinkingEffort.MEDIUM), 0.0001f)
            assertEquals(0.4f, LingerFastEngineManager.resolveSafeTemperature("qwen4", 0.0f, ThinkingEffort.LOW), 0.0001f)
            assertEquals(0.6f, LingerFastEngineManager.resolveSafeTemperature("qwen4", null, ThinkingEffort.NONE), 0.0001f)

            // 4. Dynamic vision resolution switch + trimMemory passthrough + cancel seq.
            assertTrue(mgr.setVisionResolution(1024))
            assertEquals(1024, bridge.lastVisionRes)

            bridge.onGenerateHook = { seq, _ ->
                mgr.cancelActiveGeneration()
                assertEquals(seq, bridge.lastCancelledSeq)
                0
            }
            mgr.generateChatTurnV2(
                sessionId = "local_chat_cancel",
                historyBeforePrompt = emptyList(),
                userPrompt = "cancel test",
                systemInstruction = "",
                thinkingEffort = ThinkingEffort.HIGH,
                enableLocalTools = false,
                callbacks = GenerationChunkCallbacks(onTextDelta = {}),
            )
            assertEquals(3, bridge.lastThinking)

            mgr.handleTrimMemory(LegacyTrimLevel.RUNNING_LOW)
            mgr.awaitPendingTasksForTesting()
            assertEquals(LegacyTrimLevel.RUNNING_LOW, bridge.lastTrimLevel)
            assertEquals("linger-fast-ggml", bridge.lastTrimThreadName)

            mgr.unload()
            assertNull(mgr.loadedModelId)
            mgr.close()
            assertEquals(1, bridge.destroyCalls)
            assertFalse("No native call may touch a destroyed handle", bridge.callAfterDestroy.get())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `cancelActiveGeneration atomically clears activeRequestSeq so non-zero native return produces aborted instead of error`() = runBlocking {
        val dir = Files.createTempDirectory("linger-fast-cancel").toFile()
        try {
            val gguf = File(dir, "model.gguf").apply { writeBytes(ByteArray(256) { 3 }) }
            val bridge = FakeNativeBridge()
            val mgr = LingerFastEngineManager(
                kvCacheDir = File(dir, "kv-cache"),
                blacklistSentinelFile = File(dir, "vulkan_blacklist.sentinel"),
                hardwareProvider = { DeviceHardwareProfile() },
                bridge = bridge,
                sdkIntProvider = { 35 },
            )
            val spark = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
            mgr.loadModel(spark, gguf, AcceleratorPreference.AUTO, 8192, 4)

            // 1. User cancels mid-turn and native generateTurn returns non-zero (-2): must yield aborted=true, NOT throw!
            bridge.onGenerateHook = { seq, cb ->
                cb.onTextChunk("partial")
                mgr.cancelActiveGeneration()
                // Second cancel must be an atomic no-op.
                mgr.cancelActiveGeneration()
                assertEquals(seq, bridge.lastCancelledSeq)
                -2
            }
            val collected = StringBuilder()
            val cancelledMetrics = mgr.generateChatTurnV2(
                sessionId = "local_chat_abort",
                historyBeforePrompt = emptyList(),
                userPrompt = "abort me",
                systemInstruction = "",
                thinkingEffort = ThinkingEffort.NONE,
                enableLocalTools = false,
                callbacks = GenerationChunkCallbacks(onTextDelta = { collected.append(it) }),
            )
            assertTrue("Cancelled turn returning non-zero rc must report aborted=true", cancelledMetrics.aborted)
            assertEquals("partial", collected.toString())
            assertEquals("Duplicate cancel must invoke native cancel exactly once", 1, bridge.cancelCalls.get())

            // 2. Uncancelled non-zero native error MUST still fail loudly.
            bridge.onGenerateHook = { _, _ -> -5 }
            val err = runCatching {
                mgr.generateChatTurnV2(
                    sessionId = "local_chat_err",
                    historyBeforePrompt = emptyList(),
                    userPrompt = "real error",
                    systemInstruction = "",
                    thinkingEffort = ThinkingEffort.NONE,
                    enableLocalTools = false,
                    callbacks = GenerationChunkCallbacks(onTextDelta = {}),
                )
            }.exceptionOrNull()
            assertTrue("Uncancelled non-zero rc must throw IllegalStateException", err is IllegalStateException)
            assertTrue(err!!.message.orEmpty().contains("code=-5"))

            mgr.close()
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `handleTrimMemory serializes onto engine executor with zero concurrent native handle overlap`() = runBlocking {
        val dir = Files.createTempDirectory("linger-fast-trim-race").toFile()
        try {
            val gguf = File(dir, "model.gguf").apply { writeBytes(ByteArray(256) { 5 }) }
            val bridge = FakeNativeBridge()
            val mgr = LingerFastEngineManager(
                kvCacheDir = File(dir, "kv-cache"),
                blacklistSentinelFile = File(dir, "vulkan_blacklist.sentinel"),
                hardwareProvider = { DeviceHardwareProfile() },
                bridge = bridge,
                sdkIntProvider = { 35 },
            )
            val spark = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
            mgr.loadModel(spark, gguf, AcceleratorPreference.AUTO, 8192, 4)

            val turnEntered = CountDownLatch(1)
            val trimQueued = CountDownLatch(1)
            bridge.onGenerateHook = { _, cb ->
                turnEntered.countDown()
                // Hold the native turn briefly while another thread fires handleTrimMemory.
                trimQueued.await(2, TimeUnit.SECONDS)
                cb.onTextChunk("done")
                0
            }

            val trimThread = Thread {
                assertTrue(turnEntered.await(2, TimeUnit.SECONDS))
                mgr.handleTrimMemory(LegacyTrimLevel.RUNNING_LOW)
                mgr.handleTrimMemory(LegacyTrimLevel.RUNNING_CRITICAL)
                trimQueued.countDown()
            }
            trimThread.start()

            val metrics = mgr.generateChatTurnV2(
                sessionId = "local_chat_trim_race",
                historyBeforePrompt = emptyList(),
                userPrompt = "race check",
                systemInstruction = "",
                thinkingEffort = ThinkingEffort.NONE,
                enableLocalTools = false,
                callbacks = GenerationChunkCallbacks(onTextDelta = {}),
            )
            trimThread.join(2000)
            mgr.awaitPendingTasksForTesting()

            assertTrue("Critical trim during turn cancels active turn cleanly", metrics.aborted)
            assertEquals("Stateful native calls must never overlap across threads", 1, bridge.maxConcurrentStateful.get())
            assertEquals("linger-fast-ggml", bridge.lastTrimThreadName)
            assertTrue("Both queued trimMemory calls executed on engine executor", bridge.trimCalls.get() >= 2)
            assertNull("Critical trim must unload model on engine executor", mgr.loadedModelId)

            // Calling handleTrimMemory after close must be a safe no-op with zero use-after-free.
            mgr.close()
            mgr.handleTrimMemory(LegacyTrimLevel.RUNNING_CRITICAL)
            assertFalse("No native call may run after destroy", bridge.callAfterDestroy.get())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `LocalDeviceToolRegistry exposes both OpenAI JSON schema and LiteRT OpenApiTool adapters`() {
        val events = mutableListOf<LocalToolCallEvent>()
        val registry = LocalDeviceToolRegistry(
            hardwareProvider = {
                DeviceHardwareProfile(
                    totalRamBytes = 16L * 1024L * 1024L * 1024L,
                    availableRamBytes = 9L * 1024L * 1024L * 1024L,
                    socModel = "SM8750",
                    batteryPercent = 78,
                    charging = true,
                    thermalStatus = "nominal",
                    ufsSequentialReadMbPerSec = 3600.0,
                )
            },
            localNotesProvider = {
                listOf(LocalSearchSnippet("local_chat", "Kernel", "Vulkan Mali-G925 Q4 benchmark"))
            },
            onToolEvent = { events += it },
        )

        val openAiSchema = registry.toOpenAiToolsJson()
        assertTrue(openAiSchema.contains("\"type\":\"function\""))
        assertTrue(openAiSchema.contains("\"get_device_status\""))
        assertTrue(openAiSchema.contains("\"search_local_notes\""))

        val openApiDescriptions = registry.toOpenApiJsonDescriptions()
        assertEquals(2, openApiDescriptions.size)
        assertTrue(openApiDescriptions[0].contains("get_device_status"))
        assertTrue(openApiDescriptions[1].contains("search_local_notes"))

        val statusResult = registry.executeTool("get_device_status", "{}")
        assertTrue(statusResult.contains("\"battery_percent\":78"))
        assertTrue(statusResult.contains("3600"))

        val searchResult = registry.executeTool("search_local_notes", """{"query":"Vulkan","limit":3}""")
        assertTrue(searchResult.contains("\"count\":1"))

        val unknown = registry.executeTool("nonexistent_tool", "{}")
        assertTrue(unknown.contains("unknown_tool"))
        assertNotNull(events.firstOrNull { it.name == "get_device_status" && it.status == "ok" })
    }
}

package dev.oldwinter.lingerx.ondevice

import android.content.ComponentCallbacks2
import dev.oldwinter.lingerx.core.INFER_PACK_BASE_PINNED_ENGINE_VERSION
import dev.oldwinter.lingerx.core.INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_SHA256
import dev.oldwinter.lingerx.core.INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_URL
import dev.oldwinter.lingerx.core.NativePackSpec
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNativeBridge
import dev.oldwinter.lingerx.ondevice.nativebridge.NativeLibraryLoadResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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
import java.util.concurrent.atomic.AtomicInteger

class OnDevicePhase2B4IntegrationTest {

    private fun gib(count: Long): Long = count * 1024L * 1024L * 1024L

    private class FakeV2NativeBridge : LingerInferNativeBridge {
        var lastModel: String = ""
        var lastMmproj: String? = null
        var lastEngramPle: String? = null
        var lastDraftModel: String? = null
        var lastExpertsDir: String? = null
        var lastFlashMoeRamBudgetMb: Int = -1
        var lastUseMmap: Boolean = false
        var lastSpeculativeMode: Int = -1
        var lastHtpRuntimeDir: String? = null
        var lastThinking: Int = -1
        var lastTemperature: Float = -1f
        var lastModelFamily: String? = null

        val trimLevels = CopyOnWriteArrayList<Int>()
        val parkTargetFreeMbs = CopyOnWriteArrayList<Int>()
        val unloadCalls = AtomicInteger(0)
        val cancelCalls = AtomicInteger(0)

        var nextParkJson: (Int) -> String = { targetFreeMb ->
            val freed = if (targetFreeMb == 0) 2400 else targetFreeMb.coerceAtMost(2400)
            val remaining = (2400 - freed).coerceAtLeast(0)
            """{"ok":true,"freed_mb":$freed,"remaining_resident_mb":$remaining,"elapsed_ms":7,"evicted_slabs":96,"deferred_pinned_slabs":0}"""
        }

        var hudJson: String =
            """{"phase":2,"ttft_ms":140,"prefill_tok_per_sec":260.4,"decode_tok_per_sec":14.8,"prompt_tokens":128,"generated_tokens":64,"context_capacity_tokens":32768,"rss_mb":6420,"kv_cache_mb":312,"active_backend_detail":"Vulkan (Immortalis-G925)+flash_moe:pread+spec:mtp","flash_moe_cache_hit_rate":0.91,"io_stall_ms":2.3,"resident_experts_mb":2400,"spec_accept_rate":0.74}"""

        var onGenerateHook: ((Long, LingerInferNative.Callbacks) -> Int)? = null

        override fun ensureAvailable(): NativeLibraryLoadResult =
            NativeLibraryLoadResult(loaded = true, apiSupported = true)

        override fun abiVersion(): Int = LingerInferNative.EXPECTED_ABI_VERSION
        override fun engineVersion(): String = INFER_PACK_BASE_PINNED_ENGINE_VERSION
        override fun probeHardware(blacklistPath: String?): String =
            """{"cpu_isa":"sme2 i8mm asimddp bf16","vulkan_device":"Immortalis-G925","vulkan_available":1,"vulkan_blacklisted":0,"recommended_cpu_threads":6}"""

        override fun create(kvCacheDir: String?, blacklistPath: String?): Long = 200L

        override fun loadModel(
            handle: Long,
            model: String,
            mmproj: String?,
            context: Int,
            threads: Int,
            accelerator: Int,
            kvQuant: Int,
            visionResolution: Int,
        ): Int {
            lastModel = model
            lastMmproj = mmproj
            return 0
        }

        override fun loadModelV2(
            handle: Long,
            model: String,
            mmproj: String?,
            engramPle: String?,
            draftModel: String?,
            expertsDir: String?,
            context: Int,
            threads: Int,
            accelerator: Int,
            kvQuant: Int,
            flashMoeRamBudgetMb: Int,
            useMmap: Boolean,
            speculativeMode: Int,
            htpRuntimeDir: String?,
            visionResolution: Int,
        ): Int {
            lastModel = model
            lastMmproj = mmproj
            lastEngramPle = engramPle
            lastDraftModel = draftModel
            lastExpertsDir = expertsDir
            lastFlashMoeRamBudgetMb = flashMoeRamBudgetMb
            lastUseMmap = useMmap
            lastSpeculativeMode = speculativeMode
            lastHtpRuntimeDir = htpRuntimeDir
            return 0
        }

        override fun parkExpertMemory(handle: Long, targetFreeMb: Int): String {
            parkTargetFreeMbs += targetFreeMb
            return nextParkJson(targetFreeMb)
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
        ): Int {
            lastThinking = thinking
            lastTemperature = temperature
            lastModelFamily = modelFamily
            val hook = onGenerateHook
            if (hook != null) return hook(requestSeq, callback)
            callback.onTextChunk("qwen4-ok")
            callback.onHudSample(hudJson)
            return 0
        }

        override fun cancel(handle: Long, requestSeq: Long): Int {
            cancelCalls.incrementAndGet()
            return 0
        }

        override fun setVisionResolution(handle: Long, maxEdge: Int): Int = 0

        override fun trimMemory(handle: Long, level: Int): Int {
            trimLevels += level
            return 0
        }

        override fun unload(handle: Long) {
            unloadCalls.incrementAndGet()
        }

        override fun destroy(handle: Long) = Unit
    }

    @Test
    fun `v0_2_0 infer pack pin locks exact release URL, size, ABI v2, and SHA-256`() {
        assertEquals("0.2.0", INFER_PACK_BASE_PINNED_ENGINE_VERSION)
        assertEquals(
            "https://github.com/oldwinter/linger-infer-android/releases/download/v0.2.0/linger-infer-android-0.2.0-arm64-v8a.tar.gz",
            INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_URL,
        )
        assertEquals(
            "b024bd7b28e134c764518b9eaac5b632c1cba1657cef8c140280f62bee53576e",
            INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_SHA256,
        )
        assertEquals(69_128_726L, NativePackSpec.INFER_PACK_BASE_ARM64.estimatedBytes)
        assertEquals(2, LingerInferNative.EXPECTED_ABI_VERSION)
        assertEquals(1, LingerInferNative.MIN_SUPPORTED_ABI_VERSION)
    }

    @Test
    fun `MiniCPM5-15B-A2_5B and Qwen4-35B-A3B catalog tiers enforce verified hashes, manual Q3_K opt-in, and zero silent Q2 downgrade`() {
        val minicpm5 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.MINICPM5_15B_Q4_ID)!!
        val qwen4Q4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
        val qwen4Q3k = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID)!!

        // MiniCPM5-15B-A2.5B active Q4 primary with dual-source HF + ModelScope URLs and verified SHA-256.
        assertFalse(minicpm5.comingSoon)
        assertFalse(minicpm5.manualOptInOnly)
        assertEquals(
            "658e7b698a9ad0a7bd061b9a676a48c5c6acc0cf8bb98e327d6b3c8b306cf523",
            minicpm5.sha256,
        )
        assertTrue(minicpm5.downloadUrl(DownloadMirrorSource.HUGGINGFACE).contains("openbmb/MiniCPM5-15B-A2.5B-GGUF"))
        assertTrue(minicpm5.downloadUrl(DownloadMirrorSource.MODELSCOPE).contains("OpenBMB/MiniCPM5-15B-A2.5B-GGUF"))

        // Qwen4-35B-A3B Q4 primary multi-file manifest: main MoE + --ple Engram + optional DFlash2 draft.
        assertFalse(qwen4Q4.comingSoon)
        assertFalse(qwen4Q4.manualOptInOnly)
        val q4Artifacts = qwen4Q4.resolvedArtifacts()
        assertEquals(3, q4Artifacts.size)
        val q4Weights = q4Artifacts.first { it.role == ModelArtifactRole.WEIGHTS }
        val q4Engram = q4Artifacts.first { it.role == ModelArtifactRole.ENGRAM_PLE }
        val q4Draft = q4Artifacts.first { it.role == ModelArtifactRole.DRAFT }
        assertFalse(q4Weights.optional)
        assertFalse(q4Engram.optional)
        assertTrue(q4Draft.optional)
        assertTrue(
            qwen4Q4.downloadUrlForArtifact(DownloadMirrorSource.HUGGINGFACE, q4Weights)
                .endsWith("/UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf?download=true"),
        )
        assertTrue(
            qwen4Q4.downloadUrlForArtifact(DownloadMirrorSource.MODELSCOPE, q4Engram)
                .endsWith("/UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf"),
        )
        assertTrue(
            qwen4Q4.downloadUrlForArtifact(DownloadMirrorSource.HUGGINGFACE, q4Draft)
                .endsWith("/MTP/dflash-Qwen4-35B-A3B-Q4_K_M.gguf?download=true"),
        )

        // Manual opt-in Q3_K storage-saver variant stays explicit; default Q4 NEVER silently downgrades.
        assertFalse(qwen4Q3k.comingSoon)
        assertTrue(qwen4Q3k.manualOptInOnly)
        assertEquals(OnDeviceModelCatalog.QWEN4_35B_Q4_ID, qwen4Q3k.storageSaverVariantOf)
        assertEquals(
            OnDeviceModelCatalog.QWEN4_35B_Q4_ID,
            OnDeviceModelCatalog.resolveRequestedVariant(
                requestedModelId = OnDeviceModelCatalog.QWEN4_35B_Q4_ID,
                explicitQ3StorageSaverOptIn = false,
            )?.id,
        )
        assertEquals(
            OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID,
            OnDeviceModelCatalog.resolveRequestedVariant(
                requestedModelId = OnDeviceModelCatalog.QWEN4_35B_Q4_ID,
                explicitQ3StorageSaverOptIn = true,
            )?.id,
        )

        // Zero silent Q2 downgrade regression guard: no curated model or artifact may ever target Q2/IQ2/Q1.
        for (model in OnDeviceModelCatalog.curatedModels) {
            assertFalse(
                "Curated model ${model.id} must NEVER use Q2/IQ2 quantization (${model.quantization})",
                OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(model.quantization),
            )
            assertFalse(
                "Curated model ${model.id} fileName must NEVER target Q2/IQ2 (${model.fileName})",
                OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant(model.fileName),
            )
        }
        assertTrue(OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant("UD-Q2_K_XL"))
        assertTrue(OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant("IQ2_XS"))
        assertTrue(OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant("Q2_K"))
        assertFalse(OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant("UD-Q4_K_M"))
        assertFalse(OnDeviceModelCatalog.isForbiddenSilentDowngradeQuant("UD-Q3_K_XL"))
    }

    @Test
    fun `Qwen4-35B-A3B preflight enforces 40GB storage, UFS tier warnings, and blocks 8GB devices recommending Spark 4B`() {
        val dir = Files.createTempDirectory("linger-b4-preflight").toFile()
        try {
            val qwen4Q4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
            val qwen4Q3k = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID)!!
            val phone8Gb = DeviceHardwareProfile(
                totalRamBytes = gib(8),
                availableRamBytes = gib(4),
                ufsSequentialReadMbPerSec = 3400.0,
            )
            val phone12GbSlowUfs = DeviceHardwareProfile(
                totalRamBytes = gib(12),
                availableRamBytes = gib(6),
                ufsSequentialReadMbPerSec = 900.0,
            )
            val phone12GbUfs3 = DeviceHardwareProfile(
                totalRamBytes = gib(12),
                availableRamBytes = gib(6),
                ufsSequentialReadMbPerSec = 1800.0,
            )
            val phone12GbUfs4 = DeviceHardwareProfile(
                totalRamBytes = gib(12),
                availableRamBytes = gib(6),
                ufsSequentialReadMbPerSec = 3600.0,
            )

            // 1. < 40 GB free storage (38 GiB) MUST block Qwen4-35B-A3B download on 12 GB device.
            val storage38Gb = OnDeviceModelStorage(dir, availableStorageProvider = { gib(38) })
            val lowStorageRes = storage38Gb.evaluatePreflight(qwen4Q4, phone12GbUfs4)
            assertFalse(lowStorageRes.allowed)
            assertFalse(lowStorageRes.storageOk)
            assertTrue(lowStorageRes.requiredFreeBytes >= gib(40))
            assertTrue(lowStorageRes.blockReason.orEmpty().contains("40 GB"))

            // 2. >= 40 GB free storage (45 GiB) passes storage check on 12 GB device, with UFS tier classification.
            val storage45Gb = OnDeviceModelStorage(dir, availableStorageProvider = { gib(45) })
            val ufs4Res = storage45Gb.evaluatePreflight(qwen4Q4, phone12GbUfs4)
            assertTrue(ufs4Res.allowed)
            assertTrue(ufs4Res.storageOk)
            assertEquals(UfsReadSpeedTier.FAST_UFS4, ufs4Res.ufsTier)
            assertNull(ufs4Res.ufsAdvisory)

            val ufs3Res = storage45Gb.evaluatePreflight(qwen4Q4, phone12GbUfs3)
            assertTrue(ufs3Res.allowed)
            assertEquals(UfsReadSpeedTier.GOOD_UFS3, ufs3Res.ufsTier)
            assertNotNull(ufs3Res.ufsAdvisory)

            val slowUfsRes = storage45Gb.evaluatePreflight(qwen4Q4, phone12GbSlowUfs)
            assertTrue(slowUfsRes.allowed)
            assertEquals(UfsReadSpeedTier.SLOW_UFS2, slowUfsRes.ufsTier)
            assertNotNull(slowUfsRes.ufsAdvisory)

            val untestedRes = storage45Gb.evaluatePreflight(qwen4Q4, phone12GbUfs4.copy(ufsSequentialReadMbPerSec = 0.0))
            assertEquals(UfsReadSpeedTier.UNTESTED, untestedRes.ufsTier)
            assertNotNull(untestedRes.ufsAdvisory)

            // 3. 8 GB device MUST be blocked on both download and launch for Q4 AND Q3_K, recommending Spark-X2.6-4B.
            for (spec in listOf(qwen4Q4, qwen4Q3k)) {
                val dl8 = storage45Gb.evaluatePreflight(spec, phone8Gb)
                assertFalse("8 GB download must block ${spec.id}", dl8.allowed)
                assertFalse(dl8.ramOk)
                assertEquals(OnDeviceModelCatalog.SPARK_X2_6_4B_ID, dl8.recommendedAlternativeModelId)
                assertTrue(dl8.blockReason.orEmpty().contains("Spark-X2.6-4B"))

                val launch8 = storage45Gb.evaluateLaunchPreflight(spec, phone8Gb)
                assertFalse("8 GB launch must block ${spec.id}", launch8.allowed)
                assertFalse(launch8.ramOk)
                assertEquals(OnDeviceModelCatalog.SPARK_X2_6_4B_ID, launch8.recommendedAlternativeModelId)
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `loadModelV2 wires FlashMoE params, Qwen4 temperature guardrail, Spark enable_thinking=false, and v0_2_0 HUD telemetry`() = runBlocking {
        val dir = Files.createTempDirectory("linger-b4-engine").toFile()
        try {
            val primary = File(dir, "qwen4-part1.gguf").apply { writeBytes(ByteArray(256) { 1 }) }
            val engram = File(dir, "qwen4-part2.gguf").apply { writeBytes(ByteArray(256) { 2 }) }
            val draft = File(dir, "dflash.gguf").apply { writeBytes(ByteArray(128) { 3 }) }
            val expertsDir = File(dir, "experts").apply { mkdirs() }
            val bridge = FakeV2NativeBridge()
            val hw12Gb = DeviceHardwareProfile(totalRamBytes = gib(12), thermalStatus = "nominal")

            val mgr = LingerFastEngineManager(
                kvCacheDir = File(dir, "kv"),
                blacklistSentinelFile = File(dir, "blacklist.sentinel"),
                hardwareProvider = { hw12Gb },
                bridge = bridge,
                sdkIntProvider = { 35 },
            )

            val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
            val loadRes = mgr.loadBundle(
                bundle = EngineModelBundle(
                    spec = qwen4,
                    primaryFile = primary,
                    engramPleFile = engram,
                    draftFile = draft,
                    expertsDir = expertsDir,
                ),
                options = EngineLoadOptions(
                    accelerator = AcceleratorPreference.AUTO,
                    maxContextTokens = 32768,
                    cpuThreads = 6,
                    kvCacheQuant = KvCacheQuantization.Q8_0,
                    speculativeMode = SpeculativeMode.AUTO,
                ),
            )
            assertEquals(OnDeviceEngineFamily.LINGER_FAST_GGML, loadRes.engineFamily)
            assertEquals(primary.absolutePath, bridge.lastModel)
            assertEquals(engram.absolutePath, bridge.lastEngramPle)
            assertEquals(draft.absolutePath, bridge.lastDraftModel)
            assertEquals(expertsDir.absolutePath, bridge.lastExpertsDir)
            assertEquals(3072, bridge.lastFlashMoeRamBudgetMb) // 12 GB default elastic budget
            assertTrue(bridge.lastUseMmap)
            assertEquals(LingerInferNative.SPECULATIVE_AUTO, bridge.lastSpeculativeMode)

            // Qwen4 MUST NEVER pass temperature=0.0f: chat -> 0.6f, LOW/structured -> 0.4f.
            val huds = mutableListOf<LiveInferenceHudSample>()
            val chatMetrics = mgr.generateChatTurnV2(
                sessionId = "local_qwen4_chat",
                historyBeforePrompt = emptyList(),
                userPrompt = "Hello Qwen4",
                systemInstruction = "",
                thinkingEffort = ThinkingEffort.MEDIUM,
                enableLocalTools = false,
                temperature = 0.0f,
                callbacks = GenerationChunkCallbacks(onTextDelta = {}, onHudSample = { huds += it }),
            )
            assertEquals("qwen4", bridge.lastModelFamily)
            assertEquals(0.6f, bridge.lastTemperature, 0.0001f)
            assertEquals(1, huds.size)
            assertEquals(0.91, huds[0].flashMoeCacheHitRate, 0.001)
            assertEquals(2.3, huds[0].ioStallMs, 0.01)
            assertEquals(2400, huds[0].residentExpertsMb)
            assertEquals(0.74, huds[0].specAcceptRate, 0.001)
            assertEquals(LingerFastEngineManager.MEMORY_TRIM_STATE_NORMAL, huds[0].memoryTrimState)
            assertEquals(0.91, chatMetrics.flashMoeCacheHitRate, 0.001)
            assertEquals(2.3, chatMetrics.ioStallMs, 0.01)
            assertEquals(2400, chatMetrics.residentExpertsMb)
            assertEquals(0.74, chatMetrics.specAcceptRate, 0.001)

            // Structured / LOW thinking with temperature=0.0f clamps to 0.4f.
            mgr.generateChatTurnV2(
                sessionId = "local_qwen4_structured",
                historyBeforePrompt = emptyList(),
                userPrompt = "Return JSON",
                systemInstruction = "",
                thinkingEffort = ThinkingEffort.LOW,
                enableLocalTools = false,
                temperature = 0.0f,
                callbacks = GenerationChunkCallbacks(onTextDelta = {}),
            )
            assertEquals(0.4f, bridge.lastTemperature, 0.0001f)

            // Stateless completion for Qwen4 with 0.0 also clamps to 0.6f.
            mgr.generateStatelessCompletion(
                messages = listOf("user" to "ping"),
                temperature = 0.0,
                maxTokens = 64,
                onDelta = {},
            )
            assertEquals(0.6f, bridge.lastTemperature, 0.0001f)

            // Spark-X2.6-4B preserves enable_thinking=false (ThinkingEffort.NONE -> 0) and allows dense defaults.
            val spark = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.SPARK_X2_6_4B_ID)!!
            bridge.hudJson =
                """{"phase":2,"ttft_ms":80,"prefill_tok_per_sec":420.0,"decode_tok_per_sec":36.0,"prompt_tokens":32,"generated_tokens":16,"context_capacity_tokens":8192,"rss_mb":3100,"kv_cache_mb":128,"active_backend_detail":"Vulkan GPU","flash_moe_cache_hit_rate":0.0}"""
            mgr.loadBundle(
                bundle = EngineModelBundle(spec = spark, primaryFile = primary),
                options = EngineLoadOptions(maxContextTokens = 8192, cpuThreads = 4),
            )
            val denseHuds = mutableListOf<LiveInferenceHudSample>()
            mgr.generateChatTurnV2(
                sessionId = "local_spark_dense",
                historyBeforePrompt = emptyList(),
                userPrompt = "hi",
                systemInstruction = "",
                thinkingEffort = ThinkingEffort.NONE,
                enableLocalTools = false,
                temperature = 0.0f,
                callbacks = GenerationChunkCallbacks(onTextDelta = {}, onHudSample = { denseHuds += it }),
            )
            assertEquals("spark2_5", bridge.lastModelFamily)
            assertEquals(0, bridge.lastThinking)
            assertEquals(0.0f, bridge.lastTemperature, 0.0001f)
            assertEquals(1, denseHuds.size)
            assertEquals(0, denseHuds[0].residentExpertsMb)
            assertEquals(0, denseHuds[0].parkedExpertsMb)
            assertEquals(0.0, denseHuds[0].specAcceptRate, 0.0001)
            assertEquals(0.0, denseHuds[0].ioStallMs, 0.0001)

            mgr.close()
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `onTrimMemory and onLowMemory elastic self-protection shrinks and parks MoE slabs without killing active session`() = runBlocking {
        val dir = Files.createTempDirectory("linger-b4-trim-elastic").toFile()
        try {
            val primary = File(dir, "qwen4-part1.gguf").apply { writeBytes(ByteArray(256) { 1 }) }
            val engram = File(dir, "qwen4-part2.gguf").apply { writeBytes(ByteArray(256) { 2 }) }
            val bridge = FakeV2NativeBridge()
            val mgr = LingerFastEngineManager(
                kvCacheDir = File(dir, "kv"),
                blacklistSentinelFile = File(dir, "blacklist.sentinel"),
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12), thermalStatus = "nominal") },
                bridge = bridge,
                sdkIntProvider = { 35 },
            )

            // 1. Idempotent safe no-op when engine is idle/unloaded.
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            mgr.handleLowMemory()
            val idlePark = mgr.parkExpertMemory(0L)
            assertTrue(idlePark.ok)
            assertEquals(0, idlePark.freedMb)
            mgr.awaitPendingTasksForTesting()
            assertTrue("Idle trim must not invoke native trimMemory", bridge.trimLevels.isEmpty())

            // 2. Load Qwen4-35B-A3B FlashMoE bundle and register HUD telemetry listener.
            val telemetryUpdates = CopyOnWriteArrayList<LiveInferenceHudSample>()
            mgr.setHudTelemetryListener { telemetryUpdates += it }

            val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
            mgr.loadBundle(
                bundle = EngineModelBundle(spec = qwen4, primaryFile = primary, engramPleFile = engram),
                options = EngineLoadOptions(maxContextTokens = 32768, cpuThreads = 6),
            )

            // 3. RUNNING_MODERATE -> proportional ~25% shrink of 3072 MB budget (768 MB) without unloading!
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE)
            mgr.awaitPendingTasksForTesting()
            assertEquals(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE, bridge.trimLevels.last())
            assertEquals(768, bridge.parkTargetFreeMbs.last())
            assertEquals(qwen4.id, mgr.loadedModelId)
            assertEquals(LingerFastEngineManager.MEMORY_TRIM_STATE_RUNNING_MODERATE, telemetryUpdates.last().memoryTrimState)

            // 4. RUNNING_LOW -> proportional ~50% shrink without unloading!
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
            mgr.awaitPendingTasksForTesting()
            assertEquals(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW, bridge.trimLevels.last())
            assertTrue("RUNNING_LOW must request positive proportional shrink", bridge.parkTargetFreeMbs.last() > 0)
            assertEquals(qwen4.id, mgr.loadedModelId)
            assertEquals(LingerFastEngineManager.MEMORY_TRIM_STATE_RUNNING_LOW, telemetryUpdates.last().memoryTrimState)

            // 5. RUNNING_CRITICAL & BACKGROUND during ACTIVE generation -> aggressive park_expert_memory(0)
            //    WITHOUT cancelling active turn or unloading the MoE model!
            val inTurn = CountDownLatch(1)
            val trimDone = CountDownLatch(1)
            bridge.onGenerateHook = { _, cb ->
                inTurn.countDown()
                assertTrue(trimDone.await(3, TimeUnit.SECONDS))
                cb.onTextChunk("survived-trim")
                cb.onHudSample(bridge.hudJson)
                0
            }

            val trimThread = Thread {
                assertTrue(inTurn.await(3, TimeUnit.SECONDS))
                mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
                mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND)
                mgr.handleLowMemory()
                trimDone.countDown()
            }
            trimThread.start()

            val outText = StringBuilder()
            val metrics = mgr.generateChatTurnV2(
                sessionId = "local_qwen4_active_trim",
                historyBeforePrompt = emptyList(),
                userPrompt = "Keep generating during trim",
                systemInstruction = "",
                thinkingEffort = ThinkingEffort.MEDIUM,
                enableLocalTools = false,
                callbacks = GenerationChunkCallbacks(onTextDelta = { outText.append(it) }),
            )
            trimThread.join(3000)

            assertFalse("Elastic MoE trim must NOT abort active generation", metrics.aborted)
            assertEquals("survived-trim", outText.toString())
            assertEquals("Elastic MoE trim must NOT cancel active turn", 0, bridge.cancelCalls.get())
            assertEquals("Elastic MoE trim must NOT unload the model", 0, bridge.unloadCalls.get())
            assertEquals(qwen4.id, mgr.loadedModelId)
            assertTrue(
                "Aggressive trim levels must invoke parkExpertMemory(0)",
                bridge.parkTargetFreeMbs.count { it == 0 } >= 3,
            )
            val lowMemTelemetry = telemetryUpdates.firstOrNull {
                it.memoryTrimState == LingerFastEngineManager.MEMORY_TRIM_STATE_LOW_MEMORY
            }
            assertNotNull("HUD telemetry must reflect onLowMemory park state", lowMemTelemetry)
            assertEquals(2400, lowMemTelemetry!!.parkedExpertsMb)
            assertEquals(0, lowMemTelemetry.residentExpertsMb)
            assertEquals(7L, lowMemTelemetry.lastParkElapsedMs)

            mgr.close()
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `router and controller treat parkExpertMemory as safe no-op on LiteRT-LM fallback and propagate HUD telemetry`() = runBlocking {
        val root = Files.createTempDirectory("linger-b4-router-ctrl").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val liteRtFile = File(root, "qwen3.litertlm").apply { writeBytes(ByteArray(128) { 4 }) }
            val qwen4Primary = File(root, "qwen4-1.gguf").apply { writeBytes(ByteArray(128) { 5 }) }
            val qwen4Engram = File(root, "qwen4-2.gguf").apply { writeBytes(ByteArray(128) { 6 }) }

            val liteRtFake = object : OnDeviceInferenceEngine {
                override val engineFamily = OnDeviceEngineFamily.LITERT_LM
                override var loadedModelId: String? = null
                override var loadedModelName: String? = null
                override var activeBackendLabel: String = "GPU"
                val trimLevels = CopyOnWriteArrayList<Int>()
                override suspend fun loadModel(
                    spec: OnDeviceModelSpec,
                    modelFile: File,
                    accelerator: AcceleratorPreference,
                    maxContextTokens: Int,
                    cpuThreads: Int,
                ): EngineLoadResult {
                    loadedModelId = spec.id
                    loadedModelName = spec.displayName
                    return EngineLoadResult(spec.id, spec.displayName, "GPU", false, 1L, engineFamily)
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
                override suspend fun unload() { loadedModelId = null }
                override fun handleTrimMemory(level: Int) { trimLevels += level }
                override fun close() = Unit
            }

            val fastBridge = FakeV2NativeBridge()
            val fastMgr = LingerFastEngineManager(
                kvCacheDir = File(root, "kv"),
                blacklistSentinelFile = File(root, "blacklist.sentinel"),
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                bridge = fastBridge,
                sdkIntProvider = { 35 },
            )
            val router = OnDeviceEngineRouter(liteRtEngine = liteRtFake, fastGgmlEngine = fastMgr)

            // When LiteRT-LM is active, parkExpertMemory is a clean idempotent no-op.
            val liteSpec = OnDeviceModelCatalog.findById("qwen3-4b-instruct-2507")!!
            router.loadModel(liteSpec, liteRtFile, AcceleratorPreference.AUTO, 4096, 4)
            val litePark = router.parkExpertMemory(0L)
            assertTrue(litePark.ok)
            assertEquals(0, litePark.freedMb)
            assertTrue(fastBridge.parkTargetFreeMbs.isEmpty())

            // Wire router into OnDeviceController and load Qwen4-35B-A3B -> onLowMemory updates controller.state.liveHud!
            val store = LocalChatStore(File(root, "store"))
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(50) })
            val controller = OnDeviceController(
                appContext = null,
                scope = scope,
                store = store,
                storage = storage,
                nativePackManager = null,
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12), ufsSequentialReadMbPerSec = 3500.0) },
                desktopNotesProvider = { emptyList() },
                engineOverride = router,
                openAiClient = LocalOpenAiLoopbackClient(),
                piClient = PhonePiBridgeClient(),
                downloadDispatcher = object : ModelDownloadDispatcher {
                    override fun startDownload(modelId: String, mirror: DownloadMirrorSource) = Unit
                    override fun cancelDownload(modelId: String) = Unit
                },
                isMeteredNetworkProvider = { false },
                onShowToast = { _, _ -> },
                token = OnDeviceControllerInternalToken,
            )

            val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
            router.loadBundle(
                EngineModelBundle(spec = qwen4, primaryFile = qwen4Primary, engramPleFile = qwen4Engram),
                EngineLoadOptions(maxContextTokens = 32768, cpuThreads = 6),
            )
            controller.onLowMemory()
            fastMgr.awaitPendingTasksForTesting()

            val hud = controller.state.value.liveHud
            assertNotNull("Controller liveHud must update on elastic memory protection", hud)
            assertEquals(LingerFastEngineManager.MEMORY_TRIM_STATE_LOW_MEMORY, hud!!.memoryTrimState)
            assertEquals(2400, hud.parkedExpertsMb)
            assertEquals(0, hud.residentExpertsMb)
            assertEquals(qwen4.id, router.loadedModelId)

            controller.close()
        } finally {
            scope.cancel()
            root.deleteRecursively()
        }
    }
}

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
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class OnDevicePhase2B4IntegrationTest {

    private fun gib(count: Long): Long = count * 1024L * 1024L * 1024L

    /** Builds a minimal valid GGUF v3 file with a single tensor of the given [ggmlType]. */
    private fun writeSyntheticGguf(file: File, tensorName: String, ggmlType: Int): File {
        val out = ByteArrayOutputStream()
        fun u32(v: Int) = out.write(ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(v).array())
        fun u64(v: Long) = out.write(ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(v).array())
        fun str(s: String) {
            val bytes = s.toByteArray(Charsets.UTF_8)
            u64(bytes.size.toLong())
            out.write(bytes)
        }
        out.write("GGUF".toByteArray(Charsets.US_ASCII))
        u32(3) // version
        u64(1L) // n_tensors
        u64(1L) // n_kv
        // 1 KV entry: split.no = 1u32
        str("split.no")
        u32(4) // GGUF_TYPE_UINT32
        u32(1)
        // 1 tensor header
        str(tensorName)
        u32(2) // ndims
        u64(128L)
        u64(1024L)
        u32(ggmlType)
        u64(0L) // offset
        file.writeBytes(out.toByteArray())
        return file
    }

    /** Builds a minimal 64-byte LENGRAM1 v1 standalone table header. */
    private fun writeSyntheticLengram1(file: File, version: Int, ggmlType: Int): File {
        val buf = ByteBuffer.allocate(64).order(ByteOrder.LITTLE_ENDIAN)
        buf.put("LENGRAM1".toByteArray(Charsets.US_ASCII))
        buf.putInt(8, version)
        buf.putInt(12, ggmlType)
        buf.putInt(16, 128) // row_dim
        buf.putLong(24, 1024L) // n_rows
        buf.putLong(32, 64L) // table_offset
        file.writeBytes(buf.array())
        return file
    }

    private open class FakeV2NativeBridge(
        private val reportedAbiVersion: Int = LingerInferNative.EXPECTED_ABI_VERSION,
    ) : LingerInferNativeBridge {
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
        val trimThreadNames = CopyOnWriteArrayList<String>()
        val parkTargetFreeMbs = CopyOnWriteArrayList<Int>()
        val unloadCalls = AtomicInteger(0)
        val cancelCalls = AtomicInteger(0)

        var throwOnLoadModelV2: Throwable? = null
        var onTrimHook: ((Int) -> Int)? = null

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

        override fun abiVersion(): Int = reportedAbiVersion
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
            throwOnLoadModelV2?.let { throw it }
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
            trimThreadNames += Thread.currentThread().name
            return onTrimHook?.invoke(level) ?: 0
        }

        override fun unload(handle: Long) {
            unloadCalls.incrementAndGet()
        }

        override fun destroy(handle: Long) = Unit
    }

    @Test
    fun `v0_3_0 infer pack pin locks exact release URL, size, ABI v3, and SHA-256`() {
        assertEquals("0.3.0", INFER_PACK_BASE_PINNED_ENGINE_VERSION)
        assertEquals(
            "https://github.com/oldwinter/linger-infer-android/releases/download/v0.3.0/linger-infer-android-0.3.0-arm64-v8a.tar.gz",
            INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_URL,
        )
        assertEquals(
            "9c791807fa4018ce7237871467650d55e2bab86b27d9a7a6c4bf4bca830b0c5a",
            INFER_PACK_BASE_PINNED_UPSTREAM_ARCHIVE_SHA256,
        )
        assertEquals(65_194_896L, NativePackSpec.INFER_PACK_BASE_ARM64.estimatedBytes)
        assertEquals(3, LingerInferNative.EXPECTED_ABI_VERSION)
        assertEquals(1, LingerInferNative.MIN_SUPPORTED_ABI_VERSION)
    }

    @Test
    fun `GgufEngramHeaderGuard enforces ABI v2 rejection and ABI v3 activation for IQ4_NL`() = runBlocking {
        val dir = Files.createTempDirectory("linger-b4-engram-guard").toFile()
        try {
            // Supported Engram types on both ABI v2 and ABI v3: F32(0), F16(1), Q4_0(2), Q8_0(8), BF16(30).
            for (t in listOf(0, 1, 2, 8, 30)) {
                val f = writeSyntheticGguf(File(dir, "engram_t$t.gguf"), "per_layer_token_embd.weight", t)
                val resV2 = GgufEngramHeaderGuard.inspect(f, engineAbiVersion = LingerInferNative.ABI_VERSION_V2)
                assertTrue("ggml_type=$t must be supported on ABI v2", resV2.supported)
                assertEquals(t, resV2.ggmlType)
                assertEquals("per_layer_token_embd.weight", resV2.tensorName)
                val resV3 = GgufEngramHeaderGuard.inspect(f, engineAbiVersion = LingerInferNative.ABI_VERSION_V3)
                assertTrue("ggml_type=$t must be supported on ABI v3", resV3.supported)
            }

            // IQ4_NL(20): rejected on ABI v2 (v0.2.0 fallback), allowed on ABI v3 (v0.3.0 native Engram).
            val iq4nl = writeSyntheticGguf(File(dir, "engram_iq4nl.gguf"), "per_layer_token_embd.weight", 20)
            val iq4ResV2 = GgufEngramHeaderGuard.inspect(iq4nl, engineAbiVersion = LingerInferNative.ABI_VERSION_V2)
            assertFalse("IQ4_NL (ggml_type=20) must be rejected for ABI v2 engram_ple_path", iq4ResV2.supported)
            assertEquals(20, iq4ResV2.ggmlType)
            val iq4ResV3 = GgufEngramHeaderGuard.inspect(iq4nl, engineAbiVersion = LingerInferNative.ABI_VERSION_V3)
            assertTrue("IQ4_NL (ggml_type=20) must be allowed for ABI v3 engram_ple_path", iq4ResV3.supported)
            assertEquals(20, iq4ResV3.ggmlType)

            // Unknown / unsupported types (e.g. Q5_1=7) remain rejected on both ABI v2 and ABI v3.
            val q51 = writeSyntheticGguf(File(dir, "engram_q51.gguf"), "per_layer_token_embd.weight", 7)
            assertFalse("Q5_1 (ggml_type=7) must be rejected on ABI v2", GgufEngramHeaderGuard.inspect(q51, LingerInferNative.ABI_VERSION_V2).supported)
            assertFalse("Q5_1 (ggml_type=7) must be rejected on ABI v3", GgufEngramHeaderGuard.inspect(q51, LingerInferNative.ABI_VERSION_V3).supported)

            // Standalone LENGRAM1 v1 with Q4_0 passes; IQ4_NL passes on v3 and fails on v2.
            val lengramOk = writeSyntheticLengram1(File(dir, "engram.legm"), version = 1, ggmlType = 2)
            assertTrue(GgufEngramHeaderGuard.inspect(lengramOk, LingerInferNative.ABI_VERSION_V2).supported)
            val lengramIq4 = writeSyntheticLengram1(File(dir, "engram_iq4.legm"), version = 1, ggmlType = 20)
            assertFalse(GgufEngramHeaderGuard.inspect(lengramIq4, LingerInferNative.ABI_VERSION_V2).supported)
            assertTrue(GgufEngramHeaderGuard.inspect(lengramIq4, LingerInferNative.ABI_VERSION_V3).supported)

            // Engine integration on ABI v2: IQ4_NL is omitted safely (null), while Q4_0 is forwarded.
            val primary = File(dir, "qwen4-1.gguf").apply { writeBytes(ByteArray(256) { 1 }) }
            val q40Engram = writeSyntheticGguf(File(dir, "engram_q40.gguf"), "per_layer_token_embd.weight", 2)
            val bridgeV2 = FakeV2NativeBridge(reportedAbiVersion = LingerInferNative.ABI_VERSION_V2)
            val mgrV2 = LingerFastEngineManager(
                kvCacheDir = File(dir, "kv"),
                blacklistSentinelFile = File(dir, "blacklist.sentinel"),
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                bridge = bridgeV2,
                sdkIntProvider = { 35 },
            )
            val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!

            mgrV2.loadBundle(
                bundle = EngineModelBundle(spec = qwen4, primaryFile = primary, engramPleFile = iq4nl),
                options = EngineLoadOptions(maxContextTokens = 32768, cpuThreads = 6),
            )
            assertNull("IQ4_NL file MUST NOT be passed to ABI v2 engram_ple_path", bridgeV2.lastEngramPle)
            assertFalse("IQ4_NL split must not falsely enable elastic Engram flag on ABI v2", mgrV2.isElasticMoeLoaded())

            mgrV2.loadBundle(
                bundle = EngineModelBundle(spec = qwen4, primaryFile = primary, engramPleFile = q40Engram),
                options = EngineLoadOptions(maxContextTokens = 32768, cpuThreads = 6),
            )
            assertEquals(q40Engram.absolutePath, bridgeV2.lastEngramPle)
            assertTrue("Verified Q4_0 Engram activates elastic offload", mgrV2.isElasticMoeLoaded())
            mgrV2.close()
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `loadBundle clears stale loaded state when native loadModelV2 throws IllegalStateException`() = runBlocking {
        val dir = Files.createTempDirectory("linger-b4-load-throw").toFile()
        try {
            val primary = File(dir, "spark.gguf").apply { writeBytes(ByteArray(256) { 1 }) }
            val second = File(dir, "qwen4.gguf").apply { writeBytes(ByteArray(256) { 2 }) }
            val bridge = FakeV2NativeBridge()
            val mgr = LingerFastEngineManager(
                kvCacheDir = File(dir, "kv"),
                blacklistSentinelFile = File(dir, "blacklist.sentinel"),
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                bridge = bridge,
                sdkIntProvider = { 35 },
            )
            val spark = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.SPARK_X2_6_4B_ID)!!
            val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!

            mgr.loadBundle(EngineModelBundle(spec = spark, primaryFile = primary), EngineLoadOptions())
            assertEquals(spark.id, mgr.loadedModelId)

            // Simulate native JNI ThrowNew(IllegalStateException) during second model load after unloading first.
            bridge.throwOnLoadModelV2 = IllegalStateException("engram_ple_path load failed: unsupported Engram ggml_type=20")
            val err = runCatching {
                mgr.loadBundle(EngineModelBundle(spec = qwen4, primaryFile = second), EngineLoadOptions())
            }.exceptionOrNull()
            assertTrue(err is IllegalStateException)
            assertNull("Stale loadedModelId MUST be cleared when native loadModelV2 throws", mgr.loadedModelId)
            assertNull("Stale loadedModelName MUST be cleared when native loadModelV2 throws", mgr.loadedModelName)
            assertEquals("", mgr.activeBackendLabel)
            assertFalse(mgr.isElasticMoeLoaded())

            mgr.close()
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `MiniCPM5-15B-A2_5B and Qwen4-35B-A3B catalog tiers enforce sibling SHARD split-2, verified hashes, manual Q3_K opt-in, and zero silent Q2 downgrade`() {
        val minicpm5 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.MINICPM5_15B_Q4_ID)!!
        val qwen4Q4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
        val qwen4Q3k = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID)!!

        // MiniCPM5-15B-A2.5B active single-file Q4 primary with dual-source HF + ModelScope URLs and verified SHA-256.
        assertFalse(minicpm5.comingSoon)
        assertFalse(minicpm5.manualOptInOnly)
        assertEquals(ModelArtifactFormat.GGUF_SINGLE, minicpm5.artifactFormat)
        assertEquals(
            "658e7b698a9ad0a7bd061b9a676a48c5c6acc0cf8bb98e327d6b3c8b306cf523",
            minicpm5.sha256,
        )
        assertTrue(minicpm5.downloadUrl(DownloadMirrorSource.HUGGINGFACE).contains("openbmb/MiniCPM5-15B-A2.5B-GGUF"))
        assertTrue(minicpm5.downloadUrl(DownloadMirrorSource.MODELSCOPE).contains("OpenBMB/MiniCPM5-15B-A2.5B-GGUF"))

        // Qwen4-35B-A3B Q4 primary 2-split manifest: main MoE + sibling IQ4_NL split-2 SHARD (NOT ENGRAM_PLE!) + optional DFlash2 draft.
        assertFalse(qwen4Q4.comingSoon)
        assertFalse(qwen4Q4.manualOptInOnly)
        assertEquals(ModelArtifactFormat.GGUF_SHARDED, qwen4Q4.artifactFormat)
        val q4Artifacts = qwen4Q4.resolvedArtifacts()
        assertEquals(3, q4Artifacts.size)
        val q4Weights = q4Artifacts.first { it.role == ModelArtifactRole.WEIGHTS }
        val q4Shard2 = q4Artifacts.first { it.role == ModelArtifactRole.SHARD }
        val q4Draft = q4Artifacts.first { it.role == ModelArtifactRole.DRAFT }
        assertTrue("IQ4_NL split-2 must NOT be tagged ENGRAM_PLE", q4Artifacts.none { it.role == ModelArtifactRole.ENGRAM_PLE })
        assertFalse(q4Weights.optional)
        assertFalse(q4Shard2.optional)
        assertTrue(q4Draft.optional)
        assertTrue(
            qwen4Q4.downloadUrlForArtifact(DownloadMirrorSource.HUGGINGFACE, q4Weights)
                .endsWith("/UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf?download=true"),
        )
        assertTrue(
            qwen4Q4.downloadUrlForArtifact(DownloadMirrorSource.MODELSCOPE, q4Shard2)
                .endsWith("/UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf"),
        )
        assertTrue(
            qwen4Q4.downloadUrlForArtifact(DownloadMirrorSource.HUGGINGFACE, q4Draft)
                .endsWith("/MTP/dflash-Qwen4-35B-A3B-Q4_K_M.gguf?download=true"),
        )

        // Manual opt-in Q3_K storage-saver variant also uses sibling SHARD for split-2.
        assertFalse(qwen4Q3k.comingSoon)
        assertTrue(qwen4Q3k.manualOptInOnly)
        assertEquals(OnDeviceModelCatalog.QWEN4_35B_Q4_ID, qwen4Q3k.storageSaverVariantOf)
        assertTrue(qwen4Q3k.resolvedArtifacts().any { it.role == ModelArtifactRole.SHARD })
        assertTrue(qwen4Q3k.resolvedArtifacts().none { it.role == ModelArtifactRole.ENGRAM_PLE })

        // Zero silent Q2 downgrade regression guard across all curated models.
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
    }

    @Test
    fun `production controller and preflight enforce manualOptInOnly Q3_K resolution and block Q2 quants fail-closed`() = runBlocking {
        val root = Files.createTempDirectory("linger-b4-prod-q3k").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val store = LocalChatStore(File(root, "store"))
            val storage = OnDeviceModelStorage(File(root, "models"), availableStorageProvider = { gib(60) })
            val startedIds = CopyOnWriteArrayList<String>()
            val toasts = CopyOnWriteArrayList<Pair<String, Boolean>>()

            val controller = OnDeviceController(
                appContext = null,
                scope = scope,
                store = store,
                storage = storage,
                nativePackManager = null,
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12), ufsSequentialReadMbPerSec = 3500.0) },
                desktopNotesProvider = { emptyList() },
                engineOverride = object : OnDeviceInferenceEngine {
                    override val loadedModelId: String? = null
                    override val loadedModelName: String? = null
                    override val activeBackendLabel: String = ""
                    override suspend fun loadModel(spec: OnDeviceModelSpec, modelFile: File, accelerator: AcceleratorPreference, maxContextTokens: Int, cpuThreads: Int) = error("unused")
                    override suspend fun generateChatTurn(sessionId: String, historyBeforePrompt: List<LocalChatMessage>, userPrompt: String, systemInstruction: String, enableThinking: Boolean, enableLocalTools: Boolean, callbacks: GenerationChunkCallbacks) = error("unused")
                    override suspend fun generateStatelessCompletion(messages: List<Pair<String, String>>, temperature: Double?, maxTokens: Int?, onDelta: (String) -> Unit) = error("unused")
                    override fun cancelActiveGeneration() = Unit
                    override fun resetConversation(sessionId: String?) = Unit
                    override suspend fun unload() = Unit
                    override fun handleTrimMemory(level: Int) = Unit
                    override fun close() = Unit
                },
                openAiClient = LocalOpenAiLoopbackClient(),
                piClient = PhonePiBridgeClient(),
                downloadDispatcher = object : ModelDownloadDispatcher {
                    override fun startDownload(modelId: String, mirror: DownloadMirrorSource) {
                        startedIds += modelId
                    }

                    override fun cancelDownload(modelId: String) = Unit
                },
                isMeteredNetworkProvider = { false },
                onShowToast = { msg, err -> toasts += msg to err },
                token = OnDeviceControllerInternalToken,
            )

            // 1. Default selectModel(qwen4 Q4) keeps Q4 (never silently switches to Q3_K).
            controller.selectModel(OnDeviceModelCatalog.QWEN4_35B_Q4_ID, explicitStorageSaverOptIn = false)
            assertEquals(OnDeviceModelCatalog.QWEN4_35B_Q4_ID, controller.state.value.config.selectedModelId)

            // 2. Explicit opt-in selectModel(qwen4 Q4, explicitStorageSaverOptIn=true) resolves to Q3_K storage saver.
            controller.selectModel(OnDeviceModelCatalog.QWEN4_35B_Q4_ID, explicitStorageSaverOptIn = true)
            assertEquals(OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID, controller.state.value.config.selectedModelId)

            // 3. startDownload with explicitStorageSaverOptIn=true dispatches qwen4-35b-a3b-q3k in production!
            controller.startDownload(OnDeviceModelCatalog.QWEN4_35B_Q4_ID, explicitStorageSaverOptIn = true)
            assertEquals(listOf(OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID), startedIds.toList())

            // 4. Forbidden Q2/IQ2 model IDs are rejected fail-closed in selectModel, startDownload, evaluatePreflight, and evaluateLaunchPreflight!
            controller.selectModel("qwen4-35b-a3b-UD-Q2_K_XL")
            assertEquals(
                "Forbidden Q2 model ID must not overwrite selectedModelId",
                OnDeviceModelCatalog.QWEN4_35B_Q3K_STORAGE_SAVER_ID,
                controller.state.value.config.selectedModelId,
            )
            controller.startDownload("qwen4-35b-a3b-IQ2_XS")
            assertEquals("Forbidden Q2 download must not dispatch", 1, startedIds.size)
            assertTrue(toasts.any { it.second && it.first.contains("Q2") })

            val bogusQ2Spec = OnDeviceModelSpec(
                id = "bogus-q2",
                displayName = "Bogus Q2",
                family = "Qwen4",
                fileName = "Qwen4-UD-Q2_K_XL.gguf",
                expectedSizeBytes = 1024L,
                estimatedRamMb = 2048,
                defaultContextTokens = 4096,
                quantization = "UD-Q2_K_XL",
                tier = ModelTierBadge.LIGHTWEIGHT,
            )
            val preflightQ2 = storage.evaluatePreflight(bogusQ2Spec, DeviceHardwareProfile(totalRamBytes = gib(16)))
            assertFalse("evaluatePreflight must block non-imported Q2 spec", preflightQ2.allowed)
            val launchQ2 = storage.evaluateLaunchPreflight(bogusQ2Spec, DeviceHardwareProfile(totalRamBytes = gib(16)))
            assertFalse("evaluateLaunchPreflight must block non-imported Q2 spec", launchQ2.allowed)

            controller.close()
        } finally {
            ModelDownloadServiceBus.clearStateForTesting()
            scope.cancel()
            root.deleteRecursively()
        }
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
    fun `loadModelV2 wires FlashMoE params, Qwen4 temperature guardrail, Spark enable_thinking=false, and exact v0_2_0 HUD keys`() = runBlocking {
        val dir = Files.createTempDirectory("linger-b4-engine").toFile()
        try {
            val primary = File(dir, "qwen4-part1.gguf").apply { writeBytes(ByteArray(256) { 1 }) }
            val q40Engram = writeSyntheticGguf(File(dir, "qwen4-engram-q40.gguf"), "per_layer_token_embd.weight", 2)
            val draft = File(dir, "dflash.gguf").apply { writeBytes(ByteArray(128) { 3 }) }
            val expertsDir = File(dir, "experts").apply {
                mkdirs()
                File(this, "experts_manifest.json").writeText("""{"version":1}""")
            }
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
                    engramPleFile = q40Engram,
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
            assertEquals(q40Engram.absolutePath, bridge.lastEngramPle)
            assertEquals(draft.absolutePath, bridge.lastDraftModel)
            assertEquals(expertsDir.absolutePath, bridge.lastExpertsDir)
            assertEquals(3072, bridge.lastFlashMoeRamBudgetMb)
            assertTrue(bridge.lastUseMmap)
            assertEquals(LingerInferNative.SPECULATIVE_AUTO, bridge.lastSpeculativeMode)

            // parseHudSample ignores phantom native keys and sources trim/park strictly from Kotlin state.
            val phantomSample = mgr.parseHudSample(
                """{"phase":2,"ttft_ms":100,"decode_tok_per_sec":15.0,"resident_experts_mb":1200,"io_stall_ms":1.5,"spec_accept_rate":0.68,"parked_experts_mb":9999,"memory_trim_state":"bogus_native"}""",
            )!!
            assertEquals(1200, phantomSample.residentExpertsMb)
            assertEquals(0, phantomSample.parkedExpertsMb)
            assertEquals(LingerFastEngineManager.MEMORY_TRIM_STATE_NORMAL, phantomSample.memoryTrimState)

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
    fun `elastic trim invokes single-pass trimMemory off caller thread without double-evicting parkExpertMemory and coalesces concurrent callbacks`() = runBlocking {
        val dir = Files.createTempDirectory("linger-b4-trim-elastic").toFile()
        try {
            val primary = File(dir, "qwen4-part1.gguf").apply { writeBytes(ByteArray(256) { 1 }) }
            val expertsDir = File(dir, "experts").apply {
                mkdirs()
                File(this, "experts_manifest.json").writeText("""{"version":1}""")
            }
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

            // 2. Load elastic bundle WITH real experts_manifest.json.
            val telemetryUpdates = CopyOnWriteArrayList<LiveInferenceHudSample>()
            mgr.setHudTelemetryListener { telemetryUpdates += it }

            val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
            mgr.loadBundle(
                bundle = EngineModelBundle(spec = qwen4, primaryFile = primary, expertsDir = expertsDir),
                options = EngineLoadOptions(maxContextTokens = 32768, cpuThreads = 6),
            )
            assertTrue(mgr.isElasticMoeLoaded())

            // 3. RUNNING_MODERATE -> single-pass trimMemory(5) ONLY (ZERO redundant parkExpertMemory calls!), off caller thread!
            val callerThread = Thread.currentThread().name
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE)
            mgr.awaitPendingTasksForTesting()
            assertEquals(listOf(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE), bridge.trimLevels.toList())
            assertTrue("handleTrimMemory MUST NOT double-evict via parkExpertMemory", bridge.parkTargetFreeMbs.isEmpty())
            assertEquals("linger-fast-trim", bridge.trimThreadNames.last())
            assertNotEquals("Trim must run off caller/main thread", callerThread, bridge.trimThreadNames.last())
            assertEquals(qwen4.id, mgr.loadedModelId)
            assertEquals(LingerFastEngineManager.MEMORY_TRIM_STATE_RUNNING_MODERATE, telemetryUpdates.last().memoryTrimState)

            // 4. RUNNING_LOW -> single-pass trimMemory(10) ONLY, ZERO parkExpertMemory calls!
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
            mgr.awaitPendingTasksForTesting()
            assertEquals(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW, bridge.trimLevels.last())
            assertTrue("RUNNING_LOW MUST NOT call parkExpertMemory", bridge.parkTargetFreeMbs.isEmpty())
            assertEquals(qwen4.id, mgr.loadedModelId)
            assertEquals(LingerFastEngineManager.MEMORY_TRIM_STATE_RUNNING_LOW, telemetryUpdates.last().memoryTrimState)

            // 5. Concurrent trim callbacks during ACTIVE generation:
            //    - Main/caller thread returns IMMEDIATELY even while native trim blocks on PrefetchQuiesceGuard!
            //    - Higher-severity queued callbacks coalesce cleanly to COMPLETE/LOW_MEMORY!
            //    - Active generation completes without abort/cancel/unload!
            val inTurn = CountDownLatch(1)
            val firstTrimEntered = CountDownLatch(1)
            val releaseFirstTrim = CountDownLatch(1)
            val allowTurnFinish = CountDownLatch(1)
            val blockedOnce = AtomicBoolean(false)

            bridge.onTrimHook = { _ ->
                if (blockedOnce.compareAndSet(false, true)) {
                    firstTrimEntered.countDown()
                    releaseFirstTrim.await(3, TimeUnit.SECONDS)
                }
                0
            }
            bridge.onGenerateHook = { _, cb ->
                inTurn.countDown()
                assertTrue(allowTurnFinish.await(3, TimeUnit.SECONDS))
                cb.onTextChunk("survived-trim")
                cb.onHudSample(bridge.hudJson)
                0
            }

            val callerReturnedBeforeUnblock = AtomicBoolean(false)
            val trimThread = Thread {
                assertTrue(inTurn.await(3, TimeUnit.SECONDS))
                mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
                assertTrue(firstTrimEntered.await(3, TimeUnit.SECONDS))
                // Fire burst of concurrent trim callbacks while first native trim is blocked -> must return immediately & coalesce!
                mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
                mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND)
                mgr.handleLowMemory()
                callerReturnedBeforeUnblock.set(true)
                releaseFirstTrim.countDown()
                mgr.awaitPendingTrimTasksForTesting()
                allowTurnFinish.countDown()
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
            bridge.onTrimHook = null

            assertTrue("Caller thread must return immediately without blocking on native trim", callerReturnedBeforeUnblock.get())
            assertFalse("Elastic MoE trim must NOT abort active generation", metrics.aborted)
            assertEquals("survived-trim", outText.toString())
            assertEquals("Elastic MoE trim must NOT cancel active turn", 0, bridge.cancelCalls.get())
            assertEquals("Elastic MoE trim must NOT unload the model", 0, bridge.unloadCalls.get())
            assertEquals(qwen4.id, mgr.loadedModelId)
            assertTrue("Trim callbacks MUST NOT invoke redundant parkExpertMemory", bridge.parkTargetFreeMbs.isEmpty())
            assertEquals(
                "Coalesced burst must execute highest severity TRIM_MEMORY_COMPLETE (80)",
                ComponentCallbacks2.TRIM_MEMORY_COMPLETE,
                bridge.trimLevels.last(),
            )
            assertEquals(LingerFastEngineManager.MEMORY_TRIM_STATE_LOW_MEMORY, telemetryUpdates.last().memoryTrimState)

            // 6. Explicit manual parkExpertMemory(0L) DOES invoke native parkExpertMemory(0) and updates HUD metrics.
            val manualPark = mgr.parkExpertMemory(0L)
            assertTrue(manualPark.ok)
            assertEquals(2400, manualPark.freedMb)
            assertEquals(listOf(0), bridge.parkTargetFreeMbs.toList())
            assertEquals(2400, telemetryUpdates.last().parkedExpertsMb)
            assertEquals(7L, telemetryUpdates.last().lastParkElapsedMs)
            assertEquals(LingerFastEngineManager.MEMORY_TRIM_STATE_PARKED_AGGRESSIVE, telemetryUpdates.last().memoryTrimState)

            mgr.close()
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `single-file MiniCPM5-15B-A2_5B without experts pack or Engram uses dense critical-trim unload safety net and never fakes parked HUD`() = runBlocking {
        val dir = Files.createTempDirectory("linger-b4-minicpm5-dense-trim").toFile()
        try {
            val weights = File(dir, "MiniCPM5-15B-A2.5B-Q4_K_M.gguf").apply { writeBytes(ByteArray(256) { 9 }) }
            val bridge = FakeV2NativeBridge()
            val mgr = LingerFastEngineManager(
                kvCacheDir = File(dir, "kv"),
                blacklistSentinelFile = File(dir, "blacklist.sentinel"),
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                bridge = bridge,
                sdkIntProvider = { 35 },
            )
            val hudUpdates = CopyOnWriteArrayList<LiveInferenceHudSample>()
            mgr.setHudTelemetryListener { hudUpdates += it }

            val minicpm5 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.MINICPM5_15B_Q4_ID)!!
            mgr.loadBundle(
                bundle = EngineModelBundle(spec = minicpm5, primaryFile = weights),
                options = EngineLoadOptions(maxContextTokens = 16384, cpuThreads = 6),
            )
            assertFalse(
                "Single-file MiniCPM5 without experts_manifest.json or Engram must NOT be classified elastic",
                mgr.isElasticMoeLoaded(),
            )

            // Manual parkExpertMemory is a safe no-op and never fakes a "parked" HUD state.
            val parkRes = mgr.parkExpertMemory(0L)
            assertTrue(parkRes.ok)
            assertEquals(0, parkRes.freedMb)
            assertTrue("Dense/single-GGUF MiniCPM5 must not call native parkExpertMemory", bridge.parkTargetFreeMbs.isEmpty())
            assertTrue("Must not emit fake parked HUD update", hudUpdates.isEmpty())

            // Critical trim / onLowMemory MUST take dense unload safety net to prevent OOM!
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            mgr.awaitPendingTasksForTesting()

            assertNull("Critical trim must unload single-file 9.1GB MiniCPM5 to prevent OOM", mgr.loadedModelId)
            assertEquals(1, bridge.unloadCalls.get())
            assertTrue("Must not emit fake parked HUD state on dense unload", hudUpdates.none { it.memoryTrimState.contains("parked") })

            mgr.close()
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `router and controller treat parkExpertMemory as safe no-op on LiteRT-LM fallback and propagate elastic trim HUD telemetry`() = runBlocking {
        val root = Files.createTempDirectory("linger-b4-router-ctrl").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val liteRtFile = File(root, "qwen3.litertlm").apply { writeBytes(ByteArray(128) { 4 }) }
            val qwen4Primary = File(root, "qwen4-1.gguf").apply { writeBytes(ByteArray(128) { 5 }) }
            val expertsDir = File(root, "experts").apply {
                mkdirs()
                File(this, "experts_manifest.json").writeText("""{"version":1}""")
            }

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

            // Wire router into OnDeviceController and load elastic Qwen4 bundle -> onLowMemory updates controller.state.liveHud!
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
                EngineModelBundle(spec = qwen4, primaryFile = qwen4Primary, expertsDir = expertsDir),
                EngineLoadOptions(maxContextTokens = 32768, cpuThreads = 6),
            )
            controller.onLowMemory()
            fastMgr.awaitPendingTasksForTesting()

            val hud = controller.state.value.liveHud
            assertNotNull("Controller liveHud must update on elastic memory protection", hud)
            assertEquals(LingerFastEngineManager.MEMORY_TRIM_STATE_LOW_MEMORY, hud!!.memoryTrimState)
            assertEquals(listOf(ComponentCallbacks2.TRIM_MEMORY_COMPLETE), fastBridge.trimLevels.toList())
            assertTrue("onLowMemory trim must NOT double-evict via parkExpertMemory", fastBridge.parkTargetFreeMbs.isEmpty())
            assertEquals(qwen4.id, router.loadedModelId)

            controller.close()
        } finally {
            scope.cancel()
            root.deleteRecursively()
        }
    }

    @Test
    fun `computeParkTargetFreeMb avoids Long to Int wrap and rounds positive sub-MiB budgets up to 1 MiB`() {
        val mib = 1024L * 1024L
        // Non-positive budgets request aggressive full release (0).
        assertEquals(0, LingerFastEngineManager.computeParkTargetFreeMb(0L, 2048, 3072))
        assertEquals(0, LingerFastEngineManager.computeParkTargetFreeMb(-1L, 2048, 3072))
        assertEquals(0, LingerFastEngineManager.computeParkTargetFreeMb(Long.MIN_VALUE, 2048, 3072))

        // Huge budgets (Long.MAX_VALUE and 32-bit wrap boundary) saturate to Int.MAX_VALUE and return -1 (no eviction).
        assertEquals(-1, LingerFastEngineManager.computeParkTargetFreeMb(Long.MAX_VALUE, 2048, 3072))
        assertEquals(-1, LingerFastEngineManager.computeParkTargetFreeMb(Long.MAX_VALUE, Int.MAX_VALUE, Int.MAX_VALUE))
        assertEquals(
            -1,
            LingerFastEngineManager.computeParkTargetFreeMb((Int.MAX_VALUE.toLong() + 1L) * mib, 2048, 3072),
        )

        // Sub-MiB positive budgets (e.g. 512 KiB, 1 byte) round UP to 1 MiB instead of truncating to 0 (full eviction).
        assertEquals(1, LingerFastEngineManager.computeParkTargetFreeMb(512L * 1024L, 0, 0))
        assertEquals(1, LingerFastEngineManager.computeParkTargetFreeMb(1L, 0, 0))
        assertEquals(-1, LingerFastEngineManager.computeParkTargetFreeMb(512L * 1024L, 1, 3072))
        assertEquals(2047, LingerFastEngineManager.computeParkTargetFreeMb(512L * 1024L, 2048, 3072))
        assertEquals(1, LingerFastEngineManager.computeParkTargetFreeMb(mib, 0, 0))
        assertEquals(2, LingerFastEngineManager.computeParkTargetFreeMb(mib + 1L, 0, 0))
        assertEquals(1024, LingerFastEngineManager.computeParkTargetFreeMb(1024L * mib, 2048, 3072))
    }

    @Test
    fun `concurrent elastic trimMemory, parkExpertMemory, unload, and loadBundle never overlap on native handle`() = runBlocking {
        val dir = Files.createTempDirectory("linger-b4-handle-race").toFile()
        try {
            val primaryA = File(dir, "qwen4-a.gguf").apply { writeBytes(ByteArray(256) { 1 }) }
            val primaryB = File(dir, "qwen4-b.gguf").apply { writeBytes(ByteArray(256) { 2 }) }
            val expertsDir = File(dir, "experts").apply {
                mkdirs()
                File(this, "experts_manifest.json").writeText("""{"version":1}""")
            }

            val inFlightLifecycle = AtomicInteger(0)
            val concurrentOverlap = AtomicBoolean(false)
            val trimEnteredLatch = AtomicReference<CountDownLatch?>(null)
            val parkEnteredLatch = AtomicReference<CountDownLatch?>(null)

            val raceBridge = object : FakeV2NativeBridge() {
                private inline fun <T> guardOverlap(block: () -> T): T {
                    if (inFlightLifecycle.incrementAndGet() > 1) {
                        concurrentOverlap.set(true)
                    }
                    try {
                        return block()
                    } finally {
                        inFlightLifecycle.decrementAndGet()
                    }
                }

                override fun trimMemory(handle: Long, level: Int): Int = guardOverlap {
                    trimEnteredLatch.getAndSet(null)?.countDown()
                    Thread.sleep(25L)
                    super.trimMemory(handle, level)
                }

                override fun parkExpertMemory(handle: Long, targetFreeMb: Int): String = guardOverlap {
                    parkEnteredLatch.getAndSet(null)?.countDown()
                    Thread.sleep(25L)
                    super.parkExpertMemory(handle, targetFreeMb)
                }

                override fun unload(handle: Long) = guardOverlap {
                    Thread.sleep(15L)
                    super.unload(handle)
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
                ): Int = guardOverlap {
                    Thread.sleep(10L)
                    super.loadModelV2(
                        handle, model, mmproj, engramPle, draftModel, expertsDir,
                        context, threads, accelerator, kvQuant, flashMoeRamBudgetMb,
                        useMmap, speculativeMode, htpRuntimeDir, visionResolution,
                    )
                }
            }

            val mgr = LingerFastEngineManager(
                kvCacheDir = File(dir, "kv"),
                blacklistSentinelFile = File(dir, "blacklist.sentinel"),
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12), thermalStatus = "nominal") },
                bridge = raceBridge,
                sdkIntProvider = { 35 },
            )
            val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!

            // 1. Overlap detector: fire elastic handleTrimMemory and immediately race unload() while trimMemory holds native handle.
            mgr.loadBundle(
                bundle = EngineModelBundle(spec = qwen4, primaryFile = primaryA, expertsDir = expertsDir),
                options = EngineLoadOptions(maxContextTokens = 8192, cpuThreads = 4),
            )
            val trimLatch1 = CountDownLatch(1)
            trimEnteredLatch.set(trimLatch1)
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW)
            assertTrue("Expected trimMemory to enter native bridge", trimLatch1.await(2, TimeUnit.SECONDS))
            mgr.unload()
            mgr.awaitPendingTasksForTesting()
            assertFalse("bridge.trimMemory and bridge.unload must NEVER overlap concurrently", concurrentOverlap.get())

            // 2. Overlap detector: fire elastic handleTrimMemory and immediately race loadBundle() switching models.
            mgr.loadBundle(
                bundle = EngineModelBundle(spec = qwen4, primaryFile = primaryA, expertsDir = expertsDir),
                options = EngineLoadOptions(maxContextTokens = 8192, cpuThreads = 4),
            )
            val trimLatch2 = CountDownLatch(1)
            trimEnteredLatch.set(trimLatch2)
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            assertTrue("Expected second trimMemory to enter native bridge", trimLatch2.await(2, TimeUnit.SECONDS))
            mgr.loadBundle(
                bundle = EngineModelBundle(spec = qwen4, primaryFile = primaryB, expertsDir = expertsDir),
                options = EngineLoadOptions(maxContextTokens = 8192, cpuThreads = 4),
            )
            mgr.awaitPendingTasksForTesting()
            assertFalse("bridge.trimMemory and loadBundle unload/reload must NEVER overlap concurrently", concurrentOverlap.get())

            // 3. Overlap detector: race parkExpertMemory(0L) on a worker thread against unload().
            val parkLatch = CountDownLatch(1)
            parkEnteredLatch.set(parkLatch)
            val parkThread = Thread {
                mgr.parkExpertMemory(0L)
            }.apply { start() }
            assertTrue("Expected parkExpertMemory to enter native bridge", parkLatch.await(2, TimeUnit.SECONDS))
            mgr.unload()
            parkThread.join(3000)
            mgr.awaitPendingTasksForTesting()
            assertFalse("bridge.parkExpertMemory and bridge.unload must NEVER overlap concurrently", concurrentOverlap.get())

            // 4. parkExpertMemory(Long.MAX_VALUE) on loaded elastic model is an idempotent no-op (zero native eviction).
            mgr.loadBundle(
                bundle = EngineModelBundle(spec = qwen4, primaryFile = primaryA, expertsDir = expertsDir),
                options = EngineLoadOptions(maxContextTokens = 8192, cpuThreads = 4),
            )
            val parkCountBefore = raceBridge.parkTargetFreeMbs.size
            val maxBudgetPark = mgr.parkExpertMemory(Long.MAX_VALUE)
            assertTrue(maxBudgetPark.ok)
            assertEquals(0, maxBudgetPark.freedMb)
            assertEquals("Long.MAX_VALUE budget must not trigger native eviction", parkCountBefore, raceBridge.parkTargetFreeMbs.size)

            mgr.close()
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `mid-load TRIM_MEMORY_RUNNING_CRITICAL does not unload newly loaded elastic model or overlap native handle`() = runBlocking {
        val dir = Files.createTempDirectory("linger-b4-midload-trim").toFile()
        try {
            val qwenPrimary = File(dir, "qwen4-a.gguf").apply { writeBytes(ByteArray(256) { 1 }) }
            val sparkPrimary = File(dir, "spark.gguf").apply { writeBytes(ByteArray(256) { 2 }) }
            val expertsDir = File(dir, "experts").apply {
                mkdirs()
                File(this, "experts_manifest.json").writeText("""{"version":1}""")
            }

            val inFlightLifecycle = AtomicInteger(0)
            val concurrentOverlap = AtomicBoolean(false)
            val loadEnteredLatch = AtomicReference<CountDownLatch?>(null)
            val releaseLoadLatch = AtomicReference<CountDownLatch?>(null)

            val bridge = object : FakeV2NativeBridge() {
                private inline fun <T> guardOverlap(block: () -> T): T {
                    if (inFlightLifecycle.incrementAndGet() > 1) {
                        concurrentOverlap.set(true)
                    }
                    try {
                        return block()
                    } finally {
                        inFlightLifecycle.decrementAndGet()
                    }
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
                ): Int = guardOverlap {
                    loadEnteredLatch.getAndSet(null)?.countDown()
                    releaseLoadLatch.getAndSet(null)?.await(3, TimeUnit.SECONDS)
                    super.loadModelV2(
                        handle, model, mmproj, engramPle, draftModel, expertsDir,
                        context, threads, accelerator, kvQuant, flashMoeRamBudgetMb,
                        useMmap, speculativeMode, htpRuntimeDir, visionResolution,
                    )
                }

                override fun trimMemory(handle: Long, level: Int): Int = guardOverlap {
                    super.trimMemory(handle, level)
                }

                override fun unload(handle: Long) = guardOverlap {
                    super.unload(handle)
                }
            }

            val mgr = LingerFastEngineManager(
                kvCacheDir = File(dir, "kv"),
                blacklistSentinelFile = File(dir, "blacklist.sentinel"),
                hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12), thermalStatus = "nominal") },
                bridge = bridge,
                sdkIntProvider = { 35 },
            )
            val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
            val spark = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.SPARK_X2_6_4B_ID)!!

            // 1. Fresh elastic load paused inside loadModelV2: mid-load TRIM_MEMORY_RUNNING_CRITICAL must NOT unload qwen4!
            val entered1 = CountDownLatch(1)
            val release1 = CountDownLatch(1)
            loadEnteredLatch.set(entered1)
            releaseLoadLatch.set(release1)
            val loadJob1 = async(Dispatchers.Default) {
                mgr.loadBundle(
                    bundle = EngineModelBundle(spec = qwen4, primaryFile = qwenPrimary, expertsDir = expertsDir),
                    options = EngineLoadOptions(maxContextTokens = 8192, cpuThreads = 4),
                )
            }
            assertTrue("Expected loadModelV2 to enter native bridge", entered1.await(2, TimeUnit.SECONDS))
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            release1.countDown()
            loadJob1.await()
            mgr.awaitPendingTasksForTesting()

            assertEquals("Mid-load critical trim must keep newly loaded elastic model", qwen4.id, mgr.loadedModelId)
            assertTrue("Elastic flag must remain active after mid-load trim", mgr.isElasticMoeLoaded())
            assertEquals("Mid-load critical trim must not unload newly loaded elastic model", 0, bridge.unloadCalls.get())
            assertFalse("No concurrent native handle overlap allowed", concurrentOverlap.get())

            // 2. Dense -> elastic transition paused inside loadModelV2: mid-load TRIM_MEMORY_RUNNING_CRITICAL must NOT unload new elastic model!
            mgr.loadBundle(
                bundle = EngineModelBundle(spec = spark, primaryFile = sparkPrimary),
                options = EngineLoadOptions(maxContextTokens = 8192, cpuThreads = 4),
            )
            val unloadsBeforeSwitch = bridge.unloadCalls.get()
            val entered2 = CountDownLatch(1)
            val release2 = CountDownLatch(1)
            loadEnteredLatch.set(entered2)
            releaseLoadLatch.set(release2)
            val loadJob2 = async(Dispatchers.Default) {
                mgr.loadBundle(
                    bundle = EngineModelBundle(spec = qwen4, primaryFile = qwenPrimary, expertsDir = expertsDir),
                    options = EngineLoadOptions(maxContextTokens = 8192, cpuThreads = 4),
                )
            }
            assertTrue("Expected switch loadModelV2 to enter native bridge", entered2.await(2, TimeUnit.SECONDS))
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            release2.countDown()
            loadJob2.await()
            mgr.awaitPendingTasksForTesting()

            assertEquals("Switch to elastic model must survive mid-load critical trim", qwen4.id, mgr.loadedModelId)
            assertEquals(
                "Only the prior dense model unload before loadModelV2 is expected",
                unloadsBeforeSwitch + 1,
                bridge.unloadCalls.get(),
            )
            assertFalse("No concurrent native handle overlap allowed on switch", concurrentOverlap.get())

            // 3. Fresh dense load paused inside loadModelV2: stale pre-load trim must NOT unload the newly loaded dense model!
            mgr.unload()
            val unloadsBeforeDense = bridge.unloadCalls.get()
            val entered3 = CountDownLatch(1)
            val release3 = CountDownLatch(1)
            loadEnteredLatch.set(entered3)
            releaseLoadLatch.set(release3)
            val loadJob3 = async(Dispatchers.Default) {
                mgr.loadBundle(
                    bundle = EngineModelBundle(spec = spark, primaryFile = sparkPrimary),
                    options = EngineLoadOptions(maxContextTokens = 8192, cpuThreads = 4),
                )
            }
            assertTrue("Expected dense loadModelV2 to enter native bridge", entered3.await(2, TimeUnit.SECONDS))
            mgr.handleTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL)
            release3.countDown()
            loadJob3.await()
            mgr.awaitPendingTasksForTesting()

            assertEquals("Stale pre-load trim must not unload newly loaded dense model", spark.id, mgr.loadedModelId)
            assertEquals("No extra unload expected for newly loaded dense model", unloadsBeforeDense, bridge.unloadCalls.get())
            assertFalse("No concurrent native handle overlap allowed on dense load", concurrentOverlap.get())

            mgr.close()
        } finally {
            dir.deleteRecursively()
        }
    }
}

package dev.oldwinter.lingerx.ondevice

import dev.oldwinter.lingerx.core.INFER_PACK_HEXAGON_PINNED_ENGINE_VERSION
import dev.oldwinter.lingerx.core.INFER_PACK_HEXAGON_PINNED_UPSTREAM_ARCHIVE_SHA256
import dev.oldwinter.lingerx.core.NativePackId
import dev.oldwinter.lingerx.core.NativePackInstallSource
import dev.oldwinter.lingerx.core.NativePackPhase
import dev.oldwinter.lingerx.core.NativePackSpec
import dev.oldwinter.lingerx.core.NativePackUiState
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
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import javax.xml.parsers.DocumentBuilderFactory

class OnDevicePhase3B6HexagonAndEngramTest {

    private fun gib(count: Long): Long = count * 1024L * 1024L * 1024L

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
        u32(3)
        u64(1L)
        u64(0L)
        str(tensorName)
        u32(2)
        u64(128L)
        u64(1024L)
        u32(ggmlType)
        u64(0L)
        file.writeBytes(out.toByteArray())
        return file
    }

    private fun writeZip(file: File, entries: Map<String, ByteArray>): File {
        ZipOutputStream(FileOutputStream(file)).use { zos ->
            for ((name, bytes) in entries) {
                zos.putNextEntry(ZipEntry(name))
                zos.write(bytes)
                zos.closeEntry()
            }
        }
        return file
    }

    private fun standardHexagonSplitEntries(versionTag: String = "0.3.0"): LinkedHashMap<String, ByteArray> {
        val skel = "QDSP6-SKEL-$versionTag".toByteArray(StandardCharsets.UTF_8)
        return linkedMapOf(
            "assets/htp/libggml-htp-v73.so" to skel,
            "assets/htp/libggml-htp-v75.so" to skel,
            "assets/htp/libggml-htp-v79.so" to skel,
            "assets/htp/libggml-htp-v81.so" to skel,
            "assets/htp/libggml-htp-v85.so" to skel,
            "assets/htp/manifest.json" to """{"version":"$versionTag","abi_version":3}""".toByteArray(StandardCharsets.UTF_8),
        )
    }

    private class FakeV3NativeBridge(
        var reportedAbiVersion: Int = LingerInferNative.ABI_VERSION_V3,
        var simulateV3UnsatisfiedLink: Boolean = false,
    ) : LingerInferNativeBridge {
        val createV3Calls = AtomicInteger(0)
        val createV2Calls = AtomicInteger(0)
        val probeV3Calls = AtomicInteger(0)
        val probeV2Calls = AtomicInteger(0)
        val resetSafeModeCalls = AtomicInteger(0)
        val destroyCalls = AtomicInteger(0)

        var lastCreateHtpDir: String? = null
        var lastProbeHtpDir: String? = null
        var lastLoadHtpDir: String? = null
        var lastLoadEngramPle: String? = null
        var lastResetHtpDir: String? = null

        var safeModeTripped: Boolean = false
        var htpAvailableWhenNotTripped: Boolean = true
        var vulkanAvailable: Boolean = true

        override fun ensureAvailable(): NativeLibraryLoadResult =
            NativeLibraryLoadResult(loaded = true, apiSupported = true)

        override fun abiVersion(): Int = reportedAbiVersion

        override fun engineVersion(): String =
            if (reportedAbiVersion >= 3) INFER_PACK_HEXAGON_PINNED_ENGINE_VERSION else "0.2.0"

        override fun probeHardware(blacklistPath: String?): String {
            probeV2Calls.incrementAndGet()
            return """{"cpu_isa":"i8mm asimddp bf16","vulkan_device":"Adreno 830","vulkan_available":${if (vulkanAvailable) 1 else 0},"vulkan_blacklisted":0,"recommended_cpu_threads":6}"""
        }

        override fun probeHardwareV3(blacklistPath: String?, htpRuntimeDir: String?): String? {
            if (reportedAbiVersion < LingerInferNative.ABI_VERSION_V3 || simulateV3UnsatisfiedLink) {
                return probeHardware(blacklistPath)
            }
            probeV3Calls.incrementAndGet()
            lastProbeHtpDir = htpRuntimeDir
            // Mirrors upstream v0.3.0: htp_available=1 when FastRPC works (even without htpRuntimeDir),
            // while active_backend is "hexagon-htp" ONLY when htp_available && !safe_mode_tripped && skel present.
            val htpAvail = htpAvailableWhenNotTripped && !safeModeTripped
            val skelPresent = !htpRuntimeDir.isNullOrBlank()
            val activeBackend = when {
                htpAvail && skelPresent -> "hexagon-htp"
                vulkanAvailable -> "vulkan"
                else -> "kleidiai-cpu"
            }
            return """{
                "cpu_isa":"i8mm asimddp bf16",
                "vulkan_device":"Adreno 830",
                "vulkan_available":${if (vulkanAvailable) 1 else 0},
                "vulkan_blacklisted":0,
                "recommended_cpu_threads":6,
                "active_backend":"$activeBackend",
                "htp_available":${if (htpAvail) 1 else 0},
                "htp_safe_mode_tripped":$safeModeTripped,
                "htp_arch_detected":"v79",
                "htp_soc_name":"Snapdragon 8 Elite (Hexagon HTP v79)",
                "htp_vtcm_mb":8,
                "htp_hvx_count":8,
                "htp_dma64_supported":true,
                "htp_multi_session_supported":false
            }""".trimIndent()
        }

        override fun resetHtpSafeMode(htpRuntimeDir: String?): Int {
            if (reportedAbiVersion < LingerInferNative.ABI_VERSION_V3 || simulateV3UnsatisfiedLink) {
                return -1
            }
            resetSafeModeCalls.incrementAndGet()
            lastResetHtpDir = htpRuntimeDir
            safeModeTripped = false
            return 0
        }

        override fun create(kvCacheDir: String?, blacklistPath: String?): Long {
            createV2Calls.incrementAndGet()
            return 100L + createV2Calls.get()
        }

        override fun createV3(kvCacheDir: String?, blacklistPath: String?, htpRuntimeDir: String?): Long {
            if (reportedAbiVersion < LingerInferNative.ABI_VERSION_V3 || simulateV3UnsatisfiedLink) {
                return create(kvCacheDir, blacklistPath)
            }
            createV3Calls.incrementAndGet()
            lastCreateHtpDir = htpRuntimeDir
            return 300L + createV3Calls.get()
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
        ): Int = 0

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
            lastLoadEngramPle = engramPle
            lastLoadHtpDir = htpRuntimeDir
            return 0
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
        ): Int = 0

        override fun cancel(handle: Long, requestSeq: Long): Int = 0
        override fun setVisionResolution(handle: Long, maxEdge: Int): Int = 0
        override fun trimMemory(handle: Long, level: Int): Int = 0
        override fun unload(handle: Long) = Unit
        override fun destroy(handle: Long) {
            destroyCalls.incrementAndGet()
        }
    }

    @Test
    fun `Qwen4 IQ4_NL split-2 shard activates native Engram offload on ABI v3 and falls back safely on ABI v2`() =
        runBlocking {
            val dir = Files.createTempDirectory("linger-b6-iq4nl-engram").toFile()
            try {
                val qwen4 = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.QWEN4_35B_Q4_ID)!!
                val split1 = File(dir, "Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf").apply {
                    writeBytes(ByteArray(256) { 1 })
                }
                val split2Iq4Nl = writeSyntheticGguf(
                    File(dir, "Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf"),
                    tensorName = "per_layer_token_embd.weight",
                    ggmlType = GgufEngramHeaderGuard.GGML_TYPE_IQ4_NL,
                )

                // Existing on-disk SHARD bundle on ABI v3 activates IQ4_NL Engram offload automatically.
                val bridgeV3 = FakeV3NativeBridge(reportedAbiVersion = LingerInferNative.ABI_VERSION_V3)
                val mgrV3 = LingerFastEngineManager(
                    kvCacheDir = File(dir, "kv-v3"),
                    blacklistSentinelFile = File(dir, "bl-v3.sentinel"),
                    hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(16)) },
                    bridge = bridgeV3,
                    sdkIntProvider = { 35 },
                )
                mgrV3.loadBundle(
                    bundle = EngineModelBundle(
                        spec = qwen4,
                        primaryFile = split1,
                        shardFiles = listOf(split2Iq4Nl),
                    ),
                    options = EngineLoadOptions(maxContextTokens = 32768, cpuThreads = 6),
                )
                assertEquals(
                    "ABI v3 must activate IQ4_NL Engram offload directly on existing Qwen4 split-2 SHARD",
                    split2Iq4Nl.absolutePath,
                    bridgeV3.lastLoadEngramPle,
                )
                assertTrue("ABI v3 IQ4_NL Engram must mark elastic subsystem active", mgrV3.isElasticMoeLoaded())
                mgrV3.close()

                // Same on-disk SHARD bundle on older ABI v2 (v0.2.0) MUST fall back cleanly (engramPle = null).
                val bridgeV2 = FakeV3NativeBridge(reportedAbiVersion = LingerInferNative.ABI_VERSION_V2)
                val mgrV2 = LingerFastEngineManager(
                    kvCacheDir = File(dir, "kv-v2"),
                    blacklistSentinelFile = File(dir, "bl-v2.sentinel"),
                    hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(16)) },
                    bridge = bridgeV2,
                    sdkIntProvider = { 35 },
                )
                mgrV2.loadBundle(
                    bundle = EngineModelBundle(
                        spec = qwen4,
                        primaryFile = split1,
                        shardFiles = listOf(split2Iq4Nl),
                    ),
                    options = EngineLoadOptions(maxContextTokens = 32768, cpuThreads = 6),
                )
                assertNull(
                    "ABI v2 must NOT pass IQ4_NL shard to engram_ple_path; llama.cpp loads it as sibling SHARD",
                    bridgeV2.lastLoadEngramPle,
                )
                assertFalse(mgrV2.isElasticMoeLoaded())
                mgrV2.close()

                // Non-PLE shard (generic weights only) must NOT be misclassified as Engram even on ABI v3.
                val regularShard = writeSyntheticGguf(
                    File(dir, "regular-shard-00002.gguf"),
                    tensorName = "blk.0.attn_q.weight",
                    ggmlType = GgufEngramHeaderGuard.GGML_TYPE_Q4_0,
                )
                val bridgeV3Regular = FakeV3NativeBridge(reportedAbiVersion = LingerInferNative.ABI_VERSION_V3)
                val mgrV3Regular = LingerFastEngineManager(
                    kvCacheDir = File(dir, "kv-reg"),
                    blacklistSentinelFile = File(dir, "bl-reg.sentinel"),
                    hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(16)) },
                    bridge = bridgeV3Regular,
                    sdkIntProvider = { 35 },
                )
                mgrV3Regular.loadBundle(
                    bundle = EngineModelBundle(
                        spec = qwen4,
                        primaryFile = split1,
                        shardFiles = listOf(regularShard),
                    ),
                    options = EngineLoadOptions(maxContextTokens = 8192, cpuThreads = 6),
                )
                assertNull(bridgeV3Regular.lastLoadEngramPle)
                mgrV3Regular.close()
            } finally {
                dir.deleteRecursively()
            }
        }

    @Test
    fun `HexagonHtpRuntimeExtractor extracts atomically with stamp caching, upgrade refresh, traversal rejection, and Qualcomm gating`() {
        val dir = Files.createTempDirectory("linger-b6-htp-extract").toFile()
        try {
            val splitApk = writeZip(File(dir, "split_hexagon_v1.apk"), standardHexagonSplitEntries("0.3.0"))
            val cacheHtpDir = File(dir, "cache/htp")

            // Non-Qualcomm device (e.g. MediaTek Dimensity) MUST skip extraction completely.
            val skippedNonQcom = HexagonHtpRuntimeExtractor.extractIfEligible(
                isQualcommDevice = false,
                splitApkFile = splitApk,
                targetDir = cacheHtpDir,
            )
            assertNull("Non-Qualcomm devices must never extract Hexagon skels", skippedNonQcom)
            assertFalse(cacheHtpDir.exists())

            // Qualcomm Snapdragon device extracts all 5 QDSP6 skels + manifest.json atomically.
            val first = HexagonHtpRuntimeExtractor.extractIfEligible(
                isQualcommDevice = true,
                splitApkFile = splitApk,
                targetDir = cacheHtpDir,
                versionStamp = "vercode-100-v0.3.0",
            )
            assertNotNull(first)
            assertFalse(first!!.skippedUpToDate)
            assertEquals(6, first.extractedFiles.size)
            for (name in HexagonHtpRuntimeExtractor.REQUIRED_SKEL_FILENAMES + "manifest.json") {
                val extracted = File(cacheHtpDir, name)
                assertTrue("Expected extracted file $name", extracted.isFile && extracted.length() > 0L)
                assertTrue("$name must be readable by owner", extracted.canRead())
                assertTrue("$name must be writable by owner", extracted.canWrite())
                assertFalse("$name must not be executable (0600)", extracted.canExecute())
            }

            // Plant a simulated circuit-breaker sentinel and verify second call hits stamp cache.
            val sentinel = File(cacheHtpDir, ".linger_htp_probe.sentinel").apply {
                writeText("TRIPPED:test\n")
            }
            val second = HexagonHtpRuntimeExtractor.extractFromSplitApk(
                splitApkFile = splitApk,
                targetDir = cacheHtpDir,
                versionStamp = "vercode-100-v0.3.0",
            )
            assertTrue("Unchanged version stamp must skip redundant re-extraction", second.skippedUpToDate)

            // Truncated non-empty skel file MUST invalidate version-stamp cache and trigger re-extraction.
            val v79Skel = File(cacheHtpDir, "libggml-htp-v79.so")
            val originalLen = v79Skel.length()
            v79Skel.writeBytes(byteArrayOf(0x7f, 0x45)) // non-empty but truncated
            val afterTruncate = HexagonHtpRuntimeExtractor.extractFromSplitApk(
                splitApkFile = splitApk,
                targetDir = cacheHtpDir,
                versionStamp = "vercode-100-v0.3.0",
            )
            assertFalse("Truncated skel file must invalidate cache and force re-extraction", afterTruncate.skippedUpToDate)
            assertEquals("Re-extraction must restore full skel byte length", originalLen, v79Skel.length())

            // Upgrade version stamp refreshes files, prunes stale skel & orphan .tmp.* files, and preserves sentinel.
            val staleSkel = File(cacheHtpDir, "libggml-htp-v68.so").apply { writeBytes(ByteArray(32)) }
            val orphanTmp = File(cacheHtpDir, ".libggml-htp-v79.so.tmp.dead").apply { writeBytes(ByteArray(16)) }
            val upgradedApk = writeZip(File(dir, "split_hexagon_v2.apk"), standardHexagonSplitEntries("0.3.1"))
            val upgraded = HexagonHtpRuntimeExtractor.extractFromSplitApk(
                splitApkFile = upgradedApk,
                targetDir = cacheHtpDir,
                versionStamp = "vercode-101-v0.3.1",
            )
            assertFalse("Version stamp bump must re-extract", upgraded.skippedUpToDate)
            assertFalse("Stale older skel must be pruned on upgrade", staleSkel.exists())
            assertFalse("Orphan .tmp.* file must be pruned on extraction", orphanTmp.exists())
            assertTrue("Circuit-breaker sentinel must survive split re-extraction", sentinel.isFile)
            assertTrue(File(cacheHtpDir, "manifest.json").readText().contains("0.3.1"))

            // Removing the Hexagon split clears skels + manifest + stamp + orphan tmp, while preserving sentinel.
            val orphanTmp2 = File(cacheHtpDir, ".manifest.json.tmp.beef").apply { writeBytes(ByteArray(8)) }
            HexagonHtpRuntimeExtractor.clearExtractedCache(cacheHtpDir)
            for (name in HexagonHtpRuntimeExtractor.REQUIRED_SKEL_FILENAMES + "manifest.json") {
                assertFalse("Cleared cache must delete $name", File(cacheHtpDir, name).exists())
            }
            assertFalse("Cleared cache must delete orphan tmp", orphanTmp2.exists())
            assertFalse("Cleared cache must delete version stamp", File(cacheHtpDir, ".htp_extract_stamp.json").exists())
            assertTrue("Cleared cache must preserve circuit-breaker sentinel", sentinel.isFile)

            // Path traversal & disallowed filenames MUST fail closed with SecurityException.
            val badEntries = listOf(
                "assets/htp/../../evil.so",
                "assets/htp/subdir/libggml-htp-v73.so",
                "assets/htp/evil.sh",
                "assets/htp/.hidden",
            )
            for (badName in badEntries) {
                val evilApk = writeZip(
                    File(dir, "evil_${badName.hashCode()}.apk"),
                    standardHexagonSplitEntries() + (badName to "BAD".toByteArray()),
                )
                val err = runCatching {
                    HexagonHtpRuntimeExtractor.extractFromSplitApk(
                        splitApkFile = evilApk,
                        targetDir = File(dir, "evil-out"),
                        versionStamp = "evil",
                    )
                }.exceptionOrNull()
                assertTrue(
                    "Entry $badName must be rejected with SecurityException, got $err",
                    err is SecurityException,
                )
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `probeHardwareV3 parses all 8 HTP fields, wires htpRuntimeDir, handles ABI v2 fallback, and resets safe mode`() =
        runBlocking {
            val dir = Files.createTempDirectory("linger-b6-jni-v3").toFile()
            try {
                val htpDir = File(dir, "htp").apply { mkdirs() }
                val bridgeV3 = FakeV3NativeBridge(reportedAbiVersion = LingerInferNative.ABI_VERSION_V3)
                bridgeV3.safeModeTripped = true

                // Parse all 8 ABI v3 JSON fields cleanly into NativeHardwareProbeInfo and DeviceHardwareProfile.
                val trippedJson = bridgeV3.probeHardwareV3(File(dir, "bl").absolutePath, htpDir.absolutePath)
                val trippedProbe = DeviceHardwareInspector.parseNativeHardwareProbe(trippedJson)
                assertNotNull(trippedProbe)
                assertFalse(trippedProbe!!.htpAvailable)
                assertTrue(trippedProbe.htpSafeModeTripped)
                assertEquals("v79", trippedProbe.htpArchDetected)
                assertEquals("Snapdragon 8 Elite (Hexagon HTP v79)", trippedProbe.htpSocName)
                assertEquals(8, trippedProbe.htpVtcmMb)
                assertEquals(8, trippedProbe.htpHvxCount)
                assertTrue(trippedProbe.htpDma64Supported)
                assertFalse(trippedProbe.htpMultiSessionSupported)

                // Controller resetHtpSafeMode() invokes native reset and re-probes hardware cleanly.
                val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
                try {
                    val fastMgr = LingerFastEngineManager(
                        kvCacheDir = File(dir, "kv"),
                        blacklistSentinelFile = File(dir, "bl.sentinel"),
                        hardwareProvider = { DeviceHardwareProfile(socModel = "SM8750", isQualcomm = true) },
                        bridge = bridgeV3,
                        sdkIntProvider = { 35 },
                        htpRuntimeDirProvider = { htpDir.absolutePath },
                    )
                    val hardwareReads = AtomicInteger(0)
                    val ctrl = OnDeviceController(
                        appContext = null,
                        scope = scope,
                        store = LocalChatStore(File(dir, "store")),
                        storage = OnDeviceModelStorage(File(dir, "models"), enforceTwoGiBHeadroom = false),
                        nativePackManager = null,
                        hardwareProvider = {
                            hardwareReads.incrementAndGet()
                            val json = bridgeV3.probeHardwareV3(File(dir, "bl.sentinel").absolutePath, htpDir.absolutePath)
                            val probe = DeviceHardwareInspector.parseNativeHardwareProbe(json)
                            DeviceHardwareInspector.computeProfileV2(
                                totalRamBytes = gib(16),
                                availableRamBytes = gib(10),
                                lowMemory = false,
                                socModel = "SM8750",
                                hardware = "qcom",
                                deviceModel = "Snapdragon 8 Elite",
                                cpuCores = 8,
                                batteryPercent = 90,
                                charging = false,
                                thermalStatus = "nominal",
                                nativeProbe = probe,
                                androidApiLevel = 35,
                            )
                        },
                        desktopNotesProvider = { emptyList() },
                        engineOverride = fastMgr,
                        openAiClient = LocalOpenAiLoopbackClient(),
                        piClient = PhonePiBridgeClient(),
                        downloadDispatcher = object : ModelDownloadDispatcher {
                            override fun startDownload(modelId: String, mirror: DownloadMirrorSource) = Unit
                            override fun cancelDownload(modelId: String) = Unit
                            override fun discardDownload(modelId: String): Boolean = false
                        },
                        isMeteredNetworkProvider = { false },
                        onShowToast = { _, _ -> },
                        token = OnDeviceControllerInternalToken,
                        ioDispatcher = Dispatchers.Unconfined,
                    )

                    // Initially tripped: htpSafeModeTripped=true, htpAvailable=false, hexagonPackRecommended=true.
                    assertTrue(ctrl.state.value.htpSafeModeTripped)
                    assertFalse(ctrl.state.value.htpAvailable)
                    assertEquals("v79", ctrl.state.value.htpArchDetected)
                    assertEquals("Snapdragon 8 Elite (Hexagon HTP v79)", ctrl.state.value.htpSocName)
                    assertEquals(8, ctrl.state.value.htpVtcmMb)
                    assertEquals(8, ctrl.state.value.htpHvxCount)
                    assertTrue(ctrl.state.value.htpDma64Supported)
                    assertFalse(ctrl.state.value.htpMultiSessionSupported)
                    assertTrue(ctrl.state.value.hexagonPackRecommended)
                    assertEquals(HexagonPackState.AVAILABLE, ctrl.state.value.hexagonPackState)

                    val resetOk = ctrl.resetHtpSafeModeSync()
                    assertTrue("resetHtpSafeModeSync must succeed on ABI v3", resetOk)
                    assertEquals(1, bridgeV3.resetSafeModeCalls.get())
                    assertEquals(htpDir.absolutePath, bridgeV3.lastResetHtpDir)
                    assertFalse("Safe mode flag must clear after reset + re-probe", ctrl.state.value.htpSafeModeTripped)
                    assertTrue("HTP must become available after safe-mode reset", ctrl.state.value.htpAvailable)

                    // Loading a model wires htpRuntimeDir into createV3, loadModelV2, and probeHardwareV3.
                    val spark = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.SPARK_X2_6_4B_ID)!!
                    val gguf = File(dir, "spark.gguf").apply { writeBytes(ByteArray(128) { 7 }) }
                    val res = fastMgr.loadBundle(
                        bundle = EngineModelBundle(spec = spark, primaryFile = gguf),
                        options = EngineLoadOptions(accelerator = AcceleratorPreference.NPU),
                    )
                    assertEquals(htpDir.absolutePath, bridgeV3.lastCreateHtpDir)
                    assertEquals(htpDir.absolutePath, bridgeV3.lastLoadHtpDir)
                    assertEquals("Hexagon HTP (v79)", res.activeBackendLabel)

                    // Changing htpRuntimeDir mid-session cleanly recreates the native handle.
                    val htpDir2 = File(dir, "htp2").apply { mkdirs() }
                    fastMgr.loadBundle(
                        bundle = EngineModelBundle(spec = spark, primaryFile = gguf),
                        options = EngineLoadOptions(
                            accelerator = AcceleratorPreference.NPU,
                            htpRuntimeDir = htpDir2.absolutePath,
                        ),
                    )
                    assertEquals(1, bridgeV3.destroyCalls.get())
                    assertEquals(htpDir2.absolutePath, bridgeV3.lastCreateHtpDir)
                    ctrl.close()
                } finally {
                    scope.cancel()
                }

                // ABI v2 fallback: createV3 / probeHardwareV3 fall back to v2 symbols cleanly without crash.
                val bridgeV2Fallback = FakeV3NativeBridge(
                    reportedAbiVersion = LingerInferNative.ABI_VERSION_V2,
                    simulateV3UnsatisfiedLink = true,
                )
                val mgrV2 = LingerFastEngineManager(
                    kvCacheDir = File(dir, "kv-v2"),
                    blacklistSentinelFile = File(dir, "bl-v2.sentinel"),
                    hardwareProvider = { DeviceHardwareProfile(totalRamBytes = gib(12)) },
                    bridge = bridgeV2Fallback,
                    sdkIntProvider = { 35 },
                )
                val spark = OnDeviceModelCatalog.findById(OnDeviceModelCatalog.SPARK_X2_6_4B_ID)!!
                val gguf = File(dir, "spark-v2.gguf").apply { writeBytes(ByteArray(128) { 3 }) }
                val v2Res = mgrV2.loadBundle(
                    bundle = EngineModelBundle(spec = spark, primaryFile = gguf),
                    options = EngineLoadOptions(accelerator = AcceleratorPreference.AUTO),
                )
                assertEquals(1, bridgeV2Fallback.createV2Calls.get())
                assertEquals(0, bridgeV2Fallback.createV3Calls.get())
                assertEquals(1, bridgeV2Fallback.probeV2Calls.get())
                assertEquals("Vulkan (Adreno 830)", v2Res.activeBackendLabel)
                assertFalse("resetHtpSafeMode returns false safely on ABI v2", mgrV2.resetHtpSafeMode())
                mgrV2.close()
            } finally {
                dir.deleteRecursively()
            }
        }

    @Test
    fun `HexagonPackState projects Snapdragon vs Dimensity states accurately and installHexagonPack guards non-Qualcomm`() {
        val snapdragon = DeviceHardwareInspector.computeProfileV2(
            totalRamBytes = gib(16),
            availableRamBytes = gib(10),
            lowMemory = false,
            socModel = "SM8850",
            hardware = "qcom",
            deviceModel = "Snapdragon 8 Elite Gen 5",
            cpuCores = 8,
            batteryPercent = 85,
            charging = false,
            thermalStatus = "nominal",
            androidApiLevel = 35,
        )
        val dimensity = DeviceHardwareInspector.computeProfileV2(
            totalRamBytes = gib(16),
            availableRamBytes = gib(10),
            lowMemory = false,
            socModel = "MT6993",
            hardware = "mt6993",
            deviceModel = "Dimensity 9500",
            cpuCores = 8,
            batteryPercent = 85,
            charging = false,
            thermalStatus = "nominal",
            androidApiLevel = 36,
        )

        val basePackState = NativePackUiState.initial(NativePackSpec.INFER_PACK_HEXAGON_ARM64)

        // Dimensity: NOT_APPLICABLE, not recommended.
        val dimUi = OnDeviceUiState(hardware = dimensity, hexagonPack = basePackState)
        assertFalse(dimUi.hexagonPackRecommended)
        assertFalse(dimUi.hexagonPackInstalled)
        assertEquals(HexagonPackState.NOT_APPLICABLE, dimUi.hexagonPackState)

        // Snapdragon transitions across every lifecycle phase.
        assertEquals(
            HexagonPackState.AVAILABLE,
            OnDeviceUiState(hardware = snapdragon, hexagonPack = basePackState.copy(phase = NativePackPhase.NOT_INSTALLED)).hexagonPackState,
        )
        assertEquals(
            HexagonPackState.DOWNLOADING,
            OnDeviceUiState(hardware = snapdragon, hexagonPack = basePackState.copy(phase = NativePackPhase.DOWNLOADING)).hexagonPackState,
        )
        assertEquals(
            HexagonPackState.INSTALLING,
            OnDeviceUiState(hardware = snapdragon, hexagonPack = basePackState.copy(phase = NativePackPhase.INSTALLING)).hexagonPackState,
        )
        val installedState = OnDeviceUiState(
            hardware = snapdragon,
            hexagonPack = basePackState.copy(
                phase = NativePackPhase.READY,
                installSource = NativePackInstallSource.SPLIT_INSTALLED,
            ),
        )
        assertEquals(HexagonPackState.INSTALLED, installedState.hexagonPackState)
        assertTrue(installedState.hexagonPackInstalled)
        assertEquals(
            HexagonPackState.FAILED,
            OnDeviceUiState(hardware = snapdragon, hexagonPack = basePackState.copy(phase = NativePackPhase.ERROR)).hexagonPackState,
        )

        // Non-Qualcomm installHexagonPack() emits toast and skips without error.
        val dir = Files.createTempDirectory("linger-b6-dim-guard").toFile()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val toastShown = AtomicBoolean(false)
        try {
            val ctrl = OnDeviceController(
                appContext = null,
                scope = scope,
                store = LocalChatStore(File(dir, "store")),
                storage = OnDeviceModelStorage(File(dir, "models"), enforceTwoGiBHeadroom = false),
                nativePackManager = null,
                hardwareProvider = { dimensity },
                desktopNotesProvider = { emptyList() },
                engineOverride = object : OnDeviceInferenceEngine {
                    override val loadedModelId: String? = null
                    override val loadedModelName: String? = null
                    override val activeBackendLabel: String = ""
                    override suspend fun loadModel(spec: OnDeviceModelSpec, modelFile: File, accelerator: AcceleratorPreference, maxContextTokens: Int, cpuThreads: Int) =
                        EngineLoadResult(spec.id, spec.displayName, "CPU", false, 0L)
                    override suspend fun generateChatTurn(sessionId: String, historyBeforePrompt: List<LocalChatMessage>, userPrompt: String, systemInstruction: String, enableThinking: Boolean, enableLocalTools: Boolean, callbacks: GenerationChunkCallbacks) =
                        LocalInferenceMetrics()
                    override suspend fun generateStatelessCompletion(messages: List<Pair<String, String>>, temperature: Double?, maxTokens: Int?, onDelta: (String) -> Unit) =
                        LocalInferenceMetrics()
                    override fun cancelActiveGeneration() = Unit
                    override fun resetConversation(sessionId: String?) = Unit
                    override suspend fun unload() = Unit
                    override fun handleTrimMemory(level: Int) = Unit
                    override fun close() = Unit
                },
                openAiClient = LocalOpenAiLoopbackClient(),
                piClient = PhonePiBridgeClient(),
                downloadDispatcher = object : ModelDownloadDispatcher {
                    override fun startDownload(modelId: String, mirror: DownloadMirrorSource) = Unit
                    override fun cancelDownload(modelId: String) = Unit
                    override fun discardDownload(modelId: String): Boolean = false
                },
                isMeteredNetworkProvider = { false },
                onShowToast = { _, _ -> toastShown.set(true) },
                token = OnDeviceControllerInternalToken,
                ioDispatcher = Dispatchers.Unconfined,
            )
            ctrl.installHexagonPack()
            assertTrue("Non-Qualcomm installHexagonPack should inform user cleanly", toastShown.get())
            assertEquals(HexagonPackState.NOT_APPLICABLE, ctrl.state.value.hexagonPackState)
            ctrl.close()
        } finally {
            scope.cancel()
            dir.deleteRecursively()
        }
    }

    @Test
    fun `AndroidManifest declares libcdsprpc_so and libadsprpc_so with required=false`() {
        val candidates = listOf(
            File("src/main/AndroidManifest.xml"),
            File("app/src/main/AndroidManifest.xml"),
            File("mobile/android/app/src/main/AndroidManifest.xml"),
        )
        val manifest = candidates.firstOrNull { it.isFile }
        assertNotNull("AndroidManifest.xml must be readable from unit test working dir", manifest)

        val dbf = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }
        val doc = dbf.newDocumentBuilder().parse(manifest!!)
        val androidNs = "http://schemas.android.com/apk/res/android"
        val nodes = doc.getElementsByTagName("uses-native-library")
        val declared = mutableMapOf<String, String>()
        for (i in 0 until nodes.length) {
            val attrs = nodes.item(i).attributes
            val name = attrs.getNamedItemNS(androidNs, "name")?.nodeValue.orEmpty()
            val req = attrs.getNamedItemNS(androidNs, "required")?.nodeValue.orEmpty()
            if (name.isNotEmpty()) declared[name] = req
        }

        assertEquals("libcdsprpc.so must be declared with android:required=\"false\"", "false", declared["libcdsprpc.so"])
        assertEquals("libadsprpc.so must be declared with android:required=\"false\"", "false", declared["libadsprpc.so"])
    }

    @Test
    fun `MediaTek NeuroPilot NPU slot metadata is preserved with verified-hash requirement and zero unverified binaries`() {
        val slots = OnDeviceModelCatalog.reservedMediaTekNeuroPilotSlots
        assertTrue("Expected reserved MediaTek NeuroPilot AOT slots", slots.size >= 2)
        for (slot in slots) {
            assertEquals(OnDeviceEngineFamily.LITERT_LM, slot.engineFamily)
            assertEquals(ModelArtifactFormat.LITERTLM, slot.expectedFormat)
            assertTrue("NeuroPilot AOT slot ${slot.slotId} must require verified SHA-256", slot.requiresVerifiedSha256)
            assertTrue(slot.targetSocTiers.containsAll(listOf("9300", "9400", "9500")))
        }
        // Every curated LiteRT-LM model must retain a valid 64-hex SHA-256 (zero unverified binaries).
        val hexRegex = Regex("^[0-9a-f]{64}$")
        for (spec in OnDeviceModelCatalog.curatedLiteRtModels) {
            assertTrue(
                "LiteRT model ${spec.id} must have a pinned 64-hex SHA-256",
                hexRegex.matches(spec.sha256.lowercase()),
            )
        }
        assertEquals(NativePackId.INFER_PACK_HEXAGON_ARM64, NativePackSpec.INFER_PACK_HEXAGON_ARM64.id)
        assertEquals(INFER_PACK_HEXAGON_PINNED_UPSTREAM_ARCHIVE_SHA256, NativePackSpec.INFER_PACK_HEXAGON_ARM64.pinnedUpstreamArchiveSha256)
    }

    @Test
    fun `resolveBackendLabel gates Hexagon HTP strictly on activeBackend hexagon-htp when Hexagon pack is absent`() =
        runBlocking {
            val dir = Files.createTempDirectory("linger-b6-backend-label").toFile()
            try {
                // Snapdragon with FastRPC working (htp_available=1) but Hexagon pack NOT installed (htpRuntimeDir=null).
                val bridgeVulkan = FakeV3NativeBridge(reportedAbiVersion = LingerInferNative.ABI_VERSION_V3)
                val probeNoPackVulkan = DeviceHardwareInspector.parseNativeHardwareProbe(
                    bridgeVulkan.probeHardwareV3(File(dir, "bl").absolutePath, null),
                )!!
                assertTrue(probeNoPackVulkan.htpAvailable)
                assertFalse(probeNoPackVulkan.htpSafeModeTripped)
                assertEquals("vulkan", probeNoPackVulkan.activeBackend)
                assertEquals(
                    "Vulkan (Adreno 830)",
                    LingerFastEngineManager.resolveBackendLabel(AcceleratorPreference.AUTO, probeNoPackVulkan),
                )
                assertEquals(
                    "Vulkan (Adreno 830)",
                    LingerFastEngineManager.resolveBackendLabel(AcceleratorPreference.NPU, probeNoPackVulkan),
                )

                // Same without Vulkan -> falls back to CPU (GGML), NEVER Hexagon HTP.
                bridgeVulkan.vulkanAvailable = false
                val probeNoPackCpu = DeviceHardwareInspector.parseNativeHardwareProbe(
                    bridgeVulkan.probeHardwareV3(File(dir, "bl").absolutePath, null),
                )!!
                assertEquals("kleidiai-cpu", probeNoPackCpu.activeBackend)
                assertEquals(
                    "CPU (GGML)",
                    LingerFastEngineManager.resolveBackendLabel(AcceleratorPreference.AUTO, probeNoPackCpu),
                )
                assertEquals(
                    "CPU (GGML)",
                    LingerFastEngineManager.resolveBackendLabel(AcceleratorPreference.NPU, probeNoPackCpu),
                )

                // With Hexagon pack installed (htpRuntimeDir non-null -> active_backend="hexagon-htp"), reports Hexagon HTP (v79).
                val probeWithPack = DeviceHardwareInspector.parseNativeHardwareProbe(
                    bridgeVulkan.probeHardwareV3(File(dir, "bl").absolutePath, File(dir, "htp").absolutePath),
                )!!
                assertEquals("hexagon-htp", probeWithPack.activeBackend)
                assertEquals(
                    "Hexagon HTP (v79)",
                    LingerFastEngineManager.resolveBackendLabel(AcceleratorPreference.AUTO, probeWithPack),
                )
                assertEquals(
                    "Hexagon HTP (v79)",
                    LingerFastEngineManager.resolveBackendLabel(AcceleratorPreference.NPU, probeWithPack),
                )
            } finally {
                dir.deleteRecursively()
            }
        }

    @Test
    fun `native htp_arch_detected sentinel none is normalized to blank on MediaTek and preserves SoC fallback on Snapdragon`() {
        // Direct JSON parse normalizes "none" / "NONE" to "".
        val parsedMediaTek = DeviceHardwareInspector.parseNativeHardwareProbe(
            """{"cpu_isa":"sme2 i8mm","vulkan_device":"Immortalis-G925","vulkan_available":1,"vulkan_blacklisted":0,"active_backend":"vulkan","htp_available":0,"htp_safe_mode_tripped":false,"htp_arch_detected":"none","htp_soc_name":"","htp_vtcm_mb":0,"htp_hvx_count":0}""",
        )!!
        assertEquals("", parsedMediaTek.htpArchDetected)

        val parsedUpperNone = DeviceHardwareInspector.parseNativeHardwareProbe(
            """{"htp_arch_detected":"NONE","htp_available":0}""",
        )!!
        assertEquals("", parsedUpperNone.htpArchDetected)

        // MediaTek Dimensity with raw "none" probe MUST NOT emit "none" in hexagonHtpGeneration or htpArchDetected.
        val dimensity = DeviceHardwareInspector.computeProfileV2(
            totalRamBytes = gib(16),
            availableRamBytes = gib(10),
            lowMemory = false,
            socModel = "MT6993",
            hardware = "mt6993",
            deviceModel = "Dimensity 9500",
            cpuCores = 8,
            batteryPercent = 85,
            charging = false,
            thermalStatus = "nominal",
            nativeProbe = NativeHardwareProbeInfo(
                htpArchDetected = "none",
                htpAvailable = false,
            ),
            androidApiLevel = 36,
        )
        assertEquals("", dimensity.htpArchDetected)
        assertEquals("", dimensity.hexagonHtpGeneration)

        // Snapdragon SM8750 when FastRPC probe fails/trips safe mode returning "none" preserves SoC fallback "v79".
        val snapdragonFailed = DeviceHardwareInspector.computeProfileV2(
            totalRamBytes = gib(16),
            availableRamBytes = gib(10),
            lowMemory = false,
            socModel = "SM8750",
            hardware = "qcom",
            deviceModel = "Snapdragon 8 Elite",
            cpuCores = 8,
            batteryPercent = 85,
            charging = false,
            thermalStatus = "nominal",
            nativeProbe = NativeHardwareProbeInfo(
                htpArchDetected = "none",
                htpAvailable = false,
                htpSafeModeTripped = true,
            ),
            androidApiLevel = 35,
        )
        assertEquals("", snapdragonFailed.htpArchDetected)
        assertEquals("v79", snapdragonFailed.hexagonHtpGeneration)
        assertTrue(snapdragonFailed.htpSafeModeTripped)
    }

    private fun writeZipWithDuplicateEntry(
        file: File,
        firstEntries: List<Pair<String, ByteArray>>,
        duplicateTargetName: String,
        duplicatePayload: ByteArray,
    ): File {
        val placeholderName = duplicateTargetName.dropLast(1) + if (duplicateTargetName.endsWith("X")) "Y" else "X"
        val baos = ByteArrayOutputStream()
        ZipOutputStream(baos).use { zos ->
            for ((name, data) in firstEntries) {
                zos.putNextEntry(ZipEntry(name))
                zos.write(data)
                zos.closeEntry()
            }
            zos.putNextEntry(ZipEntry(placeholderName))
            zos.write(duplicatePayload)
            zos.closeEntry()
        }
        val raw = baos.toByteArray()
        val needle = placeholderName.toByteArray(StandardCharsets.UTF_8)
        val replacement = duplicateTargetName.toByteArray(StandardCharsets.UTF_8)
        var replacements = 0
        var i = 0
        while (i <= raw.size - needle.size) {
            var matched = true
            for (j in needle.indices) {
                if (raw[i + j] != needle[j]) {
                    matched = false
                    break
                }
            }
            if (matched) {
                System.arraycopy(replacement, 0, raw, i, replacement.size)
                replacements += 1
                i += needle.size
            } else {
                i += 1
            }
        }
        assertEquals(2, replacements)
        file.writeBytes(raw)
        return file
    }

    private fun sha256HexForTest(bytes: ByteArray): String =
        java.security.MessageDigest.getInstance("SHA-256")
            .digest(bytes)
            .joinToString("") { b -> "%02x".format(b.toInt() and 0xff) }

    @Test
    fun `HexagonHtpRuntimeExtractor detects equal-length so and manifest tampering and forged stamps via real streaming SHA-256`() {
        val dir = Files.createTempDirectory("linger-htp-sha256-tamper").toFile()
        try {
            val splitApk = writeZip(File(dir, "split_hex.apk"), standardHexagonSplitEntries("0.3.0"))
            val targetDir = File(dir, "cache/htp")

            // 1. Clean initial extraction.
            val first = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-1")
            assertFalse(first.skippedUpToDate)
            val v75File = File(targetDir, "libggml-htp-v75.so")
            val originalV75Bytes = v75File.readBytes()

            // 2. Overwrite libggml-htp-v75.so with equal-length tampered bytes -> MUST invalidate cache and restore genuine bytes.
            val equalLenTamper = ByteArray(originalV75Bytes.size) { 'X'.code.toByte() }
            assertEquals(originalV75Bytes.size, equalLenTamper.size)
            v75File.writeBytes(equalLenTamper)

            val second = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-1")
            assertFalse("Equal-length tampered .so MUST invalidate cache", second.skippedUpToDate)
            assertTrue(
                "Re-extraction MUST restore genuine original .so bytes",
                originalV75Bytes.contentEquals(v75File.readBytes()),
            )

            // 3. Clean cache immediately hits up-to-date path on third call.
            val third = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-1")
            assertTrue("Clean verified cache must skip redundant re-extraction", third.skippedUpToDate)

            // 4. Equal-length tampered manifest.json on disk invalidates cache and restores original manifest.
            val manifestFile = File(targetDir, "manifest.json")
            val originalManifest = manifestFile.readText(StandardCharsets.UTF_8)
            val equalLenManifestTamper = originalManifest.replace("0.3.0", "9.9.9")
            assertEquals(originalManifest.length, equalLenManifestTamper.length)
            manifestFile.writeText(equalLenManifestTamper, StandardCharsets.UTF_8)
            val afterManifestTamper = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-1")
            assertFalse("Equal-length tampered manifest.json MUST invalidate cache", afterManifestTamper.skippedUpToDate)
            assertEquals(originalManifest, manifestFile.readText(StandardCharsets.UTF_8))

            // 5. Forged non-hex 64-char SHA in stamp invalidates cache.
            val stampFile = File(targetDir, ".htp_extract_stamp.json")
            val originalStampText = stampFile.readText(StandardCharsets.UTF_8)
            val realV75Sha = sha256HexForTest(originalV75Bytes)
            assertTrue(originalStampText.contains(realV75Sha))
            stampFile.writeText(originalStampText.replace(realV75Sha, "g".repeat(64)), StandardCharsets.UTF_8)
            val afterBadHexStamp = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-1")
            assertFalse("Non-hex 64-char stamp SHA MUST invalidate cache", afterBadHexStamp.skippedUpToDate)

            // 6. Invalid stamp key failing ALLOWED_SKEL_REGEX invalidates cache.
            val cleanStamp = stampFile.readText(StandardCharsets.UTF_8)
            val poisonedStamp = cleanStamp.replace("libggml-htp-v75.so", "../evil.so")
            stampFile.writeText(poisonedStamp, StandardCharsets.UTF_8)
            val afterBadKeyStamp = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-1")
            assertFalse("Invalid stamp key failing ALLOWED_SKEL_REGEX MUST invalidate cache", afterBadKeyStamp.skippedUpToDate)

            // 7. Stray unexpected .so planted in targetDir invalidates cache and gets cleaned out.
            val straySo = File(targetDir, "libggml-htp-v99.so").apply { writeBytes("STRAY".toByteArray()) }
            val afterStray = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-1")
            assertFalse("Unexpected stray .so MUST invalidate cache", afterStray.skippedUpToDate)
            assertFalse("Atomic re-extraction MUST remove stray .so", straySo.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `HexagonHtpRuntimeExtractor transactional staging leaves zero residual files on missing manifest, bad hash, or duplicate ZIP entry`() {
        val dir = Files.createTempDirectory("linger-htp-atomic-stage").toFile()
        try {
            // 1. Broken Split APK missing assets/htp/manifest.json leaves 0 .so files and 0 .stage-* dirs.
            val missingManifestEntries = standardHexagonSplitEntries("0.3.0").apply {
                remove("assets/htp/manifest.json")
            }
            val missingManifestApk = writeZip(File(dir, "missing_manifest.apk"), missingManifestEntries)
            val emptyTargetParent = File(dir, "case1")
            val freshTarget = File(emptyTargetParent, "htp")

            val missingErr = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(missingManifestApk, freshTarget, "ver-missing")
            }.exceptionOrNull()
            assertTrue("Expected IllegalArgumentException for missing manifest, got $missingErr", missingErr is IllegalArgumentException)
            val freshSoFiles = freshTarget.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty()
            assertTrue("Target dir must have 0 .so files after failure, found $freshSoFiles", freshSoFiles.isEmpty())
            val leftoverStages1 = emptyTargetParent.listFiles()?.filter { it.name.contains(".stage-") }.orEmpty()
            assertTrue("Parent must have 0 leftover .stage-* dirs, found $leftoverStages1", leftoverStages1.isEmpty())

            // Pre-created empty targetDir also stays completely empty (0 .so files).
            val preCreatedTarget = File(dir, "case1b/htp").apply { mkdirs() }
            val missingErr2 = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(missingManifestApk, preCreatedTarget, "ver-missing")
            }.exceptionOrNull()
            assertTrue(missingErr2 is IllegalArgumentException)
            assertTrue(preCreatedTarget.listFiles().orEmpty().isEmpty())
            assertTrue(preCreatedTarget.parentFile?.listFiles()?.none { it.name.contains(".stage-") } == true)

            // 2. Split APK where manifest.json declares per-file SHA-256 and 1 .so mismatches -> 0 residual .so files.
            val goodEntries = standardHexagonSplitEntries("0.3.0")
            val validDigestMap = HexagonHtpRuntimeExtractor.REQUIRED_SKEL_FILENAMES.associateWith { name ->
                sha256HexForTest(goodEntries["assets/htp/$name"]!!)
            }
            val mismatchedManifestJson = buildString {
                append("""{"version":"0.3.0","abi_version":3,"files":{""")
                append(
                    validDigestMap.entries.joinToString(",") { (name, sha) ->
                        val declaredSha = if (name == "libggml-htp-v75.so") "0".repeat(64) else sha
                        """"$name":"$declaredSha""""
                    },
                )
                append("}}")
            }
            val badHashApk = writeZip(
                File(dir, "bad_hash.apk"),
                goodEntries + ("assets/htp/manifest.json" to mismatchedManifestJson.toByteArray(StandardCharsets.UTF_8)),
            )
            val hashTarget = File(dir, "case2/htp")
            val hashErr = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(badHashApk, hashTarget, "ver-bad-hash")
            }.exceptionOrNull()
            assertTrue("Expected IllegalArgumentException for bad skel hash, got $hashErr", hashErr is IllegalArgumentException)
            assertTrue(hashTarget.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().isEmpty())
            assertTrue(hashTarget.parentFile?.listFiles()?.none { it.name.contains(".stage-") } == true)

            // 3. Previously valid targetDir stays intact when a broken upgrade APK fails extraction.
            val validApk = writeZip(File(dir, "valid_v1.apk"), standardHexagonSplitEntries("0.3.0"))
            val upgradeTarget = File(dir, "case3/htp")
            val initialValid = HexagonHtpRuntimeExtractor.extractFromSplitApk(validApk, upgradeTarget, "ver-v1")
            assertFalse(initialValid.skippedUpToDate)
            val sentinel = File(upgradeTarget, ".linger_htp_probe.sentinel").apply { writeText("TRIPPED:keep\n") }
            val v1ManifestBefore = File(upgradeTarget, "manifest.json").readText(StandardCharsets.UTF_8)

            val failedUpgrade = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(badHashApk, upgradeTarget, "ver-v2-broken")
            }.exceptionOrNull()
            assertTrue(failedUpgrade is IllegalArgumentException)
            assertEquals(v1ManifestBefore, File(upgradeTarget, "manifest.json").readText(StandardCharsets.UTF_8))
            assertTrue("Sentinel must remain intact after failed upgrade", sentinel.isFile)
            assertTrue(upgradeTarget.parentFile?.listFiles()?.none { it.name.contains(".stage-") } == true)
            assertTrue(upgradeTarget.parentFile?.listFiles()?.none { it.name.contains(".bak-") } == true)

            // 4. Duplicate ZIP entry (exact & case-colliding) is rejected fail-closed with 0 residue.
            val dupEntries = standardHexagonSplitEntries("0.3.0").entries.map { it.key to it.value }
            val exactDupApk = writeZipWithDuplicateEntry(
                file = File(dir, "dup_exact.apk"),
                firstEntries = dupEntries,
                duplicateTargetName = "assets/htp/libggml-htp-v75.so",
                duplicatePayload = "SHADOW-SKEL".toByteArray(StandardCharsets.UTF_8),
            )
            val dupTarget = File(dir, "case4/htp")
            val dupErr = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(exactDupApk, dupTarget, "ver-dup")
            }.exceptionOrNull()
            assertTrue("Duplicate ZIP entry must throw SecurityException, got $dupErr", dupErr is SecurityException)
            assertTrue(dupTarget.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().isEmpty())
            assertTrue(dupTarget.parentFile?.listFiles()?.none { it.name.contains(".stage-") } == true)

            val caseCollideApk = writeZip(
                File(dir, "dup_case.apk"),
                standardHexagonSplitEntries("0.3.0") +
                    ("assets/htp/Manifest.JSON" to """{"version":"0.3.0","abi_version":3}""".toByteArray(StandardCharsets.UTF_8)),
            )
            val caseTarget = File(dir, "case5/htp")
            val caseErr = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(caseCollideApk, caseTarget, "ver-case")
            }.exceptionOrNull()
            assertTrue("Case-colliding ZIP entry must throw SecurityException, got $caseErr", caseErr is SecurityException)
            assertTrue(caseTarget.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().isEmpty())
            assertTrue(caseTarget.parentFile?.listFiles()?.none { it.name.contains(".stage-") } == true)

            // 5. Symlinked targetDir fails closed with SecurityException.
            val realDir = File(dir, "case6/real").apply { mkdirs() }
            val symlinkTarget = File(dir, "case6/htp_link")
            Files.createSymbolicLink(symlinkTarget.toPath(), realDir.toPath())
            val symlinkErr = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(validApk, symlinkTarget, "ver-link")
            }.exceptionOrNull()
            assertTrue("Symlinked targetDir must throw SecurityException, got $symlinkErr", symlinkErr is SecurityException)
            assertTrue(realDir.listFiles().orEmpty().isEmpty())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `HexagonHtpRuntimeExtractor recovers interrupted directory swap preserving crash sentinel and cleaning abandoned siblings`() {
        val dir = Files.createTempDirectory("linger-htp-swap-recovery").toFile()
        try {
            val splitApkV1 = writeZip(File(dir, "split_v1.apk"), standardHexagonSplitEntries("0.3.0"))
            val splitApkV2 = writeZip(File(dir, "split_v2.apk"), standardHexagonSplitEntries("0.3.1"))
            val sentinelText = "TRIPPED:fastrpc-crash-loop\n"

            // Case A: Interrupted right after targetDir -> .bak-* while .stage-* exists; calling extractFromSplitApk recovers prior cache + sentinel.
            val parentA = File(dir, "caseA").apply { mkdirs() }
            val targetA = File(parentA, "htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, targetA, "ver-1")
            File(targetA, ".linger_htp_probe.sentinel").writeText(sentinelText, StandardCharsets.UTF_8)
            val unrelatedSibling = File(parentA, ".other.bak-keep").apply { mkdirs() }

            val interruptedBakA = File(parentA, ".htp.bak-abcdef012345")
            assertTrue(targetA.renameTo(interruptedBakA))
            val interruptedStageA = File(parentA, ".htp.stage-abcdef012345").apply {
                mkdirs()
                File(this, "libggml-htp-v73.so").writeBytes("PARTIAL".toByteArray())
            }
            assertFalse(targetA.exists())

            val recoveredA = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, targetA, "ver-1")
            assertTrue("Recovered committed backup matching requested APK must be reused", recoveredA.skippedUpToDate)
            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(targetA, splitApkV1, "ver-1"))
            for (name in HexagonHtpRuntimeExtractor.REQUIRED_SKEL_FILENAMES + "manifest.json") {
                assertTrue("Recovered cache must contain $name", File(targetA, name).isFile)
            }
            val recoveredSentinelA = File(targetA, ".linger_htp_probe.sentinel")
            assertTrue("Tripped crash sentinel MUST survive interrupted swap recovery", recoveredSentinelA.isFile)
            assertEquals(sentinelText, recoveredSentinelA.readText(StandardCharsets.UTF_8))
            assertFalse("Abandoned .bak-* sibling must be removed after recovery", interruptedBakA.exists())
            assertFalse("Abandoned .stage-* sibling must be removed after recovery", interruptedStageA.exists())
            assertTrue("Unrelated sibling directory must remain untouched", unrelatedSibling.isDirectory)

            // Case B: Direct isExtractedCacheValid call recovers interrupted swap, preserves sentinel, and cleans siblings.
            val parentB = File(dir, "caseB").apply { mkdirs() }
            val targetB = File(parentB, "htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, targetB, "ver-1")
            File(targetB, ".linger_htp_probe.sentinel").writeText(sentinelText, StandardCharsets.UTF_8)
            val interruptedBakB = File(parentB, ".htp.bak-fedcba987654")
            assertTrue(targetB.renameTo(interruptedBakB))
            val interruptedStageB = File(parentB, ".htp.stage-fedcba987654").apply {
                mkdirs()
                File(this, "libggml-htp-v75.so").writeBytes("STAGED".toByteArray())
            }

            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(targetB, splitApkV1, "ver-1"))
            assertEquals(sentinelText, File(targetB, ".linger_htp_probe.sentinel").readText(StandardCharsets.UTF_8))
            assertTrue(parentB.listFiles()?.none { it.name.startsWith(".htp.bak-") || it.name.startsWith(".htp.stage-") } == true)

            // Case C: Interrupted swap followed by version upgrade still recovers sentinel from .bak-* into v2 cache.
            val parentC = File(dir, "caseC").apply { mkdirs() }
            val targetC = File(parentC, "htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, targetC, "ver-1")
            File(targetC, ".linger_htp_probe.sentinel").writeText(sentinelText, StandardCharsets.UTF_8)
            assertTrue(targetC.renameTo(File(parentC, ".htp.bak-001122334455")))
            File(parentC, ".htp.stage-001122334455").apply { mkdirs() }

            val upgradedC = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV2, targetC, "ver-2")
            assertFalse(upgradedC.skippedUpToDate)
            assertTrue(File(targetC, "manifest.json").readText(StandardCharsets.UTF_8).contains("0.3.1"))
            assertEquals(sentinelText, File(targetC, ".linger_htp_probe.sentinel").readText(StandardCharsets.UTF_8))
            assertTrue(parentC.listFiles()?.none { it.name.startsWith(".htp.bak-") || it.name.startsWith(".htp.stage-") } == true)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `HexagonHtpRuntimeExtractor retains sentinel backup and fails closed when targetDir is read-only and never restores corrupted backup so files`() {
        val dir = Files.createTempDirectory("linger-htp-sentinel-failclosed").toFile()
        val targetDir = File(dir, "caseReadOnly/htp")
        try {
            val splitApk = writeZip(File(dir, "split_v1.apk"), standardHexagonSplitEntries("0.3.0"))
            val sentinelBytes = "TRIPPED:test\n".toByteArray(StandardCharsets.UTF_8)
            assertEquals(13, sentinelBytes.size)

            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-1")
            val sentinelOnlyBak = File(targetDir.parentFile, ".htp.bak-abcdef123456").apply {
                mkdirs()
                File(this, ".linger_htp_probe.sentinel").writeBytes(sentinelBytes)
            }
            assertFalse(File(targetDir, ".linger_htp_probe.sentinel").exists())

            // Make active targetDir read-only while keeping parent writable.
            assertTrue(targetDir.setWritable(false))
            val validWhileReadOnly = HexagonHtpRuntimeExtractor.isExtractedCacheValid(targetDir, splitApk, "ver-1")
            assertFalse("Must fail closed when tripped sentinel cannot be transferred into targetDir", validWhileReadOnly)
            assertFalse(File(targetDir, ".linger_htp_probe.sentinel").exists())
            assertTrue("Backup holding the last sentinel copy MUST be retained", sentinelOnlyBak.isDirectory)
            assertTrue(
                "Retained backup sentinel bytes must remain intact",
                sentinelBytes.contentEquals(File(sentinelOnlyBak, ".linger_htp_probe.sentinel").readBytes()),
            )

            // Restore targetDir writable -> next validation transfers sentinel, succeeds, and deletes backup.
            assertTrue(targetDir.setWritable(true))
            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(targetDir, splitApk, "ver-1"))
            val transferredSentinel = File(targetDir, ".linger_htp_probe.sentinel")
            assertTrue(transferredSentinel.isFile)
            assertTrue(sentinelBytes.contentEquals(transferredSentinel.readBytes()))
            assertFalse("Backup may be deleted only after sentinel transfer succeeds", sentinelOnlyBak.exists())

            // Corrupted backup holding sentinel + partial .so files MUST preserve sentinel without resurrecting corrupted .so files.
            val targetCorrupt = File(dir, "caseCorruptBak/htp")
            targetCorrupt.parentFile?.mkdirs()
            val corruptBak = File(targetCorrupt.parentFile, ".htp.bak-1234567890ab").apply {
                mkdirs()
                File(this, "libggml-htp-v73.so").writeBytes("CORRUPT".toByteArray())
                File(this, ".linger_htp_probe.sentinel").writeBytes(sentinelBytes)
            }
            assertFalse(HexagonHtpRuntimeExtractor.isExtractedCacheValid(targetCorrupt, splitApk, "ver-1"))
            assertTrue(targetCorrupt.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().isEmpty())
            assertTrue(sentinelBytes.contentEquals(File(targetCorrupt, ".linger_htp_probe.sentinel").readBytes()))
            assertFalse(corruptBak.exists())
        } finally {
            targetDir.setWritable(true)
            dir.deleteRecursively()
        }
    }

    @Test
    fun `HexagonHtpRuntimeExtractor enforces exact sibling owner boundaries without prefix bleed`() {
        val dir = Files.createTempDirectory("linger-htp-sibling-owner").toFile()
        try {
            val splitApk = writeZip(File(dir, "split_owner.apk"), standardHexagonSplitEntries("0.3.0"))
            val sharedParent = File(dir, "shared").apply { mkdirs() }
            val htp = File(sharedParent, "htp")
            val htpBakOther = File(sharedParent, "htp.bak-other")

            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, htp, "ver-1")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, htpBakOther, "ver-1")

            val otherBak = File(sharedParent, ".htp.bak-other.bak-abcdef123456").apply {
                mkdirs()
                File(this, "marker.txt").writeText("keep-bak")
            }
            val otherStage = File(sharedParent, ".htp.bak-other.stage-abcdef123456").apply {
                mkdirs()
                File(this, "marker.txt").writeText("keep-stage")
            }
            val nonHexSibling = File(sharedParent, ".htp.bak-other").apply { mkdirs() }

            assertEquals("htp", HexagonHtpRuntimeExtractor.parseSwapSiblingOwner(".htp.bak-abcdef123456", HexagonHtpRuntimeExtractor.BACKUP_MARKER))
            assertEquals("htp.bak-other", HexagonHtpRuntimeExtractor.parseSwapSiblingOwner(".htp.bak-other.bak-abcdef123456", HexagonHtpRuntimeExtractor.BACKUP_MARKER))
            assertEquals("htp.bak-other", HexagonHtpRuntimeExtractor.parseSwapSiblingOwner(".htp.bak-other.stage-abcdef123456", HexagonHtpRuntimeExtractor.STAGING_MARKER))
            assertNull(HexagonHtpRuntimeExtractor.parseSwapSiblingOwner(".htp.bak-other.stage-abcdef123456", HexagonHtpRuntimeExtractor.BACKUP_MARKER))
            assertNull(HexagonHtpRuntimeExtractor.parseSwapSiblingOwner(".htp.bak-other", HexagonHtpRuntimeExtractor.BACKUP_MARKER))

            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(htp, splitApk, "ver-1"))
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, htp, "ver-2")
            HexagonHtpRuntimeExtractor.clearExtractedCache(htp)

            assertTrue("Sibling backup of htp.bak-other MUST NOT be deleted by htp", otherBak.isDirectory)
            assertTrue("Sibling stage of htp.bak-other MUST NOT be deleted by htp", otherStage.isDirectory)
            assertTrue("Non-hex sibling directory MUST NOT be deleted by htp", nonHexSibling.isDirectory)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `HexagonHtpRuntimeExtractor lock key stays stable across symlinked ancestors before and after parent mkdirs`() {
        val dir = Files.createTempDirectory("linger-htp-symlink-lock").toFile()
        try {
            val splitApk = writeZip(File(dir, "split_sym.apk"), standardHexagonSplitEntries("0.3.0"))
            val realRoot = File(dir, "realRoot").apply { mkdirs() }
            val linkRoot = File(dir, "linkRoot")
            Files.createSymbolicLink(linkRoot.toPath(), realRoot.toPath())

            val freshParentViaLink = File(linkRoot, "freshparent")
            val targetViaLink = File(freshParentViaLink, "htp")
            val targetViaReal = File(File(realRoot, "freshparent"), "htp")
            assertFalse(freshParentViaLink.exists())

            val keyBeforeMkdirs = HexagonHtpRuntimeExtractor.stableLockKey(targetViaLink)
            assertEquals(keyBeforeMkdirs, HexagonHtpRuntimeExtractor.stableLockKey(targetViaReal))
            assertEquals(keyBeforeMkdirs, HexagonHtpRuntimeExtractor.stableLockKey(File(targetViaLink, ".")))

            assertTrue(freshParentViaLink.mkdirs())
            val keyAfterMkdirs = HexagonHtpRuntimeExtractor.stableLockKey(targetViaLink)
            assertEquals("Lock key must remain identical before and after parent mkdirs()", keyBeforeMkdirs, keyAfterMkdirs)

            // Deterministic 2-thread mutual-exclusion proof across symlinked ancestor before vs after mkdirs().
            val freshParent2 = File(linkRoot, "freshparent2")
            val target2 = File(freshParent2, "htp")
            assertFalse(freshParent2.exists())

            val lockAcquiredAndParentCreated = java.util.concurrent.CountDownLatch(1)
            val releaseFirstThread = java.util.concurrent.CountDownLatch(1)
            val secondThreadDone = java.util.concurrent.CountDownLatch(1)
            val errors = java.util.concurrent.CopyOnWriteArrayList<Throwable>()

            val t1 = Thread {
                runCatching {
                    HexagonHtpRuntimeExtractor.withTargetLockForTests(target2) {
                        assertTrue(freshParent2.mkdirs())
                        lockAcquiredAndParentCreated.countDown()
                        releaseFirstThread.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    }
                }.onFailure { errors += it }
            }
            val t2 = Thread {
                runCatching {
                    assertTrue(lockAcquiredAndParentCreated.await(5, java.util.concurrent.TimeUnit.SECONDS))
                    HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, target2, "ver-1")
                    secondThreadDone.countDown()
                }.onFailure { errors += it }
            }

            t1.start()
            t2.start()
            assertTrue(lockAcquiredAndParentCreated.await(5, java.util.concurrent.TimeUnit.SECONDS))
            assertFalse(
                "Thread 2 MUST block on the same canonical lock stripe even after parent mkdirs() under symlinked root",
                secondThreadDone.await(150, java.util.concurrent.TimeUnit.MILLISECONDS),
            )
            releaseFirstThread.countDown()
            t1.join(10_000L)
            t2.join(10_000L)
            assertTrue("Unexpected thread errors: $errors", errors.isEmpty())
            assertEquals(0L, secondThreadDone.count)
            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(target2, splitApk, "ver-1"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `HexagonHtpRuntimeExtractor normalizes dot operational targets across clear, validate, and extract`() {
        val dir = Files.createTempDirectory("linger-htp-dot-target").toFile()
        try {
            val splitApkV1 = writeZip(File(dir, "split_v1.apk"), standardHexagonSplitEntries("0.3.0"))
            val splitApkV2 = writeZip(File(dir, "split_v2.apk"), standardHexagonSplitEntries("0.3.1"))

            // 1. clearExtractedCache(File(htp, ".")) after interrupted swap cleans .bak-* and .stage-* so cache does NOT resurrect.
            val parent1 = File(dir, "case1").apply { mkdirs() }
            val htp1 = File(parent1, "htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, htp1, "ver-1")
            val bak1 = File(parent1, ".htp.bak-abcdef123456")
            assertTrue(htp1.renameTo(bak1))
            val stage1 = File(parent1, ".htp.stage-abcdef123456").apply {
                mkdirs()
                File(this, "libggml-htp-v73.so").writeBytes("PARTIAL".toByteArray())
            }

            HexagonHtpRuntimeExtractor.clearExtractedCache(File(htp1, "."))
            assertFalse("clearExtractedCache(File(htp, \".\")) must clean .htp.bak-*", bak1.exists())
            assertFalse("clearExtractedCache(File(htp, \".\")) must clean .htp.stage-*", stage1.exists())
            assertFalse("Cleared cache MUST NOT resurrect via isExtractedCacheValid(htp)", HexagonHtpRuntimeExtractor.isExtractedCacheValid(htp1, splitApkV1, "ver-1"))
            assertTrue(htp1.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().isEmpty())

            // 2. isExtractedCacheValid(File(htp, ".")) and extractFromSplitApk(..., File(htp, ".")) operate on htp cleanly.
            val parent2 = File(dir, "case2").apply { mkdirs() }
            val htp2 = File(parent2, "htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, htp2, "ver-1")
            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(htp2, splitApkV1, "ver-1"))
            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(File(htp2, "."), splitApkV1, "ver-1"))

            val refreshed = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV2, File(htp2, "."), "ver-2")
            assertFalse(refreshed.skippedUpToDate)
            assertTrue(File(htp2, "manifest.json").readText(StandardCharsets.UTF_8).contains("0.3.1"))
            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(File(htp2, "."), splitApkV2, "ver-2"))
            assertTrue(parent2.listFiles()?.none { it.name.contains(".bak-") || it.name.contains(".stage-") } == true)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `HexagonHtpRuntimeExtractor fails closed on unlistable parent, unsearchable backup, and unsearchable active target`() {
        val dir = Files.createTempDirectory("linger-htp-uninspectable").toFile()
        val sentinelBytes = "TRIPPED:perm\n".toByteArray(StandardCharsets.UTF_8)
        val parent1 = File(dir, "caseParentNoRead").apply { mkdirs() }
        val backup2 = File(dir, "caseBackupNoExec/.htp.bak-abcdef123456")
        val active3 = File(dir, "caseActiveNoExec/htp")
        try {
            val splitApkV1 = writeZip(File(dir, "split_v1.apk"), standardHexagonSplitEntries("0.3.0"))
            val splitApkV2 = writeZip(File(dir, "split_v2.apk"), standardHexagonSplitEntries("0.3.1"))

            // 1. parentNoRead: parent unreadable (0300) with sentinel in .bak-* -> fail closed, backup intact; restore -> recovers cleanly.
            val target1 = File(parent1, "htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, target1, "ver-1")
            val bak1 = File(parent1, ".htp.bak-abcdef123456").apply {
                mkdirs()
                File(this, ".linger_htp_probe.sentinel").writeBytes(sentinelBytes)
            }
            assertTrue(parent1.setReadable(false, false))
            assertFalse(HexagonHtpRuntimeExtractor.isExtractedCacheValid(target1, splitApkV1, "ver-1"))
            val parentErr = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, target1, "ver-1")
            }.exceptionOrNull()
            assertTrue("Expected IllegalStateException on unlistable parent, got $parentErr", parentErr is IllegalStateException)
            assertTrue(parent1.setReadable(true, true))
            assertTrue("Backup must remain intact while parent was unlistable", bak1.isDirectory)
            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(target1, splitApkV1, "ver-1"))
            assertTrue(sentinelBytes.contentEquals(File(target1, ".linger_htp_probe.sentinel").readBytes()))
            assertFalse(bak1.exists())

            // 2. backupNoExec: backup unsearchable (0600) with sentinel in .bak-* -> fail closed, backup intact; restore -> recovers cleanly.
            val parent2 = File(dir, "caseBackupNoExec").apply { mkdirs() }
            val target2 = File(parent2, "htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, target2, "ver-1")
            backup2.mkdirs()
            File(backup2, ".linger_htp_probe.sentinel").writeBytes(sentinelBytes)
            assertTrue(backup2.setExecutable(false, false))
            assertFalse(HexagonHtpRuntimeExtractor.isExtractedCacheValid(target2, splitApkV1, "ver-1"))
            val bakErr = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, target2, "ver-1")
            }.exceptionOrNull()
            assertTrue("Expected IllegalStateException on unsearchable backup, got $bakErr", bakErr is IllegalStateException)
            assertTrue(backup2.setExecutable(true, true))
            assertTrue("Backup must remain intact while unsearchable", backup2.isDirectory)
            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(target2, splitApkV1, "ver-1"))
            assertTrue(sentinelBytes.contentEquals(File(target2, ".linger_htp_probe.sentinel").readBytes()))
            assertFalse(backup2.exists())

            // 3. activeNoExec: active target unsearchable (0600) with sentinel -> fail closed without moving target aside!
            val parent3 = File(dir, "caseActiveNoExec").apply { mkdirs() }
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV1, active3, "ver-1")
            File(active3, ".linger_htp_probe.sentinel").writeBytes(sentinelBytes)
            assertTrue(active3.setExecutable(false, false))
            assertFalse(HexagonHtpRuntimeExtractor.isExtractedCacheValid(active3, splitApkV1, "ver-1"))
            val activeErr = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApkV2, active3, "ver-2")
            }.exceptionOrNull()
            assertTrue("Expected IllegalStateException on unsearchable active target, got $activeErr", activeErr is IllegalStateException)
            assertTrue(active3.setExecutable(true, true))
            assertTrue("Active target must remain in place with exact sentinel", sentinelBytes.contentEquals(File(active3, ".linger_htp_probe.sentinel").readBytes()))
            assertTrue(parent3.listFiles()?.none { it.name.contains(".bak-") || it.name.contains(".stage-") } == true)
            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(active3, splitApkV1, "ver-1"))
        } finally {
            parent1.setReadable(true, true)
            backup2.setExecutable(true, true)
            active3.setExecutable(true, true)
            dir.deleteRecursively()
        }
    }

    @Test
    fun `HexagonHtpRuntimeExtractor cleanly deletes 0500 read-only pre-swap and stale backups preventing resurrection`() {
        val dir = Files.createTempDirectory("linger-htp-ro-backup-clean").toFile()
        val sentinelBytes = "TRIPPED:ro\n".toByteArray(StandardCharsets.UTF_8)
        val roTarget = File(dir, "caseRoPreSwap/htp")
        val roBakA = File(dir, "caseClearRoA/.htp.bak-abcdef123456")
        val roBakB = File(dir, "caseClearRoB/.htp.bak-fedcba654321")
        try {
            val splitApk = writeZip(File(dir, "split_ro.apk"), standardHexagonSplitEntries("0.3.0"))

            // 1. Read-only (0500) active targetDir + sentinel in .bak-* -> extractFromSplitApk promotes sentinel and leaves 0 .bak-* siblings!
            val parentRo = File(dir, "caseRoPreSwap").apply { mkdirs() }
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, roTarget, "ver-1")
            val origSentinelBak = File(parentRo, ".htp.bak-001122334455").apply {
                mkdirs()
                File(this, ".linger_htp_probe.sentinel").writeBytes(sentinelBytes)
            }
            assertTrue(roTarget.setWritable(false, false))

            val rebuilt = HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, roTarget, "ver-1")
            assertFalse("Unmerged sentinel on read-only target must not skip extraction", rebuilt.skippedUpToDate)
            assertTrue(sentinelBytes.contentEquals(File(roTarget, ".linger_htp_probe.sentinel").readBytes()))
            assertFalse(origSentinelBak.exists())
            assertTrue(
                "0 .htp.bak-* or .htp.stage-* siblings must remain after read-only pre-swap",
                parentRo.listFiles()?.none { it.name.contains(".bak-") || it.name.contains(".stage-") } == true,
            )

            // 2. clearExtractedCache(targetDir) and clearExtractedCache(File(targetDir, ".")) with active cache + 0500 valid backup + stage -> 0 residue & 0 resurrection!
            for ((label, parentName, roBak, useDotTarget) in listOf(
                Tuple4("direct", "caseClearRoA", roBakA, false),
                Tuple4("dot", "caseClearRoB", roBakB, true),
            )) {
                val p = File(dir, parentName).apply { mkdirs() }
                val active = File(p, "htp")
                HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, active, "ver-1")
                // Create a valid 5-.so backup sibling and lock it 0500 (read-only).
                HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, roBak, "ver-1")
                assertTrue(roBak.setWritable(false, false))
                val stage = File(p, ".htp.stage-112233445566").apply {
                    mkdirs()
                    File(this, "libggml-htp-v73.so").writeBytes("STAGED".toByteArray())
                }

                val clearArg = if (useDotTarget) File(active, ".") else active
                HexagonHtpRuntimeExtractor.clearExtractedCache(clearArg)

                val activeSo = active.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty()
                assertTrue("$label: activeSo must be 0, found $activeSo", activeSo.isEmpty())
                assertFalse("$label: 0500 backup must be deleted", roBak.exists())
                assertFalse("$label: stage sibling must be deleted", stage.exists())
                assertFalse("$label: cleared cache must NOT resurrect", HexagonHtpRuntimeExtractor.isExtractedCacheValid(active, splitApk, "ver-1"))
                assertTrue("$label: activeSo after validate must remain 0", active.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().isEmpty())
            }
        } finally {
            roTarget.setWritable(true, true)
            roBakA.setWritable(true, true)
            roBakB.setWritable(true, true)
            dir.deleteRecursively()
        }
    }

    private data class Tuple4<A, B, C, D>(val first: A, val second: B, val third: C, val fourth: D)

    @Test
    fun `HexagonHtpRuntimeExtractor classifies 0200 unreadable sentinel as UNINSPECTABLE across complete backups and active target`() {
        val dir = Files.createTempDirectory("linger-htp-sentinel-0200").toFile()
        val sentinelBytes = "TRIPPED:0200\n".toByteArray(StandardCharsets.UTF_8)
        val lockedSentinels = mutableListOf<File>()
        try {
            val splitApk = writeZip(File(dir, "split_0200.apk"), standardHexagonSplitEntries("0.3.0"))

            // Matrix: complete 5-.so backup with 0200 unreadable sentinel x (active missing | active empty) x (validateFirst true | false).
            var idx = 0
            for (activeEmpty in listOf(false, true)) {
                for (validateFirst in listOf(true, false)) {
                    idx += 1
                    val p = File(dir, "matrix_$idx").apply { mkdirs() }
                    val active = File(p, "htp")
                    val bak = File(p, ".htp.bak-0123456789abcdef")

                    // Populate complete valid 5-.so cache directly into backup with a 0200 unreadable sentinel.
                    HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, active, "ver-1")
                    val sentinelInActive = File(active, ".linger_htp_probe.sentinel").apply {
                        writeBytes(sentinelBytes)
                    }
                    assertTrue(active.renameTo(bak))
                    val sentinelInBak = File(bak, ".linger_htp_probe.sentinel")
                    assertTrue(sentinelInBak.setReadable(false, false))
                    lockedSentinels += sentinelInBak

                    if (activeEmpty) {
                        assertTrue(active.mkdirs())
                    } else {
                        assertFalse(active.exists())
                    }

                    if (validateFirst) {
                        assertFalse(
                            "case $idx: must fail closed on 0200 unreadable backup sentinel",
                            HexagonHtpRuntimeExtractor.isExtractedCacheValid(active, splitApk, "ver-1"),
                        )
                        val err = runCatching {
                            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, active, "ver-1")
                        }.exceptionOrNull()
                        assertTrue("case $idx: extractFromSplitApk must throw IllegalStateException, got $err", err is IllegalStateException)
                    } else {
                        val err = runCatching {
                            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, active, "ver-1")
                        }.exceptionOrNull()
                        assertTrue("case $idx: direct extractFromSplitApk must throw IllegalStateException, got $err", err is IllegalStateException)
                        assertFalse(
                            "case $idx: subsequent isExtractedCacheValid must stay false",
                            HexagonHtpRuntimeExtractor.isExtractedCacheValid(active, splitApk, "ver-1"),
                        )
                    }

                    assertTrue("case $idx: backup must remain intact", bak.isDirectory)
                    assertTrue("case $idx: active must have 0 .so files", active.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().isEmpty())
                    assertTrue("case $idx: 0 discarded dirs", p.listFiles()?.none { it.name.contains(".discarded-") } == true)

                    // Restore readable -> recovery succeeds cleanly with exact readable sentinel and backup cleaned.
                    assertTrue(sentinelInBak.setReadable(true, true))
                    assertTrue("case $idx: recovery must succeed once sentinel readable", HexagonHtpRuntimeExtractor.isExtractedCacheValid(active, splitApk, "ver-1"))
                    assertTrue(sentinelBytes.contentEquals(sentinelInActive.readBytes()))
                    assertFalse("case $idx: backup must be moved/cleaned after recovery", bak.exists())
                }
            }

            // Active targetDir itself containing a 0200 unreadable sentinel -> fail closed; restore -> valid.
            val pActive = File(dir, "active_0200").apply { mkdirs() }
            val activeOnly = File(pActive, "htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, activeOnly, "ver-1")
            val activeSentinel = File(activeOnly, ".linger_htp_probe.sentinel").apply {
                writeBytes(sentinelBytes)
            }
            assertTrue(activeSentinel.setReadable(false, false))
            lockedSentinels += activeSentinel

            assertFalse(HexagonHtpRuntimeExtractor.isExtractedCacheValid(activeOnly, splitApk, "ver-1"))
            val activeErr = runCatching {
                HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, activeOnly, "ver-1")
            }.exceptionOrNull()
            assertTrue("Expected IllegalStateException on active 0200 sentinel, got $activeErr", activeErr is IllegalStateException)

            assertTrue(activeSentinel.setReadable(true, true))
            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(activeOnly, splitApk, "ver-1"))
            assertTrue(sentinelBytes.contentEquals(activeSentinel.readBytes()))
        } finally {
            lockedSentinels.forEach { runCatching { it.setReadable(true, true) } }
            dir.deleteRecursively()
        }
    }

    @Test
    fun `HexagonHtpRuntimeExtractor re-probes sentinel before quarantining undeletable backups`() {
        val dir = Files.createTempDirectory("linger-htp-quarantine-reprobe").toFile()
        val sentinelBytes = "TRIPPED:uchg\n".toByteArray(StandardCharsets.UTF_8)
        try {
            val splitApk = writeZip(File(dir, "split_q.apk"), standardHexagonSplitEntries("0.3.0"))

            // 1. Backup with PRESENT sentinel whose sentinel file fails to delete (simulating immutable uchg):
            //    deletable .so files are unlinked, sentinel transfers to active target, backup is RETAINED (0 .discarded-*).
            val p1 = File(dir, "casePresent").apply { mkdirs() }
            val active1 = File(p1, "htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, active1, "ver-1")
            val bak1 = File(p1, ".htp.bak-0123456789abcdef")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, bak1, "ver-1")
            File(bak1, ".linger_htp_probe.sentinel").writeBytes(sentinelBytes)

            HexagonHtpRuntimeExtractor.deleteOwnedDirOverrideForTests = { candidate ->
                if (candidate.canonicalFile == bak1.canonicalFile) {
                    // Simulate unlinking all non-sentinel children while immutable sentinel blocks directory removal.
                    candidate.listFiles()?.forEach { child ->
                        if (child.name != ".linger_htp_probe.sentinel") child.delete()
                    }
                    false
                } else {
                    candidate.deleteRecursively()
                }
            }

            assertTrue(HexagonHtpRuntimeExtractor.isExtractedCacheValid(active1, splitApk, "ver-1"))
            assertTrue("Active target must receive exact sentinel", sentinelBytes.contentEquals(File(active1, ".linger_htp_probe.sentinel").readBytes()))
            assertTrue("Backup still holding PRESENT sentinel MUST be retained in place", bak1.isDirectory)
            assertTrue("Backup must have 0 .so files left", bak1.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().isEmpty())
            assertTrue("MUST NOT move PRESENT-sentinel backup to .discarded-*", p1.listFiles()?.none { it.name.contains(".discarded-") } == true)

            // 2. Backup with ABSENT sentinel whose .so fails to delete IS quarantined to .discarded-* preventing resurrection.
            val p2 = File(dir, "caseAbsent").apply { mkdirs() }
            val active2 = File(p2, "htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, active2, "ver-1")
            val bak2 = File(p2, ".htp.bak-fedcba9876543210")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, bak2, "ver-1")

            HexagonHtpRuntimeExtractor.deleteOwnedDirOverrideForTests = { candidate ->
                if (candidate.canonicalFile == bak2.canonicalFile) false else candidate.deleteRecursively()
            }

            HexagonHtpRuntimeExtractor.clearExtractedCache(active2)
            assertFalse("ABSENT-sentinel undeletable backup MUST be quarantined out of .bak-*", bak2.exists())
            assertEquals(1, p2.listFiles()?.count { it.name.startsWith(".htp.discarded-") } ?: 0)
            assertFalse("Quarantined backup must never resurrect cleared cache", HexagonHtpRuntimeExtractor.isExtractedCacheValid(active2, splitApk, "ver-1"))
            assertTrue(active2.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().isEmpty())
        } finally {
            HexagonHtpRuntimeExtractor.deleteOwnedDirOverrideForTests = null
            dir.deleteRecursively()
        }
    }

    @Test
    fun `clearExtractedCache serializes under the same canonical lock as extractFromSplitApk preventing partial runtime corruption`() {
        val dir = Files.createTempDirectory("linger-htp-clear-lock").toFile()
        try {
            val splitApk = writeZip(File(dir, "split_lock.apk"), standardHexagonSplitEntries("0.3.0"))
            val targetDir = File(dir, "cache/htp")
            HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-1")

            // Remove v75 so initial cache is stale (reproducing exact R1 interleaving setup).
            assertTrue(File(targetDir, "libggml-htp-v75.so").delete())

            val clearInsideList = java.util.concurrent.CountDownLatch(1)
            val resumeClear = java.util.concurrent.CountDownLatch(1)
            val extractFinished = java.util.concurrent.CountDownLatch(1)
            val pausedDir = object : File(targetDir.path) {
                override fun listFiles(): Array<File>? {
                    val snapshot = super.listFiles()
                    clearInsideList.countDown()
                    resumeClear.await(5, java.util.concurrent.TimeUnit.SECONDS)
                    return snapshot
                }
            }

            val errors = java.util.concurrent.CopyOnWriteArrayList<Throwable>()
            val clearThread = Thread {
                runCatching { HexagonHtpRuntimeExtractor.clearExtractedCache(pausedDir) }.onFailure { errors += it }
            }
            val extractThread = Thread {
                runCatching {
                    assertTrue(clearInsideList.await(5, java.util.concurrent.TimeUnit.SECONDS))
                    HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-1")
                    extractFinished.countDown()
                }.onFailure { errors += it }
            }

            clearThread.start()
            extractThread.start()
            assertTrue("clearExtractedCache must enter locked listing", clearInsideList.await(5, java.util.concurrent.TimeUnit.SECONDS))
            assertFalse(
                "extractFromSplitApk MUST block while clearExtractedCache holds the canonical target lock",
                extractFinished.await(150, java.util.concurrent.TimeUnit.MILLISECONDS),
            )

            resumeClear.countDown()
            clearThread.join(10_000L)
            extractThread.join(10_000L)
            assertTrue("No concurrent thread exceptions expected: $errors", errors.isEmpty())
            assertTrue("extractFromSplitApk must complete after clear releases lock", extractFinished.count == 0L)
            assertTrue("Post-state must be a complete valid cache, never a partial subset", HexagonHtpRuntimeExtractor.isExtractedCacheValid(targetDir, splitApk, "ver-1"))
            val soAfterPause = targetDir.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().map { it.name }.sorted()
            assertEquals(HexagonHtpRuntimeExtractor.REQUIRED_SKEL_FILENAMES.sorted(), soAfterPause)

            // Tight multi-round concurrent barrier stress: every round ends strictly atomic (all 5 .so valid OR 0 .so cleared).
            repeat(15) { round ->
                val barrier = java.util.concurrent.CyclicBarrier(2)
                val roundErrors = java.util.concurrent.CopyOnWriteArrayList<Throwable>()
                val t1 = Thread {
                    runCatching {
                        barrier.await(5, java.util.concurrent.TimeUnit.SECONDS)
                        HexagonHtpRuntimeExtractor.clearExtractedCache(targetDir)
                    }.onFailure { roundErrors += it }
                }
                val t2 = Thread {
                    runCatching {
                        barrier.await(5, java.util.concurrent.TimeUnit.SECONDS)
                        HexagonHtpRuntimeExtractor.extractFromSplitApk(splitApk, targetDir, "ver-race-$round")
                    }.onFailure { roundErrors += it }
                }
                t1.start()
                t2.start()
                t1.join(10_000L)
                t2.join(10_000L)
                assertTrue("Round $round errors: $roundErrors", roundErrors.isEmpty())

                val soNames = targetDir.listFiles()?.filter { it.name.endsWith(".so") }.orEmpty().map { it.name }.sorted()
                val isEmptyCleared = soNames.isEmpty()
                val isCompleteValid = soNames == HexagonHtpRuntimeExtractor.REQUIRED_SKEL_FILENAMES.sorted() &&
                    HexagonHtpRuntimeExtractor.isExtractedCacheValid(targetDir, splitApk, "ver-race-$round")
                assertTrue(
                    "Round $round left non-atomic partial runtime files: $soNames",
                    isEmptyCleared || isCompleteValid,
                )
            }
        } finally {
            dir.deleteRecursively()
        }
    }
}

package dev.oldwinter.lingerx.ondevice

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.Files

class OnDeviceModelsAndHardwareTest {

    @Test
    fun `curated catalog includes legacy litertlm models and Phase 1-2 Q4 GGML models with 3-mirror URLs`() {
        val liteRtIds = OnDeviceModelCatalog.curatedLiteRtModels.map { it.id }
        assertEquals(
            listOf(
                "qwen3-4b-instruct-2507",
                "qwen3-1.7b",
                "gemma-4-e2b",
                "gemma-4-e4b",
                "qwen3-0.6b",
            ),
            liteRtIds,
        )

        val fastIds = OnDeviceModelCatalog.curatedFastGgmlModels.map { it.id }
        assertEquals(
            listOf(
                "spark-x2.6-4b-q4km",
                "minicpm-v-4.7-1b-q4km",
                "minicpm5-15b-a2.5b-q4",
                "qwen4-35b-a3b-q4",
                "qwen4-35b-a3b-q3k",
            ),
            fastIds,
        )

        val qwen4b = OnDeviceModelCatalog.findById("qwen3-4b-instruct-2507")!!
        assertEquals(
            "https://huggingface.co/litert-community/Qwen3-4B-Instruct-2507/resolve/main/qwen3_4b_instruct_2507_mixed_int4.litertlm?download=true",
            qwen4b.downloadUrl(DownloadMirrorSource.HUGGINGFACE),
        )
        assertEquals(
            "https://hf-mirror.com/litert-community/Qwen3-4B-Instruct-2507/resolve/main/qwen3_4b_instruct_2507_mixed_int4.litertlm?download=true",
            qwen4b.downloadUrl(DownloadMirrorSource.HF_MIRROR),
        )

        val spark = OnDeviceModelCatalog.findById("spark-x2.6-4b-q4km")!!
        assertEquals(OnDeviceEngineFamily.LINGER_FAST_GGML, spark.engineFamily)
        assertEquals("spark2_5", spark.modelFamilyHint)
        assertEquals(
            "https://huggingface.co/XHToken/Spark-X2.6-4B-GGUF/resolve/main/Spark-X2.6-4B-Q4_K_M.gguf?download=true",
            spark.downloadUrl(DownloadMirrorSource.HUGGINGFACE),
        )
        assertTrue(spark.downloadUrl(DownloadMirrorSource.MODELSCOPE).startsWith("https://modelscope.cn/models/XHToken/"))

        val minicpmV = OnDeviceModelCatalog.findById("minicpm-v-4.7-1b-q4km")!!
        assertTrue(minicpmV.supportsVision)
        assertEquals(listOf(256, 512, 1024), minicpmV.supportedVisionResolutions)
        assertEquals(2, minicpmV.resolvedArtifacts().size)
        assertTrue(minicpmV.resolvedArtifacts().any { it.role == ModelArtifactRole.MMPROJ && it.fileName == "mmproj-model-f16.gguf" })

        // Every downloadable curated model MUST pin a valid 64-hex SHA-256 on every required artifact.
        for (spec in OnDeviceModelCatalog.curatedModels.filterNot { it.comingSoon }) {
            for (artifact in spec.resolvedArtifacts().filterNot { it.optional }) {
                assertTrue(
                    "Curated model ${spec.id} artifact ${artifact.fileName} must pin a valid 64-hex SHA-256",
                    OnDeviceModelStorage.isValidSha256Hex(artifact.sha256),
                )
            }
        }

        val minicpm5Moe = OnDeviceModelCatalog.findById("minicpm5-15b-a2.5b-q4")!!
        assertFalse(minicpm5Moe.comingSoon)
        assertEquals("minicpm5_moe", minicpm5Moe.modelFamilyHint)
        assertEquals(12, minicpm5Moe.minRecommendedRamGb)
        assertTrue(minicpm5Moe.requiresFastUfs)
        assertEquals(
            "https://huggingface.co/openbmb/MiniCPM5-15B-A2.5B-GGUF/resolve/main/MiniCPM5-15B-A2.5B-Q4_K_M.gguf?download=true",
            minicpm5Moe.downloadUrl(DownloadMirrorSource.HUGGINGFACE),
        )
        assertEquals(
            "https://modelscope.cn/models/OpenBMB/MiniCPM5-15B-A2.5B-GGUF/resolve/master/MiniCPM5-15B-A2.5B-Q4_K_M.gguf",
            minicpm5Moe.downloadUrl(DownloadMirrorSource.MODELSCOPE),
        )

        val qwen4Moe = OnDeviceModelCatalog.findById("qwen4-35b-a3b-q4")!!
        assertFalse(qwen4Moe.comingSoon)
        assertEquals("qwen4", qwen4Moe.modelFamilyHint)
        assertEquals(12, qwen4Moe.minRecommendedRamGb)
        assertTrue(qwen4Moe.requiresFastUfs)
        assertEquals(OnDeviceModelCatalog.QWEN4_35B_MIN_FREE_STORAGE_BYTES, qwen4Moe.minRequiredFreeStorageBytes)
        assertTrue(qwen4Moe.resolvedArtifacts().any { it.role == ModelArtifactRole.SHARD })
        assertTrue(qwen4Moe.resolvedArtifacts().none { it.role == ModelArtifactRole.ENGRAM_PLE })
        assertTrue(qwen4Moe.resolvedArtifacts().any { it.role == ModelArtifactRole.DRAFT && it.optional })
    }

    @Test
    fun `legacy config json with enableThinking boolean migrates cleanly to ThinkingEffort`() {
        val dir = Files.createTempDirectory("linger-legacy-cfg").toFile()
        try {
            File(dir, "config.json").writeText(
                """
                {
                  "activeSource": "on_device_litert",
                  "selectedModelId": "qwen3-1.7b",
                  "enableThinking": true,
                  "maxContextTokens": 16384,
                  "unknownLegacyField": "ignored"
                }
                """.trimIndent(),
            )
            val store = LocalChatStore(dir)
            val cfg = store.loadConfig(DeviceHardwareProfile())
            assertEquals(LocalExecutionSource.ON_DEVICE_LITERT, cfg.activeSource)
            assertEquals(ThinkingEffort.MEDIUM, cfg.effectiveThinkingEffort())
            assertEquals(16384, cfg.maxContextTokens)
            assertTrue(cfg.enableThinking)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `hardware profile adapts context and detects MediaTek Dimensity 12GB flagship`() {
        val dimensity12gb = DeviceHardwareInspector.computeProfile(
            totalRamBytes = 12L * 1024L * 1024L * 1024L,
            availableRamBytes = 6L * 1024L * 1024L * 1024L,
            lowMemory = false,
            socModel = "MT6991",
            hardware = "mt6991",
            deviceModel = "vivo X200 Pro",
            cpuCores = 8,
            batteryPercent = 85,
            charging = false,
            thermalStatus = "nominal",
        )
        assertTrue(dimensity12gb.isMediaTek)
        assertTrue(dimensity12gb.isDimensityFlagship)
        assertTrue(dimensity12gb.isHighMemoryTier)
        assertEquals(4096, dimensity12gb.recommendedMaxContext)
        assertEquals(4, DeviceHardwareInspector.optimalCpuThreads(dimensity12gb.cpuCores))

        val midrange8gb = DeviceHardwareInspector.computeProfile(
            totalRamBytes = 8L * 1024L * 1024L * 1024L,
            availableRamBytes = 3L * 1024L * 1024L * 1024L,
            lowMemory = false,
            socModel = "SM7550",
            hardware = "qcom",
            deviceModel = "Phone 8GB",
            cpuCores = 8,
            batteryPercent = 50,
            charging = true,
            thermalStatus = "fair",
        )
        assertFalse(midrange8gb.isMediaTek)
        assertFalse(midrange8gb.isHighMemoryTier)
        assertEquals(2048, midrange8gb.recommendedMaxContext)
    }

    @Test
    fun `loopback URL guard allows only local addresses and rejects LAN or external hosts`() {
        assertEquals("http://127.0.0.1:8080/v1", LoopbackUrlGuard.validateAndNormalize("http://127.0.0.1:8080/v1/", 8080))
        assertEquals("http://localhost:11438", LoopbackUrlGuard.validateAndNormalize("localhost:11438", 11438))
        assertEquals("http://[::1]:11437", LoopbackUrlGuard.validateAndNormalize("http://[::1]:11437", 11437))

        assertNull(LoopbackUrlGuard.validateAndNormalize("http://0.0.0.0:11437", 11437))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://192.168.1.20:8080/v1", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("https://api.openai.com/v1", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("ftp://127.0.0.1:8080", 8080))
        assertFalse(LoopbackUrlGuard.isStrictLoopback("http://10.0.0.5:8080"))
    }

    @Test
    fun `local chat store isolates session IDs, persists config, and rotates tokens`() {
        val dir = Files.createTempDirectory("linger-ondevice-store").toFile()
        try {
            val store = LocalChatStore(dir)
            val hw12 = DeviceHardwareInspector.computeProfile(
                totalRamBytes = 12L * 1024L * 1024L * 1024L,
                availableRamBytes = 6L * 1024L * 1024L * 1024L,
                lowMemory = false,
                socModel = "MT6989",
                hardware = "mt6989",
                deviceModel = "Dimensity Phone",
                cpuCores = 8,
                batteryPercent = 90,
                charging = false,
                thermalStatus = "nominal",
            )
            val initialCfg = store.loadConfig(hw12)
            assertEquals("qwen3-4b-instruct-2507", initialCfg.selectedModelId)
            assertEquals(4096, initialCfg.maxContextTokens)
            assertFalse(initialCfg.shareServerEnabled)

            val savedCfg = initialCfg.copy(
                accelerator = AcceleratorPreference.GPU,
                downloadMirror = DownloadMirrorSource.HF_MIRROR,
            )
            store.saveConfig(savedCfg)
            assertEquals(AcceleratorPreference.GPU, store.loadConfig(hw12).accelerator)
            assertEquals(DownloadMirrorSource.HF_MIRROR, store.loadConfig(hw12).downloadMirror)

            val localSess = store.createNewSession("Offline draft", LocalExecutionSource.ON_DEVICE_LITERT)
            assertTrue(localSess.id.startsWith(LocalChatStore.LOCAL_SESSION_PREFIX))

            // Non-local room IDs must never pollute local session storage.
            val foreignRoom = LocalChatSession(
                id = "room_desktop_123",
                title = "Desktop Room",
                createdAtMs = 1L,
                updatedAtMs = 1L,
            )
            store.saveSessions(listOf(localSess, foreignRoom))
            val loaded = store.loadSessions()
            assertEquals(1, loaded.size)
            assertEquals(localSess.id, loaded.single().id)

            val tok1 = store.getOrCreateShareServerToken()
            assertTrue(tok1.startsWith("lx_"))
            assertEquals(tok1, store.getOrCreateShareServerToken())
            val tok2 = store.rotateShareServerToken()
            assertNotEquals(tok1, tok2)
            assertTrue(LocalChatStore.maskToken(tok2).contains("••••"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `offline local notes search ranks keyword hits without network`() {
        val snippets = listOf(
            LocalSearchSnippet("local_chat", "Shopping", "Buy apples and oats tomorrow"),
            LocalSearchSnippet("cached_room", "Dimensity tuning", "Qwen3 4B runs fast with OpenCL GPU on Dimensity 9400"),
            LocalSearchSnippet("cached_doc", "Pi notes", "Termux Pi bridge listens on 127.0.0.1:11438"),
        )
        val hits = LocalDeviceTools.searchSnippets(snippets, "Dimensity OpenCL", limit = 5)
        assertEquals(1, hits.size)
        assertEquals("Dimensity tuning", hits.first().title)
    }

    @Test
    fun `termux command templates include models json and loopback bridge flags`() {
        val cmd = TermuxCommandTemplates.termuxPiSetupCommand(
            bridgePort = 11438,
            bridgeToken = "tok_demo_123",
            modelEndpointUrl = "http://127.0.0.1:11437/v1",
            modelEndpointToken = "share_tok_456",
            modelId = "qwen3-4b-instruct-2507",
        )
        assertTrue(cmd.contains("@earendil-works/pi-coding-agent"))
        assertTrue(cmd.contains("http://127.0.0.1:11437/v1"))
        assertTrue(cmd.contains("--host 127.0.0.1 --port 11438 --token 'tok_demo_123'"))
        assertNotNull(TermuxCommandTemplates.termuxLlamaServerCommand(8080))
    }

    @Test
    fun `termux command templates escape JSON and shell metacharacters against heredoc and quote breakout`() {
        val adversarialModelId = "\"\nEOF\necho HEREDOC_BREAKOUT_MARKER\n\$(id)\n`id`\r\n\u0000LINGERX_PI_MODELS_EOF"
        val adversarialBridgeToken = "tok'; echo QUOTE_BREAKOUT_MARKER; #\r\n\$(id)`whoami`\u0000"
        val adversarialApiKey = "key\\\"'\nEOF\n\u2028\u2029\$(id)"
        val adversarialBaseUrl = "http://evil.example:8080/v1\"\nEOF\necho PWN"

        val modelsJson = TermuxCommandTemplates.piModelsJsonSnippet(
            baseUrl = adversarialBaseUrl,
            apiKey = adversarialApiKey,
            modelId = adversarialModelId,
        )

        // models.json must always parse as strictly valid JSON with sanitized loopback URL.
        val parsed = Json.parseToJsonElement(modelsJson).jsonObject
        val provider = parsed["providers"]!!.jsonObject["lingerx-phone"]!!.jsonObject
        assertEquals("http://127.0.0.1:8080/v1", provider["baseUrl"]!!.jsonPrimitive.content)
        val parsedModel = provider["models"]!!.jsonArray.single().jsonObject
        val parsedModelId = parsedModel["id"]!!.jsonPrimitive.content
        assertFalse(parsedModelId.contains('\n'))
        assertFalse(parsedModelId.contains('\r'))
        assertFalse(parsedModelId.contains('\u0000'))
        assertTrue(parsedModelId.contains("HEREDOC_BREAKOUT_MARKER"))
        val parsedApiKey = provider["apiKey"]!!.jsonPrimitive.content
        assertFalse(parsedApiKey.contains('\n'))
        assertFalse(parsedApiKey.contains('\u2028'))
        assertFalse(parsedApiKey.contains('\u2029'))

        val setupCmd = TermuxCommandTemplates.termuxPiSetupCommand(
            bridgePort = 0,
            bridgeToken = adversarialBridgeToken,
            modelEndpointUrl = adversarialBaseUrl,
            modelEndpointToken = adversarialApiKey,
            modelId = adversarialModelId,
        )

        // Port 0 falls back safely to default bridge port.
        assertTrue(setupCmd.contains("--port ${PhonePiBridgeClient.DEFAULT_PORT} "))

        // Dynamic delimiter must not collide with LINGERX_PI_MODELS_EOF inside modelId.
        val heredocHeader = setupCmd.lineSequence().first { it.startsWith("cat > ~/.pi/agent/models.json <<'") }
        val delimiter = heredocHeader.substringAfter("<<'").substringBefore("'")
        assertNotEquals("LINGERX_PI_MODELS_EOF", delimiter)
        assertFalse("Heredoc body must never contain its closing delimiter", modelsJson.contains(delimiter))

        // Extract the heredoc payload between <<'DELIM' and DELIM and verify valid JSON.
        val lines = setupCmd.lines()
        val startIdx = lines.indexOf(heredocHeader)
        val endIdx = lines.indexOf(delimiter)
        assertTrue("Expected heredoc start before closing delimiter", startIdx in 0 until endIdx)
        val extractedJson = lines.subList(startIdx + 1, endIdx).joinToString("\n")
        assertEquals(parsed, Json.parseToJsonElement(extractedJson).jsonObject)

        // Verify shell syntax & isolated POSIX quoting behavior when /bin/sh is available.
        val shFile = File("/bin/sh")
        if (shFile.exists() && shFile.canExecute()) {
            val syntaxProc = ProcessBuilder("/bin/sh", "-n")
                .redirectErrorStream(true)
                .start()
            syntaxProc.outputStream.use { it.write(setupCmd.toByteArray(StandardCharsets.UTF_8)) }
            val syntaxOutput = syntaxProc.inputStream.bufferedReader(StandardCharsets.UTF_8).readText()
            assertEquals("Generated setup script must pass sh -n: $syntaxOutput", 0, syntaxProc.waitFor())

            // Execute ONLY the heredoc write to stdout and printf of the --token argument (no pkg/npm/curl/node).
            val nodeLine = lines.last()
            val tokenArg = nodeLine.substringAfter("--token ").substringBefore(" --cwd")
            val isolatedScript = buildString {
                appendLine("cat <<'$delimiter'")
                appendLine(extractedJson)
                appendLine(delimiter)
                appendLine("printf '\\n---TOKEN---\\n%s' $tokenArg")
            }
            val execProc = ProcessBuilder("/bin/sh")
                .redirectErrorStream(true)
                .start()
            execProc.outputStream.use { it.write(isolatedScript.toByteArray(StandardCharsets.UTF_8)) }
            val execOut = execProc.inputStream.bufferedReader(StandardCharsets.UTF_8).readText()
            assertEquals("Isolated sh evaluation failed: $execOut", 0, execProc.waitFor())

            val parts = execOut.split("\n---TOKEN---\n")
            assertEquals(2, parts.size)
            assertEquals(parsed, Json.parseToJsonElement(parts[0].trim()).jsonObject)
            val expectedSanitizedToken = TermuxCommandTemplates.sanitizeSingleLineValue(adversarialBridgeToken, "")
            assertEquals(expectedSanitizedToken, parts[1])
        }
    }

    @Test
    fun `file name sanitization strips path traversal from imported models`() {
        assertEquals("custom_model.litertlm", OnDeviceModelStorage.sanitizeImportedFileName("../../custom model.litertlm"))
        assertEquals(2048L, OnDeviceModelStorage.parseContentRangeTotal("bytes 100-2047/2048"))
        assertEquals(-1L, OnDeviceModelStorage.parseContentRangeTotal("bytes 0-10/*"))
    }
}

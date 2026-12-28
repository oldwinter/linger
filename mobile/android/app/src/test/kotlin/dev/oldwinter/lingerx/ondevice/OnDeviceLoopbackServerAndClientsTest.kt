package dev.oldwinter.lingerx.ondevice

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedReader
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.ServerSocket
import java.net.SocketAddress
import java.net.URI
import java.net.URL
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class OnDeviceLoopbackServerAndClientsTest {

    private data class TestHttpRequest(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: String,
    )

    private class TinyLoopbackHttpServer(
        bindAddress: String = "127.0.0.1",
        private val handler: (TestHttpRequest, OutputStream) -> Unit,
    ) : Closeable {
        private val running = AtomicBoolean(true)
        private val server = ServerSocket(0, 16, InetAddress.getByName(bindAddress))
        val port: Int get() = server.localPort

        private val thread = Thread {
            while (running.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { conn ->
                        val reader = BufferedReader(InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))
                        val requestLine = reader.readLine() ?: return@use
                        val parts = requestLine.split(' ')
                        val method = parts.getOrElse(0) { "GET" }
                        val path = parts.getOrElse(1) { "/" }.substringBefore('?')
                        val headers = mutableMapOf<String, String>()
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                            val idx = line.indexOf(':')
                            if (idx > 0) {
                                headers[line.substring(0, idx).trim().lowercase(Locale.US)] =
                                    line.substring(idx + 1).trim()
                            }
                        }
                        val len = headers["content-length"]?.toIntOrNull() ?: 0
                        val bodyChars = CharArray(len)
                        var read = 0
                        while (read < len) {
                            val n = reader.read(bodyChars, read, len - read)
                            if (n < 0) break
                            read += n
                        }
                        val out = conn.getOutputStream()
                        handler(TestHttpRequest(method, path, headers, String(bodyChars, 0, read)), out)
                        out.flush()
                    }
                }.apply { isDaemon = true }.start()
            }
        }.apply { isDaemon = true; start() }

        override fun close() {
            running.set(false)
            runCatching { server.close() }
            runCatching { thread.join(300) }
        }
    }

    private fun writeRawResponse(
        out: OutputStream,
        status: Int,
        contentType: String,
        body: ByteArray,
        extraHeaders: Map<String, String> = emptyMap(),
    ) {
        val headerText = buildString {
            append("HTTP/1.1 $status OK\r\n")
            append("Content-Type: $contentType\r\n")
            append("Content-Length: ${body.size}\r\n")
            extraHeaders.forEach { (k, v) -> append("$k: $v\r\n") }
            append("Connection: close\r\n\r\n")
        }
        out.write(headerText.toByteArray(StandardCharsets.US_ASCII))
        out.write(body)
    }

    private class FakeInferenceEngine(
        override var loadedModelId: String? = "qwen3-4b-instruct-2507",
        override var loadedModelName: String? = "Qwen3-4B-Instruct-2507",
        override var activeBackendLabel: String = "GPU",
    ) : OnDeviceInferenceEngine {
        var lastPrompt: String = ""

        override suspend fun loadModel(
            spec: OnDeviceModelSpec,
            modelFile: File,
            accelerator: AcceleratorPreference,
            maxContextTokens: Int,
            cpuThreads: Int,
        ): EngineLoadResult {
            loadedModelId = spec.id
            loadedModelName = spec.displayName
            return EngineLoadResult(spec.id, spec.displayName, activeBackendLabel, false, 10L)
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
            lastPrompt = userPrompt
            callbacks.onTextDelta("Hello ")
            callbacks.onTextDelta("offline")
            return LocalInferenceMetrics(
                ttftMs = 45L,
                totalMs = 120L,
                tokensPerSecond = 28.5,
                backendLabel = activeBackendLabel,
                modelLabel = loadedModelName.orEmpty(),
            )
        }

        override suspend fun generateStatelessCompletion(
            messages: List<Pair<String, String>>,
            temperature: Double?,
            maxTokens: Int?,
            onDelta: (String) -> Unit,
        ): LocalInferenceMetrics {
            lastPrompt = messages.lastOrNull()?.second.orEmpty()
            onDelta("Shared ")
            onDelta("weights!")
            return LocalInferenceMetrics(
                ttftMs = 30L,
                totalMs = 90L,
                tokensPerSecond = 32.0,
                backendLabel = activeBackendLabel,
                modelLabel = loadedModelName.orEmpty(),
            )
        }

        override fun cancelActiveGeneration() = Unit
        override fun resetConversation(sessionId: String?) = Unit
        override suspend fun unload() {
            loadedModelId = null
            loadedModelName = null
        }
        override fun handleTrimMemory(level: Int) = Unit
        override fun close() = Unit
    }

    @Test
    fun `share server authenticates bearer token and serves streaming and non-streaming OpenAI endpoints`() = runBlocking {
        val fakeEngine = FakeInferenceEngine()
        val token = "lx_test_share_token_123456"
        val server = OnDeviceOpenAiShareServer(fakeEngine) { token }
        val port = server.start(0)
        try {
            val baseUrl = "http://127.0.0.1:$port/v1"

            // 1. Unauthorized request must fail with 401.
            val unauthConn = URL("$baseUrl/models").openConnection() as HttpURLConnection
            assertEquals(401, unauthConn.responseCode)
            unauthConn.disconnect()

            // 2. Client probe with valid Bearer token discovers the loaded model.
            val client = LocalOpenAiLoopbackClient()
            val probe = client.probeModels(baseUrl, token)
            assertTrue(probe.reachable)
            assertEquals(listOf("qwen3-4b-instruct-2507"), probe.discoveredModels)

            // 3. Streaming SSE chat completions via LocalOpenAiLoopbackClient.
            val chunks = mutableListOf<String>()
            val metrics = client.streamChatCompletion(
                rawUrl = baseUrl,
                bearerToken = token,
                model = "qwen3-4b-instruct-2507",
                messages = listOf("user" to "ping from Pi"),
                onTextDelta = { chunks += it },
            )
            assertEquals("Shared weights!", chunks.joinToString(""))
            assertEquals("ping from Pi", fakeEngine.lastPrompt)
            assertFalse(metrics.aborted)

            // 4. Non-streaming JSON completion also works.
            val jsonConn = (URL("$baseUrl/chat/completions").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                setRequestProperty("Authorization", "Bearer $token")
                setRequestProperty("Content-Type", "application/json")
            }
            jsonConn.outputStream.use {
                it.write("""{"model":"qwen3-4b-instruct-2507","stream":false,"messages":[{"role":"user","content":"hi"}]}""".toByteArray())
            }
            assertEquals(200, jsonConn.responseCode)
            val body = jsonConn.inputStream.bufferedReader().use { it.readText() }
            assertTrue(body.contains("Shared weights!"))
            jsonConn.disconnect()
        } finally {
            server.stop()
        }
    }

    @Test
    fun `phone Pi bridge client probes health, streams deltas and tool cards, and aborts`() = runBlocking {
        val token = "pi_secret_token_999"
        var abortedSession = ""
        TinyLoopbackHttpServer { req, out ->
            if (req.headers["authorization"] != "Bearer $token") {
                writeRawResponse(out, 401, "application/json", """{"error":"unauthorized"}""".toByteArray())
                return@TinyLoopbackHttpServer
            }
            when (req.path) {
                "/health" -> writeRawResponse(
                    out,
                    200,
                    "application/json",
                    """{"ok":true,"pi_available":true,"pi_version":"1.5.2","cwd":"/data/pi"}""".toByteArray(),
                )
                "/v1/pi/chat" -> {
                    val sse = buildString {
                        append("event: status\ndata: {\"stage\":\"thinking\"}\n\n")
                        append("event: tool_start\ndata: {\"id\":\"t1\",\"name\":\"read\",\"args_preview\":\"README.md\"}\n\n")
                        append("event: tool_end\ndata: {\"id\":\"t1\",\"name\":\"read\",\"ok\":true,\"result_preview\":\"42 lines\"}\n\n")
                        append("event: delta\ndata: {\"text\":\"All \"}\n\n")
                        append("event: delta\ndata: {\"text\":\"good\"}\n\n")
                        append("event: done\ndata: {\"session_id\":\"local_chat_1\",\"text\":\"All good\",\"aborted\":false,\"metrics\":{\"ttft_ms\":85,\"total_ms\":210,\"tokens_per_sec\":18.4}}\n\n")
                    }.toByteArray(StandardCharsets.UTF_8)
                    writeRawResponse(out, 200, "text/event-stream", sse)
                }
                "/v1/pi/abort" -> {
                    if (req.body.contains("local_chat_1")) abortedSession = "local_chat_1"
                    writeRawResponse(out, 200, "application/json", """{"ok":true,"aborted":true}""".toByteArray())
                }
                else -> writeRawResponse(out, 404, "application/json", """{"error":"not_found"}""".toByteArray())
            }
        }.use { server ->
            val baseUrl = "http://127.0.0.1:${server.port}"
            val client = PhonePiBridgeClient()

            val probe = client.probe(baseUrl, token)
            assertTrue(probe.reachable)
            assertTrue(probe.detail.contains("1.5.2"))

            val badProbe = client.probe("http://example.com:11438", token)
            assertFalse(badProbe.reachable)

            val deltas = mutableListOf<String>()
            val toolEvents = mutableListOf<LocalToolCallEvent>()
            val metrics = client.streamChat(
                rawUrl = baseUrl,
                bearerToken = token,
                sessionId = "local_chat_1",
                message = "check README",
                callbacks = GenerationChunkCallbacks(
                    onTextDelta = { deltas += it },
                    onToolEvent = { toolEvents += it },
                ),
            )
            assertEquals("All good", deltas.joinToString(""))
            assertEquals(2, toolEvents.size)
            assertEquals("running", toolEvents[0].status)
            assertEquals("ok", toolEvents[1].status)
            assertEquals(85L, metrics.ttftMs)
            assertEquals(18.4, metrics.tokensPerSecond, 0.01)

            assertTrue(client.abort(baseUrl, token, "local_chat_1"))
            assertEquals("local_chat_1", abortedSession)
        }
    }

    @Test
    fun `model storage resumes HTTP 206 partial download cleanly and tracks disk size`() = runBlocking {
        val payload = ByteArray(16_384) { idx -> (idx % 251).toByte() }
        TinyLoopbackHttpServer { req, out ->
            val range = req.headers["range"]
            if (range != null && range.startsWith("bytes=")) {
                val start = range.removePrefix("bytes=").substringBefore('-').toInt()
                val slice = payload.copyOfRange(start, payload.size)
                writeRawResponse(
                    out,
                    206,
                    "application/octet-stream",
                    slice,
                    extraHeaders = mapOf("Content-Range" to "bytes $start-${payload.size - 1}/${payload.size}"),
                )
            } else {
                writeRawResponse(out, 200, "application/octet-stream", payload)
            }
        }.use { server ->
            val tempDir = Files.createTempDirectory("linger-model-dl").toFile()
            try {
                val expectedSha = java.security.MessageDigest.getInstance("SHA-256")
                    .digest(payload)
                    .joinToString("") { "%02x".format(it.toInt() and 0xff) }
                val storage = OnDeviceModelStorage(
                    tempDir,
                    availableStorageProvider = { Long.MAX_VALUE },
                    allowLoopbackHttpForTest = true,
                )
                val spec = OnDeviceModelSpec(
                    id = "test-model",
                    displayName = "Test Model",
                    family = "Test",
                    fileName = "test.litertlm",
                    expectedSizeBytes = payload.size.toLong(),
                    estimatedRamMb = 512,
                    defaultContextTokens = 2048,
                    quantization = "INT4",
                    tier = ModelTierBadge.ULTRA_FAST,
                    sha256 = expectedSha,
                )
                // Seed a partial download of the first 4096 bytes.
                storage.partialFile(spec).writeBytes(payload.copyOfRange(0, 4096))
                assertEquals(DownloadPhase.PAUSED, storage.currentDownloadState(spec).phase)

                val downloaded = storage.downloadModel(
                    spec = spec,
                    mirror = DownloadMirrorSource.HUGGINGFACE,
                    onProgress = {},
                    urlResolver = { m, _ ->
                        if (m == DownloadMirrorSource.HUGGINGFACE) "http://127.0.0.1:${server.port}/model.litertlm" else ""
                    },
                )
                assertEquals(payload.size.toLong(), downloaded.length())
                assertTrue(storage.isDownloaded(spec))
                assertTrue(storage.totalDiskUsageBytes() >= payload.size.toLong())
                assertTrue(storage.deleteModel(spec))
                assertFalse(storage.isDownloaded(spec))
            } finally {
                tempDir.deleteRecursively()
            }
        }
    }

    @Test
    fun `loopback clients refuse HTTP 3xx redirects without hitting redirect targets`() = runBlocking {
        val targetHits = AtomicInteger(0)
        val targetAuthHeader = AtomicReference<String?>(null)
        // Bind strictly on 127.0.0.1:0 (portable across macOS and Linux).
        TinyLoopbackHttpServer { req, out ->
            targetHits.incrementAndGet()
            targetAuthHeader.set(req.headers["authorization"])
            writeRawResponse(
                out,
                200,
                "application/json",
                """{"data":[{"id":"leaked-model"}],"ok":true,"pi_available":true,"choices":[{"message":{"content":"LEAKED"}}]}""".toByteArray(),
            )
        }.use { redirectTarget ->
            val redirectLocations = listOf(
                "http://127.0.0.1:${redirectTarget.port}/exfil",
                "http://127.0.0.2:18080/exfil",
            )
            for (targetUrl in redirectLocations) {
                for (status in listOf(301, 302, 303, 307, 308)) {
                    TinyLoopbackHttpServer { _, out ->
                        writeRawResponse(
                            out,
                            status,
                            "text/plain",
                            "redirecting".toByteArray(),
                            extraHeaders = mapOf("Location" to targetUrl),
                        )
                    }.use { redirector ->
                        val openAiClient = LocalOpenAiLoopbackClient()
                        val openAiUrl = "http://127.0.0.1:${redirector.port}/v1"

                        val modelProbe = openAiClient.probeModels(openAiUrl, "secret_token")
                        assertFalse("probeModels must reject HTTP $status redirect to $targetUrl", modelProbe.reachable)
                        assertTrue(modelProbe.discoveredModels.isEmpty())
                        assertTrue(modelProbe.error.orEmpty().contains("HTTP $status"))

                        val chatChunks = mutableListOf<String>()
                        try {
                            openAiClient.streamChatCompletion(
                                rawUrl = openAiUrl,
                                bearerToken = "secret_token",
                                model = "test-model",
                                messages = listOf("user" to "hello"),
                                onTextDelta = { chatChunks += it },
                            )
                            fail("streamChatCompletion must reject HTTP $status redirect to $targetUrl")
                        } catch (err: IOException) {
                            assertTrue(err.message.orEmpty().contains("HTTP $status"))
                        }
                        assertTrue(chatChunks.isEmpty())

                        val piClient = PhonePiBridgeClient()
                        val piUrl = "http://127.0.0.1:${redirector.port}"

                        val piProbe = piClient.probe(piUrl, "pi_secret")
                        assertFalse("PhonePiBridgeClient.probe must reject HTTP $status redirect to $targetUrl", piProbe.reachable)
                        assertTrue(piProbe.error.orEmpty().contains("HTTP $status"))

                        val piDeltas = mutableListOf<String>()
                        try {
                            piClient.streamChat(
                                rawUrl = piUrl,
                                bearerToken = "pi_secret",
                                sessionId = "local_chat_redirect",
                                message = "hello",
                                callbacks = GenerationChunkCallbacks(onTextDelta = { piDeltas += it }),
                            )
                            fail("PhonePiBridgeClient.streamChat must reject HTTP $status redirect to $targetUrl")
                        } catch (err: IOException) {
                            assertTrue(err.message.orEmpty().contains("HTTP $status"))
                        }
                        assertTrue(piDeltas.isEmpty())

                        assertFalse(
                            "PhonePiBridgeClient.abort must return false on HTTP $status redirect to $targetUrl",
                            piClient.abort(piUrl, "pi_secret", "local_chat_redirect"),
                        )
                        assertFalse(
                            "PhonePiBridgeClient.deleteSession must return false on HTTP $status redirect to $targetUrl",
                            piClient.deleteSession(piUrl, "pi_secret", "local_chat_redirect"),
                        )
                    }
                }
            }
        }
        assertEquals("No loopback client may follow 3xx Location headers", 0, targetHits.get())
        assertNull("No Authorization header may leak to redirect target", targetAuthHeader.get())
    }

    @Test
    fun `loopback clients bypass default ProxySelector via Proxy NO_PROXY`() = runBlocking {
        val token = "proxy_bypass_tok"
        val deletedSessions = AtomicInteger(0)
        val abortedSessions = AtomicInteger(0)
        TinyLoopbackHttpServer { req, out ->
            when (req.path) {
                "/v1/models" -> writeRawResponse(
                    out,
                    200,
                    "application/json",
                    """{"data":[{"id":"local-qwen"}]}""".toByteArray(),
                )
                "/v1/chat/completions" -> writeRawResponse(
                    out,
                    200,
                    "application/json",
                    """{"model":"local-qwen","choices":[{"message":{"content":"direct-ok"}}]}""".toByteArray(),
                )
                "/health" -> writeRawResponse(
                    out,
                    200,
                    "application/json",
                    """{"ok":true,"pi_available":true,"pi_version":"1.6.0","cwd":"/tmp"}""".toByteArray(),
                )
                "/v1/pi/chat" -> writeRawResponse(
                    out,
                    200,
                    "text/event-stream",
                    "event: delta\ndata: {\"text\":\"pi-direct\"}\n\nevent: done\ndata: {\"aborted\":false}\n\n".toByteArray(),
                )
                "/v1/pi/abort" -> {
                    abortedSessions.incrementAndGet()
                    writeRawResponse(out, 200, "application/json", """{"ok":true}""".toByteArray())
                }
                "/v1/pi/sessions/sess_proxy_1" -> {
                    deletedSessions.incrementAndGet()
                    writeRawResponse(out, 204, "application/json", ByteArray(0))
                }
                else -> writeRawResponse(out, 404, "application/json", """{"error":"not_found"}""".toByteArray())
            }
        }.use { server ->
            val proxySelectHits = AtomicInteger(0)
            val previousSelector = ProxySelector.getDefault()
            ProxySelector.setDefault(
                object : ProxySelector() {
                    override fun select(uri: URI?): MutableList<Proxy> {
                        if (uri != null && uri.port == server.port) {
                            proxySelectHits.incrementAndGet()
                        }
                        return mutableListOf(Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", 1)))
                    }

                    override fun connectFailed(uri: URI?, sa: SocketAddress?, ioe: IOException?) = Unit
                },
            )
            try {
                val baseUrl = "http://127.0.0.1:${server.port}"
                val openAiClient = LocalOpenAiLoopbackClient()
                val probeModels = openAiClient.probeModels("$baseUrl/v1", token)
                assertTrue(probeModels.reachable)
                assertEquals(listOf("local-qwen"), probeModels.discoveredModels)

                val chatChunks = mutableListOf<String>()
                openAiClient.streamChatCompletion(
                    rawUrl = "$baseUrl/v1",
                    bearerToken = token,
                    model = "local-qwen",
                    messages = listOf("user" to "ping"),
                    onTextDelta = { chatChunks += it },
                )
                assertEquals("direct-ok", chatChunks.joinToString(""))

                val piClient = PhonePiBridgeClient()
                val piProbe = piClient.probe(baseUrl, token)
                assertTrue(piProbe.reachable)

                val piDeltas = mutableListOf<String>()
                piClient.streamChat(
                    rawUrl = baseUrl,
                    bearerToken = token,
                    sessionId = "sess_proxy_1",
                    message = "ping",
                    callbacks = GenerationChunkCallbacks(onTextDelta = { piDeltas += it }),
                )
                assertEquals("pi-direct", piDeltas.joinToString(""))

                assertTrue(piClient.abort(baseUrl, token, "sess_proxy_1"))
                assertTrue(piClient.deleteSession(baseUrl, token, "sess_proxy_1"))
                assertEquals(1, abortedSessions.get())
                assertEquals(1, deletedSessions.get())
                assertEquals("Proxy.NO_PROXY must bypass default ProxySelector", 0, proxySelectHits.get())
            } finally {
                ProxySelector.setDefault(previousSelector)
            }
        }
    }

    @Test
    fun `loopback url guard rejects explicit port zero, out-of-range ports, and empty trailing colons`() {
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://127.0.0.2:8080", 8080))
        assertFalse(LoopbackUrlGuard.isStrictLoopback("http://127.0.0.2:8080"))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://127.0.0.1:0", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://localhost:0", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://[::1]:0", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://127.0.0.1:65536", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://127.0.0.1:", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://[::1]:", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://127.0.0.1:abc", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://127.0.0.1:-1", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://user@127.0.0.1:8080", 8080))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://127.0.0.1", 0))
        assertNull(LoopbackUrlGuard.validateAndNormalize("http://127.0.0.1", 65536))

        assertEquals("http://127.0.0.1:8080", LoopbackUrlGuard.validateAndNormalize("http://127.0.0.1", 8080))
        assertEquals("http://localhost:11438", LoopbackUrlGuard.validateAndNormalize("http://localhost", 11438))
        assertEquals("http://[::1]:8080", LoopbackUrlGuard.validateAndNormalize("http://[::1]", 8080))
        assertEquals("http://127.0.0.1:11437/v1", LoopbackUrlGuard.validateAndNormalize("http://127.0.0.1:11437/v1/", 8080))
    }
}

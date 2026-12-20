package dev.oldwinter.lingerx.ondevice

import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Optional in-app loopback OpenAI-compatible HTTP server (OFF by default).
 *
 * Security & memory invariants:
 * - Strictly binds to `127.0.0.1` only (non-loopback bind is impossible by construction).
 * - Drops any accepted socket whose remote address is not loopback.
 * - Enforces constant-time Bearer token auth on every endpoint.
 * - Serves `/v1/models` and `/v1/chat/completions` (both SSE streaming and JSON) directly
 *   from LingerX's single loaded [OnDeviceInferenceEngine] so Termux Pi Agent can reuse
 *   the already-loaded model weights without double-loading OOM on 12 GB phones.
 */
class OnDeviceOpenAiShareServer(
    private val engine: OnDeviceInferenceEngine,
    private val tokenProvider: () -> String,
) : Closeable {

    private val json = Json { ignoreUnknownKeys = true }
    private val running = AtomicBoolean(false)
    private val inferenceMutex = Mutex()

    @Volatile
    private var serverSocket: ServerSocket? = null

    @Volatile
    private var acceptThread: Thread? = null

    @Volatile
    private var workers: ExecutorService? = null

    val isRunning: Boolean
        get() = running.get()

    val listeningPort: Int
        get() = serverSocket?.localPort ?: 0

    val baseUrl: String
        get() = listeningPort.takeIf { it > 0 }?.let { "http://127.0.0.1:$it/v1" }.orEmpty()

    @Synchronized
    fun start(port: Int = DEFAULT_PORT): Int {
        if (running.get()) return listeningPort
        require(port == 0 || port in 1024..65535) { "Port must be 0 or in 1024..65535" }
        val token = tokenProvider().trim()
        require(token.length >= 12) { "Share server requires a random Bearer token" }

        val loopback = InetAddress.getByName("127.0.0.1")
        val sock = ServerSocket(port, 16, loopback)
        val pool = Executors.newFixedThreadPool(4) { r ->
            Thread(r, "linger-ondevice-share").apply { isDaemon = true }
        }
        serverSocket = sock
        workers = pool
        running.set(true)

        val acceptor = Thread({ acceptLoop(sock, pool) }, "linger-ondevice-share-accept").apply {
            isDaemon = true
        }
        acceptThread = acceptor
        acceptor.start()
        return sock.localPort
    }

    @Synchronized
    fun stop() {
        if (!running.getAndSet(false)) return
        runCatching { serverSocket?.close() }
        serverSocket = null

        val acceptor = acceptThread
        acceptThread = null
        if (acceptor != null && acceptor != Thread.currentThread()) {
            runCatching { acceptor.join(400) }
        }

        val pool = workers
        workers = null
        if (pool != null) {
            pool.shutdownNow()
            runCatching { pool.awaitTermination(500, TimeUnit.MILLISECONDS) }
        }
    }

    override fun close() {
        stop()
    }

    private fun acceptLoop(sock: ServerSocket, pool: ExecutorService) {
        while (running.get() && !sock.isClosed) {
            val client = try {
                sock.accept()
            } catch (_: SocketException) {
                break
            } catch (_: Throwable) {
                if (!running.get()) break
                continue
            }
            if (client.inetAddress == null || !client.inetAddress.isLoopbackAddress) {
                runCatching { client.close() }
                continue
            }
            runCatching {
                pool.execute { handleClient(client) }
            }.onFailure {
                runCatching { client.close() }
            }
        }
    }

    private fun handleClient(socket: Socket) {
        socket.use { conn ->
            runCatching { conn.soTimeout = SOCKET_TIMEOUT_MS }
            val input = BufferedInputStream(conn.getInputStream())
            val output = conn.getOutputStream()
            try {
                val req = readHttpRequest(input)
                val expectedToken = tokenProvider().trim()
                val auth = req.headers["authorization"].orEmpty()
                val provided = if (auth.startsWith("Bearer ")) auth.removePrefix("Bearer ").trim() else ""
                if (expectedToken.isEmpty() || !constantTimeEquals(provided, expectedToken)) {
                    writeJson(output, 401, errorJson("unauthorized", "Missing or invalid Bearer token"))
                    return
                }

                when (req.path) {
                    "/v1/health", "/health" -> {
                        if (req.method != "GET") {
                            writeJson(output, 405, errorJson("method_not_allowed", "GET required"))
                            return
                        }
                        val payload = buildJsonObject {
                            put("status", if (engine.loadedModelId != null) "ok" else "no_model_loaded")
                            put("loaded_model", engine.loadedModelId.orEmpty())
                            put("backend", engine.activeBackendLabel)
                        }.toString()
                        writeJson(output, 200, payload)
                    }

                    "/v1/models" -> {
                        if (req.method != "GET") {
                            writeJson(output, 405, errorJson("method_not_allowed", "GET required"))
                            return
                        }
                        val modelId = engine.loadedModelId
                        val payload = buildJsonObject {
                            put("object", "list")
                            put(
                                "data",
                                buildJsonArray {
                                    if (!modelId.isNullOrBlank()) {
                                        add(
                                            buildJsonObject {
                                                put("id", modelId)
                                                put("object", "model")
                                                put("created", System.currentTimeMillis() / 1000L)
                                                put("owned_by", "lingerx-ondevice")
                                            },
                                        )
                                    }
                                },
                            )
                        }.toString()
                        writeJson(output, 200, payload)
                    }

                    "/v1/chat/completions" -> {
                        if (req.method != "POST") {
                            writeJson(output, 405, errorJson("method_not_allowed", "POST required"))
                            return
                        }
                        handleChatCompletions(req.body, output)
                    }

                    else -> writeJson(output, 404, errorJson("not_found", "Unknown endpoint ${req.path}"))
                }
            } catch (e: HttpRejectException) {
                runCatching { writeJson(output, e.status, errorJson(e.code, e.message ?: "Request error")) }
            } catch (_: EOFException) {
                // Client disconnected before sending headers.
            } catch (t: Throwable) {
                runCatching { writeJson(output, 500, errorJson("internal_error", t.message ?: "Internal server error")) }
            }
        }
    }

    private fun handleChatCompletions(bodyBytes: ByteArray, output: OutputStream) {
        val loadedId = engine.loadedModelId
        if (loadedId.isNullOrBlank()) {
            writeJson(output, 503, errorJson("model_not_loaded", "Load an on-device model in LingerX Android first"))
            return
        }

        val root = runCatching {
            json.parseToJsonElement(String(bodyBytes, StandardCharsets.UTF_8)) as? JsonObject
        }.getOrNull() ?: throw HttpRejectException(400, "invalid_json", "Request body must be a JSON object")

        val requestedModel = root["model"]?.jsonPrimitive?.contentOrNull?.trim().takeIf { !it.isNullOrEmpty() } ?: loadedId
        val stream = root["stream"]?.jsonPrimitive?.booleanOrNull == true
        val temperature = root["temperature"]?.jsonPrimitive?.doubleOrNull
        val maxTokens = root["max_tokens"]?.jsonPrimitive?.intOrNull
            ?: root["max_completion_tokens"]?.jsonPrimitive?.intOrNull

        val msgArray = root["messages"] as? JsonArray
            ?: throw HttpRejectException(400, "invalid_request", "messages array is required")
        val messages = msgArray.mapNotNull { el ->
            val obj = el as? JsonObject ?: return@mapNotNull null
            val role = obj["role"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty().ifBlank { "user" }
            val contentEl = obj["content"]
            val text = when (contentEl) {
                is JsonArray -> contentEl.mapNotNull { part ->
                    (part as? JsonObject)?.get("text")?.jsonPrimitive?.contentOrNull
                }.joinToString("\n")
                else -> contentEl?.jsonPrimitive?.contentOrNull.orEmpty()
            }
            if (text.isBlank()) null else role to text
        }
        if (messages.isEmpty()) {
            throw HttpRejectException(400, "invalid_request", "At least one non-empty message is required")
        }

        val completionId = "chatcmpl-${UUID.randomUUID().toString().replace("-", "").take(16)}"
        val created = System.currentTimeMillis() / 1000L

        runBlocking {
            inferenceMutex.withLock {
                if (stream) {
                    val sseHeaders = buildString {
                        append("HTTP/1.1 200 OK\r\n")
                        append("Content-Type: text/event-stream; charset=utf-8\r\n")
                        append("Cache-Control: no-cache, no-store\r\n")
                        append("Connection: close\r\n\r\n")
                    }
                    output.write(sseHeaders.toByteArray(StandardCharsets.US_ASCII))
                    output.flush()

                    // Role prelude chunk
                    writeSseChunk(output, completionId, created, requestedModel, deltaRole = "assistant", deltaContent = null, finishReason = null)

                    engine.generateStatelessCompletion(
                        messages = messages,
                        temperature = temperature,
                        maxTokens = maxTokens,
                        onDelta = { delta ->
                            runCatching {
                                writeSseChunk(output, completionId, created, requestedModel, deltaRole = null, deltaContent = delta, finishReason = null)
                            }
                        },
                    )
                    writeSseChunk(output, completionId, created, requestedModel, deltaRole = null, deltaContent = null, finishReason = "stop")
                    output.write("data: [DONE]\n\n".toByteArray(StandardCharsets.UTF_8))
                    output.flush()
                } else {
                    val sb = StringBuilder()
                    engine.generateStatelessCompletion(
                        messages = messages,
                        temperature = temperature,
                        maxTokens = maxTokens,
                        onDelta = { delta -> sb.append(delta) },
                    )
                    val respJson = buildJsonObject {
                        put("id", completionId)
                        put("object", "chat.completion")
                        put("created", created)
                        put("model", requestedModel)
                        put(
                            "choices",
                            buildJsonArray {
                                add(
                                    buildJsonObject {
                                        put("index", 0)
                                        put(
                                            "message",
                                            buildJsonObject {
                                                put("role", "assistant")
                                                put("content", sb.toString())
                                            },
                                        )
                                        put("finish_reason", "stop")
                                    },
                                )
                            },
                        )
                    }.toString()
                    writeJson(output, 200, respJson)
                }
            }
        }
    }

    private fun writeSseChunk(
        output: OutputStream,
        id: String,
        created: Long,
        model: String,
        deltaRole: String?,
        deltaContent: String?,
        finishReason: String?,
    ) {
        val payload = buildJsonObject {
            put("id", id)
            put("object", "chat.completion.chunk")
            put("created", created)
            put("model", model)
            put(
                "choices",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("index", 0)
                            put(
                                "delta",
                                buildJsonObject {
                                    if (deltaRole != null) put("role", deltaRole)
                                    if (deltaContent != null) put("content", deltaContent)
                                },
                            )
                            if (finishReason != null) {
                                put("finish_reason", finishReason)
                            }
                        },
                    )
                },
            )
        }.toString()
        output.write("data: $payload\n\n".toByteArray(StandardCharsets.UTF_8))
        output.flush()
    }

    private data class RawRequest(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private class HttpRejectException(
        val status: Int,
        val code: String,
        message: String,
    ) : RuntimeException(message)

    private fun readHttpRequest(input: InputStream): RawRequest {
        val headerBuf = ByteArrayOutputStream(1024)
        var state = 0
        while (true) {
            val b = input.read()
            if (b < 0) {
                if (headerBuf.size() == 0) throw EOFException()
                throw HttpRejectException(400, "bad_request", "Incomplete HTTP headers")
            }
            headerBuf.write(b)
            if (headerBuf.size() > MAX_HEADER_BYTES) {
                throw HttpRejectException(431, "headers_too_large", "HTTP headers exceed limit")
            }
            state = when {
                state == 0 && b == '\r'.code -> 1
                state == 1 && b == '\n'.code -> 2
                state == 2 && b == '\r'.code -> 3
                state == 3 && b == '\n'.code -> 4
                b == '\r'.code -> 1
                else -> 0
            }
            if (state == 4) break
        }

        val lines = headerBuf.toString(StandardCharsets.UTF_8.name())
            .removeSuffix("\r\n\r\n")
            .split("\r\n")
        val firstParts = lines.firstOrNull()?.trim().orEmpty().split(' ').filter { it.isNotEmpty() }
        if (firstParts.size < 2) throw HttpRejectException(400, "bad_request", "Malformed request line")

        val method = firstParts[0].uppercase(Locale.US)
        val path = firstParts[1].substringBefore('?')
        val headers = HashMap<String, String>(lines.size)
        for (i in 1 until lines.size) {
            val idx = lines[i].indexOf(':')
            if (idx <= 0) continue
            headers[lines[i].substring(0, idx).trim().lowercase(Locale.US)] =
                lines[i].substring(idx + 1).trim()
        }

        val contentLength = headers["content-length"]?.let { raw ->
            val len = raw.toIntOrNull() ?: throw HttpRejectException(400, "bad_request", "Invalid Content-Length")
            if (len < 0) throw HttpRejectException(400, "bad_request", "Negative Content-Length")
            if (len > MAX_BODY_BYTES) throw HttpRejectException(413, "payload_too_large", "Payload exceeds limit")
            len
        } ?: 0

        val body = ByteArray(contentLength)
        var offset = 0
        while (offset < contentLength) {
            val n = input.read(body, offset, contentLength - offset)
            if (n < 0) throw HttpRejectException(400, "bad_request", "Truncated request body")
            offset += n
        }
        return RawRequest(method, path, headers, body)
    }

    private fun writeJson(output: OutputStream, status: Int, bodyJson: String) {
        val bytes = bodyJson.toByteArray(StandardCharsets.UTF_8)
        val headers = buildString {
            append("HTTP/1.1 ").append(status).append(' ').append(reasonPhrase(status)).append("\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ").append(bytes.size).append("\r\n")
            append("Cache-Control: no-store\r\n")
            append("Connection: close\r\n\r\n")
        }
        output.write(headers.toByteArray(StandardCharsets.US_ASCII))
        output.write(bytes)
        output.flush()
    }

    private fun errorJson(code: String, message: String): String = buildJsonObject {
        put(
            "error",
            buildJsonObject {
                put("code", code)
                put("message", message)
            },
        )
    }.toString()

    companion object {
        const val DEFAULT_PORT = 11437
        private const val MAX_HEADER_BYTES = 16 * 1024
        private const val MAX_BODY_BYTES = 1024 * 1024
        private const val SOCKET_TIMEOUT_MS = 120_000

        private fun constantTimeEquals(a: String, b: String): Boolean {
            val aBytes = a.toByteArray(StandardCharsets.UTF_8)
            val bBytes = b.toByteArray(StandardCharsets.UTF_8)
            return aBytes.isNotEmpty() && MessageDigest.isEqual(aBytes, bBytes)
        }

        private fun reasonPhrase(status: Int): String = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            404 -> "Not Found"
            405 -> "Method Not Allowed"
            413 -> "Payload Too Large"
            431 -> "Request Header Fields Too Large"
            500 -> "Internal Server Error"
            503 -> "Service Unavailable"
            else -> "Error"
        }
    }
}

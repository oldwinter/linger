package dev.oldwinter.lingerx.edge

import org.json.JSONObject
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
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Loopback-only HTTP/1.1 inference bridge server bound strictly to 127.0.0.1.
 *
 * Serves OpenAI-compatible local endpoints consumed by Go `edgemodel.LocalBridgeEngine`:
 * - GET  /v1/health
 * - GET  /v1/models
 * - POST /v1/chat/completions
 * - POST /v1/embeddings
 */
class EdgeLoopbackServer(
    private val backend: EdgeInferenceBackend,
    private val guardrailProvider: GuardrailProvider,
    private val config: Config = Config()
) : Closeable {

    data class Config(
        val port: Int = DEFAULT_PORT,
        val bearerToken: String? = null,
        val maxHeaderBytes: Int = DEFAULT_MAX_HEADER_BYTES,
        val maxBodyBytes: Int = DEFAULT_MAX_BODY_BYTES,
        val socketTimeoutMs: Int = DEFAULT_SOCKET_TIMEOUT_MS,
        val workerThreads: Int = 4,
        val rejectInferenceWhenThrottled: Boolean = false
    ) {
        val normalizedBearerToken: String?
            get() = bearerToken?.trim()?.takeIf { it.isNotEmpty() }
    }

    private val running = AtomicBoolean(false)
    @Volatile
    private var serverSocket: ServerSocket? = null
    @Volatile
    private var acceptThread: Thread? = null
    @Volatile
    private var workers: ExecutorService? = null

    val listeningPort: Int
        get() = serverSocket?.localPort ?: 0

    val baseUrl: String?
        get() = listeningPort.takeIf { it > 0 }?.let { "http://127.0.0.1:$it" }

    val isRunning: Boolean
        get() = running.get()

    /**
     * Binds strictly to 127.0.0.1 and begins serving loopback HTTP requests.
     * Returns the bound local TCP port (useful when config.port == 0).
     */
    @Synchronized
    fun start(): Int {
        if (running.get()) {
            return listeningPort
        }
        val loopback = InetAddress.getByName("127.0.0.1")
        val sock = ServerSocket(config.port, 16, loopback)
        val pool = Executors.newFixedThreadPool(config.workerThreads.coerceIn(1, 8)) { r ->
            Thread(r, "linger-edge-worker").apply { isDaemon = true }
        }
        serverSocket = sock
        workers = pool
        running.set(true)

        val acceptor = Thread({ acceptLoop(sock, pool) }, "linger-edge-accept").apply {
            isDaemon = true
        }
        acceptThread = acceptor
        acceptor.start()
        return sock.localPort
    }

    /**
     * Closes the loopback listener socket and shuts down worker threads cleanly.
     */
    @Synchronized
    fun stop() {
        if (!running.getAndSet(false)) {
            return
        }
        runCatching { serverSocket?.close() }
        serverSocket = null

        val acceptor = acceptThread
        acceptThread = null
        if (acceptor != null && acceptor != Thread.currentThread()) {
            runCatching { acceptor.join(500) }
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
            runCatching { conn.soTimeout = config.socketTimeoutMs }
            val input = BufferedInputStream(conn.getInputStream())
            val output = conn.getOutputStream()
            try {
                val request = readHttpRequest(input)
                val response = dispatch(request)
                writeHttpResponse(output, response.status, response.bodyJson)
            } catch (e: EdgeBridgeException) {
                runCatching { writeHttpResponse(output, e.httpStatus, e.toErrorJson().toString()) }
            } catch (_: EOFException) {
                // Client closed connection before sending a request.
            } catch (t: Throwable) {
                val err = EdgeBridgeException(500, "internal_error", t.message ?: "unexpected server error")
                runCatching { writeHttpResponse(output, err.httpStatus, err.toErrorJson().toString()) }
            }
        }
    }

    private data class RawHttpRequest(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: ByteArray
    )

    private data class RawHttpResponse(
        val status: Int,
        val bodyJson: String
    )

    private fun readHttpRequest(input: InputStream): RawHttpRequest {
        val headerBuf = ByteArrayOutputStream(1024)
        var state = 0
        while (true) {
            val b = input.read()
            if (b < 0) {
                if (headerBuf.size() == 0) {
                    throw EOFException()
                }
                throw EdgeBridgeException(400, "bad_request", "Incomplete HTTP headers")
            }
            headerBuf.write(b)
            if (headerBuf.size() > config.maxHeaderBytes) {
                throw EdgeBridgeException(431, "headers_too_large", "HTTP headers exceed limit")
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

        val rawHeader = headerBuf.toString(StandardCharsets.UTF_8.name())
            .removeSuffix("\r\n\r\n")
        val lines = rawHeader.split("\r\n")
        val requestLine = lines.firstOrNull()?.trim().orEmpty()
        val parts = requestLine.split(' ').filter { it.isNotEmpty() }
        if (parts.size < 2) {
            throw EdgeBridgeException(400, "bad_request", "Malformed HTTP request line")
        }
        val method = parts[0].uppercase(Locale.US)
        val rawTarget = parts[1]
        val path = rawTarget.substringBefore('?')

        val headers = HashMap<String, String>(lines.size)
        for (i in 1 until lines.size) {
            val line = lines[i]
            val colon = line.indexOf(':')
            if (colon <= 0) continue
            val key = line.substring(0, colon).trim().lowercase(Locale.US)
            val value = line.substring(colon + 1).trim()
            headers[key] = value
        }

        val contentLength = headers["content-length"]?.let { rawLen ->
            val parsed = rawLen.toIntOrNull()
                ?: throw EdgeBridgeException(400, "bad_request", "Invalid Content-Length header")
            if (parsed < 0) {
                throw EdgeBridgeException(400, "bad_request", "Negative Content-Length header")
            }
            if (parsed > config.maxBodyBytes) {
                throw EdgeBridgeException(413, "payload_too_large", "Request body exceeds ${config.maxBodyBytes} bytes")
            }
            parsed
        } ?: 0

        val body = ByteArray(contentLength)
        var offset = 0
        while (offset < contentLength) {
            val read = input.read(body, offset, contentLength - offset)
            if (read < 0) {
                throw EdgeBridgeException(400, "bad_request", "Truncated HTTP request body")
            }
            offset += read
        }

        return RawHttpRequest(method = method, path = path, headers = headers, body = body)
    }

    private fun dispatch(request: RawHttpRequest): RawHttpResponse {
        val expectedToken = config.normalizedBearerToken
        if (expectedToken != null) {
            val auth = request.headers["authorization"].orEmpty()
            val provided = if (auth.startsWith("Bearer ")) auth.removePrefix("Bearer ") else ""
            if (!constantTimeEquals(provided, expectedToken)) {
                throw EdgeBridgeException(401, "unauthorized", "Missing or invalid Bearer token")
            }
        }

        return when (request.path) {
            "/v1/health" -> {
                if (request.method != "GET") {
                    throw EdgeBridgeException(405, "method_not_allowed", "GET required for /v1/health")
                }
                val snap = guardrailProvider.currentSnapshot()
                val health = BridgeHealthResponse(
                    status = snap.healthStatus,
                    backend = backend.backendId,
                    thermalState = snap.thermalState,
                    batterySafe = snap.batterySafe,
                    memoryLimitMb = snap.memoryLimitMb,
                    loadedModels = backend.loadedModelIds()
                )
                RawHttpResponse(200, health.toJson().toString())
            }

            "/v1/models" -> {
                if (request.method != "GET") {
                    throw EdgeBridgeException(405, "method_not_allowed", "GET required for /v1/models")
                }
                val models = BridgeModelsResponse(
                    backend = backend.backendId,
                    data = backend.availableModels()
                )
                RawHttpResponse(200, models.toJson().toString())
            }

            "/v1/chat/completions" -> {
                if (request.method != "POST") {
                    throw EdgeBridgeException(405, "method_not_allowed", "POST required for /v1/chat/completions")
                }
                enforceThermalGuardrailIfConfigured()
                val bodyObj = parseJsonBody(request.body)
                val chatReq = ChatCompletionRequest.fromJson(bodyObj)
                val resp = backend.chatCompletion(chatReq)
                RawHttpResponse(200, resp.toJson().toString())
            }

            "/v1/embeddings" -> {
                if (request.method != "POST") {
                    throw EdgeBridgeException(405, "method_not_allowed", "POST required for /v1/embeddings")
                }
                enforceThermalGuardrailIfConfigured()
                val bodyObj = parseJsonBody(request.body)
                val embedReq = EmbeddingRequest.fromJson(bodyObj)
                val resp = backend.embed(embedReq)
                RawHttpResponse(200, resp.toJson().toString())
            }

            else -> throw EdgeBridgeException(404, "not_found", "Unknown endpoint ${request.path}")
        }
    }

    private fun enforceThermalGuardrailIfConfigured() {
        if (!config.rejectInferenceWhenThrottled) return
        val snap = guardrailProvider.currentSnapshot()
        if (snap.isThrottled) {
            throw EdgeBridgeException(
                503,
                "thermal_throttled",
                "Device thermal state (${snap.thermalState.wireValue}) throttled local inference"
            )
        }
    }

    private fun parseJsonBody(body: ByteArray): JSONObject {
        val text = String(body, StandardCharsets.UTF_8).trim()
        if (text.isEmpty()) {
            throw EdgeBridgeException(400, "invalid_request", "JSON request body is required")
        }
        return try {
            JSONObject(text)
        } catch (t: Throwable) {
            throw EdgeBridgeException(400, "invalid_request", "Invalid JSON payload: ${t.message}", t)
        }
    }

    private fun writeHttpResponse(output: OutputStream, status: Int, bodyJson: String) {
        val bodyBytes = bodyJson.toByteArray(StandardCharsets.UTF_8)
        val headers = buildString {
            append("HTTP/1.1 ").append(status).append(' ').append(reasonPhrase(status)).append("\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ").append(bodyBytes.size).append("\r\n")
            append("Cache-Control: no-store\r\n")
            append("X-Linger-Edge-Backend: ").append(backend.backendId).append("\r\n")
            append("Connection: close\r\n")
            append("\r\n")
        }
        output.write(headers.toByteArray(StandardCharsets.US_ASCII))
        output.write(bodyBytes)
        output.flush()
    }

    companion object {
        const val DEFAULT_PORT: Int = 11437
        const val DEFAULT_MAX_HEADER_BYTES: Int = 16 * 1024
        const val DEFAULT_MAX_BODY_BYTES: Int = 1024 * 1024
        const val DEFAULT_SOCKET_TIMEOUT_MS: Int = 4000

        private fun constantTimeEquals(a: String, b: String): Boolean {
            val aBytes = a.toByteArray(StandardCharsets.UTF_8)
            val bBytes = b.toByteArray(StandardCharsets.UTF_8)
            return MessageDigest.isEqual(aBytes, bBytes)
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
            501 -> "Not Implemented"
            503 -> "Service Unavailable"
            else -> "Error"
        }
    }
}

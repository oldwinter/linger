package dev.oldwinter.lingerx.ondevice

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URLEncoder

/**
 * Strict loopback HTTP/SSE client for `mobile/scripts/android-pi-bridge.mjs`
 * running inside Termux on the same Android phone.
 */
class PhonePiBridgeClient {
    private val json = Json { ignoreUnknownKeys = true }

    private fun isRedirectStatus(code: Int): Boolean = code in 300..399

    private fun redirectRejectedMessage(code: Int): String =
        "Loopback redirects are disallowed (HTTP $code)"

    fun normalizeBaseUrl(rawUrl: String): String =
        LoopbackUrlGuard.validateAndNormalize(rawUrl, DEFAULT_PORT)
            ?: throw IllegalArgumentException("Phone Pi bridge URL must point to loopback (127.0.0.1 or localhost)")

    suspend fun probe(rawUrl: String, bearerToken: String): ProbeStatus = withContext(Dispatchers.IO) {
        val base = runCatching { normalizeBaseUrl(rawUrl) }.getOrElse { err ->
            return@withContext ProbeStatus(
                probing = false,
                reachable = false,
                error = err.message ?: "Invalid loopback URL",
            )
        }
        val startedMs = System.currentTimeMillis()
        var conn: HttpURLConnection? = null
        try {
            conn = LoopbackUrlGuard.openLoopbackConnection(
                url = "$base/health",
                connectTimeoutMs = PROBE_TIMEOUT_MS,
                readTimeoutMs = PROBE_TIMEOUT_MS,
            ).apply {
                requestMethod = "GET"
                setRequestProperty("Accept", "application/json")
                if (bearerToken.isNotBlank()) {
                    setRequestProperty("Authorization", "Bearer ${bearerToken.trim()}")
                }
            }
            val code = conn.responseCode
            val latency = (System.currentTimeMillis() - startedMs).coerceAtLeast(1L)
            if (isRedirectStatus(code)) {
                return@withContext ProbeStatus(
                    probing = false,
                    reachable = false,
                    latencyMs = latency,
                    error = redirectRejectedMessage(code),
                )
            }
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (code !in 200..299) {
                return@withContext ProbeStatus(
                    probing = false,
                    reachable = false,
                    latencyMs = latency,
                    error = if (code == 401) "Invalid Bearer token (HTTP 401)" else "HTTP $code",
                )
            }
            val obj = json.parseToJsonElement(body).jsonObject
            val piAvailable = obj["pi_available"]?.jsonPrimitive?.booleanOrNull == true
            val piVersion = obj["pi_version"]?.jsonPrimitive?.contentOrNull.orEmpty()
            val cwd = obj["cwd"]?.jsonPrimitive?.contentOrNull.orEmpty()
            val detail = buildString {
                append(if (piAvailable) "Pi $piVersion".trim() else "Bridge online (pi not in PATH)")
                if (cwd.isNotBlank()) append(" · $cwd")
            }
            ProbeStatus(
                probing = false,
                reachable = true,
                detail = detail,
                latencyMs = latency,
                error = if (!piAvailable) "pi CLI not found in Termux PATH" else null,
            )
        } catch (t: Throwable) {
            ProbeStatus(
                probing = false,
                reachable = false,
                error = t.message ?: "Phone Pi bridge unreachable",
            )
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    suspend fun streamChat(
        rawUrl: String,
        bearerToken: String,
        sessionId: String,
        message: String,
        cwd: String = "",
        modelOverride: String = "",
        callbacks: GenerationChunkCallbacks,
        registerCancel: ((() -> Unit)?) -> Unit = {},
    ): LocalInferenceMetrics = withContext(Dispatchers.IO) {
        val base = normalizeBaseUrl(rawUrl)
        val startedMs = System.currentTimeMillis()
        var firstTokenMs = 0L
        var chunkCount = 0
        var charCount = 0
        var aborted = false
        var serverMetrics: LocalInferenceMetrics? = null

        val body = buildJsonObject {
            put("session_id", sessionId)
            put("message", message)
            if (cwd.isNotBlank()) put("cwd", cwd.trim())
            if (modelOverride.isNotBlank()) put("model", modelOverride.trim())
        }.toString()

        val conn = LoopbackUrlGuard.openLoopbackConnection(
            url = "$base/v1/pi/chat",
            connectTimeoutMs = CONNECT_TIMEOUT_MS,
            readTimeoutMs = STREAM_READ_TIMEOUT_MS,
        ).apply {
            requestMethod = "POST"
            doOutput = true
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            setRequestProperty("Accept", "text/event-stream")
            if (bearerToken.isNotBlank()) {
                setRequestProperty("Authorization", "Bearer ${bearerToken.trim()}")
            }
        }
        registerCancel {
            aborted = true
            runCatching { conn.disconnect() }
        }

        try {
            conn.outputStream.use { out ->
                out.write(body.toByteArray(Charsets.UTF_8))
                out.flush()
            }
            val code = conn.responseCode
            if (isRedirectStatus(code)) {
                throw IOException(redirectRejectedMessage(code))
            }
            if (code !in 200..299) {
                val errBody = conn.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
                throw IOException("Phone Pi bridge HTTP $code${errBody.take(180).takeIf { it.isNotBlank() }?.let { ": $it" }.orEmpty()}")
            }

            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                var currentEvent = "message"
                val dataLines = StringBuilder()

                fun dispatchFrame() {
                    if (dataLines.isEmpty()) {
                        currentEvent = "message"
                        return
                    }
                    val rawData = dataLines.toString().trim()
                    dataLines.setLength(0)
                    val evName = currentEvent
                    currentEvent = "message"
                    val obj = runCatching { json.parseToJsonElement(rawData).jsonObject }.getOrNull() ?: return

                    when (evName) {
                        "delta" -> {
                            val text = obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            if (text.isNotEmpty()) {
                                if (firstTokenMs == 0L) firstTokenMs = System.currentTimeMillis()
                                chunkCount += 1
                                charCount += text.length
                                callbacks.onTextDelta(text)
                            }
                        }
                        "thinking" -> {
                            val thought = obj["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            if (thought.isNotEmpty()) {
                                if (firstTokenMs == 0L) firstTokenMs = System.currentTimeMillis()
                                callbacks.onThinkingDelta(thought)
                            }
                        }
                        "tool_start" -> {
                            val id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty().ifBlank { "tool_${System.currentTimeMillis()}" }
                            val name = obj["name"]?.jsonPrimitive?.contentOrNull.orEmpty().ifBlank { "tool" }
                            val args = obj["args_preview"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            callbacks.onToolEvent(
                                LocalToolCallEvent(
                                    id = id,
                                    name = name,
                                    argsPreview = args,
                                    status = "running",
                                ),
                            )
                        }
                        "tool_end" -> {
                            val id = obj["id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            val name = obj["name"]?.jsonPrimitive?.contentOrNull.orEmpty().ifBlank { "tool" }
                            val ok = obj["ok"]?.jsonPrimitive?.booleanOrNull != false
                            val preview = obj["result_preview"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            callbacks.onToolEvent(
                                LocalToolCallEvent(
                                    id = id,
                                    name = name,
                                    status = if (ok) "ok" else "error",
                                    resultPreview = preview,
                                ),
                            )
                        }
                        "done" -> {
                            val metricsObj = obj["metrics"]?.jsonObject
                            val wasAborted = obj["aborted"]?.jsonPrimitive?.booleanOrNull == true
                            if (wasAborted) aborted = true
                            serverMetrics = LocalInferenceMetrics(
                                ttftMs = metricsObj?.get("ttft_ms")?.jsonPrimitive?.longOrNull ?: 0L,
                                totalMs = metricsObj?.get("total_ms")?.jsonPrimitive?.longOrNull ?: 0L,
                                tokensPerSecond = metricsObj?.get("tokens_per_sec")?.jsonPrimitive?.doubleOrNull ?: 0.0,
                                backendLabel = "Phone Pi",
                                modelLabel = modelOverride.ifBlank { "Pi Agent" },
                                aborted = wasAborted,
                            )
                        }
                        "error" -> {
                            val msg = obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty().ifBlank { "Phone Pi bridge error" }
                            throw IOException(msg)
                        }
                    }
                }

                while (true) {
                    currentCoroutineContext().ensureActive()
                    val line = reader.readLine() ?: break
                    when {
                        line.isEmpty() -> dispatchFrame()
                        line.startsWith("event:") -> currentEvent = line.removePrefix("event:").trim()
                        line.startsWith("data:") -> {
                            if (dataLines.isNotEmpty()) dataLines.append('\n')
                            dataLines.append(line.removePrefix("data:").trim())
                        }
                    }
                }
                dispatchFrame()
            }
        } catch (ce: CancellationException) {
            aborted = true
            runCatching { conn.disconnect() }
            throw ce
        } catch (t: Throwable) {
            if (!aborted) throw t
        } finally {
            registerCancel(null)
            runCatching { conn.disconnect() }
        }

        val endMs = System.currentTimeMillis()
        val totalMs = (endMs - startedMs).coerceAtLeast(1L)
        val ttftMs = if (firstTokenMs > 0L) (firstTokenMs - startedMs).coerceAtLeast(0L) else totalMs
        val fallbackTps = if (firstTokenMs > 0L && chunkCount > 0) {
            val decodeSec = ((endMs - firstTokenMs).coerceAtLeast(1L)) / 1000.0
            maxOf(chunkCount.toDouble(), charCount / 3.2) / decodeSec
        } else {
            0.0
        }
        serverMetrics?.let { srv ->
            srv.copy(
                ttftMs = if (srv.ttftMs > 0L) srv.ttftMs else ttftMs,
                totalMs = if (srv.totalMs > 0L) srv.totalMs else totalMs,
                tokensPerSecond = if (srv.tokensPerSecond > 0.0) srv.tokensPerSecond else fallbackTps,
                aborted = srv.aborted || aborted,
            )
        } ?: LocalInferenceMetrics(
            ttftMs = ttftMs,
            totalMs = totalMs,
            tokensPerSecond = fallbackTps,
            backendLabel = "Phone Pi",
            modelLabel = modelOverride.ifBlank { "Pi Agent" },
            aborted = aborted,
        )
    }

    suspend fun abort(rawUrl: String, bearerToken: String, sessionId: String): Boolean = withContext(Dispatchers.IO) {
        val base = runCatching { normalizeBaseUrl(rawUrl) }.getOrNull() ?: return@withContext false
        var conn: HttpURLConnection? = null
        try {
            conn = LoopbackUrlGuard.openLoopbackConnection(
                url = "$base/v1/pi/abort",
                connectTimeoutMs = 2_000,
                readTimeoutMs = 2_000,
            ).apply {
                requestMethod = "POST"
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                if (bearerToken.isNotBlank()) {
                    setRequestProperty("Authorization", "Bearer ${bearerToken.trim()}")
                }
            }
            val payload = buildJsonObject { put("session_id", sessionId) }.toString()
            conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            if (isRedirectStatus(code)) {
                return@withContext false
            }
            code in 200..299
        } catch (_: Throwable) {
            false
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    suspend fun deleteSession(rawUrl: String, bearerToken: String, sessionId: String): Boolean = withContext(Dispatchers.IO) {
        val base = runCatching { normalizeBaseUrl(rawUrl) }.getOrNull() ?: return@withContext false
        var conn: HttpURLConnection? = null
        try {
            val encoded = URLEncoder.encode(sessionId, "UTF-8")
            conn = LoopbackUrlGuard.openLoopbackConnection(
                url = "$base/v1/pi/sessions/$encoded",
                connectTimeoutMs = 2_000,
                readTimeoutMs = 2_000,
            ).apply {
                requestMethod = "DELETE"
                if (bearerToken.isNotBlank()) {
                    setRequestProperty("Authorization", "Bearer ${bearerToken.trim()}")
                }
            }
            val code = conn.responseCode
            if (isRedirectStatus(code)) {
                return@withContext false
            }
            code in 200..299
        } catch (_: Throwable) {
            false
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    companion object {
        const val DEFAULT_PORT = 11438
        private const val PROBE_TIMEOUT_MS = 3_500
        private const val CONNECT_TIMEOUT_MS = 10_000
        private const val STREAM_READ_TIMEOUT_MS = 180_000
    }
}

/**
 * Generates one-tap copyable Termux commands for Phone Pi Agent and local llama-server
 * so users never have to hand-edit JSON configs on a phone keyboard.
 */
object TermuxCommandTemplates {
    private const val DEFAULT_MODEL_ID = "qwen3-4b-instruct-2507"
    private const val DEFAULT_API_KEY = "local-token"
    private const val DEFAULT_BRIDGE_TOKEN = "replace-with-your-token"
    private const val HEREDOC_DELIMITER_BASE = "LINGERX_PI_MODELS_EOF"

    private val prettyJson = Json { prettyPrint = true }

    internal fun sanitizeSingleLineValue(raw: String, fallback: String): String {
        val cleaned = buildString(raw.length) {
            for (ch in raw) {
                val code = ch.code
                val isControl = code in 0x00..0x1F ||
                    code == 0x7F ||
                    ch == '\u0085' ||
                    ch == '\u2028' ||
                    ch == '\u2029'
                if (!isControl) append(ch)
            }
        }.trim()
        return cleaned.ifBlank { fallback }
    }

    internal fun sanitizeLoopbackV1Url(rawUrl: String): String {
        val cleaned = sanitizeSingleLineValue(rawUrl, "")
        val normalized = LoopbackUrlGuard.validateAndNormalize(
            cleaned,
            LocalOpenAiLoopbackClient.DEFAULT_PORT,
        ) ?: "http://127.0.0.1:${LocalOpenAiLoopbackClient.DEFAULT_PORT}"
        return if (normalized.endsWith("/v1")) normalized else "$normalized/v1"
    }

    internal fun posixSingleQuote(value: String): String =
        "'" + value.replace("'", "'\"'\"'") + "'"

    private fun selectSafeHeredocDelimiter(content: String): String {
        var candidate = HEREDOC_DELIMITER_BASE
        var suffix = 1
        while (content.contains(candidate)) {
            candidate = "${HEREDOC_DELIMITER_BASE}_${suffix++}"
        }
        return candidate
    }

    fun piModelsJsonSnippet(
        baseUrl: String,
        apiKey: String,
        modelId: String,
    ): String {
        val cleanUrl = sanitizeLoopbackV1Url(baseUrl)
        val cleanModel = sanitizeSingleLineValue(modelId, DEFAULT_MODEL_ID)
        val cleanKey = sanitizeSingleLineValue(apiKey, DEFAULT_API_KEY)
        val document = buildJsonObject {
            put(
                "providers",
                buildJsonObject {
                    put(
                        "lingerx-phone",
                        buildJsonObject {
                            put("baseUrl", cleanUrl)
                            put("api", "openai-completions")
                            put("apiKey", cleanKey)
                            put(
                                "models",
                                buildJsonArray {
                                    add(
                                        buildJsonObject {
                                            put("id", cleanModel)
                                            put("name", "$cleanModel (Phone Local)")
                                            put("contextWindow", 4096)
                                            put("maxTokens", 1024)
                                        },
                                    )
                                },
                            )
                        },
                    )
                },
            )
        }
        return prettyJson.encodeToString(JsonObject.serializer(), document)
    }

    fun termuxPiSetupCommand(
        bridgePort: Int,
        bridgeToken: String,
        modelEndpointUrl: String,
        modelEndpointToken: String,
        modelId: String,
    ): String {
        val safePort = if (bridgePort in 1..65535) bridgePort else PhonePiBridgeClient.DEFAULT_PORT
        val safeBridgeToken = sanitizeSingleLineValue(bridgeToken, DEFAULT_BRIDGE_TOKEN)
        val modelsJson = piModelsJsonSnippet(modelEndpointUrl, modelEndpointToken, modelId)
        val delimiter = selectSafeHeredocDelimiter(modelsJson)
        val quotedToken = posixSingleQuote(safeBridgeToken)
        return buildString {
            appendLine("pkg update -y && pkg install -y nodejs-lts git")
            appendLine("npm install -g @earendil-works/pi-coding-agent")
            appendLine("mkdir -p ~/.pi/agent ~/pi-workspace")
            appendLine("cat > ~/.pi/agent/models.json <<'$delimiter'")
            appendLine(modelsJson)
            appendLine(delimiter)
            appendLine("curl -fsSL https://raw.githubusercontent.com/oldwinter/linger/main/mobile/scripts/android-pi-bridge.mjs -o ~/android-pi-bridge.mjs")
            append("node ~/android-pi-bridge.mjs --host 127.0.0.1 --port $safePort --token $quotedToken --cwd ~/pi-workspace")
        }
    }

    fun termuxLlamaServerCommand(port: Int = 8080): String {
        val safePort = if (port in 1..65535) port else LocalOpenAiLoopbackClient.DEFAULT_PORT
        return buildString {
            appendLine("# Inside Termux (Vulkan + ARM64 KleidiAI / llama.cpp):")
            appendLine("pkg install -y clang cmake git vulkan-headers vulkan-loader-android")
            appendLine("# After building llama-server & placing Qwen3.5-4B-Q4_K_M.gguf in ~/models/:")
            append("llama-server --host 127.0.0.1 --port $safePort -m ~/models/Qwen3.5-4B-Q4_K_M.gguf -c 4096 -ngl 99 --alias qwen3.5-4b")
        }
    }
}

package dev.oldwinter.lingerx.ondevice

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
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
import java.net.URL
import java.net.URLEncoder

/**
 * Strict loopback HTTP/SSE client for `mobile/scripts/android-pi-bridge.mjs`
 * running inside Termux on the same Android phone.
 */
class PhonePiBridgeClient {
    private val json = Json { ignoreUnknownKeys = true }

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
            conn = (URL("$base/health").openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = PROBE_TIMEOUT_MS
                readTimeout = PROBE_TIMEOUT_MS
                setRequestProperty("Accept", "application/json")
                if (bearerToken.isNotBlank()) {
                    setRequestProperty("Authorization", "Bearer ${bearerToken.trim()}")
                }
            }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val latency = (System.currentTimeMillis() - startedMs).coerceAtLeast(1L)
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

        val conn = (URL("$base/v1/pi/chat").openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            doOutput = true
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = STREAM_READ_TIMEOUT_MS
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

    suspend fun abort(rawUrl: String, bearerToken: String, sessionId: String) = withContext(Dispatchers.IO) {
        val base = runCatching { normalizeBaseUrl(rawUrl) }.getOrNull() ?: return@withContext
        var conn: HttpURLConnection? = null
        try {
            conn = (URL("$base/v1/pi/abort").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                connectTimeout = 2_000
                readTimeout = 2_000
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                if (bearerToken.isNotBlank()) {
                    setRequestProperty("Authorization", "Bearer ${bearerToken.trim()}")
                }
            }
            val payload = buildJsonObject { put("session_id", sessionId) }.toString()
            conn.outputStream.use { it.write(payload.toByteArray(Charsets.UTF_8)) }
            conn.responseCode
        } catch (_: Throwable) {
            // Best-effort abort signal.
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    suspend fun deleteSession(rawUrl: String, bearerToken: String, sessionId: String) = withContext(Dispatchers.IO) {
        val base = runCatching { normalizeBaseUrl(rawUrl) }.getOrNull() ?: return@withContext
        var conn: HttpURLConnection? = null
        try {
            val encoded = URLEncoder.encode(sessionId, "UTF-8")
            conn = (URL("$base/v1/pi/sessions/$encoded").openConnection() as HttpURLConnection).apply {
                requestMethod = "DELETE"
                connectTimeout = 2_000
                readTimeout = 2_000
                if (bearerToken.isNotBlank()) {
                    setRequestProperty("Authorization", "Bearer ${bearerToken.trim()}")
                }
            }
            conn.responseCode
        } catch (_: Throwable) {
            // Ignore cleanup failure when bridge is offline.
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

    fun piModelsJsonSnippet(
        baseUrl: String,
        apiKey: String,
        modelId: String,
    ): String {
        val cleanUrl = baseUrl.trim().trimEnd('/').let { if (it.endsWith("/v1")) it else "$it/v1" }
        val cleanModel = modelId.trim().ifBlank { "qwen3-4b-instruct-2507" }
        val cleanKey = apiKey.trim().ifBlank { "local-token" }
        return """
            {
              "providers": {
                "lingerx-phone": {
                  "baseUrl": "$cleanUrl",
                  "api": "openai-completions",
                  "apiKey": "$cleanKey",
                  "models": [
                    {
                      "id": "$cleanModel",
                      "name": "$cleanModel (Phone Local)",
                      "contextWindow": 4096,
                      "maxTokens": 1024
                    }
                  ]
                }
              }
            }
        """.trimIndent()
    }

    fun termuxPiSetupCommand(
        bridgePort: Int,
        bridgeToken: String,
        modelEndpointUrl: String,
        modelEndpointToken: String,
        modelId: String,
    ): String {
        val safeBridgeToken = bridgeToken.trim().ifBlank { "replace-with-your-token" }
        val modelsJson = piModelsJsonSnippet(modelEndpointUrl, modelEndpointToken, modelId)
        return buildString {
            appendLine("pkg update -y && pkg install -y nodejs-lts git")
            appendLine("npm install -g @earendil-works/pi-coding-agent")
            appendLine("mkdir -p ~/.pi/agent ~/pi-workspace")
            appendLine("cat > ~/.pi/agent/models.json <<'EOF'")
            appendLine(modelsJson)
            appendLine("EOF")
            appendLine("curl -fsSL https://raw.githubusercontent.com/oldwinter/linger/main/mobile/scripts/android-pi-bridge.mjs -o ~/android-pi-bridge.mjs")
            append("node ~/android-pi-bridge.mjs --host 127.0.0.1 --port $bridgePort --token '$safeBridgeToken' --cwd ~/pi-workspace")
        }
    }

    fun termuxLlamaServerCommand(port: Int = 8080): String = buildString {
        appendLine("# Inside Termux (Vulkan + ARM64 KleidiAI / llama.cpp):")
        appendLine("pkg install -y clang cmake git vulkan-headers vulkan-loader-android")
        appendLine("# After building llama-server & placing Qwen3.5-4B-Q4_K_M.gguf in ~/models/:")
        append("llama-server --host 127.0.0.1 --port $port -m ~/models/Qwen3.5-4B-Q4_K_M.gguf -c 4096 -ngl 99 --alias qwen3.5-4b")
    }
}

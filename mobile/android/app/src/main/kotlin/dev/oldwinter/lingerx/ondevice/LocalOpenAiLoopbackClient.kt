package dev.oldwinter.lingerx.ondevice

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection

/**
 * Strict loopback OpenAI-compatible HTTP/SSE client for local phone servers such as
 * Termux `llama-server` (GGUF / Vulkan + KleidiAI) or `mnn-llm`.
 */
class LocalOpenAiLoopbackClient {
    private val json = Json { ignoreUnknownKeys = true }

    fun normalizeV1BaseUrl(rawUrl: String): String {
        val base = LoopbackUrlGuard.validateAndNormalize(rawUrl, DEFAULT_PORT)
            ?: throw IllegalArgumentException("Local server URL must point to loopback (127.0.0.1 or localhost)")
        return if (base.endsWith("/v1")) base else "$base/v1"
    }

    suspend fun probeModels(rawUrl: String, bearerToken: String = ""): ProbeStatus = withContext(Dispatchers.IO) {
        val base = runCatching { normalizeV1BaseUrl(rawUrl) }.getOrElse { err ->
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
                url = "$base/models",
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
            if (code in 300..399) {
                return@withContext ProbeStatus(
                    probing = false,
                    reachable = false,
                    latencyMs = latency,
                    error = "Loopback redirects are disallowed (HTTP $code)",
                )
            }
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            if (code !in 200..299) {
                return@withContext ProbeStatus(
                    probing = false,
                    reachable = false,
                    latencyMs = latency,
                    error = "HTTP $code${body.take(120).takeIf { it.isNotBlank() }?.let { ": $it" }.orEmpty()}",
                )
            }
            val models = parseModelsResponse(body)
            ProbeStatus(
                probing = false,
                reachable = true,
                detail = if (models.isNotEmpty()) models.first() else "OpenAI loopback",
                discoveredModels = models,
                latencyMs = latency,
            )
        } catch (t: Throwable) {
            ProbeStatus(
                probing = false,
                reachable = false,
                error = t.message ?: "Unable to reach local model server",
            )
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    suspend fun streamChatCompletion(
        rawUrl: String,
        bearerToken: String,
        model: String,
        messages: List<Pair<String, String>>,
        onTextDelta: (String) -> Unit,
        onThinkingDelta: (String) -> Unit = {},
        registerCancel: ((() -> Unit)?) -> Unit = {},
    ): LocalInferenceMetrics = withContext(Dispatchers.IO) {
        val base = normalizeV1BaseUrl(rawUrl)
        val startedMs = System.currentTimeMillis()
        var firstTokenMs = 0L
        var chunkCount = 0
        var charCount = 0
        var resolvedModel = model.ifBlank { "local-model" }
        var aborted = false

        val requestPayload = buildJsonObject {
            put("model", resolvedModel)
            put("stream", true)
            put(
                "messages",
                buildJsonArray {
                    for ((role, content) in messages) {
                        if (content.isBlank()) continue
                        add(
                            buildJsonObject {
                                put("role", role)
                                put("content", content)
                            },
                        )
                    }
                },
            )
        }.toString()

        val conn = LoopbackUrlGuard.openLoopbackConnection(
            url = "$base/chat/completions",
            connectTimeoutMs = CONNECT_TIMEOUT_MS,
            readTimeoutMs = STREAM_READ_TIMEOUT_MS,
        ).apply {
            requestMethod = "POST"
            doOutput = true
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            setRequestProperty("Accept", "text/event-stream, application/json")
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
                out.write(requestPayload.toByteArray(Charsets.UTF_8))
                out.flush()
            }

            val code = conn.responseCode
            if (code in 300..399) {
                throw IOException("Loopback redirects are disallowed (HTTP $code)")
            }
            if (code !in 200..299) {
                val errBody = conn.errorStream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
                throw IOException("Local server returned HTTP $code${errBody.take(200).takeIf { it.isNotBlank() }?.let { ": $it" }.orEmpty()}")
            }

            val contentType = conn.contentType.orEmpty().lowercase()
            if (contentType.contains("application/json")) {
                val full = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                val parsed = parseNonStreamingContent(full)
                if (parsed.first.isNotBlank()) resolvedModel = parsed.first
                if (parsed.second.isNotEmpty()) {
                    firstTokenMs = System.currentTimeMillis()
                    chunkCount = 1
                    charCount = parsed.second.length
                    onTextDelta(parsed.second)
                }
            } else {
                BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val line = reader.readLine() ?: break
                        val trimmed = line.trim()
                        if (!trimmed.startsWith("data:")) continue
                        val payload = trimmed.removePrefix("data:").trim()
                        if (payload.isEmpty() || payload == "[DONE]") {
                            if (payload == "[DONE]") break
                            continue
                        }
                        val delta = parseSseChunk(payload)
                        if (!delta.model.isNullOrBlank()) resolvedModel = delta.model
                        if (delta.thinking.isNotEmpty()) {
                            if (firstTokenMs == 0L) firstTokenMs = System.currentTimeMillis()
                            onThinkingDelta(delta.thinking)
                        }
                        if (delta.text.isNotEmpty()) {
                            if (firstTokenMs == 0L) firstTokenMs = System.currentTimeMillis()
                            chunkCount += 1
                            charCount += delta.text.length
                            onTextDelta(delta.text)
                        }
                    }
                }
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
        val tokPerSec = if (firstTokenMs > 0L && chunkCount > 0) {
            val decodeSec = ((endMs - firstTokenMs).coerceAtLeast(1L)) / 1000.0
            maxOf(chunkCount.toDouble(), charCount / 3.2) / decodeSec
        } else {
            0.0
        }

        LocalInferenceMetrics(
            ttftMs = ttftMs,
            totalMs = totalMs,
            tokensPerSecond = tokPerSec,
            backendLabel = "127.0.0.1",
            modelLabel = resolvedModel,
            aborted = aborted,
        )
    }

    internal data class ParsedSseDelta(
        val model: String? = null,
        val text: String = "",
        val thinking: String = "",
    )

    internal fun parseModelsResponse(rawJson: String): List<String> = runCatching {
        val obj = json.parseToJsonElement(rawJson).jsonObject
        val data = obj["data"] as? JsonArray ?: return@runCatching emptyList()
        data.mapNotNull { el ->
            (el as? JsonObject)?.get("id")?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
        }
    }.getOrDefault(emptyList())

    internal fun parseSseChunk(rawJson: String): ParsedSseDelta = runCatching {
        val obj = json.parseToJsonElement(rawJson).jsonObject
        val model = obj["model"]?.jsonPrimitive?.contentOrNull
        val choice = obj["choices"]?.jsonArray?.firstOrNull()?.jsonObject ?: return@runCatching ParsedSseDelta(model = model)
        val delta = choice["delta"]?.jsonObject ?: choice["message"]?.jsonObject ?: return@runCatching ParsedSseDelta(model = model)
        val text = delta["content"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val thinking = delta["reasoning_content"]?.jsonPrimitive?.contentOrNull
            ?: delta["reasoning"]?.jsonPrimitive?.contentOrNull
            ?: ""
        ParsedSseDelta(model = model, text = text, thinking = thinking)
    }.getOrDefault(ParsedSseDelta())

    private fun parseNonStreamingContent(rawJson: String): Pair<String, String> = runCatching {
        val obj = json.parseToJsonElement(rawJson).jsonObject
        val model = obj["model"]?.jsonPrimitive?.contentOrNull.orEmpty()
        val msg = obj["choices"]?.jsonArray?.firstOrNull()?.jsonObject?.get("message")?.jsonObject
        val text = msg?.get("content")?.jsonPrimitive?.contentOrNull.orEmpty()
        model to text
    }.getOrDefault("" to "")

    companion object {
        const val DEFAULT_PORT = 8080
        private const val PROBE_TIMEOUT_MS = 3_500
        private const val CONNECT_TIMEOUT_MS = 10_000
        private const val STREAM_READ_TIMEOUT_MS = 120_000
    }
}
